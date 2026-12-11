# JS Research Engine (`research/`) Survey & Route 1 Design Handoff

**Summary**: The working tree contains an unfinished pure-JS typed-array rewrite that expanded the 13 engine files from **885** (`HEAD`) to **2,240** lines and broke `research/test.mjs:40` (`fp.regimeCache.get is not a function` at `research/engine/evaluation.mjs:89`). Under Route 1, moving `decide`/`evaluateBatch` hot paths into the Rust `.node` addon (loaded in Node via `process.getBuiltinModule` + `process.dlopen` with zero `package.json` changes and browser safety preserved) allows stripping the ~1,355 lines of typed-array scratch-pool bloat back down to a clean **~900–1,200 line** pure-JS fallback while fixing `applyAction` atomicity, the broken `cvarN` 5-element sorting network (`numeric.mjs:89-97`), `executePending` cooldown/empty-deployment bugs, and `ADD` share-cap drift.

---

## 1. Observation

### 1.1 Uncommitted Working Tree Status & `git diff` (`research/`, excluding `cockpit/`)
`git status --short` shows 27 modified tracked files (16 in `research/` non-cockpit) plus untracked `.agents/` and `a100_research/_kernel.c`:
- Modified in `research/` (non-cockpit): `research/app.mjs`, `research/cli.mjs`, `research/integer.mjs`, `research/position-input.mjs`, `research/serve.mjs`, and all 11 files under `research/engine/*.mjs` (`2,456 insertions(+), 911 deletions(-)` total).
- Key uncommitted discrepancies observed:
  1. **`research/engine/forecast.mjs:51,53,130,135,139` vs `research/engine/evaluation.mjs:89,96`**:
     - `forecast.mjs:51`: `const _regScratch = { len: 0, keys: new Int32Array(8), vals: new Array(8), extra: null };`
     - `forecast.mjs:135`: `const regCache = { len: 0, keys: new Int32Array(8), vals: new Array(8), extra: null };`
     - `evaluation.mjs:89`: `let cached = fp.regimeCache.get(stId);`
     - `evaluation.mjs:96`: `fp.regimeCache.set(stId, cached);`
     - Running `node research/test.mjs` crashes at line 40 (`Engine.analyzeRequest(...)`) with:
       `TypeError: fp.regimeCache.get is not a function at getStepRegimeFast (research/engine/evaluation.mjs:89:31)`
  2. **`research/engine/evaluation.mjs`**: Expanded from `129` lines (`HEAD`) to `818` lines (`WT`), adding typed-array scratch pools (`_fOff`, `_bh*`, `_ah*`, `_s1*`, `_tmpF64`, `_tmpAlId`) and `evaluateBatchFast()`.
  3. **`research/engine/forecast.mjs`**: Expanded from `51` lines (`HEAD`) to `144` lines (`WT`), adding `_f*` typed-array buffers and `_pkScratch`/`_fpPool`/`_scPool`.
  4. **`research/position-input.mjs:15`**: Added relative tolerance `Math.abs(config.anchorPrice - anchorPrice) > 1e-12 * anchorPrice` (prevents ULP mismatch).
  5. **`research/serve.mjs:1-53`**: Expanded from `7` to `52` lines adding `PORT` validation, `405` Method Not Allowed, `X-Frame-Options: DENY`, `headersTimeout`/`requestTimeout`.

### 1.2 Exact File & LOC Map (`HEAD` vs Working Tree)
Line count definition: `Total` = newline-delimited lines; `Pure` = non-empty lines excluding `//`, `/* ... */` comments (for `.mjs/.js/.c/.rs/.css`) and `#` comments (for `.py/.sh`).

**Repo-wide Production Baseline (`.mjs/.js/.py/.sh/.c/.rs/.css/.html`, excluding `data/`, `node_modules/`, `*.test.mjs`, `research/test.mjs`, `tests/`)**:
- `HEAD`: **17,137** total lines (`16,876` pure across all 8 exts; `15,698` pure across `.mjs/.js/.py/.sh/.c/.rs`). By dir: `research` = `11,470`, `a100_research` = `3,128`, `scripts` = `1,221`, `legacy_v0` = `804`, `docs` = `362`, `start.sh` = `152`.
- Working Tree (`WT`): **20,194** total lines (`19,679` pure across 8 exts; `18,710` pure across 6 code exts).

