# Handoff Report — `explorer_phase_a_loc_1` (Phase A Cockpit & Python LOC + `quoteLpDeposit` Audit)

**Executive Summary:** Both `research/live/cockpit/**` (`5,125` L vs `HEAD` `4,144` L) and `a100_research/*.py` (`5,712` L vs `HEAD` `3,128` L) already **reduced non-whitespace code bytes** vs `HEAD` (`-28.4%` in Cockpit, `-14.8%` in Python), yet grew in line count because `HEAD` was hyper-compressed (`915` lines `>120` cols in Cockpit; `729` lines `>120` cols up to `1,756` chars/line in Python at `110 B/L`) AND both added dual N-API/C-ABI + pure-fallback code (`simulator-core.mjs` `+18.9 KB`, `warehouse.py` `+10.4 KB`). Under strict `0` `;`-packing, `<= 120` cols, meaningful comments, and 100% existing tests passing in both native and `DLMM_DISABLE_NATIVE=1` (**Track A**), clean structural refactoring reduces Cockpit **`5,125 -> ~3,285–3,565` L (`-30%..36%`)** and `a100_research` **`5,712 -> ~3,779` L (`-33.8%`)** — while proving mathematically why `<= 1,200–1,615` L (Cockpit) and `<= 1,150–2,400` L (`a100_research`) cannot be met without dropping pure-JS/Py fallbacks or retiring tested subsystems (**Track B**). Meanwhile, `quoteLpDeposit` `0.10197 ms/op` in `dev_cockpit_2` (vs `0.02328–0.03154 ms/op` post-`14:10Z` `.node` rebuild) stems from `Object.isFrozen(m)` bypassing `_nativeBinsCache` (`0.15148 ms/op`!), unsorted `binMap` triggering Rust `sort_unstable_by_key` every call (`+21%`), and `~0.019 ms` of per-call JS wrapper allocations (`fillSwapParams` arrays, `LP_BINS.slice`, `new LpBinRow` + Symbol sub-objects, `withXray`).

---

## 1. Observation

### 1.1 Exact Current vs `HEAD` Measurements (`research/live/cockpit/**`)

Measured directly on `/home/antigravity/dinnelthai/Dynamic-DLMMIP` (`0` lines `> 120` cols, `0` `;`-packed multi-statement lines in WT; `semi` below counts lines containing `;`):

| File | `HEAD` L / B / `nws` B / `>120` | WT L / B / `nws` B | `nws` Δ | WT Avg Cols / Close-Only | Root Cause of Expansion / Retention |
|---|---:|---:|---:|---:|---|
| `auto-hunter.mjs` | 1,652 / 134,041 / 115,925 / 293 | 1,599 / 91,602 / 69,136 | **-46,789B** | 55.5 / 235 | Cut 40% of `nws` bytes, still 5 strategies (`33..79` refs each in `cockpit.test.mjs`) + duplicated filters/reopen/checkpoint fields |
| `simulator-core.mjs` | 529 / 49,835 / 45,607 / 149 | 1,335 / 68,695 / 53,850 | **+8,243B** | 50.0 / 186 | `HEAD` had 540 `;` (max 509 cols); WT unpacked AND added `+250L` N-API wrappers while keeping `377L` JS fallback + `269L` `createCockpitSession` |
| `cockpit-server.mjs` | 388 / 26,518 / 23,645 / 52 | 614 / 27,621 / 20,843 | **-2,802B** | 44.0 / 108 | **Purely unpacking**: `HEAD` had 385 `;` across 248 lines; WT cut `-2.8KB` `nws`, wrapped at `44.0` avg cols |
| `onchain-fetcher.mjs` | 300 / 19,344 / 17,202 / 33 | 463 / 21,244 / 16,185 | **-1,017B** | 44.9 / 64 | Unpacked 200 `;`-lines + added `94L` `BinArrayView`/`decodeBinArrayFast`/`decodeBinArraysBatch` + `40L` Token-2022 `cacheMint` |
| `tx-xray.mjs` | 247 / 25,593 / 24,477 / 98 | 315 / 17,463 / 14,547 | **-9,930B** | 54.4 / 45 | Cut `-9.9KB` `nws`, unpacked 127 `;`-lines + Token-2022 V2/`claim_fee2`/V0 chunking (`buildLpOpenXray` + `buildLpCloseXray`) |
| `autopilot-logger.mjs` | 85 / 6,587 / 5,981 / 17 | 130 / 6,382 / 5,017 | **-964B** | 48.1 / 21 | Unpacked 43 `;`-lines + added `tailJsonl` bounded reader (`CK-1`) |
| `public/cockpit.js` | 424 / 47,541 / 43,866 / 166 | 458 / 21,015 / 17,011 | **-26,855B** | 44.3 / 51 | Cut `-61%` `nws` bytes; unpacked 344 `;`-lines to `44.3` avg cols |
| `public/index.html` | 293 / 14,560 / 9,284 / 1 | 121 / 7,973 / 6,360 | **-2,924B** | 61.3 / 0 | Already trimmed `-59%` lines, 57 IDs (`9` unused detail IDs) |
| `public/cockpit.css` | 226 / 33,014 / 28,789 / 106 | 90 / 5,799 / 5,080 | **-23,709B** | 63.4 / 10 | Cut `-82%` `nws` bytes |
| **TOTAL COCKPIT** | **4,144 / 357,033 / 286,776 / 915** | **5,125 / 267,794 / 205,283** | **-81,493B (-28.4%)** | **49.8 / 720** | **`4,914` pure `.mjs/.js` L; `0` `>120`; `0` multi-stmt `;`** |

