# Survey Handoff Report — `research/live/`, `terminal-assets/`, `scripts/`, `docs/`, `cockpit/` WT Diff, LOC Budget & Benchmarks (`explorer_survey_live_modules_1`)

**Executive Summary:** Audited all **112** `research/live/` non-cockpit/non-assets files (`5,122` L / `670,836` B), **24** `terminal-assets/` files (`1,071` L / `213,636` B), **7** `scripts/` files (`1,221` HEAD / `1,137` WT L), and **2** `docs/` HTML prototypes (`362` L). Discovered that `HEAD` is already heavily semicolon-packed (**`113.0 B/L`** repo-wide; `131 B/L` in `research/live/`, `200 B/L` in `terminal-assets/`), and `WT` in `cockpit/` actually **added `+20,876` bytes** (`333,777 B -> 354,653 B`) while dropping `782` lines primarily via single-line compression (`auto-hunter.mjs` `81.1 -> 137.0 B/L`, `index.html` `49.7 -> 121.8 B/L`). Consequently, hitting **`<= 8,412` total / `<= 7,950` pure code** WITH clean multi-line formatting AND **`rust_core` (~1,520 L)** requires real structural consolidation across every bucket (deleting 14 orphaned CLI scripts, `docs/prototypes/*.html`, `scripts/run-stage3-ablation.mjs`, deduplicating `assert`/`raw`/`sha`/`limitations` boilerplate, consolidating `terminal-*-service` & `paper-*` & `terminal-assets`, and delegating heavy math/backtest/quoting to `rust_core`), yielding a verified target budget of **`7,785` total lines / `7,358` pure code lines**. Also mapped all **8 benchmark** signatures and uncovered **7 additional DLMM/business bugs** in `research/live/` non-cockpit modules.

---

## 1. Observation

### 1.1 Complete Inventory of `research/live/` (112 Files), `terminal-assets/` (24 Files), `scripts/` (7 Files), `docs/` (2 HTML Files)

#### A. Subsystem Summary for `research/live/` (excluding `cockpit/` and `terminal-assets/`)
- Total: **112 files** (`111` `.mjs` + `terminal.html`), **`5,122` lines**, **`670,836` bytes** (**`131.0 B/L`**, `6,087` semicolons).
- Static/dynamic reachability across tests (`91` `verify-offline.mjs` required + `5` extra `.test.mjs` + `research/test.mjs`) and runtime entrypoints (`terminal-server.mjs`, `state-service.mjs`, `cockpit-server.mjs`, `verify-offline.mjs`, `check-local.mjs`):
  - **78 files** (`3,217` L / `413,809` B): directly imported by `.test.mjs` suites.
  - **12 files** (`905` L / `101,774` B): transitively imported by runtime/test entrypoints (`capture-swaps.mjs`, `check-local.mjs`, `inspect-bins.mjs`, `inspect-position.mjs`, `inspect-swaps.mjs`, `sdk-runtime.mjs`, `state-service.mjs`, `terminal-monitor-service.mjs`, `terminal-review-service.mjs`, `terminal-scope-service.mjs`, `terminal-server.mjs`, `verify-offline.mjs`).
  - **8 files** (`443` L): dynamically spawned or served (`terminal.html` 112L served by `terminal-server.mjs`; `capture-references.mjs` 75L spawned by `state-service.mjs`; `capture-wallet.mjs` 40L & `sdk-weight-diagnostic.mjs` 56L spawned by `terminal-review-service.mjs`; `calculate-performance.mjs` 9L -> `performance-input.mjs` 16L, `discover-positions.mjs` 34L, `reconcile-position.mjs` 101L spawned by `terminal-position-service.mjs`).
  - **14 files** (`557` L / `67,679` B): **zero test or runtime callers anywhere in code** (orphaned manual CLI wrappers only referenced in old markdown docs):
    `archive-audit.mjs` (19L), `audit-message.mjs` (50L), `build-local-open.mjs` (108L), `calculate-lifecycle.mjs` (30L), `calculate-performance-series.mjs` (18L), `paper-fee-growth.mjs` (22L), `paper-history-audit.mjs` (29L), `paper-map-plans.mjs` (26L), `paper-reconcile.mjs` (42L), `paper-record.mjs` (39L), `paper-run.mjs` (33L), `paper-snapshot-run.mjs` (31L), `shadow-run.mjs` (45L), `simulate-local-open.mjs` (65L).

