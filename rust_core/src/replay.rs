#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::sync::OnceLock;
use crate::engine::{
    apply_candidate_core, build_candidates_for_mode, calc_risk_pw, check_c_alloc, classify_core,
    eval_candidates_core, gen_paper_fops, ActiveRaw, BinRow, CAllocCtx, EngineCfg, EvalInput,
    EvalOutput, EvalScalars, PlanCandidate, PoolView, PriceWin, ScenMeta, SimState,
    FLAG_HOLDER_CONC, FLAG_TOXIC_ASK, FLAG_TOXIC_BID, REG_DEAD, REG_DOWNTREND, REG_HEALTHY,
    REG_STRESS, REG_UNKNOWN, REG_UPTREND,
};
use crate::math::{
    ckpt_fee_u128, js_round, mul_div_u128, prop_share_u128, scaled_float_u64, shape_weights, u128_to_human,
    MAX_BINS, POW10_F64, Q64, Q64_F,
};

pub const ACT_NO_LP: i32 = 0;
pub const ACT_HOLD: i32 = 1;
pub const ACT_REDUCE: i32 = 2;
pub const ACT_REM: i32 = 3;
pub const ACT_OPEN: i32 = 4;
pub const ACT_REPOS: i32 = 5;

pub struct SegmentView<'a> {
    pub t_len: usize, pub n_sw: usize, pub dx: usize, pub dy: usize, pub bin_step: i32, pub anchor_price: f64,
    pub snap_t: &'a [i64], pub snap_slot: &'a [i64], pub snap_aid: &'a [i32], pub snap_px: &'a [f64],
    pub snap_ed: &'a [f64], pub snap_fbps: &'a [f64], pub snap_pshare: &'a [f64], pub snap_flow: &'a [f64],
    pub snap_fwin: &'a [f64], pub snap_off: &'a [i32], pub bin_id: &'a [i32], pub bin_ax: &'a [u64],
    pub bin_ay: &'a [u64], pub bin_pq_lo: &'a [u64], pub bin_pq_hi: &'a [u64], pub bin_sup_lo: &'a [u64],
    pub bin_sup_hi: &'a [u64], pub bin_fgx_lo: &'a [u64], pub bin_fgx_hi: &'a [u64],
    pub bin_fgy_lo: &'a [u64], pub bin_fgy_hi: &'a [u64], pub bin_ver: &'a [u8], pub bin_flags: &'a [u8],
    pub sw_slot: &'a [i64], pub sw_bt: &'a [i64], pub sw_dir: &'a [u8], pub sw_in: &'a [u64], pub sw_out: &'a [u64],
}

#[inline(always)]
fn find_bin_idx(bids: &[i32], o0: usize, o1: usize, tgt: i32) -> Option<usize> {
    if o0 >= o1 { return None; }
    let est = tgt - bids[o0];
    if est >= 0 && o0 + (est as usize) < o1 && bids[o0 + (est as usize)] == tgt { return Some(o0 + est as usize); }
    bids[o0..o1].binary_search(&tgt).ok().map(|i| o0 + i)
}
#[inline(always)] fn u128_lohi(lo: u64, hi: u64) -> u128 { ((hi as u128) << 64) | (lo as u128) }

#[inline(always)]
fn step_deltas(seg: &SegmentView, ia: usize, ib: usize) -> Option<(u128, u128, u128, u128)> {
    if seg.bin_ver[ia] != seg.bin_ver[ib] { return None; }
    let (pqa, pqb) = (u128_lohi(seg.bin_pq_lo[ia], seg.bin_pq_hi[ia]), u128_lohi(seg.bin_pq_lo[ib], seg.bin_pq_hi[ib]));
    if pqa != pqb || pqa == 0 || (seg.bin_flags[ia] & 2) == 0 || (seg.bin_flags[ib] & 2) == 0 { return None; }
    let (s0, s1) = (u128_lohi(seg.bin_sup_lo[ia], seg.bin_sup_hi[ia]), u128_lohi(seg.bin_sup_lo[ib], seg.bin_sup_hi[ib]));
    let (axg, bxg) = (u128_lohi(seg.bin_fgx_lo[ia], seg.bin_fgx_hi[ia]), u128_lohi(seg.bin_fgx_lo[ib], seg.bin_fgx_hi[ib]));
    let (ayg, byg) = (u128_lohi(seg.bin_fgy_lo[ia], seg.bin_fgy_hi[ia]), u128_lohi(seg.bin_fgy_lo[ib], seg.bin_fgy_hi[ib]));
    (s0 > 0 && s1 > 0 && bxg >= axg && byg >= ayg).then(|| (s0, s1, bxg - axg, byg - ayg))
}

#[derive(Clone, Copy, Default)] struct LedShare { bid: i32, share: u128, gx: u128, gy: u128 }

fn calc_principal_u128(sh: &[LedShare], seg: &SegmentView, c0: usize, c1: usize) -> Result<(u128, u128), i32> {
    let (mut px, mut py) = (0u128, 0u128);
    for it in sh {
        let idx = find_bin_idx(seg.bin_id, c0, c1, it.bid).ok_or(1)?;
        if (seg.bin_flags[idx] & 7) != 7 { return Err(1); }
        let s = u128_lohi(seg.bin_sup_lo[idx], seg.bin_sup_hi[idx]);
        if s == 0 || it.share > s / 10 { return Err(2); }
        px = px.checked_add(mul_div_u128(it.share, seg.bin_ax[idx] as u128, s).ok_or(2)?).ok_or(2)?;
        py = py.checked_add(mul_div_u128(it.share, seg.bin_ay[idx] as u128, s).ok_or(2)?).ok_or(2)?;
    }
    Ok((px, py))
}

#[derive(Clone)]
struct PaperLedger {
    dx: usize, dy: usize, wx_r: u128, wy_r: u128, bx_r: u128, by_r: u128, px_r: u128, py_r: u128,
    pfx_r: u128, pfy_r: u128, fcx_r: u128, fcy_r: u128, cfx_r: u128, cfy_r: u128, cost_r: u128, turn_r: u128,
    rebalances: i32, entries: i32, last_act_t: i64, init_nav: f64, peak_nav: f64, max_dd_pct: f64, max_dd_y: f64,
    sh: [LedShare; MAX_BINS], n_sh: usize,
}
impl PaperLedger {
    fn new(dx: usize, dy: usize, ix: u64, iy: u64, init_nav: f64) -> Self {
        Self {
            dx, dy, wx_r: ix as u128, wy_r: iy as u128, bx_r: ix as u128, by_r: iy as u128,
            px_r: 0, py_r: 0, pfx_r: 0, pfy_r: 0, fcx_r: 0, fcy_r: 0, cfx_r: 0, cfy_r: 0, cost_r: 0, turn_r: 0,
            rebalances: 0, entries: 0, last_act_t: -1_000_000_000_000, init_nav, peak_nav: init_nav,
            max_dd_pct: 0.0, max_dd_y: 0.0, sh: [LedShare::default(); MAX_BINS], n_sh: 0,
        }
    }
    fn marks(&mut self, p: f64) -> (f64, f64, f64, f64, f64, f64, f64, f64, f64) {
        let (tx, ty) = (u128_to_human(self.wx_r + self.px_r + self.pfx_r, self.dx), u128_to_human(self.wy_r + self.py_r + self.pfy_r, self.dy));
        let (nav, hodl) = (tx * p + ty, u128_to_human(self.bx_r, self.dx) * p + u128_to_human(self.by_r, self.dy));
        let (gf, cost) = (u128_to_human(self.cfx_r + self.pfx_r, self.dx) * p + u128_to_human(self.cfy_r + self.pfy_r, self.dy), u128_to_human(self.cost_r, self.dy));
        self.peak_nav = self.peak_nav.max(nav);
        let dd_y = (self.peak_nav - nav).max(0.0);
        let dd_p = if self.peak_nav > 1e-12 { dd_y / self.peak_nav } else { 0.0 };
        (self.max_dd_y, self.max_dd_pct) = (self.max_dd_y.max(dd_y), self.max_dd_pct.max(dd_p));
        (tx, ty, nav, hodl, gf, nav - hodl, nav - self.init_nav, cost, dd_p)
    }
    fn release_all(&mut self, seg: &SegmentView, c0: usize, c1: usize) -> (u128, u128) {
        let (rx, ry) = calc_principal_u128(&self.sh[..self.n_sh], seg, c0, c1).unwrap_or((self.px_r, self.py_r));
        (self.wx_r, self.wy_r) = (self.wx_r.saturating_add(rx).saturating_add(self.pfx_r), self.wy_r.saturating_add(ry).saturating_add(self.pfy_r));
        (self.cfx_r, self.cfy_r) = (self.cfx_r.saturating_add(self.pfx_r), self.cfy_r.saturating_add(self.pfy_r));
        (self.px_r, self.py_r, self.pfx_r, self.pfy_r, self.fcx_r, self.fcy_r, self.n_sh) = (0, 0, 0, 0, 0, 0, 0);
        (rx, ry)
    }
    fn update_snap(&mut self, seg: &SegmentView, p0: usize, p1: usize, c0: usize, c1: usize, warn_cnt: &mut i32) {
        if self.n_sh == 0 { return; }
        let Ok((px, py)) = calc_principal_u128(&self.sh[..self.n_sh], seg, c0, c1) else { *warn_cnt += 1; return; };
        (self.px_r, self.py_r) = (px, py);
        let (mut next_g, mut fx_tot, mut fy_tot) = ([(0u128, 0u128); MAX_BINS], 0u128, 0u128);
        for i in 0..self.n_sh {
            let it = self.sh[i];
            let step = (|| -> Option<(u128, u128, u128, u128)> {
                let (ia, ib) = (find_bin_idx(seg.bin_id, p0, p1, it.bid)?, find_bin_idx(seg.bin_id, c0, c1, it.bid)?);
                let (s0, s1, dfgx, dfgy) = step_deltas(seg, ia, ib)?;
                if it.share == 0 || it.share > s0 / 10 || it.share > s1 / 10 { return None; }
                let (sum, den) = (s0.checked_add(s1)?, s0.checked_add(s1)?.checked_add(it.share.checked_mul(2)?)?);
                let (ngx, ngy) = (it.gx.checked_add(mul_div_u128(dfgx, sum, den)?)?, it.gy.checked_add(mul_div_u128(dfgy, sum, den)?)?);
                Some((ngx, ngy, ckpt_fee_u128(it.share, ngx)?, ckpt_fee_u128(it.share, ngy)?))
            })();
            let Some((ngx, ngy, fx, fy)) = step else { *warn_cnt += 1; return; };
            let (Some(nfx), Some(nfy)) = (fx_tot.checked_add(fx), fy_tot.checked_add(fy)) else { *warn_cnt += 1; return; };
            (fx_tot, fy_tot, next_g[i]) = (nfx, nfy, (ngx, ngy));
        }
        for i in 0..self.n_sh { (self.sh[i].gx, self.sh[i].gy) = next_g[i]; }
        (self.pfx_r, self.pfy_r) = (self.fcx_r.saturating_add(fx_tot), self.fcy_r.saturating_add(fy_tot));
    }
    #[allow(clippy::too_many_arguments)]
    fn apply_action(
        &mut self, at: i32, aid: i32, pq64: u128, t: i64, cfg: &EngineCfg, pbins: &[BinRow],
        red_frac: f64, seg: &SegmentView, c0: usize, c1: usize,
    ) -> Result<(), i32> {
        if at == ACT_NO_LP || at == ACT_HOLD { return Ok(()); }
        let c_raw = scaled_float_u64(cfg.op_cost, self.dy, true).map_err(|e| if e == -2 { 511 } else { 510 })? as u128;
        if at == ACT_REM {
            if self.n_sh == 0 { return Err(601); }
            if c_raw > self.wy_r { return Err(602); }
            (self.wy_r, self.cost_r, self.last_act_t) = (self.wy_r - c_raw, self.cost_r.saturating_add(c_raw), t);
            let (rx, ry) = self.release_all(seg, c0, c1);
            self.turn_r = self.turn_r.saturating_add(ry).saturating_add(mul_div_u128(rx, pq64, Q64).unwrap_or(0));
            return Ok(());
        }
        let bak = self.clone();
        let res = (|| -> Result<(), i32> {
            if at == ACT_REDUCE {
                if self.n_sh == 0 || !(red_frac > 0.0 && red_frac < 1.0) { return Err(603); }
                let keep = 1_000_000_000 - scaled_float_u64(red_frac, 9, false).map_err(|_| 510)? as u128;
                let mut nn = 0usize;
                for i in 0..self.n_sh {
                    let it = self.sh[i];
                    let ns = (it.share / 1_000_000_000) * keep + ((it.share % 1_000_000_000) * keep) / 1_000_000_000;
                    if ns > 0 { (self.sh[nn], nn) = (LedShare { bid: it.bid, share: ns, gx: 0, gy: 0 }, nn + 1); }
                }
                if nn == 0 { return Err(604); }
                self.n_sh = nn;
                let (rx, ry) = calc_principal_u128(&self.sh[..nn], seg, c0, c1).map_err(|_| 604)?;
                if c_raw > self.wy_r { return Err(602); }
                let (dxr, dyr) = (self.px_r.saturating_sub(rx), self.py_r.saturating_sub(ry));
                (self.wy_r, self.wx_r, self.cost_r) = (self.wy_r - c_raw + dyr, self.wx_r.saturating_add(dxr), self.cost_r.saturating_add(c_raw));
                (self.px_r, self.py_r, self.fcx_r, self.fcy_r, self.last_act_t) = (rx, ry, self.pfx_r, self.pfy_r, t);
                self.turn_r = self.turn_r.saturating_add(dyr).saturating_add(mul_div_u128(dxr, pq64, Q64).unwrap_or(0));
                return Ok(());
            }
            if pbins.is_empty() || pbins.len() > MAX_BINS { return Err(201); }
            let reentry = at == ACT_OPEN && self.entries > 0;
            if at == ACT_OPEN && (self.n_sh > 0 || (reentry && self.rebalances >= cfg.max_reb)) { return Err(605); }
            if at == ACT_REPOS && (self.n_sh == 0 || self.rebalances >= cfg.max_reb) { return Err(606); }
            if c_raw > self.wy_r { return Err(602); }
            let res_raw = scaled_float_u64(cfg.min_sol_res, self.dy, true).map_err(|_| 510)? as u128;
            let cap_raw = scaled_float_u64(cfg.max_bin_share, 9, false).map_err(|_| 510)?;
            let max_turn_raw = scaled_float_u64(cfg.max_turn, self.dy, false).map_err(|_| 510)? as u128;
            (self.wy_r, self.cost_r) = (self.wy_r - c_raw, self.cost_r.saturating_add(c_raw));
            let (rx, ry) = if at == ACT_REPOS { self.release_all(seg, c0, c1) } else { (0, 0) };
            let (mut dep_x, mut dep_y, mut dust_x, mut dust_y, mut px_sum, mut py_sum) = (0u128, 0, 0, 0, 0, 0);
            let (mut new_sh, mut new_n, mut prev_id, mut has_prev) = ([LedShare::default(); MAX_BINS], 0usize, i32::MIN, false);
            for b in pbins {
                if has_prev && b.id <= prev_id { return Err(502); }
                (has_prev, prev_id) = (true, b.id);
                let idx = find_bin_idx(seg.bin_id, c0, c1, b.id).ok_or(502)?;
                let (dx_r, dy_r) = (scaled_float_u64(b.x, self.dx, false).map_err(|_| 510)?, scaled_float_u64(b.y, self.dy, false).map_err(|_| 510)?);
                let (sh, ox, oy) = prop_share_u128(
                    b.id, aid, seg.bin_ax[idx], seg.bin_ay[idx], u128_lohi(seg.bin_sup_lo[idx], seg.bin_sup_hi[idx]),
                    dx_r, dy_r, cap_raw, (seg.bin_flags[idx] & 4) != 0, (seg.bin_flags[idx] & 3) == 3,
                )?;
                (dep_x, dep_y, px_sum, py_sum) = (dep_x + dx_r as u128, dep_y + dy_r as u128, px_sum + ox as u128, py_sum + oy as u128);
                (dust_x, dust_y) = (dust_x + (dx_r - ox) as u128, dust_y + (dy_r - oy) as u128);
                (new_sh[new_n], new_n) = (LedShare { bid: b.id, share: sh, gx: 0, gy: 0 }, new_n + 1);
            }
            if dep_x > self.wx_r || dep_y.saturating_add(res_raw) > self.wy_r { return Err(509); }
            let add_turn = if !(at == ACT_OPEN && !reentry) {
                ry + mul_div_u128(rx, pq64, Q64).unwrap_or(0) + dep_y + mul_div_u128(dep_x, pq64, Q64).unwrap_or(0)
            } else { 0 };
            if self.turn_r.saturating_add(add_turn) > max_turn_raw { return Err(607); }
            (self.wx_r, self.wy_r) = (self.wx_r - dep_x + dust_x, self.wy_r - dep_y + dust_y);
            self.sh[..new_n].copy_from_slice(&new_sh[..new_n]);
            (self.n_sh, self.px_r, self.py_r, self.turn_r) = (new_n, px_sum, py_sum, self.turn_r.saturating_add(add_turn));
            if at == ACT_REPOS || reentry { self.rebalances += 1; }
            (self.entries, self.last_act_t) = (self.entries + 1, t);
            Ok(())
        })();
        if res.is_err() { *self = bak; }
        res
    }
}