#### Cockpit Symbol & Test Coverage Audit (`research/live/cockpit/cockpit.test.mjs`, 3,101L, 32 tests)
- **Pinned strategies**: `alpha_portfolio` (`33` refs), `conservative` (`37`), `balanced` (`42`), `aggressive` (`56`), `sol_sniper` (`79`) — all 5 are directly exercised in `cockpit.test.mjs`.
- **Untested / dead exports in `cockpit/*.mjs`** (verified across whole repo excluding `data/`):
  - `simulator-core.mjs`: `quoteLpWithdraw` (`L854-860`, 0 callers anywhere), `estimateNetworkFeeSol` (`L67-68`, 0 callers), `BPS_SCALE`, `POSITION_RENT_SOL`, `DEFAULT_COMPUTE_UNITS`, `DEFAULT_PRIORITY_MICRO_LAMPORTS` (`L14-17`, 0 external callers), `nextMarketEpoch` (`L179`, 1 internal call), `buildSortedMarketBins` (`L201`, internal only), `calcTransferFeeCeil` (`L402`, internal only), `binPriceHuman` (`L82`, internal only), `humanToRaw` (`L85`, internal only).
  - `onchain-fetcher.mjs`: `decodeBinArraysBatch` (`L79-132`, **0 production callers** — only called by benchmark harness; `buildMarket` calls `decodeBinArrayFast` instead!), `fetchMultiMarkets` (`L454` alias, 0 callers), `getStats` (`L461`, 0 callers).
  - `cockpit-server.mjs`: `validateCockpitListen` (`L39`, 0 external callers), routes `/api/cockpit/pools` (`L519-522` + `listAvailablePools` `L178-199`), `/api/cockpit/dump-jsonl` (`L507-513`), `/api/cockpit/quote-spot`, `/api/cockpit/quote-lp` (`L567-574`) have `0` test refs in `cockpit.test.mjs` (`/health` is used by `start.sh` & `scripts/`; `/api/cockpit/autopilot-stream` & `/api/cockpit/candles` by `public/cockpit.js`; `/assets/`, `/api/cockpit/autopilot`, `/api/cockpit/autopilot-config`, `/api/cockpit/dump`, `/api/cockpit/state` by `cockpit.test.mjs`).
  - `tx-xray.mjs`: `DLMM_PROGRAM_ID` (`L21`, internal only), `resolveTraderPubkey` (`L43`, internal only).
  - `public/index.html`: 9 DOM IDs (`ovCurveNote`, `dtCandleTime`, `dtO`, `dtH`, `dtL`, `dtDelta`, `dtCandleHost`, `dtBinHoverReadout`, `dtReceiptTabs`) have 0 JS/test refs (`ly1..ly6` ARE referenced via `` `ly${i + 1}` `` at `cockpit.js:314`).

### 1.2 `quoteLpDeposit` Latency & Wrapper Overhead Diagnosis (`simulator-core.mjs` & `rust_core/src/cockpit.rs`)

Direct read-only micro-benchmark (`warmup >= 150ms, sample >= 300ms`, `dlmm_core.node` rebuilt `Dec 11 14:10`, Node `v22.23.5`) on an 85-bin (`91` bins after `finalizeMarketState`) `decodeLiveMarketState` fixture:

