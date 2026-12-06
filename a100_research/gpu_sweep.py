"""A100 GPU (PyTorch CUDA) batched parameter screening + exact integer OOS verification."""

from __future__ import annotations

from dataclasses import dataclass, field
import math
import multiprocessing as mp
import os
import time
from typing import Any

import numpy as np

from .engine import (
    ALL_TUNABLE_KEYS,
    DEFAULTS,
    ReplayResult,
    price as bin_price,
    replay_segment_exact,
    weights as shape_weights,
)
from .warehouse import PoolSegment

Q64_FLOAT = float(1 << 64)


def select_device(requested: str = "auto") -> tuple[str, dict[str, Any]]:
    info: dict[str, Any] = {
        "requested": requested,
        "backend": "numpy_cpu",
        "device": "cpu",
        "torchAvailable": False,
        "cudaAvailable": False,
        "gpuName": None,
        "isA100": False,
        "vramGb": None,
    }
    if requested == "cpu":
        return "cpu", info
    try:
        import torch  # type: ignore

        info["torchAvailable"] = True
        info["torchVersion"] = getattr(torch, "__version__", None)
        if torch.cuda.is_available():
            idx = 0
            props = torch.cuda.get_device_properties(idx)
            name = str(props.name)
            info["cudaAvailable"] = True
            info["backend"] = "torch_cuda"
            info["device"] = "cuda"
            info["gpuName"] = name
            info["isA100"] = "A100" in name.upper()
            info["vramGb"] = round(props.total_memory / (1024 ** 3), 2)
            info["cudaVersion"] = getattr(torch.version, "cuda", None)
            return "cuda", info
        if requested == "cuda":
            raise RuntimeError("CUDA_REQUESTED_BUT_UNAVAILABLE")
    except ImportError:
        if requested == "cuda":
            raise RuntimeError("TORCH_NOT_INSTALLED_FOR_CUDA")
    return "cpu", info


def generate_parameter_grid(max_configs: int = 256, seed: int = 42) -> list[dict[str, Any]]:
    """Index 0 is always Incumbent DEFAULTS; remaining entries sample tunable strategy/regime keys."""
    configs: list[dict[str, Any]] = [{}]
    if max_configs <= 1:
        return configs

    # Deterministic structured anchors around key economic hypotheses (safe non-reckless bounds)
    structured = [
        {"lambda": 0.25, "kappaSol": 0.12, "targetRatio": 0.45, "minImprovementSol": 0.002, "uncertaintySol": 0.002, "cooldownSeconds": 90, "forecastHorizonSeconds": 1200},
        {"lambda": 0.85, "kappaSol": 0.30, "targetRatio": 0.35, "minImprovementSol": 0.005, "uncertaintySol": 0.004, "cooldownSeconds": 180},
        {"lambda": 0.35, "kappaSol": 0.10, "targetRatio": 0.50, "minImprovementSol": 0.001, "uncertaintySol": 0.001, "cooldownSeconds": 60, "trendEfficiencyThreshold": 0.60, "forecastHorizonSeconds": 1800},
        {"lambda": 0.30, "kappaSol": 0.10, "targetRatio": 0.45, "minImprovementSol": 0.001, "uncertaintySol": 0.0015, "cooldownSeconds": 60, "regimeLookback": 18, "forecastHorizonSeconds": 2400},
        {"lambda": 1.50, "kappaSol": 0.40, "targetRatio": 0.30, "minImprovementSol": 0.006, "uncertaintySol": 0.006, "cooldownSeconds": 240, "trendLogReturnThreshold": 0.018},
        {"lambda": 0.45, "kappaSol": 0.18, "targetRatio": 0.50, "minImprovementSol": 0.0025, "uncertaintySol": 0.0025, "cooldownSeconds": 90, "regimeLookback": 10, "forecastHorizonSeconds": 900},
    ]
    seen = {tuple(sorted(configs[0].items()))}
    for sc in structured:
        if len(configs) >= max_configs:
            break
        key = tuple(sorted(sc.items()))
        if key not in seen:
            seen.add(key)
            configs.append(sc)

    rng = np.random.default_rng(seed)
    n_rem = max_configs - len(configs)
    if n_rem <= 0:
        return configs

    # Stratified Latin-Hypercube sampling across parameter bounds
    def _lhs(n: int) -> np.ndarray:
        perm = rng.permutation(n)
        return (perm + rng.uniform(0.0, 1.0, size=n)) / n

    u_lam = _lhs(n_rem)
    u_kap = _lhs(n_rem)
    u_tgt = _lhs(n_rem)
    u_imp = _lhs(n_rem)
    u_unc = _lhs(n_rem)
    u_cd = _lhs(n_rem)
    u_lb = _lhs(n_rem)
    u_eff = _lhs(n_rem)
    u_tr = _lhs(n_rem)
    u_hor = _lhs(n_rem)

    for i in range(n_rem):
        cand = {
            "lambda": round(float(math.exp(math.log(0.20) + u_lam[i] * (math.log(3.0) - math.log(0.20)))), 4),
            "kappaSol": round(float(0.05 + u_kap[i] * 0.95), 4),
            "targetRatio": round(float(0.25 + u_tgt[i] * 0.40), 4),
            "minImprovementSol": round(float(0.0005 + u_imp[i] * 0.0145), 5),
            "uncertaintySol": round(float(0.0005 + u_unc[i] * 0.0115), 5),
            "cooldownSeconds": int(round(45 + u_cd[i] * (900 - 45))),
            "regimeLookback": int(round(6 + u_lb[i] * (36 - 6))),
            "trendEfficiencyThreshold": round(float(0.45 + u_eff[i] * (0.72 - 0.45)), 4),
            "trendLogReturnThreshold": round(float(0.008 + u_tr[i] * (0.045 - 0.008)), 4),
            "forecastHorizonSeconds": int(round(360 + u_hor[i] * (3600 - 360))),
        }
        key = tuple(sorted(cand.items()))
        if key not in seen:
            seen.add(key)
            configs.append(cand)
    return configs


def _build_candidate_templates() -> list[tuple[str, str, int, float, float, float, float, float, float]]:
    """(name, base_shape, width, bid_frac, ask_frac, alpha_bid, alpha_ask, skew_bid, skew_ask) for active=0 templates."""
    templates: list[tuple[str, str, int, float, float, float, float, float, float]] = []
    for shape in ("bid_ask", "hybrid", "asymmetric", "spot_noactive", "curve_noactive"):
        for width in (2, 4, 8):
            for size in (0.5, 0.9):
                is_asym = shape == "asymmetric"
                base_shape = (
                    "spot"
                    if shape == "spot_noactive"
                    else ("curve" if shape == "curve_noactive" else ("bid_ask" if shape == "bid_ask" else "hybrid"))
                )
                ab = 0.75 if is_asym else 0.5
                aa = 0.25 if is_asym else 0.5
                sb = -1.0 if is_asym else 0.0
                sa = 1.0 if is_asym else 0.0
                templates.append((f"{shape}_w{width}_s{size}", base_shape, width, size, 0.7 * size, ab, aa, sb, sa))
    for ab in (0.0, 0.25, 0.5, 0.75, 1.0):
        for aa in (0.0, 0.25, 0.5, 0.75, 1.0):
            templates.append((f"hybrid_grid_{ab}_{aa}", "hybrid", 4, 0.5, 0.5, ab, aa, 0.0, 0.0))
    return templates


