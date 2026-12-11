from __future__ import annotations

import math
import multiprocessing as mp
import os
import time
from typing import Any
import numpy as np

from . import _c_kernel
from .engine import DEFAULTS, _get_price_lut, replay_segment_exact, weights as shape_weights
from .schemas import strict_int
from .warehouse import PoolSegment, ensure_segment_c_data

_CAND_WEIGHTS_CACHE: tuple[np.ndarray, np.ndarray] | None = None


def select_device(requested: str = 'auto') -> tuple[str, dict[str, Any]]:
    info: dict[str, Any] = {
        'requested': requested, 'backend': 'numpy_cpu', 'device': 'cpu', 'torchAvailable': False,
        'cudaAvailable': False, 'gpuName': None, 'isA100': False, 'vramGb': None,
    }
    if requested != 'cpu':
        try:
            import torch
            info.update({'torchAvailable': True, 'torchVersion': getattr(torch, '__version__', None)})
            if torch.cuda.is_available():
                pr = torch.cuda.get_device_properties(0)
                nm = str(pr.name)
                info.update({'cudaAvailable': True, 'backend': 'torch_cuda', 'device': 'cuda', 'gpuName': nm,
                             'isA100': 'A100' in nm.upper(), 'vramGb': round(pr.total_memory / 1024 ** 3, 2),
                             'cudaVersion': getattr(torch.version, 'cuda', None)})
                return ('cuda', info)
            if requested == 'cuda':
                raise RuntimeError('CUDA_REQUESTED_BUT_UNAVAILABLE')
        except ImportError:
            if requested == 'cuda':
                raise RuntimeError('TORCH_NOT_INSTALLED_FOR_CUDA')
    return ('cpu', info)


_STRUCTURED_CFGS = (
    {'lambda': 0.25, 'kappaSol': 0.12, 'targetRatio': 0.45, 'minImprovementSol': 0.002,
     'uncertaintySol': 0.002, 'cooldownSeconds': 90, 'forecastHorizonSeconds': 1200},
    {'lambda': 0.85, 'kappaSol': 0.3, 'targetRatio': 0.35, 'minImprovementSol': 0.005,
     'uncertaintySol': 0.004, 'cooldownSeconds': 180},
    {'lambda': 0.35, 'kappaSol': 0.1, 'targetRatio': 0.5, 'minImprovementSol': 0.001, 'uncertaintySol': 0.001,
     'cooldownSeconds': 60, 'trendEfficiencyThreshold': 0.6, 'forecastHorizonSeconds': 1800},
    {'lambda': 0.3, 'kappaSol': 0.1, 'targetRatio': 0.45, 'minImprovementSol': 0.001, 'uncertaintySol': 0.0015,
     'cooldownSeconds': 60, 'regimeLookback': 18, 'forecastHorizonSeconds': 2400},
    {'lambda': 1.5, 'kappaSol': 0.4, 'targetRatio': 0.3, 'minImprovementSol': 0.006, 'uncertaintySol': 0.006,
     'cooldownSeconds': 240, 'trendLogReturnThreshold': 0.018},
    {'lambda': 0.45, 'kappaSol': 0.18, 'targetRatio': 0.5, 'minImprovementSol': 0.0025, 'uncertaintySol': 0.0025,
     'cooldownSeconds': 90, 'regimeLookback': 10, 'forecastHorizonSeconds': 900},
)


