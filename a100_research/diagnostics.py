"""Hindsight Oracle upper bounds, O01-O07 algorithm ablations, and feasibility verdict."""

from __future__ import annotations

from bisect import bisect_left
from collections import Counter, defaultdict
import math
from typing import Any

from .engine import (
    DEFAULTS,
    ReplayResult,
    bin_id as calc_bin_id,
    classify,
    config as build_config,
    empirical_forecast,
    price as calc_price,
    reference,
    replay_segment_exact,
    weights as shape_weights,
)
from .ledger import (
    LedgerError,
    PaperLedger,
    interval_fees,
    principal_for_shares,
    proportional_share,
    raw_to_human,
    scaled_float,
)
from .warehouse import PoolDataset, PoolSegment, PoolSnapshot


def _eval_fixed_window_exact(
    snaps: list[PoolSnapshot],
    shape: str,
    width: int,
    dx: int,
    dy: int,
    init_x_raw: int,
    init_y_raw: int,
    op_cost_quote: float,
    max_bin_share: float,
    min_quote_reserve: float,
) -> tuple[bool, float, float, float]:
    """Evaluate a single fixed-range deployment over snaps[0..end] with exact integer accounting."""
    s0 = snaps[0]
    p0 = float(s0.price_human)
    init_nav = raw_to_human(init_y_raw, dy) + raw_to_human(init_x_raw, dx) * p0
    cost_raw = scaled_float(op_cost_quote, dy, ceil=True)
    res_raw = scaled_float(min_quote_reserve, dy, ceil=True)
    if init_y_raw < cost_raw + res_raw:
        return False, 0.0, 0.0, 0.0

    avail_y_raw = init_y_raw - cost_raw - res_raw
    avail_x_raw = init_x_raw
    bid_bins = [
        b for b in sorted(s0.bins.values(), key=lambda x: x.bin_id, reverse=True)
        if b.bin_id < s0.active_id and b.amount_y_raw > 0 and b.amount_x_raw == 0 and b.liquidity_supply_raw > 0 and not b.has_active_orders
    ][:width]
    ask_bins = [
        b for b in sorted(s0.bins.values(), key=lambda x: x.bin_id)
        if b.bin_id > s0.active_id and b.amount_x_raw > 0 and b.amount_y_raw == 0 and b.liquidity_supply_raw > 0 and not b.has_active_orders
    ][:width]

    wb = shape_weights(len(bid_bins), shape, 0.5, 0.0) if bid_bins else []
    wa = shape_weights(len(ask_bins), shape, 0.5, 0.0) if ask_bins else []

    shares: list[tuple[int, int]] = []
    used_x_raw = 0
    used_y_raw = 0
    princ_x_raw = 0
    princ_y_raw = 0

    for b, w in zip(bid_bins, wb):
        dy_bin = min(int(avail_y_raw * w), int(b.amount_y_raw * max_bin_share))
        if dy_bin <= 0:
            continue
        try:
            alloc = proportional_share(b, 0, dy_bin, s0.active_id, max_bin_share=max_bin_share)
            shares.append((b.bin_id, alloc.share_raw))
            used_y_raw += alloc.deposit_y_raw - alloc.rounding_dust_y_raw
            princ_y_raw += alloc.opening_principal_y_raw
        except LedgerError:
            continue

    for b, w in zip(ask_bins, wa):
        dx_bin = min(int(avail_x_raw * w), int(b.amount_x_raw * max_bin_share))
        if dx_bin <= 0:
            continue
        try:
            alloc = proportional_share(b, dx_bin, 0, s0.active_id, max_bin_share=max_bin_share)
            shares.append((b.bin_id, alloc.share_raw))
            used_x_raw += alloc.deposit_x_raw - alloc.rounding_dust_x_raw
            princ_x_raw += alloc.opening_principal_x_raw
        except LedgerError:
            continue

    if not shares:
        return False, 0.0, 0.0, 0.0

    rem_x_raw = init_x_raw - used_x_raw
    rem_y_raw = init_y_raw - cost_raw - used_y_raw
    acc_growth: dict[int, tuple[int, int]] = {bid: (0, 0) for bid, _ in shares}
    fee_x_raw = 0
    fee_y_raw = 0
    prev = s0
    for cur in snaps[1:]:
        try:
            fee_x_raw, fee_y_raw, acc_growth = interval_fees(prev.bins, cur.bins, shares, acc_growth)
            princ_x_raw, princ_y_raw = principal_for_shares(cur.bins, shares)
        except LedgerError:
            pass
        prev = cur

    p_end = float(snaps[-1].price_human)
    end_nav = (
        raw_to_human(rem_x_raw + princ_x_raw + fee_x_raw, dx) * p_end
        + raw_to_human(rem_y_raw + princ_y_raw + fee_y_raw, dy)
    )
    hodl_nav = raw_to_human(init_x_raw, dx) * p_end + raw_to_human(init_y_raw, dy)
    alpha_y = end_nav - hodl_nav
    gross_fee_y = raw_to_human(fee_x_raw, dx) * p_end + raw_to_human(fee_y_raw, dy)
    return True, alpha_y, gross_fee_y, raw_to_human(cost_raw, dy)