**`research/` Group Summary (`HEAD` -> `WT`, `(Total, Pure)`)**:
| Group | Files | `HEAD` (Total, Pure) | `WT` (Total, Pure) |
|---|---:|---:|---:|
| `research_engine_13` (`engine.mjs`, `engine-source-paths.mjs`, `engine/*.mjs`) | 13 | (885, 885) | (2,240, 2,144) |
| `research_root_prod` (`app.mjs`, `cli.mjs`, `serve.mjs`, `integer.mjs`, `position-input.mjs`, `capture-accounts.mjs`, `engine-parity-runtime.mjs`, `index.html`) | 8 | (248, 248) | (438, 431) |
| `research_root_tests` (`research/test.mjs`, `research/*.test.mjs`) | 15 | (353, 343) | (353, 343) |
| `research_live_non_cockpit_prod` | 136 | (6,193, 6,162) | (6,193, 6,162) |
| `research_live_non_cockpit_tests` | 81 | (1,837, 1,700) | (1,837, 1,700) |
| `research_live_cockpit_prod` | 9 | (4,144, 4,090) | (3,362, 3,296) |
| `research_live_cockpit_tests` | 1 | (2,997, 2,722) | (2,997, 2,722) |

**Per-File Breakdown for `research/` Non-Live Production Files (`HEAD` -> `WT`)**:
| File | `HEAD` Lines | `WT` Lines | `HEAD` Bytes | `WT` Bytes |
|---|---:|---:|---:|---:|
| `research/engine.mjs` | 16 | 16 | 1,381 | 1,381 |
| `research/engine-source-paths.mjs` | 1 | 1 | 445 | 445 |
| `research/engine/numeric.mjs` | 44 | 147 | 4,800 | 9,380 |
| `research/engine/accounting.mjs` | 86 | 113 | 8,026 | 9,068 |
| `research/engine/market.mjs` | 96 | 154 | 9,687 | 10,676 |
| `research/engine/risk.mjs` | 42 | 79 | 4,877 | 5,795 |
| `research/engine/liquidity.mjs` | 118 | 239 | 10,961 | 14,258 |
| `research/engine/events.mjs` | 71 | 148 | 7,167 | 8,415 |
| `research/engine/forecast.mjs` | 51 | 144 | 5,922 | 14,821 |
| `research/engine/evaluation.mjs` | 129 | 818 | 15,840 | 81,147 |
| `research/engine/decision.mjs` | 61 | 118 | 7,039 | 10,763 |
| `research/engine/session.mjs` | 98 | 167 | 8,592 | 9,597 |
| `research/engine/experiments.mjs` | 72 | 96 | 8,486 | 9,309 |
| `research/app.mjs` | 44 | 124 | — | 13,578 |
| `research/cli.mjs` | 37 | 70 | — | 5,109 |
| `research/serve.mjs` | 7 | 52 | — | 2,097 |
| `research/integer.mjs` | 47 | 77 | — | 6,440 |
| `research/position-input.mjs` | 21 | 23 | — | 2,604 |
| `research/capture-accounts.mjs` | 43 | 43 | — | 5,045 |
| `research/engine-parity-runtime.mjs` | 22 | 22 | — | 2,147 |
| `research/index.html` | 27 | 27 | — | 8,521 |

### 1.3 Cross-Imports Between `research/` and `research/live/`
Static import scan across all `.mjs` files in `research/` (excluding `node_modules`) found:
- **Into `research/engine.mjs`**: `research/app.mjs`, `research/cli.mjs`, `research/live/analyze-state.mjs`, `research/live/paper-adaptive-core.mjs`, `research/live/paper-core.mjs`, `research/live/preview-management.mjs`, `research/live/preview-plans.mjs`, `research/live/review-observations.mjs`, `research/live/shadow-policy.mjs`, `research/live/shadow-run.mjs`, `research/live/cockpit/auto-hunter.mjs`, `research/live/cockpit/simulator-core.mjs`, plus test files (`test.mjs`, `engine-*.test.mjs`, `position-input.test.mjs`, `paper-*.test.mjs`, `preview-*.test.mjs`, `shadow.test.mjs`, `cockpit.test.mjs`).
- **Into `research/engine/*.mjs` directly (bypassing `engine.mjs` facade!)**:
  - `research/live/paper-adaptive-core.mjs:2`: `import {strategyTuning} from '../engine/numeric.mjs';`
  - `research/live/paper-share-core.mjs:2`: `import {weights} from '../engine/liquidity.mjs';`
  - `research/live/terminal-core.mjs:1`: `import {config as engineConfig} from '../engine/numeric.mjs';`
  - `research/live/terminal-paper-service.mjs:9`: `import {strategyTuning} from '../engine/numeric.mjs';`
