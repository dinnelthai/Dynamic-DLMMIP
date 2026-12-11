## 2026-12-11T13:34:32Z

You are `dev_py_2` (`teamwork_preview_worker`), a dedicated Python Quant Engine, C-ABI FFI & Data Warehouse engineer (`Model: flash`) resuming Milestone **M2** (`a100_research/**`) cleanly from the `13:29Z` pause checkpoint (`dev_py_1`).

## Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full first!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. Your predecessor's checkpoint (read-only): `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_py_1/{DISPATCH,BRIEFING,progress}.md`
4. Survey & M1 C-ABI references: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_py_1/handoff.md` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md` (§3.A)

## Identity & Workspace Ownership
- **Parent / Orchestrator**: `teamwork_preview_orchestrator_4` (`b946185e2e0abbf55475a071959a1058`) — report completion and blockers via `send_message` to this ID.
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_py_2` (write ONLY your own `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` here — never edit `dev_py_1/`).
- **Exclusive writable source files**: ONLY `a100_research/**`. Strictly forbidden from modifying `legacy_v0/**`, `rust_core/**`, `research/**`, `scripts/**`, `start.sh`.
- **Parallel note**: `dev_rust_5` is finishing `M1b` (`rust_core`, same C-ABI contract) and `dev_js_2` is finishing `M3` (`research/engine/`). If `test_parity.py` hits a transient failure inside `research/engine/*.mjs` before `dev_js_2` lands, record the exact trace without touching `research/`.

## Remaining Tasks to Complete M2
1. **Inspect on-disk `a100_research/` state**:
   - Confirm `a100_research/_kernel.c` is deleted (delete it if still present).
   - Inspect any partial edits landed by `dev_py_1` across `a100_research/*.py` and `rust_core/src/ffi.rs` (read-only) for exact C-ABI structs (`rust_abi_version`, `rust_eval_t0_batch`, `rust_replay_segment`, `rust_screen_configs`, `rust_oracle_windows`).
2. **Finish C-ABI `.so` wiring + Pure-Python fallback**:
   - Wire `_c_kernel.py`, `engine.py`, `gpu_sweep.py`, `diagnostics.py` cleanly to `rust_core/target/release/libdlmm_core.so` via `ctypes.CDLL`, preserving pure-Python fallback when `.so` is absent or `DLMM_DISABLE_NATIVE=1`.
   - Preserve 100% of public exports, CLI subcommands (`inspect`, `preflight-live`, `export-live`, `generate-synthetic`, `run`), and all 23 existing unittest methods in `a100_research/tests/`.
3. **Fix ALL `PY-1..PY-5` bugs + add regression tests**:
   - `PY-1`: `split_chronological` strict `>= purge_seconds` gap (no `purge_seconds=0` fallback, no `max_seg_dur` wiping small datasets); `_slice_segment` slices `_c_data` by `snap_slot` not integer-second `snap_t`.
   - `PY-2`: Strict integer validation rejecting `bool`/`float` across `ledger.py`, `engine.py`, `_c_kernel.py`, `live_bridge.py`, `warehouse.py`.
   - `PY-3`: `gpu_sweep.py` skip open if `tot_y < op_cost` (check `wallet_y >= op_cost`), compute `cur_u` & require `best_u > cur_u + margin` for rebalance, fix `lo = t - lb + 2`.
   - `PY-4`: Atomic validation BEFORE mutating `s` or `PaperLedger` in `apply_action`, `event`, `new_state`, `PaperLedger.apply_action`.
   - `PY-5`: `diagnostics.py` separate `interval_fees`/`principal_for_shares` error handling & exact `u128` weights; `warehouse.py` `dt_s <= 0` same-second slot `lp_fee` preservation, `array_version`/`price_q64`/`active_orders` guard, `10 ** pw` exponent bounds; `engine.py` `abs(bid) > 16384` `ValueError` & `_release` dust return; `live_bridge.py` `None` slot/blockTime guard.
   - Add thorough regression tests in `a100_research/tests/`.
4. **Slim 12 non-test `a100_research/*.py` files to `<= 1,150` clean PEP-8 lines**:
   - Enforce `0` `;`-packed lines, `0` lines `> 120` chars, clean multi-line PEP-8 code with meaningful comments.
5. **Mandatory Post-Final-Edit Verification** (timestamp long commands in `progress.md` first):
   - `.venv/bin/python -m py_compile a100_research/*.py`
   - `.venv/bin/python -m unittest discover -s a100_research/tests -p "test_*.py" -v` (in BOTH native mode AND `DLMM_DISABLE_NATIVE=1`; note if `test_parity.py` depends on `dev_js_2`)
   - Warmed fair Python benchmarks (`warmup >= 150ms, sample >= 300ms`): `replay_segment_exact <= 1.23 ms`, `screen_configs_gpu <= 6.26 ms`, `compute_oracle_bounds <= 2.42 ms`
   - Exact LOC & style audit (`<= 1,150` lines across 12 prod files, `0` `>120` cols, `0` `;`-packing, `_kernel.c` absent).
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_py_2/handoff.md` and `send_message` summary to `b946185e2e0abbf55475a071959a1058`.
