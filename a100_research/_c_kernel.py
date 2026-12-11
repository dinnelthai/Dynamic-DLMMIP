"""Rust core C-ABI loader (libdlmm_core.so) and ctypes wrappers with CI fallback."""
from __future__ import annotations

import ctypes as ct
import math
import os
from pathlib import Path
import threading
from typing import Any, Callable
import numpy as np

from .schemas import is_finite_num, strict_int

_ERR_MAP = {
    101: 'REPOSITION_REQUIRES_POSITION', 102: 'REPOSITION_COOLDOWN', 103: 'REBALANCE_BUDGET',
    104: 'reference required for action', 105: 'insufficient SOL for cost', 106: 'OPEN requires flat position',
    201: 'EMPTY_DEPLOYMENT', 202: 'FORECAST_VOLUME_EVIDENCE_UNAVAILABLE',
    203: 'FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE', 204: 'MARKET_ADMISSION',
    205: 'TOXIC_BID', 206: 'TOXIC_ASK',
    401: 'SCENARIO_PATH_REFERENCE_UNAVAILABLE', 402: 'SCENARIO_END_REFERENCE_UNAVAILABLE',
    403: 'FROZEN_PATH_SHARE_LIMIT', 404: 'SCENARIO_EXECUTION_UNAVAILABLE',
    501: 'PAPER_SHARE_DUST_OR_RANGE', 502: 'BIN_NOT_OBSERVED_OR_DUPLICATE',
    503: 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT', 504: 'PAPER_SHARE_ORDER_STATE', 505: 'PAPER_SHARE_WRONG_SIDE',
    506: 'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 507: 'PAPER_SHARE_LIMIT_OR_DUST', 508: 'PAPER_SHARE_CONFIGURED_LIMIT',
    509: 'EXACT_BUDGET_EXCEEDED', 510: 'INVALID_RESEARCH_AMOUNT', 511: 'RAW_AMOUNT_OVERFLOW',
    512: 'PAPER_SHARE_PRINCIPAL_DOMAIN', 601: 'REMOVE_REQUIRES_OPEN', 602: 'PAPER_ADAPTIVE_COST_UNFUNDED',
    603: 'PAPER_ADAPTIVE_REDUCE_FRACTION', 604: 'PAPER_ADAPTIVE_REDUCE_DUST', 605: 'OPEN_REQUIRES_FLAT',
    606: 'PAPER_ADAPTIVE_REPOSITION', 607: 'PAPER_ADAPTIVE_TURNOVER_OR_RESERVE',
    701: 'REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED',
}
_VIOL_NAMES = (
    (1, 'EXIT_CAPACITY'), (2, 'SOL_RESERVE'), (4, 'INVENTORY_QUANTITY'), (8, 'INVENTORY_RATIO'), (16, 'STRESS_LOSS'),
)
_ATYPE_MAP = {'HOLD': 0, 'NO_LP': 0, 'REDUCE': 1, 'REMOVE_AND_HOLD': 2, 'OPEN': 3, 'REPOSITION': 4}
_CFG_KEYS = (
    'anchorPrice', 'binStepBps', 'maxInventoryRatio', 'maxInventoryTokens', 'minSolReserve', 'maxLossSol',
    'stressDrop', 'maxBinShare', 'operationCostSol', 'cooldownSeconds', 'maxRebalances', 'maxTurnoverSol',
    'maxReferenceAge', 'lambda', 'kappaSol', 'targetRatio', 'beta', 'minImprovementSol', 'uncertaintySol',
    'executionDelaySeconds', 'feeBps', 'protocolShare', 'forecastSteps', 'forecastHorizonSeconds',
    'markoutSeconds', 'regimeLookback', 'regimeMinObservations', 'trendEfficiencyThreshold',
    'trendLogReturnThreshold', 'stressLogReturnThreshold', 'holderOutflowThreshold', 'toxicMarkoutBps',
    'toxicMarkoutMinSamples', 'minDepthSol', 'maxHolderShare', 'minFlowSol', 'slippageBps',
)
_PI32, _PI64, _PU8, _PU64, _PF64 = (
    ct.POINTER(ct.c_int32), ct.POINTER(ct.c_int64), ct.POINTER(ct.c_uint8),
    ct.POINTER(ct.c_uint64), ct.POINTER(ct.c_double),
)


_TYPES: dict[str, Any] = {
    'i32': ct.c_int32, 'i64': ct.c_int64, 'u8': ct.c_uint8, 'u64': ct.c_uint64, 'f64': ct.c_double,
    'sz': ct.c_size_t, 'pi32': _PI32, 'pi64': _PI64, 'pu8': _PU8, 'pu64': _PU64, 'pf64': _PF64,
}


def _mk_struct(name: str, spec: str) -> type[ct.Structure]:
    fields = [(k, _TYPES[t]) for tok in spec.split() for k, t in (tok.split(':'),)]
    return type(name, (ct.Structure,), {'_fields_': fields})


