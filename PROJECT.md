# Project: Dynamic-DLMMIP Route 1 (Rust Unified Core + 50% LOC Reduction + 100x Speedup + Protocol/Engine Hardening)

> **Coordination Document** (Project Pattern single source of truth; `.md` only, excluded from production code LOC).
> **Immutable User Request**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`

---

## Architecture

Route 1 unifies all DLMM exact math, binary account decoding, spot/LP quoting, strategy decision/forecasting/evaluation, exact segment replay, multi-threaded parameter grid screening, and oracle DP bounds inside a **zero-dependency, memory-safe Rust `cdylib` (`rust_core`)**:

```
                 ┌─────────────────────────────────────────────────┐
                 │           rust_core (zero crates, std-only)     │
                 │  #![forbid(unsafe_code)] in math/engine/        │
                 │  replay/cockpit; minimal bounded ffi.rs         │
                 └───────────────┬─────────────────┬───────────────┘
                                 │                 │
             C-ABI (.so)         │                 │   Raw Node N-API (.node)
     dlopen via ctypes.CDLL      │                 │   process.dlopen (no npm/pkg.json)
                                 ▼                 ▼
                    ┌──────────────────┐   ┌───────────────────────────────┐
                    │ a100_research/   │   │ research/engine/ & cockpit/   │
                    │ _c_kernel.py     │   │ (zero-copy TypedArray hotpath │
                    │ (replay, sweep,  │   │  + ~900L clean pure-JS        │
                    │  oracle, eval)   │   │  fallback for CI & browser)   │
                    └──────────────────┘   └───────────────────────────────┘