def compute_oracle_bounds(
    segments: list[PoolSegment],
    initial_quote_y: float = 10.0,
    entry: str = "holding",
    window_seconds: int = 900,
) -> dict[str, Any]:
    """Compute hindsight Static Oracle and Dynamic Windowed Oracle upper bounds."""
    if not segments:
        return {"available": False, "staticOracleAlphaPct": None, "dynamicOracleAlphaPct": None}

    op_cost = float(DEFAULTS["operationCostSol"])
    max_share = float(DEFAULTS["maxBinShare"])
    min_res = min(1.0, initial_quote_y * 0.1)

    static_best_alphas: list[float] = []
    static_best_desc: list[dict[str, Any]] = []
    dyn_alphas: list[float] = []
    dyn_fees: list[float] = []
    dyn_costs: list[float] = []
    dyn_win_count = 0
    dyn_active_wins = 0

    for seg in segments:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if len(snaps) < 3:
            continue
        p0 = float(snaps[0].price_human)
        dx, dy = seg.decimals_x, seg.decimals_y
        if entry == "holding":
            ix = scaled_float((initial_quote_y * 0.5) / p0, dx)
            iy = scaled_float(initial_quote_y * 0.5, dy)
        else:
            ix = 0
            iy = scaled_float(initial_quote_y, dy)
        init_nav = raw_to_human(iy, dy) + raw_to_human(ix, dx) * p0

        # Static hindsight oracle
        best_stat = (0.0, "NO_LP", 0, 0.0)
        for sh in ("spot", "curve", "bid_ask"):
            for w in (1, 2, 4, 8, 12):
                ok, al, gf, _ = _eval_fixed_window_exact(snaps, sh, w, dx, dy, ix, iy, op_cost, max_share, min_res)
                if ok and al > best_stat[0]:
                    best_stat = (al, sh, w, gf)
        static_best_alphas.append((best_stat[0] / init_nav * 100.0) if init_nav > 0 else 0.0)
        static_best_desc.append({"shape": best_stat[1], "width": best_stat[2], "alphaY": round(best_stat[0], 6), "grossFeeY": round(best_stat[3], 6)})

        # Dynamic windowed hindsight oracle (evaluate both 900s and 3600s horizons to avoid penalizing steady low-step pools)
        best_cand_tuple: tuple[float, float, float, int, int] | None = None
        for cand_win_sec in sorted({window_seconds, max(window_seconds, 3600)}):
            windows: list[list[PoolSnapshot]] = []
            cur_win: list[PoolSnapshot] = []
            for s in snaps:
                if cur_win and (s.t - cur_win[0].t >= cand_win_sec) and len(cur_win) >= 3:
                    windows.append(cur_win)
                    cur_win = [cur_win[-1], s]
                else:
                    cur_win.append(s)
            if len(cur_win) >= 2:
                windows.append(cur_win)

            c_alpha = 0.0
            c_fee = 0.0
            c_cost = 0.0
            c_wins = 0
            c_act = 0
            for win in windows:
                c_wins += 1
                pw = float(win[0].price_human)
                wx = scaled_float((init_nav * 0.5) / pw, dx) if entry == "holding" else 0
                wy = scaled_float(init_nav * 0.5, dy) if entry == "holding" else scaled_float(init_nav, dy)
                best_w = (0.0, 0.0, 0.0, False)
                for sh in ("spot", "curve", "bid_ask"):
                    for w in (1, 2, 4, 8):
                        ok, al, gf, ct = _eval_fixed_window_exact(win, sh, w, dx, dy, wx, wy, op_cost, max_share, min_res)
                        if ok and al > best_w[0]:
                            best_w = (al, gf, ct, True)
                c_alpha += best_w[0]
                c_fee += best_w[1]
                c_cost += best_w[2]
                if best_w[3]:
                    c_act += 1
            cand_tup = (c_alpha, c_fee, c_cost, c_wins, c_act)
            if best_cand_tuple is None or cand_tup[0] > best_cand_tuple[0]:
                best_cand_tuple = cand_tup

        assert best_cand_tuple is not None
        seg_dyn_alpha, seg_dyn_fee, seg_dyn_cost, seg_wins, seg_act = best_cand_tuple
        dyn_win_count += seg_wins
        dyn_active_wins += seg_act
        dyn_alphas.append((seg_dyn_alpha / init_nav * 100.0) if init_nav > 0 else 0.0)
        dyn_fees.append(seg_dyn_fee)
        dyn_costs.append(seg_dyn_cost)

    if not static_best_alphas:
        return {"available": False, "staticOracleAlphaPct": None, "dynamicOracleAlphaPct": None}

    return {
        "available": True,
        "windowSeconds": window_seconds,
        "staticOracleAlphaPct": round(sum(static_best_alphas) / len(static_best_alphas), 6),
        "staticOracleExamples": static_best_desc,
        "dynamicOracleAlphaPct": round(sum(dyn_alphas) / len(dyn_alphas), 6),
        "dynamicOracleGrossFeeY": round(sum(dyn_fees), 6),
        "dynamicOracleCostY": round(sum(dyn_costs), 6),
        "dynamicOracleActiveWindowRatio": round(dyn_active_wins / max(1, dyn_win_count), 4),
    }


