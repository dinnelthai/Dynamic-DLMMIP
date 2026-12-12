from __future__ import annotations; from bisect import bisect_left; from collections import Counter, OrderedDict; import copy; from dataclasses import dataclass, field
import math; import threading; from typing import Any, Callable; import numpy as np; from ._c_kernel import evaluate_plans_c
from .ledger import CAP_SCALE, U64_MAX, LedgerError, PaperLedger, map_human_bins_to_shares, raw_to_human, scaled_float
from .warehouse import PoolSegment, PoolSnapshot; EPS = 1e-09
DEFAULTS: dict[str, Any] = {'binStepBps': 100, 'anchorPrice': 0.0001, 'maxInventoryRatio': 0.65, 'maxInventoryTokens': 200000, 'minSolReserve': 1, 'maxLossSol': 6, 'stressDrop': 0.6, 'maxBinShare': 0.1, 'lambda': 0.5, 'kappaSol': 0.2, 'targetRatio': 0.45, 'beta': 0.95, 'minImprovementSol': 0.005, 'uncertaintySol': 0.005, 'operationCostSol': 0.002, 'cooldownSeconds': 120, 'executionDelaySeconds': 10, 'maxRebalances': 8, 'maxTurnoverSol': 30, 'maxReferenceAge': 120, 'maxReferenceDivergence': 0.05, 'minDepthSol': 2, 'maxHolderShare': 0.55, 'minFlowSol': 1, 'markoutSeconds': 30, 'regimeLookback': 12, 'regimeMinObservations': 3, 'trendEfficiencyThreshold': 0.65, 'trendLogReturnThreshold': 0.025, 'stressLogReturnThreshold': 0.2, 'holderOutflowThreshold': 0.1, 'toxicMarkoutBps': 100, 'toxicMarkoutMinSamples': 3, 'forecastSteps': 8, 'forecastHorizonSeconds': 480, 'feeBps': 30, 'protocolShare': 0.05, 'slippageBps': 50, 'referencePrice': 0.0001}
TUNING_KEYS = ('lambda', 'kappaSol', 'targetRatio', 'minImprovementSol', 'uncertaintySol', 'cooldownSeconds')
REGIME_TUNING_KEYS = ('regimeLookback', 'trendEfficiencyThreshold', 'trendLogReturnThreshold', 'stressLogReturnThreshold', 'forecastHorizonSeconds')
ALL_TUNABLE_KEYS = TUNING_KEYS + REGIME_TUNING_KEYS
_UNIT_KEYS = ('maxInventoryRatio', 'stressDrop', 'maxBinShare', 'targetRatio', 'beta', 'maxReferenceDivergence', 'maxHolderShare', 'protocolShare', 'trendEfficiencyThreshold', 'holderOutflowThreshold')
_LUT_HALF = 16384
_LUT_CACHE: dict[tuple[float, float], np.ndarray] = {}; _PRICE_OVERFLOW_CACHE: dict[tuple[float, float, int], float] = {}
_WEIGHTS_CACHE: dict[tuple[int, str, float, float], tuple[float, ...]] = {}
_STATIC_PLAN_CACHE: dict[Any, tuple[list[dict[str, Any]], list[dict[str, Any]], list[int]]] = {}
_SEG_PRECOMP_MAX = 16
_SEG_PRECOMP_LOCK = threading.Lock()
_SEG_PRECOMP_CACHE: OrderedDict[tuple[int, int, int, int], dict[str, Any]] = OrderedDict()
class _BoundedOrderedDict(OrderedDict):
    def __init__(self, maxsize: int=2048) -> None:
        super().__init__()
        self._maxsize = maxsize
    def __setitem__(self, key: Any, value: Any) -> None:
        if key in self:
            self.move_to_end(key)
        super().__setitem__(key, value)
        while len(self) > self._maxsize:
            self.popitem(last=False)
def _js_round(x: float) -> int:
    return int(math.floor(x + 0.5))
def _clip(x: float, lo: float, hi: float) -> float:
    return hi if x > hi else lo if x < lo else x
def _is_finite_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and (not isinstance(v, bool)) and math.isfinite(v)
def _finite(v: Any, name: str, lo: float=0.0, hi: float=float('inf')) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or (not math.isfinite(v)) or (v < lo) or (v > hi):
        raise ValueError(f'{name} invalid')
    return float(v)
def _get_price_lut(c: dict[str, Any]) -> np.ndarray:
    key = (float(c['anchorPrice']), float(c['binStepBps'])); lut = _LUT_CACHE.get(key)
    if lut is None:
        if len(_LUT_CACHE) >= 32:
            _LUT_CACHE.clear()
        exps = np.arange(-_LUT_HALF, _LUT_HALF + 1, dtype=np.float64)
        with np.errstate(over='ignore', under='ignore'):
            lut = np.ascontiguousarray(key[0] * (1.0 + key[1] / 10000.0) ** exps, dtype=np.float64)
        _LUT_CACHE[key] = lut
    return lut
def _fast_price(c: dict[str, Any], lut: np.ndarray, bid: int) -> float:
    if -_LUT_HALF <= bid <= _LUT_HALF:
        p = float(lut[bid + _LUT_HALF])
        if p > 0.0 and math.isfinite(p):
            return p
    return price(c, bid)
def config(overrides: dict[str, Any] | None=None) -> dict[str, Any]:
    ov = overrides or {}
    for k in ov:
        if k not in DEFAULTS:
            raise ValueError(f'Unknown parameter {k}')
    c = {**DEFAULTS, **ov}
    for k, v in c.items():
        _finite(v, k)
    for k in _UNIT_KEYS:
        _finite(c[k], k, 0.0, 1.0)
    if not (isinstance(c['regimeLookback'], int) and 3 <= c['regimeLookback'] <= 1000 and isinstance(c['regimeMinObservations'], int) and (3 <= c['regimeMinObservations'] <= c['regimeLookback']) and isinstance(c['toxicMarkoutMinSamples'], int) and (c['toxicMarkoutMinSamples'] >= 1)):
        raise ValueError('invalid regime sample domain')
    if not (c['beta'] < 1 and c['maxBinShare'] > 0 and (c['binStepBps'] > 0) and (c['anchorPrice'] > 0) and (c['referencePrice'] > 0) and (c['feeBps'] < 10000) and (c['slippageBps'] < 10000) and isinstance(c['forecastSteps'], int) and (2 <= c['forecastSteps'] <= 100) and (c['forecastHorizonSeconds'] > 0) and isinstance(c['maxRebalances'], int)):
        raise ValueError('invalid config domain')
    return c
def price(c: dict[str, Any], bid: int) -> float:
    if isinstance(bid, bool) or not isinstance(bid, int):
        raise ValueError('bin id must be integer')
    if -_LUT_HALF <= bid <= _LUT_HALF:
        p = float(_get_price_lut(c)[bid + _LUT_HALF])
        if not math.isfinite(p) or p <= 0.0:
            raise ValueError('bin price invalid')
        return p
    key = (float(c['anchorPrice']), float(c['binStepBps']), bid); cached = _PRICE_OVERFLOW_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        p = key[0] * (1.0 + key[1] / 10000.0) ** bid
    except OverflowError:
        p = math.inf
    if not math.isfinite(p) or p <= 0.0:
        raise ValueError('bin price invalid')
    if len(_PRICE_OVERFLOW_CACHE) >= 4096:
        _PRICE_OVERFLOW_CACHE.clear()
    _PRICE_OVERFLOW_CACHE[key] = p; return p
def bin_id(c: dict[str, Any], p: float) -> int:
    _finite(p, 'price', 1e-300)
    anchor, step_bps = (float(c['anchorPrice']), float(c['binStepBps']))
    if not math.isfinite(anchor) or anchor <= 0.0 or not math.isfinite(step_bps) or step_bps <= 0.0:
        raise ValueError('SCENARIO_NUMERIC_INVALID')
    ls = math.log(1.0 + step_bps / 10000.0)
    if not math.isfinite(ls) or ls <= 0.0:
        raise ValueError('SCENARIO_NUMERIC_INVALID')
    ratio = p / anchor
    log_ratio = math.log(ratio) if math.isfinite(ratio) and 1e-290 <= ratio <= 1e290 else (math.log(p) - math.log(anchor))
    raw_id = log_ratio / ls
    if not math.isfinite(raw_id) or abs(raw_id) > 2_000_000_000.0:
        raise ValueError('SCENARIO_NUMERIC_INVALID')
    return _js_round(raw_id)
def cvar(losses: list[float], beta: float, weights_list: list[float] | None=None) -> float:
    if not losses:
        raise ValueError('empty loss sample')
    _finite(beta, 'beta', 0.0, 1.0)
    if beta >= 1.0 or any((not math.isfinite(v) or v < 0 for v in losses)):
        raise ValueError('invalid loss sample')
    n = len(losses); w = list(weights_list) if weights_list is not None else [1.0 / n] * n
    if len(w) != n or any((not math.isfinite(v) or v < 0 for v in w)):
        raise ValueError('invalid cvar weights')
    ws = sum(w)
    if ws <= EPS:
        raise ValueError('invalid cvar weights')
    tail = 1.0 - beta; rem, acc = (tail, 0.0)
    for lv, wv in sorted(((l, wi / ws) for l, wi in zip(losses, w)), key=lambda x: x[0], reverse=True):
        if rem <= EPS:
            break
        take = wv if wv < rem else rem; acc += lv * take; rem -= take
    return acc / tail
def balances(s: dict[str, Any]) -> dict[str, float]:
    wx, wy = (s['wallet']['x'] + s['pendingFees']['x'], s['wallet']['y'] + s['pendingFees']['y'])
    for b in s['bins']:
        wx += b['x']; wy += b['y']
    return {'x': wx, 'y': wy}
def nav(s: dict[str, Any], p: float) -> float:
    b = balances(s); return b['x'] * p + b['y']
def hodl(s: dict[str, Any], p: float) -> float:
    return s['baseline']['x'] * p + s['baseline']['y']
def markout_summary(s: dict[str, Any]) -> dict[str, Any]:
    marks, fills = (s['marks'], s['fills'])
    if not marks and (not fills):
        return {'bid': {'count': 0, 'bps': None, 'net': 0.0}, 'ask': {'count': 0, 'bps': None, 'net': 0.0}, 'eligible': 0, 'coverage': None}
    out: dict[str, Any] = {}
    for side in ('bid', 'ask'):
        cnt, notional, net = (0, 0.0, 0.0)
        for m in marks:
            if m['side'] == side:
                cnt += 1; notional += m['notional']; net += m['net']
        out[side] = {'count': cnt, 'bps': 10000.0 * net / notional if notional > EPS else None, 'net': net}
    elig = sum((1 for f in fills if f['kind'] == 'LP')); out['eligible'] = elig
    out['coverage'] = (out['bid']['count'] + out['ask']['count']) / elig if elig else None; return out
def report_at(s: dict[str, Any], p: float) -> dict[str, Any]:
    b = balances(s); v, hv = (b['x'] * p + b['y'], hodl(s, p)); gf = s['feesEarned']['x'] * p + s['feesEarned']['y']
    rw = s['rewardsEarned']['x'] * p + s['rewardsEarned']['y']; fills = s['fills']; inv = sum((f['q'] * (p - f['price']) for f in fills))
    fair = sum((f['q'] * (p - f['reference']) for f in fills if f['reference'] is not None))
    adv = sum((f['q'] * (f['price'] - f['reference']) for f in fills if f['reference'] is not None))
    unattr = sum((f['q'] * (p - f['price']) for f in fills if f['reference'] is None)); alpha, pnl = (v - hv, v - s['initialNav'] - s['externalFlows'])
    return {'nav': v, 'pnl': pnl, 'alpha': alpha, 'hodl': hv, 'solBenchmark': s['initialNav'] + s['externalFlows'], 'alphaSol': pnl, 'fee': gf, 'reward': rw, 'feeX': s['feesEarned']['x'], 'feeY': s['feesEarned']['y'], 'inventory': inv, 'fair': fair, 'adverse': adv, 'unattributed': unattr, 'cost': s['cost'], 'externalFlows': s['externalFlows'], 'reference': p, 'inventoryX': b['x'], 'inventoryY': b['y'], 'ratio': b['x'] * p / v if v > EPS else 0.0, 'residual': alpha - (inv + gf + rw - s['cost']), 'unclaimed': dict(s['pendingFees']), 'claimed': dict(s['claimed']), 'markout': markout_summary(s), 'turnover': s['turnover'], 'rebalanceTurnover': s['rebalanceTurnover'], 'rebalances': s['rebalances']}