- **Into `research/engine-source-paths.mjs`**: `research/serve.mjs`, `research/live/shadow-run.mjs`, `research/engine-parity.test.mjs`.
- **Into `research/integer.mjs`**: `research/cli.mjs`, `research/position-input.mjs`, `research/live/analyze-state.mjs`, `research/live/inspect-position.mjs`, `research/live/paper-fee-core.mjs`, `research/live/paper-share-core.mjs`, `research/live/paper-snapshot-run-core.mjs`, `research/live/cockpit/onchain-fetcher.mjs`, `research/live/cockpit/simulator-core.mjs`, plus tests.
- **Browser Entrypoint (`research/serve.mjs` + `research/index.html`)**: `research/serve.mjs:5-16` serves `index.html`, `app.mjs`, `engine.mjs`, `integer.mjs`, `position-input.mjs`, and all 13 `engineSourcePaths` directly to browsers with CSP `default-src 'self'`. Any top-level `import ... from 'node:*'` inside `research/engine/*.mjs` or `research/engine.mjs` would break browser loading.

### 1.4 Hard Contracts Verified in `research/`
1. **`research/engine-source-paths.mjs:1`**: Frozen array of **13 exact paths**:
   `["research/engine.mjs", "research/engine-source-paths.mjs", "research/engine/numeric.mjs", "research/engine/accounting.mjs", "research/engine/market.mjs", "research/engine/risk.mjs", "research/engine/liquidity.mjs", "research/engine/events.mjs", "research/engine/forecast.mjs", "research/engine/evaluation.mjs", "research/engine/decision.mjs", "research/engine/session.mjs", "research/engine/experiments.mjs"]`
   - `research/engine-parity.test.mjs:25` enforces that `readdir('research/engine/')` (all `.mjs` files) matches `engineSourcePaths.filter(x => x.startsWith('research/engine/'))` 1-to-1! **No extra `.mjs` file may be added inside `research/engine/`**.
2. **`createResearchEngine()` (`research/engine.mjs:12-14`)**: **41 ordered export keys** (verified by `assert.deepEqual(Object.keys(a), [...])` in `research/engine-parity.test.mjs:25`):
   `["DEFAULTS", "config", "requestConfig", "candidatePlans", "selectByUtility", "compareWithHold", "price", "binId", "cvar", "newState", "balances", "nav", "hodl", "reportAt", "reference", "classify", "marketAdmission", "referenceUncertainty", "risk", "exitExposure", "bidCap", "weights", "planBins", "applyAction", "swap", "event", "submit", "executePending", "forecast", "evaluate", "decide", "liquidation", "run", "compare", "demo", "opportunities", "createSession", "analyzeRequest", "evaluateSamples", "scenarioSuite", "optimizeSamples"]`
   - Each call to `createResearchEngine()` must return a fresh object (`assert.notEqual(a, b)`).
3. **`Object.isFrozen(Engine.DEFAULTS) === true`**: Enforced at `research/engine/numeric.mjs:5` and `research/engine-parity.test.mjs:25`.
4. **`research/live/source-inventory.mjs:15-22`**:
   - Walks all `.mjs`, `package.json`, `package-lock.json` under `research/` (skipping `node_modules` and dotfiles).
   - `auditRelativeImports` matches single-line static relative `.mjs` imports/exports via:
     `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm`
   - Enforces zero missing targets and an **acyclic** module graph (`missing.length === 0 && cycles.length === 0`). Currently `modules: 235, entries: 140, missing: [], cycles: []`.
