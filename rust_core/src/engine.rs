#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::sync::OnceLock;
use crate::math::{
    calc_bin_id, cvar, cvar5, js_round, prop_share_u128, scaled_float_u64, shape_weights,
    snap_active_bin_int, unpack_u64_pair, EPS, MAX_BINS,
};

pub const REG_HEALTHY: i32 = 0;
pub const REG_UPTREND: i32 = 1;
pub const REG_DOWNTREND: i32 = 2;
pub const REG_STRESS: i32 = 3;
pub const REG_DEAD: i32 = 4;
pub const REG_DIST: i32 = 5;
pub const REG_UNKNOWN: i32 = 6;
pub const FLAG_TOKEN_SAFETY_UNK: i32 = 1;
pub const FLAG_HOLDER_UNK: i32 = 2;
pub const FLAG_EXIT_DEPTH_LOW: i32 = 4;
pub const FLAG_FLOW_LOW: i32 = 8;
pub const FLAG_FLOW_UNK: i32 = 16;
pub const FLAG_SLOW_BLEED: i32 = 32;
pub const FLAG_TOXIC_BID: i32 = 64;
pub const FLAG_TOXIC_ASK: i32 = 128;
pub const FLAG_WARMUP: i32 = 256;
pub const FLAG_TOKEN_RISK: i32 = 512;
pub const FLAG_HOLDER_CONC: i32 = 1024;

#[derive(Clone, Copy, Default)]
pub struct BinRow { pub id: i32, pub x: f64, pub y: f64, pub liq: f64 }
#[derive(Clone, Copy, Default)]
pub struct RiskRes {
    pub bid: f64, pub post_x: f64, pub post_y: f64, pub worst_ratio: f64, pub stress_loss: f64,
    pub stressed_val: f64, pub tot_x: f64, pub tot_y: f64, pub nav_v: f64, pub headroom: f64,
    pub exit_ok: bool, pub viol_mask: i32,
}
#[derive(Clone, Copy)]
pub struct EngineCfg {
    pub anchor: f64, pub step_bps: f64, pub max_inv_ratio: f64, pub max_inv_tokens: f64,
    pub min_sol_res: f64, pub max_loss_sol: f64, pub stress_drop: f64, pub max_bin_share: f64,
    pub op_cost: f64, pub cooldown: f64, pub max_reb: i32, pub max_turn: f64, pub max_ref_age: f64,
    pub lambda: f64, pub kappa: f64, pub target_ratio: f64, pub beta: f64, pub min_imp: f64,
    pub unc_sol: f64, pub delay: f64, pub fee_bps: f64, pub proto_share: f64, pub f_steps: i32,
    pub f_hor: f64, pub mk_sec: f64, pub lb: i32, pub min_obs: i32, pub eff_th: f64, pub tr_th: f64,
    pub st_th: f64, pub holder_out_th: f64, pub tox_bps: f64, pub tox_min_samp: i32,
    pub min_depth: f64, pub max_holder_share: f64, pub min_flow: f64, pub slippage_bps: f64,
}
impl EngineCfg {
    pub fn from_slice(s: &[f64], js: bool) -> Self {
        let g = |ci: usize, ji: usize, d: f64| s.get(if js { ji } else { ci }).copied().unwrap_or(d);
        Self {
            anchor: g(0, 1, 1e-4), step_bps: g(1, 0, 100.0), max_inv_ratio: g(2, 2, 0.65),
            max_inv_tokens: g(3, 3, 2e5), min_sol_res: g(4, 4, 1.0), max_loss_sol: g(5, 5, 6.0),
            stress_drop: g(6, 6, 0.6), max_bin_share: g(7, 7, 0.1), op_cost: g(8, 14, 0.002),
            cooldown: g(9, 15, 120.0), max_reb: g(10, 17, 8.0) as i32, max_turn: g(11, 18, 30.0),
            max_ref_age: g(12, 19, 120.0), lambda: g(13, 8, 0.5), kappa: g(14, 9, 0.2),
            target_ratio: g(15, 10, 0.45), beta: g(16, 11, 0.95), min_imp: g(17, 12, 0.005),
            unc_sol: g(18, 13, 0.005), delay: g(19, 16, 10.0), fee_bps: g(20, 35, 30.0),
            proto_share: g(21, 36, 0.05), f_steps: g(22, 33, 8.0) as i32, f_hor: g(23, 34, 480.0),
            mk_sec: g(24, 24, 30.0), lb: g(25, 25, 12.0) as i32, min_obs: g(26, 26, 3.0) as i32,
            eff_th: g(27, 27, 0.65), tr_th: g(28, 28, 0.025), st_th: g(29, 29, 0.2),
            holder_out_th: g(30, 30, 0.1), tox_bps: g(31, 31, 100.0), tox_min_samp: g(32, 32, 3.0) as i32,
            min_depth: g(33, 21, 2.0), max_holder_share: g(34, 22, 0.55), min_flow: g(35, 23, 1.0),
            slippage_bps: g(36, 37, 50.0),
        }
    }
    #[inline] pub fn from_c_slice(cfg: &[f64]) -> Self { Self::from_slice(cfg, false) }
    #[inline] pub fn from_js_defaults_slice(c: &[f64]) -> Self { Self::from_slice(c, true) }
}

#[derive(Clone)]
pub struct PriceWin { pub anchor: f64, pub step_bps: f64, pub mid: i32, pub px: [f64; 161], pub inv: [f64; 161] }
impl PriceWin {
    pub fn new(anchor: f64, step_bps: f64, mid: i32) -> Self {
        let (mut px, mut inv, step) = ([0.0f64; 161], [0.0f64; 161], 1.0 + step_bps / 10000.0);
        let (p0, inv_step) = (anchor * step.powi(mid), 1.0 / step);
        (px[80], inv[80]) = (p0, 1.0 / p0);
        for i in 1..=80 {
            (px[80 + i], px[80 - i]) = (px[80 + i - 1] * step, px[80 - i + 1] * inv_step);
            (inv[80 + i], inv[80 - i]) = (inv[80 + i - 1] * inv_step, inv[80 - i + 1] * step);
        }
        Self { anchor, step_bps, mid, px, inv }
    }
    #[inline] pub fn get(&self, bid: i32) -> f64 {
        let o = (bid as i64) - (self.mid as i64) + 80;
        if (0..=160).contains(&o) { self.px[o as usize] } else { self.anchor * (1.0 + self.step_bps / 10000.0).powi(bid) }
    }
    #[inline] pub fn get_inv(&self, bid: i32) -> f64 {
        let o = (bid as i64) - (self.mid as i64) + 80;
        if (0..=160).contains(&o) { self.inv[o as usize] } else { 1.0 / self.get(bid) }
    }
}

struct WeightTables { mode_wb: [[f64; 8]; 15], mode_wa: [[f64; 8]; 15], hybrid_w: [[f64; 8]; 5] }
fn weight_tables() -> &'static WeightTables {
    static WT: OnceLock<WeightTables> = OnceLock::new();
    WT.get_or_init(|| {
        let mut t = WeightTables { mode_wb: [[0.0; 8]; 15], mode_wa: [[0.0; 8]; 15], hybrid_w: [[0.0; 8]; 5] };
        for (si, &sh) in [0u8, 1, 2, 3, 3].iter().enumerate() {
            let (ab, aa, sb, sa) = if si == 4 { (0.75, 0.25, -1.0, 1.0) } else { (0.5, 0.5, 0.0, 0.0) };
            for (wi, &w) in [2usize, 4, 8].iter().enumerate() {
                let _ = shape_weights(w, sh, ab, sb, &mut t.mode_wb[si * 3 + wi]);
                let _ = shape_weights(w, sh, aa, sa, &mut t.mode_wa[si * 3 + wi]);
            }
        }
        for (ai, &ha) in [0.0, 0.25, 0.5, 0.75, 1.0].iter().enumerate() {
            let _ = shape_weights(4, 3, ha, 0.0, &mut t.hybrid_w[ai]);
        }
        t
    })
}

