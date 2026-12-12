"""Tier 4 E2E Real-World Application Scenario tests for Python/C/GPU Pipeline.

End-to-end multi-segment backtest replay scenarios exercising:
- Realistic SHA-256-verified Parquet dataset loading (`load_pool_dataset`)
- External LP withdrawal shock (`s == 0`)
- Slow bleed stress regime across high-cadence (>160) ticks within 1800s
- Single-frame decode glitch preservation of fee checkpoints
- Full Stage 1 (`gpu_sweep`) -> Stage 2 (`replay_segment_exact`) -> Oracle & O01
  diagnostic pipeline (`cli.run_pipeline`) in a cleanly removed temp directory.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
import sys
import tempfile
import unittest

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from tests.e2e.python.helpers import (
    DEFAULT_POOL,
    load_a100_modules,
    write_realistic_parquet_study,
)


class Tier4ScenarioTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mods = load_a100_modules()

    def test_end_to_end_multi_segment_adversarial_pipeline_and_artifacts(self) -> None:
        wh = self.mods.warehouse
        e = self.mods.engine
        cli = self.mods.cli

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            study_dir = write_realistic_parquet_study(
                self.mods,
                root / "drive",
                days=4,
                snapshots_per_day=260,
                step_seconds=8,
                bin_step=100,
                decimals_x=6,
                decimals_y=9,
                inject_bleed_day=1,
                inject_withdrawal_shock=True,
                inject_decode_glitch=True,
            )

            # 1) Direct warehouse load + segment-level Stage 2 replay checks
            dataset = wh.load_pool_dataset(
                study_root=study_dir, pool=DEFAULT_POOL, verify_hashes=True
            )
            self.assertGreaterEqual(len(dataset.segments), 3)

            seg_day0 = dataset.segments[0]
            res0 = e.replay_segment_exact(
                seg_day0,
                cfg_overrides={"executionDelaySeconds": 0},
                mode="adaptive",
                initial_quote_y=10.0,
            )
            self.assertTrue(math.isfinite(res0.final_nav_y))
            self.assertGreater(res0.entries, 0)
            self.assertGreater(res0.gross_fee_y, 0.0)
            self.assertEqual(res0.rejection_counts.get("OPEN_REQUIRES_FLAT", 0), 0)
            self.assertEqual(res0.rejection_counts.get("OPEN requires flat position", 0), 0)

            seg_day1 = dataset.segments[1]
            res1 = e.replay_segment_exact(
                seg_day1,
                cfg_overrides={"executionDelaySeconds": 0},
                mode="adaptive",
                initial_quote_y=10.0,
            )
            self.assertTrue(math.isfinite(res1.final_nav_y))
            self.assertGreater(res1.regime_counts.get("STRESS", 0), 0)

            # 2) Full Stage 1 -> Stage 2 -> Oracle O01 pipeline via cli.run_pipeline
            out_dir = root / "reports"
            pipe_res = cli.run_pipeline(
                study_root=study_dir,
                output_dir=out_dir,
                pool=DEFAULT_POOL,
                device="cpu",
                max_configs=8,
                top_k=2,
                purge_seconds=60,
                workers=1,
            )
            self.assertEqual(pipe_res["status"], "OK")
            run_dir = Path(pipe_res["runDir"])
            expected_artifacts = (
                "run.log",
                "events.jsonl",
                "data_audit.json",
                "sweep_results.csv",
                "sweep_results.json",
                "ablation_diagnostics.json",
                "best_tuning.json",
                "feasibility_report.md",
            )
            for fname in expected_artifacts:
                fp = run_dir / fname
                self.assertTrue(fp.is_file(), f"Missing pipeline artifact: {fname}")
                self.assertGreater(fp.stat().st_size, 0, f"Empty pipeline artifact: {fname}")

            events = [
                json.loads(line)
                for line in (run_dir / "events.jsonl").read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            event_names = [ev["event"] for ev in events]
            for req_ev in ("GPU_SCREEN_DONE", "ABLATIONS_DONE", "VERDICT", "RUN_COMPLETE"):
                self.assertIn(req_ev, event_names)

            diag = json.loads((run_dir / "ablation_diagnostics.json").read_text(encoding="utf-8"))
            self.assertTrue(diag["oracle"]["available"])
            self.assertIn("o01PathModel", diag)
            self.assertGreater(diag["o01PathModel"]["empiricalPathCount"], 0)
            self.assertIsNotNone(diag["o01PathModel"]["realizedHorizonLogVol"])

            sweep_json = json.loads((run_dir / "sweep_results.json").read_text(encoding="utf-8"))
            self.assertGreater(len(sweep_json.get("verifiedRows", [])), 0)
            for row in sweep_json["verifiedRows"]:
                self.assertTrue(math.isfinite(row["screen"]["screenScore"]))

    def test_end_to_end_low_bin_step_o01_pipeline(self) -> None:
        cli = self.mods.cli

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            study_dir = write_realistic_parquet_study(
                self.mods,
                root / "drive",
                days=3,
                snapshots_per_day=120,
                step_seconds=120,
                bin_step=25,
                decimals_x=6,
                decimals_y=9,
                inject_bleed_day=1,
                inject_withdrawal_shock=True,
                inject_decode_glitch=True,
            )
            pipe_res = cli.run_pipeline(
                study_root=study_dir,
                output_dir=root / "reports",
                pool=DEFAULT_POOL,
                device="cpu",
                max_configs=6,
                top_k=2,
                purge_seconds=60,
                workers=1,
            )
            self.assertEqual(pipe_res["status"], "OK")
            run_dir = Path(pipe_res["runDir"])
            diag = json.loads((run_dir / "ablation_diagnostics.json").read_text(encoding="utf-8"))
            self.assertTrue(diag["oracle"]["available"])
            o01 = diag["o01PathModel"]
            self.assertGreater(o01["empiricalPathCount"], 0)
            self.assertIsNotNone(o01["realizedHorizonLogVol"])
            self.assertTrue(math.isfinite(o01["realizedHorizonLogVol"]))
            report_md = (run_dir / "feasibility_report.md").read_text(encoding="utf-8")
            self.assertIn("O01", report_md)


if __name__ == "__main__":
    unittest.main()
