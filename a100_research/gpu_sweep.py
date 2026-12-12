from __future__ import annotations; import math; import multiprocessing as mp; import os; import sys; import time; from typing import Any; import numpy as np
from .engine import DEFAULTS, ReplayResult, price as bin_price, replay_segment_exact, weights as shape_weights; from .warehouse import PoolSegment
Q64_FLOAT = float(1 << 64)
class _ArrayOps:
    def __init__(self, use_torch: bool) -> None:
        self.use_torch = use_torch
        if use_torch:
            import torch; self.xp = torch; self.dev = torch.device('cuda'); self.f64 = torch.float64; self.i64 = torch.int64; self.b8 = torch.bool
        else:
            self.xp = np; self.dev = None; self.f64 = np.float64; self.i64 = np.int64; self.b8 = bool
    def arr(self, x: Any, dtype: str='f64') -> Any:
        dt = self.f64 if dtype == 'f64' else self.i64 if dtype == 'i64' else self.b8
        return self.xp.tensor(x, device=self.dev, dtype=dt) if self.use_torch else np.asarray(x, dtype=dt)
    def zeros(self, shape: tuple[int, ...], dtype: str='f64') -> Any:
        dt = self.f64 if dtype == 'f64' else self.i64 if dtype == 'i64' else self.b8
        return self.xp.zeros(shape, device=self.dev, dtype=dt) if self.use_torch else np.zeros(shape, dtype=dt)
    def full(self, shape: tuple[int, ...], val: float, dtype: str='f64') -> Any:
        dt = self.f64 if dtype == 'f64' else self.i64 if dtype == 'i64' else self.b8
        return self.xp.full(shape, val, device=self.dev, dtype=dt) if self.use_torch else np.full(shape, val, dtype=dt)
    def where(self, cond: Any, a: Any, b: Any) -> Any:
        if self.use_torch:
            if not isinstance(a, self.xp.Tensor):
                a = self.arr(a)
            if not isinstance(b, self.xp.Tensor):
                b = self.arr(b)
            return self.xp.where(cond, a, b)
        return np.where(cond, a, b)
    def max2(self, a: Any, b: Any) -> Any:
        return self.xp.maximum(a, self.arr(b) if not isinstance(b, self.xp.Tensor) else b) if self.use_torch else np.maximum(a, b)
    def min2(self, a: Any, b: Any) -> Any:
        return self.xp.minimum(a, self.arr(b) if not isinstance(b, self.xp.Tensor) else b) if self.use_torch else np.minimum(a, b)
    def clamp_min(self, a: Any, lo: float) -> Any:
        return self.xp.clamp(a, min=lo) if self.use_torch else np.maximum(lo, a)
    def sum(self, a: Any, axis: int) -> Any:
        return self.xp.sum(a, dim=axis) if self.use_torch else np.sum(a, axis=axis)
    def any(self, a: Any) -> bool:
        return bool(self.xp.any(a).item()) if self.use_torch else bool(np.any(a))
    def to_f64(self, a: Any) -> Any:
        return a.to(self.f64) if self.use_torch else a.astype(np.float64)
    def to_np(self, a: Any) -> np.ndarray:
        return a.detach().cpu().numpy() if self.use_torch else np.asarray(a)
def select_device(requested: str='auto') -> tuple[str, dict[str, Any]]:
    info: dict[str, Any] = {'requested': requested, 'backend': 'numpy_cpu', 'device': 'cpu', 'torchAvailable': False, 'cudaAvailable': False, 'gpuName': None, 'isA100': False, 'vramGb': None}
    if requested == 'cpu':
        return ('cpu', info)
    try:
        import torch; info['torchAvailable'] = True; info['torchVersion'] = getattr(torch, '__version__', None)
        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0); name = str(props.name)
            info.update({'cudaAvailable': True, 'backend': 'torch_cuda', 'device': 'cuda', 'gpuName': name, 'isA100': 'A100' in name.upper(), 'vramGb': round(props.total_memory / 1024 ** 3, 2), 'cudaVersion': getattr(torch.version, 'cuda', None)})
            return ('cuda', info)
        if requested == 'cuda':
            raise RuntimeError('CUDA_REQUESTED_BUT_UNAVAILABLE')
    except ImportError:
        if requested == 'cuda':
            raise RuntimeError('TORCH_NOT_INSTALLED_FOR_CUDA')
    return ('cpu', info)
def generate_parameter_grid(max_configs: int=256, seed: int=42) -> list[dict[str, Any]]:
    configs: list[dict[str, Any]] = [{}]
    if max_configs <= 1:
        return configs
    structured = [{'lambda': 0.25, 'kappaSol': 0.12, 'targetRatio': 0.45, 'minImprovementSol': 0.002, 'uncertaintySol': 0.002, 'cooldownSeconds': 90, 'forecastHorizonSeconds': 1200}, {'lambda': 0.85, 'kappaSol': 0.3, 'targetRatio': 0.35, 'minImprovementSol': 0.005, 'uncertaintySol': 0.004, 'cooldownSeconds': 180}, {'lambda': 0.35, 'kappaSol': 0.1, 'targetRatio': 0.5, 'minImprovementSol': 0.001, 'uncertaintySol': 0.001, 'cooldownSeconds': 60, 'trendEfficiencyThreshold': 0.6, 'forecastHorizonSeconds': 1800}, {'lambda': 0.3, 'kappaSol': 0.1, 'targetRatio': 0.45, 'minImprovementSol': 0.001, 'uncertaintySol': 0.0015, 'cooldownSeconds': 60, 'regimeLookback': 18, 'forecastHorizonSeconds': 2400}, {'lambda': 1.5, 'kappaSol': 0.4, 'targetRatio': 0.3, 'minImprovementSol': 0.006, 'uncertaintySol': 0.006, 'cooldownSeconds': 240, 'trendLogReturnThreshold': 0.018}, {'lambda': 0.45, 'kappaSol': 0.18, 'targetRatio': 0.5, 'minImprovementSol': 0.0025, 'uncertaintySol': 0.0025, 'cooldownSeconds': 90, 'regimeLookback': 10, 'forecastHorizonSeconds': 900}]
    seen = {tuple(sorted(configs[0].items()))}
    for sc in structured:
        if len(configs) >= max_configs:
            break
        key = tuple(sorted(sc.items()))
        if key not in seen:
            seen.add(key); configs.append(sc)
    n_rem = max_configs - len(configs)
    if n_rem <= 0:
        return configs
    rng = np.random.default_rng(seed); lhs = lambda: (rng.permutation(n_rem) + rng.uniform(0.0, 1.0, size=n_rem)) / n_rem
    u_lam, u_kap, u_tgt, u_imp, u_unc, u_cd, u_lb, u_eff, u_tr, u_hor = (lhs() for _ in range(10))
    for i in range(n_rem):
        cand = {'lambda': round(float(math.exp(math.log(0.2) + u_lam[i] * (math.log(3.0) - math.log(0.2)))), 4), 'kappaSol': round(float(0.05 + u_kap[i] * 0.95), 4), 'targetRatio': round(float(0.25 + u_tgt[i] * 0.4), 4), 'minImprovementSol': round(float(0.0005 + u_imp[i] * 0.0145), 5), 'uncertaintySol': round(float(0.0005 + u_unc[i] * 0.0115), 5), 'cooldownSeconds': int(round(45 + u_cd[i] * 855)), 'regimeLookback': int(round(6 + u_lb[i] * 30)), 'trendEfficiencyThreshold': round(float(0.45 + u_eff[i] * 0.27), 4), 'trendLogReturnThreshold': round(float(0.008 + u_tr[i] * 0.037), 4), 'forecastHorizonSeconds': int(round(360 + u_hor[i] * 3240))}
        key = tuple(sorted(cand.items()))
        if key not in seen:
            seen.add(key); configs.append(cand)
    return configs