pub enum PoolView<'a> {
    None,
    Slice { base_id: i32, ext: &'a [f64], blocked: Option<&'a [u8]> },
    SortedPairs { ids: &'a [i32], ext: &'a [f64], blocked: &'a [u8], demo_fallback: f64 },
}
impl<'a> PoolView<'a> {
    #[inline] pub fn get(&self, bid: i32) -> (f64, bool) {
        match self {
            PoolView::None => (0.0, false),
            PoolView::Slice { base_id, ext, blocked } => {
                let o = (bid as i64) - (*base_id as i64);
                if o >= 0 && (o as usize) < ext.len() {
                    (ext[o as usize], blocked.is_some_and(|b| (o as usize) < b.len() && b[o as usize] != 0))
                } else { (0.0, false) }
            }
            PoolView::SortedPairs { ids, ext, blocked, demo_fallback } => {
                ids.binary_search(&bid).map_or((*demo_fallback, false), |i| (ext[i], blocked.get(i).copied().unwrap_or(0) != 0))
            }
        }
    }
    #[inline] pub fn is_empty(&self) -> bool {
        match self {
            PoolView::None => true,
            PoolView::Slice { ext, .. } => ext.is_empty(),
            PoolView::SortedPairs { ids, demo_fallback, .. } => ids.is_empty() && *demo_fallback <= 0.0,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn classify_core(
    h_t: &[f64], h_p: &[f64], cfg: &EngineCfg, prev_reg: i32, paper: bool, token_safe: Option<bool>,
    holder_share: Option<f64>, holder_outflow: Option<f64>, buy_imbalance: Option<f64>, exit_depth: Option<f64>,
    flow_sol: Option<f64>, bid_cnt: i32, bid_bps: Option<f64>, ask_cnt: i32, ask_bps: Option<f64>, bleed_max: f64,
) -> (i32, i32, f64) {
    let mut fm = if token_safe == Some(false) || (!paper && token_safe != Some(true)) { FLAG_TOKEN_RISK }
        else if token_safe != Some(true) { FLAG_TOKEN_SAFETY_UNK } else { 0 };
    match holder_share {
        Some(hs) if hs.is_finite() => if hs > cfg.max_holder_share { fm |= FLAG_HOLDER_CONC; },
        _ => fm |= FLAG_HOLDER_UNK,
    }
    if exit_depth.is_none_or(|ed| !ed.is_finite() || ed < cfg.min_depth) { fm |= FLAG_EXIT_DEPTH_LOW; }
    let fs_ok = flow_sol.is_some_and(f64::is_finite);
    if (fs_ok && flow_sol.unwrap_or(0.0) < cfg.min_flow) || (!paper && !fs_ok) { fm |= FLAG_FLOW_LOW; }
    let (ho_ok, bi_ok) = (holder_outflow.is_some_and(f64::is_finite), buy_imbalance.is_some_and(f64::is_finite));
    if !ho_ok || !bi_ok { fm |= FLAG_FLOW_UNK; }

    let (h_len, start) = (h_t.len().min(h_p.len()), h_t.len().min(h_p.len()).saturating_sub(cfg.lb.max(1) as usize));
    let (n_obs, mut tot_span, mut trend, mut sq_sum, mut path, mut step_st) = (h_len - start, 0.0, 0.0, 0.0, 0.0, false);
    for i in (start + 1)..h_len {
        if !(h_p[i] > 0.0 && h_p[i - 1] > 0.0 && h_p[i].is_finite() && h_p[i - 1].is_finite()) { continue; }
        let r = (h_p[i] / h_p[i - 1]).ln();
        let dt = if h_t[i].is_finite() && h_t[i - 1].is_finite() && h_t[i] > h_t[i - 1] { h_t[i] - h_t[i - 1] } else { 60.0 };
        (tot_span, trend, sq_sum, path) = (tot_span + dt, trend + r, sq_sum + r * r, path + r.abs());
        if r < -cfg.st_th * (dt.max(1.0) / 60.0).sqrt() { step_st = true; }
    }
    let ts = if tot_span > 0.0 { ((n_obs.saturating_sub(1) as f64) * 60.0 / tot_span).sqrt().clamp(0.25, 2.5) } else { 1.0 };
    let (vol, eff, mut cum_st, mut bleed_st) = (sq_sum.sqrt() * ts, if path > EPS { trend.abs() / path } else { 0.0 }, false, false);
    if n_obs >= 2 && h_t[h_len - 1].is_finite() {
        let (t_end, mut acc) = (h_t[h_len - 1], 0.0);
        for i in ((start + 1)..h_len).rev() {
            if h_t[i - 1].is_finite() && t_end - h_t[i - 1] > 180.0 { break; }
            if h_p[i] > 0.0 && h_p[i - 1] > 0.0 { acc += (h_p[i] / h_p[i - 1]).ln(); if acc < -1.5 * cfg.st_th { cum_st = true; } }
        }
    }
    if paper && h_len >= 4 && h_t[h_len - 1].is_finite() && h_p[h_len - 1].is_finite() && h_p[h_len - 1] > 0.0 {
        let (tn, pn, mut peak_p) = (h_t[h_len - 1], h_p[h_len - 1], h_p[h_len - 1]);
        for i in (0..(h_len - 1)).rev() {
            if h_t[i].is_finite() && tn - h_t[i] > 1800.0 { break; }
            if h_p[i].is_finite() && h_p[i] > peak_p { peak_p = h_p[i]; }
        }
        if bleed_max.is_finite() && bleed_max > peak_p { peak_p = bleed_max; }
        let bth = (2.6 * cfg.tr_th).max(8.0 * (cfg.step_bps / 10000.0)).clamp(0.065, 0.14);
        if peak_p > pn && (pn / peak_p).ln() < -bth { (bleed_st, fm) = (true, fm | FLAG_SLOW_BLEED); }
    }
    if bid_cnt >= cfg.tox_min_samp && bid_bps.is_some_and(|v| v.is_finite() && v < -cfg.tox_bps) { fm |= FLAG_TOXIC_BID; }
    if ask_cnt >= cfg.tox_min_samp && ask_bps.is_some_and(|v| v.is_finite() && v < -cfg.tox_bps) { fm |= FLAG_TOXIC_ASK; }
    let (up_th, dn_th) = (cfg.eff_th * if prev_reg == REG_UPTREND { 0.8 } else { 1.0 }, cfg.eff_th * if prev_reg == REG_DOWNTREND { 0.8 } else { 1.0 });
    let reg = if (fm & (FLAG_TOKEN_RISK | FLAG_EXIT_DEPTH_LOW)) != 0 || step_st || cum_st || bleed_st { REG_STRESS }
        else if !paper && ((fm & (FLAG_HOLDER_UNK | FLAG_FLOW_UNK)) != 0 || (n_obs as i32) < cfg.min_obs) { REG_UNKNOWN }
        else if ho_ok && bi_ok && holder_outflow.unwrap_or(0.0) > cfg.holder_out_th && buy_imbalance.unwrap_or(0.0) < 0.0 { REG_DIST }
        else if (fm & FLAG_FLOW_LOW) != 0 { REG_DEAD }
        else if eff > up_th && trend > cfg.tr_th { REG_UPTREND }
        else if eff > dn_th && trend < -cfg.tr_th { REG_DOWNTREND }
        else { REG_HEALTHY };
    if paper && (n_obs as i32) < cfg.min_obs { fm |= FLAG_WARMUP; }
    (reg, fm, vol)
}

#[allow(clippy::too_many_arguments)]
#[inline]
pub fn risk_from_aggs(
    wx: f64, wy: f64, pfx: f64, pfy: f64, bx: f64, by: f64, add_x: f64, st_sub: f64,
    init_nav: f64, ext_flows: f64, cfg: &EngineCfg, p: f64, ref_valid: bool, has_depth: bool, depth: f64,
) -> RiskRes {
    let (p_ok, tot_x, tot_y) = (p.is_finite() && p > 0.0, wx + pfx + bx, wy + pfy + by);
    let sp = if p_ok { p * (1.0 - cfg.stress_drop) } else { 0.0 };
    let (v, post_x, post_y, st_val) = (tot_x * p + tot_y, tot_x + add_x, tot_y - by, tot_x * sp + tot_y - st_sub);
    let (loss, denom) = ((v - st_val).max(init_nav + ext_flows - st_val).max(0.0), post_x * p + post_y);
    let wr = if denom > EPS { post_x * p / denom } else { 0.0 };
    let exit_ok = p_ok && has_depth && depth.is_finite() && depth >= 0.0 && tot_x.is_finite() && tot_x >= 0.0
        && tot_y.is_finite() && tot_y >= 0.0 && post_x.is_finite() && post_x >= 0.0 && (tot_x * p).is_finite() && (post_x * p).is_finite();
    let headroom = if exit_ok { depth - post_x * p } else { 0.0 };
    let mut vm = 0;
    if ref_valid && (!exit_ok || !headroom.is_finite() || headroom < -EPS) { vm |= 1; }
    if !wy.is_finite() || wy < cfg.min_sol_res - EPS { vm |= 2; }
    if !post_x.is_finite() || post_x > cfg.max_inv_tokens + EPS { vm |= 4; }
    if !wr.is_finite() || wr > cfg.max_inv_ratio + EPS { vm |= 8; }
    if !loss.is_finite() || !v.is_finite() || !st_val.is_finite() || loss > cfg.max_loss_sol + EPS { vm |= 16; }
    RiskRes { bid: by, post_x, post_y, worst_ratio: wr, stress_loss: loss, stressed_val: st_val, tot_x, tot_y, nav_v: v, headroom, exit_ok, viol_mask: vm }
}

#[allow(clippy::too_many_arguments)]
#[inline]
pub fn calc_risk_pw(
    wx: f64, wy: f64, pfx: f64, pfy: f64, bins: &[BinRow], init_nav: f64, ext_flows: f64,
    cfg: &EngineCfg, pw: &PriceWin, p: f64, ref_valid: bool, has_depth: bool, depth: f64,
) -> RiskRes {
    let sp = if p.is_finite() && p > 0.0 { p * (1.0 - cfg.stress_drop) } else { 0.0 };
    let (mut bx, mut by, mut add_x, mut st_sub) = (0.0, 0.0, 0.0, 0.0);
    for b in bins {
        (bx, by) = (bx + b.x, by + b.y);
        if b.y > 0.0 {
            let (bp, inv) = (pw.get(b.id), pw.get_inv(b.id));
            if bp > 0.0 && bp.is_finite() {
                add_x += b.y * inv;
                if sp < bp { st_sub += b.y * (1.0 - sp * inv); }
            }
        }
    }
    risk_from_aggs(wx, wy, pfx, pfy, bx, by, add_x, st_sub, init_nav, ext_flows, cfg, p, ref_valid, has_depth, depth)
}

#[inline]
fn bid_cap_from_unit(wy: f64, r: &RiskRes, p: f64, rv: bool, cfg: &EngineCfg, qty: f64, st_l: f64) -> f64 {
    if r.viol_mask != 0 || !(p.is_finite() && p > 0.0) || !(r.nav_v > EPS && r.nav_v.is_finite()) { return 0.0; }
    if qty <= 0.0 { return (wy - cfg.min_sol_res).max(0.0); }
    let rl = (cfg.max_inv_ratio * (r.post_x * p + r.post_y) - r.post_x * p) / ((1.0 - cfg.max_inv_ratio) * qty * p + cfg.max_inv_ratio);
    let mut cap = (wy - cfg.min_sol_res).min((cfg.max_inv_tokens - r.post_x) / qty).min(rl);
    if r.exit_ok { cap = cap.min(r.headroom / (qty * p)); } else if rv { return 0.0; }
    if st_l > 0.0 { cap = cap.min((cfg.max_loss_sol - r.stress_loss) / st_l); }
    if cap.is_finite() && cap > 0.0 { cap } else { 0.0 }
}

#[inline]
fn bid_cap_unit_pw(mid: i32, w: usize, act: f64, wb: &[f64], ar: &ActiveRaw, pw: &PriceWin, sp: f64) -> (f64, f64) {
    let (w, p_mid, inv_mid) = (w.min(64), pw.get(mid), pw.get_inv(mid));
    let mut act_y = if !ar.act_allowed || act <= 0.0 { 0.0 }
        else if ar.has_abr && ar.abr.is_finite() && (0.0..=1.0).contains(&ar.abr) {
            if ar.abr >= 1.0 - EPS { act.min(1.0) } else { 0.0 }
        } else { act };
    if act > 0.0 && ar.act_allowed && ar.has_araw && act_y > 0.0 { (_, act_y) = snap_active_bin_int(0.0, act_y, ar.xr, ar.yr, ar.dx, ar.dy); }
    let (rem_b, mut qty, mut st_loss) = ((1.0 - act_y).max(0.0), 0.0, 0.0);
    if rem_b > EPS {
        for (i, &wbi) in wb[..w].iter().enumerate() {
            let yv = rem_b * wbi;
            if yv > EPS {
                let (up, inv) = (pw.get(mid - 1 - (i as i32)), pw.get_inv(mid - 1 - (i as i32)));
                if up > 0.0 && up.is_finite() { qty += yv * inv; if sp < up { st_loss += yv * (1.0 - sp * inv); } }
            }
        }
    }
    if act_y > EPS && p_mid > 0.0 && p_mid.is_finite() { qty += act_y * inv_mid; if sp < p_mid { st_loss += act_y * (1.0 - sp * inv_mid); } }
    (qty, st_loss)
}

#[derive(Clone, Copy)]
pub struct ActiveRaw { pub has_abr: bool, pub abr: f64, pub act_allowed: bool, pub has_araw: bool, pub xr: u64, pub yr: u64, pub dx: usize, pub dy: usize }
impl Default for ActiveRaw {
    fn default() -> Self { Self { has_abr: false, abr: 0.0, act_allowed: true, has_araw: false, xr: 0, yr: 0, dx: 0, dy: 0 } }
}

fn plan_side_bins(is_ask: bool, pw: &PriceWin, mid: i32, rem: f64, width: usize, w: &[f64], ask_norm: Option<&[f64; 8]>, out: &mut [BinRow], nb: &mut usize) {
    let wd = width.min(64);
    if rem <= EPS || wd == 0 { return; }
    if !is_ask {
        for i in (0..wd).rev() {
            let yv = rem * w[i];
            if yv > EPS && *nb < out.len() { (out[*nb], *nb) = (BinRow { id: mid - 1 - (i as i32), x: 0.0, y: yv, liq: yv }, *nb + 1); }
        }
    } else if let Some(an) = ask_norm {
        for i in 0..wd.min(8) {
            let (xv, bid) = (rem * an[i], mid + 1 + (i as i32));
            let liq = xv * pw.get(bid);
            if liq > EPS && *nb < out.len() { (out[*nb], *nb) = (BinRow { id: bid, x: xv, y: 0.0, liq }, *nb + 1); }
        }
    } else {
        let (mut ax, mut pxs, mut axs) = ([0.0f64; 64], [0.0f64; 64], 0.0);
        for i in 0..wd {
            let bid = mid + 1 + (i as i32);
            (pxs[i], ax[i]) = (pw.get(bid), w[i] * pw.get_inv(bid));
            axs += ax[i];
        }
        if axs > 0.0 {
            let sc = rem / axs;
            for i in 0..wd {
                let (xv, liq) = (ax[i] * sc, ax[i] * sc * pxs[i]);
                if liq > EPS && *nb < out.len() { (out[*nb], *nb) = (BinRow { id: mid + 1 + (i as i32), x: xv, y: 0.0, liq }, *nb + 1); }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn plan_bins_pw(pw: &PriceWin, mid: i32, bid_amt: f64, ask_amt: f64, width: usize, active: f64, wb: &[f64], wa: &[f64], ask_norm: Option<&[f64; 8]>, ar: &ActiveRaw, out: &mut [BinRow]) -> usize {
    let (p_mid, mut act_x, mut act_y) = (pw.get(mid), ask_amt * active, bid_amt * active);
    if !ar.act_allowed || active <= 0.0 { (act_x, act_y) = (0.0, 0.0); }
    else if ar.has_abr && ar.abr.is_finite() && (0.0..=1.0).contains(&ar.abr) {
        let tv = active * (ask_amt * p_mid + bid_amt);
        if ar.abr <= EPS { (act_y, act_x) = (0.0, ask_amt.min(tv * pw.get_inv(mid))); }
        else if ar.abr >= 1.0 - EPS { (act_x, act_y) = (0.0, bid_amt.min(tv)); }
        else {
            let mv = tv.min(bid_amt / ar.abr).min((ask_amt * p_mid) / (1.0 - ar.abr));
            (act_y, act_x) = (mv * ar.abr, (mv * (1.0 - ar.abr)) * pw.get_inv(mid));
        }
    }
    if active > 0.0 && ar.act_allowed && ar.has_araw && (act_x > 0.0 || act_y > 0.0) {
        (act_x, act_y) = snap_active_bin_int(act_x, act_y, ar.xr, ar.yr, ar.dx, ar.dy);
    }
    let mut nb = 0usize;
    plan_side_bins(false, pw, mid, (bid_amt - act_y).max(0.0), width, wb, None, out, &mut nb);
    if act_x * p_mid + act_y > EPS && nb < out.len() { (out[nb], nb) = (BinRow { id: mid, x: act_x, y: act_y, liq: act_x * p_mid + act_y }, nb + 1); }
    plan_side_bins(true, pw, mid, (ask_amt - act_x).max(0.0), width, wa, ask_norm, out, &mut nb);
    nb
}

#[allow(clippy::too_many_arguments)]
fn cap_bins_inplace(bins: &mut [BinRow], nb_in: usize, pool: &PoolView, cfg: &EngineCfg, pw: &PriceWin, mid: i32, ar: &ActiveRaw, cap_hint: Option<(i32, &[f64; 33])>) -> usize {
    if nb_in == 0 || pool.is_empty() { return nb_in; }
    let (nb, mr) = (nb_in.min(bins.len()).min(MAX_BINS), cfg.max_bin_share.min(0.10));
    let cf = (mr / (1.0 - mr).max(EPS)).min(0.10) * 0.90;
    let raw_cap = |id: i32| {
        if let Some((m0, tbl)) = cap_hint {
            let o = (id as i64) - (m0 as i64) + 16;
            if (0..33).contains(&o) { return tbl[o as usize]; }
        }
        let (ext, blk) = pool.get(id);
        if !blk && ext > EPS && ext.is_finite() { ext * cf } else { 0.0 }
    };
    if bins[..nb].iter().all(|b| { let cv = raw_cap(b.id); cv > EPS && b.liq > EPS && b.liq <= cv }) { return nb; }
    let (mut caps_s, mut caps_v, mut nk, mut ex_x, mut ex_y) = ([0.0f64; 32], Vec::new(), 0usize, 0.0, 0.0);
    let caps: &mut [f64] = if nb <= 32 { &mut caps_s } else { caps_v.resize(nb, 0.0); &mut caps_v };
    for i in 0..nb {
        let (row, cv) = (bins[i], raw_cap(bins[i].id));
        if cv <= EPS { (ex_x, ex_y) = (ex_x + row.x, ex_y + row.y); continue; }
        if row.liq > cv {
            let sc = cv / row.liq;
            let (mut nx, mut ny) = (row.x * sc, row.y * sc);
            if row.id == mid && ar.has_araw { (nx, ny) = snap_active_bin_int(nx, ny, ar.xr, ar.yr, ar.dx, ar.dy); }
            (ex_x, ex_y) = (ex_x + (row.x - nx).max(0.0), ex_y + (row.y - ny).max(0.0));
            let bliq = nx * pw.get(row.id) + ny;
            if bliq > EPS { (bins[nk], caps[nk], nk) = (BinRow { id: row.id, x: nx, y: ny, liq: bliq }, cv, nk + 1); }
        } else if row.liq > EPS { (bins[nk], caps[nk], nk) = (row, cv, nk + 1); }
    }
    if ex_x <= EPS && ex_y <= EPS { return nk; }
    let (mut ib_s, mut hs_s, mut px_s) = ([0usize; 32], [0.0f64; 32], [0.0f64; 32]);
    let (mut ib_v, mut hs_v, mut px_v) = (Vec::new(), Vec::new(), Vec::new());
    let (idx_b, hs, pxs): (&mut [usize], &mut [f64], &mut [f64]) = if nk <= 32 {
        (&mut ib_s, &mut hs_s, &mut px_s)
    } else {
        ib_v.resize(nk, 0); hs_v.resize(nk, 0.0); px_v.resize(nk, 0.0);
        (&mut ib_v, &mut hs_v, &mut px_v)
    };
    for (is_x, mut rem) in [(false, ex_y), (true, ex_x)] {
        for _ in 0..3 {
            if rem <= EPS { break; }
            let (mut nt, mut th) = (0usize, 0.0);
            for i in 0..nk {
                let h_liq = caps[i] - bins[i].liq;
                if (if is_x { bins[i].id > mid } else { bins[i].id < mid }) && h_liq > EPS {
                    let (bp, inv) = if is_x { (pw.get(bins[i].id), pw.get_inv(bins[i].id)) } else { (1.0, 1.0) };
                    (idx_b[nt], hs[nt], pxs[nt], th, nt) = (i, h_liq * inv, bp, th + h_liq * inv, nt + 1);
                }
            }
            if nt == 0 || th <= EPS { break; }
            let mut used = 0.0;
            for j in 0..nt {
                let add = (rem * (hs[j] / th)).min(hs[j]);
                if add > EPS {
                    let ki = idx_b[j];
                    if is_x { bins[ki].x += add; bins[ki].liq = bins[ki].x * pxs[j] + bins[ki].y; }
                    else { bins[ki].y += add; bins[ki].liq += add; }
                    used += add;
                }
            }
            rem -= used;
        }
    }
    let mut out_n = 0usize;
    for i in 0..nk { if bins[i].liq > EPS { (bins[out_n], out_n) = (bins[i], out_n + 1); } }
    out_n
}

#[derive(Clone, Copy)]
pub struct SimState {
    pub wx: f64, pub wy: f64, pub pfx: f64, pub pfy: f64, pub efx: f64, pub efy: f64, pub cost: f64,
    pub turnover: f64, pub reb_turn: f64, pub rebalances: i32, pub last_act_t: f64, pub init_nav: f64,
    pub ext_flows: f64, pub nb: usize, pub bins: [BinRow; MAX_BINS],
}
impl Default for SimState {
    fn default() -> Self {
        Self { wx: 0.0, wy: 0.0, pfx: 0.0, pfy: 0.0, efx: 0.0, efy: 0.0, cost: 0.0, turnover: 0.0, reb_turn: 0.0,
               rebalances: 0, last_act_t: -1e12, init_nav: 0.0, ext_flows: 0.0, nb: 0, bins: [BinRow::default(); MAX_BINS] }
    }
}
#[derive(Clone, Copy)]
pub struct EvalScalars {
    pub wx: f64, pub wy: f64, pub pfx: f64, pub pfy: f64, pub efx: f64, pub efy: f64, pub cost: f64,
    pub turnover: f64, pub reb_turn: f64, pub rebalances: i32, pub last_act_t: f64, pub init_nav: f64, pub ext_flows: f64,
}
impl EvalScalars {
    #[inline] pub fn from_raw13(s: &[f64]) -> Self {
        Self { wx: s[0], wy: s[1], pfx: s[2], pfy: s[3], efx: s[4], efy: s[5], cost: s[6], turnover: s[7],
               reb_turn: s[8], rebalances: s[9] as i32, last_act_t: s[10], init_nav: s[11], ext_flows: s[12] }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_cand_fast(
    atype: i32, rf: f64, acq: f64, width: usize, bf: f64, af: f64, act: f64, wb: &[f64], wa: &[f64],
    ask_norm: Option<&[f64; 8]>, sc: &mut EvalScalars, bins: &mut [BinRow], nb: &mut usize, t: f64, p: f64,
    mid: i32, rv: bool, hd: bool, depth: f64, pap: bool, ar: &ActiveRaw, pool: &PoolView, cfg: &EngineCfg,
    pw: &PriceWin, pre_r_hint: Option<&RiskRes>, cap_hint: Option<(i32, &[f64; 33])>, unit_hint: Option<(f64, f64)>,
) -> i32 {
    if atype == 0 { return 0; }
    if atype == 4 {
        if *nb == 0 { return 101; }
        if t - sc.last_act_t < cfg.cooldown { return 102; }
        if !(sc.rebalances < cfg.max_reb && (sc.reb_turn + sc.turnover) < cfg.max_turn) { return 103; }
    }
    if atype == 3 && *nb > 0 { return 106; }
    if !rv && (atype == 3 || atype == 4 || atype == 5) { return 104; }
    if (atype == 3 || atype == 4) && (width == 0 || width > 50 || !(0.0..=1.0).contains(&bf) || !(0.0..=1.0).contains(&af)) { return 201; }
    if atype == 1 && !(rf > 0.0 && rf <= 1.0 && rf.is_finite()) { return 603; }
    if sc.wy + EPS < cfg.op_cost { return 105; }
    (sc.wy, sc.cost) = ((sc.wy - cfg.op_cost).max(0.0), sc.cost + cfg.op_cost);
    if atype == 1 || atype == 2 || atype == 5 {
        let (frac, mut out_n) = (if atype == 1 { rf } else { 1.0 }, 0usize);
        let keep = 1.0 - frac;
        for i in 0..*nb {
            (sc.wx, sc.wy) = (sc.wx + bins[i].x * frac, sc.wy + bins[i].y * frac);
            (bins[i].x, bins[i].y, bins[i].liq) = (bins[i].x * keep, bins[i].y * keep, bins[i].liq * keep);
            if bins[i].liq > EPS { (bins[out_n], out_n) = (bins[i], out_n + 1); }
        }
        *nb = out_n;
        if atype == 2 || atype == 5 { (sc.wx, sc.wy, sc.pfx, sc.pfy) = (sc.wx + sc.pfx, sc.wy + sc.pfy, 0.0, 0.0); }
        if atype == 5 && rv && hd && depth > 0.0 && p > 0.0 && sc.wx > EPS {
            let (e, amt) = (p * (1.0 - cfg.slippage_bps / 10000.0), sc.wx.min(depth / p));
            if amt >= EPS { (sc.wx, sc.wy, sc.turnover) = ((sc.wx - amt).max(0.0), sc.wy + amt * e, sc.turnover + amt * e); }
        }
        return 0;
    }
    if atype == 4 {
        let mut tv = 0.0;
        for b in &bins[..*nb] { (tv, sc.wx, sc.wy) = (tv + b.x * p + b.y, sc.wx + b.x, sc.wy + b.y); }
        (sc.reb_turn, *nb, sc.wx, sc.wy, sc.pfx, sc.pfy, sc.rebalances) = (sc.reb_turn + tv, 0, sc.wx + sc.pfx, sc.wy + sc.pfy, 0.0, 0.0, sc.rebalances + 1);
    }
    if acq > 0.0 && rv && hd && depth > 0.0 && p > 0.0 {
        let e = p * (1.0 + cfg.slippage_bps / 10000.0);
        let amt = (acq.min((sc.wy - cfg.min_sol_res).max(0.0)) / e).min(depth / p).min(sc.wy / e);
        if amt >= EPS { (sc.wx, sc.wy, sc.turnover) = (sc.wx + amt, (sc.wy - amt * e).max(0.0), sc.turnover + amt * e); }
    }
    let wy_av = (sc.wy - cfg.min_sol_res).max(0.0);
    let bid_amt = if bf > 0.0 && wy_av > EPS {
        let pre_r = match pre_r_hint {
            Some(r) if acq <= 0.0 => *r,
            _ => calc_risk_pw(sc.wx, sc.wy, sc.pfx, sc.pfy, &bins[..*nb], sc.init_nav, sc.ext_flows, cfg, pw, p, rv, hd, depth),
        };
        let (qty, st_l) = unit_hint.unwrap_or_else(|| bid_cap_unit_pw(mid, width, act, wb, ar, pw, p * (1.0 - cfg.stress_drop)));
        (bf * bid_cap_from_unit(sc.wy, &pre_r, p, rv, cfg, qty, st_l)).min(wy_av)
    } else { 0.0 };
    let mut nd = plan_bins_pw(pw, mid, bid_amt, sc.wx * af, width, act, wb, wa, ask_norm, ar, bins);
    if pap && !pool.is_empty() { nd = cap_bins_inplace(bins, nd, pool, cfg, pw, mid, ar, cap_hint); }
    let (mut sy, mut sx) = (0.0, 0.0);
    for b in &bins[..nd] { (sy, sx) = (sy + b.y, sx + b.x); }
    (sc.wx, sc.wy, *nb) = (sc.wx - sx, sc.wy - sy, nd);
    if atype == 4 { sc.reb_turn += sy + sx * p; }
    0
}

#[allow(clippy::too_many_arguments)]
pub fn apply_candidate_core(
    at: i32, rf: f64, acq: f64, w: usize, bf: f64, af: f64, act: f64, wb: &[f64], wa: &[f64],
    st: &mut SimState, t: f64, p: f64, rv: bool, hd: bool, depth: f64, pap: bool, ar: &ActiveRaw,
    pool: &PoolView, cfg: &EngineCfg, _lut: &[f64],
) -> i32 {
    let mid = calc_bin_id(cfg.anchor, cfg.step_bps, p).unwrap_or(0);
    let pw = PriceWin::new(cfg.anchor, cfg.step_bps, mid);
    let mut sc = EvalScalars {
        wx: st.wx, wy: st.wy, pfx: st.pfx, pfy: st.pfy, efx: st.efx, efy: st.efy, cost: st.cost,
        turnover: st.turnover, reb_turn: st.reb_turn, rebalances: st.rebalances,
        last_act_t: st.last_act_t, init_nav: st.init_nav, ext_flows: st.ext_flows,
    };
    let rc = apply_cand_fast(at, rf, acq, w, bf, af, act, wb, wa, None, &mut sc, &mut st.bins, &mut st.nb, t, p, mid, rv, hd, depth, pap, ar, pool, cfg, &pw, None, None, None);
    (st.wx, st.wy, st.pfx, st.pfy, st.efx, st.efy) = (sc.wx, sc.wy, sc.pfx, sc.pfy, sc.efx, sc.efy);
    (st.cost, st.turnover, st.reb_turn, st.rebalances, st.last_act_t, st.init_nav, st.ext_flows) = (sc.cost, sc.turnover, sc.reb_turn, sc.rebalances, sc.last_act_t, sc.init_nav, sc.ext_flows);
    rc
}

#[derive(Clone, Copy, Default)]
pub struct FastOp {
    pub is_swap: bool, pub is_buy: bool, pub churn: bool, pub off_u8: u8,
    pub bid: i32, pub px: f64, pub inv_px: f64, pub q: f64, pub inv_q: f64, pub ext: f64, pub fx: f64, pub fy: f64,
}
#[derive(Clone, Copy)]
pub struct ScenMeta {
    pub weight: f64, pub off1: i32, pub px1: f64, pub end_p: f64, pub min_px: f64, pub max_px: f64,
    pub swap_mask: u64, pub has_out_swap: bool, pub bad_idx: usize, pub bad_err: i32,
}
impl Default for ScenMeta {
    fn default() -> Self {
        Self { weight: 0.0, off1: 0, px1: 0.0, end_p: 0.0, min_px: f64::INFINITY, max_px: f64::NEG_INFINITY, swap_mask: 0, has_out_swap: false, bad_idx: usize::MAX, bad_err: 0 }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn gen_fops(
    cfg: &EngineCfg, pw: &PriceWin, mid: i32, fs: Option<f64>, fw: Option<f64>, reg: i32,
    vol: f64, emp: Option<&[i32]>, pool: &PoolView, paper: bool, fops: &mut [Vec<FastOp>; 5], meta: &mut [ScenMeta; 5],
) {
    let (steps, step) = (cfg.f_steps.max(2) as usize, 1.0 + cfg.step_bps / 10000.0);
    let step_sec = cfg.f_hor / (steps as f64);
    let (d_exp, r_scale) = if paper { if cfg.step_bps <= 30.0 { (0.08, 0.80) } else { (0.30, 0.62) } } else { (0.0, 1.0) };
    let step_vol = match (fw, fs) {
        (Some(w), Some(fl)) if w.is_finite() && w > 0.0 && fl.is_finite() => {
            fl * step_sec / w * if paper { ((2.0 * w) / (2.0 * w).max(cfg.f_hor)).powf(d_exp) * r_scale } else { 1.0 }
        }
        _ => 0.0,
    };
    let amp = js_round((if vol > 0.0 { vol } else { 0.02 }) / step.ln()).clamp(2, 8);
    let (half_n, half_step) = (((steps as f64) / 2.0).max(1.0), js_round((amp as f64) / 2.0).max(1));
    let (rem_n, stress_end, fee_mult) = (((steps as f64) - half_n).max(1.0), js_round((amp as f64) * 1.5).max(2), (cfg.fee_bps / 10000.0) * (1.0 - cfg.proto_share));
    let (drift, use_emp) = (if reg == REG_UPTREND { 1 } else if reg == REG_DOWNTREND { -1 } else { 0 }, paper && emp.is_some_and(|e| e.len() >= 5 * steps));
    let (mut c_ids, mut c_exts) = ([0i32; 24], [0.0f64; 24]);
    let (mut w_ids, mut w_buys, mut w_exts, mut w_vols) = ([0i32; 24], [false; 24], [0.0f64; 24], [0.0f64; 24]);

    for j in 0..5usize {
        fops[j].clear();
        let mut sm = ScenMeta { weight: if use_emp { [0.15, 0.225, 0.25, 0.225, 0.15][j] } else { [0.30, 0.20, 0.20, 0.20, 0.10][j] }, ..Default::default() };
        for i in 1..=steps {
            let (prev_off, cur_off) = if let Some(ep) = emp.filter(|_| use_emp) {
                (if i == 1 { 0 } else { ep[j * steps + i - 2] }, ep[j * steps + i - 1])
            } else {
                let off_fn = |k: usize| {
                    let kf = k as f64;
                    let fv = match j {
                        0 => js_round((amp as f64) * [0.0, 1.0, 0.0, -1.0][k & 3]),
                        1 => js_round(kf * (half_step as f64) / half_n),
                        2 => -js_round(kf * (half_step as f64) / half_n),
                        3 => if kf <= half_n { js_round(kf * (half_step as f64) / half_n) } else { js_round(((steps - k) as f64) * (half_step as f64) / rem_n) },
                        _ => -js_round(kf * (stress_end as f64) / (steps as f64)),
                    };
                    fv + if j == 0 || j == 3 { drift * js_round(kf * (half_step as f64) / (steps as f64)) } else { 0 }
                };
                (if i == 1 { 0 } else { off_fn(i - 1) }, off_fn(i))
            };
            let (bid, prev, px_b) = (mid + cur_off, mid + prev_off, pw.get(mid + cur_off));
            if i == 1 { (sm.off1, sm.px1) = (cur_off, px_b); }
            (sm.min_px, sm.max_px, sm.end_p) = if cfg.delay <= 0.0 || i >= 2 { (sm.min_px.min(px_b), sm.max_px.max(px_b), px_b) } else { (px_b, px_b, px_b) };
            fops[j].push(FastOp { is_swap: false, off_u8: 255, px: px_b, ..Default::default() });
            let (ext, _) = pool.get(bid);
            if step_vol <= 0.0 || !(ext > 0.0 && ext.is_finite()) { continue; }
            let (mut nc, b_buy, mut nw) = (0usize, cur_off < prev_off, 0usize);
            for k in ((prev.min(bid) as i64) + 1)..(prev.max(bid) as i64) {
                if nc >= 22 { break; }
                let (lv, _) = pool.get(k as i32);
                if lv > 0.0 && lv.is_finite() { (c_ids[nc], c_exts[nc], nc) = (k as i32, lv, nc + 1); }
            }
            if paper && nc == 0 {
                let mut rw = [0.50, 0.0, 0.0];
                (w_ids[0], w_exts[0], w_buys[0], nw) = (bid, ext, b_buy, 1);
                for (nb_id, sb) in [(bid - 1, if bid - 1 < mid { true } else { b_buy }), (bid + 1, if bid + 1 > mid { false } else { b_buy })] {
                    let (ne, _) = pool.get(nb_id);
                    if ne > 0.0 && ne.is_finite() { (w_ids[nw], w_exts[nw], rw[nw], w_buys[nw], nw) = (nb_id, ne, 0.25, sb, nw + 1); }
                }
                let wt: f64 = rw[..nw].iter().sum();
                for u in 0..nw { w_vols[u] = step_vol * (rw[u] / wt); }
            } else {
                let ve = step_vol / ((nc + 1) as f64);
                for u in 0..nc { (w_ids[nw], w_exts[nw], w_vols[nw], w_buys[nw], nw) = (c_ids[u], c_exts[u], ve, b_buy, nw + 1); }
                (w_ids[nw], w_exts[nw], w_vols[nw], w_buys[nw], nw) = (bid, ext, ve, b_buy, nw + 1);
            }
            for u in 0..nw {
                let (wid, (b_px, inv_px)) = (w_ids[u], (pw.get(w_ids[u]), pw.get_inv(w_ids[u])));
                let (qty, fee) = (w_vols[u] * inv_px, w_vols[u] * inv_px * fee_mult);
                let off = (wid as i64) - (mid as i64) + 32;
                let off_u8 = if (0..64).contains(&off) { sm.swap_mask |= 1u64 << off; off as u8 } else { sm.has_out_swap = true; 255 };
                fops[j].push(FastOp {
                    is_swap: true, is_buy: w_buys[u], churn: paper && (w_vols[u] > 0.5 * w_exts[u] || step_sec >= 180.0),
                    off_u8, bid: wid, px: b_px, inv_px, q: qty, inv_q: if qty != 0.0 { 1.0 / qty } else { 0.0 },
                    ext: w_exts[u], fx: if w_buys[u] { fee } else { 0.0 }, fy: if w_buys[u] { 0.0 } else { fee * b_px },
                });
            }
        }
        meta[j] = sm;
    }
}

#[allow(clippy::too_many_arguments)]
pub fn gen_paper_fops(
    cfg: &EngineCfg, pw: &PriceWin, mid: i32, _lt: f64, fs: Option<f64>, fw: Option<f64>, reg: i32,
    vol: f64, emp: Option<&[i32]>, pool: &PoolView, fops: &mut [Vec<FastOp>; 5], meta: &mut [ScenMeta; 5],
) {
    gen_fops(cfg, pw, mid, fs, fw, reg, vol, emp, pool, true, fops, meta);
}

#[allow(clippy::too_many_arguments)]
pub fn build_paper_ops(
    cfg: &EngineCfg, _lut: &[f64], p0: f64, s_lt: f64, fs: Option<f64>, fw: Option<f64>, reg: i32,
    vol: f64, emp: Option<&[i32]>, pool: &PoolView, out_off: &mut [i32; 5], out_len: &mut [i32; 5],
    out_w: &mut [f64; 5], out_off1: &mut [i32; 5], out_ops: &mut Vec<f64>,
) -> i32 {
    let mid = calc_bin_id(cfg.anchor, cfg.step_bps, p0).unwrap_or(0);
    let (pw, steps) = (PriceWin::new(cfg.anchor, cfg.step_bps, mid), cfg.f_steps.max(2) as usize);
    let (mut fops, mut meta, mut cur) = ([Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()], [ScenMeta::default(); 5], 0i32);
    gen_fops(cfg, &pw, mid, fs, fw, reg, vol, emp, pool, true, &mut fops, &mut meta);
    out_ops.clear();
    for j in 0..5 {
        (out_w[j], out_off1[j], out_off[j]) = (meta[j].weight, meta[j].off1, cur);
        let mut step_i = 0usize;
        for op in &fops[j] {
            if !op.is_swap { step_i += 1; }
            let t = s_lt + cfg.f_hor * (step_i.min(steps) as f64) / (steps as f64);
            if !op.is_swap { out_ops.extend_from_slice(&[0.0, t, op.px, 1.0, t + cfg.max_ref_age, 0.0, 0.0, 0.0, 0.0, 0.0]); }
            else { out_ops.extend_from_slice(&[1.0, t, op.bid as f64, op.px, op.q, op.ext, op.fx, op.fy, f64::from(u8::from(op.is_buy)), f64::from(u8::from(op.churn))]); }
            cur += 1;
        }
        out_len[j] = cur - out_off[j];
    }
    cur
}

#[derive(Clone, Copy)]
struct BinMeta { sum_bx: f64, sum_by: f64, min_id: i32, max_id: i32, mask: u64, has_out: bool, use_dmap: bool, dmap: [i8; 24] }
impl BinMeta {
    #[inline] fn from_bins(bins: &[BinRow], mid0: i32) -> Self {
        let (mut sbx, mut sby, mut mn, mut mx, mut m, mut ho) = (0.0, 0.0, i32::MAX, i32::MIN, 0u64, false);
        for b in bins {
            (sbx, sby, mn, mx) = (sbx + b.x, sby + b.y, mn.min(b.id), mx.max(b.id));
            let o = (b.id as i64) - (mid0 as i64) + 32;
            if (0..64).contains(&o) { m |= 1u64 << o; } else { ho = true; }
        }
        let (mut dm, udm) = ([-1i8; 24], !bins.is_empty() && (mx as i64 - mn as i64) < 24);
        if udm { for (i, b) in bins.iter().enumerate() { dm[(b.id - mn) as usize] = i as i8; } }
        Self { sum_bx: sbx, sum_by: sby, min_id: mn, max_id: mx, mask: m, has_out: ho, use_dmap: udm, dmap: dm }
    }
}

#[allow(clippy::too_many_arguments)]
fn parse_fast_ops(ops: &[f64], start_idx: usize, mid0: i32, mut cur_t: f64, mut cur_val: bool, mut cur_exp: f64, max_age: f64, delay: f64, px1: f64, out: &mut Vec<FastOp>) -> ScenMeta {
    out.clear();
    let mut sm = ScenMeta { px1, end_p: px1, ..Default::default() };
    if delay > 0.0 { (sm.min_px, sm.max_px) = (px1, px1); }
    for op in ops.chunks_exact(10).skip(start_idx) {
        if op[0] as i32 == 0 {
            (cur_t, cur_val, cur_exp) = (op[1], (op[3] as i32) != 0, op[4]);
            if !(cur_val && cur_t <= cur_exp) && sm.bad_idx == usize::MAX { (sm.bad_idx, sm.bad_err) = (out.len(), 401); }
            (sm.min_px, sm.max_px, sm.end_p) = (sm.min_px.min(op[2]), sm.max_px.max(op[2]), op[2]);
            out.push(FastOp { is_swap: false, off_u8: 255, px: op[2], ..Default::default() });
        } else {
            let (t_ev, bid) = (op[1], op[2] as i32);
            if !(cur_val && cur_t <= t_ev && t_ev <= cur_exp && (t_ev - cur_t) <= max_age) && sm.bad_idx == usize::MAX { (sm.bad_idx, sm.bad_err) = (out.len(), 401); }
            let off = (bid as i64) - (mid0 as i64) + 32;
            let off_u8 = if (0..64).contains(&off) { sm.swap_mask |= 1u64 << off; off as u8 } else { sm.has_out_swap = true; 255 };
            out.push(FastOp {
                is_swap: true, is_buy: (op[8] as i32) != 0, churn: (op[9] as i32) != 0, off_u8, bid,
                px: op[3], inv_px: if op[3] != 0.0 { 1.0 / op[3] } else { 0.0 },
                q: op[4], inv_q: if op[4] != 0.0 { 1.0 / op[4] } else { 0.0 }, ext: op[5], fx: op[6], fy: op[7],
            });
        }
    }
    if !cur_val && sm.bad_idx == usize::MAX { (sm.bad_idx, sm.bad_err) = (out.len(), 402); }
    sm
}

#[allow(clippy::too_many_arguments)]
#[inline]
fn run_fast_ops(
    fops: &[FastOp], sm: &ScenMeta, m_opt: Option<&BinMeta>, sc: &mut EvalScalars, bins: &mut [BinRow],
    nb: usize, mid0: i32, mut cur_px: f64, max_sh: f64, hx: f64, hy: f64, mn: &mut f64, ma: &mut f64,
) -> Result<(f64, f64, f64), i32> {
    if nb > MAX_BINS { return Err(404); }
    let m = match m_opt { Some(v) => *v, None => BinMeta::from_bins(&bins[..nb], mid0) };
    if sm.bad_idx == usize::MAX && !(m.has_out || sm.has_out_swap || (m.mask & sm.swap_mask) != 0) {
        let (ax, ay) = (sc.wx + sc.pfx + m.sum_bx, sc.wy + sc.pfy + m.sum_by);
        if sm.min_px.is_finite() {
            *mn = mn.min(ax * sm.min_px + ay);
            *ma = ma.max(((hx - ax) * sm.min_px + (hy - ay)).max((hx - ax) * sm.max_px + (hy - ay)));
        }
        return Ok((sm.end_p, ax, ay));
    }
    let (mut sum_bx, mut sum_by, check_bad) = (m.sum_bx, m.sum_by, sm.bad_idx < usize::MAX);
    for (idx, op) in fops.iter().enumerate() {
        if check_bad && idx > sm.bad_idx { return Err(sm.bad_err); }
        let changed = if !op.is_swap { cur_px = op.px; true }
        else if !m.has_out && (op.off_u8 >= 64 || (m.mask & (1u64 << op.off_u8)) == 0) { false }
        else if let Some(k) = (nb > 0 && op.bid >= m.min_id && op.bid <= m.max_id).then(|| {
            if m.use_dmap { let d = m.dmap[(op.bid - m.min_id) as usize]; (d >= 0).then_some(d as usize) }
            else { (0..nb).find(|&i| bins[i].id == op.bid) }
        }).flatten() {
            let bliq = bins[k].liq;
            if bliq >= EPS && op.q != 0.0 {
                let sh = bliq / (op.ext + bliq);
                if sh > max_sh { return Err(403); }
                let amt = (op.q * sh).min(if op.is_buy { bins[k].y * op.inv_px } else { bins[k].x });
                if amt >= EPS {
                    let (d, rat) = (if op.is_buy { amt } else { -amt }, if op.churn && op.q * sh > amt { sh } else { amt * op.inv_q });
                    let (ox, oy) = (bins[k].x, bins[k].y);
                    let (nx, ny) = ((ox + d).max(0.0), (oy - d * op.px).max(0.0));
                    (bins[k].x, bins[k].y, sum_bx, sum_by) = (nx, ny, sum_bx + nx - ox, sum_by + ny - oy);
                    (sc.pfx, sc.pfy, sc.efx, sc.efy) = (sc.pfx + op.fx * rat, sc.pfy + op.fy * rat, sc.efx + op.fx * rat, sc.efy + op.fy * rat);
                    true
                } else { false }
            } else { false }
        } else { false };
        if check_bad && idx == sm.bad_idx { return Err(sm.bad_err); }
        if changed {
            let v = (sc.wx + sc.pfx + sum_bx) * cur_px + (sc.wy + sc.pfy + sum_by);
            (*mn, *ma) = (mn.min(v), ma.max((hx * cur_px + hy) - v));
        }
    }
    if check_bad { return Err(sm.bad_err); }
    Ok((cur_px, sc.wx + sc.pfx + sum_bx, sc.wy + sc.pfy + sum_by))
}

#[derive(Clone, Copy, Default)]
pub struct PlanCandidate {
    pub atype: i32, pub shape: u8, pub width: usize, pub bid_frac: f64, pub ask_frac: f64, pub active: f64,
    pub alpha_b: f64, pub alpha_a: f64, pub skew_b: f64, pub skew_a: f64, pub acquire_sol: f64,
    pub reduce_frac: f64, pub wb_idx: u8, pub wa_idx: u8,
}

#[allow(clippy::too_many_arguments)]
pub fn build_candidates_for_mode(
    mode: i32, is_open: bool, allow_disp: bool, bal_x: f64, wy: f64, min_res: f64,
    allow_acq: bool, reg: i32, flags: i32, out: &mut [PlanCandidate; 96],
) -> usize {
    let (base, mut n, dep_at) = (PlanCandidate { alpha_b: 0.5, alpha_a: 0.5, ..Default::default() }, 0usize, if is_open { 4 } else { 3 });
    let mut push = |p: PlanCandidate| { if n < 96 { (out[n], n) = (p, n + 1); } };
    push(base);
    if is_open { push(PlanCandidate { atype: 1, reduce_frac: 0.5, ..base }); push(PlanCandidate { atype: 2, reduce_frac: 1.0, ..base }); }
    if allow_disp && bal_x > EPS { push(PlanCandidate { atype: 5, reduce_frac: 1.0, ..base }); }
    let (no_bid, no_ask) = (reg == REG_DOWNTREND || (flags & FLAG_TOXIC_BID) != 0, (flags & FLAG_TOXIC_ASK) != 0);
    let has_zx = !is_open && bal_x < EPS && wy > min_res && allow_acq;
    let acq_amt = if has_zx { (wy - min_res) * 0.25 } else { 0.0 };
    let (shapes, widths, sizes): (&[usize], &[usize], &[f64]) = match mode {
        0 => (&[0, 1, 2, 3, 4], &[2, 4, 8], &[0.5, 0.9]), 1 => (&[4], &[4], &[1.0]),
        2 => (&[0], &[4], &[1.0]), 3 => (&[1], &[4], &[1.0]), 4 => (&[2], &[4], &[1.0]), _ => (&[3], &[4], &[1.0]),
    };
    for &si in shapes {
        let (is_asym, rsh, act) = (si == 4, if si == 4 { 3 } else { si as u8 }, if si == 1 { 0.2 } else if si == 0 { 0.1 } else { 0.0 });
        let (ab, aa, sb, sa) = if is_asym { (0.75, 0.25, -1.0, 1.0) } else { (0.5, 0.5, 0.0, 0.0) };
        for (wi, &w) in widths.iter().enumerate() {
            let tid = (si * 3 + if mode == 0 { wi } else { 1 }) as u8;
            for &sz in sizes {
                let bp = PlanCandidate {
                    atype: dep_at, shape: rsh, width: w, bid_frac: if no_bid { 0.0 } else { sz },
                    ask_frac: if no_ask { 0.0 } else if is_asym && reg == REG_UPTREND { 0.25 * sz } else { 0.7 * sz },
                    active: act, alpha_b: ab, alpha_a: aa, skew_b: sb, skew_a: sa, acquire_sol: 0.0, reduce_frac: 0.0, wb_idx: tid, wa_idx: tid,
                };
                push(bp);
                if has_zx { push(PlanCandidate { acquire_sol: acq_amt, ..bp }); }
            }
        }
    }
    if mode == 0 {
        let (bf, af) = (if no_bid { 0.0 } else { 0.5 }, if no_ask { 0.0 } else { 0.5 });
        for (ai, &a) in [0.0, 0.25, 0.5, 0.75, 1.0].iter().enumerate() {
            for (bi, &b) in [0.0, 0.25, 0.5, 0.75, 1.0].iter().enumerate() {
                push(PlanCandidate { atype: dep_at, shape: 3, width: 4, bid_frac: bf, ask_frac: af, active: 0.0, alpha_b: a, alpha_a: b, skew_b: 0.0, skew_a: 0.0, acquire_sol: 0.0, reduce_frac: 0.0, wb_idx: (15 + ai) as u8, wa_idx: (15 + bi) as u8 });
            }
        }
    }
    n
}

pub struct CAllocCtx<'a> { pub aid: i32, pub dx: usize, pub dy: usize, pub alloc_u64: &'a [u64], pub raw_base_id: i32, pub raw_len: usize, pub raw_bins: &'a [u64] }
pub struct CBatchIO<'a> {
    pub phase: u8, pub s_cnt: usize, pub custom_wb: &'a [f64], pub custom_wa: &'a [f64],
    pub vol_bad: bool, pub cov_bad: bool, pub adm_0: bool, pub tox_b0: bool, pub tox_a0: bool,
    pub c_alloc: Option<CAllocCtx<'a>>, pub sc_step1: &'a [f64], pub sc_off: &'a [i32], pub sc_len: &'a [i32],
    pub all_ops: &'a [f64], pub norm_w: &'a [f64], pub out_err: &'a mut [i32], pub out_risk: &'a mut [f64],
    pub out_st0: &'a mut [f64], pub out_nbins: &'a mut [i32], pub out_bins: &'a mut [f64],
    pub out_scen: &'a mut [f64], pub out_scores: &'a mut [f64],
}
pub struct EvalInput<'a> {
    pub c: &'a EngineCfg, pub eval_c: &'a EngineCfg, pub pw: &'a PriceWin, pub mid0: i32,
    pub base_sc: EvalScalars, pub sbins: &'a [BinRow], pub base_x: f64, pub base_y: f64,
    pub bal_x: f64, pub bal_y: f64, pub base_nav: f64, pub last_t: f64, pub m_t: f64, pub ref_px: f64,
    pub ref_valid: bool, pub ref_exp: f64, pub has_depth: bool, pub depth: f64, pub paper: bool,
    pub reg: i32, pub fm: i32, pub prev_reg: i32, pub margin: f64, pub eff_cd: f64, pub rep_blocked: bool,
    pub ar: ActiveRaw, pub pool: &'a PoolView<'a>, pub s1_adm: [bool; 5], pub s1_tb: [bool; 5],
    pub s1_ta: [bool; 5], pub plans: &'a [PlanCandidate],
}
pub struct EvalOutput<'a> {
    pub out_f64: Option<&'a mut [f64]>, pub out_i32: Option<&'a mut [i32]>, pub rej_map: Option<&'a mut [i32; 1024]>,
    pub sel_idx: i32, pub reason_code: i32, pub best_non_repo: i32, pub rem_idx: i32, pub best_fee: f64,
    pub best_bins: [BinRow; 24], pub best_nb: usize, pub truncated: bool,
}
impl<'a> EvalOutput<'a> {
    pub fn default_none() -> Self {
        Self { out_f64: None, out_i32: None, rej_map: None, sel_idx: -1, reason_code: 0, best_non_repo: -1, rem_idx: -1, best_fee: 0.0, best_bins: [BinRow::default(); 24], best_nb: 0, truncated: false }
    }
}

#[derive(Clone, Copy, Default)]
struct ShapeCache { step_bits: u64, sd_bits: u64, bid_qty0: [f64; 20], bid_st0: [f64; 20], ask_norm: [[f64; 8]; 20], max_wb: [f64; 20], max_an: [f64; 20] }
impl ShapeCache {
    fn ensure(&mut self, step_bps: f64, stress_drop: f64, wt: &WeightTables) {
        let (sb, db) = (step_bps.to_bits(), stress_drop.to_bits());
        if self.step_bits == sb && self.sd_bits == db { return; }
        (self.step_bits, self.sd_bits) = (sb, db);
        let step = 1.0 + step_bps / 10000.0;
        for idx in 0..20usize {
            let (wb, wa, w) = if idx < 15 { (&wt.mode_wb[idx], &wt.mode_wa[idx], [2usize, 4, 8][idx % 3]) } else { (&wt.hybrid_w[idx - 15], &wt.hybrid_w[idx - 15], 4usize) };
            let (mut q0, mut st0, mut asum, mut a_raw, mut sp_p, mut mxb, mut mxa) = (0.0, 0.0, 0.0, [0.0f64; 8], 1.0, 0.0f64, 0.0f64);
            for i in 0..w {
                sp_p *= step;
                q0 += wb[i] * sp_p;
                let sr = (1.0 - stress_drop) * sp_p;
                if sr < 1.0 { st0 += wb[i] * (1.0 - sr); }
                (mxb, a_raw[i]) = (mxb.max(wb[i]), wa[i] / sp_p);
                asum += a_raw[i];
            }
            (self.bid_qty0[idx], self.bid_st0[idx], self.max_wb[idx]) = (q0, st0, mxb);
            if asum > 0.0 { for i in 0..w { let v = a_raw[i] / asum; (self.ask_norm[idx][i], mxa) = (v, mxa.max(v)); } }
            self.max_an[idx] = mxa;
        }
    }
}

#[inline]
fn post_release_sc(base: &EvalScalars, sbins: &[BinRow], px: f64, op_cost: f64, is_rep: bool) -> EvalScalars {
    let mut sc = *base;
    (sc.wy, sc.cost) = ((sc.wy - op_cost).max(0.0), sc.cost + op_cost);
    if is_rep {
        for b in sbins { (sc.reb_turn, sc.wx, sc.wy) = (sc.reb_turn + b.x * px + b.y, sc.wx + b.x, sc.wy + b.y); }
        (sc.wx, sc.wy, sc.pfx, sc.pfy, sc.rebalances) = (sc.wx + sc.pfx, sc.wy + sc.pfy, 0.0, 0.0, sc.rebalances + 1);
    }
    sc
}

fn check_c_alloc_bins(bins: &[BinRow], ctx: &CAllocCtx) -> Result<(u128, u128), i32> {
    let (mut tot_x, mut tot_y, mut prev_id, mut has_prev) = (0u128, 0u128, i32::MIN, false);
    for b in bins {
        if has_prev && b.id <= prev_id { return Err(502); }
        (has_prev, prev_id) = (true, b.id);
        let ridx = (b.id as i64) - (ctx.raw_base_id as i64);
        if ridx < 0 || (ridx as usize) >= ctx.raw_len { return Err(502); }
        let rb = &ctx.raw_bins[(ridx as usize) * 5..(ridx as usize + 1) * 5];
        if (rb[4] & 1) == 0 { return Err(502); }
        let dx_r = scaled_float_u64(b.x, ctx.dx, false).map_err(|e| if e == -2 { 511 } else { 510 })?;
        let dy_r = scaled_float_u64(b.y, ctx.dy, false).map_err(|e| if e == -2 { 511 } else { 510 })?;
        prop_share_u128(b.id, ctx.aid, rb[0], rb[1], ((rb[3] as u128) << 64) | (rb[2] as u128), dx_r, dy_r, ctx.alloc_u64[4], (rb[4] & 2) != 0, (rb[4] & 4) != 0)?;
        (tot_x, tot_y) = (tot_x + dx_r as u128, tot_y + dy_r as u128);
    }
    Ok((tot_x, tot_y))
}

pub fn check_c_alloc(bins: &[BinRow], ctx: &CAllocCtx) -> i32 {
    match check_c_alloc_bins(bins, ctx) {
        Err(ec) => ec,
        Ok((tot_x, tot_y)) => {
            if tot_x > ctx.alloc_u64[0] as u128 || tot_y + (ctx.alloc_u64[2] as u128) + (ctx.alloc_u64[3] as u128) > ctx.alloc_u64[1] as u128 { 509 } else { 0 }
        }
    }
}

#[derive(Clone, Copy, Default)]
struct BinSwapIdx { len: u8, idx: [u8; 16] }

struct PxRuns { n_op: usize, op_run: [u8; 128], px: [f64; 16], hx_px: [f64; 16], min_px: [[f64; 16]; 16], max_px: [[f64; 16]; 16] }
impl Default for PxRuns {
    fn default() -> Self { Self { n_op: 0, op_run: [0; 128], px: [0.0; 16], hx_px: [0.0; 16], min_px: [[0.0; 16]; 16], max_px: [[0.0; 16]; 16] } }
}
impl PxRuns {
    fn build(&mut self, fops: &[FastOp], init_px: f64, hx: f64, hy: f64) -> bool {
        let n_op = fops.len();
        if n_op > 128 { self.n_op = 0; return false; }
        let (mut nr, mut cur_px) = (0usize, init_px);
        for (i, op) in fops.iter().enumerate() {
            if !op.is_swap {
                cur_px = op.px;
                if nr == 0 || (self.px[nr - 1] - cur_px).abs() > 0.0 {
                    if nr >= 16 { self.n_op = 0; return false; }
                    (self.px[nr], self.hx_px[nr], nr) = (cur_px, hx * cur_px + hy, nr + 1);
                }
            } else if nr == 0 { (self.px[0], self.hx_px[0], nr) = (cur_px, hx * cur_px + hy, 1); }
            self.op_run[i] = (nr - 1) as u8;
        }
        self.n_op = n_op;
        for r0 in 0..nr {
            let (mut lo, mut hi) = (self.px[r0], self.px[r0]);
            for r1 in r0..nr { (lo, hi) = (lo.min(self.px[r1]), hi.max(self.px[r1])); (self.min_px[r0][r1], self.max_px[r0][r1]) = (lo, hi); }
        }
        true
    }
}

#[inline]
fn eval_ev_traj(runs: &PxRuns, mut ax: f64, mut ay: f64, ev: &[(u8, f64, f64)], hx: f64, hy: f64, mn: &mut f64, ma: &mut f64) {
    let (n_op, mut cur_i) = (runs.n_op, 0usize);
    if n_op == 0 { return; }
    let mut step = |c_i: usize, end_i: usize, ax_v: f64, ay_v: f64| {
        let (r0, r1) = (runs.op_run[c_i] as usize, runs.op_run[end_i - 1] as usize);
        if r0 == r1 {
            let v = ax_v * runs.px[r0] + ay_v;
            (*mn, *ma) = (mn.min(v), ma.max(runs.hx_px[r0] - v));
        } else {
            let (p_lo, p_hi) = (runs.min_px[r0][r1], runs.max_px[r0][r1]);
            *mn = mn.min((ax_v * p_lo + ay_v).min(ax_v * p_hi + ay_v));
            *ma = ma.max(((hx - ax_v) * p_lo + (hy - ay_v)).max((hx - ax_v) * p_hi + (hy - ay_v)));
        }
    };
    for &(ev_i, dx, dy) in ev {
        let end = (ev_i as usize).min(n_op);
        if cur_i < end { step(cur_i, end, ax, ay); cur_i = end; }
        (ax, ay) = (ax + dx, ay + dy);
    }
    if cur_i < n_op { step(cur_i, n_op, ax, ay); }
}

#[inline(always)]
fn exec_one_bin(
    mut bx: f64, mut by: f64, bliq: f64, fops: &[FastOp], entry: &BinSwapIdx, max_sh: f64,
    mut ev_out: Option<&mut Vec<(u8, f64, f64)>>, ex: &mut f64, ey: &mut f64, fx: &mut f64, fy: &mut f64,
) -> Result<(), i32> {
    if bliq < EPS { return Ok(()); }
    for &op_i in &entry.idx[..entry.len as usize] {
        let op = &fops[op_i as usize];
        if op.q == 0.0 { continue; }
        let sh = bliq / (op.ext + bliq);
        if sh > max_sh { return Err(403); }
        let amt = (op.q * sh).min(if op.is_buy { by * op.inv_px } else { bx });
        if amt < EPS { continue; }
        let (d, rat) = (if op.is_buy { amt } else { -amt }, if op.churn && op.q * sh > amt { sh } else { amt * op.inv_q });
        let (nx, ny) = ((bx + d).max(0.0), (by - d * op.px).max(0.0));
        let (dfx, dfy) = (op.fx * rat, op.fy * rat);
        let (dxt, dyt) = ((nx - bx) + dfx, (ny - by) + dfy);
        (bx, by, *ex, *ey, *fx, *fy) = (nx, ny, *ex + dxt, *ey + dyt, *fx + dfx, *fy + dfy);
        if let Some(ref mut v) = ev_out { v.push((op_i, dxt, dyt)); }
    }
    Ok(())
}

#[inline(always)]
fn exec_bsw_swaps(
    bins: &[BinRow], mid0: i32, fops: &[FastOp], bsw: &[BinSwapIdx; 33], bsw_mask: u64,
    max_sh: f64, mut ev_out: Option<&mut Vec<(u8, f64, f64)>>,
) -> Result<(f64, f64, f64, f64), i32> {
    let (ev_s, mut ex, mut ey, mut fx, mut fy) = (ev_out.as_ref().map_or(0, |v| v.len()), 0.0, 0.0, 0.0, 0.0);
    for b in bins {
        (ex, ey) = (ex + b.x, ey + b.y);
        let off = ((b.id as i64) - (mid0 as i64) + 16) as u64;
        if off >= 33 || b.liq < EPS || (bsw_mask & (1u64 << off)) == 0 { continue; }
        if let Err(rc) = exec_one_bin(b.x, b.y, b.liq, fops, &bsw[off as usize], max_sh, ev_out.as_deref_mut(), &mut ex, &mut ey, &mut fx, &mut fy) {
            if let Some(v) = ev_out { v.truncate(ev_s); }
            return Err(rc);
        }
    }
    if let Some(v) = ev_out {
        let sl = &mut v[ev_s..];
        for i in 1..sl.len() { let mut j = i; while j > 0 && sl[j - 1].0 > sl[j].0 { sl.swap(j - 1, j); j -= 1; } }
    }
    Ok((ex, ey, fx, fy))
}

#[inline]
fn is_uc_side(is_ask: bool, mid: i32, width: usize, rem: f64, max_w: f64, cap_hint: Option<(i32, &[f64; 33])>, cap_x_hint: Option<(i32, &[f64; 33])>) -> bool {
    let Some((m0, tbl)) = (if is_ask { cap_x_hint } else { cap_hint }) else { return false; };
    let lo = (if is_ask { mid + 1 } else { mid - (width as i32) }) - m0 + 16;
    if lo < 0 || (lo as usize) + width > 33 { return false; }
    let thr = rem * max_w;
    tbl[lo as usize..(lo as usize) + width].iter().all(|&c| c > EPS && thr <= c)
}

#[derive(Clone, Copy, Default)]
struct HalfRes {
    nb: u8, t0_ok: bool, t0_err: i32, s1_all_ok: bool, sc_all_ok: bool, sum_s: f64, w_dn: f64, w_fee: f64,
    raw_tot: u128, s1_nb: [u8; 5], s1_sum: [f64; 5], end_x: [f64; 5], end_y: [f64; 5],
}

#[allow(clippy::too_many_arguments)]
fn build_half_side(
    is_ask: bool, inp: &EvalInput, mid: i32, px: f64, width: usize, frac: f64, w: &[f64],
    an: Option<&[f64; 8]>, max_w: f64, u0: (f64, f64), sc: &EvalScalars, pr: &RiskRes,
    cap_hint: Option<(i32, &[f64; 33])>, cap_x_hint: Option<(i32, &[f64; 33])>, out: &mut [BinRow; 8],
) -> (usize, f64, f64, f64, u64, bool) {
    let rem = if is_ask {
        sc.wx * frac
    } else {
        let wy_av = (sc.wy - inp.eval_c.min_sol_res).max(0.0);
        if frac > 0.0 && wy_av > EPS { (frac * bid_cap_from_unit(sc.wy, pr, px, inp.ref_valid, inp.eval_c, u0.0 * inp.pw.get_inv(mid), u0.1)).min(wy_av) } else { 0.0 }
    };
    if rem <= EPS { return (0, 0.0, 0.0, 0.0, 0, true); }
    let uc = (!inp.paper || inp.pool.is_empty()) || is_uc_side(is_ask, mid, width, rem, max_w, cap_hint, cap_x_hint);
    if uc {
        let lo = (if is_ask { mid + 1 } else { mid - (width as i32) }) - inp.mid0 + 16;
        let mask = if lo >= 0 && (lo as usize) + width <= 33 { ((1u64 << width) - 1) << (lo as u32) } else { 0 };
        let (ax, st) = if is_ask { (0.0, 0.0) } else { (rem * u0.0 * inp.pw.get_inv(mid), rem * u0.1) };
        return (width, rem, ax, st, mask, true);
    }
    let mut nb = 0usize;
    plan_side_bins(is_ask, inp.pw, mid, rem, width, w, an, out, &mut nb);
    if nb > 0 { nb = cap_bins_inplace(out, nb, inp.pool, inp.eval_c, inp.pw, mid, &ActiveRaw::default(), cap_hint); }
    let (mut sum_s, mut add_x, mut st_sub, mut mask) = (0.0, 0.0, 0.0, 0u64);
    let sp = if px.is_finite() && px > 0.0 { px * (1.0 - inp.eval_c.stress_drop) } else { 0.0 };
    for b in &out[..nb] {
        let o = ((b.id as i64) - (inp.mid0 as i64) + 16) as u64;
        if o < 33 { mask |= 1u64 << o; }
        if is_ask { sum_s += b.x; } else {
            sum_s += b.y;
            if b.y > 0.0 {
                let (bp, inv) = (inp.pw.get(b.id), inp.pw.get_inv(b.id));
                if bp > 0.0 && bp.is_finite() { add_x += b.y * inv; if sp < bp { st_sub += b.y * (1.0 - sp * inv); } }
            }
        }
    }
    (nb, sum_s, add_x, st_sub, mask, false)
}

#[allow(clippy::too_many_arguments)]
fn eval_cand_exact_acvar(
    inp: &EvalInput, pl: &PlanCandidate, wb: &[f64], wa: &[f64], an: &[f64; 8], u0_q: f64, u0_s: f64,
    sda: f64, delay_gt0: bool, sc0_dep: &EvalScalars, pre_r0_dep: &RiskRes, s1_sc_d: &[EvalScalars; 5],
    s1_pre_d: &[RiskRes; 5], smeta: &[ScenMeta; 5], fops_in: &[Vec<FastOp>; 5],
    cap_hint: Option<(i32, &[f64; 33])>, nw5: [f64; 5], sep: &mut EvalScratch, runs_built: &mut bool,
) -> f64 {
    if !*runs_built {
        *runs_built = true;
        for jj in 0..5 { let _ = sep.px_runs[jj].build(&fops_in[jj], if delay_gt0 { smeta[jj].px1 } else { inp.ref_px }, inp.bal_x, inp.bal_y); }
    }
    let (max_sh, mut abuf, mut al) = (inp.eval_c.max_bin_share + EPS, [BinRow::default(); 24], [0.0f64; 5]);
    for j in 0..5 {
        let (mid1, px1, sc_j, pr_j) = if delay_gt0 { (inp.mid0 + smeta[j].off1, smeta[j].px1, &s1_sc_d[j], &s1_pre_d[j]) } else { (inp.mid0, inp.ref_px, sc0_dep, pre_r0_dep) };
        let (wy_av, im1) = ((sc_j.wy - inp.eval_c.min_sol_res).max(0.0), inp.pw.get_inv(mid1));
        let (uh_q, uh_s) = ((1.0 - pl.active) * u0_q * im1 + pl.active * im1, (1.0 - pl.active) * u0_s + pl.active * sda);
        let bid_amt = if pl.bid_frac > 0.0 && wy_av > EPS { (pl.bid_frac * bid_cap_from_unit(sc_j.wy, pr_j, px1, true, inp.eval_c, uh_q, uh_s)).min(wy_av) } else { 0.0 };
        let ask_amt = sc_j.wx * pl.ask_frac;
        let (act_y, act_x) = (bid_amt * pl.active, ask_amt * pl.active);
        let mut nb = 0usize;
        plan_side_bins(false, inp.pw, mid1, (bid_amt - act_y).max(0.0), pl.width, wb, None, &mut abuf, &mut nb);
        if act_x > EPS || act_y > EPS { (abuf[nb], nb) = (BinRow { id: mid1, x: act_x, y: act_y, liq: act_x * inp.pw.get(mid1) + act_y }, nb + 1); }
        plan_side_bins(true, inp.pw, mid1, (ask_amt - act_x).max(0.0), pl.width, wa, Some(an), &mut abuf, &mut nb);
        if inp.paper && !inp.pool.is_empty() && nb > 0 { nb = cap_bins_inplace(&mut abuf, nb, inp.pool, inp.eval_c, inp.pw, mid1, &ActiveRaw::default(), cap_hint); }
        sep.tmp_ev.clear();
        let _ = exec_bsw_swaps(&abuf[..nb], inp.mid0, &fops_in[j], &sep.bsw[j], sep.bsw_mask[j], max_sh, Some(&mut sep.tmp_ev));
        let (ax0, ay0) = (sc_j.wx + sc_j.pfx, sc_j.wy + sc_j.pfy);
        let (v_post, v_pre) = (ax0 * px1 + ay0, inp.bal_x * px1 + inp.bal_y);
        let (mut mn, mut ma) = (inp.base_nav.min(v_pre).min(v_post), (v_pre - v_post).max(0.0));
        eval_ev_traj(&sep.px_runs[j], ax0, ay0, &sep.tmp_ev, inp.bal_x, inp.bal_y, &mut mn, &mut ma);
        al[j] = ma.max(0.0);
    }
    cvar5(al, nw5, inp.eval_c.beta).unwrap_or(0.0)
}

type CanonKey = (i32, i64, usize, i32, i32, i32, (u8, i32, i32), (u8, i32, i32));
struct EvalScratch {
    s1_bins: [[BinRow; 32]; 5], b0_bins: [BinRow; MAX_BINS], st0_bins: [BinRow; MAX_BINS],
    sim_bins: [BinRow; MAX_BINS], c_fops_buf: Vec<FastOp>, canon_keys: [(CanonKey, usize); 96],
    shape_c: ShapeCache, bsw: [[BinSwapIdx; 33]; 5], bsw_mask: [u64; 5], px_runs: [PxRuns; 5],
    bid_h: [HalfRes; 40], ask_h: [HalfRes; 40], tmp_ev: Vec<(u8, f64, f64)>,
}

pub fn eval_candidates_core(
    inp: &EvalInput, fops_in: &[Vec<FastOp>; 5], smeta: &[ScenMeta; 5],
    mut c_io: Option<&mut CBatchIO>, c_alloc_in: Option<&CAllocCtx>, out: &mut EvalOutput,
) {
    thread_local! {
        static TLS_EVAL: RefCell<EvalScratch> = RefCell::new(EvalScratch {
            s1_bins: [[BinRow::default(); 32]; 5], b0_bins: [BinRow::default(); MAX_BINS],
            st0_bins: [BinRow::default(); MAX_BINS], sim_bins: [BinRow::default(); MAX_BINS],
            c_fops_buf: Vec::with_capacity(64), canon_keys: [((0, 0, 0, 0, 0, 0, (0, 0, 0), (0, 0, 0)), 0); 96],
            shape_c: ShapeCache::default(), bsw: [[BinSwapIdx::default(); 33]; 5], bsw_mask: [0; 5],
            px_runs: [PxRuns::default(), PxRuns::default(), PxRuns::default(), PxRuns::default(), PxRuns::default()],
            bid_h: [HalfRes::default(); 40], ask_h: [HalfRes::default(); 40], tmp_ev: Vec::with_capacity(64),
        });
    }
    TLS_EVAL.with(|cell| {
        let sep = &mut *cell.borrow_mut();
        let (k_cnt, wt, n_sbins) = (inp.plans.len().min(96), weight_tables(), inp.sbins.len().min(MAX_BINS));
        sep.shape_c.ensure(inp.eval_c.step_bps, inp.eval_c.stress_drop, wt);
        let (t1, is_c_batch) = (inp.last_t + inp.eval_c.f_hor / (inp.eval_c.f_steps.max(2) as f64), c_io.is_some());
        let (c_phase, s_cnt, need_bins_out) = (c_io.as_ref().map_or(2u8, |c| c.phase), c_io.as_ref().map_or(5usize, |c| c.s_cnt), out.out_f64.is_some() || is_c_batch);
        let norm_side = |sh: u8, al: f64, sk: f64| {
            if sh == 3 && sk.abs() < EPS {
                if al.abs() < EPS { (2, 0, 0) } else if (al - 1.0).abs() < EPS { (0, 0, 0) } else { (3, (al * 1000.0).round() as i32, 0) }
            } else if sh == 0 || sh == 2 { (sh, 0, (sk * 1000.0).round() as i32) }
            else { (sh, (al * 1000.0).round() as i32, (sk * 1000.0).round() as i32) }
        };
        let (has_x, mut dup_of, mut n_canon) = (inp.bal_x > EPS, [usize::MAX; 96], 0usize);
        let may_have_dups = !is_c_batch && (!has_x || inp.reg == REG_DOWNTREND || (inp.fm & (FLAG_TOXIC_BID | FLAG_TOXIC_ASK)) != 0 || need_bins_out);
        if may_have_dups {
            for (k, pl) in inp.plans[..k_cnt].iter().enumerate() {
                if pl.atype == 3 || pl.atype == 4 {
                    let eff_a = if pl.ask_frac == 0.0 || !(has_x || pl.acquire_sol > 0.0) { 0 } else { (pl.ask_frac * 10000.0).round() as i32 };
                    let key = (
                        pl.atype, (pl.acquire_sol * 1e6).round() as i64, pl.width, (pl.bid_frac * 10000.0).round() as i32,
                        eff_a, (pl.active * 1000.0).round() as i32,
                        if pl.bid_frac == 0.0 { (99, 0, 0) } else { norm_side(pl.shape, pl.alpha_b, pl.skew_b) },
                        if eff_a == 0 { (99, 0, 0) } else { norm_side(pl.shape, pl.alpha_a, pl.skew_a) },
                    );
                    if let Some((_, fk)) = sep.canon_keys[..n_canon].iter().find(|(ck, _)| *ck == key) { dup_of[k] = *fk; }
                    else { (sep.canon_keys[n_canon], n_canon) = ((key, k), n_canon + 1); }
                }
            }
        }
        let (mut cap_tbl, mut cap_x_tbl) = ([0.0f64; 33], [0.0f64; 33]);
        let (cap_hint, cap_x_hint) = if inp.paper && !inp.pool.is_empty() && !is_c_batch {
            let mr = inp.eval_c.max_bin_share.min(0.10);
            let cf = (mr / (1.0 - mr).max(EPS)).min(0.10) * 0.90;
            for i in 0..33usize {
                let bid = inp.mid0 + (i as i32) - 16;
                let (ext, blk) = inp.pool.get(bid);
                let cv = if !blk && ext > EPS && ext.is_finite() { ext * cf } else { 0.0 };
                (cap_tbl[i], cap_x_tbl[i]) = (cv, cv * inp.pw.get_inv(bid));
            }
            (Some((inp.mid0, &cap_tbl)), Some((inp.mid0, &cap_x_tbl)))
        } else { (None, None) };
        let (mut s1_pre_d, mut s1_sc_d, is_rep_ctx) = ([RiskRes::default(); 5], [inp.base_sc; 5], n_sbins > 0);
        let calc_dep_r = |sc: &EvalScalars, px: f64, rv: bool| {
            let (bs, pfx, pfy) = if is_rep_ctx { (&[][..], 0.0, 0.0) } else { (inp.sbins, sc.pfx, sc.pfy) };
            calc_risk_pw(sc.wx, sc.wy, pfx, pfy, bs, sc.init_nav, sc.ext_flows, inp.eval_c, inp.pw, px, rv, inp.has_depth, inp.depth)
        };
        let sc0_dep = post_release_sc(&inp.base_sc, inp.sbins, inp.ref_px, inp.eval_c.op_cost, is_rep_ctx);
        let pre_r0_dep = calc_dep_r(&sc0_dep, inp.ref_px, inp.ref_valid);
        let delay_gt0 = inp.eval_c.delay > 0.0;
        if !is_c_batch && delay_gt0 {
            for j in 0..5 {
                let px1 = smeta[j].px1;
                s1_sc_d[j] = post_release_sc(&inp.base_sc, inp.sbins, px1, inp.eval_c.op_cost, is_rep_ctx);
                s1_pre_d[j] = if smeta[j].off1 == 0 && (px1 - inp.ref_px).abs() < 1e-12 { pre_r0_dep }
                    else if let Some(p) = (0..j).find(|&jj| smeta[jj].off1 == smeta[j].off1) { s1_pre_d[p] }
                    else { calc_dep_r(&s1_sc_d[j], px1, true) };
            }
        }
        let norm_tbl = |idx: u8| match idx { 15 => 7, 17 => 10, 19 => 1, _ => idx };
        let mut bsw_ok = !is_c_batch && smeta.iter().all(|s| s.bad_idx == usize::MAX && !s.has_out_swap);
        let mut runs_built = false;
        if bsw_ok {
            for j in 0..5 {
                let fops_j = &fops_in[j];
                if fops_j.len() > 128 { bsw_ok = false; break; }
                sep.bsw[j] = [BinSwapIdx::default(); 33];
                let mut mask = 0u64;
                for (op_i, op) in fops_j.iter().enumerate() {
                    if !op.is_swap { continue; }
                    let off = (op.bid as i64) - (inp.mid0 as i64) + 16;
                    if !(0..33).contains(&off) || sep.bsw[j][off as usize].len >= 16 { bsw_ok = false; break; }
                    let e = &mut sep.bsw[j][off as usize];
                    (e.idx[e.len as usize], e.len, mask) = (op_i as u8, e.len + 1, mask | (1u64 << off));
                }
                sep.bsw_mask[j] = mask;
                if !bsw_ok { break; }
            }
            if bsw_ok && need_bins_out {
                for j in 0..5 {
                    if !sep.px_runs[j].build(&fops_in[j], if delay_gt0 { smeta[j].px1 } else { inp.ref_px }, inp.bal_x, inp.bal_y) { bsw_ok = false; break; }
                }
                runs_built = bsw_ok;
            }
        }

        let (mut sep_pair, mut sep_b_keys, mut sep_a_keys) = ([(usize::MAX, usize::MAX); 96], [(0u8, 0usize, 0i32); 40], [(0u8, 0usize, 0i32); 40]);
        let (mut n_bh, mut n_ah) = (0usize, 0usize);
        let dep_pre_ok = inp.ref_valid && inp.base_sc.wy + EPS >= inp.eval_c.op_cost
            && (!is_rep_ctx || (inp.last_t - inp.base_sc.last_act_t >= inp.eval_c.cooldown
                && inp.base_sc.rebalances < inp.eval_c.max_reb
                && (inp.base_sc.reb_turn + inp.base_sc.turnover) < inp.eval_c.max_turn));
        if !need_bins_out && bsw_ok && dep_pre_ok {
            for (k, pl) in inp.plans[..k_cnt].iter().enumerate() {
                if dup_of[k] != usize::MAX || (pl.atype != 3 && pl.atype != 4) { continue; }
                if (pl.atype == 3 && is_rep_ctx) || (pl.atype == 4 && !is_rep_ctx) { continue; }
                if pl.acquire_sol != 0.0 || pl.active != 0.0 || pl.width == 0 || pl.width > 8 { continue; }
                if !(0.0..=1.0).contains(&pl.bid_frac) || !(0.0..=1.0).contains(&pl.ask_frac) { continue; }
                let (bf_i, af_i) = ((pl.bid_frac * 10000.0).round() as i32, if has_x { (pl.ask_frac * 10000.0).round() as i32 } else { 0 });
                let (bk, ak) = (if bf_i > 0 { (norm_tbl(pl.wb_idx), pl.width, bf_i) } else { (0, 0, 0) }, if af_i > 0 { (norm_tbl(pl.wa_idx), pl.width, af_i) } else { (0, 0, 0) });
                let bi = sep_b_keys[..n_bh].iter().position(|x| *x == bk).unwrap_or_else(|| { let i = n_bh; if i < 40 { sep_b_keys[i] = bk; n_bh += 1; } i });
                let ai = sep_a_keys[..n_ah].iter().position(|x| *x == ak).unwrap_or_else(|| { let i = n_ah; if i < 40 { sep_a_keys[i] = ak; n_ah += 1; } i });
                if bi < 40 && ai < 40 { sep_pair[k] = (bi, ai); }
            }
            if n_bh > 0 || n_ah > 0 {
                let (mut u_off, mut u_rep, mut j_to_u, mut n_u) = ([0i32; 5], [0usize; 5], [0usize; 5], 0usize);
                if delay_gt0 {
                    for j in 0..5 {
                        if let Some(p) = u_off[..n_u].iter().position(|&o| o == smeta[j].off1) { j_to_u[j] = p; }
                        else { (u_off[n_u], u_rep[n_u], j_to_u[j], n_u) = (smeta[j].off1, j, n_u, n_u + 1); }
                    }
                } else { n_u = 1; }
                let (max_sh, mut buf, mut s1_buf) = (inp.eval_c.max_bin_share + EPS, [BinRow::default(); 8], [BinRow::default(); 8]);
                for (is_ask, n_h, keys) in [(false, n_bh, &sep_b_keys), (true, n_ah, &sep_a_keys)] {
                    for i in 0..n_h {
                        let (idx, w_val, f_i) = keys[i];
                        let frac = (f_i as f64) / 10000.0;
                        let r = if is_ask { &mut sep.ask_h[i] } else { &mut sep.bid_h[i] };
                        *r = HalfRes { t0_ok: true, s1_all_ok: true, sc_all_ok: true, ..Default::default() };
                        if f_i <= 0 || if is_ask { sc0_dep.wx <= EPS } else { sc0_dep.wy - inp.eval_c.min_sol_res <= EPS } {
                            if !is_ask && risk_from_aggs(sc0_dep.wx, sc0_dep.wy, sc0_dep.pfx, sc0_dep.pfy, 0.0, 0.0, 0.0, 0.0, sc0_dep.init_nav, sc0_dep.ext_flows, inp.eval_c, inp.ref_px, inp.ref_valid, inp.has_depth, inp.depth).viol_mask != 0 {
                                (r.t0_ok, r.t0_err) = (false, 300);
                            }
                            if delay_gt0 {
                                for j in 0..5 {
                                    let r_ok = is_ask || risk_from_aggs(s1_sc_d[j].wx, s1_sc_d[j].wy, s1_sc_d[j].pfx, s1_sc_d[j].pfy, 0.0, 0.0, 0.0, 0.0, s1_sc_d[j].init_nav, s1_sc_d[j].ext_flows, inp.eval_c, smeta[j].px1, true, inp.has_depth, inp.depth).viol_mask == 0;
                                    r.s1_all_ok &= inp.s1_adm[j] && r_ok;
                                }
                            }
                            continue;
                        }
                        let w = if idx < 15 { if is_ask { &wt.mode_wa[idx as usize] } else { &wt.mode_wb[idx as usize] } } else { &wt.hybrid_w[(idx as usize - 15).min(4)] };
                        let an = is_ask.then_some(&sep.shape_c.ask_norm[idx as usize]);
                        let max_w = if is_ask { sep.shape_c.max_an[idx as usize] } else { sep.shape_c.max_wb[idx as usize] };
                        let u0 = if is_ask { (0.0, 0.0) } else { (sep.shape_c.bid_qty0[idx as usize], sep.shape_c.bid_st0[idx as usize]) };
                        let (nb0, sum0, ax0, st0, bm0, uc0) = build_half_side(is_ask, inp, inp.mid0, inp.ref_px, w_val, frac, w, an, max_w, u0, &sc0_dep, &pre_r0_dep, cap_hint, cap_x_hint, &mut buf);
                        (r.nb, r.sum_s) = (nb0 as u8, sum0);
                        let tox0 = if is_ask { (inp.fm & FLAG_TOXIC_ASK) != 0 } else { (inp.fm & FLAG_TOXIC_BID) != 0 };
                        if tox0 && sum0 > EPS { (r.t0_ok, r.t0_err) = (false, if is_ask { 206 } else { 205 }); }
                        else if !is_ask {
                            let rr0 = risk_from_aggs(sc0_dep.wx, sc0_dep.wy - sum0, sc0_dep.pfx, sc0_dep.pfy, 0.0, sum0, ax0, st0, sc0_dep.init_nav, sc0_dep.ext_flows, inp.eval_c, inp.ref_px, inp.ref_valid, inp.has_depth, inp.depth);
                            if rr0.viol_mask != 0 { (r.t0_ok, r.t0_err) = (false, 300 + rr0.viol_mask); }
                        }
                        if r.t0_ok && nb0 > 0 {
                            if let Some(alloc) = c_alloc_in {
                                let chk_nb = if uc0 {
                                    let mut n_tmp = 0usize;
                                    plan_side_bins(is_ask, inp.pw, inp.mid0, sum0, w_val, w, an, &mut buf, &mut n_tmp);
                                    n_tmp
                                } else { nb0 };
                                match check_c_alloc_bins(&buf[..chk_nb], alloc) {
                                    Ok((tx, ty)) => r.raw_tot = if is_ask { tx } else { ty },
                                    Err(ec) => (r.t0_ok, r.t0_err) = (false, ec),
                                }
                            }
                        }
                        for u in 0..n_u {
                            let rj = u_rep[u];
                            let (mid1, px1, sc1, pr1) = if delay_gt0 { (inp.mid0 + u_off[u], smeta[rj].px1, &s1_sc_d[rj], &s1_pre_d[rj]) } else { (inp.mid0, inp.ref_px, &sc0_dep, &pre_r0_dep) };
                            let same0 = !delay_gt0 || (u_off[u] == 0 && (px1 - inp.ref_px).abs() < 1e-12);
                            let (nb1, sum1, ax1, st1, bm1, uc1) = if same0 { (nb0, sum0, ax0, st0, bm0, uc0) }
                                else { build_half_side(is_ask, inp, mid1, px1, w_val, frac, w, an, max_w, u0, sc1, pr1, cap_hint, cap_x_hint, &mut s1_buf) };
                            let b_sl = if same0 { &buf[..nb0] } else { &s1_buf[..nb1] };
                            let s1_r_ok = !delay_gt0 || is_ask || risk_from_aggs(sc1.wx, sc1.wy - sum1, sc1.pfx, sc1.pfy, 0.0, sum1, ax1, st1, sc1.init_nav, sc1.ext_flows, inp.eval_c, px1, true, inp.has_depth, inp.depth).viol_mask == 0;
                            for j in 0..5 {
                                if (if delay_gt0 { j_to_u[j] } else { 0 }) != u { continue; }
                                (r.s1_nb[j], r.s1_sum[j]) = (nb1 as u8, sum1);
                                let tox1 = if is_ask { inp.s1_ta[j] } else { inp.s1_tb[j] };
                                r.s1_all_ok &= !delay_gt0 || (inp.s1_adm[j] && s1_r_ok && !(tox1 && sum1 > EPS));
                                if nb1 == 0 { continue; }
                                let hit = bm1 & sep.bsw_mask[j];
                                if hit == 0 { (r.end_x[j], r.end_y[j]) = if is_ask { (sum1, 0.0) } else { (0.0, sum1) }; continue; }
                                let res_j = if uc1 {
                                    let (mut ex, mut ey, mut fx, mut fy) = if is_ask { (sum1, 0.0, 0.0, 0.0) } else { (0.0, sum1, 0.0, 0.0) };
                                    let (mut m, mut ok_r, an_sl) = (hit, Ok(()), an.unwrap_or(&sep.shape_c.ask_norm[0]));
                                    while m != 0 {
                                        let o = m.trailing_zeros() as usize;
                                        m &= m - 1;
                                        let bid = inp.mid0 + (o as i32) - 16;
                                        let (bx, by, bliq) = if is_ask { let xv = sum1 * an_sl[(bid - mid1 - 1) as usize]; (xv, 0.0, xv * inp.pw.get(bid)) }
                                            else { let yv = sum1 * w[(mid1 - 1 - bid) as usize]; (0.0, yv, yv) };
                                        if let Err(rc) = exec_one_bin(bx, by, bliq, &fops_in[j], &sep.bsw[j][o], max_sh, None, &mut ex, &mut ey, &mut fx, &mut fy) { ok_r = Err(rc); break; }
                                    }
                                    ok_r.map(|_| (ex, ey, fx, fy))
                                } else {
                                    exec_bsw_swaps(b_sl, inp.mid0, &fops_in[j], &sep.bsw[j], sep.bsw_mask[j], max_sh, None)
                                };
                                match res_j {
                                    Ok((ex, ey, fx, fy)) => {
                                        (r.end_x[j], r.end_y[j]) = (ex, ey);
                                        let (ep, wj) = (smeta[j].end_p, smeta[j].weight);
                                        let dn = if is_ask { (ex - sum1) * ep + ey } else { ex * ep + (ey - sum1) };
                                        (r.w_dn, r.w_fee) = (r.w_dn + dn * wj, r.w_fee + (fx * ep + fy) * wj);
                                    }
                                    Err(_) => { r.sc_all_ok = false; }
                                }
                            }
                        }
                    }
                }
            }
        }

        let (mut alloc_cursor, mut utilities, mut pnls, mut fees_exp, mut feas) = (16 + 96 * 60, [f64::NEG_INFINITY; 96], [[0.0f64; 5]; 96], [0.0f64; 96], [false; 96]);
        let (mut s1_keys, mut sc_res) = ([(i32::MAX, 0i32, inp.base_sc, 0usize, BinMeta::from_bins(&[], 0)); 5], [[0.0f64; 8]; 16]);
        let (mut losses, mut alosses, mut tlosses) = ([0.0f64; 16], [0.0f64; 16], [0.0f64; 16]);
        let nw5 = [smeta[0].weight, smeta[1].weight, smeta[2].weight, smeta[3].weight, smeta[4].weight];
        let sda = if 1.0 - inp.eval_c.stress_drop < 1.0 { inp.eval_c.stress_drop } else { 0.0 };
        let mut best_u_so_far = f64::NEG_INFINITY;
        let base_dep_alpha: f64 = (0..5).map(|j| {
            let (sc_j, ep) = (if delay_gt0 { &s1_sc_d[j] } else { &sc0_dep }, smeta[j].end_p);
            (((sc_j.wx + sc_j.pfx) * ep + (sc_j.wy + sc_j.pfy) - sc_j.ext_flows) - ((inp.bal_x * ep + inp.bal_y) - inp.base_sc.ext_flows)) * nw5[j]
        }).sum();

        for (k, pl) in inp.plans[..k_cnt].iter().enumerate() {
            if let Some(ref mut of) = out.out_f64 {
                of[16 + k * 60..16 + k * 60 + 12].copy_from_slice(&[
                    pl.atype as f64, pl.shape as f64, pl.width as f64, pl.bid_frac, pl.ask_frac, pl.active,
                    pl.alpha_b, pl.alpha_a, pl.skew_b, pl.skew_a, pl.acquire_sol, pl.reduce_frac,
                ]);
            }
            let dk = dup_of[k];
            if dk != usize::MAX {
                (utilities[k], pnls[k], fees_exp[k], feas[k]) = (utilities[dk], pnls[dk], fees_exp[dk], feas[dk]);
                if let Some(ref mut of) = out.out_f64 {
                    let (so, co) = (16 + dk * 60, 16 + k * 60);
                    let (l, r) = of.split_at_mut(co);
                    r[12..60].copy_from_slice(&l[so + 12..so + 60]);
                }
                if let Some(ref mut oi) = out.out_i32 { oi.copy_within(16 + dk * 5..16 + dk * 5 + 5, 16 + k * 5); }
                continue;
            }
            let (sbi, sai) = sep_pair[k];
            if sbi != usize::MAX {
                let (bh, ah) = (sep.bid_h[sbi], sep.ask_h[sai]);
                let nb0 = (bh.nb as usize) + (ah.nb as usize);
                let reb_t0 = sc0_dep.reb_turn + if is_rep_ctx { bh.sum_s + ah.sum_s * inp.ref_px } else { 0.0 };
                let mut err = if nb0 == 0 { 201 }
                    else if sc0_dep.turnover + reb_t0 > inp.eval_c.max_turn || sc0_dep.rebalances > inp.eval_c.max_reb { 103 }
                    else if !bh.t0_ok { bh.t0_err } else if !ah.t0_ok { ah.t0_err } else { 0 };
                if err == 0 {
                    if let Some(alloc) = c_alloc_in {
                        if ah.raw_tot > alloc.alloc_u64[0] as u128
                            || bh.raw_tot + (alloc.alloc_u64[2] as u128) + (alloc.alloc_u64[3] as u128) > alloc.alloc_u64[1] as u128
                        {
                            err = 509;
                        }
                    }
                }
                if err == 0 && feas[0] && bh.s1_all_ok && ah.s1_all_ok && bh.sc_all_ok && ah.sc_all_ok
                    && (!delay_gt0 || (!is_rep_ctx && (0..5).all(|j| (bh.s1_nb[j] as usize) + (ah.s1_nb[j] as usize) > 0)))
                {
                    let thr = best_u_so_far.max(utilities[0] + inp.margin);
                    let ea = base_dep_alpha + bh.w_dn + ah.w_dn;
                    if ea <= thr {
                        (utilities[k], fees_exp[k], feas[k]) = (ea, bh.w_fee + ah.w_fee, ea.is_finite());
                        continue;
                    }
                    let (mut inv_p, mut alb) = (0.0, [0.0f64; 5]);
                    for j in 0..5 {
                        let (sc_j, ep) = (if delay_gt0 { &s1_sc_d[j] } else { &sc0_dep }, smeta[j].end_p);
                        let (ex, ey) = ((sc_j.wx - ah.s1_sum[j]) + sc_j.pfx + bh.end_x[j] + ah.end_x[j], (sc_j.wy - bh.s1_sum[j]) + sc_j.pfy + bh.end_y[j] + ah.end_y[j]);
                        let en = ex * ep + ey;
                        let ia = (en - sc_j.ext_flows) - ((inp.bal_x * ep + inp.bal_y) - inp.base_sc.ext_flows);
                        let rat = if en > EPS { ex * ep / en } else { 0.0 };
                        inv_p += (rat - inp.eval_c.target_ratio).powi(2) * nw5[j];
                        alb[j] = (-ia).max(0.0);
                        pnls[k][j] = en - inp.base_nav;
                    }
                    let ub = ea - inp.eval_c.lambda * cvar5(alb, nw5, inp.eval_c.beta).unwrap_or(0.0) - inp.eval_c.kappa * inv_p;
                    if ub <= thr {
                        (utilities[k], fees_exp[k], feas[k]) = (ub, bh.w_fee + ah.w_fee, ub.is_finite());
                        continue;
                    }
                    let (b_idx, a_idx) = (norm_tbl(pl.wb_idx) as usize, norm_tbl(pl.wa_idx) as usize);
                    let wb_s = if b_idx < 15 { &wt.mode_wb[b_idx][..] } else { &wt.hybrid_w[(b_idx - 15).min(4)][..] };
                    let wa_s = if a_idx < 15 { &wt.mode_wa[a_idx][..] } else { &wt.hybrid_w[(a_idx - 15).min(4)][..] };
                    let (an_s, u0_q, u0_s) = (sep.shape_c.ask_norm[a_idx], sep.shape_c.bid_qty0[b_idx], sep.shape_c.bid_st0[b_idx]);
                    let acvar = eval_cand_exact_acvar(inp, pl, wb_s, wa_s, &an_s, u0_q, u0_s, sda, delay_gt0, &sc0_dep, &pre_r0_dep, &s1_sc_d, &s1_pre_d, smeta, fops_in, cap_hint, nw5, sep, &mut runs_built);
                    let util = ea - inp.eval_c.lambda * acvar - inp.eval_c.kappa * inv_p;
                    (utilities[k], fees_exp[k], feas[k]) = (util, bh.w_fee + ah.w_fee, util.is_finite());
                    if k > 0 && util > best_u_so_far { best_u_so_far = util; }
                    continue;
                } else if err != 0 {
                    if let Some(ref mut rm) = out.rej_map { rm[(err as usize) & 1023] += 1; }
                    continue;
                }
            }
            let (wb, wa, an_opt) = if let Some(ref cio) = c_io {
                (&cio.custom_wb[k * 16..(k + 1) * 16], &cio.custom_wa[k * 16..(k + 1) * 16], None)
            } else {
                let gw = |idx: u8, ask: bool| if idx < 15 { if ask { &wt.mode_wa[idx as usize][..] } else { &wt.mode_wb[idx as usize][..] } } else { &wt.hybrid_w[(idx as usize - 15).min(4)][..] };
                (gw(pl.wb_idx, false), gw(pl.wa_idx, true), (pl.atype == 3 || pl.atype == 4).then_some(&sep.shape_c.ask_norm[norm_tbl(pl.wa_idx) as usize]))
            };
            if !need_bins_out && bsw_ok && delay_gt0 && feas[0] && dep_pre_ok && !is_rep_ctx && pl.atype == 3
                && c_alloc_in.is_none()
                && pre_r0_dep.viol_mask == 0 && (inp.fm & (FLAG_TOXIC_BID | FLAG_TOXIC_ASK)) == 0
                && pl.acquire_sol == 0.0 && pl.active > 0.0 && pl.width <= 8
            {
                let (b_idx, a_idx) = (norm_tbl(pl.wb_idx) as usize, norm_tbl(pl.wa_idx) as usize);
                let (mxb, mxa, u0_q, u0_s) = (sep.shape_c.max_wb[b_idx], sep.shape_c.max_an[a_idx], sep.shape_c.bid_qty0[b_idx], sep.shape_c.bid_st0[b_idx]);
                let (an_sl, max_sh, mut uc_err) = (&sep.shape_c.ask_norm[a_idx], inp.eval_c.max_bin_share + EPS, 0i32);
                let (mut ea, mut ef, mut inv_p, mut alb) = (0.0, 0.0, 0.0, [0.0f64; 5]);
                let mut abuf = [BinRow::default(); 24];
                for j in 0..5 {
                    let (mid1, px1, sc1) = (inp.mid0 + smeta[j].off1, smeta[j].px1, &s1_sc_d[j]);
                    let wy_av = (sc1.wy - inp.eval_c.min_sol_res).max(0.0);
                    let im1 = inp.pw.get_inv(mid1);
                    let (uh_q, uh_s) = ((1.0 - pl.active) * u0_q * im1 + pl.active * im1, (1.0 - pl.active) * u0_s + pl.active * sda);
                    let bid_amt = if pl.bid_frac > 0.0 && wy_av > EPS { (pl.bid_frac * bid_cap_from_unit(sc1.wy, &s1_pre_d[j], px1, true, inp.eval_c, uh_q, uh_s)).min(wy_av) } else { 0.0 };
                    let ask_amt = sc1.wx * pl.ask_frac;
                    let (act_y, act_x) = (bid_amt * pl.active, ask_amt * pl.active);
                    let (b_rem, a_rem, act_liq) = ((bid_amt - act_y).max(0.0), (ask_amt - act_x).max(0.0), act_x * inp.pw.get(mid1) + act_y);
                    let o_mid = (mid1 - inp.mid0 + 16) as usize;
                    let cap_ok = (!inp.paper || inp.pool.is_empty())
                        || ((b_rem <= EPS || is_uc_side(false, mid1, pl.width, b_rem, mxb, cap_hint, cap_x_hint))
                            && (a_rem <= EPS || is_uc_side(true, mid1, pl.width, a_rem, mxa, cap_hint, cap_x_hint))
                            && (act_liq <= EPS || (o_mid < 33 && cap_hint.is_some_and(|(_, t)| t[o_mid] > EPS && act_liq <= t[o_mid]))));
                    let (sx_used, sy_used, ex, ey, fx, fy) = if cap_ok {
                        if (bid_amt <= EPS && ask_amt <= EPS) || sc1.rebalances > inp.eval_c.max_reb || sc1.turnover + sc1.reb_turn > inp.eval_c.max_turn
                            || !inp.s1_adm[j] || (inp.s1_tb[j] && bid_amt > EPS) || (inp.s1_ta[j] && ask_amt > EPS)
                            || risk_from_aggs(sc1.wx - ask_amt, sc1.wy - bid_amt, sc1.pfx, sc1.pfy, ask_amt, bid_amt, bid_amt * uh_q, bid_amt * uh_s, sc1.init_nav, sc1.ext_flows, inp.eval_c, px1, true, inp.has_depth, inp.depth).viol_mask != 0
                        { uc_err = 404; break; }
                        let (mut ex, mut ey, mut fx, mut fy) = (ask_amt, bid_amt, 0.0, 0.0);
                        let lo = (mid1 - (pl.width as i32) - inp.mid0 + 16).max(0) as u32;
                        let hi = (mid1 + (pl.width as i32) - inp.mid0 + 16).min(32) as u32;
                        let mut m = if lo <= hi { (((1u64 << (hi - lo + 1)) - 1) << lo) & sep.bsw_mask[j] } else { 0 };
                        while m != 0 {
                            let o = m.trailing_zeros() as usize;
                            m &= m - 1;
                            let bid = inp.mid0 + (o as i32) - 16;
                            let (bx, by, bliq) = if bid < mid1 { let yv = b_rem * wb[(mid1 - 1 - bid) as usize]; (0.0, yv, yv) }
                                else if bid > mid1 { let xv = a_rem * an_sl[(bid - mid1 - 1) as usize]; (xv, 0.0, xv * inp.pw.get(bid)) }
                                else { (act_x, act_y, act_liq) };
                            if let Err(rc) = exec_one_bin(bx, by, bliq, &fops_in[j], &sep.bsw[j][o], max_sh, None, &mut ex, &mut ey, &mut fx, &mut fy) { uc_err = rc; break; }
                        }
                        if uc_err != 0 { break; }
                        (ask_amt, bid_amt, ex, ey, fx, fy)
                    } else {
                        let mut nb = 0usize;
                        plan_side_bins(false, inp.pw, mid1, b_rem, pl.width, wb, None, &mut abuf, &mut nb);
                        if act_x > EPS || act_y > EPS { (abuf[nb], nb) = (BinRow { id: mid1, x: act_x, y: act_y, liq: act_liq }, nb + 1); }
                        plan_side_bins(true, inp.pw, mid1, a_rem, pl.width, wa, Some(an_sl), &mut abuf, &mut nb);
                        nb = cap_bins_inplace(&mut abuf, nb, inp.pool, inp.eval_c, inp.pw, mid1, &ActiveRaw::default(), cap_hint);
                        let (mut sx_u, mut sy_u) = (0.0, 0.0);
                        for b in &abuf[..nb] { (sx_u, sy_u) = (sx_u + b.x, sy_u + b.y); }
                        if nb == 0 || sc1.rebalances > inp.eval_c.max_reb || sc1.turnover + sc1.reb_turn > inp.eval_c.max_turn
                            || !inp.s1_adm[j] || (inp.s1_tb[j] && sy_u > EPS) || (inp.s1_ta[j] && sx_u > EPS)
                            || calc_risk_pw(sc1.wx - sx_u, sc1.wy - sy_u, sc1.pfx, sc1.pfy, &abuf[..nb], sc1.init_nav, sc1.ext_flows, inp.eval_c, inp.pw, px1, true, inp.has_depth, inp.depth).viol_mask != 0
                        { uc_err = 404; break; }
                        match exec_bsw_swaps(&abuf[..nb], inp.mid0, &fops_in[j], &sep.bsw[j], sep.bsw_mask[j], max_sh, None) {
                            Ok((ex, ey, fx, fy)) => (sx_u, sy_u, ex, ey, fx, fy),
                            Err(rc) => { uc_err = rc; break; }
                        }
                    };
                    let (ep, wj) = (smeta[j].end_p, nw5[j]);
                    let (end_x, end_y) = ((sc1.wx - sx_used) + sc1.pfx + ex, (sc1.wy - sy_used) + sc1.pfy + ey);
                    let en = end_x * ep + end_y;
                    let ia = (en - sc1.ext_flows) - ((inp.bal_x * ep + inp.bal_y) - inp.base_sc.ext_flows);
                    let rat = if en > EPS { end_x * ep / en } else { 0.0 };
                    (ea, ef, inv_p, alb[j]) = (ea + ia * wj, ef + ((sc1.efx + fx) * ep + (sc1.efy + fy) - (inp.base_sc.efx * ep + inp.base_sc.efy)) * wj, inv_p + (rat - inp.eval_c.target_ratio).powi(2) * wj, (-ia).max(0.0));
                }
                if uc_err == 0 {
                    let ub = ea - inp.eval_c.lambda * cvar5(alb, nw5, inp.eval_c.beta).unwrap_or(0.0) - inp.eval_c.kappa * inv_p;
                    if ub <= best_u_so_far.max(utilities[0] + inp.margin) {
                        (utilities[k], fees_exp[k], feas[k]) = (ub, ef, ub.is_finite());
                        continue;
                    }
                    let an_s = sep.shape_c.ask_norm[a_idx];
                    let acvar = eval_cand_exact_acvar(inp, pl, wb, wa, &an_s, u0_q, u0_s, sda, true, &sc0_dep, &pre_r0_dep, &s1_sc_d, &s1_pre_d, smeta, fops_in, cap_hint, nw5, sep, &mut runs_built);
                    let util = ea - inp.eval_c.lambda * acvar - inp.eval_c.kappa * inv_p;
                    (utilities[k], fees_exp[k], feas[k]) = (util, ef, util.is_finite());
                    if k > 0 && util > best_u_so_far { best_u_so_far = util; }
                    continue;
                }
            }
            let (mut sc0, mut st0_nb, mut err) = (inp.base_sc, 0usize, 0i32);
            if c_phase == 1 {
                let cio = c_io.as_ref().unwrap();
                if cio.out_err[k] != 0 { continue; }
                let (sk0, nb0) = (&cio.out_st0[k * 11..(k + 1) * 11], (cio.out_nbins[k] as usize).min(MAX_BINS));
                (sc0, st0_nb) = (EvalScalars {
                    wx: sk0[0], wy: sk0[1], pfx: sk0[2], pfy: sk0[3], efx: sk0[4], efy: sk0[5], cost: sk0[6],
                    ext_flows: sk0[7], turnover: sk0[8], reb_turn: sk0[9], rebalances: sk0[10] as i32,
                    last_act_t: inp.base_sc.last_act_t, init_nav: inp.base_sc.init_nav,
                }, nb0);
                let bk = &cio.out_bins[k * MAX_BINS * 4..(k + 1) * MAX_BINS * 4];
                for i in 0..nb0 { sep.st0_bins[i] = BinRow { id: bk[i * 4] as i32, x: bk[i * 4 + 1], y: bk[i * 4 + 2], liq: bk[i * 4 + 3] }; }
            } else {
                let mut b0_nb = n_sbins;
                sep.b0_bins[..n_sbins].copy_from_slice(&inp.sbins[..n_sbins]);
                let uh0 = (!is_c_batch && (pl.atype == 3 || pl.atype == 4) && pl.bid_frac > 0.0 && !inp.ar.has_araw && !inp.ar.has_abr).then(|| {
                    let (idx, ac, im) = (norm_tbl(pl.wb_idx) as usize, pl.active, inp.pw.get_inv(inp.mid0));
                    ((1.0 - ac) * sep.shape_c.bid_qty0[idx] * im + ac * im, (1.0 - ac) * sep.shape_c.bid_st0[idx] + ac * sda)
                });
                err = apply_cand_fast(
                    pl.atype, pl.reduce_frac, pl.acquire_sol, pl.width, pl.bid_frac, pl.ask_frac, pl.active, wb, wa, an_opt,
                    &mut sc0, &mut sep.b0_bins, &mut b0_nb, inp.last_t, inp.ref_px, inp.mid0, inp.ref_valid,
                    inp.has_depth, inp.depth, inp.paper, &inp.ar, inp.pool, inp.eval_c, inp.pw,
                    (!is_c_batch && (pl.atype == 3 || pl.atype == 4)).then_some(&pre_r0_dep), cap_hint, uh0,
                );
                let mut rr = RiskRes::default();
                if err == 0 {
                    let bs = &sep.b0_bins[..b0_nb];
                    rr = calc_risk_pw(sc0.wx, sc0.wy, sc0.pfx, sc0.pfy, bs, sc0.init_nav, sc0.ext_flows, inp.eval_c, inp.pw, inp.ref_px, inp.ref_valid, inp.has_depth, inp.depth);
                    if pl.atype == 3 || pl.atype == 4 {
                        if bs.is_empty() { err = 201; }
                        else if let Some(ref cio) = c_io {
                            if cio.vol_bad { err = 202; } else if cio.cov_bad { err = 203; }
                            else if sc0.turnover + sc0.reb_turn > inp.eval_c.max_turn || sc0.rebalances > inp.eval_c.max_reb { err = 103; }
                            else if !cio.adm_0 { err = 204; }
                            else if cio.tox_b0 && bs.iter().any(|b| b.y > EPS) { err = 205; }
                            else if cio.tox_a0 && bs.iter().any(|b| b.x > EPS) { err = 206; }
                        } else if sc0.turnover + sc0.reb_turn > inp.eval_c.max_turn || sc0.rebalances > inp.eval_c.max_reb { err = 103; }
                        else if (inp.fm & FLAG_TOXIC_BID) != 0 && bs.iter().any(|b| b.y > EPS) { err = 205; }
                        else if (inp.fm & FLAG_TOXIC_ASK) != 0 && bs.iter().any(|b| b.x > EPS) { err = 206; }
                    }
                    if err == 0 && rr.viol_mask != 0 { err = 300 + rr.viol_mask; }
                    if err == 0 && (pl.atype == 3 || pl.atype == 4) {
                        if let Some(alloc) = c_alloc_in.or_else(|| c_io.as_ref().and_then(|c| c.c_alloc.as_ref())) { err = check_c_alloc(bs, alloc); }
                    }
                }
                if let Some(ref mut cio) = c_io {
                    cio.out_err[k] = err;
                    if err == 0 {
                        cio.out_risk[k * 10..k * 10 + 10].copy_from_slice(&[rr.bid, rr.post_x, rr.post_y, rr.worst_ratio, rr.stress_loss, rr.stressed_val, rr.tot_x, rr.tot_y, rr.headroom, f64::from(u8::from(rr.exit_ok))]);
                        cio.out_st0[k * 11..k * 11 + 11].copy_from_slice(&[sc0.wx, sc0.wy, sc0.pfx, sc0.pfy, sc0.efx, sc0.efy, sc0.cost, sc0.ext_flows, sc0.turnover, sc0.reb_turn, sc0.rebalances as f64]);
                        cio.out_nbins[k] = b0_nb as i32;
                        let bk = &mut cio.out_bins[k * MAX_BINS * 4..(k + 1) * MAX_BINS * 4];
                        for (i, b) in sep.b0_bins[..b0_nb].iter().enumerate() { bk[i * 4..i * 4 + 4].copy_from_slice(&[b.id as f64, b.x, b.y, b.liq]); }
                    }
                }
                if c_phase == 0 { continue; }
                if err == 0 {
                    st0_nb = b0_nb;
                    sep.st0_bins[..st0_nb].copy_from_slice(&sep.b0_bins[..st0_nb]);
                }
            }
            let (mut exp_pnl, mut exp_alpha, mut exp_fee, mut exp_cost, mut inv_pen) = (0.0, 0.0, 0.0, 0.0, 0.0);
            if err == 0 {
                let (mut s1_n, same_ar) = (0usize, !inp.ar.has_araw && !inp.ar.has_abr);
                let st0_meta = BinMeta::from_bins(if pl.atype == 0 { &inp.sbins[..n_sbins] } else { &sep.st0_bins[..st0_nb] }, inp.mid0);
                for j in 0..s_cnt {
                    let (mut min_nav, mut max_ash, mut sim_sc) = (inp.base_nav, 0.0f64, sc0);
                    let mut sim_nb;
                    let (fops_ref, sm_v, wj) = if let Some(ref cio) = c_io {
                        let ops_j = &cio.all_ops[(cio.sc_off[j] as usize) * 10..((cio.sc_off[j] + cio.sc_len[j]) as usize) * 10];
                        let (si, ct, cpx, cexp) = if pl.atype == 0 || !delay_gt0 { (0, inp.m_t, inp.ref_px, inp.ref_exp) }
                            else { let s1 = &cio.sc_step1[j * 10..(j + 1) * 10]; (1, s1[0], s1[1], s1[3]) };
                        let sm = parse_fast_ops(ops_j, si, inp.mid0, ct, true, cexp, inp.eval_c.max_ref_age, if pl.atype == 0 { 0.0 } else { inp.eval_c.delay }, cpx, &mut sep.c_fops_buf);
                        (&sep.c_fops_buf, sm, cio.norm_w[j])
                    } else { (&fops_in[j], smeta[j], smeta[j].weight) };
                    let (cur_px0, rc1, meta_v) = if pl.atype == 0 || !delay_gt0 {
                        if pl.atype == 0 { sim_sc = inp.base_sc; sim_nb = n_sbins; sep.sim_bins[..n_sbins].copy_from_slice(&inp.sbins[..n_sbins]); }
                        else { sim_nb = st0_nb; sep.sim_bins[..st0_nb].copy_from_slice(&sep.st0_bins[..st0_nb]); }
                        let v0 = (sim_sc.wx + sim_sc.pfx + st0_meta.sum_bx) * inp.ref_px + (sim_sc.wy + sim_sc.pfy + st0_meta.sum_by);
                        (min_nav, max_ash) = (min_nav.min(v0), max_ash.max((inp.bal_x * inp.ref_px + inp.bal_y) - v0));
                        (inp.ref_px, 0, st0_meta)
                    } else {
                        let (t1_j, px1, val1, d1, hd1, pap1, adm1, tb1, ta1, mid1) = if let Some(ref cio) = c_io {
                            let s1 = &cio.sc_step1[j * 10..(j + 1) * 10];
                            (s1[0], s1[1], s1[2] > 0.5, s1[5], s1[6] > 0.5, s1[7] > 0.5, s1[4] > 0.5, s1[8] > 0.5, s1[9] > 0.5, calc_bin_id(inp.eval_c.anchor, inp.eval_c.step_bps, s1[1]).unwrap_or(0))
                        } else { (t1, sm_v.px1, true, inp.depth, inp.has_depth, inp.paper, inp.s1_adm[j], inp.s1_tb[j], inp.s1_ta[j], inp.mid0 + sm_v.off1) };
                        let v1_pre = inp.bal_x * px1 + inp.bal_y;
                        min_nav = min_nav.min(v1_pre);
                        if !is_c_batch && sm_v.off1 == 0 && same_ar && (px1 - inp.ref_px).abs() < 1e-12 && val1 == inp.ref_valid && hd1 == inp.has_depth
                            && (d1 - inp.depth).abs() < 1e-12 && pap1 == inp.paper && adm1
                            && !(tb1 && sep.st0_bins[..st0_nb].iter().any(|b| b.y > EPS)) && !(ta1 && sep.st0_bins[..st0_nb].iter().any(|b| b.x > EPS))
                        {
                            sim_nb = st0_nb;
                            sep.sim_bins[..st0_nb].copy_from_slice(&sep.st0_bins[..st0_nb]);
                            let v1_post = (sim_sc.wx + sim_sc.pfx + st0_meta.sum_bx) * px1 + (sim_sc.wy + sim_sc.pfy + st0_meta.sum_by);
                            (min_nav, max_ash) = (min_nav.min(v1_post), max_ash.max(v1_pre - v1_post));
                            (px1, 0, st0_meta)
                        } else {
                            let (rc1_v, mv) = if let Some(hit) = (0..s1_n).find(|&ii| !is_c_batch && s1_keys[ii].0 == sm_v.off1) {
                                (sim_sc, sim_nb) = (s1_keys[hit].2, s1_keys[hit].3);
                                if s1_keys[hit].1 == 0 { sep.sim_bins[..sim_nb].copy_from_slice(&sep.s1_bins[hit][..sim_nb]); }
                                (s1_keys[hit].1, s1_keys[hit].4)
                            } else {
                                sim_sc = inp.base_sc;
                                sim_nb = n_sbins;
                                sep.sim_bins[..n_sbins].copy_from_slice(&inp.sbins[..n_sbins]);
                                let uh1 = (!is_c_batch && (pl.atype == 3 || pl.atype == 4) && pl.bid_frac > 0.0).then(|| {
                                    let (idx, ac, im) = (norm_tbl(pl.wb_idx) as usize, pl.active, inp.pw.get_inv(mid1));
                                    ((1.0 - ac) * sep.shape_c.bid_qty0[idx] * im + ac * im, (1.0 - ac) * sep.shape_c.bid_st0[idx] + ac * sda)
                                });
                                let mut rv = apply_cand_fast(
                                    pl.atype, pl.reduce_frac, pl.acquire_sol, pl.width, pl.bid_frac, pl.ask_frac, pl.active, wb, wa, an_opt,
                                    &mut sim_sc, &mut sep.sim_bins, &mut sim_nb, t1_j, px1, mid1, val1, hd1, d1, pap1, &ActiveRaw::default(),
                                    inp.pool, inp.eval_c, inp.pw, (!is_c_batch && (pl.atype == 3 || pl.atype == 4)).then_some(&s1_pre_d[j]), cap_hint, uh1,
                                );
                                let bs = &sep.sim_bins[..sim_nb];
                                if rv == 0 && (pl.atype == 3 || pl.atype == 4) && (bs.is_empty() || sim_sc.rebalances > inp.eval_c.max_reb
                                    || (sim_sc.reb_turn + sim_sc.turnover) > inp.eval_c.max_turn || !adm1
                                    || (tb1 && bs.iter().any(|b| b.y > EPS)) || (ta1 && bs.iter().any(|b| b.x > EPS))
                                    || calc_risk_pw(sim_sc.wx, sim_sc.wy, sim_sc.pfx, sim_sc.pfy, bs, sim_sc.init_nav, sim_sc.ext_flows, inp.eval_c, inp.pw, px1, val1, hd1, d1).viol_mask != 0)
                                { rv = 404; }
                                let mv_new = BinMeta::from_bins(if rv == 0 { bs } else { &[] }, inp.mid0);
                                if !is_c_batch && s1_n < 5 && sim_nb <= 32 {
                                    if rv == 0 { sep.s1_bins[s1_n][..sim_nb].copy_from_slice(bs); }
                                    (s1_keys[s1_n], s1_n) = ((sm_v.off1, rv, sim_sc, sim_nb, mv_new), s1_n + 1);
                                }
                                (rv, mv_new)
                            };
                            if rc1_v == 0 {
                                let v1_post = (sim_sc.wx + sim_sc.pfx + mv.sum_bx) * px1 + (sim_sc.wy + sim_sc.pfy + mv.sum_by);
                                (min_nav, max_ash) = (min_nav.min(v1_post), max_ash.max(v1_pre - v1_post));
                            }
                            (px1, if rc1_v == 0 { 0 } else { 404 }, mv)
                        }
                    };
                    let run_res = if rc1 != 0 { Err(rc1) } else if bsw_ok && (pl.atype != 0 || !delay_gt0) {
                        if !runs_built {
                            runs_built = true;
                            for jj in 0..5 {
                                if !sep.px_runs[jj].build(&fops_in[jj], if delay_gt0 { smeta[jj].px1 } else { inp.ref_px }, inp.bal_x, inp.bal_y) { bsw_ok = false; break; }
                            }
                        }
                        if bsw_ok {
                            sep.tmp_ev.clear();
                            match exec_bsw_swaps(&sep.sim_bins[..sim_nb], inp.mid0, fops_ref, &sep.bsw[j], sep.bsw_mask[j], inp.eval_c.max_bin_share + EPS, Some(&mut sep.tmp_ev)) {
                                Ok((ex, ey, fx, fy)) => {
                                    eval_ev_traj(&sep.px_runs[j], sim_sc.wx + sim_sc.pfx + meta_v.sum_bx, sim_sc.wy + sim_sc.pfy + meta_v.sum_by, &sep.tmp_ev, inp.bal_x, inp.bal_y, &mut min_nav, &mut max_ash);
                                    (sim_sc.efx, sim_sc.efy) = (sim_sc.efx + fx, sim_sc.efy + fy);
                                    Ok((sm_v.end_p, sim_sc.wx + sim_sc.pfx + ex, sim_sc.wy + sim_sc.pfy + ey))
                                }
                                Err(rc) => Err(rc),
                            }
                        } else {
                            run_fast_ops(fops_ref, &sm_v, Some(&meta_v), &mut sim_sc, &mut sep.sim_bins, sim_nb, inp.mid0, cur_px0, inp.eval_c.max_bin_share + EPS, inp.bal_x, inp.bal_y, &mut min_nav, &mut max_ash)
                        }
                    } else {
                        run_fast_ops(fops_ref, &sm_v, Some(&meta_v), &mut sim_sc, &mut sep.sim_bins, sim_nb, inp.mid0, cur_px0, inp.eval_c.max_bin_share + EPS, inp.bal_x, inp.bal_y, &mut min_nav, &mut max_ash)
                    };
                    match run_res {
                        Ok((end_p, end_x, end_y)) => {
                            let (en, eh) = (end_x * end_p + end_y, inp.base_x * end_p + inp.base_y);
                            let ia = (en - eh - sim_sc.ext_flows) - ((inp.bal_x * end_p + inp.bal_y) - eh - inp.base_sc.ext_flows);
                            let (pnl, loss, aloss, tloss) = (en - inp.base_nav, (inp.base_nav - min_nav).max(0.0), max_ash.max(0.0), (inp.base_nav - en).max(0.0));
                            let (rat, fee, c_d) = (if en > EPS { end_x * end_p / en } else { 0.0 }, (sim_sc.efx * end_p + sim_sc.efy) - (inp.base_sc.efx * end_p + inp.base_sc.efy), sim_sc.cost - inp.base_sc.cost);
                            (exp_alpha, exp_pnl, exp_fee, exp_cost) = (exp_alpha + ia * wj, exp_pnl + pnl * wj, exp_fee + fee * wj, exp_cost + c_d * wj);
                            inv_pen += (rat - inp.eval_c.target_ratio).powi(2) * wj;
                            (losses[j], alosses[j], tlosses[j]) = (loss, aloss, tloss);
                            if j < 5 { pnls[k][j] = pnl; }
                            if need_bins_out {
                                sc_res[j] = [ia, pnl, loss, aloss, tloss, rat, fee, c_d];
                                if let Some(ref mut cio) = c_io { cio.out_scen[(k * s_cnt + j) * 8..(k * s_cnt + j + 1) * 8].copy_from_slice(&sc_res[j]); }
                            }
                        }
                        Err(rc) => { err = rc; break; }
                    }
                }
            }
            if c_phase == 0 { continue; }
            if err == 0 {
                let nw_sl = c_io.as_ref().map_or(&nw5[..], |c| &c.norm_w[..s_cnt]);
                let acvar = if s_cnt == 5 { cvar5([alosses[0], alosses[1], alosses[2], alosses[3], alosses[4]], [nw_sl[0], nw_sl[1], nw_sl[2], nw_sl[3], nw_sl[4]], inp.eval_c.beta).unwrap_or(0.0) }
                    else { cvar(&alosses[..s_cnt], Some(nw_sl), inp.eval_c.beta).unwrap_or(0.0) };
                let util = exp_alpha - inp.eval_c.lambda * acvar - inp.eval_c.kappa * inv_pen;
                (utilities[k], fees_exp[k], feas[k]) = (util, exp_fee, util.is_finite());
                if let Some(ref mut cio) = c_io {
                    let tail = cvar(&losses[..s_cnt], Some(nw_sl), inp.eval_c.beta).unwrap_or(0.0);
                    let tcvar = cvar(&tlosses[..s_cnt], Some(nw_sl), inp.eval_c.beta).unwrap_or(0.0);
                    cio.out_scores[k * 8..(k + 1) * 8].copy_from_slice(&[util, exp_pnl, exp_alpha, exp_fee, exp_cost, tail, acvar, tcvar]);
                    continue;
                }
                if let Some(ref mut of) = out.out_f64 {
                    let tail = cvar5([losses[0], losses[1], losses[2], losses[3], losses[4]], nw5, inp.eval_c.beta).unwrap_or(0.0);
                    let tcvar = cvar5([tlosses[0], tlosses[1], tlosses[2], tlosses[3], tlosses[4]], nw5, inp.eval_c.beta).unwrap_or(0.0);
                    let (cand_off, alloc_off) = (16 + k * 60, alloc_cursor);
                    of[cand_off + 12..cand_off + 20].copy_from_slice(&[util, exp_pnl, exp_alpha, exp_fee, exp_cost, tail, acvar, tcvar]);
                    for j in 0..5 { of[cand_off + 20 + j * 8..cand_off + 28 + j * 8].copy_from_slice(&sc_res[j]); }
                    if alloc_off + st0_nb * 4 > of.len() { out.truncated = true; return; }
                    for b in &sep.st0_bins[..st0_nb] { of[alloc_cursor..alloc_cursor + 4].copy_from_slice(&[b.id as f64, b.x, b.y, b.liq]); alloc_cursor += 4; }
                    if let Some(ref mut oi) = out.out_i32 { oi[16 + k * 5..16 + k * 5 + 5].copy_from_slice(&[pl.atype, 1, 0, st0_nb as i32, alloc_off as i32]); }
                }
            } else {
                if let Some(ref mut cio) = c_io { cio.out_err[k] = err; }
                if let Some(ref mut rm) = out.rej_map { rm[(err as usize) & 1023] += 1; }
                if let Some(ref mut oi) = out.out_i32 { oi[16 + k * 5..16 + k * 5 + 5].copy_from_slice(&[pl.atype, 0, err, 0, 0]); }
            }
            if feas[k] && k > 0 && utilities[k] > best_u_so_far { best_u_so_far = utilities[k]; }
        }
        if is_c_batch { return; }
        let base_ok = k_cnt > 0 && feas[0];
        for k in 1..k_cnt {
            if feas[k] && inp.plans[k].atype == 4 {
                let pnl_ok = (0..5).map(|j| (pnls[k][j] - pnls[0][j]) * smeta[j].weight).sum::<f64>() > EPS;
                if !(base_ok && pnl_ok && (utilities[k] - utilities[0] > inp.margin)) {
                    feas[k] = false;
                    if let Some(ref mut rm) = out.rej_map { rm[701] += 1; }
                    if let Some(ref mut oi) = out.out_i32 { (oi[16 + k * 5 + 1], oi[16 + k * 5 + 2]) = (0, 701); }
                }
            }
        }
        let (mut best_idx, mut best_u, mut best_nr, mut best_nr_u, mut rem_idx) = (-1i32, f64::NEG_INFINITY, -1i32, f64::NEG_INFINITY, -1i32);
        for k in 0..k_cnt {
            if !feas[k] { continue; }
            if inp.plans[k].atype == 2 && rem_idx < 0 { rem_idx = k as i32; }
            if k > 0 && utilities[k] > best_u { (best_u, best_idx) = (utilities[k], k as i32); }
            if inp.plans[k].atype != 4 && utilities[k] > best_nr_u { (best_nr_u, best_nr) = (utilities[k], k as i32); }
        }
        (out.best_non_repo, out.rem_idx) = (best_nr, rem_idx);
        if n_sbins == 0 && !base_ok { (out.sel_idx, out.reason_code) = (-1, 6); return; }
        if !base_ok && best_idx < 0 { (out.sel_idx, out.reason_code) = (-1, 7); return; }
        let mut sel_idx = if !base_ok || (best_idx >= 0 && best_u - utilities[0] > inp.margin) { best_idx } else { 0 };
        if sel_idx >= 0 && inp.plans[sel_idx as usize].atype == 4 && inp.rep_blocked { sel_idx = if base_ok { 0 } else { best_nr }; }
        let mut reason_code = if sel_idx == 0 { 1 } else { 0 };
        if inp.paper && n_sbins > 0 && sel_idx == 0 && ((inp.reg == REG_DOWNTREND && inp.prev_reg == REG_DOWNTREND) || (inp.fm & FLAG_TOXIC_BID) != 0) {
            let (tot_l, tot_by): (f64, f64) = inp.sbins[..n_sbins].iter().fold((0.0, 0.0), |(l, y), b| (l + b.liq, y + b.y));
            if tot_l > EPS && tot_by / tot_l > 0.15 && rem_idx >= 0 { (sel_idx, reason_code) = (rem_idx, 8); }
        }
        if sel_idx >= 0 {
            let sk = sel_idx as usize;
            out.best_fee = fees_exp[sk];
            let pl = &inp.plans[sk];
            if !need_bins_out && (pl.atype == 3 || pl.atype == 4) {
                let gw = |idx: u8, ask: bool| if idx < 15 { if ask { &wt.mode_wa[idx as usize][..] } else { &wt.mode_wb[idx as usize][..] } } else { &wt.hybrid_w[(idx as usize - 15).min(4)][..] };
                let (mut sc_b, mut nb_b) = (inp.base_sc, n_sbins);
                sep.b0_bins[..n_sbins].copy_from_slice(&inp.sbins[..n_sbins]);
                let _ = apply_cand_fast(
                    pl.atype, pl.reduce_frac, pl.acquire_sol, pl.width, pl.bid_frac, pl.ask_frac, pl.active,
                    gw(pl.wb_idx, false), gw(pl.wa_idx, true), Some(&sep.shape_c.ask_norm[norm_tbl(pl.wa_idx) as usize]),
                    &mut sc_b, &mut sep.b0_bins, &mut nb_b, inp.last_t, inp.ref_px, inp.mid0, inp.ref_valid,
                    inp.has_depth, inp.depth, inp.paper, &inp.ar, inp.pool, inp.eval_c, inp.pw, Some(&pre_r0_dep), cap_hint, None,
                );
                out.best_nb = nb_b.min(24);
                out.best_bins[..out.best_nb].copy_from_slice(&sep.b0_bins[..out.best_nb]);
            }
        }
        (out.sel_idx, out.reason_code) = (sel_idx, reason_code);
    });
}

pub fn decide_batch_native(
    cfg_raw: &[f64], st_raw: &[f64], bins_raw: &[f64], hist_raw: &[f64], pool_raw: &[f64],
    emp_raw: &[i32], out_f64: &mut [f64], out_i32: &mut [i32],
) -> i32 {
    if cfg_raw.len() < 38 || st_raw.len() < 58 || out_f64.len() < 5800 || out_i32.len() < 500 { return -1; }
    let c = EngineCfg::from_js_defaults_slice(cfg_raw);
    let (last_t, m_t, ref_valid, ref_px, ref_exp) = (st_raw[15], st_raw[19], st_raw[20] > 0.5, st_raw[21], st_raw[23]);
    if !(ref_valid && last_t >= m_t && last_t <= ref_exp && (last_t - m_t) <= c.max_ref_age) {
        out_i32[0..5].copy_from_slice(&[REG_UNKNOWN, 0, -1, 2, 0]);
        return 0;
    }
    type Scratch = (Option<PriceWin>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<i32>, Vec<f64>, Vec<u8>, [Vec<FastOp>; 5], [BinRow; MAX_BINS], [PlanCandidate; 96]);
    thread_local! {
        static TLS_SCRATCH: RefCell<Scratch> = RefCell::new((None, Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()], [BinRow::default(); MAX_BINS], [PlanCandidate::default(); 96]));
    }
    TLS_SCRATCH.with(|cell| {
        let (pw_cache, ht, hp, ht1, hp1, p_ids, p_ext, p_blk, fops, sbins, plans) = &mut *cell.borrow_mut();
        let n_sbins = (bins_raw.len() / 4).min(MAX_BINS);
        for i in 0..n_sbins { sbins[i] = BinRow { id: bins_raw[i * 4] as i32, x: bins_raw[i * 4 + 1], y: bins_raw[i * 4 + 2], liq: bins_raw[i * 4 + 3] }; }
        let sb_sl = &sbins[..n_sbins];
        (ht.clear(), hp.clear());
        let h_len = hist_raw.len() / 2;
        for i in 0..h_len { ht.push(hist_raw[i * 2]); hp.push(hist_raw[i * 2 + 1]); }
        let (paper, opt) = (st_raw[26] > 0.5, |v: f64| v.is_finite().then_some(v));
        let token_safe = if st_raw[28] > 0.5 { Some(true) } else if st_raw[28] >= -0.5 { Some(false) } else { None };
        let (bc, bn, bnet, ac, an, anet) = (st_raw[43] as i32, st_raw[44], st_raw[45], st_raw[46] as i32, st_raw[47], st_raw[48]);
        let (eff_bc, eff_bbps) = if bc > 0 { (bc, (bn > EPS).then(|| 10000.0 * bnet / bn)) } else { (st_raw[49] as i32, opt(st_raw[50])) };
        let (eff_ac, eff_abps) = if ac > 0 { (ac, (an > EPS).then(|| 10000.0 * anet / an)) } else { (st_raw[51] as i32, opt(st_raw[52])) };
        let prev_reg = st_raw[17] as i32;
        let (reg, fm, vol) = classify_core(ht, hp, &c, prev_reg, paper, token_safe, opt(st_raw[29]), opt(st_raw[30]), opt(st_raw[31]), opt(st_raw[27]), opt(st_raw[32]), eff_bc, eff_bbps, eff_ac, eff_abps, st_raw[53]);
        let (has_depth, depth) = (st_raw[27].is_finite() && st_raw[27] >= 0.0, if st_raw[27].is_finite() && st_raw[27] >= 0.0 { st_raw[27] } else { 0.0 });
        let mid0 = calc_bin_id(c.anchor, c.step_bps, ref_px).unwrap_or(0);
        if !pw_cache.as_ref().is_some_and(|p| p.anchor.to_bits() == c.anchor.to_bits() && p.step_bps.to_bits() == c.step_bps.to_bits() && p.mid == mid0) {
            *pw_cache = Some(PriceWin::new(c.anchor, c.step_bps, mid0));
        }
        let pw = pw_cache.as_ref().unwrap();
        let rr = calc_risk_pw(st_raw[0], st_raw[1], st_raw[2], st_raw[3], sb_sl, st_raw[11], st_raw[12], &c, pw, ref_px, ref_valid, has_depth, depth);
        (out_i32[0], out_i32[1], out_i32[5], out_i32[6]) = (reg, fm, rr.viol_mask, i32::from(rr.exit_ok));
        out_f64[..10].copy_from_slice(&[rr.bid, rr.post_x, rr.post_y, rr.worst_ratio, rr.stress_loss, rr.stressed_val, rr.tot_x, rr.tot_y, rr.headroom, depth]);
        if (reg == REG_UNKNOWN || reg == REG_DEAD) && rr.viol_mask == 0 && (fm & FLAG_HOLDER_CONC) == 0 {
            out_i32[2..5].copy_from_slice(&[-1, if reg == REG_UNKNOWN { 3 } else { 4 }, 0]);
            return 0;
        }
        if !((reg == REG_HEALTHY || reg == REG_UPTREND || reg == REG_DOWNTREND) && (fm & FLAG_HOLDER_CONC) == 0) {
            out_i32[2..5].copy_from_slice(&[-1, 5, 0]);
            return 0;
        }
        let step_scale = if paper && c.step_bps <= 50.0 { (c.step_bps / 100.0).clamp(0.12, 1.0) } else { 1.0 };
        let healthy_open = paper && n_sbins == 0 && reg == REG_HEALTHY && (fm & (FLAG_TOXIC_BID | FLAG_TOXIC_ASK)) == 0;
        let eff_hor = if paper && c.step_bps <= 50.0 && (c.f_hor - 480.0).abs() < 1e-6 {
            js_round(480.0 * (100.0 / c.step_bps.max(10.0)).powf(1.65).min(15.0)) as f64
        } else { c.f_hor };
        let mut eval_c = c;
        if paper && c.step_bps <= 50.0 { eval_c.f_hor = eff_hor; if healthy_open { eval_c.lambda = c.lambda * step_scale; } }
        out_i32[8] = eff_hor as i32;
        let missing_meta = paper && (!st_raw[29].is_finite() || !st_raw[30].is_finite() || !st_raw[32].is_finite() || token_safe.is_none() || h_len < (c.min_obs as usize));
        let unc_mult = (match st_raw[24] as i32 { 0 => 1.5, 1 => 1.25, _ => 1.0 } + if missing_meta { 0.35f64 } else { 0.0 } + if st_raw[25] > 0.5 { 0.5 } else { 0.0 }).min(2.0);
        let margin = (c.min_imp + c.unc_sol * unc_mult) * if healthy_open { step_scale.max(0.25) } else { step_scale.max(0.60) };
        out_f64[15] = margin;
        let (bal_x, bal_y) = (st_raw[0] + st_raw[2] + sb_sl.iter().map(|b| b.x).sum::<f64>(), st_raw[1] + st_raw[3] + sb_sl.iter().map(|b| b.y).sum::<f64>());
        let k_cnt = build_candidates_for_mode(st_raw[18] as i32, n_sbins > 0, st_raw[16] > 0.5, bal_x, st_raw[1], c.min_sol_res, st_raw[56] > 0.5, reg, fm, plans);
        if out_f64.len() < 16 + k_cnt * 60 + k_cnt * 17 * 4 { return -2; }
        out_i32[4] = k_cnt as i32;

        let (pool_base, n_pool) = (mid0 - 32, pool_raw.len() / 3);
        let (mut pool_ext_s, mut pool_blk_s, mut all_in_win) = ([if st_raw[55] > 0.5 { 80.0 } else { 0.0 }; 65], [0u8; 65], st_raw[55] <= 0.5);
        for i in 0..n_pool {
            let off = (pool_raw[i * 3] as i64) - (pool_base as i64);
            if (0..65).contains(&off) { (pool_ext_s[off as usize], pool_blk_s[off as usize]) = (pool_raw[i * 3 + 1], u8::from(pool_raw[i * 3 + 2] > 0.5)); }
            else { all_in_win = false; }
        }
        (p_ids.clear(), p_ext.clear(), p_blk.clear());
        let pool_view = if all_in_win && n_pool > 0 { PoolView::Slice { base_id: pool_base, ext: &pool_ext_s, blocked: Some(&pool_blk_s) } }
            else if n_pool == 0 && st_raw[55] <= 0.5 { PoolView::None }
            else {
                for i in 0..n_pool { p_ids.push(pool_raw[i * 3] as i32); p_ext.push(pool_raw[i * 3 + 1]); p_blk.push(u8::from(pool_raw[i * 3 + 2] > 0.5)); }
                PoolView::SortedPairs { ids: p_ids, ext: p_ext, blocked: p_blk, demo_fallback: if st_raw[55] > 0.5 { 80.0 } else { 0.0 } }
            };
        let mut smeta = [ScenMeta::default(); 5];
        gen_fops(&eval_c, pw, mid0, opt(st_raw[32]), opt(st_raw[33]), reg, vol, (paper && st_raw[54] > 0.5 && !emp_raw.is_empty()).then_some(emp_raw), &pool_view, paper, fops, &mut smeta);
        for j in 0..5 { out_f64[10 + j] = smeta[j].weight; }
        out_i32[7] = 5;

        let (mut s1_adm, mut s1_tb, mut s1_ta) = ([true; 5], [false; 5], [false; 5]);
        if eval_c.delay > 0.0 {
            let (t1, min_keep) = (last_t + eval_c.f_hor / (eval_c.f_steps.max(2) as f64), eval_c.lb.max(64) as usize);
            (ht1.clear(), hp1.clear());
            for i in 0..h_len { if t1 - ht[i] <= 1800.0 { ht1.push(ht[i]); hp1.push(hp[i]); } }
            if ht1.len() < min_keep && h_len > ht1.len() {
                (ht1.clear(), hp1.clear());
                let k0 = h_len.saturating_sub(min_keep);
                ht1.extend_from_slice(&ht[k0..]);
                hp1.extend_from_slice(&hp[k0..]);
            }
            let (mut s1_c, mut s1_n) = ([(i32::MAX, true, false, false); 5], 0usize);
            for j in 0..5 {
                if let Some(hit) = s1_c[..s1_n].iter().find(|x| x.0 == smeta[j].off1) { (s1_adm[j], s1_tb[j], s1_ta[j]) = (hit.1, hit.2, hit.3); continue; }
                (ht1.push(t1), hp1.push(smeta[j].px1));
                let (r1, f1, _) = classify_core(ht1, hp1, &eval_c, prev_reg, paper, token_safe, opt(st_raw[29]), opt(st_raw[30]), opt(st_raw[31]), opt(st_raw[27]), opt(st_raw[32]), eff_bc, eff_bbps, eff_ac, eff_abps, st_raw[53]);
                (ht1.pop(), hp1.pop());
                let (adm, tb, ta) = ((r1 == REG_HEALTHY || r1 == REG_UPTREND || r1 == REG_DOWNTREND) && (f1 & FLAG_HOLDER_CONC) == 0, (f1 & FLAG_TOXIC_BID) != 0, (f1 & FLAG_TOXIC_ASK) != 0);
                (s1_adm[j], s1_tb[j], s1_ta[j], s1_c[s1_n], s1_n) = (adm, tb, ta, (smeta[j].off1, adm, tb, ta), s1_n + 1);
            }
        }
        let eff_cd = if paper && c.step_bps <= 30.0 && (c.cooldown - 120.0).abs() < 1e-9 { c.cooldown.max(300.0) } else { c.cooldown };
        let rep_blocked = n_sbins > 0 && (m_t - st_raw[10] < eff_cd || (st_raw[9] as i32) >= c.max_reb || st_raw[7] + st_raw[8] >= c.max_turn);
        let ar = ActiveRaw {
            has_abr: st_raw[34].is_finite(), abr: if st_raw[34].is_finite() { st_raw[34] } else { 0.0 },
            act_allowed: st_raw[35] > 0.5, has_araw: st_raw[36] > 0.5,
            xr: unpack_u64_pair(st_raw[37], st_raw[38]), yr: unpack_u64_pair(st_raw[39], st_raw[40]),
            dx: st_raw[41] as usize, dy: st_raw[42] as usize,
        };
        let eval_inp = EvalInput {
            c: &c, eval_c: &eval_c, pw, mid0, base_sc: EvalScalars::from_raw13(&st_raw[..13]),
            sbins: sb_sl, base_x: st_raw[13], base_y: st_raw[14], bal_x, bal_y, base_nav: bal_x * ref_px + bal_y,
            last_t, m_t, ref_px, ref_valid, ref_exp, has_depth, depth, paper, reg, fm, prev_reg, margin, eff_cd,
            rep_blocked, ar, pool: &pool_view, s1_adm, s1_tb, s1_ta, plans: &plans[..k_cnt],
        };
        let mut eval_out = EvalOutput { out_f64: Some(out_f64), out_i32: Some(out_i32), ..EvalOutput::default_none() };
        eval_candidates_core(&eval_inp, fops, &smeta, None, None, &mut eval_out);
        let (trunc, sel_idx, rsn_code, best_nr, rem_idx) = (eval_out.truncated, eval_out.sel_idx, eval_out.reason_code, eval_out.best_non_repo, eval_out.rem_idx);
        drop(eval_out);
        if trunc { return -2; }
        (out_i32[2], out_i32[3], out_i32[9], out_i32[10]) = (sel_idx, rsn_code, best_nr, rem_idx);
        k_cnt as i32
    })
}