5. **`research/live/verify-offline.mjs:10`**: Requires **91** `.test.mjs` files + `research/test.mjs` + `terminal-assets.mjs` (22 `terminalScriptNames` & 305 DOM IDs in `terminal.html`). Of the 91 `.test.mjs` files, **89 have zero `node_modules` dependencies**; only `terminal-service-boundaries.test.mjs` and `terminal-http.test.mjs` import `node_modules` packages (`@solana/web3.js`, `@solana/spl-token`, `@coral-xyz/anchor`).
6. **`.github/workflows/paper-native-engine.yml`**: Executes **40 unique test files** across 2 jobs:
   - `native-engine` (15 files, lines 56-71): `research/test.mjs`, `research/engine-{exit,guard,liquidity,parity,path-risk,rebalance,volume}.test.mjs`, and 7 `research/live/*.test.mjs` (`engine-input`, `preview-management`, `paper-adaptive-core`, `paper-snapshot-run-core`, `paper-core`, `paper-event-core`, `paper-interval-core`).
   - `native-paper-service` (25 files, lines 94-119): `diagnostic-log`, `terminal-paper-service`, `local-http-probe`, `paper-snapshot`, `paper-auto-core`, `paper-router-http`, `terminal-router`, `paper-pool-manager`, `terminal-ui`, `research-input-status`, `paper-reference-fallback`, `paper-usdc-quote`, `market-api`, `reference-math`, `state-core`, `source-inventory`, `paper-history-store`, `paper-report-core`, `paper-history-core`, `paper-history-fs`, `research-snapshot`, `research-replay`, `review-core`, `wallet-evidence-core`, `research-catalog`.
   - Note: `7 + 25 = 32` `research/live/*.test.mjs` files + `8` `research/` files = `40` total CI test files. Transitive import scan confirmed **0 of all 40 CI test files** depend on `research/live/node_modules`.
7. **`research/live/package.json` & `package-lock.json`**: Must NOT be modified.

### 1.5 Baseline Test Run Results (Read-Only, Working Tree)
- `node --test research/engine-parity.test.mjs`: **PASS** (13/13)
- `node --test` on all 14 `research/*.test.mjs` (`engine-*.test.mjs`, `integer.test.mjs`, `position-input.test.mjs`, `capture-accounts.test.mjs`): **PASS** (44/44)
- `node --test` on all 32 `research/live/*.test.mjs` in `paper-native-engine.yml`: **PASS** (139/139)
- `node --test` on remaining 51 tests in `verify-offline.mjs`: **PASS** (138/138) -> **All 91 `.test.mjs` suites pass**.
- `sourceInventory` + `auditRelativeImports` + `verifyTerminalMarkup`: **PASS** (`modules: 235, entries: 140, missing: [], cycles: [], ids: 305, scripts: 22`).
- `node research/test.mjs`: **FAIL** at line 40 (`Engine.analyzeRequest`): `TypeError: fp.regimeCache.get is not a function` at `research/engine/evaluation.mjs:89:31`.
- `node research/engine-parity-runtime.mjs`: **FAIL** (`fatal: path 'research/engine.mjs' exists on disk, but not in '5dc94379869fe3dbb28bbaa88222f2f68ed5d479'` — repo history has 3 commits ending at `ada5a54`; this script is not in `verify-offline.mjs` or CI).