EvalT0BatchInputC = _mk_struct('EvalT0BatchInputC', (
    'phase:i32 k_cnt:i32 s_cnt:i32 n_sbins:i32 has_pb:i32 pool_base_id:i32 pool_len:i32 vol_bad:i32 cov_bad:i32 '
    'adm_0:i32 tox_b0:i32 tox_a0:i32 use_c_alloc:i32 aid:i32 dx_dec:i32 dy_dec:i32 raw_base_id:i32 raw_len:i32 '
    'c_paper_forecast:i32 use_emp:i32 has_fw:i32 has_fs:i32 reg_code:i32 araw_dx:i32 araw_dy:i32 cfg_len:i32 '
    'lut_len:i32 ops_len:i32 araw_xr:u64 araw_yr:u64 flow_sol:f64 flow_win:f64 vol_v:f64 atypes:pi32 '
    'plan_params:pf64 wb_all:pf64 wa_all:pf64 s_scalars:pf64 sb_ids:pi32 sb_xy_liq:pf64 m0_params:pf64 '
    'm0_scen_params:pf64 pool_ext:pf64 pool_blocked:pu8 alloc_u64:pu64 raw_bins:pu64 cfg:pf64 lut:pf64 '
    'emp_paths:pi32 sc_step1:pf64 sc_offsets:pi32 sc_lengths:pi32 all_ops:pf64 all_ops_cap:i32 norm_w:pf64 '
    'out_err:pi32 out_risk:pf64 out_st0:pf64 out_nbins:pi32 out_bins:pf64 out_scen:pf64 out_scores:pf64 out_off1:pi32'
))
SegmentViewC = _mk_struct('SegmentViewC', (
    't_len:i32 n_sw:i32 dx:i32 dy:i32 bin_step:i32 _pad:i32 anchor_price:f64 snap_t:pi64 snap_slot:pi64 '
    'snap_aid:pi32 snap_px:pf64 snap_ed:pf64 snap_fbps:pf64 snap_pshare:pf64 snap_flow:pf64 snap_fwin:pf64 '
    'snap_off:pi32 bin_id:pi32 bin_ax:pu64 bin_ay:pu64 bin_pq_lo:pu64 bin_pq_hi:pu64 bin_sup_lo:pu64 '
    'bin_sup_hi:pu64 bin_fgx_lo:pu64 bin_fgx_hi:pu64 bin_fgy_lo:pu64 bin_fgy_hi:pu64 bin_ver:pu8 bin_flags:pu8 '
    'sw_slot:pi64 sw_bt:pi64 sw_dir:pu8 sw_in:pu64 sw_out:pu64'
))
_TYPES['psv'] = ct.POINTER(SegmentViewC)
ReplayCfgC = _mk_struct('ReplayCfgC', (
    'mode_code:i32 cfg_hor_def:i32 cfg_cd_def:i32 has_fixed_emp:i32 record_steps:i32 cfg_len:i32 lut_len:i32 '
    'fixed_emp_len:i32 ix_raw:u64 iy_raw:u64 init_nav:f64 cfg_all:pf64 lut:pf64 fixed_emp:pi32'
))
ReplayOutputC = _mk_struct('ReplayOutputC', (
    'out_summary:pf64 out_act_cnt:pi32 out_reg_cnt:pi32 out_rej_codes:pi32 out_rej_vals:pi32 out_fvr_pairs:pf64 '
    'out_step_act:pi32 out_step_reg:pi32 out_step_rsn:pi32 out_step_marks:pf64'
))
ScreenConfigsInputC = _mk_struct('ScreenConfigsInputC', (
    'n_segs:sz segs_ptr:psv n_cfgs:sz cfg_params:pf64 st_th_vec:pf64 cand_wx:pf64 cand_wy:pf64 lut:pf64 '
    'lut_len:sz entry_holding:i32 max_reb:i32 tox_min_samp:i32 _pad:i32 mk_sec:i64 max_age:i64 '
    'init_quote_y:f64 op_cost:f64 min_res:f64 max_share:f64 min_depth:f64 min_flow:f64 tox_bps:f64 out_agg:pf64'
))
OracleWindowsInputC = _mk_struct('OracleWindowsInputC', (
    'n_segs:sz segs_ptr:psv entry_holding:i32 _pad:i32 win_sec:i64 init_quote_y:f64 op_cost:f64 '
    'max_bin_share:f64 min_res:f64 out_res:pf64'
))
_SV_FIELDS = tuple(SegmentViewC._fields_[7:])
_DUMMY_U64, _DUMMY_I32, _DUMMY_F64 = np.zeros(5, dtype=np.uint64), np.zeros(1, dtype=np.int32), np.zeros(
    (1, 3), dtype=np.float64)
_TLS = threading.local()


