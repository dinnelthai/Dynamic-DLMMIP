"""Rust core C-ABI loader (libdlmm_core.so) and ctypes wrappers with CI fallback."""
from __future__ import annotations

import ctypes as ct
import os
from pathlib import Path
import threading
from typing import Any
import numpy as np

from .schemas import strict_int

_ERR_MAP = {
    101: 'REPOSITION_REQUIRES_POSITION', 102: 'REPOSITION_COOLDOWN', 103: 'REBALANCE_BUDGET', 104: 'reference required for action',
    105: 'insufficient SOL for cost', 106: 'OPEN requires flat position', 201: 'EMPTY_DEPLOYMENT',
    202: 'FORECAST_VOLUME_EVIDENCE_UNAVAILABLE', 203: 'FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE', 204: 'MARKET_ADMISSION',
    205: 'TOXIC_BID', 206: 'TOXIC_ASK', 401: 'SCENARIO_PATH_REFERENCE_UNAVAILABLE', 402: 'SCENARIO_END_REFERENCE_UNAVAILABLE',
    403: 'FROZEN_PATH_SHARE_LIMIT', 404: 'SCENARIO_EXECUTION_UNAVAILABLE', 501: 'PAPER_SHARE_DUST_OR_RANGE',
    502: 'BIN_NOT_OBSERVED_OR_DUPLICATE', 503: 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT', 504: 'PAPER_SHARE_ORDER_STATE',
    505: 'PAPER_SHARE_WRONG_SIDE', 506: 'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 507: 'PAPER_SHARE_LIMIT_OR_DUST',
    508: 'PAPER_SHARE_CONFIGURED_LIMIT', 509: 'EXACT_BUDGET_EXCEEDED', 510: 'INVALID_RESEARCH_AMOUNT',
    511: 'RAW_AMOUNT_OVERFLOW', 512: 'PAPER_SHARE_PRINCIPAL_DOMAIN', 601: 'REMOVE_REQUIRES_OPEN',
    602: 'PAPER_ADAPTIVE_COST_UNFUNDED', 603: 'PAPER_ADAPTIVE_REDUCE_FRACTION', 604: 'PAPER_ADAPTIVE_REDUCE_DUST',
    605: 'OPEN_REQUIRES_FLAT', 606: 'PAPER_ADAPTIVE_REPOSITION', 607: 'PAPER_ADAPTIVE_TURNOVER_OR_RESERVE',
    701: 'REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED',
}
_VIOL_NAMES = ((1, 'EXIT_CAPACITY'), (2, 'SOL_RESERVE'), (4, 'INVENTORY_QUANTITY'), (8, 'INVENTORY_RATIO'), (16, 'STRESS_LOSS'))
_CFG_KEYS = (
    'anchorPrice binStepBps maxInventoryRatio maxInventoryTokens minSolReserve maxLossSol stressDrop maxBinShare '
    'operationCostSol cooldownSeconds maxRebalances maxTurnoverSol maxReferenceAge lambda kappaSol targetRatio beta '
    'minImprovementSol uncertaintySol executionDelaySeconds feeBps protocolShare forecastSteps forecastHorizonSeconds '
    'markoutSeconds regimeLookback regimeMinObservations trendEfficiencyThreshold trendLogReturnThreshold '
    'stressLogReturnThreshold holderOutflowThreshold toxicMarkoutBps toxicMarkoutMinSamples minDepthSol maxHolderShare '
    'minFlowSol slippageBps').split()
_PI32, _PI64, _PU8, _PU64, _PF64 = ct.POINTER(ct.c_int32), ct.POINTER(ct.c_int64), ct.POINTER(ct.c_uint8), ct.POINTER(ct.c_uint64), ct.POINTER(ct.c_double)
_TYPES: dict[str, Any] = {'i32': ct.c_int32, 'i64': ct.c_int64, 'u8': ct.c_uint8, 'u64': ct.c_uint64, 'f64': ct.c_double,
                          'sz': ct.c_size_t, 'pi32': _PI32, 'pi64': _PI64, 'pu8': _PU8, 'pu64': _PU64, 'pf64': _PF64}
_mk_struct = lambda name, spec: type(name, (ct.Structure,), {'_fields_': [(k, _TYPES[t]) for tok in spec.split() for k, t in (tok.split(':'),)]})
SegmentViewC = _mk_struct('SegmentViewC', (
    't_len:i32 n_sw:i32 dx:i32 dy:i32 bin_step:i32 _pad:i32 anchor_price:f64 snap_t:pi64 snap_slot:pi64 snap_aid:pi32 '
    'snap_px:pf64 snap_ed:pf64 snap_fbps:pf64 snap_pshare:pf64 snap_flow:pf64 snap_fwin:pf64 snap_off:pi32 bin_id:pi32 '
    'bin_ax:pu64 bin_ay:pu64 bin_pq_lo:pu64 bin_pq_hi:pu64 bin_sup_lo:pu64 bin_sup_hi:pu64 bin_fgx_lo:pu64 bin_fgx_hi:pu64 '
    'bin_fgy_lo:pu64 bin_fgy_hi:pu64 bin_ver:pu8 bin_flags:pu8 sw_slot:pi64 sw_bt:pi64 sw_dir:pu8 sw_in:pu64 sw_out:pu64'))