### 1.6 Complete JS Engine Bug & Edge-Case Inventory
| ID | File:Line | Severity | Verified Observation / Bug |
|---|---|---|---|
| **JS-1** | `research/engine/forecast.mjs:51,130,135` vs `research/engine/evaluation.mjs:89,96` | **P0** | `forecast.mjs` replaced `Map` with `{ len, keys: Int32Array(8), vals: Array(8), extra: null }`, while `evaluation.mjs:89,96` still calls `fp.regimeCache.get(stId)` / `.set(...)`, crashing `Engine.analyzeRequest` & `research/test.mjs:40`. Also `_regScratch` and `_fpPool` are shared module-level mutable scratch globals unsafe under nested/re-entrant `forecast(..., true)` calls. |
| **JS-2** | `research/engine/liquidity.mjs:190-237` (`applyAction`) | **P0** | **Non-atomic mutation before validation**: `pay(s, c.operationCostSol)` mutates `s.wallet.y` and `s.cost` at line 207 **before** validating `action.quantity` (211), `action.fraction` (215), supported action type (221), `OPEN` flat check (222), `action.acquireSol` (228), `action.spec` existence/width/fractions/active/alpha (229-232), and `spec.shape`/`skewBid`/`skewAsk` (inside `deploy` -> `weights` at 65-68). Worse, for `REPOSITION`, lines 223-225 call `release(s); claim(s); s.rebalances++; s.rebalanceTurnover += tv;` and line 228 calls `spot(...)` **before** validating `action.spec` (229-232), destroying the position and spending SOL before throwing! |
| **JS-3** | `research/engine/liquidity.mjs:190-191`, `accounting.mjs:85-90`, `events.mjs:11,48,77,139`, `session.mjs:103`, `integer.mjs:37,51` | **P1** | **Missing null/object/integer guards**: Passing `null`/`undefined`/primitive for `action` (`applyAction`, `submit`, `session.action`), `request` or `positionBins[i]` (`newState`), `e` or `e.bins[i]` (`event`, `swap`), `b`/`parameters` (`quoteMMExactIn`) throws raw `TypeError` instead of explicit domain assertions; `newState` (`accounting.mjs:90`) also accepts `{id, x:0, y:0}` creating an `"OPEN"` state with 0-liquidity bins. |
| **JS-4** | `research/engine/numeric.mjs:73-105` (`cvarN` 5-element network) | **P0** | **Broken 5-element sorting network**: Lines 89-97 perform 9 comparators `(a,b),(d,e),(c,e),(c,d),(a,d),(b,d),(a,c),(b,c),(d,e)`. On input `[1,2,5,3,4]` it produces `(5,4,2,3,1)` (`c=2 < d=3`), verified by `node -e`: `cvar([1,2,5,3,4], 0.5)` returns **`4`** instead of **`4.2`**! |
| **JS-5** | `research/engine/events.mjs:117-130` (`executePending`) | **P1** | (a) Line 130 sets `s.lastActionTime = t` unconditionally for ALL executed pending actions including `HOLD`, `NO_LP`, `CLAIM`, `FUND`, `WITHDRAW` — falsely triggering `REPOSITION_COOLDOWN` after a claim or fund! (b) Lines 117-126 do not assert `trial.bins.length > 0` for `OPEN`/`ADD`/`REPOSITION`, unlike `evaluate()` (`evaluation.mjs:728` `EMPTY_DEPLOYMENT`). |
| **JS-6** | `research/engine/liquidity.mjs:179-185` (`deploy` for `ADD`) & `evaluation.mjs:130` | **P1** | `deploy()` calls `capBinsToPoolLiquidity(bins, ...)` only on newly added `bins` without subtracting existing `old.liquidity` in `s.bins`, allowing `ADD` to exceed `c.maxBinShare` and fail subsequent swaps with `FROZEN_PATH_SHARE_LIMIT`. Also `evaluation.mjs:130` (`capPoolSlice`) skips `snapActiveBinInteger` when scaling `mid` bin unlike `liquidity.mjs:112`. |
| **JS-7** | `research/engine/liquidity.mjs:9-18` (`scaledFloatFloor`) & `numeric.mjs:67` (`binId`) | **P1** | `scaledFloatFloor(v, decimals)` indexes `POW10_BIG[decimals]` without checking `Number.isInteger(decimals) && decimals >= 0 && decimals <= 18` (`TypeError` if out of range). `binId(c, p)` does `Math.round(Math.log(p / c.anchorPrice) / logStep)` without checking `Number.isSafeInteger` — extreme `p / c.anchorPrice` underflow/overflow returns `±Infinity` (failing `price()` later). |
| **JS-8** | `research/engine/decision.mjs:72,81,83,107-108` | **P1** | (a) Line 72 mutates `s.lastRegime = g.regime` before `evalCfg` `classify` (83) and before `evaluate` succeeds. (b) Line 81 computes `effCooldown = Math.max(c.cooldownSeconds, 300)` for low-binStep paper mode, but `evaluateBatchFast` (`evaluation.mjs:528`) still uses `c.cooldownSeconds`, wasting work and bypassing `selectByUtility` margin when `best` is a `REPOSITION` filtered out at line 108. (c) Line 108 accesses `best.action.type` without guarding `if (!best)`. |
| **JS-9** | `research/engine/market.mjs:90` (`classify`) & `risk.mjs:59-64` (`bidCap`) | **P2** | `classify` computes `Math.log(h1.ref.price / h0.ref.price)` without guarding `> 0` on direct synthetic `history` inputs (risks `NaN`). `bidCap` does not assert `Number.isFinite(p) && p > 0`, and ignores `exitExposure` when `s.market` is `null` or `!ref.valid`. |
| **JS-10** | `research/engine/evaluation.mjs:398-402` (`runCombinedSep`) & `319` | **P1** | `runCombinedSep` sums `_bhStepMin + _ahStepMin` assuming worst intra-step bid and ask drawdowns occur at the exact same swap index (can differ from `evaluate()`), and delayed `evaluateBatchFast` (`319`) skips pre-execution `risk()` violation checks on `t1` prior to `executePending`. |
| **JS-11** | `research/engine/liquidity.mjs:42,202` & `accounting.mjs:34-64` | **P2** | `WITHDRAW` checks `x <= Math.min(s.wallet.x, s.baseline.x) + EPS` then subtracts `x` without clamping at `0`, allowing `wallet`/`baseline` to go down to `-EPS`; `pay()` clamps `wallet.y` to `0` while adding full `cost`, introducing up to `EPS` residual. `JSON.parse(JSON.stringify(s))` in `preview-management.mjs:2` strips non-enumerable `_evictedFills`/`_bleedBuckets` in streaming sessions. |

