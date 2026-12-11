#![forbid(unsafe_code)]

pub const EPS: f64 = 1e-9;
pub const Q64: u128 = 1u128 << 64;
pub const Q64_F: f64 = 18446744073709551616.0;
pub const U128_HALF: u128 = 1u128 << 127;
pub const FEE_SCALE: u128 = 1_000_000_000;
pub const MAX_FEE_RATE: u128 = 100_000_000;
pub const BPS_DEN: u128 = 10_000;
pub const CAP_SCALE: u128 = 1_000_000_000;
pub const LUT_HALF: i32 = 16384;
pub const MAX_BINS: usize = 128;
pub const POW10_U128: [u128; 20] = {
    let (mut a, mut i) = ([1u128; 20], 1);
    while i < 20 { a[i] = a[i - 1] * 10; i += 1; }
    a
};
pub const POW10_F64: [f64; 20] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19,
];

#[inline] pub fn js_round(x: f64) -> i32 {
    if x.is_finite() { (x + 0.5).floor().clamp(i32::MIN as f64, i32::MAX as f64) as i32 } else { 0 }
}
#[inline] pub fn clamp_floor_u64(f: f64) -> u64 {
    if !f.is_finite() || f <= 0.0 { 0 } else if f >= u64::MAX as f64 { u64::MAX } else { f.floor() as u64 }
}
#[inline] pub fn fast_price(anchor: f64, step_bps: f64, lut: &[f64], bid: i32) -> f64 {
    if lut.len() == (LUT_HALF as usize) * 2 + 1 && (-LUT_HALF..=LUT_HALF).contains(&bid) {
        let p = lut[(bid + LUT_HALF) as usize];
        if p > 0.0 && p.is_finite() { return p; }
    }
    anchor * (1.0 + step_bps / 10000.0).powi(bid)
}
#[inline] pub fn calc_bin_id(anchor: f64, step_bps: f64, p: f64) -> Option<i32> {
    if !(p.is_finite() && p > 0.0 && anchor.is_finite() && anchor > 0.0 && step_bps.is_finite() && step_bps > 0.0) { return None; }
    let raw = (p / anchor).ln() / (1.0 + step_bps / 10000.0).ln();
    (raw.is_finite() && raw.abs() <= 1e9).then(|| js_round(raw))
}

pub fn mul_div_rem_u128(a: u128, b: u128, d: u128) -> Option<(u128, u128)> {
    if d == 0 { return None; }
    if let Some(p) = a.checked_mul(b) { return Some((p / d, p % d)); }
    let ((a0, a1), (b0, b1)) = ((a as u64 as u128, a >> 64), (b as u64 as u128, b >> 64));
    let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
    let mid = (p00 >> 64) + (p01 as u64 as u128) + (p10 as u64 as u128);
    let (lo, hi) = (((mid as u64 as u128) << 64) | (p00 as u64 as u128), p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64));
    if hi == 0 { return Some((lo / d, lo % d)); }
    if hi >= d { return None; }
    if d == Q64 { return Some(((hi << 64) | (lo >> 64), lo as u64 as u128)); }
    if d <= u64::MAX as u128 {
        let n1 = (hi << 64) | (lo >> 64);
        let n0 = ((n1 % d) << 64) | (lo as u64 as u128);
        return Some((((n1 / d) << 64) | (n0 / d), n0 % d));
    }
    let (mut q, mut r) = (0u128, hi);
    for i in (0..128).rev() {
        let msb = r >> 127;
        r = (r << 1) | ((lo >> i) & 1);
        if msb != 0 || r >= d { (r, q) = (r.wrapping_sub(d), q | (1u128 << i)); }
    }
    Some((q, r))
}
#[inline] pub fn mul_div_u128(a: u128, b: u128, d: u128) -> Option<u128> { mul_div_rem_u128(a, b, d).map(|(q, _)| q) }
#[inline] pub fn mul_div_ceil_u128(a: u128, b: u128, d: u128) -> Option<u128> {
    let (q, r) = mul_div_rem_u128(a, b, d)?;
    if r > 0 { q.checked_add(1) } else { Some(q) }
}

pub fn q_price(bin_id: i32, bin_step: u64) -> Result<u128, &'static str> {
    if bin_id.abs() >= 0x80000 { return Err("BIN_ID_OUT_OF_RANGE"); }
    if bin_step == 0 || bin_step > 65535 { return Err("INVALID_BIN_STEP"); }
    if bin_id == 0 { return Ok(Q64); }
    let (mut n, mut res, mut base) = (bin_id.unsigned_abs(), Q64, u128::MAX / (Q64 + ((bin_step as u128) << 64) / BPS_DEN));
    while n > 0 {
        if n & 1 != 0 { res = mul_div_u128(res, base, Q64).unwrap_or(0); }
        n >>= 1;
        if n > 0 { base = mul_div_u128(base, base, Q64).unwrap_or(0); }
    }
    if res == 0 { Err("Q64_UNDERFLOW") } else { Ok(if bin_id > 0 { u128::MAX / res } else { res }) }
}

