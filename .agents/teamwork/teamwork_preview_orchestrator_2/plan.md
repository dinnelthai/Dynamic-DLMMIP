# Resume Execution Plan — Route 1 (Dynamic-DLMMIP)

## Phase 1: Checkpoint Verification (`explorer_checkpoint_1`, `Model: "flash"`)
- Inspect `git status` and `git diff --stat` across the entire repo; verify `research/live/package.json` and `package-lock.json` are clean.
- Measure current non-test production LOC across all buckets matching `ORIGINAL_REQUEST.md` / `PROJECT.md`.
- Inspect `rust_core/src/*.rs` (`dev_rust_2` partial work), check `#![forbid(unsafe_code)]`, `[dependencies]`, current `libdlmm_core.so` / `dlmm_core.node` timestamps & parity/benchmarks.
- Inspect `dev_live_noncockpit_2` partial edits in `start.sh`, `scripts/`, `legacy_v0/`, `research/live/` (non-cockpit), `terminal-assets/`, and run read-only test checks (`node --test`, `bash -n`, `legacy_v0` unittest).

## Phase 2: Complete Stage 1 (`M1b` + `M4b/M2b`)
- Spawn fresh `dev_rust_3` (`Model: "flash"`, exclusive ownership: `rust_core/**`, `research/native/dlmm_core.node`) to finish `rust_core` slimming (`<= 2,100` clean multi-line lines, `#![forbid(unsafe_code)]` on logic modules, 0 deps), pass `cargo test` + golden `< 1e-9` parity, meet all 7 Rust kernel latency targets (`decideBatch <= 0.12ms`, `replay <= 1.10ms`, `screen <= 5.0ms`, `oracle <= 1.8ms`, Cockpit kernels `<= 0.14ms / 0.015ms / 0.030ms`), and rebuild `.so` & `.node`.
- Spawn fresh `dev_live_noncockpit_3` (`Model: "flash"`, exclusive ownership: `research/live/` excl. `cockpit/**` and `package*.json`, `scripts/**`, `start.sh`, `legacy_v0/**`, `docs/prototypes/**`) to finish Option B consolidation (`<= 3,150` total / `<= 2,980` pure code lines, clean multi-line `<= 120` chars, single-line `import`/`export { ... } from` regex compliance, 100% tests green).
- Report Stage 1 milestone submissions to Sentinel (`82eed6fa02644ce39c6af40e6fbd6be2`).

## Phase 3: Stage 2 Integration (`M2` + `M3` + `M4a`, Parallel Disjoint `dev` Workers)
- Wait for `M1b` (`dev_rust_3`) so C-ABI `.so` & N-API `.node` are finalized (and wait for `M4b/M2b` on `live_bridge.py`/`research/live` imports if needed).
- Spawn up to 3 concurrent fresh `dev` workers (`Model: "flash"`, strictly disjoint ownership):
  - `dev_py_1` (`M2`): `a100_research/**` (delete `_kernel.c`, wire `_c_kernel.py` + `engine.py` + `gpu_sweep.py` + `diagnostics.py` to `libdlmm_core.so`, fix PY-1..PY-5, slim to `<= 1,150-1,420` clean PEP-8 lines, pass all `a100_research/tests` incl. `test_parity.py`).
  - `dev_js_1` (`M3`): `research/engine/*.mjs` (exact 13 files) + `research/*.mjs` + `research/*.test.mjs` + `research/test.mjs` (strip WT scratch bloat, wire `process.dlopen` in `decision.mjs` + O(1) `syncFast` typed-array bridge, clean ~900L JS fallback, fix JS-1..JS-11, pass `research/test.mjs` + `engine-parity.test.mjs` + 40 CI tests with/without `.node` and with `node_modules` hidden).
  - `dev_cockpit_1` (`M4a`): `research/live/cockpit/**` (unpack WT single-liners to clean multi-line, wire `dlmm_core.node` + JS fallback, fix CK-1..CK-9, slim to `<= 1,200-1,615` lines, pass `cockpit.test.mjs` + new regression tests).
- Notify Sentinel on `dev` submissions, run Stage 2 independent verification + Carbon review (`Model: "pro"`, strictly 1 reviewer at a time, fresh context, read-only), bounce back any P0/P1 to `dev` until 0 P0/P1.

## Phase 4: M5 & Final Verification Gate -> Victory Claim
- Run full E2E verification, hidden-`node_modules` 32 CI pure-engine tests, `verify-offline.mjs` (91 required + 5 extra + `research/test.mjs`), `cockpit.test.mjs`, `py_compile`, `a100_research/tests`, `legacy_v0/tests`, `bash -n`, `git diff --exit-code -- research/live/package.json research/live/package-lock.json`.
- Verify repo-wide production LOC `<= 8,412` total / `<= 7,950` pure code (clean multi-line formatting).
- Run fair 8-benchmark suite (`warmup >= 150ms, sample >= 300ms` vs `HEAD` baseline, all 8 items `>= 100x`).
- Run Tier-5 Adversarial Hardening (`teamwork_preview_challenger` `flash`) -> Whole-Project Forensic Auditor (`teamwork_preview_auditor` `flash`, CLEAN required) -> Final Fresh Carbon Reviewer (`teamwork_preview_reviewer` `pro`, 0 P0/P1 required).
- Bounce back any P0/P1 or INTEGRITY VIOLATION until resolved, then deliver final Victory Claim with full evidence paths to Sentinel (`82eed6fa02644ce39c6af40e6fbd6be2`).
