# Execution Plan — Route 1 Checkpoint Resumption (`teamwork_preview_orchestrator_3`)

## Stage 1 (Immediate Parallel Resume, 2 `dev` workers, `Model: "flash"`)
1. **`M1b` (`dev_rust_4`)** — Exclusive ownership: `rust_core/**`, `research/native/dlmm_core.node`:
   - Inspect `dev_rust_3` on-disk state (`rust_core/src/*.rs` ~4,848 formatted lines, `cargo test` 7/7 passing, unified `eval_candidates_core`).
   - Capture golden numerical reference in isolated `$SCRATCH` for all Node N-API & Python C-ABI exports before any `.rs` modification.
   - Optimize `eval_candidates_core` & `replay_segment_core` so `decideBatch <= 0.12 ms/op` and `rust_replay_segment(T=50, delay=10) <= 1.10 ms/op` while keeping the other 5 kernels passing (`quoteSpotSwap <= 0.015ms`, `quoteLpDeposit <= 0.025ms`, `decodeBinArraysBatch <= 0.14ms`, `rust_screen_configs <= 5.0ms`, `rust_oracle_windows <= 1.8ms`).
   - Slim `rust_core/src/*.rs` to `<= 2,050` clean multi-line lines (`<= 120` chars/line, ZERO multi-statement `;` packing, `#![forbid(unsafe_code)]` on `math.rs`/`engine.rs`/`replay.rs`/`cockpit.rs`, zero `[dependencies]`, 100% identical C-ABI & N-API contracts).
   - Rebuild `--release`, atomically update `research/native/dlmm_core.node` (`cmp -s`), verify `< 1e-9` golden parity on Node & Python + all 7 warmed benchmarks (`warmup >= 150ms, sample >= 300ms`).
2. **`M4b/M2b` (`dev_live_noncockpit_4`)** — Exclusive ownership: `research/live/` (excl. `cockpit/**`, `package*.json`, `node_modules/`), `scripts/**`, `start.sh`, `legacy_v0/**`:
   - Inspect `dev_live_noncockpit_3` partial slimming (`legacy_v0/*.py`, `terminal-assets/{paper,shadow,performance,review,app}.js`).
   - Unpack `;`-packed lines in `start.sh` and `scripts/*` (`<= 120` cols).
   - Finish `legacy_v0/*.py` slimming & `<= 120` col wrapping (`<= 400` L, `simulator.py` validation intact).
   - Finish `terminal-assets/*` + `terminal.html` + `terminal-assets.mjs` consolidation (`<= 680` total / `<= 520` pure, 22 scripts, 305 DOM IDs).
   - Consolidate ~98 `research/live/*.mjs` modules into ~5–6 clean shared cores (keeping `node_modules`-dependent SDK code isolated so the 32 pure-engine CI tests require zero `node_modules`) + single-line `export { ... } from './live-*.mjs';` shims (`<= 120` cols, matching `source-inventory.mjs:31` regex), preserving all 14 `cli.mjs` subcommands and `LIVE-1..LIVE-7` fixes.
   - Hit combined scope budget `<= 3,150` total lines / `<= 2,980` pure code lines with 100% passing tests.
3. **Node Sync**: Immediately notify Sentinel (`e59ef2928b1ad0ff57a7658750427448`) as each Stage 1 `dev` submits work.

## Stage 2 (Parallel Integration, 3 `dev` workers, `Model: "flash"`)
Once `M1b` and `M4b/M2b` complete:
1. **`M2` (`dev_py_1`)** — Exclusive ownership: `a100_research/**`:
   - Delete `a100_research/_kernel.c`; wire `_c_kernel.py`, `engine.py`, `gpu_sweep.py`, `diagnostics.py` to `rust_core/target/release/libdlmm_core.so`.
   - Fix `PY-1..PY-5` + regression tests; slim `a100_research/*.py` to `<= 1,150` clean multi-line PEP-8 lines (`<= 120` cols); pass `py_compile` & all `a100_research/tests` (incl. `test_parity.py`).