pub fn fee_rate_u128(bs: u64, bf: u64, pow: u32, vc: u64, va: u64) -> Result<(u128, u128, u128), &'static str> {
    if bs == 0 || bs > 65535 || bf > 65535 || pow > 18 { return Err("INVALID_BASE_FEE"); }
    if vc > u32::MAX as u64 || va > u32::MAX as u64 { return Err("INVALID_VAR_FEE"); }
    let b = (bf as u128).checked_mul(bs as u128).and_then(|v| v.checked_mul(10))
        .and_then(|v| v.checked_mul(POW10_U128[pow as usize])).ok_or("FEE_OVERFLOW")?;
    let vs = (va as u128) * (bs as u128);
    let v = if vc == 0 || vs == 0 { 0 } else { mul_div_ceil_u128((vc as u128) * vs, vs, 100_000_000_000).ok_or("VAR_FEE_OVERFLOW")? };
    Ok((b, v, b.saturating_add(v).min(MAX_FEE_RATE)))
}

pub fn scaled_float_u64(v: f64, dec: usize, ceil_mode: bool) -> Result<u64, i32> {
    if !v.is_finite() || v < 0.0 || dec > 18 { return Err(-1); }
    if v == 0.0 { return Ok(0); }
    let bits = v.to_bits();
    let (be, mant) = (((bits >> 52) & 0x7ff) as i32, (bits & ((1u64 << 52) - 1)) | if ((bits >> 52) & 0x7ff) != 0 { 1u64 << 52 } else { 0 });
    let (shift, num) = (if be == 0 { 1074 } else { 52 - (be - 1023) }, (mant as u128) * POW10_U128[dec]);
    let q = if shift <= 0 {
        let lsh = (-shift) as u32;
        if lsh >= 64 || num > ((u64::MAX as u128) >> lsh) { return Err(-2); }
        num << lsh
    } else if shift >= 128 {
        u128::from(ceil_mode && num > 0)
    } else {
        let (s, base) = (shift as u32, num >> (shift as u32));
        base + u128::from(ceil_mode && (num & ((1u128 << s) - 1)) != 0)
    };
    u64::try_from(q).map_err(|_| -2)
}
#[inline] pub fn exact_human(raw_i: u64, dec: usize) -> f64 {
    if raw_i == 0 || dec > 18 { return 0.0; }
    let v = (raw_i as f64) / POW10_F64[dec];
    if scaled_float_u64(v, dec, false).is_ok_and(|c| c < raw_i) { f64::from_bits(v.to_bits() + 1) } else { v }
}
#[inline] pub fn u128_to_human(raw_i: u128, dec: usize) -> f64 {
    if raw_i == 0 || dec > 18 { return 0.0; }
    let hi = (raw_i >> 64) as u64;
    (if hi == 0 { raw_i as u64 as f64 } else { (hi as f64) * Q64_F + (raw_i as u64 as f64) }) / POW10_F64[dec]
}
#[inline] pub fn ckpt_fee_u128(share: u128, g: u128) -> Option<u128> {
    let sh = share >> 64;
    if sh == 0 || g == 0 { Some(0) } else { sh.checked_mul(g >> 64)?.checked_add((sh * (g & (u64::MAX as u128))) >> 64) }
}