def _load_c_lib() -> ct.CDLL | None:
    if os.environ.get('DLMM_DISABLE_NATIVE') == '1' or os.environ.get('DLMMIP_DISABLE_C') == '1':
        return None
    repo = Path(__file__).resolve().parent.parent
    cands = [Path(p) for p in (os.environ.get('DLMM_NATIVE_LIB'),) if p] + [
        repo / 'rust_core' / 'target' / 'release' / 'libdlmm_core.so',
        Path(__file__).with_name('libdlmm_core.so'),
        repo / 'research' / 'native' / 'dlmm_core.node',
    ]
    for path in cands:
        if not path.is_file():
            continue
        try:
            lib = ct.CDLL(str(path), mode=os.RTLD_NOW)
            lib.rust_abi_version.argtypes, lib.rust_abi_version.restype = [], ct.c_uint32
            if int(lib.rust_abi_version()) != 1:
                continue
            for fn, atype in (
                ('rust_eval_t0_batch', ct.POINTER(EvalT0BatchInputC)),
                ('rust_screen_configs', ct.POINTER(ScreenConfigsInputC)),
                ('rust_oracle_windows', ct.POINTER(OracleWindowsInputC)),
            ):
                f = getattr(lib, fn)
                f.argtypes, f.restype = [atype], ct.c_int32
            lib.rust_replay_segment.argtypes = [
                ct.POINTER(SegmentViewC), ct.POINTER(ReplayCfgC), ct.POINTER(ReplayOutputC),
            ]
            lib.rust_replay_segment.restype = ct.c_int32
            return lib
        except Exception:
            continue
    return None


_LIB = _load_c_lib()
AVAILABLE = _LIB is not None
_ptr = lambda arr, ptype: arr.ctypes.data_as(ptype)
_cfg_vec = lambda c: np.array([float(c[k]) for k in _CFG_KEYS], dtype=np.float64)


def _decode_err(code: int) -> str:
    if 300 < code < 400:
        return ','.join(n for bit, n in _VIOL_NAMES if (code - 300) & bit)
    return _ERR_MAP.get(code, f'ERR_{code}')


def _seg_view(cd: dict[str, Any], dx: int, dy: int, bin_step: int, anchor: float) -> SegmentViewC:
    return SegmentViewC(
        strict_int(cd['T'], 'T'), strict_int(cd['n_sw'], 'n_sw'), strict_int(dx, 'dx'), strict_int(dy, 'dy'),
        strict_int(bin_step, 'bin_step'), 0, float(anchor), *(cd[k].ctypes.data_as(pt) for k, pt in _SV_FIELDS),
    )


def _get_scratch(K: int, S: int, steps_i: int) -> tuple[np.ndarray, ...]:
    pool = getattr(_TLS, 'batch', None)
    if pool is None:
        pool = _TLS.batch = {}
    key, req_ops = (K, S), max(1024, 5 * steps_i * 64)
    hit = pool.get(key)
    if hit is None or hit[13].shape[0] < req_ops:
        ms = max(5, S)
        specs = ((16, np.float64), (10, np.float64), (37, np.float64), (K, np.int32), ((K, 10), np.float64),
                 ((K, 11), np.float64), (K, np.int32), ((K, 128, 4), np.float64), ((K, S, 8), np.float64),
                 ((K, 8), np.float64), (ms, np.int32), (ms, np.int32), (5, np.int32), ((req_ops, 10), np.float64),
                 ((ms, 10), np.float64), (6, np.float64), (ms, np.float64))
        hit = pool[key] = tuple(np.empty(sh, dtype=dt) for sh, dt in specs)
    return hit


def _get_replay_ws(T: int) -> tuple[np.ndarray, ...]:
    ws = getattr(_TLS, 'replay', None)
    if ws is None or ws[5].shape[0] < T:
        cap = max(64, T)
        specs = ((16, np.float64), (6, np.int32), (7, np.int32), (1024, np.int32), (1024, np.int32),
                 ((cap, 2), np.float64), (cap, np.int32), (cap, np.int32), (cap, np.int32), ((cap, 9), np.float64))
        ws = _TLS.replay = tuple(np.empty(sh, dtype=dt) for sh, dt in specs)
    return ws


def _pack_emp(emp_p: Any, steps_i: int) -> tuple[int, np.ndarray]:
    use_emp = int(isinstance(emp_p, list) and len(emp_p) == 5 and all(isinstance(r, list) and r for r in emp_p))
    arr = (np.array([[strict_int(r[min(i, len(r) - 1)], 'emp') for i in range(steps_i)] for r in emp_p],
                    dtype=np.int32) if use_emp else _DUMMY_I32)
    return (use_emp, arr)


def _alloc_rows(bk: np.ndarray, nb: int) -> list[dict[str, Any]]:
    return [{'id': int(bk[i, 0]), 'x': float(bk[i, 1]), 'y': float(bk[i, 2]), 'liquidity': float(bk[i, 3])}
            for i in range(nb)]


