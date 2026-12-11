import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import unittest
from simulator import fee_pct_to_fraction, PoolConfig

class FeeUnitsTest(unittest.TestCase):
    def test_percent_conversion(self):
        self.assertAlmostEqual(fee_pct_to_fraction(0.25), 0.0025)
        self.assertAlmostEqual(fee_pct_to_fraction(1), 0.01)
        self.assertEqual(fee_pct_to_fraction(0), 0)
        for bad in (-1, 100, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                fee_pct_to_fraction(bad)
    def test_config_unit(self):
        self.assertAlmostEqual(fee_pct_to_fraction(PoolConfig().base_fee_pct), 0.0025)


class LegacySimulatorAndMetadataTests(unittest.TestCase):
    def test_round_trip_hold_has_zero_phantom_il_and_rebalance_locks_realized_loss(self):
        import pandas as pd
        from simulator import run_backtest
        candles = pd.DataFrame([
            {"open": 100.0, "high": 100.0, "low": 100.0, "close": 100.0, "volume": 10000.0},
            {"open": 100.0, "high": 105.0, "low": 94.0, "close": 95.0, "volume": 10000.0},
            {"open": 95.0, "high": 106.0, "low": 95.0, "close": 100.0, "volume": 10000.0},
        ])
        hold_res = run_backtest(candles, PoolConfig(), lambda *_: {"action": "hold"}, initial_capital=1000.0)
        self.assertAlmostEqual(hold_res["total_il_usd"], 0.0, places=9)
        self.assertGreater(hold_res["final_portfolio_value_usd"], 1000.0)

        def reb_on_dip(state, pool, row, idx):
            if idx == 1:
                return {"action": "rebalance", "center_price": float(row["close"]), "num_bins": 69, "shape": "spot"}
            return {"action": "hold"}

        reb_res = run_backtest(candles, PoolConfig(), reb_on_dip, initial_capital=1000.0)
        self.assertGreater(reb_res["total_il_usd"], 0.0)
        self.assertEqual(reb_res["num_rebalances"], 1)

    def test_strategy_baseline_defaults_and_memory_base_fee_pct(self):
        from pathlib import Path
        import pandas as pd
        import memory
        import strategy
        self.assertEqual(strategy._BASELINE_DEFAULTS["NUM_BINS"], 69)
        self.assertEqual(strategy._BASELINE_DEFAULTS["SHAPE"], "spot")
        self.assertEqual(strategy.NUM_BINS, 69)
        self.assertEqual(strategy.SHAPE, "spot")
        candles = pd.DataFrame([
            {"open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "volume": 1000.0},
            {"open": 100.0, "high": 102.0, "low": 100.0, "close": 101.0, "volume": 1000.0},
        ])
        rec = memory.build_experiment_record(
            run_id="r1",
            pool_address="POOL",
            pool_config=PoolConfig(base_fee_pct=0.25),
            run_config={},
            label="val",
            metrics={"net_pnl_pct": 1.0},
            strategy_source="x=1",
            strategy_params={"SHAPE": "spot"},
            split_candles=candles,
            benchmark=None,
            result_file=Path("out.json"),
        )
        self.assertEqual(rec["pool_base_fee_pct"], 0.25)

    def test_run_backtest_rejects_empty_candles_and_invalid_position_params(self):
        import pandas as pd
        from simulator import run_backtest
        empty = pd.DataFrame(columns=["open", "high", "low", "close", "volume"])
        with self.assertRaises(ValueError):
            run_backtest(empty, PoolConfig(), lambda *_: {"action": "hold"})

        valid = pd.DataFrame([
            {"open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "volume": 1000.0},
            {"open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "volume": 1000.0},
        ])
        for bad_cap in (0.0, -10.0, float("nan"), True):
            with self.assertRaises(ValueError):
                run_backtest(valid, PoolConfig(), lambda *_: {"action": "hold"}, initial_capital=bad_cap)
        for bad_bins in (0, -5, True, 3.5):
            with self.assertRaises(ValueError):
                run_backtest(valid, PoolConfig(), lambda *_: {"action": "rebalance", "num_bins": bad_bins})


if __name__ == "__main__":
    unittest.main()