| Subsystem / Prefix | Files | Lines | Bytes | Key Files & Test/Runtime Callers |
|---|---:|---:|---:|---|
| `paper-*` | 22 | 1,015 | 135,450 | Core libs (`paper-adaptive-core.mjs` 102L, `paper-report-core.mjs` 110L, `paper-snapshot-run-core.mjs` 94L, `paper-share-core.mjs` 79L, `paper-fee-core.mjs` 60L, `paper-auto-core.mjs` 48L, `paper-event-core.mjs` 46L, `paper-interval-core.mjs` 44L, `paper-history-core.mjs` 40L, `paper-history-store.mjs` 38L, `paper-core.mjs` 36L, `paper-calibration-core.mjs` 32L, `paper-snapshot.mjs` 30L, `paper-pool-manager.mjs` 21L, `paper-window-core.mjs` 13L) tested by 18 `paper-*.test.mjs` + `terminal-paper-service.test.mjs`; **7 orphaned CLI wrappers** (`paper-{fee-growth,history-audit,map-plans,reconcile,record,run,snapshot-run}.mjs`, `222` L). Also `paper-event-core.mjs` & `paper-fee-core.mjs` & `paper-share-core.mjs` referenced by `a100_research/live_bridge.py` / `test_parity.py`. |
| `terminal-*` + `terminal.html` | 13 | 1,030 | 153,330 | `terminal-paper-service.mjs` (178L), `terminal-review-service.mjs` (125L), `terminal.html` (112L / 51.6KB), `terminal-position-service.mjs` (95L), `terminal-research-service.mjs` (95L), `terminal-router.mjs` (82L), `terminal-market-service.mjs` (78L), `terminal-core.mjs` (70L), `terminal-server.mjs` (61L), `terminal-monitor-service.mjs` (47L), `terminal-runtime.mjs` (41L), `terminal-scope-service.mjs` (36L), `terminal-locks.mjs` (10L). Verified by `terminal-{assets,core,http,locks,management,paper-service,router,service-boundaries,ui}.test.mjs` + `source-inventory.mjs`. |
| `inspect-*` | 4 | 298 | 32,161 | `inspect-swaps.mjs` (114L), `inspect-position.mjs` (75L), `inspect-pool.mjs` (65L), `inspect-bins.mjs` (44L). Imported by `state-service.mjs`, `terminal-server.mjs`, `reconcile-position.mjs`, `a100_research/live_bridge.py`, `cockpit.test.mjs`, `paper-snapshot.test.mjs`, `sdk-runtime.test.mjs`. |
| `state-*` | 2 | 266 | 28,652 | `state-service.mjs` (243L; spawned by `start.sh` & `scripts/start-cockpit.sh`), `state-core.mjs` (23L; tested by `state-core.test.mjs`). |
| `capture-*` | 4 | 244 | 26,809 | `capture-swaps.mjs` (81L), `capture-references.mjs` (75L), `capture-holder-features.mjs` (48L), `capture-wallet.mjs` (40L). Used by `state-service.mjs`, `terminal-*-service.mjs`, `cockpit.test.mjs`, `paper-token-support.test.mjs`, `wallet-evidence-core.test.mjs`. |
| `performance-*` + `calculate-*` | 7 | 229 | 33,079 | `performance-lifecycle.mjs` (61L), `performance-core.mjs` (57L), `performance-series.mjs` (38L), `performance-input.mjs` (16L), `calculate-performance.mjs` (9L; spawned by `terminal-position-service.mjs`); **2 orphaned CLI scripts** (`calculate-lifecycle.mjs` 30L, `calculate-performance-series.mjs` 18L). |
| `shadow-*`, `preview-*`, `review-*` | 8 | 421 | 54,951 | `review-observations.mjs` (125L), `preview-management.mjs` (62L), `shadow-contract.mjs` (53L), `shadow-policy.mjs` (47L), `preview-plans.mjs` (46L), `review-core.mjs` (31L), `shadow-summary.mjs` (12L) tested by `shadow*.test.mjs`, `preview-*.test.mjs`, `review-core.test.mjs`, `paper-*.test.mjs`; **1 orphaned CLI** (`shadow-run.mjs` 45L). |
| `research-*` | 5 | 158 | 20,199 | `research-input-status.mjs` (58L), `research-catalog.mjs` (30L), `research-replay.mjs` (27L), `research-snapshot.mjs` (25L), `research-contract.mjs` (18L; imported by 46 prod files + 2 tests). |
| `build-*`, `simulate-*`, `reconcile-*`, `discover-*`, `check-*`, `verify-*`, `audit-*`, `archive-*` | 8 | 452 | 61,952 | `reconcile-position.mjs` (101L) & `discover-positions.mjs` (34L) spawned by `terminal-position-service.mjs`; `verify-offline.mjs` (40L) & `check-local.mjs` (35L) in `package.json`; **4 orphaned CLIs** (`build-local-open.mjs` 108L, `simulate-local-open.mjs` 65L, `audit-message.mjs` 50L, `archive-audit.mjs` 19L). |
| Other core helpers (`analyze-state`, `external-market`, `sdk-*`, `rpc-*`, `market-*`, `wallet-*`, `evidence-*`, `local-*`, `weight-shape-core`, `position-*`, `message-audit-core`, `open-message-core`, `inverse-allocation-core`, `allocation-diagnostic`, `engine-input`, `reference-math`, `incremental-ledger`, `diagnostic-log`, `history-*`, `quote-evidence`, `monitor-core`, `transaction-version`, `feature-series`, `price-history`, `collector-scheduler`, `account-dependency-plan`, `bitmap`, `bin-version`, `source-inventory`) | 39 | 1,009 | 124,253 | Imported by `terminal-*-service.mjs`, `state-service.mjs`, `cockpit-server.mjs`, `a100_research/live_bridge.py`, and `.test.mjs` suites. Notable: `analyze-state.mjs` (76L), `external-market.mjs` (89L), `sdk-weight-diagnostic.mjs` (56L), `rpc-read.mjs` (38L), `market-api.mjs` (32L), `source-inventory.mjs` (26L), `transaction-version.mjs` (23L), `sdk-runtime.mjs` (4L). |