def _extract_empirical_paths(
    train_segs: list[PoolSegment],
    horizon_sec: int = 480,
    steps: int = 8,
) -> list[list[int]]:
    """Build quantile bin-offset paths from Train snapshots (strictly in-sample)."""
    paths_by_end: list[tuple[int, list[int]]] = []
    for seg in train_segs:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if len(snaps) < steps + 1:
            continue
        times = [s.t for s in snaps]
        for i, s0 in enumerate(snaps[:-1]):
            target_end = s0.t + horizon_sec
            if target_end > times[-1]:
                break
            path: list[int] = []
            for k in range(1, steps + 1):
                tk = s0.t + int(round(horizon_sec * k / steps))
                j = min(len(snaps) - 1, bisect_left(times, tk))
                path.append(snaps[j].active_id - s0.active_id)
            paths_by_end.append((path[-1], path))
    if len(paths_by_end) < 5:
        return []
    paths_by_end.sort(key=lambda x: x[0])
    n = len(paths_by_end)
    quantiles = (0.05, 0.25, 0.50, 0.75, 0.95)
    return [paths_by_end[min(n - 1, int(q * (n - 1)))][1] for q in quantiles]


def _swap_markout_bps(
    segments: list[PoolSegment],
    markout_seconds: int = 30,
    max_age_seconds: int = 120,
) -> dict[str, Any]:
    """Compute realized LP-side markout bps for decoded swaps using causal future snapshots."""
    bid_bps: list[float] = []  # LP_BUY (X_TO_Y)
    ask_bps: list[float] = []  # LP_SELL (Y_TO_X)
    for seg in segments:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if not snaps or not seg.swaps:
            continue
        snap_times = [s.t for s in snaps]
        scale_x = 10.0 ** seg.decimals_x
        scale_y = 10.0 ** seg.decimals_y
        for sw in seg.swaps:
            if sw.amount_in_raw <= 0 or sw.amount_out_raw <= 0:
                continue
            target_t = sw.block_time + markout_seconds
            idx = bisect_left(snap_times, target_t)
            if idx >= len(snaps):
                continue
            fut = snaps[idx]
            if fut.t - target_t > max_age_seconds or fut.slot <= sw.slot:
                continue
            p_fut = float(fut.price_human)
            if sw.direction == "X_TO_Y":
                # User sold X for Y -> LP bought X
                x_amt = sw.amount_in_raw / scale_x
                y_amt = sw.amount_out_raw / scale_y
                if x_amt <= 0:
                    continue
                p_exec = y_amt / x_amt
                bid_bps.append((p_fut - p_exec) / p_exec * 10000.0)
            else:
                # User bought X with Y -> LP sold X
                y_amt = sw.amount_in_raw / scale_y
                x_amt = sw.amount_out_raw / scale_x
                if x_amt <= 0:
                    continue
                p_exec = y_amt / x_amt
                ask_bps.append((p_exec - p_fut) / p_exec * 10000.0)
    return {
        "markoutSeconds": markout_seconds,
        "lpBidCount": len(bid_bps),
        "lpBidMeanMarkoutBps": round(sum(bid_bps) / len(bid_bps), 2) if bid_bps else None,
        "lpAskCount": len(ask_bps),
        "lpAskMeanMarkoutBps": round(sum(ask_bps) / len(ask_bps), 2) if ask_bps else None,
    }


