"""Tier 2 E2E Boundary & Corner Case tests for Python/C/GPU Research Engine.

Covers exact numerical, integer-width, time-window, concurrency, and cache bounds:
- 0.3 at 6 decimals (300000 raw) & >2^53 18-decimal values
- dx=18 vs dx=19 vs dx=-1 bounds
- 18.45 & 100.0 tokens at 18 decimals (> 2^64)
- s == 0 exact boundary, share * 10 == s vs share * 10 == s + 1
- fast_price underflow (0.0) and overflow (Inf) extremes
- Q128 fee increments smaller than float64 ULP precision
- High-cadence (>160 snapshots inside 1800s) SLOW_BLEED_STRESS window boundary (1790s vs 1810s)
- Multi-threaded concurrent _c_kernel calls + >16 segment LRU cache eviction bound
"""

from __future__ import annotations

import math
from pathlib import Path
import sys
import threading
from typing import Any
import unittest

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from tests.e2e.python.helpers import (
    Q64,
    U64_MAX,
    bin_price_q64,
    human_price_from_q64,
    load_a100_modules,
    make_bins_around,
    make_paper_state,
    make_segment,
    make_snapshot,
)


class Tier2BoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mods = load_a100_modules()

    def test_0_3_at_6_decimals_exact_human_and_proportional_snap(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger

        # 0.3 * 1e6 = 300000; exact binary rational scaled_float(0.3, 6) = 299999
        self.assertEqual(ld.scaled_float(0.3, 6), 299999)
        hx = e._exact_human(300000, 6)
        self.assertGreaterEqual(ld.scaled_float(hx, 6), 300000)

        # Snap active bin with raw xRaw=300000, yRaw=300000 at 6 decimals
        raw_info = {"xRaw": 300000, "yRaw": 300000, "decimalsX": 6, "decimalsY": 6}
        sx, sy = e._snap_active_bin_integer(0.3, 0.3, raw_info)
        self.assertGreater(sx, 0.0)
        self.assertGreater(sy, 0.0)
        rx, ry = ld.scaled_float(sx, 6), ld.scaled_float(sy, 6)
        b0 = self.mods.warehouse.BinState(0, 300000 * 20, 300000 * 20, Q64, 100 * Q64, 0, 0, 2)
        # Must not fail proportional_share
        alloc = ld.proportional_share(b0, rx, ry, 0, max_bin_share=0.1)
        self.assertGreater(alloc.share_raw, 0)

    def test_over_2_pow_53_18_decimal_round_trip(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger

        raw_x = (1 << 53) + 1234567
        raw_y = (1 << 53) + 7654321
        hx = e._exact_human(raw_x, 18)
        self.assertGreaterEqual(ld.scaled_float(hx, 18), raw_x)

        raw_info = {"xRaw": raw_x, "yRaw": raw_y, "decimalsX": 18, "decimalsY": 18}
        act_x = raw_x / (10 ** 18)
        act_y = raw_y / (10 ** 18)
        sx, sy = e._snap_active_bin_integer(act_x, act_y, raw_info)
        self.assertGreater(sx, 0.0)
        self.assertGreater(sy, 0.0)
        rx, ry = ld.scaled_float(sx, 18), ld.scaled_float(sy, 18)
        self.assertLessEqual(abs(rx * raw_y - ry * raw_x), max(raw_x, raw_y))

    def test_decimal_bounds_dx18_vs_dx19_vs_dx_neg1(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger
        LedgerError = ld.LedgerError

        # dx=18 succeeds; dx=19 and dx=-1 fail cleanly
        self.assertEqual(ld.scaled_float(1.0, 18), 10 ** 18)
        with self.assertRaises(LedgerError):
            ld.scaled_float(1.0, 19)
        with self.assertRaises(LedgerError):
            ld.scaled_float(1.0, -1)

        # C kernel decide() with activeBinRaw dx=18 vs dx=19 vs dx=-1
        for dx_val, should_allow_mid in ((18, True), (19, False), (-1, False)):
            s, c = make_paper_state(
                self.mods,
                [1.0, 1.01, 0.99, 1.0, 1.0],
                meme=2.0,
                sol=10.0,
                exit_depth=50.0,
                flow_sol=100.0,
                pool_bins_liq=200.0,
                active_bin_raw={
                    "xRaw": 10 ** 18,
                    "yRaw": 10 ** 9,
                    "decimalsX": dx_val,
                    "decimalsY": 9,
                },
                active_bin_ratio=0.5,
            )
            dec = e.decide(s, c, mode="curve", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
            open_cands = [cand for cand in dec["candidates"] if cand["action"]["type"] == "OPEN"]
            self.assertGreater(len(open_cands), 0)
            if should_allow_mid:
                feas_open = [cand for cand in open_cands if cand.get("feasible")]
                self.assertGreater(len(feas_open), 0)
                for cand in feas_open:
                    self.assertTrue(math.isfinite(cand["utility"]))
                    alloc = cand.get("allocation")
                    if alloc is None and "_c_bins" in cand:
                        bk = cand["_c_bins"]
                        alloc = [{"id": int(bk[i, 0]), "x": float(bk[i, 1]), "y": float(bk[i, 2])} for i in range(cand["_c_nbins"])]
                    mid_bins = [row for row in (alloc or ()) if row["id"] == 0]
                    self.assertEqual(len(mid_bins), 1)
                    self.assertGreater(mid_bins[0]["x"], 0.0)
                    self.assertGreater(mid_bins[0]["y"], 0.0)
            else:
                self.assertTrue(
                    all(not cand.get("feasible") and cand.get("reason") == "INVALID_RESEARCH_AMOUNT" for cand in open_cands),
                    f"Expected INVALID_RESEARCH_AMOUNT for dx={dx_val}, got {open_cands}",
                )

    def test_18_decimals_over_u64_max_18_45_and_100_tokens(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger
        LedgerError = ld.LedgerError

        # scaled_float overflow boundary at 18 decimals (U64_MAX / 10^18 ~= 18.446744)
        self.assertLessEqual(ld.scaled_float(18.44, 18), U64_MAX)
        for bad_amt in (18.45, 100.0):
            with self.assertRaises(LedgerError):
                ld.scaled_float(bad_amt, 18)

        # replay_segment_exact where fee growth pushes avail_wx > 2^64 at 18 decimals
        BinState = self.mods.warehouse.BinState
        unit_x = 10 ** 18
        unit_y = 10 ** 9
        snaps = []
        for idx in range(8):
            aid = 1 if idx % 2 else 0
            fee_x_map = {bid: idx * (4 * 10 ** 15) * Q64 for bid in range(-12, 13)}
            bins: dict[int, Any] = {}
            for bid in range(aid - 12, aid + 13):
                pq64 = max(1, int(round(2.0 * (1.01 ** bid) * (10.0 ** (9 - 18)) * Q64)))
                hp = human_price_from_q64(pq64, 18, 9)
                if bid < aid:
                    ax, ay = 0, int(20.0 * unit_y)
                elif bid > aid:
                    ax, ay = max(1, int((20.0 / hp) * unit_x)), 0
                else:
                    ax = max(1, int((10.0 / hp) * unit_x))
                    ay = int(10.0 * unit_y)
                bins[bid] = BinState(bid, ax, ay, pq64, 500 * Q64, fee_x_map.get(bid, 0), 0, 2, None, None, None)
            p_h = human_price_from_q64(bins[aid].price_q64_raw, 18, 9)
            snaps.append(
                make_snapshot(
                    self.mods,
                    2000 + idx * 10,
                    2000 + idx * 30,
                    aid,
                    bins,
                    decimals_x=18,
                    decimals_y=9,
                    price_human=p_h,
                    exit_depth_y=200.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        anchor_pq64 = max(1, int(round(2.0 * (10.0 ** -9) * Q64)))
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=18, decimals_y=9)
        res = e.replay_segment_exact(
            seg,
            cfg_overrides={
                "anchorPrice": human_price_from_q64(anchor_pq64, 18, 9),
                "executionDelaySeconds": 0,
                "cooldownSeconds": 0,
                "maxInventoryTokens": 10000.0,
                "maxLossSol": 200.0,
                "maxTurnoverSol": 500.0,
            },
            mode="adaptive",
            initial_quote_y=60.0,
            entry="holding",
        )
        self.assertTrue(math.isfinite(res.final_nav_y))
        self.assertGreater(res.entries, 0)
        self.assertGreater(res.active_lp_pct, 0.0)
        self.assertGreaterEqual(res.gross_fee_y, 10.0)
        self.assertEqual(res.rejection_counts.get("EXACT_BUDGET_EXCEEDED", 0), 0)
        self.assertEqual(res.rejection_counts.get("RAW_AMOUNT_OVERFLOW", 0), 0)

        # C snap_active_bin_int with act_x >= 18.45 and 100.0 at 18 decimals (clean U64_MAX guard without UB)
        for meme_amt in (18.45, 100.0):
            s, c = make_paper_state(
                self.mods,
                [1.0, 1.005, 0.995, 1.0, 1.0],
                meme=meme_amt * 10.0,
                sol=meme_amt * 20.0,
                exit_depth=5000.0,
                flow_sol=100000.0,
                pool_bins_liq=10000.0,
                cfg_overrides={
                    "maxInventoryTokens": 10000.0,
                    "maxLossSol": 2000.0,
                    "maxTurnoverSol": 10000.0,
                    "feeBps": 300,
                    "executionDelaySeconds": 0,
                },
                active_bin_raw={
                    "xRaw": 10 * unit_x,
                    "yRaw": 10 * unit_y,
                    "decimalsX": 18,
                    "decimalsY": 9,
                },
                active_bin_ratio=0.5,
            )
            dec = e.decide(s, c, mode="curve", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
            self.assertEqual(dec["action"]["type"], "OPEN")
            sel = dec.get("selected")
            self.assertIsNotNone(sel)
            self.assertTrue(math.isfinite(sel["utility"]))
            alloc = sel.get("allocation") or []
            self.assertGreater(len(alloc), 0)
            mid_rows = [b for b in alloc if b["id"] == 0]
            self.assertTrue(not mid_rows or (mid_rows[0]["x"] == 0.0 and mid_rows[0]["y"] == 0.0))

    def test_s_zero_and_share_10_vs_s_boundaries(self) -> None:
        ld = self.mods.ledger
        LedgerError = ld.LedgerError
        BinState = self.mods.warehouse.BinState

        # Exact boundary: share = 10 * Q64; s = 100 * Q64 (share*10 == s) vs s = 99 * Q64 + (10*Q64 - 1)?
        # Specifically: share = 10, s = 100 -> share*10 == s (allowed); s = 99 -> share*10 == s + 1 (rejected)
        b_exact = BinState(-1, 0, 1_000_000_000, Q64, 100, 0, 0, 2)
        b_over1 = BinState(-1, 0, 1_000_000_000, Q64, 99, 0, 0, 2)
        b_zero = BinState(-1, 0, 0, Q64, 0, 0, 0, 2)

        px, py = ld.principal_for_shares({-1: b_exact}, [(-1, 10)])
        self.assertEqual((px, py), (0, 100_000_000))

        with self.assertRaises(LedgerError):
            ld.principal_for_shares({-1: b_over1}, [(-1, 10)])

        with self.assertRaises(LedgerError):
            ld.principal_for_shares({-1: b_zero}, [(-1, 10)])

        # PaperLedger.update_on_snapshot must handle s=0 and share*10 == s+1 via L_i fallback (never freeze)
        bins0 = make_bins_around(self.mods, 0, liq_sol_per_bin=40.0, supply_mult=500)
        iy, ix = ld.scaled_float(10.0, 9), ld.scaled_float(5.0, 6)
        ledger = ld.PaperLedger(6, 9, ix, iy, ix, iy, 15.0)
        ledger.apply_action(
            "OPEN",
            bins0,
            0,
            bins0[0].price_q64_raw,
            1000,
            0.002,
            1.0,
            0.1,
            8,
            30.0,
            planned_bins=[{"id": -1, "x": 0.0, "y": 2.0}, {"id": 1, "x": 2.0, "y": 0.0}],
        )
        open_px, open_py = ledger.principal_x_raw, ledger.principal_y_raw

        # Price moves to active_id = -4; bin -1 has s == 0, bin 1 has share*10 == s + 1 (just over 10%)
        sh_bin1 = next(sh for bid, sh in ledger.shares if bid == 1)
        s_over1 = sh_bin1 * 10 - 1
        bins1 = make_bins_around(self.mods, -4, liq_sol_per_bin=40.0, supply_mult=500, empty_bins={-1})
        b1_orig = bins1[1]
        bins1[1] = BinState(1, b1_orig.amount_x_raw, b1_orig.amount_y_raw, b1_orig.price_q64_raw, s_over1, 0, 0, 2)

        ledger.update_on_snapshot(bins0, bins1)
        # Bin -1 moved above active_id=-4 => converted from Y into X via constant-sum L_i
        self.assertLess(ledger.principal_y_raw, open_py)
        self.assertGreater(ledger.principal_x_raw, open_px)

    def test_fast_price_underflow_and_overflow_extremes(self) -> None:
        e = self.mods.engine
        # 1) Overflow extreme: mid > 16384 and fast_price -> +Inf => SCENARIO_NUMERIC_INVALID
        s_ov, c_ov = make_paper_state(
            self.mods,
            [1.77e308] * 5,
            meme=1e-308,
            sol=10.0,
            exit_depth=50.0,
            flow_sol=50.0,
            pool_bins_liq=100.0,
            cfg_overrides={"anchorPrice": 1.7e200, "binStepBps": 100},
        )
        dec_ov = e.decide(s_ov, c_ov, mode="adaptive", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
        self.assertTrue(
            any(cand.get("reason") == "SCENARIO_NUMERIC_INVALID" for cand in dec_ov["candidates"]),
            f"Expected SCENARIO_NUMERIC_INVALID for overflow, got {[cand.get('reason') for cand in dec_ov['candidates']]}",
        )
        for cand in dec_ov["candidates"]:
            if cand["action"]["type"] in ("OPEN", "REPOSITION") and cand.get("feasible"):
                self.assertTrue(math.isfinite(cand["utility"]))
        if dec_ov.get("selected") is not None:
            self.assertTrue(math.isfinite(dec_ov["selected"]["utility"]))

        # 2a) Underflow LUT-bypass: mid < -16384 with positive fast_price => OPEN succeeds cleanly
        s_un, c_un = make_paper_state(
            self.mods,
            [1e-300] * 4,
            meme=1e295,
            sol=10.0,
            flow_sol=1000.0,
            pool_bins_liq=100.0,
            cfg_overrides={
                "anchorPrice": 1e-180,
                "binStepBps": 150,
                "maxInventoryTokens": 1e300,
                "feeBps": 200,
                "executionDelaySeconds": 0,
            },
        )
        dec_un = e.decide(s_un, c_un, mode="adaptive", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
        self.assertEqual(dec_un["action"]["type"], "OPEN")
        self.assertIsNotNone(dec_un.get("selected"))
        self.assertTrue(math.isfinite(dec_un["selected"]["utility"]))

        # 2b) Extreme underflow: fast_price -> 0.0 => SCENARIO_NUMERIC_INVALID, zero non-finite feasible
        s_u0, c_u0 = make_paper_state(
            self.mods,
            [1e-300] * 4,
            meme=1e295,
            sol=10.0,
            flow_sol=200.0,
            pool_bins_liq=100.0,
            cfg_overrides={
                "anchorPrice": 1e-180,
                "binStepBps": 100_000_000,
                "maxInventoryTokens": 1e300,
                "feeBps": 150,
                "executionDelaySeconds": 0,
            },
        )
        dec_u0 = e.decide(s_u0, c_u0, mode="adaptive", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
        self.assertTrue(
            any(cand.get("reason") == "SCENARIO_NUMERIC_INVALID" for cand in dec_u0["candidates"]),
            f"Expected SCENARIO_NUMERIC_INVALID for underflow->0.0, got {[cand.get('reason') for cand in dec_u0['candidates']]}",
        )
        for cand in dec_u0["candidates"]:
            if cand["action"]["type"] in ("OPEN", "REPOSITION") and cand.get("feasible"):
                self.assertTrue(math.isfinite(cand["utility"]))

    def test_q128_fee_increment_below_float64_ulp(self) -> None:
        gs = self.mods.gpu_sweep
        # 1 << 125 has float64 ULP = 2^(125-53) = 2^72 = 256 * Q64 (half-ULP = 128 * Q64).
        # Total increment over 12 steps = 11 * 8 * Q64 = 88 * Q64 < 128 * Q64 -> zero in float64 diff.
        base_fg = 1 << 125
        snaps = []
        for idx in range(12):
            fee_y_map = {bid: base_fg + idx * (8 * Q64) for bid in range(-10, 11)}
            bins = make_bins_around(self.mods, 0, liq_sol_per_bin=15.0, fee_y_map=fee_y_map)
            snaps.append(make_snapshot(self.mods, 3000 + idx, 30000 + idx * 30, 0, bins, flow_y=250.0, fee_bps=150.0))
        seg = make_segment(self.mods, snaps)
        rows = gs.screen_configs_gpu([seg], [{}], initial_quote_y=10.0, entry="holding", device="cpu")
        self.assertGreater(rows[0]["screenTrainActiveLpPct"], 0.0)
        self.assertGreater(rows[0]["screenTrainFeesY"], 0.0)

    def test_high_cadence_1800s_slow_bleed_window_boundary(self) -> None:
        e = self.mods.engine
        p_base = human_price_from_q64(bin_price_q64(0, 100), 6, 9)

        # Case A: 200 snapshots (> 160!), -10.5% drop concentrated in idx=0..35 then flat for idx=36..199 (1791s <= 1800s) -> MUST trigger STRESS at end
        snaps_in = []
        for idx in range(200):
            t = 10000 + idx * 9  # span = 1791s <= 1800s
            p = p_base * (1.0 - 0.105 * min(idx, 35) / 35.0)
            aid = int(round(math.log(p / p_base) / math.log(1.01)))
            bins = make_bins_around(self.mods, aid)
            snaps_in.append(make_snapshot(self.mods, 4000 + idx, t, aid, bins, price_human=p))
        seg_in = make_segment(self.mods, snaps_in)
        res_in = e.replay_segment_exact(
            seg_in,
            cfg_overrides={"anchorPrice": p_base, "executionDelaySeconds": 0},
            mode="adaptive",
        )
        self.assertEqual(res_in.step_logs[-1]["regime"], "STRESS")

        # Case B: Peak at t=10000, then flat at 0.89*p_base from t=10050..12200 (>1800s after peak)
        # Once t > 11850, the old peak is > 1800s ago -> regime must recover from STRESS!
        snaps_out = []
        for idx in range(220):
            t = 10000 + idx * 10
            # Early peak at idx=0 (t=10000), settles at p_low by idx=10 (t=10100) and stays flat through t=12190
            p = p_base if idx == 0 else p_base * 0.89
            aid = 0 if idx == 0 else -12
            bins = make_bins_around(self.mods, aid)
            snaps_out.append(make_snapshot(self.mods, 4500 + idx, t, aid, bins, price_human=p))
        seg_out = make_segment(self.mods, snaps_out)
        res_out = e.replay_segment_exact(
            seg_out,
            cfg_overrides={"anchorPrice": p_base, "executionDelaySeconds": 0},
            mode="adaptive",
        )
        # Final step (t=12190, peak was 2190s ago) must NOT be classified as STRESS
        self.assertNotEqual(res_out.step_logs[-1]["regime"], "STRESS")

    def test_multithreaded_c_kernel_and_precomp_cache_eviction_bound(self) -> None:
        e = self.mods.engine
        errors: list[Exception] = []
        results_by_tid: dict[int, float] = {}
        lock = threading.Lock()

        def run_worker(tid: int) -> None:
            try:
                fsteps = 4 + (tid % 5)
                s, c = make_paper_state(
                    self.mods,
                    [1.0, 1.005, 0.995, 1.002, 1.0],
                    meme=2.0,
                    sol=10.0,
                    exit_depth=50.0,
                    flow_sol=1500.0,
                    pool_bins_liq=200.0,
                    cfg_overrides={"forecastSteps": fsteps, "feeBps": 200, "executionDelaySeconds": 0},
                )
                dec = e.decide(s, c, mode="adaptive", allow_acquire_sol=False, _use_c=True, _compact_candidates=True)
                self.assertEqual(dec["action"]["type"], "OPEN")
                sel = dec.get("selected")
                self.assertIsNotNone(sel)
                u = float(sel["utility"])
                if not math.isfinite(u):
                    raise ValueError(f"Non-finite utility {u}")
                with lock:
                    results_by_tid[tid] = u
            except Exception as exc:
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=run_worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(results_by_tid), 8)

        # > 16 segments eviction bound (retain segment refs so id(seg) entries remain distinct)
        e._SEG_PRECOMP_CACHE.clear()
        bins = make_bins_around(self.mods, 0)
        segs = []
        for seg_idx in range(24):
            snaps = [make_snapshot(self.mods, 5000 + seg_idx * 10 + j, 50000 + j * 15, 0, bins) for j in range(3)]
            seg = make_segment(self.mods, snaps, segment_id=seg_idx)
            segs.append(seg)
            e.replay_segment_exact(seg, mode="no_lp", initial_quote_y=10.0, record_steps=False)
        self.assertGreater(len(e._SEG_PRECOMP_CACHE), 0)
        self.assertLessEqual(len(e._SEG_PRECOMP_CACHE), 16)


if __name__ == "__main__":
    unittest.main()