def generate_parameter_grid(max_configs: int = 256, seed: int = 42) -> list[dict[str, Any]]:
    configs: list[dict[str, Any]] = [{}]
    if max_configs <= 1:
        return configs
    seen = {()}
    for sc in _STRUCTURED_CFGS:
        if len(configs) >= max_configs:
            break
        if (key := tuple(sorted(sc.items()))) not in seen:
            seen.add(key)
            configs.append(sc)
    if (n_rem := max_configs - len(configs)) <= 0:
        return configs
    rng = np.random.default_rng(seed)
    u = [(rng.permutation(n_rem) + rng.uniform(0.0, 1.0, size=n_rem)) / n_rem for _ in range(10)]
    for i in range(n_rem):
        cand = {
            'lambda': round(float(math.exp(math.log(0.2) + u[0][i] * (math.log(3.0) - math.log(0.2)))), 4),
            'kappaSol': round(float(0.05 + u[1][i] * 0.95), 4), 'targetRatio': round(float(0.25 + u[2][i] * 0.4), 4),
            'minImprovementSol': round(float(0.0005 + u[3][i] * 0.0145), 5),
            'uncertaintySol': round(float(0.0005 + u[4][i] * 0.0115), 5),
            'cooldownSeconds': int(round(45 + u[5][i] * 855)), 'regimeLookback': int(round(6 + u[6][i] * 30)),
            'trendEfficiencyThreshold': round(float(0.45 + u[7][i] * 0.27), 4),
            'trendLogReturnThreshold': round(float(0.008 + u[8][i] * 0.037), 4),
            'forecastHorizonSeconds': int(round(360 + u[9][i] * 3240)),
        }
        if (key := tuple(sorted(cand.items()))) not in seen:
            seen.add(key)
            configs.append(cand)
    return configs


def _get_cand_weights() -> tuple[np.ndarray, np.ndarray]:
    global _CAND_WEIGHTS_CACHE
    if _CAND_WEIGHTS_CACHE is not None:
        return _CAND_WEIGHTS_CACHE
    templates: list[tuple[str, int, float, float, float, float, float, float]] = []
    for sh in ('bid_ask', 'hybrid', 'asymmetric', 'spot_noactive', 'curve_noactive'):
        b_sh = {'spot_noactive': 'spot', 'curve_noactive': 'curve', 'bid_ask': 'bid_ask'}.get(sh, 'hybrid')
        ab, aa, sb, sa = (0.75, 0.25, -1.0, 1.0) if sh == 'asymmetric' else (0.5, 0.5, 0.0, 0.0)
        for w in (2, 4, 8):
            for sz in (0.5, 0.9):
                templates.append((b_sh, w, sz, 0.7 * sz, ab, aa, sb, sa))
    for ab in (0.0, 0.25, 0.5, 0.75, 1.0):
        for aa in (0.0, 0.25, 0.5, 0.75, 1.0):
            templates.append(('hybrid', 4, 0.5, 0.5, ab, aa, 0.0, 0.0))
    cand_wx = np.zeros((len(templates), 17), dtype=np.float64)
    cand_wy = np.zeros((len(templates), 17), dtype=np.float64)
    for ci, (b_sh, w, bf, af, ab, aa, sb, sa) in enumerate(templates):
        wb, wa = shape_weights(w, b_sh, ab, sb), shape_weights(w, b_sh, aa, sa)
        for k in range(w):
            cand_wy[ci, 8 - (k + 1)], cand_wx[ci, 8 + (k + 1)] = bf * wb[k], af * wa[k]
    _CAND_WEIGHTS_CACHE = (cand_wx, cand_wy)
    return _CAND_WEIGHTS_CACHE


def _seg_has_eligible_bin(cd: dict[str, Any]) -> bool:
    if (cached := cd.get('_has_elig')) is not None:
        return bool(cached)
    ok = any(
        abs(int(cd['bin_id'][bi]) - int(cd['snap_aid'][ti])) <= 8 and (int(cd['bin_flags'][bi]) & 7) == 7
        for ti in range(int(cd['T'])) for bi in range(int(cd['snap_off'][ti]), int(cd['snap_off'][ti + 1]))
    )
    cd['_has_elig'] = ok
    return ok


def _screen_row(cid: int, cfg: dict[str, Any], ma: float, md: float, fees: float, reb: int, alp: float) -> dict[str, Any]:
    return {'configId': cid, 'isIncumbent': cid == 0, 'overrides': cfg, 'screenTrainAlphaPct': round(ma, 6),
            'screenTrainMaxDrawdownPct': round(md, 6), 'screenTrainFeesY': round(fees, 6),
            'screenTrainRebalances': reb, 'screenTrainActiveLpPct': round(alp, 2),
            'screenScore': round(ma - 0.5 * md, 6)}


