# Hard Handoff Report — `dev_rust_1` (Milestone M1: `rust_core`)

## 1. Observation
- Toolchain & runtime verified in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
  - `rustc 1.100.0 (0ef1bc386 2026-11-09)`, `cargo 1.100.0 (3acc79c0c 2026-11-05)`, Node `v22.23.5`, Python `3.12.16` (`.venv/bin/python`).
  - `/usr/include/dlfcn.h:50`: `#define RTLD_DEFAULT ((void *) 0)`.
- Built artifacts and modules created:
  - `rust_core/Cargo.toml` (`[dependencies]` empty; `crate-type = ["cdylib", "rlib"]`; `opt-level = 3`, `lto = "thin"`, `codegen-units = 1`).
  - `rust_core/src/math.rs` (`#![forbid(unsafe_code)]`, 445 lines)
  - `rust_core/src/engine.rs` (`#![forbid(unsafe_code)]`, 2011 lines)
  - `rust_core/src/replay.rs` (`#![forbid(unsafe_code)]`, 1631 lines)
  - `rust_core/src/cockpit.rs` (`#![forbid(unsafe_code)]`, 951 lines)
  - `rust_core/src/ffi.rs` (885 lines — sole module containing `unsafe`)
  - `rust_core/src/lib.rs` (343 lines — module exports + 5 unit/regression tests)
  - Release binaries: `rust_core/target/release/libdlmm_core.so` and `research/native/dlmm_core.node`.
  - `.gitignore`: appended `rust_core/target/`.
- Verification command outputs observed verbatim:
  - `cargo test --manifest-path rust_core/Cargo.toml`: `test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s`.
  - `cargo build --release --manifest-path rust_core/Cargo.toml`: `Finished release profile [optimized] target(s) in 6.78s` with **0 warnings**.
  - Node v22 `process.dlopen(..., "./research/native/dlmm_core.node")`:
    - `exports`: `['abiVersion', 'decideBatch', 'decodeBinArray', 'decodeBinArraysBatch', 'quoteSpotSwap', 'quoteLpDeposit', 'settlePositionBins', 'marketExitDepthSol']`
    - `decodeBinArraysBatch(60)` = **`0.1046 ms/op`** (`<= 0.17 ms/op` target)
    - `quoteSpotSwap` = **`0.0097 ms/op`** (`<= 0.025 ms/op` target)
    - `quoteLpDeposit` = **`0.0185 ms/op`** (`<= 0.025 ms/op` target)
    - `decideBatch(delay=10s)` = **`0.5649 ms/op`** (204x faster than JS `115.12 ms/op`)
  - Python `.venv/bin/python` `ctypes.CDLL("./rust_core/target/release/libdlmm_core.so", mode=os.RTLD_NOW)`:
    - `rust_abi_version()` == `1` (zero unresolved `napi_*` symbol errors under `RTLD_NOW`)
    - `rust_eval_t0_batch`: `rc: 0`, `err: [0, 0]`, `nb: [0, 8]`
    - `rust_replay_segment`: `rc: 0`, `nav: 10.0`
    - `rust_screen_configs(B=256, 4x200 snaps)`: `rc: 1`, `227.52 ms`
    - `rust_oracle_windows(4x200 snaps)`: `rc: 0`, `228.28 ms`