struct MarkoutTracker { sw_cur: usize, pend: Vec<(i64, i64, u8, f64)>, mat_b: Vec<(i64, f64)>, mat_a: Vec<(i64, f64)> }
impl MarkoutTracker {
    fn new() -> Self { Self { sw_cur: 0, pend: Vec::with_capacity(32), mat_b: Vec::with_capacity(32), mat_a: Vec::with_capacity(32) } }
    #[allow(clippy::too_many_arguments)]
    fn update(&mut self, seg: &SegmentView, t_now: i64, sl_now: i64, p: f64, mk_sec: i64, max_age: i64, sx_f: f64, sy_f: f64) {
        while self.sw_cur < seg.n_sw && seg.sw_slot[self.sw_cur] <= sl_now {
            let si = self.sw_cur;
            if seg.sw_in[si] > 0 && seg.sw_out[si] > 0 && seg.sw_dir[si] <= 1 {
                let d = seg.sw_dir[si];
                let xa = (if d == 0 { seg.sw_in[si] } else { seg.sw_out[si] } as f64) / sx_f;
                let ya = (if d == 0 { seg.sw_out[si] } else { seg.sw_in[si] } as f64) / sy_f;
                if xa > 0.0 && ya > 0.0 { self.pend.push((seg.sw_bt[si] + mk_sec, seg.sw_slot[si], d, ya / xa)); }
            }
            self.sw_cur += 1;
        }
        self.pend.retain(|&(due, sl, d, pex)| {
            if t_now >= due && sl_now > sl {
                if t_now - due <= max_age {
                    let bps = (if d == 0 { p - pex } else { pex - p }) / pex * 10000.0;
                    if d == 0 { self.mat_b.push((t_now, bps)); } else { self.mat_a.push((t_now, bps)); }
                }
                false
            } else { true }
        });
        self.mat_b.retain(|&(t, _)| t >= t_now - 240);
        self.mat_a.retain(|&(t, _)| t >= t_now - 240);
    }
}

pub struct ReplayOut<'a> {
    pub summary: &'a mut [f64], pub act_cnt: &'a mut [i32], pub reg_cnt: &'a mut [i32],
    pub rej_codes: &'a mut [i32], pub rej_vals: &'a mut [i32], pub fvr_pairs: &'a mut [f64],
    pub step_act: &'a mut [i32], pub step_reg: &'a mut [i32], pub step_rsn: &'a mut [i32], pub step_marks: &'a mut [f64],
}

#[allow(clippy::too_many_arguments)]
fn update_emp_paths(ct: &[i64], cid: &[i32], t_now: i64, idx: i32, hor: f64, steps: usize, emp_step: &mut i32, out: &mut Option<Vec<i32>>) {
    if ct.len() < 150 || t_now - ct[0] < (hor as i64) + 1800 || idx - *emp_step < 24 { return; }
    *emp_step = idx;
    let msi = ct.partition_point(|&x| x < t_now - (hor as i64));
    if msi < 120 { return; }
    let mut ep = Vec::with_capacity(200);
    for si in (0..msi).step_by((msi / 160).max(1)) {
        if ep.len() >= 200 { break; }
        let path: Vec<i32> = (1..=steps).map(|k| cid[ct.partition_point(|&x| x < ct[si] + js_round(hor * (k as f64) / (steps as f64)) as i64).min(ct.len() - 1)] - cid[si]).collect();
        ep.push((path[steps - 1], path));
    }
    if ep.len() >= 60 {
        ep.sort_by_key(|x| x.0);
        let mut flat = Vec::with_capacity(5 * steps);
        for q in [0.1f64, 0.3, 0.5, 0.7, 0.9] { flat.extend_from_slice(&ep[((q * ((ep.len() - 1) as f64)) as usize).min(ep.len() - 1)].1); }
        *out = Some(flat);
    }
}

fn fill_raw_bins_win(seg: &SegmentView, c0: usize, c1: usize, aid: i32, raw_bins: &mut [u64; 33 * 5]) -> i32 {
    raw_bins.fill(0);
    let base = aid - 16;
    let lo = c0 + seg.bin_id[c0..c1].partition_point(|&id| id < base);
    for bi in lo..c1 {
        let bid = seg.bin_id[bi];
        if bid > aid + 16 { break; }
        let o = ((bid - base) as usize) * 5;
        let fl = seg.bin_flags[bi];
        raw_bins[o] = seg.bin_ax[bi];
        raw_bins[o + 1] = seg.bin_ay[bi];
        raw_bins[o + 2] = seg.bin_sup_lo[bi];
        raw_bins[o + 3] = seg.bin_sup_hi[bi];
        raw_bins[o + 4] = 1 | if (fl & 4) != 0 { 2 } else { 0 } | if (fl & 3) == 3 { 4 } else { 0 };
    }
    base
}

fn make_alloc_u64(awx: u128, awy: u128, dy: usize, cfg: &EngineCfg) -> Option<[u64; 5]> {
    let res_raw = scaled_float_u64(cfg.min_sol_res, dy, true).ok()?;
    let cost_raw = scaled_float_u64(cfg.op_cost, dy, true).ok()?;
    let cap_raw = scaled_float_u64(cfg.max_bin_share, 9, false).ok()?;
    Some([awx.min(u64::MAX as u128) as u64, awy.min(u64::MAX as u128) as u64, res_raw, cost_raw, cap_raw])
}

#[allow(clippy::too_many_arguments)]
fn fill_pool_slice(
    seg: &SegmentView, c0: usize, c1: usize, aid: i32, p: f64, sx_f: f64, sy_f: f64,
    pw: &PriceWin, p_ext_s: &mut [f64; 161], p_blk_s: &mut [u8; 161],
    p_ids_v: &mut Vec<i32>, p_ext_v: &mut Vec<f64>, p_blk_v: &mut Vec<u8>,
) -> (bool, ActiveRaw, u128, bool) {
    let pool_base = aid - 80;
    let all_in_win = c0 == c1 || ((seg.bin_id[c0] as i64) >= (pool_base as i64) && (seg.bin_id[c1 - 1] as i64) <= (pool_base as i64) + 160);
    if all_in_win {
        p_ext_s.fill(0.0); p_blk_s.fill(1);
    } else { p_ids_v.clear(); p_ext_v.clear(); p_blk_v.clear(); }
    let (mut ar, mut aid_pq64, mut aid_found) = (ActiveRaw::default(), Q64, false);
    for bi in c0..c1 {
        let (bid, flags) = (seg.bin_id[bi], seg.bin_flags[bi]);
        let (axv, ayv) = if (flags & 4) != 0 { (seg.bin_ax[bi], seg.bin_ay[bi]) } else { (0, 0) };
        let (ext_v, blk_v) = (((axv as f64) / sx_f) * pw.get(bid) + ((ayv as f64) / sy_f), u8::from((flags & 3) != 3));
        if all_in_win { let o = (bid - pool_base) as usize; (p_ext_s[o], p_blk_s[o]) = (ext_v, blk_v); }
        else { p_ids_v.push(bid); p_ext_v.push(ext_v); p_blk_v.push(blk_v); }
        if bid == aid {
            (aid_found, aid_pq64) = (true, u128_lohi(seg.bin_pq_lo[bi], seg.bin_pq_hi[bi]));
            if (flags & 2) != 0 && (seg.bin_sup_lo[bi] != 0 || seg.bin_sup_hi[bi] != 0) && (flags & 4) != 0 {
                let (xvh, yvh) = (((axv as f64) / sx_f) * p, (ayv as f64) / sy_f);
                if xvh + yvh > 0.0 { ar = ActiveRaw { has_abr: true, abr: yvh / (xvh + yvh), act_allowed: true, has_araw: true, xr: axv, yr: ayv, dx: seg.dx, dy: seg.dy }; }
            }
        }
    }
    (all_in_win, ar, aid_pq64, aid_found)
}

#[derive(Clone, Copy)]
struct FlatSnapRes {
    aid_found: bool, aid_pq64: u128, sel_idx: i32, stype: i32, red_frac: f64,
    best_fee: f64, best_nb: usize, best_bins: [BinRow; 24],
}