---

## 2. Logic Chain
1. **Why the working tree is broken and oversized**: Between `HEAD` (885 lines in the 13 engine files) and the working tree (`2,240` lines), a pure-JS optimization added 689 lines of typed-array scratch pools in `evaluation.mjs` and 93 lines in `forecast.mjs`, leaving `regimeCache` half-migrated (`forecast.mjs` -> `evaluation.mjs:89`), which breaks `research/test.mjs:40`.
2. **Why Route 1 eliminates the JS fast-path bloat cleanly**:
   - The 40 CI tests in `paper-native-engine.yml` (`8` in `research/` + `32` in `research/live/`) and 89/91 tests in `verify-offline.mjs` have **zero `node_modules` dependencies**, and `research/serve.mjs` serves the 13 `engineSourcePaths` to browsers.
   - Moving the heavy `Engine.decide` / `evaluateBatch` / `forecast` / `classify` / `applyAction` / `event` compute into `rust_core` (`.node` loaded via `process.getBuiltinModule` + `process.dlopen`) makes the 700+ lines of JS typed-array scratch pools (`evaluateBatchFast`, `_pkScratch`, `_fpPool`, `_regScratch`, `_bh*`, `_ah*`, etc.) completely obsolete.
   - Removing those JS scratch pools restores `research/engine/` to a clean, bug-fixed **~900–1,200 line** pure-JS reference implementation (like `HEAD` at 885 lines, formatted cleanly with bugs JS-1..JS-11 fixed), while `.node` delivers `>= 100x` speedup on `Engine.decide` (`<= 0.27 ms/op` short, `<= 1.15 ms/op` with 1,500 fills).
3. **Why O(1) fill summary solves the 1,500-fill benchmark**: `Engine.decide` with 1,500 fills spent 115 ms/op in `HEAD` mainly cloning `s.fills` across ~295 scenario clones. `syncFast(s)` already maintains cumulative `qSum/qpSum/bidCnt/...` in O(1) incremental work. Passing only the scalar state, active `bins` (~0-30), `history` tail, relevant `poolBins`, and the 7 `syncFast` markout scalars over a preallocated `Float64Array`/`Int32Array` buffer to Rust N-API eliminates per-fill N-API overhead completely.

---

