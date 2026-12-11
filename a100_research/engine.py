from __future__ import annotations

from bisect import bisect_left
from collections import Counter
import copy
from dataclasses import field, make_dataclass
import math
import os
from typing import Any, Callable
import numpy as np

from . import _c_kernel
from .ledger import LedgerError, PaperLedger, map_human_bins_to_shares, raw_to_human, scaled_float
from .schemas import is_finite_num, strict_int
from .warehouse import PoolSegment, ensure_segment_c_data

EPS, _LUT_HALF = 1e-09, 16384
DEFAULTS: dict[str, Any] = {
    'binStepBps': 100, 'anchorPrice': 0.0001, 'maxInventoryRatio': 0.65, 'maxInventoryTokens': 200000, 'minSolReserve': 1, 'maxLossSol': 6,
    'stressDrop': 0.6, 'maxBinShare': 0.1, 'lambda': 0.5, 'kappaSol': 0.2, 'targetRatio': 0.45, 'beta': 0.95, 'minImprovementSol': 0.005,
    'uncertaintySol': 0.005, 'operationCostSol': 0.002, 'cooldownSeconds': 120, 'executionDelaySeconds': 10, 'maxRebalances': 8, 'maxTurnoverSol': 30,
    'maxReferenceAge': 120, 'maxReferenceDivergence': 0.05, 'minDepthSol': 2, 'maxHolderShare': 0.55, 'minFlowSol': 1, 'markoutSeconds': 30,
    'regimeLookback': 12, 'regimeMinObservations': 3, 'trendEfficiencyThreshold': 0.65, 'trendLogReturnThreshold': 0.025,
    'stressLogReturnThreshold': 0.2, 'holderOutflowThreshold': 0.1, 'toxicMarkoutBps': 100, 'toxicMarkoutMinSamples': 3, 'forecastSteps': 8,
    'forecastHorizonSeconds': 480, 'feeBps': 30, 'protocolShare': 0.05, 'slippageBps': 50, 'referencePrice': 0.0001,
}
TUNING_KEYS = ('lambda', 'kappaSol', 'targetRatio', 'minImprovementSol', 'uncertaintySol', 'cooldownSeconds')
REGIME_TUNING_KEYS = ('regimeLookback', 'trendEfficiencyThreshold', 'trendLogReturnThreshold', 'stressLogReturnThreshold', 'forecastHorizonSeconds')
ALL_TUNABLE_KEYS = TUNING_KEYS + REGIME_TUNING_KEYS
_UNIT_KEYS = ('maxInventoryRatio', 'stressDrop', 'maxBinShare', 'targetRatio', 'beta', 'maxReferenceDivergence', 'maxHolderShare', 'protocolShare', 'trendEfficiencyThreshold', 'holderOutflowThreshold')
_LUT_CACHE: dict[tuple[float, float], np.ndarray] = {}
_WEIGHTS_CACHE: dict[tuple[int, str, float, float], tuple[float, ...]] = {}
_MODE_CODES = {'adaptive': 0, 'no_lp': 1, 'spot': 2, 'curve': 3, 'bid_ask': 4}
_ACT_NAMES = ('NO_LP', 'HOLD', 'REDUCE', 'REMOVE_AND_HOLD', 'OPEN', 'REPOSITION')
_REG_NAMES = ('HEALTHY_RANGE', 'UPTREND', 'DOWNTREND', 'STRESS', 'DEAD_RANGE', 'DISTRIBUTION_RANGE', 'UNKNOWN')
_js_round = lambda x: int(math.floor(x + 0.5))
_clip = lambda x, lo, hi: hi if x > hi else (lo if x < lo else x)

def _finite(v: Any, name: str, lo: float = 0.0, hi: float = float('inf')) -> float:
    if not is_finite_num(v) or v < lo or v > hi:
        raise ValueError(f'{name} invalid')
    return float(v)

def _get_price_lut(c: dict[str, Any]) -> np.ndarray:
    key = (float(c['anchorPrice']), float(c['binStepBps']))
    if (lut := _LUT_CACHE.get(key)) is None:
        if len(_LUT_CACHE) >= 32:
            _LUT_CACHE.clear()
        with np.errstate(over='ignore', under='ignore'):
            lut = _LUT_CACHE[key] = np.ascontiguousarray(key[0] * (1.0 + key[1] / 10000.0) ** np.arange(-_LUT_HALF, _LUT_HALF + 1, dtype=np.float64), dtype=np.float64)
    return lut

_fast_price = lambda c, lut, bid: p if -_LUT_HALF <= bid <= _LUT_HALF and (p := float(lut[bid + _LUT_HALF])) > 0.0 and math.isfinite(p) else price(c, bid)

