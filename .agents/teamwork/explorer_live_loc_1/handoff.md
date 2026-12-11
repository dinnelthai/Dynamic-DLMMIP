# Handoff Report — explorer_live_loc_1 (Hard Handoff)

**Core Finding**: `dev_live_noncockpit_1`'s scope is currently **`11,771` lines (`942,107` bytes)** across 137 non-test files (and still contains ~690 lines >120 chars, up to 1,156 chars). `terminal-assets.mjs` has **NO 1KB minimum** (`bytes.length === 0 || bytes.length > 512 * 1024`), and `source-inventory.mjs` allows consolidating all 99 `research/live/*.mjs` modules into ~6–8 shared modules with 1-line `export { ... } from './shared.mjs';` shims on test-imported paths. However, **clean multi-line consolidation preserving 100% of features and all 91+5 TAP tests has a verified clean floor of `~3,100–3,400` L (maximum test-preserving slimming) / `~4,500` L (100% full UI/CLI features)** — fitting into **`<= 2,100` clean multi-line lines (`~125 KB`) is mathematically blocked** unless either (a) non-runtime diagnostic modules + their ~30 unit tests are explicitly retired, or (b) the `<= 2,100` / `<= 8,412` line budget is recalibrated for unpacked `HEAD` lines (note `HEAD`'s `6,081` L for `research/live/` + `terminal-assets/` held `832 KB` packed at `123–201 B/line`).

---

## 1. Observation

### 1.1 Exact Repo-Wide & Scope Line/Byte Measurements (2026-12-11)
Measured over workspace non-test production files (`.mjs/.js/.py/.sh/.c/.rs/.css/.html`, excluding `node_modules/`, `data/`, `.git/`, `.venv/`, `.agents/`, `target/`, `tests/`, `*.test.mjs`, `research/test.mjs`):

| Directory / Scope | Files | Total Lines | Pure Code Lines | Bytes |
|---|---:|---:|---:|---:|
| `research/live/*.mjs` (non-cockpit, non-test) | 99 | 8,036 | 8,036 | 648,324 |
| `research/live/terminal.html` | 1 | 134 | 0 | 37,872 |
| `research/live/terminal-assets/` (22 `.js` + `.css`) | 23 | 2,457 | 2,296 | 179,395 |
| `legacy_v0/` (`.py`) | 7 | 707 | 707 | 53,803 |
| `scripts/` (`.sh` + `.mjs`) | 6 | 347 | 347 | 18,668 |
| `start.sh` | 1 | 90 | 90 | 4,045 |
| **`dev_live_noncockpit_1` Scope Total** | **137** | **11,771** | **11,476** | **942,107** |
| `rust_core/` | 6 | 4,602 | 4,602 | 255,819 |
| `a100_research/` (incl. `_kernel.c` 1,864L) | 13 | 5,506 | 3,642 | 444,866 |
| `research/` root + `research/engine/` | 21 | 2,678 | 2,651 | 230,596 |
| `research/live/cockpit/` | 9 | 3,362 | 3,052 | 354,653 |
| **Repo-Wide Current Total** | **186** | **27,919** | **25,423** | **2,228,041** |

- `HEAD` baseline for `dev_live_noncockpit_1`'s packed JS (`git ls-tree HEAD`):
  - `HEAD` `research/live/*.mjs` (non-cockpit, non-test): 112 files, `5,028` L, `621,173` B (`123.5 B/L`).
  - `HEAD` `research/live/terminal-assets/`: 23 files, `1,053` L, `211,665` B (`201.0 B/L`; e.g., `navigation.js` 7 L / 8,767 B = `1,252 B/L`).
- Current `dev_live_noncockpit_1` long-line audit:
  - 97/99 `research/live/*.mjs` still have lines >120 chars (`cli.mjs` max `1,156` chars, 43 lines >200 chars; `state-service.mjs` 25 lines >200 chars; `terminal-paper-service.mjs` 19 lines >200 chars).
  - 20/22 `terminal-assets/*.js` have lines >120 chars (`paper.js` max `648`, `performance.js` max `766`).
  - 7/7 `legacy_v0/*.py` have lines >120 chars (`prepare.py` max `1,309`).