def _build_candidate_templates() -> list[tuple[str, str, int, float, float, float, float, float, float]]:
    templates: list[tuple[str, str, int, float, float, float, float, float, float]] = []
    for shape in ('bid_ask', 'hybrid', 'asymmetric', 'spot_noactive', 'curve_noactive'):
        is_asym = shape == 'asymmetric'
        b_sh = 'spot' if shape == 'spot_noactive' else 'curve' if shape == 'curve_noactive' else 'bid_ask' if shape == 'bid_ask' else 'hybrid'
        ab, aa, sb, sa = (0.75, 0.25, -1.0, 1.0) if is_asym else (0.5, 0.5, 0.0, 0.0)
        for width in (2, 4, 8):
            for size in (0.5, 0.9):
                templates.append((f'{shape}_w{width}_s{size}', b_sh, width, size, 0.7 * size, ab, aa, sb, sa))
    for ab in (0.0, 0.25, 0.5, 0.75, 1.0):
        for aa in (0.0, 0.25, 0.5, 0.75, 1.0):
            templates.append((f'hybrid_grid_{ab}_{aa}', 'hybrid', 4, 0.5, 0.5, ab, aa, 0.0, 0.0))
    return templates
def _prepare_segment_tensors(segment: PoolSegment) -> dict[str, Any]:
    snaps = [s for s in segment.snapshots if s.price_human is not None and s.price_human > 0]
    all_bids = sorted({bid for s in snaps for bid in s.bins if abs(bid - s.active_id) <= 12}); bid_to_col = {bid: j for j, bid in enumerate(all_bids)}
    T, M = (len(snaps), len(all_bids)); sx, sy = (10.0 ** segment.decimals_x, 10.0 ** segment.decimals_y)
    base_cfg = {'binStepBps': segment.bin_step, 'anchorPrice': segment.anchor_price}
    prices, exit_depths, flows, flow_wins = (np.zeros(T, dtype=np.float64) for _ in range(4))
    active_ids, timestamps = (np.zeros(T, dtype=np.int64), np.zeros(T, dtype=np.int64)); fee_bps = np.full(T, float(DEFAULTS['feeBps']), dtype=np.float64)
    proto_share = np.full(T, float(DEFAULTS['protocolShare']), dtype=np.float64)
    bin_prices = np.array([bin_price(base_cfg, b) for b in all_bids], dtype=np.float64)
    amt_x, amt_y, supply, dfg_x, dfg_y = (np.zeros((T, M), dtype=np.float64) for _ in range(5))
    prev_fg_x: list[int | None] = [None] * M
    prev_fg_y: list[int | None] = [None] * M
    toxic_bid, toxic_ask = (np.zeros(T, dtype=bool), np.zeros(T, dtype=bool))
    sw_cur, mk_sec, max_age = (0, int(DEFAULTS['markoutSeconds']), int(DEFAULTS['maxReferenceAge']))
    min_samp, tox_bps = (int(DEFAULTS['toxicMarkoutMinSamples']), float(DEFAULTS['toxicMarkoutBps']))
    pend_sw: list[tuple[int, int, str, float]] = []
    mat_bid: list[tuple[int, float]] = []
    mat_ask: list[tuple[int, float]] = []
    for i, s in enumerate(snaps):
        p_val = float(s.price_human); prices[i], active_ids[i], timestamps[i] = (p_val, s.active_id, s.t)
        exit_depths[i], flows[i], flow_wins[i] = (float(s.exit_depth_y or 0.0), float(s.flow_y or 0.0), float(s.flow_window_seconds or 0.0))
        if s.fee_bps is not None:
            fee_bps[i] = float(s.fee_bps)
        if s.protocol_share is not None:
            proto_share[i] = float(s.protocol_share)
        curr_fg_x: list[int | None] = [None] * M
        curr_fg_y: list[int | None] = [None] * M
        for bid, bs in s.bins.items():
            j = bid_to_col.get(bid)
            if j is not None and (not bs.has_active_orders):
                amt_x[i, j], amt_y[i, j] = (bs.amount_x_raw / sx, bs.amount_y_raw / sy); supply[i, j] = float(bs.liquidity_supply_raw)
                fx_raw, fy_raw = (int(bs.fee_x_per_token_raw), int(bs.fee_y_per_token_raw))
                curr_fg_x[j], curr_fg_y[j] = (fx_raw, fy_raw)
                if i > 0:
                    px_raw, py_raw = (prev_fg_x[j], prev_fg_y[j])
                    if px_raw is not None:
                        dfg_x[i, j] = float(max(0, fx_raw - px_raw)) / Q64_FLOAT
                    if py_raw is not None:
                        dfg_y[i, j] = float(max(0, fy_raw - py_raw)) / Q64_FLOAT
        prev_fg_x, prev_fg_y = (curr_fg_x, curr_fg_y)
        while sw_cur < len(segment.swaps) and segment.swaps[sw_cur].slot <= s.slot:
            sw = segment.swaps[sw_cur]; sw_cur += 1
            if sw.amount_in_raw > 0 and sw.amount_out_raw > 0:
                xa = (sw.amount_in_raw if sw.direction == 'X_TO_Y' else sw.amount_out_raw) / sx
                ya = (sw.amount_out_raw if sw.direction == 'X_TO_Y' else sw.amount_in_raw) / sy
                if xa > 0 and ya > 0:
                    pend_sw.append((sw.block_time + mk_sec, sw.slot, sw.direction, ya / xa))
        rem = []
        for dt_due, sw_sl, sw_dir, p_ex in pend_sw:
            if s.t >= dt_due and s.slot > sw_sl:
                if s.t - dt_due <= max_age:
                    (mat_bid if sw_dir == 'X_TO_Y' else mat_ask).append((s.t, (p_val - p_ex if sw_dir == 'X_TO_Y' else p_ex - p_val) / p_ex * 10000.0))
            else:
                rem.append((dt_due, sw_sl, sw_dir, p_ex))
        pend_sw = rem; wc = s.t - 240; mat_bid = [(mt, mb) for mt, mb in mat_bid if mt >= wc]; mat_ask = [(mt, mb) for mt, mb in mat_ask if mt >= wc]
        if len(mat_bid) >= min_samp and sum((mb for _, mb in mat_bid)) / len(mat_bid) < -tox_bps:
            toxic_bid[i] = True
        if len(mat_ask) >= min_samp and sum((mb for _, mb in mat_ask)) / len(mat_ask) < -tox_bps:
            toxic_ask[i] = True
    return {'T': T, 'M': M, 'bids': np.array(all_bids, dtype=np.int64), 'bid_to_col': bid_to_col, 'bin_prices': bin_prices, 'prices': prices, 'active_ids': active_ids, 'timestamps': timestamps, 'exit_depths': exit_depths, 'flows': flows, 'flow_wins': flow_wins, 'fee_bps': fee_bps, 'proto_share': proto_share, 'amt_x': amt_x, 'amt_y': amt_y, 'supply': supply, 'dfg_x': dfg_x, 'dfg_y': dfg_y, 'toxic_bid': toxic_bid, 'toxic_ask': toxic_ask, 'bin_step': segment.bin_step, 'scale_x': sx, 'scale_y': sy}
