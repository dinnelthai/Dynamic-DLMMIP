# Handoff Report — explorer_loc_blueprint_1 (Hard Handoff)

**Executive Summary**: On current disk, Phase B (`M4b/M2b`) holds **`10,456` Total / `10,310` Pure lines (`707,387` B)** across 142 non-test files, with `live-5` (`live-{contract,research,paper,services,inspect}.mjs`) alone occupying **`8,680` L (`575,446` B, `536,537` non-whitespace B)** at an already-dense `66.3` B/L average (`0` `;`-packing, `0` lines `>120` chars). Surgical table-driven deduplication (`chkSchema` + shared semantic validators, `recordedRpc` across 6 RPC loggers, `loadVerifiedArchiveFiles` + `idlDiscriminators`, `fetchJsonBounded` + `jsonIndexStore`, `previewPlans`/`previewManagement` unification, `cliEntry` wrapper dispatch, and `legacy_v0` compaction) cleanly removes **`~2,095–2,756` lines** without `;`-packing, `>120` cols, or `.test.mjs` edits, reaching a verified **Phase B clean floor of `~7,700–8,361` Total (`~7,550–8,215` Pure)** — which **still exceeds the `~2,425–2,825` pure line remainder under `<= 8,412 / <= 7,950` by `~4,725–5,390` pure lines** because `HEAD`'s `17,137` L packed `1,935,670` B at `113.0` B/L (`123.6` B/L in `research/live/`), Phase A (`M1b+M2+M3+M4a`) consumes `5,125–5,525` pure lines, and `~97%` of `live-5` exports/functions are pinned by the unmodified `91+5` `.test.mjs` + `live_bridge.py` + `test_parity.py` suite.

---

## 1. Observation

### 1.1 Exact Current Repo-Wide Production LOC & Byte Snapshot
Measured directly on `/home/antigravity/dinnelthai/Dynamic-DLMMIP` (non-test production `.mjs/.js/.py/.sh/.c/.rs/.css/.html`, excluding `node_modules/`, `data/`, `.git/`, `.venv/`, `.agents/`, `target/`, `tests/`, `*.test.mjs`, `research/test.mjs`, `test_*.py`):

| Bucket | Files | Total L | Pure L | Bytes | `HEAD` Total / Pure / Bytes | Phase A Target (Total / Pure) |
|---|---:|---:|---:|---:|---|---|
| `rust_core/` (`M1b` in progress) | 6 | 4,978 | 4,978 | 313,026 | `0 / 0 / 0` | `<= 2,050 / <= 2,050` |
| `a100_research/` (`M2` in progress) | 12 | 5,980 | 5,980 | 314,552 | `3,128 / 3,128 / 344,183` | `<= 1,150 / <= 1,150` |
| `research/` non-live (`M3` in progress) | 21 | 2,567 | 2,499 | 158,049 | `1,133 / 1,106 / 134,605` | `<= 950..1,350 / <= 925..1,325` |
| `research/live/cockpit/` (`M4a` in progress) | 9 | 4,898 | 4,687 | 266,447 | `4,144 / 3,625 / 357,033` | `<= 1,200 / <= 1,000` |
| **Phase A Subtotal** | **48** | **18,423** | **18,144** | **1,052,074** | `8,405 / 7,859 / 835,821` *(+`docs/prototypes` 362L)* | **`5,350–5,750 / 5,125–5,525`** |
| `start.sh` + `scripts/*` (Phase B) | 7 | 239 | 239 | 14,713 | `1,373 / 1,373 / 52,676` | *(Remaining budget)* |
| `terminal.html` + `terminal.css` (Phase B) | 2 | 146 | 0 | 15,319 | `130 / 0 / 53,605` *(approx)* | *(Non-pure HTML/CSS)* |
| `terminal-assets/*.js` + `.mjs` (Phase B) | 23 | 278 | 278 | 23,895 | `1,053 / 883 / 211,665` *(with css)* | *(Remaining budget)* |
| `legacy_v0/*.py` (Phase B) | 7 | 609 | 609 | 43,247 | `804 / 804 / 67,378` | *(Target `<= 320–360`)* |
| `live-5` (`live-{contract,research,paper,services,inspect}.mjs`) | 5 | 8,680 | 8,680 | 575,446 | `5,010 / 5,010 / 619,202` *(combined `research/live/` non-cockpit)* | *(Remaining budget)* |
| `research/live/` wrappers + shims + infra | 98 | 504 | 504 | 34,767 | *(included in 5,010L above)* | *(Remaining budget)* |
| **Phase B (`M4b/M2b`) Subtotal** | **142** | **10,456** | **10,310** | **707,387** | **`8,370 / 8,070 / 1,004,526`** | **Max left: `2,662–3,062 / 2,425–2,825`** |
| **ALL PRODUCTION** | **190** | **28,879** | **28,454** | **1,759,461** | **`17,137 / 15,929 / 1,935,670`** | **Ceiling: `<= 8,412 / <= 7,950`** |

