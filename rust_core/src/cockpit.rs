#![forbid(unsafe_code)]

use std::cell::RefCell;
use crate::math::{
    fast_price, fee_rate_u128, js_round, mul_div_ceil_u128, mul_div_u128, q_price, read_u128_triple,
    scaled_float_u64, shape_weights, u128_to_human, unpack_u64_pair, write_u128_triple, write_u64_pair,
    FEE_SCALE, POW10_F64, Q64, Q64_F, U128_HALF,
};

pub const BIN_ARRAY_LEN: usize = 10136;
pub const BIN_OFFSET: usize = 56;
pub const BIN_SIZE: usize = 144;
pub const BINS_PER_ARRAY: usize = 70;
pub const BIN_ARRAY_DISC: [u8; 8] = [92, 142, 92, 220, 5, 148, 70, 181];
pub const MKT_BIN_STRIDE: usize = 20;
pub const POS_BIN_STRIDE: usize = 24;
pub const LP_OUT_STRIDE: usize = 26;

#[inline(always)]
fn r_u64(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().unwrap())
}
#[inline] fn fail(out: &mut [f64], code: i32) -> i32 { out[1] = (-code) as f64; code }
#[inline] fn write_triples(dst: &mut [f64], vals: &[u128]) {
    for (i, &v) in vals.iter().enumerate() { write_u128_triple(&mut dst[i * 3..], v); }
}
#[inline(always)]
fn write_u128_halves(dst: &mut [f64], lo: u64, hi: u64) {
    dst[0] = (lo & ((1u64 << 48) - 1)) as f64;
    dst[1] = ((lo >> 48) | ((hi & 0xFFFF_FFFF) << 16)) as f64;
    dst[2] = (hi >> 32) as f64;
}

#[inline]
pub fn bin_array_scale(dx: usize, dy: usize) -> Option<(f64, f64, f64)> {
    (dx <= 18 && dy <= 18).then(|| (10f64.powi(dx as i32 - dy as i32) / Q64_F, 1.0 / POW10_F64[dx], 1.0 / POW10_F64[dy]))
}

pub fn decode_bin_array_scaled(
    buf: &[u8], exp_disc: Option<&[u8; 8]>, exp_lb: Option<&[u8; 32]>, exp_idx: Option<i64>,
    sp: Option<(f64, f64, f64)>, out_bins: Option<&mut [f64]>,
) -> Result<(i64, u8), i32> {
    if buf.len() != BIN_ARRAY_LEN { return Err(-1); }
    if &buf[0..8] != exp_disc.unwrap_or(&BIN_ARRAY_DISC) { return Err(-2); }
    let ver = buf[16];
    if ver != 2 && ver != 3 { return Err(-3); }
    if exp_lb.is_some_and(|lb| &buf[24..56] != lb) { return Err(-4); }
    let index = i64::from_le_bytes(buf[8..16].try_into().unwrap());
    if exp_idx.is_some_and(|ei| index != ei) { return Err(-5); }
    if let Some(out) = out_bins {
        if out.len() < BINS_PER_ARRAY * MKT_BIN_STRIDE { return Err(-7); }
        let base_bid = index.saturating_mul(70);
        let bins_raw = &buf[BIN_OFFSET..BIN_OFFSET + BINS_PER_ARRAY * BIN_SIZE];
        for (j, (src, dst)) in bins_raw.chunks_exact(BIN_SIZE).zip(out.chunks_exact_mut(MKT_BIN_STRIDE)).enumerate() {
            let (ax, ay) = (r_u64(src, 0), r_u64(src, 8));
            let (pq_lo, pq_hi) = (r_u64(src, 16), r_u64(src, 24));
            let (sup_lo, sup_hi) = (r_u64(src, 32), r_u64(src, 40));
            let (fgx_lo, fgx_hi) = (r_u64(src, 80), r_u64(src, 88));
            let (fgy_lo, fgy_hi) = (r_u64(src, 96), r_u64(src, 104));
            let (px_h, x_h, y_h) = match sp {
                Some((s, ix, iy)) => {
                    let pf = if pq_hi == 0 { pq_lo as f64 } else { (pq_hi as f64) * Q64_F + (pq_lo as f64) };
                    (pf * s, (ax as f64) * ix, (ay as f64) * iy)
                }
                None => (0.0, 0.0, 0.0),
            };
            dst[0] = base_bid.saturating_add(j as i64) as i32 as f64;
            (dst[1], dst[2], dst[3]) = (px_h, x_h, y_h);
            (dst[4], dst[5], dst[6], dst[7]) = ((ax as u32) as f64, ((ax >> 32) as u32) as f64, (ay as u32) as f64, ((ay >> 32) as u32) as f64);
            write_u128_halves(&mut dst[8..11], pq_lo, pq_hi);
            write_u128_halves(&mut dst[11..14], sup_lo, sup_hi);
            write_u128_halves(&mut dst[14..17], fgx_lo, fgx_hi);
            write_u128_halves(&mut dst[17..20], fgy_lo, fgy_hi);
        }
    }
    Ok((index, ver))
}