#[allow(clippy::too_many_arguments)]
fn eval_adaptive_snap(
    seg: &SegmentView, cfg: &EngineCfg, cfg_step: &EngineCfg, base_hor: f64, cfg_cd_def: bool,
    idx: usize, reg: i32, fm: i32, prev_reg: i32, vol_f: f64, emp: Option<&[i32]>,
    base_sc: EvalScalars, sbins: &[BinRow], tx_h: f64, ty_h: f64, nav_y: f64, awx: u128, awy: u128,
    ar: ActiveRaw, aid_found: bool, aid_pq64: u128, pool_view: &PoolView, pw: &PriceWin,
    fops: &mut [Vec<crate::engine::FastOp>; 5], plans: &mut [PlanCandidate; 96], rej_map: &mut [i32; 1024],
) -> FlatSnapRes {
    let (p, aid, t_now, is_open) = (seg.snap_px[idx], seg.snap_aid[idx], seg.snap_t[idx], !sbins.is_empty());
    let (ed_val, step_scale) = (if seg.snap_ed[idx].is_finite() { seg.snap_ed[idx] } else { 0.0 }, if cfg.step_bps <= 50.0 { (cfg.step_bps / 100.0).clamp(0.12, 1.0) } else { 1.0 });
    let healthy_open = !is_open && reg == REG_HEALTHY && (fm & (FLAG_TOXIC_BID | FLAG_TOXIC_ASK)) == 0;
    let mut eval_cfg = *cfg_step;
    eval_cfg.f_hor = base_hor;
    if cfg.step_bps <= 50.0 && healthy_open { eval_cfg.lambda = cfg.lambda * step_scale; }
    let eff_cd = if cfg.step_bps <= 30.0 && cfg_cd_def { cfg.cooldown.max(300.0) } else { cfg.cooldown };
    let rep_blocked = is_open && (((t_now as f64) - base_sc.last_act_t) < eff_cd || base_sc.rebalances >= cfg.max_reb || base_sc.reb_turn >= cfg.max_turn);
    let (mut smeta, opt) = ([ScenMeta::default(); 5], |v: f64| v.is_finite().then_some(v));
    gen_paper_fops(&eval_cfg, pw, aid, t_now as f64, opt(seg.snap_flow[idx]), opt(seg.snap_fwin[idx]), reg, vol_f, emp, pool_view, fops, &mut smeta);
    let k_cnt = if is_open && rep_blocked {
        plans[0] = PlanCandidate { alpha_b: 0.5, alpha_a: 0.5, ..Default::default() };
        plans[1] = PlanCandidate { atype: 1, reduce_frac: 0.5, alpha_b: 0.5, alpha_a: 0.5, ..Default::default() };
        plans[2] = PlanCandidate { atype: 2, reduce_frac: 1.0, alpha_b: 0.5, alpha_a: 0.5, ..Default::default() };
        3
    } else { build_candidates_for_mode(0, is_open, false, 0.0, base_sc.wy, cfg.min_sol_res, false, reg, fm, plans) };
    let margin = (cfg.min_imp + cfg.unc_sol * 1.85) * if healthy_open { step_scale.max(0.25) } else { step_scale.max(0.60) };
    let eval_inp = EvalInput {
        c: cfg_step, eval_c: &eval_cfg, pw, mid0: aid, base_sc, sbins, base_x: tx_h, base_y: ty_h,
        bal_x: tx_h, bal_y: ty_h, base_nav: nav_y, last_t: t_now as f64, m_t: t_now as f64,
        ref_px: p, ref_valid: true, ref_exp: (t_now as f64) + eval_cfg.max_ref_age, has_depth: true, depth: ed_val,
        paper: true, reg, fm, prev_reg, margin, eff_cd, rep_blocked, ar, pool: pool_view,
        s1_adm: [true; 5], s1_tb: [false; 5], s1_ta: [false; 5], plans: &plans[..k_cnt],
    };
    let mut raw_bins = [0u64; 33 * 5];
    let alloc_u64 = make_alloc_u64(awx, awy, seg.dy, cfg_step);
    let c_alloc = alloc_u64.as_ref().map(|au| {
        let base = fill_raw_bins_win(seg, seg.snap_off[idx] as usize, seg.snap_off[idx + 1] as usize, aid, &mut raw_bins);
        CAllocCtx { aid, dx: seg.dx, dy: seg.dy, alloc_u64: au, raw_base_id: base, raw_len: 33, raw_bins: &raw_bins }
    });
    let mut eval_out = EvalOutput { rej_map: Some(rej_map), ..EvalOutput::default_none() };
    eval_candidates_core(&eval_inp, fops, &smeta, None, c_alloc.as_ref(), &mut eval_out);
    let (sel_idx, best_fee, best_nb, best_bins) = (eval_out.sel_idx, eval_out.best_fee, eval_out.best_nb, eval_out.best_bins);
    let (stype, red_frac) = if sel_idx >= 0 { (plans[sel_idx as usize].atype, plans[sel_idx as usize].reduce_frac) } else { (0, 0.5) };
    FlatSnapRes { aid_found, aid_pq64, sel_idx, stype, red_frac, best_fee, best_nb, best_bins }
}