def _eval_bin_principals(
    ops: _ArrayOps,
    shares: Any,
    sup: Any,
    amt_x: Any,
    amt_y: Any,
    d_bids: Any,
    d_bin_prices: Any,
    pos_L: Any,
    prev_px: Any,
    prev_py: Any,
    aid: int,
) -> tuple[Any, Any, Any]:
    has_pos = shares > 0
    has_sup = (sup > 0) & ((amt_x > 0) | (amt_y > 0))
    normal_mask = has_pos & has_sup
    fallback_mask = has_pos & ~has_sup
    sup_safe = ops.clamp_min(sup, 1e-12)
    norm_px = shares * amt_x / sup_safe
    norm_py = shares * amt_y / sup_safe
    bp_safe = ops.clamp_min(d_bin_prices, 1e-18)
    fb_px = ops.where(d_bids > aid, pos_L / bp_safe, ops.where(d_bids == aid, prev_px, 0.0))
    fb_py = ops.where(d_bids < aid, pos_L, ops.where(d_bids == aid, prev_py, 0.0))
    bin_px = ops.where(normal_mask, norm_px, ops.where(fallback_mask, fb_px, 0.0))
    bin_py = ops.where(normal_mask, norm_py, ops.where(fallback_mask, fb_py, 0.0))
    next_L = ops.where(normal_mask, bin_px * d_bin_prices + bin_py, pos_L)
    return (bin_px, bin_py, next_L)