#[inline]
fn cvar_tail(sl: &[(f64, f64)], w_sum: f64, beta: f64) -> f64 {
    let (tail, mut rem, mut acc) = (1.0 - beta, 1.0 - beta, 0.0);
    for &(lv, wv) in sl {
        if rem <= EPS { break; }
        let take = (wv / w_sum).min(rem);
        (acc, rem) = (acc + lv * take, rem - take);
    }
    acc / tail
}
#[inline]
pub fn cvar5(losses: [f64; 5], weights: [f64; 5], beta: f64) -> Result<f64, &'static str> {
    if !beta.is_finite() || !(0.0..1.0).contains(&beta) { return Err("INVALID_CVAR_INPUT"); }
    let (mut p, mut w_sum) = ([(0.0f64, 0.0f64); 5], 0.0);
    for i in 0..5 {
        if !losses[i].is_finite() || losses[i] < 0.0 || !weights[i].is_finite() || weights[i] < 0.0 { return Err("INVALID_CVAR_SAMPLE"); }
        (w_sum, p[i]) = (w_sum + weights[i], (losses[i], weights[i]));
    }
    if w_sum <= EPS { return Err("INVALID_CVAR_WEIGHTS"); }
    for &(a, b) in &[(0, 1), (3, 4), (2, 4), (2, 3), (0, 3), (0, 2), (1, 4), (1, 3), (1, 2)] {
        if p[a].0 < p[b].0 { p.swap(a, b); }
    }
    Ok(cvar_tail(&p, w_sum, beta))
}
pub fn cvar(losses: &[f64], weights: Option<&[f64]>, beta: f64) -> Result<f64, &'static str> {
    let n = losses.len();
    if n == 0 || !beta.is_finite() || !(0.0..1.0).contains(&beta) { return Err("INVALID_CVAR_INPUT"); }
    if weights.is_some_and(|w| w.len() != n) { return Err("INVALID_CVAR_WEIGHTS"); }
    if n == 5 {
        let w = weights.map_or([0.2; 5], |w| [w[0], w[1], w[2], w[3], w[4]]);
        return cvar5([losses[0], losses[1], losses[2], losses[3], losses[4]], w, beta);
    }
    let (mut w_sum, mut buf) = (0.0, Vec::with_capacity(n));
    for (i, &lv) in losses.iter().enumerate() {
        let wv = weights.map_or(1.0 / (n as f64), |w| w[i]);
        if !lv.is_finite() || lv < 0.0 || !wv.is_finite() || wv < 0.0 { return Err("INVALID_CVAR_SAMPLE"); }
        (w_sum, _) = (w_sum + wv, buf.push((lv, wv)));
    }
    if w_sum <= EPS { return Err("INVALID_CVAR_WEIGHTS"); }
    buf.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(cvar_tail(&buf, w_sum, beta))
}

pub fn shape_weights(n: usize, shape: u8, alpha: f64, skew: f64, out: &mut [f64]) -> Result<(), &'static str> {
    if n == 0 || n > out.len() || n > 64 || !alpha.is_finite() || !(0.0..=1.0).contains(&alpha) || !skew.is_finite() {
        return Err("INVALID_WEIGHT_PARAMS");
    }
    let (mut edge, mut es, mut tot) = ([0.0f64; 64], 0.0, 0.0);
    for (i, ev) in edge[..n].iter_mut().enumerate() {
        let u = ((i + 1) as f64) / (n as f64);
        (*ev, es) = (0.1 + u * u, es + 0.1 + u * u);
    }
    for i in 0..n {
        let u = ((i + 1) as f64) / (n as f64);
        let b = match shape {
            0 => 1.0 / (n as f64), 1 => (-3.0 * u * u).exp(), 2 => edge[i] / es,
            3 => alpha / (n as f64) + (1.0 - alpha) * edge[i] / es, _ => return Err("UNKNOWN_SHAPE"),
        };
        (out[i], tot) = (b * (skew * u).exp(), tot + b * (skew * u).exp());
    }
    if !(tot > 0.0 && tot.is_finite()) { return Err("WEIGHT_NORM_FAILED"); }
    for v in &mut out[..n] { *v /= tot; }
    Ok(())
}

