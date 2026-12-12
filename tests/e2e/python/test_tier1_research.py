"""Tier 1 E2E Feature Coverage tests for Python/C/GPU Research Engine.

Covers:
- P0-6b: C kernel bounds (`0 <= dx, dy <= 18`), u128 `(lo, hi)` `avail_wx`/`avail_wy`,
  non-finite `fast_price` rejection (`SCENARIO_NUMERIC_INVALID`).
- P0-7a/b: Stage 2 `PaperLedger` & `replay_segment_exact` constant-sum L_i fallback,
  model/ledger sync, safe `sbins.get(aid)`, and Stage 1 `gpu_sweep.py` constant-sum fallback.
- P1-6a: `gpu_sweep.py` HOLD utility comparison, 5-way `bidCap`, exact int u128 fee diff,
  CUDA-safe multiprocessing.
- P1-6b: Timestamp-based 1800s history retention + `_bleedBuckets` + `use_c_fc` fallback.
- P2-Research: `PaperLedger` `last_fee_bins` across single-frame warning, thread-safe
  `_SCRATCH_POOL` & bounded LRU `_SEG_PRECOMP_CACHE`, `diagnostics.py` O01 alignment.
"""

from __future__ import annotations

import math
from pathlib import Path
import sys
import threading
import types
from typing import Any
import unittest
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from tests.e2e.python.helpers import (
    DEFAULT_POOL,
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


class Tier1ResearchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mods = load_a100_modules()

    # ------------------------------------------------------------------
    # P0-6b: C kernel decimal bounds, u128 balances, non-finite price
    # ------------------------------------------------------------------

    def test_p0_6b_c_kernel_decimal_bounds_reject_dx19_no_oob(self) -> None:
        e = self.mods.engine
        LedgerError = self.mods.ledger.LedgerError

        # 1a) Control: dx=18 permits active-bin deployment with bin id=0 x>0, y>0
        s_ok, c_ok = make_paper_state(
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
                "decimalsX": 18,
                "decimalsY": 9,
            },
            active_bin_ratio=0.5,
        )
        dec_ok = e.decide(
            s_ok,
            c_ok,
            mode="curve",
            allow_acquire_sol=False,
            _use_c=True,
            _compact_candidates=True,
        )
        ok_open = [c for c in dec_ok["candidates"] if c.get("feasible") and c["action"]["type"] == "OPEN"]
        self.assertGreater(len(ok_open), 0)
        for cand in ok_open:
            self.assertTrue(math.isfinite(cand["utility"]))
            alloc = cand.get("allocation")
            if alloc is None and "_c_bins" in cand:
                bk = cand["_c_bins"]
                alloc = [{"id": int(bk[i, 0]), "x": float(bk[i, 1]), "y": float(bk[i, 2])} for i in range(cand["_c_nbins"])]
            mid_bins = [row for row in (alloc or ()) if row["id"] == 0]
            self.assertEqual(len(mid_bins), 1)
            self.assertGreater(mid_bins[0]["x"], 0.0)
            self.assertGreater(mid_bins[0]["y"], 0.0)

        # 1b) Direct decide() with activeBinRaw having decimalsX=19
        # Must NOT OOB-read POW10_U128[19] and must reject OPEN via INVALID_RESEARCH_AMOUNT.
        s, c = make_paper_state(
            self.mods,
            [1.0, 1.01, 0.99, 1.0, 1.0],
            meme=2.0,
            sol=10.0,
            exit_depth=50.0,
            flow_sol=100.0,
            pool_bins_liq=200.0,
            active_bin_raw={
                "xRaw": 10 ** 19,
                "yRaw": 10 ** 9,
                "decimalsX": 19,
                "decimalsY": 9,
            },
            active_bin_ratio=0.5,
        )
        dec = e.decide(
            s,
            c,
            mode="curve",
            allow_acquire_sol=False,
            _use_c=True,
            _compact_candidates=True,
        )
        self.assertIn("candidates", dec)
        open_cands = [cand for cand in dec["candidates"] if cand["action"]["type"] == "OPEN"]
        self.assertGreater(len(open_cands), 0)
        self.assertTrue(
            all(not cand.get("feasible") and cand.get("reason") == "INVALID_RESEARCH_AMOUNT" for cand in open_cands),
            f"Expected INVALID_RESEARCH_AMOUNT for dx=19 OPEN candidates, got {open_cands}",
        )

        # 2) replay_segment_exact with decimals_x=19 must reject cleanly via LedgerError
        b0 = make_bins_around(self.mods, 0, decimals_x=18, decimals_y=9)
        b1 = make_bins_around(self.mods, 0, decimals_x=18, decimals_y=9)
        seg_bad = make_segment(
            self.mods,
            [
                make_snapshot(self.mods, 100, 1000, 0, b0, decimals_x=19, decimals_y=9, price_human=1.0),
                make_snapshot(self.mods, 110, 1015, 0, b1, decimals_x=19, decimals_y=9, price_human=1.0),
            ],
            decimals_x=19,
            decimals_y=9,
        )
        with self.assertRaises(LedgerError):
            e.replay_segment_exact(seg_bad, mode="adaptive", initial_quote_y=10.0)

    def test_p0_6b_u128_avail_balance_18_decimals_over_u64_max(self) -> None:
        e = self.mods.engine
        BinState = self.mods.warehouse.BinState
        # initial_quote_y=60.0, entry="holding" at price ~2.0 => ix_raw = 15 * 10^18, iy_raw = 30 * 10^9.
        # Huge fee_x growth adds > 5 * 10^18 pending_fee_x_raw so avail_wx > U64_MAX.
        snaps = []
        unit_x = 10 ** 18
        unit_y = 10 ** 9
        for idx in range(10):
            aid = 1 if idx % 2 else 0
            fee_x_map = {bid: idx * (3 * 10 ** 15) * Q64 for bid in range(-12, 13)}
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
            pq64_aid = bins[aid].price_q64_raw
            p_h = human_price_from_q64(pq64_aid, 18, 9)
            snaps.append(
                make_snapshot(
                    self.mods,
                    1000 + idx * 10,
                    1000 + idx * 30,
                    aid,
                    bins,
                    bin_step=100,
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

        # Also test C active-bin snapping when act_x * 10^18 > U64_MAX (e.g. > 18.45 tokens at 18 dec)
        s, c = make_paper_state(
            self.mods,
            [1.0, 1.005, 0.995, 1.0, 1.0],
            meme=200.0,
            sol=400.0,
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
        dec = e.decide(
            s,
            c,
            mode="curve",
            allow_acquire_sol=False,
            _use_c=True,
            _compact_candidates=True,
        )
        self.assertEqual(dec["action"]["type"], "OPEN")
        sel = dec.get("selected")
        self.assertIsNotNone(sel)
        self.assertTrue(math.isfinite(sel["utility"]))
        alloc = sel.get("allocation") or []
        self.assertGreater(len(alloc), 0)
        mid_rows = [b for b in alloc if b["id"] == 0]
        self.assertTrue(not mid_rows or (mid_rows[0]["x"] == 0.0 and mid_rows[0]["y"] == 0.0))

    def test_p0_6b_nonfinite_fast_price_rejected_no_nan_feasible(self) -> None:
        e = self.mods.engine
        # Choose anchorPrice and p0 so bin_id > LUT_HALF (16384) and mid + k overflows IEEE-754 float64
        s, c = make_paper_state(
            self.mods,
            [1.77e308] * 5,
            meme=1e-308,
            sol=10.0,
            exit_depth=50.0,
            flow_sol=50.0,
            pool_bins_liq=100.0,
            cfg_overrides={"anchorPrice": 1.7e200, "binStepBps": 100},
        )
        dec = e.decide(
            s,
            c,
            mode="adaptive",
            allow_acquire_sol=False,
            _use_c=True,
            _compact_candidates=True,
        )
        self.assertTrue(
            any(cand.get("reason") == "SCENARIO_NUMERIC_INVALID" for cand in dec["candidates"]),
            f"Expected SCENARIO_NUMERIC_INVALID candidate, got reasons={[cand.get('reason') for cand in dec['candidates']]}",
        )
        for cand in dec["candidates"]:
            if cand["action"]["type"] in ("OPEN", "REPOSITION"):
                if cand.get("feasible"):
                    self.assertTrue(math.isfinite(cand["utility"]), f"NaN/Inf feasible candidate: {cand}")
                    self.assertTrue(math.isfinite(cand["expectedFee"]))
                else:
                    self.assertIn("reason", cand)
                    self.assertNotEqual(cand["reason"], "")

        # Verify no NaN utility in selected candidate
        sel = dec.get("selected")
        if sel is not None:
            self.assertTrue(math.isfinite(sel["utility"]))

    # ------------------------------------------------------------------
    # P0-7a/b: Stage 2 & Stage 1 Empty-Bin Constant-Sum Conservation
    # ------------------------------------------------------------------

    def test_p0_7a_paper_ledger_constant_sum_fallback_on_empty_and_over_share(self) -> None:
        PaperLedger = self.mods.ledger.PaperLedger
        scaled_float = self.mods.ledger.scaled_float

        bins0 = make_bins_around(self.mods, 0, bin_step=100, decimals_x=6, decimals_y=9, liq_sol_per_bin=40.0, supply_mult=500)
        iy = scaled_float(10.0, 9)
        ix = scaled_float(5.0, 6)
        ledger = PaperLedger(6, 9, ix, iy, ix, iy, 15.0)
        planned = [
            {"id": -1, "x": 0.0, "y": 2.0},
            {"id": 1, "x": 2.0, "y": 0.0},
        ]
        res = ledger.apply_action(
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
            planned_bins=planned,
        )
        self.assertEqual(res["status"], "CONFIRMED")
        open_px, open_py = ledger.principal_x_raw, ledger.principal_y_raw
        self.assertGreater(open_px, 0)
        self.assertGreater(open_py, 0)

        # Snapshot 1: external LP drains bin -1 completely (s == 0) and drains 95% of bin 1 (share*10 > s),
        # while price moves DOWN so active_id = -5 (bin -1 is now ABOVE active_id -> converted to X!).
        bins1 = make_bins_around(
            self.mods,
            -5,
            bin_step=100,
            decimals_x=6,
            decimals_y=9,
            liq_sol_per_bin=40.0,
            supply_mult=20,  # tiny remaining supply => share * 10 > s on bin 1!
            empty_bins={-1},  # s == 0 on bin -1!
        )
        ledger.update_on_snapshot(bins0, bins1)
        # Must NOT freeze principal at (open_px, open_py)!
        # Bin -1 (now > active_id=-5) converts from Y into X via constant-sum L_i,
        # so principal_y_raw drops (no longer frozen at 2.0 SOL!) and principal_x_raw increases.
        self.assertLess(ledger.principal_y_raw, open_py)
        self.assertGreater(ledger.principal_x_raw, open_px)

        # Closing must release the updated fallback principal, not stale frozen principal
        close_res = ledger.apply_action(
            "REMOVE_AND_HOLD",
            bins1,
            -5,
            bins1[-5].price_q64_raw,
            1015,
            0.002,
            1.0,
            0.1,
            8,
            30.0,
        )
        self.assertEqual(close_res["status"], "CONFIRMED")
        self.assertFalse(ledger.is_open)

    def test_p0_7a_replay_segment_exact_empty_bin_and_missing_active_bin(self) -> None:
        e = self.mods.engine
        snaps = []
        for idx in range(16):
            aid = 0 if idx < 6 else -1 if idx == 6 else -2 if idx <= 9 else -3
            # After idx >= 6, drain bid=-1,-2 to s=0 AND omit active_id from snap.bins on idx 7..11!
            empty_set = {-1, -2} if idx >= 6 else set()
            skip_set = {aid} if idx in (7, 8, 9, 10, 11) else set()
            fee_y_map = {bid: idx * 5_000_000 * Q64 for bid in range(-10, 11)}
            bins = make_bins_around(
                self.mods,
                aid,
                bin_step=100,
                decimals_x=6,
                decimals_y=9,
                liq_sol_per_bin=15.0,
                supply_mult=500,
                fee_y_map=fee_y_map,
                empty_bins=empty_set,
                skip_bins=skip_set,
            )
            p_h = human_price_from_q64(bin_price_q64(aid, 100), 6, 9)
            snaps.append(
                make_snapshot(
                    self.mods,
                    100 + idx * 10,
                    1000 + idx * 30,
                    aid,
                    bins,
                    price_human=p_h,
                    exit_depth_y=50.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)
        res = e.replay_segment_exact(
            seg,
            cfg_overrides={"executionDelaySeconds": 0, "anchorPrice": 10.0 ** (6 - 9)},
            mode="adaptive",
            initial_quote_y=10.0,
        )
        self.assertTrue(math.isfinite(res.final_nav_y))
        self.assertGreater(res.entries, 0)
        self.assertGreater(res.active_lp_pct, 0.0)
        self.assertGreater(res.gross_fee_y, 0.0)
        self.assertTrue(
            any("PRINCIPAL_INVARIANT_FALLBACK" in w for w in res.warnings),
            f"Expected PRINCIPAL_INVARIANT_FALLBACK warning, got {res.warnings}",
        )
        self.assertEqual(res.rejection_counts.get("OPEN requires flat position", 0), 0)
        self.assertEqual(res.rejection_counts.get("OPEN_REQUIRES_FLAT", 0), 0)

    def test_p0_7b_gpu_sweep_constant_sum_fallback_no_zeroed_principal(self) -> None:
        gs = self.mods.gpu_sweep
        # Calm profitable segment where bins -1 and -2 are drained to s=0 at step 8 and terminal step 11.
        snaps = []
        for idx in range(12):
            aid = 0
            empty_set = {-1, -2, 1, 2} if idx in (8, 11) else set()
            fee_y_map = {bid: idx * 8_000_000 * Q64 for bid in range(-10, 11)}
            bins = make_bins_around(
                self.mods,
                aid,
                bin_step=100,
                decimals_x=6,
                decimals_y=9,
                liq_sol_per_bin=15.0,
                supply_mult=500,
                fee_y_map=fee_y_map,
                empty_bins=empty_set,
            )
            snaps.append(
                make_snapshot(
                    self.mods,
                    200 + idx * 10,
                    2000 + idx * 30,
                    aid,
                    bins,
                    exit_depth_y=50.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)
        rows = gs.screen_configs_gpu([seg], [{}], initial_quote_y=10.0, entry="holding", device="cpu")
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertGreater(row["screenTrainActiveLpPct"], 50.0)
        # Before P0-7b, draining held bins at terminal step zeroed principal -> ~ -80% alpha & ~90% DD
        self.assertGreater(row["screenTrainAlphaPct"], -15.0)
        self.assertLess(row["screenTrainMaxDrawdownPct"], 20.0)

    # ------------------------------------------------------------------
    # P1-6a: gpu_sweep HOLD baseline, 5-way bidCap, exact u128 diff, CUDA mp
    # ------------------------------------------------------------------

    def test_p1_6a_gpu_sweep_hold_utility_prevents_churn(self) -> None:
        gs = self.mods.gpu_sweep
        # 40 completely flat-price snapshots spaced 30s apart (1200s total) with cooldown=60s.
        # Optimal position should open once and HOLD without churning every cooldown!
        snaps = []
        for idx in range(40):
            fee_y_map = {bid: idx * 20_000 * Q64 for bid in range(-10, 11)}
            bins = make_bins_around(
                self.mods,
                0,
                bin_step=100,
                decimals_x=6,
                decimals_y=9,
                liq_sol_per_bin=15.0,
                supply_mult=500,
                fee_y_map=fee_y_map,
            )
            snaps.append(
                make_snapshot(
                    self.mods,
                    300 + idx * 10,
                    3000 + idx * 30,
                    0,
                    bins,
                    exit_depth_y=50.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)
        rows = gs.screen_configs_gpu(
            [seg],
            [{"cooldownSeconds": 60, "minImprovementSol": 0.002, "uncertaintySol": 0.002}],
            initial_quote_y=10.0,
            entry="holding",
            device="cpu",
        )
        self.assertEqual(len(rows), 1)
        self.assertGreater(rows[0]["screenTrainFeesY"], 0.0)
        self.assertGreaterEqual(rows[0]["screenTrainActiveLpPct"], 90.0)
        self.assertEqual(rows[0]["screenTrainRebalances"], 0)

    def test_p1_6a_gpu_sweep_5way_bid_cap_respects_loss_and_inventory_limits(self) -> None:
        gs = self.mods.gpu_sweep

        def build_seg(
            *,
            exit_depth_y: float = 1000.0,
            first_aid: int = 0,
            rest_aid: int = 0,
            gap_after_first: bool = False,
            slot_base: int = 400,
        ) -> Any:
            snaps = []
            for idx in range(15):
                aid = first_aid if idx == 0 else rest_aid
                t_val = 4000 if (gap_after_first and idx == 0) else (6000 + idx * 30 if gap_after_first else 4000 + idx * 30)
                flow_val = 0.0 if (gap_after_first and idx == 0) else 25000.0
                fee_y_map = {bid: idx * 5_000_000 * Q64 for bid in range(aid - 10, aid + 11)}
                bins = make_bins_around(
                    self.mods,
                    aid,
                    bin_step=100,
                    decimals_x=6,
                    decimals_y=9,
                    liq_sol_per_bin=5000.0,
                    supply_mult=50000,
                    fee_y_map=fee_y_map,
                )
                snaps.append(
                    make_snapshot(
                        self.mods,
                        slot_base + idx * 10,
                        t_val,
                        aid,
                        bins,
                        exit_depth_y=exit_depth_y,
                        flow_y=flow_val,
                        fee_bps=150.0,
                    )
                )
            return make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)

        # 1) cap4 (prospectiveHeadroomSol via exit_depth_y=12.0 vs 1000.0 vs 0.0)
        seg_hd_tight = build_seg(exit_depth_y=12.0, slot_base=400)
        seg_hd_unlim = build_seg(exit_depth_y=1000.0, slot_base=600)
        seg_hd_zero = build_seg(exit_depth_y=0.0, slot_base=800)

        r_small_hd = gs.screen_configs_gpu([seg_hd_tight], [{}], initial_quote_y=20.0, entry="sol", device="cpu")[0]
        r_large_hd = gs.screen_configs_gpu([seg_hd_tight], [{}], initial_quote_y=200.0, entry="sol", device="cpu")[0]
        r_large_unlim = gs.screen_configs_gpu([seg_hd_unlim], [{}], initial_quote_y=200.0, entry="sol", device="cpu")[0]
        r_zero_hd = gs.screen_configs_gpu([seg_hd_zero], [{}], initial_quote_y=20.0, entry="sol", device="cpu")[0]

        self.assertGreater(r_small_hd["screenTrainFeesY"], 0.0)
        self.assertGreater(r_large_hd["screenTrainFeesY"], 0.0)
        self.assertLess(r_large_hd["screenTrainFeesY"], r_small_hd["screenTrainFeesY"] * 2.5)
        self.assertGreater(r_large_unlim["screenTrainFeesY"], r_large_hd["screenTrainFeesY"] * 5.0)
        self.assertEqual(r_zero_hd["screenTrainFeesY"], 0.0)

        # 2) cap3 (maxInventoryRatio via gs.DEFAULTS)
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.95}):
            r_loose_rat = gs.screen_configs_gpu([seg_hd_unlim], [{}], initial_quote_y=20.0, entry="sol", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.15}):
            r_tight_rat = gs.screen_configs_gpu([seg_hd_unlim], [{}], initial_quote_y=20.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_loose_rat["screenTrainFeesY"], r_tight_rat["screenTrainFeesY"] * 2.0)

        # 3) cap5 (stressDrop / maxLossSol via gs.DEFAULTS at initial_quote_y=100.0)
        with mock.patch.dict(gs.DEFAULTS, {"stressDrop": 0.1}):
            r_loose_stress = gs.screen_configs_gpu([seg_hd_unlim], [{}], initial_quote_y=100.0, entry="sol", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"stressDrop": 0.95}):
            r_tight_stress = gs.screen_configs_gpu([seg_hd_unlim], [{}], initial_quote_y=100.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_loose_stress["screenTrainFeesY"], r_tight_stress["screenTrainFeesY"])

        # 4) cap2 (maxInventoryTokens: p0 from first_aid=0 caps max_inv_tokens=200000 at rest_aid=-400)
        seg_tok_cap = build_seg(exit_depth_y=1000.0, first_aid=0, rest_aid=-400, gap_after_first=True, slot_base=1000)
        seg_tok_unlim = build_seg(exit_depth_y=1000.0, first_aid=-400, rest_aid=-400, gap_after_first=True, slot_base=1200)
        tok_cfg = [{"regimeLookback": 3, "stressLogReturnThreshold": 5.0}]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.01}):
            r_tok_cap = gs.screen_configs_gpu([seg_tok_cap], tok_cfg, initial_quote_y=200.0, entry="sol", device="cpu")[0]
            r_tok_unlim = gs.screen_configs_gpu([seg_tok_unlim], tok_cfg, initial_quote_y=200.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_tok_cap["screenTrainFeesY"], 0.0)
        self.assertGreater(r_tok_unlim["screenTrainFeesY"], r_tok_cap["screenTrainFeesY"] * 1.5)

    def test_p1_6a_gpu_sweep_exact_u128_fee_accumulator_diff(self) -> None:
        gs = self.mods.gpu_sweep
        # Base fee_y_per_token_raw = 1 << 125; 1 ULP of float(1 << 125) is 2^(125-53) = 2^72 = 256 * Q64.
        # Half-ULP is 128 * Q64. Total increment over 15 steps is 14 * 8 * Q64 = 112 * Q64 < 128 * Q64,
        # so float64(curr) == float64(prev) on EVERY step unless integer subtraction happens before float cast.
        base_fg = 1 << 125
        snaps = []
        for idx in range(15):
            fee_y_map = {bid: base_fg + idx * (8 * Q64) for bid in range(-10, 11)}
            bins = make_bins_around(
                self.mods,
                0,
                bin_step=100,
                decimals_x=6,
                decimals_y=9,
                liq_sol_per_bin=15.0,
                supply_mult=500,
                fee_y_map=fee_y_map,
            )
            snaps.append(
                make_snapshot(
                    self.mods,
                    500 + idx * 10,
                    5000 + idx * 30,
                    0,
                    bins,
                    exit_depth_y=50.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)
        rows = gs.screen_configs_gpu([seg], [{}], initial_quote_y=10.0, entry="holding", device="cpu")
        self.assertGreater(rows[0]["screenTrainActiveLpPct"], 0.0)
        self.assertGreater(rows[0]["screenTrainFeesY"], 0.0)

    def test_p1_6a_cuda_safe_multiprocessing_no_fork_when_cuda_initialized(self) -> None:
        gs = self.mods.gpu_sweep
        import multiprocessing as mp

        # Build enough snaps/tasks so tot_snaps * len(tasks) >= 6000
        snaps = []
        bins = make_bins_around(self.mods, 0, bin_step=100, decimals_x=6, decimals_y=9)
        for idx in range(600):
            snaps.append(make_snapshot(self.mods, 600 + idx, 6000 + idx * 15, 0, bins))
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)

        fake_torch = types.ModuleType("torch")
        fake_cuda = types.SimpleNamespace(is_available=lambda: False, is_initialized=lambda: True)
        fake_torch.cuda = fake_cuda

        seen_contexts: list[str] = []
        orig_get_context = mp.get_context

        def spy_get_context(method: str | None = None):
            if method is not None:
                seen_contexts.append(method)
            return orig_get_context(method)

        tasks = [{"kind": "static", "mode": "no_lp"} for _ in range(12)]
        gs._VERIFY_CTX.clear()
        gs._VERIFY_CTX.update(
            {
                "train_segs": [seg],
                "val_segs": [],
                "test_segs": [],
                "initial_quote_y": 10.0,
                "entry": "holding",
            }
        )
        try:
            with mock.patch.dict(sys.modules, {"torch": fake_torch}), mock.patch.object(
                gs.mp, "get_context", side_effect=spy_get_context
            ):
                out = gs._run_verify_tasks(tasks, workers=2)
            self.assertEqual(len(out), 12)
            self.assertNotIn("fork", seen_contexts)
        finally:
            gs._VERIFY_CTX.clear()

    # ------------------------------------------------------------------
    # P1-6b: 1800s timestamp history + _bleedBuckets + use_c_fc fallback
    # ------------------------------------------------------------------

    def test_p1_6b_timestamp_1800s_history_and_bleed_buckets_slow_bleed(self) -> None:
        e = self.mods.engine

        # Part A: replay_segment_exact with 220 high-cadence (6s) snapshots -> 1314s (< 1800s)
        # Concentrate -10.5% drop in idx=0..35 and hold flat for idx=36..219 so trailing 160 snaps are flat.
        snaps = []
        p_start = human_price_from_q64(bin_price_q64(0, 100), 6, 9)
        for idx in range(220):
            p_cur = p_start * (1.0 - 0.105 * min(idx, 35) / 35.0)
            aid = int(round(math.log(p_cur / p_start) / math.log(1.01)))
            bins = make_bins_around(self.mods, aid, bin_step=100, decimals_x=6, decimals_y=9)
            snaps.append(
                make_snapshot(
                    self.mods,
                    700 + idx,
                    7000 + idx * 6,
                    aid,
                    bins,
                    price_human=p_cur,
                    exit_depth_y=50.0,
                    flow_y=20.0,
                )
            )
        seg = make_segment(self.mods, snaps, bin_step=100, decimals_x=6, decimals_y=9)
        res = e.replay_segment_exact(
            seg,
            cfg_overrides={"anchorPrice": p_start, "executionDelaySeconds": 0},
            mode="adaptive",
            initial_quote_y=10.0,
        )
        self.assertEqual(res.step_logs[-1]["regime"], "STRESS")

        # Part B: classify() honors _bleedBuckets even when history list is short
        s, c = make_paper_state(
            self.mods,
            [1.0, 1.0, 1.0, 1.0],
            times=[10000, 10015, 10030, 10045],
        )
        s["_bleedBuckets"] = [{"min": int((10045 - 900) // 60), "maxP": 1.15}]
        g = e.classify(s, c)
        self.assertEqual(g["regime"], "STRESS")
        self.assertIn("SLOW_BLEED_STRESS", g["flags"])

    def test_p1_6b_use_c_fc_fallback_no_scenario_sample_empty(self) -> None:
        e = self.mods.engine
        # Entry SOL only (meme=0.0) with allow_acquire_sol=True creates acquireSol plans
        # which fall back from C batching to Python evaluate().
        s, c = make_paper_state(
            self.mods,
            [1.0, 1.005, 0.995, 1.002, 1.0],
            meme=0.0,
            sol=10.0,
        )
        dec = e.decide(
            s,
            c,
            mode="adaptive",
            allow_acquire_sol=True,
            _use_c=True,
            _compact_candidates=True,
        )
        reasons = [cand.get("reason") for cand in dec["candidates"] if not cand.get("feasible")]
        self.assertNotIn("SCENARIO_SAMPLE_EMPTY", reasons)
        acq_cands = [cand for cand in dec["candidates"] if cand["action"].get("acquireSol")]
        self.assertGreater(len(acq_cands), 0)
        self.assertTrue(any(cand.get("feasible") for cand in acq_cands))

    # ------------------------------------------------------------------
    # P2-Research: PaperLedger last_fee_bins, thread-safe scratch & LRU, O01
    # ------------------------------------------------------------------

    def test_p2_paper_ledger_preserves_last_fee_bins_across_single_frame_glitch(self) -> None:
        PaperLedger = self.mods.ledger.PaperLedger
        scaled_float = self.mods.ledger.scaled_float

        b0 = make_bins_around(self.mods, 0, fee_y_map={-1: 10 * Q64})
        iy, ix = scaled_float(10.0, 9), scaled_float(5.0, 6)
        ledger = PaperLedger(6, 9, ix, iy, ix, iy, 15.0)
        ledger.apply_action(
            "OPEN",
            b0,
            0,
            b0[0].price_q64_raw,
            1000,
            0.002,
            1.0,
            0.1,
            8,
            30.0,
            planned_bins=[{"id": -1, "x": 0.0, "y": 2.0}],
        )

        # Frame 1 (glitch): active order on bin -1 causes FEE_UPDATE warning
        b1_glitch = make_bins_around(
            self.mods, 0, fee_y_map={-1: 15 * Q64}, bad_order_bins={-1}
        )
        # Frame 2 (recovered): fee_y grows to 20 * Q64 (must capture 10->20 growth!)
        b2_good = make_bins_around(self.mods, 0, fee_y_map={-1: 20 * Q64})

        # Simulate engine loop: prev_snap = snap on every frame, ledger must keep last_fee_bins
        ledger.update_on_snapshot(b0, b1_glitch)
        ledger.update_on_snapshot(b1_glitch, b2_good)
        self.assertGreater(ledger.pending_fee_y_raw, 0)

    def test_p2_c_kernel_scratch_thread_safety_and_precomp_lru_bound(self) -> None:
        e = self.mods.engine
        # 1) Multi-threaded concurrent decide() calls using C kernel
        errors: list[Exception] = []
        utilities: list[float] = []
        lock = threading.Lock()

        def worker(tid: int) -> None:
            try:
                for step in range(4):
                    s, c = make_paper_state(
                        self.mods,
                        [1.0, 1.005, 0.995, 1.002, 1.0],
                        meme=2.0,
                        sol=10.0,
                        exit_depth=50.0,
                        flow_sol=1500.0,
                        pool_bins_liq=200.0,
                        cfg_overrides={
                            "forecastSteps": 4 + (tid + step) % 4,
                            "feeBps": 200,
                            "executionDelaySeconds": 0,
                        },
                    )
                    dec = e.decide(
                        s,
                        c,
                        mode="adaptive",
                        allow_acquire_sol=False,
                        _use_c=True,
                        _compact_candidates=True,
                    )
                    self.assertEqual(dec["action"]["type"], "OPEN")
                    sel = dec.get("selected")
                    self.assertIsNotNone(sel)
                    with lock:
                        utilities.append(float(sel["utility"]))
            except Exception as exc:
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(utilities), 24)
        self.assertTrue(all(math.isfinite(u) for u in utilities))

        # 2) _SEG_PRECOMP_CACHE bounded LRU (max 16 entries)
        e._SEG_PRECOMP_CACHE.clear()
        bins = make_bins_around(self.mods, 0)
        segs = []
        for seg_idx in range(22):
            snaps = [
                make_snapshot(self.mods, 1000 + seg_idx * 10 + j, 1000 + j * 15, 0, bins)
                for j in range(4)
            ]
            seg = make_segment(self.mods, snaps, segment_id=seg_idx)
            segs.append(seg)
            e.replay_segment_exact(seg, mode="no_lp", initial_quote_y=10.0, record_steps=False)
        self.assertGreater(len(e._SEG_PRECOMP_CACHE), 0)
        self.assertLessEqual(len(e._SEG_PRECOMP_CACHE), 16)

    def test_p2_diagnostics_o01_eff_hor_and_h_scale_alignment(self) -> None:
        e = self.mods.engine
        diag = self.mods.diagnostics

        # Part A: empirical_forecast must apply h_scale matching forecast()
        s, c = make_paper_state(
            self.mods,
            [1.0, 1.0, 1.0, 1.0, 1.0],
            flow_sol=24.0,
            flow_window=240,
            cfg_overrides={"binStepBps": 100, "forecastHorizonSeconds": 480, "forecastSteps": 8},
        )
        syn_sc = e.forecast(s, c)
        emp_sc = e.empirical_forecast(s, c, [[0] * 8 for _ in range(5)])
        expected_step_vol_total = syn_sc[0]["volumeDiagnostic"]["projectedVolumeSol"]
        self.assertAlmostEqual(
            emp_sc[0]["volumeDiagnostic"]["modeledVolumeSol"],
            expected_step_vol_total,
            places=6,
        )

        # Part B: run_ablation_diagnostics on bin_step=25 uses eff_hor (~4728s) alignment non-vacuously
        # B1: 30 snaps spaced 120s apart (3480s total: 480s < 3480s < 4728s) -> must yield 0 paths & None vol
        snaps_short = []
        for idx in range(30):
            aid = idx % 3 - 1
            bins = make_bins_around(self.mods, aid, bin_step=25, fee_y_map={b: idx * Q64 * 1000 for b in range(-10, 11)})
            snaps_short.append(make_snapshot(self.mods, 800 + idx, 8000 + idx * 120, aid, bins, bin_step=25))
        seg_short = make_segment(self.mods, snaps_short, bin_step=25)
        ds_short = self.mods.warehouse.PoolDataset(
            study="test",
            pool=DEFAULT_POOL,
            mint_x="mx",
            mint_y="my",
            decimals_x=6,
            decimals_y=9,
            bin_step=25,
            quote_symbol="SOL",
            segments=[seg_short],
            swaps=[],
            selection=[],
            audit={"snapshotCount": len(snaps_short), "estimatedCoverageRatio": 1.0},
        )
        sweep_short = self.mods.gpu_sweep.run_gpu_sweep([seg_short], [seg_short], [seg_short], max_configs=2, top_k=1, device_request="cpu", workers=1)
        ab_short = diag.run_ablation_diagnostics(ds_short, [seg_short], [seg_short], [seg_short], sweep_short)
        self.assertIn("o01PathModel", ab_short)
        self.assertEqual(ab_short["o01PathModel"]["empiricalPathCount"], 0)
        self.assertIsNone(ab_short["o01PathModel"]["realizedHorizonLogVol"])

        # B2: 60 snaps spaced 120s apart (7080s > 4728s) with monotonic drift aid=idx -> vol > 0.05
        snaps_long = []
        for idx in range(60):
            aid = idx
            bins = make_bins_around(self.mods, aid, bin_step=25, fee_y_map={b: idx * Q64 * 1000 for b in range(-12, 72)})
            snaps_long.append(make_snapshot(self.mods, 900 + idx, 9000 + idx * 120, aid, bins, bin_step=25))
        seg_long = make_segment(self.mods, snaps_long, bin_step=25)
        ds_long = self.mods.warehouse.PoolDataset(
            study="test",
            pool=DEFAULT_POOL,
            mint_x="mx",
            mint_y="my",
            decimals_x=6,
            decimals_y=9,
            bin_step=25,
            quote_symbol="SOL",
            segments=[seg_long],
            swaps=[],
            selection=[],
            audit={"snapshotCount": len(snaps_long), "estimatedCoverageRatio": 1.0},
        )
        sweep_long = self.mods.gpu_sweep.run_gpu_sweep([seg_long], [seg_long], [seg_long], max_configs=2, top_k=1, device_request="cpu", workers=1)
        ab_long = diag.run_ablation_diagnostics(ds_long, [seg_long], [seg_long], [seg_long], sweep_long)
        self.assertIn("o01PathModel", ab_long)
        self.assertGreater(ab_long["o01PathModel"]["empiricalPathCount"], 0)
        self.assertIsNotNone(ab_long["o01PathModel"]["realizedHorizonLogVol"])
        self.assertGreater(ab_long["o01PathModel"]["realizedHorizonLogVol"], 0.05)


if __name__ == "__main__":
    unittest.main()