#[allow(clippy::too_many_arguments)]
pub fn replay_segment_core(
    seg: &SegmentView, mode_code: i32, ix_raw: u64, iy_raw: u64, init_nav: f64, cfg_raw: &[f64],
    cfg_hor_def: bool, cfg_cd_def: bool, _lut: &[f64], emp_fixed: Option<&[i32]>, record_steps: bool, out: &mut ReplayOut,
) -> i32 {
    let t_len = seg.t_len;
    if t_len == 0 || seg.dx > 18 || seg.dy > 18 { return 0; }
    let cfg = EngineCfg::from_c_slice(cfg_raw);
    let (sx_f, sy_f, f_steps) = (POW10_F64[seg.dx], POW10_F64[seg.dy], cfg.f_steps.max(2) as usize);
    let base_hor = if cfg.step_bps <= 50.0 && cfg_hor_def { js_round(480.0 * (100.0 / cfg.step_bps.max(10.0)).powf(1.65).min(15.0)) as f64 } else { cfg.f_hor };
    let hist_cap = ((cfg.lb + 4).max(160)) as usize;
    let mut l = PaperLedger::new(seg.dx, seg.dy, ix_raw, iy_raw, init_nav);
    let ((mut h_t, mut h_p), (mut ct_hist, mut cid_hist)) = ((Vec::with_capacity(hist_cap), Vec::with_capacity(hist_cap)), (Vec::with_capacity(t_len), Vec::with_capacity(t_len)));
    let (mut emp_step, mut cur_emp, mut mk) = (-999i32, emp_fixed.map(|e| e.to_vec()), MarkoutTracker::new());
    let (mut has_pi, mut pi_type, mut pi_slot, mut pi_t) = (false, 0i32, 0i64, 0i64);
    let (mut warn_cnt, mut fvr_cnt, mut fq, mut in_range, mut active_lp, mut risk_breaches, mut static_att) = (0i32, 0usize, Vec::<(i64, f64, f64)>::with_capacity(16), 0i32, 0i32, 0i32, false);
    let (mut last_reg, mut rej_map, mut wb_st, mut wa_st) = (REG_UNKNOWN, [0i32; 1024], [0.0f64; 16], [0.0f64; 16]);
    if (2..=4).contains(&mode_code) {
        let _ = shape_weights(4, (mode_code - 2) as u8, 0.5, 0.0, &mut wb_st);
        let _ = shape_weights(4, (mode_code - 2) as u8, 0.5, 0.0, &mut wa_st);
    }
    let (mut fops, mut p_ids_v, mut p_ext_v, mut p_blk_v) = ([Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()], Vec::new(), Vec::new(), Vec::new());
    let (mut p_ext_s, mut p_blk_s, mut plans, mut pw) = ([0.0f64; 161], [1u8; 161], [PlanCandidate::default(); 96], PriceWin::new(cfg.anchor, cfg.step_bps, seg.snap_aid[0]));
    let n_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let (mut flat_cache, mut flat_rejs, mut fc_pos) = (Vec::<(usize, FlatSnapRes)>::new(), Vec::<(usize, u16, i32)>::new(), 0usize);

    let mut idx = 0usize;
    while idx < t_len {
        if mode_code == 0 && l.n_sh == 0 && n_threads >= 2 && fc_pos >= flat_cache.len() && (emp_fixed.is_some() || idx + 4 < 150) && t_len - idx >= 4 {
            let max_end = if emp_fixed.is_some() { (idx + 30).min(t_len) } else { (idx + 30).min(t_len).min(149) };
            let (mut ht_s, mut hp_s, mut lr_s) = (h_t.clone(), h_p.clone(), last_reg);
            let mut mk_s = MarkoutTracker { sw_cur: mk.sw_cur, pend: mk.pend.clone(), mat_b: mk.mat_b.clone(), mat_a: mk.mat_a.clone() };
            let mut jobs: Vec<(usize, i32, i32, i32, f64)> = Vec::with_capacity(max_end - idx);
            for si in idx..max_end {
                let (p_s, t_s, sl_s, ed_s) = (seg.snap_px[si], seg.snap_t[si], seg.snap_slot[si], seg.snap_ed[si]);
                if ed_s.is_finite() && ed_s < 0.0 { break; }
                mk_s.update(seg, t_s, sl_s, p_s, cfg.mk_sec as i64, cfg.max_ref_age as i64, sx_f, sy_f);
                if ht_s.len() >= hist_cap { ht_s.remove(0); hp_s.remove(0); }
                ht_s.push(t_s as f64); hp_s.push(p_s);
                let mut cs = cfg;
                if seg.snap_fbps[si].is_finite() { cs.fee_bps = seg.snap_fbps[si].min(9999.0); }
                if seg.snap_pshare[si].is_finite() { cs.proto_share = seg.snap_pshare[si].clamp(0.0, 1.0); }
                let avg = |v: &[(i64, f64)]| (!v.is_empty()).then(|| v.iter().map(|x| x.1).sum::<f64>() / (v.len() as f64));
                let (rg, fm_s, vf) = classify_core(&ht_s, &hp_s, &cs, lr_s, true, None, None, None, None, Some(if ed_s.is_finite() { ed_s } else { 0.0 }), seg.snap_flow[si].is_finite().then_some(seg.snap_flow[si]), mk_s.mat_b.len() as i32, avg(&mk_s.mat_b), mk_s.mat_a.len() as i32, avg(&mk_s.mat_a), 0.0);
                let pr = lr_s;
                lr_s = rg;
                if rg == REG_HEALTHY || rg == REG_UPTREND || rg == REG_DOWNTREND { jobs.push((si, rg, fm_s, pr, vf)); }
            }
            if jobs.len() >= 4 {
                let base_sc_f = EvalScalars {
                    wx: u128_to_human(l.wx_r, seg.dx), wy: u128_to_human(l.wy_r, seg.dy), pfx: 0.0, pfy: 0.0,
                    efx: u128_to_human(l.cfx_r, seg.dx), efy: u128_to_human(l.cfy_r, seg.dy), cost: u128_to_human(l.cost_r, seg.dy),
                    turnover: 0.0, reb_turn: u128_to_human(l.turn_r, seg.dy), rebalances: l.rebalances, last_act_t: l.last_act_t as f64, init_nav: l.init_nav, ext_flows: 0.0,
                };
                let (j_l, j_r) = jobs.split_at(jobs.len() / 2);
                let emp_r = cur_emp.as_deref();
                let run_half = |sl: &[(usize, i32, i32, i32, f64)]| {
                    let mut pw_t = PriceWin::new(cfg.anchor, cfg.step_bps, seg.snap_aid[sl[0].0]);
                    let mut fops_t = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
                    let ((mut pe_t, mut pb_t, mut pl_t), (mut di, mut de, mut db, mut rj_t)) = (([0.0f64; 161], [1u8; 161], [PlanCandidate::default(); 96]), (Vec::new(), Vec::new(), Vec::new(), Vec::new()));
                    let res = sl.iter().map(|&(si, rg, fm_s, pr, vf)| {
                        let (c0, c1, p, aid) = (seg.snap_off[si] as usize, seg.snap_off[si + 1] as usize, seg.snap_px[si], seg.snap_aid[si]);
                        if (aid - pw_t.mid).abs() > 8 { pw_t = PriceWin::new(cfg.anchor, cfg.step_bps, aid); }
                        let (all_in_win_t, ar_t, pq_t, af_t) = fill_pool_slice(seg, c0, c1, aid, p, sx_f, sy_f, &pw_t, &mut pe_t, &mut pb_t, &mut di, &mut de, &mut db);
                        let pv_t = if all_in_win_t { PoolView::Slice { base_id: aid - 80, ext: &pe_t, blocked: Some(&pb_t) } }
                            else { PoolView::SortedPairs { ids: &di, ext: &de, blocked: &db, demo_fallback: 0.0 } };
                        let mut cs_t = cfg;
                        if seg.snap_fbps[si].is_finite() { cs_t.fee_bps = seg.snap_fbps[si].min(9999.0); }
                        if seg.snap_pshare[si].is_finite() { cs_t.proto_share = seg.snap_pshare[si].clamp(0.0, 1.0); }
                        let mut loc_rej = [0i32; 1024];
                        let r = eval_adaptive_snap(seg, &cfg, &cs_t, base_hor, cfg_cd_def, si, rg, fm_s, pr, vf, emp_r, base_sc_f, &[], base_sc_f.wx, base_sc_f.wy, base_sc_f.wx * p + base_sc_f.wy, l.wx_r, l.wy_r, ar_t, af_t, pq_t, &pv_t, &pw_t, &mut fops_t, &mut pl_t, &mut loc_rej);
                        for (c, &v) in loc_rej.iter().enumerate() { if v > 0 { rj_t.push((si, c as u16, v)); } }
                        (si, r)
                    }).collect::<Vec<_>>();
                    (res, rj_t)
                };
                let ((res_l, rj_l), (res_r, rj_r)) = std::thread::scope(|s| {
                    let h = s.spawn(|| run_half(j_l));
                    let rr = run_half(j_r);
                    (h.join().unwrap(), rr)
                });
                flat_cache.clear(); flat_cache.extend(res_l); flat_cache.extend(res_r);
                flat_rejs.clear(); flat_rejs.extend(rj_l); flat_rejs.extend(rj_r);
                fc_pos = 0;
            }
        }

        let (c0, c1, p, aid, t_now, sl_now) = (seg.snap_off[idx] as usize, seg.snap_off[idx + 1] as usize, seg.snap_px[idx], seg.snap_aid[idx], seg.snap_t[idx], seg.snap_slot[idx]);
        if idx > 0 { l.update_snap(seg, seg.snap_off[idx - 1] as usize, c0, c0, c1, &mut warn_cnt); }
        let (tx_h, ty_h, nav_y, hodl_y, gfee_y, alpha_y, pnl_y, cost_y, dd_pct) = l.marks(p);
        if l.n_sh > 0 { active_lp += 1; if l.sh[0].bid <= aid && aid <= l.sh[l.n_sh - 1].bid { in_range += 1; } }
        fq.retain(|&(due, pred, base)| {
            if t_now >= due {
                if fvr_cnt * 2 + 1 < out.fvr_pairs.len() { (out.fvr_pairs[fvr_cnt * 2], out.fvr_pairs[fvr_cnt * 2 + 1], fvr_cnt) = (pred, gfee_y - base, fvr_cnt + 1); }
                false
            } else { true }
        });
        mk.update(seg, t_now, sl_now, p, cfg.mk_sec as i64, cfg.max_ref_age as i64, sx_f, sy_f);
        if emp_fixed.is_none() { ct_hist.push(t_now); cid_hist.push(aid); update_emp_paths(&ct_hist, &cid_hist, t_now, idx as i32, base_hor, f_steps, &mut emp_step, &mut cur_emp); }
        let cached_flat = if mode_code == 0 && l.n_sh == 0 && fc_pos < flat_cache.len() && flat_cache[fc_pos].0 == idx {
            let r = flat_cache[fc_pos].1;
            fc_pos += 1;
            Some(r)
        } else { None };
        let (all_in_win, ar, aid_pq64, aid_found) = if mode_code != 1 && cached_flat.is_none() {
            if (aid - pw.mid).abs() > 8 { pw = PriceWin::new(cfg.anchor, cfg.step_bps, aid); }
            fill_pool_slice(seg, c0, c1, aid, p, sx_f, sy_f, &pw, &mut p_ext_s, &mut p_blk_s, &mut p_ids_v, &mut p_ext_v, &mut p_blk_v)
        } else { (true, ActiveRaw::default(), Q64, false) };
        let pool_view = if mode_code == 1 || cached_flat.is_some() { PoolView::None }
            else if all_in_win { PoolView::Slice { base_id: aid - 80, ext: &p_ext_s, blocked: Some(&p_blk_s) } }
            else { PoolView::SortedPairs { ids: &p_ids_v, ext: &p_ext_v, blocked: &p_blk_v, demo_fallback: 0.0 } };

        let (mut mbins, mut n_mbins) = ([BinRow::default(); MAX_BINS], 0usize);
        for s_item in &l.sh[..l.n_sh] {
            if let Some(bi) = find_bin_idx(seg.bin_id, c0, c1, s_item.bid) {
                let sr = u128_lohi(seg.bin_sup_lo[bi], seg.bin_sup_hi[bi]);
                if sr > 0 {
                    let (bxh, byh) = (u128_to_human(mul_div_u128(s_item.share, seg.bin_ax[bi] as u128, sr).unwrap_or(0), seg.dx), u128_to_human(mul_div_u128(s_item.share, seg.bin_ay[bi] as u128, sr).unwrap_or(0), seg.dy));
                    (mbins[n_mbins], n_mbins) = (BinRow { id: s_item.bid, x: bxh, y: byh, liq: bxh * pw.get(s_item.bid) + byh }, n_mbins + 1);
                }
            }
        }
        let ed = seg.snap_ed[idx];
        let (ref_valid, ed_val) = (!ed.is_finite() || ed >= 0.0, if ed.is_finite() { ed } else { 0.0 });
        if ref_valid { if h_t.len() >= hist_cap { h_t.remove(0); h_p.remove(0); } h_t.push(t_now as f64); h_p.push(p); }
        let mut cfg_step = cfg;
        if seg.snap_fbps[idx].is_finite() { cfg_step.fee_bps = seg.snap_fbps[idx].min(9999.0); }
        if seg.snap_pshare[idx].is_finite() { cfg_step.proto_share = seg.snap_pshare[idx].clamp(0.0, 1.0); }
        let (opt, avg) = (|v: f64| v.is_finite().then_some(v), |v: &[(i64, f64)]| (!v.is_empty()).then(|| v.iter().map(|x| x.1).sum::<f64>() / (v.len() as f64)));
        let (reg, fm, vol_f) = if !ref_valid { (REG_UNKNOWN, 0, 0.02) } else {
            classify_core(&h_t, &h_p, &cfg_step, last_reg, true, None, None, None, None, Some(ed_val), opt(seg.snap_flow[idx]), mk.mat_b.len() as i32, avg(&mk.mat_b), mk.mat_a.len() as i32, avg(&mk.mat_a), 0.0)
        };
        if (reg as usize) < out.reg_cnt.len() { out.reg_cnt[reg as usize] += 1; }
        let ((wx_h, wy_h), (pfx_h, pfy_h)) = ((u128_to_human(l.wx_r, seg.dx), u128_to_human(l.wy_r, seg.dy)), (u128_to_human(l.pfx_r, seg.dx), u128_to_human(l.pfy_r, seg.dy)));
        let rr = calc_risk_pw(wx_h, wy_h, pfx_h, pfy_h, &mbins[..n_mbins], l.init_nav, 0.0, &cfg_step, &pw, p, ref_valid, true, ed_val);
        if rr.viol_mask != 0 { risk_breaches += 1; }

        let mut chosen_act = if l.n_sh > 0 { ACT_HOLD } else { ACT_NO_LP };
        let try_rem = |l: &mut PaperLedger, rej: &mut [i32; 1024], cnt_e: bool| -> i32 {
            if aid_found {
                match l.apply_action(ACT_REM, aid, aid_pq64, t_now, &cfg_step, &[], 1.0, seg, c0, c1) {
                    Ok(()) => return ACT_REM,
                    Err(lrc) => if cnt_e { rej[(lrc as usize) & 1023] += 1; },
                }
            } else if cnt_e { rej[1] += 1; }
            if l.n_sh > 0 { ACT_HOLD } else { ACT_NO_LP }
        };
        if mode_code == 1 {
            chosen_act = ACT_NO_LP;
        } else if (2..=4).contains(&mode_code) {
            if !static_att && l.n_sh == 0 && (reg == REG_HEALTHY || reg == REG_UPTREND || reg == REG_DOWNTREND) {
                static_att = true;
                let mut st0 = SimState {
                    wx: wx_h, wy: wy_h, pfx: pfx_h, pfy: pfy_h, efx: u128_to_human(l.cfx_r + l.pfx_r, seg.dx), efy: u128_to_human(l.cfy_r + l.pfy_r, seg.dy),
                    cost: cost_y, turnover: 0.0, reb_turn: u128_to_human(l.turn_r, seg.dy), rebalances: l.rebalances, last_act_t: l.last_act_t as f64, init_nav: l.init_nav,
                    ext_flows: 0.0, nb: 0, bins: [BinRow::default(); MAX_BINS],
                };
                let rc = apply_candidate_core(3, 0.0, 0.0, 4, 0.5, 0.7, 0.0, &wb_st, &wa_st, &mut st0, t_now as f64, p, ref_valid, true, ed_val, true, &ar, &pool_view, &cfg_step, &[]);
                if rc == 0 && st0.nb == 0 {
                    rej_map[201] += 1;
                } else if rc == 0 {
                    let mut raw_bins = [0u64; 33 * 5];
                    let alloc_rc = make_alloc_u64(l.wx_r, l.wy_r, seg.dy, &cfg_step).map_or(510, |au| {
                        let base = fill_raw_bins_win(seg, c0, c1, aid, &mut raw_bins);
                        let ctx = CAllocCtx { aid, dx: seg.dx, dy: seg.dy, alloc_u64: &au, raw_base_id: base, raw_len: 33, raw_bins: &raw_bins };
                        check_c_alloc(&st0.bins[..st0.nb], &ctx)
                    });
                    if alloc_rc != 0 {
                        rej_map[(alloc_rc as usize) & 1023] += 1;
                    } else if aid_found {
                        match l.apply_action(ACT_OPEN, aid, aid_pq64, t_now, &cfg_step, &st0.bins[..st0.nb], 0.5, seg, c0, c1) {
                            Ok(()) => chosen_act = ACT_OPEN,
                            Err(lrc) => rej_map[(lrc as usize) & 1023] += 1,
                        }
                    } else {
                        rej_map[1] += 1;
                    }
                } else { rej_map[(rc as usize) & 1023] += 1; }
            }
        } else if (reg == REG_STRESS || rr.viol_mask != 0) && l.n_sh > 0 {
            (has_pi, chosen_act) = (false, try_rem(&mut l, &mut rej_map, true));
        } else if !ref_valid {
            has_pi = false;
            if l.n_sh > 0 { chosen_act = try_rem(&mut l, &mut rej_map, false); }
        } else {
            let prev_reg = last_reg;
            last_reg = reg;
            if (reg == REG_UNKNOWN || reg == REG_DEAD) && rr.viol_mask == 0 && (fm & FLAG_HOLDER_CONC) == 0 {
                (has_pi, chosen_act) = (false, if l.n_sh > 0 { ACT_HOLD } else { ACT_NO_LP });
            } else if !(reg == REG_HEALTHY || reg == REG_UPTREND || reg == REG_DOWNTREND) {
                has_pi = false;
                if l.n_sh > 0 { chosen_act = try_rem(&mut l, &mut rej_map, false); }
            } else {
                let is_open = l.n_sh > 0;
                let res = if let Some(fr) = cached_flat {
                    for &(ri, c, v) in &flat_rejs { if ri == idx { rej_map[(c as usize) & 1023] += v; } }
                    fr
                } else {
                    let base_sc = EvalScalars {
                        wx: wx_h, wy: wy_h, pfx: pfx_h, pfy: pfy_h, efx: u128_to_human(l.cfx_r + l.pfx_r, seg.dx), efy: u128_to_human(l.cfy_r + l.pfy_r, seg.dy),
                        cost: cost_y, turnover: 0.0, reb_turn: u128_to_human(l.turn_r, seg.dy), rebalances: l.rebalances, last_act_t: l.last_act_t as f64, init_nav: l.init_nav, ext_flows: 0.0,
                    };
                    let (awx, awy) = (l.wx_r + if is_open { l.px_r + l.pfx_r } else { 0 }, l.wy_r + if is_open { l.py_r + l.pfy_r } else { 0 });
                    eval_adaptive_snap(seg, &cfg, &cfg_step, base_hor, cfg_cd_def, idx, reg, fm, prev_reg, vol_f, cur_emp.as_deref(), base_sc, &mbins[..n_mbins], tx_h, ty_h, nav_y, awx, awy, ar, aid_found, aid_pq64, &pool_view, &pw, &mut fops, &mut plans, &mut rej_map)
                };
                if res.sel_idx < 0 {
                    (has_pi, chosen_act) = (false, if !is_open { ACT_NO_LP } else { try_rem(&mut l, &mut rej_map, false) });
                } else {
                    let act_m = match res.stype { 0 => if is_open { ACT_HOLD } else { ACT_NO_LP }, 1 => ACT_REDUCE, 2 => ACT_REM, 3 => ACT_OPEN, _ => ACT_REPOS };
                    if res.stype == 0 {
                        (has_pi, chosen_act) = (false, act_m);
                    } else if cfg.delay <= 0.0 || (has_pi && pi_type == act_m && sl_now > pi_slot && ((t_now - pi_t) as f64) >= cfg.delay) {
                        has_pi = false;
                        if res.aid_found {
                            let pb = if res.stype == 3 || res.stype == 4 { &res.best_bins[..res.best_nb] } else { &[] };
                            match l.apply_action(act_m, aid, res.aid_pq64, t_now, &cfg_step, pb, res.red_frac, seg, c0, c1) {
                                Ok(()) => { chosen_act = act_m; flat_cache.clear(); if res.stype == 3 || res.stype == 4 { fq.push((t_now + (base_hor as i64), res.best_fee, gfee_y)); } }
                                Err(lrc) => rej_map[(lrc as usize) & 1023] += 1,
                            }
                        } else { rej_map[1] += 1; }
                    } else {
                        if !has_pi || pi_type != act_m || t_now - pi_t > 600 { (has_pi, pi_type, pi_slot, pi_t) = (true, act_m, sl_now, t_now); }
                        chosen_act = if is_open { ACT_HOLD } else { ACT_NO_LP };
                    }
                }
            }
        }
        if (chosen_act as usize) < out.act_cnt.len() { out.act_cnt[chosen_act as usize] += 1; }
        if record_steps && idx < out.step_act.len() {
            (out.step_act[idx], out.step_reg[idx], out.step_rsn[idx]) = (chosen_act, reg, 0);
            out.step_marks[idx * 9..(idx + 1) * 9].copy_from_slice(&[nav_y, hodl_y, alpha_y, pnl_y, gfee_y, cost_y, alpha_y - (gfee_y - cost_y), if nav_y > 1e-12 { tx_h * p / nav_y } else { 0.0 }, dd_pct]);
        }
        idx += 1;
    }
    let (_, _, nav_end, hodl_end, gfee_end, alpha_end, pnl_end, cost_end, _) = l.marks(seg.snap_px[t_len - 1]);
    out.summary[..16].copy_from_slice(&[
        nav_end, hodl_end, alpha_end, pnl_end, gfee_end, cost_end, alpha_end - (gfee_end - cost_end),
        l.max_dd_pct * 100.0, l.max_dd_y, l.rebalances as f64, l.entries as f64,
        (in_range as f64) / (t_len as f64) * 100.0, (active_lp as f64) / (t_len as f64) * 100.0,
        risk_breaches as f64, warn_cnt as f64, fvr_cnt as f64,
    ]);
    let mut rc_n = 0usize;
    for (code, &val) in rej_map.iter().enumerate() {
        if val > 0 && rc_n < out.rej_codes.len() { (out.rej_codes[rc_n], out.rej_vals[rc_n], rc_n) = (code as i32, val, rc_n + 1); }
    }
    rc_n as i32
}