def screen_configs_gpu(segments: list[PoolSegment], configs: list[dict[str, Any]], initial_quote_y: float=10.0, entry: str='holding', device: str='cpu') -> list[dict[str, Any]]:
    B = len(configs)
    if not segments or B == 0:
        return []
    ops = _ArrayOps(device == 'cuda'); param = lambda k: np.array([float(cfg.get(k, DEFAULTS[k])) for cfg in configs], dtype=np.float64)
    lam, kap, tgt = (param('lambda'), param('kappaSol'), param('targetRatio'))
    min_imp, unc, cooldown = (param('minImprovementSol'), param('uncertaintySol'), param('cooldownSeconds'))
    lookback = np.array([int(cfg.get('regimeLookback', DEFAULTS['regimeLookback'])) for cfg in configs], dtype=np.int64)
    eff_th, tr_th, st_th_vec, hor_sec = (param('trendEfficiencyThreshold'), param('trendLogReturnThreshold'), param('stressLogReturnThreshold'), param('forecastHorizonSeconds'))
    templates = _build_candidate_templates(); C = len(templates)
    op_cost, min_res, max_share, max_reb = (float(DEFAULTS['operationCostSol']), min(1.0, initial_quote_y * 0.1), float(DEFAULTS['maxBinShare']), int(DEFAULTS['maxRebalances']))
    max_inv_ratio, stress_drop = (float(DEFAULTS['maxInventoryRatio']), float(DEFAULTS['stressDrop']))
    t_lam, t_kap, t_tgt = (ops.arr(lam), ops.arr(kap), ops.arr(tgt)); agg_alpha = np.zeros(B, dtype=np.float64); agg_dd = np.zeros(B, dtype=np.float64)
    agg_fees = np.zeros(B, dtype=np.float64); agg_reb = np.zeros(B, dtype=np.float64); agg_act = np.zeros(B, dtype=np.float64); total_steps = used_segs = 0
    rel_offsets = np.arange(-8, 9, dtype=np.int64); cand_wx = np.zeros((C, len(rel_offsets)), dtype=np.float64)
    cand_wy = np.zeros((C, len(rel_offsets)), dtype=np.float64)
    for ci, (_nm, base_sh, w, bf, af, ab, aa, sb, sa) in enumerate(templates):
        wb, wa = (shape_weights(w, base_sh, ab, sb), shape_weights(w, base_sh, aa, sa))
        for k in range(w):
            cand_wy[ci, 8 - (k + 1)] = bf * wb[k]; cand_wx[ci, 8 + (k + 1)] = af * wa[k]
    for seg in segments:
        data = _prepare_segment_tensors(seg); T, M = (data['T'], data['M'])
        if T < 3 or M == 0:
            continue
        total_steps += T; used_segs += 1; p0 = float(data['prices'][0])
        max_inv_tokens = max(float(DEFAULTS['maxInventoryTokens']), initial_quote_y * 10.0 / p0)
        max_loss_sol = max(float(DEFAULTS['maxLossSol']), initial_quote_y * 0.8)
        init_y, init_x = (initial_quote_y * 0.5, initial_quote_y * 0.5 / p0) if entry == 'holding' else (initial_quote_y, 0.0)
        init_nav = init_y + init_x * p0; wallet_x, wallet_y = (ops.full((B,), init_x), ops.full((B,), init_y)); shares = ops.zeros((B, M))
        pos_L, prev_px, prev_py = (ops.zeros((B, M)), ops.zeros((B, M)), ops.zeros((B, M)))
        d_bids, d_bin_prices = (ops.arr(data['bids'], dtype='i64')[None, :], ops.arr(data['bin_prices'])[None, :])
        pending_fx, pending_fy, realized_fee_y, cost_y = (ops.zeros((B,)) for _ in range(4))
        peak_nav, max_dd, active_steps = (ops.full((B,), init_nav), ops.zeros((B,)), ops.zeros((B,))); rebalances = ops.zeros((B,), dtype='i64')
        last_act_t = ops.full((B,), -1000000000000.0); d_amt_x, d_amt_y, d_sup = (ops.arr(data['amt_x']), ops.arr(data['amt_y']), ops.arr(data['supply']))
        d_dfg_x, d_dfg_y = (ops.arr(data['dfg_x']), ops.arr(data['dfg_y'])); log_rets = np.zeros(T, dtype=np.float64)
        log_rets[1:] = np.log(np.maximum(1e-18, data['prices'][1:]) / np.maximum(1e-18, data['prices'][:-1])); dts = np.full(T, 60.0, dtype=np.float64)
        dts[1:] = np.where(data['timestamps'][1:] > data['timestamps'][:-1], (data['timestamps'][1:] - data['timestamps'][:-1]).astype(np.float64), 60.0)
        prev_regime = np.zeros(B, dtype=np.int8); bid_to_col = data['bid_to_col']; step_ratio = 1.0 + data['bin_step'] / 10000.0
        seg_step_scale = min(1.0, max(0.12, data['bin_step'] / 100.0)) if data['bin_step'] <= 50 else 1.0
        seg_hor_sec = np.where((data['bin_step'] <= 50) & (np.abs(hor_sec - float(DEFAULTS['forecastHorizonSeconds'])) < 1e-06), round(480.0 * min(15.0, (100.0 / max(10.0, float(data['bin_step']))) ** 1.65)), hor_sec)
        bleed_th_vec = np.maximum(0.065, np.minimum(0.14, np.maximum(2.6 * tr_th, 8.0 * (data['bin_step'] / 10000.0)))); base_margin = min_imp + 1.85 * unc
        t_open_margin = ops.arr(base_margin * max(0.25, seg_step_scale)); t_reb_margin = ops.arr(base_margin * max(0.6, seg_step_scale))
        t_seg_lam = ops.arr(lam * seg_step_scale if data['bin_step'] <= 50 else lam)
        d_seg_cool = ops.arr(np.where((data['bin_step'] <= 30) & (np.abs(cooldown - float(DEFAULTS['cooldownSeconds'])) < 1e-06), np.maximum(cooldown, 300.0), cooldown))
        for t_idx in range(T):
            px, ts, aid = (float(data['prices'][t_idx]), float(data['timestamps'][t_idx]), int(data['active_ids'][t_idx]))
            ex_depth, flow_y, flow_win = (float(data['exit_depths'][t_idx]), float(data['flows'][t_idx]), float(data['flow_wins'][t_idx]))
            fee_rate = float(data['fee_bps'][t_idx]) / 10000.0 * (1.0 - float(data['proto_share'][t_idx]))
            tox_b, tox_a = (bool(data['toxic_bid'][t_idx]), bool(data['toxic_ask'][t_idx]))
            if t_idx > 0:
                s0, s1 = (d_sup[t_idx - 1][None, :], d_sup[t_idx][None, :]); has_sh = (shares > 0) & (s0 > 0) & (s1 > 0); s_sum = s0 + s1
                disc = ops.where(has_sh, s_sum / ops.clamp_min(s_sum + 2.0 * shares, 1e-12), 0.0)
                dfx = d_dfg_x[t_idx][None, :]; dfy = d_dfg_y[t_idx][None, :]
                pending_fx = pending_fx + ops.sum(shares * disc * dfx, 1) / (Q64_FLOAT * data['scale_x'])
                pending_fy = pending_fy + ops.sum(shares * disc * dfy, 1) / (Q64_FLOAT * data['scale_y'])
                bin_px, bin_py, pos_L = _eval_bin_principals(ops, shares, s1, d_amt_x[t_idx][None, :], d_amt_y[t_idx][None, :], d_bids, d_bin_prices, pos_L, prev_px, prev_py, aid)
                prev_px, prev_py = (bin_px, bin_py)
                princ_x, princ_y = (ops.sum(bin_px, 1), ops.sum(bin_py, 1))
            else:
                bin_px, bin_py = (ops.zeros((B, M)), ops.zeros((B, M)))
                princ_x, princ_y = (ops.zeros((B,)), ops.zeros((B,)))
            wx, wy = (wallet_x + pending_fx, wallet_y + pending_fy)
            bx, by = (princ_x, princ_y)
            tot_x, tot_y = (wx + bx, wy + by); nav_v = tot_x * px + tot_y
            peak_nav = ops.max2(peak_nav, nav_v); max_dd = ops.max2(max_dd, ops.clamp_min(peak_nav - nav_v, 0.0) / ops.clamp_min(peak_nav, 1e-12))
            is_open = ops.sum(ops.to_f64(shares > 0), 1) > 0; active_steps = active_steps + ops.to_f64(is_open)
            trends, vols, effs = (np.zeros(B, dtype=np.float64), np.zeros(B, dtype=np.float64), np.zeros(B, dtype=np.float64))
            stress_flag = np.zeros(B, dtype=bool)
            for lb in np.unique(lookback):
                mask_lb = lookback == lb; lo = max(1, t_idx - int(lb) + 2); win_r, win_dt = (log_rets[lo:t_idx + 1], dts[lo:t_idx + 1])
                if len(win_r) > 0:
                    tr_val, span_sec = (float(np.sum(win_r)), float(np.sum(win_dt)))
                    t_sc = min(2.5, max(0.25, math.sqrt(len(win_r) * 60.0 / span_sec))) if span_sec > 0 else 1.0
                    vol_val = float(np.sqrt(np.sum(win_r * win_r))) * t_sc; pv = float(np.sum(np.abs(win_r)))
                    eff_val = abs(tr_val) / pv if pv > 1e-09 else 0.0; st_thresholds = st_th_vec[mask_lb]
                    step_min = float(np.min(win_r / np.sqrt(np.maximum(1.0, win_dt) / 60.0))); acc_r, min_cum = (0.0, 0.0)
                    for k_idx in range(t_idx, lo - 1, -1):
                        if ts - float(data['timestamps'][k_idx - 1]) > 180.0:
                            break
                        acc_r += float(log_rets[k_idx])
                        if acc_r < min_cum:
                            min_cum = acc_r
                    trends[mask_lb], vols[mask_lb], effs[mask_lb] = (tr_val, vol_val, eff_val)
                    stress_flag[mask_lb] = (step_min < -st_thresholds) | (min_cum < -1.5 * st_thresholds)
            if t_idx >= 3 and px > 0:
                p_win = px
                for k30 in range(t_idx - 1, -1, -1):
                    if ts - float(data['timestamps'][k30]) > 1800.0:
                        break
                    if (pk30 := float(data['prices'][k30])) > p_win:
                        p_win = pk30
                if p_win > px:
                    stress_flag |= math.log(px / p_win) < -bleed_th_vec
            stress_flag |= ex_depth < float(DEFAULTS['minDepthSol']); dead_flag = flow_y > 0 and flow_y < float(DEFAULTS['minFlowSol'])
            admitted = np.zeros(B, dtype=bool) if dead_flag else ~stress_flag
            uptrend = admitted & (effs > np.where(prev_regime == 1, eff_th * 0.8, eff_th)) & (trends > tr_th)
            downtrend = admitted & (effs > np.where(prev_regime == -1, eff_th * 0.8, eff_th)) & (trends < -tr_th)
            confirmed_dt = downtrend & (prev_regime == -1) | tox_b; prev_regime = np.where(uptrend, 1, np.where(downtrend, -1, 0)).astype(np.int8)
            rel_cols = [bid_to_col.get(aid + int(off), -1) for off in rel_offsets]; valid_rel = [ri for ri, col in enumerate(rel_cols) if col >= 0]
            if not valid_rel:
                continue
            cols_idx = np.array([rel_cols[ri] for ri in valid_rel], dtype=np.int64); rel_sub = rel_offsets[valid_rel]
            obs_sup, obs_ax, obs_ay, obs_bp = (data['supply'][t_idx, cols_idx], data['amt_x'][t_idx, cols_idx], data['amt_y'][t_idx, cols_idx], data['bin_prices'][cols_idx])
            elig_bid = (rel_sub < 0) & (obs_sup > 0) & (obs_ay > 0) & (obs_ax == 0) & (not tox_b)
            elig_ask = (rel_sub > 0) & (obs_sup > 0) & (obs_ax > 0) & (obs_ay == 0) & (not tox_a); sub_wx = cand_wx[:, valid_rel] * elig_ask[None, :]
            sub_wy = cand_wy[:, valid_rel] * elig_bid[None, :]
            if flow_y > 0 and flow_win > 0:
                rs = 0.8 if data['bin_step'] <= 30 else 0.62; de = 0.08 if data['bin_step'] <= 30 else 0.3
                step_vol_y = flow_y * (seg_hor_sec / flow_win) * ((2.0 * flow_win / np.maximum(2.0 * flow_win, seg_hor_sec)) ** de * rs)
            else:
                step_vol_y = np.zeros(B, dtype=np.float64)
            amp = np.clip(np.round(np.where(vols > 0, vols, 0.02) / math.log(step_ratio)), 2.0, 8.0); s_wx, s_wy = (ops.arr(sub_wx), ops.arr(sub_wy))
            r_bp, r_sup, r_ax, r_ay = (ops.arr(obs_bp), ops.arr(obs_sup), ops.arr(obs_ax), ops.arr(obs_ay))
            stress_p = px * (1.0 - stress_drop)
            post_x = tot_x
            post_y = ops.clamp_min(tot_y - op_cost, 0.0)
            post_nav = post_x * px + post_y
            stressed_val = post_x * stress_p + post_y
            cur_loss = ops.clamp_min(ops.max2(post_nav - stressed_val, init_nav - stressed_val), 0.0)
            worst_ratio = (post_x * px) / ops.clamp_min(post_x * px + post_y, 1e-9)
            prosp_headroom = ex_depth - post_x * px
            raw_avail_y = tot_y - min_res - op_cost
            risk_violated = (post_nav <= 1e-9) | (tot_y + 1e-9 < op_cost) | (raw_avail_y < -1e-9) | (prosp_headroom < -1e-9) | (post_x > max_inv_tokens + 1e-9) | (worst_ratio > max_inv_ratio + 1e-9) | (cur_loss > max_loss_sol + 1e-9)
            sum_swy = ops.sum(s_wy, 1)
            has_bid_tpl = sum_swy > 0.0
            u_wy = ops.where(has_bid_tpl[:, None], s_wy / ops.clamp_min(sum_swy[:, None], 1e-18), 0.0)
            qty = ops.sum(u_wy / ops.clamp_min(r_bp[None, :], 1e-18), 1)
            st = ops.sum(ops.where(stress_p < r_bp[None, :], u_wy * (1.0 - stress_p / ops.clamp_min(r_bp[None, :], 1e-18)), 0.0), 1)
            r_slope = (1.0 - max_inv_ratio) * qty * px + max_inv_ratio
            cap1 = raw_avail_y[:, None]
            cap2 = ops.where((qty > 0.0)[None, :], (max_inv_tokens - post_x)[:, None] / ops.clamp_min(qty[None, :], 1e-18), 1e30)
            cap3 = ops.where(((qty > 0.0) & (r_slope > 0.0))[None, :], (max_inv_ratio * (post_x * px + post_y) - post_x * px)[:, None] / ops.clamp_min(r_slope[None, :], 1e-18), 1e30)
            cap4 = ops.where(((qty > 0.0) & (px > 0.0))[None, :], prosp_headroom[:, None] / ops.clamp_min(qty[None, :] * px, 1e-18), 1e30)
            cap5 = ops.where((st > 0.0)[None, :], (max_loss_sol - cur_loss)[:, None] / ops.clamp_min(st[None, :], 1e-18), 1e30)
            bid_cap = ops.min2(cap1, ops.min2(cap2, ops.min2(cap3, ops.min2(cap4, cap5))))
            bid_cap = ops.where((~risk_violated[:, None]) & has_bid_tpl[None, :], ops.clamp_min(bid_cap, 0.0), 0.0)
            dt_mask = ops.arr((~(downtrend | tox_b)).astype(np.float64))[:, None, None]
            dep_y = ops.min2(bid_cap[:, :, None] * s_wy[None, :, :], (r_ay * max_share)[None, None, :]) * dt_mask
            dep_x = ops.min2(tot_x[:, None, None] * s_wx[None, :, :], (r_ax * max_share)[None, None, :]); bin_liq_y = (r_ax * r_bp + r_ay)[None, None, :]
            pos_liq_y = dep_x * r_bp[None, None, :] + dep_y
            part_share = ops.where(bin_liq_y > 0, pos_liq_y / ops.clamp_min(bin_liq_y + pos_liq_y, 1e-12), 0.0); d_amp = ops.arr(amp)[:, None, None]
            abs_offs = ops.arr(np.abs(rel_sub).astype(np.float64))[None, None, :]
            visit_w = ops.where(abs_offs <= d_amp, 1.0, 0.15) / ops.clamp_min(2.0 * d_amp, 2.0)
            exp_fee = ops.arr(step_vol_y * fee_rate)[:, None] * ops.sum(ops.where(pos_liq_y > 0, part_share * visit_w, 0.0), 2)
            st_move = ops.arr(np.minimum(0.5, 1.5 * amp * (step_ratio - 1.0)))[:, None]; bid_tot, ask_tot = (ops.sum(dep_y, 2), ops.sum(dep_x, 2) * px)
            alpha_loss = ops.max2(0.5 * bid_tot * st_move, 0.25 * ask_tot * st_move) + op_cost
            term_ratio = ops.where(nav_v[:, None] > 1e-09, (ask_tot + bid_tot * 0.3) / ops.clamp_min(nav_v[:, None], 1e-09), 0.0)
            exp_il = 0.25 * (bid_tot + ask_tot) * (st_move * st_move); eff_lam = ops.where(is_open, t_lam, t_seg_lam)[:, None]
            cand_util = ops.where(bid_tot + ask_tot > 1e-06, exp_fee - exp_il - op_cost - eff_lam * alpha_loss - t_kap[:, None] * (term_ratio - t_tgt[:, None]) ** 2, -1e+18)
            if ops.use_torch:
                best_u, best_ci = ops.xp.max(cand_util, dim=1)
            else:
                best_ci = np.argmax(cand_util, axis=1); best_u = cand_util[np.arange(B), best_ci]
            h_abs_offs = ops.arr(np.abs(data['bids'] - aid).astype(np.float64))[None, :]
            h_d_amp = ops.arr(amp)[:, None]
            h_visit_w = ops.where(h_abs_offs <= h_d_amp, 1.0, 0.15) / ops.clamp_min(2.0 * h_d_amp, 2.0)
            h_bin_liq_y = d_amt_x[t_idx][None, :] * d_bin_prices + d_amt_y[t_idx][None, :]
            h_pos_liq_y = bin_px * d_bin_prices + bin_py
            h_part_share = ops.where((h_bin_liq_y > 0.0) & (d_sup[t_idx][None, :] > 0.0), h_pos_liq_y / ops.clamp_min(h_bin_liq_y + h_pos_liq_y, 1e-12), 0.0)
            h_exp_fee = ops.arr(step_vol_y * fee_rate) * ops.sum(ops.where(h_pos_liq_y > 0.0, h_part_share * h_visit_w, 0.0), 1)
            h_st_move = ops.arr(np.minimum(0.5, 1.5 * amp * (step_ratio - 1.0)))
            h_bid_tot, h_ask_tot = (princ_y, princ_x * px)
            h_alpha_loss = ops.max2(0.5 * h_bid_tot * h_st_move, 0.25 * h_ask_tot * h_st_move)
            h_term_ratio = ops.where(nav_v > 1e-09, (h_ask_tot + h_bid_tot * 0.3) / ops.clamp_min(nav_v, 1e-09), 0.0)
            h_exp_il = 0.25 * (h_bid_tot + h_ask_tot) * (h_st_move * h_st_move)
            hold_util = ops.where(is_open, h_exp_fee - h_exp_il - t_lam * h_alpha_loss - t_kap * (h_term_ratio - t_tgt) ** 2, 0.0)
            u_gate = ops.where(is_open, (best_u > -1e17) & ((best_u - hold_util) > t_reb_margin), best_u > t_open_margin)
            can_act = ops.arr(admitted, dtype='b8') & (ts - last_act_t >= d_seg_cool) & (rebalances < max_reb) & u_gate
            pos_liq_tot = princ_x * px + princ_y
            dt_exit = ops.arr(confirmed_dt, dtype='b8') & is_open & (pos_liq_tot > 1e-09) & (princ_y > 0.15 * pos_liq_tot)
            must_exit = ops.arr(stress_flag, dtype='b8') & is_open | dt_exit
            if ops.any(must_exit):
                wallet_x = ops.where(must_exit, tot_x, wallet_x); wallet_y = ops.where(must_exit, ops.clamp_min(tot_y - op_cost, 0.0), wallet_y)
                cost_y = ops.where(must_exit, cost_y + op_cost, cost_y)
                realized_fee_y = ops.where(must_exit, realized_fee_y + pending_fx * px + pending_fy, realized_fee_y)
                pending_fx, pending_fy = (ops.where(must_exit, 0.0, pending_fx), ops.where(must_exit, 0.0, pending_fy))
                shares = ops.where(must_exit[:, None], 0.0, shares); last_act_t = ops.where(must_exit, ts, last_act_t)
                pos_L = ops.where(must_exit[:, None], 0.0, pos_L)
                prev_px = ops.where(must_exit[:, None], 0.0, prev_px); prev_py = ops.where(must_exit[:, None], 0.0, prev_py)
            do_open = can_act & ~must_exit
            if ops.any(do_open):
                if ops.use_torch:
                    idx_g = best_ci.view(B, 1, 1).expand(B, 1, len(cols_idx))
                    sel_dx, sel_dy = (ops.xp.gather(dep_x, 1, idx_g).squeeze(1), ops.xp.gather(dep_y, 1, idx_g).squeeze(1))
                else:
                    r_i = np.arange(B); sel_dx, sel_dy = (dep_x[r_i, best_ci], dep_y[r_i, best_ci])
                rax_b, ray_b, rsup_b = (r_ax[None, :], r_ay[None, :], r_sup[None, :]); sh_x = rsup_b * sel_dx / ops.clamp_min(rax_b, 1e-12)
                sh_y = rsup_b * sel_dy / ops.clamp_min(ray_b, 1e-12)
                new_sh_sub = ops.where((rax_b > 0) & (ray_b > 0), ops.min2(sh_x, sh_y), ops.where(rax_b > 0, sh_x, ops.where(ray_b > 0, sh_y, 0.0)))
                new_sh_full = ops.zeros((B, M)); col_arr = ops.arr(cols_idx, dtype='i64') if ops.use_torch else cols_idx
                new_sh_full[:, col_arr] = new_sh_sub
                new_L_full = ops.zeros((B, M)); new_px_full = ops.zeros((B, M)); new_py_full = ops.zeros((B, M))
                new_L_full[:, col_arr] = ops.where(new_sh_sub > 0, sel_dx * r_bp[None, :] + sel_dy, 0.0)
                new_px_full[:, col_arr] = ops.where(new_sh_sub > 0, sel_dx, 0.0)
                new_py_full[:, col_arr] = ops.where(new_sh_sub > 0, sel_dy, 0.0)
                used_x, used_y = (ops.sum(sel_dx, 1), ops.sum(sel_dy, 1))
                was_open = is_open.clone() if ops.use_torch else is_open.copy(); wallet_x = ops.where(do_open, tot_x - used_x, wallet_x)
                wallet_y = ops.where(do_open, ops.clamp_min(tot_y - used_y - op_cost, 0.0), wallet_y)
                cost_y = ops.where(do_open, cost_y + op_cost, cost_y)
                realized_fee_y = ops.where(do_open, realized_fee_y + pending_fx * px + pending_fy, realized_fee_y)
                pending_fx, pending_fy = (ops.where(do_open, 0.0, pending_fx), ops.where(do_open, 0.0, pending_fy))
                shares = ops.where(do_open[:, None], new_sh_full, shares); rebalances = ops.where(do_open & was_open, rebalances + 1, rebalances)
                pos_L = ops.where(do_open[:, None], new_L_full, pos_L)
                prev_px = ops.where(do_open[:, None], new_px_full, prev_px); prev_py = ops.where(do_open[:, None], new_py_full, prev_py)
                last_act_t = ops.where(do_open, ts, last_act_t)
        p_end = float(data['prices'][-1]); hodl_end = init_x * p_end + init_y; aid_last = int(data['active_ids'][-1])
        end_bpx, end_bpy, _ = _eval_bin_principals(ops, shares, d_sup[-1][None, :], d_amt_x[-1][None, :], d_amt_y[-1][None, :], d_bids, d_bin_prices, pos_L, prev_px, prev_py, aid_last)
        princ_x, princ_y = (ops.sum(end_bpx, 1), ops.sum(end_bpy, 1))
        end_nav = (wallet_x + princ_x + pending_fx) * p_end + (wallet_y + princ_y + pending_fy)
        agg_alpha += ops.to_np((end_nav - hodl_end) / init_nav * 100.0); agg_dd = np.maximum(agg_dd, ops.to_np(max_dd * 100.0))
        agg_fees += ops.to_np(realized_fee_y + pending_fx * p_end + pending_fy); agg_reb += ops.to_np(rebalances); agg_act += ops.to_np(active_steps)
    n_seg = max(1, used_segs)
    return [{'configId': i, 'isIncumbent': i == 0, 'overrides': cfg, 'screenTrainAlphaPct': round((ma := float(agg_alpha[i] / n_seg)), 6), 'screenTrainMaxDrawdownPct': round((md := float(agg_dd[i])), 6), 'screenTrainFeesY': round(float(agg_fees[i]), 6), 'screenTrainRebalances': int(agg_reb[i]), 'screenTrainActiveLpPct': round(float(agg_act[i] / max(1, total_steps) * 100.0), 2), 'screenScore': round(ma - 0.5 * md, 6)} for i, cfg in enumerate(configs)]