*(Note: `HEAD` `terminal.html + terminal-assets/*` combined = `25` files, `1,183` Total / `883` Pure / `265,270` B (`224.2` B/L); `HEAD` `docs/prototypes/*.html` = `2` files, `362` Total / `0` Pure / `95,323` B, already deleted.)*

### 1.2 Exact File-Level Measurements & Code Composition in Phase B

1. **`start.sh` + `scripts/*`** (`7` files, `239` L, `14,713` B, `0` `>120` cols, `0` `;`-lines):
   - `start.sh` (`47` L, `2,745` B), `scripts/status-live.sh` (`43` L, `2,735` B), `scripts/deploy-vps-dlmm.sh` (`40` L, `2,594` B), `scripts/patch-bigint-buffer.mjs` (`37` L, `2,166` B), `scripts/sync-vps-logs.sh` (`33` L, `1,997` B), `scripts/init-live-configs.sh` (`25` L, `1,754` B), `scripts/start-cockpit.sh` (`14` L, `722` B).
   - Note: `scripts/deploy-vps-dlmm.sh:11-13` already rsyncs all of `research/` (excluding `node_modules/`), which automatically covers `research/native/dlmm_core.node`.
2. **`terminal.html` + `terminal.css` + `terminal-assets/*.js` + `terminal-assets.mjs`** (`25` files, `424` Total / `278` Pure, `39,214` B, `0` `>120` cols, `0` `;`-lines):
   - `terminal.html` (`127` L, `13,768` B; exact 305 unique DOM IDs and 22 `<script defer src="/assets/...">` tags) + `terminal.css` (`19` L, `1,551` B).
   - `terminal-assets.mjs` (`29` L, `1,912` B; `bytes.length > 0 && bytes.length <= 524288` — no 1KB minimum) + 11 active `.js` files (`238` L, `21,829` B) + 11 stub `.js` files (`1` L each = `11` L, `154` B).
   - Observation: `terminal-assets/{dom,paper,review}.js` already use comma-chained expressions inside arrow callbacks (`dom.js:18-20`, `paper.js:2-4`, `review.js:2-5`) to stay at `86.0` B/L; unpacking those would add `+40–80` L.
3. **`legacy_v0/*.py`** (`7` files, `609` L, `43,247` B, `71.0` B/L, `0` `>120` cols, `0` `;`-lines):
   - `prepare.py` (`149` L, `11,195` B), `simulator.py` (`140` L, `9,238` B), `loop.py` (`96` L, `6,177` B), `config.py` (`74` L, `5,624` B), `backtest.py` (`65` L, `4,633` B), `memory.py` (`49` L, `3,856` B), `strategy.py` (`36` L, `2,524` B).
   - `legacy_v0/tests/test_legacy_fee_units.py`, `a100_research/tests/test_audit_regressions.py:13-15`, and `.github/workflows/paper-native-engine.yml:48-50` verify `config.{KeyManager,primary_metric_name,primary_metric_value}`, `simulator.{PoolConfig,fee_pct_to_fraction,run_backtest}`, `strategy.{_BASELINE_DEFAULTS,NUM_BINS,SHAPE}`, and `memory.build_experiment_record`.