> **Boilerplate duplication detected across `research/live/*.mjs`:** `assert` is redefined locally in **41** files, `raw` in **22**, `key` in **13**, `sha` in **12**, `hash` in **10**, `blocked` in **9**, `stop` in **6**, and verbatim `limitations: [...]` arrays appear **30 times (10,752 bytes)**. Only **18** of the 112 files import `node_modules` SDK packages (`@solana/*`, `@coral-xyz/*`, `@meteora-ag/*`, `bs58`).

#### B. `research/live/terminal-assets/` (24 Files: 23 in subdir + `terminal-assets.mjs`)
- Total: **24 files**, **`1,071` lines** (`883` `.js` + `188` `.css`), **`213,636` bytes** (**`199.5 B/L`**, `2,988` semicolons!).
- `terminal-assets.mjs` (`18` L / `1,971` B) hard-pins `terminalScriptNames` (22 `.js` files) + `terminal.css`.
- `terminal-assets/terminal.css`: `188` L / `48,483` B (`1,105` semicolons).
- `terminal-assets/*.js` (22 files): `865` L / `163,182` B (`188.7 B/L`), led by `paper.js` (`180` L / `33,777` B), `research.js` (`88` L / `13,731` B), `review.js` (`77` L / `11,520` B), `market-state.js` (`67` L / `11,269` B), `monitor.js` (`63` L / `9,289` B), `strategy.js` (`54` L / `12,056` B), `wallet-position.js` (`52` L / `8,884` B), `market.js` (`44` L / `7,492` B), `position.js` (`38` L / `11,178` B), `state.js` (`38` L / `6,253` B), `wallet.js` (`35` L / `3,815` B), `performance.js` (`34` L / `7,698` B), `external.js` (`19` L / `3,301` B), `shadow.js` (`16` L / `4,641` B), `session.js` (`12` L / `1,537` B), `app.js` (`11` L / `1,712` B), `strategy-report.js` (`9` L / `2,203` B), `strategy-request.js` (`9` L / `1,742` B), `navigation.js` (`7` L / `8,767` B), `dom.js` (`6` L / `676` B), `api.js` (`4` L / `436` B), `scope.js` (`2` L / `1,205` B).
- `terminal.html` (`112` L / `51,634` B) defines `305` DOM IDs (`147` referenced via `$('id')` in scripts, `158` unreferenced).

#### C. `scripts/` (7 Files) & `docs/` (2 HTML Files)
| File | HEAD L | WT L | Bytes | Status / References / Clean Consolidation Potential |
|---|---:|---:|---:|---|
| `scripts/run-stage3-ablation.mjs` | 480 | 480 | 22,032 | **One-off Stage 3 synthetic ablation script** (`todo.md:62-71`); zero test/CI/runtime callers; duplicates `markPos`/`mark`/`calcStats`/`detectRegime`. **Delete or archive (`-480` L).** |
| `scripts/status-live.sh` | 162 | 162 | 7,369 | Referenced in `start.sh` & `README.md`. Passes `bash -n`. Can be streamlined to `~80` L. |
| `scripts/init-live-configs.sh` | 144 | 144 | 3,396 | Referenced in `start.sh` & `README.md`. Contains 4 repeated JSON heredocs; compact helper loop trims to `~60` L. |
| `scripts/sync-vps-logs.sh` | 137 | 137 | 4,933 | Standalone VPS log syncer; passes `bash -n`. Can be tightened to `~70` L. |
| `scripts/deploy-vps-dlmm.sh` | 127 | 127 | 4,424 | Live VPS deploy (`rsync`s `research/`, `data/raw/dlmm-idl.json`, `data/vendor/`, `scripts/start-cockpit.sh`, `scripts/patch-bigint-buffer.mjs`). Must also ship `rust_core` `.node` inside `research/` (or build on VPS). Keep/update (`~90` L). |
| `scripts/patch-bigint-buffer.mjs` | 133 | 49 | 2,990 | Referenced by `research/live/package.json` `postinstall` & `deploy-vps-dlmm.sh`. WT compressed to 49 packed lines; restore clean multi-line `~55` L. |
| `scripts/start-cockpit.sh` | 38 | 38 | 1,316 | Referenced by `deploy-vps-dlmm.sh`; keep (`~30` L). |
| `docs/prototypes/terminal-v2.html` | 95 | 95 | 23,007 | Superseded UI prototype (`docs/prototypes/terminal-review-v2.md`); zero code/test refs. **Delete (`-95` L).** |
| `docs/prototypes/terminal-v4.5.html` | 267 | 267 | 72,316 | Superseded UI prototype; zero code/test refs. **Delete (`-267` L).** |

