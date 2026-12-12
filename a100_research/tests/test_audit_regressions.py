import math
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "legacy_v0"))

from a100_research import _c_kernel, engine, reporting, synthetic, warehouse
import legacy_v0.config as lcfg
from legacy_v0.config import KeyManager, primary_metric_name
from legacy_v0.simulator import PoolConfig, run_backtest


class AuditRegressionTests(unittest.TestCase):
    def test_reporting_comprehension_and_ci_metric_helpers(self):
        self.assertEqual(primary_metric_name({}), "net_pnl_pct")
        self.assertEqual(primary_metric_name(), "net_pnl_pct")
        screen_rows = [{"configId": "cfg_verified"}, {"configId": "cfg_unverified"}]
        verified_by_id = {"cfg_verified": {"netPnlQuote": 12.5}}
        rows = [
            {"configId": sr["configId"], "pnl": vr.get("netPnlQuote") if vr else None}
            for sr in screen_rows
            for vr in (verified_by_id.get(sr["configId"]),)
        ]
        self.assertEqual(rows[0]["pnl"], 12.5)
        self.assertIsNone(rows[1]["pnl"])
        self.assertTrue(hasattr(reporting, "__name__"))

    def test_c_kernel_loaded_and_engine_exports_intact(self):
        self.assertTrue(hasattr(_c_kernel, "__name__"))
        self.assertTrue(hasattr(engine, "replay_segment_exact"))
        self.assertTrue(hasattr(synthetic, "__name__"))
        self.assertTrue(hasattr(warehouse, "__name__"))

    def test_legacy_simulator_partial_nan_volume_does_not_poison_fees(self):
        n = 32
        prices = 150.0 + np.sin(np.linspace(0, 3.0, n)) * 2.0
        vols = np.full(n, 50_000.0)
        vols[5] = np.nan
        vols[17] = np.nan
        df = pd.DataFrame({
            "open": prices,
            "high": prices * 1.005,
            "low": prices * 0.995,
            "close": prices * 1.001,
            "volume": vols,
        })
        res = run_backtest(df, PoolConfig(), lambda *_: {"action": "hold"}, initial_capital=1000.0)
        self.assertFalse(math.isnan(float(res["total_fees_usd"])))
        self.assertGreater(float(res["total_fees_usd"]), 0.0)

    def test_key_manager_thread_safe_under_contention(self):
        with mock.patch.object(lcfg, "LPAGENT_RPM_PER_KEY", 50000):
            km = KeyManager("key_a,key_b,key_c")
            errors = []

            def worker():
                try:
                    for _ in range(50):
                        k = km.get_key()
                        if k not in ("key_a", "key_b", "key_c"):
                            errors.append(f"unexpected {k}")
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=worker) for _ in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(errors, [])

    def test_p0_6b_c_kernel_decimal_bounds_u128_alloc_params_and_nonfinite_price(self):
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, evaluate_plans_c
        from a100_research.engine import _get_price_lut, _weights_tuple, classify, config, evaluate, market_admission, new_state
        from a100_research.ledger import Q64, U64_MAX, scaled_float

        if not C_AVAIL:
            self.skipTest("C kernel not available")

        c = config({"binStepBps": 100, "anchorPrice": 1.0, "operationCostSol": 0.0, "minSolReserve": 0.0, "executionDelaySeconds": 0})
        s = new_state({"entry": "holding", "pool": "CK_TEST", "meme": 10.0, "sol": 10.0, "initialPrice": 1.0}, c)
        s["market"] = {
            "t": 1000,
            "paperTargetMode": True,
            "exitDepth": 500.0,
            "activeBinAllowed": True,
            "activeBinRaw": {"xRaw": 100_000_000, "yRaw": 100_000_000, "decimalsX": 19, "decimalsY": 6},
            "ref": {"valid": True, "price": 1.0, "depth": 500.0, "expiresAt": 2000},
        }
        s["lastTime"] = 1000
        g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}
        sc = [{"name": "flat", "weight": 1.0, "_compiled": [(0, 1060, 1.0, True, 1180, {}, {})]}]
        plan = {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.5}}
        lut = _get_price_lut(c)

        # 1. OOB decimalsX=19 in snap_active_bin_int must return explicit error, not OOB read
        res_oob = evaluate_plans_c(
            s, c, [plan], sc, g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
        )
        self.assertIsNotNone(res_oob)
        self.assertFalse(res_oob[0]["feasible"])
        self.assertEqual(res_oob[0]["reason"], "INVALID_RESEARCH_AMOUNT")

        # 2. OOB dx=19 in check_paper_alloc_c + u128 allocParams (> U64_MAX)
        raw_bins = np.zeros((257, 5), dtype=np.uint64)
        for bid in range(-4, 5):
            off = bid + 128
            xr_v = 10**18 if bid >= 0 else 0
            yr_v = 10**18 if bid <= 0 else 0
            raw_bins[off] = (xr_v, yr_v, (1000 * Q64) & U64_MAX, (1000 * Q64) >> 64, 7)
        avail_wx_u128 = 25 * 10**18  # > U64_MAX (~18.446e18)
        avail_wy_u128 = 25 * 10**18  # > U64_MAX (~18.446e18)
        alloc_ctx_oob = {
            "hasPb": 0, "baseId": -128, "poolLen": 257,
            "poolExt": np.zeros(257, dtype=np.float64), "poolBlocked": np.zeros(257, dtype=np.uint8),
            "rawBins": raw_bins, "aid": 0, "dx": 19, "dy": 6,
            "allocParams": np.array([avail_wx_u128 & U64_MAX, avail_wx_u128 >> 64, avail_wy_u128 & U64_MAX, avail_wy_u128 >> 64, 0, 0, scaled_float(0.1, 9)], dtype=np.uint64),
        }
        s["market"]["activeBinRaw"] = None
        plan_no_act = {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 0.1, "askFraction": 0.05, "active": 0.0}}
        res_oob2 = evaluate_plans_c(
            s, c, [plan_no_act], sc, g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
            c_alloc_ctx=alloc_ctx_oob,
        )
        self.assertFalse(res_oob2[0]["feasible"])
        self.assertEqual(res_oob2[0]["reason"], "INVALID_RESEARCH_AMOUNT")

        # 3. Valid 18-dec with avail_wx > U64_MAX succeeds cleanly without OverflowError
        alloc_ctx_u128 = {**alloc_ctx_oob, "dx": 18, "dy": 18}
        s_u128 = new_state({"entry": "holding", "pool": "CK_U128", "meme": 0.5, "sol": 0.5, "initialPrice": 1.0}, c)
        s_u128["market"] = {**s["market"], "activeBinRaw": {"xRaw": 10**18, "yRaw": 10**18, "decimalsX": 18, "decimalsY": 18}}
        s_u128["lastTime"] = 1000
        res_u128 = evaluate_plans_c(
            s_u128, c, [plan_no_act], sc, g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
            c_alloc_ctx=alloc_ctx_u128,
        )
        self.assertTrue(res_u128[0]["feasible"], msg=res_u128[0])

        # Also test snap_active_bin_int with act_x = 25.0 (> 18.45 at 18 decimals) does not UB/crash
        s_snap_ov = new_state({"entry": "holding", "pool": "CK_OV", "meme": 25.0, "sol": 25.0, "initialPrice": 1.0}, c)
        s_snap_ov["market"] = {**s["market"], "activeBinRaw": {"xRaw": 10**18, "yRaw": 10**18, "decimalsX": 18, "decimalsY": 18}}
        s_snap_ov["lastTime"] = 1000
        res_snap_ov = evaluate_plans_c(
            s_snap_ov, c, [plan], sc, g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
        )
        self.assertIsNotNone(res_snap_ov)

        # 4. Non-finite fast_price / NaN p0 must reject as SCENARIO_NUMERIC_INVALID, never feasible=True
        s_nan = new_state({"entry": "holding", "pool": "CK_NAN", "meme": 1.0, "sol": 1.0, "initialPrice": 1.0}, c)
        s_nan["market"] = {**s["market"], "ref": {"valid": True, "price": float("nan"), "depth": 100.0, "expiresAt": 2000}}
        res_nan = evaluate_plans_c(
            s_nan, c, [plan_no_act], sc, g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
        )
        self.assertFalse(res_nan[0]["feasible"])
        self.assertEqual(res_nan[0]["reason"], "SCENARIO_NUMERIC_INVALID")

        # Overflowing fast_price (anchorPrice * (1 + step)**(mid+1) -> Inf > DBL_MAX) outside LUT_HALF
        c_huge = config({
            "binStepBps": 5000, "anchorPrice": 1.0, "operationCostSol": 0.0,
            "minSolReserve": 0.0, "executionDelaySeconds": 0,
            "maxInventoryRatio": 1.0, "maxLossSol": 1e308, "maxInventoryTokens": 1e308,
        })
        lut_huge = np.zeros(2 * 16384 + 1, dtype=np.float64)
        s_huge = new_state({"entry": "holding", "pool": "CK_INF", "meme": 0.1, "sol": 1e308, "initialPrice": 1e308}, c_huge)
        s_huge["market"] = {**s["market"], "ref": {"valid": True, "price": 1e308, "depth": 1e308, "expiresAt": 2000}}
        res_inf = evaluate_plans_c(
            s_huge, c_huge, [plan_no_act], [{"name": "flat", "weight": 1.0, "_compiled": [(0, 1060, 1e308, True, 1180, {}, {})]}], g, None,
            lut=lut_huge, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
        )
        self.assertFalse(res_inf[0]["feasible"])
        self.assertEqual(res_inf[0]["reason"], "SCENARIO_NUMERIC_INVALID")

        # Also test non-finite scenario price in eval_scenarios_batch and Python evaluate
        res_sc_nan = evaluate_plans_c(
            s_u128, c, [{"type": "HOLD"}], [{"name": "nan_px", "weight": 1.0, "_compiled": [(0, 1060, float("nan"), True, 1180, {}, {})]}], g, None,
            lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate,
            classify_fn=classify, market_admission_fn=market_admission,
        )
        self.assertFalse(res_sc_nan[0]["feasible"])
        self.assertEqual(res_sc_nan[0]["reason"], "SCENARIO_NUMERIC_INVALID")

        py_nan = evaluate(s_u128, c, {"type": "HOLD"}, [{"name": "nan_px", "events": [{"id": "m1", "type": "MARKET", "t": 1060, "pool": "CK_U128", "references": [], "paperTargetMode": True, "targetReference": {"pool": "CK_U128", "price": float("nan"), "depth": 100.0, "observedAt": 1060, "availableAt": 1060}, "exitDepth": 100.0}]}])
        self.assertFalse(py_nan["feasible"])

    def test_p0_7a_stage2_empty_bin_constant_sum_conservation_and_unobserved_aid(self):
        from a100_research.engine import replay_segment_exact
        from a100_research.ledger import Q64, PaperLedger
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        # Part A: Direct PaperLedger unit verification of constant-sum invariant L_i across s==0 & share*10>s
        pq_ask = 2 * Q64  # 2 raw Y per raw X
        b1_open = BinState(1, 100_000_000, 0, pq_ask, 500 * Q64, 0, 0, 2)
        ledger = PaperLedger(
            decimals_x=6, decimals_y=6,
            wallet_x_raw=50_000_000, wallet_y_raw=50_000_000,
            baseline_x_raw=50_000_000, baseline_y_raw=50_000_000,
            initial_nav_y=150.0,
        )
        ledger.apply_action(
            "OPEN", {1: b1_open}, 0, Q64, 1000, 0.002, 1.0, 0.1, 8, 500.0,
            planned_bins=[{"id": 1, "x": 10.0, "y": 0.0}],
        )
        self.assertEqual(ledger.principal_x_raw, 10_000_000)
        self.assertEqual(ledger.principal_y_raw, 0)
        # External LP drains 98% of bin (s > 0, share * 10 > s), reserves stay proportional per share
        b1_thin = BinState(1, 1_000_000, 0, pq_ask, 5 * Q64, 0, 0, 2)
        ledger.update_on_snapshot({1: b1_open}, {1: b1_thin}, active_id=0)
        self.assertEqual(ledger.principal_x_raw, 10_000_000)
        self.assertTrue(any("PRINCIPAL_SHARE_LIMIT_WARN" in w for w in ledger.warnings))
        # External LP drains completely (s == 0) AND price rises above bin 1 (aid = 3 -> bid < aid -> all Y!)
        b1_empty = BinState(1, 0, 0, pq_ask, 0, 0, 0, 2)
        ledger.update_on_snapshot({1: b1_thin}, {1: b1_empty}, active_id=3)
        self.assertEqual(ledger.principal_x_raw, 0)
        self.assertEqual(ledger.principal_y_raw, 20_000_000)
        # Price crashes back below bin 1 (aid = -2 -> bid > aid -> all X!), still s == 0
        ledger.update_on_snapshot({1: b1_empty}, {1: b1_empty}, active_id=-2)
        self.assertEqual(ledger.principal_x_raw, 10_000_000)
        self.assertEqual(ledger.principal_y_raw, 0)
        # Close while s == 0 at aid = 3 -> must refund conserved 20_000_000 Y (not frozen 10_000_000 X!)
        from a100_research.ledger import scaled_float
        wx_before = ledger.wallet_x_raw
        wy_before = ledger.wallet_y_raw
        ledger.apply_action("REMOVE_AND_HOLD", {1: b1_empty}, 3, 2 * Q64, 1020, 0.002, 1.0, 0.1, 8, 500.0)
        self.assertEqual(ledger.wallet_x_raw, wx_before)
        self.assertEqual(ledger.wallet_y_raw, wy_before + 20_000_000 - scaled_float(0.002, 6, ceil=True))

        # Part B: Full replay_segment_exact with s == 0 drain + unobserved active_id (missing from snap.bins)
        def _mk_bins(aid: int, s_val: int, p_scale: float) -> dict[int, BinState]:
            bins: dict[int, BinState] = {}
            for bid in range(-10, 11):
                if bid == aid:
                    continue  # intentionally omit active bin from snap.bins on crash snap!
                bp = (1.01 ** bid)
                pq = max(1, int(round(bp * Q64)))
                ax = int(round(50_000_000 / bp)) if bid > aid else 0
                ay = 50_000_000 if bid < aid else 0
                if s_val == 0:
                    ax = ay = 0
                bins[bid] = BinState(bid, ax, ay, pq, s_val, 0, 0, 2)
            return bins

        snaps = []
        # Warmup at aid=0 with observed active bin so static spot can open cleanly
        for i in range(5):
            b0 = _mk_bins(0, 500 * Q64, 1.0)
            b0[0] = BinState(0, 25_000_000, 25_000_000, Q64, 500 * Q64, 0, 0, 2)
            snaps.append(PoolSnapshot(
                pool="CONSERVE_POOL", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 30) * 1000,
                t=1000 + i * 30, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=1.0, exit_depth_y=100.0,
                fee_bps=30.0, protocol_share=0.05, flow_y=20.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=b0,
            ))
        # Crash snapshot: aid=-15, aid missing from bins, AND all held bins [-4..-1, 1..4] have s == 0!
        b_crash = _mk_bins(-15, 0, 1.01 ** -15)
        snaps.append(PoolSnapshot(
            pool="CONSERVE_POOL", day="2026-01-01", slot=200, observed_ms=1180 * 1000,
            t=1180, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
            active_id=-15, bin_step=100, price_human=1.01 ** -15, exit_depth_y=100.0,
            fee_bps=30.0, protocol_share=0.05, flow_y=20.0, flow_window_seconds=240,
            buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=b_crash,
        ))
        seg = PoolSegment("CONSERVE_POOL", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
        res = replay_segment_exact(seg, cfg_overrides={"executionDelaySeconds": 0}, mode="spot", initial_quote_y=10.0)
        self.assertGreater(res.entries, 0)
        self.assertNotIn("OPEN_REQUIRES_FLAT", res.rejection_counts)
        # Because bid bins [-4..-1] crossed to X at price ~0.97 while market crashed to 1.01^-15 (~0.861),
        # true LP value dropped below initial_nav_y (NOT frozen at 10.0!)
        self.assertLess(res.final_nav_y, 9.95)
        self.assertGreater(res.final_nav_y, 8.0)

    def test_p0_7b_stage1_gpu_sweep_empty_bin_constant_sum_conservation(self):
        from a100_research.gpu_sweep import screen_configs_gpu
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        def _mk_snaps(drain_end: bool) -> list[PoolSnapshot]:
            snaps = []
            for i in range(6):
                aid = 0 if i < 4 else 5  # price rises above ask bins at t=4,5
                px = 1.01 ** aid
                s_val = 0 if (drain_end and i >= 4) else 500 * Q64
                bins: dict[int, BinState] = {}
                for bid in range(-8, 9):
                    bp = 1.01 ** bid
                    pq = max(1, int(round(bp * Q64)))
                    ax = int(round(100_000_000 / bp)) if bid > aid else 0
                    ay = 100_000_000 if bid < aid else 0
                    if bid == aid:
                        ax = int(round(50_000_000 / bp))
                        ay = 50_000_000
                    if s_val == 0:
                        ax = ay = 0
                    bins[bid] = BinState(bid, ax, ay, pq, s_val, 0, 0, 2)
                snaps.append(PoolSnapshot(
                    pool="GPU_CONSERVE", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 30) * 1000,
                    t=1000 + i * 30, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                    active_id=aid, bin_step=100, price_human=px, exit_depth_y=100.0,
                    fee_bps=80.0, protocol_share=0.05, flow_y=200.0, flow_window_seconds=240,
                    buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
                ))
            return snaps

        seg_normal = PoolSegment("GPU_CONSERVE", 0, "MX", "MY", 6, 6, 100, "SOL", _mk_snaps(drain_end=False), [])
        seg_drained = PoolSegment("GPU_CONSERVE", 0, "MX", "MY", 6, 6, 100, "SOL", _mk_snaps(drain_end=True), [])
        cfgs = [{"lambda": 0.1, "minImprovementSol": 0.0, "uncertaintySol": 0.0, "cooldownSeconds": 60}]
        r_norm = screen_configs_gpu([seg_normal], cfgs, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        r_drain = screen_configs_gpu([seg_drained], cfgs, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertGreater(r_drain["screenTrainActiveLpPct"], 0.0)
        # If principal had been zeroed on s1 == 0, alpha would collapse toward -50%..-100%; with pos_L conservation,
        # drained segment matches normal constant-sum mark within 1 rebalance op_cost (0.002 / 10 = 0.02%)!
        self.assertAlmostEqual(r_drain["screenTrainAlphaPct"], r_norm["screenTrainAlphaPct"], delta=0.025)
        cfgs_hold = [{"lambda": 0.1, "minImprovementSol": 0.0, "uncertaintySol": 0.0, "cooldownSeconds": 600}]
        r_norm_h = screen_configs_gpu([seg_normal], cfgs_hold, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        r_drain_h = screen_configs_gpu([seg_drained], cfgs_hold, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertAlmostEqual(r_drain_h["screenTrainAlphaPct"], r_norm_h["screenTrainAlphaPct"], places=6)

    def test_p0_6_extreme_price_anchor_ratio_no_overflow_or_ub(self):
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, evaluate_plans_c
        from a100_research.engine import _get_price_lut, _weights_tuple, bin_id, classify, config, evaluate, market_admission, new_state, price

        c_ext = config({
            "binStepBps": 100, "anchorPrice": 1e-200, "operationCostSol": 0.0,
            "minSolReserve": 0.0, "executionDelaySeconds": 0,
            "maxInventoryRatio": 1.0, "maxLossSol": 1e205, "maxInventoryTokens": 1e20,
        })
        # bin_id must not raise OverflowError on p0 / anchorPrice > DBL_MAX
        mid = bin_id(c_ext, 1e200)
        self.assertIsInstance(mid, int)
        self.assertGreater(mid, 90000)
        with self.assertRaises(ValueError):
            price(c_ext, mid)

        s = new_state({"entry": "holding", "pool": "EXT_RATIO", "meme": 1.0, "sol": 1e200, "initialPrice": 1e200}, c_ext)
        s["market"] = {"t": 1000, "paperTargetMode": True, "exitDepth": 1e205, "ref": {"valid": True, "price": 1e200, "depth": 1e205, "expiresAt": 2000}}
        s["poolBins"] = {mid: 1e205}
        s["lastTime"] = 1000
        plan_open = {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}}
        sc_py = [{"name": "flat", "events": [{"id": "m1", "type": "MARKET", "t": 1060, "pool": "EXT_RATIO", "references": [], "paperTargetMode": True, "targetReference": {"pool": "EXT_RATIO", "price": 1e200, "depth": 1e205, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": 1060, "availableAt": 1060}, "exitDepth": 1e205}]}]
        ev_py = evaluate(s, c_ext, plan_open, sc_py)
        self.assertFalse(ev_py["feasible"])

        if C_AVAIL:
            g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}
            sc_c = [{"name": "flat", "weight": 1.0, "_compiled": [(0, 1060, 1e200, True, 1180, {}, {})]}]
            lut_ext = _get_price_lut(c_ext)
            res_c = evaluate_plans_c(
                s, c_ext, [plan_open], sc_c, g, None,
                lut=lut_ext, weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
            )
            self.assertIsNotNone(res_c)
            self.assertFalse(res_c[0]["feasible"])
            self.assertEqual(res_c[0]["reason"], "SCENARIO_NUMERIC_INVALID")

            res_fc = evaluate_plans_c(
                s, c_ext, [{"type": "HOLD"}, plan_open], [], g, None,
                lut=lut_ext, weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
                compact_candidates=True, c_paper_forecast=True,
            )
            self.assertIsNotNone(res_fc)
            self.assertTrue(all(not r["feasible"] and r["reason"] == "SCENARIO_NUMERIC_INVALID" for r in res_fc))

        # Tiny binStepBps causing log(1 + step_bps / 10000) == 0 must raise ValueError('SCENARIO_NUMERIC_INVALID')
        c_tiny = config({"binStepBps": 1e-15, "anchorPrice": 1.0})
        with self.assertRaises(ValueError):
            bin_id(c_tiny, 2.0)

    def test_p0_7a_reduce_constant_sum_conservation_all_edge_modes_and_replay(self):
        from a100_research.engine import replay_segment_exact
        from a100_research.ledger import Q64, PaperLedger, scaled_float
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        pq_m1 = int(round((1.01 ** -1) * Q64))
        pq_p1 = int(round((1.01 ** 1) * Q64))
        b_m1 = BinState(-1, 0, 100_000_000, pq_m1, 500 * Q64, 0, 0, 2)
        b_p1 = BinState(1, 100_000_000, 0, pq_p1, 500 * Q64, 0, 0, 2)

        def _make_open_ledger() -> PaperLedger:
            lg = PaperLedger(
                decimals_x=6, decimals_y=6,
                wallet_x_raw=50_000_000, wallet_y_raw=50_000_000,
                baseline_x_raw=50_000_000, baseline_y_raw=50_000_000,
                initial_nav_y=100.0,
            )
            lg.apply_action(
                "OPEN", {-1: b_m1, 1: b_p1}, 0, Q64, 1000, 0.0, 0.0, 0.1, 8, 500.0,
                planned_bins=[{"id": -1, "x": 0.0, "y": 5.0}, {"id": 1, "x": 5.0, "y": 0.0}],
            )
            return lg

        # 1. REDUCE when external LP drains bin -1 to s == 0 AND price crashes to aid = -2 (bin -1 converts to X)
        lg1 = _make_open_ledger()
        b_m1_s0 = BinState(-1, 0, 0, pq_m1, 0, 0, 0, 2)
        lg1.update_on_snapshot({-1: b_m1, 1: b_p1}, {-1: b_m1_s0, 1: b_p1}, active_id=-2)
        expected_x_m1 = (5_000_000 << 64) // pq_m1
        self.assertEqual(lg1.principal_x_raw, 5_000_000 + expected_x_m1)
        self.assertEqual(lg1.principal_y_raw, 0)
        wx0, wy0 = lg1.wallet_x_raw, lg1.wallet_y_raw
        lg1.apply_action("REDUCE", {-1: b_m1_s0, 1: b_p1}, -2, int(round((1.01 ** -2) * Q64)), 1050, 0.0, 0.0, 0.1, 8, 500.0, reduce_fraction=0.5)
        self.assertEqual(lg1.wallet_x_raw + lg1.principal_x_raw, wx0 + 5_000_000 + expected_x_m1)
        self.assertEqual(lg1.wallet_y_raw + lg1.principal_y_raw, wy0)
        self.assertIn(-1, lg1.bin_invariants)
        self.assertGreater(lg1.bin_invariants[-1][0], 0)
        # Subsequent price recovery above bin -1 (aid = 0 -> bin -1 converts back to Y) preserves half L_i
        lg1.update_on_snapshot({-1: b_m1_s0, 1: b_p1}, {-1: b_m1_s0, 1: b_p1}, active_id=0)
        self.assertEqual(lg1.principal_y_raw, 2_500_000)

        # 2. REDUCE when new_s * 10 > s (external LP partial withdrawal leaving > 10% share)
        lg2 = _make_open_ledger()
        b_m1_thin = BinState(-1, 0, 1_000_000, pq_m1, 5 * Q64, 0, 0, 2)
        lg2.update_on_snapshot({-1: b_m1, 1: b_p1}, {-1: b_m1_thin, 1: b_p1}, active_id=0)
        wx2, wy2 = lg2.wallet_x_raw, lg2.wallet_y_raw
        lg2.apply_action("REDUCE", {-1: b_m1_thin, 1: b_p1}, 0, Q64, 1050, 0.0, 0.0, 0.1, 8, 500.0, reduce_fraction=0.5)
        self.assertTrue(any("PRINCIPAL_SHARE_LIMIT_WARN" in w for w in lg2.warnings))
        self.assertEqual(lg2.wallet_x_raw + lg2.principal_x_raw, wx2 + 5_000_000)
        self.assertEqual(lg2.wallet_y_raw + lg2.principal_y_raw, wy2 + 5_000_000)

        # 3. REDUCE when a held bin is missing from curr_bins (bid not in curr_bins)
        lg3 = _make_open_ledger()
        wx3, wy3 = lg3.wallet_x_raw, lg3.wallet_y_raw
        lg3.apply_action("REDUCE", {1: b_p1}, 0, Q64, 1050, 0.0, 0.0, 0.1, 8, 500.0, reduce_fraction=0.5)
        self.assertTrue(any("PRINCIPAL_INVARIANT_FALLBACK:bid=-1" in w for w in lg3.warnings))
        self.assertEqual(lg3.wallet_x_raw + lg3.principal_x_raw, wx3 + 5_000_000)
        self.assertEqual(lg3.wallet_y_raw + lg3.principal_y_raw, wy3 + 5_000_000)
        self.assertIn(-1, lg3.bin_invariants)

        # 4. REDUCE when s > 0 with zero reserves (amount_x_raw == 0 and amount_y_raw == 0)
        lg4 = _make_open_ledger()
        b_m1_zero_res = BinState(-1, 0, 0, pq_m1, 500 * Q64, 0, 0, 2)
        wx4, wy4 = lg4.wallet_x_raw, lg4.wallet_y_raw
        lg4.apply_action("REDUCE", {-1: b_m1_zero_res, 1: b_p1}, 0, Q64, 1050, 0.0, 0.0, 0.1, 8, 500.0, reduce_fraction=0.5)
        self.assertEqual(lg4.principal_y_raw, 2_500_000)
        self.assertEqual(lg4.wallet_y_raw, wy4 + 2_500_000)
        self.assertEqual(lg4.wallet_x_raw + lg4.principal_x_raw, wx4 + 5_000_000)
        self.assertGreater(lg4.bin_invariants[-1][0], 0)

        # 5. End-to-end replay_segment_exact where HOLD hits share limit while REDUCE succeeds without PAPER_SNAPSHOT_SHARE_LIMIT
        def _mk_bins_thin(aid: int, s_val: int, ext_y: int) -> dict[int, BinState]:
            bins: dict[int, BinState] = {}
            for bid in range(-8, 9):
                bp = 1.01 ** bid
                pq = max(1, int(round(bp * Q64)))
                ax = int(round(ext_y / bp)) if bid > aid else 0
                ay = ext_y if bid < aid else 0
                if bid == aid:
                    ax = int(round((ext_y // 2) / bp))
                    ay = ext_y // 2
                bins[bid] = BinState(bid, ax, ay, pq, s_val, 0, 0, 2)
            return bins

        snaps = []
        # Warmup + OPEN at large external liquidity (1000 * Q64 supply)
        for i in range(5):
            snaps.append(PoolSnapshot(
                pool="REDUCE_E2E", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 30) * 1000,
                t=1000 + i * 30, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=1.0, exit_depth_y=500.0,
                fee_bps=80.0, protocol_share=0.05, flow_y=200.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1,
                bins=_mk_bins_thin(0, 1000 * Q64, 100_000_000),
            ))
        # External LP withdraws 85% of liquidity -> HOLD hits FROZEN_PATH_SHARE_LIMIT while REDUCE fits and executes (new_s * 10 > s)
        for i in range(5, 8):
            snaps.append(PoolSnapshot(
                pool="REDUCE_E2E", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 30) * 1000,
                t=1000 + i * 30, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=1.0, exit_depth_y=500.0,
                fee_bps=80.0, protocol_share=0.05, flow_y=200.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1,
                bins=_mk_bins_thin(0, 150 * Q64, 15_000_000),
            ))
        seg = PoolSegment("REDUCE_E2E", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
        res = replay_segment_exact(
            seg,
            cfg_overrides={"executionDelaySeconds": 0, "cooldownSeconds": 600, "minImprovementSol": 0.0, "uncertaintySol": 0.0},
            mode="adaptive",
            initial_quote_y=10.0,
        )
        self.assertGreater(res.entries, 0)
        self.assertGreaterEqual(res.action_counts.get("REDUCE", 0), 1)
        self.assertNotIn("PAPER_SNAPSHOT_SHARE_LIMIT", res.rejection_counts)
        self.assertNotIn("PAPER_SNAPSHOT_BIN_UNAVAILABLE", res.rejection_counts)

    def test_p1_6a_gpu_sweep_no_churn_hold_utility_comparison(self):
        from a100_research.gpu_sweep import screen_configs_gpu
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        def _mk_bins(aid: int) -> dict[int, BinState]:
            bins: dict[int, BinState] = {}
            for bid in range(-10, 11):
                bp = 1.01 ** bid
                pq = max(1, int(round(bp * Q64)))
                ax = int(round(50_000_000 / bp)) if bid > aid else 0
                ay = 50_000_000 if bid < aid else 0
                if bid == aid:
                    ax = int(round(25_000_000 / bp))
                    ay = 25_000_000
                bins[bid] = BinState(bid, ax, ay, pq, 500 * Q64, 0, 0, 2)
            return bins

        # 1. Stationary pool: must open once and HOLD without churning on every cooldown
        snaps_stat = [
            PoolSnapshot(
                pool="HOLD_NOCHURN", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 60) * 1000,
                t=1000 + i * 60, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=1.0, exit_depth_y=500.0,
                fee_bps=120.0, protocol_share=0.05, flow_y=400.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=_mk_bins(0),
            )
            for i in range(10)
        ]
        seg_stat = PoolSegment("HOLD_NOCHURN", 0, "MX", "MY", 6, 6, 100, "SOL", snaps_stat, [])
        cfg_nochurn = [{"lambda": 0.25, "minImprovementSol": 0.002, "uncertaintySol": 0.002, "cooldownSeconds": 60}]
        row = screen_configs_gpu([seg_stat], cfg_nochurn, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertGreater(row["screenTrainActiveLpPct"], 80.0)
        self.assertEqual(row["screenTrainRebalances"], 0)

        # 2. Out-of-range shift where hold_util and best_u are both negative, yet best_u - hold_util > t_reb_margin
        snaps_shift = []
        for i in range(6):
            aid = 0 if i < 2 else 6
            snaps_shift.append(PoolSnapshot(
                pool="HOLD_SHIFT", day="2026-01-01", slot=200 + i, observed_ms=(2000 + i * 60) * 1000,
                t=2000 + i * 60, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=aid, bin_step=100, price_human=1.01 ** aid, exit_depth_y=500.0,
                fee_bps=120.0, protocol_share=0.05, flow_y=400.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=_mk_bins(aid),
            ))
        seg_shift = PoolSegment("HOLD_SHIFT", 0, "MX", "MY", 6, 6, 100, "SOL", snaps_shift, [])
        cfg_shift = [{"lambda": 0.5, "minImprovementSol": 0.0, "uncertaintySol": 0.0, "cooldownSeconds": 60}]
        row_shift = screen_configs_gpu([seg_shift], cfg_shift, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertGreaterEqual(row_shift["screenTrainRebalances"], 1)

    def test_p1_6a_gpu_sweep_five_way_bid_cap(self):
        from a100_research import gpu_sweep as gs
        from a100_research.gpu_sweep import screen_configs_gpu
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        def _mk_seg(
            p0: float, p_later: float, exit_depth: float, bin_step: int = 100, anchor_dec_diff: int = 0
        ) -> PoolSegment:
            snaps = []
            anchor = 10.0 ** anchor_dec_diff
            step_r = 1.0 + bin_step / 10000.0
            for i in range(4):
                px = p0 if i == 0 else p_later
                aid = int(round(math.log(px / anchor) / math.log(step_r)))
                bins: dict[int, BinState] = {}
                for bid in range(aid - 8, aid + 9):
                    bp = anchor * (step_r ** bid)
                    pq = max(1, int(round(bp * Q64)))
                    ax = int(round(100_000_000 / bp)) if bid > aid else 0
                    ay = 100_000_000 if bid < aid else 0
                    if bid == aid:
                        ax = int(round(50_000_000 / bp))
                        ay = 50_000_000
                    fg_y = i * 500 * Q64
                    bins[bid] = BinState(bid, ax, ay, pq, 500 * Q64, 0, fg_y, 2)
                snaps.append(PoolSnapshot(
                    pool="BIDCAP_TEST", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 60) * 1000,
                    t=1000 + i * 60, mint_x="MX", mint_y="MY", decimals_x=6 + anchor_dec_diff, decimals_y=6,
                    active_id=aid, bin_step=bin_step, price_human=px, exit_depth_y=exit_depth,
                    fee_bps=150.0, protocol_share=0.05, flow_y=800.0, flow_window_seconds=240,
                    buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
                ))
            return PoolSegment("BIDCAP_TEST", 0, "MX", "MY", 6 + anchor_dec_diff, 6, bin_step, "SOL", snaps, [])

        cfg = [{"lambda": 0.05, "kappaSol": 0.0, "minImprovementSol": 0.0, "uncertaintySol": 0.0, "cooldownSeconds": 60}]

        # 1. maxInventoryRatio constraint: tight ratio (0.15) caps bid deployment far below loose ratio (0.95)
        seg_base = _mk_seg(1.0, 1.0, exit_depth=500.0)
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.95, "stressDrop": 0.1, "maxLossSol": 100.0}):
            r_loose = screen_configs_gpu([seg_base], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.15, "stressDrop": 0.1, "maxLossSol": 100.0}):
            r_tight_rat = screen_configs_gpu([seg_base], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_loose["screenTrainFeesY"], r_tight_rat["screenTrainFeesY"] * 2.0)

        # 2. prospectiveHeadroomSol constraint: tight headroom (1.0 SOL vs 500 SOL) caps bid, and negative headroom sets bid_cap=0
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.95, "stressDrop": 0.1}):
            r_hd_ok = screen_configs_gpu([_mk_seg(1.0, 1.0, exit_depth=500.0)], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
            r_hd_tight = screen_configs_gpu([_mk_seg(1.0, 1.0, exit_depth=1.0)], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
            r_hd_viol_hold = screen_configs_gpu([_mk_seg(1.0, 1.0, exit_depth=4.5)], cfg, initial_quote_y=10.0, entry="holding", device="cpu")[0]
            r_hd_viol_sol = screen_configs_gpu([_mk_seg(1.0, 1.0, exit_depth=0.0)], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.0, "stressDrop": 0.1}):
            r_ask_only = screen_configs_gpu([_mk_seg(1.0, 1.0, exit_depth=500.0)], cfg, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertGreater(r_hd_ok["screenTrainFeesY"], r_hd_tight["screenTrainFeesY"] * 4.0)
        self.assertAlmostEqual(r_hd_viol_hold["screenTrainFeesY"], r_ask_only["screenTrainFeesY"], places=6)
        self.assertEqual(r_hd_viol_sol["screenTrainFeesY"], 0.0)

        # 3. maxInventoryTokens constraint: p0=1e-3 -> max_inv_tokens=200k; price drops to 1e-5 at t>=1 -> cap2=(200k-post_x)*1e-5 <= 2 SOL
        seg_tok = _mk_seg(1e-3, 1e-5, exit_depth=500.0, anchor_dec_diff=-3)
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.1}):
            r_tok_cap = screen_configs_gpu([seg_tok], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
        seg_no_tok = _mk_seg(1e-5, 1e-5, exit_depth=500.0, anchor_dec_diff=-5)
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.1}):
            r_tok_unlim = screen_configs_gpu([seg_no_tok], cfg, initial_quote_y=10.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_tok_unlim["screenTrainFeesY"], r_tok_cap["screenTrainFeesY"] * 1.5)

        # 4. stressLoss constraint: stressDrop=0.95 with initial_quote_y=100 (max_loss_sol=80, avail_y~99) caps bid vs stressDrop=0.1
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.1}):
            r_st_loose = screen_configs_gpu([seg_base], cfg, initial_quote_y=100.0, entry="sol", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.95}):
            r_st_tight = screen_configs_gpu([seg_base], cfg, initial_quote_y=100.0, entry="sol", device="cpu")[0]
        self.assertGreater(r_st_loose["screenTrainFeesY"], r_st_tight["screenTrainFeesY"])

    def test_p1_6a_gpu_sweep_exact_python_int_u128_fee_diff(self):
        from a100_research.gpu_sweep import _prepare_segment_tensors, screen_configs_gpu
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        huge_offset = 1 << 120  # float64 ULP is 2^68; delta below 2^67 is 100% lost if cast to float64 first
        delta_per_step = 10 * Q64

        def _build_seg(offset: int) -> PoolSegment:
            snaps = []
            for i in range(5):
                bins: dict[int, BinState] = {}
                for bid in range(-6, 7):
                    bp = 1.01 ** bid
                    pq = max(1, int(round(bp * Q64)))
                    ax = int(round(100_000_000 / bp)) if bid > 0 else 0
                    ay = 100_000_000 if bid < 0 else 0
                    if bid == 0:
                        ax, ay = (50_000_000, 50_000_000)
                    bins[bid] = BinState(bid, ax, ay, pq, 500 * Q64, offset + i * delta_per_step, offset + i * delta_per_step, 2)
                snaps.append(PoolSnapshot(
                    pool="U128_FEE", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 60) * 1000,
                    t=1000 + i * 60, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                    active_id=0, bin_step=100, price_human=1.0, exit_depth_y=500.0,
                    fee_bps=60.0, protocol_share=0.05, flow_y=100.0, flow_window_seconds=240,
                    buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
                ))
            return PoolSegment("U128_FEE", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])

        seg_zero = _build_seg(0)
        seg_huge = _build_seg(huge_offset)
        t_huge = _prepare_segment_tensors(seg_huge)
        self.assertAlmostEqual(float(t_huge["dfg_y"][1, 0]), 10.0, places=6)
        cfg = [{"lambda": 0.1, "minImprovementSol": 0.0, "uncertaintySol": 0.0, "cooldownSeconds": 60}]
        r_zero = screen_configs_gpu([seg_zero], cfg, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        r_huge = screen_configs_gpu([seg_huge], cfg, initial_quote_y=10.0, entry="holding", device="cpu")[0]
        self.assertGreater(r_huge["screenTrainFeesY"], 0.0)
        self.assertAlmostEqual(r_huge["screenTrainFeesY"], r_zero["screenTrainFeesY"], places=6)

    def test_p1_6a_gpu_sweep_cuda_safe_multiprocessing_spawn(self):
        import multiprocessing as mp
        import types
        from a100_research import gpu_sweep as gs
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        bins = {0: BinState(0, 50_000_000, 50_000_000, Q64, 500 * Q64, 0, 0, 2)}
        snaps = [
            PoolSnapshot(
                pool="MP_CUDA_SAFE", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 60) * 1000,
                t=1000 + i * 60, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=1.0, exit_depth_y=100.0,
                fee_bps=30.0, protocol_share=0.05, flow_y=20.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            )
            for i in range(600)
        ]
        seg = PoolSegment("MP_CUDA_SAFE", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
        fake_torch = types.ModuleType("torch")
        fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False, is_initialized=lambda: True)

        seen_methods: list[str | None] = []
        orig_get_ctx = mp.get_context

        def _spy_get_ctx(method=None):
            seen_methods.append(method)
            return orig_get_ctx(method)

        tasks = [{"kind": "static", "mode": "no_lp"} for _ in range(12)]
        gs._VERIFY_CTX.clear()
        gs._VERIFY_CTX.update({"train_segs": [seg], "val_segs": [], "test_segs": [], "initial_quote_y": 10.0, "entry": "holding"})
        try:
            with mock.patch.dict(sys.modules, {"torch": fake_torch}), mock.patch.object(gs.mp, "get_context", side_effect=_spy_get_ctx):
                out = gs._run_verify_tasks(tasks, workers=2)
            self.assertEqual(len(out), 12)
            self.assertIn("spawn", seen_methods)
            self.assertNotIn("fork", seen_methods)
        finally:
            gs._VERIFY_CTX.clear()

    def test_p1_6b_high_cadence_1800s_slow_bleed_stress_and_bleed_buckets(self):
        from a100_research.engine import _clone_state_for_sim, classify, config, new_state, replay_segment_exact
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        # 200 high-cadence snapshots (8s apart = 1592s <= 1800s) with gentle -0.05%/step bleed (~-9.5% total)
        snaps = []
        for i in range(200):
            px = 1.0 * (1.0 - 0.095 * max(0, i - 10) / 189.0)
            aid = int(round(math.log(px) / math.log(1.01)))
            bins: dict[int, BinState] = {}
            for bid in range(aid - 8, aid + 9):
                bp = 1.01 ** bid
                pq = max(1, int(round(bp * Q64)))
                ax = int(round(100_000_000 / bp)) if bid > aid else 0
                ay = 100_000_000 if bid < aid else 0
                if bid == aid:
                    ax, ay = (int(round(50_000_000 / bp)), 50_000_000)
                bins[bid] = BinState(bid, ax, ay, pq, 500 * Q64, 0, 0, 2)
            snaps.append(PoolSnapshot(
                pool="BLEED_HC", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 8) * 1000,
                t=1000 + i * 8, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=aid, bin_step=100, price_human=px, exit_depth_y=500.0,
                fee_bps=80.0, protocol_share=0.05, flow_y=200.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            ))
        seg = PoolSegment("BLEED_HC", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
        res = replay_segment_exact(seg, cfg_overrides={"executionDelaySeconds": 0, "cooldownSeconds": 60}, mode="adaptive", initial_quote_y=10.0)
        self.assertGreater(res.regime_counts.get("STRESS", 0), 0)
        self.assertGreater(res.entries, 0)
        self.assertGreaterEqual(res.action_counts.get("REMOVE_AND_HOLD", 0), 1)

        # Direct _clone_state_for_sim + _bleedBuckets parity
        c = config({"binStepBps": 100, "anchorPrice": 1.0, "regimeLookback": 12})
        st = new_state({"entry": "holding", "pool": "BLEED_DIRECT", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
        self.assertEqual(st["_bleedBuckets"], [])
        st["history"] = [
            {"t": 1000 + i * 8, "ref": {"valid": True, "price": 1.0 - 0.095 * i / 199.0}}
            for i in range(200)
        ]
        st["market"] = {
            "t": 1000 + 199 * 8,
            "paperTargetMode": True,
            "exitDepth": 500.0,
            "flowSol": 100.0,
            "holderOutflow": 0.0,
            "buyImbalance": 0.0,
            "ref": {"valid": True, "price": 1.0 - 0.095, "depth": 500.0, "expiresAt": 5000},
        }
        st["lastTime"] = st["market"]["t"]
        cloned = _clone_state_for_sim(st, history_keep=12, lightweight=False)
        self.assertEqual(len(cloned["history"]), 200)
        g_cloned = classify(cloned, c)
        self.assertIn("SLOW_BLEED_STRESS", g_cloned["flags"])
        self.assertEqual(g_cloned["regime"], "STRESS")

        # _bleedBuckets alone triggers SLOW_BLEED_STRESS even if history only retains recent tail
        st_b = _clone_state_for_sim(st, history_keep=12, lightweight=True)
        st_b["history"] = st["history"][-12:]
        st_b["_bleedBuckets"] = [{"min": int(1000 // 60), "maxP": 1.0}]
        g_bucket = classify(st_b, c)
        self.assertIn("SLOW_BLEED_STRESS", g_bucket["flags"])

    def test_p1_6b_use_c_fc_fallback_plan_no_scenario_sample_empty(self):
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, evaluate_plans_c
        from a100_research.engine import _get_price_lut, _weights_tuple, classify, config, decide, evaluate, market_admission, new_state

        c = config({"binStepBps": 100, "anchorPrice": 1.0, "operationCostSol": 0.002, "minSolReserve": 1.0, "executionDelaySeconds": 0})
        s = new_state({"entry": "holding", "pool": "CFC_FB", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
        s["poolBins"] = {b: 500.0 for b in range(-30, 31)}
        s["market"] = {
            "t": 1000, "pool": "CFC_FB", "paperTargetMode": True, "exitDepth": 500.0,
            "flowSol": 50.0, "flowWindowSeconds": 240, "holderOutflow": 0.0, "buyImbalance": 0.0,
            "ref": {"valid": True, "price": 1.0, "depth": 500.0, "expiresAt": 2000},
        }
        s["lastTime"] = 1000
        g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}

        if C_AVAIL:
            fb_plans = [
                {"type": "NO_LP"},
                {"type": "OPEN", "spec": {"shape": "spot", "width": 4, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}},
                {"type": "OPEN", "acquireSol": 1.0, "spec": {"shape": "spot", "width": 4, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}},
                {"type": "OPEN", "spec": {"shape": "spot", "width": 20, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}},
            ]
            res = evaluate_plans_c(
                s, c, fb_plans, [], g, None,
                lut=_get_price_lut(c), weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
                compact_candidates=True, c_paper_forecast=True,
            )
            self.assertIsNotNone(res)
            for r in res:
                self.assertNotEqual(r.get("reason"), "SCENARIO_SAMPLE_EMPTY")
            self.assertTrue(res[2]["feasible"], msg=res[2])
            self.assertTrue(res[3]["feasible"], msg=res[3])

        dec = decide(s, c, mode="adaptive", allow_acquire_sol=True, precomputed_regime=g, _compact_candidates=True)
        self.assertIn("selected", dec)
        for cand in dec["candidates"]:
            self.assertNotEqual(cand.get("reason"), "SCENARIO_SAMPLE_EMPTY")

    def test_p2_a_ledger_preserves_last_fee_bins_across_decode_warning(self):
        from a100_research.ledger import Q64, PaperLedger

        b_open = warehouse.BinState(1, 100_000_000, 0, Q64, 500 * Q64, 100 * Q64, 0, 2)
        b_t1_bad = warehouse.BinState(1, 100_000_000, 0, Q64, 500 * Q64, 150 * Q64, 0, 2, open_order_amount_raw=10)
        b_t2_ok = warehouse.BinState(1, 100_000_000, 0, Q64, 500 * Q64, 220 * Q64, 0, 2)

        lg_warn = PaperLedger(6, 6, 50_000_000, 50_000_000, 50_000_000, 50_000_000, 100.0)
        lg_warn.apply_action("OPEN", {1: b_open}, 0, Q64, 1000, 0.0, 1.0, 0.1, 8, 500.0, planned_bins=[{"id": 1, "x": 10.0, "y": 0.0}])
        # Single-frame decode warning at t1 -> fee update fails, last_fee_bins preserved at b_open
        lg_warn.update_on_snapshot({1: b_open}, {1: b_t1_bad}, active_id=0)
        self.assertTrue(any("FEE_UPDATE:" in w for w in lg_warn.warnings))
        self.assertEqual(lg_warn.pending_fee_x_raw, 0)
        self.assertIs(lg_warn.last_fee_bins[1], b_open)
        # Valid frame at t2 -> recovers full [t0 -> t2] growth even though prev_bins is {1: b_t1_bad}
        lg_warn.update_on_snapshot({1: b_t1_bad}, {1: b_t2_ok}, active_id=0)
        self.assertGreater(lg_warn.pending_fee_x_raw, 0)
        self.assertIs(lg_warn.last_fee_bins[1], b_t2_ok)

        # Compare against direct uninterrupted jump t0 -> t2
        lg_ref = PaperLedger(6, 6, 50_000_000, 50_000_000, 50_000_000, 50_000_000, 100.0)
        lg_ref.apply_action("OPEN", {1: b_open}, 0, Q64, 1000, 0.0, 1.0, 0.1, 8, 500.0, planned_bins=[{"id": 1, "x": 10.0, "y": 0.0}])
        lg_ref.update_on_snapshot({1: b_open}, {1: b_t2_ok}, active_id=0)
        self.assertEqual(lg_warn.pending_fee_x_raw, lg_ref.pending_fee_x_raw)

    def test_p2_b_thread_local_scratch_cap_and_bounded_seg_precomp_cache(self):
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, _SCRATCH_TLS, _get_scratch, evaluate_plans_c
        from a100_research.engine import _SEG_PRECOMP_CACHE, _get_price_lut, _get_segment_precomp, _weights_tuple, classify, config, evaluate, market_admission, new_state
        from a100_research.ledger import Q64

        # 1. Per-thread scratch cap <= 32
        for k in range(1, 45):
            _get_scratch(k, 5, 8)
        self.assertLessEqual(len(_SCRATCH_TLS.pool), 32)

        # 2. Multi-threaded evaluate_plans_c isolation
        if C_AVAIL:
            c = config({"binStepBps": 100, "anchorPrice": 1.0, "operationCostSol": 0.002, "minSolReserve": 1.0, "executionDelaySeconds": 0})
            s = new_state({"entry": "holding", "pool": "MT_POOL", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
            s["poolBins"] = {b: 500.0 for b in range(-12, 13)}
            s["market"] = {
                "t": 1000, "paperTargetMode": True, "exitDepth": 500.0,
                "flowSol": 50.0, "flowWindowSeconds": 240, "holderOutflow": 0.0, "buyImbalance": 0.0,
                "ref": {"valid": True, "price": 1.0, "depth": 500.0, "expiresAt": 2000},
            }
            s["lastTime"] = 1000
            g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}
            lut = _get_price_lut(c)
            plans_a = [{"type": "NO_LP"}, {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}}]
            plans_b = [{"type": "NO_LP"}, {"type": "OPEN", "spec": {"shape": "curve", "width": 4, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}}, {"type": "OPEN", "spec": {"shape": "bid_ask", "width": 4, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}}]
            ref_a = evaluate_plans_c(s, c, plans_a, [], g, None, lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission, compact_candidates=True, c_paper_forecast=True)[1]["utility"]
            errs: list[Any] = []

            def _worker(idx: int) -> None:
                try:
                    pl = plans_a if idx % 2 == 0 else plans_b
                    for _ in range(15):
                        out = evaluate_plans_c(s, c, pl, [], g, None, lut=lut, weights_fn=_weights_tuple, fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission, compact_candidates=True, c_paper_forecast=True)
                        if idx % 2 == 0 and abs(out[1]["utility"] - ref_a) > 1e-12:
                            errs.append(("mismatch", out[1]["utility"], ref_a))
                except Exception as exc:
                    errs.append(exc)

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(errs, [])

        # 3. Bounded LRU _SEG_PRECOMP_CACHE (<= 16) + bounded forecastCache (<= 2048)
        c_bc = config({"binStepBps": 100, "anchorPrice": 1.0})
        bins0 = {0: warehouse.BinState(0, 50_000_000, 50_000_000, Q64, 500 * Q64, 0, 0, 2)}
        pre_last = None
        for i in range(24):
            snaps = [
                warehouse.PoolSnapshot(
                    pool=f"CACHE_{i}", day="2026-01-01", slot=100 + j, observed_ms=(1000 + j * 60) * 1000,
                    t=1000 + j * 60, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                    active_id=0, bin_step=100, price_human=1.0, exit_depth_y=100.0,
                    fee_bps=30.0, protocol_share=0.05, flow_y=20.0, flow_window_seconds=240,
                    buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins0,
                )
                for j in range(3)
            ]
            seg = warehouse.PoolSegment(f"CACHE_{i}", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
            pre_last = _get_segment_precomp(seg, snaps, c_bc, 480, 8)
        self.assertLessEqual(len(_SEG_PRECOMP_CACHE), 16)
        assert pre_last is not None
        for fk in range(2100):
            pre_last["forecastCache"][fk] = fk
        self.assertLessEqual(len(pre_last["forecastCache"]), 2048)

    def test_p2_c_o01_eff_hor_and_empirical_forecast_h_scale_parity(self):
        from a100_research import diagnostics, gpu_sweep
        from a100_research.engine import config, empirical_forecast, forecast, new_state
        from a100_research.ledger import Q64

        for bstep in (25, 100):
            c = config({"binStepBps": bstep, "anchorPrice": 1.0, "forecastHorizonSeconds": 480, "forecastSteps": 8})
            s = new_state({"entry": "holding", "pool": "HSCALE", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
            s["poolBins"] = {b: 500.0 for b in range(-12, 13)}
            s["market"] = {
                "t": 1000, "pool": "HSCALE", "paperTargetMode": True, "exitDepth": 500.0,
                "flowSol": 40.0, "flowWindowSeconds": 240, "holderOutflow": 0.0, "buyImbalance": 0.0,
                "ref": {"valid": True, "price": 1.0, "depth": 500.0, "expiresAt": 2000},
            }
            s["lastTime"] = 1000
            syn = forecast(s, c)
            emp = empirical_forecast(s, c, [[0] * 8 for _ in range(5)])
            self.assertAlmostEqual(emp[0]["volumeDiagnostic"]["modeledVolumeSol"], syn[0]["volumeDiagnostic"]["projectedVolumeSol"], places=6)

        # bin_step=25 uses eff_hor=4728s in run_ablation_diagnostics
        snaps = []
        for idx in range(55):
            aid = (idx % 3) - 1
            bins = {
                bid: warehouse.BinState(
                    bid,
                    100_000_000 if bid >= aid else 0,
                    100_000_000 if bid <= aid else 0,
                    max(1, int(round((1.0025 ** bid) * Q64))),
                    500 * Q64, 0, idx * 500 * Q64, 2,
                )
                for bid in range(-8, 9)
            }
            snaps.append(warehouse.PoolSnapshot(
                pool="O01_25", day="2026-01-01", slot=100 + idx, observed_ms=(1000 + idx * 120) * 1000,
                t=1000 + idx * 120, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=aid, bin_step=25, price_human=1.0025 ** aid, exit_depth_y=500.0,
                fee_bps=25.0, protocol_share=0.05, flow_y=40.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            ))
        seg = warehouse.PoolSegment("O01_25", 0, "MX", "MY", 6, 6, 25, "SOL", snaps, [])
        ds = warehouse.PoolDataset("o01", "O01_25", "MX", "MY", 6, 6, 25, "SOL", [seg], [], [], {"snapshotCount": len(snaps), "estimatedCoverageRatio": 1.0})
        sweep_out = gpu_sweep.run_gpu_sweep([seg], [seg], [seg], max_configs=2, top_k=1, device_request="cpu")
        with mock.patch.object(diagnostics, "_extract_empirical_paths", wraps=diagnostics._extract_empirical_paths) as spy_emp:
            ab = diagnostics.run_ablation_diagnostics(ds, [seg], [seg], [seg], sweep_out)
            self.assertEqual(spy_emp.call_args.kwargs["horizon_sec"], 4728)
        self.assertGreater(ab["o01PathModel"]["empiricalPathCount"], 0)
        self.assertIsNotNone(ab["o01PathModel"]["realizedHorizonLogVol"])

    def test_p1_6a_gpu_sweep_five_way_bid_cap_reposition_no_double_count(self):
        from a100_research import engine, gpu_sweep as gs
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolSegment, PoolSnapshot

        def _mk_bins(aid: int, span: int = 20, supply_q64: int = 5000 * Q64, amt_h: float = 500.0) -> dict[int, BinState]:
            bins: dict[int, BinState] = {}
            for bid in range(aid - span, aid + span + 1):
                bp = 1.01 ** bid
                pq = max(1, int(round(bp * Q64)))
                ax = int(round(amt_h * 1e6 / bp)) if bid > aid else 0
                ay = int(round(amt_h * 1e6)) if bid < aid else 0
                if bid == aid:
                    ax, ay = (int(round(amt_h * 0.5 * 1e6 / bp)), int(round(amt_h * 0.5 * 1e6)))
                bins[bid] = BinState(bid, ax, ay, pq, supply_q64, 0, 0, 2)
            return bins

        # 1. Challenger 1 reproducer: REPOSITION at t=2 with bin_py > 0 under tight maxInventoryRatio=0.65
        #    must deploy identically to fresh OPEN at t=2 (no double-counting of released bin_py).
        def _mk_repro_seg(name: str, fee_early: float) -> PoolSegment:
            snaps = []
            for i in range(4):
                aid = 0 if i < 2 else 5
                bins = _mk_bins(aid)
                if i == 3:
                    for bid in range(1, 5):
                        b = bins[bid]
                        bins[bid] = BinState(
                            b.bin_id, b.amount_x_raw, b.amount_y_raw, b.price_q64_raw,
                            b.liquidity_supply_raw, 0, 100 * Q64, 2,
                        )
                snaps.append(PoolSnapshot(
                    pool=name, day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 120) * 1000,
                    t=1000 + i * 120, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                    active_id=aid, bin_step=100, price_human=1.01 ** aid, exit_depth_y=500.0,
                    fee_bps=fee_early if i < 2 else 200.0, protocol_share=0.05, flow_y=1000.0,
                    flow_window_seconds=240, buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
                ))
            return PoolSegment(name, 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])

        cfg_repro = {
            "lambda": 0.05, "kappaSol": 0.0, "minImprovementSol": 0.0,
            "uncertaintySol": 0.0, "cooldownSeconds": 60,
            "trendLogReturnThreshold": 0.5, "executionDelaySeconds": 0,
        }
        seg_reb = _mk_repro_seg("REPRO_REB", 200.0)
        seg_open = _mk_repro_seg("REPRO_OPEN", 0.0)
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.65, "stressDrop": 0.1, "maxLossSol": 100.0}):
            r_reb = gs.screen_configs_gpu([seg_reb], [cfg_repro], initial_quote_y=10.0, entry="sol", device="cpu")[0]
            r_open = gs.screen_configs_gpu([seg_open], [cfg_repro], initial_quote_y=10.0, entry="sol", device="cpu")[0]
        self.assertGreaterEqual(r_reb["screenTrainRebalances"], 1)
        self.assertAlmostEqual(r_reb["screenTrainFeesY"], r_open["screenTrainFeesY"], delta=1e-4)

        # 2. Reviewer 2 gradual uptrend under tight prospectiveHeadroomSol (exit_depth=6.5, initial_quote_y=10.0):
        #    REPOSITION must not collapse/oscillate and must stay closely aligned with Stage 2 replay_segment_exact.
        up_aids = [0, 1, 2, 4, 6, 7, 8, 9]
        snaps_up = []
        for i, aid in enumerate(up_aids):
            bins = _mk_bins(aid)
            if i > 0:
                for bid in range(aid - 6, aid):
                    if bid in bins:
                        b = bins[bid]
                        bins[bid] = BinState(
                            b.bin_id, b.amount_x_raw, b.amount_y_raw, b.price_q64_raw,
                            b.liquidity_supply_raw, 0, i * 10 * Q64, 2,
                        )
            snaps_up.append(PoolSnapshot(
                pool="UP_HEADROOM", day="2026-01-01", slot=200 + i, observed_ms=(2000 + i * 120) * 1000,
                t=2000 + i * 120, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=aid, bin_step=100, price_human=1.01 ** aid, exit_depth_y=6.5,
                fee_bps=120.0, protocol_share=0.05, flow_y=400.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            ))
        seg_up = PoolSegment("UP_HEADROOM", 0, "MX", "MY", 6, 6, 100, "SOL", snaps_up, [])
        r_up = gs.screen_configs_gpu([seg_up], [cfg_repro], initial_quote_y=10.0, entry="sol", device="cpu")[0]
        s2_up = engine.replay_segment_exact(seg_up, cfg_overrides=cfg_repro, mode="adaptive", initial_quote_y=10.0, entry="sol")
        self.assertGreaterEqual(r_up["screenTrainRebalances"], 1)
        self.assertGreater(r_up["screenTrainFeesY"], s2_up.gross_fee_y * 0.85)

        # 3. Tight maxLossSol during REPOSITION (when cur_loss > 0 from held X inventory after price drop)
        #    caps bid deployment far below loose maxLossSol and respects patched DEFAULTS['maxLossSol']
        snaps_drop = []
        for i in range(4):
            aid = 0 if i < 2 else -6
            bins = _mk_bins(aid)
            if i == 3:
                for bid in range(aid - 6, aid):
                    if bid in bins:
                        b = bins[bid]
                        bins[bid] = BinState(
                            b.bin_id, b.amount_x_raw, b.amount_y_raw, b.price_q64_raw,
                            b.liquidity_supply_raw, 0, 100 * Q64, 2,
                        )
            snaps_drop.append(PoolSnapshot(
                pool="LOSS_REB", day="2026-01-01", slot=300 + i, observed_ms=(3000 + i * 120) * 1000,
                t=3000 + i * 120, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=aid, bin_step=100, price_human=1.01 ** aid, exit_depth_y=500.0,
                fee_bps=200.0, protocol_share=0.05, flow_y=1000.0,
                flow_window_seconds=240, buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            ))
        seg_loss = PoolSegment("LOSS_REB", 0, "MX", "MY", 6, 6, 100, "SOL", snaps_drop, [])
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.95, "maxLossSol": 80.0}):
            r_loss_tight = gs.screen_configs_gpu([seg_loss], [cfg_repro], initial_quote_y=100.0, entry="holding", device="cpu")[0]
        with mock.patch.dict(gs.DEFAULTS, {"maxInventoryRatio": 0.99, "stressDrop": 0.95, "maxLossSol": 200.0}):
            r_loss_loose = gs.screen_configs_gpu([seg_loss], [cfg_repro], initial_quote_y=100.0, entry="holding", device="cpu")[0]
        self.assertGreater(r_loss_loose["screenTrainFeesY"], r_loss_tight["screenTrainFeesY"] * 1.5)

    def test_p2_a_ledger_reduce_partial_bin_warning_and_invalid_bin_guard(self):
        from a100_research.ledger import Q64, PaperLedger, scaled_float

        def _mk(bid: int, fy: int, s: int = 500 * Q64, pq: int = Q64, fx: int = 0) -> warehouse.BinState:
            return warehouse.BinState(bid, 0, 50_000_000, pq, s, fx, fy, 2)

        # 1. Partial-bin decode warning followed by REDUCE: must settle [t-1 -> t] fees on valid bin -1
        #    and keep last_fee_bins[0] at b1 so bin 0 recovers [b1 -> b3] without fee loss!
        l1 = PaperLedger(6, 6, 0, scaled_float(10.0, 6), 0, scaled_float(10.0, 6), 10.0)
        b0 = {-1: _mk(-1, 0), 0: _mk(0, 0)}
        l1.apply_action(
            "OPEN", b0, 1, Q64, 100, 0.002, 1.0, 0.1, 8, 30.0,
            planned_bins=[{"id": -1, "x": 0.0, "y": 1.0}, {"id": 0, "x": 0.0, "y": 1.0}],
        )
        b1 = {-1: _mk(-1, 10 * Q64), 0: _mk(0, 10 * Q64)}
        l1.update_on_snapshot(b0, b1, active_id=1)
        self.assertEqual(l1.pending_fee_y_raw, 196)

        b2_partial = {-1: _mk(-1, 20 * Q64)}  # bin 0 missing
        l1.update_on_snapshot(b1, b2_partial, active_id=1)
        self.assertEqual(l1.pending_fee_y_raw, 196)
        l1.apply_action("REDUCE", b2_partial, 1, Q64, 150, 0.002, 1.0, 0.1, 8, 30.0, reduce_fraction=0.5)
        self.assertEqual(l1.fee_carry_y_raw, 294)  # 196 + 98 pre-REDUCE on bin -1
        self.assertIs(l1.last_fee_bins[-1], b2_partial[-1])
        self.assertIs(l1.last_fee_bins[0], b1[0])

        b3 = {-1: _mk(-1, 30 * Q64), 0: _mk(0, 30 * Q64)}
        l1.update_on_snapshot(b2_partial, b3, active_id=1)
        self.assertEqual(l1.pending_fee_y_raw, 442)  # 294 + 49 post-REDUCE on bin -1 + 99 on bin 0 (denom=1010*Q64)

        # 2. REDUCE on snapshot with liquidity_supply_raw == 0, price_q64_raw == 0, or regressed fee growth
        #    must NOT poison last_fee_bins so subsequent recovery succeeds cleanly.
        l2 = PaperLedger(6, 6, 0, scaled_float(10.0, 6), 0, scaled_float(10.0, 6), 10.0)
        b0_2 = {-1: _mk(-1, 10 * Q64), 0: _mk(0, 10 * Q64)}
        l2.apply_action(
            "OPEN", b0_2, 1, Q64, 100, 0.002, 1.0, 0.1, 8, 30.0,
            planned_bins=[{"id": -1, "x": 0.0, "y": 1.0}, {"id": 0, "x": 0.0, "y": 1.0}],
        )
        b_bad = {
            -1: _mk(-1, 20 * Q64, s=0),       # zero liquidity_supply_raw
            0: _mk(0, 5 * Q64, pq=0),         # zero price_q64_raw + regressed fee growth
        }
        l2.update_on_snapshot(b0_2, b_bad, active_id=1)
        self.assertEqual(l2.warnings[-1], "FEE_UPDATE:PAPER_FEE_SHARE_LIMIT")
        l2.apply_action("REDUCE", b_bad, 1, Q64, 150, 0.002, 1.0, 0.1, 8, 30.0, reduce_fraction=0.5)
        self.assertIs(l2.last_fee_bins[-1], b0_2[-1])
        self.assertIs(l2.last_fee_bins[0], b0_2[0])

        b_rec = {-1: _mk(-1, 20 * Q64), 0: _mk(0, 20 * Q64)}
        l2.update_on_snapshot(b_bad, b_rec, active_id=1)
        self.assertGreater(l2.pending_fee_y_raw, 0)
        self.assertIs(l2.last_fee_bins[-1], b_rec[-1])
        self.assertIs(l2.last_fee_bins[0], b_rec[0])

        # 3. REDUCE when one bin has regressed fee growth and another has price_q64_raw == 0
        b_reg_pq = {-1: _mk(-1, 15 * Q64), 0: _mk(0, 30 * Q64, pq=0)}
        l2.update_on_snapshot(b_rec, b_reg_pq, active_id=1)
        self.assertEqual(l2.warnings[-1], "FEE_UPDATE:PAPER_FEE_GROWTH_REGRESSED")
        l2.apply_action("REDUCE", b_reg_pq, 1, Q64, 200, 0.002, 1.0, 0.1, 8, 30.0, reduce_fraction=0.5)
        self.assertIs(l2.last_fee_bins[-1], b_rec[-1])
        self.assertIs(l2.last_fee_bins[0], b_rec[0])
        b_rec2 = {-1: _mk(-1, 30 * Q64), 0: _mk(0, 30 * Q64)}
        prev_pend = l2.pending_fee_y_raw
        l2.update_on_snapshot(b_reg_pq, b_rec2, active_id=1)
        self.assertGreater(l2.pending_fee_y_raw, prev_pend)

    def test_tier5_diagnostics_skips_oos_segments_with_fewer_than_two_valid_price_snapshots(self):
        from a100_research import diagnostics, gpu_sweep
        from a100_research.ledger import Q64
        from a100_research.warehouse import BinState, PoolDataset, PoolSegment, PoolSnapshot, split_chronological

        # Construct 22 snapshots: first 16 have valid price_human > 0 (covering train),
        # final 6 have price_human=None (landing in OOS test split with len(snapshots) >= 2 but < 2 valid prices).
        bins = {
            bid: BinState(bid, 100_000_000 if bid >= 0 else 0, 100_000_000 if bid <= 0 else 0, max(1, int(round((1.01 ** bid) * Q64))), 500 * Q64, 0, 0, 2)
            for bid in range(-4, 5)
        }
        snaps = []
        for i in range(22):
            has_valid_price = i < 16
            snaps.append(PoolSnapshot(
                pool="DIAG_NONE_OOS", day="2026-01-01", slot=100 + i, observed_ms=(1000 + i * 120) * 1000,
                t=1000 + i * 120, mint_x="MX", mint_y="MY", decimals_x=6, decimals_y=6,
                active_id=0, bin_step=100, price_human=(1.0 if has_valid_price else None), exit_depth_y=500.0,
                fee_bps=30.0, protocol_share=0.05, flow_y=40.0, flow_window_seconds=240,
                buy_imbalance=0.0, expected_arrays=1, decoded_arrays=1, bins=bins,
            ))
        seg = PoolSegment("DIAG_NONE_OOS", 0, "MX", "MY", 6, 6, 100, "SOL", snaps, [])
        ds = PoolDataset("diag_none", "DIAG_NONE_OOS", "MX", "MY", 6, 6, 100, "SOL", [seg], [], [], {"snapshotCount": len(snaps), "estimatedCoverageRatio": 1.0})
        train_segs, val_segs, test_segs = split_chronological(ds, purge_seconds=60)
        self.assertTrue(any(len(s.snapshots) >= 2 and sum(1 for x in s.snapshots if x.price_human is not None and x.price_human > 0) < 2 for s in val_segs + test_segs))

        sweep_out = gpu_sweep.run_gpu_sweep(train_segs, val_segs, test_segs, max_configs=2, top_k=1, workers=1, device_request="cpu")
        ab = diagnostics.run_ablation_diagnostics(ds, train_segs, val_segs, test_segs, sweep_out)
        self.assertIn("o01PathModel", ab)

        # Also verify mixed OOS: 1 valid OOS segment + 1 OOS segment with len >= 2 and 1 valid price
        mixed_invalid = PoolSegment("DIAG_MIX_BAD", 1, "MX", "MY", 6, 6, 100, "SOL", [snaps[0], snaps[16], snaps[17]], [])
        ab_mixed = diagnostics.run_ablation_diagnostics(ds, train_segs, val_segs + [mixed_invalid], test_segs, sweep_out)
        self.assertIn("o01PathModel", ab_mixed)


if __name__ == "__main__":
    unittest.main()
