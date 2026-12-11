# Handoff Report — `explorer_survey_py_1` (Route 1 Python / C / Git Survey)

**Summary**: Surveyed repository git state (`28` modified tracked files + untracked `a100_research/_kernel.c`), mapped all `a100_research/` (`WT=5,506` / `HEAD=3,128` prod lines) and `legacy_v0/` (`804` prod lines) modules and tests, documented the 6-function C-ABI (`_kernel.c` / `_c_kernel.py`) and CSR warehouse contract for `rust_core` (identifying that `replay_segment_c_wrap`, `screen_configs_c_wrap`, and `oracle_windows_c_wrap` are currently unwired in `engine.py`/`gpu_sweep.py`/`diagnostics.py`), verified all reported Python/backtest bugs plus 10+ new defects, and recorded current test readiness (`py_compile` pass, `legacy_v0/tests` 4/4 pass, `a100_research/tests` 21/23 pass with 2 errors caused by uncommitted `research/engine/evaluation.mjs:89`).

---

## 1. Observation

### 1.1 Git State & Repository-Wide Production File Summary (`WT` vs `HEAD`)

Command executed at `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
`git status --short --untracked-files=all && git diff --stat`

- **Working tree vs `HEAD`**: **28** modified tracked files (`5,092 insertions(+), 3,899 deletions(-)`), **1** untracked production source file (`a100_research/_kernel.c`, 1,864 lines), plus `.agents/teamwork/` metadata files.
- **Modified/untracked files in Python/C scope**:
  - `M a100_research/_c_kernel.py`: `407 +++++--` (`HEAD` 197 lines -> `WT` 392 lines, `+195`).
  - `M a100_research/warehouse.py`: `567 +++++++---` (`HEAD` 353 lines -> `WT` 672 lines, `+319`).
  - `?? a100_research/_kernel.c`: untracked (`1,864` lines, `119,946` bytes).
  - `a100_research/tests/` and `legacy_v0/`: zero diff vs `HEAD`.
- **Modified files in JS/Scripts scope** (26 other tracked files):
  - `research/app.mjs`, `research/cli.mjs`, `research/integer.mjs`, `research/position-input.mjs`, `research/serve.mjs`
  - `research/engine/{accounting,decision,evaluation,events,experiments,forecast,liquidity,market,numeric,risk,session}.mjs`
  - `research/live/cockpit/{auto-hunter,autopilot-logger,cockpit-server,onchain-fetcher,simulator-core,tx-xray}.mjs` & `public/{cockpit.css,cockpit.js,index.html}`
  - `scripts/patch-bigint-buffer.mjs`

**Repo-wide Production LOC Breakdown** (`.mjs/.js/.py/.sh/.c/.rs/.css/.html`, excluding `data/`, `node_modules/`, `.agents/`, `.venv/`, `tests/`, `*.test.mjs`, `research/test.mjs`):

| Directory | HEAD Files | HEAD Total Lines | HEAD Non-Blank/Comment | WT Files | WT Total Lines | WT Non-Blank/Comment |
|---|---:|---:|---:|---:|---:|---:|
| `(root)` (`start.sh`) | 1 | 152 | 134 | 1 | 152 | 134 |
| `a100_research/` | 12 | 3,128 | 3,128 | 13 | 5,506 | 5,352 |
| `docs/` | 2 | 362 | 362 | 2 | 362 | 362 |
| `legacy_v0/` | 7 | 804 | 791 | 7 | 804 | 791 |
| `research/` | 166 | 11,470 | 11,385 | 166 | 12,233 | 12,033 |
| `scripts/` | 7 | 1,221 | 1,076 | 7 | 1,137 | 1,007 |
| **Total Prod** | **195** | **17,137** | **16,876** | **196** | **20,194** | **19,679** |

> Note: `HEAD` Python files (`engine.py`, `gpu_sweep.py`, `ledger.py`, `diagnostics.py`, `warehouse.py`, `legacy_v0/*.py`) were already semicolon-compressed (`; ` multi-statement lines). For example, `a100_research/engine.py` is `1,312` lines but `113,573` bytes (~86.6 bytes/line).

---

### 1.2 Complete File Map, LOC & Exported Symbols (`a100_research/` & `legacy_v0/`)

#### `a100_research/` Production Files

| File | WT `(tot, nb)` | HEAD `(tot, nb)` | Delta | Exported Functions / Classes / Constants / CLI |
|---|---:|---:|---:|---|
| `__init__.py` | `(1, 1)` | `(1, 1)` | `0` | `__version__` |
| `_kernel.c` | `(1864, 1789)` | `(0, 0)` | `+1864` | C-ABI exports: `eval_t0_batch`, `build_paper_ops_c`, `eval_scenarios_batch`, `replay_segment_c`, `screen_configs_c`, `oracle_windows_c` |
| `_c_kernel.py` | `(392, 372)` | `(197, 197)` | `+195` | `AVAILABLE`, `evaluate_plans_c`, `replay_segment_c_wrap`, `screen_configs_c_wrap`, `oracle_windows_c_wrap` (plus `_load_c_lib`, `_decode_err`, `_get_scratch`, `_get_seg_ws`) |
| `cli.py` | `(89, 89)` | `(89, 89)` | `0` | CLI `python -m a100_research.cli` (`inspect`, `preflight-live`, `export-live`, `generate-synthetic`, `run`); `run_pipeline`, `run_all_pools_pipeline`, `main` |
| `diagnostics.py` | `(218, 218)` | `(218, 218)` | `0` | `compute_oracle_bounds`, `run_ablation_diagnostics`, `classify_feasibility_verdict` (`_eval_fixed_window_exact`, `_extract_empirical_paths`, `_swap_markout_bps`) |
| `engine.py` | `(1312, 1312)` | `(1312, 1312)` | `0` | `EPS`, `DEFAULTS`, `TUNING_KEYS`, `REGIME_TUNING_KEYS`, `ALL_TUNABLE_KEYS`, `config`, `price`, `bin_id`, `cvar`, `balances`, `nav`, `hodl`, `markout_summary`, `report_at`, `new_state`, `mature`, `reference`, `fresh`, `classify`, `reference_uncertainty`, `market_admission`, `exit_exposure`, `risk`, `bid_cap`, `weights`, `plan_bins`, `deploy`, `apply_action`, `event`, `execute_pending`, `submit`, `forecast`, `empirical_forecast`, `evaluate`, `compare_with_hold`, `candidate_plans`, `select_by_utility`, `decide`, `ReplayResult`, `replay_segment_exact` |
| `gpu_sweep.py` | `(397, 397)` | `(397, 397)` | `0` | `Q64_FLOAT`, `select_device`, `generate_parameter_grid`, `screen_configs_gpu`, `replay_split_exact`, `run_gpu_sweep` (`_ArrayOps`, `_build_candidate_templates`, `_prepare_segment_tensors`, `_verify_worker`, `_run_verify_tasks`) |
| `ledger.py` | `(190, 190)` | `(190, 190)` | `0` | `Q64`, `U64_MAX`, `U128_MAX`, `FEE_SCALE`, `MAX_FEE`, `BPS_DEN`, `CAP_SCALE`, `LedgerError`, `scaled_float`, `raw_to_human`, `fee_rate_from_state`, `checkpoint_fees`, `ShareAllocation`, `proportional_share`, `principal_for_shares`, `interval_fees`, `map_human_bins_to_shares`, `PaperLedger` |
| `live_bridge.py` | `(244, 244)` | `(244, 244)` | `0` | `preflight_live_environment`, `export_live_to_warehouse` (embeds `_NODE_DECODE_SCRIPT` calling `research/live/*.mjs`) |
| `reporting.py` | `(57, 57)` | `(57, 57)` | `0` | `RunLogger`, `write_run_artifacts` |
| `schemas.py` | `(11, 11)` | `(11, 11)` | `0` | `IDL_BLOB`, `POOL_RE`, `HEX64_RE`, `DAY_RE`, `KNOWN_QUOTE_MINTS`, `RAW64`, `RAW128`, `ORDERS`, `SWAP_RAW`, `LP_RAW`, `BASE_COLS`, `SCHEMAS` |
| `synthetic.py` | `(59, 59)` | `(59, 59)` | `0` | `DEFAULT_POOL`, `DEFAULT_MINT_X`, `DEFAULT_MINT_Y`, `generate_synthetic_study` |
| `warehouse.py` | `(672, 613)` | `(353, 353)` | `+319` | `Q64`, `U64_MAX`, `U128_MAX`, `sha256_file`, `BinState`, `SwapObs`, `PoolSnapshot`, `PoolSegment`, `PoolDataset`, `ensure_segment_c_data`, `resolve_study_root`, `load_catalog`, `discover_studies`, `verify_revision`, `resolve_selection`, `stage_to_cache`, `load_pool_dataset`, `split_chronological` |
| **Subtotal Prod** | **(5506, 5352)** | **(3128, 3128)** | **+2378** | |

#### `a100_research/tests/` Files (Unmodified vs `HEAD`)

| File | `(tot, nb)` | Test Classes & Methods |
|---|---:|---|
| `tests/__init__.py` | `(0, 0)` | empty |
| `tests/test_audit_regressions.py` | `(79, 68)` | `AuditRegressionTests` (4 methods: `test_reporting_comprehension_and_ci_metric_helpers`, `test_c_kernel_loaded_and_engine_exports_intact`, `test_legacy_simulator_partial_nan_volume_does_not_poison_fees`, `test_key_manager_thread_safe_under_contention`) |
| `tests/test_live_bridge.py` | `(240, 217)` | `LiveBridgeTests` (2 methods: `test_export_live_captures_and_run_a100_pipeline_end_to_end`, `test_preflight_redacts_rpc_credentials_and_checks_configs`) |
| `tests/test_parity.py` | `(660, 596)` | `JsParityTests` (10 methods testing parity with `research/engine.mjs`, `research/integer.mjs`, `research/live/*`, plus O01–O07 & P0/P1 regressions) |
| `tests/test_pipeline_e2e.py` | `(91, 79)` | `PipelineE2ETests` (3 methods: `test_full_pipeline_mixed_profitable_and_artifacts`, `test_unprofitable_zero_fee_verdict`, `test_insufficient_data_verdict`) |
| `tests/test_warehouse.py` | `(124, 106)` | `WarehouseTests` (4 methods: `test_discover_verify_stage_and_load`, `test_tamper_detection_fails_sha256`, `test_duplicate_selection_rejected`, `test_pool_intervals_and_causality_and_usdc_decimals`) |
| **Subtotal Tests** | **(1194, 1066)** | **23 unittest methods** |

#### `legacy_v0/` Files (Unmodified vs `HEAD`)

| File | `(tot, nb)` | Exported Functions / Classes / CLI |
|---|---:|---|
| `config.py` | `(108, 95)` | `DATA_DIR`, `EXPERIMENTS_DIR`, `HORIZON_PRESETS`, `HORIZON_ALIASES`, `normalize_horizon_mode`, `horizon_settings`, `resolve_horizon_settings`, `benchmark_filter_range`, `KeyManager`, `keys`, `primary_metric_name`, `primary_metric_value` |
| `prepare.py` | `(190, 190)` | CLI `prepare.py`; `TIMEFRAME_SECONDS`, `meteora_get`, `meteora_timeseries_get`, `fetch_*` (10 API fns), `get_pool_runtime_config`, `filter_lpers_for_horizon`, `process_{ohlcv,volume,top_lpers}`, `extract_lper_features`, `split_data`, `timeframe_to_hours`, `generate_rolling_windows`, `compute_metrics`, `aggregate_window_metrics`, `save_data`, `load_data`, `main` |
| `simulator.py` | `(170, 170)` | `PoolConfig`, `Position`, `BacktestState`, `fee_pct_to_fraction`, `simulate_candle_fees`, `compute_position_il_usd`, `simulate_candle_il`, `estimate_portfolio_value`, `run_backtest` |
| `strategy.py` | `(46, 46)` | `BENCHMARK`, `RUNTIME_CONTEXT`, `set_benchmark`, `set_runtime_context`, `strategy`, `reset` |
| `backtest.py` | `(84, 84)` | CLI `backtest.py`; `parse_args`, `make_pool_config`, `run_single_path`, `run_rolling_windows`, `render_rows`, `run_one`, `print_benchmark_comparison`, `save_results`, `main` |
| `loop.py` | `(127, 127)` | CLI `loop.py`; `parse_args`, `run_command`, `ensure_cached_data`, `terminate_process_group`, `run_agent_round`, `latest_val_result`, `run_backtest`, `build_prompt`, `render_agent_command`, `append_loop_record`, `main` |
| `memory.py` | `(79, 79)` | `record_primary_metric_name`, `record_primary_metric_value`, `record_eval_mode`, `strategy_snapshot`, `strategy_signature`, `summarize_market_regime`, `append_history`, `load_history`, `build_experiment_record`, `render_learning_report` |
| `tests/test_legacy_fee_units.py` | `(71, 63)` | `FeeUnitsTest` (2), `LegacySimulatorAndMetadataTests` (2) — **4 unittest methods** |

---

### 1.3 C-ABI / `rust_core` Interface & Warehouse Data Schemas

#### Current C-ABI & Unwired Wrappers
- `a100_research/engine.py:2, 982, 1008` is the **only** caller of `_c_kernel.py` (`evaluate_plans_c`, `AVAILABLE`).
- `replay_segment_c_wrap` (`_c_kernel.py:302`), `screen_configs_c_wrap` (`_c_kernel.py:342`), and `oracle_windows_c_wrap` (`_c_kernel.py:372`) have **zero callers** in `engine.py`, `gpu_sweep.py`, or `diagnostics.py`! All three Python functions (`replay_segment_exact`, `screen_configs_gpu`, `compute_oracle_bounds`) still execute pure-Python/NumPy loops, directly explaining the slow baselines (`123.028 ms`, `626.28 ms`, `242.861 ms`).
- `warehouse.py:542` already calls `ensure_segment_c_data(seg)` (`warehouse.py:161-213`), populating `seg._c_data` with contiguous CSR arrays:
  - Snapshots (`len=T`): `snap_t: i64`, `snap_slot: i64`, `snap_aid: i32`, `snap_px: f64`, `snap_ed: f64` (`NaN` if `None`), `snap_fbps: f64`, `snap_pshare: f64`, `snap_flow: f64`, `snap_fwin: f64`, `snap_bimb: f64`, `snap_off: i32[T+1]`.
  - Sorted CSR Bins (`len=snap_off[T]`): `bin_id: i32`, `bin_ax: u64`, `bin_ay: u64`, `bin_pq_lo/hi: u64`, `bin_sup_lo/hi: u64`, `bin_fgx_lo/hi: u64`, `bin_fgy_lo/hi: u64`, `bin_ver: u8`, `bin_flags: u8` (`bit0`: `array_version in (2,3)`, `bit1`: `not has_active_orders`, `bit2`: `ax,ay<=U64_MAX && 0<sup<=U128_MAX && pq64>0`).
  - Swaps (`len=n_sw`, sorted by `(slot, block_time, tx_index, event_index)`): `sw_slot: i64`, `sw_bt: i64`, `sw_dir: u8` (`0=X_TO_Y, 1=Y_TO_X, 2=other`), `sw_in: u64`, `sw_out: u64`.

#### Exact Operations & Error Codes `rust_core` C-ABI Must Provide
1. **Plan & Scenario Batch Evaluator (`eval_t0_batch` + `build_paper_ops` + `eval_scenarios_batch`)**:
   - `K <= 64` plans (`atypes`: `0=HOLD/NO_LP, 1=REDUCE, 2=REMOVE_AND_HOLD, 3=OPEN, 4=REPOSITION`; `width <= 16`; `MAX_BINS = 128`).
   - Exact `Q64.64` / `u128` proportional share check (`prop_share_u128`), active bin integer snapping (`snap_active_bin_int`), pool liquidity cap spillover (`cap_bins_c`), risk checks (`EXIT_CAPACITY`, `SOL_RESERVE`, `INVENTORY_QUANTITY`, `INVENTORY_RATIO`, `STRESS_LOSS`), 5-path empirical or synthetic paper forecast op builder, step-1 delayed regime check, scenario replay (`run_ops_c`), CVaR(`beta`) & utility scoring.
   - Error codes mapped in `_c_kernel.py:15-32` (`101-106`, `201-206`, `301-331` bitmask, `401-404`, `501-512`, `601-607`, `701`).
2. **Exact Segment Replay (`replay_segment_exact` -> `rust_core`)**:
   - Modes: `1=no_lp`, `2=spot`, `3=curve`, `4=bid_ask`, `0=adaptive`.
   - `u128` `PaperLedger` exact arithmetic: `principal_for_shares`, `interval_fees` (growth checkpoint `(b - a) * (s0 + s1) / (s0 + s1 + 2*sh)`), `checkpoint_fees` (`(sh >> 64) * g >> 64`), `proportional_share` (with `sh * 10 <= s`, `maxBinShare` `1e9`-scaled cap, rounding dust returned to wallet), `REDUCE` fee carry, `REPOSITION` release+claim+redeploy.
   - Causal swap markout rolling 240s window (`sw_slot <= snap_slot`, matured when `t_now >= block_time + markoutSeconds && sl_now > sw_slot && t_now - due <= maxReferenceAge`).
   - Causal rolling empirical 5-quantile bin paths (`q = 0.1, 0.3, 0.5, 0.7, 0.9`) when `ct_len >= 150 && span >= base_hor + 1800 && msi >= 120 && n_ep >= 60`.
   - Outputs: 16 summary scalars, action/regime/rejection counts, forecast-vs-realized fee pairs, optional per-step logs (`step_act, step_reg, step_rsn, step_marks[T, 9]`).
3. **Config Grid Screener (`screen_configs_gpu` CPU path -> `rust_core`, parallelized with `std::thread`)**:
   - Evaluates `B` configs (`cfg_params[B, 10]`, `st_th_vec[B]`) across `C=55` candidate weight templates (`cand_wx/wy[55, 17]` for offsets `-8..+8`) over `segments`.
   - Outputs `out_agg[B, 5]`: `(sum_alpha_pct, max_dd_pct, sum_fees_y, sum_rebalances, sum_active_steps)`.
4. **Oracle Upper Bounds (`compute_oracle_bounds` -> `rust_core`, parallelized with `std::thread`)**:
   - Evaluates `static` fixed-window exact LP (`shape in {spot, curve, bid_ask}`, `width in {1, 2, 4, 8, 12}`) over full segment, and `dynamic` non-overlapping windows (`cand_win_sec in {win_sec, max(win_sec, 3600)}`, `width in {1, 2, 4, 8}`).
   - Outputs `out_res[10]`: `(bs_al_pct, bs_sh, bs_w, bs_al, bs_gf, dyn_al_pct, dyn_gf, dyn_ct, dyn_wins, dyn_act)`.

#### Warehouse Parquet Schemas (`a100_research/schemas.py:11`)
All 6 tables share `BASE_COLS = ('pool', 'day', 'source_sha256')` (strings) and pin `IDL_BLOB = '6715f5cf19dffa8651a185ac0dd823218c6a2a75'`:
- `bin_snapshots`: 13 string cols (`BASE_COLS`, `idlBlob`, `mintX`, `mintY`, `arrayAddress`, `amountXRaw`, `amountYRaw`, `priceQ64Raw`, `liquiditySupplyRaw`, `feeXPerTokenRaw`, `feeYPerTokenRaw`, `openOrderAmountRaw`, `totalProcessingOrderAmountRaw`, `processedOrderRemainingAmountRaw`) + 9 int64 cols (`slot`, `observedAtMs`, `decimalsX`, `decimalsY`, `activeId`, `binStep`, `arrayIndex`, `arrayVersion`, `binId`).
- `pool_snapshots`: 8 string cols (`BASE_COLS`, `idlBlob`, `mintX`, `mintY`, `feeStateJson`, `decoded_sha256`) + 8 int64 cols (`slot`, `observedAtMs`, `decimalsX`, `decimalsY`, `activeId`, `binStep`, `expectedArrays`, `decodedArrays`).
- `swaps`: 21 string cols (`BASE_COLS`, `id`, `signature`, `event`, `direction`, `source`, `idlBlob`, `feeToken`, `orderSource`, `decodeStatus`, 9 `SWAP_RAW`) + 8 int64 cols + 1 bool (`feeOnInput`).
- `liquidity_events`, `transactions`, `indexed`: validated in `verify_revision()` for exact Arrow schema match + SHA256 + row count + byte size.

---

### 1.4 Verified Bugs & Proactive Bug Inventory (Exact `file:line`)

#### A. Bugs Referenced in `ORIGINAL_REQUEST.md` (Verified)
1. **`split_chronological` purge (`a100_research/warehouse.py`)**:
   - **In `HEAD`** (`warehouse.py:350-351` in HEAD): `if (not va_s or not te_s) and purge_seconds > 0: return split_chronological(..., purge_seconds=0)` — silently fell back to `purge_seconds=0`, leaking future/cross-split info.
   - **In `WT`** (`a100_research/warehouse.py:628-672`): `HEAD` bug was removed, **BUT WT introduced a new critical bug** at lines 628-630 & 660-663: `max_seg_dur = max((max(0, s.end_t - s.start_t) for s in segs), default=0)` sets `eff_purge = max(int(purge_seconds), max_seg_dur)` and `va_lo = tr_cut + min_gap`. On **any** continuous 1-segment or 2-segment dataset (where `len(segs) < 3` and `max_seg_dur` spans most/all of the dataset), `va_lo` exceeds `all_snaps[-1].t`, producing **empty `val_segs` and `test_segs`**! Furthermore, in `_slice_segment` (`warehouse.py:589-591`), `_c_data` slicing uses `t0`/`t1` with `searchsorted(snap_t)` instead of `lo`/`hi` slot bounds (`snap_slot`), which can mismatch when multiple slots fall in the same integer UTC second (`oms // 1000`).
2. **Integer validation rejecting `bool` / `float` (`a100_research/`)**:
   - **Fixed in WT `warehouse.py:31-50`**: `_req_int` and `_opt_int` reject `(bool, float)` and require `s.isascii() and s.isdigit()` (previously `HEAD` `_opt_int` used raw `int(v)` and `_req_int` crashed on `int` / accepted Unicode digits).
   - **Still BUGGY in WT**:
     - `a100_research/ledger.py:12`: `not isinstance(decimals, int)` accepts `bool` (`isinstance(True, int) == True` -> `decimals=1`).
     - `a100_research/ledger.py:23-24`: `isinstance(bin_step, int)` accepts `bool`; `int(st['base_factor'])` etc. accept `bool`/`float`.
     - `a100_research/ledger.py:75, 79-80`: `map_human_bins_to_shares` uses `bid = int(item['id'])` (silently truncates `1.5` -> `1`, accepts `True` -> `1`) and `float(item['x'])` (converts `bool` `True` -> `1.0` before `scaled_float` checks `isinstance(v, bool)`!).
     - `a100_research/engine.py:125` (`new_state`): `int(b['id'])` accepts `bool`/`float` and does not reject duplicate bin IDs.
     - `a100_research/engine.py:328` (`weights`): does not validate `n` is a positive non-bool `int` (`n <= 0` causes `ZeroDivisionError`; `n=True` returns `[1.0]`).
     - `a100_research/engine.py:589, 591, 659, 1204` (`POOL_STATE`, `LIQUIDITY_UPDATE`, `_compile_scenario_ops`, `_fast_check_alloc`): raw `int(...)` on bin IDs accepts `bool`/`float`.
     - `a100_research/_c_kernel.py:175, 183, 189`: `int(sp['width'])`, `int(b['id'])`, `int(araw['xRaw'])` accept `bool`/`float`.
     - `a100_research/live_bridge.py:153`: `isinstance(rec_ms, int)` accepts `bool`.
3. **Parameter sweep `tot_y < op_cost` & rebalance utility threshold `cur_u + margin`**:
   - **BUG in `a100_research/gpu_sweep.py:264-275`**:
     - `can_act` (`gpu_sweep.py:265`) does **not** check `tot_y >= op_cost` (nor `wallet_y >= op_cost`). When `tot_y < op_cost` and `tot_x > 0`, `do_open` opens an ask-only position while line 288 clamps `wallet_y = max(tot_y - used_y - op_cost, 0.0)`, granting free operations!
     - `do_open` (`gpu_sweep.py:275`) uses `best_u > t_reb_margin * 2.0` and **never computes `cur_u`** (the current open position's utility), causing the sweep to rebalance out of high-utility positions into worse ones whenever `best_u > 2 * reb_margin`.
   - **Status in `a100_research/_kernel.c:1634, 1643-1666, 1690`**: `_kernel.c` (`screen_configs_c`, currently unwired!) fixes both (`tot_y < op_cost` skipped; `cur_u` computed and `thresh = is_open ? (cur_u + reb_m) : open_m`), **but** has other bugs listed below.
4. **Atomic state mutation validation (`apply_action` / `new_state` / `event`)**:
   - **CRITICAL BUG in `a100_research/engine.py:514-543` (`apply_action`)**: Line 514 calls `_pay(s, c['operationCostSol'])` immediately, mutating `s['wallet']['y']` and `s['cost']` **before** validating `quantity` (`520`), `fraction` (`524`), supported action type (`530`), `OPEN requires flat position` (`532`), `acquireSol` (`539`), and `action['spec']` (`541`). Moreover, for `REPOSITION` (`535`), it mutates `s['rebalanceTurnover']`, calls `_release(s)`, `_claim(s)`, and increments `s['rebalances'] += 1` **before** `acquireSol` or `deploy(s, c, p, action['spec'])` validates `spec`! Any validation error leaves `s` partially mutated.
   - **CRITICAL BUG in `a100_research/ledger.py:170-190` (`PaperLedger.apply_action`)**: The `try ... except LedgerError:` rollback block only catches `LedgerError`, **not** `ValueError`/`KeyError`/`TypeError` (e.g., missing `'x'`/`'y'`/`'id'` key or non-numeric `float(item['x'])` inside `map_human_bins_to_shares` at line 80). Since `_pay_cost`, `_release_all`, and `_claim_pending` mutate `self` at lines 172-174 before `map_human_bins_to_shares`, an uncaught `KeyError`/`TypeError`/`ValueError` leaves `PaperLedger` in a half-repositioned state!
   - **BUG in `a100_research/engine.py:569-597` (`event`)**: Adds `eid` to `s['seen']` (`574`) and overwrites `s['lastTime'] = e['t']` (`575`) **before** validating `e['t']`, `e['type']`, or event payload fields (`SWAP`, `POOL_STATE`, `LIQUIDITY_UPDATE`, `REWARD`). An invalid event leaves `s['seen']` and `s['lastTime']` corrupted.
   - **BUG in `a100_research/_kernel.c:428-442` (`apply_candidate_c`)**: Mutates `*wy` and `*cost` (`428-429`) before checking `atype == 3 && nb > 0` (`442`). (Safe in `eval_t0_batch` only because callers pass local stack copies.)

#### B. Additional Proactive Bugs Discovered

| # | Severity | Location | Finding |
|---|---|---|---|
| 1 | **P0 / Critical** | `a100_research/_kernel.c:1293-1299` | In `replay_segment_c`, when `!ref_valid` (`1293`) or `reg == REG_DEAD` (`1299`, where `!adm_0` is true), `chosen_act` is set to `ACT_REM` when `l.n_sh > 0` **without** calling `led_apply_action(&l, 3, ...)` — leaving `CLedger` open while reporting `REMOVE_AND_HOLD` (and `REG_DEAD` should `HOLD` per `engine.py:973`, not `REMOVE_AND_HOLD`!). |
| 2 | **P0 / Critical** | `a100_research/_kernel.c:885, 915, 933, 970, 994, 1009, 1098, 1363, 1454` | Silent `uint64_t` overflow on token/SOL raw sums (`l.wx_r + l.px_r + l.pfx_r`, `(uint64_t)px`, `(uint64_t)fx_tot`, `dep_x += dx_r`) whereas Python `PaperLedger` uses arbitrary-precision `int`. Needs `u128` or checked arithmetic in `rust_core`. |
| 3 | **P1 / High** | `a100_research/_kernel.c:1600` vs `gpu_sweep.py:202` | Lookback window off-by-one: `_kernel.c` uses `lo = t - lb + 1` (`lb` returns = `lb + 1` prices) while `gpu_sweep.py` and `engine.py:classify` use `lo = t - lb + 2` (`lb - 1` returns = `lb` prices). |
| 4 | **P1 / High** | `a100_research/diagnostics.py:34-40` | `_eval_fixed_window_exact` wraps `interval_fees` and `principal_for_shares` in a single `try...except LedgerError: pass`; if `interval_fees` raises (e.g., fee growth regressed), `principal_for_shares` is skipped too, leaving stale principal (diverges from `ledger.py:122-130` and `_kernel.c:1774-1801`). |
| 5 | **P1 / High** | `a100_research/_kernel.c:1751, 1761` | `eval_fixed_window_c` computes `clamp_floor_u64((double)av_y * wb[i])` using 53-bit IEEE-754 `double` on 64-bit `uint64_t`, losing integer precision for `av_y > 2^53`. |
| 6 | **P1 / High** | `a100_research/warehouse.py:513, 520-524` | In `load_pool_dataset._flush`, `if dt_s <= 0: continue` drops `lp_fee` accumulation whenever two consecutive Solana slots share the same integer UTC second `t = oms // 1000`; also does not verify `pb.array_version == cb.array_version` or `pb.price_q64_raw == cb.price_q64_raw` or `not has_active_orders` before differencing `fee_x/y_per_token_raw`. |
| 7 | **P1 / High** | `a100_research/_kernel.c:1185-1190` & `warehouse.py:180` | `warehouse.py:180` zeroes `bin_ax`/`bin_ay` if `> U64_MAX` (clearing flag bit 2), while `_kernel.c:1185` reads `bin_ax`/`bin_ay` into `pool_ext` without checking bit 2 (`bin_flags & 4`), and only covers `mid_base +- 128` (`257` bins). |
| 8 | **P2 / Medium** | `a100_research/engine.py:67` | `price(c, bid)` for `abs(bid) > 16384` can raise raw `OverflowError` on `(1 + step) ** bid` instead of `ValueError('bin price invalid')`. |
| 9 | **P2 / Medium** | `a100_research/engine.py:477-478` | `_release(s, fraction)` drops bins with `0 < liquidity <= EPS` without returning residual `b['x'], b['y']` to `s['wallet']`. |
| 10 | **P2 / Medium** | `a100_research/live_bridge.py:125` | `_extract_decoded_swaps` accesses `int(ev['slot'])` / `int(ev['blockTime'])` without guarding `None`, risking crash on malformed swap event JSON. |
| 11 | **P2 / Medium** | `a100_research/warehouse.py:221-227` | `_fee_rate_from_state` duplicates `ledger.fee_rate_from_state` without bounding `base_fee_power_factor` (`pw`), risking huge `10 ** pw` exponentiation on untrusted `feeStateJson`. |
| 12 | **P2 / Medium** | `legacy_v0/simulator.py:132, 146` | `run_backtest` crashes with `IndexError` on empty `candles` (`closes[0]`) and does not validate `num_bins` (`> 0`, non-bool int) or `capital_usd` (`> 0`, finite). |

---

### 1.5 Test Execution Readiness (Read-Only Verification)

| Command | Result | Details |
|---|---|---|
| `.venv/bin/python -m pytest` | **Unavailable** | `No module named pytest` (`unittest` is the project test runner; `.github/workflows/paper-native-engine.yml` also uses `unittest`). |
| `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py` | **PASS** | Exit code `0`. |
| `.venv/bin/python -m unittest discover -s legacy_v0/tests -v` | **PASS (4/4)** | `Ran 4 tests in 0.014s — OK`. |
| `.venv/bin/python -m unittest discover -s a100_research/tests -v` | **21 PASS, 2 ERROR (23 total)** | `test_audit_regressions` (4/4 OK), `test_live_bridge` (2/2 OK), `test_pipeline_e2e` (3/3 OK), `test_warehouse` (4/4 OK), `test_parity` (8/10 OK, **2 ERROR**). Both errors (`test_p0_bleed_downtrend_exit_and_p1_narrow_step_entry_parity`, `test_strategy_engine_float_and_decision_parity`) fail in Node subprocess at `research/engine/evaluation.mjs:89`: `TypeError: fp.regimeCache.get is not a function` (known uncommitted WT mismatch between `evaluation.mjs` and `forecast.mjs`). |

---

## 2. Logic Chain

1. **Why the Python benchmarks (`123ms` / `626ms` / `243ms`) missed 100x speedup in WT**:
   - Inspecting `_c_kernel.py:302-393` and grepping all callers across `a100_research/` proved that `replay_segment_c_wrap`, `screen_configs_c_wrap`, and `oracle_windows_c_wrap` have **zero callers**; `engine.py`, `gpu_sweep.py`, and `diagnostics.py` still run pure-Python/NumPy loops.
2. **Why `test_parity.py` has 2 errors right now**:
   - `a100_research/tests/test_parity.py:160, 540` invoke `node --input-type=module` importing `./research/engine.mjs`, which fails at `research/engine/evaluation.mjs:89` (`fp.regimeCache.get is not a function`), unrelated to Python code.
3. **Why Route 1 (`rust_core` C-ABI `.so` + slimmed Python) achieves both 100x–1000x speedup and >=50% repo LOC reduction cleanly**:
   - Deleting `a100_research/_kernel.c` removes `1,864` WT lines immediately.
   - Moving `eval_t0_batch`, `build_paper_ops`, `eval_scenarios_batch`, `replay_segment`, `screen_configs` (multi-threaded via `std::thread`), and `oracle_windows` (multi-threaded via `std::thread`) into `rust_core` and wiring `replay_segment_exact`, `screen_configs_gpu` (CPU path), and `compute_oracle_bounds` to `rust_core` eliminates duplicate Python/NumPy compute loops while allowing multi-line readable PEP-8 formatting instead of `HEAD`'s semicolon-packed lines.
4. **Why CI (`paper-native-engine.yml`) requires a careful `.so` / fallback strategy**:
   - `.github/workflows/paper-native-engine.yml:30-51` runs `unittest` on `ubuntu-latest` with only `setup-node` + `setup-python` + `pip install -r a100_research/requirements.txt` (no `rustc`/`cargo` step). Thus either `a100_research` retains a minimal fallback when `librust_core.so` is absent (or `Cargo`/prebuilt/CI step is accounted for by the implementer — note `ORIGINAL_REQUEST.md` line 28 specifies fallback for pure-JS CI, and `test_audit_regressions.py:33-37` does not hard-require `_c_kernel.AVAILABLE`).

---

## 3. Caveats

- JS internals (`research/engine/*.mjs`, `research/live/*`) were not audited in full beyond `research/engine/evaluation.mjs:1-115` to confirm the `test_parity.py` Node error and `live_bridge.py`'s inline JS imports (`inspect-pool.mjs`, `inspect-bins.mjs`, `transaction-version.mjs`, `history-index-evidence.mjs`, `paper-event-core.mjs`).
- `torch` CUDA path in `gpu_sweep.py` (`device == 'cuda'`) was inspected statically; this VM has no CUDA run tested.
- `non-blank/comment` counts in Section 1.1 exclude `#` and `/* */` / `//` comments; `ORIGINAL_REQUEST.md`'s `15,929` figure likely also strips docstrings/HTML comments.