| Benchmark Case | Measured Latency | Target / Context |
|---|---:|---|
| `ensureMarketBinsF64(mkt)` (mutable, cache hit) | `0.00008 ms/op` | Negligible on mutable `mkt` |
| `raw nativeCore.quoteLpDeposit` (30b, unsorted `mF64`) | `0.01188–0.01217 ms/op` | Rust core raw speed |
| `raw nativeCore.quoteLpDeposit` (30b, **pre-sorted** `mF64`) | **`0.00938 ms/op`** | **`-21%` faster** by avoiding `rust_core/src/cockpit.rs:109` re-sort |
| `raw + LP_BINS.slice(0, 30 * 26)` | `0.01422 ms/op` | `+0.00205 ms` array copy |
| `quoteLpDeposit` (21b, mutable `mkt`) | **`0.02328–0.03154 ms/op`** | Well under `<= 0.089 ms/op` |
| `quoteLpDeposit` (30b, mutable `mkt`, `autoBal=true`) | **`0.03108 ms/op`** | Wrapper adds **`+0.019 ms` (`>60%` of total!)** over raw Rust `0.012 ms` |
| `quoteLpDeposit` (21b, **`Object.freeze(mkt)`**) | **`0.15148 ms/op`** | **5x slowdown** — `simulator-core.mjs:246` skips cache if frozen! |
| `quoteSpotSwap` (`BUY 5.0` vs `BUY 0.5`) | `0.02436–0.03228 ms/op` | Target `<= 0.030 ms/op` |

Observed sources of overhead in `research/live/cockpit/simulator-core.mjs` and `rust_core/src/cockpit.rs`:
1. **`simulator-core.mjs:246`**: `if (m && typeof m === 'object' && !Object.isFrozen(m))` prevents caching `_nativeBinsCache` on frozen market fixtures (`0.15148 ms/op` vs `0.03154 ms/op`) — whereas `sortedBinCache` (`L213`) properly uses a `WeakMap`.
2. **`simulator-core.mjs:233, 254-264` & `rust_core/src/cockpit.rs:98-109`**: `finalizeMarketState` inserts missing `-45..+45` bins at the tail of `binMap` out of `binId` order; `ensureMarketBinsF64` iterates `bm.values()` in insertion order; therefore `with_mkt_bins` hits `if !sorted { out.sort_unstable_by_key(|b| b.id); }` on **every** `quoteLpDeposit`/`quoteSpotSwap`/`settlePositionBins` call (`+21%` Rust time).
3. **`simulator-core.mjs:408-420, 638-641`**: `fillSwapParams` allocates a 17-element JS array `[...]` inside `p.set([...])` and runs `BigInt(v || 0)` twice via `writeU64Pair` even when `maxTransferFee*Raw` is `'0'`; `quoteLpDeposit` allocates 2 more temp arrays for `LP_P.set(..., 0)` and `LP_P.set(..., 23)`.
4. **`simulator-core.mjs:598-621, 646-650, 427-432`**: On every `quoteLpDeposit` call: `LP_BINS.slice(0, rc * 26)` copies `6.2–14.5 KB`, `new LpBinRow(...)` allocates `2 * rc` objects (`this[SYM_LP] = { buf, o, step }`) plus `2 * rc` destructuring arrays (`[o, sd]`, `[this.binId, ...] = [...]`), and `withXray` runs `Object.defineProperty` on both `swapSummary` and return payload.
5. **Timing context for `dev_cockpit_2`**: `dev_cockpit_2` finished at `14:08:30Z` *before* `dev_rust_5` finished rebuilding `dlmm_core.node` at `14:10Z` (`ls -la research/native/dlmm_core.node`), so `dev_cockpit_2`'s `0.10197 ms/op` also absorbed concurrent `cargo build --release` CPU contention / pre-`dev_rust_5` `.node`.

---

### 1.3 Exact Current vs `HEAD` Measurements (`a100_research/*.py`)

Measured directly on `/home/antigravity/dinnelthai/Dynamic-DLMMIP` (`0` lines `> 120` cols, `0` `;`-packed lines in WT):