pub fn decode_bin_array(
    buf: &[u8], exp_disc: Option<&[u8; 8]>, exp_lb: Option<&[u8; 32]>, exp_idx: Option<i64>,
    dx: usize, dy: usize, out_bins: Option<&mut [f64]>,
) -> Result<(i64, u8), i32> {
    decode_bin_array_scaled(buf, exp_disc, exp_lb, exp_idx, bin_array_scale(dx, dy), out_bins)
}

#[allow(clippy::too_many_arguments)]
pub fn compute_effective_volatility_state(
    raw_va: u64, raw_vr: u64, raw_ir: i32, filt_p: i64, dec_p: i64, red_f: u64, max_va: u64,
    last_ts: i64, aid: i32, now_sec: i64,
) -> (u64, u64, i32) {
    let cm = |v: u64| if max_va > 0 { v.min(max_va) } else { v };
    let el = (now_sec - last_ts).max(0);
    if last_ts <= 0 || el < filt_p.max(0) { (cm(raw_va), cm(raw_vr), raw_ir) }
    else if dec_p > 0 && el < dec_p { let vr = cm(((raw_va as u128 * red_f as u128) / 10000) as u64); (vr, vr, aid) }
    else { (0, 0, aid) }
}

#[inline] pub fn calc_transfer_fee_ceil(amount: u64, bps: u64, max_fee: u64) -> u64 {
    if bps == 0 || amount == 0 { return 0; }
    let raw = (((amount as u128) * (bps as u128) + 9999) / 10000).min(u64::MAX as u128) as u64;
    if max_fee > 0 { raw.min(max_fee) } else { raw }
}

#[derive(Clone, Copy)]
struct MktBin { id: i32, px: f64, xh: f64, yh: f64, ax: u64, ay: u64, pq64: u128, sup: u128, raw_off: usize }

fn with_mkt_bins<R>(raw: &[f64], f: impl FnOnce(&[MktBin]) -> R) -> R {
    thread_local! { static TLS_BINS: RefCell<Vec<MktBin>> = const { RefCell::new(Vec::new()) }; }
    TLS_BINS.with(|cell| {
        let out = &mut *cell.borrow_mut();
        out.clear();
        let (mut sorted, mut prev_id) = (true, i32::MIN);
        for (idx, s) in raw.chunks_exact(MKT_BIN_STRIDE).enumerate() {
            let id = s[0] as i32;
            if id < prev_id { sorted = false; }
            prev_id = id;
            out.push(MktBin {
                id, px: s[1], xh: s[2], yh: s[3], ax: unpack_u64_pair(s[4], s[5]), ay: unpack_u64_pair(s[6], s[7]),
                pq64: read_u128_triple(&s[8..11]), sup: read_u128_triple(&s[11..14]), raw_off: idx * MKT_BIN_STRIDE,
            });
        }
        if !sorted { out.sort_unstable_by_key(|b| b.id); }
        f(out)
    })
}