4. **`live-5` (`research/live/live-{contract,research,paper,services,inspect}.mjs`)**:
   - Measured syntax/byte/assert/clone breakdown:
     - `live-contract.mjs`: `510` L, `30,757` B (`60.3` B/L), `50` exports (`35` in tests), `38` `assert()` (`57` L, `4,882` B), `108` `UPPER_SNAKE` (`41` in tests), `29,016` non-ws B.
     - `live-research.mjs`: `2,249` L, `150,229` B (`66.8` B/L), `90` exports (`82` in tests), `297` `assert()` (`525` L, `44,756` B), `461` `UPPER_SNAKE` (`158` in tests), `141,937` non-ws B.
     - `live-paper.mjs`: `2,511` L, `167,002` B (`66.5` B/L), `100` exports (`78` in tests), `278` `assert()` (`517` L, `44,834` B), `481` `UPPER_SNAKE` (`152` in tests), `156,722` non-ws B.
     - `live-services.mjs`: `1,213` L, `77,828` B (`64.2` B/L), `9` exports (`6` in tests, rest in `terminal-server.mjs`), `78` `assert()` (`111` L, `9,477` B), `235` `UPPER_SNAKE` (`69` in tests), `71,287` non-ws B.
     - `live-inspect.mjs`: `2,197` L, `149,630` B (`68.1` B/L), `26` exports (`11` in tests, rest in `cli.mjs`, `state-service.mjs`, `live-services.mjs`, `live_bridge.py`, `paper-token-support.test.mjs`, `wallet-evidence-core.test.mjs`), `218` `assert()` (`335` L, `28,316` B), `277` `UPPER_SNAKE` (`68` in tests), `137,575` non-ws B.
   - **Combined `live-5`**: **`8,680` L**, **`575,446` B** (`536,537` non-ws B, `91,162` B in string literals alone), **`909` `assert()` calls (`1,545` L, `132,265` B)**, **`275` exports**, **`327` top-level functions**, **`0` `>120` cols**, **`0` `;`-lines**, and **only `4` exact normalized 3-line clones remaining** (after `dev_m4b_{a,b,c}`'s passes).
5. **`research/live/` wrappers + shims + infra (`98` files, `504` L, `34,767` B)**:
   - **80 pure re-export shims**: `103` L (`8,223` B total). `source-inventory.mjs:30-33` regex `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm` matches single-line `export { ... } from './live-*.mjs'` ONLY (rejects `export *` and multi-line `export { \n...\n }`).
   - **14 CLI entrypoints**: `138` L (`analyze-state.mjs` `30` L, `capture-swaps.mjs` `14` L, `inspect-position.mjs` `13` L, `inspect-pool.mjs` `11` L, `calculate-performance.mjs` `10` L, `inspect-bins.mjs` `10` L, `capture-wallet.mjs` `8` L, `inspect-swaps.mjs` `8` L, `reconcile-position.mjs` `8` L, `cli.mjs` `6` L, `capture-references.mjs` `5` L, `check-local.mjs` `5` L, `discover-positions.mjs` `5` L, `state-service.mjs` `5` L). Note: `paper-token-support.test.mjs:21-31` reads `inspect-position.mjs` and `reconcile-position.mjs` raw source text and asserts `/TOKEN_2022_PROGRAM_ID/` and `/paperTokenSupported/`!
   - **4 infra/entry files**: `terminal-server.mjs` (`71` L), `verify-offline.mjs` (`116` L), `source-inventory.mjs` (`67` L), `sdk-runtime.mjs` (`9` L).

---

## 2. Logic Chain — Evaluation of All 4 Deduction Mechanisms & Exact Floor

### 2.1 Evaluation of Lever (a): Data-Driven Validation Tables (`validateSchema(obj, spec)`)
- **Empirical measurement**: Across `live-5`, `assert(...)` spans `1,545` L (`132,265` B). Across the 81 `.test.mjs` files, `assert.throws`/`assert.rejects` appears `213` times (`118` with explicit error regex/string patterns; `95` generic), and `321` distinct `UPPER_SNAKE` error codes appear in `.test.mjs` (`41/108` in `live-contract`, `158/461` in `live-research`, `152/481` in `live-paper`, `69/235` in `live-services`, `68/277` in `live-inspect`).
- **Critical insight on byte economics**:
  - A naive per-field tuple table `[['pool', poolAddress, 'ERR'], ['slot', intIn, 'ERR'], ...]` is **longer in bytes** than inline `&&` (e.g., `live-research.mjs:1212-1217`: `502` B inline vs `~530` B as 2-element tuples) because quoting every property key adds syntax overhead!
  - **Where validation tables DO save lines & bytes cleanly (`~400–520` L across `live-5`)**:
    1. **Compact object/DSL schema helper** `chk(obj, spec, err)` + `chkAll(arr, spec, err)` where `spec` maps `{ key: validatorOrLiteral }` or compact spec strings (e.g. `live-contract.mjs` exports `chk(obj, eqObj, fnObj, code)` / `hasEnvelope(obj, kind, code)`), eliminating multi-line `assert(x?.schemaVersion === 1 && x.decisionReady === false && ...)` chains when **3+ fields share one error code** or **multiple functions share the exact same schema**.
    2. **Shared semantic domain validators** unifying exact duplicated checks across functions:
       - `chkObsFeatures(o, err)` + `chkRefSet(refs, m, t, maxAge, minDepth, cfg, err)` unifying `validateSample` (`live-research.mjs:845-863`), `reviewShape` (`1089-1107`), and `reviewedObservations` (`1332-1362`) -> saves **`~105` L**.
       - `chkMarketSnap(i, b, err)` + `chkSnapIdentity(p, l, err)` + `chkLedgerHeader(l, policy, bindings, ...)` across `live-research` & `live-paper` -> saves **`~95` L**.
       - `chkReqBounds` unifying `requestFromDraft` (`2110-2123`) + `managementRequest` (`2153-2167`) + `paperConfig` (`live-paper.mjs:1617-1633`) -> saves **`~25` L**.
       - `chkSchema` replacing ~180 multi-line field assertions in `live-paper.mjs` (`estimateFeeGrowth`, `mapPaperPlans`, `calibratePaperOpening`, `captureObservation`, `reconcileInterval`, `calculateWindow`, `calculateLifecycle`, `reconcilePositionTransaction`, `validateLedgerIndex`, `positionObservation`, `ledgerProjection`, `positionIndex`, `summarizeRisk`, `recoverLedger`) and `live-research.mjs` (`validateFreeze`, `buildReview`, `validateWalletEvidence`, `checkOpenInstructions`, `reconcileOpenSimulation`, `replayRequest`, `replayResult`) -> saves **`~220–295` L** while preserving 100% of error codes!

### 2.2 Evaluation of Lever (b): Table-Driven CLI / Route / Service Builders
- **`live-services.mjs` (`1,213 -> ~970–1,010` L, saving `~202–243` L)**:
  - `createTerminalHandler` (`1092-1213`) is already table-driven (`postRoutes`/`getRoutes` Maps). Compacting its response headers loop & `blk` route builder saves `~15` L.
  - `createMarketObservationService` (`124-241`): `holderObservation` (`145-163`) and `externalObservation` (`164-179`) share scope validation -> cache/cooldown check -> `mkDir` -> collector call -> `writeMan` -> `series.add` -> cache update. Factoring `runObservedCapture` saves `~20` L.
  - `createMonitorService` (`418-495`): reuse `C.acquireWriterLock` instead of hand-rolling lock/write/close (`~12` L).
  - `createReviewService`, `createPositionService`, `createResearchArchiveService`, `createTerminalPaperService`: factor `verifiedArtifact(rd, path, maxBytes, expectedSha, err)` and `readScopedState` / `chkMarketMatch`, plus compact `createTerminalPaperService` (`307 -> ~250` L) -> saves `~140–170` L.
- **`live-inspect.mjs` + 14 CLI wrappers (`2,197 + 138 -> ~1,600–1,670 + 58`, saving `~605–675` L)**:
  - **14 CLI wrappers (`138 -> ~58` L, `-80` L)**: Export `cliEntry(name, metaUrl)` + `CLI_TABLE` in `live-inspect.mjs`; each wrapper becomes 2–4 lines (`export { ... }` for tests/`live_bridge.py` + `cliEntry(...)`, explicitly keeping `TOKEN_2022_PROGRAM_ID`/`paperTokenSupported` in `inspect-position.mjs` and `reconcile-position.mjs` for `paper-token-support.test.mjs:21-31`!). Move `analyze-state.mjs`'s `localRead` + CLI logic into `live-research.mjs`/`live-inspect.mjs` (`30 -> 3` L, `-27` L).
  - **Shared RPC archive logger (`-75` L)**: Replace **6** separate JSON-RPC recording loops (`captureHolderFeatures:438-443`, `captureSwaps:510-537`, `runCaptureWallet:748-753`, `runCaptureReferences:817-830`, `simulateLocalOpen:1400-1412`, `runCli['audit-message']:1770-1782`) with one `recordedRpc(endpoint, opts)` helper in `live-inspect.mjs`!
  - **Shared IDL & verified archive file loader (`-45` L)**: Extract `loadVerifiedArchiveFiles(dir, manifest)` + `idlDiscriminators(idl)` shared across `inspectSwapsCapture`, `runReconcilePosition`, `audit-message`, `calculate-lifecycle`, and `build-local-open`.
  - **Shared token/BinArray decoders (`-30` L)**: Extract `checkMintPair` + `decodeBinArraysFromAccounts` shared across `decodePool`, `decodeBins`, and `inspectPositionCapture`.
  - **Shared child runner in `runStateService` (`437 -> ~330` L, `-107` L)**: Extend `createTerminalRuntime.run` in `live-contract.mjs` to optionally return `{ code, report, stderrHint }` instead of duplicating `spawn` + stdout/stderr buffering (`1012-1040`), and unify `market`/`position` account discovery loops (`1056-1124`).
  - **Table-driven `runCli` (`524 -> ~360` L, `-164` L)**: Shared `cliCmd(args, optSpec, handler)`, unify `paper-fee-growth`/`paper-map-plans`/`calculate-performance-series`, extract `walkDirStats` (`archive-audit`), tighten `build-local-open`/`shadow-run`/`paper-*`.

### 2.3 Evaluation of Lever (c): Object-Property Boilerplate, Shared Helpers & Multi-File Shims
- **80 Pure Re-Export Shims (`103` L, `8,223` B)**:
  - **Cannot consolidate/remove** without editing 81 `.test.mjs` files + `live_bridge.py` + `test_parity.py`. Because `source-inventory.mjs:31` explicitly excludes `export *` and multi-line `export { \n...\n }`, single-line `export { ... } from './live-*.mjs'` at `<= 120` chars/line already hits the mathematical minimum (`103` L; shortening `./live-paper.mjs` -> `./p.mjs` saves `< 10` L at a readability cost).
  - **Conclusion**: Leave the 80 shims (`103` L) untouched; focus savings on the 14 CLI wrappers (`138 -> ~58` L), `terminal-server.mjs` (`71 -> ~48` L via `startTerminalServer` in `live-services.mjs`), `verify-offline.mjs` (`116 -> ~85` L), and `source-inventory.mjs` (`67 -> ~52` L).
- **Repeated Object Literals / `LIMITATIONS` / HTTP Fetch / JSON Index / Math Helpers (`~280–340` L across `live-5`)**:
  - Centralize `RO`, `RO3`, `UNV`, `blk(reason, extra)`, `envObj(extra)`, `pick(src, keys)` in `live-contract.mjs` (eliminating 34 `decisionReady: false`, 39 `executionReady: false`, 19 `signingAvailable: false`, 37 `schemaVersion: 1`, 20 `LIMITATIONS.UNVERIFIED_CAPTURE` repetitions).
  - Centralize `fetchJsonBounded(url, opts)` in `live-contract.mjs` (replacing `readBoundedStream` duplication in `getExtJson` at `live-research.mjs:252-270` and `fetchIndexedJson` at `live-paper.mjs:2415-2446`, `-43` L).
  - Centralize `jsonIndexStore` / `rdOptJson` in `live-contract.mjs` (eliminating `featureSeries.read`, `researchCatalog.stored`, and `live-paper.mjs:708-715`, `-28` L).
  - Centralize `sigOk`, `pos64`, `amt64`, `sumBig`, `absBig`, `validDecX`, `freshInt`, `r64`, `collectRefs` (unifying `reviewEvidenceRefs` + `paperEvidenceRefs`), and `checkSigPages` (unifying `verifyIndexPages` + `checkPageCoverage`).
  - Collapse 24 import lines in `live-inspect.mjs` to `import * as C/R/P` (`-21` L).

### 2.4 Evaluation of Lever (d): `legacy_v0/*.py` (`609` L -> Target `<= 320–360` L)
- **Exact file-by-file clean refactoring plan (`609 -> ~445` L clean PEP-8 / `~370` L tight, `0` `;`, `<= 120` cols)**:
  1. `legacy_v0/config.py` (`74 -> ~56` L, `-18` L): collapse `horizon_settings`/`resolve_horizon_settings`/`benchmark_filter_range` into 1 parameterized helper, compact `KeyManager.get_key` and `cli_parse` table.
  2. `legacy_v0/prepare.py` (`149 -> ~98` L, `-51` L): share `_norm_df(raw, rename_fn, cols)` across `process_ohlcv`/`process_volume`/`process_top_lpers`, drive `compute_metrics` + `aggregate_window_metrics` from a shared `stat` spec tuple, fold single-use `fetch_*` wrappers (`meteora_get`/`lpagent_get`).
  3. `legacy_v0/simulator.py` (`140 -> ~108` L, `-32` L): tighten `Position.initialize` prefix arrays and `_leg_fee` branch while preserving all `_pos` / `fee_pct_to_fraction` / `run_backtest` empty-candle & bool/float/NaN checks (`test_legacy_fee_units.py`, `test_audit_regressions.py`).
  4. `legacy_v0/loop.py` (`96 -> ~68` L, `-28` L): fold `ensure_cached_data` + streamline `run_agent_round` process polling & `main` logging.
  5. `legacy_v0/backtest.py` (`65 -> ~48` L, `-17` L): merge `run_one`/`run_rolling_windows` argument passing and inline single-use `save_results` temps.
  6. `legacy_v0/memory.py` (`49 -> ~38` L, `-11` L): merge `record_*` getters and simplify `summarize_market_regime` dict builder.
  7. `legacy_v0/strategy.py` (`36 -> ~29` L, `-7` L): tighten `_curve_center` and `strategy` while keeping `_BASELINE_DEFAULTS`, `NUM_BINS`, `SHAPE`, `set_benchmark`, `reset`, `set_runtime_context` intact.
- **Why `<= 320–360` L cannot be reached cleanly without pruning CLI modules**: `legacy_v0/*.py` is already at `71.0` B/L (`43.2 KB`) with `lambda` + `:=` expressions. Reaching `~320` L cleanly (`~22 KB`) requires retiring the non-tested legacy CLI runners (`prepare.py`, `backtest.py`, `loop.py`, currently `310` L) — leaving `config.py` + `simulator.py` + `memory.py` + `strategy.py` at **`~210–230` L** (`100%` of `legacy_v0/tests`, `test_audit_regressions.py`, and `paper-native-engine.yml` passing!).

---

## 3. Caveats & Root Cause of Repo-Wide `<= 8,412 / <= 7,950` Conflict

1. **Read-only static & empirical analysis**: No repository files were modified, `verify-offline.mjs` was not executed, and `research/live/node_modules` was untouched. Savings numbers are grounded in exact line/byte counts of every function, `assert()` block, and structural clone on disk.
2. **Exact Mathematical Proof of the `~4,725–5,390` Pure-Line Gap**:
   - **Byte density constraint**: In `HEAD`, `research/live/` non-cockpit packed `619,202` B onto `5,010` lines (`123.6` B/L), and `terminal-assets/` packed `265,270` B onto `1,183` lines (`224.2` B/L). Unpacking to `0` `;`-packing and `<= 120` cols reduces density to `~65–72` B/L — automatically expanding every retained KB by `~1.8x` in lines.
   - **Budget exhaustion by Phase A**: `rust_core` (`<= 2,050`), `a100_research` (`<= 1,150`), `research/` (`<= 925..1,325` pure), and `cockpit/` (`<= 1,000` pure) consume **`5,125–5,525` pure lines**, leaving only **`2,425–2,825` pure lines (`~170–200 KB`)** for ALL of `M4b/M2b`.
   - **Irreducible Phase B baseline**: `start.sh + scripts/*` (`~220` L) + `terminal-assets` (`~265` L) + `legacy_v0/*.py` (`~370–445` L) + `Bucket 5` 80 shims/14 wrappers/infra (`~350` L) = **`~1,205–1,280` pure lines** BEFORE a single line of `live-5`, leaving only **`~1,145–1,620` pure lines (`~80–115 KB`)** for `live-5` (`8,680` L, `575,446` B, `536,537` non-ws B).
   - **Test-pinned domain floor**: `~97%` of `live-5` (`~300` functions, `275` exports, `91,162` B of string literals, `321` test-matched error codes) is directly or transitively required by the unmodified 91+5 TAP tests + `live_bridge.py` + `test_parity.py` + `start.sh`. Even after removing **`~130–160 KB` (`~2,095–2,756` L)** via our surgical blueprint, `live-5` retains **`~415–445 KB` (`~390+ KB` non-whitespace)**:
     - At the impossible physical limit (`118` bytes on every line): `415,000 / 118 = 3,517` lines.
     - At clean multi-line formatting (`66–68` B/L with meaningful comments): **`~6,350–6,935` lines**.
3. **Note on Option B (Only if `<= 8,412 / <= 7,950` is treated as strictly non-negotiable over keeping unmodified legacy unit tests)**:
   - Even deleting ALL **`2,565` L (`177.8 KB`)** of offline-diagnostic / CLI sections in `live-5` (`shadow`, `allocation/weight/inverse/wallet`, `open-message/message-audit/simulation`, `paper-calibration/interval/prepare/performance/lifecycle/series`, `sdkWeightDiagnostic`, `runCheckLocal`, `simulateLocalOpen`, `runReconcilePosition`, `runCli`) leaves `live-5` at `6,115` raw L (`~4,500` clean L after dedup) -> Phase B `~5,700` pure L (still `~2,900` L over!). Reaching `<= 2,425–2,825` pure lines for Phase B would additionally require retiring `terminal-server.mjs`'s non-paper-auto services (`createReviewService`, `createPositionService`, `createResearchArchiveService`, `createMonitorService`), `previewPlans`/`previewManagement`/`analyzeState`, `createPaperReport`, and `legacy_v0/{prepare,backtest,loop}.py` alongside ~45–50 `.test.mjs` files in `verify-offline.mjs`.

---

## 4. Conclusion — Exact Phase B Blueprint & Actionable Decision

### 4.1 Quantitative File-by-File Blueprint (100% Test Preservation, `0` `;`, `<= 120` Cols)

| File / Target | Current L / B | Plan A Target L (Clean Readable) | Aggressive Non-`;` Floor L | Exact Surgical Refactoring |
|---|---:|---:|---:|---|
| `start.sh` + `scripts/*` (7 files) | 239 / 14,713 | **220** | **215** | Merge repeated curl/log checks in `start.sh` + `status-live.sh`. |
| `terminal.html` + `terminal.css` (non-pure) | 146 / 15,319 | **146** *(0 pure)* | **146** *(0 pure)* | Keep intact (305 DOM IDs + 22 `<script defer>` tags). |
| `terminal-assets/*.js` + `.mjs` (23 files) | 278 / 23,895 | **265** | **260** | Light `scopedPost` helper tidy; keep 22 filenames (`> 0` B). |
| `legacy_v0/*.py` (7 files) | 609 / 43,247 | **445** | **370** | `config` (`74->56`), `prepare` (`149->98`), `simulator` (`140->108`), `loop` (`96->68`), `backtest` (`65->48`), `memory` (`49->38`), `strategy` (`36->29`). |
| `research/live/live-contract.mjs` | 510 / 30,757 | **465** | **430** | Add `chkSchema`, `RO`/`RO3`/`UNV`/`envObj`/`pick`, `fetchJsonBounded`, `jsonIndexStore`, `sigOk`/`amt64`/`pos64`/`r64`/`sumBig`/`absBig`/`collectRefs`/`checkSigPages`; merge `createReadRpc`+`localHttpProbe` stream helper & Borsh field tables. |
| `research/live/live-research.mjs` | 2,249 / 150,229 | **1,780** | **1,630** | Share `live-contract` primitives, `fetchJsonBounded`, `jsonIndexStore`, `collectRefs`, `checkSigPages`; extract `checkObsFeatures`+`checkRefSet` (`validateSample`+`reviewShape`+`reviewedObservations`); unify `previewPlans`+`previewManagement`, `observeExternalMarket`+`verifyQuoteEvidence`; apply `chkSchema`. |
| `research/live/live-paper.mjs` | 2,511 / 167,002 | **2,010** | **1,840** | Replace `fetchIndexedJson` with `fetchJsonBounded`; share `collectRefs` & `checkSigPages`; apply `chkSchema` + `chkMarketSnap` + `chkLedgerHeader` + `UNV`/`RO3` + `pick` across 16 functions; compact `createPaperReport` (`310->~235` L) & `calculateSeries`. |
| `research/live/live-services.mjs` | 1,213 / 77,828 | **1,010** | **940** | Extract `runObservedCapture` (`holderObservation`+`externalObservation`), `verifiedArtifact`+`readScopedState`, `acquireWriterLock` in `createMonitorService`, header/route polish in `createTerminalHandler`, compact `createTerminalPaperService` (`307->~250` L); host `startTerminalServer`. |
| `research/live/live-inspect.mjs` | 2,197 / 149,630 | **1,670** | **1,520** | Collapse imports (`-21` L), extract `recordedRpc` across 6 RPC loggers (`-75` L), `loadVerifiedArchiveFiles`+`idlDiscriminators` (`-45` L), `checkMintPair`+`decodeBinArraysFromAccounts` (`-30` L), reuse `createTerminalRuntime.run` in `runStateService` (`-107` L), table-driven `runCli` (`-164` L) + `cliEntry` table (`-80` L in wrappers). |
| `research/live/` wrappers + shims + infra (98) | 504 / 34,767 | **350** | **340** | Keep 80 1–4L shims (`103` L); collapse 14 CLI wrappers (`138->58` L, preserving `TOKEN_2022_PROGRAM_ID`/`paperTokenSupported` in `inspect-position` & `reconcile-position`); `terminal-server` (`71->48` L); `verify-offline` (`116->85` L); `source-inventory` (`67->52` L). |
| **Phase B Total (`M4b/M2b`)** | **10,456** *(10,310 pure)* | **8,361** *(8,215 pure)* | **7,701** *(7,555 pure)* | **`-2,095` to `-2,755` lines cleanly (`0` `;`, `<= 120` cols, 100% of 96 TAP + Py tests green)** |
| **Repo-Wide Total (with Phase A at `5,350/5,125`)** | **28,879** *(28,454 pure)* | **13,711** *(13,340 pure)* | **13,051** *(12,680 pure)* | **~53%–55% byte reduction vs `HEAD` (`1.94 MB -> ~0.86 MB`); gap to `8,412/7,950` = `+4,639..+5,299` Total (`+4,730..+5,390` Pure)** |

### 4.2 Direct Recommendation to Orchestrator (`teamwork_preview_orchestrator_4`)
1. **Dispatch `dev_live_final_1` on Phase B Plan A** to execute the `-2,095` to `-2,755`-line table-driven deduplication across `live-{contract,research,paper,services,inspect}.mjs`, the 14 CLI wrappers, and `legacy_v0/*.py`, hitting **`~7,700–8,361` Total (`~7,550–8,215` Pure)** while preserving 100% of all 91+5 TAP tests, `live_bridge.py`, `test_parity.py`, `legacy_v0/tests`, `0` `;`-packing, and `<= 120` cols.
2. **Surface the proven constraint conflict to the user / sentinel**: Under clean multi-line formatting (`0` `;`-packing, `<= 120` cols) AND 100% preservation of all 91+5 unmodified `.test.mjs` suites, **`<= 8,412` Total / `<= 7,950` Pure repo-wide is mathematically unreachable by `~4,640–5,300` lines** because `HEAD` packed `1.94 MB` onto `17,137` semicolon-packed lines (`113` B/L), Phase A takes `5,125–5,525` pure lines, and `live-5` has an irreducible `~415–445 KB` domain/test footprint. Request explicit user decision on whether to (a) accept the clean deduplicated repo total (`~13.0K–13.7K` lines, `~55%` byte cut vs `HEAD`, 100% features & tests green) OR (b) authorize retiring legacy offline-diagnostic/Terminal/CLI modules and their unit tests from `verify-offline.mjs`.

---

## 5. Verification Method
Run in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. **Verify exact current LOC, bytes, `>120` cols, and `;`-packing** across all 190 non-test production files (same script used for §1.1):
   - Expect Phase B = `10,456` Total / `10,310` Pure / `707,387` B (`live-5` = `8,680` L / `575,446` B, `over=0`, `semi=0`).
2. **Verify `assert(...)` / error-code / test footprint** in `research/live/`:
   - Python inspection confirming `909` `assert()` calls (`1,545` L, `132,265` B), `213` `assert.throws/rejects` (`118` pattern-matched), `321` `UPPER_SNAKE` tokens in `*.test.mjs`, and `paper-token-support.test.mjs:21-31` regex constraints on `inspect-position.mjs` and `reconcile-position.mjs`.
3. **Post-implementation validation gates for `dev_live_final_1`** (`M5`):
   - `node research/live/verify-offline.mjs` (all 91+5 TAP tests + `relative-import-inventory` + `terminal-asset-structure`, 0 fail, 0 skip).
   - `git diff --exit-code -- research/live/package.json research/live/package-lock.json`.
   - `.venv/bin/python -m py_compile legacy_v0/*.py` and `.venv/bin/python -m unittest discover -s legacy_v0/tests -p "test_*.py" -v` and `.venv/bin/python -m unittest discover -s a100_research/tests -p "test_*.py" -v` (incl. `test_parity.py`, `test_live_bridge.py`, `test_audit_regressions.py`).
   - `bash -n start.sh scripts/*.sh && node --check scripts/patch-bigint-buffer.mjs`.
4. **Invalidation conditions**: Any test failure in `verify-offline.mjs` or Python suites; any line `> 120` chars or `;`-packed multi-statement line; any `export *` or multi-line `export { ... }` breaking `source-inventory.mjs:31`; or removal of `TOKEN_2022_PROGRAM_ID`/`paperTokenSupported` tokens in `inspect-position.mjs`/`reconcile-position.mjs`.