## 3. Caveats
- **Read-only boundary**: `research/live/node_modules` was NOT renamed/moved on disk; non-dependency was proven via static transitive import graph analysis of all 40 CI test files and all 91 `verify-offline.mjs` tests.
- **`research/live/cockpit/*`, `a100_research/*`, `legacy_v0/*`**: Not deep-dived here (assigned to sibling explorers).
- **LOC budget scope**: Shrinking `research_engine_13` from `2,240` -> `~900–1,050` lines saves `~1,200–1,340` lines vs `WT` (and matches `HEAD` ~885 lines); reaching the repo-wide `<= 8,412` line target (down from `17,137` at `HEAD`) also depends on slimming `research/live/` (`6,193` non-cockpit + `4,144` cockpit at `HEAD`), `a100_research/` (`3,128`), and `scripts/` (`1,221`).
- **`research/engine-parity-runtime.mjs`**: Hardcodes commit `5dc94379869fe3dbb28bbaa88222f2f68ed5d479`, which is absent in this shallow git history (`git log` has 3 commits).

---

## 4. Conclusion & Route 1 Implementation Blueprint

### 4.1 N-API `.node` Integration Contract (Zero `package.json` Changes, Browser-Safe, Contract-Compliant)
1. **Loader placement**: Place a ~15-line `loadNative()` inside `research/engine/decision.mjs` (or `research/engine/numeric.mjs`) — **do NOT create any new `.mjs` file inside `research/engine/`** (preserves the 13 paths in `research/engine-source-paths.mjs` and `research/engine-parity.test.mjs:25`), and **do NOT use top-level `import ... from 'node:*'`** (preserves browser compatibility via `research/serve.mjs` + `research/index.html`).
2. **Safe runtime detection**:
   - Guard with `typeof process !== "undefined" && typeof process.dlopen === "function" && typeof process.getBuiltinModule === "function"`.
   - Use `process.getBuiltinModule("node:fs")`, `process.getBuiltinModule("node:path")`, `process.getBuiltinModule("node:url")` to locate `rust_core/dlmm_core.node` (or `rust_core/target/release/libdlmm_core.node`) relative to `import.meta.url`, and load via `const mod = { exports: {} }; process.dlopen(mod, nodePath);`.
   - If `.node` is missing or fails to load (e.g., pure-JS CI, browser, `node_modules` hidden), silently set `_native = null` and use the pure-JS fallback.
   - Also allow optional `process.env.DLMM_DISABLE_NATIVE === "1"` so parity tests can compare Rust N-API vs pure-JS fallback in the same test run!
3. **N-API ABI & Zero-Copy Hot Path**:
   - Export `#[no_mangle] pub extern "C" fn napi_register_module_v1(env, exports) -> exports` from `rust_core` (`cdylib`), zero `npm` packages.
   - For `Engine.decide(s, c, mode)` (`decideNative`): pass flat typed arrays (`Float64Array` / `Int32Array` read via `napi_get_typedarray_info`) for config, scalar state, `bins`, `history` tail, `poolBins` window, and `syncFast(s)` markout scalars; return compact candidate table (`Float64Array` + `Int32Array` + action indices) so JS builds lightweight `FastCandidate` views (materializing `selected` only) — achieving `< 0.2 ms/op` regardless of `s.fills.length` (0 or 1,500).
   - Keep `createResearchEngine()` returning the exact 41 ordered keys and `Object.isFrozen(Engine.DEFAULTS) === true`.

