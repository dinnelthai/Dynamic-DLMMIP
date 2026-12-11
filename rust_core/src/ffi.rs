use std::ffi::{c_char, c_int, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::null_mut;
use std::slice;
use std::sync::OnceLock;

use crate::cockpit::{
    decode_bin_array, market_exit_depth_sol, quote_lp_deposit, quote_spot_swap, settle_position_bins,
    BINS_PER_ARRAY, BIN_ARRAY_DISC, MKT_BIN_STRIDE,
};
use crate::engine::{
    build_paper_ops, decide_batch_native, eval_candidates_core, ActiveRaw, BinRow, CAllocCtx, CBatchIO,
    EngineCfg, EvalInput, EvalOutput, EvalScalars, PlanCandidate, PoolView, PriceWin, ScenMeta,
};
use crate::math::{calc_bin_id, MAX_BINS};
use crate::replay::{oracle_windows_multi, replay_segment_core, screen_configs_multi, ReplayOut, SegmentView};

#[no_mangle]
pub extern "C" fn rust_abi_version() -> u32 { 1 }

#[inline]
unsafe fn sl<'a, T>(ptr: *const T, len: usize) -> Option<&'a [T]> {
    if len == 0 { return Some(&[]); }
    let bad = ptr.is_null() || (ptr as usize) % std::mem::align_of::<T>() != 0;
    if bad || len > (isize::MAX as usize) / std::mem::size_of::<T>().max(1) { None }
    else { Some(slice::from_raw_parts(ptr, len)) }
}

#[inline]
unsafe fn sl_mut<'a, T>(ptr: *mut T, len: usize) -> Option<&'a mut [T]> {
    if len == 0 { return Some(&mut []); }
    let bad = ptr.is_null() || (ptr as usize) % std::mem::align_of::<T>() != 0;
    if bad || len > (isize::MAX as usize) / std::mem::size_of::<T>().max(1) { None }
    else { Some(slice::from_raw_parts_mut(ptr, len)) }
}

#[repr(C)]
pub struct EvalT0BatchInputC {
    pub phase: i32, pub k_cnt: i32, pub s_cnt: i32, pub n_sbins: i32, pub has_pb: i32,
    pub pool_base_id: i32, pub pool_len: i32, pub vol_bad: i32, pub cov_bad: i32, pub adm_0: i32,
    pub tox_b0: i32, pub tox_a0: i32, pub use_c_alloc: i32, pub aid: i32, pub dx_dec: i32,
    pub dy_dec: i32, pub raw_base_id: i32, pub raw_len: i32, pub c_paper_forecast: i32,
    pub use_emp: i32, pub has_fw: i32, pub has_fs: i32, pub reg_code: i32, pub araw_dx: i32,
    pub araw_dy: i32, pub cfg_len: i32, pub lut_len: i32, pub ops_len: i32,
    pub araw_xr: u64, pub araw_yr: u64, pub flow_sol: f64, pub flow_win: f64, pub vol_v: f64,
    pub atypes: *const i32, pub plan_params: *const f64, pub wb_all: *const f64, pub wa_all: *const f64,
    pub s_scalars: *const f64, pub sb_ids: *const i32, pub sb_xy_liq: *const f64,
    pub m0_params: *const f64, pub m0_scen_params: *const f64, pub pool_ext: *const f64,
    pub pool_blocked: *const u8, pub alloc_u64: *const u64, pub raw_bins: *const u64,
    pub cfg: *const f64, pub lut: *const f64, pub emp_paths: *const i32, pub sc_step1: *const f64,
    pub sc_offsets: *mut i32, pub sc_lengths: *mut i32, pub all_ops: *mut f64,
    pub all_ops_cap: i32, pub norm_w: *mut f64, pub out_err: *mut i32, pub out_risk: *mut f64,
    pub out_st0: *mut f64, pub out_nbins: *mut i32, pub out_bins: *mut f64, pub out_scen: *mut f64,
    pub out_scores: *mut f64, pub out_off1: *mut i32,
}

#[repr(C)]
pub struct SegmentViewC {
    pub t_len: i32, pub n_sw: i32, pub dx: i32, pub dy: i32, pub bin_step: i32, pub _pad: i32,
    pub anchor_price: f64, pub snap_t: *const i64, pub snap_slot: *const i64, pub snap_aid: *const i32,
    pub snap_px: *const f64, pub snap_ed: *const f64, pub snap_fbps: *const f64, pub snap_pshare: *const f64,
    pub snap_flow: *const f64, pub snap_fwin: *const f64, pub snap_off: *const i32, pub bin_id: *const i32,
    pub bin_ax: *const u64, pub bin_ay: *const u64, pub bin_pq_lo: *const u64, pub bin_pq_hi: *const u64,
    pub bin_sup_lo: *const u64, pub bin_sup_hi: *const u64, pub bin_fgx_lo: *const u64,
    pub bin_fgx_hi: *const u64, pub bin_fgy_lo: *const u64, pub bin_fgy_hi: *const u64,
    pub bin_ver: *const u8, pub bin_flags: *const u8, pub sw_slot: *const i64, pub sw_bt: *const i64,
    pub sw_dir: *const u8, pub sw_in: *const u64, pub sw_out: *const u64,
}

#[repr(C)]
pub struct ReplayCfgC {
    pub mode_code: i32, pub cfg_hor_def: i32, pub cfg_cd_def: i32, pub has_fixed_emp: i32,
    pub record_steps: i32, pub cfg_len: i32, pub lut_len: i32, pub fixed_emp_len: i32,
    pub ix_raw: u64, pub iy_raw: u64, pub init_nav: f64, pub cfg_all: *const f64,
    pub lut: *const f64, pub fixed_emp: *const i32,
}

#[repr(C)]
pub struct ReplayOutputC {
    pub out_summary: *mut f64, pub out_act_cnt: *mut i32, pub out_reg_cnt: *mut i32,
    pub out_rej_codes: *mut i32, pub out_rej_vals: *mut i32, pub out_fvr_pairs: *mut f64,
    pub out_step_act: *mut i32, pub out_step_reg: *mut i32, pub out_step_rsn: *mut i32, pub out_step_marks: *mut f64,
}

#[repr(C)]
pub struct ScreenConfigsInputC {
    pub n_segs: usize, pub segs_ptr: *const SegmentViewC, pub n_cfgs: usize, pub cfg_params: *const f64,
    pub st_th_vec: *const f64, pub cand_wx: *const f64, pub cand_wy: *const f64, pub lut: *const f64,
    pub lut_len: usize, pub entry_holding: i32, pub max_reb: i32, pub tox_min_samp: i32, pub _pad: i32,
    pub mk_sec: i64, pub max_age: i64, pub init_quote_y: f64, pub op_cost: f64, pub min_res: f64,
    pub max_share: f64, pub min_depth: f64, pub min_flow: f64, pub tox_bps: f64, pub out_agg: *mut f64,
}

#[repr(C)]
pub struct OracleWindowsInputC {
    pub n_segs: usize, pub segs_ptr: *const SegmentViewC, pub entry_holding: i32, pub _pad: i32,
    pub win_sec: i64, pub init_quote_y: f64, pub op_cost: f64, pub max_bin_share: f64, pub min_res: f64,
    pub out_res: *mut f64,
}

unsafe fn lift_segment<'a>(s: &SegmentViewC) -> Option<SegmentView<'a>> {
    if s.t_len < 0 || s.n_sw < 0 || s.dx < 0 || s.dy < 0 { return None; }
    let (t_len, n_sw) = (s.t_len as usize, s.n_sw as usize);
    let snap_off = sl(s.snap_off, t_len + 1)?;
    let tb = (*snap_off.last()?).max(0) as usize;
    Some(SegmentView {
        t_len, n_sw, dx: s.dx as usize, dy: s.dy as usize, bin_step: s.bin_step, anchor_price: s.anchor_price,
        snap_t: sl(s.snap_t, t_len)?, snap_slot: sl(s.snap_slot, t_len)?, snap_aid: sl(s.snap_aid, t_len)?,
        snap_px: sl(s.snap_px, t_len)?, snap_ed: sl(s.snap_ed, t_len)?, snap_fbps: sl(s.snap_fbps, t_len)?,
        snap_pshare: sl(s.snap_pshare, t_len)?, snap_flow: sl(s.snap_flow, t_len)?, snap_fwin: sl(s.snap_fwin, t_len)?,
        snap_off, bin_id: sl(s.bin_id, tb)?, bin_ax: sl(s.bin_ax, tb)?, bin_ay: sl(s.bin_ay, tb)?,
        bin_pq_lo: sl(s.bin_pq_lo, tb)?, bin_pq_hi: sl(s.bin_pq_hi, tb)?, bin_sup_lo: sl(s.bin_sup_lo, tb)?,
        bin_sup_hi: sl(s.bin_sup_hi, tb)?, bin_fgx_lo: sl(s.bin_fgx_lo, tb)?, bin_fgx_hi: sl(s.bin_fgx_hi, tb)?,
        bin_fgy_lo: sl(s.bin_fgy_lo, tb)?, bin_fgy_hi: sl(s.bin_fgy_hi, tb)?, bin_ver: sl(s.bin_ver, tb)?,
        bin_flags: sl(s.bin_flags, tb)?, sw_slot: sl(s.sw_slot, n_sw)?, sw_bt: sl(s.sw_bt, n_sw)?,
        sw_dir: sl(s.sw_dir, n_sw)?, sw_in: sl(s.sw_in, n_sw)?, sw_out: sl(s.sw_out, n_sw)?,
    })
}

unsafe fn lift_segments<'a>(ptr: *const SegmentViewC, n: usize) -> Option<Vec<SegmentView<'a>>> {
    sl(ptr, n)?.iter().map(|s| lift_segment(s)).collect()
}

#[no_mangle]
pub unsafe extern "C" fn rust_eval_t0_batch(inp: *const EvalT0BatchInputC) -> i32 {
    if inp.is_null() { return -1; }
    catch_unwind(AssertUnwindSafe(|| {
        let p = &*inp;
        if p.k_cnt <= 0 || p.k_cnt > 64 || p.s_cnt <= 0 || p.s_cnt > 16 || p.n_sbins < 0 { return -1; }
        let (k_cnt, s_cnt, n_sbins) = (p.k_cnt as usize, p.s_cnt as usize, p.n_sbins as usize);
        let Some(cfg_s) = sl(p.cfg, p.cfg_len.max(0) as usize) else { return -1; };
        let Some(lut) = sl(p.lut, p.lut_len.max(0) as usize) else { return -1; };
        let mut cfg = EngineCfg::from_c_slice(cfg_s);
        let (Some(atypes), Some(pp), Some(wb), Some(wa)) = (
            sl(p.atypes, k_cnt), sl(p.plan_params, k_cnt * 5), sl(p.wb_all, k_cnt * 16), sl(p.wa_all, k_cnt * 16),
        ) else { return -1; };
        let (Some(s_sc), Some(sb_ids), Some(sb_xy), Some(m0p)) = (
            sl(p.s_scalars, 16), sl(p.sb_ids, n_sbins), sl(p.sb_xy_liq, n_sbins * 3), sl(p.m0_params, 10),
        ) else { return -1; };
        cfg.delay = s_sc[15];
        let pool_len = p.pool_len.max(0) as usize;
        let pool_view = if p.has_pb != 0 && pool_len > 0 {
            let Some(ext) = sl(p.pool_ext, pool_len) else { return -1; };
            PoolView::Slice { base_id: p.pool_base_id, ext, blocked: sl(p.pool_blocked, pool_len) }
        } else {
            PoolView::None
        };
        let (Some(out_err), Some(out_risk), Some(out_st0), Some(out_nbins), Some(out_bins)) = (
            sl_mut(p.out_err, k_cnt), sl_mut(p.out_risk, k_cnt * 10), sl_mut(p.out_st0, k_cnt * 11),
            sl_mut(p.out_nbins, k_cnt), sl_mut(p.out_bins, k_cnt * MAX_BINS * 4),
        ) else { return -1; };
        let (mut sbins, mut plans) = ([BinRow::default(); MAX_BINS], [PlanCandidate::default(); 96]);
        for i in 0..n_sbins.min(MAX_BINS) {
            sbins[i] = BinRow { id: sb_ids[i], x: sb_xy[i * 3], y: sb_xy[i * 3 + 1], liq: sb_xy[i * 3 + 2] };
        }
        for k in 0..k_cnt {
            plans[k] = PlanCandidate {
                atype: atypes[k], reduce_frac: pp[k * 5], width: pp[k * 5 + 1] as usize,
                bid_frac: pp[k * 5 + 2], ask_frac: pp[k * 5 + 3], active: pp[k * 5 + 4], ..Default::default()
            };
        }
        let m0s = if p.phase == 1 || p.phase == 2 {
            let Some(v) = sl(p.m0_scen_params, 6) else { return -1; };
            v
        } else {
            &[0.0; 6]
        };
        let (t0, p0) = if p.phase == 1 { (m0s[0], m0s[1]) } else { (m0p[0], m0p[1]) };
        let mid0 = calc_bin_id(cfg.anchor, cfg.step_bps, p0).unwrap_or(0);
        let pw = PriceWin::new(cfg.anchor, cfg.step_bps, mid0);
        let ar = ActiveRaw {
            has_abr: m0p[6] > 0.5, abr: m0p[7], act_allowed: m0p[8] > 0.5, has_araw: m0p[9] > 0.5,
            xr: p.araw_xr, yr: p.araw_yr, dx: p.araw_dx.max(0) as usize, dy: p.araw_dy.max(0) as usize,
        };
        let eval_inp = EvalInput {
            c: &cfg, eval_c: &cfg, pw: &pw, mid0, base_sc: EvalScalars::from_raw13(&s_sc[..13]),
            sbins: &sbins[..n_sbins.min(MAX_BINS)], base_x: s_sc[13], base_y: s_sc[14],
            bal_x: m0s[3], bal_y: m0s[4], base_nav: m0s[5], last_t: t0, m_t: t0, ref_px: p0,
            ref_valid: m0p[2] > 0.5, ref_exp: m0s[2], has_depth: m0p[3] > 0.5, depth: m0p[4],
            paper: m0p[5] > 0.5, reg: p.reg_code, fm: 0, prev_reg: p.reg_code, margin: 0.0,
            eff_cd: cfg.cooldown, rep_blocked: false, ar, pool: &pool_view,
            s1_adm: [true; 5], s1_tb: [false; 5], s1_ta: [false; 5], plans: &plans[..k_cnt],
        };
        let empty_fops = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let empty_sm = [ScenMeta::default(); 5];
        let c_alloc = if (p.phase == 0 || p.phase == 2) && p.use_c_alloc != 0 {
            let rl = p.raw_len.max(0) as usize;
            let (Some(au), Some(rb)) = (sl(p.alloc_u64, 5), sl(p.raw_bins, rl * 5)) else { return -1; };
            Some(CAllocCtx {
                aid: p.aid, dx: p.dx_dec.max(0) as usize, dy: p.dy_dec.max(0) as usize,
                alloc_u64: au, raw_base_id: p.raw_base_id, raw_len: rl, raw_bins: rb,
            })
        } else {
            None
        };
        let mut cio = CBatchIO {
            phase: 0, s_cnt, custom_wb: wb, custom_wa: wa, vol_bad: p.vol_bad != 0,
            cov_bad: p.cov_bad != 0, adm_0: p.adm_0 != 0, tox_b0: p.tox_b0 != 0, tox_a0: p.tox_a0 != 0,
            c_alloc, sc_step1: &[], sc_off: &[], sc_len: &[], all_ops: &[], norm_w: &[],
            out_err, out_risk, out_st0, out_nbins, out_bins, out_scen: &mut [], out_scores: &mut [],
        };
        let mut eval_out = EvalOutput::default_none();
        if p.phase == 0 || p.phase == 2 {
            eval_candidates_core(&eval_inp, &empty_fops, &empty_sm, Some(&mut cio), &mut eval_out);
            if p.c_paper_forecast != 0 && cio.out_err.iter().any(|&e| e == 0) {
                let (mut sc_off, mut sc_len, mut norm_w, mut off1) = ([0i32; 5], [0i32; 5], [0.0f64; 5], [0i32; 5]);
                let mut ops_buf = Vec::new();
                let emp = (p.use_emp != 0).then(|| sl(p.emp_paths, 5 * (cfg.f_steps.max(2) as usize))).flatten();
                let n_ops = build_paper_ops(
                    &cfg, lut, m0p[1], m0p[0], (p.has_fs != 0).then_some(p.flow_sol),
                    (p.has_fw != 0).then_some(p.flow_win), p.reg_code, p.vol_v, emp, &pool_view,
                    &mut sc_off, &mut sc_len, &mut norm_w, &mut off1, &mut ops_buf,
                );
                let cap = p.all_ops_cap.max(0) as usize;
                if (n_ops as usize) > cap { return -2; }
                let (Some(so), Some(sl_v), Some(nw), Some(o1), Some(ao)) = (
                    sl_mut(p.sc_offsets, 5), sl_mut(p.sc_lengths, 5), sl_mut(p.norm_w, 5),
                    sl_mut(p.out_off1, 5), sl_mut(p.all_ops, cap * 10),
                ) else { return -1; };
                so.copy_from_slice(&sc_off);
                sl_v.copy_from_slice(&sc_len);
                nw.copy_from_slice(&norm_w);
                o1.copy_from_slice(&off1);
                ao[..ops_buf.len()].copy_from_slice(&ops_buf);
            }
        }
        if p.phase == 1 || p.phase == 2 {
            let ops_cnt = if p.c_paper_forecast != 0 { p.all_ops_cap.max(p.ops_len) } else { p.ops_len };
            let (Some(s1), Some(so), Some(sl_v), Some(nw), Some(ao), Some(out_scen), Some(out_scores)) = (
                sl(p.sc_step1, s_cnt * 10), sl(p.sc_offsets, s_cnt), sl(p.sc_lengths, s_cnt),
                sl(p.norm_w, s_cnt), sl(p.all_ops, ops_cnt.max(0) as usize * 10),
                sl_mut(p.out_scen, k_cnt * s_cnt * 8), sl_mut(p.out_scores, k_cnt * 8),
            ) else { return -1; };
            (cio.phase, cio.sc_step1, cio.sc_off, cio.sc_len) = (1, s1, so, sl_v);
            (cio.norm_w, cio.all_ops, cio.out_scen, cio.out_scores) = (nw, ao, out_scen, out_scores);
            eval_candidates_core(&eval_inp, &empty_fops, &empty_sm, Some(&mut cio), &mut eval_out);
        }
        0
    })).unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn rust_replay_segment(
    seg_ptr: *const SegmentViewC, cfg_ptr: *const ReplayCfgC, out_ptr: *mut ReplayOutputC,
) -> i32 {
    if seg_ptr.is_null() || cfg_ptr.is_null() || out_ptr.is_null() { return -1; }
    catch_unwind(AssertUnwindSafe(|| {
        let (seg, c, o) = (lift_segment(&*seg_ptr)?, &*cfg_ptr, &*out_ptr);
        let cfg_all = sl(c.cfg_all, c.cfg_len.max(0) as usize)?;
        let lut = sl(c.lut, c.lut_len.max(0) as usize)?;
        let emp = (c.has_fixed_emp != 0).then(|| sl(c.fixed_emp, c.fixed_emp_len.max(0) as usize)).flatten();
        let (t_len, rec) = (seg.t_len, c.record_steps != 0);
        let mut rout = ReplayOut {
            summary: sl_mut(o.out_summary, 16)?, act_cnt: sl_mut(o.out_act_cnt, 6)?,
            reg_cnt: sl_mut(o.out_reg_cnt, 7)?, rej_codes: sl_mut(o.out_rej_codes, 1024)?,
            rej_vals: sl_mut(o.out_rej_vals, 1024)?, fvr_pairs: sl_mut(o.out_fvr_pairs, t_len * 2)?,
            step_act: if rec { sl_mut(o.out_step_act, t_len)? } else { &mut [] },
            step_reg: if rec { sl_mut(o.out_step_reg, t_len)? } else { &mut [] },
            step_rsn: if rec { sl_mut(o.out_step_rsn, t_len)? } else { &mut [] },
            step_marks: if rec { sl_mut(o.out_step_marks, t_len * 9)? } else { &mut [] },
        };
        Some(replay_segment_core(
            &seg, c.mode_code, c.ix_raw, c.iy_raw, c.init_nav, cfg_all,
            c.cfg_hor_def != 0, c.cfg_cd_def != 0, lut, emp, rec, &mut rout,
        ))
    })).ok().flatten().unwrap_or(-1)
}

#[no_mangle]
pub unsafe extern "C" fn rust_screen_configs(inp: *const ScreenConfigsInputC) -> i32 {
    if inp.is_null() { return -1; }
    catch_unwind(AssertUnwindSafe(|| {
        let p = &*inp;
        let (Some(segs), Some(cp), Some(st), Some(wx), Some(wy), Some(lut), Some(oa)) = (
            lift_segments(p.segs_ptr, p.n_segs), sl(p.cfg_params, p.n_cfgs * 10), sl(p.st_th_vec, p.n_cfgs),
            sl(p.cand_wx, 55 * 17), sl(p.cand_wy, 55 * 17), sl(p.lut, p.lut_len), sl_mut(p.out_agg, p.n_cfgs * 5),
        ) else { return -1; };
        screen_configs_multi(
            &segs, cp, st, wx, wy, lut, p.entry_holding != 0, p.init_quote_y, p.op_cost, p.min_res,
            p.max_share, p.max_reb, p.min_depth, p.min_flow, p.tox_min_samp, p.tox_bps, p.mk_sec, p.max_age, oa,
        )
    })).unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn rust_oracle_windows(inp: *const OracleWindowsInputC) -> i32 {
    if inp.is_null() { return -1; }
    catch_unwind(AssertUnwindSafe(|| {
        let p = &*inp;
        let Some(segs) = lift_segments(p.segs_ptr, p.n_segs) else { return -1; };
        let Some(out_res) = sl_mut(p.out_res, p.n_segs * 10) else { return -1; };
        oracle_windows_multi(
            &segs, p.entry_holding != 0, p.init_quote_y, p.op_cost, p.max_bin_share, p.min_res, p.win_sec, out_res,
        );
        0
    })).unwrap_or(-99)
}

type NapiEnv = *mut c_void;
type NapiValue = *mut c_void;
type NapiCbInfo = *mut c_void;
type NapiStatus = c_int;
type NapiCb = unsafe extern "C" fn(NapiEnv, NapiCbInfo) -> NapiValue;

#[repr(C)]
struct NapiProp {
    utf8name: *const c_char, name: NapiValue, method: Option<NapiCb>, getter: Option<NapiCb>,
    setter: Option<NapiCb>, value: NapiValue, attributes: u32, data: *mut c_void,
}

macro_rules! def_napi_api {
    ($($field:ident : $sym:literal => fn($($arg:ty),*) -> $ret:ty);+ $(;)?) => {
        #[derive(Clone, Copy)]
        struct NapiApi { $( $field: unsafe extern "C" fn($($arg),*) -> $ret, )+ }
        unsafe fn get_napi() -> Option<&'static NapiApi> {
            NAPI_API.get_or_init(|| Some(NapiApi { $( $field: sym($sym)?, )+ })).as_ref()
        }
    };
}

def_napi_api! {
    define_properties: c"napi_define_properties" => fn(NapiEnv, NapiValue, usize, *const NapiProp) -> NapiStatus;
    get_cb_info: c"napi_get_cb_info"
        => fn(NapiEnv, NapiCbInfo, *mut usize, *mut NapiValue, *mut NapiValue, *mut *mut c_void) -> NapiStatus;
    get_ta_info: c"napi_get_typedarray_info"
        => fn(NapiEnv, NapiValue, *mut c_int, *mut usize, *mut *mut c_void, *mut NapiValue, *mut usize) -> NapiStatus;
    get_buf_info: c"napi_get_buffer_info" => fn(NapiEnv, NapiValue, *mut *mut c_void, *mut usize) -> NapiStatus;
    is_buf: c"napi_is_buffer" => fn(NapiEnv, NapiValue, *mut bool) -> NapiStatus;
    is_ta: c"napi_is_typedarray" => fn(NapiEnv, NapiValue, *mut bool) -> NapiStatus;
    is_arr: c"napi_is_array" => fn(NapiEnv, NapiValue, *mut bool) -> NapiStatus;
    arr_len: c"napi_get_array_length" => fn(NapiEnv, NapiValue, *mut u32) -> NapiStatus;
    get_elem: c"napi_get_element" => fn(NapiEnv, NapiValue, u32, *mut NapiValue) -> NapiStatus;
    get_i32: c"napi_get_value_int32" => fn(NapiEnv, NapiValue, *mut i32) -> NapiStatus;
    get_f64: c"napi_get_value_double" => fn(NapiEnv, NapiValue, *mut f64) -> NapiStatus;
    typeof_v: c"napi_typeof" => fn(NapiEnv, NapiValue, *mut c_int) -> NapiStatus;
    mk_i32: c"napi_create_int32" => fn(NapiEnv, i32, *mut NapiValue) -> NapiStatus;
    mk_f64: c"napi_create_double" => fn(NapiEnv, f64, *mut NapiValue) -> NapiStatus;
    throw_err: c"napi_throw_error" => fn(NapiEnv, *const c_char, *const c_char) -> NapiStatus;
}

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}
static NAPI_API: OnceLock<Option<NapiApi>> = OnceLock::new();

unsafe fn sym<T>(n: &CStr) -> Option<T> {
    let p = dlsym(null_mut(), n.as_ptr());
    if p.is_null() { None } else { Some(std::mem::transmute_copy(&p)) }
}

trait TaTy { const TY: c_int; }
impl TaTy for f64 { const TY: c_int = 8; }
impl TaTy for i32 { const TY: c_int = 5; }

unsafe fn ta_ptr<T: TaTy>(api: &NapiApi, env: NapiEnv, val: NapiValue) -> Option<(*mut T, usize)> {
    let (mut ty, mut len, mut data, mut ab, mut off) = (0, 0, null_mut(), null_mut(), 0);
    if (api.get_ta_info)(env, val, &mut ty, &mut len, &mut data, &mut ab, &mut off) != 0 || ty != T::TY {
        None
    } else {
        Some((data as *mut T, len))
    }
}

unsafe fn ta<'a, T: TaTy>(api: &NapiApi, env: NapiEnv, val: NapiValue) -> Option<&'a [T]> {
    let (p, n) = ta_ptr::<T>(api, env, val)?;
    sl(p, n)
}

unsafe fn ta_mut<'a, T: TaTy>(api: &NapiApi, env: NapiEnv, val: NapiValue) -> Option<&'a mut [T]> {
    let (p, n) = ta_ptr::<T>(api, env, val)?;
    sl_mut(p, n)
}

unsafe fn buf_u8<'a>(api: &NapiApi, env: NapiEnv, val: NapiValue) -> Option<&'a [u8]> {
    let (mut is_b, mut is_t) = (false, false);
    if (api.is_buf)(env, val, &mut is_b) == 0 && is_b {
        let (mut d, mut n) = (null_mut(), 0);
        if (api.get_buf_info)(env, val, &mut d, &mut n) == 0 { return sl(d as *const u8, n); }
    }
    if (api.is_ta)(env, val, &mut is_t) == 0 && is_t {
        let (mut ty, mut n, mut d, mut ab, mut o) = (0, 0, null_mut(), null_mut(), 0);
        if (api.get_ta_info)(env, val, &mut ty, &mut n, &mut d, &mut ab, &mut o) == 0 && (0..=2).contains(&ty) {
            return sl(d as *const u8, n);
        }
    }
    None
}

unsafe fn is_nil(api: &NapiApi, env: NapiEnv, val: NapiValue) -> bool {
    let mut vt = 0;
    (api.typeof_v)(env, val, &mut vt) != 0 || vt <= 1
}

unsafe fn ret_i32(api: &NapiApi, env: NapiEnv, v: i32) -> NapiValue {
    let mut o = null_mut();
    (api.mk_i32)(env, v, &mut o);
    o
}

unsafe fn throw_nil(api: &NapiApi, env: NapiEnv, code: &CStr, msg: &CStr) -> NapiValue {
    (api.throw_err)(env, code.as_ptr(), msg.as_ptr());
    null_mut()
}

unsafe fn cb_args<const N: usize>(
    api: &NapiApi, env: NapiEnv, info: NapiCbInfo, min: usize, msg: &CStr,
) -> Option<(usize, [NapiValue; N])> {
    let (mut argv, mut argc) = ([null_mut(); N], N);
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), null_mut());
    if argc < min {
        (api.throw_err)(env, c"EINVAL".as_ptr(), msg.as_ptr());
        None
    } else {
        Some((argc, argv))
    }
}