def _empty_split(mode: str) -> dict[str, Any]:
    return {'mode': mode, 'segmentCount': 0, 'netAlphaPct': None, 'netAlphaY': None, 'netPnlPct': None, 'grossFeeY': None, 'costY': None, 'ilInventoryY': None, 'maxDrawdownPct': None, 'rebalances': 0, 'entries': 0, 'timeInRangePct': None, 'activeLpPct': None, 'riskBreaches': 0, 'score': None, 'replays': []}
def replay_split_exact(segments: list[PoolSegment], cfg_overrides: dict[str, Any] | None, mode: str, initial_quote_y: float=10.0, entry: str='holding', record_steps: bool=False) -> dict[str, Any]:
    if not segments:
        return _empty_split(mode)
    replays = [replay_segment_exact(seg, cfg_overrides=cfg_overrides, mode=mode, initial_quote_y=initial_quote_y, entry=entry, record_steps=record_steps) for seg in segments if sum((1 for s in seg.snapshots if s.price_human is not None and s.price_human > 0)) >= 2]
    if not replays:
        return _empty_split(mode)
    n = len(replays); ma = sum((r.net_alpha_pct for r in replays)) / n; mdd = max((r.max_drawdown_pct for r in replays))
    rb = sum((r.risk_breaches for r in replays))
    return {'mode': mode, 'segmentCount': n, 'netAlphaPct': round(ma, 6), 'netAlphaY': round(sum((r.net_alpha_y for r in replays)), 6), 'netPnlPct': round(sum((r.net_pnl_pct for r in replays)) / n, 6), 'grossFeeY': round(sum((r.gross_fee_y for r in replays)), 6), 'costY': round(sum((r.cost_y for r in replays)), 6), 'ilInventoryY': round(sum((r.il_inventory_y for r in replays)), 6), 'maxDrawdownPct': round(mdd, 6), 'rebalances': sum((r.rebalances for r in replays)), 'entries': sum((r.entries for r in replays)), 'timeInRangePct': round(sum((r.time_in_range_pct for r in replays)) / n, 2), 'activeLpPct': round(sum((r.active_lp_pct for r in replays)) / n, 2), 'riskBreaches': rb, 'score': round(ma - 0.5 * mdd - 0.5 * rb, 6), 'replays': replays}