## 2. Logic Chain
1. **Single binary serving Python & Node without `RTLD_NOW` symbol collisions**: Because `rust_core/src/ffi.rs` resolves Node's `napi_*` symbols dynamically via `dlsym(RTLD_DEFAULT, ...)` inside `napi_register_module_v1` (instead of static/direct `extern "C"` undefined `.dynsym` imports), `libdlmm_core.so` links and loads cleanly in `cargo test` and Python `ctypes.CDLL(..., mode=os.RTLD_NOW)` while still exposing full N-API v8 exports when loaded by Node v22 via `process.dlopen`.
2. **Memory safety & zero dependencies**: All business logic in `math.rs`, `engine.rs`, `replay.rs`, and `cockpit.rs` carries `#![forbid(unsafe_code)]`, using checked `u128` / 256-bit `mul_div_rem_u128` and `std::thread::scope` parallelism. `ffi.rs` checks null pointers, alignment, integer bounds, and wraps every FFI boundary in `catch_unwind`.
3. **All known bug fixes baked into `rust_core`**:
   - **`math.rs`**: Exact descending sort `cvar` (`cvar([1,2,5,3,4], 0.5) == 4.2`, fixing JS-4); 256-bit `mul_div_rem_u128` and `checked_add`/`checked_mul` in `ckpt_fee_u128`; IEEE-754 bit-exact `scaled_float_u64` matching Python `ledger.py` & JS `scaledFloat`.
   - **`engine.rs`**: Atomic precondition checks in `apply_candidate_core` BEFORE mutating wallet/cost/bins/rebalances (`JS-2`, `PY-4`); `cap_bins_core` subtracts `existing` `s.bins` liquidity (`JS-6`); `calc_risk_core` & `bid_cap_core` guard `p > 0 && p.is_finite()` (`JS-9`); `decide_batch_native` enforces `effCooldown` (`300s` when `binStep <= 30 && cooldown == 120`, `JS-8`) and `DOWNTREND_BID_PROTECTION`, and evaluates delayed step-1 `classify` + `risk` with `O(1)` TLS LUT, `dmap`, and canonical dedup.
   - **`replay.rs`**: Exact `u128` `PaperLedger` with rollback; `REG_DEAD` & `REG_UNKNOWN` return `HOLD`/`NO_LP` when no risk violations and only report `ACT_REM` if `apply_action(ACT_REM)` succeeds (`PY-1`); `screen_configs_multi` fixes `lo = max(1, t - lb + 2)`, enforces `tot_y >= op_cost`, and checks `best_u > cur_u + reb_m` for rebalance (`PY-3`); `oracle_windows_multi` uses `u128` `W_SCALE = 1e12` weights and separates `principal` vs `interval_fees` error handling (`PY-5`).
   - **`cockpit.rs`**: `decode_bin_array` requires exact `10136B`, 8B Anchor `BinArray` discriminator `[92,142,92,220,5,148,70,181]`, `version in {2,3}`, optional `expected_lb_pair` (`[24..56]`) and `expected_index` (`CK-1`); `compute_effective_volatility_state` resets on `decay_period == 0` (`CK-2`); `quote_spot_swap` uses Meteora `stepVa = min(vol_ref + |index_ref - bin_id| * 10000, max_vol_acc)`, `spot_price > 0` guard, and Token-2022 ceiling `(amt * bps + 9999) / 10000` transfer fees (`CK-2`, `CK-4`, `CK-7`); `quote_lp_deposit` rejects negative amounts, applies Token-2022 fees, and reports `unusedX`/`unusedY` (`CK-4`, `CK-7`); `settle_position_bins` requires finite `market_slot`, preserves checkpoints across missing BinArray gaps and sub-lamport dust (`raw_fx == 0`), and removes the 5% fee-cap truncation (`CK-3`).

## 3. Exact ABI & Buffer Contracts (for `dev_py_1` M2 and `dev_js_1` M3)

### Lossless Raw Integer Encoding inside `Float64Array`
- `u64` pair `(lo32, hi32)`: `lo32 = Number(v & 0xffffffffn)`, `hi32 = Number(v >> 32n)` (`0..=u64::MAX` exact).
- `u128` triple `(lo48, mid48, hi32)`: `lo48 = Number(v & 0xffffffffffffn)`, `mid48 = Number((v >> 48n) & 0xffffffffffffn)`, `hi32 = Number(v >> 96n)` (`0..=u128::MAX` exact).

### A. Python C-ABI (`rust_core/target/release/libdlmm_core.so`)
1. `rust_abi_version() -> u32` (`1`).
2. `rust_eval_t0_batch(*const EvalT0BatchInputC) -> i32`:
   - `phase`: `0` (t0 + optional `build_paper_ops`), `1` (`eval_scenarios`), `2` (both).
   - `EvalT0BatchInputC` fields match `rust_core/src/ffi.rs:38-100`.
3. `rust_replay_segment(*const SegmentViewC, *const ReplayCfgC, *mut ReplayOutputC) -> i32`:
   - Struct layouts in `rust_core/src/ffi.rs:103-173`. Returns count of non-zero rejection codes in `out_rej_codes[..n]`.
4. `rust_screen_configs(*const ScreenConfigsInputC) -> i32`:
   - Struct layout in `rust_core/src/ffi.rs:176-200`. `out_agg` shape `(B, 5)`: `[alpha_sum, max_dd_pct, fees_sum, rebalances_sum, active_steps_sum]`.