---

## 4. Conclusion & Route 1 Python Slimming Strategy

### Recommended Route 1 Plan for `a100_research/` & `legacy_v0/`
1. **Replace `_kernel.c` (`-1,864` WT lines) with `rust_core` C-ABI `.so`**:
   - Use `#[repr(C)]` descriptor structs (`SegmentView`, `EvalBatchInput`, `ReplayConfig`) in `rust_core` + `ctypes.Structure` in `_c_kernel.py` to cut `_c_kernel.py` from `392` lines to `~150–180` clean lines (eliminating 57-arg C signatures and scratch pool boilerplate).
   - Implement exact `u128` / `Q64.64` arithmetic in Rust (fixing C `uint64_t` overflow and `eval_fixed_window_c` 53-bit `double` loss) and fix `_kernel.c`'s `REG_DEAD`/`!ref_valid` ledger desync and `screen_configs_c` lookback off-by-one.
   - Parallelize `screen_configs` (across `B` configs) and `oracle_windows` (across segments/windows) in Rust via `std::thread`.
2. **Wire `rust_core` into Python callers & unpack/slim `a100_research/`**:
   - `engine.py` (`1,312` packed lines -> target `~650–800` clean multi-line PEP-8 lines): wire `replay_segment_exact` to `rust_core` (via `ensure_segment_c_data`), remove duplicate `_fast_check_alloc`/`_finish_bin_check` (reuse `ledger.map_human_bins_to_shares`), keep all 39 public symbols & pure-Python reference helpers needed by `test_parity.py` (`classify`, `risk`, `bid_cap`, `weights`, `plan_bins`, `deploy`, `apply_action`, `event`, `forecast`, `empirical_forecast`, `evaluate`, `decide`, `replay_segment_exact`).
   - `gpu_sweep.py` (`397` packed lines -> target `~180–220` clean lines): wire CPU `screen_configs_gpu` directly to `rust_core`, remove `_prepare_segment_tensors` and duplicate NumPy loop (keep optional CUDA path compact).
   - `diagnostics.py` (`218` packed lines -> target `~150` clean lines): wire `compute_oracle_bounds` to `rust_core`, fix `interval_fees`/`principal_for_shares` separate error handling.
   - `warehouse.py` (`672` WT lines -> target `~400–440` clean lines): reuse `ledger.fee_rate_from_state` (delete `_fee_rate_from_state`), compact `ensure_segment_c_data` & `_slice_segment` (slice by `snap_slot` not `snap_t`), fix `split_chronological` `max_seg_dur` purge bug so continuous 1–2 segment datasets still yield Train/Val/Test while preserving strict purge gap (`>= purge_seconds` + horizon).
   - `ledger.py` (`190` packed lines -> target `~180` clean lines): fix `bool`/`float` rejection in `scaled_float`, `fee_rate_from_state`, `map_human_bins_to_shares`, and catch `(LedgerError, ValueError, KeyError, TypeError)` in `PaperLedger.apply_action` rollback.