def new_state(request: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    _ = request['entry']
    x, y, p = (_finite(request['meme'], 'meme'), _finite(request['sol'], 'sol'), _finite(request['initialPrice'], 'initialPrice', 1e-300))
    bins = [{'id': int(b['id']), 'x': _finite(b['x'], 'bin x'), 'y': _finite(b['y'], 'bin y'), 'liquidity': _finite(b['x'], 'bin x') * price(c, int(b['id'])) + _finite(b['y'], 'bin y')} for b in request.get('positionBins') or []]
    pf = {'x': _finite(request.get('pendingFeeX', 0.0), 'pendingFeeX'), 'y': _finite(request.get('pendingFeeY', 0.0), 'pendingFeeY')}
    s: dict[str, Any] = {'wallet': {'x': x, 'y': y}, 'bins': bins, 'pendingFees': pf, 'feesEarned': {'x': 0.0, 'y': 0.0}, 'rewardsEarned': {'x': 0.0, 'y': 0.0}, 'poolBins': {}, 'claimed': {'x': 0.0, 'y': 0.0}, 'fills': [], 'marks': [], 'market': None, 'history': [], '_bleedBuckets': [], 'baseline': {'x': 0.0, 'y': 0.0}, 'initialNav': 0.0, 'externalFlows': 0.0, 'cost': 0.0, 'turnover': 0.0, 'rebalances': 0, 'receipts': [], 'pending': None, 'lastActionTime': -1000000000000.0, 'curve': [], 'seen': set(), 'lastTime': -1, 'quality': [], 'status': 'OPEN' if bins else 'FLAT', 'decisions': [], 'allowDispose': request.get('allowDispose') is True, 'pool': request.get('pool'), 'goal': request.get('goal', 'balanced'), 'riskLog': [], 'rebalanceTurnover': 0.0, '_markCursor': 0}
    s['baseline'] = balances(s); s['initialNav'] = nav(s, p); return s
def mature(s: dict[str, Any], c: dict[str, Any], m: dict[str, Any]) -> None:
    if not m['ref']['valid']:
        return
    fills, cur = (s['fills'], s.get('_markCursor', 0)); mk_sec, max_age, mt, mp = (c['markoutSeconds'], c['maxReferenceAge'], m['t'], m['ref']['price'])
    while cur < len(fills) and (fills[cur]['kind'] != 'LP' or fills[cur].get('marked') or fills[cur]['reference'] is None):
        cur += 1
    for idx in range(cur, len(fills)):
        f = fills[idx]
        if f['kind'] != 'LP' or f.get('marked') or f['reference'] is None:
            continue
        if mt < f['t'] + mk_sec:
            break
        f['marked'] = True
        if mt - f['t'] - mk_sec <= max_age:
            s['marks'].append({'t': mt, 'fillId': f['id'], 'side': 'bid' if f['q'] > 0 else 'ask', 'notional': abs(f['q']) * f['price'], 'net': f['q'] * (mp - f['price']) + f['feeX'] * mp + f['feeY']})
    while cur < len(fills) and (fills[cur]['kind'] != 'LP' or fills[cur].get('marked') or fills[cur]['reference'] is None):
        cur += 1
    s['_markCursor'] = cur
def reference(e: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    refs = e.get('references')
    if not isinstance(refs, list):
        return {'valid': False, 'reason': 'MISSING_REFERENCES'}
    et, max_age, min_d = (e['t'], c['maxReferenceAge'], c['minDepthSol'])
    rs = [r for r in refs if r.get('pool') != e.get('pool') and isinstance(r.get('pool'), str) and _is_finite_num(r.get('price')) and (r['price'] > 0) and _is_finite_num(r.get('depth')) and (r['depth'] >= min_d) and _is_finite_num(r.get('availableAt')) and (et - max_age <= r['availableAt'] <= et) and _is_finite_num((obs := r.get('observedAt', r.get('availableAt')))) and (et - max_age <= obs <= r['availableAt'])]
    uniq = list({r['pool']: r for r in sorted(rs, key=lambda x: x['availableAt'])}.values())
    if e.get('paperTargetMode') is True:
        r = e.get('targetReference')
        if not (r and r.get('pool') == e.get('pool') and (r.get('basis') == 'TARGET_BIN_SNAPSHOT') and _is_finite_num(r.get('price')) and (r['price'] > 0) and _is_finite_num(r.get('depth')) and (r['depth'] >= 0.0) and _is_finite_num(r.get('observedAt')) and _is_finite_num(r.get('availableAt')) and (et - max_age <= r['observedAt'] <= r['availableAt'] <= et)):
            return {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
        if uniq:
            ps_ind = [float(u['price']) for u in uniq]; ind_d = sum((float(u['depth']) for u in uniq))
            if math.isfinite(ind_d) and ind_d > 0:
                ind_p = sum((float(u['price']) * (float(u['depth']) / ind_d) for u in uniq))
                if math.isfinite(ind_p) and ind_p > 0:
                    t_div = abs(float(r['price']) - ind_p) / ind_p
                    if (max(ps_ind) - min(ps_ind)) / ind_p <= c['maxReferenceDivergence'] and t_div <= c['maxReferenceDivergence']:
                        return {'valid': True, 'price': float(r['price']), 'referencePrice': ind_p, 'depth': float(r['depth']), 'referenceDepth': ind_d, 'pools': [e['pool'], *[u['pool'] for u in uniq]], 'basis': 'TARGET_CORROBORATED_MULTI' if len(uniq) > 1 else 'TARGET_CORROBORATED_SINGLE', 'confidence': 'HIGHER' if len(uniq) > 1 else 'MEDIUM', 'divergence': t_div, 'referenceDivergent': False, 'expiresAt': min([r['observedAt'] + max_age, *(u.get('observedAt', u['availableAt']) + max_age for u in uniq)])}
                    return {'valid': True, 'price': float(r['price']), 'referencePrice': ind_p, 'depth': float(r['depth']), 'pools': [e['pool']], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': t_div, 'referenceDivergent': True, 'expiresAt': r['observedAt'] + max_age}
        return {'valid': True, 'price': float(r['price']), 'depth': float(r['depth']), 'pools': [e['pool']], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'referenceDivergent': False, 'expiresAt': r['observedAt'] + max_age}
    if not uniq:
        r = e.get('targetReference')
        if not (r and r.get('pool') == e.get('pool') and (r.get('basis') == 'TARGET_BIN_SNAPSHOT') and _is_finite_num(r.get('price')) and (r['price'] > 0) and _is_finite_num(r.get('depth')) and (r['depth'] >= min_d) and _is_finite_num(r.get('observedAt')) and _is_finite_num(r.get('availableAt')) and (et - max_age <= r['observedAt'] <= r['availableAt'] <= et)):
            return {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
        return {'valid': True, 'price': float(r['price']), 'depth': float(r['depth']), 'pools': [e['pool']], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'expiresAt': r['observedAt'] + max_age}
    ps = [float(r['price']) for r in uniq]; depth = sum((float(r['depth']) for r in uniq))
    if not math.isfinite(depth) or depth <= 0:
        return {'valid': False, 'reason': 'REFERENCE_NUMERIC_DOMAIN'}
    p = sum((float(r['price']) * (float(r['depth']) / depth) for r in uniq))
    if not math.isfinite(p) or p <= 0:
        return {'valid': False, 'reason': 'REFERENCE_NUMERIC_DOMAIN'}
    div = (max(ps) - min(ps)) / p
    if div > c['maxReferenceDivergence']:
        return {'valid': False, 'reason': 'REFERENCE_DIVERGENCE'}
    return {'valid': True, 'price': p, 'depth': depth, 'pools': [r['pool'] for r in uniq], 'basis': 'MULTI_POOL' if len(uniq) > 1 else 'SINGLE_POOL', 'confidence': 'HIGHER' if len(uniq) > 1 else 'MEDIUM', 'divergence': div if len(uniq) > 1 else None, 'expiresAt': min((r.get('observedAt', r['availableAt']) + max_age for r in uniq))}
def fresh(s: dict[str, Any], c: dict[str, Any], t: float | None=None) -> bool:
    t = s['lastTime'] if t is None else t; m = s.get('market')
    return bool(m and m.get('ref', {}).get('valid') and (m['t'] <= t <= m['ref']['expiresAt']) and (t - m['t'] <= c['maxReferenceAge']))
def classify(s: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    m = s.get('market')
    if not m or not fresh(s, c):
        return {'regime': 'UNKNOWN', 'flags': ['REFERENCE_UNAVAILABLE'], 'features': {}}
    flags: list[str] = []; paper, ts = (m.get('paperTargetMode') is True, m.get('tokenSafe'))
    if ts is False or (not paper and ts is not True):
        flags.append('TOKEN_RISK')
    elif ts is not True:
        flags.append('TOKEN_SAFETY_UNKNOWN')
    hs = m.get('holderShare')
    if not _is_finite_num(hs):
        flags.append('HOLDER_UNKNOWN')
    elif hs > c['maxHolderShare']:
        flags.append('HOLDER_CONCENTRATION')
    if not _is_finite_num((ed := m.get('exitDepth'))) or ed < c['minDepthSol']:
        flags.append('EXIT_DEPTH_LOW')
    fs = m.get('flowSol')
    if _is_finite_num(fs) and fs < c['minFlowSol'] or (not paper and (not _is_finite_num(fs))):
        flags.append('FLOW_LOW')
    ho, bi = (m.get('holderOutflow'), m.get('buyImbalance'))
    if not _is_finite_num(ho) or not _is_finite_num(bi):
        flags.append('FLOW_UNKNOWN')
    full_h = s['history']; hist = full_h[-c['regimeLookback']:]; ps = [x['ref']['price'] for x in hist]; n_ret = len(ps) - 1
    returns = [math.log(ps[i + 1] / ps[i]) for i in range(n_ret)] if n_ret > 0 else []
    dts = [float(t1 - t0) if _is_finite_num((t0 := hist[i].get('t'))) and _is_finite_num((t1 := hist[i + 1].get('t'))) and (t1 > t0) else 60.0 for i in range(n_ret)]
    tot_span = sum(dts) if dts else 0.0; trend = sum(returns) if returns else 0.0; raw_vol = math.sqrt(sum((r * r for r in returns))) if returns else 0.0
    vol = raw_vol * (min(2.5, max(0.25, math.sqrt(n_ret * 60.0 / tot_span))) if tot_span > 0 else 1.0)
    path = sum((abs(r) for r in returns)) if returns else 0.0; eff = abs(trend) / path if path > EPS else 0.0; st_th = c['stressLogReturnThreshold']
    step_stress = any((r < -st_th * math.sqrt(max(1.0, dts[i]) / 60.0) for i, r in enumerate(returns))); cum_stress = False
    if len(hist) >= 2 and _is_finite_num(hist[-1].get('t')):
        t_end, acc = (hist[-1]['t'], 0.0)
        for i in range(n_ret - 1, -1, -1):
            if _is_finite_num(hist[i].get('t')) and t_end - hist[i]['t'] > 180:
                break
            acc += returns[i]
            if acc < -1.5 * st_th:
                cum_stress = True; break
    bleed_stress = False
    if paper and len(full_h) >= 4:
        t_now_h, p_now_h = (full_h[-1].get('t'), (full_h[-1].get('ref') or {}).get('price'))
        if _is_finite_num(t_now_h) and _is_finite_num(p_now_h) and (p_now_h > 0):
            peak_p = float(p_now_h)
            for idx_h in range(len(full_h) - 2, -1, -1):
                th = full_h[idx_h].get('t')
                if _is_finite_num(th) and t_now_h - th > 1800:
                    break
                ph = (full_h[idx_h].get('ref') or {}).get('price')
                if _is_finite_num(ph) and ph > peak_p:
                    peak_p = float(ph)
            bleed_buckets = s.get('_bleedBuckets')
            if isinstance(bleed_buckets, list):
                for b in bleed_buckets:
                    b_min, b_maxp = (b.get('min'), b.get('maxP'))
                    if _is_finite_num(b_min) and _is_finite_num(b_maxp) and (t_now_h - b_min * 60.0 <= 1800.0) and (b_maxp > peak_p):
                        peak_p = float(b_maxp)
            bleed_th = max(0.065, min(0.14, max(2.6 * c['trendLogReturnThreshold'], 8.0 * (c['binStepBps'] / 10000.0))))
            if peak_p > p_now_h and math.log(p_now_h / peak_p) < -bleed_th:
                bleed_stress = True; flags.append('SLOW_BLEED_STRESS')
    mat = markout_summary(s); proxy = m.get('proxyMarkout') or s.get('proxyMarkout') or {}
    bid_cnt = mat['bid']['count'] if mat['bid']['count'] > 0 else proxy.get('bid', {}).get('count', 0)
    bid_bps = mat['bid']['bps'] if mat['bid']['count'] > 0 else proxy.get('bid', {}).get('bps')
    ask_cnt = mat['ask']['count'] if mat['ask']['count'] > 0 else proxy.get('ask', {}).get('count', 0)
    ask_bps = mat['ask']['bps'] if mat['ask']['count'] > 0 else proxy.get('ask', {}).get('bps')
    if bid_cnt >= c['toxicMarkoutMinSamples'] and _is_finite_num(bid_bps) and (bid_bps < -c['toxicMarkoutBps']):
        flags.append('TOXIC_BID')
    if ask_cnt >= c['toxicMarkoutMinSamples'] and _is_finite_num(ask_bps) and (ask_bps < -c['toxicMarkoutBps']):
        flags.append('TOXIC_ASK')
    prev_r = s.get('lastRegime'); up_th = c['trendEfficiencyThreshold'] * (0.8 if prev_r == 'UPTREND' else 1.0)
    dn_th = c['trendEfficiencyThreshold'] * (0.8 if prev_r == 'DOWNTREND' else 1.0); regime = 'HEALTHY_RANGE'
    if 'TOKEN_RISK' in flags or 'EXIT_DEPTH_LOW' in flags or step_stress or cum_stress or bleed_stress:
        regime = 'STRESS'
    elif not paper and ('HOLDER_UNKNOWN' in flags or 'FLOW_UNKNOWN' in flags or len(ps) < c['regimeMinObservations']):
        regime = 'UNKNOWN'
    elif _is_finite_num(ho) and _is_finite_num(bi) and (ho > c['holderOutflowThreshold']) and (bi < 0):
        regime = 'DISTRIBUTION_RANGE'
    elif 'FLOW_LOW' in flags:
        regime = 'DEAD_RANGE'
    elif eff > up_th and trend > c['trendLogReturnThreshold']:
        regime = 'UPTREND'
    elif eff > dn_th and trend < -c['trendLogReturnThreshold']:
        regime = 'DOWNTREND'
    if paper and len(ps) < c['regimeMinObservations']:
        flags.append('REGIME_WARMUP_PROVISIONAL')
    return {'regime': regime, 'flags': flags, 'features': {'trend': trend, 'volatility': vol, 'rawVolatility': raw_vol, 'efficiency': eff, 'buyImbalance': bi, 'holderOutflow': ho, 'markout': mat, 'spanSeconds': tot_span}, 'calibration': 'UNCALIBRATED_RULES'}
def reference_uncertainty(s: dict[str, Any], c: dict[str, Any]) -> float:
    m = s.get('market') or {}; ref = m.get('ref') or {}; conf = ref.get('confidence')
    missing = m.get('paperTargetMode') is True and (not _is_finite_num(m.get('holderShare')) or not _is_finite_num(m.get('holderOutflow')) or (not _is_finite_num(m.get('flowSol'))) or (m.get('tokenSafe') is None) or (len(s.get('history', [])) < c['regimeMinObservations']))
    mult = (1.5 if conf == 'LOW' else 1.25 if conf == 'MEDIUM' else 1.0) + (0.35 if missing else 0.0) + (0.5 if ref.get('referenceDivergent') is True else 0.0)
    return c['uncertaintySol'] * min(2.0, mult)
def market_admission(g: dict[str, Any]) -> bool:
    return g['regime'] in ('HEALTHY_RANGE', 'UPTREND', 'DOWNTREND') and 'HOLDER_CONCENTRATION' not in g['flags']
def exit_exposure(s: dict[str, Any], c: dict[str, Any], p: float) -> dict[str, Any]:
    b, depth, lut = (balances(s), (s.get('market') or {}).get('exitDepth'), _get_price_lut(c))
    prosp_x = b['x'] + sum((i['y'] / _fast_price(c, lut, i['id']) for i in s['bins'] if i['y'] > 0.0))
    if not (_is_finite_num(p) and p > 0 and _is_finite_num(depth) and (depth >= 0) and (b['x'] >= 0) and (b['y'] >= 0) and (prosp_x >= 0) and math.isfinite(b['x'] * p) and math.isfinite(prosp_x * p)):
        return {'status': 'UNAVAILABLE', 'capacitySol': None, 'currentHeadroomSol': None, 'prospectiveHeadroomSol': None}
    cn, pn = (b['x'] * p, prosp_x * p)
    return {'status': 'PROXY_ONLY', 'capacitySol': depth, 'currentInventoryMeme': b['x'], 'prospectiveInventoryMeme': prosp_x, 'currentNotionalSol': cn, 'prospectiveNotionalSol': pn, 'currentHeadroomSol': depth - cn, 'prospectiveHeadroomSol': depth - pn}
def risk(s: dict[str, Any], c: dict[str, Any], p: float) -> dict[str, Any]:
    wx, wy = (s['wallet']['x'] + s['pendingFees']['x'], s['wallet']['y'] + s['pendingFees']['y'])
    lut, sp = (_get_price_lut(c), p * (1.0 - c['stressDrop'])); bx = by = add_x = st_sub = 0.0
    for i in s['bins']:
        bx += i['x']; iy = i['y']; by += iy
        if iy > 0.0:
            bp = _fast_price(c, lut, i['id']); add_x += iy / bp
            if sp < bp:
                st_sub += iy * (1.0 - sp / bp)
    tot_x, tot_y = (wx + bx, wy + by); v, post_x, post_y = (tot_x * p + tot_y, tot_x + add_x, tot_y - by); st_val = tot_x * sp + tot_y - st_sub
    loss = max(0.0, v - st_val, s['initialNav'] + s['externalFlows'] - st_val); denom = post_x * p + post_y
    worst_ratio = post_x * p / denom if denom > EPS else 0.0; mkt = s.get('market') or {}; depth = mkt.get('exitDepth')
    if _is_finite_num(p) and p > 0 and _is_finite_num(depth) and (depth >= 0) and (tot_x >= 0) and (tot_y >= 0) and (post_x >= 0) and math.isfinite(tot_x * p) and math.isfinite(post_x * p):
        ex = {'status': 'PROXY_ONLY', 'capacitySol': depth, 'currentInventoryMeme': tot_x, 'prospectiveInventoryMeme': post_x, 'currentNotionalSol': tot_x * p, 'prospectiveNotionalSol': post_x * p, 'currentHeadroomSol': depth - tot_x * p, 'prospectiveHeadroomSol': depth - post_x * p}
    else:
        ex = {'status': 'UNAVAILABLE', 'capacitySol': None, 'currentHeadroomSol': None, 'prospectiveHeadroomSol': None}
    viol: list[str] = []
    if (mkt.get('ref') or {}).get('valid') and (ex['status'] != 'PROXY_ONLY' or ex['prospectiveHeadroomSol'] < -EPS):
        viol.append('EXIT_CAPACITY')
    if s['wallet']['y'] < c['minSolReserve'] - EPS:
        viol.append('SOL_RESERVE')
    if post_x > c['maxInventoryTokens'] + EPS:
        viol.append('INVENTORY_QUANTITY')
    if worst_ratio > c['maxInventoryRatio'] + EPS:
        viol.append('INVENTORY_RATIO')
    if loss > c['maxLossSol'] + EPS:
        viol.append('STRESS_LOSS')
    return {'bid': by, 'postX': post_x, 'postY': post_y, 'worstRatio': worst_ratio, 'stressLoss': loss, 'stressedValue': st_val, 'exitExposure': ex, 'violations': viol}
def _bid_cap_with_risk(s: dict[str, Any], c: dict[str, Any], p: float, r: dict[str, Any], v: float, unit_bins: list[dict[str, Any]] | None, lut: np.ndarray) -> float:
    if r['violations'] or not v > EPS:
        return 0.0
    sp = p * (1.0 - c['stressDrop']); qty = st = 0.0
    for u in unit_bins if unit_bins is not None else [{'id': None, 'y': 1.0}]:
        if (uy := u['y']) > 0.0:
            up = p if u['id'] is None else _fast_price(c, lut, u['id']); qty += uy / up
            if sp < up:
                st += uy * (1.0 - sp / up)
    if qty <= 0.0:
        return max(0.0, s['wallet']['y'] - c['minSolReserve'])
    r_slope = (1.0 - c['maxInventoryRatio']) * qty * p + c['maxInventoryRatio']
    cap = min(s['wallet']['y'] - c['minSolReserve'], (c['maxInventoryTokens'] - r['postX']) / qty, (c['maxInventoryRatio'] * (r['postX'] * p + r['postY']) - r['postX'] * p) / r_slope)
    if r['exitExposure']['status'] == 'PROXY_ONLY':
        cap = min(cap, r['exitExposure']['prospectiveHeadroomSol'] / (qty * p))
    elif (s.get('market') or {}).get('ref', {}).get('valid'):
        return 0.0
    if st > 0.0:
        cap = min(cap, (c['maxLossSol'] - r['stressLoss']) / st)
    return cap if cap > 0.0 else 0.0
def bid_cap(s: dict[str, Any], c: dict[str, Any], p: float, unit_bins: list[dict[str, Any]] | None=None) -> float:
    return _bid_cap_with_risk(s, c, p, risk(s, c, p), nav(s, p), unit_bins, _get_price_lut(c))
def weights(n: int, shape: str, alpha: float, skew: float=0.0) -> list[float]:
    if shape not in ('spot', 'curve', 'bid_ask', 'hybrid'):
        raise ValueError('unknown shape')
    a_val = _finite(alpha, 'hybrid alpha', 0.0, 1.0); key = (n, shape, a_val, float(skew)); cached = _WEIGHTS_CACHE.get(key)
    if cached is not None:
        return list(cached)
    edge = [0.1 + ((i + 1) / n) ** 2 for i in range(n)]; es = sum(edge)
    raw = [(1.0 / n if shape == 'spot' else math.exp(-3.0 * ((i + 1) / n) ** 2) if shape == 'curve' else edge[i] / es if shape == 'bid_ask' else a_val / n + (1.0 - a_val) * edge[i] / es) * math.exp(skew * (i + 1) / n) for i in range(n)]
    tot = sum(raw); res = tuple((x / tot for x in raw))
    if len(_WEIGHTS_CACHE) >= 2048:
        _WEIGHTS_CACHE.clear()
    _WEIGHTS_CACHE[key] = res; return list(res)
def _weights_tuple(n: int, shape: str, alpha: float, skew: float) -> tuple[float, ...]:
    key = (n, shape, float(alpha), float(skew))
    if key not in _WEIGHTS_CACHE:
        weights(n, shape, alpha, skew)
    return _WEIGHTS_CACHE[key]
def _exact_human(raw_i: int, decimals: int) -> float:
    if isinstance(decimals, bool) or not isinstance(decimals, int) or not 0 <= decimals <= 18:
        raise LedgerError('INVALID_RESEARCH_AMOUNT')
    if raw_i <= 0:
        return 0.0
    v = raw_i / 10 ** decimals
    while math.isfinite(v):
        try:
            chk = scaled_float(v, decimals)
        except LedgerError:
            return v
        if chk >= raw_i:
            return v
        v = math.nextafter(v, math.inf)
    return v
def _snap_active_bin_integer(act_x: float, act_y: float, raw_info: dict[str, Any]) -> tuple[float, float]:
    xr, yr, dx, dy = (int(raw_info['xRaw']), int(raw_info['yRaw']), int(raw_info['decimalsX']), int(raw_info['decimalsY']))
    if not (0 <= dx <= 18 and 0 <= dy <= 18):
        raise LedgerError('INVALID_RESEARCH_AMOUNT')
    if xr <= 0 and yr <= 0:
        return (0.0, 0.0)
    if xr == 0:
        if not _is_finite_num(act_y) or act_y <= 0.0:
            return (0.0, 0.0)
        try:
            dy_i = scaled_float(float(act_y), dy)
        except LedgerError:
            return (0.0, 0.0)
        return (0.0, _exact_human(dy_i, dy) if dy_i > 0 else 0.0)
    if yr == 0:
        if not _is_finite_num(act_x) or act_x <= 0.0:
            return (0.0, 0.0)
        try:
            dx_i = scaled_float(float(act_x), dx)
        except LedgerError:
            return (0.0, 0.0)
        return (_exact_human(dx_i, dx) if dx_i > 0 else 0.0, 0.0)
    if not (_is_finite_num(act_x) and _is_finite_num(act_y) and act_x > 0.0 and act_y > 0.0):
        return (0.0, 0.0)
    try:
        dx_lim, dy_lim = (scaled_float(float(act_x), dx), scaled_float(float(act_y), dy))
    except LedgerError:
        return (0.0, 0.0)
    if dx_lim <= 0 or dy_lim <= 0:
        return (0.0, 0.0)
    if dx_lim * yr <= dy_lim * xr:
        dx_i, dy_i = (dx_lim, min(dy_lim, (dx_lim * yr + xr // 2) // xr))
    else:
        dy_i, dx_i = (dy_lim, min(dx_lim, (dy_lim * xr + yr // 2) // yr))
    if dx_i <= 0 or dy_i <= 0 or abs(dx_i * yr - dy_i * xr) > max(xr, yr):
        return (0.0, 0.0)
    hx, hy = (_exact_human(dx_i, dx), _exact_human(dy_i, dy))
    try:
        rx, ry = (scaled_float(hx, dx), scaled_float(hy, dy))
    except LedgerError:
        return (0.0, 0.0)
    return (0.0, 0.0) if rx <= 0 or ry <= 0 or abs(rx * yr - ry * xr) > max(xr, yr) else (hx, hy)
def _cap_bins_to_pool_liquidity(bins: list[dict[str, Any]], pool_bins: dict[int, float], c: dict[str, Any], mid: int, active_bin_raw: dict[str, Any] | None=None, blocked_bins: set[int] | None=None) -> list[dict[str, Any]]:
    if not bins or not pool_bins:
        return bins
    blocked, lut = (blocked_bins or set(), _get_price_lut(c)); mr = min(float(c['maxBinShare']), 0.1); cf = min(mr / max(EPS, 1.0 - mr), 0.1) * 0.9
    caps: dict[int, float] = {}; ex_x = ex_y = 0.0
    kept: list[dict[str, Any]] = []
    for b in bins:
        bid = int(b['id']); ext = None if bid in blocked else pool_bins.get(bid)
        cv = float(ext) * cf if ext is not None and ext > EPS and math.isfinite(ext) else 0.0; caps[bid] = cv
        bx, by, bliq = (b['x'], b['y'], b['liquidity'])
        if cv <= EPS:
            ex_x += bx; ex_y += by; continue
        if bliq > cv:
            sc = cv / bliq; nx, ny = (bx * sc, by * sc)
            if bid == mid and active_bin_raw is not None:
                nx, ny = _snap_active_bin_integer(nx, ny, active_bin_raw)
            ex_x += max(0.0, bx - nx); ex_y += max(0.0, by - ny); bliq = nx * _fast_price(c, lut, bid) + ny
            if bliq > EPS:
                kept.append({'id': bid, 'x': nx, 'y': ny, 'liquidity': bliq})
        elif bliq > EPS:
            kept.append({'id': bid, 'x': bx, 'y': by, 'liquidity': bliq})
    for rem, is_bid in ((ex_y, True), (ex_x, False)):
        if rem <= EPS:
            continue
        targets = [b for b in kept if (b['id'] < mid if is_bid else b['id'] > mid) and caps[b['id']] - b['liquidity'] > EPS]
        for _ in range(3):
            if rem <= EPS or not targets:
                break
            hs = [caps[b['id']] - b['liquidity'] if is_bid else (caps[b['id']] - b['liquidity']) / _fast_price(c, lut, b['id']) for b in targets]
            th = sum(hs)
            if th <= EPS:
                break
            used = 0.0
            for b, h in zip(targets, hs):
                add = min(h, rem * (h / th))
                if add > EPS:
                    if is_bid:
                        b['y'] += add; b['liquidity'] += add
                    else:
                        b['x'] += add; b['liquidity'] = b['x'] * _fast_price(c, lut, b['id']) + b['y']
                    used += add
            rem -= used; targets = [b for b in targets if caps[b['id']] - b['liquidity'] > EPS]
    out = [b for b in kept if b['liquidity'] > EPS]; out.sort(key=lambda b: b['id']); return out
def plan_bins(c: dict[str, Any], p: float, bid: float, ask: float, spec: dict[str, Any], active_bin_ratio: float | None=None, active_bin_raw: dict[str, Any] | None=None, active_bin_allowed: bool=True) -> list[dict[str, Any]]:
    lut, mid, n = (_get_price_lut(c), bin_id(c, p), spec['width']); p_mid = _fast_price(c, lut, mid)
    wb = _weights_tuple(n, spec['shape'], spec.get('alphaBid', 0.5), spec.get('skewBid', 0.0))
    wa = _weights_tuple(n, spec['shape'], spec.get('alphaAsk', 0.5), spec.get('skewAsk', 0.0)); act = spec.get('active', 0.0)
    act_x, act_y = (ask * act, bid * act)
    if not active_bin_allowed or act <= 0.0:
        act_x = act_y = 0.0
    elif active_bin_ratio is not None and _is_finite_num(active_bin_ratio) and (0.0 <= active_bin_ratio <= 1.0):
        tv = act * (ask * p_mid + bid)
        if active_bin_ratio <= EPS:
            act_y, act_x = (0.0, min(ask, tv / p_mid))
        elif active_bin_ratio >= 1.0 - EPS:
            act_x, act_y = (0.0, min(bid, tv))
        else:
            mv = min(tv, bid / active_bin_ratio, ask * p_mid / (1.0 - active_bin_ratio))
            act_y, act_x = (mv * active_bin_ratio, mv * (1.0 - active_bin_ratio) / p_mid)
    if act > 0.0 and active_bin_allowed and (active_bin_raw is not None) and (act_x > 0.0 or act_y > 0.0):
        act_x, act_y = _snap_active_bin_integer(act_x, act_y, active_bin_raw)
    rem_b, rem_a = (max(0.0, bid - act_y), max(0.0, ask - act_x))
    out: list[dict[str, Any]] = []
    if rem_b > EPS:
        for i in range(n - 1, -1, -1):
            if (yv := (rem_b * wb[i])) > EPS:
                out.append({'id': mid - 1 - i, 'x': 0.0, 'y': yv, 'liquidity': yv})
    if (act_liq := (act_x * p_mid + act_y)) > EPS:
        out.append({'id': mid, 'x': act_x, 'y': act_y, 'liquidity': act_liq})
    if rem_a > EPS:
        ax = [wa[i] / _fast_price(c, lut, mid + 1 + i) for i in range(n)]
        if (axs := sum(ax)) > 0.0:
            scale_a = rem_a / axs
            for i in range(n):
                xv, bid_i = (ax[i] * scale_a, mid + 1 + i)
                if (liq := (xv * _fast_price(c, lut, bid_i))) > EPS:
                    out.append({'id': bid_i, 'x': xv, 'y': 0.0, 'liquidity': liq})
    return out
def deploy(s: dict[str, Any], c: dict[str, Any], p: float, spec: dict[str, Any], *, pre_risk: dict[str, Any] | None=None, pre_nav: float | None=None) -> dict[str, float]:
    mkt = s.get('market') or {}; abr = mkt.get('activeBinRatio'); rv = float(abr) if abr is not None and _is_finite_num(abr) else None
    ar, aa, lut = (mkt.get('activeBinRaw'), mkt.get('activeBinAllowed', True) is not False, _get_price_lut(c))
    wy_avail = max(0.0, s['wallet']['y'] - c['minSolReserve'])
    if spec['bidFraction'] <= 0.0 or wy_avail <= EPS:
        bid = 0.0
    else:
        cap = _bid_cap_with_risk(s, c, p, pre_risk or risk(s, c, p), nav(s, p) if pre_nav is None else pre_nav, plan_bins(c, p, 1.0, 0.0, spec, active_bin_ratio=rv, active_bin_raw=ar, active_bin_allowed=aa), lut)
        bid = min(spec['bidFraction'] * cap, wy_avail)
    ask = s['wallet']['x'] * spec['askFraction']; bins = plan_bins(c, p, bid, ask, spec, active_bin_ratio=rv, active_bin_raw=ar, active_bin_allowed=aa)
    if mkt.get('paperTargetMode') is True and s.get('poolBins'):
        blk = mkt.get('blockedBinsSet')
        bins = _cap_bins_to_pool_liquidity(bins, s['poolBins'], c, bin_id(c, p), active_bin_raw=ar, blocked_bins=set(mkt.get('blockedBins') or ()) if blk is None else blk)
    sy = sum((b['y'] for b in bins)); sx = sum((b['x'] for b in bins)); s['wallet']['y'] -= sy; s['wallet']['x'] -= sx
    if not s['bins']:
        s['bins'] = bins
    else:
        by_id = {a['id']: a for a in s['bins']}
        for b in bins:
            if (old := by_id.get(b['id'])) is not None:
                old['x'] += b['x']; old['y'] += b['y']; old['liquidity'] += b['liquidity']
            else:
                s['bins'].append(b); by_id[b['id']] = b
    s['status'] = 'OPEN' if s['bins'] else 'FLAT'; return {'bid': sy, 'ask': sx}
def _pay(s: dict[str, Any], cost: float) -> None:
    if s['wallet']['y'] + EPS < cost:
        raise ValueError('insufficient SOL for cost')
    s['wallet']['y'] = max(0.0, s['wallet']['y'] - cost); s['cost'] += cost
def _release(s: dict[str, Any], fraction: float=1.0) -> None:
    keep = 1.0 - fraction
    for b in s['bins']:
        s['wallet']['x'] += b['x'] * fraction; s['wallet']['y'] += b['y'] * fraction; b['x'] *= keep; b['y'] *= keep; b['liquidity'] *= keep
    s['bins'] = [b for b in s['bins'] if b['liquidity'] > EPS]; s['status'] = 'OPEN' if s['bins'] else 'FLAT'
def _claim(s: dict[str, Any]) -> None:
    px, py = (s['pendingFees']['x'], s['pendingFees']['y']); s['wallet']['x'] += px; s['wallet']['y'] += py; s['claimed']['x'] += px
    s['claimed']['y'] += py; s['pendingFees'] = {'x': 0.0, 'y': 0.0}
def _spot(s: dict[str, Any], c: dict[str, Any], p: float, q: float, m: dict[str, Any], t: float) -> float:
    if not m or not m.get('ref', {}).get('valid') or (not _is_finite_num(m.get('exitDepth'))) or (m['exitDepth'] <= 0):
        return 0.0
    sign = 1.0 if q > 0 else -1.0 if q < 0 else 0.0; e = p * (1.0 + sign * c['slippageBps'] / 10000.0)
    amt = min(abs(q), m['exitDepth'] / p, s['wallet']['y'] / e if sign > 0 else s['wallet']['x'])
    if amt < EPS:
        return 0.0
    d = sign * amt; s['wallet']['x'] += d; s['wallet']['y'] -= d * e; s['turnover'] += amt * e
    s['fills'].append({'id': f"spot:{len(s['fills'])}", 't': t, 'kind': 'SPOT', 'q': d, 'price': e, 'reference': p, 'feeX': 0.0, 'feeY': 0.0}); return d
def apply_action(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, opts: dict[str, Any] | None=None) -> dict[str, Any]:
    opts = opts or {}; p = s['market']['ref']['price'] if fresh(s, c, t) else None; k = action['type']
    if k == 'REPOSITION':
        if not s['bins']:
            raise ValueError('REPOSITION_REQUIRES_POSITION')
        if t - s['lastActionTime'] < c['cooldownSeconds']:
            raise ValueError('REPOSITION_COOLDOWN')
        if not (s['rebalances'] < c['maxRebalances'] and s['rebalanceTurnover'] + s['turnover'] < c['maxTurnoverSol']):
            raise ValueError('REBALANCE_BUDGET')
    if k in ('DISPOSE', 'REMOVE_AND_DISPOSE') and s.get('allowDispose') is not True:
        raise ValueError('DISPOSAL_NOT_ALLOWED')
    if k in ('HOLD', 'NO_LP'):
        return {'status': 'NO_ACTION'}
    if k in ('FUND', 'WITHDRAW'):
        if p is None:
            raise ValueError('reference required for external flows')
        x, y, sign = (_finite(action.get('x', 0.0), 'flow x'), _finite(action.get('y', 0.0), 'flow y'), 1.0 if k == 'FUND' else -1.0)
        if sign < 0 and (x > min(s['wallet']['x'], s['baseline']['x']) + EPS or y > min(s['wallet']['y'], s['baseline']['y']) + EPS):
            raise ValueError('withdraw exceeds wallet or matched HODL inventory')
        s['wallet']['x'] += sign * x; s['wallet']['y'] += sign * y; s['baseline']['x'] += sign * x; s['baseline']['y'] += sign * y
        s['externalFlows'] += sign * (x * p + y); return {'status': 'CONFIRMED'}
    if p is None and k not in ('CLAIM', 'REMOVE', 'REMOVE_AND_HOLD', 'REDUCE'):
        raise ValueError(f'reference required for {k}')
    _pay(s, c['operationCostSol'])
    if opts.get('fail'):
        return {'status': 'FAILED', 'reason': 'SYNTHETIC_FAILURE'}
    if k == 'CLAIM':
        _claim(s); return {'status': 'CONFIRMED'}
    if k == 'DISPOSE':
        wanted = min(_finite(action.get('quantity', s['wallet']['x']), 'dispose quantity'), s['wallet']['x'])
        sold = -_spot(s, c, p, -wanted, s['market'], t)
        return {'status': 'PARTIAL' if sold + EPS < wanted else 'CONFIRMED', 'sold': sold, 'remainingInventory': s['wallet']['x']}
    if k in ('REDUCE', 'REMOVE', 'REMOVE_AND_HOLD', 'REMOVE_AND_DISPOSE'):
        frac = _finite(action.get('fraction', 0.5), 'reduce fraction', 0.0, 1.0) if k == 'REDUCE' else 1.0
        _release(s, frac * (0.5 if opts.get('partial') else 1.0))
        if k.startswith('REMOVE'):
            _claim(s)
        sold = -_spot(s, c, p, -s['wallet']['x'], s['market'], t) if k == 'REMOVE_AND_DISPOSE' and (not opts.get('partial')) else 0.0
        return {'status': 'PARTIAL' if opts.get('partial') or (k == 'REMOVE_AND_DISPOSE' and s['wallet']['x'] > EPS) else 'CONFIRMED', 'remainingInventory': s['wallet']['x'], 'sold': sold}
    if k not in ('OPEN', 'ADD', 'REPOSITION'):
        raise ValueError(f'unsupported action {k}')
    if k == 'OPEN' and s['bins']:
        raise ValueError('OPEN requires flat position')
    if k == 'REPOSITION':
        s['rebalanceTurnover'] += sum((b['x'] * p + b['y'] for b in s['bins'])); _release(s); _claim(s); s['rebalances'] += 1
        if opts.get('partial'):
            return {'status': 'PARTIAL', 'reason': 'REMOVED_NOT_REDEPLOYED'}
    if action.get('acquireSol'):
        budget = min(_finite(action['acquireSol'], 'acquireSol'), max(0.0, s['wallet']['y'] - c['minSolReserve']))
        _spot(s, c, p, budget / (p * (1.0 + c['slippageBps'] / 10000.0)), s['market'], t)
    d = deploy(s, c, p, action['spec'])
    if k == 'REPOSITION':
        s['rebalanceTurnover'] += d['bid'] + d['ask'] * p
    return {'status': 'PARTIAL' if opts.get('partial') else 'CONFIRMED', **d}
def _swap_event(s: dict[str, Any], c: dict[str, Any], e: dict[str, Any], *, bin_map: dict[int, dict[str, Any]] | None=None, record_fill: bool=True) -> dict[str, Any]:
    bid = e['bin']; p, q = (price(c, bid), _finite(e['baseQty'], 'swap baseQty')); ext_raw = e.get('externalLiquiditySol')
    ext = _finite(ext_raw if ext_raw is not None else s['poolBins'].get(bid), 'external liquidity', EPS)
    fx, fy = (_finite(e['mmFeeX'], 'MM fee X'), _finite(e['mmFeeY'], 'MM fee Y'))
    b = bin_map.get(bid) if bin_map is not None else next((x for x in s['bins'] if x['id'] == bid), None)
    if not b or b['liquidity'] < EPS or q == 0:
        return {'status': 'NO_ACTIVE_EXPOSURE', 'requestedBaseQty': 0.0, 'filledBaseQty': 0.0}
    share = b['liquidity'] / (ext + b['liquidity'])
    if share > c['maxBinShare'] + EPS:
        s['quality'].append({'id': e['id'], 'reason': 'FROZEN_PATH_SHARE_LIMIT', 'share': share})
        return {'status': 'SHARE_LIMIT', 'requestedBaseQty': 0.0, 'filledBaseQty': 0.0, 'share': share}
    req = q * share; amt = min(req, b['y'] / p if e['side'] == 'LP_BUY' else b['x'])
    if amt < EPS:
        return {'status': 'INVENTORY_UNAVAILABLE', 'requestedBaseQty': req, 'filledBaseQty': 0.0, 'share': share}
    d = amt if e['side'] == 'LP_BUY' else -amt; ratio = req / q if e.get('intraStepChurn') is True and req > amt else amt / q
    fee_x, fee_y = (fx * ratio, fy * ratio); b['x'] = max(0.0, b['x'] + d); b['y'] = max(0.0, b['y'] - d * p); s['pendingFees']['x'] += fee_x
    s['pendingFees']['y'] += fee_y; s['feesEarned']['x'] += fee_x; s['feesEarned']['y'] += fee_y
    if record_fill:
        ref = s['market']['ref']['price'] if fresh(s, c, e['t']) else None
        s['fills'].append({'id': e['id'], 't': e['t'], 'kind': 'LP', 'bin': bid, 'q': d, 'price': p, 'reference': ref, 'feeX': fee_x, 'feeY': fee_y, 'share': share})
    return {'status': 'INVENTORY_LIMITED' if amt + EPS < req else 'FILLED_PROXY', 'requestedBaseQty': req, 'filledBaseQty': amt, 'share': share}
def _record(s: dict[str, Any], p: float, t: float) -> None:
    b = balances(s); v = b['x'] * p + b['y']; adj = v - s['externalFlows']; pk = max(adj, s.get('_peakAdjusted', s['initialNav'])); s['_peakAdjusted'] = pk
    s['curve'].append({'t': t, 'nav': v, 'adjusted': adj, 'drawdown': (pk - adj) / pk if pk > EPS else 0.0, **b})
def event(s: dict[str, Any], c: dict[str, Any], e: dict[str, Any], record_risk: bool=True, *, precomputed_refs: dict[int, dict[str, Any]] | None=None, bin_map: dict[int, dict[str, Any]] | None=None, sim_fast: bool=False) -> dict[str, Any] | None:
    eid = e['id']
    if not sim_fast:
        if eid in s['seen']:
            raise ValueError('duplicate event')
        s['seen'].add(eid)
    s['lastTime'], et, fill_res = (e['t'], e['type'], None)
    if et == 'MARKET':
        if not s['pool']:
            s['pool'] = e['pool']
        ref = (precomputed_refs.get(id(e)) if precomputed_refs is not None else None) or e.get('_preRef') or reference(e, c)
        s['market'] = {**e, 'ref': ref}
        if ref['valid']:
            if not sim_fast:
                s['history'].append(s['market']); mature(s, c, s['market'])
        else:
            s['quality'].append({'id': eid, 'reason': ref['reason']})
    elif et == 'SWAP':
        fill_res = _swap_event(s, c, e, bin_map=bin_map, record_fill=not sim_fast)
    elif et == 'POOL_STATE':
        s['poolBins'] = {int(b['id']): _finite(b['externalLiquiditySol'], 'external liquidity', EPS) for b in e['bins']}
    elif et == 'LIQUIDITY_UPDATE':
        s['poolBins'][int(e['bin'])] = _finite(e['externalLiquiditySol'], 'external liquidity', EPS)
    elif et == 'REWARD':
        if s['bins']:
            rx, ry = (_finite(e.get('x', 0.0), 'reward x'), _finite(e.get('y', 0.0), 'reward y')); s['pendingFees']['x'] += rx; s['pendingFees']['y'] += ry
            s['rewardsEarned']['x'] += rx; s['rewardsEarned']['y'] += ry
    else:
        raise ValueError('unknown event type')
    if record_risk and fresh(s, c, e['t']):
        _record(s, s['market']['ref']['price'], e['t'])
        if (r := risk(s, c, s['market']['ref']['price']))['violations']:
            s['riskLog'].append({'t': e['t'], 'event': eid, **r})
    return fill_res
def _clone_state_for_sim(s: dict[str, Any], history_keep: int=64, *, lightweight: bool=False) -> dict[str, Any]:
    if lightweight:
        cloned_hist = []
    else:
        raw_hist = s['history']
        lt = s.get('lastTime')
        if _is_finite_num(lt) and len(raw_hist) > history_keep:
            cutoff_t = float(lt) - 1800.0
            h_1800 = [h for h in raw_hist if not _is_finite_num(h.get('t')) or float(h['t']) >= cutoff_t]
            cloned_hist = h_1800 if len(h_1800) >= history_keep else raw_hist[-history_keep:]
        else:
            cloned_hist = raw_hist[-history_keep:] if history_keep > 0 else []
    bleed_buckets = [dict(b) for b in s['_bleedBuckets']] if isinstance(s.get('_bleedBuckets'), list) else []
    return {'wallet': dict(s['wallet']), 'bins': [dict(b) for b in s['bins']], 'pendingFees': dict(s['pendingFees']), 'feesEarned': dict(s['feesEarned']), 'rewardsEarned': dict(s['rewardsEarned']), 'poolBins': s['poolBins'], 'claimed': dict(s['claimed']), 'fills': [] if lightweight else [dict(f) for f in s['fills']], 'marks': [] if lightweight else list(s['marks']), 'market': s['market'], 'history': cloned_hist, '_bleedBuckets': bleed_buckets, 'baseline': dict(s['baseline']), 'initialNav': s['initialNav'], 'externalFlows': s['externalFlows'], 'cost': s['cost'], 'turnover': s['turnover'], 'rebalances': s['rebalances'], 'receipts': [] if lightweight else list(s['receipts']), 'pending': None if s.get('pending') is None else copy.deepcopy(s['pending']), 'lastActionTime': s['lastActionTime'], 'curve': [], 'seen': set() if lightweight else set(s.get('seen') or ()), 'lastTime': s['lastTime'], 'quality': [] if lightweight else list(s['quality']), 'status': s['status'], 'decisions': s['decisions'], 'allowDispose': s['allowDispose'], 'pool': s['pool'], 'goal': s['goal'], 'riskLog': [], 'rebalanceTurnover': s['rebalanceTurnover'], 'lastRegime': s.get('lastRegime'), 'proxyMarkout': s.get('proxyMarkout'), '_markCursor': s.get('_markCursor', 0)}
def execute_pending(s: dict[str, Any], c: dict[str, Any], t: float, record_curve: bool=True, *, pre_regime: dict[str, Any] | None=None) -> None:
    op = s.get('pending')
    if not op:
        return
    if op['expires'] is not None and t > op['expires']:
        s['pending'] = None; s['receipts'].append({'id': op['id'], 't': t, 'action': op['action']['type'], 'status': 'EXPIRED'}); return
    if t < op['due']:
        return
    s['pending'] = None
    need_cls = pre_regime is None or bool(op['action'].get('acquireSol'))
    trial = _clone_state_for_sim(s, history_keep=max(c['regimeLookback'], 64) if need_cls else 0, lightweight=not need_cls)
    trial['pending'] = None
    try:
        res = apply_action(trial, c, op['action'], t, op['options'])
        mc, mt = (trial['cost'] - s['cost'], trial['turnover'] + trial['rebalanceTurnover'] - s['turnover'] - s['rebalanceTurnover'])
        if op['action']['type'] in ('OPEN', 'ADD', 'REPOSITION') and res.get('status') != 'FAILED' and (res.get('reason') != 'REMOVED_NOT_REDEPLOYED'):
            if not trial.get('market', {}).get('ref', {}).get('valid'):
                raise ValueError('invalid execution reference')
            r = risk(trial, c, trial['market']['ref']['price'])
            g = pre_regime if pre_regime is not None and (not op['action'].get('acquireSol')) else classify(trial, c)
            if not fresh(trial, c, t):
                raise ValueError('stale execution reference')
            if trial['rebalances'] > c['maxRebalances'] or trial['rebalanceTurnover'] + trial['turnover'] > c['maxTurnoverSol']:
                raise ValueError('turnover budget exceeded')
            if 'TOXIC_BID' in g['flags'] and any((b['y'] > EPS for b in trial['bins'])):
                raise ValueError('toxic bid blocked')
            if 'TOXIC_ASK' in g['flags'] and any((b['x'] > EPS for b in trial['bins'])):
                raise ValueError('toxic ask blocked')
            if r['violations']:
                raise ValueError('execution risk: ' + ','.join(r['violations']))
            if not market_admission(g):
                raise ValueError('market admission changed')
        s.clear(); s.update(trial); s['lastActionTime'] = t
        s['receipts'].append({'id': op['id'], 't': t, 'action': op['action']['type'], **res, 'modeledCostSol': mc, 'modeledTurnoverSol': mt})
        if record_curve and fresh(s, c, t):
            _record(s, s['market']['ref']['price'], t)
    except Exception as err:
        s['pending'] = None; s['receipts'].append({'id': op['id'], 't': t, 'action': op['action']['type'], 'status': 'REJECTED', 'reason': str(err)})
def submit(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, options: dict[str, Any] | None=None) -> None:
    if s.get('pending'):
        raise ValueError('operation already pending')
    opts = dict(options) if options else {}; oid = f"operation:{len(s['receipts'])}"
    exp = None if opts.get('expiresAfterSeconds') is None else t + _finite(opts['expiresAfterSeconds'], 'expiry')
    s['pending'] = {'id': oid, 'action': action, 'due': t + c['executionDelaySeconds'], 'expires': exp, 'options': opts}
    s['receipts'].append({'id': oid, 't': t, 'action': action['type'], 'status': 'SUBMITTED'})
    if c['executionDelaySeconds'] == 0:
        execute_pending(s, c, t)
def _compile_scenario_ops(events_list: list[dict[str, Any]], c: dict[str, Any]) -> tuple[tuple[Any, ...], ...]:
    lut = _get_price_lut(c)
    ops: list[tuple[Any, ...]] = []
    for e in events_list:
        if e['type'] == 'MARKET':
            ref = e.get('_preRef') or reference(e, c); e['_preRef'] = ref
            ops.append((0, float(e['t']), float(ref['price']), bool(ref['valid']), float(ref.get('expiresAt', -1.0)), e, ref))
        else:
            bid = int(e['bin'])
            ops.append((1, float(e['t']), bid, _fast_price(c, lut, bid), float(e['baseQty']), float(e['externalLiquiditySol']), float(e['mmFeeX']), float(e['mmFeeY']), e['side'] == 'LP_BUY', e.get('intraStepChurn') is True))
    return tuple(ops)
def forecast(s: dict[str, Any], c: dict[str, Any], *, pre_regime: dict[str, Any] | None=None) -> list[dict[str, Any]]:
    m = s['market']; mid, step, is_paper = (bin_id(c, m['ref']['price']), 1.0 + c['binStepBps'] / 10000.0, m.get('paperTargetMode') is True)
    fw = m.get('flowWindowSeconds') if _is_finite_num(m.get('flowWindowSeconds')) and m['flowWindowSeconds'] > 0 else None
    step_sec = c['forecastHorizonSeconds'] / c['forecastSteps']
    h_scale = (2.0 * fw / max(2.0 * fw, c['forecastHorizonSeconds'])) ** (0.08 if c['binStepBps'] <= 30 else 0.3) * (0.8 if c['binStepBps'] <= 30 else 0.62) if is_paper and fw else 1.0
    step_vol = _finite(m['flowSol'], 'forecast observed flow') * step_sec / fw * h_scale if fw and _is_finite_num(m.get('flowSol')) else 0.0
    g = pre_regime or classify(s, c); vol = g['features'].get('volatility') or 0.02; amp = int(_clip(_js_round(vol / math.log(step)), 2, 8))
    drift = 1 if g['regime'] == 'UPTREND' else -1 if g['regime'] == 'DOWNTREND' else 0; steps = c['forecastSteps']
    half_step, half_n, rem_n, stress_end = (max(1, _js_round(amp / 2.0)), max(1.0, steps / 2.0), max(1.0, steps - max(1.0, steps / 2.0)), max(2, _js_round(amp * 1.5)))
    drift_off = lambda i: drift * _js_round(i * half_step / steps); emp_paths = m.get('empiricalBinPaths')
    use_emp = is_paper and isinstance(emp_paths, list) and (len(emp_paths) == 5) and all((isinstance(row, list) and len(row) >= 1 for row in emp_paths))
    if use_emp:
        ew = (0.15, 0.225, 0.25, 0.225, 0.15)
        patterns = [(f'emp_q{idx}', ew[idx], (lambda r: lambda i: int(r[min(i - 1, len(r) - 1)]))(emp_paths[idx])) for idx in range(5)]
    else:
        patterns = [('range', 0.3, lambda i: _js_round(amp * math.sin(i * math.pi / 2.0))), ('up', 0.2, lambda i: _js_round(i * half_step / half_n)), ('down', 0.2, lambda i: -_js_round(i * half_step / half_n)), ('whipsaw', 0.2, lambda i: _js_round(i * half_step / half_n) if i <= half_n else _js_round((steps - i) * half_step / rem_n)), ('stress', 0.1, lambda i: -_js_round(i * stress_end / steps))]
    lut, pool_bins = (_get_price_lut(c), s['poolBins']); is_demo_fix = m['pool'] == 'DEMO_POOL' and m.get('syntheticFixture') is True
    ref_d, max_age, fee_mult = (max(10.0, m['ref']['depth'] / 2.0), c['maxReferenceAge'], c['feeBps'] / 10000.0 * (1.0 - c['protocolShare']))
    step1_regime_cache: dict[tuple[float, float], dict[str, Any]] = {}; out = []
    for j, (name, weight, fn) in enumerate(patterns):
        events_list: list[dict[str, Any]] = []; modeled_vol = 0.0; missing_liq = crossed = missing_crossed = 0
        missing_ids: set[int] = set()
        for i in range(1, steps + 1):
            add_d = not use_emp and j in (0, 3); prev_off = 0 if i == 1 else fn(i - 1) + (drift_off(i - 1) if add_d else 0)
            cur_off = fn(i) + (drift_off(i) if add_d else 0); bid, previous = (mid + cur_off, mid + prev_off)
            px, t = (_fast_price(c, lut, bid), s['lastTime'] + c['forecastHorizonSeconds'] * i / steps)
            pre_ref = {'valid': True, 'price': px, 'referencePrice': px, 'depth': float(m.get('exitDepth') or 0.0), 'referenceDepth': 2.0 * ref_d, 'pools': [m['pool'], 'scenario-a', 'scenario-b'], 'basis': 'TARGET_CORROBORATED_MULTI', 'confidence': 'HIGHER', 'divergence': 0.0, 'referenceDivergent': False, 'expiresAt': t + max_age} if is_paper and _is_finite_num(m.get('exitDepth')) and (m['exitDepth'] >= 0) and (ref_d >= c['minDepthSol']) else {'valid': True, 'price': px, 'depth': 2.0 * ref_d, 'pools': ['scenario-a', 'scenario-b'], 'basis': 'MULTI_POOL', 'confidence': 'HIGHER', 'divergence': 0.0, 'expiresAt': t + max_age} if not is_paper and ref_d >= c['minDepthSol'] else None
            ev_m: dict[str, Any] = {'type': 'MARKET', 'id': f'f{j}m{i}', 't': t, 'pool': m['pool'], 'references': [{'pool': 'scenario-a', 'price': px, 'depth': ref_d, 'availableAt': t}, {'pool': 'scenario-b', 'price': px, 'depth': ref_d, 'availableAt': t}], 'exitDepth': m.get('exitDepth'), 'tokenSafe': m.get('tokenSafe'), 'holderShare': m.get('holderShare'), 'holderOutflow': m.get('holderOutflow'), 'buyImbalance': m.get('buyImbalance'), 'flowSol': m.get('flowSol'), 'flowWindowSeconds': fw, 'paperTargetMode': is_paper, 'targetReference': {'pool': m['pool'], 'price': px, 'depth': m.get('exitDepth'), 'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': t, 'availableAt': t}}
            ev_m['_preRef'] = pre_ref or reference(ev_m, c); events_list.append(ev_m); ext = pool_bins.get(bid, 80.0 if is_demo_fix else None)
            crossed_elig: list[tuple[int, float]] = []
            for k in range(min(previous, bid) + 1, max(previous, bid)):
                crossed += 1; lv = pool_bins.get(k, 80.0 if is_demo_fix else None)
                if lv is None or lv <= 0 or (not math.isfinite(lv)):
                    missing_crossed += 1; missing_ids.add(k)
                else:
                    crossed_elig.append((k, float(lv)))
            if step_vol <= 0:
                continue
            if ext is None or ext <= 0 or (not math.isfinite(ext)):
                missing_liq += 1; missing_ids.add(bid); continue
            fill_bins = crossed_elig + [(bid, float(ext))]; b_side = 'LP_SELL' if cur_off >= prev_off else 'LP_BUY'
            if is_paper and len(fill_bins) == 1:
                rb: list[tuple[int, float, float, str]] = [(bid, float(ext), 0.5, b_side)]
                le, re = (pool_bins.get(bid - 1, 80.0 if is_demo_fix else None), pool_bins.get(bid + 1, 80.0 if is_demo_fix else None))
                if le is not None and le > 0 and math.isfinite(le):
                    rb.append((bid - 1, float(le), 0.25, 'LP_BUY' if bid - 1 < mid else b_side))
                if re is not None and re > 0 and math.isfinite(re):
                    rb.append((bid + 1, float(re), 0.25, 'LP_SELL' if bid + 1 > mid else b_side))
                wt = sum((x[2] for x in rb)); wbins = [(x[0], x[1], step_vol * (x[2] / wt), x[3]) for x in rb]
            else:
                wbins = [(fb_id, fb_ext, step_vol / len(fill_bins), b_side) for fb_id, fb_ext in fill_bins]
            for b_idx, (fb_id, fb_ext, b_vol, side) in enumerate(wbins):
                b_px = _fast_price(c, lut, fb_id); qty = b_vol / b_px; fee = qty * fee_mult
                ev_sw: dict[str, Any] = {'type': 'SWAP', 'id': f'f{j}s{i}_{b_idx}', 't': t, 'bin': fb_id, 'side': side, 'baseQty': qty, 'externalLiquiditySol': fb_ext, 'mmFeeX': fee if side == 'LP_BUY' else 0.0, 'mmFeeY': fee * b_px if side == 'LP_SELL' else 0.0}
                if is_paper and (b_vol > 0.5 * fb_ext or step_sec >= 180.0):
                    ev_sw['intraStepChurn'] = True
                events_list.append(ev_sw)
            modeled_vol += step_vol
        compiled = _compile_scenario_ops(events_list, c); s1_regime = None
        if compiled and compiled[0][0] == 0 and compiled[0][3] and (0 < c['executionDelaySeconds'] <= compiled[0][1] - s['lastTime']):
            k1 = (compiled[0][1], compiled[0][2]); s1_regime = step1_regime_cache.get(k1)
            if s1_regime is None:
                m1_full = {**compiled[0][5], 'ref': compiled[0][6]}
                t1_v = float(compiled[0][1]); min_hn = max(c['regimeLookback'], 64)
                h_1800 = [h for h in s['history'] if (t1_v - float(h.get('t', t1_v))) <= 1800.0]
                if len(h_1800) < min_hn:
                    h_1800 = s['history'][-min_hn:]
                s1_regime = classify({**s, 'market': m1_full, 'lastTime': compiled[0][1], 'history': [*h_1800, m1_full]}, c)
                step1_regime_cache[k1] = s1_regime
        out.append({'name': name, 'weight': weight, 'events': events_list, '_compiled': compiled, '_step1Regime': s1_regime, 'volumeDiagnostic': {'flowWindowSeconds': fw, 'projectedVolumeSol': step_vol * steps, 'modeledVolumeSol': modeled_vol, 'missingLiquiditySteps': missing_liq, 'crossedBins': crossed, 'missingCrossedBins': missing_crossed, 'missingBinIds': sorted(missing_ids)}})
    return out
def empirical_forecast(s: dict[str, Any], c: dict[str, Any], empirical_bin_paths: list[list[int]], weights_override: list[float] | None=None) -> list[dict[str, Any]]:
    if not empirical_bin_paths:
        return forecast(s, c)
    m, lut = (s['market'], _get_price_lut(c))
    is_paper = m.get('paperTargetMode', True) is True
    mid, steps, fee_mult = (bin_id(c, m['ref']['price']), c['forecastSteps'], c['feeBps'] / 10000.0 * (1.0 - c['protocolShare']))
    fw = m.get('flowWindowSeconds') if _is_finite_num(m.get('flowWindowSeconds')) and m['flowWindowSeconds'] > 0 else None
    h_scale = (2.0 * fw / max(2.0 * fw, c['forecastHorizonSeconds'])) ** (0.08 if c['binStepBps'] <= 30 else 0.3) * (0.8 if c['binStepBps'] <= 30 else 0.62) if is_paper and fw else 1.0
    step_vol = _finite(m['flowSol'], 'forecast observed flow') * (c['forecastHorizonSeconds'] / steps) / fw * h_scale if fw and _is_finite_num(m.get('flowSol')) else 0.0
    step1_regime_cache: dict[tuple[float, float], dict[str, Any]] = {}; out = []
    for j, path in enumerate(empirical_bin_paths):
        evs: list[dict[str, Any]] = []; mv = 0.0
        for i in range(1, steps + 1):
            cur_off, prev_off = (path[min(i - 1, len(path) - 1)], 0 if i == 1 else path[min(i - 2, len(path) - 1)])
            bid, t = (mid + cur_off, s['lastTime'] + c['forecastHorizonSeconds'] * i / steps); px = _fast_price(c, lut, bid)
            ev_m: dict[str, Any] = {'type': 'MARKET', 'id': f'e{j}m{i}', 't': t, 'pool': m['pool'], 'references': [], 'exitDepth': m.get('exitDepth'), 'tokenSafe': m.get('tokenSafe'), 'holderShare': m.get('holderShare'), 'holderOutflow': m.get('holderOutflow'), 'buyImbalance': m.get('buyImbalance'), 'flowSol': m.get('flowSol'), 'flowWindowSeconds': fw, 'paperTargetMode': True, 'targetReference': {'pool': m['pool'], 'price': px, 'depth': m.get('exitDepth'), 'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': t, 'availableAt': t}}
            ev_m['_preRef'] = reference(ev_m, c); evs.append(ev_m); ext = s['poolBins'].get(bid)
            if step_vol > 0 and ext is not None and (ext > 0) and math.isfinite(ext):
                qty, side = (step_vol / px, 'LP_SELL' if cur_off >= prev_off else 'LP_BUY'); fee = qty * fee_mult
                evs.append({'type': 'SWAP', 'id': f'e{j}s{i}', 't': t, 'bin': bid, 'side': side, 'baseQty': qty, 'externalLiquiditySol': ext, 'mmFeeX': fee if side == 'LP_BUY' else 0.0, 'mmFeeY': fee * px if side == 'LP_SELL' else 0.0})
                mv += step_vol
        compiled = _compile_scenario_ops(evs, c); s1_regime = None
        if compiled and compiled[0][0] == 0 and compiled[0][3] and (0 < c['executionDelaySeconds'] <= compiled[0][1] - s['lastTime']):
            k1 = (compiled[0][1], compiled[0][2]); s1_regime = step1_regime_cache.get(k1)
            if s1_regime is None:
                m1_full = {**compiled[0][5], 'ref': compiled[0][6]}
                t1_v = float(compiled[0][1]); min_hn = max(c['regimeLookback'], 64)
                h_1800 = [h for h in s['history'] if (t1_v - float(h.get('t', t1_v))) <= 1800.0]
                if len(h_1800) < min_hn:
                    h_1800 = s['history'][-min_hn:]
                s1_regime = classify({**s, 'market': m1_full, 'lastTime': compiled[0][1], 'history': [*h_1800, m1_full]}, c)
                step1_regime_cache[k1] = s1_regime
        out.append({'name': f'emp_{j}', 'weight': weights_override[j] if weights_override else 1.0 / len(empirical_bin_paths), 'events': evs, '_compiled': compiled, '_step1Regime': s1_regime, 'volumeDiagnostic': {'flowWindowSeconds': fw, 'modeledVolumeSol': mv}})
    return out
def _run_compiled_scenario(ops: tuple[tuple[Any, ...], ...], start_idx: int, wx: float, wy: float, pfx: float, pfy: float, efx: float, efy: float, cost: float, ext_flows: float, bins_src: list[dict[str, Any]], cur_px: float, cur_valid: bool, cur_t: float, cur_exp: float, max_ref_age: float, max_share_eps: float, hold_x: float, hold_y: float, min_nav: float, peak_nav: float, max_ash: float) -> tuple[float, float, float, float, float, float, float, float, float, float]:
    b_x = [b['x'] for b in bins_src]; b_y = [b['y'] for b in bins_src]; b_liq = [b['liquidity'] for b in bins_src]
    b_idx = {b['id']: k for k, b in enumerate(bins_src)}; sum_bx, sum_by = (sum(b_x), sum(b_y))
    for idx in range(start_idx, len(ops)):
        op = ops[idx]
        if op[0] == 0:
            cur_t, cur_px, cur_valid, cur_exp = (op[1], op[2], op[3], op[4])
            if not (cur_valid and cur_t <= cur_exp):
                raise ValueError('SCENARIO_PATH_REFERENCE_UNAVAILABLE')
        else:
            t_ev, bid, b_px, q, ext, fx, fy, is_buy, churn = (op[1], op[2], op[3], op[4], op[5], op[6], op[7], op[8], op[9])
            if (k := b_idx.get(bid)) is not None and (liq := b_liq[k]) >= EPS and (q != 0.0):
                sh = liq / (ext + liq)
                if sh > max_share_eps:
                    raise ValueError('FROZEN_PATH_SHARE_LIMIT')
                req = q * sh; amt = min(req, b_y[k] / b_px if is_buy else b_x[k])
                if amt >= EPS:
                    d = amt if is_buy else -amt; rat = req / q if churn and req > amt else amt / q; dfx, dfy = (fx * rat, fy * rat)
                    ox, oy = (b_x[k], b_y[k]); nx, ny = (max(0.0, ox + d), max(0.0, oy - d * b_px)); b_x[k], b_y[k] = (nx, ny); sum_bx += nx - ox
                    sum_by += ny - oy; pfx += dfx; pfy += dfy; efx += dfx; efy += dfy
            if not (cur_valid and cur_t <= t_ev <= cur_exp and (t_ev - cur_t <= max_ref_age)):
                raise ValueError('SCENARIO_PATH_REFERENCE_UNAVAILABLE')
        v, sv = ((wx + pfx + sum_bx) * cur_px + (wy + pfy + sum_by), hold_x * cur_px + hold_y)
        if v < min_nav:
            min_nav = v
        if v > peak_nav:
            peak_nav = v
        if sv - v > max_ash:
            max_ash = sv - v
    if not cur_valid:
        raise ValueError('SCENARIO_END_REFERENCE_UNAVAILABLE')
    return (cur_px, wx + pfx + sum_bx, wy + pfy + sum_by, efx, efy, cost, ext_flows, min_nav, peak_nav, max_ash)
def evaluate(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], scenarios: list[dict[str, Any]], mapped_start: dict[str, Any] | None=None, pre_filter: Callable[[list[dict[str, Any]]], str | None] | None=None, *, precomputed_regime: dict[str, Any] | None=None, precomputed_refs: dict[int, dict[str, Any]] | None=None) -> dict[str, Any]:
    try:
        if not fresh(s, c):
            raise ValueError('REFERENCE_UNAVAILABLE_OR_STALE')
        if not scenarios or any((not v.get('events') for v in scenarios)):
            raise ValueError('SCENARIO_SAMPLE_EMPTY')
        p, hb = (s['market']['ref']['price'], balances(s)); base = hb['x'] * p + hb['y']
        if not math.isfinite(base) or base <= 0:
            raise ValueError('SCENARIO_BASE_INVALID')
        start = _clone_state_for_sim(mapped_start or s, history_keep=c['regimeLookback'], lightweight=precomputed_regime is not None)
        start['pending'] = None
        if mapped_start is None:
            apply_action(start, c, action, s['lastTime'])
        g = precomputed_regime or classify(start, c); rr, atype = (risk(start, c, p), action['type'])
        if atype in ('OPEN', 'ADD', 'REPOSITION'):
            if not start['bins']:
                raise ValueError('EMPTY_DEPLOYMENT')
            if not s['market'].get('paperTargetMode') and any((v.get('volumeDiagnostic') and (not v['volumeDiagnostic'].get('flowWindowSeconds') or v['volumeDiagnostic'].get('modeledVolumeSol', 0) <= 0) for v in scenarios)):
                raise ValueError('FORECAST_VOLUME_EVIDENCE_UNAVAILABLE')
            if not s['market'].get('paperTargetMode') and any((v.get('volumeDiagnostic') and (v['volumeDiagnostic'].get('missingLiquiditySteps', 0) > 0 or v['volumeDiagnostic'].get('missingCrossedBins', 0) > 0) for v in scenarios)):
                raise ValueError('FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE')
            if start['turnover'] + start['rebalanceTurnover'] > c['maxTurnoverSol'] or start['rebalances'] > c['maxRebalances']:
                raise ValueError('REBALANCE_BUDGET')
            if not market_admission(g):
                raise ValueError('MARKET_ADMISSION')
            if 'TOXIC_BID' in g['flags'] and sum((b['y'] for b in start['bins'])) > EPS:
                raise ValueError('TOXIC_BID')
            if 'TOXIC_ASK' in g['flags'] and sum((b['x'] for b in start['bins'])) > EPS:
                raise ValueError('TOXIC_ASK')
        if rr['violations']:
            raise ValueError(','.join(rr['violations']))
        if pre_filter is not None and atype in ('OPEN', 'ADD', 'REPOSITION') and ((err := pre_filter(start['bins'])) is not None):
            raise ValueError(err)
        s_fee_x, s_fee_y, s_cost = (s['feesEarned']['x'], s['feesEarned']['y'], s['cost'])
        s_base_x, s_base_y, s_ext_flows = (s['baseline']['x'], s['baseline']['y'], s['externalFlows'])
        hold_x, hold_y, max_ref_age = (hb['x'], hb['y'], c['maxReferenceAge']); src_state = start if mapped_start is not None else s
        need_submit = mapped_start is None and atype not in ('HOLD', 'NO_LP')
        s_last_time, delay, max_share_eps = (s['lastTime'], c['executionDelaySeconds'], c['maxBinShare'] + EPS)
        can_fast = all(('_compiled' in sc for sc in scenarios)) and delay >= 0 and (not (need_submit and delay > 0) or all((sc['_compiled'] and sc['_compiled'][0][0] == 0 and (sc['_compiled'][0][1] - s_last_time >= delay) for sc in scenarios)))
        out = []
        if can_fast:
            pre_exec0 = None
            if need_submit and delay == 0:
                pre_exec0 = _clone_state_for_sim(src_state, history_keep=max(c['regimeLookback'], 64), lightweight=precomputed_regime is not None and (not action.get('acquireSol')))
                pre_exec0['pending'] = {'id': f"operation:{len(pre_exec0['receipts'])}", 'action': action, 'due': s_last_time, 'expires': None, 'options': {}}
                pre_exec0['receipts'].append({'id': pre_exec0['pending']['id'], 't': s_last_time, 'action': atype, 'status': 'SUBMITTED'})
                execute_pending(pre_exec0, c, s_last_time, record_curve=False, pre_regime=precomputed_regime)
                if pre_exec0['pending'] or any((r.get('status') in ('REJECTED', 'FAILED', 'EXPIRED', 'PARTIAL') for r in pre_exec0['receipts'])):
                    raise ValueError('SCENARIO_EXECUTION_UNAVAILABLE')
            step1_state_cache: dict[tuple[float, float], dict[str, Any]] = {}; m0 = src_state['market']
            m0_px, m0_exp = (float(m0['ref']['price']), float(m0['ref']['expiresAt']))
            for sc in scenarios:
                ops = sc['_compiled']; min_nav = peak_nav = base; max_ash = 0.0
                if not need_submit or delay == 0:
                    st0 = pre_exec0 or src_state; v0, sv0 = (nav(st0, m0_px), hold_x * m0_px + hold_y)
                    min_nav, peak_nav, max_ash = (min(min_nav, v0), max(peak_nav, v0), max(max_ash, sv0 - v0))
                    end_p, end_x, end_y, efx, efy, end_cost, end_ext, min_nav, peak_nav, max_ash = _run_compiled_scenario(ops, 0, st0['wallet']['x'], st0['wallet']['y'], st0['pendingFees']['x'], st0['pendingFees']['y'], st0['feesEarned']['x'], st0['feesEarned']['y'], st0['cost'], st0['externalFlows'], st0['bins'], m0_px, True, float(m0['t']), m0_exp, max_ref_age, max_share_eps, hold_x, hold_y, min_nav, peak_nav, max_ash)
                else:
                    t1, px1, val1, exp1, ev1, ref1 = (ops[0][1], ops[0][2], ops[0][3], ops[0][4], ops[0][5], ops[0][6])
                    if not (val1 and t1 <= exp1):
                        raise ValueError('SCENARIO_PATH_REFERENCE_UNAVAILABLE')
                    v1_pre = hold_x * px1 + hold_y; min_nav, peak_nav = (min(min_nav, v1_pre), max(peak_nav, v1_pre))
                    st1 = step1_state_cache.get((t1, px1))
                    if st1 is None:
                        s1_reg = sc.get('_step1Regime'); need_hist = s1_reg is None or bool(action.get('acquireSol'))
                        st1 = _clone_state_for_sim(src_state, history_keep=max(c['regimeLookback'], 64) if need_hist else 0, lightweight=not need_hist)
                        m1_full = {**ev1, 'ref': ref1}; st1['market'], st1['lastTime'] = (m1_full, t1)
                        if need_hist:
                            st1['history'].append(m1_full)
                        oid = f"operation:{len(st1['receipts'])}"
                        st1['pending'] = {'id': oid, 'action': action, 'due': s_last_time + delay, 'expires': None, 'options': {}}
                        st1['receipts'].append({'id': oid, 't': s_last_time, 'action': atype, 'status': 'SUBMITTED'})
                        execute_pending(st1, c, t1, record_curve=False, pre_regime=s1_reg)
                        if st1['pending'] or any((r.get('status') in ('REJECTED', 'FAILED', 'EXPIRED', 'PARTIAL') for r in st1['receipts'])):
                            raise ValueError('SCENARIO_EXECUTION_UNAVAILABLE')
                        step1_state_cache[t1, px1] = st1
                    v1_post = nav(st1, px1); min_nav, peak_nav, max_ash = (min(min_nav, v1_post), max(peak_nav, v1_post), max(max_ash, v1_pre - v1_post))
                    end_p, end_x, end_y, efx, efy, end_cost, end_ext, min_nav, peak_nav, max_ash = _run_compiled_scenario(ops, 1, st1['wallet']['x'], st1['wallet']['y'], st1['pendingFees']['x'], st1['pendingFees']['y'], st1['feesEarned']['x'], st1['feesEarned']['y'], st1['cost'], st1['externalFlows'], st1['bins'], px1, True, t1, exp1, max_ref_age, max_share_eps, hold_x, hold_y, min_nav, peak_nav, max_ash)
                end_nav, end_hodl = (end_x * end_p + end_y, s_base_x * end_p + s_base_y)
                out.append({'name': sc['name'], 'incrementalAlpha': end_nav - end_hodl - end_ext - (hold_x * end_p + hold_y - end_hodl - s_ext_flows), 'pnl': end_nav - base, 'loss': max(0.0, base - min_nav), 'alphaLoss': max(0.0, max_ash), 'terminalLoss': max(0.0, base - end_nav), 'ratio': end_x * end_p / end_nav if end_nav > EPS else 0.0, 'fee': efx * end_p + efy - (s_fee_x * end_p + s_fee_y), 'cost': end_cost - s_cost})
        else:
            precomputed_refs = precomputed_refs or {id(e): e.get('_preRef') or reference(e, c) for sc in scenarios for e in sc['events'] if e.get('type') == 'MARKET'}
            for sc in scenarios:
                sim = _clone_state_for_sim(src_state, history_keep=max(c['regimeLookback'], 16)); sim['pending'], sim['lastTime'] = (None, s_last_time)
                if need_submit:
                    submit(sim, c, action, s_last_time)
                bin_map = {b['id']: b for b in sim['bins']}; min_nav = peak_nav = base; max_ash = 0.0; unobserved = 0
                def _obs() -> None:
                    nonlocal min_nav, peak_nav, max_ash, unobserved
                    tn, mc = (sim['lastTime'], sim['market'])
                    if mc and mc['ref']['valid'] and (mc['t'] <= tn <= mc['ref']['expiresAt']) and (tn - mc['t'] <= max_ref_age):
                        px = mc['ref']['price']; v, sv = (nav(sim, px), hold_x * px + hold_y)
                        min_nav, peak_nav, max_ash = (min(min_nav, v), max(peak_nav, v), max(max_ash, sv - v))
                    else:
                        unobserved += 1
                _obs()
                for e in sc['events']:
                    event(sim, c, e, record_risk=False, precomputed_refs=precomputed_refs, bin_map=bin_map, sim_fast=sim['pending'] is None); _obs()
                    if sim['pending'] is not None:
                        bp = sim['pending']; execute_pending(sim, c, e['t'], record_curve=False)
                        if sim['pending'] is not bp:
                            bin_map = {b['id']: b for b in sim['bins']}; _obs()
                if sim['pending'] or any((r.get('status') in ('REJECTED', 'FAILED', 'EXPIRED', 'PARTIAL') for r in sim['receipts'])):
                    raise ValueError('SCENARIO_EXECUTION_UNAVAILABLE')
                if not fresh(sim, c):
                    raise ValueError('SCENARIO_END_REFERENCE_UNAVAILABLE')
                if unobserved:
                    raise ValueError('SCENARIO_PATH_REFERENCE_UNAVAILABLE')
                if any((q.get('reason') == 'FROZEN_PATH_SHARE_LIMIT' for q in sim['quality'])):
                    raise ValueError('FROZEN_PATH_SHARE_LIMIT')
                end_p, eb = (sim['market']['ref']['price'], balances(sim)); end_nav, end_hodl = (eb['x'] * end_p + eb['y'], s_base_x * end_p + s_base_y)
                out.append({'name': sc['name'], 'incrementalAlpha': end_nav - end_hodl - sim['externalFlows'] - (hold_x * end_p + hold_y - end_hodl - s_ext_flows), 'pnl': end_nav - base, 'loss': max(0.0, base - min_nav), 'alphaLoss': max(0.0, max_ash), 'terminalLoss': max(0.0, base - end_nav), 'ratio': eb['x'] * end_p / end_nav if end_nav > EPS else 0.0, 'fee': sim['feesEarned']['x'] * end_p + sim['feesEarned']['y'] - (s_fee_x * end_p + s_fee_y), 'cost': sim['cost'] - s_cost})
        raw_w = [float(sc['weight']) if _is_finite_num(sc.get('weight')) and sc['weight'] > 0 else 1.0 / len(scenarios) for sc in scenarios]
        ws = sum(raw_w); norm_w = [wi / ws for wi in raw_w]
        for ai, wi in zip(out, norm_w):
            ai['weight'] = wi
        exp_pnl = sum((a['pnl'] * wi for a, wi in zip(out, norm_w))); exp_alpha = sum((a['incrementalAlpha'] * wi for a, wi in zip(out, norm_w)))
        exp_fee = sum((a['fee'] * wi for a, wi in zip(out, norm_w))); exp_cost = sum((a['cost'] * wi for a, wi in zip(out, norm_w)))
        tail, alpha_cvar, term_cvar = (cvar([a['loss'] for a in out], c['beta'], norm_w), cvar([a['alphaLoss'] for a in out], c['beta'], norm_w), cvar([a['terminalLoss'] for a in out], c['beta'], norm_w))
        inv_pen = sum(((a['ratio'] - c['targetRatio']) ** 2 * wi for a, wi in zip(out, norm_w)))
        utility = exp_alpha - c['lambda'] * alpha_cvar - c['kappaSol'] * inv_pen
        if not all((math.isfinite(val) for val in (utility, exp_pnl, exp_alpha, exp_fee, exp_cost, tail, alpha_cvar, term_cvar, inv_pen))):
            raise ValueError('SCENARIO_NUMERIC_INVALID')
        return {'action': action, 'feasible': True, 'utility': utility, 'expectedPnl': exp_pnl, 'expectedAlpha': exp_alpha, 'expectedFee': exp_fee, 'expectedOperationCost': exp_cost, 'cvar': tail, 'alphaCvar': alpha_cvar, 'terminalCvar': term_cvar, 'allocation': [{'id': b['id'], 'x': b['x'], 'y': b['y'], 'liquidity': b['liquidity']} for b in start['bins']], 'scenarios': out, 'risk': rr}
    except Exception as err:
        return {'action': action, 'feasible': False, 'reason': str(err)}
def compare_with_hold(candidate: dict[str, Any], hold: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    cs, hs = (candidate.get('scenarios', []), hold.get('scenarios', []))
    if not candidate.get('feasible') or not hold.get('feasible') or (not cs) or (len(cs) != len(hs)):
        return {'status': 'HOLD_COMPARISON_UNAVAILABLE', 'eligible': False}
    w_sum = net_acc = 0.0
    for x, h in zip(cs, hs):
        if x['name'] != h['name']:
            return {'status': 'HOLD_COMPARISON_UNAVAILABLE', 'eligible': False}
        w = float(x['weight']) if _is_finite_num(x.get('weight')) and x['weight'] > 0 else 1.0 / len(cs); w_sum += w; net_acc += (x['pnl'] - h['pnl']) * w
    net, ud, margin = (net_acc / w_sum, candidate['utility'] - hold['utility'], c['minImprovementSol'] + c['uncertaintySol'])
    return {'status': 'MATCHED_SYNTHETIC_HOLD_COMPARISON', 'eligible': net > EPS and ud > margin, 'netPnlDeltaSol': net, 'utilityDelta': ud, 'requiredUtilityMarginSol': margin}
def candidate_plans(s: dict[str, Any], c: dict[str, Any], mode: str='adaptive', allow_acquire_sol: bool=True, *, precomputed_regime: dict[str, Any] | None=None) -> list[dict[str, Any]]:
    g = precomputed_regime or classify(s, c); is_open, bal_x = (len(s['bins']) > 0, balances(s)['x'])
    plans: list[dict[str, Any]] = [{'type': 'HOLD' if is_open else 'NO_LP'}]
    if is_open:
        plans.extend(({'type': 'REDUCE', 'fraction': 0.5}, {'type': 'REMOVE_AND_HOLD'}))
    if s.get('allowDispose') and bal_x > EPS:
        plans.append({'type': 'REMOVE_AND_DISPOSE'})
    shapes = ('spot', 'curve', 'bid_ask', 'hybrid', 'asymmetric') if mode == 'adaptive' else ('asymmetric' if mode == 'asymmetric' else mode,)
    widths, sizes = ((2, 4, 8) if mode == 'adaptive' else (4,), (0.5, 0.9) if mode == 'adaptive' else (1.0,))
    no_bid, no_ask, atype = (g['regime'] == 'DOWNTREND' or 'TOXIC_BID' in g['flags'], 'TOXIC_ASK' in g['flags'], 'REPOSITION' if is_open else 'OPEN')
    for shape in shapes:
        is_asym = shape == 'asymmetric'
        for width in widths:
            for size in sizes:
                spec = {'shape': 'hybrid' if is_asym else shape, 'width': width, 'bidFraction': 0.0 if no_bid else size, 'askFraction': 0.0 if no_ask else 0.25 * size if is_asym and g['regime'] == 'UPTREND' else 0.7 * size, 'active': 0.2 if shape == 'curve' else 0.1 if shape == 'spot' else 0.0, 'alphaBid': 0.75 if is_asym else 0.5, 'alphaAsk': 0.25 if is_asym else 0.5, 'skewBid': -1.0 if is_asym else 0.0, 'skewAsk': 1.0 if is_asym else 0.0}
                act = {'type': atype, 'label': shape, 'spec': spec}; plans.append(act)
                if allow_acquire_sol and (not is_open) and (bal_x < EPS) and (s['wallet']['y'] > c['minSolReserve']):
                    plans.append({**act, 'acquireSol': (s['wallet']['y'] - c['minSolReserve']) * 0.25, 'label': f'{shape}+initial_inventory'})
    if mode == 'adaptive':
        bf, af = (0.0 if no_bid else 0.5, 0.0 if no_ask else 0.5)
        for a in (0.0, 0.25, 0.5, 0.75, 1.0):
            for b in (0.0, 0.25, 0.5, 0.75, 1.0):
                plans.append({'type': atype, 'label': 'hybrid_grid', 'spec': {'shape': 'hybrid', 'width': 4, 'bidFraction': bf, 'askFraction': af, 'alphaBid': a, 'alphaAsk': b, 'active': 0.0}})
    return plans
def select_by_utility(rows: list[dict[str, Any]], base: dict[str, Any] | None, c: dict[str, Any], score_key: str='utility', require_baseline: bool=True) -> dict[str, Any] | None:
    valid = lambda r: bool(r and r.get('feasible') is True and _is_finite_num(r.get(score_key))); baseline = base if valid(base) else None
    if require_baseline and (not baseline):
        return None
    ranked = sorted([r for r in rows if r is not base and valid(r)], key=lambda x: x[score_key], reverse=True); best = ranked[0] if ranked else None
    return best if not baseline or (best and best[score_key] - baseline[score_key] > c['minImprovementSol'] + c['uncertaintySol']) else baseline
def _canonical_plan_key(a: dict[str, Any]) -> tuple[Any, ...] | None:
    if not (sp := a.get('spec')):
        return None
    bf, af = (float(sp.get('bidFraction', 0.0)), float(sp.get('askFraction', 0.0))); hb, ha = (bf > 0.0, af > 0.0)
    return (a['type'], float(a.get('acquireSol') or 0.0), sp['shape'], int(sp['width']), bf, af, float(sp.get('active', 0.0)), float(sp.get('alphaBid', 0.5)) if hb else 0.0, float(sp.get('alphaAsk', 0.5)) if ha else 0.0, float(sp.get('skewBid', 0.0)) if hb else 0.0, float(sp.get('skewAsk', 0.0)) if ha else 0.0)
def decide(s: dict[str, Any], c: dict[str, Any], mode: str='adaptive', allow_acquire_sol: bool=True, forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None=None, allocation_filter: Callable[[dict[str, Any]], str | None] | None=None, skip_reposition_on_cooldown: bool=False, *, precomputed_regime: dict[str, Any] | None=None, precomputed_risk: dict[str, Any] | None=None, _use_c: bool=True, _c_alloc_ctx: dict[str, Any] | None=None, _compact_candidates: bool=False, _forecast_cache: tuple[dict[Any, Any], Any] | None=None) -> dict[str, Any]:
    if not fresh(s, c):
        return {'action': {'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'UNKNOWN_REFERENCE', 'candidates': [], 'regime': 'UNKNOWN', 'flags': ['REFERENCE_UNAVAILABLE']}
    g = precomputed_regime or classify(s, c); p = s['market']['ref']['price']; r = precomputed_risk or risk(s, c, p); prev_regime = s.get('lastRegime')
    s['lastRegime'] = g['regime']
    if g['regime'] == 'UNKNOWN' and (not r['violations']) and ('HOLDER_CONCENTRATION' not in g['flags']):
        return {'action': {'type': 'HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'WARMUP_OR_INSUFFICIENT_FEATURES', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': []}
    if g['regime'] == 'DEAD_RANGE' and (not r['violations']) and ('HOLDER_CONCENTRATION' not in g['flags']):
        return {'action': {'type': 'HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'DEAD_RANGE_HOLD_OR_WAIT', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': []}
    if not market_admission(g):
        return {'action': {'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'MARKET_GATE', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': []}
    is_paper = s['market'].get('paperTargetMode') is True
    step_scale = _clip(c['binStepBps'] / 100.0, 0.12, 1.0) if is_paper and c['binStepBps'] <= 50 else 1.0
    healthy_open = is_paper and (not s['bins']) and (g['regime'] == 'HEALTHY_RANGE') and ('TOXIC_BID' not in g['flags']) and ('TOXIC_ASK' not in g['flags'])
    eff_hor = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(c['binStepBps']))) ** 1.65))) if is_paper and c['binStepBps'] <= 50 and (c['forecastHorizonSeconds'] == DEFAULTS['forecastHorizonSeconds']) else c['forecastHorizonSeconds']
    eval_c = {**c, 'forecastHorizonSeconds': eff_hor, 'lambda': c['lambda'] * step_scale if healthy_open else c['lambda']} if is_paper and c['binStepBps'] <= 50 else c
    from ._c_kernel import AVAILABLE as _C_AVAIL
    use_c_fc = bool(_use_c and _C_AVAIL and _compact_candidates and (forecast_fn is None) and is_paper and (eval_c['executionDelaySeconds'] >= 0) and (eval_c['executionDelaySeconds'] == 0 or eval_c['forecastHorizonSeconds'] / eval_c['forecastSteps'] >= eval_c['executionDelaySeconds']))
    sc = [] if use_c_fc else forecast(s, eval_c, pre_regime=g) if forecast_fn is None else forecast_fn(s, eval_c)
    eff_cd = max(c['cooldownSeconds'], 300) if is_paper and c['binStepBps'] <= 30 and (c['cooldownSeconds'] == DEFAULTS['cooldownSeconds']) else c['cooldownSeconds']
    rep_blocked = bool(s['bins'] and (s['market']['t'] - s['lastActionTime'] < eff_cd or s['rebalances'] >= c['maxRebalances'] or s['turnover'] + s['rebalanceTurnover'] >= c['maxTurnoverSol']))
    pre_fn = (lambda bins: allocation_filter({'allocation': bins})) if allocation_filter is not None else None
    p_cache_key = (mode, bool(s['bins']), g['regime'] == 'UPTREND', g['regime'] == 'DOWNTREND' or 'TOXIC_BID' in g['flags'], 'TOXIC_ASK' in g['flags'], bool(skip_reposition_on_cooldown and rep_blocked)) if not allow_acquire_sol and (not s.get('allowDispose')) else None
    p_cached = _STATIC_PLAN_CACHE.get(p_cache_key) if p_cache_key is not None else None
    if p_cached is not None:
        plans, unique_plans, plan_to_u = p_cached
    else:
        plans = candidate_plans(s, eval_c, mode, allow_acquire_sol=allow_acquire_sol, precomputed_regime=g)
        if skip_reposition_on_cooldown and rep_blocked:
            plans = [a for a in plans if a['type'] != 'REPOSITION']
        unique_plans, plan_to_u, key_to_u = ([], [], {})
        for a in plans:
            ck = _canonical_plan_key(a)
            if ck is not None and ck in key_to_u:
                plan_to_u.append(key_to_u[ck])
            else:
                ui = len(unique_plans); unique_plans.append(a); plan_to_u.append(ui)
                if ck is not None:
                    key_to_u[ck] = ui
        if p_cache_key is not None:
            _STATIC_PLAN_CACHE[p_cache_key] = (plans, unique_plans, plan_to_u)
    can_batch = use_c_fc or (_use_c and bool(sc) and all((scen.get('_compiled') and scen['_compiled'][0][0] == 0 for scen in sc)) and (eval_c['executionDelaySeconds'] >= 0) and (eval_c['executionDelaySeconds'] == 0 or all((scen['_compiled'][0][1] - s['lastTime'] >= eval_c['executionDelaySeconds'] for scen in sc))))
    u_results = evaluate_plans_c(s, eval_c, unique_plans, sc, g, pre_fn, lut=_get_price_lut(eval_c), weights_fn=_weights_tuple, fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission, c_alloc_ctx=_c_alloc_ctx, compact_candidates=_compact_candidates, c_paper_forecast=use_c_fc, plan_cache_key=p_cache_key, forecast_fn=lambda st, cf: forecast(st, cf, pre_regime=g)) if can_batch else None
    if u_results is None:
        if not sc:
            sc = forecast(s, eval_c, pre_regime=g)
        u_results = [evaluate(s, eval_c, a, sc, pre_filter=pre_fn, precomputed_regime=g) for a in unique_plans]
    results: list[dict[str, Any]] = []
    seen_u: set[int] = set()
    for a, ui in zip(plans, plan_to_u):
        ur = u_results[ui]
        if ui not in seen_u:
            seen_u.add(ui); results.append(ur)
        else:
            cloned = {**ur, 'action': a}
            if ur.get('feasible') and (not _compact_candidates):
                cloned['scenarios'] = [dict(x) for x in ur['scenarios']]; cloned['allocation'] = [dict(x) for x in ur['allocation']]
            results.append(cloned)
    base = results[0]; oh_scale = max(0.25, step_scale) if healthy_open else max(0.6, step_scale)
    eff_c = {**eval_c, 'minImprovementSol': c['minImprovementSol'] * oh_scale, 'uncertaintySol': reference_uncertainty(s, c) * oh_scale}
    for row in results:
        if row['action']['type'] == 'REPOSITION' and row.get('feasible'):
            hc = compare_with_hold(row, base, eff_c); row['holdComparison'] = hc
            if not hc['eligible']:
                row['feasible'], row['reason'] = (False, 'REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED')
    feasible = sorted([a for a in results if a.get('feasible')], key=lambda x: x['utility'], reverse=True)
    if not s['bins'] and (not (base and base.get('feasible'))):
        return {'action': {'type': 'NO_LP'}, 'reason': 'BASELINE_UNAVAILABLE_NO_DEPLOYMENT', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': results}
    if not feasible:
        return {'action': {'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'RISK_BLOCKED', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': results}
    best = select_by_utility(results, base, eff_c, require_baseline=not s['bins'])
    assert best is not None
    if best['action']['type'] == 'REPOSITION' and rep_blocked:
        best = base if base and base.get('feasible') else next((v for v in feasible if v['action']['type'] != 'REPOSITION'), {'action': {'type': 'REMOVE_AND_HOLD'}, 'feasible': False, 'reason': 'REBALANCE_BUDGET'})
    def _mat(cand: dict[str, Any]) -> dict[str, Any]:
        if _compact_candidates and cand.get('feasible') and ('allocation' not in cand) and ('_c_bins' in cand):
            bk, nb = (cand['_c_bins'], cand['_c_nbins'])
            cand['allocation'] = [{'id': int(bk[i, 0]), 'x': float(bk[i, 1]), 'y': float(bk[i, 2]), 'liquidity': float(bk[i, 3])} for i in range(nb)]
        return cand
    if is_paper and s['bins'] and (best['action']['type'] == 'HOLD') and (g['regime'] == 'DOWNTREND' and prev_regime == 'DOWNTREND' or 'TOXIC_BID' in g['flags']):
        tot_l = sum((b['liquidity'] for b in s['bins']))
        if tot_l > EPS and sum((b['y'] for b in s['bins'])) / tot_l > 0.15:
            if (rem_cand := next((v for v in feasible if v['action']['type'] == 'REMOVE_AND_HOLD'), None)) is not None:
                return {'action': rem_cand['action'], 'reason': 'DOWNTREND_BID_PROTECTION', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'selected': _mat(rem_cand), 'candidates': results}
    return {'action': best['action'], 'reason': 'BASELINE_WINS_OR_MARGIN' if best is base else 'MAX_FEASIBLE_UTILITY', 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'selected': _mat(best), 'candidates': results, 'effectiveHorizonSeconds': eval_c['forecastHorizonSeconds']}
@dataclass
class ReplayResult:
    mode: str
    config: dict[str, Any]; initial_nav_y: float
    final_nav_y: float; final_hodl_y: float
    net_alpha_y: float; net_alpha_pct: float
    net_pnl_y: float
    net_pnl_pct: float
    gross_fee_y: float
    cost_y: float; il_inventory_y: float; max_drawdown_pct: float; max_drawdown_y: float
    rebalances: int
    entries: int; time_in_range_pct: float; active_lp_pct: float; risk_breaches: int
    score: float; action_counts: dict[str, int] = field(default_factory=dict); rejection_counts: dict[str, int] = field(default_factory=dict)
    regime_counts: dict[str, int] = field(default_factory=dict)
    step_logs: list[dict[str, Any]] = field(default_factory=list); forecast_vs_realized_fees: list[tuple[float, float]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
def _get_segment_precomp(segment: PoolSegment, snaps: list[PoolSnapshot], base_c: dict[str, Any], hor_sec: int, f_steps: int) -> dict[str, Any]:
    key = (id(segment), len(snaps), int(base_c['markoutSeconds']), hor_sec * 1000 + f_steps if len(snaps) >= 150 else 0)
    with _SEG_PRECOMP_LOCK:
        cached = _SEG_PRECOMP_CACHE.get(key)
        if cached is not None and cached.get('_first_slot') == snaps[0].slot and (cached.get('_last_slot') == snaps[-1].slot):
            _SEG_PRECOMP_CACHE.move_to_end(key)
            return cached
    lut, dx, dy = (_get_price_lut(base_c), segment.decimals_x, segment.decimals_y)
    sx, sy, mk_sec, max_age = (10.0 ** dx, 10.0 ** dy, int(base_c['markoutSeconds']), int(base_c['maxReferenceAge']))
    pool_bins_list, act_ratios, act_raws, act_allowed = ([], [], [], [])
    blocked_sets, blocked_lists, proxy_marks, emp_paths_list, c_snap_arrays = ([], [], [], [], []); sw_cur, emp_step, cur_emp = (0, -999, None)
    pend_sw: list[tuple[int, int, str, float]] = []
    mat_bid: list[tuple[int, float]] = []
    mat_ask: list[tuple[int, float]] = []
    ct_hist: list[int] = []
    cid_hist: list[int] = []
    for idx, snap in enumerate(snaps):
        p = float(snap.price_human)
        pool_bins_list.append({bid: b.amount_x_raw / sx * _fast_price(base_c, lut, bid) + b.amount_y_raw / sy for bid, b in snap.bins.items() if b.amount_x_raw + b.amount_y_raw > 0})
        ab = snap.bins.get(snap.active_id); ar, araw, aok = (None, None, False)
        if ab is not None and ab.liquidity_supply_raw > 0 and (not ab.has_active_orders):
            axv, ayv = (ab.amount_x_raw / sx * p, ab.amount_y_raw / sy)
            if axv + ayv > 0:
                ar, araw, aok = (ayv / (axv + ayv), {'xRaw': ab.amount_x_raw, 'yRaw': ab.amount_y_raw, 'decimalsX': dx, 'decimalsY': dy}, True)
        act_ratios.append(ar); act_raws.append(araw); act_allowed.append(aok)
        bl = [bid for bid, b in snap.bins.items() if b.has_active_orders or b.liquidity_supply_raw <= 0 or b.array_version not in (2, 3)]
        blocked_lists.append(bl); blocked_sets.append(set(bl))
        while sw_cur < len(segment.swaps) and segment.swaps[sw_cur].slot <= snap.slot:
            sw = segment.swaps[sw_cur]; sw_cur += 1
            if sw.amount_in_raw > 0 and sw.amount_out_raw > 0:
                xa = (sw.amount_in_raw if sw.direction == 'X_TO_Y' else sw.amount_out_raw) / sx
                ya = (sw.amount_out_raw if sw.direction == 'X_TO_Y' else sw.amount_in_raw) / sy
                if xa > 0 and ya > 0:
                    pend_sw.append((sw.block_time + mk_sec, sw.slot, sw.direction, ya / xa))
        rem_sw = []
        for dt_due, sw_sl, sw_dir, p_ex in pend_sw:
            if snap.t >= dt_due and snap.slot > sw_sl:
                if snap.t - dt_due <= max_age:
                    (mat_bid if sw_dir == 'X_TO_Y' else mat_ask).append((snap.t, (p - p_ex if sw_dir == 'X_TO_Y' else p_ex - p) / p_ex * 10000.0))
            else:
                rem_sw.append((dt_due, sw_sl, sw_dir, p_ex))
        pend_sw = rem_sw; wc = snap.t - 240; mat_bid = [(mt, mb) for mt, mb in mat_bid if mt >= wc]; mat_ask = [(mt, mb) for mt, mb in mat_ask if mt >= wc]
        proxy_marks.append({'bid': {'count': len(mat_bid), 'bps': sum((mb for _, mb in mat_bid)) / len(mat_bid) if mat_bid else None}, 'ask': {'count': len(mat_ask), 'bps': sum((mb for _, mb in mat_ask)) / len(mat_ask) if mat_ask else None}})
        ct_hist.append(snap.t); cid_hist.append(snap.active_id)
        if len(ct_hist) >= 150 and snap.t - ct_hist[0] >= hor_sec + 1800 and (idx - emp_step >= 24):
            emp_step = idx; msi = bisect_left(ct_hist, snap.t - hor_sec)
            if msi >= 120:
                ep = [(pv[-1], pv) for si in range(0, msi, max(1, msi // 160)) if (pv := [cid_hist[min(len(ct_hist) - 1, bisect_left(ct_hist, ct_hist[si] + int(round(hor_sec * k / f_steps))))] - cid_hist[si] for k in range(1, f_steps + 1)])]
                if len(ep) >= 60:
                    ep.sort(key=lambda x: x[0]); cur_emp = [ep[min(len(ep) - 1, int(q * (len(ep) - 1)))][1] for q in (0.1, 0.3, 0.5, 0.7, 0.9)]
        emp_paths_list.append(cur_emp); b_id0 = bin_id(base_c, p) - 128
        p_ext, p_blk, r_bins = (np.zeros(257, dtype=np.float64), np.zeros(257, dtype=np.uint8), np.zeros((257, 5), dtype=np.uint64))
        pb_cur, blk_cur = (pool_bins_list[-1], blocked_sets[-1])
        for bid_k, bs_k in snap.bins.items():
            off_k = int(bid_k) - b_id0
            if 0 <= off_k < 257:
                if (ev_k := pb_cur.get(bid_k)) is not None:
                    p_ext[off_k] = float(ev_k)
                if bid_k in blk_cur:
                    p_blk[off_k] = 1
                sr_k, xr_k, yr_k, pr_k = (int(bs_k.liquidity_supply_raw), int(bs_k.amount_x_raw), int(bs_k.amount_y_raw), int(bs_k.price_q64_raw))
                fl = 1 | (2 if 0 <= xr_k <= U64_MAX and 0 <= yr_k <= U64_MAX and (0 < sr_k < 1 << 128) and (pr_k > 0) else 0) | (4 if bs_k.array_version in (2, 3) and (not bs_k.has_active_orders) else 0)
                r_bins[off_k] = (xr_k if 0 <= xr_k <= U64_MAX else 0, yr_k if 0 <= yr_k <= U64_MAX else 0, sr_k & U64_MAX, sr_k >> 64 & U64_MAX, fl)
        c_snap_arrays.append((int(bool(pb_cur)), b_id0, 257 if pb_cur else 0, p_ext, p_blk, r_bins))
    res = {'cSnapArrays': c_snap_arrays, 'forecastCache': _BoundedOrderedDict(2048), '_first_slot': snaps[0].slot, '_last_slot': snaps[-1].slot, 'poolBins': pool_bins_list, 'actRatios': act_ratios, 'actRaws': act_raws, 'actAllowed': act_allowed, 'blockedLists': blocked_lists, 'blockedSets': blocked_sets, 'proxyMarks': proxy_marks, 'empPaths': emp_paths_list}
    with _SEG_PRECOMP_LOCK:
        _SEG_PRECOMP_CACHE[key] = res
        _SEG_PRECOMP_CACHE.move_to_end(key)
        while len(_SEG_PRECOMP_CACHE) > _SEG_PRECOMP_MAX:
            _SEG_PRECOMP_CACHE.popitem(last=False)
    return res
def replay_segment_exact(segment: PoolSegment, cfg_overrides: dict[str, Any] | None=None, mode: str='adaptive', initial_quote_y: float=10.0, entry: str='holding', forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None=None, record_steps: bool=True) -> ReplayResult:
    snaps = [s for s in segment.snapshots if s.price_human is not None and s.price_human > 0]
    if len(snaps) < 2:
        raise ValueError('SEGMENT_TOO_SHORT')
    first = snaps[0]; p0, dx, dy = (float(first.price_human), segment.decimals_x, segment.decimals_y)
    base_cfg: dict[str, Any] = {'binStepBps': segment.bin_step, 'anchorPrice': segment.anchor_price, 'maxInventoryTokens': max(200000.0, initial_quote_y * 10.0 / p0), 'maxLossSol': max(6.0, initial_quote_y * 0.8), 'maxTurnoverSol': max(30.0, initial_quote_y * 4.0), 'minSolReserve': min(1.0, initial_quote_y * 0.1), **(cfg_overrides or {})}
    c = config(base_cfg); lut = _get_price_lut(c)
    if entry == 'holding':
        iy_raw, ix_raw = (scaled_float(initial_quote_y * 0.5, dy), scaled_float(initial_quote_y * 0.5 / p0, dx))
    elif entry == 'sol':
        iy_raw, ix_raw = (scaled_float(initial_quote_y, dy), 0)
    else:
        raise ValueError(f'UNSUPPORTED_ENTRY:{entry}')
    init_nav = raw_to_human(iy_raw, dy) + raw_to_human(ix_raw, dx) * p0; ledger = PaperLedger(dx, dy, ix_raw, iy_raw, ix_raw, iy_raw, init_nav)
    model = new_state({'entry': 'holding' if ix_raw > 0 else 'sol', 'meme': raw_to_human(ix_raw, dx), 'sol': raw_to_human(iy_raw, dy), 'initialPrice': p0, 'pool': segment.pool, 'goal': 'balanced', 'allowDispose': False}, c)
    hor_sec = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(c['binStepBps']))) ** 1.65))) if c['binStepBps'] <= 50 and int(c['forecastHorizonSeconds']) == int(DEFAULTS['forecastHorizonSeconds']) else int(c['forecastHorizonSeconds'])
    pre = _get_segment_precomp(segment, snaps, c, hor_sec, int(c['forecastSteps']))
    res_raw, cost_raw, cap_raw = (scaled_float(c['minSolReserve'], dy, ceil=True), scaled_float(c['operationCostSol'], dy, ceil=True), scaled_float(c['maxBinShare'], 9))
    action_counts: Counter[str] = Counter(); rejection_counts: Counter[str] = Counter(); regime_counts: Counter[str] = Counter()
    step_logs: list[dict[str, Any]] = []; in_range_steps = active_lp_steps = risk_breaches = 0; static_attempted = False
    pending_intent: dict[str, Any] | None = None; forecast_vs_realized: list[tuple[float, float]] = []
    open_forecast_q: list[tuple[int, float, float]] = []; min_hist_keep = max(int(c['regimeLookback']), 64); prev_snap = first
    for idx, snap in enumerate(snaps):
        p = float(snap.price_human)
        if idx > 0:
            ledger.update_on_snapshot(prev_snap.bins, snap.bins, active_id=snap.active_id)
        marks = ledger.mark_values(p)
        if ledger.is_open:
            active_lp_steps += 1
            if ledger.shares[0][0] <= snap.active_id <= ledger.shares[-1][0]:
                in_range_steps += 1
        step_cfg = c if snap.fee_bps is None and snap.protocol_share is None else {**c, 'feeBps': min(9999.0, float(snap.fee_bps)) if snap.fee_bps is not None else c['feeBps'], 'protocolShare': min(1.0, max(0.0, float(snap.protocol_share))) if snap.protocol_share is not None else c['protocolShare']}
        wx_h, wy_h = (raw_to_human(ledger.wallet_x_raw, dx), raw_to_human(ledger.wallet_y_raw, dy))
        pfx_h, pfy_h = (raw_to_human(ledger.pending_fee_x_raw, dx), raw_to_human(ledger.pending_fee_y_raw, dy))
        cfx_h, cfy_h = (raw_to_human(ledger.claimed_fee_x_raw, dx), raw_to_human(ledger.claimed_fee_y_raw, dy))
        model.update({'wallet': {'x': wx_h, 'y': wy_h}, 'pendingFees': {'x': pfx_h, 'y': pfy_h}, 'claimed': {'x': cfx_h, 'y': cfy_h}, 'feesEarned': {'x': cfx_h + pfx_h, 'y': cfy_h + pfy_h}, 'cost': raw_to_human(ledger.cost_y_raw, dy), 'rebalanceTurnover': raw_to_human(ledger.turnover_y_raw, dy), 'rebalances': ledger.rebalances, 'lastActionTime': ledger.last_action_time, 'poolBins': pre['poolBins'][idx], 'lastTime': snap.t})
        mbins = []
        for bid, _sh in ledger.shares:
            px_i, py_i = ledger.bin_principals.get(bid, (0, 0))
            bx, by = (raw_to_human(px_i, dx), raw_to_human(py_i, dy))
            mbins.append({'id': bid, 'x': bx, 'y': by, 'liquidity': bx * _fast_price(step_cfg, lut, bid) + by})
        model['bins'], model['status'] = (mbins, 'OPEN' if mbins else 'FLAT'); ed = snap.exit_depth_y if snap.exit_depth_y is not None else 0.0
        ref = {'valid': True, 'price': p, 'depth': float(ed), 'pools': [snap.pool], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'referenceDivergent': False, 'expiresAt': snap.t + step_cfg['maxReferenceAge']} if ed >= 0.0 else {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
        model['market'] = {'type': 'MARKET', 'id': f'snap:{snap.slot}', 't': snap.t, 'pool': snap.pool, 'references': [], 'paperTargetMode': True, 'targetReference': {'pool': snap.pool, 'price': p, 'depth': ed, 'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': snap.t, 'availableAt': snap.t}, 'exitDepth': snap.exit_depth_y, 'activeBinRatio': pre['actRatios'][idx], 'activeBinRaw': pre['actRaws'][idx], 'activeBinAllowed': pre['actAllowed'][idx], 'blockedBins': pre['blockedLists'][idx], 'blockedBinsSet': pre['blockedSets'][idx], 'empiricalBinPaths': pre['empPaths'][idx], 'proxyMarkout': pre['proxyMarks'][idx], 'tokenSafe': None, 'holderShare': None, 'holderOutflow': None, 'buyImbalance': snap.buy_imbalance, 'flowSol': snap.flow_y, 'flowWindowSeconds': snap.flow_window_seconds, 'ref': ref}
        if ref['valid']:
            hist = model['history']
            hist.append(model['market'])
            if len(hist) > min_hist_keep:
                cutoff_t = float(snap.t) - 1800.0
                cut_idx = 0
                max_cut = len(hist) - min_hist_keep
                while cut_idx < max_cut and (float(hist[cut_idx]['t']) if hist[cut_idx].get('t') is not None else float(snap.t)) < cutoff_t:
                    cut_idx += 1
                if cut_idx > 0:
                    model['history'] = hist[cut_idx:]
            if _is_finite_num(snap.t) and _is_finite_num(p) and p > 0:
                min_bucket = int(math.floor(float(snap.t) / 60.0))
                buckets = model.setdefault('_bleedBuckets', [])
                if not buckets or buckets[-1]['min'] != min_bucket:
                    buckets.append({'min': min_bucket, 'maxP': p})
                elif p > buckets[-1]['maxP']:
                    buckets[-1]['maxP'] = p
                while buckets and min_bucket - buckets[0]['min'] > 31:
                    buckets.pop(0)
        if open_forecast_q:
            rem_q = []
            for dt_due, pred_f, base_f in open_forecast_q:
                if snap.t >= dt_due:
                    forecast_vs_realized.append((pred_f, marks['gross_fee_y'] - base_f))
                else:
                    rem_q.append((dt_due, pred_f, base_f))
            open_forecast_q = rem_q
        g = classify(model, step_cfg); regime_counts[g['regime']] += 1; rr = risk(model, step_cfg, p)
        if rr['violations']:
            risk_breaches += 1
        if mode == 'no_lp':
            action_counts['NO_LP'] += 1
            if record_steps:
                step_logs.append({'t': snap.t, 'slot': snap.slot, 'price': p, 'regime': g['regime'], 'action': 'NO_LP', **marks})
            prev_snap = snap; continue
        avail_wx = ledger.wallet_x_raw + (ledger.principal_x_raw + ledger.pending_fee_x_raw if ledger.is_open else 0)
        avail_wy = ledger.wallet_y_raw + (ledger.principal_y_raw + ledger.pending_fee_y_raw if ledger.is_open else 0)
        sbins, aid = (snap.bins, snap.active_id); bin_check_memo: dict[tuple[int, float, float], tuple[str | None, int, int]] = {}
        active_bin_obj = sbins.get(aid)
        active_pq = active_bin_obj.price_q64_raw if active_bin_obj is not None and active_bin_obj.price_q64_raw > 0 else max(1, int(round(p * (10.0 ** (dy - dx)) * (1 << 64))))
        def _fast_check_alloc(row: dict[str, Any]) -> str | None:
            alloc = row.get('allocation') or []
            if not alloc:
                return 'EMPTY_DEPLOYMENT'
            if len(alloc) > 256:
                return 'PAPER_SHARE_DUST_OR_RANGE'
            tot_x = tot_y = 0; prev_id = -2147483649
            for item in alloc:
                bid = int(item['id'])
                if bid <= prev_id:
                    try:
                        map_human_bins_to_shares(sbins, aid, alloc, dx, dy, avail_wx, avail_wy, step_cfg['minSolReserve'], step_cfg['operationCostSol'], step_cfg['maxBinShare'])
                        return None
                    except LedgerError as exc:
                        return str(exc)
                prev_id = bid; mkey = (bid, float(item['x']), float(item['y'])); hit = bin_check_memo.get(mkey)
                if hit is None:
                    bs = sbins.get(bid)
                    if bs is None:
                        hit = ('BIN_NOT_OBSERVED_OR_DUPLICATE', 0, 0)
                    else:
                        try:
                            dx_r, dy_r = (scaled_float(mkey[1], dx), scaled_float(mkey[2], dy))
                        except LedgerError as exc:
                            hit = (str(exc), 0, 0)
                        else:
                            x_r, y_r, s_r, p_r = (bs.amount_x_raw, bs.amount_y_raw, bs.liquidity_supply_raw, bs.price_q64_raw)
                            if dx_r <= 0 and dy_r <= 0:
                                hit = ('PAPER_SHARE_DUST_OR_RANGE', 0, 0)
                            elif not (0 <= x_r <= U64_MAX and 0 <= y_r <= U64_MAX and (0 <= dx_r <= U64_MAX) and (0 <= dy_r <= U64_MAX) and (s_r > 0) and (p_r > 0)):
                                hit = ('PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT', 0, 0)
                            elif bs.array_version not in (2, 3) or bs.has_active_orders:
                                hit = ('PAPER_SHARE_ORDER_STATE', 0, 0)
                            elif bid < aid and (x_r > 0 or dx_r > 0) or (bid > aid and (y_r > 0 or dy_r > 0)):
                                hit = ('PAPER_SHARE_WRONG_SIDE', 0, 0)
                            elif x_r + y_r <= 0 or (x_r == 0 and dx_r != 0) or (y_r == 0 and dy_r != 0):
                                hit = ('PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 0, 0)
                            elif x_r == 0 or y_r == 0:
                                if dx_r * y_r != dy_r * x_r:
                                    hit = ('PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 0, 0)
                                else:
                                    sh = s_r * dx_r // x_r if x_r > 0 else s_r * dy_r // y_r
                                    hit = _finish_bin_check(sh, s_r, x_r, y_r, dx_r, dy_r, cap_raw)
                            elif dx_r <= 0 or dy_r <= 0 or abs(dx_r * y_r - dy_r * x_r) > max(x_r, y_r):
                                hit = ('PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 0, 0)
                            else:
                                hit = _finish_bin_check(min(s_r * dx_r // x_r, s_r * dy_r // y_r), s_r, x_r, y_r, dx_r, dy_r, cap_raw)
                    bin_check_memo[mkey] = hit
                if hit[0] is not None:
                    return hit[0]
                tot_x += hit[1]; tot_y += hit[2]
            return 'EXACT_BUDGET_EXCEEDED' if tot_x > avail_wx or tot_y + res_raw + cost_raw > avail_wy else None
        chosen_action: dict[str, Any] = {'type': 'HOLD' if ledger.is_open else 'NO_LP'}; chosen_reason = 'DEFAULT'
        if mode in ('spot', 'curve', 'bid_ask'):
            if not static_attempted and (not ledger.is_open) and market_admission(g):
                static_attempted = True
                cand = {'type': 'OPEN', 'label': f'static_{mode}', 'spec': {'shape': mode, 'width': 4, 'bidFraction': 0.5, 'askFraction': 0.7, 'active': 0.0, 'alphaBid': 0.5, 'alphaAsk': 0.5, 'skewBid': 0.0, 'skewAsk': 0.0}}
                ev = evaluate(model, step_cfg, cand, forecast(model, step_cfg, pre_regime=g) if forecast_fn is None else forecast_fn(model, step_cfg), precomputed_regime=g)
                if ev.get('feasible'):
                    if (err := _fast_check_alloc(ev)) is None:
                        try:
                            ledger.apply_action('OPEN', sbins, aid, active_pq, snap.t, step_cfg['operationCostSol'], step_cfg['minSolReserve'], step_cfg['maxBinShare'], step_cfg['maxRebalances'], step_cfg['maxTurnoverSol'], planned_bins=ev['allocation'])
                            chosen_action, chosen_reason = (cand, 'FIXED_BENCHMARK_OPEN')
                        except LedgerError as exc:
                            rejection_counts[str(exc)] += 1; chosen_reason = str(exc)
                    else:
                        rejection_counts[err] += 1; chosen_reason = err
                else:
                    chosen_reason = str(ev.get('reason', 'STATIC_BLOCKED')); rejection_counts[chosen_reason] += 1
        elif (g['regime'] == 'STRESS' or 'HOLDER_CONCENTRATION' in g['flags'] or rr['violations']) and ledger.is_open:
            pending_intent = None
            try:
                ledger.apply_action('REMOVE_AND_HOLD', sbins, aid, active_pq, snap.t, step_cfg['operationCostSol'], step_cfg['minSolReserve'], step_cfg['maxBinShare'], step_cfg['maxRebalances'], step_cfg['maxTurnoverSol'])
                chosen_action, chosen_reason = ({'type': 'REMOVE_AND_HOLD'}, 'HARD_RISK_OVERRIDE')
            except LedgerError as exc:
                rejection_counts[str(exc)] += 1
        else:
            csa = pre['cSnapArrays'][idx]
            c_ctx = {'hasPb': csa[0], 'baseId': csa[1], 'poolLen': csa[2], 'poolExt': csa[3], 'poolBlocked': csa[4], 'rawBins': csa[5], 'aid': aid, 'dx': dx, 'dy': dy, 'allocParams': np.array([avail_wx & U64_MAX, avail_wx >> 64 & U64_MAX, avail_wy & U64_MAX, avail_wy >> 64 & U64_MAX, res_raw, cost_raw, cap_raw], dtype=np.uint64)}
            dec = decide(model, step_cfg, mode='adaptive', allow_acquire_sol=False, forecast_fn=forecast_fn, allocation_filter=_fast_check_alloc, skip_reposition_on_cooldown=True, precomputed_regime=g, precomputed_risk=rr, _c_alloc_ctx=c_ctx, _compact_candidates=True, _forecast_cache=(pre['forecastCache'], idx))
            chosen_reason = str(dec.get('reason', ''))
            for cand in dec.get('candidates', ()):
                if not cand.get('feasible') and cand.get('reason'):
                    rejection_counts[str(cand['reason'])] += 1
            act = dec['action']; atype = act['type']
            if atype in ('OPEN', 'REPOSITION', 'REDUCE', 'REMOVE_AND_HOLD'):
                delay = step_cfg['executionDelaySeconds']
                if delay <= 0 or (pending_intent is not None and pending_intent['type'] == atype and (snap.slot > pending_intent['slot']) and (snap.t >= pending_intent['t'] + delay)):
                    pending_intent = None; sel = dec.get('selected') or {}
                    try:
                        ledger.apply_action(atype, sbins, aid, active_pq, snap.t, step_cfg['operationCostSol'], step_cfg['minSolReserve'], step_cfg['maxBinShare'], step_cfg['maxRebalances'], step_cfg['maxTurnoverSol'], planned_bins=sel.get('allocation'), reduce_fraction=float(act.get('fraction', 0.5)))
                        chosen_action = act
                        if (pred_f := sel.get('expectedFee')) is not None and atype in ('OPEN', 'REPOSITION'):
                            open_forecast_q.append((snap.t + int(dec.get('effectiveHorizonSeconds') or step_cfg['forecastHorizonSeconds']), float(pred_f), marks['gross_fee_y']))
                    except LedgerError as exc:
                        chosen_reason = str(exc); rejection_counts[chosen_reason] += 1
                else:
                    if pending_intent is None or pending_intent['type'] != atype or snap.t - pending_intent['t'] > 600:
                        pending_intent = {'type': atype, 'slot': snap.slot, 't': snap.t}
                    chosen_action, chosen_reason = ({'type': 'HOLD' if ledger.is_open else 'NO_LP'}, 'PAPER_ADAPTIVE_INTENT_PENDING')
            else:
                pending_intent, chosen_action = (None, act)
        action_counts[chosen_action['type']] += 1
        if record_steps:
            step_logs.append({'t': snap.t, 'slot': snap.slot, 'activeId': aid, 'price': p, 'regime': g['regime'], 'action': chosen_action['type'], 'reason': chosen_reason, **marks})
        prev_snap = snap
    fm, ns = (ledger.mark_values(float(snaps[-1].price_human)), len(snaps)); na_pct = fm['alpha_y'] / init_nav * 100.0 if init_nav > 1e-12 else 0.0
    np_pct = fm['pnl_y'] / init_nav * 100.0 if init_nav > 1e-12 else 0.0; dd_pct = ledger.max_drawdown_pct * 100.0
    return ReplayResult(mode=mode, config=c, initial_nav_y=init_nav, final_nav_y=fm['nav_y'], final_hodl_y=fm['hodl_y'], net_alpha_y=fm['alpha_y'], net_alpha_pct=na_pct, net_pnl_y=fm['pnl_y'], net_pnl_pct=np_pct, gross_fee_y=fm['gross_fee_y'], cost_y=fm['cost_y'], il_inventory_y=fm['il_inventory_y'], max_drawdown_pct=dd_pct, max_drawdown_y=ledger.max_drawdown_y, rebalances=ledger.rebalances, entries=ledger.entries, time_in_range_pct=in_range_steps / ns * 100.0 if ns else 0.0, active_lp_pct=active_lp_steps / ns * 100.0 if ns else 0.0, risk_breaches=risk_breaches, score=na_pct - 0.5 * dd_pct - 0.5 * risk_breaches, action_counts=dict(action_counts), rejection_counts=dict(rejection_counts), regime_counts=dict(regime_counts), step_logs=step_logs, forecast_vs_realized_fees=forecast_vs_realized, warnings=ledger.warnings)
def _finish_bin_check(sh: int, s_r: int, x_r: int, y_r: int, dx_r: int, dy_r: int, cap_raw: int) -> tuple[str | None, int, int]:
    if sh <= 0 or sh * 10 > s_r or s_r + sh >= 1 << 128:
        return ('PAPER_SHARE_LIMIT_OR_DUST', 0, 0)
    if cap_raw <= 0 or sh * CAP_SCALE > cap_raw * (s_r + sh):
        return ('PAPER_SHARE_CONFIGURED_LIMIT', 0, 0)
    if sh * (x_r + dx_r) // (s_r + sh) > dx_r or sh * (y_r + dy_r) // (s_r + sh) > dy_r:
        return ('PAPER_SHARE_PRINCIPAL_DOMAIN', 0, 0)
    return (None, dx_r, dy_r)