def run_ablation_diagnostics(
    dataset: PoolDataset,
    train_segs: list[PoolSegment],
    val_segs: list[PoolSegment],
    test_segs: list[PoolSegment],
    sweep_out: dict[str, Any],
    initial_quote_y: float = 10.0,
    entry: str = "holding",
) -> dict[str, Any]:
    """Run Oracle bounds + O01-O07 algorithm ablation diagnostics on Val+Test."""
    oos_segs = val_segs + test_segs
    oracle = compute_oracle_bounds(oos_segs or train_segs, initial_quote_y=initial_quote_y, entry=entry)

    inc = sweep_out["incumbent"]
    chal = sweep_out["challenger"]
    focus_bundle = chal if chal is not None else inc
    focus_ov = focus_bundle["row"]["overrides"] if focus_bundle else {}

    # O01: Empirical vs Synthetic 5-path ablation on OOS
    emp_paths = _extract_empirical_paths(
        train_segs,
        horizon_sec=int(focus_ov.get("forecastHorizonSeconds", DEFAULTS["forecastHorizonSeconds"])),
        steps=int(DEFAULTS["forecastSteps"]),
    )
    o01_emp_alpha = None
    o01_syn_alpha = None
    if oos_segs and emp_paths:
        if focus_bundle:
            syn_replays = []
            for sk in ("validation", "test"):
                sp = focus_bundle.get(sk)
                if sp and sp.get("replays"):
                    syn_replays.extend(sp["replays"])
        else:
            syn_replays = []
        if not syn_replays:
            syn_replays = [
                replay_segment_exact(s, cfg_overrides=focus_ov, mode="adaptive", initial_quote_y=initial_quote_y, entry=entry, record_steps=False)
                for s in oos_segs if len(s.snapshots) >= 2
            ]
        emp_res = [
            replay_segment_exact(
                s,
                cfg_overrides=focus_ov,
                mode="adaptive",
                initial_quote_y=initial_quote_y,
                entry=entry,
                forecast_fn=lambda st, cf: empirical_forecast(st, cf, emp_paths),
                record_steps=False,
            )
            for s in oos_segs if len(s.snapshots) >= 2
        ]
        if syn_replays and emp_res:
            o01_syn_alpha = round(sum(r.net_alpha_pct for r in syn_replays) / len(syn_replays), 6)
            o01_emp_alpha = round(sum(r.net_alpha_pct for r in emp_res) / len(emp_res), 6)

    # Realized forward return dispersion vs synthetic forecast horizon
    realized_hor_rets: list[float] = []
    hor = int(focus_ov.get("forecastHorizonSeconds", DEFAULTS["forecastHorizonSeconds"]))
    for seg in (oos_segs or train_segs):
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        times = [s.t for s in snaps]
        for s0 in snaps:
            j = bisect_left(times, s0.t + hor)
            if j < len(snaps):
                realized_hor_rets.append(math.log(float(snaps[j].price_human) / float(s0.price_human)))
    realized_hor_vol = math.sqrt(sum(r * r for r in realized_hor_rets) / len(realized_hor_rets)) if realized_hor_rets else None

    # O02: Regime breakdown from focus replay step_logs
    regime_stats: dict[str, dict[str, Any]] = {}
    action_totals: Counter[str] = Counter()
    rejection_totals: Counter[str] = Counter()
    fee_pairs: list[tuple[float, float]] = []
    regime_switches = 0

    oos_replays: list[ReplayResult] = []
    if focus_bundle:
        for split_key in ("validation", "test"):
            sp = focus_bundle.get(split_key)
            if sp and sp.get("replays"):
                oos_replays.extend(sp["replays"])
        if not oos_replays and focus_bundle.get("train", {}).get("replays"):
            oos_replays.extend(focus_bundle["train"]["replays"])

    reg_counts: Counter[str] = Counter()
    reg_active_lp: Counter[str] = Counter()
    reg_step_alpha_deltas: defaultdict[str, list[float]] = defaultdict(list)

    for rep in oos_replays:
        for ak, av in rep.action_counts.items():
            action_totals[ak] += av
        for rk, rv in rep.rejection_counts.items():
            rejection_totals[rk] += rv
        fee_pairs.extend(rep.forecast_vs_realized_fees)
        prev_reg = None
        prev_alpha = None
        for sl in rep.step_logs:
            reg = sl["regime"]
            reg_counts[reg] += 1
            if sl["action"] != "NO_LP":
                reg_active_lp[reg] += 1
            if prev_reg is not None and reg != prev_reg:
                regime_switches += 1
            if prev_alpha is not None and prev_reg is not None:
                reg_step_alpha_deltas[prev_reg].append(sl["alpha_y"] - prev_alpha)
            prev_reg = reg
            prev_alpha = sl["alpha_y"]

    total_reg_steps = max(1, sum(reg_counts.values()))
    for reg, cnt in sorted(reg_counts.items()):
        deltas = reg_step_alpha_deltas[reg]
        regime_stats[reg] = {
            "steps": cnt,
            "sharePct": round(cnt / total_reg_steps * 100.0, 2),
            "sumStepAlphaDeltaY": round(sum(deltas), 6) if deltas else 0.0,
        }

    # O03/O05: Predicted vs realized fee bias
    fee_diag: dict[str, Any] = {"sampleCount": len(fee_pairs), "meanPredictedFeeY": None, "meanRealizedFeeY": None, "biasRatio": None}
    if fee_pairs:
        mp = sum(p for p, _ in fee_pairs) / len(fee_pairs)
        mr = sum(r for _, r in fee_pairs) / len(fee_pairs)
        fee_diag = {
            "sampleCount": len(fee_pairs),
            "meanPredictedFeeY": round(mp, 6),
            "meanRealizedFeeY": round(mr, 6),
            "biasRatio": round((mp - mr) / max(1e-9, abs(mr)), 4),
        }

    # O07: Markout from raw swaps
    markout_diag = _swap_markout_bps(oos_segs or train_segs)

    # Attribution summary on OOS
    oos_attr = {"grossFeeY": 0.0, "ilInventoryY": 0.0, "costY": 0.0, "netAlphaY": 0.0}
    if oos_replays:
        oos_attr = {
            "grossFeeY": round(sum(r.gross_fee_y for r in oos_replays), 6),
            "ilInventoryY": round(sum(r.il_inventory_y for r in oos_replays), 6),
            "costY": round(sum(r.cost_y for r in oos_replays), 6),
            "netAlphaY": round(sum(r.net_alpha_y for r in oos_replays), 6),
        }

    return {
        "oracle": oracle,
        "o01PathModel": {
            "empiricalPathCount": len(emp_paths),
            "synthetic5PathOosAlphaPct": o01_syn_alpha,
            "empiricalOosAlphaPct": o01_emp_alpha,
            "empiricalGainPct": round(o01_emp_alpha - o01_syn_alpha, 6) if (o01_emp_alpha is not None and o01_syn_alpha is not None) else None,
            "realizedHorizonLogVol": round(realized_hor_vol, 6) if realized_hor_vol is not None else None,
        },
        "o02RegimeDetection": {
            "regimeSwitches": regime_switches,
            "byRegime": regime_stats,
        },
        "o03O05FeeForecast": fee_diag,
        "o04O06ActionsAndRejections": {
            "actionCounts": dict(action_totals),
            "topRejectionReasons": dict(rejection_totals.most_common(10)),
        },
        "o07SwapMarkout": markout_diag,
        "oosAttribution": oos_attr,
    }