3. **Preserve `legacy_v0/` compatibility** (`804` lines):
   - Keep all 7 filenames intact for `.github/workflows/paper-native-engine.yml` `py_compile` + `legacy_v0/tests`; fix `run_backtest` empty-dataframe/validation edge cases without breaking `test_legacy_fee_units.py`.
4. **Fix all verified Python bugs & add regression tests**:
   - Atomic `apply_action` / `event` / `new_state` validation before any mutation; strict integer validation rejecting `bool`/`float` across all bin IDs/counts/decimals; `gpu_sweep.py` `tot_y >= op_cost` and `cur_u + margin` checks; `split_chronological` purge without breaking single-segment datasets.

---

## 5. Verification Method

Re-run the following read-only commands in `/home/antigravity/dinnelthai/Dynamic-DLMMIP` to independently verify all observations:

```bash
# 1. Git state & Python/C compile check
git status --short --untracked-files=all
.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py

# 2. Test suites (note: pytest is not installed in .venv; use unittest)
.venv/bin/python -m unittest discover -s legacy_v0/tests -v
.venv/bin/python -m unittest discover -s a100_research/tests -v

# 3. Verify unwired C kernel wrappers in a100_research/
grep -rn 'replay_segment_c_wrap\|screen_configs_c_wrap\|oracle_windows_c_wrap' a100_research/
```

**Invalidation conditions**: Any commit modifying `HEAD`, any fix to `research/engine/evaluation.mjs:89` (which will resolve the 2 `test_parity.py` errors), or installing `pytest` into `.venv`.