def config(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    ov = overrides or {}
    if bad := next((k for k in ov if k not in DEFAULTS), None):
        raise ValueError(f'Unknown parameter {bad}')
    c = {**DEFAULTS, **ov}
    for k, v in c.items():
        _finite(v, k, 0.0, 1.0 if k in _UNIT_KEYS else float('inf'))
    for k in ('regimeLookback', 'regimeMinObservations', 'toxicMarkoutMinSamples', 'forecastSteps', 'maxRebalances'):
        strict_int(c[k], k)
    if not (3 <= c['regimeLookback'] <= 1000 and 3 <= c['regimeMinObservations'] <= c['regimeLookback'] and c['toxicMarkoutMinSamples'] >= 1 and c['beta'] < 1 and c['maxBinShare'] > 0 and c['binStepBps'] > 0 and c['anchorPrice'] > 0 and c['referencePrice'] > 0 and c['feeBps'] < 10000 and c['slippageBps'] < 10000 and 2 <= c['forecastSteps'] <= 100 and c['forecastHorizonSeconds'] > 0):
        raise ValueError('invalid config domain')
    return c

def price(c: dict[str, Any], bid: int) -> float:
    if abs(bid := strict_int(bid, 'bin id')) > _LUT_HALF or not math.isfinite(p := float(_get_price_lut(c)[bid + _LUT_HALF])) or p <= 0.0:
        raise ValueError('bin price invalid')
    return p

def bin_id(c: dict[str, Any], p: float) -> int:
    _finite(p, 'price', 1e-300)
    return _js_round(math.log(p / c['anchorPrice']) / math.log(1.0 + c['binStepBps'] / 10000.0))

def cvar(losses: list[float], beta: float, weights_list: list[float] | None = None) -> float:
    _finite(beta, 'beta', 0.0, 1.0)
    if not losses or beta >= 1.0 or any(not is_finite_num(v) or v < 0 for v in losses):
        raise ValueError('invalid loss sample')
    w = list(weights_list) if weights_list is not None else [1.0 / len(losses)] * len(losses)
    if len(w) != len(losses) or any(not is_finite_num(v) or v < 0 for v in w) or (ws := sum(w)) <= EPS:
        raise ValueError('invalid cvar weights')
    tail, acc = 1.0 - beta, 0.0
    rem = tail
    for lv, wv in sorted(((lv, wi / ws) for lv, wi in zip(losses, w)), key=lambda x: x[0], reverse=True):
        if rem <= EPS:
            break
        acc, rem = acc + lv * (t := min(wv, rem)), rem - t
    return acc / tail

balances = lambda s: {'x': s['wallet']['x'] + s['pendingFees']['x'] + sum(b['x'] for b in s['bins']), 'y': s['wallet']['y'] + s['pendingFees']['y'] + sum(b['y'] for b in s['bins'])}
nav = lambda s, p: (b := balances(s))['x'] * p + b['y']

def markout_summary(s: dict[str, Any]) -> dict[str, Any]:
    out = {sd: {'count': len(ms), 'bps': 10000.0 * net / nt if nt > EPS else None, 'net': net}
           for sd in ('bid', 'ask') for ms in ([m for m in s['marks'] if m['side'] == sd],)
           for nt, net in ((sum(m['notional'] for m in ms), sum(m['net'] for m in ms)),)}
    elig = sum(1 for f in s['fills'] if f['kind'] == 'LP')
    return {**out, 'eligible': elig, 'coverage': (out['bid']['count'] + out['ask']['count']) / elig if elig else None}

def new_state(request: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(request, dict) or 'entry' not in request:
        raise ValueError('invalid state request')
    x, y, p = _finite(request.get('meme'), 'meme'), _finite(request.get('sol'), 'sol'), _finite(request.get('initialPrice'), 'initialPrice', 1e-300)
    bins, seen = [], set()
    for b in request.get('positionBins') or []:
        if not isinstance(b, dict) or (bid := strict_int(b.get('id'), 'bin id')) in seen:
            raise ValueError('invalid position bin')
        seen.add(bid)
        bx, by = _finite(b.get('x'), 'bin x'), _finite(b.get('y'), 'bin y')
        if (liq := bx * price(c, bid) + by) <= EPS:
            raise ValueError('position bin must have positive liquidity')
        bins.append({'id': bid, 'x': bx, 'y': by, 'liquidity': liq})
    s: dict[str, Any] = {
        'wallet': {'x': x, 'y': y}, 'bins': bins, 'pendingFees': {'x': _finite(request.get('pendingFeeX', 0.0), 'pendingFeeX'), 'y': _finite(request.get('pendingFeeY', 0.0), 'pendingFeeY')},
        'feesEarned': {'x': 0.0, 'y': 0.0}, 'rewardsEarned': {'x': 0.0, 'y': 0.0}, 'poolBins': {}, 'claimed': {'x': 0.0, 'y': 0.0},
        'fills': [], 'marks': [], 'market': None, 'history': [], 'baseline': {'x': 0.0, 'y': 0.0}, 'initialNav': 0.0, 'externalFlows': 0.0,
        'cost': 0.0, 'turnover': 0.0, 'rebalances': 0, 'receipts': [], 'pending': None, 'lastActionTime': -1e12, 'curve': [], 'seen': set(),
        'lastTime': -1, 'quality': [], 'status': 'OPEN' if bins else 'FLAT', 'decisions': [], 'allowDispose': request.get('allowDispose') is True,
        'pool': request.get('pool'), 'goal': request.get('goal', 'balanced'), 'riskLog': [], 'rebalanceTurnover': 0.0}
    s['baseline'], s['initialNav'] = balances(s), nav(s, p)
    return s

def mature(s: dict[str, Any], c: dict[str, Any], m: dict[str, Any]) -> None:
    if not m['ref']['valid']:
        return
    mk_s, max_a, mt, mp = c['markoutSeconds'], c['maxReferenceAge'], m['t'], m['ref']['price']
    for f in s['fills']:
        if f['kind'] != 'LP' or f.get('marked') or f['reference'] is None:
            continue
        if mt < f['t'] + mk_s:
            break
        f['marked'] = True
        if mt - f['t'] - mk_s <= max_a:
            s['marks'].append({'t': mt, 'fillId': f['id'], 'side': 'bid' if f['q'] > 0 else 'ask', 'notional': abs(f['q']) * f['price'], 'net': f['q'] * (mp - f['price']) + f['feeX'] * mp + f['feeY']})

_valid_tref = lambda e, et, ma, md: r if isinstance(r := e.get('targetReference'), dict) and r.get('pool') == e.get('pool') and r.get('basis') == 'TARGET_BIN_SNAPSHOT' and is_finite_num(r.get('price')) and r['price'] > 0 and is_finite_num(r.get('depth')) and r['depth'] >= md and is_finite_num(r.get('observedAt')) and is_finite_num(r.get('availableAt')) and et - ma <= r['observedAt'] <= r['availableAt'] <= et else None

def reference(e: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    if not isinstance((refs := e.get('references')), list):
        return {'valid': False, 'reason': 'MISSING_REFERENCES'}
    et, ma, md = e['t'], c['maxReferenceAge'], c['minDepthSol']
    rs = [r for r in refs if isinstance(r, dict) and r.get('pool') != e.get('pool') and isinstance(r.get('pool'), str) and is_finite_num(r.get('price')) and r['price'] > 0 and is_finite_num(r.get('depth')) and r['depth'] >= md and is_finite_num(r.get('availableAt')) and et - ma <= r['availableAt'] <= et and is_finite_num((obs := r.get('observedAt', r.get('availableAt')))) and et - ma <= obs <= r['availableAt']]
    uniq = list({r['pool']: r for r in sorted(rs, key=lambda x: x['availableAt'])}.values())
    if e.get('paperTargetMode') is True:
        if (r := _valid_tref(e, et, ma, 0.0)) is None:
            return {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
        bt = {'valid': True, 'price': float(r['price']), 'depth': float(r['depth']), 'pools': [e['pool']], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'referenceDivergent': False, 'expiresAt': r['observedAt'] + ma}
        if uniq and math.isfinite((id_ := sum(float(u['depth']) for u in uniq))) and id_ > 0 and math.isfinite((ip := sum(float(u['price']) * (float(u['depth']) / id_) for u in uniq))) and ip > 0:
            ps_i, td, mdiv = [float(u['price']) for u in uniq], abs(float(r['price']) - ip) / ip, c['maxReferenceDivergence']
            if (max(ps_i) - min(ps_i)) / ip <= mdiv and td <= mdiv:
                return {**bt, 'referencePrice': ip, 'referenceDepth': id_, 'pools': [e['pool'], *(u['pool'] for u in uniq)], 'basis': 'TARGET_CORROBORATED_MULTI' if len(uniq) > 1 else 'TARGET_CORROBORATED_SINGLE', 'confidence': 'HIGHER' if len(uniq) > 1 else 'MEDIUM', 'divergence': td, 'expiresAt': min([r['observedAt'] + ma, *(u.get('observedAt', u['availableAt']) + ma for u in uniq)])}
            return {**bt, 'referencePrice': ip, 'divergence': td, 'referenceDivergent': True}
        return bt
    if not uniq:
        return {'valid': True, 'price': float(r['price']), 'depth': float(r['depth']), 'pools': [e['pool']], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'expiresAt': r['observedAt'] + ma} if (r := _valid_tref(e, et, ma, md)) else {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
    ps, depth = [float(r['price']) for r in uniq], sum(float(r['depth']) for r in uniq)
    if not math.isfinite(depth) or depth <= 0 or not math.isfinite((p := sum(float(r['price']) * (float(r['depth']) / depth) for r in uniq))) or p <= 0:
        return {'valid': False, 'reason': 'REFERENCE_NUMERIC_DOMAIN'}
    if (div := (max(ps) - min(ps)) / p) > c['maxReferenceDivergence']:
        return {'valid': False, 'reason': 'REFERENCE_DIVERGENCE'}
    return {'valid': True, 'price': p, 'depth': depth, 'pools': [r['pool'] for r in uniq], 'basis': 'MULTI_POOL' if len(uniq) > 1 else 'SINGLE_POOL', 'confidence': 'HIGHER' if len(uniq) > 1 else 'MEDIUM', 'divergence': div if len(uniq) > 1 else None, 'expiresAt': min(r.get('observedAt', r['availableAt']) + ma for r in uniq)}

fresh = lambda s, c, t=None: bool((m := s.get('market')) and m.get('ref', {}).get('valid') and m['t'] <= (tv := s['lastTime'] if t is None else t) <= m['ref']['expiresAt'] and tv - m['t'] <= c['maxReferenceAge'])

def classify(s: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    if not (m := s.get('market')) or not fresh(s, c):
        return {'regime': 'UNKNOWN', 'flags': ['REFERENCE_UNAVAILABLE'], 'features': {}}
    flags, paper = [], m.get('paperTargetMode') is True
    ts, hs, ed, fs, ho, bi = (m.get(k) for k in ('tokenSafe', 'holderShare', 'exitDepth', 'flowSol', 'holderOutflow', 'buyImbalance'))
    if ts is False or (not paper and ts is not True):
        flags.append('TOKEN_RISK')
    elif ts is not True:
        flags.append('TOKEN_SAFETY_UNKNOWN')
    flags.extend(fl for cond, fl in ((not is_finite_num(hs), 'HOLDER_UNKNOWN'), (is_finite_num(hs) and hs > c['maxHolderShare'], 'HOLDER_CONCENTRATION'),
                                     (not is_finite_num(ed) or ed < c['minDepthSol'], 'EXIT_DEPTH_LOW'),
                                     ((is_finite_num(fs) and fs < c['minFlowSol']) or (not paper and not is_finite_num(fs)), 'FLOW_LOW'),
                                     (not is_finite_num(ho) or not is_finite_num(bi), 'FLOW_UNKNOWN')) if cond)
    full_h = s['history']
    hist = full_h[-c['regimeLookback']:]
    ps = [x['ref']['price'] for x in hist]
    nr = len(ps) - 1
    rets = [math.log(ps[i + 1] / ps[i]) for i in range(nr)] if nr > 0 else []
    dts = [float(t1 - t0) if is_finite_num((t0 := hist[i].get('t'))) and is_finite_num((t1 := hist[i + 1].get('t'))) and t1 > t0 else 60.0 for i in range(nr)]
    tspan, trend, rvol = sum(dts), sum(rets), math.sqrt(sum(r * r for r in rets)) if rets else 0.0
    vol, path = rvol * (_clip(math.sqrt(nr * 60.0 / tspan), 0.25, 2.5) if tspan > 0 else 1.0), sum(abs(r) for r in rets)
    eff, st_th = abs(trend) / path if path > EPS else 0.0, c['stressLogReturnThreshold']
    step_st = any(r < -st_th * math.sqrt(max(1.0, dts[i]) / 60.0) for i, r in enumerate(rets))
    cum_st = bleed_st = False
    if len(hist) >= 2 and is_finite_num(hist[-1].get('t')):
        te, acc = hist[-1]['t'], 0.0
        for i in range(nr - 1, -1, -1):
            if is_finite_num(hist[i].get('t')) and te - hist[i]['t'] > 180:
                break
            if (acc := acc + rets[i]) < -1.5 * st_th:
                cum_st = True
                break
    if paper and len(full_h) >= 4 and is_finite_num(tn := full_h[-1].get('t')) and is_finite_num(pn := (full_h[-1].get('ref') or {}).get('price')) and pn > 0:
        pk = max((float(ph) for h in full_h if (not is_finite_num(h.get('t')) or tn - h['t'] <= 1800) and is_finite_num((ph := (h.get('ref') or {}).get('price')))), default=float(pn))
        if pk > pn and math.log(pn / pk) < -_clip(max(2.6 * c['trendLogReturnThreshold'], 8.0 * (c['binStepBps'] / 10000.0)), 0.065, 0.14):
            bleed_st = True
            flags.append('SLOW_BLEED_STRESS')
    mat, proxy = markout_summary(s), m.get('proxyMarkout') or s.get('proxyMarkout') or {}
    for sd, fl in (('bid', 'TOXIC_BID'), ('ask', 'TOXIC_ASK')):
        cnt, bps = (mat[sd]['count'], mat[sd]['bps']) if mat[sd]['count'] > 0 else (proxy.get(sd, {}).get('count', 0), proxy.get(sd, {}).get('bps'))
        if cnt >= c['toxicMarkoutMinSamples'] and is_finite_num(bps) and bps < -c['toxicMarkoutBps']:
            flags.append(fl)
    pr = s.get('lastRegime')
    regime = ('STRESS' if 'TOKEN_RISK' in flags or 'EXIT_DEPTH_LOW' in flags or step_st or cum_st or bleed_st else
              'UNKNOWN' if not paper and ('HOLDER_UNKNOWN' in flags or 'FLOW_UNKNOWN' in flags or len(ps) < c['regimeMinObservations']) else
              'DISTRIBUTION_RANGE' if is_finite_num(ho) and is_finite_num(bi) and ho > c['holderOutflowThreshold'] and bi < 0 else
              'DEAD_RANGE' if 'FLOW_LOW' in flags else
              'UPTREND' if eff > c['trendEfficiencyThreshold'] * (0.8 if pr == 'UPTREND' else 1.0) and trend > c['trendLogReturnThreshold'] else
              'DOWNTREND' if eff > c['trendEfficiencyThreshold'] * (0.8 if pr == 'DOWNTREND' else 1.0) and trend < -c['trendLogReturnThreshold'] else 'HEALTHY_RANGE')
    if paper and len(ps) < c['regimeMinObservations']:
        flags.append('REGIME_WARMUP_PROVISIONAL')
    return {'regime': regime, 'flags': flags, 'calibration': 'UNCALIBRATED_RULES', 'features': {'trend': trend, 'volatility': vol, 'rawVolatility': rvol, 'efficiency': eff, 'buyImbalance': bi, 'holderOutflow': ho, 'markout': mat, 'spanSeconds': tspan}}

def reference_uncertainty(s: dict[str, Any], c: dict[str, Any]) -> float:
    m, ref = s.get('market') or {}, (s.get('market') or {}).get('ref') or {}
    miss = m.get('paperTargetMode') is True and (not is_finite_num(m.get('holderShare')) or not is_finite_num(m.get('holderOutflow')) or not is_finite_num(m.get('flowSol')) or m.get('tokenSafe') is None or len(s.get('history', [])) < c['regimeMinObservations'])
    return c['uncertaintySol'] * min(2.0, (1.5 if ref.get('confidence') == 'LOW' else 1.25 if ref.get('confidence') == 'MEDIUM' else 1.0) + (0.35 if miss else 0.0) + (0.5 if ref.get('referenceDivergent') is True else 0.0))

market_admission = lambda g: g['regime'] in ('HEALTHY_RANGE', 'UPTREND', 'DOWNTREND') and 'HOLDER_CONCENTRATION' not in g['flags']

def risk(s: dict[str, Any], c: dict[str, Any], p: float) -> dict[str, Any]:
    wx, wy, lut, sp = s['wallet']['x'] + s['pendingFees']['x'], s['wallet']['y'] + s['pendingFees']['y'], _get_price_lut(c), p * (1.0 - c['stressDrop'])
    bx = by = ax = ssub = 0.0
    for i in s['bins']:
        bx, by = bx + i['x'], by + (iy := i['y'])
        if iy > 0.0:
            bp = _fast_price(c, lut, i['id'])
            ax, ssub = ax + iy / bp, ssub + (iy * (1.0 - sp / bp) if sp < bp else 0.0)
    tx, ty = wx + bx, wy + by
    v, px_, py_, sval = tx * p + ty, tx + ax, ty - by, tx * sp + ty - ssub
    loss, wr = max(0.0, v - sval, s['initialNav'] + s['externalFlows'] - sval), px_ * p / (px_ * p + py_) if px_ * p + py_ > EPS else 0.0
    mkt = s.get('market') or {}
    d = mkt.get('exitDepth')
    ex = ({'status': 'PROXY_ONLY', 'capacitySol': d, 'currentInventoryMeme': tx, 'prospectiveInventoryMeme': px_, 'currentNotionalSol': tx * p, 'prospectiveNotionalSol': px_ * p, 'currentHeadroomSol': d - tx * p, 'prospectiveHeadroomSol': d - px_ * p}
          if is_finite_num(p) and p > 0 and is_finite_num(d) and d >= 0 and tx >= 0 and ty >= 0 and px_ >= 0 and math.isfinite(tx * p) and math.isfinite(px_ * p)
          else {'status': 'UNAVAILABLE', 'capacitySol': None, 'currentHeadroomSol': None, 'prospectiveHeadroomSol': None})
    viol = [n for cond, n in (((mkt.get('ref') or {}).get('valid') and (ex['status'] != 'PROXY_ONLY' or ex['prospectiveHeadroomSol'] < -EPS), 'EXIT_CAPACITY'), (s['wallet']['y'] < c['minSolReserve'] - EPS, 'SOL_RESERVE'), (px_ > c['maxInventoryTokens'] + EPS, 'INVENTORY_QUANTITY'), (wr > c['maxInventoryRatio'] + EPS, 'INVENTORY_RATIO'), (loss > c['maxLossSol'] + EPS, 'STRESS_LOSS')) if cond]
    return {'bid': by, 'postX': px_, 'postY': py_, 'worstRatio': wr, 'stressLoss': loss, 'stressedValue': sval, 'exitExposure': ex, 'violations': viol}

def bid_cap(s: dict[str, Any], c: dict[str, Any], p: float, unit_bins: list[dict[str, Any]] | None = None) -> float:
    r, lut = risk(s, c, p), _get_price_lut(c)
    if r['violations'] or not nav(s, p) > EPS:
        return 0.0
    sp, qty, st = p * (1.0 - c['stressDrop']), 0.0, 0.0
    for u in unit_bins if unit_bins is not None else [{'id': None, 'y': 1.0}]:
        if (uy := u['y']) > 0.0:
            up = p if u['id'] is None else _fast_price(c, lut, u['id'])
            qty, st = qty + uy / up, st + (uy * (1.0 - sp / up) if sp < up else 0.0)
    if qty <= 0.0:
        return max(0.0, s['wallet']['y'] - c['minSolReserve'])
    cap = min(s['wallet']['y'] - c['minSolReserve'], (c['maxInventoryTokens'] - r['postX']) / qty,
              (c['maxInventoryRatio'] * (r['postX'] * p + r['postY']) - r['postX'] * p) / ((1.0 - c['maxInventoryRatio']) * qty * p + c['maxInventoryRatio']))
    if r['exitExposure']['status'] == 'PROXY_ONLY':
        cap = min(cap, r['exitExposure']['prospectiveHeadroomSol'] / (qty * p))
    elif (s.get('market') or {}).get('ref', {}).get('valid'):
        return 0.0
    return max(0.0, min(cap, (c['maxLossSol'] - r['stressLoss']) / st) if st > 0.0 else cap)

def weights(n: int, shape: str, alpha: float, skew: float = 0.0) -> list[float]:
    if strict_int(n, 'weights n') <= 0 or shape not in ('spot', 'curve', 'bid_ask', 'hybrid'):
        raise ValueError('invalid weights params')
    key = (n, shape, (av := _finite(alpha, 'hybrid alpha', 0.0, 1.0)), float(skew))
    if (cached := _WEIGHTS_CACHE.get(key)) is not None:
        return list(cached)
    edge = [0.1 + ((i + 1) / n) ** 2 for i in range(n)]
    es = sum(edge)
    raw = [(1.0 / n if shape == 'spot' else math.exp(-3.0 * ((i + 1) / n) ** 2) if shape == 'curve' else edge[i] / es if shape == 'bid_ask' else av / n + (1.0 - av) * edge[i] / es) * math.exp(skew * (i + 1) / n) for i in range(n)]
    res = tuple(x / sum(raw) for x in raw)
    if len(_WEIGHTS_CACHE) >= 2048:
        _WEIGHTS_CACHE.clear()
    _WEIGHTS_CACHE[key] = res
    return list(res)

_exact_human = lambda ri, d: 0.0 if ri <= 0 else (math.nextafter(v, math.inf) if scaled_float(v := ri / 10 ** d, d) < ri else v)

def _snap_active_bin_integer(act_x: float, act_y: float, raw_info: dict[str, Any]) -> tuple[float, float]:
    xr, yr, dx, dy = strict_int(raw_info['xRaw'], 'xRaw'), strict_int(raw_info['yRaw'], 'yRaw'), strict_int(raw_info['decimalsX'], 'decimalsX'), strict_int(raw_info['decimalsY'], 'decimalsY')
    if not (0 <= dx <= 18 and 0 <= dy <= 18):
        raise ValueError('decimals out of range')
    sx, sy = 10 ** dx, 10 ** dy
    if xr <= 0 and yr <= 0:
        return (0.0, 0.0)
    if xr == 0 or yr == 0:
        return (0.0, _exact_human(int(math.floor(max(0.0, act_y) * sy)), dy)) if xr == 0 else (_exact_human(int(math.floor(max(0.0, act_x) * sx)), dx), 0.0)
    dxl, dyl = int(math.floor(max(0.0, act_x) * sx)), int(math.floor(max(0.0, act_y) * sy))
    if dxl <= 0 or dyl <= 0:
        return (0.0, 0.0)
    dxi, dyi = (dxl, min(dyl, (dxl * yr + xr // 2) // xr)) if dxl * yr <= dyl * xr else (min(dxl, (dyl * xr + yr // 2) // yr), dyl)
    if dxi <= 0 or dyi <= 0 or abs(dxi * yr - dyi * xr) > max(xr, yr):
        return (0.0, 0.0)
    hx, hy = _exact_human(dxi, dx), _exact_human(dyi, dy)
    rx, ry = scaled_float(hx, dx), scaled_float(hy, dy)
    return (0.0, 0.0) if rx <= 0 or ry <= 0 or abs(rx * yr - ry * xr) > max(xr, yr) else (hx, hy)

def _cap_bins_to_pool_liquidity(bins: list[dict[str, Any]], pool_bins: dict[int, float], c: dict[str, Any], mid: int, active_bin_raw: dict[str, Any] | None = None, blocked_bins: set[int] | None = None) -> list[dict[str, Any]]:
    if not bins or not pool_bins:
        return bins
    blocked, lut, mr = blocked_bins or set(), _get_price_lut(c), min(float(c['maxBinShare']), 0.1)
    cf, caps, ex_x, ex_y, kept = min(mr / max(EPS, 1.0 - mr), 0.1) * 0.9, {}, 0.0, 0.0, []
    for b in bins:
        bid = strict_int(b['id'], 'bin id')
        ext = None if bid in blocked else pool_bins.get(bid)
        caps[bid], (bx, by, bl) = (cv := float(ext) * cf if ext is not None and ext > EPS and math.isfinite(ext) else 0.0), (b['x'], b['y'], b['liquidity'])
        if cv <= EPS:
            ex_x, ex_y = ex_x + bx, ex_y + by
        elif bl > cv:
            sc = cv / bl
            nx, ny = _snap_active_bin_integer(bx * sc, by * sc, active_bin_raw) if bid == mid and active_bin_raw else (bx * sc, by * sc)
            ex_x, ex_y = ex_x + max(0.0, bx - nx), ex_y + max(0.0, by - ny)
            if (bl := nx * _fast_price(c, lut, bid) + ny) > EPS:
                kept.append({'id': bid, 'x': nx, 'y': ny, 'liquidity': bl})
        elif bl > EPS:
            kept.append({'id': bid, 'x': bx, 'y': by, 'liquidity': bl})
    for rem, is_bid in ((ex_y, True), (ex_x, False)):
        targets = [b for b in kept if (b['id'] < mid if is_bid else b['id'] > mid) and caps[b['id']] - b['liquidity'] > EPS]
        for _ in range(3):
            if rem <= EPS or not targets or (th := sum(hs := [caps[b['id']] - b['liquidity'] if is_bid else (caps[b['id']] - b['liquidity']) / _fast_price(c, lut, b['id']) for b in targets])) <= EPS:
                break
            used = 0.0
            for b, h in zip(targets, hs):
                if (add := min(h, rem * (h / th))) > EPS:
                    if is_bid:
                        b['y'], b['liquidity'] = b['y'] + add, b['liquidity'] + add
                    else:
                        b['x'] += add
                        b['liquidity'] = b['x'] * _fast_price(c, lut, b['id']) + b['y']
                    used += add
            rem, targets = rem - used, [b for b in targets if caps[b['id']] - b['liquidity'] > EPS]
    return sorted((b for b in kept if b['liquidity'] > EPS), key=lambda b: b['id'])

def plan_bins(c: dict[str, Any], p: float, bid: float, ask: float, spec: dict[str, Any], active_bin_ratio: float | None = None, active_bin_raw: dict[str, Any] | None = None, active_bin_allowed: bool = True) -> list[dict[str, Any]]:
    lut, mid, n = _get_price_lut(c), bin_id(c, p), strict_int(spec['width'], 'spec width')
    p_mid = _fast_price(c, lut, mid)
    wb, wa = weights(n, spec['shape'], spec.get('alphaBid', 0.5), spec.get('skewBid', 0.0)), weights(n, spec['shape'], spec.get('alphaAsk', 0.5), spec.get('skewAsk', 0.0))
    act, act_x, act_y = spec.get('active', 0.0), ask * spec.get('active', 0.0), bid * spec.get('active', 0.0)
    if not active_bin_allowed or act <= 0.0:
        act_x = act_y = 0.0
    elif active_bin_ratio is not None and is_finite_num(active_bin_ratio) and 0.0 <= active_bin_ratio <= 1.0:
        tv = act * (ask * p_mid + bid)
        act_x, act_y = (min(ask, tv / p_mid), 0.0) if active_bin_ratio <= EPS else ((0.0, min(bid, tv)) if active_bin_ratio >= 1.0 - EPS else ((mv := min(tv, bid / active_bin_ratio, ask * p_mid / (1.0 - active_bin_ratio))) * (1.0 - active_bin_ratio) / p_mid, mv * active_bin_ratio))
    if act > 0.0 and active_bin_allowed and active_bin_raw is not None and (act_x > 0.0 or act_y > 0.0):
        act_x, act_y = _snap_active_bin_integer(act_x, act_y, active_bin_raw)
    rem_b, rem_a, out = max(0.0, bid - act_y), max(0.0, ask - act_x), []
    if rem_b > EPS:
        out.extend({'id': mid - 1 - i, 'x': 0.0, 'y': yv, 'liquidity': yv} for i in range(n - 1, -1, -1) if (yv := rem_b * wb[i]) > EPS)
    if (al := act_x * p_mid + act_y) > EPS:
        out.append({'id': mid, 'x': act_x, 'y': act_y, 'liquidity': al})
    if rem_a > EPS and (axs := sum(ax := [wa[i] / _fast_price(c, lut, mid + 1 + i) for i in range(n)])) > 0.0:
        out.extend({'id': mid + 1 + i, 'x': xv, 'y': 0.0, 'liquidity': liq} for i in range(n) if (liq := (xv := ax[i] * (rem_a / axs)) * _fast_price(c, lut, mid + 1 + i)) > EPS)
    return out

def deploy(s: dict[str, Any], c: dict[str, Any], p: float, spec: dict[str, Any]) -> dict[str, float]:
    mkt, abr = s.get('market') or {}, (s.get('market') or {}).get('activeBinRatio')
    rv, ar, aa, wy = float(abr) if abr is not None and is_finite_num(abr) else None, mkt.get('activeBinRaw'), mkt.get('activeBinAllowed', True) is not False, max(0.0, s['wallet']['y'] - c['minSolReserve'])
    bid = min(spec['bidFraction'] * bid_cap(s, c, p, plan_bins(c, p, 1.0, 0.0, spec, rv, ar, aa)), wy) if spec['bidFraction'] > 0.0 and wy > EPS else 0.0
    bins = plan_bins(c, p, bid, s['wallet']['x'] * spec['askFraction'], spec, rv, ar, aa)
    if mkt.get('paperTargetMode') is True and s.get('poolBins'):
        bins = _cap_bins_to_pool_liquidity(bins, s['poolBins'], c, bin_id(c, p), ar, set(mkt.get('blockedBins') or ()))
    sy, sx = sum(b['y'] for b in bins), sum(b['x'] for b in bins)
    s['wallet']['y'], s['wallet']['x'], by_id = s['wallet']['y'] - sy, s['wallet']['x'] - sx, {a['id']: a for a in s['bins']}
    for b in bins:
        if (old := by_id.get(b['id'])) is not None:
            old['x'], old['y'], old['liquidity'] = old['x'] + b['x'], old['y'] + b['y'], old['liquidity'] + b['liquidity']
        else:
            s['bins'].append(b)
            by_id[b['id']] = b
    s['status'] = 'OPEN' if s['bins'] else 'FLAT'
    return {'bid': sy, 'ask': sx}

def _pay(s: dict[str, Any], cost: float) -> None:
    if s['wallet']['y'] + EPS < cost:
        raise ValueError('insufficient SOL for cost')
    s['wallet']['y'], s['cost'] = max(0.0, s['wallet']['y'] - cost), s['cost'] + cost

def _release(s: dict[str, Any], fraction: float = 1.0) -> None:
    keep, kept = 1.0 - fraction, []
    for b in s['bins']:
        s['wallet']['x'], s['wallet']['y'] = s['wallet']['x'] + b['x'] * fraction, s['wallet']['y'] + b['y'] * fraction
        nx, ny, nl = b['x'] * keep, b['y'] * keep, b['liquidity'] * keep
        if nl > EPS:
            b['x'], b['y'], b['liquidity'] = nx, ny, nl
            kept.append(b)
        else:
            s['wallet']['x'], s['wallet']['y'] = s['wallet']['x'] + nx, s['wallet']['y'] + ny
    s['bins'], s['status'] = kept, 'OPEN' if kept else 'FLAT'

def _claim(s: dict[str, Any]) -> None:
    px, py = s['pendingFees']['x'], s['pendingFees']['y']
    s['wallet']['x'], s['wallet']['y'], s['claimed']['x'], s['claimed']['y'], s['pendingFees'] = s['wallet']['x'] + px, s['wallet']['y'] + py, s['claimed']['x'] + px, s['claimed']['y'] + py, {'x': 0.0, 'y': 0.0}

def _spot(s: dict[str, Any], c: dict[str, Any], p: float, q: float, m: dict[str, Any], t: float) -> float:
    if not m or not m.get('ref', {}).get('valid') or not is_finite_num(m.get('exitDepth')) or m['exitDepth'] <= 0 or q == 0:
        return 0.0
    sign, e = (1.0 if q > 0 else -1.0), p * (1.0 + (1.0 if q > 0 else -1.0) * c['slippageBps'] / 10000.0)
    if (amt := min(abs(q), m['exitDepth'] / p, s['wallet']['y'] / e if sign > 0 else s['wallet']['x'])) < EPS:
        return 0.0
    d = sign * amt
    s['wallet']['x'], s['wallet']['y'], s['turnover'] = s['wallet']['x'] + d, s['wallet']['y'] - d * e, s['turnover'] + amt * e
    s['fills'].append({'id': f"spot:{len(s['fills'])}", 't': t, 'kind': 'SPOT', 'q': d, 'price': e, 'reference': p, 'feeX': 0.0, 'feeY': 0.0})
    return d

def apply_action(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, opts: dict[str, Any] | None = None) -> dict[str, Any]:
    if not isinstance(s, dict) or not isinstance(c, dict) or not isinstance(action, dict) or not isinstance(k := action.get('type'), str):
        raise ValueError('invalid action inputs')
    t, opts = _finite(t, 'time', -1e15), opts or {}
    if k in ('HOLD', 'NO_LP'):
        return {'status': 'NO_ACTION'}
    if k in ('DISPOSE', 'REMOVE_AND_DISPOSE') and s.get('allowDispose') is not True:
        raise ValueError('DISPOSAL_NOT_ALLOWED')
    if k == 'REPOSITION':
        if not s['bins']:
            raise ValueError('REPOSITION_REQUIRES_POSITION')
        if t - s['lastActionTime'] < c['cooldownSeconds']:
            raise ValueError('REPOSITION_COOLDOWN')
        if not (s['rebalances'] < c['maxRebalances'] and s['rebalanceTurnover'] + s['turnover'] < c['maxTurnoverSol']):
            raise ValueError('REBALANCE_BUDGET')
    p = s['market']['ref']['price'] if fresh(s, c, t) else None
    if k in ('FUND', 'WITHDRAW'):
        if p is None:
            raise ValueError('reference required for external flows')
        x, y, sign = _finite(action.get('x', 0.0), 'flow x'), _finite(action.get('y', 0.0), 'flow y'), 1.0 if k == 'FUND' else -1.0
        if sign < 0 and (x > min(s['wallet']['x'], s['baseline']['x']) + EPS or y > min(s['wallet']['y'], s['baseline']['y']) + EPS):
            raise ValueError('withdraw exceeds wallet or matched HODL inventory')
        for tgt in (s['wallet'], s['baseline']):
            tgt['x'], tgt['y'] = max(0.0, tgt['x'] + sign * x), max(0.0, tgt['y'] + sign * y)
        s['externalFlows'] += sign * (x * p + y)
        return {'status': 'CONFIRMED'}
    if k not in ('CLAIM', 'DISPOSE', 'REDUCE', 'REMOVE', 'REMOVE_AND_HOLD', 'REMOVE_AND_DISPOSE', 'OPEN', 'ADD', 'REPOSITION'):
        raise ValueError(f'unsupported action {k}')
    if p is None and k not in ('CLAIM', 'REMOVE', 'REMOVE_AND_HOLD', 'REDUCE'):
        raise ValueError(f'reference required for {k}')
    if k == 'OPEN' and s['bins']:
        raise ValueError('OPEN requires flat position')
    wanted = _finite(action.get('quantity', s['wallet']['x']), 'dispose quantity') if k == 'DISPOSE' else 0.0
    frac = _finite(action.get('fraction', 0.5), 'reduce fraction', 0.0, 1.0) if k == 'REDUCE' else 1.0
    if k in ('OPEN', 'ADD', 'REPOSITION'):
        if (acq := action.get('acquireSol')) is not None:
            _finite(acq, 'acquireSol')
        if not isinstance(sp := action.get('spec'), dict) or (w := strict_int(sp.get('width'), 'spec width')) <= 0 or abs(bin_id(c, p)) + w > _LUT_HALF:
            raise ValueError('spec invalid')
        for fn_k in ('bidFraction', 'askFraction', 'active'):
            _finite(sp.get(fn_k, 0.0 if fn_k == 'active' else None), fn_k, 0.0, 1.0)
        weights(w, sp.get('shape'), sp.get('alphaBid', 0.5), _finite(sp.get('skewBid', 0.0), 'skewBid', -100.0, 100.0))
        weights(w, sp.get('shape'), sp.get('alphaAsk', 0.5), _finite(sp.get('skewAsk', 0.0), 'skewAsk', -100.0, 100.0))
    if s['wallet']['y'] + EPS < c['operationCostSol']:
        raise ValueError('insufficient SOL for cost')
    snap_m = ({sk: copy.deepcopy(s[sk]) for sk in ('wallet', 'bins', 'pendingFees', 'claimed', 'fills')}, s['cost'], s['turnover'], s['rebalances'], s['rebalanceTurnover'], s['status'])
    try:
        _pay(s, c['operationCostSol'])
        if opts.get('fail'):
            return {'status': 'FAILED', 'reason': 'SYNTHETIC_FAILURE'}
        if k == 'CLAIM':
            _claim(s)
            return {'status': 'CONFIRMED'}
        if k == 'DISPOSE':
            sold = -_spot(s, c, p, -min(wanted, s['wallet']['x']), s['market'], t)
            return {'status': 'PARTIAL' if sold + EPS < min(wanted, s['wallet']['x']) else 'CONFIRMED', 'sold': sold, 'remainingInventory': s['wallet']['x']}
        if k in ('REDUCE', 'REMOVE', 'REMOVE_AND_HOLD', 'REMOVE_AND_DISPOSE'):
            _release(s, frac * (0.5 if opts.get('partial') else 1.0))
            if k.startswith('REMOVE'):
                _claim(s)
            sold = -_spot(s, c, p, -s['wallet']['x'], s['market'], t) if k == 'REMOVE_AND_DISPOSE' and not opts.get('partial') else 0.0
            return {'status': 'PARTIAL' if opts.get('partial') or (k == 'REMOVE_AND_DISPOSE' and s['wallet']['x'] > EPS) else 'CONFIRMED', 'remainingInventory': s['wallet']['x'], 'sold': sold}
        if k == 'REPOSITION':
            s['rebalanceTurnover'] += sum(b['x'] * p + b['y'] for b in s['bins'])
            _release(s)
            _claim(s)
            s['rebalances'] += 1
            if opts.get('partial'):
                return {'status': 'PARTIAL', 'reason': 'REMOVED_NOT_REDEPLOYED'}
        if action.get('acquireSol'):
            _spot(s, c, p, min(float(action['acquireSol']), max(0.0, s['wallet']['y'] - c['minSolReserve'])) / (p * (1.0 + c['slippageBps'] / 10000.0)), s['market'], t)
        d = deploy(s, c, p, action['spec'])
        if k == 'REPOSITION':
            s['rebalanceTurnover'] += d['bid'] + d['ask'] * p
        return {'status': 'PARTIAL' if opts.get('partial') else 'CONFIRMED', **d}
    except Exception:
        md, s['cost'], s['turnover'], s['rebalances'], s['rebalanceTurnover'], s['status'] = snap_m
        s.update(md)
        raise

def _record(s: dict[str, Any], p: float, t: float) -> None:
    b = balances(s)
    v, adj = b['x'] * p + b['y'], b['x'] * p + b['y'] - s['externalFlows']
    s['_peakAdjusted'] = pk = max(adj, s.get('_peakAdjusted', s['initialNav']))
    s['curve'].append({'t': t, 'nav': v, 'adjusted': adj, 'drawdown': (pk - adj) / pk if pk > EPS else 0.0, **b})

def event(s: dict[str, Any], c: dict[str, Any], e: dict[str, Any], record_risk: bool = True) -> dict[str, Any] | None:
    if not isinstance(e, dict) or e.get('id') is None or (eid := e['id']) in s['seen']:
        raise ValueError('invalid or duplicate event')
    t_val, et, fill_res = _finite(e.get('t'), 'event t', -1e15), e.get('type'), None
    if et == 'MARKET':
        if not s['pool'] and not isinstance(e.get('pool'), str):
            raise ValueError('market pool required')
        ref = reference(e, c)
        s['pool'], s['market'] = s['pool'] or e['pool'], {**e, 'ref': ref}
        if ref['valid']:
            s['history'].append(s['market'])
            mature(s, c, s['market'])
        else:
            s['quality'].append({'id': eid, 'reason': ref['reason']})
    elif et == 'SWAP':
        bid = strict_int(e.get('bin'), 'swap bin')
        q, p = _finite(e.get('baseQty'), 'swap baseQty'), price(c, bid)
        ext = _finite(e['externalLiquiditySol'] if e.get('externalLiquiditySol') is not None else s['poolBins'].get(bid), 'ext', EPS)
        fx, fy, side = _finite(e.get('mmFeeX'), 'MM fee X'), _finite(e.get('mmFeeY'), 'MM fee Y'), e.get('side')
        if side not in ('LP_BUY', 'LP_SELL'):
            raise ValueError('invalid swap side')
        b = next((x for x in s['bins'] if x['id'] == bid), None)
        if not b or b['liquidity'] < EPS or q == 0:
            fill_res = {'status': 'NO_ACTIVE_EXPOSURE', 'requestedBaseQty': 0.0, 'filledBaseQty': 0.0}
        elif (share := b['liquidity'] / (ext + b['liquidity'])) > c['maxBinShare'] + EPS:
            s['quality'].append({'id': eid, 'reason': 'FROZEN_PATH_SHARE_LIMIT', 'share': share})
            fill_res = {'status': 'SHARE_LIMIT', 'requestedBaseQty': 0.0, 'filledBaseQty': 0.0, 'share': share}
        elif (amt := min((req := q * share), b['y'] / p if side == 'LP_BUY' else b['x'])) < EPS:
            fill_res = {'status': 'INVENTORY_UNAVAILABLE', 'requestedBaseQty': req, 'filledBaseQty': 0.0, 'share': share}
        else:
            d, ratio = (amt if side == 'LP_BUY' else -amt), (req / q if e.get('intraStepChurn') is True and req > amt else amt / q)
            fee_x, fee_y = fx * ratio, fy * ratio
            b['x'], b['y'] = max(0.0, b['x'] + d), max(0.0, b['y'] - d * p)
            for kf in ('pendingFees', 'feesEarned'):
                s[kf]['x'], s[kf]['y'] = s[kf]['x'] + fee_x, s[kf]['y'] + fee_y
            s['fills'].append({'id': eid, 't': t_val, 'kind': 'LP', 'bin': bid, 'q': d, 'price': p, 'reference': s['market']['ref']['price'] if fresh(s, c, t_val) else None, 'feeX': fee_x, 'feeY': fee_y, 'share': share})
            fill_res = {'status': 'INVENTORY_LIMITED' if amt + EPS < req else 'FILLED_PROXY', 'requestedBaseQty': req, 'filledBaseQty': amt, 'share': share}
    elif et == 'POOL_STATE':
        if not isinstance(e.get('bins'), list) or any(not isinstance(b, dict) for b in e['bins']):
            raise ValueError('POOL_STATE bins must be list of dicts')
        s['poolBins'] = {strict_int(b.get('id'), 'bin id'): _finite(b.get('externalLiquiditySol'), 'ext', EPS) for b in e['bins']}
    elif et == 'LIQUIDITY_UPDATE':
        s['poolBins'][strict_int(e.get('bin'), 'bin id')] = _finite(e.get('externalLiquiditySol'), 'ext', EPS)
    elif et == 'REWARD':
        rx, ry = _finite(e.get('x', 0.0), 'reward x'), _finite(e.get('y', 0.0), 'reward y')
        if s['bins']:
            for kf in ('pendingFees', 'rewardsEarned'):
                s[kf]['x'], s[kf]['y'] = s[kf]['x'] + rx, s[kf]['y'] + ry
    else:
        raise ValueError('unknown event type')
    s['seen'].add(eid)
    s['lastTime'] = t_val
    if record_risk and fresh(s, c, t_val):
        _record(s, s['market']['ref']['price'], t_val)
        if (r := risk(s, c, s['market']['ref']['price']))['violations']:
            s['riskLog'].append({'t': t_val, 'event': eid, **r})
    return fill_res

_clone = lambda s, hk=64: {**s, 'wallet': dict(s['wallet']), 'bins': [dict(b) for b in s['bins']], 'pendingFees': dict(s['pendingFees']), 'feesEarned': dict(s['feesEarned']), 'rewardsEarned': dict(s['rewardsEarned']), 'claimed': dict(s['claimed']), 'fills': [dict(f) for f in s['fills']], 'marks': list(s['marks']), 'history': s['history'][-hk:], 'baseline': dict(s['baseline']), 'receipts': list(s['receipts']), 'pending': copy.deepcopy(s.get('pending')), 'curve': [], 'seen': set(s.get('seen') or ()), 'quality': list(s['quality']), 'riskLog': []}

def execute_pending(s: dict[str, Any], c: dict[str, Any], t: float, record_curve: bool = True) -> None:
    if not (op := s.get('pending')):
        return
    if op['expires'] is not None and t > op['expires']:
        s['pending'] = None
        s['receipts'].append({'id': op['id'], 't': t, 'action': op['action']['type'], 'status': 'EXPIRED'})
        return
    if t < op['due']:
        return
    s['pending'], trial = None, _clone(s, max(c['regimeLookback'], 64))
    trial['pending'] = None
    try:
        res = apply_action(trial, c, op['action'], t, op['options'])
        mc, mt, at = trial['cost'] - s['cost'], trial['turnover'] + trial['rebalanceTurnover'] - s['turnover'] - s['rebalanceTurnover'], op['action']['type']
        if at in ('OPEN', 'ADD', 'REPOSITION') and res.get('status') != 'FAILED' and res.get('reason') != 'REMOVED_NOT_REDEPLOYED':
            if not trial.get('market', {}).get('ref', {}).get('valid') or not fresh(trial, c, t):
                raise ValueError('invalid execution reference')
            r, g = risk(trial, c, trial['market']['ref']['price']), classify(trial, c)
            if trial['rebalances'] > c['maxRebalances'] or trial['rebalanceTurnover'] + trial['turnover'] > c['maxTurnoverSol']:
                raise ValueError('turnover budget exceeded')
            if ('TOXIC_BID' in g['flags'] and any(b['y'] > EPS for b in trial['bins'])) or ('TOXIC_ASK' in g['flags'] and any(b['x'] > EPS for b in trial['bins'])):
                raise ValueError('toxic side blocked')
            if r['violations'] or not market_admission(g):
                raise ValueError('execution risk: ' + ','.join(r['violations']) if r['violations'] else 'market admission changed')
        s.clear()
        s.update(trial)
        s['lastActionTime'] = t
        s['receipts'].append({'id': op['id'], 't': t, 'action': at, **res, 'modeledCostSol': mc, 'modeledTurnoverSol': mt})
        if record_curve and fresh(s, c, t):
            _record(s, s['market']['ref']['price'], t)
    except Exception as err:
        s['pending'] = None
        s['receipts'].append({'id': op['id'], 't': t, 'action': op['action']['type'], 'status': 'REJECTED', 'reason': str(err)})

def submit(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, options: dict[str, Any] | None = None) -> None:
    if s.get('pending'):
        raise ValueError('operation already pending')
    opts, oid = dict(options) if options else {}, f"operation:{len(s['receipts'])}"
    exp = None if opts.get('expiresAfterSeconds') is None else t + _finite(opts['expiresAfterSeconds'], 'expiry')
    s['pending'] = {'id': oid, 'action': action, 'due': t + c['executionDelaySeconds'], 'expires': exp, 'options': opts}
    s['receipts'].append({'id': oid, 't': t, 'action': action['type'], 'status': 'SUBMITTED'})
    if c['executionDelaySeconds'] == 0:
        execute_pending(s, c, t)

def forecast(s: dict[str, Any], c: dict[str, Any], *, pre_regime: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    m, step = s['market'], 1.0 + c['binStepBps'] / 10000.0
    mid, ip = bin_id(c, m['ref']['price']), m.get('paperTargetMode') is True
    fw = m['flowWindowSeconds'] if is_finite_num(m.get('flowWindowSeconds')) and m['flowWindowSeconds'] > 0 else None
    step_sec = c['forecastHorizonSeconds'] / c['forecastSteps']
    hs = ((2.0 * fw / max(2.0 * fw, c['forecastHorizonSeconds'])) ** (0.08 if c['binStepBps'] <= 30 else 0.3) * (0.8 if c['binStepBps'] <= 30 else 0.62)) if ip and fw else 1.0
    step_vol = _finite(m['flowSol'], 'flow') * step_sec / fw * hs if fw and is_finite_num(m.get('flowSol')) else 0.0
    g = pre_regime or classify(s, c)
    amp, drift, steps = int(_clip(_js_round((g['features'].get('volatility') or 0.02) / math.log(step)), 2, 8)), 1 if g['regime'] == 'UPTREND' else (-1 if g['regime'] == 'DOWNTREND' else 0), c['forecastSteps']
    hstep, hn, rn, st_end = max(1, _js_round(amp / 2.0)), max(1.0, steps / 2.0), max(1.0, steps - max(1.0, steps / 2.0)), max(2, _js_round(amp * 1.5))
    emp_p = m.get('empiricalBinPaths')
    use_emp = ip and isinstance(emp_p, list) and len(emp_p) == 5 and all(isinstance(r, list) and r for r in emp_p)
    patterns = ([(f'emp_q{k}', w, (lambda r: lambda i: strict_int(r[min(i - 1, len(r) - 1)], 'emp'))(emp_p[k])) for k, w in enumerate((0.15, 0.225, 0.25, 0.225, 0.15))] if use_emp else [
        ('range', 0.3, lambda i: _js_round(amp * math.sin(i * math.pi / 2.0))), ('up', 0.2, lambda i: _js_round(i * hstep / hn)),
        ('down', 0.2, lambda i: -_js_round(i * hstep / hn)), ('whipsaw', 0.2, lambda i: _js_round(i * hstep / hn) if i <= hn else _js_round((steps - i) * hstep / rn)),
        ('stress', 0.1, lambda i: -_js_round(i * st_end / steps))])
    lut, pb, is_demo, ref_d, fee_m, out = _get_price_lut(c), s['poolBins'], m['pool'] == 'DEMO_POOL' and m.get('syntheticFixture') is True, max(10.0, m['ref']['depth'] / 2.0), c['feeBps'] / 10000.0 * (1.0 - c['protocolShare']), []
    for j, (name, weight, fn) in enumerate(patterns):
        evs, mv, ml, cr, mc, mids = [], 0.0, 0, 0, 0, set()
        for i in range(1, steps + 1):
            d_off = lambda k: drift * _js_round(k * hstep / steps) if not use_emp and j in (0, 3) else 0
            po, co = 0 if i == 1 else fn(i - 1) + d_off(i - 1), fn(i) + d_off(i)
            bid, prev, t = mid + co, mid + po, s['lastTime'] + c['forecastHorizonSeconds'] * i / steps
            px = _fast_price(c, lut, bid)
            evs.append({'type': 'MARKET', 'id': f'f{j}m{i}', 't': t, 'pool': m['pool'], 'paperTargetMode': ip, 'flowWindowSeconds': fw,
                        'references': [{'pool': 'scenario-a', 'price': px, 'depth': ref_d, 'availableAt': t}, {'pool': 'scenario-b', 'price': px, 'depth': ref_d, 'availableAt': t}],
                        'targetReference': {'pool': m['pool'], 'price': px, 'depth': m.get('exitDepth'), 'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': t, 'availableAt': t},
                        **{k: m.get(k) for k in ('exitDepth', 'tokenSafe', 'holderShare', 'holderOutflow', 'buyImbalance', 'flowSol')}})
            ext, cel = pb.get(bid, 80.0 if is_demo else None), []
            for k in range(min(prev, bid) + 1, max(prev, bid)):
                cr += 1
                if (lv := pb.get(k, 80.0 if is_demo else None)) is None or lv <= 0 or not math.isfinite(lv):
                    mc += 1
                    mids.add(k)
                else:
                    cel.append((k, float(lv)))
            if step_vol <= 0:
                continue
            if ext is None or ext <= 0 or not math.isfinite(ext):
                ml += 1
                mids.add(bid)
                continue
            fb, bs = cel + [(bid, float(ext))], 'LP_SELL' if co >= po else 'LP_BUY'
            if ip and len(fb) == 1:
                rb = [(bid, float(ext), 0.5, bs)] + [(nb, float(nv), 0.25, sn) for nb, sn in ((bid - 1, 'LP_BUY' if bid - 1 < mid else bs), (bid + 1, 'LP_SELL' if bid + 1 > mid else bs)) if (nv := pb.get(nb, 80.0 if is_demo else None)) is not None and nv > 0 and math.isfinite(nv)]
                wt = sum(x[2] for x in rb)
                wbins = [(x[0], x[1], step_vol * (x[2] / wt), x[3]) for x in rb]
            else:
                wbins = [(fi, fe, step_vol / len(fb), bs) for fi, fe in fb]
            for bi_k, (fi, fe, bv, side) in enumerate(wbins):
                bp = _fast_price(c, lut, fi)
                qty = bv / bp
                evs.append({'type': 'SWAP', 'id': f'f{j}s{i}_{bi_k}', 't': t, 'bin': fi, 'side': side, 'baseQty': qty, 'externalLiquiditySol': fe,
                            'mmFeeX': qty * fee_m if side == 'LP_BUY' else 0.0, 'mmFeeY': qty * fee_m * bp if side == 'LP_SELL' else 0.0,
                            **({'intraStepChurn': True} if ip and (bv > 0.5 * fe or step_sec >= 180.0) else {})})
            mv += step_vol
        out.append({'name': name, 'weight': weight, 'events': evs, 'volumeDiagnostic': {'flowWindowSeconds': fw, 'projectedVolumeSol': step_vol * steps, 'modeledVolumeSol': mv, 'missingLiquiditySteps': ml, 'crossedBins': cr, 'missingCrossedBins': mc, 'missingBinIds': sorted(mids)}})
    return out

def evaluate(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], scenarios: list[dict[str, Any]], mapped_start: dict[str, Any] | None = None,
             pre_filter: Callable[[list[dict[str, Any]]], str | None] | None = None, *, precomputed_regime: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        if not fresh(s, c):
            raise ValueError('REFERENCE_UNAVAILABLE_OR_STALE')
        if not scenarios or any(not v.get('events') for v in scenarios):
            raise ValueError('SCENARIO_SAMPLE_EMPTY')
        p, hb = s['market']['ref']['price'], balances(s)
        if not math.isfinite((base := hb['x'] * p + hb['y'])) or base <= 0:
            raise ValueError('SCENARIO_BASE_INVALID')
        start = _clone(mapped_start or s, c['regimeLookback'])
        start['pending'] = None
        if mapped_start is None:
            apply_action(start, c, action, s['lastTime'])
        g, rr, at = precomputed_regime or classify(start, c), risk(start, c, p), action['type']
        if at in ('OPEN', 'ADD', 'REPOSITION'):
            if not start['bins']:
                raise ValueError('EMPTY_DEPLOYMENT')
            if not s['market'].get('paperTargetMode'):
                for v in scenarios:
                    if vd := v.get('volumeDiagnostic'):
                        if not vd.get('flowWindowSeconds') or vd.get('modeledVolumeSol', 0) <= 0:
                            raise ValueError('FORECAST_VOLUME_EVIDENCE_UNAVAILABLE')
                        if vd.get('missingLiquiditySteps', 0) > 0 or vd.get('missingCrossedBins', 0) > 0:
                            raise ValueError('FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE')
            if start['turnover'] + start['rebalanceTurnover'] > c['maxTurnoverSol'] or start['rebalances'] > c['maxRebalances']:
                raise ValueError('REBALANCE_BUDGET')
            if not market_admission(g):
                raise ValueError('MARKET_ADMISSION')
            if 'TOXIC_BID' in g['flags'] and any(b['y'] > EPS for b in start['bins']):
                raise ValueError('TOXIC_BID')
            if 'TOXIC_ASK' in g['flags'] and any(b['x'] > EPS for b in start['bins']):
                raise ValueError('TOXIC_ASK')
        if rr['violations']:
            raise ValueError(','.join(rr['violations']))
        if pre_filter is not None and at in ('OPEN', 'ADD', 'REPOSITION') and (err := pre_filter(start['bins'])) is not None:
            raise ValueError(err)
        src, need_sub, out = start if mapped_start is not None else s, mapped_start is None and at not in ('HOLD', 'NO_LP'), []
        for sc in scenarios:
            sim = _clone(src, max(c['regimeLookback'], 16))
            sim['pending'], sim['lastTime'] = None, s['lastTime']
            if need_sub:
                submit(sim, c, action, s['lastTime'])
            mn, m_ash, unobs = base, 0.0, 0
            def _obs() -> None:
                nonlocal mn, m_ash, unobs
                if fresh(sim, c):
                    px = sim['market']['ref']['price']
                    v = nav(sim, px)
                    mn, m_ash = min(mn, v), max(m_ash, hb['x'] * px + hb['y'] - v)
                else:
                    unobs += 1
            _obs()
            for e in sc['events']:
                event(sim, c, e, record_risk=False)
                _obs()
                if (bp := sim['pending']) is not None:
                    execute_pending(sim, c, e['t'], record_curve=False)
                    if sim['pending'] is not bp:
                        _obs()
            if sim['pending'] or any(r.get('status') in ('REJECTED', 'FAILED', 'EXPIRED', 'PARTIAL') for r in sim['receipts']):
                raise ValueError('SCENARIO_EXECUTION_UNAVAILABLE')
            if not fresh(sim, c) or unobs or any(q.get('reason') == 'FROZEN_PATH_SHARE_LIMIT' for q in sim['quality']):
                raise ValueError('SCENARIO_END_REFERENCE_UNAVAILABLE' if not fresh(sim, c) else ('SCENARIO_PATH_REFERENCE_UNAVAILABLE' if unobs else 'FROZEN_PATH_SHARE_LIMIT'))
            ep, eb = sim['market']['ref']['price'], balances(sim)
            en, eh = eb['x'] * ep + eb['y'], s['baseline']['x'] * ep + s['baseline']['y']
            out.append({'name': sc['name'], 'incrementalAlpha': en - eh - sim['externalFlows'] - (hb['x'] * ep + hb['y'] - eh - s['externalFlows']),
                        'pnl': en - base, 'loss': max(0.0, base - mn), 'alphaLoss': max(0.0, m_ash), 'terminalLoss': max(0.0, base - en),
                        'ratio': eb['x'] * ep / en if en > EPS else 0.0, 'fee': sim['feesEarned']['x'] * ep + sim['feesEarned']['y'] - (s['feesEarned']['x'] * ep + s['feesEarned']['y']), 'cost': sim['cost'] - s['cost']})
        rw = [float(sc['weight']) if is_finite_num(sc.get('weight')) and sc['weight'] > 0 else 1.0 / len(scenarios) for sc in scenarios]
        nw = [wi / sum(rw) for wi in rw]
        for ai, wi in zip(out, nw):
            ai['weight'] = wi
        ea, (tail, ac, tc) = sum(a['incrementalAlpha'] * wi for a, wi in zip(out, nw)), tuple(cvar([a[k] for a in out], c['beta'], nw) for k in ('loss', 'alphaLoss', 'terminalLoss'))
        return {'action': action, 'feasible': True, 'utility': ea - c['lambda'] * ac - c['kappaSol'] * sum((a['ratio'] - c['targetRatio']) ** 2 * wi for a, wi in zip(out, nw)),
                'expectedPnl': sum(a['pnl'] * wi for a, wi in zip(out, nw)), 'expectedAlpha': ea, 'expectedFee': sum(a['fee'] * wi for a, wi in zip(out, nw)),
                'expectedOperationCost': sum(a['cost'] * wi for a, wi in zip(out, nw)), 'cvar': tail, 'alphaCvar': ac, 'terminalCvar': tc,
                'allocation': [dict(b) for b in start['bins']], 'scenarios': out, 'risk': rr}
    except Exception as err:
        return {'action': action, 'feasible': False, 'reason': str(err)}

def compare_with_hold(candidate: dict[str, Any], hold: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    cs, hs = candidate.get('scenarios', []), hold.get('scenarios', [])
    if not candidate.get('feasible') or not hold.get('feasible') or not cs or len(cs) != len(hs) or any(x['name'] != h['name'] for x, h in zip(cs, hs)):
        return {'status': 'HOLD_COMPARISON_UNAVAILABLE', 'eligible': False}
    ws = [float(x['weight']) if is_finite_num(x.get('weight')) and x['weight'] > 0 else 1.0 / len(cs) for x in cs]
    net, ud, margin = sum((x['pnl'] - h['pnl']) * w for x, h, w in zip(cs, hs, ws)) / sum(ws), candidate['utility'] - hold['utility'], c['minImprovementSol'] + c['uncertaintySol']
    return {'status': 'MATCHED_SYNTHETIC_HOLD_COMPARISON', 'eligible': net > EPS and ud > margin, 'netPnlDeltaSol': net, 'utilityDelta': ud, 'requiredUtilityMarginSol': margin}

def candidate_plans(s: dict[str, Any], c: dict[str, Any], mode: str = 'adaptive', allow_acquire_sol: bool = True, *, precomputed_regime: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    g, is_open, bx = precomputed_regime or classify(s, c), bool(s['bins']), balances(s)['x']
    plans: list[dict[str, Any]] = [{'type': 'HOLD' if is_open else 'NO_LP'}] + ([{'type': 'REDUCE', 'fraction': 0.5}, {'type': 'REMOVE_AND_HOLD'}] if is_open else []) + ([{'type': 'REMOVE_AND_DISPOSE'}] if s.get('allowDispose') and bx > EPS else [])
    no_b, no_a, at = g['regime'] == 'DOWNTREND' or 'TOXIC_BID' in g['flags'], 'TOXIC_ASK' in g['flags'], 'REPOSITION' if is_open else 'OPEN'
    for sh in (('spot', 'curve', 'bid_ask', 'hybrid', 'asymmetric') if mode == 'adaptive' else (mode,)):
        ia = sh == 'asymmetric'
        for w in ((2, 4, 8) if mode == 'adaptive' else (4,)):
            for sz in ((0.5, 0.9) if mode == 'adaptive' else (1.0,)):
                act = {'type': at, 'label': sh, 'spec': {'shape': 'hybrid' if ia else sh, 'width': w, 'bidFraction': 0.0 if no_b else sz, 'askFraction': 0.0 if no_a else (0.25 * sz if ia and g['regime'] == 'UPTREND' else 0.7 * sz),
                                                         'active': 0.2 if sh == 'curve' else (0.1 if sh == 'spot' else 0.0), 'alphaBid': 0.75 if ia else 0.5, 'alphaAsk': 0.25 if ia else 0.5, 'skewBid': -1.0 if ia else 0.0, 'skewAsk': 1.0 if ia else 0.0}}
                plans.append(act)
                if allow_acquire_sol and not is_open and bx < EPS and s['wallet']['y'] > c['minSolReserve']:
                    plans.append({**act, 'acquireSol': (s['wallet']['y'] - c['minSolReserve']) * 0.25, 'label': f'{sh}+initial_inventory'})
    if mode == 'adaptive':
        plans.extend({'type': at, 'label': 'hybrid_grid', 'spec': {'shape': 'hybrid', 'width': 4, 'bidFraction': 0.0 if no_b else 0.5, 'askFraction': 0.0 if no_a else 0.5, 'alphaBid': a, 'alphaAsk': b, 'active': 0.0}} for a in (0.0, 0.25, 0.5, 0.75, 1.0) for b in (0.0, 0.25, 0.5, 0.75, 1.0))
    return plans

def select_by_utility(rows: list[dict[str, Any]], base: dict[str, Any] | None, c: dict[str, Any], score_key: str = 'utility', require_baseline: bool = True) -> dict[str, Any] | None:
    ok = lambda r: bool(r and r.get('feasible') is True and is_finite_num(r.get(score_key)))
    bl = base if ok(base) else None
    if require_baseline and not bl:
        return None
    best = max((r for r in rows if r is not base and ok(r)), key=lambda x: x[score_key], default=None)
    return best if not bl or (best and best[score_key] - bl[score_key] > c['minImprovementSol'] + c['uncertaintySol']) else bl

def decide(s: dict[str, Any], c: dict[str, Any], mode: str = 'adaptive', allow_acquire_sol: bool = True, forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None = None,
           allocation_filter: Callable[[dict[str, Any]], str | None] | None = None, skip_reposition_on_cooldown: bool = False, *, precomputed_regime: dict[str, Any] | None = None, precomputed_risk: dict[str, Any] | None = None) -> dict[str, Any]:
    if not fresh(s, c):
        return {'action': {'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'reason': 'UNKNOWN_REFERENCE', 'candidates': [], 'regime': 'UNKNOWN', 'flags': ['REFERENCE_UNAVAILABLE']}
    g, p = precomputed_regime or classify(s, c), s['market']['ref']['price']
    r, prev_r = precomputed_risk or risk(s, c, p), s.get('lastRegime')
    s['lastRegime'] = g['regime']
    ret = lambda act, rsn, cands, **kw: {'action': act, 'reason': rsn, 'regime': g['regime'], 'flags': g['flags'], 'risk': r, 'candidates': cands, **kw}
    if g['regime'] in ('UNKNOWN', 'DEAD_RANGE') and not r['violations'] and 'HOLDER_CONCENTRATION' not in g['flags']:
        return ret({'type': 'HOLD' if s['bins'] else 'NO_LP'}, 'WARMUP_OR_INSUFFICIENT_FEATURES' if g['regime'] == 'UNKNOWN' else 'DEAD_RANGE_HOLD_OR_WAIT', [])
    if not market_admission(g):
        return ret({'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'MARKET_GATE', [])
    ip = s['market'].get('paperTargetMode') is True
    ss = _clip(c['binStepBps'] / 100.0, 0.12, 1.0) if ip and c['binStepBps'] <= 50 else 1.0
    ho = ip and not s['bins'] and g['regime'] == 'HEALTHY_RANGE' and 'TOXIC_BID' not in g['flags'] and 'TOXIC_ASK' not in g['flags']
    eh = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(c['binStepBps']))) ** 1.65))) if ip and c['binStepBps'] <= 50 and c['forecastHorizonSeconds'] == DEFAULTS['forecastHorizonSeconds'] else c['forecastHorizonSeconds']
    ec = {**c, 'forecastHorizonSeconds': eh, 'lambda': c['lambda'] * ss if ho else c['lambda']} if ip and c['binStepBps'] <= 50 else c
    sc = forecast(s, ec, pre_regime=g) if forecast_fn is None else forecast_fn(s, ec)
    ecd = max(c['cooldownSeconds'], 300) if ip and c['binStepBps'] <= 30 and c['cooldownSeconds'] == DEFAULTS['cooldownSeconds'] else c['cooldownSeconds']
    rep_b = bool(s['bins'] and (s['market']['t'] - s['lastActionTime'] < ecd or s['rebalances'] >= c['maxRebalances'] or s['turnover'] + s['rebalanceTurnover'] >= c['maxTurnoverSol']))
    pre_fn = (lambda bins: allocation_filter({'allocation': bins})) if allocation_filter is not None else None
    plans = [a for a in candidate_plans(s, ec, mode, allow_acquire_sol, precomputed_regime=g) if not (skip_reposition_on_cooldown and rep_b and a['type'] == 'REPOSITION')]
    results = [evaluate(s, ec, a, sc, pre_filter=pre_fn, precomputed_regime=g) for a in plans]
    base, os_s = results[0], max(0.25, ss) if ho else max(0.6, ss)
    eff_c = {**ec, 'minImprovementSol': c['minImprovementSol'] * os_s, 'uncertaintySol': reference_uncertainty(s, c) * os_s}
    for row in results:
        if row['action']['type'] == 'REPOSITION' and row.get('feasible'):
            row['holdComparison'] = hc = compare_with_hold(row, base, eff_c)
            if not hc['eligible']:
                row['feasible'], row['reason'] = False, 'REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED'
    feas = sorted((a for a in results if a.get('feasible')), key=lambda x: x['utility'], reverse=True)
    if not s['bins'] and not (base and base.get('feasible')):
        return ret({'type': 'NO_LP'}, 'BASELINE_UNAVAILABLE_NO_DEPLOYMENT', results)
    if not feas:
        return ret({'type': 'REMOVE_AND_HOLD' if s['bins'] else 'NO_LP'}, 'RISK_BLOCKED', results)
    best = select_by_utility(results, base, eff_c, require_baseline=not s['bins'])
    assert best is not None
    if best['action']['type'] == 'REPOSITION' and rep_b:
        best = base if base and base.get('feasible') else next((v for v in feas if v['action']['type'] != 'REPOSITION'), {'action': {'type': 'REMOVE_AND_HOLD'}, 'feasible': False, 'reason': 'REBALANCE_BUDGET'})
    if ip and s['bins'] and best['action']['type'] == 'HOLD' and ((g['regime'] == 'DOWNTREND' and prev_r == 'DOWNTREND') or 'TOXIC_BID' in g['flags']):
        if (tl := sum(b['liquidity'] for b in s['bins'])) > EPS and sum(b['y'] for b in s['bins']) / tl > 0.15 and (rc := next((v for v in feas if v['action']['type'] == 'REMOVE_AND_HOLD'), None)):
            return ret(rc['action'], 'DOWNTREND_BID_PROTECTION', results, selected=rc)
    return ret(best['action'], 'BASELINE_WINS_OR_MARGIN' if best is base else 'MAX_FEASIBLE_UTILITY', results, selected=best, effectiveHorizonSeconds=ec['forecastHorizonSeconds'])

ReplayResult = make_dataclass('ReplayResult', [
    *'mode config initial_nav_y final_nav_y final_hodl_y net_alpha_y net_alpha_pct net_pnl_y net_pnl_pct gross_fee_y cost_y il_inventory_y max_drawdown_pct max_drawdown_y rebalances entries time_in_range_pct active_lp_pct risk_breaches score'.split(),
    ('action_counts', dict, field(default_factory=dict)), ('rejection_counts', dict, field(default_factory=dict)), ('regime_counts', dict, field(default_factory=dict)),
    ('step_logs', list, field(default_factory=list)), ('forecast_vs_realized_fees', list, field(default_factory=list)), ('warnings', list, field(default_factory=list))])

def _mk_res(mode: str, c: dict[str, Any], inav: float, fnav: float, fhodl: float, na: float, npnl: float, gf: float, cost: float, il: float, ddp: float, ddy: float,
            reb: int, ent: int, tir: float, alp: float, rb: int, ac: dict[str, int], rc: dict[str, int], rgc: dict[str, int], sl: list[dict[str, Any]], fvr: list[tuple[float, float]], warns: list[str]) -> ReplayResult:
    nap, npp = (na / inav * 100.0 if inav > 1e-12 else 0.0), (npnl / inav * 100.0 if inav > 1e-12 else 0.0)
    return ReplayResult(mode, c, inav, fnav, fhodl, na, nap, npnl, npp, gf, cost, il, ddp, ddy, reb, ent, tir, alp, rb, nap - 0.5 * ddp - 0.5 * rb, ac, rc, rgc, sl, fvr, warns)

def replay_segment_exact(segment: PoolSegment, cfg_overrides: dict[str, Any] | None = None, mode: str = 'adaptive', initial_quote_y: float = 10.0, entry: str = 'holding',
                         forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None = None, record_steps: bool = True, _emp_paths: list[list[int]] | None = None) -> ReplayResult:
    if mode not in _MODE_CODES:
        raise ValueError(f'UNSUPPORTED_MODE:{mode}')
    if len(snaps := [s for s in segment.snapshots if s.price_human is not None and s.price_human > 0]) < 2:
        raise ValueError('SEGMENT_TOO_SHORT')
    first, dx, dy, p0 = snaps[0], segment.decimals_x, segment.decimals_y, float(snaps[0].price_human)
    c = config({'binStepBps': segment.bin_step, 'anchorPrice': segment.anchor_price, 'maxInventoryTokens': max(200000.0, initial_quote_y * 10.0 / p0), 'maxLossSol': max(6.0, initial_quote_y * 0.8), 'maxTurnoverSol': max(30.0, initial_quote_y * 4.0), 'minSolReserve': min(1.0, initial_quote_y * 0.1), **(cfg_overrides or {})})
    lut = _get_price_lut(c)
    if entry not in ('holding', 'sol'):
        raise ValueError(f'UNSUPPORTED_ENTRY:{entry}')
    iy_raw, ix_raw = (scaled_float(initial_quote_y * 0.5, dy), scaled_float(initial_quote_y * 0.5 / p0, dx)) if entry == 'holding' else (scaled_float(initial_quote_y, dy), 0)
    init_nav = raw_to_human(iy_raw, dy) + raw_to_human(ix_raw, dx) * p0
    if _c_kernel.AVAILABLE and os.environ.get('DLMM_DISABLE_NATIVE') != '1' and forecast_fn is None:
        if (cd := ensure_segment_c_data(segment))['T'] >= 2 and (res_c := _c_kernel.replay_segment_c_wrap(
            cd, dx, dy, segment.bin_step, segment.anchor_price, _MODE_CODES[mode], ix_raw, iy_raw, init_nav, _c_kernel._cfg_vec(c),
            int(int(c['forecastHorizonSeconds']) == int(DEFAULTS['forecastHorizonSeconds'])), int(int(c['cooldownSeconds']) == int(DEFAULTS['cooldownSeconds'])), lut, _emp_paths, record_steps,
        )) is not None:
            sm, act_c, reg_c, rej, fvr, sa, sr, _, smk = res_c
            mk_k = ('nav_y', 'hodl_y', 'alpha_y', 'pnl_y', 'gross_fee_y', 'cost_y', 'il_inventory_y', 'ratio', 'drawdown_pct')
            slogs = [{'t': int(cd['snap_t'][i]), 'slot': int(cd['snap_slot'][i]), 'price': float(cd['snap_px'][i]), 'regime': _REG_NAMES[int(sr[i])], 'action': _ACT_NAMES[int(sa[i])], **{k: float(smk[i, j]) for j, k in enumerate(mk_k)}, **({'activeId': int(cd['snap_aid'][i]), 'reason': ''} if mode != 'no_lp' else {})} for i in range(int(cd['T']))] if record_steps else []
            return _mk_res(mode, c, init_nav, float(sm[0]), float(sm[1]), float(sm[2]), float(sm[3]), float(sm[4]), float(sm[5]), float(sm[6]), float(sm[7]), float(sm[8]), int(round(float(sm[9]))), int(round(float(sm[10]))), float(sm[11]), float(sm[12]), int(round(float(sm[13]))), {n: int(v) for n, v in zip(_ACT_NAMES, act_c) if v > 0}, rej, {n: int(v) for n, v in zip(_REG_NAMES, reg_c) if v > 0}, slogs, fvr, ['RUST_WARN'] * int(round(float(sm[14]))))
    ledger = PaperLedger(dx, dy, ix_raw, iy_raw, ix_raw, iy_raw, init_nav)
    model = new_state({'entry': entry, 'meme': raw_to_human(ix_raw, dx), 'sol': raw_to_human(iy_raw, dy), 'initialPrice': p0, 'pool': segment.pool, 'goal': 'balanced', 'allowDispose': False}, c)
    sx, sy, mk_s, max_a = 10.0 ** dx, 10.0 ** dy, int(c['markoutSeconds']), int(c['maxReferenceAge'])
    hor_s = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(c['binStepBps']))) ** 1.65))) if c['binStepBps'] <= 50 and int(c['forecastHorizonSeconds']) == int(DEFAULTS['forecastHorizonSeconds']) else int(c['forecastHorizonSeconds'])
    act_c, rej_c, reg_c, slogs, tir_s, alp_s, rb, st_att, pend, fvr, fq, hcap, prev = Counter(), Counter(), Counter(), [], 0, 0, 0, False, None, [], [], max(int(c['regimeLookback']) + 4, 160), first
    sw_i, p_sw, mb, ma, cth, cidh, estep, cemp = 0, [], [], [], [], [], -999, None
    for idx, snap in enumerate(snaps):
        p = float(snap.price_human)
        if idx > 0:
            ledger.update_on_snapshot(prev.bins, snap.bins)
        marks = ledger.mark_values(p)
        if ledger.is_open:
            alp_s, tir_s = alp_s + 1, tir_s + int(ledger.shares[0][0] <= snap.active_id <= ledger.shares[-1][0])
        scfg = c if snap.fee_bps is None and snap.protocol_share is None else {**c, 'feeBps': min(9999.0, float(snap.fee_bps)) if snap.fee_bps is not None else c['feeBps'], 'protocolShare': _clip(float(snap.protocol_share), 0.0, 1.0) if snap.protocol_share is not None else c['protocolShare']}
        while sw_i < len(segment.swaps) and segment.swaps[sw_i].slot <= snap.slot:
            sw, sw_i = segment.swaps[sw_i], sw_i + 1
            if sw.amount_in_raw > 0 and sw.amount_out_raw > 0 and (xa := (sw.amount_in_raw if sw.direction == 'X_TO_Y' else sw.amount_out_raw) / sx) > 0 and (ya := (sw.amount_out_raw if sw.direction == 'X_TO_Y' else sw.amount_in_raw) / sy) > 0:
                p_sw.append((sw.block_time + mk_s, sw.slot, sw.direction, ya / xa))
        r_sw = []
        for dd, ssl, sdir, pex in p_sw:
            if snap.t >= dd and snap.slot > ssl:
                if snap.t - dd <= max_a:
                    (mb if sdir == 'X_TO_Y' else ma).append((snap.t, (p - pex if sdir == 'X_TO_Y' else pex - p) / pex * 10000.0))
            else:
                r_sw.append((dd, ssl, sdir, pex))
        p_sw, mb, ma = r_sw, [x for x in mb if x[0] >= snap.t - 240], [x for x in ma if x[0] >= snap.t - 240]
        cth.append(snap.t)
        cidh.append(snap.active_id)
        if len(cth) >= 150 and snap.t - cth[0] >= hor_s + 1800 and idx - estep >= 24:
            estep = idx
            if (msi := bisect_left(cth, snap.t - hor_s)) >= 120 and len(ep := [(pv[-1], pv) for si in range(0, msi, max(1, msi // 160)) if (pv := [cidh[min(len(cth) - 1, bisect_left(cth, cth[si] + _js_round(hor_s * k / int(c['forecastSteps']))))] - cidh[si] for k in range(1, int(c['forecastSteps']) + 1)])]) >= 60:
                ep.sort(key=lambda x: x[0])
                cemp = [ep[min(len(ep) - 1, int(q * (len(ep) - 1)))][1] for q in (0.1, 0.3, 0.5, 0.7, 0.9)]
        ab, ar, araw, aok = snap.bins.get(snap.active_id), None, None, False
        if ab is not None and ab.liquidity_supply_raw > 0 and not ab.has_active_orders and (axv := ab.amount_x_raw / sx * p) + (ayv := ab.amount_y_raw / sy) > 0:
            ar, araw, aok = ayv / (axv + ayv), {'xRaw': ab.amount_x_raw, 'yRaw': ab.amount_y_raw, 'decimalsX': dx, 'decimalsY': dy}, True
        pfx, pfy, cfx, cfy = raw_to_human(ledger.pending_fee_x_raw, dx), raw_to_human(ledger.pending_fee_y_raw, dy), raw_to_human(ledger.claimed_fee_x_raw, dx), raw_to_human(ledger.claimed_fee_y_raw, dy)
        mbins = [{'id': bid, 'x': (bx := raw_to_human(sh * b.amount_x_raw // b.liquidity_supply_raw, dx)), 'y': (by := raw_to_human(sh * b.amount_y_raw // b.liquidity_supply_raw, dy)), 'liquidity': bx * _fast_price(scfg, lut, bid) + by} for bid, sh in ledger.shares if (b := snap.bins.get(bid)) and b.liquidity_supply_raw > 0]
        ed = snap.exit_depth_y if snap.exit_depth_y is not None else 0.0
        ref = {'valid': True, 'price': p, 'depth': float(ed), 'pools': [snap.pool], 'basis': 'TARGET_POOL', 'confidence': 'LOW', 'divergence': None, 'referenceDivergent': False, 'expiresAt': snap.t + scfg['maxReferenceAge']} if ed >= 0.0 else {'valid': False, 'reason': 'REFERENCE_UNAVAILABLE'}
        model.update({'wallet': {'x': raw_to_human(ledger.wallet_x_raw, dx), 'y': raw_to_human(ledger.wallet_y_raw, dy)}, 'pendingFees': {'x': pfx, 'y': pfy}, 'claimed': {'x': cfx, 'y': cfy}, 'feesEarned': {'x': cfx + pfx, 'y': cfy + pfy}, 'cost': raw_to_human(ledger.cost_y_raw, dy), 'rebalanceTurnover': raw_to_human(ledger.turnover_y_raw, dy), 'rebalances': ledger.rebalances, 'lastActionTime': ledger.last_action_time, 'bins': mbins, 'status': 'OPEN' if mbins else 'FLAT', 'lastTime': snap.t,
                      'poolBins': {bid: b.amount_x_raw / sx * _fast_price(scfg, lut, bid) + b.amount_y_raw / sy for bid, b in snap.bins.items() if b.amount_x_raw + b.amount_y_raw > 0},
                      'market': {'type': 'MARKET', 'id': f'snap:{snap.slot}', 't': snap.t, 'pool': snap.pool, 'references': [], 'paperTargetMode': True, 'targetReference': {'pool': snap.pool, 'price': p, 'depth': ed, 'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': snap.t, 'availableAt': snap.t}, 'exitDepth': snap.exit_depth_y, 'activeBinRatio': ar, 'activeBinRaw': araw, 'activeBinAllowed': aok, 'blockedBins': [bid for bid, b in snap.bins.items() if b.has_active_orders or b.liquidity_supply_raw <= 0 or b.array_version not in (2, 3)], 'empiricalBinPaths': _emp_paths or cemp, 'proxyMarkout': {'bid': {'count': len(mb), 'bps': sum(x[1] for x in mb) / len(mb) if mb else None}, 'ask': {'count': len(ma), 'bps': sum(x[1] for x in ma) / len(ma) if ma else None}}, 'tokenSafe': None, 'holderShare': None, 'holderOutflow': None, 'buyImbalance': snap.buy_imbalance, 'flowSol': snap.flow_y, 'flowWindowSeconds': snap.flow_window_seconds, 'ref': ref}})
        if ref['valid']:
            model['history'] = [*model['history'], model['market']][-hcap:]
        fvr.extend((pf, marks['gross_fee_y'] - bf) for dd, pf, bf in fq if snap.t >= dd)
        fq = [x for x in fq if snap.t < x[0]]
        g, rr = classify(model, scfg), risk(model, scfg, p)
        reg_c[g['regime']] += 1
        rb += int(bool(rr['violations']))
        if mode == 'no_lp':
            act_c['NO_LP'] += 1
            if record_steps:
                slogs.append({'t': snap.t, 'slot': snap.slot, 'price': p, 'regime': g['regime'], 'action': 'NO_LP', **marks})
            prev = snap
            continue
        awx, awy = ledger.wallet_x_raw + (ledger.principal_x_raw + ledger.pending_fee_x_raw if ledger.is_open else 0), ledger.wallet_y_raw + (ledger.principal_y_raw + ledger.pending_fee_y_raw if ledger.is_open else 0)
        _la = lambda at, pb=None, fr=0.5: ledger.apply_action(at, snap.bins, snap.active_id, snap.bins[snap.active_id].price_q64_raw, snap.t, scfg['operationCostSol'], scfg['minSolReserve'], scfg['maxBinShare'], scfg['maxRebalances'], scfg['maxTurnoverSol'], planned_bins=pb, reduce_fraction=fr)
        def _chk(row: dict[str, Any]) -> str | None:
            if not (al := row.get('allocation') or []):
                return 'EMPTY_DEPLOYMENT'
            try:
                map_human_bins_to_shares(snap.bins, snap.active_id, al, dx, dy, awx, awy, scfg['minSolReserve'], scfg['operationCostSol'], scfg['maxBinShare'])
                return None
            except LedgerError as exc:
                return str(exc)
        c_act, c_rsn = {'type': 'HOLD' if ledger.is_open else 'NO_LP'}, 'DEFAULT'
        if mode in ('spot', 'curve', 'bid_ask'):
            if not st_att and not ledger.is_open and market_admission(g):
                st_att = True
                cand = {'type': 'OPEN', 'label': f'static_{mode}', 'spec': {'shape': mode, 'width': 4, 'bidFraction': 0.5, 'askFraction': 0.7, 'active': 0.0, 'alphaBid': 0.5, 'alphaAsk': 0.5, 'skewBid': 0.0, 'skewAsk': 0.0}}
                ev = evaluate(model, scfg, cand, forecast(model, scfg, pre_regime=g) if forecast_fn is None else forecast_fn(model, scfg), precomputed_regime=g)
                if ev.get('feasible') and (err := _chk(ev)) is None:
                    try:
                        _la('OPEN', ev['allocation'])
                        c_act, c_rsn = cand, 'FIXED_BENCHMARK_OPEN'
                    except LedgerError as exc:
                        c_rsn = str(exc)
                        rej_c[c_rsn] += 1
                else:
                    c_rsn = str(err if ev.get('feasible') else ev.get('reason', 'STATIC_BLOCKED'))
                    rej_c[c_rsn] += 1
        elif (g['regime'] == 'STRESS' or 'HOLDER_CONCENTRATION' in g['flags'] or rr['violations']) and ledger.is_open:
            pend = None
            try:
                _la('REMOVE_AND_HOLD')
                c_act, c_rsn = {'type': 'REMOVE_AND_HOLD'}, 'HARD_RISK_OVERRIDE'
            except LedgerError as exc:
                rej_c[str(exc)] += 1
        else:
            dec = decide(model, scfg, 'adaptive', False, forecast_fn, _chk, True, precomputed_regime=g, precomputed_risk=rr)
            c_rsn = str(dec.get('reason', ''))
            for cdr in dec.get('candidates', ()):
                if not cdr.get('feasible') and cdr.get('reason'):
                    rej_c[str(cdr['reason'])] += 1
            act, at = dec['action'], dec['action']['type']
            if at in ('OPEN', 'REPOSITION', 'REDUCE', 'REMOVE_AND_HOLD'):
                if scfg['executionDelaySeconds'] <= 0 or (pend and pend['type'] == at and snap.slot > pend['slot'] and snap.t >= pend['t'] + scfg['executionDelaySeconds']):
                    pend, sel = None, dec.get('selected') or {}
                    try:
                        _la(at, sel.get('allocation'), float(act.get('fraction', 0.5)))
                        c_act = act
                        if (pf := sel.get('expectedFee')) is not None and at in ('OPEN', 'REPOSITION'):
                            fq.append((snap.t + int(dec.get('effectiveHorizonSeconds') or scfg['forecastHorizonSeconds']), float(pf), marks['gross_fee_y']))
                    except LedgerError as exc:
                        c_rsn = str(exc)
                        rej_c[c_rsn] += 1
                else:
                    if not pend or pend['type'] != at or snap.t - pend['t'] > 600:
                        pend = {'type': at, 'slot': snap.slot, 't': snap.t}
                    c_act, c_rsn = {'type': 'HOLD' if ledger.is_open else 'NO_LP'}, 'PAPER_ADAPTIVE_INTENT_PENDING'
            else:
                pend, c_act = None, act
        act_c[c_act['type']] += 1
        if record_steps:
            slogs.append({'t': snap.t, 'slot': snap.slot, 'activeId': snap.active_id, 'price': p, 'regime': g['regime'], 'action': c_act['type'], 'reason': c_rsn, **marks})
        prev = snap
    fm, ns = ledger.mark_values(float(snaps[-1].price_human)), len(snaps)
    return _mk_res(mode, c, init_nav, fm['nav_y'], fm['hodl_y'], fm['alpha_y'], fm['pnl_y'], fm['gross_fee_y'], fm['cost_y'], fm['il_inventory_y'], ledger.max_drawdown_pct * 100.0, ledger.max_drawdown_y, ledger.rebalances, ledger.entries, tir_s / ns * 100.0 if ns else 0.0, alp_s / ns * 100.0 if ns else 0.0, rb, dict(act_c), dict(rej_c), dict(reg_c), slogs, fvr, ledger.warnings)