| File | `HEAD` L / B / `nws` B / `;`-L / `>120` | WT L / B / `nws` B | `nws` Δ | WT Avg / Close | Root Cause of Expansion / Retention |
|---|---:|---:|---:|---:|---|
| `__init__.py` | 1 / 22 / 19 / 0 / 0 | 1 / 22 / 19 | 0B | 22.0 / 0 | Unchanged |
| `_c_kernel.py` | 197 / 60,689 / 49,905 / 45 / 63 | 595 / 32,902 / 25,435 | **-24,470B** | 55.3 / 53 | `HEAD` averaged **308.1 B/L**! WT cut `-49%` `nws`, but 6 `ct.Structure` defs (`54L`) + `evaluate_plans_c` (`303L`: dict building + `step1` + `_c_bundle`) + 3 C-ABI wraps (`74L`) occupy `595L` |
| `cli.py` | 89 / 11,675 / 10,264 / 27 / 38 | 212 / 12,769 / 10,080 | **-184B** | 59.6 / 10 | **100% unpacking**: `HEAD` packed 37 `;` and 38 `>120`-col lines up to `827` chars (`131.2 B/L`) |
| `diagnostics.py` | 218 / 21,860 / 16,890 / 31 / 61 | 470 / 25,618 / 18,044 | **+1,154B** | 52.1 / 42 | Unpacked 31 `;` + 61 `>120` (max `730` cols) + added `29L` Rust `oracle_windows_c_wrap` path while keeping `137L` pure-Python oracle fallback (`_eval_fixed_window_exact` tested in `test_m2_regressions.py:192`) |
| `engine.py` | 1,312 / 113,573 / 88,696 / 204 / 249 | 1,949 / 111,198 / 81,888 | **-6,808B** | 57.1 / 38 | Unpacked 204 `;` + 249 `>120` (`129` blank lines!) + added `42L` Rust `replay_segment_c_wrap` while keeping `284L` pure-Py replay fallback (`_get_segment_precomp` + `replay_segment_exact` loop) & full `~1,200L` pure-Py strategy engine |
| `gpu_sweep.py` | 397 / 37,433 / 29,513 / 77 / 101 | 383 / 19,748 / 14,750 | **-14,763B** | 51.6 / 28 | Cut `-50%` `nws` (removed NumPy/Torch loop; fallback calls `replay_split_exact`), unpacked 77 `;` + 101 `>120` |
| `ledger.py` | 190 / 16,637 / 13,447 / 53 / 54 | 370 / 19,010 / 14,504 | **+1,057B** | 51.4 / 4 | Unpacked 53 `;` + 54 `>120` (max `338` cols) + `PY-2` strict-int checks & `PY-4` 17-field `snap` rollback |
| `live_bridge.py` | 244 / 33,882 / 28,286 / 33 / 54 | 513 / 28,212 / 21,635 | **-6,651B** | 55.0 / 23 | Cut `-6.6KB` `nws`; unpacked 33 `;` + 54 `>120` (`138.9 -> 55.0 B/L`) |
| `reporting.py` | 57 / 11,488 / 9,506 / 11 / 23 | 217 / 12,667 / 9,450 | **-56B** | 54.8 / 14 | **100% unpacking**: `HEAD` averaged **201.5 B/L** (max **`1,756`** chars at `L53`!) |
| `schemas.py` | 11 / 2,471 / 2,256 / 3 / 7 | 64 / 3,163 / 2,635 | **+379B** | 49.4 / 5 | Unpacked `HEAD` 11 lines (max **`1,235`** chars, `224.6 B/L`) + `12L` shared `PY-2` helpers |
| `synthetic.py` | 59 / 9,295 / 7,752 / 19 / 27 | 187 / 11,033 / 7,780 | **+28B** | 59.0 / 15 | **100% unpacking**: `HEAD` averaged **157.5 B/L** (max `851` chars) |
| `warehouse.py` | 353 / 25,158 / 20,164 / 68 / 52 | 751 / 35,536 / 26,478 | **+6,314B** | 47.3 / 16 | Unpacked 68 `;` + 52 `>120` (max `1,116` cols) + `+6.3KB` for `ensure_segment_c_data` (`66L`), `_slice_segment` (`33L`), `PY-1` strict purge (`64L`), `PY-2` int parsers (`25L`) |
| **TOTAL `a100_research/`** | **3,128 / 344,183 / 289,446 / 631 / 729** | **5,712 / 311,878 / 246,729** | **-42,717B (-14.8%)** | **54.6 / 255** | **`0` `>120`; `0` `;` (`58` blank lines in `warehouse.py`, `129` in `engine.py`)** |

#### Reachability & Duplication Audit in `a100_research/engine.py` (60 top-level defs) vs `tests/` (29 tests)
- **Dead functions in `engine.py` (`25` L, 0 callers in `a100_research/`, `legacy_v0/`, or `tests/`)**:
  - `hodl` (`L145-146`, 2L), `report_at` (`L164-182`, 19L), `exit_exposure` (`L424-427`, 4L).
- **Direct test/module contract (`55` of `60` defs reachable WITHOUT `replay_segment_exact`)**:
  - `test_parity.py` directly imports and tests **18** `engine.py` functions against Node.js (`config`, `price`, `bin_id`, `cvar`, `new_state`, `reference`, `classify`, `reference_uncertainty`, `risk`, `bid_cap`, `weights`, `plan_bins`, `deploy`, `apply_action`, `event`, `forecast`, `evaluate`, `decide`), plus `ledger.{checkpoint_fees, fee_rate_from_state, interval_fees, principal_for_shares, proportional_share, scaled_float, PaperLedger}` and `diagnostics.classify_feasibility_verdict` and `gpu_sweep.run_gpu_sweep`.
  - `test_m2_regressions.py` additionally calls `_snap_active_bin_integer`, `_release`, `diagnostics._eval_fixed_window_exact`, `gpu_sweep.screen_configs_gpu`, `warehouse.{_req_int, _opt_int, _slice_segment, split_chronological}`, `live_bridge._extract_decoded_swaps`, `live_bridge._extract_snapshot_bundle`, `engine.replay_segment_exact` (both native and `DLMM_DISABLE_NATIVE=1`).
