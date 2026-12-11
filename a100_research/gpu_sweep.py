from __future__ import annotations

import math
import os
import time
from typing import Any
import numpy as np

from . import _c_kernel
from .engine import DEFAULTS, _get_price_lut, replay_segment_exact, weights as shape_weights
from .schemas import strict_int
from .warehouse import PoolSegment, ensure_segment_c_data

_CAND_WEIGHTS_CACHE: tuple[np.ndarray, np.ndarray] | None = None
_SC_KEYS = ('lambda', 'kappaSol', 'targetRatio', 'minImprovementSol', 'uncertaintySol', 'cooldownSeconds',
            'forecastHorizonSeconds', 'trendEfficiencyThreshold', 'regimeLookback', 'trendLogReturnThreshold')
_STRUCTURED_CFGS = tuple(
    {k: v for k, v in zip(_SC_KEYS, row) if v is not None} for row in (
        (0.25, 0.12, 0.45, 0.002, 0.002, 90, 1200, None, None, None),
        (0.85, 0.3, 0.35, 0.005, 0.004, 180, None, None, None, None),
        (0.35, 0.1, 0.5, 0.001, 0.001, 60, 1800, 0.6, None, None),
        (0.3, 0.1, 0.45, 0.001, 0.0015, 60, 2400, None, 18, None),
        (1.5, 0.4, 0.3, 0.006, 0.006, 240, None, None, None, 0.018),
        (0.45, 0.18, 0.5, 0.0025, 0.0025, 90, 900, None, 10, None)))

def select_device(requested: str = 'auto') -> tuple[str, dict[str, Any]]:
    info: dict[str, Any] = {'requested': requested, 'backend': 'numpy_cpu', 'device': 'cpu', 'torchAvailable': False,
                            'cudaAvailable': False, 'gpuName': None, 'isA100': False, 'vramGb': None}
    if requested != 'cpu':
        try:
            import torch
            info.update({'torchAvailable': True, 'torchVersion': getattr(torch, '__version__', None)})
            if torch.cuda.is_available():
                pr = torch.cuda.get_device_properties(0)
                info.update({'cudaAvailable': True, 'backend': 'torch_cuda', 'device': 'cuda', 'gpuName': str(pr.name),
                             'isA100': 'A100' in str(pr.name).upper(), 'vramGb': round(pr.total_memory / 1024 ** 3, 2),
                             'cudaVersion': getattr(torch.version, 'cuda', None)})
                return ('cuda', info)
            if requested == 'cuda':
                raise RuntimeError('CUDA_REQUESTED_BUT_UNAVAILABLE')
        except ImportError:
            if requested == 'cuda':
                raise RuntimeError('TORCH_NOT_INSTALLED_FOR_CUDA')
    return ('cpu', info)

def generate_parameter_grid(max_configs: int = 256, seed: int = 42) -> list[dict[str, Any]]:
    configs: list[dict[str, Any]] = [{}] + list(_STRUCTURED_CFGS[:max(0, max_configs - 1)])
    if (n_rem := max_configs - len(configs)) <= 0:
        return configs[:max_configs]
    seen, rng = {tuple(sorted(c.items())) for c in configs}, np.random.default_rng(seed)
    u = [(rng.permutation(n_rem) + rng.uniform(0.0, 1.0, size=n_rem)) / n_rem for _ in range(10)]
    for i in range(n_rem):
        cand = {'lambda': round(float(math.exp(math.log(0.2) + u[0][i] * math.log(15.0))), 4),
                'kappaSol': round(float(0.05 + u[1][i] * 0.95), 4), 'targetRatio': round(float(0.25 + u[2][i] * 0.4), 4),
                'minImprovementSol': round(float(0.0005 + u[3][i] * 0.0145), 5), 'uncertaintySol': round(float(0.0005 + u[4][i] * 0.0115), 5),
                'cooldownSeconds': int(round(45 + u[5][i] * 855)), 'regimeLookback': int(round(6 + u[6][i] * 30)),
                'trendEfficiencyThreshold': round(float(0.45 + u[7][i] * 0.27), 4), 'trendLogReturnThreshold': round(float(0.008 + u[8][i] * 0.037), 4),
                'forecastHorizonSeconds': int(round(360 + u[9][i] * 3240))}
        if (key := tuple(sorted(cand.items()))) not in seen:
            seen.add(key)
            configs.append(cand)
    return configs