#[derive(Clone, Copy, PartialEq)] struct SideWeights { w: [f64; 8] }
#[derive(Clone, Copy, Default)] struct LbStepInfo { step_min: f64, min_cum: f64, eff_v: f64, tr_v: f64, amp_i: usize, st_move: f64 }
#[derive(Clone, Copy, Default)] struct BinObs {
    sup: f64, ax: f64, ay: f64, bp: f64, cap_x: f64, cap_y: f64, bl: f64,
    ax_s1: f64, ay_s1: f64, s0_p_s1: f64, dfgx: f64, dfgy: f64, ok: bool, elig_b: bool, elig_a: bool,
}
struct SideTable {
    w: [[f64; 32]; 8], off: [[u8; 32]; 8], len: [[u8; 32]; 8], nw: [usize; 8], ids: [[u8; 64]; 8],
}
impl SideTable {
    fn build(uniq: &[SideWeights]) -> Self {
        let (mut w, mut off, mut len, mut nw, mut ids) = ([[0.0f64; 32]; 8], [[0u8; 32]; 8], [[0u8; 32]; 8], [0usize; 8], [[0u8; 64]; 8]);
        for r in 0..8 {
            let mut masks = [0u64; 32];
            for (ui, v) in uniq.iter().enumerate().take(64) {
                let wv = v.w[r];
                if wv > 0.0 {
                    if let Some(p) = w[r][..nw[r]].iter().position(|x| x.to_bits() == wv.to_bits()) { masks[p] |= 1u64 << ui; }
                    else if nw[r] < 32 { (w[r][nw[r]], masks[nw[r]], nw[r]) = (wv, 1u64 << ui, nw[r] + 1); }
                }
            }
            let mut cur = 0usize;
            for k in 0..nw[r] {
                off[r][k] = cur as u8;
                let mut m = masks[k];
                while m != 0 && cur < 64 {
                    let u = m.trailing_zeros() as u8;
                    m &= m - 1;
                    (ids[r][cur], cur) = (u, cur + 1);
                }
                len[r][k] = (cur as u8) - off[r][k];
            }
        }
        Self { w, off, len, nw, ids }
    }
    #[inline]
    fn eval_side(&self, row: &[BinObs], is_ask: bool, cap_tot: f64, vw: &[f64; 17], n_u: usize, fees: &mut [f64; 32], tots: &mut [f64; 32]) -> f64 {
        fees[..n_u].fill(0.0);
        tots[..n_u].fill(0.0);
        if cap_tot <= 0.0 { return 0.0; }
        let (mut dvs, mut fvs) = ([0.0f64; 32], [0.0f64; 32]);
        for r in 0..8usize {
            let o = &row[if is_ask { 9 + r } else { r }];
            if if is_ask { !o.elig_a } else { !o.elig_b } { continue; }
            let nw = self.nw[r];
            if nw == 0 { continue; }
            let (cap_b, base_a, vwr, ws) = if is_ask { (o.cap_x, o.ax, vw[9 + r], &self.w[r][..nw]) } else { (o.cap_y, o.ay, vw[r], &self.w[r][..nw]) };
            for k in 0..nw {
                let dv = (cap_tot * ws[k]).min(cap_b);
                dvs[k] = dv;
                fvs[k] = (dv / (base_a + dv)) * vwr;
            }
            let (offs, lens, id_row) = (&self.off[r], &self.len[r], &self.ids[r]);
            for k in 0..nw {
                let (dv, fv, s, e) = (dvs[k], fvs[k], offs[k] as usize, (offs[k] + lens[k]) as usize);
                for &u in &id_row[s..e] {
                    let ui = u as usize;
                    fees[ui] += fv;
                    tots[ui] += dv;
                }
            }
        }
        fees[..n_u].iter().copied().fold(0.0f64, f64::max)
    }
}
struct SegScreenData {
    t_len: usize, dx: usize, dy: usize, bin_step: i32, anchor: f64, init_x: f64, init_y: f64, init_nav: f64,
    step_ratio: f64, log_step: f64, seg_scale: f64, rs: f64, de: f64, fwin_const: Option<f64>,
    log_rets: Vec<f64>, step_r: Vec<f64>, pref_r: Vec<f64>, pref_dt: Vec<f64>, pref_r2: Vec<f64>, pref_absr: Vec<f64>,
    bleed_r: Vec<f64>, tox_b: Vec<bool>, base_ff: Vec<f64>, fwin: Vec<f64>, obs: Vec<BinObs>,
    vw_table: [[f64; 17]; 7], ub_bf: Vec<[f64; 7]>, ub_af: Vec<[f64; 7]>,
    max_br: Vec<[f64; 7]>, max_ar: Vec<[f64; 7]>, lb_cache: Vec<Vec<LbStepInfo>>,
}

fn build_lb_info(seg: &SegmentView, d: &SegScreenData, lb: usize) -> Vec<LbStepInfo> {
    (0..d.t_len).map(|t| {
        let (ts, lo) = (seg.snap_t[t] as f64, (t + 2).saturating_sub(lb).max(1));
        let (tr_v, sp_sec, sq_v, pv, nw) = if lo <= t {
            (d.pref_r[t + 1] - d.pref_r[lo], d.pref_dt[t + 1] - d.pref_dt[lo], d.pref_r2[t + 1] - d.pref_r2[lo], d.pref_absr[t + 1] - d.pref_absr[lo], t - lo + 1)
        } else { (0.0, 0.0, 0.0, 0.0, 0) };
        let (mut step_min, mut acc_r, mut min_cum) = (1e9f64, 0.0, 0.0f64);
        if lo <= t {
            for &sr in &d.step_r[lo..=t] { step_min = step_min.min(sr); }
            for k in (lo..=t).rev() {
                if ts - (seg.snap_t[k - 1] as f64) > 180.0 { break; }
                acc_r += d.log_rets[k];
                min_cum = min_cum.min(acc_r);
            }
        }
        let t_sc = if nw > 0 && sp_sec > 0.0 { ((nw as f64) * 60.0 / sp_sec).sqrt().clamp(0.25, 2.5) } else { 1.0 };
        let (vol_v, eff_v) = (sq_v.sqrt() * t_sc, if pv > 1e-9 { tr_v.abs() / pv } else { 0.0 });
        let amp_i = ((if vol_v > 0.0 { vol_v } else { 0.02 }) / d.log_step).round().clamp(2.0, 8.0) as usize;
        LbStepInfo { step_min, min_cum, eff_v, tr_v, amp_i, st_move: (1.5 * (amp_i as f64) * (d.step_ratio - 1.0)).min(0.5) }
    }).collect()
}

#[allow(clippy::too_many_arguments)]
fn prepare_screen_seg(
    seg: &SegmentView, entry_holding: bool, init_quote_y: f64, max_share: f64,
    tox_min_samp: i32, tox_bps: f64, mk_sec: i64, max_age: i64, uniq_lbs: &[usize],
) -> Option<SegScreenData> {
    let t_len = seg.t_len;
    if t_len < 3 || seg.dx > 18 || seg.dy > 18 { return None; }
    let (sx_f, sy_f, p0) = (POW10_F64[seg.dx], POW10_F64[seg.dy], seg.snap_px[0]);
    let (init_y, init_x) = if entry_holding { (init_quote_y * 0.5, init_quote_y * 0.5 / p0) } else { (init_quote_y, 0.0) };
    let (init_nav, step_ratio) = (init_y + init_x * p0, 1.0 + (seg.bin_step as f64) / 10000.0);
    let (seg_scale, log_step) = (if seg.bin_step <= 50 { ((seg.bin_step as f64) / 100.0).clamp(0.12, 1.0) } else { 1.0 }, step_ratio.ln());
    let (mut obs, mut tox_b, mut log_rets, mut step_r) = (vec![BinObs::default(); t_len * 17], vec![false; t_len], vec![0.0; t_len], vec![0.0; t_len]);
    let (mut pref_r, mut pref_dt, mut pref_r2, mut pref_absr) = (vec![0.0; t_len + 1], vec![0.0; t_len + 1], vec![0.0; t_len + 1], vec![0.0; t_len + 1]);
    let (mut bleed_r, mut dq, mut mk, mut any_bin) = (vec![0.0f64; t_len], VecDeque::<usize>::with_capacity(64), MarkoutTracker::new(), false);
    let (mut base_ff, mut fwin, mut fw_first, mut fw_same) = (vec![0.0f64; t_len], vec![0.0f64; t_len], None::<f64>, true);
    let mut pw = PriceWin::new(seg.anchor_price, seg.bin_step as f64, seg.snap_aid[0]);
    for t in 0..t_len {
        let (p, aid, tn, sln) = (seg.snap_px[t], seg.snap_aid[t], seg.snap_t[t], seg.snap_slot[t]);
        if (aid - pw.mid).abs() > 32 { pw = PriceWin::new(seg.anchor_price, seg.bin_step as f64, aid); }
        while dq.front().is_some_and(|&f| tn - seg.snap_t[f] > 1800) { dq.pop_front(); }
        let max_px = dq.front().map_or(p, |&fi| seg.snap_px[fi].max(p));
        if t >= 3 && p > 0.0 && max_px > p { bleed_r[t] = (p / max_px).ln(); }
        while dq.back().is_some_and(|&b| seg.snap_px[b] <= p) { dq.pop_back(); }
        dq.push_back(t);
        let dt = if t > 0 && tn > seg.snap_t[t - 1] { (tn - seg.snap_t[t - 1]) as f64 } else { 60.0 };
        let r = if t > 0 { (p.max(1e-18) / seg.snap_px[t - 1].max(1e-18)).ln() } else { 0.0 };
        (log_rets[t], step_r[t], pref_r[t + 1], pref_dt[t + 1], pref_r2[t + 1], pref_absr[t + 1]) = (r, r / (dt.max(1.0) / 60.0).sqrt(), pref_r[t] + r, pref_dt[t] + dt, pref_r2[t] + r * r, pref_absr[t] + r.abs());
        let (fy, fw) = (seg.snap_flow[t], seg.snap_fwin[t]);
        if fy.is_finite() && fw.is_finite() && fy > 0.0 && fw > 0.0 {
            let fee_r = (if seg.snap_fbps[t].is_finite() { seg.snap_fbps[t] } else { 30.0 }) / 10000.0 * (1.0 - if seg.snap_pshare[t].is_finite() { seg.snap_pshare[t] } else { 0.05 });
            (base_ff[t], fwin[t]) = (fy * fee_r, fw);
            match fw_first { None => fw_first = Some(fw), Some(f0) if f0.to_bits() != fw.to_bits() => fw_same = false, _ => {} }
        }
        mk.update(seg, tn, sln, p, mk_sec, max_age, sx_f, sy_f);
        tox_b[t] = (mk.mat_b.len() as i32) >= tox_min_samp && mk.mat_b.iter().map(|x| x.1).sum::<f64>() / (mk.mat_b.len() as f64) < -tox_bps;
        let tox_a = (mk.mat_a.len() as i32) >= tox_min_samp && mk.mat_a.iter().map(|x| x.1).sum::<f64>() / (mk.mat_a.len() as f64) < -tox_bps;
        let (c0, c1) = (seg.snap_off[t] as usize, seg.snap_off[t + 1] as usize);
        for r_off in 0..17usize {
            let (bid, idx17) = (aid + (r_off as i32) - 8, t * 17 + r_off);
            let bp = pw.get(bid);
            obs[idx17].bp = bp;
            if let Some(bi) = find_bin_idx(seg.bin_id, c0, c1, bid).filter(|&bi| (seg.bin_flags[bi] & 7) == 7) {
                any_bin = true;
                let (sup, ax, ay) = ((seg.bin_sup_hi[bi] as f64) * Q64_F + (seg.bin_sup_lo[bi] as f64), (seg.bin_ax[bi] as f64) / sx_f, (seg.bin_ay[bi] as f64) / sy_f);
                let o = &mut obs[idx17];
                (o.ok, o.sup, o.ax, o.ay, o.cap_x, o.cap_y, o.bl) = (true, sup, ax, ay, ax * max_share, ay * max_share, ax * bp);
                if sup > 0.0 {
                    (o.ax_s1, o.ay_s1) = (ax / sup, ay / sup);
                    if t > 0 {
                        let p0 = seg.snap_off[t - 1] as usize;
                        if let Some((s0_u, _, dx_u, dy_u)) = find_bin_idx(seg.bin_id, p0, c0, bid).and_then(|ia| step_deltas(seg, ia, bi)) {
                            (o.s0_p_s1, o.dfgx, o.dfgy) = ((s0_u as f64) + sup, (dx_u as f64 / Q64_F) / (Q64_F * sx_f), (dy_u as f64 / Q64_F) / (Q64_F * sy_f));
                        }
                    }
                }
                (o.elig_b, o.elig_a) = (r_off < 8 && sup > 0.0 && ay > 0.0 && ax == 0.0 && !tox_b[t], r_off > 8 && sup > 0.0 && ax > 0.0 && ay == 0.0 && !tox_a);
            }
        }
    }
    if !any_bin { return None; }
    let mut vw_table = [[0.0f64; 17]; 7];
    for (ai, row) in vw_table.iter_mut().enumerate() {
        for (r, v) in row.iter_mut().enumerate() { *v = (if (r as i32 - 8).abs() <= (ai as i32 + 2) { 1.0 } else { 0.15 }) / (2.0 * ((ai + 2) as f64)).max(2.0); }
    }
    let (rs, de, cap_r_max) = (if seg.bin_step <= 30 { 0.80 } else { 0.62 }, if seg.bin_step <= 30 { 0.08 } else { 0.30 }, max_share / (1.0 + max_share));
    let (mut ub_bf, mut ub_af, mut max_br, mut max_ar) = (vec![[0.0f64; 7]; t_len], vec![[0.0f64; 7]; t_len], vec![[0.0f64; 7]; t_len], vec![[0.0f64; 7]; t_len]);
    for t in 0..t_len {
        let (row, px) = (&obs[t * 17..(t + 1) * 17], seg.snap_px[t]);
        for ai in 0..7usize {
            let vw = &vw_table[ai];
            let (mut sb, mut sa, mut mbr, mut mar) = (0.0, 0.0, 0.0f64, 0.0f64);
            for r in 0..8usize {
                if row[r].elig_b { sb += vw[r]; mbr = mbr.max(vw[r] / row[r].ay); }
                if row[9 + r].elig_a { sa += vw[9 + r]; if row[9 + r].ax * px > 0.0 { mar = mar.max(vw[9 + r] / (row[9 + r].ax * px)); } }
            }
            (ub_bf[t][ai], ub_af[t][ai], max_br[t][ai], max_ar[t][ai]) = (sb * cap_r_max, sa * cap_r_max, mbr, mar);
        }
    }
    let mut d = SegScreenData {
        t_len, dx: seg.dx, dy: seg.dy, bin_step: seg.bin_step, anchor: seg.anchor_price, init_x, init_y, init_nav,
        step_ratio, log_step, seg_scale, rs, de, fwin_const: if fw_same { fw_first } else { None },
        log_rets, step_r, pref_r, pref_dt, pref_r2, pref_absr, bleed_r, tox_b, base_ff, fwin, obs, vw_table,
        ub_bf, ub_af, max_br, max_ar, lb_cache: Vec::new(),
    };
    d.lb_cache = uniq_lbs.iter().map(|&lb| build_lb_info(seg, &d, lb)).collect();
    Some(d)
}