fn quote_spot_swap_inner(bins: &[MktBin], p: &[f64], out_sw: &mut [f64], out_sum: &mut [f64]) -> i32 {
    out_sum.fill(0.0);
    if p.len() < 23 { return fail(out_sum, -1); }
    let (buy, amt_in, slip_bps, aid, spot_px) = (p[0] < 0.5, p[1], p[2], p[3] as i32, p[4]);
    if !spot_px.is_finite() || spot_px <= 0.0 { return fail(out_sum, -5); }
    let (bin_step, dx, dy) = ((p[5] as i64).clamp(1, 65535) as u64, p[6] as usize, p[7] as usize);
    if dx > 18 || dy > 18 { return fail(out_sum, -1); }
    let (in_dec, out_dec) = if buy { (dy, dx) } else { (dx, dy) };
    let Ok(raw_in) = scaled_float_u64(amt_in, in_dec, false) else { return fail(out_sum, -1); };
    if raw_in == 0 { return fail(out_sum, -1); }
    let (bfac, pow, vc) = ((p[8].max(0.0) as u64).min(65535), (p[9].max(0.0) as u32).min(18), (p[10].max(0.0) as u64).min(u32::MAX as u64));
    let (base_va, vol_ref, idx_ref, max_va) = (p[11].max(0.0).round() as u64, p[12].max(0.0).round() as u64, p[13] as i32, p[14].max(0.0).round() as u64);
    let y_out_fee = !buy && (p[15] as i32) == 1;
    let (tx_bx, max_fx) = ((p[16].round() as i64).clamp(0, 5000) as u64, unpack_u64_pair(p[17], p[18]));
    let (tx_by, max_fy) = ((p[19].round() as i64).clamp(0, 5000) as u64, unpack_u64_pair(p[20], p[21]));
    let (in_bps, in_max, out_bps, out_max) = if buy { (tx_by, max_fy, tx_bx, max_fx) } else { (tx_bx, max_fx, tx_by, max_fy) };
    let pool_tgt = raw_in.saturating_sub(calc_transfer_fee_ceil(raw_in, in_bps, in_max));
    if pool_tgt == 0 { return fail(out_sum, -2); }

    let (mut rem, mut tot_in, mut tot_out, mut tot_fin, mut tot_fout_y) = (pool_tgt as u128, 0u128, 0u128, 0u128, 0u128);
    let (mut last_fbps, mut prev_va, mut cached_r, mut swept_n, mut end_bid) = (p[22], u64::MAX, 0u128, 0usize, aid);
    let (mut idx, stop, dir): (isize, isize, isize) = if buy {
        (bins.partition_point(|b| b.id < aid) as isize, bins.len() as isize, 1)
    } else {
        (bins.partition_point(|b| b.id <= aid) as isize - 1, -1, -1)
    };
    while idx != stop && rem > 0 {
        let b = &bins[idx as usize];
        idx += dir;
        let cap_raw = if buy { b.ax } else { b.ay } as u128;
        if cap_raw == 0 || b.pq64 == 0 { continue; }
        let sva = if b.id == aid { base_va } else {
            let r = vol_ref.saturating_add((idx_ref as i64 - b.id as i64).unsigned_abs().saturating_mul(10000));
            if max_va > 0 { r.min(max_va) } else { r }
        }.min(u32::MAX as u64);
        let rate = if sva == prev_va { cached_r } else {
            let (_, _, r) = fee_rate_u128(bin_step, bfac, pow, vc, sva).unwrap_or((0, 0, 0));
            (prev_va, cached_r) = (sva, r);
            r
        };
        last_fbps = (rate as f64) / 1e5;
        let (iu, out_net, fee_h, fill_num) = if y_out_fee {
            let (mut og, mut iu) = (mul_div_u128(rem, b.pq64, Q64).unwrap_or(0), rem);
            if og >= cap_raw {
                (og, iu) = (cap_raw, mul_div_ceil_u128(cap_raw, Q64, b.pq64).unwrap_or(u128::MAX));
                if iu > rem { (iu, og) = (rem, mul_div_u128(rem, b.pq64, Q64).unwrap_or(0)); }
            }
            if og == 0 || iu == 0 { break; }
            let fy = mul_div_ceil_u128(og, rate, FEE_SCALE).unwrap_or(og);
            let no = og.saturating_sub(fy);
            if no == 0 { break; }
            tot_fout_y += fy;
            (iu, no, u128_to_human(fy, out_dec), og)
        } else {
            let (mut g, mut f) = (rem, mul_div_ceil_u128(rem, rate, FEE_SCALE).unwrap_or(rem));
            let (mut n, (ma, mb)) = (g.saturating_sub(f), if !buy { (b.pq64, Q64) } else { (Q64, b.pq64) });
            let mut o = mul_div_u128(n, ma, mb).unwrap_or(0);
            if o >= cap_raw {
                (o, n) = (cap_raw, mul_div_ceil_u128(cap_raw, mb, ma).unwrap_or(u128::MAX));
                g = mul_div_ceil_u128(n, FEE_SCALE, FEE_SCALE - rate).unwrap_or(u128::MAX);
                if g > rem || g > u64::MAX as u128 {
                    (g, f) = (rem, mul_div_ceil_u128(rem, rate, FEE_SCALE).unwrap_or(rem));
                    n = g.saturating_sub(f);
                    o = mul_div_u128(n, ma, mb).unwrap_or(0);
                } else { f = g.saturating_sub(n); }
            }
            if o == 0 || g == 0 { break; }
            tot_fin += f;
            (g, o, u128_to_human(f, in_dec), o)
        };
        (tot_in, tot_out, rem, end_bid) = (tot_in + iu, tot_out + out_net, rem - iu, b.id);
        if (swept_n + 1) * 6 <= out_sw.len() {
            out_sw[swept_n * 6..(swept_n + 1) * 6].copy_from_slice(&[
                b.id as f64, b.px, u128_to_human(iu, in_dec), u128_to_human(out_net, out_dec),
                fee_h, ((fill_num as f64) / (cap_raw as f64).max(1.0)).min(1.0),
            ]);
        }
        swept_n += 1;
    }
    if tot_out == 0 || tot_in == 0 { return fail(out_sum, -3); }
    let (mut w_in, mut net_out) = (tot_in.min(u64::MAX as u128) as u64, tot_out.min(u64::MAX as u128) as u64);
    let (mut in_tx_f, mut out_tx_f) = (0u64, 0u64);
    if in_bps > 0 {
        let d = (10000 - in_bps) as u128;
        w_in = if rem == 0 {
            raw_in
        } else {
            let g = (tot_in * 10000 + d - 1) / d;
            let capped = if in_max > 0 { g.min(tot_in.saturating_add(in_max as u128)) } else { g };
            capped.min(raw_in as u128) as u64
        };
        in_tx_f = w_in.saturating_sub(tot_in as u64);
    }
    if out_bps > 0 {
        out_tx_f = calc_transfer_fee_ceil(net_out, out_bps, out_max);
        net_out = net_out.saturating_sub(out_tx_f);
        if net_out == 0 { return fail(out_sum, -4); }
    }
    let ((tx_fx, tx_fy), (in_h, out_h)) = (if buy { (out_tx_f, in_tx_f) } else { (in_tx_f, out_tx_f) }, (u128_to_human(w_in as u128, in_dec), u128_to_human(net_out as u128, out_dec)));
    let (gross_h, fin_h, fout_h) = (u128_to_human(tot_out, out_dec), u128_to_human(tot_fin, in_dec), u128_to_human(tot_fout_y, out_dec));
    let (tx_fx_h, tx_fy_h) = (u128_to_human(tx_fx as u128, dx), u128_to_human(tx_fy as u128, dy));
    let fee_q = (if buy { fin_h } else { fin_h * spot_px }) + fout_h + tx_fx_h * spot_px + tx_fy_h;
    let exec = if buy { in_h / out_h.max(1e-18) } else { out_h / in_h.max(1e-18) };
    let net_in_h = (u128_to_human(tot_in, in_dec) - fin_h).max(1e-12);
    let pure = if buy { net_in_h / gross_h.max(1e-12) } else { (gross_h + fout_h).max(1e-12) / net_in_h };
    let (imp_r, cost_r) = if buy { ((pure - spot_px) / spot_px, (exec - spot_px) / spot_px) } else { ((spot_px - pure) / spot_px, (spot_px - exec) / spot_px) };
    let min_out = ((net_out as u128) * ((10000 - (slip_bps.round() as i64).clamp(1, 5000) as u64) as u128) / 10000) as u64;
    let unfilled = raw_in.saturating_sub(w_in);
    out_sum[..15].copy_from_slice(&[
        1.0, 0.0, f64::from(u8::from(unfilled > 0)), in_h, u128_to_human(unfilled as u128, in_dec),
        out_h, u128_to_human(min_out as u128, out_dec), exec, (imp_r * 10000.0).max(0.0), (cost_r * 10000.0).max(0.0),
        fin_h + if buy { tx_fy_h } else { tx_fx_h }, fee_q, last_fbps, swept_n as f64, end_bid as f64,
    ]);
    write_u64_pair(&mut out_sum[15..17], w_in);
    write_u64_pair(&mut out_sum[17..19], net_out);
    write_u64_pair(&mut out_sum[19..21], min_out);
    swept_n as i32
}