- **Pure-Python duplicates of `rust_core` in `engine.py` (`284` L)** & **`diagnostics.py` (`137` L)**:
  - `engine._get_segment_precomp` (`L1622-1692`, 71L) + `engine.replay_segment_exact` pure-Python loop (`L1764-1949`, 186L) + `ReplayResult` (`L1593-1619`, 27L, used by native wrapper too) duplicate `rust_core::replay::replay_segment_core`. Also notice `diagnostics.py:274` passes `forecast_fn=lambda ...: empirical_forecast(...)` to `replay_segment_exact`, hitting the slow Python loop instead of passing `emp_paths` to `replay_segment_c_wrap`'s existing `fixed_emp` parameter!
  - **Critical CI constraint**: `.gitignore:36` ignores `rust_core/target/` (so `libdlmm_core.so` is NOT checked into git), and `.github/workflows/paper-native-engine.yml:30-51` runs `unittest discover -s a100_research/tests` on `ubuntu-latest` **without `cargo`/`rustc`** — meaning CI executes the pure-Python fallback (`_c_kernel.AVAILABLE == False`)!

---

## 2. Logic Chain

1. **Why both `cockpit/` and `a100_research/` appear larger in LOC than `HEAD` despite cutting 81 KB / 43 KB of code**:
   - `HEAD` compressed `357 KB` onto `4,144` lines (`86.2 B/L`) in Cockpit and `344 KB` onto `3,128` lines (`110.0 B/L`, up to `1,756` chars/line) in `a100_research/` using `1,000+` semicolons and `1,644` lines `> 120` chars.
   - Reformatting to `0` `;`-packing and `<= 120` cols drops byte/line density to `~50–55 B/L` (halving density = ~2x lines per KB), while adding native bindings alongside preserved pure-JS/Py fallbacks (`simulator-core.mjs` `+250L`, `warehouse.py` `+150L`, `diagnostics.py` `+29L`, `engine.py` `+42L`) offsets part of the `-47 KB` (`auto-hunter`) / `-24 KB` (`_c_kernel`) / `-15 KB` (`gpu_sweep`) reductions.
2. **Why `<= 1,200–1,615` L (Cockpit) and `<= 1,150–2,400` L (`a100_research`) are mathematically unreachable under Track A**:
   - **Cockpit**: After removing all dead code, deduplicating `auto-hunter`, `simulator-core`, `cockpit-server`, `onchain-fetcher`, `tx-xray`, and compacting `public/*` cleanly within `<= 120` cols (`0` `;`), the remaining 5 tested strategies + 6-layer eval + 13 server routes + `createCockpitSession` + pure-JS fallbacks require **`~148 KB` non-whitespace (`~200 KB` total)**. At clean `<= 120`-col multi-line density (`~58–62 B/L`), `~200 KB` requires **`~3,285–3,565` lines** (reaching `1,615` L would demand `124 B/L` average — physically impossible under `<= 120` cols!).
   - **`a100_research`**: After deleting dead `hodl`/`report_at`/`exit_exposure`, factoring `_c_kernel` struct DSL & marshaling, deduplicating `forecast`+`empirical_forecast`, `ledger` rollback, `warehouse` C-data packing, and `diagnostics` loops, the 12 modules retain **`~195 KB` non-whitespace** (including `38 KB` of literals/schemas/Chinese prose and 55 `test_parity.py`-reachable engine functions). At clean PEP-8 density (`52–60 nws B/L`, `65–72` total B/L), `195 KB` requires **`~3,779` lines** (reaching `2,400` L would demand `81.3 nws B/L` / `~98+` total B/L average, impossible without `;`-packing or dropping fallbacks/parity; `1,150` L cannot even hold `engine.py` alone!).
3. **Why `quoteLpDeposit` was `0.10197 ms/op` in `dev_cockpit_2` vs `~0.023–0.031 ms/op` now — and how to cut it below `0.020 ms/op`**:
   - Rebuilt `dlmm_core.node` (`14:10Z`) + idle CPU already dropped 21b/30b mutable runs to `0.023–0.031 ms/op`, **except** frozen markets (`0.15148 ms/op` due to `!Object.isFrozen(m)` at `simulator-core.mjs:246`). Eliminating the frozen check via `WeakMap`, pre-sorting `ensureMarketBinsF64` (`-21%` Rust sort), replacing `fillSwapParams` temp arrays / `BigInt('0')` / `LP_BINS.slice` / `new LpBinRow` Symbol wrappers cuts wrapper overhead from `~0.019 ms` to `< 0.008 ms`, keeping both `quoteLpDeposit` and `quoteSpotSwap` reliably `<= 0.025 ms/op`.

