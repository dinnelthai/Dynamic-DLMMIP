# Execution Plan — Route 1 Resumption (`teamwork_preview_orchestrator_4`)

## Phase A: Parallel Track Completion (`进度：6/10 -> 7/10`, 4 `dev` workers, `Model: "flash"`)
1. **`M4a` (`dev_cockpit_2`, continuing `dev_cockpit_1`)** — Exclusive ownership: `research/live/cockpit/**`
   - Inspect on-disk Cockpit files + `dev_cockpit_1/{BRIEFING,progress}.md` + `explorer_survey_cockpit_1/handoff.md`.
   - Verify 6 backend `.mjs` files (`.node` N-API wiring + `CK-1..CK-9` fixes + `quoteSpotSwap <= 0.030ms`, `quoteLpDeposit <= 0.089ms`, `decodeBinArraysBatch x 60 <= 0.17ms`).
   - Finish slimming `public/{cockpit.js,index.html,cockpit.css}` + backend clean compaction so Cockpit total non-test LOC is `<= 1,200` (`<= 1,000` pure `.mjs/.js`), `0` lines `> 120` chars, `0` `;`-packed multi-statement lines, meaningful comments.
   - Add `CK-1..CK-8` regression tests to `cockpit.test.mjs` (never weakening/skipping existing 31 tests); pass `cockpit.test.mjs` in both native and `DLMM_DISABLE_NATIVE=1` modes + `source-inventory.test.mjs` + 3 benchmarks.
2. **`M1b` (`dev_rust_5`, continuing `dev_rust_4`)** — Exclusive ownership: `rust_core/**`, `research/native/dlmm_core.node`
   - Inspect on-disk `rust_core/src/*.rs` (including `dev_rust_4` `build_half_bins` / `eval_half_batch` work & `task-464` debug note) + `dev_rust_4/progress.md` + `explorer_rust_audit_1/handoff.md` + `dev_rust_1/handoff.md`.
   - Capture/verify golden numerical output first; finish fixing any `eval_half_batch` parity edge case and optimize `decideBatch` (`<= 0.12 ms/op`) and `rust_replay_segment(T=50, delay=10)` (`<= 1.10 ms/op`) while keeping all other 5 kernels passing (`quoteSpotSwap <= 0.015ms`, `quoteLpDeposit <= 0.025ms`, `decodeBinArraysBatch <= 0.14ms`, `rust_screen_configs <= 5.0ms`, `rust_oracle_windows <= 1.8ms`).
   - Move unit tests to `rust_core/tests/` if still in `src/`, slim `rust_core/src/*.rs` to `<= 2,050` clean multi-line lines (`<= 120` chars, `0` `;`-packing, `#![forbid(unsafe_code)]` on `math.rs`/`engine.rs`/`replay.rs`/`cockpit.rs`, empty `[dependencies]`, identical C-ABI/N-API contracts).
   - Rebuild `--release`, atomically update `research/native/dlmm_core.node` (`cp ... .tmp && mv ...`), pass `cargo test` + `< 1e-9` Node/Python golden parity + 7/7 benchmarks.
3. **`M2` (`dev_py_2`, continuing `dev_py_1`)** — Exclusive ownership: `a100_research/**`
   - Inspect on-disk `a100_research/*.py` + `dev_py_1/{BRIEFING,progress}.md` + `explorer_survey_py_1/handoff.md` + `dev_rust_1/handoff.md`.
   - Ensure `a100_research/_kernel.c` is deleted; wire `_c_kernel.py`, `engine.py`, `gpu_sweep.py`, `diagnostics.py` to `rust_core/target/release/libdlmm_core.so` via C-ABI while keeping pure-Python fallback (`DLMM_DISABLE_NATIVE=1`).
   - Fix `PY-1..PY-5` + add regression tests; slim the 12 production `.py` files to `<= 1,150` clean PEP-8 multi-line lines (`<= 120` chars, `0` `;`-packing, meaningful comments).
   - Pass `.venv/bin/python -m py_compile a100_research/*.py`, `a100_research/tests` (all unit tests incl. `test_parity.py`), and 3 Python benchmarks (`replay_segment_exact <= 1.23ms`, `screen_configs_gpu <= 6.26ms`, `compute_oracle_bounds <= 2.42ms`).