unsafe fn dx_dy(api: &NapiApi, env: NapiEnv, argc: usize, a5: NapiValue, a6: NapiValue) -> (usize, usize) {
    let (mut dx, mut dy) = (6usize, 9usize);
    if argc >= 7 {
        let (mut x, mut y) = (6, 9);
        if (api.get_i32)(env, a5, &mut x) == 0 && x >= 0 { dx = x as usize; }
        if (api.get_i32)(env, a6, &mut y) == 0 && y >= 0 { dy = y as usize; }
    }
    (dx, dy)
}

unsafe fn napi_i32<const N: usize>(
    env: NapiEnv, info: NapiCbInfo, min: usize, msg: &CStr, f: impl FnOnce(&NapiApi, usize, [NapiValue; N]) -> i32,
) -> NapiValue {
    let Some(api) = get_napi() else { return null_mut(); };
    let Some((argc, argv)) = cb_args::<N>(api, env, info, min, msg) else { return null_mut(); };
    ret_i32(api, env, catch_unwind(AssertUnwindSafe(|| f(api, argc, argv))).unwrap_or(-99))
}

unsafe extern "C" fn napi_abi_version(env: NapiEnv, _i: NapiCbInfo) -> NapiValue {
    get_napi().map_or(null_mut(), |a| ret_i32(a, env, 1))
}