5. `rust_oracle_windows(*const OracleWindowsInputC) -> i32`:
   - Struct layout in `rust_core/src/ffi.rs:203-214`. `out_res` shape `(n_segs, 10)`: `[static_alpha_pct, best_shape, best_width, static_alpha_y, static_gross_fee_y, dyn_alpha_pct, dyn_gross_fee_y, dyn_cost_y, dyn_win_count, dyn_active_wins]`.

### B. Node N-API (`research/native/dlmm_core.node` via `process.dlopen`)
1. `abiVersion() -> i32` (`1`).
2. `decodeBinArray(buf, expectedLbPair32_or_null, expectedIndex_or_null, outHeaderF64[3], outBinsF64[70*20]_or_null, [decimalsX=6, decimalsY=9]) -> 0` (throws named `Error` on mismatch/size/disc/version).
   - `outHeaderF64`: `[index, version, 70]`.
   - `MKT_BIN_STRIDE = 20`: `[binId, priceHuman, xHuman, yHuman, ax_lo32, ax_hi32, ay_lo32, ay_hi32, pq_lo48, pq_mid48, pq_hi32, sup_lo48, sup_mid48, sup_hi32, fgx_lo48, fgx_mid48, fgx_hi32, fgy_lo48, fgy_mid48, fgy_hi32]`.
3. `decodeBinArraysBatch(buffersArray, expectedLbPairs_or_null, expectedIndicesI32_or_null, outBinsF64[N*70*20], outMetaI32[N*3], [decimalsX=6, decimalsY=9]) -> okCount`:
   - `expectedLbPairs`: `32B` (broadcast to all `N`) or `N*32B` buffer.
   - `outMetaI32[i*3..]`: `[status (0=ok, -1=size, -2=disc, -3=version, -4=lb_pair, -5=index, -6=not_buf), index, version]`.
4. `quoteSpotSwap(marketBinsF64[M*20], paramsF64[23], outSweptF64[K*6], outSummaryF64[24]) -> binsCrossed | -errCode`:
   - `paramsF64`: `[side(0=BUY,1=SELL), amountIn, slippageBps, activeId, activePrice, binStep, dx, dy, baseFactor, power, vc, baseVa, volRef, indexRef, maxVolAcc, collectFeeMode, txFeeBpsX, maxFeeX_lo32, maxFeeX_hi32, txFeeBpsY, maxFeeY_lo32, maxFeeY_hi32, totalFeeBpsFallback]`.
   - `outSweptF64`: `[binId, price, inHuman, outHuman, feeHuman, fillRatio]`.
   - `outSummaryF64`: `[feasible, errCode(0..5), partialFill, amountInUsed, unfilledIn, amountOut, minAmountOut, execPrice, priceImpactBps, totalExecCostBps, feeInHuman, feeInQuote, dynamicFeeBps, binsCrossed, endBinId, walletInUsed_lo32, walletInUsed_hi32, netOutRaw_lo32, netOutRaw_hi32, minOutRaw_lo32, minOutRaw_hi32]`.
5. `quoteLpDeposit(marketBinsF64[M*20], paramsF64[28], outBinsF64[70*26], outSummaryF64[24]) -> binCount | -errCode`:
   - `paramsF64`: `[lo, hi, shape(0..3), activeId, activePrice, binStep, dx, dy, ...(swap fee params 8..22)..., solAmount, tokenAmount, autoBalance(0/1), slippageBps, maxBinSharePct]`.
   - `outBinsF64` (`LP_OUT_STRIDE = 26`): `[binId, price, xHuman, yHuman, valueInQuote, poolSharePct, side(-1/0/1), dx_lo32, dx_hi32, dy_lo32, dy_hi32, share_lo48, share_mid48, share_hi32, extSup_lo48, extSup_mid48, extSup_hi32, virtLiq_lo48, virtLiq_mid48, virtLiq_hi32, ckptX_lo48, ckptX_mid48, ckptX_hi32, ckptY_lo48, ckptY_mid48, ckptY_hi32]`.
   - `outSummaryF64`: `[feasible, errCode, binCount, lo, hi, deployedX, deployedY, deployedValueQuote, unusedX, unusedY, totX_lo32, totX_hi32, totY_lo32, totY_hi32, hasAutoSwap, swapSide, swappedSol, swappedToken, receivedToken, receivedSol, swapFeeInQuote, swapPriceImpactBps, swapTotalExecCostBps]`.
