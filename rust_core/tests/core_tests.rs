use dlmm_core::cockpit::{
    calc_transfer_fee_ceil, compute_effective_volatility_state, decode_bin_array,
    market_exit_depth_sol, quote_lp_deposit, quote_spot_swap, settle_position_bins,
    BINS_PER_ARRAY, BIN_ARRAY_DISC, BIN_ARRAY_LEN, BIN_OFFSET, BIN_SIZE, LP_OUT_STRIDE,
    MKT_BIN_STRIDE, POS_BIN_STRIDE,
};
use dlmm_core::engine::{
    apply_candidate_core, decide_batch_native, ActiveRaw, BinRow, EngineCfg, PoolView, SimState,
};
use dlmm_core::math::{
    cvar, cvar5, fee_rate_u128, mul_div_rem_u128, mul_div_u128, pack_u128_triple, pack_u64_pair,
    q_price, scaled_float_u64, unpack_u128_triple, unpack_u64_pair, Q64,
};
use dlmm_core::replay::{
    oracle_windows_multi, replay_segment_core, screen_configs_multi, ReplayOut, SegmentView,
    ACT_HOLD, ACT_NO_LP,
};

#[test]
fn test_cvar_5_elements_and_mul_div_u128() {
    let val = cvar(&[1.0, 2.0, 5.0, 3.0, 4.0], None, 0.5).unwrap();
    assert!((val - 4.2).abs() < 1e-12, "expected 4.2, got {val}");
    let big = mul_div_u128(500 * Q64, 1_500_000_000, 25_000_000_000).unwrap();
    assert_eq!(big, 30 * Q64);
    assert_eq!(scaled_float_u64(0.123456789, 9, false).unwrap(), 123_456_788);
    assert_eq!(scaled_float_u64(0.002, 9, true).unwrap(), 2_000_001);
    let (_, _, tot) = fee_rate_u128(100, 10000, 0, 40000, 120).unwrap();
    assert!(tot > 0);
}

#[test]
fn test_knuth_mul_div_rem_u128_exhaustive_vs_bitloop() {
    fn ref_bitloop(a: u128, b: u128, d: u128) -> Option<(u128, u128)> {
        if d == 0 { return None; }
        if a == 0 || b == 0 { return Some((0, 0)); }
        let (a0, a1) = ((a as u64) as u128, ((a >> 64) as u64) as u128);
        let (b0, b1) = ((b as u64) as u128, ((b >> 64) as u64) as u128);
        let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
        let mid = (p00 >> 64) + (p01 as u64 as u128) + (p10 as u64 as u128);
        let lo = ((mid as u64 as u128) << 64) | (p00 as u64 as u128);
        let hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
        if hi == 0 { return Some((lo / d, lo % d)); }
        if hi >= d { return None; }
        let (mut q, mut r) = (0u128, hi);
        for i in (0..128).rev() {
            let msb = r >> 127;
            r = (r << 1) | ((lo >> i) & 1);
            if msb != 0 || r >= d {
                r = r.wrapping_sub(d);
                q |= 1u128 << i;
            }
        }
        Some((q, r))
    }
    let vals: [u128; 10] = [
        0, 1, 2, (1u128 << 64) - 1, 1u128 << 64, (1u128 << 64) + 7,
        (1u128 << 127) - 1, 1u128 << 127, u128::MAX - 1, u128::MAX,
    ];
    for &a in &vals {
        for &b in &vals {
            for &d in &vals {
                assert_eq!(mul_div_rem_u128(a, b, d), ref_bitloop(a, b, d), "mismatch for a={a}, b={b}, d={d}");
            }
        }
    }
    // Pseudo-random stress cases across 64-bit boundary and Knuth normalized divisors
    let mut s = 0x1234_5678_9abc_def0u64;
    let mut next64 = || {
        s ^= s << 13; s ^= s >> 7; s ^= s << 17; s
    };
    for _ in 0..2000 {
        let a = ((next64() as u128) << 64) | (next64() as u128);
        let b = ((next64() as u128) << 64) | (next64() as u128);
        let d = if (next64() & 1) == 0 { (next64() as u128).max(1) } else { (((next64() as u128) << 64) | (next64() as u128)).max(1) };
        assert_eq!(mul_div_rem_u128(a, b, d), ref_bitloop(a, b, d));
    }
}

#[test]
fn test_cvar5_all_120_permutations() {
    let base = [1.0, 2.0, 3.0, 4.0, 5.0];
    let w_base = [0.1, 0.25, 0.3, 0.15, 0.2];
    let mut p = [0usize, 1, 2, 3, 4];
    fn next_perm(a: &mut [usize; 5]) -> bool {
        let mut i = 3isize;
        while i >= 0 && a[i as usize] >= a[i as usize + 1] { i -= 1; }
        if i < 0 { return false; }
        let mut j = 4usize;
        while a[j] <= a[i as usize] { j -= 1; }
        a.swap(i as usize, j);
        a[(i as usize + 1)..].reverse();
        true
    }
    loop {
        let l = [base[p[0]], base[p[1]], base[p[2]], base[p[3]], base[p[4]]];
        let w = [w_base[p[0]], w_base[p[1]], w_base[p[2]], w_base[p[3]], w_base[p[4]]];
        let got = cvar5(l, w, 0.85).unwrap();
        assert!((got - 5.0).abs() < 1e-12);
        let got2 = cvar5(l, w, 0.5).unwrap();
        // Top 0.5 weight: loss 5 (w=0.2) + loss 4 (w=0.15) + loss 3 (take 0.15 of 0.3)
        let exp2 = (5.0 * 0.2 + 4.0 * 0.15 + 3.0 * 0.15) / 0.5;
        assert!((got2 - exp2).abs() < 1e-12, "got2={got2}, exp2={exp2}");
        if !next_perm(&mut p) { break; }
    }
}

#[test]
fn test_atomic_apply_candidate_and_add_cap() {
    let mut cfg_arr = [0.0f64; 39];
    cfg_arr[0] = 100.0; cfg_arr[1] = 0.0001; cfg_arr[2] = 0.65; cfg_arr[3] = 200000.0;
    cfg_arr[4] = 1.0; cfg_arr[5] = 6.0; cfg_arr[6] = 0.6; cfg_arr[7] = 0.1;
    cfg_arr[14] = 0.002; cfg_arr[15] = 120.0; cfg_arr[17] = 8.0; cfg_arr[18] = 30.0;
    let cfg = EngineCfg::from_js_defaults_slice(&cfg_arr);

    let mut st = SimState { wx: 50000.0, wy: 5.0, nb: 1, ..Default::default() };
    st.bins[0] = BinRow { id: -1, x: 0.0, y: 2.0, liq: 2.0 };
    let wb = [0.25f64; 64];
    let wa = [0.25f64; 64];
    let rc = apply_candidate_core(
        3, 0.0, 0.0, 4, 0.5, 0.5, 0.0, &wb, &wa, &mut st,
        100.0, 0.0001, true, true, 50.0, true, &ActiveRaw::default(), &PoolView::None, &cfg, &[],
    );
    assert_eq!(rc, 106);
    assert!((st.wy - 5.0).abs() < 1e-12);
    assert_eq!(st.cost, 0.0);

    let rc2 = apply_candidate_core(
        4, 0.0, 0.0, 0, 0.5, 0.5, 0.0, &wb, &wa, &mut st,
        500.0, 0.0001, true, true, 50.0, true, &ActiveRaw::default(), &PoolView::None, &cfg, &[],
    );
    assert_eq!(rc2, 201);
    assert!((st.wy - 5.0).abs() < 1e-12);
    assert_eq!(st.nb, 1);
}