def evaluate_plans_c(
    s: dict[str, Any], c: dict[str, Any], unique_plans: list[dict[str, Any]], scenarios: list[dict[str, Any]],
    g: dict[str, Any], pre_fn: Callable[[list[dict[str, Any]]], str | None] | None, *,
    lut: np.ndarray, weights_fn: Callable[[int, str, float, float], tuple[float, ...]],
    fallback_eval_fn: Callable[..., dict[str, Any]],
    classify_fn: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]],
    market_admission_fn: Callable[[dict[str, Any]], bool], c_alloc_ctx: dict[str, Any] | None = None,
    compact_candidates: bool = False, c_paper_forecast: bool = False, plan_cache_key: Any = None,
) -> list[dict[str, Any]] | None:
    if _LIB is None or (not c_paper_forecast and len(scenarios) > 16) or len(s['bins']) > 128:
        return None
    m0 = s['market']
    p0, wx0, wy0 = float(m0['ref']['price']), float(s['wallet']['x']), float(s['wallet']['y'])
    pfx0, pfy0 = float(s['pendingFees']['x']), float(s['pendingFees']['y'])
    hold_x, hold_y = wx0 + pfx0 + sum(b['x'] for b in s['bins']), wy0 + pfy0 + sum(b['y'] for b in s['bins'])
    base = hold_x * p0 + hold_y
    if not math.isfinite(base) or base <= 0.0:
        return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_BASE_INVALID'} for a in unique_plans]
    results: list[dict[str, Any] | None] = [None] * len(unique_plans)
    batch_indices: list[int] = []
    for idx, act in enumerate(unique_plans):
        sp = act.get('spec')
        if act.get('acquireSol') or act['type'] not in _ATYPE_MAP or (
                sp is not None and strict_int(sp['width'], 'width') > 16):
            results[idx] = fallback_eval_fn(s, c, act, scenarios, pre_filter=pre_fn, precomputed_regime=g)
        else:
            batch_indices.append(idx)
    if not (K := len(batch_indices)):
        return results  # type: ignore[return-value]
    atypes, plan_params = np.empty(K, dtype=np.int32), np.zeros((K, 5), dtype=np.float64)
    wb_all, wa_all = np.zeros((K, 16), dtype=np.float64), np.zeros((K, 16), dtype=np.float64)
    for k, idx in enumerate(batch_indices):
        act = unique_plans[idx]
        atypes[k] = at = _ATYPE_MAP[act['type']]
        if at == 1:
            plan_params[k, 0] = float(act.get('fraction', 0.5))
        elif at in (3, 4):
            sp = act['spec']
            w = strict_int(sp['width'], 'width')
            plan_params[k, 1:] = w, float(sp['bidFraction']), float(sp['askFraction']), float(sp.get('active', 0.0))
            wb_all[k, :w] = weights_fn(w, sp['shape'], sp.get('alphaBid', 0.5), sp.get('skewBid', 0.0))
            wa_all[k, :w] = weights_fn(w, sp['shape'], sp.get('alphaAsk', 0.5), sp.get('skewAsk', 0.0))
    steps_i = strict_int(c['forecastSteps'], 'forecastSteps')
    (s_scalars, m0_t0, cfg_arr, out_err, out_risk, out_st0, out_nbins, out_bins,
     out_scen, out_scores, sc_offsets, sc_lengths, off1, all_ops_arr, sc_step1, m0_s, norm_w) = _get_scratch(
        K, 5 if c_paper_forecast else len(scenarios), steps_i)
    s_scalars[:] = (
        wx0, wy0, pfx0, pfy0, float(s['feesEarned']['x']), float(s['feesEarned']['y']), float(s['cost']),
        float(s['turnover']), float(s['rebalanceTurnover']), float(s['rebalances']), float(s['lastActionTime']),
        float(s['initialNav']), float(s['externalFlows']), float(s['baseline']['x']), float(s['baseline']['y']),
        float(c['executionDelaySeconds']))
    n_sbins = len(s['bins'])
    sb_ids = np.array([strict_int(b['id'], 'bin id') for b in s['bins']], dtype=np.int32) if n_sbins else _DUMMY_I32
    sb_xy_liq = (np.array([[float(b['x']), float(b['y']), float(b['liquidity'])] for b in s['bins']],
                          dtype=np.float64) if n_sbins else _DUMMY_F64)
    ed, abr, araw = m0.get('exitDepth'), m0.get('activeBinRatio'), m0.get('activeBinRaw')
    has_depth, has_abr, has_araw = (int(is_finite_num(ed) and ed >= 0.0), int(abr is not None and is_finite_num(abr)),
                                    int(araw is not None))
    xr, yr, dx, dy = ((strict_int(araw['xRaw'], 'xRaw'), strict_int(araw['yRaw'], 'yRaw'),
                       strict_int(araw['decimalsX'], 'decimalsX'), strict_int(araw['decimalsY'], 'decimalsY'))
                      if has_araw else (0, 0, 0, 0))
    is_paper = int(m0.get('paperTargetMode') is True)
    m0_t0[:] = (float(s['lastTime']), p0, int(bool(m0.get('ref', {}).get('valid'))), has_depth,
                float(ed) if has_depth else 0.0, is_paper, has_abr, float(abr) if has_abr else 0.0,
                int(m0.get('activeBinAllowed', True) is not False), has_araw)
    m0_s[:] = (float(m0['t']), p0, float(m0['ref']['expiresAt']), hold_x, hold_y, base)
    if c_alloc_ctx is not None and 'poolExt' in c_alloc_ctx:
        has_pb, pool_base_id, pool_len, pool_ext, pool_blocked = (
            strict_int(c_alloc_ctx['hasPb'], 'hasPb'), strict_int(c_alloc_ctx['baseId'], 'baseId'),
            strict_int(c_alloc_ctx['poolLen'], 'poolLen'), c_alloc_ctx['poolExt'], c_alloc_ctx['poolBlocked'])
    else:
        pb_dict = s.get('poolBins') or {}
        has_pb = int(bool(pb_dict))
        mid0 = int(math.floor(math.log(p0 / c['anchorPrice']) / math.log(1.0 + c['binStepBps'] / 10000.0) + 0.5))
        pool_base_id, pool_len = mid0 - 128, 257 if has_pb else 0
        pool_ext = np.zeros(max(1, pool_len), dtype=np.float64)
        pool_blocked = np.zeros(max(1, pool_len), dtype=np.uint8)
        if has_pb:
            blk = set(m0.get('blockedBins') or ()) if m0.get('blockedBinsSet') is None else m0['blockedBinsSet']
            for bid_k, ext_v in pb_dict.items():
                if 0 <= (off := strict_int(bid_k, 'poolBin id') - pool_base_id) < pool_len:
                    pool_ext[off], pool_blocked[off] = float(ext_v), int(bid_k in blk)
    use_c_alloc = int(c_alloc_ctx is not None and 'rawBins' in c_alloc_ctx)
    aid_c, dx_dec, dy_dec, alloc_u64, raw_base_id, raw_len, raw_bins = (
        (strict_int(c_alloc_ctx['aid'], 'aid'), strict_int(c_alloc_ctx['dx'], 'dx'),
         strict_int(c_alloc_ctx['dy'], 'dy'), c_alloc_ctx['allocParams'],
         strict_int(c_alloc_ctx['baseId'], 'baseId'), strict_int(c_alloc_ctx['poolLen'], 'poolLen'),
         c_alloc_ctx['rawBins']) if use_c_alloc else (0, 0, 0, _DUMMY_U64, 0, 0, _DUMMY_U64))
    vds = [v.get('volumeDiagnostic') for v in scenarios] if not is_paper else ()
    vol_bad = int(any(vd and (not vd.get('flowWindowSeconds') or vd.get('modeledVolumeSol', 0) <= 0) for vd in vds))
    cov_bad = int(any(vd and (vd.get('missingLiquiditySteps', 0) > 0 or vd.get('missingCrossedBins', 0) > 0)
                      for vd in vds))
    cfg_arr[:] = _cfg_vec(c)
    out_err.fill(0)
    fw_v, fs_v = m0.get('flowWindowSeconds'), m0.get('flowSol')
    has_fw, has_fs = int(is_finite_num(fw_v) and fw_v > 0), int(is_finite_num(fs_v))
    reg_code = 1 if g['regime'] == 'UPTREND' else (-1 if g['regime'] == 'DOWNTREND' else 0)
    vol_v = float(g['features'].get('volatility') or 0.02)
    if c_paper_forecast:
        S = 5
        use_emp, emp_arr = _pack_emp(m0.get('empiricalBinPaths'), steps_i)
        sc_names = ('emp_q0', 'emp_q1', 'emp_q2', 'emp_q3', 'emp_q4') if use_emp else (
            'range', 'up', 'down', 'whipsaw', 'stress')
        norm_w_list = [0.15, 0.225, 0.25, 0.225, 0.15] if use_emp else [0.3, 0.2, 0.2, 0.2, 0.1]
        ops_len_in, ops_buf = 0, all_ops_arr
        sc_off_v, sc_len_v, nw_v, s1_v = sc_offsets[:5], sc_lengths[:5], norm_w[:5], sc_step1[:5]
    else:
        S, use_emp, emp_arr = len(scenarios), 0, _DUMMY_I32
        raw_w = [float(sc['weight']) if is_finite_num(sc.get('weight')) and sc['weight'] > 0 else 1.0 / S
                 for sc in scenarios]
        ws_sum = sum(raw_w)
        norm_w_list, sc_names = [w / ws_sum for w in raw_w], [sc['name'] for sc in scenarios]
        if (pack := scenarios[0].get('_c_bundle')) is None or pack[0] != S:
            sc_off_v, sc_len_v, flat_ops, cur_off = sc_offsets[:S].copy(), sc_lengths[:S].copy(), [], 0
            for j, sc in enumerate(scenarios):
                c_ops = [(0.0, op[1], op[2], float(bool(op[3])), op[4], 0.0, 0.0, 0.0, 0.0, 0.0) if op[0] == 0
                         else (1.0, op[1], float(op[2]), op[3], op[4], op[5], op[6], op[7],
                               float(bool(op[8])), float(bool(op[9]))) for op in sc['_compiled']]
                sc_off_v[j], sc_len_v[j], cur_off = cur_off, len(c_ops), cur_off + len(c_ops)
                flat_ops.extend(c_ops)
            arr_ops = np.array(flat_ops, dtype=np.float64) if flat_ops else np.zeros((1, 10), dtype=np.float64)
            pack = scenarios[0]['_c_bundle'] = (S, sc_off_v, sc_len_v, arr_ops)
        _, sc_off_v, sc_len_v, ops_buf = pack
        ops_len_in, nw_v, s1_v = int(ops_buf.shape[0]), norm_w[:S], sc_step1[:S]
        nw_v[:] = norm_w_list
        s1_v.fill(0.0)
        if float(c['executionDelaySeconds']) > 0.0:
            for j, sc in enumerate(scenarios):
                t1, px1, val1, exp1, ev1, ref1 = sc['_compiled'][0][1:7]
                hist_tail = [*s['history'][-max(c['regimeLookback'], 64):], {**ev1, 'ref': ref1}]
                s1_reg = sc.get('_step1Regime') or classify_fn(
                    {**s, 'market': {**ev1, 'ref': ref1}, 'lastTime': t1, 'history': hist_tail}, c)
                ed1 = ev1.get('exitDepth')
                hd1 = int(is_finite_num(ed1) and ed1 >= 0.0)
                s1_v[j] = (t1, px1, float(bool(val1)), exp1, float(market_admission_fn(s1_reg)),
                           float(ed1) if hd1 else 0.0, float(hd1), float(ev1.get('paperTargetMode') is True),
                           float('TOXIC_BID' in s1_reg['flags']), float('TOXIC_ASK' in s1_reg['flags']))
    need_py_s1 = bool(c_paper_forecast and float(c['executionDelaySeconds']) > 0.0)
    inp = EvalT0BatchInputC(
        0 if need_py_s1 else 2, K, S, n_sbins, has_pb, pool_base_id, pool_len, vol_bad, cov_bad,
        int(market_admission_fn(g)), int('TOXIC_BID' in g['flags']), int('TOXIC_ASK' in g['flags']),
        use_c_alloc, aid_c, dx_dec, dy_dec, raw_base_id, raw_len, int(c_paper_forecast), use_emp,
        has_fw, has_fs, reg_code, dx, dy, 37, int(lut.shape[0]), ops_len_in, xr, yr,
        float(fs_v) if has_fs else 0.0, float(fw_v) if has_fw else 0.0, vol_v,
        _ptr(atypes, _PI32), _ptr(plan_params, _PF64), _ptr(wb_all, _PF64), _ptr(wa_all, _PF64),
        _ptr(s_scalars, _PF64), _ptr(sb_ids, _PI32), _ptr(sb_xy_liq, _PF64), _ptr(m0_t0, _PF64),
        _ptr(m0_s, _PF64), _ptr(pool_ext, _PF64), _ptr(pool_blocked, _PU8), _ptr(alloc_u64, _PU64),
        _ptr(raw_bins, _PU64), _ptr(cfg_arr, _PF64), _ptr(lut, _PF64), _ptr(emp_arr, _PI32),
        _ptr(s1_v, _PF64), _ptr(sc_off_v, _PI32), _ptr(sc_len_v, _PI32), _ptr(ops_buf, _PF64),
        int(all_ops_arr.shape[0]), _ptr(nw_v, _PF64), _ptr(out_err, _PI32), _ptr(out_risk, _PF64),
        _ptr(out_st0, _PF64), _ptr(out_nbins, _PI32), _ptr(out_bins, _PF64), _ptr(out_scen, _PF64),
        _ptr(out_scores, _PF64), _ptr(off1, _PI32))
    if _LIB.rust_eval_t0_batch(ct.byref(inp)) < 0:
        return None
    if need_py_s1 and np.any(out_err == 0):
        t1 = float(s['lastTime']) + float(c['forecastHorizonSeconds']) / steps_i
        exp1, s1_cache, full_h, min_keep = t1 + float(c['maxReferenceAge']), {}, s['history'], max(
            int(c['regimeLookback']), 64)
        hist_tail = [h for h in full_h if (t1 - float(h.get('t', t1))) <= 1800.0]
        if len(hist_tail) < min_keep:
            hist_tail = full_h[-min_keep:]
        for j in range(5):
            o1, px1 = int(off1[j]), float(ops_buf[sc_off_v[j], 2])
            if (adm_tup := s1_cache.get(o1)) is None:
                m1 = {**m0, 't': t1, 'ref': {'valid': bool(has_depth), 'price': px1,
                                            'depth': float(ed) if has_depth else 0.0, 'expiresAt': exp1}}
                rg1 = classify_fn({
                    'market': m1, 'lastTime': t1, 'history': [*hist_tail, m1], 'marks': s.get('marks', []),
                    'fills': s.get('fills', []), 'proxyMarkout': s.get('proxyMarkout'),
                    'lastRegime': s.get('lastRegime')}, c)
                adm_tup = s1_cache[o1] = (float(market_admission_fn(rg1)), float('TOXIC_BID' in rg1['flags']),
                                          float('TOXIC_ASK' in rg1['flags']))
            s1_v[j] = (t1, px1, float(has_depth), exp1, adm_tup[0], float(ed) if has_depth else 0.0,
                       float(has_depth), 1.0, adm_tup[1], adm_tup[2])
        inp.phase = 1
        if _LIB.rust_eval_t0_batch(ct.byref(inp)) < 0:
            return None
    custom_err: dict[int, str] = {}
    if not use_c_alloc and pre_fn is not None:
        for k in range(K):
            if out_err[k] == 0 and atypes[k] in (3, 4):
                if (err_s := pre_fn(_alloc_rows(out_bins[k], int(out_nbins[k])))) is not None:
                    out_err[k], custom_err[k] = 999, err_s
    for k, orig_idx in enumerate(batch_indices):
        act, ec = unique_plans[orig_idx], int(out_err[k])
        if ec != 0:
            results[orig_idx] = {'action': act, 'feasible': False,
                                 'reason': custom_err[k] if ec == 999 else _decode_err(ec)}
            continue
        sv, nb, bk = out_scores[k], int(out_nbins[k]), out_bins[k]
        if compact_candidates:
            sc_rows = ([{'name': sc_names[j], 'pnl': float(out_scen[k, j, 1]), 'weight': norm_w_list[j]}
                        for j in range(S)] if n_sbins > 0 else ())
            results[orig_idx] = {'action': act, 'feasible': True, 'utility': float(sv[0]),
                                 'expectedFee': float(sv[3]), 'scenarios': sc_rows,
                                 '_c_idx': k, '_c_nbins': nb, '_c_bins': bk[:nb].copy()}
            continue
        rk = out_risk[k]
        ex = ({'status': 'PROXY_ONLY', 'capacitySol': float(ed), 'currentInventoryMeme': float(rk[6]),
               'prospectiveInventoryMeme': float(rk[1]), 'currentNotionalSol': float(rk[6]) * p0,
               'prospectiveNotionalSol': float(rk[1]) * p0,
               'currentHeadroomSol': float(ed) - float(rk[6]) * p0, 'prospectiveHeadroomSol': float(rk[8])}
              if int(rk[9]) else {'status': 'UNAVAILABLE', 'capacitySol': None,
                                  'currentHeadroomSol': None, 'prospectiveHeadroomSol': None})
        results[orig_idx] = {
            'action': act, 'feasible': True, 'utility': float(sv[0]), 'expectedPnl': float(sv[1]),
            'expectedAlpha': float(sv[2]), 'expectedFee': float(sv[3]), 'expectedOperationCost': float(sv[4]),
            'cvar': float(sv[5]), 'alphaCvar': float(sv[6]), 'terminalCvar': float(sv[7]),
            'allocation': _alloc_rows(bk, nb),
            'scenarios': [{
                'name': sc_names[j], 'incrementalAlpha': float(out_scen[k, j, 0]), 'pnl': float(out_scen[k, j, 1]),
                'loss': float(out_scen[k, j, 2]), 'alphaLoss': float(out_scen[k, j, 3]),
                'terminalLoss': float(out_scen[k, j, 4]), 'ratio': float(out_scen[k, j, 5]),
                'fee': float(out_scen[k, j, 6]), 'cost': float(out_scen[k, j, 7]), 'weight': norm_w_list[j],
            } for j in range(S)],
            'risk': {'bid': float(rk[0]), 'postX': float(rk[1]), 'postY': float(rk[2]), 'worstRatio': float(rk[3]),
                     'stressLoss': float(rk[4]), 'stressedValue': float(rk[5]), 'exitExposure': ex, 'violations': []},
        }
    return results  # type: ignore[return-value]