def screen_configs_gpu(
    segments: list[PoolSegment], configs: list[dict[str, Any]],
    initial_quote_y: float = 10.0, entry: str = 'holding', device: str = 'cpu',
) -> list[dict[str, Any]]:
    if not segments or not configs:
        return []
    lb = np.array([strict_int(c.get('regimeLookback', DEFAULTS['regimeLookback']), 'regimeLookback') for c in configs],
                  dtype=np.float64)
    if _c_kernel.AVAILABLE and os.environ.get('DLMM_DISABLE_NATIVE') != '1':
        p = lambda k: np.array([float(c.get(k, DEFAULTS[k])) for c in configs], dtype=np.float64)
        cand_wx, cand_wy = _get_cand_weights()
        seg_meta, total_steps = [], 0
        for seg in segments:
            cd = ensure_segment_c_data(seg)
            if cd['T'] >= 3 and _seg_has_eligible_bin(cd):
                seg_meta.append((cd, seg.decimals_x, seg.decimals_y, seg.bin_step, seg.anchor_price))
                total_steps += int(cd['T'])
        cfg_params = np.column_stack([
            p('lambda'), p('kappaSol'), p('targetRatio'), p('minImprovementSol'), p('uncertaintySol'),
            p('cooldownSeconds'), lb, p('trendEfficiencyThreshold'), p('trendLogReturnThreshold'),
            p('forecastHorizonSeconds'),
        ])
        out_agg = _c_kernel.screen_configs_c_wrap(
            seg_meta, _get_price_lut(DEFAULTS), np.ascontiguousarray(cfg_params, dtype=np.float64),
            p('stressLogReturnThreshold'), cand_wx, cand_wy, int(entry == 'holding'), initial_quote_y,
            float(DEFAULTS['operationCostSol']), min(1.0, initial_quote_y * 0.1), float(DEFAULTS['maxBinShare']),
            int(DEFAULTS['maxRebalances']), float(DEFAULTS['minDepthSol']), float(DEFAULTS['minFlowSol']),
            int(DEFAULTS['toxicMarkoutMinSamples']), float(DEFAULTS['toxicMarkoutBps']),
            int(DEFAULTS['markoutSeconds']), int(DEFAULTS['maxReferenceAge']),
        )
        if out_agg is not None:
            n_seg = max(1, len(seg_meta))
            return [_screen_row(i, cfg, float(out_agg[i, 0] / n_seg), float(out_agg[i, 1]), float(out_agg[i, 2]),
                                int(round(float(out_agg[i, 3]))), float(out_agg[i, 4] / max(1, total_steps) * 100.0))
                    for i, cfg in enumerate(configs)]
    rows = []
    for i, cfg in enumerate(configs):
        sp = replay_split_exact(segments, cfg, 'adaptive', initial_quote_y=initial_quote_y, entry=entry)
        rows.append(_screen_row(i, cfg, float(sp.get('netAlphaPct') or 0.0), float(sp.get('maxDrawdownPct') or 0.0),
                                float(sp.get('grossFeeY') or 0.0), int(sp.get('rebalances') or 0),
                                float(sp.get('activeLpPct') or 0.0)))
    return rows


def replay_split_exact(
    segments: list[PoolSegment], cfg_overrides: dict[str, Any] | None, mode: str,
    initial_quote_y: float = 10.0, entry: str = 'holding', record_steps: bool = False,
) -> dict[str, Any]:
    replays = [replay_segment_exact(seg, cfg_overrides=cfg_overrides, mode=mode, initial_quote_y=initial_quote_y,
                                    entry=entry, record_steps=record_steps)
               for seg in segments if sum(1 for s in seg.snapshots if s.price_human is not None and s.price_human > 0) >= 2
               ] if segments else []
    if not replays:
        return {'mode': mode, 'segmentCount': 0, 'netAlphaPct': None, 'netAlphaY': None, 'netPnlPct': None,
                'grossFeeY': None, 'costY': None, 'ilInventoryY': None, 'maxDrawdownPct': None, 'rebalances': 0,
                'entries': 0, 'timeInRangePct': None, 'activeLpPct': None, 'riskBreaches': 0, 'score': None,
                'replays': []}
    n, ma = len(replays), sum(r.net_alpha_pct for r in replays) / len(replays)
    mdd, rb = max(r.max_drawdown_pct for r in replays), sum(r.risk_breaches for r in replays)
    return {
        'mode': mode, 'segmentCount': n, 'netAlphaPct': round(ma, 6),
        'netAlphaY': round(sum(r.net_alpha_y for r in replays), 6),
        'netPnlPct': round(sum(r.net_pnl_pct for r in replays) / n, 6),
        'grossFeeY': round(sum(r.gross_fee_y for r in replays), 6), 'costY': round(sum(r.cost_y for r in replays), 6),
        'ilInventoryY': round(sum(r.il_inventory_y for r in replays), 6), 'maxDrawdownPct': round(mdd, 6),
        'rebalances': sum(r.rebalances for r in replays), 'entries': sum(r.entries for r in replays),
        'timeInRangePct': round(sum(r.time_in_range_pct for r in replays) / n, 2),
        'activeLpPct': round(sum(r.active_lp_pct for r in replays) / n, 2),
        'riskBreaches': rb, 'score': round(ma - 0.5 * mdd - 0.5 * rb, 6), 'replays': replays,
    }