#[derive(Clone)]
struct CfgRun {
    lam: f64, seg_lam: f64, kap: f64, tgt: f64, eff_th: f64, tr_th: f64, st_th: f64, bth: f64,
    seg_cool: f64, open_m: f64, reb_m: f64, seg_hor: f64, hor_mult: Option<f64>, lb: usize, lb_idx: usize,
    wx: f64, wy: f64, pfx: f64, pfy: f64, r_fee: f64, peak_nav: f64, max_dd: f64, last_act: f64,
    rebalances: i32, prev_reg: i32, active_steps: i32, sh_bid: [i32; 16], sh_val: [f64; 16], n_sh: usize,
}
struct SideCache { keys: [(u64, usize); 16], fees: [[f64; 32]; 16], tots: [[f64; 32]; 16], max_f: [f64; 16], len: usize }
impl SideCache {
    fn new() -> Self { Self { keys: [(0, 0); 16], fees: [[0.0; 32]; 16], tots: [[0.0; 32]; 16], max_f: [0.0; 16], len: 0 } }
    #[inline] fn reset(&mut self) { self.len = 0; }
    #[inline]
    fn get_or_eval(&mut self, st: &SideTable, row: &[BinObs], is_ask: bool, cap_tot: f64, vw: &[f64; 17], amp_i: usize, n_u: usize) -> (&[f64; 32], &[f64; 32], f64) {
        let key = (cap_tot.to_bits(), amp_i);
        if let Some(i) = self.keys[..self.len].iter().position(|k| *k == key) { return (&self.fees[i], &self.tots[i], self.max_f[i]); }
        let slot = if self.len < 16 { let s = self.len; self.len += 1; s } else { 15 };
        self.keys[slot] = key;
        self.max_f[slot] = st.eval_side(row, is_ask, cap_tot, vw, n_u, &mut self.fees[slot], &mut self.tots[slot]);
        (&self.fees[slot], &self.tots[slot], self.max_f[slot])
    }
}