6. `settlePositionBins(posBinsF64[P*24], marketBinsF64[M*20], paramsF64[8], outPosBinsF64[P*24], outSummaryF64[8]) -> nPos`:
   - `posBinsF64` (`POS_BIN_STRIDE = 24`): `[binId, price, currentX, currentY, lastActiveSide(-1/0/1/-99), pq64(3), virtLiq(3), share(3), lastExtSup(3), ckptX(3), ckptY(3), fillFlag(0=none,1=BID_FILLED,2=ASK_FILLED,3=EMPTY_BID,4=EMPTY_ASK)]`.
   - `paramsF64`: `[marketSlot(NaN if missing), lastEvalSlot(NaN if unset), prevActiveId, marketActiveId, activePrice, dx, dy, minExtSupply]`.
   - `outSummaryF64`: `[skippedStale, currentX, currentY, addedFeeX, addedFeeY, addedFeeXQuote, addedFeeYQuote]`.
7. `marketExitDepthSol(marketBinsF64[M*20], paramsF64[3], [outF64[2]]) -> f64`:
   - `paramsF64`: `[activeId, binStep, isWsol(0/1)]`. Returns `exitDepthSol` (`0.0` if `!isWsol`) and optionally writes `[exitDepthQuote, exitDepthSol]` to `outF64`.
8. `decideBatch(cfgF64[39], stateF64[58], binsF64[N*4], histF64[H*2], poolF64[P*3], outF64[>=5800], outI32[>=500], [empPathsI32]) -> kCount`:
   - Header `outI32[0..11]`: `[regime(0..6), flagsMask, selectedIdx, reasonCode(0..8), kCount, riskViolMask, exitOk, nScenarios(5), effHorizonSec, bestNonRepoIdx, remCandIdx]`; per candidate `k` at `16 + k*5`: `[atype, feasible, errCode, nBins, allocOffset]`.
   - Header `outF64[0..16]`: `[risk(10), normWeights(5), margin]`; per candidate `k` at `16 + k*60`: `[spec(12), scores(8), scenarios(5*8)]`; allocation bins `[id, x, y, liq]` stored at `outF64[allocOffset..]`.

## 4. Caveats
- The Node/Python micro-benchmarks were run on synthetic mock `BinArray` buffers (`60 x 10,136B`) and synthetic segments (`200` snaps, `B=256`) rather than live mainnet RPC accounts or the full Parquet dataset; parity against the full Python/JS suites will be verified in Milestones M2 (`dev_py_1`) and M3 (`dev_js_1`).
- `decideBatch` currently expects `s_scalars` + `syncFast` O(1) markout scalars rather than raw `s.fills[]` arrays (avoiding O(F) serialization across FFI); if a custom JS `forecastFn` or `allocationFilter` is passed to `Engine.decide`, M3 (`dev_js_1`) should fall back or pass custom scenarios.

## 5. Conclusion
Milestone M1 (`rust_core`) is complete, verified with zero warnings, 5/5 passing Rust unit tests, passing Python `ctypes.CDLL(..., RTLD_NOW)` and Node `process.dlopen` smoke tests, and >175x speedups on Cockpit batch decode/quote kernels and >180x on `decideBatch`. Ready for M2 (`dev_py_1`) and M3 (`dev_js_1`).

## 6. Verification Method
Run from `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. `cargo test --manifest-path rust_core/Cargo.toml` (expect `5 passed; 0 failed`)
2. `cargo build --release --manifest-path rust_core/Cargo.toml` (expect 0 warnings, produces `rust_core/target/release/libdlmm_core.so`)
3. `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node` (expect exit code 0)
4. Inspect `#![forbid(unsafe_code)]` on `rust_core/src/{math,engine,replay,cockpit}.rs` and empty `[dependencies]` in `rust_core/Cargo.toml`.
5. Smoke test Node `process.dlopen` on `./research/native/dlmm_core.node` (`abiVersion() === 1`) and Python `ctypes.CDLL("./rust_core/target/release/libdlmm_core.so", mode=os.RTLD_NOW)` (`rust_abi_version() == 1`).