4. **`M3` (`dev_js_2`, continuing `dev_js_1`)** — Exclusive ownership: `research/engine/*.mjs` (exact 11 files, no add/remove), `research/{engine,engine-source-paths,app,cli,serve,integer,position-input,capture-accounts,engine-parity-runtime}.mjs`, `research/index.html`, `research/test.mjs`, `research/*.test.mjs`
   - Inspect on-disk `research/` edits + `dev_js_1/{BRIEFING,progress}.md` + `explorer_survey_js_1/handoff.md` + `dev_rust_1/handoff.md`.
   - Finish wiring `research/native/dlmm_core.node` via browser-safe `process.dlopen` in `decision.mjs` + O(1) `syncFast` typed-array bridge (`DLMM_DISABLE_NATIVE=1` toggle, zero top-level `node:*` imports in `research/engine/`), strip remaining WT scratch bloat, and slim all 21 non-test files to `<= 950` total (`<= 925` pure) clean multi-line lines (`<= 120` chars, `0` `;`-packing).
   - Fix `JS-1..JS-11` (incl. `evaluation.mjs` `regimeCache` pairing) + regression tests; preserve 41 ordered keys, frozen `DEFAULTS`, 13 `engineSourcePaths`. Pass `research/test.mjs`, `research/*.test.mjs` in both native & `DLMM_DISABLE_NATIVE=1`, and 2 JS benchmarks (`<= 0.27ms` & `<= 1.15ms`).

## Phase B: Repo-Wide LOC Closure (`进度：7/10 -> 8/10`)
- On first freed `dev` slot (sequentially over `research/live/` non-cockpit & `legacy_v0/`), dispatch `dev_live_final_1` (`Model: "flash"`) after scanning exact repo-wide LOC breakdown:
  - Execute final table-driven deduplication on `live-{contract,research,paper,services,inspect}.mjs` + `legacy_v0/*.py` (checking all 91+5 TAP suites & `legacy_v0/tests` + `test_live_bridge.py` + `test_parity.py`) so total repo-wide non-test production LOC is strictly **`<= 8,412` total (`<= 7,950` pure code, zero `;`-packing, `<= 120` cols, clean readable multi-line formatting)**.

## Phase C: `M5` Acceptance, Benchmarks & Independent Gate (`进度：8/10 -> 10/10`)
1. **`M5` Acceptance & 8-Benchmark Worker (`dev_m5_1`, `Model: "flash"`)**:
   - Verify `git diff --exit-code -- research/live/package.json research/live/package-lock.json`.
   - Verify `node research/live/verify-offline.mjs` (91+5 TAP suites, 0 fail, 0 skip, relative import regex + 0 cycles, 22 scripts + 305 DOM IDs).
   - Verify 32+8 = 40 pure-engine CI tests (`paper-native-engine.yml`) pass with `research/live/node_modules` temporarily hidden AND without `.node` (`DLMM_DISABLE_NATIVE=1` / renamed `.node` restored atomically in `try/finally`).
   - Verify `cockpit.test.mjs`, `py_compile`, `a100_research/tests` (incl. `test_parity.py`), `legacy_v0/tests`, `bash -n start.sh scripts/*.sh`, `cargo test --manifest-path rust_core/Cargo.toml`.
   - Verify repo-wide LOC `<= 8,412` total / `<= 7,950` pure code, `0` `;`-packing, `<= 120` cols, zero `_kernel.c`.
   - Run all 8 warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`) vs `HEAD` baselines confirming every item `>= 100x`.
2. **Independent Verification Wave**:
   - `teamwork_preview_challenger` (`Model: "flash"`): Empirical adversarial edge-case verification in isolated `/tmp` probe dir (read-only workspace).
   - `teamwork_preview_auditor` (`Model: "flash"`): Whole-project Forensic Integrity Audit (no sub-scope limits; `CLEAN` required; binary veto on `INTEGRITY VIOLATION`).
   - `teamwork_preview_reviewer` (`Model: "pro"` = Gemini 4 Carbon): Strictly 1 fresh, independent, read-only reviewer auditing `ORIGINAL_REQUEST.md` + full `git diff` from a real DLMM market-making business & protocol perspective (NEVER accommodating dirty historical data), grading `P0/P1/P2` with `file:line` and concrete fix recommendations.
3. **Bounce-back / Closure**:
   - Any `P0/P1` or `INTEGRITY VIOLATION` or Challenger gap bounces back to `dev` (`Model: "flash"`), re-runs `M5`, and spawns a **fresh** Carbon `reviewer` (`Model: "pro"`) until **0 `P0/P1`**, **`CLEAN` Audit**, and **100% tests/benchmarks/LOC pass**.
   - Send final Victory Claim (`进度：10/10`) to Sentinel (`607fb6b3220325a1e0178cef30e79936`).
