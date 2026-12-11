## 2026-12-11T08:14:59Z
Received dispatch from `3a7bdffd06c335f98c3af97a62684fb2` as `explorer_survey_live_modules_1`.
Tasks:
1. Read `ORIGINAL_REQUEST.md` completely.
2. Inventory ALL 112 production files in `research/live/` (excluding `cockpit/` and `terminal-assets/`), `research/live/terminal-assets/` (24 files), `scripts/` (7 files), and `docs/` (2 `.html` files) with line counts and references.
3. Identify clean >=50% repo-wide LOC reduction opportunities (targeting <=7,800 total / <=7,400 pure code including `rust_core` ~1,800-2,200 lines) without breaking features/exports/tests/`verify-offline.mjs`/`paper-native-engine.yml`. Inspect `git diff HEAD -- research/live/cockpit/...`, `scripts/run-stage3-ablation.mjs`, `scripts/`, `docs/`, `a100_research/`.
4. Map the 8 performance benchmarks in `ORIGINAL_REQUEST.md` to exact repo functions/workloads.
5. Check for DLMM/business/protocol bugs in `research/live/` non-cockpit modules.
6. Write `handoff.md` in `.agents/teamwork/explorer_survey_live_modules_1/handoff.md` and notify `3a7bdffd06c335f98c3af97a62684fb2`.