pub fn snap_active_bin_int(act_x: f64, act_y: f64, xr: u64, yr: u64, dx: usize, dy: usize) -> (f64, f64) {
    if dx > 18 || dy > 18 || (xr == 0 && yr == 0) { return (0.0, 0.0); }
    if xr == 0 || yr == 0 {
        let (amt, dec) = if xr == 0 { (act_y, dy) } else { (act_x, dx) };
        let v = clamp_floor_u64(amt.max(0.0) * POW10_F64[dec]);
        let h = if v > 0 { exact_human(v, dec) } else { 0.0 };
        return if xr == 0 { (0.0, h) } else { (h, 0.0) };
    }
    let (dx_l, dy_l) = (clamp_floor_u64(act_x.max(0.0) * POW10_F64[dx]), clamp_floor_u64(act_y.max(0.0) * POW10_F64[dy]));
    if dx_l == 0 || dy_l == 0 { return (0.0, 0.0); }
    let ((xr_u, yr_u), (lhs, rhs)) = ((xr as u128, yr as u128), ((dx_l as u128) * (yr as u128), (dy_l as u128) * (xr as u128)));
    let (dx_i, dy_i) = if lhs <= rhs { (dx_l, (((lhs + xr_u / 2) / xr_u).min(dy_l as u128)) as u64) }
        else { ((((rhs + yr_u / 2) / yr_u).min(dx_l as u128)) as u64, dy_l) };
    let tol = xr_u.max(yr_u);
    if dx_i == 0 || dy_i == 0 || ((dx_i as u128) * yr_u).abs_diff((dy_i as u128) * xr_u) > tol { return (0.0, 0.0); }
    let (hx, hy) = (exact_human(dx_i, dx), exact_human(dy_i, dy));
    match (scaled_float_u64(hx, dx, false), scaled_float_u64(hy, dy, false)) {
        (Ok(rx), Ok(ry)) if rx > 0 && ry > 0 && ((rx as u128) * yr_u).abs_diff((ry as u128) * xr_u) <= tol => (hx, hy),
        _ => (0.0, 0.0),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn prop_share_u128(
    bid: i32, aid: i32, xr: u64, yr: u64, sr: u128, dx_r: u64, dy_r: u64, cap_raw: u64, ok2: bool, ok4: bool,
) -> Result<(u128, u64, u64), i32> {
    if dx_r == 0 && dy_r == 0 { return Err(501); }
    if !ok2 { return Err(503); }
    if !ok4 { return Err(504); }
    if (bid < aid && (xr > 0 || dx_r > 0)) || (bid > aid && (yr > 0 || dy_r > 0)) { return Err(505); }
    if (xr == 0 && yr == 0) || (xr == 0 && dx_r != 0) || (yr == 0 && dy_r != 0) { return Err(506); }
    let (xr_u, yr_u, dx_u, dy_u) = (xr as u128, yr as u128, dx_r as u128, dy_r as u128);
    let sh = if xr == 0 || yr == 0 {
        if dx_u * yr_u != dy_u * xr_u { return Err(506); }
        mul_div_u128(sr, if xr > 0 { dx_u } else { dy_u }, if xr > 0 { xr_u } else { yr_u }).ok_or(507)?
    } else {
        if dx_r == 0 || dy_r == 0 || (dx_u * yr_u).abs_diff(dy_u * xr_u) > xr_u.max(yr_u) { return Err(506); }
        match (mul_div_u128(sr, dx_u, xr_u), mul_div_u128(sr, dy_u, yr_u)) {
            (None, None) => return Err(507), (Some(v), None) | (None, Some(v)) => v, (Some(a), Some(b)) => a.min(b),
        }
    };
    if sh == 0 || sh > sr / 10 || sh > u128::MAX - sr { return Err(507); }
    if cap_raw == 0 { return Err(508); }
    let s_tot = sr + sh;
    if sh > (s_tot / CAP_SCALE) * (cap_raw as u128) + ((s_tot % CAP_SCALE) * (cap_raw as u128)) / CAP_SCALE { return Err(508); }
    let (px_u, py_u) = (mul_div_u128(sh, xr_u + dx_u, s_tot).ok_or(512)?, mul_div_u128(sh, yr_u + dy_u, s_tot).ok_or(512)?);
    if px_u > dx_u || py_u > dy_u { return Err(512); }
    Ok((sh, px_u as u64, py_u as u64))
}

#[inline] fn fin_u(v: f64) -> u128 { if v.is_finite() && v >= 0.0 { v as u64 as u128 } else { 0 } }
#[inline] pub fn pack_u64_pair(v: u64) -> (f64, f64) { ((v as u32) as f64, ((v >> 32) as u32) as f64) }
#[inline] pub fn unpack_u64_pair(lo: f64, hi: f64) -> u64 { (fin_u(lo) as u32 as u64) | ((fin_u(hi) as u32 as u64) << 32) }
#[inline] pub fn pack_u128_triple(v: u128) -> (f64, f64, f64) {
    ((v & ((1u128 << 48) - 1)) as u64 as f64, ((v >> 48) & ((1u128 << 48) - 1)) as u64 as f64, ((v >> 96) as u32) as f64)
}
#[inline] pub fn unpack_u128_triple(lo: f64, mid: f64, hi: f64) -> u128 { fin_u(lo) | (fin_u(mid) << 48) | ((fin_u(hi) as u32 as u128) << 96) }
#[inline] pub fn write_u64_pair(dst: &mut [f64], v: u64) { (dst[0], dst[1]) = pack_u64_pair(v); }
#[inline] pub fn write_u128_triple(dst: &mut [f64], v: u128) { (dst[0], dst[1], dst[2]) = pack_u128_triple(v); }
#[inline] pub fn read_u128_triple(src: &[f64]) -> u128 { unpack_u128_triple(src[0], src[1], src[2]) }