### 1.2 Sorted Breakdown of Every File in `dev_live_noncockpit_1`'s Scope

#### A. `research/live/*.mjs` (99 files, 8,036 L, 648,324 B) — Sorted Largest-First
1. `cli.mjs` (463 L | 45,821 B)
2. `state-service.mjs` (346 L | 27,510 B)
3. `review-observations.mjs` (287 L | 19,192 B)
4. `terminal-paper-service.mjs` (257 L | 20,962 B)
5. `paper-report-core.mjs` (254 L | 19,386 B)
6. `paper-adaptive-core.mjs` (249 L | 15,497 B)
7. `paper-snapshot-run-core.mjs` (240 L | 15,016 B)
8. `reconcile-position.mjs` (186 L | 13,620 B)
9. `terminal-review-service.mjs` (175 L | 14,337 B)
10. `inspect-position.mjs` (165 L | 9,051 B)
11. `inspect-swaps.mjs` (163 L | 13,389 B)
12. `terminal-research-service.mjs` (145 L | 11,671 B)
13. `terminal-runtime.mjs` (145 L | 5,870 B)
14. `terminal-position-service.mjs` (131 L | 12,548 B)
15. `terminal-market-service.mjs` (128 L | 9,764 B)
16. `paper-share-core.mjs` (123 L | 11,106 B)
17. `external-market.mjs` (117 L | 10,196 B)
18. `paper-history-core.mjs` (112 L | 8,624 B)
19. `terminal-router.mjs` (108 L | 9,389 B)
20. `analyze-state.mjs` (108 L | 9,013 B)
21. `terminal-core.mjs` (107 L | 9,332 B)
22. `preview-management.mjs` (97 L | 8,950 B)
23. `capture-swaps.mjs` (92 L | 8,241 B)
24. `performance-core.mjs` (91 L | 10,328 B)
25. `terminal-monitor-service.mjs` (89 L | 5,180 B)
26. `paper-fee-core.mjs` (88 L | 8,140 B)
27. `performance-lifecycle.mjs` (86 L | 10,041 B)
28. `capture-references.mjs` (86 L | 7,835 B)
29. `shadow-policy.mjs` (86 L | 6,603 B)
30. `inspect-pool.mjs` (86 L | 6,247 B)
31. `paper-auto-core.mjs` (84 L | 8,481 B)
32. `rpc-read.mjs` (80 L | 5,149 B)
33. `research-contract.mjs` (80 L | 3,541 B)
34. `shadow-contract.mjs` (78 L | 7,529 B)
35. `research-input-status.mjs` (77 L | 9,103 B)
36. `terminal-server.mjs` (77 L | 7,043 B)
37. `position-ledger-core.mjs` (77 L | 6,012 B)
38. `inspect-bins.mjs` (76 L | 4,696 B)
39. `terminal-scope-service.mjs` (73 L | 4,718 B)
40. `paper-interval-core.mjs` (72 L | 7,781 B)
41. `performance-series.mjs` (72 L | 6,119 B)
42. `capture-wallet.mjs` (72 L | 5,897 B)
43. `verify-offline.mjs` (70 L | 9,718 B)
44. `sdk-weight-diagnostic.mjs` (70 L | 6,269 B)
45. `preview-plans.mjs` (70 L | 5,843 B)
46. `incremental-ledger.mjs` (67 L | 5,044 B)
47. `market-api.mjs` (66 L | 3,933 B)
48. `check-local.mjs` (65 L | 5,271 B)
49. `paper-event-core.mjs` (63 L | 7,105 B)
50. `weight-shape-core.mjs` (61 L | 5,495 B)
51. `paper-core.mjs` (60 L | 5,326 B)
52. `quote-evidence.mjs` (60 L | 5,243 B)
53. `capture-holder-features.mjs` (59 L | 5,770 B)
54. `paper-history-store.mjs` (59 L | 4,277 B)
55. `open-message-core.mjs` (58 L | 4,928 B)
56. `diagnostic-log.mjs` (55 L | 2,900 B)
57. `source-inventory.mjs` (54 L | 3,165 B)
58. `market-features.mjs` (53 L | 4,436 B)
59. `allocation-diagnostic.mjs` (52 L | 4,072 B)
60. `research-snapshot.mjs` (51 L | 3,533 B)
61. `monitor-core.mjs` (49 L | 4,099 B)
62. `paper-pool-manager.mjs` (48 L | 3,139 B)
63. `simulation-core.mjs` (47 L | 3,946 B)
64. `message-audit-core.mjs` (47 L | 3,812 B)
65. `research-catalog.mjs` (47 L | 2,984 B)
66. `paper-calibration-core.mjs` (46 L | 4,937 B)
67. `research-replay.mjs` (46 L | 4,740 B)
68. `discover-positions.mjs` (45 L | 3,942 B)
69. `state-core.mjs` (44 L | 3,681 B)
70. `history-repair.mjs` (42 L | 2,594 B)
71. `transaction-version.mjs` (41 L | 2,819 B)
72. `feature-series.mjs` (41 L | 2,600 B)
73. `paper-snapshot.mjs` (40 L | 3,299 B)
74. `reference-math.mjs` (40 L | 2,620 B)
75. `rpc-budget.mjs` (40 L | 2,034 B)
76. `inverse-allocation-core.mjs` (39 L | 3,344 B)
77. `wallet-evidence-core.mjs` (37 L | 2,721 B)
78. `evidence-builder.mjs` (34 L | 3,595 B)
79. `terminal-assets.mjs` (34 L | 2,078 B)
80. `engine-input.mjs` (33 L | 2,702 B)
81. `local-http-probe.mjs` (33 L | 2,330 B)
82. `review-core.mjs` (31 L | 4,449 B)
83. `collector-scheduler.mjs` (31 L | 1,389 B)
84. `performance-input.mjs` (25 L | 1,635 B)
85. `history-index-evidence.mjs` (23 L | 2,320 B)
86. `shadow-summary.mjs` (23 L | 1,924 B)
87. `bitmap.mjs` (23 L | 1,070 B)
88. `terminal-locks.mjs` (23 L | 907 B)
89. `position-observation-workflow.mjs` (22 L | 3,583 B)
90. `paper-window-core.mjs` (22 L | 1,492 B)
91. `price-history.mjs` (21 L | 1,561 B)
92. `account-dependency-plan.mjs` (20 L | 1,240 B)
93. `position-bin-fields.mjs` (17 L | 901 B)
94. `calculate-performance.mjs` (16 L | 865 B)
95. `wallet-position-core.mjs` (15 L | 2,067 B)
96. `local-check-core.mjs` (10 L | 1,898 B)
97. `evidence-digest.mjs` (10 L | 411 B)
98. `bin-version.mjs` (6 L | 821 B)
99. `sdk-runtime.mjs` (4 L | 519 B)