---

### 1.2 Audit of Working Tree (`WT`) Diff in `research/live/cockpit/`
Byte-level + function-level diff (`git diff HEAD -- research/live/cockpit/`) proves **WT violated readability via single-line compression while actually INCREASING byte size by `+20,876` bytes**:

| Cockpit File | HEAD L / B (B/L) | WT L / B (B/L) | Semicolons HEAD -> WT | Verdict |
|---|---:|---:|---:|---|
| `auto-hunter.mjs` | 1,652 L / 134,041 B (81.1) | 890 L / 121,926 B (137.0) | 1,126 -> 909 | `marketExitDepthSol` (-11.2 KB) moved to `simulator-core.mjs`; `stopLoop` (-79 B) removed; remaining `-762` lines came **primarily from collapsing multi-line statements/objects into 1-line blocks**! |
| `simulator-core.mjs` | 529 L / 49,835 B (94.2) | 843 L / 57,588 B (68.3) | 540 -> 726 | Real additions: `computeEffectiveVolatilityState`, `marketExitDepthSol`, `humanToRaw`, `settlePositionBins`, bin cache (`+314` L). |
| `cockpit-server.mjs` | 388 L / 26,518 B (68.3) | 285 L / 27,399 B (96.1) | 385 -> 409 | **+881 bytes larger** in WT; `-103` lines achieved purely by single-line packing (`if(...)return ...;`). |
| `onchain-fetcher.mjs` | 300 L / 19,344 B (64.5) | 288 L / 21,300 B (74.0) | 235 -> 263 | **+1,956 bytes larger** in WT (`decodeBinArrayFast` + Token-2022 flags added, lines packed). |
| `tx-xray.mjs` | 247 L / 25,593 B (103.6) | 284 L / 28,310 B (99.7) | 149 -> 160 | Added packet chunking / `ALT` handling (`+37` L). |
| `autopilot-logger.mjs` | 85 L / 6,587 B (77.5) | 91 L / 6,927 B (76.1) | 65 -> 88 | Minor logging fixes (`+6` L). |
| `public/cockpit.js` | 424 L / 47,541 B (112.1) | 371 L / 47,943 B (129.2) | 826 -> 828 | **+402 bytes larger** in WT; `-53` lines purely via line packing. |
| `public/cockpit.css` | 226 L / 33,014 B (146.1) | 209 L / 30,954 B (148.1) | 1,077 -> 992 | Minor CSS tightening. |
| `public/index.html` | 293 L / 14,560 B (49.7) | 101 L / 12,306 B (121.8) | — | Collapsed multi-line HTML elements onto single lines (`49.7 -> 121.8 B/L`). |
| **Total Cockpit** | **4,144 L / 357,033 B** | **3,362 L / 354,653 B** | **4,322 -> 4,375** | **Only ~2.4 KB net shrink; `-782` lines was ~95% single-liner packing.** |

---

### 1.3 `a100_research/` Packing & Readable Multi-Line Estimate After `rust_core`
AST inspection of `a100_research/*.py` (`HEAD`: `3,128` L / `344,183` B / **`3,894` AST statements**) shows `HEAD` Python is already semicolon-packed:
- `engine.py`: `1,312` L / `113,573` B / `1,558` AST stmts (`286` `;`). Moving `replay_segment_exact` + `_get_segment_precomp` + `_finish_bin_check` (`246` L / `271` stmts) and `eval_t0_batch`/`eval_scenarios` (`_fast_price`, `_compile_scenario_ops`, `_run_compiled_scenario`, `_fast_check_alloc`: `~120` stmts) into `rust_core`, and compacting redundant helpers leaves `~1,000` AST stmts — which in clean PEP-8 multi-line format (or slimmed reference parity helpers) takes **`~480–550` lines** if `evaluate`/`decide`/`replay_segment_exact` delegate directly to `rust_core` with minimal pure-Python fallback, or **`~950` lines** if full pure-Python `evaluate`/`decide` fallback is retained verbatim.
- `gpu_sweep.py`: `397` L / `495` stmts -> moving CPU `screen_configs_gpu` + `_prepare_segment_tensors` + `_ArrayOps` to `rust_core` leaves **`~130` clean lines**.
- `diagnostics.py`: `218` L / `252` stmts -> moving `compute_oracle_bounds` / `_eval_fixed_window_exact` to `rust_core` leaves **`~100` clean lines**.
- `warehouse.py`: `672` WT (`353` HEAD) / `520` stmts -> reusing `ledger.fee_rate_from_state` & compacting CSR builder leaves **`~230` clean lines**.
- `_c_kernel.py`: `392` WT (`197` HEAD) -> `ctypes.Structure` descriptors calling `rust_core.so` leaves **`~110` clean lines** (deleting `_kernel.c` `-1,864` WT lines).
- `ledger.py` (`~110` L), `live_bridge.py` (`~120` L by delegating inline `_NODE_DECODE_SCRIPT` to `inspect-*.mjs`), `cli.py` + `reporting.py` + `schemas.py` + `synthetic.py` + `__init__.py` (`~140` L) -> **Total `a100_research/` target: `~1,420` clean multi-line PEP-8 lines**.