fn make_mock_bin_array(index: i64, version: u8, lb_pair: [u8; 32], bin_step: u64) -> Vec<u8> {
    let mut buf = vec![0u8; BIN_ARRAY_LEN];
    buf[0..8].copy_from_slice(&BIN_ARRAY_DISC);
    buf[8..16].copy_from_slice(&index.to_le_bytes());
    buf[16] = version;
    buf[24..56].copy_from_slice(&lb_pair);
    for j in 0..BINS_PER_ARRAY {
        let off = BIN_OFFSET + j * BIN_SIZE;
        let bid = (index * BINS_PER_ARRAY as i64 + j as i64) as i32;
        let pq = q_price(bid, bin_step).unwrap_or(Q64);
        let ax: u64 = if bid >= 0 { 10_000_000_000 } else { 0 };
        let ay: u64 = if bid <= 0 { 10_000_000_000 } else { 0 };
        let (sup, fgx, fgy) = (500 * Q64, 10 * Q64, 20 * Q64);
        buf[off..off + 8].copy_from_slice(&ax.to_le_bytes());
        buf[off + 8..off + 16].copy_from_slice(&ay.to_le_bytes());
        buf[off + 16..off + 32].copy_from_slice(&pq.to_le_bytes());
        buf[off + 32..off + 48].copy_from_slice(&sup.to_le_bytes());
        buf[off + 80..off + 96].copy_from_slice(&fgx.to_le_bytes());
        buf[off + 96..off + 112].copy_from_slice(&fgy.to_le_bytes());
    }
    buf
}

#[test]
fn test_bin_array_validation_and_cockpit_math() {
    let lb = [7u8; 32];
    let mut buf = make_mock_bin_array(-1, 2, lb, 100);
    let mut out_bins = vec![0.0f64; BINS_PER_ARRAY * MKT_BIN_STRIDE];
    assert!(decode_bin_array(&buf, None, Some(&lb), Some(-1), 6, 9, Some(&mut out_bins)).is_ok());

    buf.push(0);
    assert_eq!(decode_bin_array(&buf, None, Some(&lb), Some(-1), 6, 9, None), Err(-1));
    buf.pop();
    assert_eq!(decode_bin_array(&buf, None, Some(&[9u8; 32]), Some(-1), 6, 9, None), Err(-4));
    assert_eq!(decode_bin_array(&buf, None, Some(&lb), Some(0), 6, 9, None), Err(-5));
    buf[16] = 1;
    assert_eq!(decode_bin_array(&buf, None, Some(&lb), Some(-1), 6, 9, None), Err(-3));

    let (va, vr, ir) = compute_effective_volatility_state(50000, 40000, 10, 0, 0, 5000, 100000, 100, 12, 105);
    assert_eq!((va, vr, ir), (0, 0, 12));
    assert_eq!(calc_transfer_fee_ceil(101, 100, 0), 2);

    let buf0 = make_mock_bin_array(0, 2, lb, 100);
    let mut mkt = vec![0.0f64; BINS_PER_ARRAY * 2 * MKT_BIN_STRIDE];
    let _ = decode_bin_array(&make_mock_bin_array(-1, 2, lb, 100), None, Some(&lb), Some(-1), 6, 9, Some(&mut mkt[..BINS_PER_ARRAY * MKT_BIN_STRIDE]));
    let _ = decode_bin_array(&buf0, None, Some(&lb), Some(0), 6, 9, Some(&mut mkt[BINS_PER_ARRAY * MKT_BIN_STRIDE..]));

    let mut sw_params = [0.0f64; 23];
    sw_params[0] = 0.0; sw_params[1] = 5.0; sw_params[2] = 50.0; sw_params[3] = 0.0; sw_params[4] = 0.001;
    sw_params[5] = 100.0; sw_params[6] = 6.0; sw_params[7] = 9.0; sw_params[8] = 10000.0; sw_params[16] = 100.0;
    let mut swept = vec![0.0f64; 64 * 6];
    let mut sw_sum = [0.0f64; 24];
    let n_sw = quote_spot_swap(&mkt, &sw_params, &mut swept, &mut sw_sum);
    assert!(n_sw > 0 && sw_sum[0] == 1.0 && sw_sum[5] > 0.0);

    let mut lp_params = [0.0f64; 28];
    lp_params[..23].copy_from_slice(&sw_params);
    lp_params[0] = -5.0; lp_params[1] = 5.0; lp_params[2] = 1.0;
    lp_params[3] = 0.0; lp_params[4] = 0.001; lp_params[5] = 100.0; lp_params[6] = 6.0; lp_params[7] = 9.0;
    lp_params[23] = -1.0; lp_params[24] = 100.0;
    let mut lp_out = vec![0.0f64; 70 * LP_OUT_STRIDE];
    let mut lp_sum = [0.0f64; 24];
    assert!(quote_lp_deposit(&mkt, &lp_params, &mut lp_out, &mut lp_sum) < 0);

    lp_params[23] = 5.0; lp_params[24] = 0.0; lp_params[25] = 1.0; lp_params[26] = 100.0; lp_params[27] = 25.0;
    let n_lp = quote_lp_deposit(&mkt, &lp_params, &mut lp_out, &mut lp_sum);
    assert!(n_lp > 0 && lp_sum[0] == 1.0);

    let (eq, esol) = market_exit_depth_sol(&mkt, &[0.0, 100.0, 1.0]);
    assert!(eq > 0.0 && eq == esol);
    let (_, esol_usdc) = market_exit_depth_sol(&mkt, &[0.0, 100.0, 0.0]);
    assert_eq!(esol_usdc, 0.0);

    let mut pos_bins = vec![0.0f64; POS_BIN_STRIDE];
    pos_bins[0] = -1.0;
    let (pq0, pq1, pq2) = pack_u128_triple(Q64);
    pos_bins[5..8].copy_from_slice(&[pq0, pq1, pq2]);
    let (lq0, lq1, lq2) = pack_u128_triple(5 * Q64);
    pos_bins[8..11].copy_from_slice(&[lq0, lq1, lq2]);
    let mut out_pos = vec![0.0f64; POS_BIN_STRIDE];
    let mut s_sum = [0.0f64; 8];
    settle_position_bins(&pos_bins, &mkt, &[f64::NAN, 10.0, 0.0, 0.0, 0.001, 6.0, 9.0, 1000.0], &mut out_pos, &mut s_sum);
    assert_eq!(s_sum[0], 1.0);
    assert_eq!(unpack_u64_pair(pack_u64_pair(u64::MAX).0, pack_u64_pair(u64::MAX).1), u64::MAX);
    assert_eq!(unpack_u128_triple(pack_u128_triple(u128::MAX).0, pack_u128_triple(u128::MAX).1, pack_u128_triple(u128::MAX).2), u128::MAX);
}