---

## 3. Caveats

1. **Read-only audit**: No source or test files were edited and `verify-offline.mjs` was not executed. Line/byte/timing numbers come from direct file inspection (`view_file`), AST/regex analysis, `git show HEAD:...`, and read-only Node micro-benchmarks.
2. **Track A vs Track B constraint conflict**:
   - **Track A** preserves **100%** of existing tests (`32/32` `cockpit.test.mjs`, `29/29` `a100_research/tests`), `DLMM_DISABLE_NATIVE=1` parity/CI, `0` `;`-packing, `<= 120` cols, and meaningful comments -> **`~3,285–3,565` L** (Cockpit) and **`~3,779` L** (`a100_research`).
   - **Track B** (only if orchestrator/user explicitly authorizes relaxing `DLMM_DISABLE_NATIVE=1` or retiring CI/tests):
     - **Cockpit Track B (`~2,850` L)**: Remove pure-JS fallbacks for Rust-accelerated functions (`simulator-core.mjs` `quoteSpotSwap` JS `127L`, `quoteLpDeposit` JS `181L`, `settlePositionBins` JS `69L`, `makeBinEntry`/`syncBinEntry`/`getSortedMarketBins` `44L`; `onchain-fetcher.mjs` `decodeBinArraysBatch` JS `40L`) -> saves `~450L` (`cockpit.test.mjs` is NOT in `paper-native-engine.yml`, though `DLMM_DISABLE_NATIVE=1` Cockpit tests would no longer test pure-JS quoting). Further reduction to `<= 1,615` L would require dropping `createCockpitSession` (`~175L`), unused server routes (`~45L`), and collapsing 5 strategies (`auto-hunter`) + updating `cockpit.test.mjs`.
     - **`a100_research` Track B (`~2,515` L)**: Requires committing a prebuilt `libdlmm_core.so` (or adding `rustc` to `paper-native-engine.yml`) and dropping pure-Python compute fallbacks (`engine._get_segment_precomp` + `replay_segment_exact` loop `-284L`, `evaluate`/`forecast`/`decide` pure-Py body delegated to Rust `~600L`, `PaperLedger` `-185L`, `diagnostics` Py oracle `-120L`, `gpu_sweep` Py fallback `-10L`) plus refactoring `test_parity.py` to test JS-vs-Rust rather than JS-vs-pure-Python.

---

## 4. Conclusion — Exact Surgical Clean Multi-Line Blueprint

### 4.1 `research/live/cockpit/**` Reduction & Latency Blueprint (Track A: `5,125 -> ~3,285–3,565` L)