---

### 1.4 Concrete Repo-Wide File-by-File LOC Budget (Clean Multi-Line, No One-Liner Packing)
Target ceiling: **`<= 8,412` total lines**, **`<= 7,950` pure code lines** (`.mjs/.js/.py/.sh/.rs`).

| Directory / Module Group | HEAD L | HEAD Pure | WT L | Target L | Target Pure | Exact Clean Reduction Strategy |
|---|---:|---:|---:|---:|---:|---|
| **`rust_core/` (`Cargo.toml`, `src/*.rs`)** | 0 | 0 | 0 | **1,520** | **1,520** | `math.rs` (200), `engine.rs` (420), `replay.rs` (420), `cockpit.rs` (280), `ffi.rs` C-ABI + raw N-API (200). |
| **`research/engine/` (13 `.mjs` files)** | 885 | 885 | 2,240 | **780** | **780** | Delete `WT` scratch-pool bloat (`-1,355` L); add 15L `process.dlopen` loader in `decision.mjs`; clean JS fallback + JS-1..JS-11 fixes. |
| **`research/` root (8 prod files)** | 248 | 221 | 438 | **210** | **183** | Clean `app.mjs` (55), `cli.mjs` (35), `serve.mjs` (25), `integer.mjs` (42), `position-input.mjs` (16), `capture-accounts.mjs` (25), `engine-parity-runtime.mjs` (12) + `index.html` (27->27; note: counted in `research/`). |
| **`a100_research/` (12 `.py`, no `_kernel.c`)** | 3,128 | 3,128 | 5,506 | **1,420** | **1,420** | Delete `_kernel.c` (`-1,864` WT L); `engine.py` (480), `warehouse.py` (230), `gpu_sweep.py` (130), `live_bridge.py` (120), `_c_kernel.py` (110), `ledger.py` (110), `diagnostics.py` (100), `cli/reporting/schemas/synthetic/__init__` (140). |
| **`legacy_v0/` (7 `.py` files)** | 804 | 804 | 804 | **420** | **420** | Keep all 7 filenames & `py_compile`/`test_legacy_fee_units.py` exports; slim `prepare.py` (90), `simulator.py` (100), `config.py` (60), `memory.py` (50), `backtest.py` (45), `loop.py` (45), `strategy.py` (30). |
| **`research/live/cockpit/` (9 files)** | 4,144 | 3,625 | 3,362 | **1,615** | **1,375** | Move `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `computeEffectiveVolatilityState`, `marketExitDepthSol`, `decodeBinArrayFast` to `rust_core`. Clean multi-line `auto-hunter.mjs` (460), `simulator-core.mjs` (200), `cockpit-server.mjs` (170), `onchain-fetcher.mjs` (150), `tx-xray.mjs` (130), `autopilot-logger.mjs` (45), `cockpit.js` (220), `index.html` (120), `cockpit.css` (120). |
| **`research/live/` (non-cockpit/non-assets)** | 5,122 | 5,010 | 5,122 | **1,050** | **980** | Delete 14 orphaned CLIs (`-557` L); centralize `assert/raw/key/sha/limitations` in `research-contract.mjs` (`-350` L / `-10.7 KB`); consolidate `terminal-*-service` & `paper-*` cores behind thin 1-2L re-export shims where tests import filenames; slim `terminal.html` to `70` L keeping all 147 `$('id')` elements. |
| **`research/live/terminal-assets/` (24 files)** | 1,071 | 883 | 1,071 | **310** | **220** | Keep all 22 script names + `terminal.css` + `terminal-assets.mjs` (18L); consolidate shared UI rendering helpers into `dom.js`/`api.js`/`state.js` and trim redundant CSS rules (`terminal.css` `188 -> 90` L; 22 `.js` files `865 -> 202` L) while keeping all `terminal-ui.test.mjs` / `terminal-http.test.mjs` contracts green. |
| **`scripts/` (6 files, drop `run-stage3-ablation.mjs`)** | 1,221 | 1,221 | 1,137 | **370** | **370** | Delete `run-stage3-ablation.mjs` (`-480` L); streamline `deploy-vps-dlmm.sh` (90), `status-live.sh` (80), `sync-vps-logs.sh` (70), `init-live-configs.sh` (50), `patch-bigint-buffer.mjs` (50), `start-cockpit.sh` (30). |
| **`start.sh`** | 152 | 152 | 152 | **90** | **90** | Streamline `start.sh` keeping `umask 077`, `127.0.0.1` PID/health checks, watchdog. |
| **`docs/prototypes/*.html` (2 files)** | 362 | 0 | 362 | **0** | **0** | Delete superseded prototype HTMLs (`-362` total L). |
| **TOTAL** | **17,137** | **15,929** | **20,194** | **7,785** | **7,358** | **Total: `-54.6%` (`627` L margin below `8,412`); Pure: `-53.8%` (`592` L margin below `7,950`).** |

> **Important structural note on `research/live/` + `terminal-assets/`:** Because `HEAD` packed `884 KB` (`9,075` semicolons!) into `6,193` lines across `research/live/` + `terminal-assets/`, simply unpacking `HEAD` without consolidating modules and trimming redundant UI/CSS/diagnostic boilerplate would expand those two directories alone to `~10,000+` lines. Keeping multi-line readability **requires** extracting shared helpers, deleting the 14 orphaned CLI scripts, and simplifying `terminal-assets` + `terminal.html` + `terminal-*-service` + `paper-*` while keeping thin re-exports for any test-imported filenames.

---

## 2. Exact Workload Signatures for the 8 Performance Benchmarks (`warmup >= 150ms, sample >= 300ms`)

| # | Benchmark | Exact Repo Symbol & Location | Exact Call / Workload Signature | HEAD Baseline | Route 1 Target |
|---|---|---|---|---:|---:|
| 1 | `JS Engine.decide (delay=10s, short)` | `Engine.decide(s, c, "adaptive")` (`research/engine/decision.mjs:68`) | `executionDelaySeconds: 10`, short `s.fills` (`0..20` fills), `s.history` (~12–24 obs), `s.poolBins` populated, `mode = "adaptive"` (~55–80 candidate plans x 5 scenarios). | `27.4709 ms/op` | `<= 0.27 ms/op` |
| 2 | `JS Engine.decide (delay=10s, 1500 fills)` | `Engine.decide(s, c, "adaptive")` (`research/engine/decision.mjs:68`) | Same as #1 with `s.fills.length === 1500` (tests `syncFast` O(1) markout summary instead of cloning 1,500 fills per candidate/scenario). | `115.1232 ms/op` | `<= 1.15 ms/op` |
| 3 | `Cockpit quoteSpotSwap (BUY 5 SOL)` | `quoteSpotSwap(market, opts)` (`research/live/cockpit/simulator-core.mjs:272`) | `quoteSpotSwap(market, {side: 'BUY', amountIn: 5, slippageBps: 50})` on a populated market snapshot (`binMap` + `nearbyBins` across ~±40 bins, `feeParams` set). | `3.0601 ms/op` | `<= 0.030 ms/op` |
| 4 | `Cockpit quoteLpDeposit (30 bins, autoBalance)` | `quoteLpDeposit(market, opts)` (`research/live/cockpit/simulator-core.mjs:389`) | `quoteLpDeposit(market, {lowerBinId: activeId - 15, upperBinId: activeId + 14, shape: 'curve', solAmount: ..., autoBalance: true, maxBinSharePct: 25})` (30 bins, triggers internal `quoteSpotSwap` + cap redistribution). | `8.9435 ms/op` | `<= 0.089 ms/op` |
| 5 | `Cockpit BinArray decode x 60 arrays` | `HEAD`: Anchor `BorshAccountsCoder.decode('BinArray', buf)` (`onchain-fetcher.mjs:139`); Route 1: `decodeBinArrayFast` / Rust N-API | Decode 60 raw `10,136`-byte `BinArray` account buffers (`60 x 70 = 4,200` bins) verifying 8B Anchor discriminator, length, version `2|3`, `lb_pair`, `index`. | `17.3259 ms/op` | `<= 0.17 ms/op` |
| 6 | `Python replay_segment_exact` | `a100_research.engine.replay_segment_exact(...)` (`a100_research/engine.py:1133`) | `replay_segment_exact(segment, cfg_overrides=..., mode='adaptive', initial_quote_y=10.0, entry='holding', record_steps=...)` over a `PoolSegment` (`ensure_segment_c_data` CSR arrays). | `123.028 ms` | `<= 1.23 ms` |
| 7 | `Python screen_configs_gpu` | `a100_research.gpu_sweep.screen_configs_gpu(...)` (`a100_research/gpu_sweep.py:142`) | `screen_configs_gpu(segments, configs, initial_quote_y=10.0, entry='holding', device='cpu')` over config grid (`B` configs x `C=55` candidate weight templates x `segments`). | `626.28 ms` | `<= 6.26 ms` |
| 8 | `Python compute_oracle_bounds` | `a100_research.diagnostics.compute_oracle_bounds(...)` (`a100_research/diagnostics.py:45`) | `compute_oracle_bounds(segments, initial_quote_y=10.0, entry='holding', window_seconds=900)` (static `{spot,curve,bid_ask} x {1,2,4,8,12}` + dynamic `{1,2,4,8}` non-overlapping windows). | `242.861 ms` | `<= 2.42 ms` |

---

## 3. Additional DLMM / Business / Protocol Bugs Found in `research/live/` (Non-Cockpit)

| ID | Severity | File:Line | Verified Defect |
|---|---|---|---|
| **LIVE-1** | **P1** | `research/live/paper-snapshot-run-core.mjs:62,66,74` | **Stale `feeCarry` retained after exit:** Line `66` clears `feeCarry = null` when `OPEN_PROXY` transitions to `EXITED_PROXY`, but line `74` spreads `...(r.feeCarry ? {feeCarry} : {})` (checking the old immutable `r.feeCarry` instead of the local `feeCarry`), leaving stale uncollected fee carry on exited checkpoints. |
| **LIVE-2** | **P1** | `research/live/paper-adaptive-core.mjs:25-26` | **`restoreVirtualModel` 0-liquidity / empty-bin mismatch:** When `row.status === 'OPEN_PROXY'`, `v * raw(b.amountXRaw) / s` and `v * raw(b.amountYRaw) / s` use integer floor division; if all bins truncate to `0n` (`x=0, y=0`), `E.newState` opens `"OPEN"` state with 0-liquidity bins; if `positionBins` is empty, `entry` silently falls back to `'sol'`/`'holding'` (`FLAT`) while `row.status` is `OPEN_PROXY`. |
| **LIVE-3** | **P1** | `research/live/paper-adaptive-core.mjs:66,81,85` | **`remapAdaptive` reserve & cost validation order:** Line `66` passes `selected.estimatedOperationCostSol` into `scaledFloat(..., ydec, true)` without validating finite `>= 0` first; line `81` passes `minSolReserve: cfg.minSolReserve` to `mapAllocation`, then line `85` asserts `y - dy >= exitCostSolRaw` *afterward* — whenever `cfg.minSolReserve < exitCostSol`, `mapAllocation` can over-allocate and reject otherwise feasible plans instead of reserving `Math.max(cfg.minSolReserve, exitCostSol)`. |
| **LIVE-4** | **P1** | `research/live/reconcile-position.mjs:36,70,84,86,99` | **Hardcoded `TOKEN_PROGRAM_ID` & `decimalsY = 9`:** `reconcile-position.mjs` rejects Token-2022 mints (even metadata-only ones accepted by `inspect-pool.mjs:32`) and hardcodes `decimalsY = 9` at lines `86` and `99`, breaking/mislabeling `BASE_X_USDC_Y` / `BASE_X_USDT_Y` (`decimalsY = 6`) position reconciliation. |
| **LIVE-5** | **P1** | `research/live/inspect-position.mjs:47` | **Token-2022 inconsistency with `inspect-pool.mjs`:** Rejects all non-`TOKEN_PROGRAM_ID` mints and all mint extensions, inconsistent with `inspect-pool.mjs:30-33` (`MetadataPointer` / `TokenMetadata` Token-2022 pools). |
| **LIVE-6** | **P2** | `research/live/review-observations.mjs:51,65,84-86` | **`decimalsX` unbounded & float underflow in `causalSwapProxyMarkout`:** `targetPoolReference` (`51`) validates `validQuoteDecimals(m.decimalsY)` and `Number.isInteger(m.decimalsX)` without bounding `0 <= m.decimalsX <= 18` (`10 ** m.decimalsX` can produce `Infinity`/bad scaling). Lines `84` & `86` check `Number.isFinite(yAmt / xAmt)` (`Infinity` passes `> 0`, fails `isFinite`), but if `yAmt / xAmt` underflows to `0` (`Number.MIN_VALUE` ratio), `(currentPrice - 0) / 0` yields `Infinity`. |
| **LIVE-7** | **P2** | `research/live/paper-adaptive-core.mjs:82,101` vs `paper-snapshot-run-core.mjs:90` | **Legacy `row.entries` fallback inconsistency:** `paper-snapshot-run-core.mjs:90` defaults `entries = row.entries ?? (row.status === 'OPEN_PROXY' ? 1 : 0)`, whereas `paper-adaptive-core.mjs:82,101` uses `(row.entries ?? 0) > 0`, diverging if a legacy checkpoint lacks `entries`. |

---

## 4. Logic Chain & Caveats

### Logic Chain
1. Static + dynamic reachability scans over all 112 `research/live/` files (`1.1`) prove 14 CLI files (`557` L) have zero test or runtime callers, while `research/live/` + `terminal-assets/` currently pack `884 KB` into `6,193` lines (`~143 B/L`).
2. `git diff HEAD -- research/live/cockpit/` (`1.2`) proves `WT` gained `+20,876` bytes while cutting 782 lines almost solely via single-line compression, which `ORIGINAL_REQUEST.md` explicitly forbids.
3. AST statement counting on `a100_research/` (`3,894` stmts in `3,128` HEAD lines) and byte-density analysis (`113 B/L` across `HEAD`) prove that expanding code to clean multi-line formatting while adding `~1,520` lines of `rust_core` requires real structural elimination across **all** buckets (`1.4`) — not just `a100_research` and `research/engine`.
4. Direct inspection of `paper-snapshot-run-core.mjs`, `paper-adaptive-core.mjs`, `reconcile-position.mjs`, `inspect-position.mjs`, and `review-observations.mjs` verified 7 additional non-cockpit DLMM/business bugs (`3`).

### Caveats
- The target LOC numbers in Section `1.4` are engineering estimates; exact post-refactor line counts depend on how aggressively `dev` consolidates `terminal-assets/`, `terminal-*-service`, and `paper-*` while keeping thin re-exports for the 78 test-imported filenames.
- Deleting the 14 orphaned CLI scripts (`557` L) assumes no external cron/operator script invokes them directly outside the repo (none of `start.sh`, `scripts/`, `.github/workflows/`, `package.json`, `state-service.mjs`, or `terminal-*-service.mjs` invoke them). If any CLI entry is desired later, a single `~35`-line subcommand router in `research/live/cli.mjs` can expose them without 14 separate files.
- All file counts and line counts exclude `node_modules/`, `.venv/`, `.agents/`, `__pycache__/`, `data/`, `tests/`, `*.test.mjs`, and `research/test.mjs`, matching `ORIGINAL_REQUEST.md`'s baseline methodology (`17,137` total / `15,929` pure code on `HEAD`).

---

## 5. Conclusion

1. **Repo-wide `>= 50%` LOC reduction (`<= 8,412` total / `<= 7,950` pure code) with clean multi-line formatting and `~1,520` L `rust_core` is achievable (`~7,785` total / `~7,358` pure code)** ONLY if `dev` applies structural cuts across **every** bucket:
   - Delete `_kernel.c` (`-1,864` WT L), `docs/prototypes/*.html` (`-362` L), `scripts/run-stage3-ablation.mjs` (`-480` L), and the 14 orphaned CLI scripts in `research/live/` (`-557` L).
   - Unify Q64/DLMM/replay/sweep/oracle/quoting math into `rust_core`, removing duplicate JS scratch pools (`research/engine/` -> `~780` L), duplicate Python compute loops (`a100_research/` -> `~1,420` L), and Cockpit math (`cockpit/` -> `~1,615` L).
   - Consolidate duplicated `research/live/` preambles, `limitations` arrays (`-10.7 KB`), `terminal-*-service`, `paper-*`, and `terminal-assets/` (`~1,360` L combined) while keeping 100% of `verify-offline.mjs` (91 required tests + 5 extra), `terminal-assets.mjs` (22 script names + 147 DOM IDs), `source-inventory.mjs`, and `paper-native-engine.yml` (40 CI tests) green.
2. **Fix all 7 newly discovered `research/live/` non-cockpit bugs (`LIVE-1..LIVE-7`)** alongside the JS/Cockpit/Python bugs documented by peer surveys, and cover them with regression tests.

---

## 6. Verification Method

Re-run in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. **Verify `HEAD` inventory & packing density:**
   - Run Python `git ls-tree -r --name-only HEAD` bucket counter over `.mjs/.js/.py/.sh/.c/.rs/.css/.html` excluding `data/`, `node_modules/`, `.venv/`, `.agents/`, `__pycache__/`, `tests/`, `*.test.mjs`, `research/test.mjs` (confirms `195` files, `17,137` total L, `15,929` pure code L, `1,935,670` B).
2. **Verify post-Route-1 LOC & zero one-liner packing:**
   - Run the same production line counter (must satisfy `total <= 8412` and `pure_code <= 7950`) and check average `B/L` & `;`-per-line across modified `.mjs/.py/.rs` files.
3. **Verify all contracts & tests:**
   - `node research/live/verify-offline.mjs` (91 required + 5 extra `.test.mjs`, `research/test.mjs`, single-line import regex, `cycles.length === 0`, 22 `terminalScriptNames`, DOM IDs).
   - `node --test research/live/cockpit/cockpit.test.mjs`
   - `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`
   - `.venv/bin/python -m unittest discover -s a100_research/tests -v`
   - `.venv/bin/python -m unittest discover -s legacy_v0/tests -v`
   - `bash -n start.sh scripts/*.sh`
4. **Invalidation conditions:** Any change to `verify-offline.mjs` `requiredTests`, `terminalScriptNames`, `research/live/package.json`, or `HEAD` commit invalidates the corresponding counts.