#[test]
fn test_decide_batch_and_replay_screen_oracle() {
    let mut cfg = [0.0f64; 39];
    cfg[0] = 100.0; cfg[1] = 1.0; cfg[2] = 0.65; cfg[3] = 200000.0; cfg[4] = 1.0; cfg[5] = 6.0;
    cfg[6] = 0.6; cfg[7] = 0.1; cfg[8] = 0.5; cfg[9] = 0.2; cfg[10] = 0.45; cfg[11] = 0.95;
    cfg[12] = 0.005; cfg[13] = 0.005; cfg[14] = 0.002; cfg[15] = 120.0; cfg[16] = 10.0;
    cfg[17] = 8.0; cfg[18] = 30.0; cfg[19] = 120.0; cfg[21] = 2.0; cfg[22] = 0.55; cfg[23] = 1.0;
    cfg[24] = 30.0; cfg[25] = 12.0; cfg[26] = 3.0; cfg[27] = 0.65; cfg[28] = 0.025; cfg[29] = 0.2;
    cfg[30] = 0.1; cfg[31] = 100.0; cfg[32] = 3.0; cfg[33] = 8.0; cfg[34] = 480.0; cfg[35] = 80.0;
    cfg[36] = 0.05; cfg[37] = 50.0; cfg[38] = 1.0;

    let mut st = [f64::NAN; 58];
    st[0] = 5.0; st[1] = 5.0; st[2] = 0.0; st[3] = 0.0; st[4] = 0.0; st[5] = 0.0;
    st[6] = 0.0; st[7] = 0.0; st[8] = 0.0; st[9] = 0.0; st[10] = -1e12;
    st[11] = 10.0; st[12] = 0.0; st[13] = 5.0; st[14] = 5.0; st[15] = 1060.0;
    st[16] = 0.0; st[17] = -1.0; st[18] = 0.0;
    st[19] = 1060.0; st[20] = 1.0; st[21] = 1.0; st[22] = 30.0; st[23] = 1180.0;
    st[24] = 0.0; st[25] = 0.0; st[26] = 1.0; st[27] = 30.0; st[28] = -1.0;
    st[31] = 0.1; st[32] = 12.0; st[33] = 240.0; st[35] = 1.0; st[36] = 0.0;
    st[43..54].fill(0.0); st[50] = f64::NAN; st[52] = f64::NAN;
    st[54] = 0.0; st[55] = 0.0; st[56] = 1.0; st[57] = 1.0;

    let hist = [1000.0, 1.0, 1015.0, 1.01, 1030.0, 0.99, 1045.0, 1.01, 1060.0, 1.0];
    let mut pool = Vec::new();
    for b in -10..=10 { pool.extend_from_slice(&[b as f64, 40.0, 0.0]); }
    let mut out_f_small = vec![0.0f64; 5800];
    let mut out_i = vec![0i32; 512];
    // Too-small out_f64 for k_cnt=56 must fail cleanly with -2 instead of truncating bins!
    assert_eq!(decide_batch_native(&cfg, &st, &[], &hist, &pool, &[], &mut out_f_small, &mut out_i), -2);

    let mut out_f = vec![0.0f64; 16384];
    let k = decide_batch_native(&cfg, &st, &[], &hist, &pool, &[], &mut out_f, &mut out_i);
    assert!(k > 10 && out_i[0] == 0 && out_i[2] >= 0);

    let t_len = 5usize;
    let snap_t = [1000i64, 1015, 1030, 1045, 1060];
    let snap_slot = [1i64, 2, 3, 4, 5];
    let snap_aid = [0i32; 5];
    let snap_px = [1.0f64, 1.01, 0.99, 1.01, 1.0];
    let (snap_ed, snap_fbps, snap_pshare, snap_flow, snap_fwin) = ([50.0f64; 5], [80.0f64; 5], [0.05f64; 5], [12.0f64; 5], [240.0f64; 5]);
    let mut snap_off = Vec::new();
    let (mut bin_id, mut bin_ax, mut bin_ay) = (Vec::new(), Vec::new(), Vec::new());
    let (mut pq_lo, mut pq_hi, mut sup_lo, mut sup_hi) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let (mut fgx_lo, mut fgx_hi, mut fgy_lo, mut fgy_hi) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let (mut bin_ver, mut bin_flags) = (Vec::new(), Vec::new());
    for t in 0..t_len {
        snap_off.push(bin_id.len() as i32);
        for b in -8..=8i32 {
            bin_id.push(b);
            bin_ax.push(if b >= 0 { 50_000_000 } else { 0 });
            bin_ay.push(if b <= 0 { 50_000_000 } else { 0 });
            let pq = q_price(b, 100).unwrap();
            pq_lo.push(pq as u64); pq_hi.push((pq >> 64) as u64);
            let sup = 500 * Q64;
            sup_lo.push(sup as u64); sup_hi.push((sup >> 64) as u64);
            let fg = ((t as u128 + 1) * Q64) / 100;
            fgx_lo.push(fg as u64); fgx_hi.push((fg >> 64) as u64);
            fgy_lo.push(fg as u64); fgy_hi.push((fg >> 64) as u64);
            bin_ver.push(2); bin_flags.push(7);
        }
    }
    snap_off.push(bin_id.len() as i32);
    let seg = SegmentView {
        t_len, n_sw: 0, dx: 6, dy: 6, bin_step: 100, anchor_price: 1.0,
        snap_t: &snap_t, snap_slot: &snap_slot, snap_aid: &snap_aid, snap_px: &snap_px,
        snap_ed: &snap_ed, snap_fbps: &snap_fbps, snap_pshare: &snap_pshare,
        snap_flow: &snap_flow, snap_fwin: &snap_fwin, snap_off: &snap_off,
        bin_id: &bin_id, bin_ax: &bin_ax, bin_ay: &bin_ay,
        bin_pq_lo: &pq_lo, bin_pq_hi: &pq_hi, bin_sup_lo: &sup_lo, bin_sup_hi: &sup_hi,
        bin_fgx_lo: &fgx_lo, bin_fgx_hi: &fgx_hi, bin_fgy_lo: &fgy_lo, bin_fgy_hi: &fgy_hi,
        bin_ver: &bin_ver, bin_flags: &bin_flags,
        sw_slot: &[], sw_bt: &[], sw_dir: &[], sw_in: &[], sw_out: &[],
    };
    let mut c_cfg = [0.0f64; 37];
    c_cfg[0] = 1.0; c_cfg[1] = 100.0; c_cfg[2] = 0.65; c_cfg[3] = 200000.0; c_cfg[4] = 1.0;
    c_cfg[5] = 6.0; c_cfg[6] = 0.6; c_cfg[7] = 0.1; c_cfg[8] = 0.002; c_cfg[9] = 120.0;
    c_cfg[10] = 8.0; c_cfg[11] = 30.0; c_cfg[12] = 120.0; c_cfg[13] = 0.5; c_cfg[14] = 0.2;
    c_cfg[15] = 0.45; c_cfg[16] = 0.95; c_cfg[17] = 0.005; c_cfg[18] = 0.005; c_cfg[19] = 0.0;
    c_cfg[20] = 80.0; c_cfg[21] = 0.05; c_cfg[22] = 8.0; c_cfg[23] = 480.0; c_cfg[24] = 30.0;
    c_cfg[25] = 12.0; c_cfg[26] = 3.0; c_cfg[27] = 0.65; c_cfg[28] = 0.025; c_cfg[29] = 0.2;
    c_cfg[30] = 0.1; c_cfg[31] = 100.0; c_cfg[32] = 3.0; c_cfg[33] = 2.0; c_cfg[34] = 0.55;
    c_cfg[35] = 1.0; c_cfg[36] = 50.0;

    let (mut summary, mut act_cnt, mut reg_cnt, mut rej_codes, mut rej_vals, mut fvr) = ([0.0f64; 16], [0i32; 6], [0i32; 7], [0i32; 1024], [0i32; 1024], [0.0f64; 10]);
    let mut rout = ReplayOut {
        summary: &mut summary, act_cnt: &mut act_cnt, reg_cnt: &mut reg_cnt,
        rej_codes: &mut rej_codes, rej_vals: &mut rej_vals, fvr_pairs: &mut fvr,
        step_act: &mut [], step_reg: &mut [], step_rsn: &mut [], step_marks: &mut [],
    };
    let _ = replay_segment_core(&seg, 0, 5_000_000, 5_000_000, 10.0, &c_cfg, true, true, &[], None, false, &mut rout);
    assert!(summary[0] > 0.0);
    assert_eq!(ACT_HOLD, 1);
    assert_eq!(ACT_NO_LP, 0);

    let cfg_p = [0.5, 0.2, 0.45, 0.005, 0.005, 120.0, 12.0, 0.65, 0.025, 480.0];
    let mut out_agg = [0.0f64; 5];
    let (mut wx, mut wy) = (vec![0.0f64; 55 * 17], vec![0.0f64; 55 * 17]);
    for ci in 0..55 { wx[ci * 17 + 9] = 0.25; wy[ci * 17 + 7] = 0.25; }
    assert_eq!(screen_configs_multi(&[SegmentView { ..seg }], &cfg_p, &[0.2], &wx, &wy, &[], true, 10.0, 0.002, 1.0, 0.1, 8, 2.0, 1.0, 3, 100.0, 30, 120, &mut out_agg), 1);

    let mut ores = [0.0f64; 10];
    oracle_windows_multi(&[SegmentView { ..seg }], true, 10.0, 0.002, 0.1, 1.0, 900, &mut ores);
    assert!(ores[0] >= 0.0);
}