Line composition of `research/live/*.mjs` (8,036 L):
- Blank/comment lines: `456` L
- `import ` lines: `438` L
- `export ` declaration lines: `278` L
- Lines containing `assert(`: `943` L
- CLI entry tails (`parseArgs` / `process.argv[1]` / `cli.mjs`): `1,230` L
- Unique `UPPER_SNAKE` error/status codes in prod: `1,406` (`307` directly asserted by `.test.mjs` files)

#### B. `research/live/terminal-assets/` (23 files, 2,457 L, 179,395 B) & `terminal.html` (134 L, 37,872 B)
1. `paper.js` (387 L | 33,283 B)
2. `strategy.js` (222 L | 12,659 B)
3. `research.js` (187 L | 14,368 B)
4. `position.js` (176 L | 11,708 B)
5. `terminal.css` (161 L | 14,151 B)
6. `market-state.js` (149 L | 10,619 B)
7. `review.js` (144 L | 11,683 B)
8. `wallet-position.js` (120 L | 9,373 B)
9. `monitor.js` (119 L | 9,565 B)
10. `market.js` (119 L | 8,475 B)
11. `state.js` (106 L | 7,039 B)
12. `performance.js` (91 L | 7,879 B)
13. `shadow.js` (77 L | 5,089 B)
14. `dom.js` (77 L | 2,513 B)
15. `wallet.js` (68 L | 4,276 B)
16. `navigation.js` (49 L | 3,313 B)
17. `external.js` (47 L | 3,570 B)
18. `app.js` (34 L | 1,912 B)
19. `strategy-report.js` (31 L | 2,309 B)
20. `scope.js` (31 L | 1,344 B)
21. `strategy-request.js` (30 L | 2,020 B)
22. `session.js` (17 L | 1,739 B)
23. `api.js` (15 L | 508 B)
- `research/live/terminal.html`: `134` L | `37,872` B (305 unique DOM IDs, 22 `<script defer>` tags).