def _get_cand_weights() -> tuple[np.ndarray, np.ndarray]:
    global _CAND_WEIGHTS_CACHE
    if _CAND_WEIGHTS_CACHE is None:
        tmpls = [(({'spot_noactive': 'spot', 'curve_noactive': 'curve', 'bid_ask': 'bid_ask'}.get(sh, 'hybrid'),
                   w, sz, 0.7 * sz, *((0.75, 0.25, -1.0, 1.0) if sh == 'asymmetric' else (0.5, 0.5, 0.0, 0.0))))
                 for sh in ('bid_ask', 'hybrid', 'asymmetric', 'spot_noactive', 'curve_noactive') for w in (2, 4, 8) for sz in (0.5, 0.9)] + [
                    ('hybrid', 4, 0.5, 0.5, ab, aa, 0.0, 0.0) for ab in (0.0, 0.25, 0.5, 0.75, 1.0) for aa in (0.0, 0.25, 0.5, 0.75, 1.0)]
        wx, wy = np.zeros((len(tmpls), 17), dtype=np.float64), np.zeros((len(tmpls), 17), dtype=np.float64)
        for ci, (b_sh, w, bf, af, ab, aa, sb, sa) in enumerate(tmpls):
            wb, wa = shape_weights(w, b_sh, ab, sb), shape_weights(w, b_sh, aa, sa)
            for k in range(w):
                wy[ci, 8 - (k + 1)], wx[ci, 8 + (k + 1)] = bf * wb[k], af * wa[k]
        _CAND_WEIGHTS_CACHE = (wx, wy)
    return _CAND_WEIGHTS_CACHE

_seg_has_elig = lambda cd: cd.setdefault('_has_elig', any(
    abs(int(cd['bin_id'][bi]) - int(cd['snap_aid'][ti])) <= 8 and (int(cd['bin_flags'][bi]) & 7) == 7
    for ti in range(int(cd['T'])) for bi in range(int(cd['snap_off'][ti]), int(cd['snap_off'][ti + 1]))))
_screen_row = lambda cid, cfg, ma, md, fees, reb, alp: {
    'configId': cid, 'isIncumbent': cid == 0, 'overrides': cfg, 'screenTrainAlphaPct': round(ma, 6), 'screenTrainMaxDrawdownPct': round(md, 6),
    'screenTrainFeesY': round(fees, 6), 'screenTrainRebalances': reb, 'screenTrainActiveLpPct': round(alp, 2), 'screenScore': round(ma - 0.5 * md, 6)}
_strip_replays = lambda s: {k: v for k, v in s.items() if k != 'replays'}