def _strip_replays(summary: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in summary.items() if k != 'replays'}
_VERIFY_CTX: dict[str, Any] = {}
def _verify_worker(task: dict[str, Any]) -> dict[str, Any]:
    ctx = _VERIFY_CTX; tr_s, va_s, te_s, iqy, ent = (ctx['train_segs'], ctx['val_segs'], ctx['test_segs'], ctx['initial_quote_y'], ctx['entry'])
    kind = task['kind']
    if kind == 'adaptive':
        cid, ov = (task['configId'], task['overrides']); tr = replay_split_exact(tr_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True)
        va = replay_split_exact(va_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True)
        te = replay_split_exact(te_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True) if cid == 0 else None
        return {'kind': 'adaptive', 'configId': cid, 'train': tr, 'validation': va, 'test': te}
    if kind == 'static':
        sm = task['mode']
        return {'kind': 'static', 'mode': sm, 'train': _strip_replays(replay_split_exact(tr_s, None, sm, initial_quote_y=iqy, entry=ent)), 'validation': _strip_replays(replay_split_exact(va_s, None, sm, initial_quote_y=iqy, entry=ent)), 'test': _strip_replays(replay_split_exact(te_s, None, sm, initial_quote_y=iqy, entry=ent))}
    if kind == 'challenger_split':
        sp = task['split']; segs = tr_s if sp == 'train' else va_s if sp == 'validation' else te_s
        return {'kind': 'challenger_split', 'split': sp, 'result': replay_split_exact(segs, task['overrides'], 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True)}
    raise ValueError(f'Unknown verify task kind: {kind}')