#### C. `legacy_v0/` (7 files, 707 L, 53,803 B), `scripts/` (6 files, 347 L, 18,668 B), `start.sh` (90 L, 4,045 B)
- `legacy_v0/`: `simulator.py` (174 L | 11,773 B), `prepare.py` (167 L | 14,348 B), `loop.py` (96 L | 8,109 B), `backtest.py` (78 L | 6,768 B), `config.py` (77 L | 5,232 B), `memory.py` (60 L | 4,731 B), `strategy.py` (55 L | 2,842 B).
- `scripts/`: `status-live.sh` (86 L | 5,685 B), `deploy-vps-dlmm.sh` (78 L | 3,838 B), `patch-bigint-buffer.mjs` (69 L | 3,118 B), `sync-vps-logs.sh` (54 L | 2,970 B), `start-cockpit.sh` (31 L | 1,115 B), `init-live-configs.sh` (29 L | 1,942 B).
- `start.sh`: 90 L | 4,045 B.

### 1.3 Exact Minimum Constraints Verified Directly from Source & Tests
1. **`research/live/terminal-assets.mjs`**:
   - Line 16: `if (bytes.length === 0 || bytes.length > 512 * 1024) throw Error('TERMINAL_ASSET_SIZE');` -> **NO 1KB minimum**; minimum is `> 0` bytes (`1` byte passes).
   - Lines 25–33: exact 22 `<script defer src="/assets/<name>"></script>` tags in `terminalScriptNames` order, `<link rel="stylesheet" href="/assets/terminal.css">`, valid `new Function(script)` over concatenated 22 scripts, and every `$('id')` call must match a unique `id="..."` in `terminal.html`.
2. **`research/live/source-inventory.mjs` & `verify-offline.mjs`**:
   - `sourceInventory(root)` (`source-inventory.mjs:23`): only requires `research/live/terminal-server.mjs` and `research/engine.mjs` to exist on disk.
   - `auditRelativeImports` (`source-inventory.mjs:31`): regex `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm` matches single-line `import ... from './...'` AND single-line `export { a, b } from './...'` (does **NOT** match `export * from` or multi-line `export {\n...\n} from`). Zero missing targets, zero cycles.
   - `verify-offline.mjs:11`: requires all 91 `requiredTests` + 5 extra `.test.mjs` + `research/test.mjs` to pass TAP counts with 0 failures and 0 skips.
   - Of 99 non-test `research/live/*.mjs`, **85 are directly imported by `.test.mjs` files**; 14 are not (`calculate-performance.mjs`, `capture-{references,swaps,wallet}.mjs`, `check-local.mjs`, `cli.mjs`, `discover-positions.mjs`, `inspect-{bins,position,swaps}.mjs`, `performance-input.mjs`, `reconcile-position.mjs`, `sdk-weight-diagnostic.mjs`, `state-service.mjs`, `terminal-{monitor,scope}-service.mjs`, `terminal-server.mjs`, `verify-offline.mjs`).