_VERIFY_CTX: dict[str, Any] = {}
_strip_replays = lambda s: {k: v for k, v in s.items() if k != 'replays'}


def _verify_worker(task: dict[str, Any]) -> dict[str, Any]:
    tr_s, va_s, te_s = _VERIFY_CTX['train_segs'], _VERIFY_CTX['val_segs'], _VERIFY_CTX['test_segs']
    iqy, ent, kind = _VERIFY_CTX['initial_quote_y'], _VERIFY_CTX['entry'], task['kind']
    if kind == 'adaptive':
        cid, ov = task['configId'], task['overrides']
        return {'kind': 'adaptive', 'configId': cid,
                'train': replay_split_exact(tr_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True),
                'validation': replay_split_exact(va_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True),
                'test': (replay_split_exact(te_s, ov, 'adaptive', initial_quote_y=iqy, entry=ent, record_steps=True)
                         if cid == 0 else None)}
    sm = task['mode']
    return {'kind': 'static', 'mode': sm,
            **{k: _strip_replays(replay_split_exact(segs, None, sm, initial_quote_y=iqy, entry=ent))
               for k, segs in (('train', tr_s), ('validation', va_s), ('test', te_s))}}


def _run_verify_tasks(tasks: list[dict[str, Any]], workers: int) -> list[dict[str, Any]]:
    eff_w = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    tot_snaps = sum(len(s.snapshots) for sp in ('train_segs', 'val_segs', 'test_segs')
                    for s in _VERIFY_CTX.get(sp, ()) if hasattr(s, 'snapshots'))
    if eff_w > 1 and len(tasks) >= 4 and tot_snaps * len(tasks) >= 6000 and 'fork' in mp.get_all_start_methods():
        try:
            with mp.get_context('fork').Pool(processes=min(eff_w, len(tasks))) as pool:
                return pool.map(_verify_worker, tasks)
        except Exception:
            pass
    return [_verify_worker(t) for t in tasks]


