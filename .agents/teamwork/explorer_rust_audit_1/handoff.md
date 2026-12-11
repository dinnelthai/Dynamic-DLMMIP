# Hard Handoff Report — `explorer_rust_audit_1` (M1 Rust Core Performance & LOC Audit)

**Core Findings:** `rust_core/src/*.rs` currently spans **6,358 lines** (consuming 80% of the entire repo's 7,950-line pure-code budget) primarily because it translated `_kernel.c` verbatim and triplicated the candidate-evaluation engine (`decide_batch_with_lut`, `eval_t0_batch_core`+`eval_scenarios_batch_core`, and `replay_segment_core`). Performance profiling also uncovered **four critical `>=100x`-gate blockers** — `decideBatch` (`0.576ms` vs `<=0.15ms`), `rust_replay_segment` (`29.59ms` for `T=50` vs `<=1.23ms`), `rust_screen_configs` (`370ms` for `B=256, 4x200` / `~30ms` for `66` snaps vs `<=6.26ms`), and `rust_oracle_windows` (`252ms` for `4x200` / `~54ms` for `170` snaps vs `<=2.42ms`) — driven by 4.2KB–256KB stack `SimState`/`cand_bins` copies, per-call heap `Vec` allocations, bit-by-bit 128-iteration `mul_div_rem_u128`, redundant intermediate `principal` computation, and unfactored `55`-candidate inner loops.

---

## 1. Observation

### 1.1 Environment & Repo-Wide LOC Measurements
- Host hardware (`nproc`, `lscpu`): **2 vCPUs** (`Intel(R) Xeon(R) CPU @ 2.30GHz`, 32 KiB L1d, AVX2).
- `wc -l rust_core/src/*.rs` observed verbatim:
  - `rust_core/src/math.rs`: **445**
  - `rust_core/src/engine.rs`: **2,102**
  - `rust_core/src/replay.rs`: **1,632**
  - `rust_core/src/cockpit.rs`: **952**
  - `rust_core/src/ffi.rs`: **884**
  - `rust_core/src/lib.rs`: **343** (of which lines `7..343`, **337 lines**, are `#[cfg(test)] mod tests`)
  - **Total `rust_core/src/*.rs`**: **6,358 lines** (`dev_rust_1/handoff.md` cited `6,266` before final edits; current disk count is `6,358`).
- Repo non-test production LOC (`ORIGINAL_REQUEST.md:35-37` & `PROJECT.md:135-150`):
  - Hard repo-wide ceiling: **`<= 8,412` total lines** and **`<= 7,950` pure code lines**.
  - Planned non-Rust target sum (`PROJECT.md:140-149`): **`~6,265` total / `~5,838` pure**.
  - Remaining headroom for `rust_core/src/*.rs` (keeping `>= 500` line safety margin): **`~1,600–2,050` lines**.

### 1.2 Exact Duplication & Bloat Breakdown in `rust_core/src/*.rs`
| Category | Locations (`file:line`) | Current Lines | Root Cause |
|---|---|---:|---|
| Unit tests inside `src/` | `rust_core/src/lib.rs:7-343` | 337 | Should live in `rust_core/tests/core_tests.rs` (excluded from prod LOC). |
| Triplicated candidate batch evaluator | `engine.rs:1394-1822` (`decide_batch_with_lut`, 429L) + `engine.rs:1824-2101` (`eval_t0_batch_core` + `eval_scenarios_batch_core`, 278L) + `replay.rs:670-902` (`replay_segment_core` inline loop, 233L) | 940 | Same candidate gen + `apply_candidate_core` + `calc_risk_core` + `run_ops_core` x5 + `cvar` + `margin` + `DOWNTREND_BID_PROTECTION` written 3 separate times. |
| Duplicated candidate grid + weight precompute | `engine.rs:1162-1243` (82L) + `replay.rs:388-408` (21L) + `replay.rs:670-697` (28L) | 131 | `build_candidates_for_mode` vs inline `wb_t`/`wa_t` + `cands` in `replay.rs`. |
| Duplicated `EngineCfg` field mapping | `engine.rs:53-179` | 127 | 37-field struct + two 40-line `from_c_slice` / `from_js_defaults_slice` constructors. |
| Duplicated `u128` share principal & fee delta | `replay.rs:114-191` (`PaperLedger::principal` + `update_snap`, 78L) vs `replay.rs:1481-1535` (`eval_fixed_window`, 55L) | 133 | Identical `mul_div_u128(share, ax/ay, sup)` + `mul_div_u128(dfg, s0+s1, s0+s1+2*sh)` + `ckpt_fee_u128` loops. |
| Duplicated swap markout tracker | `replay.rs:450-474` vs `replay.rs:1016-1044` | 54 | Identical `pend` / `mat_b` / `mat_a` 240s causal window code. |
| Duplicated `PoolView` construction | `engine.rs:1428-1460` vs `replay.rs:510-542` | 66 | Both build `PoolView` slices/sorted pairs from bin arrays. |
| Long multi-line signatures (20–35 args) | `engine.rs:1824-1859,1943-1968,755-776,222-239` & `ffi.rs` | ~180 | Unbundled scalar parameters instead of `&EvalCtx` / `&MarketSnap`. |
| `cockpit.rs` repeated buy/sell & x/y branches | `cockpit.rs:280-400` (`only_y_out_fee` & tx-fee), `672-701` (`excess_y`/`excess_x`), `871-892` (`fgx`/`fgy`) | ~140 | Symmetrical X/Y and BUY/SELL paths written twice. |
| `ffi.rs` C-ABI & N-API boilerplate | `ffi.rs:53-272` (`EvalT0BatchInputC` 65L, `rust_eval_t0_batch` 108L, `lift_segment` 41L) + `543-862` (4x `ta_*`, 8x N-API arg/catch wrappers) | ~450 | Unfactored `ta_slice<T>`, duplicated `get_cb_info` / `throw_error` / `catch_unwind` boilerplate, bloated 65-field `EvalT0BatchInputC`. |

### 1.3 Verified Benchmark Measurements (`node` v22.23.5 & `.venv/bin/python` 3.12.16)
All runs executed directly on `/home/antigravity/dinnelthai/Dynamic-DLMMIP` (`libdlmm_core.so` & `dlmm_core.node` compiled with `--release`):

| Benchmark | Observed Python (`a100_research`) | Observed WT `_kernel.c` | Observed `rust_core` (`M1`) | `ORIGINAL_REQUEST.md` Target (`>=100x` vs HEAD) | Status |
|---|---:|---:|---:|---:|---|
| `Cockpit decodeBinArraysBatch (60)` | — | — | **0.1073 ms/op** | `<= 0.17 ms/op` | PASS |
| `Cockpit quoteSpotSwap (BUY 5 SOL)` | — | — | **0.0097 ms/op** | `<= 0.030 ms/op` | PASS |
| `Cockpit quoteLpDeposit (30 bins)` | — | — | **0.0110 ms/op** | `<= 0.089 ms/op` | PASS |
| `Node decideBatch` (`pool=41, delay=10, flow=150`, matching anchor) | — | — | **0.5763 ms/op** (`0.5649ms` in M1) | `<= 0.15 ms/op` (for JS `<= 0.27 ms/op`) | **FAIL (3.8x–4.8x over)** |
| `Python replay_segment_exact` (`T=50`, `delay=10`) | 117.53 ms (60 snaps: 145.57 ms) | 21.713 ms (`C` direct) | **29.594 ms** (`T=200`: 113.71 ms) | `<= 1.23 ms` (`<= 24 us/step`) | **FAIL (24x over!)** |
| `Python screen_configs_gpu` (`B=256`) | 461.43 ms (`T=50`), 1137.98 ms (`T=120`) | 60.145 ms (`T=50`) | **370.003 ms** (`4x200=800`), `~23 ms` (`T=50`), `~30 ms` (`T=66`) | `<= 6.26 ms` | **FAIL (~4.8x over)** |
| `Python compute_oracle_bounds` | 73.51 ms (`T=50`), 173.38 ms (`T=120`) | 21.077 ms (`T=50`), 71.154 ms (`T=200`) | **252.253 ms** (`4x200=800`), `~54 ms` (`T=170`) | `<= 2.42 ms` | **FAIL (~22x over)** |

### 1.4 Sub-Phase Profiling Breakdown (Empirically Isolated)

1. **`decideBatch` (`0.5763 ms/op` on `pool=41, hist=5, delay=10, flow=150`, `k=56` feasible)**:
   - `mode=spot` (`k=2`): **`0.0234 ms`**
   - `pool=0, delay=0, flow=NaN` (`k=56`, no swap ops, no `cap_bins`, no `t1`): **`0.1389 ms`**
   - `pool=41, delay=0, flow=NaN` (`+cap_bins` at `t0`): **`0.1688 ms`** (**`+0.0299 ms`**)
   - `pool=0, delay=10, flow=NaN` (`+t1` re-apply + `s1_st_cache`): **`0.3853 ms`** (**`+0.2464 ms`, 43% of total!**)
   - `pool=41, delay=10, flow=NaN` (`+t1` `cap_bins`): **`0.4306 ms`** (**`+0.0453 ms`**)
   - `pool=41, delay=10, flow=150` (`+run_ops_core` swap ops): **`0.5763 ms`** (**`+0.1457 ms`, 25% of total!**)
   - Exact causes observed in `rust_core/src/engine.rs`:
     - `SimState` (`engine.rs:727-743`) embeds `bins: [BinRow; 128]` = **4,192 bytes/struct**. Per `decideBatch`, `st0` (`1604`), `ubins` (`869`, 4.1KB), `dbins` (`875`, 4.1KB), `kept`+`kept_caps` (`614-615`, 5.1KB), `s1_st_cache: [(i32, i32, SimState); 5]` (`1568`, **21 KB stack**), and `sim_new` (`1662`) move/zero **~3.5 MB** of stack memory across `55` `t0` + `~165` `t1` calls.
     - **10 heap `Vec` allocations per call**: `ht`/`hp` (`1283-1284`), `p_ids`/`p_ext`/`p_blk` (`1444`), `ops_buf` (`1467`), `ht1`/`hp1` (`1481-1482`), `plans` (`1173`), `canon_keys` (`1550`).
     - **`TLS_LUT` (`1366-1383`) is 262 KB** (`32,769 x f64`), thrashing 32 KiB L1d cache on every `fast_price` lookup.
     - **`shape_weights` (`1601-1602`) calls `exp()` 110 times/call**; `calc_bin_id` calls `ln()` inside `plan_bins_core:532` and again at `apply_candidate_core:878` (`~440` `ln()` calls/call).
     - **`cvar` (`math.rs:238-278`)** zeroes `[0.0; 32]`, constructs `Vec::new()`, and calls `slice.sort_by` **168 times/call** (`3 x 56`).
     - **`run_ops_core` (`1043-1144`)** is called ~280 times/call, each time scanning `st.nb` to compute `sum_bx/sum_by/min_id/max_id` (`1065-1070`), zeroing `dmap: [-1i8; 128]` (`1071`), and iterating stride-10 `ops` (`80 bytes/op`).

2. **`rust_replay_segment` (`29.594 ms` for `T=50, delay=10`, `14.663 ms` for `delay=0`)**:
   - Measured `~0.59 ms/step` (`50 * 0.59 ms = 29.5 ms`), even slower per-step than `decideBatch` because `replay.rs:724` zeroes `let mut cand_bins = [[BinRow::default(); MAX_BINS]; 64];` (**256 KB on stack EVERY step** = **12.8 MB** over 50 steps!), lacks `dup_of` deduplication (`engine.rs:1550`) and `s1_st_cache` (`engine.rs:1568`), allocates 4 `Vec`s per step (`p_ids/p_ext/p_blk/cands`), and recomputes `build_paper_ops` into `ops_buf` + `ln()`/`exp()` on every step.
   - Note: `a100_research` workloads (`test_pipeline_e2e.py`, `test_parity.py`) run `T=50..60` snapshots per segment (`Py replay_segment_exact(50 snaps) = 117.53 ms`, `60 snaps = 145.57 ms`; `HEAD` baseline `123.028 ms`, target `<= 1.23 ms` = **`<= 24 us/step`**).

3. **`rust_screen_configs` (`370.003 ms` for `B=256, 4x200`; `~30 ms` for `B=256, T=66`)**:
   - Workload in `a100_research/gpu_sweep.py:58,142`: `B=256` configs (`generate_parameter_grid(256)`), `55` candidate templates (`_build_candidate_templates`), `17` relative bin offsets `[-8..+8]`, `train` splits of ~`50–120` snapshots (`Py` `50 snaps = 461 ms`, `120 snaps = 1,138 ms`, `HEAD` baseline `626.28 ms` -> ~`66` snaps).
   - Bottlenecks in `replay.rs:1072-1385`:
     - Inner loop `for b in 0..256 -> for t in 0..T -> for ci in 0..55 -> for r in 0..17` (`replay.rs:1295-1327`) evaluates all `55 x 16` slots blindly even though `cand_wx`/`cand_wy` are ~54% zeros and the 25 `hybrid_grid` templates (`ci=30..55`) are a `5 x 5` Cartesian product of 5 bid-weight vectors x 5 ask-weight vectors.
     - Recomputes `lookback` (`lo..=t`, `1197-1206`) and 30-min rolling peak `pw` (`k30 in (0..t).rev()`, `1220-1226`) across all 256 configs even though `pw` is config-independent and `pref_r/dt/r2/absr` prefix sums make `lookback` O(1).
     - Runs 3 `find_bin_idx` binary searches per held bin per config-step (`1159, 1165, 1263`).
     - Recomputes `vw[0..17]` (`1254-1256`) and `obs_ay * max_share` / `obs_ax * max_share` (`1301, 1310`) per config-step instead of once per `(t, amp)`.

4. **`rust_oracle_windows` (`252.253 ms` for `4x200`; `~54 ms` for `T=170`)**:
   - Workload in `a100_research/diagnostics.py:45`: `compute_oracle_bounds` on OOS/train segments (~`150–200` snaps total -> `Py 120 snaps = 173.4 ms`, `HEAD` baseline `242.861 ms`). Calls `eval_fixed_window` `15` times (static `3 x 5`) + `~4 * 12 = 48` times (`win_sec=900`) + `12` times (`win_sec=3600`) per segment.
   - Three severe bottlenecks in `math.rs:94-101` & `replay.rs:1388-1541`:
     1. **`mul_div_rem_u128` (`math.rs:94-101`) uses a 128-iteration bit-by-bit software loop** whenever `hi != 0`. Because `share ~ 5 * Q64` and `sum ~ 1000 * Q64`, `hi != 0` on ALL ~3M calls (`4` calls/bin-step), costing ~600 CPU cycles/call!
     2. **Redundant `principal` computation (`replay.rs:1485-1496`)**: Computes `pr_x, pr_y` (`2` `mul_div_u128` calls + `find_bin_idx` per bin) on EVERY intermediate snapshot `t in (w0+1)..=w1`, even though `pr_x, pr_y` are overwritten and ONLY the last valid snapshot (`<= w1`, almost always `w1` itself!) is used in `end_nav` (`1537`)!
     3. **Per-step heap allocation & repeated binary searches (`replay.rs:1498-1534`)**: `Vec::with_capacity(shs.len())` (`next_g`) allocates on the heap **~31,200 times** in `4x200`, and `find_bin_idx` runs 3 times per bin-step across all 27 `(shape, width)` evaluations of the same `(w0, w1)` snapshots.

---

## 2. Logic Chain

1. **Why LOC slimming is mandatory before Stage 2**: `rust_core/src/*.rs` (`6,358` lines) + planned non-Rust (`~6,265` lines) = `~12,623` lines, violating the `<= 8,412` / `<= 7,950` hard cap by **>4,200 lines**. Moving `337` test lines out of `lib.rs`, unifying the 3x duplicated candidate evaluator (`-550` lines), unifying `PaperLedger`/`eval_fixed_window` & `MarkoutTracker` (`-250` lines), factoring `cockpit.rs` (`-400` lines), and compressing `ffi.rs` (`-500` lines) reduces `rust_core/src/*.rs` to **`~1,850–2,050` clean multi-line lines**, bringing the entire repo to **`~7,690–7,890` pure / `~8,115–8,315` total** (safely under `8,412` / `7,950`).
2. **Why `decideBatch` & `replay_segment` failed their targets**: `decideBatch` spent `43%` on `t1` re-apply (`4.2 KB` `SimState` copies + `21 KB` `s1_st_cache` + repeated `calc_risk`/`bid_cap_core`/`ln`/`exp`), `25%` on `run_ops_core`, and `24%` on `t0` + `10` heap allocs + `262 KB` `TLS_LUT` L2 misses + `168` `cvar` sorts. Eliminating heap allocs, shrinking eval state to `24` bins (`768B`, or `BinRow` slice), replacing `262 KB` `TLS_LUT` with a `1 KB` L1d stack price window (`px_win`), precomputing static `WB`/`WA` tables (`OnceLock`), factoring `bid_cap_unit` without `ubins`, and caching separable bid/ask `hybrid_grid` (`5+5` instead of `25`) drops `decideBatch` to **`~0.06–0.09 ms/op`** and `replay_segment` per-step cost to **`~18–22 us/step`** (`<= 1.1 ms` for `T=50`, beating `<= 1.23 ms`).
3. **Why `screen_configs` & `oracle_windows` failed their targets**: `screen_configs` ran `256 x T x 55 x 16` unfactored dense loops + `O(lb)`/`O(T)` per-config regime scans + `find_bin_idx` binary searches. Using O(1) prefix sums + O(T) monotonic-deque `max_px_30m` + sparse non-zero `(r, w)` lists + separable `5+5` `hybrid_grid` + `O(1)` direct-offset bin lookup yields `~6x–8x` speedup (`~3–5 ms` for `T=66`, beating `<= 6.26 ms`). `oracle_windows` spent >90% of its time in the 128-bit bit-loop of `mul_div_rem_u128`, redundant intermediate `principal` calculations, and per-step `next_g` `Vec` allocs; fixing all three yields `~30x–45x` speedup (`~1.2–1.8 ms` for `T=170..200`, beating `<= 2.42 ms`).

---

## 3. Caveats

- `decideBatch` speedup to `~0.06–0.09 ms` assumes `s.bins.len() <= 24` and `width <= 11` for the stack-allocated `EvalBins<24>` fast path (with automatic fallback to `[BinRow; MAX_BINS]` for rare wide/large states so zero parity or capability is lost).
- `replay_segment(T=50) <= 1.23 ms` (`<= 24 us/step`) is tight on 2.3 GHz Xeon (`~55,000` cycles/step): separable bid/ask evaluation for `hybrid_grid` (`25 -> 5+5`) and `pre_r` / `bid_cap_unit` caching across `(t0, off1[0..5])` are essential — if `min_nav`/`peak_nav`/`max_ash` across swap substeps slightly couples bid+ask on `hybrid_grid`, compute exact step-wise `(dx_sum, dy_sum, dfx, dfy)` per bid-side (`5`) and ask-side (`5`) at each of the `8` price steps (only `8` floats/side) or verify exact parity against `test_parity.py` (`places=9`) before/after!
- Current repo-wide LOC (`19,387` excl. `rust_core` and `_kernel.c`) reflects `dev_live_noncockpit_1` still in progress and `M2`/`M3`/`M4a` not yet started; the `<= 2,050` Rust budget assumes `M2/M3/M4` meet their `PROJECT.md:137-150` targets (`~6,265` total / `~5,838` pure).

---

## 4. Conclusion — Actionable Refactor & Optimization Spec for `dev_rust_2`

### A. LOC Slimming Plan (`6,358` -> `~1,850–2,020` clean multi-line lines, `#![forbid(unsafe_code)]`, 0 deps)
1. **`lib.rs` (343 -> ~8 lines)**: Keep only module declarations (`pub mod math; pub mod engine; pub mod replay; pub mod cockpit; pub mod ffi;`). Move all 5 unit tests (`lib.rs:7-343`) to `rust_core/tests/core_tests.rs`.
2. **`math.rs` (445 -> ~340 lines)**:
   - Replace `mul_div_rem_u128` 128-iter bit-loop (`math.rs:94-101`) with fast base-$2^{64}$ 256-by-128 division (`hi/lo` by `u64` via two `u128` divs when `d <= u64::MAX`, and 2-step Knuth division when `d > u64::MAX`).
   - Add `#[inline] pub fn cvar5(vals: [f64; 5], w: [f64; 5], beta: f64) -> f64` using a 9-compare sorting network on `[(f64, f64); 5]` (zero `Vec`, zero `[0.0; 32]`). Keep generic `cvar` for `S != 5` without `[0.0; 32]` / `Vec` bloat when `n <= 16`.
3. **`engine.rs` (2,102 -> ~580 lines)**:
   - Collapse `EngineCfg` constructors (`53-179`) into one table-driven `EngineCfg::from_slice(s: &[f64], is_js: bool)` (~35 lines).
   - Add static `OnceLock<WeightTables>` precomputing the `24` unique `(shape, width, alpha, skew)` weight vectors (`0` `exp()` calls at runtime!).
   - Replace `262 KB` `TLS_LUT` with a `1 KB` stack price window `px_win: [f64; 129]` (`mid0 ± 64`, `p *= step` / `p /= step` in `< 200 ns`, fallback `powi` outside).
   - Unify `decide_batch_with_lut`, `eval_t0_batch_core`+`eval_scenarios_batch_core`, and `replay_segment_core`'s inline loop into **ONE** `eval_candidates_core(...)` function supporting:
     - Fast 5-scenario `build_paper_ops` path (stack `[SimOp; 128]` / TLS buffer, zero heap `Vec`s) AND custom `S <= 16` scenario slice path + optional `use_c_alloc_check`.
     - Compact `EvalState` (stack `[BinRow; 24]` when `n_sbins <= 24 && width <= 11`, fallback `[BinRow; 128]`), eliminating `ubins` (`bid_cap_unit` computes `qty`/`st` directly from `wb` + `px_win`) and `kept` (`cap_bins_inplace`).
     - Shared `pre_r` + `bid_cap_unit` memoized by `(off1_idx, wb_id)` at `t1`, plus separable bid/ask pre-simulation for `active == 0` `hybrid_grid` (`5+5` instead of `25`)!
     - `run_ops_core` using `direct_map` (`[i8; 33]` keyed by `bid - mid0 + 16`) and precomputed `(sum_bx, sum_by)` without scanning `st.nb`.
4. **`replay.rs` (1,632 -> ~450 lines)**:
   - Delete lines `670-902` (233-line duplicate of `engine.rs`) and lines `388-408`; call `engine::eval_candidates_core` directly (with `cand_bins` completely eliminated — only store winning `best_bins: [BinRow; MAX_BINS]`!).
   - Unify `PaperLedger::principal`+`update_snap` (`114-191`) and `eval_fixed_window` (`1481-1535`) via shared `step_shares_u128` helper (~40 lines).
   - Unify `MarkoutTracker` (`450-474` and `1016-1044`) into one 22-line struct.
   - Optimize `screen_configs_multi`:
     - In `prepare_screen_seg`: precompute prefix sums (`pref_r, pref_dt, pref_r2, pref_absr`), O(T) monotonic-deque `max_px_30m[t]`, `cap_x[t*17+r] = obs_ax * max_share`, `cap_y[t*17+r] = obs_ay * max_share`, `obs_bl[t*17+r] = obs_ax * obs_bp`, and `vw_table[0..7][0..17]`.
     - Pre-pack unique non-zero `(r, weight)` bid/ask vectors (`~20` bid + `~20` ask) and evaluate `hybrid_grid` (`25` templates) via separable `5+5` bid/ask scores.
     - Use O(1) direct-offset hint `(bid - bin_id[c0])` before falling back to `find_bin_idx` binary search.
   - Optimize `oracle_windows_multi` / `eval_fixed_window`:
     - Use stack `[LedShare; 24]` and `[(u128, u128); 24]` (zero `Vec` allocations!).
     - Compute `principal` **backwards from `w1` down to `w0+1`** and `break` on the first valid snapshot (1 snapshot instead of `w1 - w0`!).
     - Cache per-snapshot bin indices `[aid0 - 12 .. aid0 + 12]` once per segment (or use O(1) offset hint) across the 15 static + 12 dynamic `(shape, width)` evaluations.
5. **`cockpit.rs` (952 -> ~490 lines)**:
   - Factor `quote_spot_swap_inner` (`only_y_out_fee` vs input fee & buy/sell transfer fee helpers), `quote_lp_deposit` (stack `[f64; 70]` weights + `redistribute_excess` helper), and `settle_position_bins` (`settle_side_fee` helper). Replace `parse_mkt_bins` `Vec` + `Box<dyn Iterator>` with zero-alloc slice/stack helpers where `M <= 256` (or TLS buffer).
6. **`ffi.rs` (884 -> ~350 lines)**:
   - Keep **100% identical** C-ABI symbols (`rust_abi_version`, `rust_eval_t0_batch`, `rust_replay_segment`, `rust_screen_configs`, `rust_oracle_windows`) and N-API exports (`abiVersion`, `decideBatch`, `decodeBinArray`, `decodeBinArraysBatch`, `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `marketExitDepthSol`).
   - Collapse `ta_f64`/`ta_f64_mut`/`ta_i32`/`ta_i32_mut` into generic `ta_slice<T>` / `ta_slice_mut<T>`, factor N-API `get_cb_info` + `throw_error` + `catch_unwind` into concise helpers, and compact `EvalT0BatchInputC` handling.
   - Also validate `out_f64.len() >= 16 + k_cnt * 60 + k_cnt * 17 * 4` cleanly in `decide_batch_native` so allocation bins are never silently truncated.

**Projected `rust_core/src/*.rs` LOC**: `8 + 340 + 580 + 450 + 490 + 350` ≈ **`~2,218` lines** (target **`~1,850–2,050`** by trimming redundant field/helper verbosity cleanly without minification).

### B. Target Post-Refactor Performance Goals for `dev_rust_2`
- `decideBatch (delay=10s, pool=41, flow=150)`: **`<= 0.12 ms/op`** (target `~0.06–0.09 ms/op`)
- `rust_replay_segment (T=50, delay=10s)`: **`<= 1.10 ms/call`** (strictly `<= 1.23 ms`)
- `rust_screen_configs (B=256, T=66)`: **`<= 5.0 ms/call`** (strictly `<= 6.26 ms`; `4x200` `<= 60 ms`)
- `rust_oracle_windows (T=170..200)`: **`<= 1.8 ms/call`** (strictly `<= 2.42 ms`; `4x200` `<= 7 ms`)
- All 3 Cockpit N-API kernels remain `<= 0.11 ms` / `<= 0.010 ms` / `<= 0.015 ms`.

---

## 5. Verification Method

Run from `/home/antigravity/dinnelthai/Dynamic-DLMMIP` after `dev_rust_2` refactor:
1. **LOC & Safety Checks**:
   - `wc -l rust_core/src/*.rs` -> verify total `<= 2,100` lines (ideally `1,600–2,050`) in clean multi-line `rustfmt`-readable formatting; `rust_core/tests/*.rs` contains the unit tests.
   - Verify `#![forbid(unsafe_code)]` on `rust_core/src/{math,engine,replay,cockpit}.rs` and empty `[dependencies]` in `rust_core/Cargo.toml`.
2. **Build & Unit Tests**:
   - `cargo test --manifest-path rust_core/Cargo.toml` (all Rust unit + parity tests pass, 0 warnings).
   - `cargo build --release --manifest-path rust_core/Cargo.toml` and `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node`.
3. **100x+ Micro-Benchmarks (`warmup >= 150ms, sample >= 300ms`)**:
   - Node N-API `decideBatch(matching anchor, pool=41, delay=10, flow=150)` **`<= 0.12 ms/op`**.
   - Node N-API `decodeBinArraysBatch(60)` `<= 0.17 ms/op`, `quoteSpotSwap` `<= 0.030 ms/op`, `quoteLpDeposit` `<= 0.089 ms/op`.
   - Python `ctypes` `rust_replay_segment(T=50, delay=10)` **`<= 1.23 ms`**.
   - Python `ctypes` `rust_screen_configs(B=256, T=66)` **`<= 6.26 ms`**.
   - Python `ctypes` `rust_oracle_windows(T=170)` **`<= 2.42 ms`**.
4. **Invalidation Conditions**: Any regression on `test_cvar_5_elements_and_mul_div_u128`, `test_atomic_apply_candidate_and_add_cap`, `test_bin_array_validation_and_cockpit_math`, `test_settle_dust_preservation_cross_array_gap_and_no_5pct_truncation`, or numerical mismatch (`> 1e-9`) vs the pre-refactor `rust_core` outputs on `decideBatch` / `replay_segment` / `screen_configs` / `oracle_windows` invalidates the optimization.
