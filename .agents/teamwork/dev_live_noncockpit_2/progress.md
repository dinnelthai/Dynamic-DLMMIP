# Progress

Last visited: 2026-12-11T10:04:00Z

- Baseline verified:
  - Scope LOC: 137 files, 11,771 total lines (11,476 pure code), 942,107 bytes.
  - `node --test research/live/*.test.mjs research/*.test.mjs`: 325/325 pass.
  - `bash -n start.sh scripts/*.sh`: exit 0.
  - `legacy_v0` tests (5/5) and `a100_research/tests/test_audit_regressions.py` (4/4): pass.
  - `verify-offline.mjs`: 356/357 pass (only `research/engine/evaluation.mjs:89` outside our scope fails).
- Audited all 39 transitive files for `paper-native-engine.yml` CI (must stay free of top-level npm imports).
- Starting Bucket 1: `start.sh` + `scripts/` (`437 L -> <= 245 L`).