def screen_configs_gpu(segments: list[PoolSegment], configs: list[dict[str, Any]], initial_quote_y: float = 10.0, entry: str = 'holding', device: str = 'cpu') -> list[dict[str, Any]]:
    if not segments or not configs:
        return []
    lb = np.array([strict_int(c.get('regimeLookback', DEFAULTS['regimeLookback']), 'regimeLookback') for c in configs], dtype=np.float64)
    if _c_kernel.AVAILABLE and os.environ.get('DLMM_DISABLE_NATIVE') != '1':
        p = lambda k: np.array([float(c.get(k, DEFAULTS[k])) for c in configs], dtype=np.float64)
        cand_wx, cand_wy = _get_cand_weights()
        seg_meta = [(cd, s.decimals_x, s.decimals_y, s.bin_step, s.anchor_price)
                    for s in segments if (cd := ensure_segment_c_data(s))['T'] >= 3 and _seg_has_elig(cd)]
        tot_s = sum(int(m[0]['T']) for m in seg_meta)
        cp = np.ascontiguousarray(np.column_stack([p('lambda'), p('kappaSol'), p('targetRatio'), p('minImprovementSol'), p('uncertaintySol'),
                                                   p('cooldownSeconds'), lb, p('trendEfficiencyThreshold'), p('trendLogReturnThreshold'), p('forecastHorizonSeconds')]), dtype=np.float64)
        out = _c_kernel.screen_configs_c_wrap(
            seg_meta, _get_price_lut(DEFAULTS), cp, p('stressLogReturnThreshold'), cand_wx, cand_wy, int(entry == 'holding'),
            initial_quote_y, float(DEFAULTS['operationCostSol']), min(1.0, initial_quote_y * 0.1), float(DEFAULTS['maxBinShare']),
            int(DEFAULTS['maxRebalances']), float(DEFAULTS['minDepthSol']), float(DEFAULTS['minFlowSol']),
            int(DEFAULTS['toxicMarkoutMinSamples']), float(DEFAULTS['toxicMarkoutBps']), int(DEFAULTS['markoutSeconds']), int(DEFAULTS['maxReferenceAge']))
        if out is not None:
            ns = max(1, len(seg_meta))
            return [_screen_row(i, cfg, float(out[i, 0] / ns), float(out[i, 1]), float(out[i, 2]), int(round(float(out[i, 3]))), float(out[i, 4] / max(1, tot_s) * 100.0)) for i, cfg in enumerate(configs)]
    return [_screen_row(i, cfg, float(sp.get('netAlphaPct') or 0.0), float(sp.get('maxDrawdownPct') or 0.0), float(sp.get('grossFeeY') or 0.0), int(sp.get('rebalances') or 0), float(sp.get('activeLpPct') or 0.0))
            for i, cfg in enumerate(configs) for sp in (replay_split_exact(segments, cfg, 'adaptive', initial_quote_y=initial_quote_y, entry=entry),)]

def replay_split_exact(segments: list[PoolSegment], cfg_overrides: dict[str, Any] | None, mode: str, initial_quote_y: float = 10.0, entry: str = 'holding', record_steps: bool = False) -> dict[str, Any]:
    reps = [replay_segment_exact(seg, cfg_overrides=cfg_overrides, mode=mode, initial_quote_y=initial_quote_y, entry=entry, record_steps=record_steps)
            for seg in (segments or ()) if sum(1 for s in seg.snapshots if s.price_human is not None and s.price_human > 0) >= 2]
    if not reps:
        return {'mode': mode, 'segmentCount': 0, 'netAlphaPct': None, 'netAlphaY': None, 'netPnlPct': None, 'grossFeeY': None, 'costY': None,
                'ilInventoryY': None, 'maxDrawdownPct': None, 'rebalances': 0, 'entries': 0, 'timeInRangePct': None, 'activeLpPct': None, 'riskBreaches': 0, 'score': None, 'replays': []}
    n, ma, mdd, rb = len(reps), sum(r.net_alpha_pct for r in reps) / len(reps), max(r.max_drawdown_pct for r in reps), sum(r.risk_breaches for r in reps)
    return {'mode': mode, 'segmentCount': n, 'netAlphaPct': round(ma, 6), 'netAlphaY': round(sum(r.net_alpha_y for r in reps), 6),
            'netPnlPct': round(sum(r.net_pnl_pct for r in reps) / n, 6), 'grossFeeY': round(sum(r.gross_fee_y for r in reps), 6),
            'costY': round(sum(r.cost_y for r in reps), 6), 'ilInventoryY': round(sum(r.il_inventory_y for r in reps), 6),
            'maxDrawdownPct': round(mdd, 6), 'rebalances': sum(r.rebalances for r in reps), 'entries': sum(r.entries for r in reps),
            'timeInRangePct': round(sum(r.time_in_range_pct for r in reps) / n, 2), 'activeLpPct': round(sum(r.active_lp_pct for r in reps) / n, 2),
            'riskBreaches': rb, 'score': round(ma - 0.5 * mdd - 0.5 * rb, 6), 'replays': reps}