#[allow(clippy::too_many_arguments)]
pub fn screen_configs_multi(
    segs: &[SegmentView], cfg_params: &[f64], st_th_vec: &[f64], cand_wx: &[f64], cand_wy: &[f64],
    _lut: &[f64], entry_holding: bool, init_quote_y: f64, op_cost: f64, min_res: f64, max_share: f64,
    max_reb: i32, min_depth: f64, min_flow: f64, tox_min_samp: i32, tox_bps: f64, mk_sec: i64, max_age: i64, out_agg: &mut [f64],
) -> i32 {
    let b_cnt = st_th_vec.len();
    if segs.is_empty() || b_cnt == 0 || cfg_params.len() < b_cnt * 10 || out_agg.len() < b_cnt * 5 { return 0; }
    out_agg[..b_cnt * 5].fill(0.0);
    let mut uniq_lbs = Vec::<usize>::with_capacity(32);
    for b in 0..b_cnt {
        let lb = cfg_params[b * 10 + 6] as usize;
        if !uniq_lbs.contains(&lb) { uniq_lbs.push(lb); }
    }
    let (mut uniq_bids, mut uniq_asks, mut cand_pair) = (Vec::with_capacity(32), Vec::with_capacity(32), Vec::with_capacity(55));
    for ci in 0..55usize {
        let (mut bv, mut av) = (SideWeights { w: [0.0; 8] }, SideWeights { w: [0.0; 8] });
        bv.w.copy_from_slice(&cand_wy[ci * 17..ci * 17 + 8]);
        av.w.copy_from_slice(&cand_wx[ci * 17 + 9..ci * 17 + 17]);
        let bi = uniq_bids.iter().position(|x| *x == bv).unwrap_or_else(|| { uniq_bids.push(bv); uniq_bids.len() - 1 });
        let ai = uniq_asks.iter().position(|x| *x == av).unwrap_or_else(|| { uniq_asks.push(av); uniq_asks.len() - 1 });
        if bi < 32 && ai < 32 && !cand_pair.iter().any(|p: &(usize, usize, usize)| p.0 == bi && p.1 == ai) { cand_pair.push((bi, ai, ci)); }
    }
    let (n_ub, n_ua, st_b, st_a) = (uniq_bids.len().min(32), uniq_asks.len().min(32), SideTable::build(&uniq_bids[..uniq_bids.len().min(32)]), SideTable::build(&uniq_asks[..uniq_asks.len().min(32)]));
    let preps: Vec<(&SegmentView, SegScreenData)> = segs.iter().filter_map(|s| {
        prepare_screen_seg(s, entry_holding, init_quote_y, max_share, tox_min_samp, tox_bps, mk_sec, max_age, &uniq_lbs).map(|p| (s, p))
    }).collect();
    if preps.is_empty() { return 0; }
    let n_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).min(b_cnt).max(1);
    let chunk_sz = (b_cnt + n_threads - 1) / n_threads;
    const ZERO32: [f64; 32] = [0.0; 32];
    std::thread::scope(|scope| {
        for (ti, chunk) in out_agg[..b_cnt * 5].chunks_mut(chunk_sz * 5).enumerate() {
            let (b0, preps_r, stb_r, sta_r, cp_r, lbs_r) = (ti * chunk_sz, &preps, &st_b, &st_a, &cand_pair, &uniq_lbs);
            scope.spawn(move || {
                let n_loc = chunk.len() / 5;
                let (mut b_cache, mut a_cache) = (SideCache::new(), SideCache::new());
                let ((mut b_base, mut b_st, mut b_inv), (mut a_base, mut a_st, mut a_inv)) = (([0.0f64; 32], [0.0f64; 32], [0.0f64; 32]), ([0.0f64; 32], [0.0f64; 32], [0.0f64; 32]));
                let mut runs: Vec<CfgRun> = Vec::with_capacity(n_loc);
                for &(seg, ref d) in preps_r {
                    let (sx_f, sy_f) = (POW10_F64[d.dx], POW10_F64[d.dy]);
                    runs.clear();
                    for bi_rel in 0..n_loc {
                        let (b, cp) = (b0 + bi_rel, &cfg_params[(b0 + bi_rel) * 10..(b0 + bi_rel + 1) * 10]);
                        let (lam, kap, tgt, min_imp, unc, cool, lb, eff_th, tr_th, hor, st_th) = (cp[0], cp[1], cp[2], cp[3], cp[4], cp[5], cp[6] as usize, cp[7], cp[8], cp[9], st_th_vec[b]);
                        let seg_hor = if d.bin_step <= 50 && (hor - 480.0).abs() < 1e-6 { js_round(480.0 * (100.0 / (d.bin_step as f64).max(10.0)).powf(1.65).min(15.0)) as f64 } else { hor };
                        runs.push(CfgRun {
                            lam, seg_lam: if d.bin_step <= 50 { lam * d.seg_scale } else { lam }, kap, tgt, eff_th, tr_th, st_th,
                            bth: (2.6 * tr_th).max(8.0 * ((d.bin_step as f64) / 10000.0)).clamp(0.065, 0.14),
                            seg_cool: if d.bin_step <= 30 && (cool - 120.0).abs() < 1e-6 { cool.max(300.0) } else { cool },
                            open_m: (min_imp + 1.85 * unc) * d.seg_scale.max(0.25), reb_m: (min_imp + 1.85 * unc) * d.seg_scale.max(0.60),
                            seg_hor, hor_mult: d.fwin_const.map(|fw| (seg_hor / fw) * ((2.0 * fw / (2.0 * fw).max(seg_hor)).powf(d.de) * d.rs)),
                            lb, lb_idx: lbs_r.iter().position(|&x| x == lb).unwrap_or(0),
                            wx: d.init_x, wy: d.init_y, pfx: 0.0, pfy: 0.0, r_fee: 0.0, peak_nav: d.init_nav, max_dd: 0.0,
                            last_act: -1e12, rebalances: 0, prev_reg: 0, active_steps: 0, sh_bid: [0; 16], sh_val: [0.0; 16], n_sh: 0,
                        });
                    }
                    for t in 0..d.t_len {
                        b_cache.reset();
                        a_cache.reset();
                        let (px, ts, aid_t, row) = (seg.snap_px[t], seg.snap_t[t] as f64, seg.snap_aid[t], &d.obs[t * 17..(t + 1) * 17]);
                        let (ex_d, flow_y) = (if seg.snap_ed[t].is_finite() { seg.snap_ed[t] } else { 0.0 }, if seg.snap_flow[t].is_finite() { seg.snap_flow[t] } else { 0.0 });
                        for st in &mut runs {
                            let lbi = &d.lb_cache[st.lb_idx][t];
                            let (mut px_s, mut py_s, mut sh_pos) = (0.0, 0.0, [(0.0f64, 0.0f64, 0.0f64, 0.0f64, false); 16]);
                            if t > 0 && st.n_sh > 0 {
                                for i in 0..st.n_sh {
                                    let off_s = st.sh_bid[i] - aid_t + 8;
                                    if (0..17).contains(&off_s) {
                                        let o = &row[off_s as usize];
                                        if o.ok {
                                            let (dx_c, dy_c) = (st.sh_val[i] * o.ax_s1, st.sh_val[i] * o.ay_s1);
                                            (px_s, py_s, sh_pos[i]) = (px_s + dx_c, py_s + dy_c, (dx_c, dy_c, o.bl + o.ay, dx_c * o.bp + dy_c, true));
                                            if o.s0_p_s1 > 0.0 {
                                                let disc = o.s0_p_s1 / (o.s0_p_s1 + 2.0 * st.sh_val[i]).max(1e-12);
                                                (st.pfx, st.pfy) = (st.pfx + st.sh_val[i] * disc * o.dfgx, st.pfy + st.sh_val[i] * disc * o.dfgy);
                                            }
                                        }
                                    } else if let Some(ib) = find_bin_idx(seg.bin_id, seg.snap_off[t] as usize, seg.snap_off[t + 1] as usize, st.sh_bid[i]).filter(|&ib| (seg.bin_flags[ib] & 7) == 7) {
                                        let s1 = (seg.bin_sup_hi[ib] as f64) * Q64_F + (seg.bin_sup_lo[ib] as f64);
                                        if s1 > 0.0 {
                                            let (ax, ay, bp) = ((seg.bin_ax[ib] as f64) / sx_f, (seg.bin_ay[ib] as f64) / sy_f, d.anchor * d.step_ratio.powi(st.sh_bid[i]));
                                            let (dx_c, dy_c) = (st.sh_val[i] * ax / s1, st.sh_val[i] * ay / s1);
                                            (px_s, py_s, sh_pos[i]) = (px_s + dx_c, py_s + dy_c, (dx_c, dy_c, ax * bp + ay, dx_c * bp + dy_c, true));
                                            if let Some((s0_u, s1_u, dx_u, dy_u)) = find_bin_idx(seg.bin_id, seg.snap_off[t - 1] as usize, seg.snap_off[t] as usize, st.sh_bid[i]).and_then(|ia| step_deltas(seg, ia, ib)) {
                                                let disc = ((s0_u + s1_u) as f64) / (((s0_u + s1_u) as f64) + 2.0 * st.sh_val[i]).max(1e-12);
                                                (st.pfx, st.pfy) = (st.pfx + st.sh_val[i] * disc * (dx_u as f64 / Q64_F) / (Q64_F * sx_f), st.pfy + st.sh_val[i] * disc * (dy_u as f64 / Q64_F) / (Q64_F * sy_f));
                                            }
                                        }
                                    }
                                }
                            }
                            let (tot_x, tot_y) = (st.wx + px_s + st.pfx, st.wy + py_s + st.pfy);
                            let nav_v = tot_x * px + tot_y;
                            st.peak_nav = st.peak_nav.max(nav_v);
                            if st.peak_nav > 1e-12 { st.max_dd = st.max_dd.max((st.peak_nav - nav_v).max(0.0) / st.peak_nav); }
                            let is_open = st.n_sh > 0;
                            if is_open { st.active_steps += 1; }
                            let stress = ((t + 2).saturating_sub(st.lb).max(1) <= t && (lbi.step_min < -st.st_th || lbi.min_cum < -1.5 * st.st_th)) || ex_d < min_depth || d.bleed_r[t] < -st.bth;
                            let admitted = !(flow_y > 0.0 && flow_y < min_flow) && !stress;
                            let up = admitted && (lbi.eff_v > if st.prev_reg == 1 { st.eff_th * 0.8 } else { st.eff_th }) && (lbi.tr_v > st.tr_th);
                            let dt_reg = admitted && (lbi.eff_v > if st.prev_reg == -1 { st.eff_th * 0.8 } else { st.eff_th }) && (lbi.tr_v < -st.tr_th);
                            let conf_dt = (dt_reg && st.prev_reg == -1) || d.tox_b[t];
                            st.prev_reg = if up { 1 } else if dt_reg { -1 } else { 0 };
                            if ((stress && is_open) || (conf_dt && is_open && (px_s * px + py_s > 1e-9) && (py_s > 0.15 * (px_s * px + py_s)))) && tot_y >= op_cost {
                                (st.wx, st.wy, st.r_fee, st.pfx, st.pfy, st.n_sh, st.last_act) = (tot_x, (tot_y - op_cost).max(0.0), st.r_fee + st.pfx * px + st.pfy, 0.0, 0.0, 0, ts);
                                continue;
                            }
                            if !admitted || tot_y < op_cost || (ts - st.last_act < st.seg_cool) || st.rebalances >= max_reb { continue; }
                            let (amp_i, st_move, vw) = (lbi.amp_i, lbi.st_move, &d.vw_table[lbi.amp_i - 2]);
                            let sv_r = match st.hor_mult {
                                Some(m) => d.base_ff[t] * m,
                                None => if d.base_ff[t] > 0.0 && d.fwin[t] > 0.0 {
                                    let fw = d.fwin[t];
                                    d.base_ff[t] * (st.seg_hor / fw) * ((2.0 * fw / (2.0 * fw).max(st.seg_hor)).powf(d.de) * d.rs)
                                } else { 0.0 },
                            };
                            let cur_u = if is_open {
                                let (mut cfee, mut cbt, mut cat) = (0.0, 0.0, 0.0);
                                for i in 0..st.n_sh {
                                    let (dx_c, dy_c, bliq, pl, ok) = sh_pos[i];
                                    if !ok { continue; }
                                    let off_s = st.sh_bid[i] - aid_t + 8;
                                    let vwr = if (0..17).contains(&off_s) { vw[off_s as usize] } else { (if (off_s - 8).abs() <= amp_i as i32 { 1.0 } else { 0.15 }) / (2.0 * (amp_i as f64)).max(2.0) };
                                    if bliq > 0.0 && pl > 0.0 { cfee += sv_r * (pl / (bliq + pl).max(1e-12)) * vwr; }
                                    (cbt, cat) = (cbt + dy_c, cat + dx_c * px);
                                }
                                let (cal, ctr) = ((0.5 * cbt * st_move).max(0.25 * cat * st_move), if nav_v > 1e-9 { (cat + cbt * 0.3) / nav_v } else { 0.0 });
                                cfee - 0.25 * (cbt + cat) * st_move * st_move - st.lam * cal - st.kap * (ctr - st.tgt) * (ctr - st.tgt)
                            } else { 0.0 };
                            let (max_bcap, dt_m) = ((tot_y - min_res - op_cost).max(0.0).min(ex_d.max(0.0)), if dt_reg || d.tox_b[t] { 0.0 } else { 1.0 });
                            let (eff_lam, thresh) = (if is_open { st.lam } else { st.seg_lam }, if is_open { cur_u + st.reb_m } else { st.open_m });
                            let (stm2, c_pen, ai) = (0.25 * st_move * st_move, op_cost + eff_lam * op_cost, amp_i - 2);
                            let (b_pen_h, a_pen_h) = (stm2 + 0.25 * st_move * eff_lam, stm2 + 0.125 * st_move * eff_lam);
                            let ub_b = if dt_m > 0.0 && max_bcap > 0.0 && sv_r * d.max_br[t][ai] > b_pen_h { sv_r * d.ub_bf[t][ai] } else { 0.0 };
                            let ub_a = if tot_x > 0.0 && sv_r * d.max_ar[t][ai] > a_pen_h { sv_r * d.ub_af[t][ai] } else { 0.0 };
                            if ub_b + ub_a - c_pen <= thresh { continue; }
                            let (bf_ref, bt_ref, max_bf) = if dt_m > 0.0 && max_bcap > 0.0 {
                                b_cache.get_or_eval(stb_r, row, false, max_bcap, vw, amp_i, n_ub)
                            } else { (&ZERO32, &ZERO32, 0.0) };
                            let (af_ref, at_ref, max_af) = if tot_x > 0.0 {
                                a_cache.get_or_eval(sta_r, row, true, tot_x, vw, amp_i, n_ua)
                            } else { (&ZERO32, &ZERO32, 0.0) };
                            if sv_r * (max_bf + max_af) - c_pen <= thresh { continue; }
                            let (mut max_bb, mut max_bb_st, mut max_ab, mut max_ab_st) = (f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
                            for u in 0..n_ub {
                                let (bb, bst) = (sv_r * bf_ref[u] - stm2 * bt_ref[u] - c_pen, 0.5 * bt_ref[u] * st_move * eff_lam);
                                (b_base[u], b_st[u], max_bb, max_bb_st) = (bb, bst, max_bb.max(bb), max_bb_st.max(bb - bst));
                            }
                            for u in 0..n_ua {
                                let at = at_ref[u] * px;
                                let (ab, ast) = (sv_r * af_ref[u] - stm2 * at, 0.25 * at * st_move * eff_lam);
                                (a_base[u], a_st[u], max_ab, max_ab_st) = (ab, ast, max_ab.max(ab), max_ab_st.max(ab - ast));
                            }
                            if (max_bb_st + max_ab).min(max_bb + max_ab_st) <= thresh { continue; }
                            let nav_inv = if nav_v > 1e-9 { 1.0 / nav_v } else { 0.0 };
                            for u in 0..n_ub { b_inv[u] = bt_ref[u] * 0.3 * nav_inv - st.tgt; }
                            for u in 0..n_ua { a_inv[u] = at_ref[u] * px * nav_inv; }
                            let (mut best_ci, mut best_u) = (None::<usize>, -1e18f64);
                            for &(bi, ai, ci) in cp_r.iter() {
                                if bt_ref[bi] + at_ref[ai] <= 1e-6 { continue; }
                                let dv = a_inv[ai] + b_inv[bi];
                                let u = b_base[bi] + a_base[ai] - b_st[bi].max(a_st[ai]) - st.kap * dv * dv;
                                if u > best_u { (best_u, best_ci) = (u, Some(ci)); }
                            }
                            if let Some(ci) = best_ci.filter(|_| best_u > thresh) {
                                let (cwx, cwy, mut ux, mut uy, mut nn) = (&cand_wx[ci * 17..(ci + 1) * 17], &cand_wy[ci * 17..(ci + 1) * 17], 0.0, 0.0, 0usize);
                                for r in 0..17usize {
                                    if r == 8 { continue; }
                                    let o = &row[r];
                                    let dy_v = if r < 8 && o.elig_b && cwy[r] > 0.0 { (max_bcap * cwy[r]).min(o.cap_y) * dt_m } else { 0.0 };
                                    let dx_v = if r > 8 && o.elig_a && cwx[r] > 0.0 { (tot_x * cwx[r]).min(o.cap_x) } else { 0.0 };
                                    if dx_v > 0.0 || dy_v > 0.0 {
                                        let (shx, shy) = (if o.ax > 0.0 { o.sup * dx_v / o.ax } else { 0.0 }, if o.ay > 0.0 { o.sup * dy_v / o.ay } else { 0.0 });
                                        let nsh = if o.ax > 0.0 && o.ay > 0.0 { shx.min(shy) } else if o.ax > 0.0 { shx } else { shy };
                                        if nsh > 0.0 && nn < 16 { (st.sh_bid[nn], st.sh_val[nn], nn) = (aid_t + (r as i32) - 8, nsh, nn + 1); }
                                    }
                                    (ux, uy) = (ux + dx_v, uy + dy_v);
                                }
                                if nn > 0 {
                                    if is_open { st.rebalances += 1; }
                                    (st.wx, st.wy, st.r_fee, st.pfx, st.pfy, st.n_sh, st.last_act) = (tot_x - ux, (tot_y - uy - op_cost).max(0.0), st.r_fee + st.pfx * px + st.pfy, 0.0, 0.0, nn, ts);
                                }
                            }
                        }
                    }
                    let (p_end, c0, c1) = (seg.snap_px[d.t_len - 1], seg.snap_off[d.t_len - 1] as usize, seg.snap_off[d.t_len] as usize);
                    for (st, oa) in runs.iter().zip(chunk.chunks_exact_mut(5)) {
                        let (mut px_e, mut py_e) = (0.0, 0.0);
                        for i in 0..st.n_sh {
                            if let Some(bi) = find_bin_idx(seg.bin_id, c0, c1, st.sh_bid[i]).filter(|&bi| (seg.bin_flags[bi] & 7) == 7) {
                                let sl = (seg.bin_sup_hi[bi] as f64) * Q64_F + (seg.bin_sup_lo[bi] as f64);
                                if sl > 0.0 { (px_e, py_e) = (px_e + st.sh_val[i] * ((seg.bin_ax[bi] as f64) / sx_f) / sl, py_e + st.sh_val[i] * ((seg.bin_ay[bi] as f64) / sy_f) / sl); }
                            }
                        }
                        let end_nav = (st.wx + px_e + st.pfx) * p_end + (st.wy + py_e + st.pfy);
                        oa[0] += (end_nav - (d.init_x * p_end + d.init_y)) / d.init_nav * 100.0;
                        oa[1] = oa[1].max(st.max_dd * 100.0);
                        oa[2] += st.r_fee + st.pfx * p_end + st.pfy;
                        oa[3] += st.rebalances as f64;
                        oa[4] += st.active_steps as f64;
                    }
                }
            });
        }
    });
    1
}

fn oracle_weights() -> &'static [[[f64; 12]; 12]; 3] {
    static OW: OnceLock<[[[f64; 12]; 12]; 3]> = OnceLock::new();
    OW.get_or_init(|| {
        let mut t = [[[0.0f64; 12]; 12]; 3];
        for (sh, r) in t.iter_mut().enumerate() { for n in 1..=12 { let _ = shape_weights(n, sh as u8, 0.5, 0.0, &mut r[n - 1][..n]); } }
        t
    })
}

#[derive(Clone, Copy, Default)] struct WinStepBin { ok: bool, pok: bool, fee_idx: u16, ax: u64, ay: u64, sup: u128, sum: u128 }
#[derive(Default)] struct WinCache { b_bi: [usize; 12], a_bi: [usize; 12], nb_b: usize, nb_a: usize, n_bins: usize, n_steps: usize, steps: Vec<WinStepBin>, fees: Vec<(u128, u128)> }

fn build_win_cache_into(seg: &SegmentView, w0: usize, w1: usize, max_w: usize, wc: &mut WinCache) {
    let (s0, s1, aid0) = (seg.snap_off[w0] as usize, seg.snap_off[w0 + 1] as usize, seg.snap_aid[w0]);
    (wc.nb_b, wc.nb_a) = (0, 0);
    for bi in s0..s1 {
        if (seg.bin_sup_lo[bi] == 0 && seg.bin_sup_hi[bi] == 0) || (seg.bin_flags[bi] & 2) == 0 { continue; }
        if seg.bin_id[bi] < aid0 && seg.bin_ay[bi] > 0 && seg.bin_ax[bi] == 0 {
            if wc.nb_b < max_w { (wc.b_bi[wc.nb_b], wc.nb_b) = (bi, wc.nb_b + 1); }
            else { wc.b_bi.copy_within(1..max_w, 0); wc.b_bi[max_w - 1] = bi; }
        } else if seg.bin_id[bi] > aid0 && seg.bin_ax[bi] > 0 && seg.bin_ay[bi] == 0 && wc.nb_a < max_w {
            (wc.a_bi[wc.nb_a], wc.nb_a) = (bi, wc.nb_a + 1);
        }
    }
    wc.b_bi[..wc.nb_b].reverse();
    let (n_bins, n_steps) = (wc.nb_b + wc.nb_a, w1 - w0);
    (wc.n_bins, wc.n_steps) = (n_bins, n_steps);
    wc.steps.resize(n_bins * n_steps, WinStepBin::default());
    wc.fees.clear();
    let (mut bids, mut prev_idx, mut prev_c0) = ([0i32; 24], [0usize; 24], s0);
    for i in 0..wc.nb_b { (bids[i], prev_idx[i]) = (seg.bin_id[wc.b_bi[i]], wc.b_bi[i]); }
    for i in 0..wc.nb_a { (bids[wc.nb_b + i], prev_idx[wc.nb_b + i]) = (seg.bin_id[wc.a_bi[i]], wc.a_bi[i]); }
    for (sr, t) in ((w0 + 1)..=w1).enumerate() {
        let (c0, c1) = (seg.snap_off[t] as usize, seg.snap_off[t + 1] as usize);
        let stride = c0.wrapping_sub(prev_c0);
        for k in 0..n_bins {
            let ia = prev_idx[k];
            let ib_opt = if ia != usize::MAX && ia.wrapping_add(stride) >= c0 && ia.wrapping_add(stride) < c1 && seg.bin_id[ia.wrapping_add(stride)] == bids[k] {
                Some(ia.wrapping_add(stride))
            } else { find_bin_idx(seg.bin_id, c0, c1, bids[k]) };
            let Some(ib) = ib_opt else { prev_idx[k] = usize::MAX; wc.steps[sr * n_bins + k] = WinStepBin::default(); continue; };
            prev_idx[k] = ib;
            let (pok, sup) = ((seg.bin_flags[ib] & 7) == 7, u128_lohi(seg.bin_sup_lo[ib], seg.bin_sup_hi[ib]));
            let (mut ok, mut fee_idx, mut sum) = (false, u16::MAX, 0u128);
            if ia != usize::MAX {
                if let Some((s0_u, _, dx, dy)) = step_deltas(seg, ia, ib) {
                    (ok, sum) = (true, s0_u + sup);
                    if (dx != 0 || dy != 0) && wc.fees.len() < u16::MAX as usize { fee_idx = wc.fees.len() as u16; wc.fees.push((dx, dy)); }
                }
            }
            wc.steps[sr * n_bins + k] = WinStepBin { ok, pok, fee_idx, ax: seg.bin_ax[ib], ay: seg.bin_ay[ib], sup, sum };
        }
        prev_c0 = c0;
    }
}