def _prepare_segment_tensors(segment: PoolSegment) -> dict[str, Any]:
    snaps = [s for s in segment.snapshots if s.price_human is not None and s.price_human > 0]
    all_bids = sorted({bid for s in snaps for bid in s.bins.keys() if abs(bid - s.active_id) <= 12})
    bid_to_col = {bid: j for j, bid in enumerate(all_bids)}
    T = len(snaps)
    M = len(all_bids)
    dx, dy = segment.decimals_x, segment.decimals_y
    scale_x = 10.0 ** dx
    scale_y = 10.0 ** dy
    base_cfg = {"binStepBps": segment.bin_step, "anchorPrice": segment.anchor_price}

    prices = np.zeros(T, dtype=np.float64)
    active_ids = np.zeros(T, dtype=np.int64)
    timestamps = np.zeros(T, dtype=np.int64)
    exit_depths = np.zeros(T, dtype=np.float64)
    flows = np.zeros(T, dtype=np.float64)
    flow_wins = np.zeros(T, dtype=np.float64)
    fee_bps = np.full(T, float(DEFAULTS["feeBps"]), dtype=np.float64)
    proto_share = np.full(T, float(DEFAULTS["protocolShare"]), dtype=np.float64)

    bin_prices = np.array([bin_price(base_cfg, b) for b in all_bids], dtype=np.float64)
    amt_x = np.zeros((T, M), dtype=np.float64)
    amt_y = np.zeros((T, M), dtype=np.float64)
    supply = np.zeros((T, M), dtype=np.float64)
    fg_x = np.zeros((T, M), dtype=np.float64)
    fg_y = np.zeros((T, M), dtype=np.float64)

    for i, s in enumerate(snaps):
        prices[i] = float(s.price_human)
        active_ids[i] = s.active_id
        timestamps[i] = s.t
        exit_depths[i] = float(s.exit_depth_y or 0.0)
        flows[i] = float(s.flow_y or 0.0)
        flow_wins[i] = float(s.flow_window_seconds or 0.0)
        if s.fee_bps is not None:
            fee_bps[i] = float(s.fee_bps)
        if s.protocol_share is not None:
            proto_share[i] = float(s.protocol_share)
        for bid, bstate in s.bins.items():
            j = bid_to_col.get(bid)
            if j is None or bstate.has_active_orders:
                continue
            amt_x[i, j] = bstate.amount_x_raw / scale_x
            amt_y[i, j] = bstate.amount_y_raw / scale_y
            # Represent supply in human-compatible scaled float for GPU pre-screen only
            supply[i, j] = float(bstate.liquidity_supply_raw)
            fg_x[i, j] = float(bstate.fee_x_per_token_raw) / Q64_FLOAT
            fg_y[i, j] = float(bstate.fee_y_per_token_raw) / Q64_FLOAT

    return {
        "T": T,
        "M": M,
        "bids": np.array(all_bids, dtype=np.int64),
        "bid_to_col": bid_to_col,
        "bin_prices": bin_prices,
        "prices": prices,
        "active_ids": active_ids,
        "timestamps": timestamps,
        "exit_depths": exit_depths,
        "flows": flows,
        "flow_wins": flow_wins,
        "fee_bps": fee_bps,
        "proto_share": proto_share,
        "amt_x": amt_x,
        "amt_y": amt_y,
        "supply": supply,
        "fg_x": fg_x,
        "fg_y": fg_y,
        "bin_step": segment.bin_step,
        "scale_x": scale_x,
        "scale_y": scale_y,
    }


