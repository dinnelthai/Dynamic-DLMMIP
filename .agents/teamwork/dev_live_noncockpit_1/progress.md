# Progress — dev_live_noncockpit_1

Last visited: 2026-12-11T09:07:00Z

- [x] Phase 1: `start.sh` (90L), `scripts/*` (347L), `docs/prototypes/` deleted, `legacy_v0/` (707L, 5/5 + 4/4 tests).
- [x] Phase 2: Fixed `LIVE-1..LIVE-7`, replaced 14 standalone CLIs with `research/live/cli.mjs`.
- [x] Phase 3: Unpacked & consolidated `terminal.html`, `terminal-assets/` (2,457L), and all `research/live/*.mjs` non-cockpit modules (8,036L) cleanly with zero semicolon packing.
- [x] Phase 4: Verified 325/325 Node `.test.mjs` tests, 5/5 `legacy_v0` tests, 4/4 `test_audit_regressions.py`, `bash -n`, and `verify-offline.mjs` (356/357 pass; single failure is `research/engine/evaluation.mjs:89` outside our scope). Wrote `handoff.md`.