_TYPES['psv'] = ct.POINTER(SegmentViewC)
ReplayCfgC = _mk_struct('ReplayCfgC', (
    'mode_code:i32 cfg_hor_def:i32 cfg_cd_def:i32 has_fixed_emp:i32 record_steps:i32 cfg_len:i32 lut_len:i32 '
    'fixed_emp_len:i32 ix_raw:u64 iy_raw:u64 init_nav:f64 cfg_all:pf64 lut:pf64 fixed_emp:pi32'))
ReplayOutputC = _mk_struct('ReplayOutputC', (
    'out_summary:pf64 out_act_cnt:pi32 out_reg_cnt:pi32 out_rej_codes:pi32 out_rej_vals:pi32 out_fvr_pairs:pf64 '
    'out_step_act:pi32 out_step_reg:pi32 out_step_rsn:pi32 out_step_marks:pf64'))
ScreenConfigsInputC = _mk_struct('ScreenConfigsInputC', (
    'n_segs:sz segs_ptr:psv n_cfgs:sz cfg_params:pf64 st_th_vec:pf64 cand_wx:pf64 cand_wy:pf64 lut:pf64 lut_len:sz '
    'entry_holding:i32 max_reb:i32 tox_min_samp:i32 _pad:i32 mk_sec:i64 max_age:i64 init_quote_y:f64 op_cost:f64 '
    'min_res:f64 max_share:f64 min_depth:f64 min_flow:f64 tox_bps:f64 out_agg:pf64'))
OracleWindowsInputC = _mk_struct('OracleWindowsInputC', (
    'n_segs:sz segs_ptr:psv entry_holding:i32 _pad:i32 win_sec:i64 init_quote_y:f64 op_cost:f64 max_bin_share:f64 min_res:f64 out_res:pf64'))
_SV_FIELDS, _DUMMY_I32, _TLS = tuple(SegmentViewC._fields_[7:]), np.zeros(1, dtype=np.int32), threading.local()

def _load_c_lib() -> ct.CDLL | None:
    if os.environ.get('DLMM_DISABLE_NATIVE') == '1' or os.environ.get('DLMMIP_DISABLE_C') == '1':
        return None
    repo = Path(__file__).resolve().parent.parent
    cands = [Path(p) for p in (os.environ.get('DLMM_NATIVE_LIB'),) if p] + [
        repo / 'rust_core' / 'target' / 'release' / 'libdlmm_core.so', Path(__file__).with_name('libdlmm_core.so'), repo / 'research' / 'native' / 'dlmm_core.node']
    for path in cands:
        if not path.is_file():
            continue
        try:
            lib = ct.CDLL(str(path), mode=os.RTLD_NOW)
            lib.rust_abi_version.argtypes, lib.rust_abi_version.restype = [], ct.c_uint32
            if int(lib.rust_abi_version()) != 1:
                continue
            for fn, atypes in (('rust_screen_configs', [ct.POINTER(ScreenConfigsInputC)]), ('rust_oracle_windows', [ct.POINTER(OracleWindowsInputC)]),
                               ('rust_replay_segment', [ct.POINTER(SegmentViewC), ct.POINTER(ReplayCfgC), ct.POINTER(ReplayOutputC)])):
                f = getattr(lib, fn)
                f.argtypes, f.restype = atypes, ct.c_int32
            return lib
        except Exception:
            continue
    return None

_LIB = _load_c_lib()
AVAILABLE = _LIB is not None
_ptr = lambda arr, pt: arr.ctypes.data_as(pt)
_cfg_vec = lambda c: np.array([float(c[k]) for k in _CFG_KEYS], dtype=np.float64)
_decode_err = lambda code: ','.join(n for b, n in _VIOL_NAMES if (code - 300) & b) if 300 < code < 400 else _ERR_MAP.get(code, f'ERR_{code}')
_seg_view = lambda cd, dx, dy, bs, anc: SegmentViewC(
    strict_int(cd['T'], 'T'), strict_int(cd['n_sw'], 'n_sw'), strict_int(dx, 'dx'), strict_int(dy, 'dy'),
    strict_int(bs, 'bin_step'), 0, float(anc), *(cd[k].ctypes.data_as(pt) for k, pt in _SV_FIELDS))
_seg_array = lambda meta: (SegmentViewC * len(meta))(*(_seg_view(*m) for m in meta))

def _get_replay_ws(T: int) -> tuple[np.ndarray, ...]:
    if (ws := getattr(_TLS, 'replay', None)) is None or ws[5].shape[0] < T:
        cap = max(64, T)
        ws = _TLS.replay = tuple(np.empty(sh, dtype=dt) for sh, dt in (
            (16, np.float64), (6, np.int32), (7, np.int32), (1024, np.int32), (1024, np.int32),
            ((cap, 2), np.float64), (cap, np.int32), (cap, np.int32), (cap, np.int32), ((cap, 9), np.float64)))
    return ws