unsafe extern "C" fn napi_decide_batch(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    napi_i32::<8>(env, info, 7, c"decideBatch requires 7 arguments", |api, argc, a| {
        let (Some(cfg), Some(st), Some(bins), Some(hist), Some(pool), Some(of), Some(oi)) = (
            ta::<f64>(api, env, a[0]), ta::<f64>(api, env, a[1]), ta::<f64>(api, env, a[2]),
            ta::<f64>(api, env, a[3]), ta::<f64>(api, env, a[4]),
            ta_mut::<f64>(api, env, a[5]), ta_mut::<i32>(api, env, a[6]),
        ) else { return -1; };
        let emp = if argc >= 8 && !is_nil(api, env, a[7]) { ta::<i32>(api, env, a[7]).unwrap_or(&[]) } else { &[] };
        decide_batch_native(cfg, st, bins, hist, pool, emp, of, oi)
    })
}

unsafe extern "C" fn napi_decode_bin_array(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    let Some(api) = get_napi() else { return null_mut(); };
    let Some((argc, argv)) = cb_args::<7>(api, env, info, 5, c"decodeBinArray requires 5-7 arguments") else {
        return null_mut();
    };
    let Some(buf) = buf_u8(api, env, argv[0]) else {
        return throw_nil(api, env, c"INVALID_BIN_ARRAY_SIZE", c"INVALID_BIN_ARRAY_SIZE");
    };
    let exp_lb = if !is_nil(api, env, argv[1]) {
        match buf_u8(api, env, argv[1]).filter(|b| b.len() == 32) {
            Some(b) => Some(b.try_into().unwrap()),
            None => return throw_nil(api, env, c"EINVAL", c"expectedLbPair must be 32-byte Buffer"),
        }
    } else {
        None
    };
    let exp_idx = if !is_nil(api, env, argv[2]) {
        let mut v = 0.0;
        if (api.get_f64)(env, argv[2], &mut v) != 0 || !v.is_finite() {
            return throw_nil(api, env, c"EINVAL", c"expectedIndex must be finite number");
        }
        Some(v as i64)
    } else {
        None
    };
    let Some(out_hdr) = ta_mut::<f64>(api, env, argv[3]) else {
        return throw_nil(api, env, c"EINVAL", c"outHeaderF64 required");
    };
    let mut out_bins = (!is_nil(api, env, argv[4])).then(|| ta_mut::<f64>(api, env, argv[4])).flatten();
    let (dx, dy) = dx_dy(api, env, argc, argv[5], argv[6]);
    let res = catch_unwind(AssertUnwindSafe(|| {
        decode_bin_array(buf, Some(&BIN_ARRAY_DISC), exp_lb.as_ref(), exp_idx, dx, dy, out_bins.as_deref_mut())
    }));
    match res {
        Ok(Ok((index, ver))) => {
            if out_hdr.len() >= 3 { out_hdr[0..3].copy_from_slice(&[index as f64, ver as f64, BINS_PER_ARRAY as f64]); }
            ret_i32(api, env, 0)
        }
        Ok(Err(ec)) => {
            let msg = match ec {
                -1 => c"INVALID_BIN_ARRAY_SIZE", -2 => c"INVALID_BIN_ARRAY_DISC",
                -3 => c"UNSUPPORTED_BIN_ARRAY_VERSION", -4 => c"BIN_ARRAY_LB_PAIR_MISMATCH",
                -5 => c"BIN_ARRAY_INDEX_MISMATCH", _ => c"BIN_ARRAY_DECODE_FAILED",
            };
            throw_nil(api, env, msg, msg)
        }
        Err(_) => throw_nil(api, env, c"EPANIC", c"decodeBinArray panic"),
    }
}