#[test]
fn test_settle_dust_preservation_cross_array_gap_and_no_5pct_truncation() {
    let mut mkt = vec![0.0f64; MKT_BIN_STRIDE];
    let (pq, sup, fgx_0) = (Q64, 1000 * Q64, 10 * Q64);
    let ((ax0, ax1), (ay0, ay1)) = (pack_u64_pair(10_000_000), pack_u64_pair(10_000_000));
    let ((pq0, pq1, pq2), (su0, su1, su2), (fx0, fx1, fx2), (fy0, fy1, fy2)) = (pack_u128_triple(pq), pack_u128_triple(sup), pack_u128_triple(fgx_0), pack_u128_triple(0));
    mkt[0..20].copy_from_slice(&[5.0, 1.0, 10.0, 10.0, ax0, ax1, ay0, ay1, pq0, pq1, pq2, su0, su1, su2, fx0, fx1, fx2, fy0, fy1, fy2]);

    let mut pos = vec![0.0f64; POS_BIN_STRIDE * 2];
    pos[0] = 5.0; pos[4] = 1.0;
    pos[5..8].copy_from_slice(&[pq0, pq1, pq2]);
    let ((lq0, lq1, lq2), (sh0, sh1, sh2)) = (pack_u128_triple(10 * Q64), pack_u128_triple(50 * Q64));
    pos[8..11].copy_from_slice(&[lq0, lq1, lq2]);
    pos[11..14].copy_from_slice(&[sh0, sh1, sh2]);
    pos[14..17].copy_from_slice(&[su0, su1, su2]);
    pos[17..20].copy_from_slice(&[fx0, fx1, fx2]);

    let p2 = POS_BIN_STRIDE;
    pos[p2] = 6.0; pos[p2 + 2] = 7.77; pos[p2 + 4] = 1.0;
    pos[p2 + 5..p2 + 8].copy_from_slice(&[pq0, pq1, pq2]);
    pos[p2 + 8..p2 + 11].copy_from_slice(&[lq0, lq1, lq2]);
    pos[p2 + 11..p2 + 14].copy_from_slice(&[sh0, sh1, sh2]);
    pos[p2 + 14..p2 + 17].copy_from_slice(&[su0, su1, su2]);
    pos[p2 + 17..p2 + 20].copy_from_slice(&[fx0, fx1, fx2]);

    let (d0, d1, d2) = pack_u128_triple(fgx_0 + 1);
    mkt[14..17].copy_from_slice(&[d0, d1, d2]);
    let (mut out_pos, mut s_sum) = (vec![0.0f64; POS_BIN_STRIDE * 2], [0.0f64; 8]);
    settle_position_bins(&pos, &mkt, &[2.0, 1.0, 0.0, 0.0, 1.0, 6.0, 6.0, 1000.0], &mut out_pos, &mut s_sum);
    assert_eq!(s_sum[3], 0.0);
    assert_eq!(unpack_u128_triple(out_pos[17], out_pos[18], out_pos[19]), fgx_0);
    assert!((out_pos[p2 + 2] - 7.77).abs() < 1e-12);
    assert_eq!(unpack_u128_triple(out_pos[p2 + 17], out_pos[p2 + 18], out_pos[p2 + 19]), fgx_0);

    let (b0, b1, b2) = pack_u128_triple(fgx_0 + (200_000_000u128 * Q64));
    mkt[14..17].copy_from_slice(&[b0, b1, b2]);
    settle_position_bins(&out_pos, &mkt, &[3.0, 2.0, 0.0, 0.0, 1.0, 6.0, 6.0, 1000.0], &mut pos, &mut s_sum);
    assert!(s_sum[3] > 1.0, "expected full fee without 5% cap truncation, got {}", s_sum[3]);
}