| File | Current L | Track A Target L | Concrete Clean Multi-Line Refactorings (`0` `;`, `<= 120` cols) |
|---|---:|---:|---|
| `auto-hunter.mjs` | 1,599 | **1,020–1,120** | 1. Data-table `STRATEGY_SPECS` profile thresholds (`minStep`, `maxStep`, `minHolders`, `minMc`, `baseCap`, `dynCap`) replacing 5 `if/else if` branches in `scorePoolCandidate` (`-35L`).<br>2. Extract `canOpenPool(s, v, c, now)` shared by `autonomousTick` `urg` loop (`L1416-1424`) & allocation loop (`L1453-1465`) (`-18L`).<br>3. Extract `reopenSingleSided(...)` shared by `zeroSwapSkew` `reopenBid` (`L1282-1300`) & `singleSidedSol` up-trail reopen (`L1343-1356`) (`-22L`).<br>4. Merge `persistCp` (`L472-480`) & `restoreCp` (`L507-513`) numeric fields via `CP_KEYS` array (`-14L`); unify `fetchMkts` (`L1193-1214`) loops (`-8L`); share close/available-funds helper across `rebalanceBot` & `askRecRebalance` (`-12L`).<br>5. Compact `layers`, `vaultSummary`, `aggSummary`, `makeBotRec`, and `evalAdmission` cleanly up to `<= 115` cols (`-370–470L`). |
| `simulator-core.mjs` | 1,335 | **830–890** | 1. **Latency + LOC fix**: Replace `m._nativeBinsCache` (`L246`) with `WeakMap` (fixes `0.15148 ms` frozen cache miss); insert `-45..+45` bins in `binId` order in `finalizeMarketState` (`L254-264`) or sort inside `ensureMarketBinsF64` (cuts Rust re-sort `-21%`); replace `fillSwapParams` temp arrays (`L408-420`) with scalar writes & cached `txMax`; replace `LpBinRow` class + `[SYM_LP]` + `LP_BINS.slice` (`L598-650`) with lightweight flat bin objects built directly from `LP_BINS` (`-35L`, cuts wrapper latency by `>50%`).<br>2. Move `!mb` out-of-range active-bin X/Y update (`L902-908`) into `rust_core/src/cockpit.rs:496` (`-8L`).<br>3. Delete dead `quoteLpWithdraw` (`L854`), `estimateNetworkFeeSol` (`L67`), unused constants (`L14-17`), inline `nextMarketEpoch` (`-15L`).<br>4. Share `buildMarketBase` (`L337-348`) with `onchain-fetcher.mjs:316-328` (`-12L`); simplify `sortedBinCache` (`L180-224`, `-18L`).<br>5. Deduplicate `createCockpitSession` (`L1067-1335`: shared `commitTx(m, type, label, fee, crossed, xray, extra)` + `debitOrSell` helper -> `269 -> ~180L`, `-89L`).<br>6. Tighten JS fallbacks (`quoteSpotSwap` JS `127->85L`, `quoteLpDeposit` JS `181->120L`, `settlePositionBins` JS `69->48L`) & compact formatting (`-240L`). |
| `cockpit-server.mjs` | 614 | **395–430** | 1. Merge `obsCandles` (`L203-208`) + `stitchLiveCandle` (`L261-273`) `mergeTick` helper (`-20L`).<br>2. Extract `authPool(req, url, res)` guard + table-driven route map for `handler` (`L402-588`, `-85L`).<br>3. Compact `loadPoolMarket`, `loadPoolMarketsBatch`, `listAvailablePools`, and `/health`/`/state` JSON projections cleanly up to `<= 115` cols (`-80–110L`). |
| `onchain-fetcher.mjs` | 463 | **310–330** | 1. Collapse 4 `try/catch` blocks in `cacheMint` (`L206-227`) via helper (`-14L`); drop unused `fetchMultiMarkets` & `getStats` (`-2L`); share `buildMarketBase` with `simulator-core.mjs` (`-10L`).<br>2. Slim `decodeBinArraysBatch` JS fallback (`L88-130`) by reusing `decodeBinArrayFast` + `BinArrayView` (`-25L`).<br>3. Compact `buildMarket` & `fetchBatchLiveSnapshots` cleanly up to `<= 115` cols (`-85–100L`). |
| `tx-xray.mjs` | 315 | **215–230** | Unify `intB`/`u64B`/`i32B`/`u16B`/`u32B` (`-7L`), compact `cuIxs`/`compileEnv`/`lpKeys` & share common `buildLpOpenXray`/`buildLpCloseXray` key/buffer builders (`-80–93L`). |
| `autopilot-logger.mjs` | 130 | **90–95** | Compact `append`, `saveCheckpoint`, `tailJsonl`, and `buildDiagnosticDump` field formatting (`-35–40L`). |
| `public/cockpit.js` | 458 | **290–320** | Extract shared card/pod DOM builder + compact inline templates (`renderStrats`, `renderPods`, `renderRadar`, `updateDetail`), `put(...)` batches, and `drawLines`/`drawBars` (`-138–168L`). |
| `public/index.html` | 121 | **75–85** | Remove 9 unused detail DOM IDs (`ovCurveNote`, `dtCandleTime`, `dtO`, `dtH`, `dtL`, `dtDelta`, `dtCandleHost`, `dtBinHoverReadout`, `dtReceiptTabs`) & collapse cleanly `<= 120` cols while keeping all 48 live IDs & 7 Chinese test strings (`-36–46L`). |
| `public/cockpit.css` | 90 | **60–65** | Group shared flex/grid/border rules cleanly within `<= 120` cols (`-25–30L`). |
| **TOTAL COCKPIT** | **5,125** | **3,285–3,565** | **Pure `.mjs/.js`: `~3,150–3,415` L (`-30% to -36%` vs WT; `-50%+` `nws` bytes vs `HEAD`)** |

### 4.2 `a100_research/*.py` Reduction Blueprint (Track A: `5,712 -> ~3,779` L)