unsafe extern "C" fn napi_decode_bin_arrays_batch(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    let Some(api) = get_napi() else { return null_mut(); };
    let Some((argc, argv)) = cb_args::<7>(api, env, info, 5, c"decodeBinArraysBatch requires 5-7 arguments") else {
        return null_mut();
    };
    let (mut is_arr, mut n_arr) = (false, 0u32);
    if (api.is_arr)(env, argv[0], &mut is_arr) != 0 || !is_arr {
        return throw_nil(api, env, c"EINVAL", c"buffers must be Array");
    }
    (api.arr_len)(env, argv[0], &mut n_arr);
    let exp_lb_all = (!is_nil(api, env, argv[1])).then(|| buf_u8(api, env, argv[1])).flatten();
    let exp_idx_all = (!is_nil(api, env, argv[2])).then(|| ta::<i32>(api, env, argv[2])).flatten();
    let (Some(out_bins), Some(out_meta)) = (ta_mut::<f64>(api, env, argv[3]), ta_mut::<i32>(api, env, argv[4])) else {
        return throw_nil(api, env, c"EINVAL", c"outBinsF64 and outMetaI32 required");
    };
    let ((dx, dy), stride, mut ok_cnt) = (dx_dy(api, env, argc, argv[5], argv[6]), BINS_PER_ARRAY * MKT_BIN_STRIDE, 0i32);
    for i in 0..(n_arr as usize) {
        if (i + 1) * 3 > out_meta.len() || (i + 1) * stride > out_bins.len() { break; }
        let mut elem = null_mut();
        if (api.get_elem)(env, argv[0], i as u32, &mut elem) != 0 {
            out_meta[i * 3] = -6;
            continue;
        }
        let Some(buf) = buf_u8(api, env, elem) else {
            out_meta[i * 3] = -6;
            continue;
        };
        let lb_sl: Option<[u8; 32]> = exp_lb_all.and_then(|a| {
            if a.len() == 32 { Some(a.try_into().unwrap()) }
            else if (i + 1) * 32 <= a.len() { Some(a[i * 32..(i + 1) * 32].try_into().unwrap()) }
            else { None }
        });
        let ei = exp_idx_all.and_then(|v| v.get(i).map(|&x| x as i64));
        let dst = &mut out_bins[i * stride..(i + 1) * stride];
        match decode_bin_array(buf, Some(&BIN_ARRAY_DISC), lb_sl.as_ref(), ei, dx, dy, Some(dst)) {
            Ok((idx, ver)) => {
                out_meta[i * 3..i * 3 + 3].copy_from_slice(&[0, idx as i32, ver as i32]);
                ok_cnt += 1;
            }
            Err(ec) => out_meta[i * 3..i * 3 + 3].copy_from_slice(&[ec, 0, 0]),
        }
    }
    ret_i32(api, env, ok_cnt)
}