2. **`M3` (`dev_js_1`)** — Exclusive ownership: `research/engine/*.mjs` (exact 13 files), `research/*.mjs`, `research/*.test.mjs`, `research/test.mjs`:
   - Strip WT scratch bloat; add ~15L `process.dlopen` loader in `decision.mjs` + O(1) `syncFast` typed-array bridge (`DLMM_DISABLE_NATIVE=1` toggle); restore clean pure-JS fallback (`<= 950` L across `research/engine/` + `research/` root).
   - Fix `JS-1..JS-11` + regression tests; verify 41 ordered keys, frozen `DEFAULTS`, `research/test.mjs`, `engine-parity.test.mjs`, and 40 CI tests with & without native addon.
3. **`M4a` (`dev_cockpit_1`)** — Exclusive ownership: `research/live/cockpit/**`:
   - Unpack WT one-liners to clean multi-line JS/HTML/CSS (`<= 120` cols); wire `dlmm_core.node` (`decodeBinArraysBatch`, `decodeBinArray`, `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `marketExitDepthSol`) + slim JS fallback.
   - Fix `CK-1..CK-9` + regression tests in `cockpit.test.mjs`; slim `research/live/cockpit/` to `<= 1,200` total lines.
4. **Node Sync**: Notify Sentinel (`e59ef2928b1ad0ff57a7658750427448`) on Stage 2 `dev` submissions.

## Stage 3 (`M5` Full Regression, Benchmarks, LOC Gate, Adversarial + Forensic + Carbon Review Loop)
1. **Integration & Benchmark Verification (`dev_m5_1`, `Model: "flash"`)**:
   - Run full acceptance matrix (`git diff --exit-code -- research/live/package.json research/live/package-lock.json`, `node research/live/verify-offline.mjs` 91+5 TAP suites + `research/test.mjs`, hidden `research/live/node_modules` 40 CI suites [32 live + 8 research], `cockpit.test.mjs`, `py_compile`, `a100_research/tests` incl. `test_parity.py`, `legacy_v0/tests`, `bash -n start.sh scripts/*.sh`).
   - Run fair 8-benchmark harness (`warmup >= 150ms, sample >= 300ms` vs `HEAD` baselines) confirming all 8 items `>= 100x`.
   - Audit repo-wide non-test production LOC `<= 8,412` total / `<= 7,950` pure code (`0` multi-statement `;` packing, clean readable multi-line code).
2. **Parallel Independent Verification & Carbon Review Gate**:
   - Spawn `teamwork_preview_challenger` (`Model: "flash"`, adversarial edge-case probes in isolated `/tmp` dir, read-only workspace), `teamwork_preview_auditor` (`Model: "flash"`, whole-project forensic integrity audit, binary veto), and strictly **1** fresh read-only `teamwork_preview_reviewer` (`Model: "pro"` = Gemini 4 Carbon, auditing ONLY `ORIGINAL_REQUEST.md` + `git diff` from real DLMM market-making business & protocol perspective, grading `P0/P1/P2` with `file:line` & concrete fixes).
   - Immediately sync review verdict to Sentinel (`e59ef2928b1ad0ff57a7658750427448`).
   - If ANY `P0/P1` or `INTEGRITY VIOLATION` or Challenger bug is found: bounce back to fresh `dev` (`Model: "flash"`), fix & add regression test, re-run verification + spawn a **fresh** Carbon `reviewer` (`Model: "pro"`), repeating until **0 `P0/P1`**, **`CLEAN` Forensic Audit**, **0 Challenger gaps**, and **100% tests/benchmarks/LOC green**.
3. **Final Victory Claim**:
   - Write final `handoff.md`, cancel heartbeat cron, and send concise final Victory Claim + complete artifact/verification summary to Sentinel (`e59ef2928b1ad0ff57a7658750427448`).