def classify_feasibility_verdict(
    dataset: PoolDataset,
    train_segs: list[PoolSegment],
    val_segs: list[PoolSegment],
    test_segs: list[PoolSegment],
    sweep_out: dict[str, Any],
    diagnostics: dict[str, Any],
) -> dict[str, Any]:
    """Produce deterministic feasibility verdict distinguishing data, economics, parameter, and algorithm issues."""
    audit = dataset.audit
    snap_cnt = int(audit.get("snapshotCount", 0))
    cov = float(audit.get("estimatedCoverageRatio", 0.0))
    if snap_cnt < 30 or cov < 0.40 or not train_segs or not val_segs or not test_segs:
        return {
            "verdictCode": "INSUFFICIENT_DATA_OR_COVERAGE",
            "verdictTitleZh": "样本不足或覆盖率过低，暂无法给出可靠性结论",
            "confidence": "LOW",
            "primaryBottlenecks": ["INSUFFICIENT_SNAPSHOTS_OR_SPLITS"],
            "recommendations": [
                "继续前向采集以覆盖更多完整 UTC 日与不同市场行情，确保 Train/Validation/Test 均有足够连续样本。",
                "检查采集器质量报告，排查 RPC 断档与未解码交易。",
            ],
        }

    oracle = diagnostics["oracle"]
    dyn_oracle_alpha = oracle.get("dynamicOracleAlphaPct")
    stat_oracle_alpha = oracle.get("staticOracleAlphaPct")
    best_oracle = max(
        x for x in (dyn_oracle_alpha, stat_oracle_alpha, 0.0) if x is not None
    )

    inc_row_pre = (sweep_out.get("incumbent") or {}).get("row") or {}
    chal_row_pre = ((sweep_out.get("challenger") or {}).get("row")) or {}
    static_pre = sweep_out.get("staticControls") or {}
    realized_candidates = [
        (inc_row_pre.get("test") or {}).get("netAlphaPct"),
        (chal_row_pre.get("test") or {}).get("netAlphaPct"),
        *(
            ((static_pre.get(m) or {}).get("test") or {}).get("netAlphaPct")
            for m in ("spot", "curve", "bid_ask")
        ),
    ]
    best_realized_test_alpha = max((float(x) for x in realized_candidates if isinstance(x, (int, float))), default=0.0)

    if oracle.get("available") and best_oracle <= 0.05 and best_realized_test_alpha <= 0.05:
        return {
            "verdictCode": "POOL_ECONOMICS_UNFAVORABLE",
            "verdictTitleZh": "池子经济性不理想（事后最优上界亦无正超额收益）",
            "confidence": "HIGH",
            "primaryBottlenecks": ["NEGATIVE_OR_NEGLIGIBLE_ORACLE_ALPHA"],
            "recommendations": [
                f"当前池 {dataset.pool} 在样本窗内事后动态上界 Net Alpha 仅为 {best_oracle:.4f}%，手续费无法有效覆盖无常损失与操作成本。",
                "这既不是调参问题也不是单纯算法缺陷，建议优先评估换池或等待高换手震荡行情再测试。",
            ],
        }

    inc_row = sweep_out["incumbent"]["row"]
    chal_bundle = sweep_out["challenger"]
    chal_row = chal_bundle["row"] if chal_bundle else None

    def _num(val: Any, default: float) -> float:
        return float(val) if val is not None else default

    inc_val = _num(inc_row["validation"]["netAlphaPct"], 0.0)
    inc_test = _num(inc_row["test"]["netAlphaPct"], 0.0)
    inc_val_score = _num(inc_row["validation"]["score"], -1e9)
    inc_test_score = _num(inc_row["test"]["score"], -1e9)

    static_controls = sweep_out["staticControls"]
    best_static_val = max(
        _num(static_controls[m]["validation"]["score"], -1e9) for m in ("no_lp", "spot", "curve", "bid_ask")
    )
    best_static_test = max(
        _num(static_controls[m]["test"]["score"], -1e9) for m in ("no_lp", "spot", "curve", "bid_ask")
    )

    if chal_row is not None:
        c_val = _num(chal_row["validation"]["netAlphaPct"], 0.0)
        c_test = _num(chal_row["test"]["netAlphaPct"], 0.0)
        c_val_score = _num(chal_row["validation"]["score"], -1e9)
        c_test_score = _num(chal_row["test"]["score"], -1e9)
        c_val_breach = chal_row["validation"]["riskBreaches"]
        c_test_breach = chal_row["test"]["riskBreaches"]
        inc_val_breach = inc_row["validation"]["riskBreaches"]
        inc_test_breach = inc_row["test"]["riskBreaches"]

        beats_inc = (c_val_score > inc_val_score + 1e-4) and (c_test_score > inc_test_score + 1e-4)
        no_extra_risk = (c_val_breach <= inc_val_breach) and (c_test_breach <= inc_test_breach)
        positive_oos = (c_val > 0.02) and (c_test > 0.02)
        beats_static = (c_val_score >= best_static_val - 1e-4) and (c_test_score >= best_static_test - 1e-4)

        if positive_oos and beats_inc and no_extra_risk and beats_static:
            return {
                "verdictCode": "PARAM_ADAPTATION_FEASIBLE",
                "verdictTitleZh": "参数适配可行（样本外 Net Alpha 为正且跑赢基线与静态对照）",
                "confidence": "MEDIUM" if snap_cnt < 300 else "HIGH",
                "primaryBottlenecks": [],
                "recommendations": [
                    f"推荐将 best_tuning.json 中的参数回填至本地 Paper 实验做前向验证（Val Net Alpha: {c_val:+.4f}%, Test Net Alpha: {c_test:+.4f}%）。",
                    "注意在本地实跑前严格保持相同风控预算，继续观察后续真实 Slot 表现。",
                ],
            }

    # Check if incumbent itself already works well
    if inc_val > 0.02 and inc_test > 0.02 and inc_val_score >= best_static_val and inc_test_score >= best_static_test:
        return {
            "verdictCode": "PARAM_ADAPTATION_FEASIBLE",
            "verdictTitleZh": "当前默认参数已具备样本外正超额收益（无需大幅调参）",
            "confidence": "MEDIUM" if snap_cnt < 300 else "HIGH",
            "primaryBottlenecks": [],
            "recommendations": [
                f"默认参数在 Val ({inc_val:+.4f}%) 和 Test ({inc_test:+.4f}%) 均跑赢静态对照，可直接以默认参数继续积累前向实测。",
            ],
        }

    # Otherwise: Oracle has positive alpha, but parameter tuning did not produce reliable OOS win -> Algorithm Bottleneck
    bottlenecks: list[str] = []
    recs: list[str] = []

    o01 = diagnostics["o01PathModel"]
    if o01.get("empiricalGainPct") is not None and o01["empiricalGainPct"] > 0.02:
        bottlenecks.append("O01_SYNTHETIC_PATH_MISCALIBRATION")
        recs.append(
            f"O01 路径模型瓶颈：将 5 条固定等权路径替换为训练集经验条件路径后，样本外 Alpha 提升 {o01['empiricalGainPct']:+.4f}%。"
        )

    o03 = diagnostics["o03O05FeeForecast"]
    if o03.get("biasRatio") is not None and abs(o03["biasRatio"]) > 0.5:
        bottlenecks.append("O03_O05_FEE_FORECAST_BIAS")
        recs.append(
            f"O03/O05 手续费预测偏差显著（预测均值 {o03['meanPredictedFeeY']} vs 实测 {o03['meanRealizedFeeY']}，偏差率 {o03['biasRatio']:.1%}），需校准条件成交量与流动性参与率模型。"
        )

    o04 = diagnostics["o04O06ActionsAndRejections"]
    rejs = o04.get("topRejectionReasons", {})
    if rejs.get("PAPER_SHARE_NONPROPORTIONAL_DEPOSIT", 0) > 0:
        bottlenecks.append("O04_ACTIVE_BIN_PROPORTIONAL_REJECTION")
        recs.append("O04 候选映射瓶颈：部分带 Active Bin 权重方案因整数比例检查被拒绝，需改进 Active Bin 比例适配。")
    if rejs.get("BASELINE_WINS_OR_MARGIN", 0) > 10 and (inc_row["test"]["activeLpPct"] or 0.0) < 20.0:
        bottlenecks.append("O06_CONSERVATIVE_ENTRY_OR_CHURN_GATE")
        recs.append("O06 准入/改善门槛偏保守：大量快照停留在 NO_LP，建议放宽或动态化 minImprovementSol/uncertaintySol 模型。")

    o02 = diagnostics["o02RegimeDetection"]
    if o02.get("regimeSwitches", 0) > max(5, snap_cnt // 20):
        bottlenecks.append("O02_REGIME_INSTABILITY")
        recs.append(f"O02 市场状态切换频繁（OOS 切换 {o02['regimeSwitches']} 次），建议引入多时间尺度与时间归一化特征。")

    o07 = diagnostics["o07SwapMarkout"]
    bid_mk = o07.get("lpBidMeanMarkoutBps")
    ask_mk = o07.get("lpAskMeanMarkoutBps")
    if (bid_mk is not None and bid_mk < -20.0) or (ask_mk is not None and ask_mk < -20.0):
        bottlenecks.append("O07_ADVERSE_SELECTION_TOXIC_FLOW")
        recs.append(f"O07 逆向选择显著（Bid Markout: {bid_mk} bps, Ask Markout: {ask_mk} bps），被动流动性被知情流消耗，需加入毒性防御惩罚。")

    if not bottlenecks:
        bottlenecks.append("O01_O06_ALGORITHMIC_STRUCTURE_GAP")
        recs.append("事后上界为正但调参无法稳定获利，说明核心瓶颈在于现有确定性情景预测与静态候选结构，需按 O01–O06 路线改造算法。")

    return {
        "verdictCode": "ALGORITHM_BOTTLENECK",
        "verdictTitleZh": "纯调参无法稳定跑赢，存在明确算法结构瓶颈",
        "confidence": "MEDIUM" if snap_cnt < 300 else "HIGH",
        "primaryBottlenecks": bottlenecks,
        "recommendations": recs,
    }