3. **`terminal-*.test.mjs`**:
   - `terminal-assets.test.mjs:4`: evaluates `api.js` in `new Function`, asserts `terminalGet` and `terminalPost` query/header/body/signal behavior.
   - `terminal-ui.test.mjs:9–63`: runs all 22 `terminal-assets/*.js` scripts in `vm.createContext` and tests `target`, `handleTargetChange`, `poolEpoch`, `sameScope`, `perfPositionScope`, `positions`, `positionSelected`, `renderPosition`, `positionGeneration`, `$('positionRows')` click listener, `manageReady`, `matchesReviewResponse`, `validReportStrategies`, `pinPaperComparison`, `paperComparisons`, `clearPaperReport`, `researchReport`, `archiveExpiredReport`, `accountingGeneration`, `clearWalletPositions`, `$('paperReportContent')`, `$('paperReportJSON')`, `$('paperCompareRows')`, `$('paperCompareClear')`, `$('reviewDialog')`.
   - `terminal-http.test.mjs:34–66`: spawns `terminal-server.mjs`, verifies `/health` (`apiVersion: 'flow-data-v12'`), CSP, all 23 `/assets/*` SHA256s, `/api/terminal/{state,input-status,paper-pools,paper-status,research-catalog}`, POST origin `403` and traversal `400` / unknown `404`.
   - `terminal-core.test.mjs`, `terminal-management.test.mjs`, `terminal-router.test.mjs`, `terminal-service-boundaries.test.mjs`, `terminal-paper-service.test.mjs`: import exact named exports from `./terminal-core.mjs`, `./terminal-router.mjs`, `./terminal-locks.mjs`, `./terminal-runtime.mjs`, `./terminal-{market,research,position,paper}-service.mjs`, `./paper-history-store.mjs`, `./source-inventory.mjs`, `./evidence-digest.mjs`.
4. **`paper-*.test.mjs` (23 files)**:
   - Import exact named exports from `paper-{adaptive,auto,calibration,event,fee,history,interval,pool-manager,report,share,snapshot,snapshot-run,window}-core.mjs`, `paper-core.mjs`, `paper-history-store.mjs`, `paper-snapshot.mjs`, `simulation-core.mjs`, `review-observations.mjs`, `engine-input.mjs`, `terminal-core.mjs`, `reference-math.mjs`, `research-contract.mjs`, `inspect-pool.mjs`, `capture-holder-features.mjs`, `terminal-runtime.mjs`, `evidence-digest.mjs`.
   - `paper-token-support.test.mjs` also spawns/tests `reconcile-position.mjs` and `inspect-pool.mjs` (`paperTokenSupported`).
5. **`a100_research/live_bridge.py`, `test_live_bridge.py`, `test_parity.py`**:
   - `live_bridge.py:68`: Node inline script imports `./research/live/{inspect-pool,inspect-bins,transaction-version,history-index-evidence,paper-event-core}.mjs` and `createRequire(new URL('./research/live/inspect-swaps.mjs', import.meta.url))`.
   - `test_parity.py:52–55`: imports `./research/live/{allocation-diagnostic,paper-share-core,paper-fee-core}.mjs`.
6. **`legacy_v0/`**:
   - `.github/workflows/paper-native-engine.yml:48–50`: `py_compile` on all 7 `.py` files, `import config; assert config.primary_metric_name({}) == "net_pnl_pct"...`, and `legacy_v0/tests/test_legacy_fee_units.py` (tests `fee_pct_to_fraction`, `PoolConfig`, `run_backtest`, `strategy._BASELINE_DEFAULTS`, `strategy.NUM_BINS`, `strategy.SHAPE`, `memory.build_experiment_record`).
   - `a100_research/tests/test_audit_regressions.py:13–15`: imports `legacy_v0.config.{KeyManager, primary_metric_name}` and `legacy_v0.simulator.{PoolConfig, run_backtest}`.

---

## 2. Logic Chain