pub fn quote_spot_swap(mkt_raw: &[f64], params: &[f64], out_sw: &mut [f64], out_sum: &mut [f64]) -> i32 {
    with_mkt_bins(mkt_raw, |bins| quote_spot_swap_inner(bins, params, out_sw, out_sum))
}

fn redist_ex(ord: &[usize], caps: &[f64; 70], pxs: &[f64; 70], is_x: bool, ex: &mut f64, xa: &mut [f64; 70], ya: &mut [f64; 70]) {
    let hr = |k: usize, xa: &[f64; 70], ya: &[f64; 70]| {
        let h = if caps[k].is_finite() && caps[k] > 0.0 { (caps[k] - (ya[k] + xa[k] * pxs[k])).max(0.0) } else { 0.0 };
        if !is_x { h } else if pxs[k] > 0.0 { h / pxs[k] } else { 0.0 }
    };
    for _ in 0..4 {
        let cap_sum: f64 = if *ex > 1e-9 { ord.iter().map(|&k| hr(k, xa, ya)).sum() } else { 0.0 };
        if !(cap_sum > if is_x { 1e-12 } else { 1e-9 }) { break; }
        let mut used = 0.0;
        for &k in ord {
            let h = hr(k, xa, ya);
            if h <= if is_x { 0.0 } else { 1e-9 } || (is_x && h * pxs[k] <= 1e-9) { continue; }
            let add = h.min(*ex * (h / cap_sum));
            if add > 1e-12 { if is_x { xa[k] += add; } else { ya[k] += add; } used += add; }
        }
        if used <= 1e-12 { break; }
        *ex = (*ex - used).max(0.0);
    }
}