def screen_configs_gpu(
    segments: list[PoolSegment],
    configs: list[dict[str, Any]],
    initial_quote_y: float = 10.0,
    entry: str = "holding",
    device: str = "cpu",
) -> list[dict[str, Any]]:
    """Vectorized batched pre-screening across Train segments (PyTorch CUDA on A100, NumPy fallback)."""
    B = len(configs)
    if not segments or B == 0:
        return []

    use_torch = device == "cuda"
    if use_torch:
        import torch  # type: ignore

        xp = torch
        dev = torch.device("cuda")
        dtype = torch.float64
    else:
        xp = None
        dev = None
        dtype = np.float64

    # Extract parameter vectors [B]
    def _param(k: str) -> np.ndarray:
        return np.array([float(cfg.get(k, DEFAULTS[k])) for cfg in configs], dtype=np.float64)

    lam = _param("lambda")
    kap = _param("kappaSol")
    tgt = _param("targetRatio")
    min_imp = _param("minImprovementSol")
    unc = _param("uncertaintySol")
    cooldown = _param("cooldownSeconds")
    lookback = np.array([int(cfg.get("regimeLookback", DEFAULTS["regimeLookback"])) for cfg in configs], dtype=np.int64)
    eff_th = _param("trendEfficiencyThreshold")
    tr_th = _param("trendLogReturnThreshold")
    hor_sec = _param("forecastHorizonSeconds")

    templates = _build_candidate_templates()
    C = len(templates)
    op_cost = float(DEFAULTS["operationCostSol"])
    min_res = min(1.0, initial_quote_y * 0.1)
    max_share = float(DEFAULTS["maxBinShare"])
    max_reb = int(DEFAULTS["maxRebalances"])

    if use_torch:
        t_lam = xp.tensor(lam, device=dev, dtype=dtype)
        t_kap = xp.tensor(kap, device=dev, dtype=dtype)
        t_tgt = xp.tensor(tgt, device=dev, dtype=dtype)
        t_margin = xp.tensor(min_imp + 1.85 * unc, device=dev, dtype=dtype)
        t_zero = xp.tensor(0.0, device=dev, dtype=dtype)
        t_one = xp.tensor(1.0, device=dev, dtype=dtype)
        t_tail = xp.tensor(0.15, device=dev, dtype=dtype)
        t_neg_inf = xp.tensor(-1e18, device=dev, dtype=dtype)
    else:
        t_lam, t_kap, t_tgt, t_margin = lam, kap, tgt, (min_imp + 1.85 * unc)

    agg_alpha_pct = np.zeros(B, dtype=np.float64)
    agg_dd_pct = np.zeros(B, dtype=np.float64)
    agg_fees = np.zeros(B, dtype=np.float64)
    agg_rebalances = np.zeros(B, dtype=np.float64)
    agg_active_steps = np.zeros(B, dtype=np.float64)
    total_steps = 0
    used_segs = 0

    for seg in segments:
        data = _prepare_segment_tensors(seg)
        T, M = data["T"], data["M"]
        if T < 3 or M == 0:
            continue
        total_steps += T
        used_segs += 1
        p0 = data["prices"][0]
        if entry == "holding":
            init_y = initial_quote_y * 0.5
            init_x = (initial_quote_y * 0.5) / p0
        else:
            init_y = initial_quote_y
            init_x = 0.0
        init_nav = init_y + init_x * p0

        # Precompute per-template weight vectors on M bins for each snapshot t -> [T, C, M]
        # To keep memory bounded on CPU/GPU, compute template allocations per snapshot t inside loop
        # or precompute on [C, M_rel] where M_rel covers offsets -8..+8 around active_id.
        rel_offsets = np.arange(-8, 9, dtype=np.int64)
        cand_wx = np.zeros((C, len(rel_offsets)), dtype=np.float64)
        cand_wy = np.zeros((C, len(rel_offsets)), dtype=np.float64)
        for ci, (_nm, base_sh, w, bf, af, ab, aa, sb, sa) in enumerate(templates):
            wb = shape_weights(w, base_sh, ab, sb)
            wa = shape_weights(w, base_sh, aa, sa)
            for k in range(w):
                # offset -(k+1) gets bid weight; offset +(k+1) gets ask weight
                cand_wy[ci, 8 - (k + 1)] = bf * wb[k]
                cand_wx[ci, 8 + (k + 1)] = af * wa[k]

        if use_torch:
            wallet_x = xp.full((B,), init_x, device=dev, dtype=dtype)
            wallet_y = xp.full((B,), init_y, device=dev, dtype=dtype)
            shares = xp.zeros((B, M), device=dev, dtype=dtype)
            pending_fx = xp.zeros((B,), device=dev, dtype=dtype)
            pending_fy = xp.zeros((B,), device=dev, dtype=dtype)
            realized_fee_y = xp.zeros((B,), device=dev, dtype=dtype)
            cost_y = xp.zeros((B,), device=dev, dtype=dtype)
            peak_nav = xp.full((B,), init_nav, device=dev, dtype=dtype)
            max_dd = xp.zeros((B,), device=dev, dtype=dtype)
            rebalances = xp.zeros((B,), device=dev, dtype=xp.int64)
            last_act_t = xp.full((B,), -10**12, device=dev, dtype=dtype)
            active_steps = xp.zeros((B,), device=dev, dtype=dtype)

            d_amt_x = xp.tensor(data["amt_x"], device=dev, dtype=dtype)
            d_amt_y = xp.tensor(data["amt_y"], device=dev, dtype=dtype)
            d_sup = xp.tensor(data["supply"], device=dev, dtype=dtype)
            d_fg_x = xp.tensor(data["fg_x"], device=dev, dtype=dtype)
            d_fg_y = xp.tensor(data["fg_y"], device=dev, dtype=dtype)
            d_bin_p = xp.tensor(data["bin_prices"], device=dev, dtype=dtype)
            d_cand_wx = xp.tensor(cand_wx, device=dev, dtype=dtype)
            d_cand_wy = xp.tensor(cand_wy, device=dev, dtype=dtype)
            d_cool = xp.tensor(cooldown, device=dev, dtype=dtype)
        else:
            wallet_x = np.full(B, init_x, dtype=np.float64)
            wallet_y = np.full(B, init_y, dtype=np.float64)
            shares = np.zeros((B, M), dtype=np.float64)
            pending_fx = np.zeros(B, dtype=np.float64)
            pending_fy = np.zeros(B, dtype=np.float64)
            realized_fee_y = np.zeros(B, dtype=np.float64)
            cost_y = np.zeros(B, dtype=np.float64)
            peak_nav = np.full(B, init_nav, dtype=np.float64)
            max_dd = np.zeros(B, dtype=np.float64)
            rebalances = np.zeros(B, dtype=np.int64)
            last_act_t = np.full(B, -10**12, dtype=np.float64)
            active_steps = np.zeros(B, dtype=np.float64)
            d_amt_x, d_amt_y, d_sup, d_fg_x, d_fg_y, d_bin_p = (
                data["amt_x"],
                data["amt_y"],
                data["supply"],
                data["fg_x"],
                data["fg_y"],
                data["bin_prices"],
            )
            d_cand_wx, d_cand_wy, d_cool = cand_wx, cand_wy, cooldown

        log_rets = np.zeros(T, dtype=np.float64)
        log_rets[1:] = np.log(np.maximum(1e-18, data["prices"][1:]) / np.maximum(1e-18, data["prices"][:-1]))
        dts = np.full(T, 60.0, dtype=np.float64)
        dts[1:] = np.where(
            data["timestamps"][1:] > data["timestamps"][:-1],
            (data["timestamps"][1:] - data["timestamps"][:-1]).astype(np.float64),
            60.0,
        )
        prev_regime = np.zeros(B, dtype=np.int8)
        bid_to_col = data["bid_to_col"]
        step_ratio = 1.0 + data["bin_step"] / 10000.0
        seg_step_scale = min(1.0, max(0.12, data["bin_step"] / 100.0)) if data["bin_step"] <= 50 else 1.0
        seg_hor_sec = np.where(
            (data["bin_step"] <= 50) & (np.abs(hor_sec - float(DEFAULTS["forecastHorizonSeconds"])) < 1e-6),
            round(480.0 * min(15.0, (100.0 / max(10.0, float(data["bin_step"]))) ** 1.65)),
            hor_sec,
        )
        bleed_th_vec = np.maximum(0.065, np.minimum(0.14, np.maximum(2.6 * tr_th, 8.0 * (data["bin_step"] / 10000.0))))
        base_margin = min_imp + 1.85 * unc
        open_margin_np = base_margin * max(0.25, seg_step_scale)
        reb_margin_np = base_margin * max(0.60, seg_step_scale)
        seg_lam_np = lam * seg_step_scale if data["bin_step"] <= 50 else lam
        seg_cool_np = np.where(
            (data["bin_step"] <= 30) & (np.abs(cooldown - float(DEFAULTS["cooldownSeconds"])) < 1e-6),
            np.maximum(cooldown, 300.0),
            cooldown,
        )
        if use_torch:
            t_open_margin = xp.tensor(open_margin_np, device=dev, dtype=dtype)
            t_reb_margin = xp.tensor(reb_margin_np, device=dev, dtype=dtype)
            t_seg_lam = xp.tensor(seg_lam_np, device=dev, dtype=dtype)
            d_seg_cool = xp.tensor(seg_cool_np, device=dev, dtype=dtype)

        for t_idx in range(T):
            px = float(data["prices"][t_idx])
            ts = float(data["timestamps"][t_idx])
            aid = int(data["active_ids"][t_idx])
            ex_depth = float(data["exit_depths"][t_idx])
            flow_y = float(data["flows"][t_idx])
            flow_win = float(data["flow_wins"][t_idx])
            fee_rate = float(data["fee_bps"][t_idx]) / 10000.0 * (1.0 - float(data["proto_share"][t_idx]))

            if t_idx > 0:
                if use_torch:
                    s0 = d_sup[t_idx - 1].unsqueeze(0)
                    s1 = d_sup[t_idx].unsqueeze(0)
                    has_sh = (shares > 0) & (s0 > 0) & (s1 > 0)
                    s_sum = s0 + s1
                    disc = xp.where(has_sh, s_sum / xp.clamp(s_sum + 2.0 * shares, min=1e-12), t_zero)
                    dfx = xp.clamp(d_fg_x[t_idx] - d_fg_x[t_idx - 1], min=0.0).unsqueeze(0)
                    dfy = xp.clamp(d_fg_y[t_idx] - d_fg_y[t_idx - 1], min=0.0).unsqueeze(0)
                    # Convert raw supply * (delta_growth / 2^64) -> human fees via / (2^64 * scale)
                    pending_fx = pending_fx + xp.sum(shares * disc * dfx, dim=1) / (Q64_FLOAT * data["scale_x"])
                    pending_fy = pending_fy + xp.sum(shares * disc * dfy, dim=1) / (Q64_FLOAT * data["scale_y"])
                    princ_x = xp.sum(xp.where(s1 > 0, shares * d_amt_x[t_idx].unsqueeze(0) / xp.clamp(s1, min=1e-12), t_zero), dim=1)
                    princ_y = xp.sum(xp.where(s1 > 0, shares * d_amt_y[t_idx].unsqueeze(0) / xp.clamp(s1, min=1e-12), t_zero), dim=1)
                else:
                    s0 = d_sup[t_idx - 1][None, :]
                    s1 = d_sup[t_idx][None, :]
                    has_sh = (shares > 0) & (s0 > 0) & (s1 > 0)
                    s_sum = s0 + s1
                    disc = np.where(has_sh, s_sum / np.maximum(1e-12, s_sum + 2.0 * shares), 0.0)
                    dfx = np.maximum(0.0, d_fg_x[t_idx] - d_fg_x[t_idx - 1])[None, :]
                    dfy = np.maximum(0.0, d_fg_y[t_idx] - d_fg_y[t_idx - 1])[None, :]
                    pending_fx = pending_fx + np.sum(shares * disc * dfx, axis=1) / (Q64_FLOAT * data["scale_x"])
                    pending_fy = pending_fy + np.sum(shares * disc * dfy, axis=1) / (Q64_FLOAT * data["scale_y"])
                    princ_x = np.sum(np.where(s1 > 0, shares * d_amt_x[t_idx][None, :] / np.maximum(1e-12, s1), 0.0), axis=1)
                    princ_y = np.sum(np.where(s1 > 0, shares * d_amt_y[t_idx][None, :] / np.maximum(1e-12, s1), 0.0), axis=1)
            else:
                if use_torch:
                    princ_x = xp.zeros((B,), device=dev, dtype=dtype)
                    princ_y = xp.zeros((B,), device=dev, dtype=dtype)
                else:
                    princ_x = np.zeros(B, dtype=np.float64)
                    princ_y = np.zeros(B, dtype=np.float64)

            tot_x = wallet_x + princ_x + pending_fx
            tot_y = wallet_y + princ_y + pending_fy
            nav_v = tot_x * px + tot_y
            if use_torch:
                peak_nav = xp.maximum(peak_nav, nav_v)
                dd = xp.clamp(peak_nav - nav_v, min=0.0) / xp.clamp(peak_nav, min=1e-12)
                max_dd = xp.maximum(max_dd, dd)
                is_open = xp.sum(shares > 0, dim=1) > 0
                active_steps = active_steps + is_open.to(dtype)
            else:
                peak_nav = np.maximum(peak_nav, nav_v)
                dd = np.maximum(0.0, peak_nav - nav_v) / np.maximum(1e-12, peak_nav)
                max_dd = np.maximum(max_dd, dd)
                is_open = np.sum(shares > 0, axis=1) > 0
                active_steps = active_steps + is_open.astype(np.float64)

            # Per-config time-normalized regime metrics & hysteresis matching classify()
            trends = np.zeros(B, dtype=np.float64)
            vols = np.zeros(B, dtype=np.float64)
            effs = np.zeros(B, dtype=np.float64)
            stress_flag = np.zeros(B, dtype=bool)
            st_th = float(DEFAULTS["stressLogReturnThreshold"])
            for lb in np.unique(lookback):
                mask_lb = lookback == lb
                lo = max(1, t_idx - int(lb) + 2)
                win_r = log_rets[lo : t_idx + 1]
                win_dt = dts[lo : t_idx + 1]
                if len(win_r) > 0:
                    tr_val = float(np.sum(win_r))
                    span_sec = float(np.sum(win_dt))
                    exp_span = len(win_r) * 60.0
                    t_scale = min(2.5, max(0.25, math.sqrt(exp_span / span_sec))) if span_sec > 0 else 1.0
                    vol_val = float(np.sqrt(np.sum(win_r * win_r))) * t_scale
                    path_val = float(np.sum(np.abs(win_r)))
                    eff_val = abs(tr_val) / path_val if path_val > 1e-9 else 0.0
                    step_st = bool(np.any(win_r < -st_th * np.sqrt(np.maximum(1.0, win_dt) / 60.0)))
                    cum_st = False
                    acc_r = 0.0
                    for k_idx in range(t_idx, lo - 1, -1):
                        if (ts - float(data["timestamps"][k_idx - 1])) > 180.0:
                            break
                        acc_r += float(log_rets[k_idx])
                        if acc_r < -1.5 * st_th:
                            cum_st = True
                            break
                    st_val = step_st or cum_st
                else:
                    tr_val, vol_val, eff_val, st_val = 0.0, 0.0, 0.0, False
                trends[mask_lb] = tr_val
                vols[mask_lb] = vol_val
                effs[mask_lb] = eff_val
                stress_flag[mask_lb] = st_val

            if t_idx >= 3 and px > 0:
                p_win_30m = px
                for k30 in range(t_idx - 1, -1, -1):
                    if (ts - float(data["timestamps"][k30])) > 1800.0:
                        break
                    pk30 = float(data["prices"][k30])
                    if pk30 > p_win_30m:
                        p_win_30m = pk30
                if p_win_30m > px:
                    dd_log_30m = math.log(px / p_win_30m)
                    stress_flag |= dd_log_30m < -bleed_th_vec

            stress_flag |= ex_depth < float(DEFAULTS["minDepthSol"])
            dead_flag = (flow_y > 0) and (flow_y < float(DEFAULTS["minFlowSol"]))
            if dead_flag:
                admitted = np.zeros(B, dtype=bool)
            else:
                admitted = ~stress_flag
            up_eff_th = np.where(prev_regime == 1, eff_th * 0.8, eff_th)
            dn_eff_th = np.where(prev_regime == -1, eff_th * 0.8, eff_th)
            uptrend = admitted & (effs > up_eff_th) & (trends > tr_th)
            downtrend = admitted & (effs > dn_eff_th) & (trends < -tr_th)
            confirmed_downtrend = downtrend & (prev_regime == -1)
            prev_regime = np.where(uptrend, 1, np.where(downtrend, -1, 0)).astype(np.int8)

            # Map rel_offsets (-8..+8 around active_id) to columns in M
            rel_cols = [bid_to_col.get(aid + int(off), -1) for off in rel_offsets]
            valid_rel = [ri for ri, col in enumerate(rel_cols) if col >= 0]
            if not valid_rel:
                continue

            cols_idx = np.array([rel_cols[ri] for ri in valid_rel], dtype=np.int64)
            # Observed bin constraints: strictly one-sided bins (no active mixed bin, non-zero supply)
            rel_offs_sub = rel_offsets[valid_rel]
            obs_sup = data["supply"][t_idx, cols_idx]
            obs_ax = data["amt_x"][t_idx, cols_idx]
            obs_ay = data["amt_y"][t_idx, cols_idx]
            obs_bp = data["bin_prices"][cols_idx]
            elig_bid = (rel_offs_sub < 0) & (obs_sup > 0) & (obs_ay > 0) & (obs_ax == 0)
            elig_ask = (rel_offs_sub > 0) & (obs_sup > 0) & (obs_ax > 0) & (obs_ay == 0)

            sub_wx = cand_wx[:, valid_rel] * elig_ask[None, :]
            sub_wy = cand_wy[:, valid_rel] * elig_bid[None, :]
            # Normalize per-candidate side weights if partially truncated, else mark infeasible if zero
            sum_wx = np.sum(sub_wx, axis=1)
            sum_wy = np.sum(sub_wy, axis=1)
            # Vectorized 5-scenario proxy evaluation over [B, C]
            # Proxy compares expected horizon fee capture minus IL & CVaR across 5 deterministic scenarios
            if flow_y > 0 and flow_win > 0:
                real_s = 0.80 if data["bin_step"] <= 30 else 0.62
                dec_e = 0.08 if data["bin_step"] <= 30 else 0.30
                h_scale = ((2.0 * flow_win / np.maximum(2.0 * flow_win, seg_hor_sec)) ** dec_e) * real_s
                step_vol_y = flow_y * (seg_hor_sec / flow_win) * h_scale
            else:
                step_vol_y = np.zeros(B)
            amp = np.clip(np.round(np.where(vols > 0, vols, 0.02) / math.log(step_ratio)), 2.0, 8.0)

            # Simplified exact-aligned 5-scenario utility proxy across [B, C]
            if use_torch:
                s_wx = xp.tensor(sub_wx, device=dev, dtype=dtype)  # [C, R]
                s_wy = xp.tensor(sub_wy, device=dev, dtype=dtype)  # [C, R]
                r_bp = xp.tensor(obs_bp, device=dev, dtype=dtype)  # [R]
                r_sup = xp.tensor(obs_sup, device=dev, dtype=dtype)
                r_ax = xp.tensor(obs_ax, device=dev, dtype=dtype)
                r_ay = xp.tensor(obs_ay, device=dev, dtype=dtype)
                # Available quote & base per config [B]
                avail_y = xp.clamp(tot_y - min_res - op_cost, min=0.0)
                avail_x = tot_x
                # Cap bid to exitDepth and max_share * bin liquidity
                max_bid_cap = xp.minimum(avail_y, xp.tensor(max(0.0, ex_depth), device=dev, dtype=dtype))
                # [B, C, R] deposits in quote Y and base X
                dep_y = max_bid_cap.view(B, 1, 1) * s_wy.unsqueeze(0)
                dep_y = xp.minimum(dep_y, (r_ay * max_share).view(1, 1, -1))
                dep_x = avail_x.view(B, 1, 1) * s_wx.unsqueeze(0)
                dep_x = xp.minimum(dep_x, (r_ax * max_share).view(1, 1, -1))

                # Down-trend suppresses bid
                dt_mask = xp.tensor((~downtrend).astype(np.float64), device=dev, dtype=dtype).view(B, 1, 1)
                dep_y = dep_y * dt_mask

                # Participation share in each bin [B, C, R]
                bin_liq_y = r_ax * r_bp + r_ay
                pos_liq_y = dep_x * r_bp + dep_y
                part_share = xp.where(bin_liq_y.view(1, 1, -1) > 0, pos_liq_y / (bin_liq_y.view(1, 1, -1) + pos_liq_y), t_zero)
                # Expected fee capture over excursion cone [B, C] (rewards concentration inside +-amp)
                d_step_vol = xp.tensor(step_vol_y * fee_rate, device=dev, dtype=dtype).view(B, 1)
                d_amp = xp.tensor(amp, device=dev, dtype=dtype).view(B, 1)
                abs_offs = xp.tensor(np.abs(rel_offs_sub).astype(np.float64), device=dev, dtype=dtype).view(1, 1, -1)
                cone_norm = xp.clamp(2.0 * d_amp.unsqueeze(2), min=2.0)
                visit_w = xp.where(abs_offs <= d_amp.unsqueeze(2), t_one, t_tail) / cone_norm
                hit_frac = xp.sum(xp.where(pos_liq_y > 0, part_share * visit_w, t_zero), dim=2)
                exp_fee = d_step_vol * hit_frac
                # Benchmark-matched incremental LP alpha shortfall proxy (no underlying HODL beta penalty)
                stress_move = xp.clamp(1.5 * d_amp * (step_ratio - 1.0), max=0.5)
                bid_tot = xp.sum(dep_y, dim=2)
                ask_tot = xp.sum(dep_x, dim=2) * px
                alpha_loss = xp.maximum(0.5 * bid_tot * stress_move, 0.25 * ask_tot * stress_move) + op_cost
                term_ratio = xp.where(nav_v.view(B, 1) > 1e-9, (ask_tot + bid_tot * 0.3) / nav_v.view(B, 1), t_zero)
                exp_il = 0.25 * (bid_tot + ask_tot) * (stress_move ** 2)
                eff_lam_t = xp.where(is_open, t_lam, t_seg_lam).view(B, 1)
                cand_util = (exp_fee - exp_il - op_cost) - eff_lam_t * alpha_loss - t_kap.view(B, 1) * ((term_ratio - t_tgt.view(B, 1)) ** 2)
                # Mask empty candidates
                has_dep = (bid_tot + ask_tot) > 1e-6
                cand_util = xp.where(has_dep, cand_util, t_neg_inf)
                best_u, best_ci = xp.max(cand_util, dim=1)

                # Compare against baseline (HOLD/NO_LP has ~0 incremental utility)
                t_ts = xp.tensor(ts, device=dev, dtype=dtype)
                eff_margin = xp.where(is_open, t_reb_margin, t_open_margin)
                can_act = xp.tensor(admitted, device=dev, dtype=xp.bool) & (t_ts - last_act_t >= d_seg_cool) & (rebalances < max_reb) & (best_u > eff_margin)
                # Exit on stress or 2-step confirmed downtrend with exposed Bid liquidity
                pos_tot_liq = princ_x * px + princ_y
                dt_bid_exit = xp.tensor(confirmed_downtrend, device=dev, dtype=xp.bool) & is_open & (pos_tot_liq > 1e-9) & (princ_y > 0.15 * pos_tot_liq)
                must_exit = (xp.tensor(stress_flag, device=dev, dtype=xp.bool) & is_open) | dt_bid_exit
                # Apply exits
                wallet_x = xp.where(must_exit, tot_x, wallet_x)
                wallet_y = xp.where(must_exit, xp.clamp(tot_y - op_cost, min=0.0), wallet_y)
                cost_y = xp.where(must_exit, cost_y + op_cost, cost_y)
                realized_fee_y = xp.where(must_exit, realized_fee_y + pending_fx * px + pending_fy, realized_fee_y)
                pending_fx = xp.where(must_exit, t_zero, pending_fx)
                pending_fy = xp.where(must_exit, t_zero, pending_fy)
                shares = xp.where(must_exit.unsqueeze(1), t_zero, shares)
                last_act_t = xp.where(must_exit, t_ts, last_act_t)

                # Apply OPEN / REPOSITION where can_act and not is_open (or significant reposition)
                do_open = can_act & (~must_exit) & ((~is_open) | (best_u > t_reb_margin * 2.0))
                if xp.any(do_open):
                    sel_dx = xp.gather(dep_x, 1, best_ci.view(B, 1, 1).expand(B, 1, len(cols_idx))).squeeze(1)
                    sel_dy = xp.gather(dep_y, 1, best_ci.view(B, 1, 1).expand(B, 1, len(cols_idx))).squeeze(1)
                    new_sh_sub = xp.where(r_ax.unsqueeze(0) > 0, r_sup.unsqueeze(0) * sel_dx / xp.clamp(r_ax.unsqueeze(0), min=1e-12), xp.where(r_ay.unsqueeze(0) > 0, r_sup.unsqueeze(0) * sel_dy / xp.clamp(r_ay.unsqueeze(0), min=1e-12), t_zero))
                    # Build full [B, M] new shares
                    new_sh_full = xp.zeros((B, M), device=dev, dtype=dtype)
                    col_t = xp.tensor(cols_idx, device=dev, dtype=xp.int64)
                    new_sh_full[:, col_t] = new_sh_sub
                    used_x = xp.sum(sel_dx, dim=1)
                    used_y = xp.sum(sel_dy, dim=1)
                    was_open = is_open.clone()
                    wallet_x = xp.where(do_open, tot_x - used_x, wallet_x)
                    wallet_y = xp.where(do_open, xp.clamp(tot_y - used_y - op_cost, min=0.0), wallet_y)
                    cost_y = xp.where(do_open, cost_y + op_cost, cost_y)
                    realized_fee_y = xp.where(do_open, realized_fee_y + pending_fx * px + pending_fy, realized_fee_y)
                    pending_fx = xp.where(do_open, t_zero, pending_fx)
                    pending_fy = xp.where(do_open, t_zero, pending_fy)
                    shares = xp.where(do_open.unsqueeze(1), new_sh_full, shares)
                    rebalances = xp.where(do_open & was_open, rebalances + 1, rebalances)
                    last_act_t = xp.where(do_open, t_ts, last_act_t)
            else:
                avail_y = np.maximum(0.0, tot_y - min_res - op_cost)
                avail_x = tot_x
                max_bid_cap = np.minimum(avail_y, max(0.0, ex_depth))
                dep_y = max_bid_cap[:, None, None] * sub_wy[None, :, :]
                dep_y = np.minimum(dep_y, (obs_ay * max_share)[None, None, :])
                dep_x = avail_x[:, None, None] * sub_wx[None, :, :]
                dep_x = np.minimum(dep_x, (obs_ax * max_share)[None, None, :])
                dep_y = dep_y * (~downtrend)[:, None, None]

                bin_liq_y = obs_ax * obs_bp + obs_ay
                pos_liq_y = dep_x * obs_bp[None, None, :] + dep_y
                part_share = np.where(bin_liq_y[None, None, :] > 0, pos_liq_y / (bin_liq_y[None, None, :] + pos_liq_y), 0.0)
                d_step_vol = (step_vol_y * fee_rate)[:, None]
                abs_offs = np.abs(rel_offs_sub).astype(np.float64)[None, None, :]
                cone_norm = np.maximum(2.0, 2.0 * amp[:, None, None])
                visit_w = np.where(abs_offs <= amp[:, None, None], 1.0, 0.15) / cone_norm
                hit_frac = np.sum(np.where(pos_liq_y > 0, part_share * visit_w, 0.0), axis=2)
                exp_fee = d_step_vol * hit_frac
                stress_move = np.minimum(0.5, 1.5 * amp * (step_ratio - 1.0))[:, None]
                bid_tot = np.sum(dep_y, axis=2)
                ask_tot = np.sum(dep_x, axis=2) * px
                alpha_loss = np.maximum(0.5 * bid_tot * stress_move, 0.25 * ask_tot * stress_move) + op_cost
                term_ratio = np.where(nav_v[:, None] > 1e-9, (ask_tot + bid_tot * 0.3) / nav_v[:, None], 0.0)
                exp_il = 0.25 * (bid_tot + ask_tot) * (stress_move ** 2)
                eff_lam_np = np.where(is_open, lam, seg_lam_np)[:, None]
                cand_util = (exp_fee - exp_il - op_cost) - eff_lam_np * alpha_loss - kap[:, None] * ((term_ratio - tgt[:, None]) ** 2)
                has_dep = (bid_tot + ask_tot) > 1e-6
                cand_util = np.where(has_dep, cand_util, -1e18)
                best_ci = np.argmax(cand_util, axis=1)
                best_u = cand_util[np.arange(B), best_ci]

                eff_margin_np = np.where(is_open, reb_margin_np, open_margin_np)
                can_act = admitted & ((ts - last_act_t) >= seg_cool_np) & (rebalances < max_reb) & (best_u > eff_margin_np)
                pos_tot_liq_np = princ_x * px + princ_y
                dt_bid_exit_np = confirmed_downtrend & is_open & (pos_tot_liq_np > 1e-9) & (princ_y > 0.15 * pos_tot_liq_np)
                must_exit = (stress_flag & is_open) | dt_bid_exit_np
                if np.any(must_exit):
                    wallet_x[must_exit] = tot_x[must_exit]
                    wallet_y[must_exit] = np.maximum(0.0, tot_y[must_exit] - op_cost)
                    cost_y[must_exit] += op_cost
                    realized_fee_y[must_exit] += pending_fx[must_exit] * px + pending_fy[must_exit]
                    pending_fx[must_exit] = 0.0
                    pending_fy[must_exit] = 0.0
                    shares[must_exit] = 0.0
                    last_act_t[must_exit] = ts

                do_open = can_act & (~must_exit) & ((~is_open) | (best_u > reb_margin_np * 2.0))
                if np.any(do_open):
                    rows_idx = np.arange(B)
                    sel_dx = dep_x[rows_idx, best_ci]
                    sel_dy = dep_y[rows_idx, best_ci]
                    new_sh_sub = np.where(
                        obs_ax[None, :] > 0,
                        obs_sup[None, :] * sel_dx / np.maximum(1e-12, obs_ax[None, :]),
                        np.where(obs_ay[None, :] > 0, obs_sup[None, :] * sel_dy / np.maximum(1e-12, obs_ay[None, :]), 0.0),
                    )
                    new_sh_full = np.zeros((B, M), dtype=np.float64)
                    new_sh_full[:, cols_idx] = new_sh_sub
                    used_x = np.sum(sel_dx, axis=1)
                    used_y = np.sum(sel_dy, axis=1)
                    was_open = is_open.copy()
                    wallet_x[do_open] = tot_x[do_open] - used_x[do_open]
                    wallet_y[do_open] = np.maximum(0.0, tot_y[do_open] - used_y[do_open] - op_cost)
                    cost_y[do_open] += op_cost
                    realized_fee_y[do_open] += pending_fx[do_open] * px + pending_fy[do_open]
                    pending_fx[do_open] = 0.0
                    pending_fy[do_open] = 0.0
                    shares[do_open] = new_sh_full[do_open]
                    rebalances[do_open & was_open] += 1
                    last_act_t[do_open] = ts

        p_end = float(data["prices"][-1])
        hodl_end = init_x * p_end + init_y
        if use_torch:
            s_last = d_sup[-1].unsqueeze(0)
            princ_x = xp.sum(xp.where(s_last > 0, shares * d_amt_x[-1].unsqueeze(0) / xp.clamp(s_last, min=1e-12), t_zero), dim=1)
            princ_y = xp.sum(xp.where(s_last > 0, shares * d_amt_y[-1].unsqueeze(0) / xp.clamp(s_last, min=1e-12), t_zero), dim=1)
            end_nav = (wallet_x + princ_x + pending_fx) * p_end + (wallet_y + princ_y + pending_fy)
            alpha_pct = ((end_nav - hodl_end) / init_nav * 100.0).detach().cpu().numpy()
            dd_pct = (max_dd * 100.0).detach().cpu().numpy()
            fees_np = (realized_fee_y + pending_fx * p_end + pending_fy).detach().cpu().numpy()
            reb_np = rebalances.detach().cpu().numpy()
            act_np = active_steps.detach().cpu().numpy()
        else:
            s_last = d_sup[-1][None, :]
            princ_x = np.sum(np.where(s_last > 0, shares * d_amt_x[-1][None, :] / np.maximum(1e-12, s_last), 0.0), axis=1)
            princ_y = np.sum(np.where(s_last > 0, shares * d_amt_y[-1][None, :] / np.maximum(1e-12, s_last), 0.0), axis=1)
            end_nav = (wallet_x + princ_x + pending_fx) * p_end + (wallet_y + princ_y + pending_fy)
            alpha_pct = (end_nav - hodl_end) / init_nav * 100.0
            dd_pct = max_dd * 100.0
            fees_np = realized_fee_y + pending_fx * p_end + pending_fy
            reb_np = rebalances
            act_np = active_steps

        agg_alpha_pct += alpha_pct
        agg_dd_pct = np.maximum(agg_dd_pct, dd_pct)
        agg_fees += fees_np
        agg_rebalances += reb_np
        agg_active_steps += act_np

    n_seg = max(1, used_segs)
    rows: list[dict[str, Any]] = []
    for i, cfg in enumerate(configs):
        mean_alpha = float(agg_alpha_pct[i] / n_seg)
        max_dd_val = float(agg_dd_pct[i])
        active_pct = float(agg_active_steps[i] / max(1, total_steps) * 100.0)
        # Mild bonus for active participation during screening so non-trivial deployment surfaces alongside NO_LP
        screen_score = mean_alpha - 0.5 * max_dd_val
        rows.append(
            {
                "configId": i,
                "isIncumbent": i == 0,
                "overrides": cfg,
                "screenTrainAlphaPct": round(mean_alpha, 6),
                "screenTrainMaxDrawdownPct": round(max_dd_val, 6),
                "screenTrainFeesY": round(float(agg_fees[i]), 6),
                "screenTrainRebalances": int(agg_rebalances[i]),
                "screenTrainActiveLpPct": round(active_pct, 2),
                "screenScore": round(screen_score, 6),
            }
        )
    return rows