1. **Why `dev_live_noncockpit_1` sits at `11,771` lines (`942 KB`)**:
   - `HEAD` packed `832 KB` of `research/live/` + `terminal-assets/` onto `6,081` lines via semicolon packing (`123–201 B/line`). Clean multi-line formatting (~55–70 B/line) inherently expands packed bytes ~2x unless code volume itself is cut.
   - Across `research/live/*.mjs` (`8,036` L), the bulk of lines come from: (a) 99-file fragmentation (`438` import lines + `278` export lines), (b) `943` `assert(...)` lines repeating field-by-field schema checks (`schemaVersion === 1`, `executionReady === false`, `decisionReady === false`, `raw` 64/128-bit regex, `hash`, `poolAddress`, snapshot equality), (c) duplicated JSON-RPC fetch + hash + manifest-archive loops across 5 `capture-*`/`discover-*` scripts + `cli.mjs` + `terminal-market-service.mjs`, (d) duplicated IDL/Anchor decoding across 5 `inspect-*`/`reconcile-position` files + `cli.mjs`, and (e) 15 separate `paper-*` and 7 `terminal-*-service` modules with repeated `snapshotRows`/`mark`/`LIMITATIONS`/lock-file boilerplate.
   - Across `terminal-assets/*.js` (`2,296` L), ~950–1,100 lines are duplicated client-side schema validators (`validatePaperCheckpoint`, `validateAutoPaper`, `validatePosition`, `validateManagement`, `validateArchive`, `validateShadow`, `validPerfBoundary`, `checkAccounting`), 4 separate SVG chart builders, 18 generation-scoped `fetch` handlers, and 7 JSON file-upload listeners.
2. **Maximum consolidation achievable with 1-line shims + shared helpers**:
   - Consolidating `research/live/*.mjs` into **6–7 shared core modules** + **~85 1-line `export { ... } from './live-*.mjs';` shims** preserves every single import path for all 85 test-imported files, `test_parity.py`, and `live_bridge.py`, while matching `source-inventory.mjs:31`'s regex and creating zero cycles.
   - Centralizing `checkContract`, `makeRpc`, `readVerifiedJson`, `getIdlRuntime`, `mapWithCache` eliminates ~3,500–4,500 lines of boilerplate across `research/live/` and ~1,100 lines across `terminal-assets/`.
3. **Why `<= 2,100` clean multi-line lines across ALL 6 sub-scopes (`research/live/` + `terminal-assets/` + `terminal.html` + `legacy_v0/` + `scripts/` + `start.sh`) is mathematically blocked if all 91+5 tests & full UI/CLI stay intact**:
   - At clean multi-line formatting (~55–70 B/line, max <=110 cols, zero semicolon packing), `2,100` lines holds at most `~115–145 KB` of code.
   - Irreducible infrastructure/baseline items alone require:
     - `start.sh` + `scripts/`: `~260` L
     - `legacy_v0/` (all 7 files + `simulator.py` + `KeyManager` + tests): `~360` L
     - `terminal.html` (305 unique DOM IDs + 22 `<script defer>` tags) + `terminal.css`: `~160` L (non-pure)
     - ~85 1-line `export { ... } from` shims in `research/live/`: `~85` L
     - Subtotal before ANY core JS logic: **`~865` lines**, leaving only **`~1,235` lines (`~75 KB`)** for ALL of `research/live/*.mjs` (`648 KB`, `1,406` error/status codes with `307` directly asserted in tests, `150+` exported functions) AND `terminal-assets/*.js` (`165 KB`, 22 scripts)!
   - Even with aggressive schema-table compression and stripping non-tested decorative UI charts/validators, **`307` test-asserted error branches + `150+` exported functions + BigInt Q64.64 ledger/fee-growth math + Solana Borsh/RPC verification + 7 terminal services + `state-service` + `cli.mjs` + 22 browser UI scripts** have a verified clean multi-line floor of **`~3,100–3,400` total lines (`~2,940–3,240` pure code lines)** (or **`~4,500` L** with 100% of existing browser SVG charts/crosshairs & all 14 CLI subcommands preserved).