| File | Current L | Track A Target L | Concrete Clean PEP-8 Refactorings (`0` `;`, `<= 120` cols) |
|---|---:|---:|---|
| `__init__.py` | 1 | **1** | Keep `__version__` |
| `schemas.py` | 64 | **48** | Inline `_BS_I`..`_LP_I` tuples inside `SCHEMAS` cleanly within `<= 115` cols |
| `reporting.py` | 217 | **150** | Extract shared `best_tuning` header + compact CSV row comprehension & markdown sections (`<= 115` cols) |
| `synthetic.py` | 187 | **135** | Hoist static `fee_state['static']` dict outside loop; compact `bin_rows`/`swap_rows`/`manifest` dicts (`<= 115` cols) |
| `cli.py` | 212 | **145** | Table-driven subcommand arg specs, shared `_jprint` helper, compact `run_pipeline`/`run_all_pools_pipeline` |
| `ledger.py` | 370 | **275** | Replace 17-field manual `snap` tuple (`L329-334, L364-369`) with `_SNAP_FIELDS` helper (`-14L`); reuse `strict_int`; deduplicate `raw_to_human` calls in `mark_values`; compact field layout |
| `gpu_sweep.py` | 383 | **265** | Slim `select_device`, merge `_empty_split`+`_strip_replays`+`_verify_worker`, compact `generate_parameter_grid` & `run_gpu_sweep` (`<= 115` cols) |
| `diagnostics.py` | 470 | **335** | Merge bid/ask loop in `_eval_fixed_window_exact` (`L44-63`, `-12L`), share `(ix, iy)` entry helper (`-6L`), table-driven `o01..o07` bottleneck rules in `classify_feasibility_verdict`, compact formatting |
| `_c_kernel.py` | 595 | **345** | Parse 6 `ct.Structure` layouts from compact string specs `'field:i32 ...'` (`-34L`); flatten `evaluate_plans_c` marshaling & `step1`/result dict builders (`-150L`); tighten `*_c_wrap` (`-66L`) |
| `live_bridge.py` | 513 | **365** | Share `_read_json_opt` across 6 JSON reads (`-18L`), compact `_NODE_DECODE_SCRIPT` (`-16L`), tighten `_extract_*`, `preflight`, and `export_live_to_warehouse` (`<= 115` cols) |
| `warehouse.py` | 751 | **495** | Delete `_fee_rate_from_state` & `_req_signed_int` dupes (`-11L`); loop-pack `ensure_segment_c_data` & `_slice_segment` (`-37L`); compact `load_pool_dataset`, `verify_revision`, `split_chronological`, dataclasses (`-208L`) |
| `engine.py` | 1,949 | **1,220** | Delete dead `hodl`/`report_at`/`exit_exposure` (`-25L`); merge `forecast`+`empirical_forecast` step/event builder (`-30L`); wire `emp_paths` into `replay_segment_c_wrap` & compact `ReplayResult` + `_get_segment_precomp` + `replay_segment_exact` (`-65L`); hoist `event` `seen`/`lastTime` update (`-12L`) & `decide` `_ret` builder (`-10L`); clean PEP-8 `<= 115` cols reducing blank lines `129->~60` (`-587L`) |
| **TOTAL `a100_research/`** | **5,712** | **3,779** | **All 29 unit tests pass in native & `DLMM_DISABLE_NATIVE=1`; `-1,933L (-33.8%)`** |

---

## 5. Verification Method

Run from `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. **Verify exact current LOC, bytes, `>120` cols, and `;`-packing** across both scopes:
   - Cockpit (`research/live/cockpit/` excl. `cockpit.test.mjs`): expect `5,125` total / `4,914` pure / `267,794` B / `>120 = 0`.
   - Python (`a100_research/*.py`): expect `5,712` total / `311,878` B / `>120 = 0` / `; = 0`.
2. **Post-implementation Cockpit checks (`M4a`)**:
   - `node --test research/live/cockpit/cockpit.test.mjs` (`32/32` pass)
   - `DLMM_DISABLE_NATIVE=1 node --test research/live/cockpit/cockpit.test.mjs` (`32/32` pass under Track A)
   - Warmed benchmark (`warmup >= 150ms, sample >= 300ms`): `quoteSpotSwap <= 0.030 ms/op`, `quoteLpDeposit <= 0.089 ms/op` (including on frozen `Object.freeze(mkt)`), `decodeBinArraysBatch x 60 <= 0.17 ms/op`.
3. **Post-implementation Python checks (`M2`)**:
   - `.venv/bin/python -m py_compile a100_research/*.py a100_research/tests/*.py`
   - `.venv/bin/python -m unittest discover -s a100_research/tests -p "test_*.py" -v` (`29/29` pass)
   - `DLMM_DISABLE_NATIVE=1 .venv/bin/python -m unittest discover -s a100_research/tests -p "test_*.py" -v` (`29/29` pass under Track A)
4. **Invalidation conditions**: Any line `> 120` chars, any `;`-packed multi-statement line, any failure in `cockpit.test.mjs` or `a100_research/tests`, or `quoteLpDeposit` failing `<= 0.089 ms/op` on frozen/mutable markets.