def replay_segment_c_wrap(
    cd: dict[str, Any], dx: int, dy: int, bin_step: int, anchor: float, mode_code: int,
    ix_raw: int, iy_raw: int, init_nav: float, cfg_all: np.ndarray, cfg_hor_def: int, cfg_cd_def: int,
    lut: np.ndarray, emp_paths: list[list[int]] | None, record_steps: bool,
) -> tuple[Any, ...] | None:
    if _LIB is None:
        return None
    T, steps_i = int(cd['T']), int(cfg_all[22])
    has_emp = int(isinstance(emp_paths, list) and len(emp_paths) == 5 and all(isinstance(r, list) and r for r in emp_paths))
    emp_arr = np.array([[strict_int(r[min(i, len(r) - 1)], 'emp') for i in range(steps_i)] for r in emp_paths], dtype=np.int32).ravel() if has_emp else _DUMMY_I32
    os_, oa, or_, orc, orv, ofv, osa, osr, oss, osm = _get_replay_ws(max(1, T))
    for a in (os_, oa, or_):
        a.fill(0)
    sv = _seg_view(cd, dx, dy, bin_step, anchor)
    rcfg = ReplayCfgC(int(mode_code), int(cfg_hor_def), int(cfg_cd_def), has_emp, int(record_steps), int(cfg_all.shape[0]),
                      int(lut.shape[0]), int(emp_arr.shape[0]) if has_emp else 0, strict_int(ix_raw, 'ix_raw'),
                      strict_int(iy_raw, 'iy_raw'), float(init_nav), _ptr(cfg_all, _PF64), _ptr(lut, _PF64), _ptr(emp_arr, _PI32))
    rout = ReplayOutputC(_ptr(os_, _PF64), _ptr(oa, _PI32), _ptr(or_, _PI32), _ptr(orc, _PI32), _ptr(orv, _PI32),
                         _ptr(ofv, _PF64), _ptr(osa, _PI32), _ptr(osr, _PI32), _ptr(oss, _PI32), _ptr(osm, _PF64))
    if (rc_n := _LIB.rust_replay_segment(ct.byref(sv), ct.byref(rcfg), ct.byref(rout))) < 0:
        return None
    return (os_.copy(), oa.copy(), or_.copy(), {_decode_err(int(orc[i])): int(orv[i]) for i in range(rc_n)},
            [(float(ofv[i, 0]), float(ofv[i, 1])) for i in range(int(os_[15]))],
            osa[:T].copy(), osr[:T].copy(), oss[:T].copy(), osm[:T].copy())

def screen_configs_c_wrap(
    seg_meta: list[tuple[dict[str, Any], int, int, int, float]], lut: np.ndarray, cfg_params: np.ndarray,
    st_th_vec: np.ndarray, cand_wx: np.ndarray, cand_wy: np.ndarray, entry_holding: int,
    init_quote_y: float, op_cost: float, min_res: float, max_share: float, max_reb: int,
    min_depth: float, min_flow: float, tox_min_samp: int, tox_bps: float, mk_sec: int, max_age: int,
) -> np.ndarray | None:
    if _LIB is None or not seg_meta:
        return None
    B, out = int(st_th_vec.shape[0]), np.zeros((int(st_th_vec.shape[0]), 5), dtype=np.float64)
    inp = ScreenConfigsInputC(len(seg_meta), _seg_array(seg_meta), B, _ptr(cfg_params, _PF64), _ptr(st_th_vec, _PF64),
                              _ptr(cand_wx, _PF64), _ptr(cand_wy, _PF64), _ptr(lut, _PF64), int(lut.shape[0]), int(entry_holding),
                              int(max_reb), int(tox_min_samp), 0, int(mk_sec), int(max_age), float(init_quote_y), float(op_cost),
                              float(min_res), float(max_share), float(min_depth), float(min_flow), float(tox_bps), _ptr(out, _PF64))
    return out if _LIB.rust_screen_configs(ct.byref(inp)) >= 0 else None

def oracle_windows_c_wrap(
    seg_meta: list[tuple[dict[str, Any], int, int, int, float]], entry_holding: int, init_quote_y: float,
    op_cost: float, max_share: float, min_res: float, win_sec: int,
) -> np.ndarray | None:
    if _LIB is None or not seg_meta:
        return None
    out = np.zeros((len(seg_meta), 10), dtype=np.float64)
    inp = OracleWindowsInputC(len(seg_meta), _seg_array(seg_meta), int(entry_holding), 0, int(win_sec),
                              float(init_quote_y), float(op_cost), float(max_share), float(min_res), _ptr(out, _PF64))
    return out if _LIB.rust_oracle_windows(ct.byref(inp)) == 0 else None
