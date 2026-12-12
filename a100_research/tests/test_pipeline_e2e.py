"""End-to-end pipeline tests covering all verdict paths, logs, and report artifacts."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from a100_research.cli import run_pipeline
from a100_research.synthetic import generate_synthetic_study


class PipelineE2ETests(unittest.TestCase):
    def test_full_pipeline_mixed_profitable_and_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            study_dir = generate_synthetic_study(root / "drive", days=3, snapshots_per_day=50, profile="mixed_profitable")
            out_dir = root / "reports"
            res = run_pipeline(
                study_root=study_dir,
                output_dir=out_dir,
                device="cpu",
                max_configs=12,
                top_k=2,
                purge_seconds=60,
            )
            self.assertEqual(res["status"], "OK")
            run_dir = Path(res["runDir"])
            expected_files = (
                "run.log",
                "events.jsonl",
                "data_audit.json",
                "sweep_results.csv",
                "sweep_results.json",
                "ablation_diagnostics.json",
                "best_tuning.json",
                "feasibility_report.md",
            )
            for fname in expected_files:
                fpath = run_dir / fname
                self.assertTrue(fpath.is_file(), f"Missing artifact: {fname}")
                self.assertGreater(fpath.stat().st_size, 0, f"Empty artifact: {fname}")

            events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text().splitlines() if line.strip()]
            event_types = [e["event"] for e in events]
            self.assertIn("GPU_SCREEN_DONE", event_types)
            self.assertIn("VERDICT", event_types)
            self.assertIn("RUN_COMPLETE", event_types)

            report_md = (run_dir / "feasibility_report.md").read_text(encoding="utf-8")
            self.assertIn("核心可行性结论", report_md)
            self.assertIn("O01–O07 算法消融与瓶颈定位", report_md)

            diag = json.loads((run_dir / "ablation_diagnostics.json").read_text())
            self.assertTrue(diag["oracle"]["available"])
            for req_key in (
                "oracle",
                "o01PathModel",
                "o02RegimeDetection",
                "o03O05FeeForecast",
                "o04O06ActionsAndRejections",
                "o07SwapMarkout",
                "oosAttribution",
            ):
                self.assertIn(req_key, diag)
            for o01_k in ("empiricalPathCount", "synthetic5PathOosAlphaPct", "empiricalOosAlphaPct", "empiricalGainPct", "realizedHorizonLogVol"):
                self.assertIn(o01_k, diag["o01PathModel"])
            self.assertIn(res["verdict"]["verdictCode"], ("PARAM_ADAPTATION_FEASIBLE", "ALGORITHM_BOTTLENECK"))

    def test_unprofitable_zero_fee_verdict(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            study_dir = generate_synthetic_study(root / "drive", days=3, snapshots_per_day=24, profile="unprofitable_zero_fee")
            res = run_pipeline(
                study_root=study_dir,
                output_dir=root / "reports",
                device="cpu",
                max_configs=6,
                top_k=2,
                purge_seconds=30,
            )
            self.assertEqual(res["verdict"]["verdictCode"], "POOL_ECONOMICS_UNFAVORABLE")
            best = json.loads(Path(res["artifacts"]["best_tuning"]).read_text())
            self.assertEqual(best["status"], "NOT_RECOMMENDED")

    def test_insufficient_data_verdict(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            study_dir = generate_synthetic_study(root / "drive", days=1, snapshots_per_day=10, profile="mixed_profitable")
            res = run_pipeline(
                study_root=study_dir,
                output_dir=root / "reports",
                device="cpu",
                max_configs=6,
                top_k=2,
                purge_seconds=0,
            )
            self.assertEqual(res["verdict"]["verdictCode"], "INSUFFICIENT_DATA_OR_COVERAGE")


if __name__ == "__main__":
    unittest.main()