unsafe extern "C" fn napi_quote_spot_swap(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    napi_i32::<4>(env, info, 4, c"quoteSpotSwap requires 4 arguments", |api, _, a| {
        match (ta::<f64>(api, env, a[0]), ta::<f64>(api, env, a[1]),
               ta_mut::<f64>(api, env, a[2]), ta_mut::<f64>(api, env, a[3])) {
            (Some(m), Some(p), Some(sw), Some(sum)) => quote_spot_swap(m, p, sw, sum),
            _ => -1,
        }
    })
}

unsafe extern "C" fn napi_quote_lp_deposit(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    napi_i32::<4>(env, info, 4, c"quoteLpDeposit requires 4 arguments", |api, _, a| {
        match (ta::<f64>(api, env, a[0]), ta::<f64>(api, env, a[1]),
               ta_mut::<f64>(api, env, a[2]), ta_mut::<f64>(api, env, a[3])) {
            (Some(m), Some(p), Some(ob), Some(sum)) => quote_lp_deposit(m, p, ob, sum),
            _ => -1,
        }
    })
}

unsafe extern "C" fn napi_settle_position_bins(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    napi_i32::<5>(env, info, 5, c"settlePositionBins requires 5 arguments", |api, _, a| {
        match (ta::<f64>(api, env, a[0]), ta::<f64>(api, env, a[1]), ta::<f64>(api, env, a[2]),
               ta_mut::<f64>(api, env, a[3]), ta_mut::<f64>(api, env, a[4])) {
            (Some(pos), Some(m), Some(p), Some(op), Some(sum)) => settle_position_bins(pos, m, p, op, sum),
            _ => -1,
        }
    })
}