```

### Core Design Principles
1. **Single Rust `cdylib`, Zero External Crates, Zero `unsafe` Business Logic**:
   - `rust_core/Cargo.toml` has **zero `[dependencies]`** (pure Rust `std` only).
   - Business modules (`math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`) enforce `#![forbid(unsafe_code)]`.
   - Only `ffi.rs` defines the C-ABI (`#[repr(C)]` descriptors for Python `ctypes`) and raw `extern "C"` Node N-API (`node_api_module_get_api_version_v1` / `napi_register_module_v1`, verified against `/opt/nvm/current/include/node/node_api.h` and Node v22.23.5's 145 exported `napi_*` symbols).
   - Output artifacts: `rust_core/target/release/libdlmm_core.so` (Python C-ABI) and `research/native/dlmm_core.node` (Node N-API `.node`, inside `research/` so `scripts/deploy-vps-dlmm.sh` rsyncs it to VPS without changing `package.json` or `package-lock.json`).
2. **Browser-Safe & Zero-Dependency Pure-JS Fallback**:
   - `research/serve.mjs` serves the 13 `engineSourcePaths` directly to browsers; therefore `research/engine/*.mjs` MUST NOT have top-level `import ... from 'node:*'`.
   - Loader inside `research/engine/decision.mjs` (~15 lines; NO new `.mjs` file inside `research/engine/` because `engine-parity.test.mjs:25` enforces 1-to-1 match with `readdir('research/engine/')`) checks `typeof process !== 'undefined' && typeof process.dlopen === 'function' && typeof process.getBuiltinModule === 'function'`, supports `DLMM_DISABLE_NATIVE=1` for parity testing, and falls back seamlessly to the slimmed ~900-line pure-JS engine when `.node` or `node_modules` is absent (e.g., `paper-native-engine.yml` CI and browser).
3. **Zero-Copy N-API Hot Paths for 100x+ Latency**:
   - **`Engine.decide` (short & 1,500 fills)**: `syncFast(s)` maintains O(1) incremental markout scalars (`qSum`, `qpSum`, `bidCnt`, etc.). JS packs config, scalar state, active `bins`, `history` tail, `poolBins`, and `syncFast` scalars into reusable `Float64Array`/`Int32Array` buffers; Rust evaluates all ~55-80 candidates x 5 scenarios in `< 0.15 ms` regardless of `s.fills.length`.
   - **Cockpit (`decodeBinArrayFast` x 60, `quoteSpotSwap`, `quoteLpDeposit`)**:
     - `decodeBinArraysBatch` / `decodeBinArrayFast` parses raw 10,136-byte `BinArray` buffers in Rust (8B Anchor discriminator + exact `10136` len + version `2|3` + `lb_pair` + `index`), returning compact typed-array / lightweight bin view without 4,200 eager JS BigInt-string heap allocations in batch paths.
     - `market` caches a lazy compact `Float64Array` / `Int32Array` bin table (`_nativeMarketCache`, keyed by `slot`/`binCount`/mutation epoch) so `quoteSpotSwap` and `quoteLpDeposit` cross N-API in 1 typed-array pointer (`< 0.025 ms/op`).
   - **Python (`replay_segment_exact`, `screen_configs_gpu`, `compute_oracle_bounds`)**: Uses `warehouse.ensure_segment_c_data(seg)` NumPy CSR buffers directly across C-ABI descriptors, parallelized across configs/windows via `std::thread::scope`.
4. **Clean Multi-Line Readability + >=50% Repo-Wide LOC Reduction**:
   - Delete WT `a100_research/_kernel.c` (`-1,864` WT lines), WT `research/engine/` scratch-pool bloat (`-1,355` WT lines), `scripts/run-stage3-ablation.mjs` (`-480` duplicate ablation script), and superseded `docs/prototypes/*.html` (`-362` lines).
   - Unpack semicolon-compressed `HEAD` files into clean, readable multi-line code with meaningful comments while eliminating redundant boilerplate (`assert`/`raw`/`key`/`sha`/`limitations` in `research/live/`, consolidating `terminal-*-service`/`paper-*`/`terminal-assets/`, routing the 14 redundant `research/live/` CLIs through one `research/live/cli.mjs` dispatcher so all CLI subcommands remain preserved!).

---

## Feature Inventory

Every surveyed feature is assigned to a milestone (none unassigned):

| # | Feature | Description | Milestone | Source |
|---|---|---|---|---|
| F1 | Unified `u128`/`Q64.64` DLMM Math | Exact price, binId, Q64.64 share/fee checkpoint math, CVaR, sorting, weights, bin caps | M1 | Survey Py/JS/Cockpit |
| F2 | C-ABI `.so` & Node N-API `.node` FFI | Zero-dep `cdylib` exporting C-ABI descriptors (`ctypes`) + raw `napi_register_module_v1` (`process.dlopen`) | M1 | Survey Py/JS/Cockpit |
| F3 | Strategy Engine (`eval_t0_batch`, `evaluate`, `decide`) | Candidate generation, 5-path empirical/synthetic forecast, delayed replay, risk & utility selection | M1, M2, M3 | Survey Py/JS |
| F4 | Exact Segment Replay (`replay_segment_exact`) | Exact `u128` `PaperLedger`, causal 240s swap markout, rolling empirical 5-quantile paths, step logs | M1, M2 | Survey Py |
| F5 | Multi-Threaded Config Sweep & Oracle DP | `screen_configs_gpu` (CPU Rust parallel `std::thread`) & `compute_oracle_bounds` (static + dynamic windows) | M1, M2 | Survey Py |
| F6 | Warehouse, Schemas, Live Bridge & CLI | Parquet study loading, SHA256 verification, `split_chronological` purge, `export-live`, `synthetic`, `reporting` | M2 | Survey Py |
| F7 | Legacy v0 Backtest & Fee Units | `legacy_v0/{config,prepare,simulator,strategy,backtest,loop,memory}.py` + empty/bounds validation | M2 | Survey Py |
| F8 | Pure-JS Engine & 41-Key / 13-Path / Browser Contract | Clean ~900L JS fallback (`research/engine/*.mjs`), `createResearchEngine()`, frozen `DEFAULTS`, browser `serve.mjs` | M3 | Survey JS |
| F9 | JS Input/Integer/Position Utilities | `research/{app,cli,serve,integer,position-input,capture-accounts,engine-parity-runtime}.mjs` | M3 | Survey JS |
| F10 | BinArray Fast Binary Decode & On-chain Fetcher | 8B Anchor discriminator, exact `10136B`, version `2|3`, `lb_pair` & `index` & `!executable`, Token-2022 mint X/Y safety | M1, M4 | Survey Cockpit |
| F11 | Spot Swap & LP Deposit Quoting & Settlement | Dynamic fee decay (`decayPeriod=0`, `stepVa`), Token-2022 ceil fees, `quoteLpDeposit` autoBalance, `settlePositionBins`, `executeLpClose` | M1, M4 | Survey Cockpit |
| F12 | Auto-Hunter, TX X-Ray & Cockpit Server/UI | Autonomous rebalance loop, <=1232B chunked tx building, localhost server hardening, rate limits, `cockpit.js`/`index.html`/`cockpit.css` | M4 | Survey Cockpit/Live |
| F13 | Terminal Services, Paper/Shadow/Inspect & Assets | `terminal-*-service`, `paper-*`, `inspect-*`, `state-*`, `capture-*`, `shadow-*`, `preview-*`, `review-*`, `performance-*`, 22 `terminal-assets/*.js` + `terminal.html` + unified `research/live/cli.mjs` | M4 | Survey Live |
| F14 | Deployment, Ops Scripts & Node 22 Patch | `start.sh`, `scripts/{start-cockpit,deploy-vps-dlmm,init-live-configs,status-live,sync-vps-logs}.sh`, `patch-bigint-buffer.mjs` | M4 | Survey Cockpit/Live |
| F15 | E2E, Tier-5 Adversarial Hardening, 8 Benchmarks & LOC Gate | All 91+5 TAP tests, hidden-`node_modules` 32 tests, Python tests, 8 benchmarks >=100x, LOC <=8,412 / <=7,950, Carbon Review + Forensic Audit | M5 | ORIGINAL_REQUEST.md |

---

## Milestones

| # | Name | Scope & Exclusive Write Ownership | Dependencies | Status |
|---|---|---|---|---|
| **M1** | **Rust Unified Core (`rust_core`)** | `rust_core/**` (`Cargo.toml`, `src/{lib,math,engine,replay,cockpit,ffi}.rs`), compiled `rust_core/target/release/libdlmm_core.so` & `research/native/dlmm_core.node`, `.gitignore` update if needed for `rust_core/target/` | none | `IN_PROGRESS` (`M1b` via `dev_rust_4`: `eb9a8eb6dbfe219aec907823b8b09b2f`) |
| **M2** | **Python Engine Integration & LOC Slimming** | `a100_research/**` (DELETE `a100_research/_kernel.c`; update `_c_kernel.py`, `engine.py`, `gpu_sweep.py`, `diagnostics.py`, `warehouse.py`, `ledger.py`, `live_bridge.py`, `cli.py`, `reporting.py`, `schemas.py`, `synthetic.py`, `tests/*`), `legacy_v0/**` | M1 (C-ABI), M3/M4 (for `test_parity`/`live_bridge` integration) | `IN_PROGRESS` (`M2` via `dev_py_1`: `d41142692b835edeeb68d26f173b6e4c`; `M2b legacy_v0` pass 1 done) |
| **M3** | **JS Engine Integration & Slim ~900L Fallback** | `research/engine/*.mjs` (exact 13 files, NO new `.mjs` in `research/engine/`), `research/{engine,engine-source-paths,app,cli,serve,integer,position-input,capture-accounts,engine-parity-runtime}.mjs`, `research/*.test.mjs`, `research/test.mjs` | M1 (N-API `decideNative`) | `IN_PROGRESS` (`dev_js_1`: `0988b4384fa215a92cb43a6b19585bed`) |
| **M4** | **Cockpit, Live Modules, Terminal Assets & Scripts** | `research/live/**` (EXCLUDING `package.json`, `package-lock.json`, `node_modules/`), `scripts/**` (delete `run-stage3-ablation.mjs`), `start.sh`, delete `docs/prototypes/*.html` | M1 (N-API Cockpit), M3 (engine exports) | `IN_PROGRESS` (`M4a` via `dev_cockpit_1`: `5a6c01e2..`; `M4b` `scripts`/`start.sh`/`terminal-assets` DONE, `live-*.mjs` final trim queued) |
| **M5** | **Integration, 8 Fair Benchmarks (>=100x), LOC Audit, E2E + Tier-5 Adversarial Hardening & Gate** | Whole-repo verification, regression tests, fair 8-benchmark suite vs `HEAD` (`warmup>=150ms, sample>=300ms`), hidden-`node_modules` 32 CI tests, Tier-5 Challenger, Forensic Auditor (CLEAN), Carbon Reviewer (`0 P0/P1`) | M1, M2, M3, M4 | `PLANNED` |

### Execution Wave Schedule (Respecting `max 4 concurrent devs` and `strictly 1 Carbon reviewer`)
- **Stage 1 (Parallel, 2 devs)**:
  - `dev_rust_1` (`M1` owner: `rust_core/**`, `research/native/**`) — builds & `cargo test`s the complete `rust_core` crate + `.so` + `.node` and smoke-tests Node `process.dlopen` + Python `ctypes`.
  - `dev_live_noncockpit_1` (`M4b` + `M2b` non-FFI owner: `research/live/` EXCLUDING `research/live/cockpit/**` and `package*.json`, `scripts/**`, `start.sh`, `legacy_v0/**`, `docs/prototypes/**`) — consolidates `research/live/` boilerplate, `terminal-assets/`, `scripts/`, `start.sh`, `legacy_v0/`, creates unified `research/live/cli.mjs` for the 14 CLI scripts, fixes `LIVE-1..LIVE-7` and `legacy_v0` bugs, and keeps all non-`research/test.mjs` tests passing!
- **Stage 2 (Parallel, 3 devs after Stage 1)**:
  - `dev_py_1` (`M2` owner: `a100_research/**`) — deletes `_kernel.c`, wires `_c_kernel.py`, `engine.py`, `gpu_sweep.py`, `diagnostics.py` to `rust_core` `.so`, slims Python cleanly, fixes all Python/warehouse/ledger/sweep/diagnostics bugs + regression tests.
  - `dev_js_1` (`M3` owner: `research/engine/*.mjs`, `research/*.mjs`, `research/*.test.mjs`, `research/test.mjs`) — strips WT typed-array scratch bloat, adds ~15L `process.dlopen` loader in `decision.mjs` + O(1) `syncFast` typed-array bridge, restores clean ~900L readable JS fallback, fixes `JS-1..JS-11` (`cvarN`, atomic `applyAction`, `executePending`, `ADD` bin cap, etc.) + regression tests.
  - `dev_cockpit_1` (`M4a` owner: `research/live/cockpit/**`) — unpacks WT one-liner packing into clean multi-line readable JS/HTML/CSS, wires `decodeBinArraysBatch`/`decodeBinArrayFast`/`quoteSpotSwap`/`quoteLpDeposit`/settlement/exit-depth to `rust_core` `.node` + slim JS fallback, fixes all 13 Cockpit/DLMM/server bugs + regression tests.
- **Stage 3 (Integration + Verification Wave)**:
  - Final integration/benchmark verification pass if needed (`dev_bench_1`), then parallel verification wave (`teamwork_preview_challenger` + `teamwork_preview_auditor` [`flash`] + strictly 1 fresh `teamwork_preview_reviewer` [`pro` = Carbon]). Bounce back to `dev` on ANY `P0`/`P1` or `INTEGRITY VIOLATION` until `0 P0/P1`, `CLEAN` audit, all tests green, LOC `<= 8,412` / `<= 7,950`, and all 8 benchmarks `>= 100x`!

---

## Interface Contracts

### 1. `rust_core` <-> Python (`a100_research/_c_kernel.py`)
- Shared library path: `rust_core/target/release/libdlmm_core.so` (fallback relative paths checked cleanly).
- Uses `#[repr(C)]` ABI-versioned structs (`RUST_CORE_ABI_VERSION = 1`) instead of 57-arg flat functions:
  - `rust_abi_version() -> u32`
  - `rust_eval_t0_batch(cfg_ptr, state_ptr, bins_ptr, hist_ptr, pool_ptr, cands_ptr, out_ptr) -> i32`
  - `rust_replay_segment(seg_view_ptr, cfg_ptr, mode: i32, init_y: f64, entry_mode: i32, record_steps: i32, out_ptr) -> i32`
  - `rust_screen_configs(segs_ptr, n_segs: usize, cfgs_ptr, n_cfgs: usize, init_y: f64, entry_mode: i32, out_agg_ptr) -> i32` (uses `std::thread::scope`)
  - `rust_oracle_windows(segs_ptr, n_segs: usize, init_y: f64, entry_mode: i32, win_sec: i64, out_res_ptr) -> i32` (uses `std::thread::scope`)
- All integer math on token/SOL lamports & Q64.64 fee growth/liquidity MUST use `u128` / checked `u64` (fixing C `uint64_t` overflow and `eval_fixed_window_c` 53-bit double precision loss).
- `REG_DEAD` (`!adm_0`) must `HOLD` when flat or execute `ACT_HOLD`/`ACT_REM` consistently with `engine.py` AND actually update `Ledger` state (fixing `_kernel.c` ledger desync).
- Lookback window in `screen_configs` uses `lo = t - lb + 2` (matching `engine.py:classify` and `gpu_sweep.py`).

### 2. `rust_core` <-> Node.js (`research/native/dlmm_core.node`)
- Loaded via `process.getBuiltinModule("node:fs"/"path"/"url")` + `process.dlopen(mod, path)` (ZERO `package.json`/`package-lock.json` edits; ZERO top-level `node:*` imports in `research/engine/`).
- Exported N-API functions (`napi_register_module_v1`):
  - `decideBatch(cfgF64, stateF64, binsF64, histF64, poolF64, outF64, outI32) -> i32` (evaluates all candidate plans + 5 scenarios, populates best/top candidates in `outF64`/`outI32` with zero JS heap churn).
  - `decodeBinArray(buf, expectedLbPairBytes32, expectedIndexI64OrNum, outHeaderF64, outBinsF64) -> i32` (or returns compact typed array struct / throws structured error code on bad discriminator, length `!= 10136`, bad version `!(2|3)`, `lb_pair` mismatch, `index` mismatch).
  - `decodeBinArraysBatch(buffersArray, expectedLbPairs, expectedIndices, outBinsF64, outMetaI32) -> i32` (single N-API boundary crossing for 60 BinArrays!).
  - `quoteSpotSwap(marketBinsF64, paramsF64, outF64) -> i32` (handles `decayPeriod === 0`, exact `stepVa`, Token-2022 `ceil` transfer fee, `spotPrice <= 0` guard).
  - `quoteLpDeposit(marketBinsF64, paramsF64, outWeightsF64, outSummaryF64) -> i32` (handles autoBalance internal swap, weight shape, `maxBinSharePct` cap, single-sided excess refund).
  - `settlePositionBins(posBinsF64, marketBinsF64, paramsF64, outF64) -> i32` (exact `u128` fee-growth delta, missing-slot guard, cross-BinArray continuity).
  - `marketExitDepthSol(marketBinsF64, paramsF64, outF64) -> f64`.
- `DLMM_DISABLE_NATIVE=1` disables `.node` loading so parity tests & CI verify exact match between Rust N-API and pure-JS fallback.

### 3. JS Engine & Live Contracts (`verify-offline.mjs` + `paper-native-engine.yml` + `cockpit.test.mjs`)
- `research/engine-source-paths.mjs`: exact 13 paths (NO new `.mjs` files inside `research/engine/`).
- `research/engine.mjs` `createResearchEngine()`: exact 41 ordered keys, fresh instance per call, `Object.isFrozen(Engine.DEFAULTS) === true`.
- `source-inventory.mjs`: all relative `.mjs` `import`/`export ... from` statements MUST be single-line matching `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm`, zero missing targets, zero cycles.
- `research/live/verify-offline.mjs`: 91 required `.test.mjs` suites + 5 extra `.test.mjs` + `research/test.mjs` -> 100% pass, 0 fail, 0 skip.
- `research/live/terminal-assets.mjs`: exact 22 `terminalScriptNames` + `terminal.css`, valid `new Function(script)`, all `$('id')` calls match unique `id`s in `terminal.html`.
- `paper-native-engine.yml`: all 40 test files (8 `research/` + 32 `research/live/`) MUST pass with `research/live/node_modules` hidden AND without `.node` compiled.
- `research/live/package.json` & `research/live/package-lock.json`: UNTOUCHED (`git diff` empty).

---

## Code Layout & LOC Budget (Target: Total `<= 7,850` / Pure `<= 7,450`, clean multi-line code)

| Module / Directory | HEAD Total / Pure | Target Total / Pure | Owner | Notes |
|---|---:|---:|---|---|
| `rust_core/` (`Cargo.toml`, `src/*.rs`) | 0 / 0 | ~1,520 / ~1,520 | M1 | Pure `std`, zero deps, `#![forbid(unsafe_code)]` on logic |
| `research/engine/` (13 `.mjs`) | 885 / 885 | ~780 / ~780 | M3 | Strip WT 1,355L bloat, add 15L `process.dlopen` + clean JS fallback |
| `research/` root (8 files) | 248 / 221 | ~210 / ~183 | M3 | Clean multi-line, keep `index.html` + parity runtime |
| `a100_research/` (12 `.py`, no `_kernel.c`) | 3,128 / 3,128 | ~1,420 / ~1,420 | M2 | Delete `_kernel.c` (`-1,864` WT), wire `.so`, clean PEP-8 |
| `legacy_v0/` (7 `.py`) | 804 / 804 | ~420 / ~420 | M4b/M2 | Keep all 7 filenames & exports, fix edge cases |
| `research/live/cockpit/` (9 files) | 4,144 / 3,625 | ~1,615 / ~1,375 | M4a | Unpack WT one-liners, wire N-API, slim math/UI cleanly |
| `research/live/` (non-cockpit/non-assets) | 5,122 / 5,010 | ~1,050 / ~980 | M4b | Shared helpers in `research-contract.mjs`, unified `cli.mjs` for 14 CLIs, slim services/cores |
| `research/live/terminal-assets/` (24 files) | 1,071 / 883 | ~310 / ~220 | M4b | Keep 22 filenames + `terminal.css` + `terminal-assets.mjs`, shared helpers |
| `scripts/` (6 files; delete `run-stage3-ablation.mjs`) | 1,221 / 1,221 | ~370 / ~370 | M4b | Delete duplicate Stage-3 script, clean shell helpers, deploy `.node` |
| `start.sh` | 152 / 152 | ~90 / ~90 | M4b | Streamline preserving `umask 077`, `127.0.0.1` PID/health watchdog |
| `docs/prototypes/*.html` | 362 / 0 | 0 / 0 | M4b | Delete superseded prototype HTMLs (zero runtime/test refs) |
| **TOTAL** | **17,137 / 15,929** | **~7,785 / ~7,358** | — | **Target margin: >= 600 lines under `8,412` / `7,950`** |

---

## Complete Bug & Edge-Case Remediation Matrix

1. **JS Engine (`M3`)**:
   - `JS-1`: Fix `_regScratch` / `fp.regimeCache.get` crash (`evaluation.mjs:89` vs `forecast.mjs`) + eliminate shared mutable global scratch state.
   - `JS-2`: Atomic validation in `applyAction` BEFORE mutating `wallet`/`cost`/`rebalances`/`rebalanceTurnover`/`release`/`claim`/`spot`.
   - `JS-3`: Null/object/integer guards in `applyAction`, `newState`, `event`, `swap`, `submit`, `session.action`, `quoteMMExactIn`; reject 0-liquidity `"OPEN"` bins in `newState`.
   - `JS-4`: Fix broken 5-element sorting network in `cvarN` (`numeric.mjs:89-97` where `cvar([1,2,5,3,4], 0.5)` returned `4` instead of `4.2`).
   - `JS-5`: `executePending` must NOT set `lastActionTime` on `HOLD`/`NO_LP`/`CLAIM`/`FUND`/`WITHDRAW`, and must enforce `EMPTY_DEPLOYMENT` check (`trial.bins.length > 0`).
   - `JS-6`: `deploy` (`ADD`) must account for existing `s.bins` liquidity in `capBinsToPoolLiquidity`; `capPoolSlice` must align with `snapActiveBinInteger`.
   - `JS-7`: `scaledFloatFloor` `decimals` bounds (`0 <= decimals <= 18` integer) and `binId` `Number.isSafeInteger` overflow check.
   - `JS-8`: `decision.mjs` avoid pre-mutating `s.lastRegime`, honor `effCooldown` in batch prefilter, guard `!best`.
   - `JS-9..11`: `classify` `price > 0` guard, `bidCap` `p > 0` & null-market guard, `runCombinedSep` vs `evaluate()` delayed `risk()` parity, `WITHDRAW`/`pay` EPS clamp at `0`.

2. **Cockpit / Meteora DLMM / Server (`M1` + `M4a`)**:
   - `CK-1`: `decodeBinArrayFast` verify 8B Anchor discriminator, **exact** `buf.length === 10136`, `version in {2, 3}`, `!rec.executable`, `ba.lb_pair.equals(poolKey)`, and `ba.index === expectedIndex`.
   - `CK-2`: `computeEffectiveVolatilityState` handle `decayPeriod === 0` reset properly; `stepVa` matches Meteora SDK `min(volRef + |indexRef - binId| * 10000, maxVolAcc)`.
   - `CK-3`: `settlePositionBins` require finite `market.slot` (avoid double counting on missing slot), handle cross-BinArray gap without resetting/corrupting checkpoints or silently dropping excess fees via 5% cap, preserve un-checkpointed dust without overwriting `checkpointFee*Raw`, and fix Q64.64 `minExtSupply` scaling.
   - `CK-4`: Token-2022 checks for **both** `mintX` AND `mintY` (`PermanentDelegate`, `TransferHook`, `NonTransferable`, `newerTransferFee.epoch` activation & `maximumFee`), populate extension flags in `decodeLiveMarketState`, use **CEIL** `(amt * bps + 9999n) / 10000n` on `BUY` transfer fee, and account for transfer fees on `quoteSpotSwap` & `quoteLpDeposit`.
   - `CK-5`: `humanToRaw` exact decimal string parsing + `rawToHuman` `decimals` integer/range validation (`0..18`).
   - `CK-6`: `executeLpClose` partial close MUST NOT scale `pos.claimedFeeQuote *= keep` after adding `claimedFeeNowQuote`.
   - `CK-7`: `quoteLpDeposit` reject negative `solAmount`/`tokenAmount` and return unallocated excess `dY`/`dX` on single-sided ranges; `quoteSpotSwap` guard `spotPrice <= 0`; `tx-xray` handle >6 BinArrays without silent truncation and reject unknown shape rather than silent uniform fallback; `auto-hunter` handle negative `postSwapX - lpQ.deployedX`.
   - `CK-8`: `cockpit-server.mjs` enforce `127.0.0.1` default, reject `.` & `..` explicitly in `/assets/`, destroy/close socket on `413 PAYLOAD_TOO_LARGE`, validate `port` `1..65535`, apply `allowRpcByIp` / auth hygiene on `/api/cockpit/state` and `/api/cockpit/candles`, avoid query-string token leakage where avoidable without breaking `cockpit.test.mjs` (`replaceState` / `X-Cockpit-Token` test contract).
   - `CK-9`: Node 22 ESM/CJS compatibility + `scripts/deploy-vps-dlmm.sh` syncing `research/native/dlmm_core.node`.

3. **Python Data / Engine / Sweep / Diagnostics (`M1` + `M2`)**:
   - `PY-1`: `split_chronological` purge must enforce strict `>= purge_seconds` gap without `purge_seconds=0` fallback AND without `max_seg_dur` wiping out 1–2 segment datasets; `_slice_segment` slice `_c_data` by `snap_slot` not integer-second `snap_t`.
   - `PY-2`: Strict integer validation rejecting `bool`/`float` across `ledger.py`, `engine.py`, `_c_kernel.py`, `live_bridge.py`, `warehouse.py`.
   - `PY-3`: `gpu_sweep.py` & `rust_screen_configs`: skip opening if `tot_y < op_cost` (and check `wallet_y >= op_cost`), compute `cur_u` and require `best_u > cur_u + margin` for rebalance, fix `lo = t - lb + 2` lookback off-by-one.
   - `PY-4`: Atomic validation before mutating `s` or `PaperLedger` in `apply_action`, `event`, `new_state`, `PaperLedger.apply_action` (catch `(LedgerError, ValueError, KeyError, TypeError)`).
   - `PY-5`: Fix `rust_replay_segment` `REG_DEAD` (`HOLD`, update ledger cleanly) & `u128` arithmetic (no `uint64_t` silent overflow); fix `diagnostics.py` separate `interval_fees`/`principal_for_shares` error handling and exact `u128` weight allocation; fix `warehouse.py` `dt_s <= 0` same-second slot `lp_fee` drop & array_version/price_q64/active_orders guard & `10 ** pw` exponent bounds; fix `engine.py` `abs(bid) > 16384` `ValueError` & `_release` dust return; fix `live_bridge.py` `None` slot/blockTime guard; fix `legacy_v0/simulator.py` empty candles & param bounds.

4. **Research Live Non-Cockpit (`M4b`)**:
   - `LIVE-1`: `paper-snapshot-run-core.mjs` use local `feeCarry` (`null` on exit) instead of `r.feeCarry`.
   - `LIVE-2`: `paper-adaptive-core.mjs` `restoreVirtualModel` guard 0-liquidity truncated bins & empty-bins `'OPEN_PROXY'` inconsistency.
   - `LIVE-3`: `paper-adaptive-core.mjs` `remapAdaptive` validate `estimatedOperationCostSol` finite `>= 0` and reserve `Math.max(cfg.minSolReserve, exitCostSol)` before `mapAllocation`.
   - `LIVE-4..5`: `reconcile-position.mjs` & `inspect-position.mjs` support Token-2022 metadata-only pools consistently with `inspect-pool.mjs` and read actual `decimalsY` instead of hardcoded `9`.
   - `LIVE-6..7`: `review-observations.mjs` bound `0 <= decimalsX <= 18` and guard `yAmt / xAmt` underflow; unify `row.entries` fallback across `paper-adaptive-core` and `paper-snapshot-run-core`.

---

## 8 Fair Benchmarks Contract (`warmup >= 150ms, sample >= 300ms` vs `HEAD`)

| # | Benchmark | HEAD Baseline | Required (`>= 100x`) | Owner |
|---|---|---:|---:|---|
| 1 | `JS Engine.decide (delay=10s, short)` | `27.4709 ms/op` | `<= 0.27 ms/op` | M1 + M3 |
| 2 | `JS Engine.decide (delay=10s, 1500 fills)` | `115.1232 ms/op` | `<= 1.15 ms/op` | M1 + M3 |
| 3 | `Cockpit quoteSpotSwap (BUY 5 SOL)` | `3.0601 ms/op` | `<= 0.030 ms/op` | M1 + M4a |
| 4 | `Cockpit quoteLpDeposit (30 bins, autoBalance)` | `8.9435 ms/op` | `<= 0.089 ms/op` | M1 + M4a |
| 5 | `Cockpit BinArray decode x 60 arrays` | `17.3259 ms/op` | `<= 0.17 ms/op` | M1 + M4a |
| 6 | `Python replay_segment_exact` | `123.028 ms` | `<= 1.23 ms` | M1 + M2 |
| 7 | `Python screen_configs_gpu` | `626.28 ms` | `<= 6.26 ms` | M1 + M2 |
| 8 | `Python compute_oracle_bounds` | `242.861 ms` | `<= 2.42 ms` | M1 + M2 |