#[test]
fn tmp_prof_replay_breakdown() {
    use std::time::Instant;
    use dlmm_core::engine::*;
    let n = 50usize;
    let t0_v: Vec<i64> = (0..n).map(|i| 1_700_000_000 + (i as i64) * 15).collect();
    let sl_v: Vec<i64> = (0..n).map(|i| 1000 + (i as i64) * 35).collect();
    let aid_v: Vec<i32> = (0..n).map(|i| ((i as f64) * 0.3).sin().round() as i32).collect();
    let px_v: Vec<f64> = aid_v.iter().map(|&a| 1.01f64.powi(a)).collect();
    let ed_v = vec![50.0f64; n];
    let fb_v = vec![30.0f64; n];
    let ps_v = vec![0.05f64; n];
    let fl_v = vec![12.0f64; n];
    let fw_v = vec![240.0f64; n];
    let mut snap_off = Vec::with_capacity(n + 1);
    let (mut bid, mut bax, mut bay, mut pql, mut pqh, mut sul, mut suh, mut fxl, mut fxh, mut fyl, mut fyh, mut ver, mut flg) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut cur = 0i32;
    let mut fg_acc: u128 = 1_000_000u128 << 64;
    for t in 0..n {
        snap_off.push(cur);
        fg_acc += 1u128 << 56;
        for b in -12i32..=12 {
            bid.push(b);
            bax.push(if b >= aid_v[t] { 50_000_000 } else { 0 });
            bay.push(if b <= aid_v[t] { 50_000_000 } else { 0 });
            let pq = q_price(b, 100).unwrap();
            pql.push(pq as u64); pqh.push((pq >> 64) as u64);
            let sup = 1000u128 * Q64;
            sul.push(sup as u64); suh.push((sup >> 64) as u64);
            fxl.push(fg_acc as u64); fxh.push((fg_acc >> 64) as u64);
            fyl.push(fg_acc as u64); fyh.push((fg_acc >> 64) as u64);
            ver.push(2); flg.push(7);
            cur += 1;
        }
    }
    snap_off.push(cur);
    let seg = SegmentView {
        t_len: n, n_sw: 0, dx: 6, dy: 6, bin_step: 100, anchor_price: 1.0,
        snap_t: &t0_v, snap_slot: &sl_v, snap_aid: &aid_v, snap_px: &px_v, snap_ed: &ed_v,
        snap_fbps: &fb_v, snap_pshare: &ps_v, snap_flow: &fl_v, snap_fwin: &fw_v, snap_off: &snap_off,
        bin_id: &bid, bin_ax: &bax, bin_ay: &bay, bin_pq_lo: &pql, bin_pq_hi: &pqh,
        bin_sup_lo: &sul, bin_sup_hi: &suh, bin_fgx_lo: &fxl, bin_fgx_hi: &fxh,
        bin_fgy_lo: &fyl, bin_fgy_hi: &fyh, bin_ver: &ver, bin_flags: &flg,
        sw_slot: &[], sw_bt: &[], sw_dir: &[], sw_in: &[], sw_out: &[],
    };
    let mut cfg = [0.0f64; 37];
    cfg[0]=1.0; cfg[1]=100.0; cfg[2]=0.65; cfg[3]=2e5; cfg[4]=1.0; cfg[5]=6.0; cfg[6]=0.6; cfg[7]=0.1;
    cfg[8]=0.002; cfg[9]=120.0; cfg[10]=8.0; cfg[11]=30.0; cfg[12]=120.0; cfg[13]=0.5; cfg[14]=0.2;
    cfg[15]=0.45; cfg[16]=0.95; cfg[17]=0.005; cfg[18]=0.005; cfg[19]=10.0; cfg[20]=30.0; cfg[21]=0.05;
    cfg[22]=8.0; cfg[23]=480.0; cfg[24]=30.0; cfg[25]=12.0; cfg[26]=3.0; cfg[27]=0.65; cfg[28]=0.025;
    cfg[29]=0.2; cfg[30]=0.1; cfg[31]=100.0; cfg[32]=3.0; cfg[33]=2.0; cfg[34]=0.55; cfg[35]=1.0; cfg[36]=50.0;
    let ec = EngineCfg::from_c_slice(&cfg);
    let pw = PriceWin::new(1.0, 100.0, 0);
    let pool = PoolView::Slice { base_id: -12, ext: &[100.0; 25], blocked: Some(&[0u8; 25]) };
    let mut fops = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut smeta = [ScenMeta::default(); 5];
    let t_f0 = Instant::now();
    for _ in 0..500 {
        gen_paper_fops(&ec, &pw, 0, 1000.0, Some(12.0), Some(240.0), 0, 0.02, None, &pool, &mut fops, &mut smeta);
    }
    let _dt_fops = t_f0.elapsed().as_secs_f64() * 1e6 / 500.0;
    let mut plans = [PlanCandidate::default(); 96];
    let k_cnt = build_candidates_for_mode(0, false, false, 5.0, 5.0, 1.0, false, 0, 0, &mut plans);
    let eval_inp = EvalInput {
        c: &ec, eval_c: &ec, pw: &pw, mid0: 0,
        base_sc: EvalScalars { wx: 5.0, wy: 5.0, pfx: 0.0, pfy: 0.0, efx: 0.0, efy: 0.0, cost: 0.0, turnover: 0.0, reb_turn: 0.0, rebalances: 0, last_act_t: -1e12, init_nav: 10.0, ext_flows: 0.0 },
        sbins: &[], base_x: 5.0, base_y: 5.0, bal_x: 5.0, bal_y: 5.0, base_nav: 10.0,
        last_t: 1000.0, m_t: 1000.0, ref_px: 1.0, ref_valid: true, ref_exp: 1120.0,
        has_depth: true, depth: 50.0, paper: true, reg: 0, fm: 0, prev_reg: 0,
        margin: 0.014, eff_cd: 120.0, rep_blocked: false, ar: ActiveRaw::default(), pool: &pool,
        s1_adm: [true; 5], s1_tb: [false; 5], s1_ta: [false; 5], plans: &plans[..k_cnt],
    };
    let mut eval_out = EvalOutput {
        out_f64: None, out_i32: None, rej_map: None, sel_idx: -1, reason_code: 0,
        best_non_repo: -1, rem_idx: -1, best_fee: 0.0, best_bins: [BinRow::default(); 24], best_nb: 0, truncated: false,
    };
    let t_e0 = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&eval_inp, &fops, &smeta, None, None, &mut eval_out);
    }
    let dt_eval = t_e0.elapsed().as_secs_f64() * 1e6 / 500.0;
    // Also test with only 12 si=0,1 plans vs only 43 sep plans!
    let eval_inp_gen = EvalInput { plans: &plans[..13], ..eval_inp };
    let t_g0 = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&eval_inp_gen, &fops, &smeta, None, None, &mut eval_out);
    }
    let _dt_gen = t_g0.elapsed().as_secs_f64() * 1e6 / 500.0;
    let mut sep_only = [PlanCandidate::default(); 96];
    sep_only[0] = plans[0];
    sep_only[1..44].copy_from_slice(&plans[13..56]);
    let eval_inp_sep = EvalInput { plans: &sep_only[..44], ..eval_inp };
    let t_s0 = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&eval_inp_sep, &fops, &smeta, None, None, &mut eval_out);
    }
    let _dt_sep = t_s0.elapsed().as_secs_f64() * 1e6 / 500.0;

    let (mut summary, mut act_cnt, mut reg_cnt, mut rej_codes, mut rej_vals, mut fvr) =
        ([0.0f64; 16], [0i32; 6], [0i32; 7], [0i32; 1024], [0i32; 1024], [0.0f64; 10]);
    let mut rout = ReplayOut {
        summary: &mut summary, act_cnt: &mut act_cnt, reg_cnt: &mut reg_cnt,
        rej_codes: &mut rej_codes, rej_vals: &mut rej_vals, fvr_pairs: &mut fvr,
        step_act: &mut [], step_reg: &mut [], step_rsn: &mut [], step_marks: &mut [],
    };
    let mut cfg10 = cfg; cfg10[19] = 10.0;
    let t_r1 = Instant::now();
    for _ in 0..50 {
        let _ = replay_segment_core(&seg, 1, 5_000_000, 5_000_000, 10.0, &cfg10, true, true, &[], None, false, &mut rout);
    }
    let dt_rep_m1 = t_r1.elapsed().as_secs_f64() * 1e3 / 50.0;
    let t_r0 = Instant::now();
    for _ in 0..50 {
        let _ = replay_segment_core(&seg, 0, 5_000_000, 5_000_000, 10.0, &cfg10, true, true, &[], None, false, &mut rout);
    }
    let dt_rep = t_r0.elapsed().as_secs_f64() * 1e3 / 50.0;
    let mut of64 = vec![0.0f64; 6000];
    let mut oi32 = vec![0i32; 500];
    let mut out_b = EvalOutput {
        out_f64: Some(&mut of64), out_i32: Some(&mut oi32), rej_map: None,
        sel_idx: -1, reason_code: 0, best_non_repo: -1, rem_idx: -1, best_fee: 0.0,
        best_bins: [BinRow::default(); 24], best_nb: 0, truncated: false,
    };
    let t_db0 = Instant::now();
    for _ in 0..200 {
        eval_candidates_core(&eval_inp, &fops, &smeta, None, None, &mut out_b);
    }
    let _dt_db = t_db0.elapsed().as_secs_f64() * 1e6 / 200.0;

    // Profile golden_node decideBatch(pool=41, delay=10, flow=150) & golden_py replay50(delay=10)
    let mut gcfg = [0.0f64; 39];
    gcfg[0]=100.0; gcfg[1]=1.0; gcfg[2]=0.65; gcfg[3]=2e5; gcfg[4]=1.0; gcfg[5]=6.0;
    gcfg[6]=0.6; gcfg[7]=0.1; gcfg[8]=0.5; gcfg[9]=0.2; gcfg[10]=0.45; gcfg[11]=0.95;
    gcfg[12]=0.005; gcfg[13]=0.005; gcfg[14]=0.002; gcfg[15]=120.0; gcfg[16]=10.0;
    gcfg[17]=8.0; gcfg[18]=30.0; gcfg[19]=120.0; gcfg[21]=2.0; gcfg[22]=0.55; gcfg[23]=1.0;
    gcfg[24]=30.0; gcfg[25]=12.0; gcfg[26]=3.0; gcfg[27]=0.65; gcfg[28]=0.025; gcfg[29]=0.2;
    gcfg[30]=0.1; gcfg[31]=100.0; gcfg[32]=3.0; gcfg[33]=8.0; gcfg[34]=480.0; gcfg[35]=80.0;
    gcfg[36]=0.05; gcfg[37]=50.0; gcfg[38]=1.0;
    let mut gst = [f64::NAN; 58];
    gst[0]=5.0; gst[1]=5.0; gst[2]=0.01; gst[3]=0.02; gst[4]=0.01; gst[5]=0.02;
    gst[6]=0.0; gst[7]=0.0; gst[8]=0.0; gst[9]=0.0; gst[10]=-1e12; gst[11]=10.0; gst[12]=0.0;
    gst[13]=5.0; gst[14]=5.0; gst[15]=1060.0; gst[16]=0.0; gst[17]=0.0; gst[18]=0.0;
    gst[19]=1060.0; gst[20]=1.0; gst[21]=1.0; gst[22]=30.0; gst[23]=1180.0;
    gst[24]=0.0; gst[25]=0.0; gst[26]=1.0; gst[27]=50.0; gst[28]=-1.0;
    gst[31]=0.1; gst[32]=150.0; gst[33]=240.0; gst[35]=1.0; gst[36]=0.0;
    gst[43..54].fill(0.0); gst[50]=f64::NAN; gst[52]=f64::NAN;
    gst[54]=0.0; gst[55]=0.0; gst[56]=1.0; gst[57]=1.0;
    let ghist = [1000.0,1.0, 1015.0,1.01, 1030.0,0.995, 1045.0,1.005, 1060.0,1.0];
    let mut gpool = Vec::new();
    for i in 0..41 { gpool.extend_from_slice(&[(i - 20) as f64, 80.0, 0.0]); }
    let mut gof = vec![0.0f64; 16384];
    let mut goi = vec![0i32; 512];
    let t_gn = Instant::now();
    for _ in 0..500 {
        let _ = decide_batch_native(&gcfg, &gst, &[], &ghist, &gpool, &[], &mut gof, &mut goi);
    }
    let dt_gn = t_gn.elapsed().as_secs_f64() * 1e6 / 500.0;

    // Also test golden_node eval_candidates_core with flow=150 (with and without out_f64)
    let gec = EngineCfg::from_js_defaults_slice(&gcfg);
    let gpool_ext = [80.0f64; 41];
    let gpool_blk = [0u8; 41];
    let gpv = PoolView::Slice { base_id: -20, ext: &gpool_ext, blocked: Some(&gpool_blk) };
    let mut gfops = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut gsmeta = [ScenMeta::default(); 5];
    let t_gf = Instant::now();
    for _ in 0..500 {
        gen_paper_fops(&gec, &pw, 0, 1060.0, Some(150.0), Some(240.0), 0, 0.02, None, &gpv, &mut gfops, &mut gsmeta);
    }
    let dt_gf = t_gf.elapsed().as_secs_f64() * 1e6 / 500.0;
    let mut gplans = [PlanCandidate::default(); 96];
    let gk = build_candidates_for_mode(0, false, false, 5.0, 5.0, 1.0, false, 0, 0, &mut gplans);
    let ge_inp = EvalInput {
        c: &gec, eval_c: &gec, pw: &pw, mid0: 0,
        base_sc: EvalScalars { wx: 5.0, wy: 5.0, pfx: 0.0, pfy: 0.0, efx: 0.0, efy: 0.0, cost: 0.0, turnover: 0.0, reb_turn: 0.0, rebalances: 0, last_act_t: -1e12, init_nav: 10.0, ext_flows: 0.0 },
        sbins: &[], base_x: 5.0, base_y: 5.0, bal_x: 5.0, bal_y: 5.0, base_nav: 10.0,
        last_t: 1060.0, m_t: 1060.0, ref_px: 1.0, ref_valid: true, ref_exp: 1180.0,
        has_depth: true, depth: 50.0, paper: true, reg: 0, fm: 0, prev_reg: 0,
        margin: 0.014, eff_cd: 120.0, rep_blocked: false, ar: ActiveRaw::default(), pool: &gpv,
        s1_adm: [true; 5], s1_tb: [false; 5], s1_ta: [false; 5], plans: &gplans[..gk],
    };
    let mut ge_out = EvalOutput {
        out_f64: Some(&mut gof), out_i32: Some(&mut goi), rej_map: None,
        sel_idx: -1, reason_code: 0, best_non_repo: -1, rem_idx: -1, best_fee: 0.0,
        best_bins: [BinRow::default(); 24], best_nb: 0, truncated: false,
    };
    let t_ge = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&ge_inp, &gfops, &gsmeta, None, None, &mut ge_out);
    }
    let dt_ge = t_ge.elapsed().as_secs_f64() * 1e6 / 500.0;
    let mut ge_out_no = EvalOutput {
        out_f64: None, out_i32: None, rej_map: None,
        sel_idx: -1, reason_code: 0, best_non_repo: -1, rem_idx: -1, best_fee: 0.0,
        best_bins: [BinRow::default(); 24], best_nb: 0, truncated: false,
    };
    let t_ge_no = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&ge_inp, &gfops, &gsmeta, None, None, &mut ge_out_no);
    }
    let dt_ge_no = t_ge_no.elapsed().as_secs_f64() * 1e6 / 500.0;

    // Profile replay with ActiveRaw set vs default
    let ar_set = ActiveRaw { has_abr: true, abr: 0.5, act_allowed: true, has_araw: true, xr: 50_000_000, yr: 50_000_000, dx: 6, dy: 6 };
    let ge_inp_ar = EvalInput { ar: ar_set, ..eval_inp };
    let t_ar = Instant::now();
    for _ in 0..500 {
        eval_candidates_core(&ge_inp_ar, &fops, &smeta, None, None, &mut eval_out);
    }
    let dt_ar = t_ar.elapsed().as_secs_f64() * 1e6 / 500.0;

    let f_lens: [usize; 5] = [gfops[0].len(), gfops[1].len(), gfops[2].len(), gfops[3].len(), gfops[4].len()];
    println!("PROF: golden_decideBatch={dt_gn:.2}us (fops150={dt_gf:.2}us, eval_with_out={dt_ge:.2}us, eval_no_out={dt_ge_no:.2}us, flens={f_lens:?}) | eval_ar={dt_ar:.2}us vs eval_no_ar={dt_eval:.2}us | replay50={dt_rep:.3}ms (m1={dt_rep_m1:.3}ms)", );
}

