"""Tier 3 E2E Cross-Feature Combination tests for Python/C/GPU & JS Parity.

Covers:
- 3-way JS <-> Python <-> C numerical & execution parity (`0.3 * 1e6`, `> 2^53`, `18-dec > 18.45`)
- Stage 1 `gpu_sweep.py` + Stage 2 `replay_segment_exact` empty-bin conservation + fee consistency
- `use_c_fc=True` + fallback `wide-width`/`acquireSol` + 1800s `_bleedBuckets` interaction
- Single-frame decode warning + empty-bin withdrawal in `PaperLedger` & `replay_segment_exact`
"""

from __future__ import annotations

import copy
import json as _json
import math
from pathlib import Path
import sys
import unittest
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from tests.e2e.python.helpers import (
    Q64,
    bin_price_q64,
    human_price_from_q64,
    load_a100_modules,
    make_bins_around,
    make_paper_state,
    make_segment,
    make_snapshot,
    run_node_esm,
)


class Tier3CombinationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mods = load_a100_modules()

    def test_3way_js_python_c_parity_exact_human_and_active_snap(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger

        # Case 1: 0.3 * 1e6 (300000 raw at 6 decimals)
        # Case 2: > 2^53 at 18 decimals
        # Case 3: 18-dec <= 18.44 (18.0 tokens) and > 18.45 (25.0 tokens)
        raw_53_x = (1 << 53) + 1234567
        raw_53_y = (1 << 53) + 7654321

        js_out = run_node_esm(
            f"""
import {{Engine as E}} from './research/engine.mjs';
import {{scaledFloat}} from './research/live/allocation-diagnostic.mjs';

const c = E.config({{binStepBps: 100, anchorPrice: 1.0, maxInventoryTokens: 1000, maxLossSol: 100, maxTurnoverSol: 1000}});

// Case 1: 0.3 at 6 decimals (bid=1.5, ask=1.5, active=0.2 => actX=0.3, actY=0.3)
const r1 = {{xRaw: '300000', yRaw: '300000', decimalsX: 6, decimalsY: 6}};
const b1 = E.planBins(c, 1.0, 1.5, 1.5, {{shape: 'curve', width: 2, active: 0.2}}, 0.5, r1, true);
const mid1 = b1.find(b => b.id === 0) ?? {{x: 0, y: 0}};

// Case 2: > 2^53 at 18 decimals
const r2 = {{xRaw: '{raw_53_x}', yRaw: '{raw_53_y}', decimalsX: 18, decimalsY: 18}};
const b2 = E.planBins(c, 1.0, 0.05, 0.05, {{shape: 'curve', width: 2, active: 0.2}}, 0.5, r2, true);
const mid2 = b2.find(b => b.id === 0) ?? {{x: 0, y: 0}};

// Case 3a: 18-dec 18.0 tokens (< U64_MAX)
const r3 = {{xRaw: String(10n * 10n**18n), yRaw: String(10n * 10n**9n), decimalsX: 18, decimalsY: 9}};
const b3a = E.planBins(c, 1.0, 90.0, 90.0, {{shape: 'curve', width: 2, active: 0.2}}, 0.5, r3, true);
const mid3a = b3a.find(b => b.id === 0) ?? {{x: 0, y: 0}};

// Case 3b: 18-dec 25.0 tokens (> 18.45, > U64_MAX)
const b3b = E.planBins(c, 1.0, 125.0, 125.0, {{shape: 'curve', width: 2, active: 0.2}}, 0.5, r3, true);
const mid3b = b3b.find(b => b.id === 0) ?? {{x: 0, y: 0}};

console.log(JSON.stringify({{
  c1: {{x: mid1.x, y: mid1.y, sfX: String(scaledFloat(mid1.x, 6)), sfY: String(scaledFloat(mid1.y, 6))}},
  c2: {{x: mid2.x, y: mid2.y, sfX: String(scaledFloat(mid2.x, 18)), sfY: String(scaledFloat(mid2.y, 18))}},
  c3a: {{x: mid3a.x, y: mid3a.y}},
  c3b: {{x: mid3b.x, y: mid3b.y}}
}}));
"""
        )

        c_py = e.config({"binStepBps": 100, "anchorPrice": 1.0, "maxInventoryTokens": 1000, "maxLossSol": 100, "maxTurnoverSol": 1000})

        # Python plan_bins parity
        py_b1 = e.plan_bins(c_py, 1.0, 1.5, 1.5, {"shape": "curve", "width": 2, "active": 0.2}, 0.5, {"xRaw": 300000, "yRaw": 300000, "decimalsX": 6, "decimalsY": 6}, True)
        py_mid1 = next((b for b in py_b1 if b["id"] == 0), {"x": 0.0, "y": 0.0})
        self.assertEqual(py_mid1["x"], js_out["c1"]["x"])
        self.assertEqual(py_mid1["y"], js_out["c1"]["y"])
        self.assertGreaterEqual(int(js_out["c1"]["sfX"]), 300000)
        self.assertEqual(str(ld.scaled_float(py_mid1["x"], 6)), js_out["c1"]["sfX"])

        py_b2 = e.plan_bins(c_py, 1.0, 0.05, 0.05, {"shape": "curve", "width": 2, "active": 0.2}, 0.5, {"xRaw": raw_53_x, "yRaw": raw_53_y, "decimalsX": 18, "decimalsY": 18}, True)
        py_mid2 = next((b for b in py_b2 if b["id"] == 0), {"x": 0.0, "y": 0.0})
        self.assertEqual(py_mid2["x"], js_out["c2"]["x"])
        self.assertEqual(py_mid2["y"], js_out["c2"]["y"])
        self.assertEqual(str(ld.scaled_float(py_mid2["x"], 18)), js_out["c2"]["sfX"])

        r3_py = {"xRaw": 10 * (10 ** 18), "yRaw": 10 * (10 ** 9), "decimalsX": 18, "decimalsY": 9}
        py_b3a = e.plan_bins(c_py, 1.0, 90.0, 90.0, {"shape": "curve", "width": 2, "active": 0.2}, 0.5, r3_py, True)
        py_mid3a = next((b for b in py_b3a if b["id"] == 0), {"x": 0.0, "y": 0.0})
        self.assertEqual(py_mid3a["x"], js_out["c3a"]["x"])
        self.assertEqual(py_mid3a["y"], js_out["c3a"]["y"])

        # > 18.45 at 18 decimals must guard U64_MAX cleanly to 0.0 on both JS and Python
        py_b3b = e.plan_bins(c_py, 1.0, 125.0, 125.0, {"shape": "curve", "width": 2, "active": 0.2}, 0.5, r3_py, True)
        py_mid3b = next((b for b in py_b3b if b["id"] == 0), {"x": 0.0, "y": 0.0})
        self.assertEqual(js_out["c3b"]["x"], 0.0)
        self.assertEqual(py_mid3b["x"], 0.0)

        # C kernel parity via decide(_use_c=True) vs Python decide(_use_c=False) vs JS E.decide()
        for label, araw_js, araw_py, meme_val, sol_val, min_sol_res, p_liq, expect_nonzero_mid in (
            ("0.3_6dec", {"xRaw": "300000", "yRaw": "300000", "decimalsX": 6, "decimalsY": 6}, {"xRaw": 300000, "yRaw": 300000, "decimalsX": 6, "decimalsY": 6}, 3.0, 4.0, 1.0, 100.0, True),
            ("gt_2p53_18dec", {"xRaw": str(raw_53_x), "yRaw": str(raw_53_y), "decimalsX": 18, "decimalsY": 18}, {"xRaw": raw_53_x, "yRaw": raw_53_y, "decimalsX": 18, "decimalsY": 18}, 0.05, 0.565, 0.5, 5.0, True),
            ("18dec_le_18_44", {"xRaw": str(10 * 10**18), "yRaw": str(10 * 10**9), "decimalsX": 18, "decimalsY": 9}, r3_py, 90.0, 90.0, 1.0, 1000.0, True),
            ("18dec_gt_18_45", {"xRaw": str(10 * 10**18), "yRaw": str(10 * 10**9), "decimalsX": 18, "decimalsY": 9}, r3_py, 250.0, 250.0, 1.0, 1000.0, False),
        ):
            cfg_dict = {
                "binStepBps": 100,
                "anchorPrice": 1.0,
                "maxInventoryTokens": 5000,
                "maxLossSol": 500,
                "maxTurnoverSol": 5000,
                "feeBps": 200,
                "minSolReserve": min_sol_res,
                "executionDelaySeconds": 0,
            }
            js_dec = run_node_esm(
                f"""
import {{Engine as E}} from './research/engine.mjs';
const c = E.config({_json.dumps(cfg_dict)});
const s = E.newState({{entry: 'holding', pool: 'TEST', meme: {meme_val}, sol: {sol_val}, initialPrice: 1.0, goal: 'balanced', allowDispose: false}}, c);
const prices = [1.0, 1.002, 0.998, 1.0, 1.0];
for (let i = 0; i < prices.length; i++) {{
  const t = 1000 + i * 15;
  E.event(s, c, {{
    type: 'MARKET', id: 'm' + i, t, pool: 'TEST', references: [], paperTargetMode: true,
    targetReference: {{pool: 'TEST', price: prices[i], depth: 1000.0, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t}},
    exitDepth: 1000.0, tokenSafe: true, holderShare: 0.2, holderOutflow: 0.0, buyImbalance: 0.05, flowSol: 2500.0, flowWindowSeconds: 240,
    activeBinRaw: {_json.dumps(araw_js)}, activeBinRatio: 0.5
  }});
}}
const bins = [];
for (let b = -25; b <= 25; b++) bins.push({{id: b, externalLiquiditySol: {p_liq}}});
E.event(s, c, {{type: 'POOL_STATE', id: 'ps0', t: 1060, bins}});
const d = E.decide(s, c, 'curve');
const act = d.selected?.allocation?.find(b => b.id === 0) ?? {{x: 0, y: 0}};
console.log(JSON.stringify({{reason: d.reason, action: d.action.type, midX: act.x, midY: act.y, utility: d.selected?.utility ?? null, allocLen: d.selected?.allocation?.length ?? 0}}));
"""
            )
            s_py, c_d = make_paper_state(
                self.mods,
                [1.0, 1.002, 0.998, 1.0, 1.0],
                meme=meme_val,
                sol=sol_val,
                pool_bins_liq=p_liq,
                exit_depth=1000.0,
                flow_sol=2500.0,
                flow_window=240,
                cfg_overrides=cfg_dict,
                active_bin_raw=araw_py,
                active_bin_ratio=0.5,
            )
            dec_py = e.decide(copy.deepcopy(s_py), c_d, mode="curve", allow_acquire_sol=False, _use_c=False)
            dec_c = e.decide(copy.deepcopy(s_py), c_d, mode="curve", allow_acquire_sol=False, _use_c=True, _compact_candidates=False)
            self.assertEqual(js_dec["action"], "OPEN", msg=label)
            self.assertEqual(dec_py["action"]["type"], "OPEN", msg=label)
            self.assertEqual(dec_c["action"]["type"], "OPEN", msg=label)
            self.assertIsNotNone(dec_py.get("selected"), msg=label)
            self.assertIsNotNone(dec_c.get("selected"), msg=label)
            mid_py = next((b for b in dec_py["selected"]["allocation"] if b["id"] == 0), {"x": 0.0, "y": 0.0})
            mid_c = next((b for b in dec_c["selected"]["allocation"] if b["id"] == 0), {"x": 0.0, "y": 0.0})
            if expect_nonzero_mid:
                self.assertGreater(mid_c["x"], 0.0, msg=label)
                self.assertGreater(mid_c["y"], 0.0, msg=label)
            else:
                self.assertEqual(mid_c["x"], 0.0, msg=label)
                self.assertGreater(len(dec_c["selected"]["allocation"]), 0, msg=label)
            self.assertAlmostEqual(mid_py["x"], js_dec["midX"], places=12, msg=label)
            self.assertAlmostEqual(mid_c["x"], js_dec["midX"], places=12, msg=label)
            self.assertAlmostEqual(mid_py["y"], js_dec["midY"], places=12, msg=label)
            self.assertAlmostEqual(mid_c["y"], js_dec["midY"], places=12, msg=label)
            self.assertAlmostEqual(dec_py["selected"]["utility"], js_dec["utility"], places=12, msg=label)
            self.assertAlmostEqual(dec_c["selected"]["utility"], js_dec["utility"], places=12, msg=label)

    def test_stage1_and_stage2_empty_bin_conservation_and_fee_consistency(self) -> None:
        e = self.mods.engine
        gs = self.mods.gpu_sweep

        # 20-snapshot segment: open early, earn fees, then drain bin -1 (s=0) at t=11..19
        # while bin -2 and bin 1 remain healthy and continue accruing fees.
        snaps = []
        for idx in range(20):
            aid = 0
            empty_set = {-1} if idx >= 11 else set()
            fee_y_map = {bid: idx * 6_000_000 * Q64 for bid in range(-10, 11)}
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
                    100 + idx * 10,
                    1000 + idx * 30,
                    aid,
                    bins,
                    exit_depth_y=50.0,
                    flow_y=250.0,
                    fee_bps=150.0,
                )
            )
        seg = make_segment(self.mods, snaps)

        s1_row = gs.screen_configs_gpu([seg], [{}], initial_quote_y=10.0, entry="holding", device="cpu")[0]
        s2_res = e.replay_segment_exact(
            seg,
            cfg_overrides={"executionDelaySeconds": 0, "anchorPrice": human_price_from_q64(bin_price_q64(0, 100), 6, 9)},
            mode="adaptive",
            initial_quote_y=10.0,
        )

        # Neither stage zeroes or freezes principal; both accrue positive fees and avoid phantom -90% DD
        self.assertGreater(s1_row["screenTrainActiveLpPct"], 0.0)
        self.assertGreater(s2_res.entries, 0)
        self.assertGreater(s1_row["screenTrainFeesY"], 0.0)
        self.assertGreater(s2_res.gross_fee_y, 0.0)
        self.assertLess(s1_row["screenTrainMaxDrawdownPct"], 20.0)
        self.assertLess(s2_res.max_drawdown_pct, 20.0)
        self.assertTrue(math.isfinite(s2_res.final_nav_y))

    def test_use_c_fc_fallback_with_bleed_buckets_and_1800s_regime(self) -> None:
        e = self.mods.engine
        # Build >170 snapshots at 5s spacing (850s < 1800s), initially mild (-2%) so admitted,
        # allowing acquireSol + wide-width (width=20) fallback under use_c_fc=True without SCENARIO_SAMPLE_EMPTY.
        n = 175
        prices = [1.0 * (1.0 - 0.02 * i / (n - 1)) for i in range(n)]
        times = [10000 + i * 5 for i in range(n)]
        s, c = make_paper_state(self.mods, prices, times=times, meme=0.0, sol=10.0)
        s["_bleedBuckets"] = [{"min": int(10000 // 60), "maxP": 1.0}]

        dec_ok = e.decide(
            s,
            c,
            mode="adaptive",
            allow_acquire_sol=True,
            _use_c=True,
            _compact_candidates=True,
        )
        self.assertNotIn("STRESS", dec_ok["regime"])
        self.assertFalse(
            any(cand.get("reason") == "SCENARIO_SAMPLE_EMPTY" for cand in dec_ok["candidates"])
        )
        acq_cands = [cand for cand in dec_ok["candidates"] if cand["action"].get("acquireSol")]
        self.assertGreater(len(acq_cands), 0)
        self.assertTrue(any(cand.get("feasible") for cand in acq_cands))

        # Test wide-width (width=20 > 16) fallback through public decide() with _use_c=True
        wide_plan = {
            "type": "OPEN",
            "label": "wide20",
            "spec": {"shape": "spot", "width": 20, "bidFraction": 0.5, "askFraction": 0.0, "active": 0.0},
        }
        with mock.patch.object(e, "candidate_plans", return_value=[{"type": "NO_LP"}, wide_plan]):
            dec_wide = e.decide(
                copy.deepcopy(s),
                c,
                mode="adaptive",
                allow_acquire_sol=True,
                _use_c=True,
                _compact_candidates=True,
            )
        wide_cands = [cand for cand in dec_wide["candidates"] if cand["action"].get("label") == "wide20"]
        self.assertEqual(len(wide_cands), 1)
        self.assertNotEqual(wide_cands[0].get("reason"), "SCENARIO_SAMPLE_EMPTY")
        self.assertTrue(wide_cands[0].get("feasible"))
        self.assertTrue(math.isfinite(wide_cands[0]["utility"]))

        # Now push _bleedBuckets peak to 1.15 within 1800s -> SLOW_BLEED_STRESS -> MARKET_GATE
        s["_bleedBuckets"] = [{"min": int((times[-1] - 600) // 60), "maxP": 1.15}]
        dec_stress = e.decide(
            s,
            c,
            mode="adaptive",
            allow_acquire_sol=True,
            _use_c=True,
            _compact_candidates=True,
        )
        self.assertEqual(dec_stress["regime"], "STRESS")
        self.assertIn("SLOW_BLEED_STRESS", dec_stress["flags"])
        self.assertEqual(dec_stress["action"]["type"], "NO_LP")

    def test_single_frame_decode_warning_plus_empty_bin_withdrawal_combined(self) -> None:
        e = self.mods.engine
        ld = self.mods.ledger
        PaperLedger = ld.PaperLedger
        scaled_float = ld.scaled_float

        # Direct PaperLedger test combining single-frame decode warning + empty-bin withdrawal
        b0 = make_bins_around(self.mods, 0, fee_y_map={-1: 10 * Q64, -2: 10 * Q64})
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
            planned_bins=[{"id": -2, "x": 0.0, "y": 1.0}, {"id": -1, "x": 0.0, "y": 1.0}],
        )
        open_py = ledger.principal_y_raw

        # Frame 1: decode glitch on bin -1 (active order) while fee_y grows
        b1_glitch = make_bins_around(
            self.mods, 0, fee_y_map={-1: 14 * Q64, -2: 14 * Q64}, bad_order_bins={-1}
        )
        ledger.update_on_snapshot(b0, b1_glitch)

        # Frame 2: glitch clears AND fee_y grows to 20 * Q64
        b2_good = make_bins_around(self.mods, 0, fee_y_map={-1: 20 * Q64, -2: 20 * Q64})
        ledger.update_on_snapshot(b1_glitch, b2_good)
        fee_after_glitch = ledger.pending_fee_y_raw
        self.assertGreater(fee_after_glitch, 0)

        # Frame 3: external LP drains bin -1 (s=0) AND price shifts down so active_id=-4
        b3_drain = make_bins_around(
            self.mods, -4, fee_y_map={-1: 20 * Q64, -2: 20 * Q64}, empty_bins={-1}
        )
        ledger.update_on_snapshot(b2_good, b3_drain)
        self.assertLess(ledger.principal_y_raw, open_py)
        self.assertGreater(ledger.principal_x_raw, 0)

        # End-to-end replay_segment_exact combining both across 14 snapshots
        snaps = []
        for idx in range(14):
            aid = 0 if idx < 8 else -4
            bad_orders = {-1} if idx == 4 else set()
            empty_set = {-1} if idx >= 9 else set()
            fee_y_map = {b: idx * 5_000_000 * Q64 for b in range(-10, 11)}
            bins = make_bins_around(
                self.mods,
                aid,
                liq_sol_per_bin=15.0,
                fee_y_map=fee_y_map,
                bad_order_bins=bad_orders,
                empty_bins=empty_set,
            )
            snaps.append(make_snapshot(self.mods, 1000 + idx * 10, 10000 + idx * 15, aid, bins, flow_y=250.0, fee_bps=150.0))
        seg = make_segment(self.mods, snaps)
        res = e.replay_segment_exact(
            seg,
            cfg_overrides={"executionDelaySeconds": 0, "anchorPrice": human_price_from_q64(bin_price_q64(0, 100), 6, 9)},
            mode="adaptive",
            initial_quote_y=10.0,
        )
        self.assertTrue(math.isfinite(res.final_nav_y))
        self.assertGreater(res.entries, 0)
        self.assertGreater(res.gross_fee_y, 0.0)
        self.assertEqual(res.rejection_counts.get("OPEN_REQUIRES_FLAT", 0), 0)
        self.assertEqual(res.rejection_counts.get("OPEN requires flat position", 0), 0)


if __name__ == "__main__":
    unittest.main()