#[allow(clippy::too_many_arguments)]
fn eval_cached_window(
    seg: &SegmentView, wc: &WinCache, w0: usize, w1: usize, shape_code: u8, width: usize,
    ix_r: u64, iy_r: u64, cost_r: u64, res_r: u64, cap_r: u64, max_bin_share: f64,
) -> Option<(f64, f64, f64)> {
    if iy_r < cost_r.saturating_add(res_r) { return None; }
    let ((av_y, av_x, aid0), (nb_b, nb_a, ow)) = (((iy_r - cost_r - res_r) as u128, ix_r as u128, seg.snap_aid[w0]), (wc.nb_b.min(width), wc.nb_a.min(width), oracle_weights()));
    const W_SCALE: u128 = 1_000_000_000_000;
    let max_sh_u = (max_bin_share.clamp(0.0, 1.0) * (W_SCALE as f64)).round() as u128;
    let (mut shares, mut k_map, mut n_sh, mut used_x, mut used_y, mut pr_x, mut pr_y) = ([0u128; 24], [0usize; 24], 0usize, 0u128, 0u128, 0u128, 0u128);
    for &(is_ask, cnt, idxs, base_k) in &[(false, nb_b, &wc.b_bi, 0usize), (true, nb_a, &wc.a_bi, wc.nb_b)] {
        if cnt == 0 { continue; }
        let ws = &ow[shape_code as usize][cnt - 1];
        for (i, &bi) in idxs[..cnt].iter().enumerate() {
            let (av, cap_raw) = if is_ask { (av_x, seg.bin_ax[bi] as u128) } else { (av_y, seg.bin_ay[bi] as u128) };
            let amt = ((av * ((ws[i] * (W_SCALE as f64)).round() as u128)) / W_SCALE).min((cap_raw * max_sh_u) / W_SCALE).min(u64::MAX as u128) as u64;
            if amt > 0 {
                let (dx_b, dy_b) = if is_ask { (amt, 0) } else { (0, amt) };
                if let Ok((sh, ox, oy)) = prop_share_u128(seg.bin_id[bi], aid0, seg.bin_ax[bi], seg.bin_ay[bi], u128_lohi(seg.bin_sup_lo[bi], seg.bin_sup_hi[bi]), dx_b, dy_b, cap_r, (seg.bin_flags[bi] & 4) != 0, (seg.bin_flags[bi] & 3) == 3) {
                    (shares[n_sh], k_map[n_sh], n_sh) = (sh, base_k + i, n_sh + 1);
                    (used_x, pr_x, used_y, pr_y) = (used_x + ox as u128, pr_x + ox as u128, used_y + oy as u128, pr_y + oy as u128);
                }
            }
        }
    }
    if n_sh == 0 { return None; }
    let (rem_x, rem_y) = ((ix_r as u128).saturating_sub(used_x), (iy_r as u128).saturating_sub(cost_r as u128).saturating_sub(used_y));
    for sr in (0..wc.n_steps).rev() {
        let (row, mut px_t, mut py_t, mut ok) = (&wc.steps[sr * wc.n_bins..(sr + 1) * wc.n_bins], 0u128, 0u128, true);
        for i in 0..n_sh {
            let sb = &row[k_map[i]];
            if !sb.pok || sb.sup == 0 || shares[i] > sb.sup / 10 { ok = false; break; }
            (px_t, py_t) = (px_t + mul_div_u128(shares[i], sb.ax as u128, sb.sup).unwrap_or(0), py_t + mul_div_u128(shares[i], sb.ay as u128, sb.sup).unwrap_or(0));
        }
        if ok { (pr_x, pr_y) = (px_t, py_t); break; }
    }
    let (mut gx, mut gy, mut any_ok, mut nxt) = ([0u128; 24], [0u128; 24], false, [(0u128, 0u128); 24]);
    let (mut lx, mut ly) = ([[(u128::MAX, u128::MAX, 0u128); 2]; 24], [[(u128::MAX, u128::MAX, 0u128); 2]; 24]);
    let step_df = |i: usize, sum: u128, df: u128, sh: u128, cache: &mut [[(u128, u128, u128); 2]; 24]| {
        if df == 0 { return 0; }
        let c = &mut cache[i];
        if c[0].0 == sum && c[0].1 == df { return c[0].2; }
        if c[1].0 == sum && c[1].1 == df { return c[1].2; }
        let v = mul_div_u128(df, sum, sum + 2 * sh).unwrap_or(0);
        (c[1], c[0]) = (c[0], (sum, df, v));
        v
    };
    for sr in 0..wc.n_steps {
        let (row, mut ok) = (&wc.steps[sr * wc.n_bins..(sr + 1) * wc.n_bins], true);
        for i in 0..n_sh {
            let sb = &row[k_map[i]];
            if !sb.ok || shares[i] > sb.sup / 10 { ok = false; break; }
            nxt[i] = if sb.fee_idx == u16::MAX { (gx[i], gy[i]) } else {
                let (dfgx, dfgy) = wc.fees[sb.fee_idx as usize];
                (gx[i] + step_df(i, sb.sum, dfgx, shares[i], &mut lx), gy[i] + step_df(i, sb.sum, dfgy, shares[i], &mut ly))
            };
        }
        if ok { any_ok = true; for i in 0..n_sh { (gx[i], gy[i]) = nxt[i]; } }
    }
    let (mut fee_x, mut fee_y) = (0u128, 0u128);
    if any_ok { for i in 0..n_sh { (fee_x, fee_y) = (fee_x + ckpt_fee_u128(shares[i], gx[i]).unwrap_or(0), fee_y + ckpt_fee_u128(shares[i], gy[i]).unwrap_or(0)); } }
    let p_end = seg.snap_px[w1];
    let end_nav = u128_to_human(rem_x + pr_x + fee_x, seg.dx) * p_end + u128_to_human(rem_y + pr_y + fee_y, seg.dy);
    let hodl_nav = u128_to_human(ix_r as u128, seg.dx) * p_end + u128_to_human(iy_r as u128, seg.dy);
    Some((end_nav - hodl_nav, u128_to_human(fee_x, seg.dx) * p_end + u128_to_human(fee_y, seg.dy), u128_to_human(cost_r as u128, seg.dy)))
}

fn split_windows(snap_t: &[i64], win_sec: i64, out: &mut Vec<(usize, usize)>) {
    out.clear();
    let (mut cur0, mut cur_len) = (0usize, 0usize);
    for i in 0..snap_t.len() {
        if cur_len >= 3 && snap_t[i] - snap_t[cur0] >= win_sec { out.push((cur0, i - 1)); (cur0, cur_len) = (i - 1, 2); }
        else { cur_len += 1; }
    }
    if cur_len >= 2 { out.push((cur0, snap_t.len() - 1)); }
}

#[allow(clippy::too_many_arguments)]
fn oracle_seg(seg: &SegmentView, entry_h: bool, init_y: f64, op_cost: f64, max_sh: f64, min_res: f64, win_sec: i64, out: &mut [f64]) {
    out.fill(0.0);
    if seg.t_len < 3 || seg.dx > 18 || seg.dy > 18 { return; }
    let init_xy = |tot: f64, px: f64| if entry_h { (scaled_float_u64(tot * 0.5 / px, seg.dx, false).unwrap_or(0), scaled_float_u64(tot * 0.5, seg.dy, false).unwrap_or(0)) }
        else { (0, scaled_float_u64(tot, seg.dy, false).unwrap_or(0)) };
    let ((ix_r, iy_r), cost_r, res_r, cap_r) = (init_xy(init_y, seg.snap_px[0]), scaled_float_u64(op_cost, seg.dy, true).unwrap_or(0), scaled_float_u64(min_res, seg.dy, true).unwrap_or(0), scaled_float_u64(max_sh, 9, false).unwrap_or(0));
    let init_nav = u128_to_human(iy_r as u128, seg.dy) + u128_to_human(ix_r as u128, seg.dx) * seg.snap_px[0];
    const SW: [usize; 5] = [1, 2, 4, 8, 12];
    let eval_wins = |wins: &[(usize, usize)], wc_full: Option<&WinCache>, wc_dyn: &mut WinCache| {
        let (mut cal, mut cgf, mut cct, mut cact) = (0.0, 0.0, 0.0, 0usize);
        for &(w0, w1) in wins {
            let wc_ref = if let Some(wf) = wc_full.filter(|_| wins.len() == 1 && (w0, w1) == (0, seg.t_len - 1)) { wf }
                else { build_win_cache_into(seg, w0, w1, 8, wc_dyn); &*wc_dyn };
            let ((wx_r, wy_r), mut bwa, mut bwgf, mut bwct, mut ok) = (init_xy(init_nav, seg.snap_px[w0]), 0.0, 0.0, 0.0, false);
            for sh in 0..3u8 { for &w in &SW[..4] {
                if let Some((al, gf, ct)) = eval_cached_window(seg, wc_ref, w0, w1, sh, w, wx_r, wy_r, cost_r, res_r, cap_r, max_sh) {
                    if al > bwa { (bwa, bwgf, bwct, ok) = (al, gf, ct, true); }
                }
            }}
            (cal, cgf, cct) = (cal + bwa, cgf + bwgf, cct + bwct);
            if ok { cact += 1; }
        }
        (cal, cgf, cct, wins.len(), cact)
    };
    let ((bs_al, bs_gf, bs_sh, bs_w), (b_al, b_gf, b_ct, b_wins, b_act)) = std::thread::scope(|s| {
        let h1 = s.spawn(|| {
            let mut wc = WinCache::default();
            build_win_cache_into(seg, 0, seg.t_len - 1, 12, &mut wc);
            let (mut ba, mut bgf, mut bsh, mut bw) = (0.0, 0.0, -1i32, 0usize);
            for sh in 0..3u8 { for &w in &SW {
                if let Some((al, gf, _)) = eval_cached_window(seg, &wc, 0, seg.t_len - 1, sh, w, ix_r, iy_r, cost_r, res_r, cap_r, max_sh) {
                    if al > ba { (ba, bsh, bw, bgf) = (al, sh as i32, w, gf); }
                }
            }}
            (ba, bgf, bsh, bw, wc)
        });
        let (mut wins_list, mut wc_dyn, mut best) = (Vec::new(), WinCache::default(), None::<(f64, f64, f64, usize, usize)>);
        if win_sec < 3600 {
            split_windows(seg.snap_t, win_sec, &mut wins_list);
            if wins_list.len() > 1 || wins_list.first().copied() != Some((0, seg.t_len - 1)) { best = Some(eval_wins(&wins_list, None, &mut wc_dyn)); }
        }
        let (ba, bgf, bsh, bw, wc_full) = h1.join().unwrap();
        split_windows(seg.snap_t, win_sec.max(3600), &mut wins_list);
        let cand = eval_wins(&wins_list, Some(&wc_full), &mut wc_dyn);
        if best.is_none_or(|b| cand.0 > b.0) { best = Some(cand); }
        ((ba, bgf, bsh, bw), best.unwrap_or((0.0, 0.0, 0.0, 0, 0)))
    });
    out.copy_from_slice(&[
        if init_nav > 0.0 { bs_al / init_nav * 100.0 } else { 0.0 }, bs_sh as f64, bs_w as f64, bs_al, bs_gf,
        if init_nav > 0.0 { b_al / init_nav * 100.0 } else { 0.0 }, b_gf, b_ct, b_wins as f64, b_act as f64,
    ]);
}

pub fn oracle_windows_multi(segs: &[SegmentView], entry_h: bool, init_y: f64, op_cost: f64, max_sh: f64, min_res: f64, win_sec: i64, out_res: &mut [f64]) {
    if out_res.len() < segs.len() * 10 { return; }
    if segs.len() == 1 { oracle_seg(&segs[0], entry_h, init_y, op_cost, max_sh, min_res, win_sec, &mut out_res[..10]); return; }
    std::thread::scope(|scope| {
        for (seg, out) in segs.iter().zip(out_res.chunks_exact_mut(10)) {
            scope.spawn(move || oracle_seg(seg, entry_h, init_y, op_cost, max_sh, min_res, win_sec, out));
        }
    });
}