#[test]
fn test_decide_batch_non_paper_mode() {
    let mut cfg = [0.0f64; 39];
    cfg[0] = 25.0; cfg[1] = 1.0; cfg[2] = 0.65; cfg[3] = 2e5; cfg[4] = 1.0; cfg[5] = 6.0;
    cfg[6] = 0.6; cfg[7] = 0.1; cfg[8] = 0.5; cfg[9] = 0.2; cfg[10] = 0.45; cfg[11] = 0.95;
    cfg[12] = 0.005; cfg[13] = 0.005; cfg[14] = 0.002; cfg[15] = 120.0; cfg[16] = 0.0;
    cfg[17] = 8.0; cfg[18] = 30.0; cfg[19] = 120.0; cfg[21] = 2.0; cfg[22] = 0.55; cfg[23] = 1.0;
    cfg[24] = 30.0; cfg[25] = 12.0; cfg[26] = 3.0; cfg[27] = 0.65; cfg[28] = 0.025; cfg[29] = 0.2;
    cfg[30] = 0.1; cfg[31] = 100.0; cfg[32] = 3.0; cfg[33] = 8.0; cfg[34] = 480.0; cfg[35] = 30.0;
    cfg[36] = 0.05; cfg[37] = 50.0; cfg[38] = 1.0;
    let mut st = [f64::NAN; 58];
    st[0] = 5.0; st[1] = 5.0; st[2] = 0.0; st[3] = 0.0; st[4] = 0.0; st[5] = 0.0;
    st[6] = 0.0; st[7] = 0.0; st[8] = 0.0; st[9] = 0.0; st[10] = -1e12; st[11] = 10.0; st[12] = 0.0;
    st[13] = 5.0; st[14] = 5.0; st[15] = 1060.0; st[16] = 0.0; st[17] = 0.0; st[18] = 0.0;
    st[19] = 1060.0; st[20] = 1.0; st[21] = 1.0; st[22] = 30.0; st[23] = 1180.0;
    st[24] = 2.0; st[25] = 0.0; st[26] = 0.0; // paper_target_mode = false!
    st[27] = 50.0; st[28] = 1.0; st[29] = 0.2; st[30] = 0.0; st[31] = 0.1;
    st[32] = 120.0; st[33] = 240.0; st[35] = 1.0; st[36] = 0.0;
    st[43..54].fill(0.0); st[50] = f64::NAN; st[52] = f64::NAN;
    st[54] = 0.0; st[55] = 1.0; st[56] = 1.0; st[57] = 1.0;
    let hist = [1000.0, 1.0, 1020.0, 1.001, 1040.0, 0.999, 1060.0, 1.0];
    let mut of = vec![0.0f64; 16384];
    let mut oi = vec![0i32; 512];
    let rc = decide_batch_native(&cfg, &st, &[], &hist, &[], &[], &mut of, &mut oi);
    assert!(rc > 0, "expected candidates in non-paper mode, got rc={rc}");
    assert_eq!(oi[8], 480, "non-paper mode must keep eff_hor == cfg.f_hor (480) even when step_bps <= 50");
    assert!((of[15] - 0.01).abs() < 1e-12, "non-paper mode margin must use ohScale=1.0, got {}", of[15]);
}