unsafe extern "C" fn napi_market_exit_depth_sol(env: NapiEnv, info: NapiCbInfo) -> NapiValue {
    let Some(api) = get_napi() else { return null_mut(); };
    let Some((argc, argv)) = cb_args::<3>(api, env, info, 2, c"marketExitDepthSol requires 2-3 arguments") else {
        return null_mut();
    };
    let val = catch_unwind(AssertUnwindSafe(|| {
        let (Some(mkt), Some(params)) = (ta::<f64>(api, env, argv[0]), ta::<f64>(api, env, argv[1])) else {
            return 0.0;
        };
        let (eq, esol) = market_exit_depth_sol(mkt, params);
        if argc >= 3 && !is_nil(api, env, argv[2]) {
            if let Some(out) = ta_mut::<f64>(api, env, argv[2]) {
                if out.len() >= 2 { (out[0], out[1]) = (eq, esol); }
            }
        }
        esol
    })).unwrap_or(0.0);
    let mut out = null_mut();
    (api.mk_f64)(env, val, &mut out);
    out
}

#[no_mangle]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 { 8 }

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: NapiEnv, exports: NapiValue) -> NapiValue {
    let Some(api) = get_napi() else { return exports; };
    let pd = |name: &'static CStr, method: NapiCb| NapiProp {
        utf8name: name.as_ptr(), name: null_mut(), method: Some(method),
        getter: None, setter: None, value: null_mut(), attributes: 7, data: null_mut(),
    };
    let descs = [
        pd(c"abiVersion", napi_abi_version),
        pd(c"decideBatch", napi_decide_batch),
        pd(c"decodeBinArray", napi_decode_bin_array),
        pd(c"decodeBinArraysBatch", napi_decode_bin_arrays_batch),
        pd(c"quoteSpotSwap", napi_quote_spot_swap),
        pd(c"quoteLpDeposit", napi_quote_lp_deposit),
        pd(c"settlePositionBins", napi_settle_position_bins),
        pd(c"marketExitDepthSol", napi_market_exit_depth_sol),
    ];
    let _ = (api.define_properties)(env, exports, descs.len(), descs.as_ptr());
    exports
}