def run_gpu_sweep(train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment], initial_quote_y: float = 10.0,
                  entry: str = 'holding', device_request: str = 'auto', max_configs: int = 256, top_k: int = 12, seed: int = 42, logger: Any = None, workers: int = 0) -> dict[str, Any]:
    device, dev_info = select_device(device_request)
    configs, t0 = generate_parameter_grid(max_configs=max_configs, seed=seed), time.perf_counter()
    srows = screen_configs_gpu(train_segs, configs, initial_quote_y=initial_quote_y, entry=entry, device=device)
    s_ms = (time.perf_counter() - t0) * 1000.0
    if logger:
        logger.log('GPU_SCREEN_DONE', f"Screened {len(configs)} configs on {dev_info['backend']} in {s_ms:.1f} ms", {'configs': len(configs), 'screenMs': round(s_ms, 2), **dev_info})
    ranked = sorted(srows, reverse=True, key=lambda r: (r['screenScore'], int(r['screenTrainActiveLpPct'] > 0), -r['configId']))
    sel_ids, t1 = list(dict.fromkeys([0, *(r['configId'] for r in ranked)]))[:min(len(configs), max(2, top_k + 1))], time.perf_counter()
    r_ex = lambda segs, ov, m, rec=False: replay_split_exact(segs, ov, m, initial_quote_y=initial_quote_y, entry=entry, record_steps=rec)
    sc = {sm: {k: _strip_replays(r_ex(segs, None, sm)) for k, segs in (('train', train_segs), ('validation', val_segs), ('test', test_segs))} for sm in ('no_lp', 'spot', 'curve', 'bid_ask')}
    md = 0.03 if max_configs > 16 else 0.0001
    ok_sp = lambda sp, isp: sp['score'] is not None and isp['score'] is not None and sp['riskBreaches'] <= isp['riskBreaches'] and float(sp.get('maxDrawdownPct') or 0.0) <= float(isp.get('maxDrawdownPct') or 0.0) + 1.5 and sp['score'] > isp['score'] + md
    s_by_id, vrows, inc_b, bch, bch_f = {r['configId']: r for r in srows}, [], None, None, None
    for cid in sel_ids:
        ov = configs[cid]
        tr, va, te = r_ex(train_segs, ov, 'adaptive', True), r_ex(val_segs, ov, 'adaptive', True), r_ex(test_segs, ov, 'adaptive', True) if cid == 0 else None
        row = {'configId': cid, 'isIncumbent': cid == 0, 'overrides': ov, 'screen': s_by_id[cid], 'train': _strip_replays(tr), 'validation': _strip_replays(va), 'test': _strip_replays(te) if te else None}
        vrows.append(row)
        if cid == 0:
            inc_b = {'row': row, 'train': tr, 'validation': va, 'test': te}
        elif inc_b is not None:
            itr, iva = inc_b['train'], inc_b['validation']
            hv = iva['segmentCount'] > 0 and iva['score'] is not None
            if ok_sp(tr, itr) and (not hv or (ok_sp(va, iva) and (max_configs <= 16 or float(va.get('netAlphaPct') or 0.0) > max(0.02, float(iva.get('netAlphaPct') or 0.0))))):
                trg, vag = float(tr['score'] - itr['score']), float(va['score'] - iva['score']) if hv else float(tr['score'] - itr['score'])
                row['_robustRank'] = rk = (0.65 * min(trg, vag) + 0.35 * vag, vag, trg)
                if bch is None or rk > bch.get('_robustRank', (-1e9, -1e9, -1e9)):
                    bch, bch_f = row, {'train': tr, 'validation': va}
    chal_b = None
    if bch is not None and bch_f is not None:
        te_ch = r_ex(test_segs, bch['overrides'], 'adaptive', True)
        bch['test'] = _strip_replays(te_ch)
        chal_b = {'row': bch, 'train': bch_f['train'], 'validation': bch_f['validation'], 'test': te_ch}
    v_ms = (time.perf_counter() - t1) * 1000.0
    if logger:
        logger.log('EXACT_VERIFY_DONE', f'Verified {len(vrows)} configs + static controls in {v_ms:.1f} ms', {'verifiedCount': len(vrows), 'verifyMs': round(v_ms, 2)})
    return {'deviceInfo': dev_info, 'timingMs': {'gpuScreenMs': round(s_ms, 2), 'exactVerifyMs': round(v_ms, 2)}, 'totalScreened': len(configs),
            'screenRows': srows, 'verifiedRows': vrows, 'incumbent': inc_b, 'challenger': chal_b, 'staticControls': sc}