#[test]
fn test_quote_lp_deposit_bid_ask_active_bin_budget_cap() {
    // P0-2: bid_ask shape with active bin having skewed Y/X ratio (99% Y, 1% X) so active bin absorbs
    // more Y than its initial bid_ask weight (dl < 0). Total deployed Y/X must never exceed budget!
    let lb = [3u8; 32];
    let buf_m1 = make_mock_bin_array(-1, 2, lb, 100);
    let mut buf_0 = make_mock_bin_array(0, 2, lb, 100);
    // Skew bin 0 (index 0 in buf_0) to 95% Y, 5% X in value terms (px=0.001 => 10_000_000_000 raw X = 10_000 X = 10 Y)
    let off0 = BIN_OFFSET;
    let ax0: u64 = 500_000_000; // 500 X * 0.001 = 0.5 Y
    let ay0: u64 = 9_500_000_000; // 9.5 Y -> act_yf = 0.95
    buf_0[off0..off0 + 8].copy_from_slice(&ax0.to_le_bytes());
    buf_0[off0 + 8..off0 + 16].copy_from_slice(&ay0.to_le_bytes());

    let mut mkt = vec![0.0f64; BINS_PER_ARRAY * 2 * MKT_BIN_STRIDE];
    let _ = decode_bin_array(&buf_m1, None, Some(&lb), Some(-1), 6, 9, Some(&mut mkt[..BINS_PER_ARRAY * MKT_BIN_STRIDE]));
    let _ = decode_bin_array(&buf_0, None, Some(&lb), Some(0), 6, 9, Some(&mut mkt[BINS_PER_ARRAY * MKT_BIN_STRIDE..]));

    // bid_ask shape (2), autoBalance = false (p[25]=0), sol_amt = 10.0, tok_amt = 10000.0 (worth 10.0 Y)
    let mut lp_p = [0.0f64; 28];
    lp_p[0] = -6.0; lp_p[1] = 6.0; lp_p[2] = 2.0; // bid_ask
    lp_p[3] = 0.0; lp_p[4] = 0.001; lp_p[5] = 100.0; lp_p[6] = 6.0; lp_p[7] = 9.0;
    lp_p[23] = 10.0; lp_p[24] = 10000.0; lp_p[25] = 0.0; lp_p[26] = 100.0; lp_p[27] = 0.0;
    let mut lp_out = vec![0.0f64; 70 * LP_OUT_STRIDE];
    let mut lp_sum = [0.0f64; 24];
    let n_lp = quote_lp_deposit(&mkt, &lp_p, &mut lp_out, &mut lp_sum);
    assert!(n_lp > 0 && lp_sum[0] == 1.0, "bid_ask deposit failed: n_lp={n_lp}");
    assert!(lp_sum[5] <= 10000.0 + 1e-6, "deployedX={} overspent tok_amt=10000.0", lp_sum[5]);
    assert!(lp_sum[6] <= 10.0 + 1e-6, "deployedY={} overspent sol_amt=10.0", lp_sum[6]);
    // Also verify with curve shape (1)
    lp_p[2] = 1.0;
    let n_curve = quote_lp_deposit(&mkt, &lp_p, &mut lp_out, &mut lp_sum);
    assert!(n_curve > 0 && lp_sum[0] == 1.0);
    assert!(lp_sum[5] <= 10000.0 + 1e-6, "curve deployedX={} overspent", lp_sum[5]);
    assert!(lp_sum[6] <= 10.0 + 1e-6, "curve deployedY={} overspent", lp_sum[6]);
    // Keep buf_m1 used cleanly
    assert_eq!(buf_m1.len(), BIN_ARRAY_LEN);
}

#[test]
fn test_settle_position_bins_unwedges_low_last_sup() {
    // P1-2: when 0 < last_sup < min_ext and m.sup >= min_ext, settle_position_bins must
    // reset checkpoints and update last_sup to m.sup so subsequent slots accrue fees.
    let lb = [4u8; 32];
    let buf_m1 = make_mock_bin_array(-1, 2, lb, 100);
    let mut mkt = vec![0.0f64; BINS_PER_ARRAY * MKT_BIN_STRIDE];
    let _ = decode_bin_array(&buf_m1, None, Some(&lb), Some(-1), 6, 9, Some(&mut mkt));

    let min_ext: f64 = 1000.0;
    let mut pos = vec![0.0f64; POS_BIN_STRIDE];
    pos[0] = -1.0;
    let (pq0, pq1, pq2) = pack_u128_triple(Q64);
    pos[5..8].copy_from_slice(&[pq0, pq1, pq2]);
    let (lq0, lq1, lq2) = pack_u128_triple(5_000_000_000 * Q64);
    pos[8..11].copy_from_slice(&[lq0, lq1, lq2]);
    // Set 0 < last_sup = 500 < min_ext = 1000
    let (ls0, ls1, ls2) = pack_u128_triple(500);
    pos[14..17].copy_from_slice(&[ls0, ls1, ls2]);

    let mut out1 = vec![0.0f64; POS_BIN_STRIDE];
    let mut sum1 = [0.0f64; 8];
    let rc1 = settle_position_bins(&pos, &mkt, &[101.0, 100.0, 0.0, 0.0, 0.001, 6.0, 9.0, min_ext], &mut out1, &mut sum1);
    assert_eq!(rc1, 1);
    // last_sup must now be updated to m.sup (500 * Q64 >> min_ext)
    let updated_sup = unpack_u128_triple(out1[14], out1[15], out1[16]);
    assert_eq!(updated_sup, 500 * Q64, "last_sup should be updated from 500 to m.sup");

    // Now advance feeGrowthY in bin -1 (last bin in array -1, index 69) and settle again on slot 102
    let mut buf_m1_next = buf_m1.clone();
    let off_m1 = BIN_OFFSET + 69 * BIN_SIZE;
    let new_fgy: u128 = 20 * Q64 + (1_000_000u128 << 64);
    buf_m1_next[off_m1 + 96..off_m1 + 112].copy_from_slice(&new_fgy.to_le_bytes());
    let mut mkt2 = vec![0.0f64; BINS_PER_ARRAY * MKT_BIN_STRIDE];
    let _ = decode_bin_array(&buf_m1_next, None, Some(&lb), Some(-1), 6, 9, Some(&mut mkt2));

    let mut out2 = vec![0.0f64; POS_BIN_STRIDE];
    let mut sum2 = [0.0f64; 8];
    let rc2 = settle_position_bins(&out1, &mkt2, &[102.0, 101.0, 0.0, 0.0, 0.001, 6.0, 9.0, min_ext], &mut out2, &mut sum2);
    assert_eq!(rc2, 1);
    assert!(sum2[4] > 0.0, "expected positive feeY accrual after unwedging, got {}", sum2[4]);
}