def run_gpu_sweep(
    train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment],
    initial_quote_y: float = 10.0, entry: str = 'holding', device_request: str = 'auto',
    max_configs: int = 256, top_k: int = 12, seed: int = 42, logger: Any = None, workers: int = 0,
) -> dict[str, Any]:
    device, device_info = select_device(device_request)
    configs, t0 = generate_parameter_grid(max_configs=max_configs, seed=seed), time.perf_counter()
    screen_rows = screen_configs_gpu(train_segs, configs, initial_quote_y=initial_quote_y, entry=entry, device=device)
    screen_ms = (time.perf_counter() - t0) * 1000.0
    if logger:
        logger.log('GPU_SCREEN_DONE', f"Screened {len(configs)} configs on {device_info['backend']} "
                   f"({device_info.get('gpuName') or 'CPU'}) in {screen_ms:.1f} ms",
                   {'configs': len(configs), 'screenMs': round(screen_ms, 2), **device_info})
    ranked = sorted(screen_rows, reverse=True,
                    key=lambda r: (r['screenScore'], 1 if r['screenTrainActiveLpPct'] > 0 else 0, -r['configId']))
    selected_ids = [0]
    for r in ranked:
        if r['configId'] not in selected_ids:
            selected_ids.append(r['configId'])
        if len(selected_ids) >= min(len(configs), max(2, top_k + 1)):
            break
    t1 = time.perf_counter()
    verified_rows, incumbent_bundle, best_chal, best_chal_full = [], None, None, None
    screen_by_id = {r['configId']: r for r in screen_rows}
    _VERIFY_CTX.clear()
    _VERIFY_CTX.update({'train_segs': train_segs, 'val_segs': val_segs, 'test_segs': test_segs,
                        'initial_quote_y': initial_quote_y, 'entry': entry})
    try:
        tasks = ([{'kind': 'adaptive', 'configId': cid, 'overrides': configs[cid]} for cid in selected_ids]
                 + [{'kind': 'static', 'mode': sm} for sm in ('no_lp', 'spot', 'curve', 'bid_ask')])
        outputs = _run_verify_tasks(tasks, workers=workers)
        static_controls = {o['mode']: {k: o[k] for k in ('train', 'validation', 'test')}
                           for o in outputs if o['kind'] == 'static'}
        min_delta = 0.03 if max_configs > 16 else 0.0001
        ok_split = lambda sp, isp: (
            sp['score'] is not None and isp['score'] is not None and sp['riskBreaches'] <= isp['riskBreaches']
            and float(sp.get('maxDrawdownPct') or 0.0) <= float(isp.get('maxDrawdownPct') or 0.0) + 1.5
            and sp['score'] > isp['score'] + min_delta)
        for o in (x for x in outputs if x['kind'] == 'adaptive'):
            cid, tr, va, te = o['configId'], o['train'], o['validation'], o['test']
            row = {'configId': cid, 'isIncumbent': cid == 0, 'overrides': configs[cid], 'screen': screen_by_id[cid],
                   'train': _strip_replays(tr), 'validation': _strip_replays(va),
                   'test': _strip_replays(te) if te is not None else None}
            verified_rows.append(row)
            if cid == 0:
                incumbent_bundle = {'row': row, 'train': tr, 'validation': va, 'test': te}
            elif incumbent_bundle is not None:
                inc_tr, inc_va = incumbent_bundle['train'], incumbent_bundle['validation']
                has_val = inc_va['segmentCount'] > 0 and inc_va['score'] is not None
                va_ok = not has_val or (ok_split(va, inc_va) and (
                    max_configs <= 16
                    or float(va.get('netAlphaPct') or 0.0) > max(0.02, float(inc_va.get('netAlphaPct') or 0.0))))
                if ok_split(tr, inc_tr) and va_ok:
                    trg = float(tr['score'] - inc_tr['score'])
                    vag = float(va['score'] - inc_va['score']) if has_val else trg
                    row['_robustRank'] = rrank = (0.65 * min(trg, vag) + 0.35 * vag, vag, trg)
                    if best_chal is None or rrank > best_chal.get('_robustRank', (-1e9, -1e9, -1e9)):
                        best_chal, best_chal_full = row, o
        challenger_bundle = None
        if best_chal is not None and best_chal_full is not None:
            te_ch = replay_split_exact(test_segs, best_chal['overrides'], 'adaptive',
                                       initial_quote_y=initial_quote_y, entry=entry, record_steps=True)
            best_chal['test'] = _strip_replays(te_ch)
            challenger_bundle = {'row': best_chal, 'train': best_chal_full['train'],
                                 'validation': best_chal_full['validation'], 'test': te_ch}
    finally:
        _VERIFY_CTX.clear()
    verify_ms = (time.perf_counter() - t1) * 1000.0
    eff_w = min(os.cpu_count() or 1, 12) if workers <= 0 else workers
    if logger:
        logger.log('EXACT_VERIFY_DONE', f'Verified {len(verified_rows)} configs + static controls in '
                   f'{verify_ms:.1f} ms (workers={eff_w})',
                   {'verifiedCount': len(verified_rows), 'verifyMs': round(verify_ms, 2), 'workers': eff_w})
    return {'deviceInfo': device_info, 'timingMs': {'gpuScreenMs': round(screen_ms, 2),
                                                    'exactVerifyMs': round(verify_ms, 2)},
            'totalScreened': len(configs), 'screenRows': screen_rows, 'verifiedRows': verified_rows,
            'incumbent': incumbent_bundle, 'challenger': challenger_bundle, 'staticControls': static_controls}