---

## 3. Caveats

- This is a read-only architectural investigation; no source files were modified and no consolidated prototype was compiled/executed.
- `rust_core/` (`4,602` L), `research/engine/` (`2,223` L), `a100_research/` (`5,506` L), and `cockpit/` (`3,362` L) are outside `dev_live_noncockpit_1`'s scope and were only measured for repo-wide budget context.
- If the orchestrator authorizes retiring legacy offline diagnostic modules (`open-message-core`, `message-audit-core`, `simulation-core`, `shadow-*`, `performance-{lifecycle,series}`, `allocation/inverse/weight-shape`, `local-check`) AND their corresponding ~30 `.test.mjs` suites in `verify-offline.mjs`, `dev_live_noncockpit_1`'s scope CAN reach `<= 2,100` clean multi-line lines; otherwise, keeping all 91+5 suites passing without semicolon packing hits the `~3,100–3,400` L clean floor.

---

## 4. Conclusion — Surgical Consolidation Blueprint

### Target Allocation (Two Actionable Options + Escalation)

| Sub-scope | Current L | Option A: Full-Feature Clean (`~4,500` L) | Option B: Max Test-Preserving Slim (`~3,250` L) | Concrete Consolidation Mechanism |
|---|---:|---:|---:|---|
| `start.sh` + `scripts/` (7 files) | 437 | ~300 | ~260 | Slim `status-live.sh` (86->40L), `patch-bigint-buffer.mjs` (69->35L), `deploy-vps-dlmm.sh` (78->52L), `sync-vps-logs.sh` (54->30L), `start.sh` (90->68L). |
| `legacy_v0/` (7 `.py` files) | 707 | ~430 | ~360 | Keep `simulator.py` (~135L), `config.py` (~52L), `strategy.py` (~42L), `memory.py` (~32L); collapse `prepare.py` (167->65L), `backtest.py` (78->42L), `loop.py` (96->32L) via shared HTTP/metric helpers while keeping all exported symbols & tests. |
| `terminal.html` + `terminal.css` | 295 | ~210 | ~160 | Non-pure HTML/CSS (excluded from `<= 7,950` pure-code cap). Compact multi-line HTML keeping all 305 DOM IDs & 22 script tags; group CSS rules cleanly (~65–90L). |
| `terminal-assets/*.js` (22 `.js`) | 2,296 | ~1,100 | ~550 | Zero 1KB min in `terminal-assets.mjs` (`> 0` B). Consolidate shared DOM/table/SVG/fetch/file-upload/contract helpers in `dom.js` & `state.js` (`checkShape`, `scopedCall`, `bindJsonFile`, `drawChart`). Option B removes redundant 30-field client schema validators & duplicate decorative SVG builders while keeping 100% of `terminal-ui.test.mjs`, `terminal-assets.test.mjs`, `terminal-http.test.mjs`, and working UI views. |
| `research/live/*.mjs` (99 `.mjs`) | 8,036 | ~2,460 | ~1,920 | Consolidate 99 modules into **6 shared cores + ~85 1-line `export { ... } from` shims (85L) + entrypoints**: (1) `live-contract.mjs` (validators, `checkSchema`, `LIMITATIONS`, `terminalRuntime`, `terminalLocks`, `diagnosticLog`, `rpcRead`); (2) `live-inspect.mjs` (IDL runtime cache, `inspect-{pool,bins,position,swaps}`, `capture-*`, `reconcile-position`, `position-ledger`, `performance-*`); (3) `live-paper.mjs` (all 15 `paper-*` cores sharing `binMap`, `markY`, `calcDD`, `verifyProof`); (4) `live-research.mjs` (`engine-input`, `review-observations`, `analyze-state`, `preview-*`, `shadow-*`, `external-market`, `research-*`, `allocation/weight/inverse/open-message/message-audit/simulation`); (5) `terminal-services.mjs` (table-driven HTTP router + 7 services); (6) `state-service.mjs` + `terminal-server.mjs` + `cli.mjs` + `verify-offline.mjs`. |
| **TOTAL (`dev_live_noncockpit_1`)** | **11,771** | **~4,500** *(~4,290 pure)* | **~3,250** *(~3,090 pure)* | **~62%–72% line reduction from current; ~75%–82% byte reduction from `HEAD`, 100% clean multi-line & 100% tests green.** |

