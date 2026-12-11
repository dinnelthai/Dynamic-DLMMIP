# Execution Plan — Route 1 (Dynamic-DLMMIP)

## Phase 0: Comprehensive Survey (3 Parallel Explorers)
1. **Explorer 1 (`explorer_survey_py`)**:
   - Inspect `git status` and `git diff` across the repo (especially uncommitted intermediate edits in `a100_research/`, `research/`, `scripts/`).
   - Map `a100_research/*.py`, `a100_research/_kernel.c`, `legacy_v0/*.py`, and their tests (`a100_research/tests`, `legacy_v0/tests`).
   - Measure exact non-test production LOC in Python/C directories vs `HEAD` baseline (`17,137` total / `15,929` pure code).
   - Verify exact failure/bug sites in Python layer (`split_chronological` purge, integer validation rejecting `bool`/`float`, `tot_y < op_cost`, `cur_u + margin` rebalance threshold, plus any newly discovered DLMM/data/backtest bugs).
   - Document inputs/outputs/signatures needed from `rust_core` C-ABI `.so` for `replay_segment_exact`, `screen_configs_gpu`, `compute_oracle_bounds`, etc.
2. **Explorer 2 (`explorer_survey_js`)**:
   - Map `research/` (`engine/*.mjs`, `engine-source-paths.mjs`, `engine-parity.test.mjs`, `test.mjs`, `.github/workflows/paper-native-engine.yml`).
   - Inspect uncommitted modifications (including `research/engine/forecast.mjs` `_regScratch` vs `evaluation.mjs:89` `fp.regimeCache`).
   - Map all 13 `engine-source-paths.mjs` paths, 41 ordered keys of `createResearchEngine()`, `Engine.DEFAULTS` freezing contract, and the 32 pure-engine CI tests when `research/live/node_modules` is hidden.
   - Analyze how to slim the pure JS reference/fallback to `~900` lines while preserving 100% behavioral parity and single-line relative `.mjs` import/export regex + acyclicity.
   - Audit atomic validation in `applyAction`/`apply_action` and discover any additional JS engine / state transition / numerical / DLMM bugs.
3. **Explorer 3 (`explorer_survey_cockpit`)**:
   - Map `research/live/` (`cockpit/*`, `cockpit-server.mjs`, `verify-offline.mjs`, `terminal.html`, `package.json`, `package-lock.json`), `start.sh`, `scripts/*.sh`.
   - Check Node v22.23.5 N-API header/symbol availability (manual `#[repr(C)]` N-API FFI over Node's exported `napi_*` C symbols via `process.dlopen`, zero external Rust crates, zero `package.json`/`package-lock.json` edits) and `rustc 1.100.0` / `cargo 1.100.0` environment.
   - Verify all 91 TAP suites in `verify-offline.mjs`, regex for relative `.mjs` imports/exports, 22 `terminalScriptNames` & `terminal.html` DOM IDs.
   - Verify all Cockpit / Meteora DLMM / server bugs listed in `ORIGINAL_REQUEST.md` AND investigate additional DLMM protocol, Token-2022, fee/math, concurrency, and server security bugs.

## Phase 1: Architecture & Decomposition (`PROJECT.md`)
- Merge Survey reports into `PROJECT.md`:
  - Exact module boundaries & file ownership map
  - Complete Feature Inventory (every feature assigned to a milestone)
  - Precise C-ABI & N-API ABI contract for `rust_core`
  - Pure JS ~900-line fallback contract & LOC budget allocation across Python, JS Engine, Cockpit, Scripts, and `rust_core` (targeting <= 7,500 pure code to leave margin under 7,950 / 8,412)
  - Baseline benchmark script plan (fair warmup >= 150ms, sample >= 300ms vs `git show HEAD:...` or clean worktree baseline).

## Phase 2: Build `rust_core` + Python + JS + Cockpit Integration
- Max 4 concurrent `dev` workers (`Model: "flash"`), strictly disjoint file ownership.
- After clean milestone integration, run independent checks (`teamwork_preview_challenger` + `teamwork_preview_auditor`) and submit to **1 fresh Carbon `reviewer`** (`Model: "pro"`).
- Notify Sentinel on `dev` submission, `reviewer` rejection (bounce back to `dev` until 0 P0/P1), and `reviewer` approval.

## Phase 3: Final Hardening, Fair Benchmarks (>=100x), E2E & Victory Claim
- Run all required test commands, LOC verification, hidden-`node_modules` pure-JS 32-test verification, 8 fair benchmarks (>=100x), Tier-5 adversarial Challenger, Whole-Project Forensic Auditor (CLEAN), and final Carbon Reviewer (0 P0/P1).
- Report final completion with full evidence paths to Sentinel for Victory Audit.