def replay_split_exact(
    segments: list[PoolSegment],
    cfg_overrides: dict[str, Any] | None,
    mode: str,
    initial_quote_y: float = 10.0,
    entry: str = "holding",
    record_steps: bool = False,
) -> dict[str, Any]:
    if not segments:
        return {
            "mode": mode,
            "segmentCount": 0,
            "netAlphaPct": None,
            "netAlphaY": None,
            "netPnlPct": None,
            "grossFeeY": None,
            "costY": None,
            "ilInventoryY": None,
            "maxDrawdownPct": None,
            "rebalances": 0,
            "entries": 0,
            "timeInRangePct": None,
            "activeLpPct": None,
            "riskBreaches": 0,
            "score": None,
            "replays": [],
        }
    replays: list[ReplayResult] = []
    for seg in segments:
        if len([s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]) < 2:
            continue
        replays.append(
            replay_segment_exact(
                seg,
                cfg_overrides=cfg_overrides,
                mode=mode,
                initial_quote_y=initial_quote_y,
                entry=entry,
                record_steps=record_steps,
            )
        )
    if not replays:
        return {
            "mode": mode,
            "segmentCount": 0,
            "netAlphaPct": None,
            "netAlphaY": None,
            "netPnlPct": None,
            "grossFeeY": None,
            "costY": None,
            "ilInventoryY": None,
            "maxDrawdownPct": None,
            "rebalances": 0,
            "entries": 0,
            "timeInRangePct": None,
            "activeLpPct": None,
            "riskBreaches": 0,
            "score": None,
            "replays": [],
        }

    n = len(replays)
    mean_alpha_pct = sum(r.net_alpha_pct for r in replays) / n
    max_dd_pct = max(r.max_drawdown_pct for r in replays)
    risk_breaches = sum(r.risk_breaches for r in replays)
    score = mean_alpha_pct - 0.5 * max_dd_pct - 0.5 * risk_breaches
    return {
        "mode": mode,
        "segmentCount": n,
        "netAlphaPct": round(mean_alpha_pct, 6),
        "netAlphaY": round(sum(r.net_alpha_y for r in replays), 6),
        "netPnlPct": round(sum(r.net_pnl_pct for r in replays) / n, 6),
        "grossFeeY": round(sum(r.gross_fee_y for r in replays), 6),
        "costY": round(sum(r.cost_y for r in replays), 6),
        "ilInventoryY": round(sum(r.il_inventory_y for r in replays), 6),
        "maxDrawdownPct": round(max_dd_pct, 6),
        "rebalances": sum(r.rebalances for r in replays),
        "entries": sum(r.entries for r in replays),
        "timeInRangePct": round(sum(r.time_in_range_pct for r in replays) / n, 2),
        "activeLpPct": round(sum(r.active_lp_pct for r in replays) / n, 2),
        "riskBreaches": risk_breaches,
        "score": round(score, 6),
        "replays": replays,
    }