def _init_verify_worker(ctx_dict: dict[str, Any]) -> None:
    _VERIFY_CTX.clear()
    _VERIFY_CTX.update(ctx_dict)
def _is_cuda_active(device: str='cpu') -> bool:
    if device == 'cuda':
        return True
    try:
        t = sys.modules.get('torch')
        if t is None:
            import torch as t
        cuda_mod = getattr(t, 'cuda', None)
        return bool(cuda_mod is not None and callable(getattr(cuda_mod, 'is_initialized', None)) and cuda_mod.is_initialized())
    except Exception:
        return False
def _run_verify_tasks(tasks: list[dict[str, Any]], workers: int, device: str='cpu') -> list[dict[str, Any]]:
    eff_w = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    tot_snaps = sum((len(s.snapshots) for sp in ('train_segs', 'val_segs', 'test_segs') for s in _VERIFY_CTX.get(sp, ()) if hasattr(s, 'snapshots')))
    if eff_w > 1 and len(tasks) >= 4 and (tot_snaps * len(tasks) >= 6000):
        if _is_cuda_active(device):
            try:
                with mp.get_context('spawn').Pool(processes=min(eff_w, len(tasks)), initializer=_init_verify_worker, initargs=(dict(_VERIFY_CTX),)) as pool:
                    return pool.map(_verify_worker, tasks)
            except Exception:
                pass
        elif 'fork' in mp.get_all_start_methods():
            try:
                with mp.get_context('fork').Pool(processes=min(eff_w, len(tasks))) as pool:
                    return pool.map(_verify_worker, tasks)
            except Exception:
                pass
    return [_verify_worker(t) for t in tasks]