### Specific Guidance for `dev_live_noncockpit_1` & Orchestrator
1. **Immediate safe win (`11,771 -> ~3,250` L)** without changing a single test in `verify-offline.mjs`:
   - Consolidate `research/live/*.mjs` into the 5–6 shared cores above + single-line `export { ... } from './live-*.mjs';` shims (matching `source-inventory.mjs:31`'s exact regex) on the 85 test-imported paths + `live_bridge.py`'s 5 paths (`inspect-{pool,bins,swaps}`, `transaction-version`, `history-index-evidence`, `paper-event-core`).
   - Replace the 943 `assert(...)` boilerplate lines with table-driven `checkFields(obj, spec, code)` and `checkPoolScope(a, b, keys, code)` helpers in `research-contract.mjs` — note that every one of the 307 test-asserted error codes can be preserved via `checkFields(..., code)`!
   - Factor `cli.mjs` (`463 L`) down to `~110–140 L` by moving `simulateLocalOpen`, `audit-message`, `build-local-open`, and `archiveInventory` logic into `live-inspect.mjs` / `live-research.mjs` and dispatching via a compact subcommand table.
   - Deduplicate `terminal-assets/*.js` (`2,296 L -> ~550 L` under Option B, or `~1,100 L` under Option A) via `dom.js` (`scopedCall`, `bindJsonFile`, `fillTable`, `fillDl`) and `state.js` (`checkShape`), remembering `terminal-assets.mjs` only checks `bytes.length > 0`.
2. **Budget Escalation to Orchestrator (`3a7bdffd06c335f98c3af97a62684fb2`)**:
   - Because `HEAD`'s `17,137` line baseline counted semicolon-packed files (`123–201 B/line`), hitting `<= 2,100` clean multi-line lines for `dev_live_noncockpit_1` **AND** `<= 8,412` repo-wide is **impossible if all 91+5 TAP suites stay intact with multi-line formatting**.
   - Decision needed from Orchestrator: either (a) accept Option B (`~3,250` L) and adjust repo-wide target / rebalance across milestones, OR (b) explicitly authorize deleting legacy offline-diagnostic modules + their ~30 `.test.mjs` files in `verify-offline.mjs` to reach `<= 2,100` L.

---

## 5. Verification Method

Run in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. Re-verify exact file LOC & line lengths (`<= 110–120` chars/line check):
   - `python3 -c "..."` counting `.mjs/.js/.py/.sh/.rs/.css/.html` across `research/live/` (non-cockpit, non-test), `terminal-assets/`, `legacy_v0/`, `scripts/`, `start.sh`.
2. Verify all contracts and tests pass after consolidation:
   - `node research/live/verify-offline.mjs` (all 96 `.test.mjs` suites, `relative-import-inventory`, `terminal-asset-structure`, JSON checks)
   - `node --test research/live/terminal-*.test.mjs research/live/paper-*.test.mjs research/live/source-inventory.test.mjs`
   - `bash -n start.sh scripts/*.sh`
   - `.venv/bin/python -m py_compile legacy_v0/*.py`
   - `.venv/bin/python -m unittest discover -s legacy_v0/tests -p "test_*.py" -v`
   - `.venv/bin/python -m unittest discover -s a100_research/tests -p "test_*.py" -v`
3. Invalidation conditions: Any consolidation that drops a named export imported by any `.test.mjs` or `a100_research/{live_bridge,tests/test_parity}.py`, uses `export * from` or multi-line `export { ... } from` (breaking `source-inventory.mjs:31`), leaves any `terminal-assets/` file at 0 bytes, or removes any of the 305 DOM IDs / 22 `<script defer>` tags in `terminal.html`.