def _strip_replays(summary: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in summary.items() if k != "replays"}


_VERIFY_CTX: dict[str, Any] = {}


def _verify_worker(task: dict[str, Any]) -> dict[str, Any]:
    ctx = _VERIFY_CTX
    train_segs = ctx["train_segs"]
    val_segs = ctx["val_segs"]
    test_segs = ctx["test_segs"]
    initial_quote_y = ctx["initial_quote_y"]
    entry = ctx["entry"]
    kind = task["kind"]
    if kind == "adaptive":
        cid = task["configId"]
        ov = task["overrides"]
        tr = replay_split_exact(train_segs, ov, "adaptive", initial_quote_y=initial_quote_y, entry=entry, record_steps=(cid == 0))
        va = replay_split_exact(val_segs, ov, "adaptive", initial_quote_y=initial_quote_y, entry=entry, record_steps=(cid == 0))
        te = replay_split_exact(test_segs, ov, "adaptive", initial_quote_y=initial_quote_y, entry=entry, record_steps=True) if cid == 0 else None
        return {"kind": "adaptive", "configId": cid, "train": tr, "validation": va, "test": te}
    if kind == "static":
        st_mode = task["mode"]
        return {
            "kind": "static",
            "mode": st_mode,
            "train": _strip_replays(replay_split_exact(train_segs, None, st_mode, initial_quote_y=initial_quote_y, entry=entry)),
            "validation": _strip_replays(replay_split_exact(val_segs, None, st_mode, initial_quote_y=initial_quote_y, entry=entry)),
            "test": _strip_replays(replay_split_exact(test_segs, None, st_mode, initial_quote_y=initial_quote_y, entry=entry)),
        }
    if kind == "challenger_split":
        split_name = task["split"]
        segs = train_segs if split_name == "train" else (val_segs if split_name == "validation" else test_segs)
        return {
            "kind": "challenger_split",
            "split": split_name,
            "result": replay_split_exact(segs, task["overrides"], "adaptive", initial_quote_y=initial_quote_y, entry=entry, record_steps=True),
        }
    raise ValueError(f"Unknown verify task kind: {kind}")