### 4.2 Pure-JS Fallback Slimming Plan (`2,240` -> `~900–1,050` lines across 13 engine files)
| File | `WT` Lines | Target Lines | Action |
|---|---:|---:|---|
| `research/engine.mjs` | 16 | 16 | Keep exact 41-key `createResearchEngine()` facade. |
| `research/engine-source-paths.mjs` | 1 | 1 | Keep exact 13 paths. |
| `research/engine/numeric.mjs` | 147 | ~85 | Delete buggy 5-element sorting network (JS-4), simplify `cvarN` to clean loop, merge `powLuts`/`fullLuts`, add `binId` finite-integer check (JS-7) & `config` object check. |
| `research/engine/accounting.mjs` | 113 | ~90 | Fix `newState` null/empty-bin guards (JS-3); keep `syncFast`/`cloneForSim` clean. |
| `research/engine/market.mjs` | 154 | ~125 | Guard `h0.ref.price > 0` in `classify` (JS-9); keep readable multiline format. |
| `research/engine/risk.mjs` | 79 | ~65 | Guard `p > 0` in `bidCap` (JS-9); keep `risk`/`exitExposure`/`liquidation`. |
| `research/engine/liquidity.mjs` | 239 | ~160 | Fix `applyAction` atomic validation before `pay`/`release`/`claim`/`spot` (JS-2, JS-3), fix `ADD` bin-cap accounting with existing `s.bins` (JS-6), guard `scaledFloatFloor` `decimals` (JS-7), clamp `WITHDRAW`/`pay` (JS-11). |
| `research/engine/events.mjs` | 148 | ~120 | Guard null events/bins (JS-3), fix `executePending` `lastActionTime` & `EMPTY_DEPLOYMENT` (JS-5). |
| `research/engine/forecast.mjs` | 144 | ~60 | Strip `_f*`/`_pkScratch`/`_regScratch`/`_fpPool`/`_scPool` globals; restore clean `forecast(s, c)` (JS-1). |
| `research/engine/evaluation.mjs` | 818 | ~115 | Delete 690 lines of `evaluateBatchFast`/`_bh*`/`_ah*`/`_s1*` scratch pools; keep clean `runCompiledScenario` + `evaluate` + `compareWithHold`. |
| `research/engine/decision.mjs` | 118 | ~95 | Add ~15-line `getNative()` (`process.dlopen`) fast path for `decide`; fix `effCooldown` & `best` null guard (JS-8); pure-JS fallback loops over `evaluate`. |
| `research/engine/session.mjs` | 167 | ~130 | Guard `action` null check (JS-3); keep streaming eviction & `compare`/`run`. |
| `research/engine/experiments.mjs` | 96 | ~80 | Guard `options.candidates` array; keep `demo`, `opportunities`, `evaluateSamples`, `optimizeSamples`. |
| **Total (13 files)** | **2,240** | **~1,042** | **(Or ~900 lines with concise formatting while keeping readable multi-line JS).** |

---

## 5. Verification Method
After Route 1 implementation (dev), independently verify with:
1. **Pure-JS fallback & CI contract** (simulate hidden `node_modules` and disabled `.node`):
   - `DLMM_DISABLE_NATIVE=1 node research/test.mjs`
   - `DLMM_DISABLE_NATIVE=1 node --test research/engine-*.test.mjs research/integer.test.mjs research/position-input.test.mjs`
   - Run all 40 test files from `.github/workflows/paper-native-engine.yml` with `research/live/node_modules` temporarily renamed (restored afterwards).
2. **N-API native path & parity**:
   - `node research/test.mjs` and `node --test research/engine-parity.test.mjs` (both with `.node` enabled and `DLMM_DISABLE_NATIVE=1`, verifying exact parity).
   - Run `node research/live/verify-offline.mjs` (91/91 TAP suites, 0 failed, 0 skipped, `auditRelativeImports` missing=0, cycles=0, 22 terminal scripts).
   - Browser smoke check: serve `research/serve.mjs` and verify ESM imports resolve without `node:*` errors.
3. **New regression tests** covering JS-1..JS-11 (`applyAction` atomicity on invalid `spec`/`fraction`/`quantity`/`acquireSol`/`skew`/`REPOSITION`, `cvar([1,2,5,3,4], 0.5) === 4.2`, `executePending` `CLAIM` not resetting cooldown & `EMPTY_DEPLOYMENT`, `ADD` bin share cap).
4. **Performance & LOC checks**:
   - Benchmark `Engine.decide (delay=10s, short)` (`<= 0.27 ms/op`) and `Engine.decide (delay=10s, 1500 fills)` (`<= 1.15 ms/op`) with `>= 150ms` warmup, `>= 300ms` sampling.
   - Recount total non-test production LOC (`<= 8,412` total, `<= 7,950` pure code) and `research/engine/` (`~900` lines).
5. **Invalidation conditions**: Any failure in `engine-parity.test.mjs` (41 keys / frozen `DEFAULTS` / 13 `engineSourcePaths`), any cycle/missing import in `auditRelativeImports`, any `package.json`/`package-lock.json` diff, or any discrepancy between `.node` native and pure-JS fallback outputs invalidates the integration.