def replay_segment_c_wrap(
    cd: dict[str, Any], dx: int, dy: int, bin_step: int, anchor: float, mode_code: int,
    ix_raw: int, iy_raw: int, init_nav: float, cfg_all: np.ndarray, cfg_hor_def: int, cfg_cd_def: int,
    lut: np.ndarray, emp_paths: list[list[int]] | None, record_steps: bool,
) -> tuple[Any, ...] | None:
    if _LIB is None:
        return None
    T = int(cd['T'])
    has_emp, emp_mat = _pack_emp(emp_paths, int(cfg_all[22]))
    emp_arr = emp_mat.ravel() if has_emp else _DUMMY_I32
    out_sum, out_act, out_reg, out_rcd, out_rvl, out_fvr, out_sa, out_sr, out_ss, out_sm = _get_replay_ws(max(1, T))
    for a in (out_sum, out_act, out_reg):
        a.fill(0)
    sv = _seg_view(cd, dx, dy, bin_step, anchor)
    rcfg = ReplayCfgC(
        int(mode_code), int(cfg_hor_def), int(cfg_cd_def), has_emp, int(record_steps), int(cfg_all.shape[0]),
        int(lut.shape[0]), int(emp_arr.shape[0]) if has_emp else 0, strict_int(ix_raw, 'ix_raw'),
        strict_int(iy_raw, 'iy_raw'), float(init_nav), _ptr(cfg_all, _PF64), _ptr(lut, _PF64), _ptr(emp_arr, _PI32))
    rout = ReplayOutputC(
        _ptr(out_sum, _PF64), _ptr(out_act, _PI32), _ptr(out_reg, _PI32), _ptr(out_rcd, _PI32),
        _ptr(out_rvl, _PI32), _ptr(out_fvr, _PF64), _ptr(out_sa, _PI32), _ptr(out_sr, _PI32),
        _ptr(out_ss, _PI32), _ptr(out_sm, _PF64))
    if (rc_n := _LIB.rust_replay_segment(ct.byref(sv), ct.byref(rcfg), ct.byref(rout))) < 0:
        return None
    rej = {_decode_err(int(out_rcd[i])): int(out_rvl[i]) for i in range(rc_n)}
    fvr = [(float(out_fvr[i, 0]), float(out_fvr[i, 1])) for i in range(int(out_sum[15]))]
    return (out_sum.copy(), out_act.copy(), out_reg.copy(), rej, fvr,
            out_sa[:T].copy(), out_sr[:T].copy(), out_ss[:T].copy(), out_sm[:T].copy())