def run_gpu_sweep(train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment], initial_quote_y: float=10.0, entry: str='holding', device_request: str='auto', max_configs: int=256, top_k: int=12, seed: int=42, logger: Any=None, workers: int=0) -> dict[str, Any]:
    device, device_info = select_device(device_request); configs = generate_parameter_grid(max_configs=max_configs, seed=seed); t0 = time.perf_counter()
    screen_rows = screen_configs_gpu(train_segs, configs, initial_quote_y=initial_quote_y, entry=entry, device=device)
    screen_ms = (time.perf_counter() - t0) * 1000.0
    if logger:
        logger.log('GPU_SCREEN_DONE', f"Screened {len(configs)} configs on {device_info['backend']} ({device_info.get('gpuName') or 'CPU'}) in {screen_ms:.1f} ms", {'configs': len(configs), 'screenMs': round(screen_ms, 2), **device_info})
    ranked = sorted(screen_rows, key=lambda r: (r['screenScore'], 1 if r['screenTrainActiveLpPct'] > 0 else 0, -r['configId']), reverse=True)
    selected_ids = [0]
    for r in ranked:
        if r['configId'] not in selected_ids:
            selected_ids.append(r['configId'])
        if len(selected_ids) >= min(len(configs), max(2, top_k + 1)):
            break
    t1 = time.perf_counter(); verified_rows: list[dict[str, Any]] = []; incumbent_bundle: dict[str, Any] | None = None
    best_chal: dict[str, Any] | None = None; best_chal_full: dict[str, Any] | None = None; screen_by_id = {r['configId']: r for r in screen_rows}
    _VERIFY_CTX.clear()
    _VERIFY_CTX.update({'train_segs': train_segs, 'val_segs': val_segs, 'test_segs': test_segs, 'initial_quote_y': initial_quote_y, 'entry': entry})
    try:
        for seg in (*train_segs, *val_segs, *test_segs):
            if not hasattr(seg, 'snapshots'):
                continue
            snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
            if len(snaps) >= 2:
                from .engine import _get_segment_precomp, _js_round, config as mk_cfg
                bc = mk_cfg({'binStepBps': seg.bin_step, 'anchorPrice': seg.anchor_price})
                hs = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(bc['binStepBps']))) ** 1.65))) if bc['binStepBps'] <= 50 else int(bc['forecastHorizonSeconds'])
                _get_segment_precomp(seg, snaps, bc, hs, int(bc['forecastSteps']))
        tasks = [{'kind': 'adaptive', 'configId': cid, 'overrides': configs[cid]} for cid in selected_ids] + [{'kind': 'static', 'mode': sm} for sm in ('no_lp', 'spot', 'curve', 'bid_ask')]
        outputs = _run_verify_tasks(tasks, workers=workers, device=device)
        static_controls = {o['mode']: {'train': o['train'], 'validation': o['validation'], 'test': o['test']} for o in outputs if o['kind'] == 'static'}
        for o in (x for x in outputs if x['kind'] == 'adaptive'):
            cid, tr, va, te = (o['configId'], o['train'], o['validation'], o['test'])
            row = {'configId': cid, 'isIncumbent': cid == 0, 'overrides': configs[cid], 'screen': screen_by_id[cid], 'train': _strip_replays(tr), 'validation': _strip_replays(va), 'test': _strip_replays(te) if te is not None else None}
            verified_rows.append(row)
            if cid == 0:
                incumbent_bundle = {'row': row, 'train': tr, 'validation': va, 'test': te}
            elif incumbent_bundle is not None:
                inc_tr, inc_va = (incumbent_bundle['train'], incumbent_bundle['validation']); min_delta = 0.03 if max_configs > 16 else 0.0001
                tr_ok = tr['score'] is not None and inc_tr['score'] is not None and (tr['riskBreaches'] <= inc_tr['riskBreaches']) and (float(tr.get('maxDrawdownPct') or 0.0) <= float(inc_tr.get('maxDrawdownPct') or 0.0) + 1.5) and (tr['score'] > inc_tr['score'] + min_delta)
                has_val = inc_va['segmentCount'] > 0 and inc_va['score'] is not None
                va_ok = not has_val or (va['score'] is not None and va['riskBreaches'] <= inc_va['riskBreaches'] and (float(va.get('maxDrawdownPct') or 0.0) <= float(inc_va.get('maxDrawdownPct') or 0.0) + 1.5) and (va['score'] > inc_va['score'] + min_delta) and (max_configs <= 16 or float(va.get('netAlphaPct') or 0.0) > max(0.02, float(inc_va.get('netAlphaPct') or 0.0))))
                if tr_ok and va_ok:
                    trg = float(tr['score'] - inc_tr['score']); vag = float(va['score'] - inc_va['score']) if has_val else trg
                    rrank = (0.65 * min(trg, vag) + 0.35 * vag, vag, trg); row['_robustRank'] = rrank
                    if best_chal is None or rrank > best_chal.get('_robustRank', (-1000000000.0, -1000000000.0, -1000000000.0)):
                        best_chal, best_chal_full = (row, o)
        challenger_bundle: dict[str, Any] | None = None
        if best_chal is not None and best_chal_full is not None:
            te_ch = replay_split_exact(test_segs, best_chal['overrides'], 'adaptive', initial_quote_y=initial_quote_y, entry=entry, record_steps=True)
            best_chal['test'] = _strip_replays(te_ch)
            challenger_bundle = {'row': best_chal, 'train': best_chal_full['train'], 'validation': best_chal_full['validation'], 'test': te_ch}
    finally:
        _VERIFY_CTX.clear()
    verify_ms = (time.perf_counter() - t1) * 1000.0; eff_w = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    if logger:
        logger.log('EXACT_VERIFY_DONE', f'Verified {len(verified_rows)} configs + static controls in {verify_ms:.1f} ms (workers={eff_w})', {'verifiedCount': len(verified_rows), 'verifyMs': round(verify_ms, 2), 'workers': eff_w})
    return {'deviceInfo': device_info, 'timingMs': {'gpuScreenMs': round(screen_ms, 2), 'exactVerifyMs': round(verify_ms, 2)}, 'totalScreened': len(configs), 'screenRows': screen_rows, 'verifiedRows': verified_rows, 'incumbent': incumbent_bundle, 'challenger': challenger_bundle, 'staticControls': static_controls}