pub fn quote_lp_deposit(mkt_raw: &[f64], p: &[f64], out_bins: &mut [f64], out_sum: &mut [f64]) -> i32 {
    out_sum.fill(0.0);
    if p.len() < 28 { return fail(out_sum, -1); }
    let (lo, hi, sol_amt, tok_amt) = (p[0] as i32, p[1] as i32, p[23], p[24]);
    if hi < lo || hi - lo > 69 { return fail(out_sum, -1); }
    if !(sol_amt.is_finite() && sol_amt >= 0.0 && tok_amt.is_finite() && tok_amt >= 0.0 && (sol_amt > 0.0 || tok_amt > 0.0)) {
        return fail(out_sum, -2);
    }
    let ((shape_c, aid, apx), (step, dx, dy)) = (((p[2] as u8).min(3), p[3] as i32, p[4]), ((p[5] as i64).clamp(1, 65535) as u64, p[6] as usize, p[7] as usize));
    if dx > 18 || dy > 18 || !apx.is_finite() || apx <= 0.0 { return fail(out_sum, -1); }
    let (auto_bal, slip_bps, max_sh_pct, width) = (p[25] > 0.5, p[26], p[27], (hi - lo + 1) as usize);
    let (tx_bx, max_fx) = ((p[16].round() as i64).clamp(0, 5000) as u64, unpack_u64_pair(p[17], p[18]));
    let (tx_by, max_fy) = ((p[19].round() as i64).clamp(0, 5000) as u64, unpack_u64_pair(p[20], p[21]));
    let cap_r = (max_sh_pct.is_finite() && max_sh_pct > 0.0 && max_sh_pct < 100.0).then(|| {
        let f = (max_sh_pct * 0.98 / 100.0).min(0.95);
        f / (1.0 - f)
    });
    with_mkt_bins(mkt_raw, |bins| {
        let (has_act, sc_pow, act_i) = (lo <= aid && aid <= hi, 10f64.powi(dx as i32 - dy as i32), if lo <= aid && aid <= hi { (aid - lo) as usize } else { 0 });
        let (mut entries, mut pxs, mut caps) = ([None::<usize>; 70], [0.0f64; 70], [f64::INFINITY; 70]);
        let (mut sb, mut sa, mut n_sb, mut n_sa, mut cur) = ([0usize; 70], [0usize; 70], 0usize, 0usize, bins.partition_point(|b| b.id < lo));
        for k in 0..width {
            let id = lo + (k as i32);
            while cur < bins.len() && bins[cur].id < id { cur += 1; }
            let fi = (cur < bins.len() && bins[cur].id == id).then_some(cur);
            pxs[k] = fi.map_or_else(|| fast_price(sc_pow, step as f64, &[], id), |i| bins[i].px);
            if let Some(cr) = cap_r {
                caps[k] = fi.map_or(0.0, |i| if bins[i].sup > 0 { ((bins[i].yh + bins[i].xh * bins[i].px) * cr).max(0.0) } else { 0.0 });
            }
            entries[k] = fi;
            if id < aid { (sb[n_sb], n_sb) = (k, n_sb + 1); } else if id > aid { (sa[n_sa], n_sa) = (k, n_sa + 1); }
        }
        let (ay_ext, ax_ext) = if has_act { entries[act_i].map_or((0.0, 0.0), |i| (bins[i].yh, bins[i].xh * bins[i].px)) } else { (0.0, 0.0) };
        let (act_yf, act_cap) = (if ay_ext + ax_ext > 1e-12 { (ay_ext / (ay_ext + ax_ext)).clamp(0.0, 1.0) } else { 0.5 }, if has_act { caps[act_i] } else { 0.0 });
        let (mut by, mut bx, mut sw_sum, mut has_sw, mut sw_side) = (sol_amt, tok_amt, [0.0f64; 24], false, 0.0);
        if auto_bal {
            let tot_not = by + bx * apx;
            if tot_not <= 0.0 { return fail(out_sum, -4); }
            let (bl, al) = ((n_sb as f64) + if has_act { act_yf } else { 0.0 }, (n_sa as f64) + if has_act { 1.0 - act_yf } else { 0.0 });
            let tgt_a = if al <= 0.0 { 0.0 } else if bl <= 0.0 { 1.0 } else { al / (bl + al) };
            let (acap, bcap) = if cap_r.is_some() {
                let ac = if has_act { act_cap * (1.0 - act_yf) } else { 0.0 } + sa[..n_sa].iter().map(|&i| caps[i]).sum::<f64>();
                let bc = if has_act { act_cap * act_yf } else { 0.0 } + sb[..n_sb].iter().map(|&i| caps[i]).sum::<f64>();
                if ac <= 1e-9 && bc <= 1e-9 { return fail(out_sum, -3); }
                (ac, bc)
            } else { (f64::INFINITY, f64::INFINITY) };
            let dv = (if cap_r.is_some() { tot_not.min(bcap + acap) } else { tot_not } * tgt_a).min(acap) - bx * apx;
            if (dv > 0.015 && by > 0.01 && al > 0.0) || (dv < -0.015 && bx > 0.0) {
                let (mut sw_p, buy_sw) = ([0.0f64; 23], dv > 0.015);
                sw_p.copy_from_slice(&p[..23]);
                sw_p[2] = slip_bps;
                (sw_p[0], sw_p[1]) = if buy_sw { (0.0, (by * 0.96).min(dv)) } else { (1.0, bx.min((-dv) / apx)) };
                if quote_spot_swap_inner(bins, &sw_p, &mut [], &mut sw_sum) > 0 && sw_sum[0] > 0.5 && sw_sum[5] > 0.0 {
                    (has_sw, sw_side) = (true, sw_p[0]);
                    if buy_sw { (by, bx) = ((by - sw_sum[3]).max(0.0), bx + sw_sum[5]); } else { (bx, by) = ((bx - sw_sum[3]).max(0.0), by + sw_sum[5]); }
                }
            }
        }
        if tx_bx > 0 && bx > 0.0 {
            let fee_x = bx * (tx_bx as f64) / 10000.0;
            let capped_x = if max_fx > 0 { fee_x.min(u128_to_human(max_fx as u128, dx)) } else { fee_x };
            bx = (bx - capped_x).max(0.0);
        }
        if tx_by > 0 && by > 0.0 {
            let fee_y = by * (tx_by as f64) / 10000.0;
            let capped_y = if max_fy > 0 { fee_y.min(u128_to_human(max_fy as u128, dy)) } else { fee_y };
            by = (by - capped_y).max(0.0);
        }
        let (mut bo, mut ao, mut n_bo, mut n_ao) = ([0usize; 70], [0usize; 70], 0usize, 0usize);
        if has_act { (bo[0], ao[0], n_bo, n_ao) = (act_i, act_i, 1, 1); }
        for &k in sb[..n_sb].iter().rev() { (bo[n_bo], n_bo) = (k, n_bo + 1); }
        for &k in &sa[..n_sa] { (ao[n_ao], n_ao) = (k, n_ao + 1); }
        let (mut bw, mut aw) = ([0.0f64; 70], [0.0f64; 70]);
        if n_bo > 0 { let _ = shape_weights(n_bo, shape_c, 0.5, 0.0, &mut bw[..n_bo]); }
        if n_ao > 0 { let _ = shape_weights(n_ao, shape_c, 0.5, 0.0, &mut aw[..n_ao]); }
        for (idxs, ws) in [(&bo[..n_bo], &mut bw[..n_bo]), (&ao[..n_ao], &mut aw[..n_ao])] {
            if cap_r.is_some() && !idxs.is_empty() {
                let mut sm = 0.0;
                for (i, &k) in idxs.iter().enumerate() { if caps[k] <= 1e-12 { ws[i] = 0.0; } else { sm += ws[i]; } }
                if sm > 1e-12 { for v in ws.iter_mut() { *v /= sm; } }
            }
        }
        let (mut xa, mut ya, mut un_x, mut un_y) = ([0.0f64; 70], [0.0f64; 70], 0.0, 0.0);
        for i in 0..n_bo { ya[bo[i]] += by * bw[i]; }
        for i in 0..n_ao { xa[ao[i]] += bx * aw[i]; }
        if has_act && by > 0.0 && bx > 0.0 && act_yf > 0.0 && act_yf < 1.0 && pxs[act_i] > 0.0 && ya[act_i] + xa[act_i] * pxs[act_i] > 1e-12 {
            let (cpx, cav) = (pxs[act_i], ya[act_i] + xa[act_i] * pxs[act_i]);
            let km = cav.min(by / act_yf).min((bx * cpx) / (1.0 - act_yf)).min(if cap_r.is_some() { act_cap } else { f64::INFINITY });
            let (ty, tx) = (km * act_yf, (km * (1.0 - act_yf)) / cpx);
            let (dys, dxs) = (ya[act_i] - ty, xa[act_i] - tx);
            (ya[act_i], xa[act_i]) = (ty, tx);
            for (idxs, dl, alloc, un) in [(&sb[..n_sb], dys, &mut ya, &mut un_y), (&sa[..n_sa], dxs, &mut xa, &mut un_x)] {
                if dl.abs() > 1e-12 {
                    let cnt = idxs.iter().filter(|&&k| cap_r.is_none() || caps[k] > 1e-12).count();
                    if cnt > 0 {
                        if dl < 0.0 {
                            let cur_sum: f64 = idxs.iter().filter(|&&k| cap_r.is_none() || caps[k] > 1e-12).map(|&k| alloc[k]).sum();
                            if cur_sum > 1e-12 {
                                let scale = ((cur_sum + dl) / cur_sum).max(0.0);
                                for &k in idxs { if cap_r.is_none() || caps[k] > 1e-12 { alloc[k] *= scale; } }
                            }
                        } else {
                            let add = dl / (cnt as f64);
                            for &k in idxs { if cap_r.is_none() || caps[k] > 1e-12 { alloc[k] += add; } }
                        }
                    } else if dl > 0.0 { *un += dl; }
                }
            }
        }
        if cap_r.is_some() {
            let (mut ex_y, mut ex_x) = (0.0, 0.0);
            for k in 0..width {
                let (cap, cv) = (caps[k], ya[k] + xa[k] * pxs[k]);
                if cap.is_finite() && cv > cap + 1e-12 {
                    let sc = cap / cv;
                    (ex_y, ex_x) = (ex_y + (ya[k] - ya[k] * sc).max(0.0), ex_x + (xa[k] - xa[k] * sc).max(0.0));
                    (ya[k], xa[k]) = (ya[k] * sc, xa[k] * sc);
                }
            }
            redist_ex(&bo[..n_bo], &caps, &pxs, false, &mut ex_y, &mut xa, &mut ya);
            redist_ex(&ao[..n_ao], &caps, &pxs, true, &mut ex_x, &mut xa, &mut ya);
            (un_x, un_y) = (un_x + ex_x, un_y + ex_y);
        }
        let (mut tot_xr, mut tot_yr, mut rows_n, mut rlo, mut rhi) = (0u64, 0u64, 0usize, 0i32, 0i32);
        for k in 0..width {
            let (dx_r, dy_r) = (scaled_float_u64(xa[k], dx, false).unwrap_or(u64::MAX), scaled_float_u64(ya[k], dy, false).unwrap_or(u64::MAX));
            if dx_r == 0 && dy_r == 0 { continue; }
            let (Some(nx), Some(ny)) = (tot_xr.checked_add(dx_r), tot_yr.checked_add(dy_r)) else { return fail(out_sum, -5); };
            (tot_xr, tot_yr) = (nx, ny);
            let id = lo + (k as i32);
            if rows_n == 0 { rlo = id; }
            rhi = id;
            let mb = entries[k].map(|i| &bins[i]);
            let pq64 = mb.map_or_else(|| q_price(id, step).unwrap_or(Q64), |b| b.pq64);
            let (esup, ex, ey) = mb.map_or((0, 0, 0), |b| (b.sup, b.ax as u128, b.ay as u128));
            let (dvq, evq) = ((dy_r as u128) * Q64 + (dx_r as u128) * pq64, ey * Q64 + ex * pq64);
            let (sh_r, sh_pct) = if esup > 0 && evq > 0 {
                let sh = mul_div_u128(esup, dvq, evq).unwrap_or(0);
                (sh, (((sh as f64) / ((esup + sh) as f64)) * 100.0).min(100.0))
            } else { (0, 100.0) };
            let (xh, yh) = (u128_to_human(dx_r as u128, dx), u128_to_human(dy_r as u128, dy));
            if (rows_n + 1) * LP_OUT_STRIDE <= out_bins.len() {
                let dst = &mut out_bins[rows_n * LP_OUT_STRIDE..(rows_n + 1) * LP_OUT_STRIDE];
                dst[0..7].copy_from_slice(&[id as f64, pxs[k], xh, yh, yh + xh * pxs[k], sh_pct, if id < aid { -1.0 } else if id > aid { 1.0 } else { 0.0 }]);
                write_u64_pair(&mut dst[7..9], dx_r);
                write_u64_pair(&mut dst[9..11], dy_r);
                let (fgx, fgy) = mb.map_or((0, 0), |b| (read_u128_triple(&mkt_raw[b.raw_off + 14..]), read_u128_triple(&mkt_raw[b.raw_off + 17..])));
                write_triples(&mut dst[11..26], &[sh_r, esup, dvq, fgx, fgy]);
            }
            rows_n += 1;
        }
        if rows_n == 0 { return fail(out_sum, -6); }
        let (dep_x, dep_y) = (u128_to_human(tot_xr as u128, dx), u128_to_human(tot_yr as u128, dy));
        out_sum[0..10].copy_from_slice(&[1.0, 0.0, rows_n as f64, rlo as f64, rhi as f64, dep_x, dep_y, dep_y + dep_x * apx, un_x, un_y]);
        write_u64_pair(&mut out_sum[10..12], tot_xr);
        write_u64_pair(&mut out_sum[12..14], tot_yr);
        let (in_s, in_t, out_t, out_s) = if !has_sw { (0.0, 0.0, 0.0, 0.0) } else if sw_side < 0.5 { (sw_sum[3], 0.0, sw_sum[5], 0.0) } else { (0.0, sw_sum[3], 0.0, sw_sum[5]) };
        out_sum[14..23].copy_from_slice(&[
            f64::from(u8::from(has_sw)), sw_side, in_s, in_t, out_t, out_s,
            if has_sw { sw_sum[11] } else { 0.0 }, if has_sw { sw_sum[8] } else { 0.0 }, if has_sw { sw_sum[9] } else { 0.0 },
        ]);
        rows_n as i32
    })
}