_seg_array = lambda meta: (SegmentViewC * len(meta))(*(_seg_view(cd, dx, dy, bs, anc) for cd, dx, dy, bs, anc in meta))


def screen_configs_c_wrap(
    seg_meta: list[tuple[dict[str, Any], int, int, int, float]], lut: np.ndarray, cfg_params: np.ndarray,
    st_th_vec: np.ndarray, cand_wx: np.ndarray, cand_wy: np.ndarray, entry_holding: int,
    init_quote_y: float, op_cost: float, min_res: float, max_share: float, max_reb: int,
    min_depth: float, min_flow: float, tox_min_samp: int, tox_bps: float, mk_sec: int, max_age: int,
) -> np.ndarray | None:
    if _LIB is None or not seg_meta:
        return None
    B, out_agg = int(st_th_vec.shape[0]), np.zeros((int(st_th_vec.shape[0]), 5), dtype=np.float64)
    inp = ScreenConfigsInputC(
        len(seg_meta), _seg_array(seg_meta), B, _ptr(cfg_params, _PF64), _ptr(st_th_vec, _PF64),
        _ptr(cand_wx, _PF64), _ptr(cand_wy, _PF64), _ptr(lut, _PF64), int(lut.shape[0]), int(entry_holding),
        int(max_reb), int(tox_min_samp), 0, int(mk_sec), int(max_age), float(init_quote_y), float(op_cost),
        float(min_res), float(max_share), float(min_depth), float(min_flow), float(tox_bps), _ptr(out_agg, _PF64))
    return out_agg if _LIB.rust_screen_configs(ct.byref(inp)) >= 0 else None


def oracle_windows_c_wrap(
    seg_meta: list[tuple[dict[str, Any], int, int, int, float]], entry_holding: int, init_quote_y: float,
    op_cost: float, max_share: float, min_res: float, win_sec: int,
) -> np.ndarray | None:
    if _LIB is None or not seg_meta:
        return None
    out_res = np.zeros((len(seg_meta), 10), dtype=np.float64)
    inp = OracleWindowsInputC(
        len(seg_meta), _seg_array(seg_meta), int(entry_holding), 0, int(win_sec), float(init_quote_y),
        float(op_cost), float(max_share), float(min_res), _ptr(out_res, _PF64))
    return out_res if _LIB.rust_oracle_windows(ct.byref(inp)) == 0 else None
