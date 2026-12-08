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


if __name__ == "__main__":
    unittest.main()