#[test]
fn test_token2022_max_fee_cap_partial_fill_and_lp_deposit() {
    // P1-5: partial fill with Token-2022 transfer fee bps=500 (5%) and maximumFee cap=1_000_000 raw (0.001 SOL).
    // Only 1 bin with small X liquidity so swap partially fills (~5 SOL net), where 5% would be 0.25 SOL >> 0.001 SOL cap.
    let lb = [5u8; 32];
    let mut buf0 = make_mock_bin_array(0, 2, lb, 100);
    // Zero out all bins except bin 0, and give bin 0 exactly 5_000_000_000 raw X (5000 X at px=0.001 => ~5 SOL)
    for j in 0..BINS_PER_ARRAY {
        let off = BIN_OFFSET + j * BIN_SIZE;
        let ax: u64 = if j == 0 { 5_000_000_000 } else { 0 };
        let ay: u64 = if j == 0 { 5_000_000_000 } else { 0 };
        buf0[off..off + 8].copy_from_slice(&ax.to_le_bytes());
        buf0[off + 8..off + 16].copy_from_slice(&ay.to_le_bytes());
    }
    let mut mkt = vec![0.0f64; BINS_PER_ARRAY * MKT_BIN_STRIDE];
    let _ = decode_bin_array(&buf0, None, Some(&lb), Some(0), 6, 9, Some(&mut mkt));

    let max_fee_y: u64 = 1_000_000; // 0.001 SOL
    let (mf_lo, mf_hi) = pack_u64_pair(max_fee_y);
    let mut sw_p = [0.0f64; 23];
    sw_p[0] = 0.0; sw_p[1] = 20.0; sw_p[2] = 50.0; sw_p[3] = 0.0; sw_p[4] = 0.001;
    sw_p[5] = 100.0; sw_p[6] = 6.0; sw_p[7] = 9.0; sw_p[8] = 10000.0;
    sw_p[19] = 500.0; sw_p[20] = mf_lo; sw_p[21] = mf_hi; // 5% fee on Y capped at 0.001 SOL
    let mut swept = vec![0.0f64; 64 * 6];
    let mut sw_sum = [0.0f64; 24];
    let n_sw = quote_spot_swap(&mkt, &sw_p, &mut swept, &mut sw_sum);
    assert_eq!(n_sw, 1);
    assert_eq!(sw_sum[0], 1.0);
    assert_eq!(sw_sum[2], 1.0, "expected partial fill");
    let w_in_raw = unpack_u64_pair(sw_sum[15], sw_sum[16]);
    let pool_in_h = swept[2];
    let pool_in_raw = (pool_in_h * 1e9).round() as u64;
    let tx_fee_raw = w_in_raw.saturating_sub(pool_in_raw);
    assert!(tx_fee_raw <= max_fee_y + 1, "partial fill tx_fee_raw={tx_fee_raw} exceeded max_fee_y={max_fee_y}");

    // Also test quote_lp_deposit budget cap: 10 SOL with 5% fee capped at 0.001 SOL -> deployedY ~ 9.999 SOL (not 9.5 SOL!)
    let mut lp_p = [0.0f64; 28];
    lp_p[..23].copy_from_slice(&sw_p);
    lp_p[0] = 0.0; lp_p[1] = 0.0; lp_p[2] = 0.0;
    lp_p[23] = 10.0; lp_p[24] = 0.0; lp_p[25] = 0.0; lp_p[26] = 100.0; lp_p[27] = 0.0;
    let mut lp_out = vec![0.0f64; 70 * LP_OUT_STRIDE];
    let mut lp_sum = [0.0f64; 24];
    let n_lp = quote_lp_deposit(&mkt, &lp_p, &mut lp_out, &mut lp_sum);
    assert_eq!(n_lp, 1);
    assert!(lp_sum[6] > 9.99, "expected capped fee (~9.999 SOL deployed), got {}", lp_sum[6]);
}

#[test]
fn test_eval_candidates_core_c_alloc_prefilters_before_ranking() {
    // P0-3: passing Some(&CAllocCtx) into eval_candidates_core rejects candidates that fail
    // prop_share_u128 (e.g. missing bin at offset +/- 3) BEFORE ranking, so width=2 wins over width=4/8.
    use dlmm_core::engine::{
        build_candidates_for_mode, eval_candidates_core, gen_paper_fops, CAllocCtx, EvalInput,
        EvalOutput, EvalScalars, PlanCandidate, PriceWin, ScenMeta,
    };
    let mut cfg = [0.0f64; 37];
    cfg[0] = 1.0; cfg[1] = 100.0; cfg[2] = 0.65; cfg[3] = 2e5; cfg[4] = 1.0; cfg[5] = 6.0;
    cfg[6] = 0.6; cfg[7] = 0.1; cfg[8] = 0.002; cfg[9] = 120.0; cfg[10] = 8.0; cfg[11] = 30.0;
    cfg[12] = 120.0; cfg[13] = 0.5; cfg[14] = 0.2; cfg[15] = 0.45; cfg[16] = 0.95; cfg[17] = 0.005;
    cfg[18] = 0.005; cfg[19] = 10.0; cfg[20] = 80.0; cfg[21] = 0.05; cfg[22] = 8.0; cfg[23] = 480.0;
    let ec = EngineCfg::from_c_slice(&cfg);
    let pw = PriceWin::new(1.0, 100.0, 0);
    let pool = PoolView::Slice { base_id: -12, ext: &[100.0; 25], blocked: Some(&[0u8; 25]) };
    let mut fops = [Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut smeta = [ScenMeta::default(); 5];
    gen_paper_fops(&ec, &pw, 0, 1000.0, Some(150.0), Some(240.0), 0, 0.02, None, &pool, &mut fops, &mut smeta);
    let mut plans = [PlanCandidate::default(); 96];
    let k_cnt = build_candidates_for_mode(0, false, false, 5.0, 5.0, 1.0, false, 0, 0, &mut plans);
    let eval_inp = EvalInput {
        c: &ec, eval_c: &ec, pw: &pw, mid0: 0,
        base_sc: EvalScalars { wx: 5.0, wy: 5.0, pfx: 0.0, pfy: 0.0, efx: 0.0, efy: 0.0, cost: 0.0, turnover: 0.0, reb_turn: 0.0, rebalances: 0, last_act_t: -1e12, init_nav: 10.0, ext_flows: 0.0 },
        sbins: &[], base_x: 5.0, base_y: 5.0, bal_x: 5.0, bal_y: 5.0, base_nav: 10.0,
        last_t: 1000.0, m_t: 1000.0, ref_px: 1.0, ref_valid: true, ref_exp: 1120.0,
        has_depth: true, depth: 50.0, paper: true, reg: 0, fm: 0, prev_reg: 0,
        margin: 0.001, eff_cd: 120.0, rep_blocked: false, ar: ActiveRaw::default(), pool: &pool,
        s1_adm: [true; 5], s1_tb: [false; 5], s1_ta: [false; 5], plans: &plans[..k_cnt],
    };
    // Populate raw_bins ONLY for bins -2..=2 (missing +/-3..+/-8) so width=4 and width=8 MUST fail check_c_alloc!
    let mut raw_bins = [0u64; 33 * 5];
    let base = -16i32;
    for bid in -2..=2i32 {
        let o = ((bid - base) as usize) * 5;
        raw_bins[o] = if bid >= 0 { 100_000_000 } else { 0 };
        raw_bins[o + 1] = if bid <= 0 { 100_000_000 } else { 0 };
        raw_bins[o + 2] = 0;
        raw_bins[o + 3] = 500; // sup = 500 * Q64
        raw_bins[o + 4] = 7; // exists | ok2 | ok4
    }
    let alloc_u64 = [5_000_000u64, 5_000_000, 1_000_000, 2_000, 100_000_000];
    let c_alloc = CAllocCtx { aid: 0, dx: 6, dy: 6, alloc_u64: &alloc_u64, raw_base_id: base, raw_len: 33, raw_bins: &raw_bins };
    let mut rej_map = [0i32; 1024];
    let mut eval_out = EvalOutput { rej_map: Some(&mut rej_map), ..EvalOutput::default_none() };
    eval_candidates_core(&eval_inp, &fops, &smeta, None, Some(&c_alloc), &mut eval_out);
    let sel_idx = eval_out.sel_idx;
    drop(eval_out);
    assert!(rej_map[502] > 0, "expected width=4/8 candidates to be rejected with code 502 before ranking");
    if sel_idx > 0 {
        let sel_pl = plans[sel_idx as usize];
        assert_eq!(sel_pl.width, 2, "selected candidate must have width=2 (valid under CAllocCtx), got width={}", sel_pl.width);
    }
}