def _run_verify_tasks(tasks: list[dict[str, Any]], workers: int) -> list[dict[str, Any]]:
    eff_workers = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    if eff_workers > 1 and len(tasks) > 1 and "fork" in mp.get_all_start_methods():
        try:
            ctx = mp.get_context("fork")
            with ctx.Pool(processes=min(eff_workers, len(tasks))) as pool:
                return pool.map(_verify_worker, tasks)
        except Exception:
            pass
    return [_verify_worker(t) for t in tasks]


def run_gpu_sweep(
    train_segs: list[PoolSegment],
    val_segs: list[PoolSegment],
    test_segs: list[PoolSegment],
    initial_quote_y: float = 10.0,
    entry: str = "holding",
    device_request: str = "auto",
    max_configs: int = 256,
    top_k: int = 12,
    seed: int = 42,
    logger: Any = None,
    workers: int = 0,
) -> dict[str, Any]:
    device, device_info = select_device(device_request)
    configs = generate_parameter_grid(max_configs=max_configs, seed=seed)

    t0 = time.perf_counter()
    screen_rows = screen_configs_gpu(
        train_segs,
        configs,
        initial_quote_y=initial_quote_y,
        entry=entry,
        device=device,
    )
    screen_ms = (time.perf_counter() - t0) * 1000.0
    if logger:
        logger.log(
            "GPU_SCREEN_DONE",
            f"Screened {len(configs)} configs on {device_info['backend']} ({device_info.get('gpuName') or 'CPU'}) in {screen_ms:.1f} ms",
            {"configs": len(configs), "screenMs": round(screen_ms, 2), **device_info},
        )

    # Always include Incumbent (id=0), plus top_k unique by screenScore (prefer active configs if tied)
    ranked_screen = sorted(
        screen_rows,
        key=lambda r: (r["screenScore"], 1 if r["screenTrainActiveLpPct"] > 0 else 0, -r["configId"]),
        reverse=True,
    )
    selected_ids = [0]
    for r in ranked_screen:
        if r["configId"] not in selected_ids:
            selected_ids.append(r["configId"])
        if len(selected_ids) >= min(len(configs), max(2, top_k + 1)):
            break

    t1 = time.perf_counter()
    verified_rows: list[dict[str, Any]] = []
    incumbent_bundle: dict[str, Any] | None = None
    best_train_challenger: dict[str, Any] | None = None
    screen_by_id = {r["configId"]: r for r in screen_rows}

    _VERIFY_CTX.clear()
    _VERIFY_CTX.update(
        {
            "train_segs": train_segs,
            "val_segs": val_segs,
            "test_segs": test_segs,
            "initial_quote_y": initial_quote_y,
            "entry": entry,
        }
    )
    try:
        batch_tasks: list[dict[str, Any]] = [
            {"kind": "adaptive", "configId": cid, "overrides": configs[cid]}
            for cid in selected_ids
        ] + [
            {"kind": "static", "mode": st_mode}
            for st_mode in ("no_lp", "spot", "curve", "bid_ask")
        ]
        batch_outputs = _run_verify_tasks(batch_tasks, workers=workers)

        adaptive_results = [o for o in batch_outputs if o["kind"] == "adaptive"]
        static_controls: dict[str, Any] = {
            o["mode"]: {"train": o["train"], "validation": o["validation"], "test": o["test"]}
            for o in batch_outputs
            if o["kind"] == "static"
        }

        for out_item in adaptive_results:
            cid = out_item["configId"]
            ov = configs[cid]
            tr = out_item["train"]
            va = out_item["validation"]
            te = out_item["test"]
            row = {
                "configId": cid,
                "isIncumbent": cid == 0,
                "overrides": ov,
                "screen": screen_by_id[cid],
                "train": _strip_replays(tr),
                "validation": _strip_replays(va),
                "test": _strip_replays(te) if te is not None else None,
            }
            verified_rows.append(row)
            if cid == 0:
                incumbent_bundle = {"row": row, "train": tr, "validation": va, "test": te}
            else:
                inc_tr_score = incumbent_bundle["train"]["score"] if incumbent_bundle is not None else None
                inc_tr_dd = float((incumbent_bundle["train"].get("maxDrawdownPct") or 0.0) if incumbent_bundle is not None else 0.0)
                tr_dd = float(tr.get("maxDrawdownPct") or 0.0)
                min_score_delta = 0.03 if max_configs > 16 else 1e-4
                train_ok = (
                    tr["score"] is not None
                    and inc_tr_score is not None
                    and tr["riskBreaches"] <= incumbent_bundle["train"]["riskBreaches"]
                    and tr_dd <= inc_tr_dd + 1.5
                    and tr["score"] > inc_tr_score + min_score_delta
                )
                has_val = (
                    incumbent_bundle is not None
                    and incumbent_bundle["validation"]["segmentCount"] > 0
                    and incumbent_bundle["validation"]["score"] is not None
                )
                inc_va_score = incumbent_bundle["validation"]["score"] if has_val else None
                inc_va_dd = float((incumbent_bundle["validation"].get("maxDrawdownPct") or 0.0) if has_val else 0.0)
                inc_va_alpha = float((incumbent_bundle["validation"].get("netAlphaPct") or 0.0) if has_val else 0.0)
                va_dd = float(va.get("maxDrawdownPct") or 0.0)
                va_alpha = float(va.get("netAlphaPct") or 0.0)
                val_ok = (
                    not has_val
                    or (
                        va["score"] is not None
                        and va["riskBreaches"] <= incumbent_bundle["validation"]["riskBreaches"]
                        and va_dd <= inc_va_dd + 1.5
                        and va["score"] > inc_va_score + min_score_delta
                        and (max_configs <= 16 or va_alpha > max(0.02, inc_va_alpha))
                    )
                )
                if train_ok and val_ok:
                    tr_gain = float(tr["score"] - inc_tr_score)
                    va_gain = float(va["score"] - inc_va_score) if has_val else tr_gain
                    robust_rank = (0.65 * min(tr_gain, va_gain) + 0.35 * va_gain, va_gain, tr_gain)
                    row["_robustRank"] = robust_rank
                    if best_train_challenger is None or robust_rank > best_train_challenger.get("_robustRank", (-1e9, -1e9, -1e9)):
                        best_train_challenger = row

        # Evaluate Frozen Test + step traces in parallel on the single Train+Validation-gated challenger
        challenger_bundle: dict[str, Any] | None = None
        if best_train_challenger is not None:
            cov = best_train_challenger["overrides"]
            ch_tasks = [
                {"kind": "challenger_split", "split": sp, "overrides": cov}
                for sp in ("train", "validation", "test")
            ]
            ch_out = {o["split"]: o["result"] for o in _run_verify_tasks(ch_tasks, workers=workers)}
            te_ch = ch_out["test"]
            best_train_challenger["test"] = _strip_replays(te_ch)
            challenger_bundle = {
                "row": best_train_challenger,
                "train": ch_out["train"],
                "validation": ch_out["validation"],
                "test": te_ch,
            }
    finally:
        _VERIFY_CTX.clear()

    verify_ms = (time.perf_counter() - t1) * 1000.0
    eff_workers = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    if logger:
        logger.log(
            "EXACT_VERIFY_DONE",
            f"Verified {len(verified_rows)} configs + static controls in {verify_ms:.1f} ms (workers={eff_workers})",
            {"verifiedCount": len(verified_rows), "verifyMs": round(verify_ms, 2), "workers": eff_workers},
        )

    return {
        "deviceInfo": device_info,
        "timingMs": {"gpuScreenMs": round(screen_ms, 2), "exactVerifyMs": round(verify_ms, 2)},
        "totalScreened": len(configs),
        "screenRows": screen_rows,
        "verifiedRows": verified_rows,
        "incumbent": incumbent_bundle,
        "challenger": challenger_bundle,
        "staticControls": static_controls,
    }