#[inline]
fn settle_side_fee(cur_fg: u128, ckpt: &mut u128, ep: u128, dec: usize, total: &mut f64) {
    let delta = if cur_fg >= *ckpt { Some(cur_fg - *ckpt) } else if *ckpt - cur_fg > U128_HALF { Some((u128::MAX - *ckpt) + 1 + cur_fg) } else { None };
    match delta {
        Some(dg) if dg > 0 => {
            let raw = mul_div_u128(ep, dg, Q64).map_or(0, |v| v >> 64);
            if raw > 0 { (*total, *ckpt) = (*total + u128_to_human(raw, dec), cur_fg); }
        }
        None => *ckpt = cur_fg,
        _ => {}
    }
}

pub fn settle_position_bins(pos_raw: &[f64], mkt_raw: &[f64], p: &[f64], out_pos: &mut [f64], out_sum: &mut [f64]) -> i32 {
    out_sum.fill(0.0);
    if p.len() < 8 || out_pos.len() < pos_raw.len() { return -1; }
    let ((m_sl, last_sl, p_aid, m_aid, apx), (dx, dy, min_ext)) = ((p[0], p[1], p[2] as i32, p[3] as i32, p[4]), (p[5] as usize, p[6] as usize, p[7].max(0.0) as u128));
    if !m_sl.is_finite() || (last_sl.is_finite() && m_sl < last_sl) { out_sum[0] = 1.0; return 0; }
    if dx > 18 || dy > 18 { return -1; }
    let (same_sl, n_pos) = (last_sl.is_finite() && m_sl == last_sl, pos_raw.len() / POS_BIN_STRIDE);
    out_pos[..n_pos * POS_BIN_STRIDE].copy_from_slice(&pos_raw[..n_pos * POS_BIN_STRIDE]);
    with_mkt_bins(mkt_raw, |m_bins| {
        let (mut cx, mut cy, mut fx_t, mut fy_t) = (0.0, 0.0, 0.0, 0.0);
        for b in out_pos[..n_pos * POS_BIN_STRIDE].chunks_exact_mut(POS_BIN_STRIDE) {
            let bid = b[0] as i32;
            let mb = m_bins.binary_search_by_key(&bid, |m| m.id).ok().map(|i| &m_bins[i]);
            let (pq_raw, lq64, mut sh) = (read_u128_triple(&b[5..8]), read_u128_triple(&b[8..11]), read_u128_triple(&b[11..14]));
            let pq64 = if pq_raw > 0 { pq_raw } else { mb.map_or(Q64, |m| m.pq64) };
            let (last_sup, mut ck_x, mut ck_y) = (read_u128_triple(&b[14..17]), read_u128_triple(&b[17..20]), read_u128_triple(&b[20..23]));
            b[23] = 0.0;
            let now_side = if bid < m_aid { -1.0 } else if bid > m_aid { 1.0 } else { 0.0 };
            if let Some(m) = mb {
                let ext_vq = (m.ay as u128) * Q64 + (m.ax as u128) * pq64;
                if sh == 0 && lq64 > 0 && m.sup > 0 && m.sup >= min_ext && ext_vq > 0 {
                    sh = mul_div_u128(m.sup, lq64, ext_vq).unwrap_or(0);
                    write_u128_triple(&mut b[11..14], sh);
                }
                if lq64 > 0 && pq64 > 0 {
                    if bid < m_aid { (b[2], b[3]) = (0.0, u128_to_human(lq64 / Q64, dy)); }
                    else if bid > m_aid { (b[3], b[2]) = (0.0, u128_to_human(lq64 / pq64, dx)); }
                    else {
                        let yv = if ext_vq > 0 { mul_div_u128(lq64, (m.ay as u128) * Q64, ext_vq).unwrap_or(lq64 / 2) } else { lq64 / 2 };
                        (b[3], b[2]) = (u128_to_human(yv / Q64, dy), u128_to_human(lq64.saturating_sub(yv) / pq64, dx));
                    }
                }
                if !same_sl && lq64 > 0 {
                    let (fgx, fgy) = (read_u128_triple(&mkt_raw[m.raw_off + 14..]), read_u128_triple(&mkt_raw[m.raw_off + 17..]));
                    if m.sup >= min_ext && m.sup > 0 && last_sup >= min_ext && last_sup > 0 {
                        let es = last_sup.min(m.sup);
                        let (num, den) = if sh > 0 { (sh, es + sh) } else { (lq64, if ext_vq > 0 { ext_vq + lq64 } else { 0 }) };
                        if den > 0 {
                            let ep = mul_div_u128(es, num, den).unwrap_or(0);
                            settle_side_fee(fgx, &mut ck_x, ep, dx, &mut fx_t);
                            settle_side_fee(fgy, &mut ck_y, ep, dy, &mut fy_t);
                        }
                        write_u128_triple(&mut b[14..17], m.sup);
                    } else if (last_sup < min_ext || last_sup == 0) && m.sup >= min_ext && m.sup > 0 {
                        (ck_x, ck_y) = (fgx, fgy);
                        write_u128_triple(&mut b[14..17], m.sup);
                    }
                    write_triples(&mut b[17..23], &[ck_x, ck_y]);
                }
                if !same_sl && b[4] > -50.0 && (b[4] - now_side).abs() > 0.5 {
                    let crossed = (p_aid < bid && m_aid > bid) || (p_aid > bid && m_aid < bid);
                    b[23] = if m.sup == 0 && crossed && lq64 > 0 { if now_side > 0.5 { 3.0 } else { 4.0 } }
                        else if now_side > 0.5 { 1.0 } else { 2.0 };
                }
            }
            if !same_sl { b[4] = now_side; }
            (cx, cy) = (cx + b[2], cy + b[3]);
        }
        out_sum[..7].copy_from_slice(&[0.0, cx, cy, fx_t, fy_t, fx_t * apx, fy_t]);
        n_pos as i32
    })
}

pub fn market_exit_depth_sol(mkt_raw: &[f64], p: &[f64]) -> (f64, f64) {
    if p.len() < 3 { return (0.0, 0.0); }
    let (aid, step, is_wsol) = (p[0] as i32, (p[1] as i32).max(1), p[2] > 0.5);
    let lo = aid - js_round((8 * step).clamp(200, 1000) as f64 / (step as f64)).max(1);
    let eq = mkt_raw.chunks_exact(MKT_BIN_STRIDE)
        .filter(|s| { let bid = s[0] as i32; bid >= lo && bid <= aid && s[3].is_finite() && s[3] > 0.0 })
        .map(|s| s[3]).sum();
    (eq, if is_wsol { eq } else { 0.0 })
}
