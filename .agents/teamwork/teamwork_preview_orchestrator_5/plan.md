# Execution Plan — Checkpoint Seal (`teamwork_preview_orchestrator_5`, `进度：6/10 -> 7/10`)

## Critical LOC Red-Line Policy (Enforced Across All 4 Tracks)
- `HEAD` baseline non-test production code across repo = `17,137` lines (`15,929` pure code).
- Hard user target (`ORIGINAL_REQUEST.md` req #2: delete half the code while preserving all functionality): repo-wide non-test production code (`rust_core/src/*.rs`, `research/`, `a100_research/`, `legacy_v0/`, `scripts/`, `start.sh`) MUST ultimately land `<= 8,412` lines (`<= 7,950` pure code).
- Prior vertical expansion bloated the working tree to ~28k lines. Every `dev` worker MUST genuinely remove redundant simulation/math logic superseded by `rust_core` (while keeping pure fallback parity contracts intact) and eliminate cross-module boilerplate with natural compact multi-line formatting (`0` `;`-packing, `0` bloated vertical splitting of short objects/statements, `<= 120` cols, meaningful comments).

## Wave 1: Complete 4 Active `dev` Tracks (`Model: "flash"`, max 4 concurrent)
1. **`M1b` (`dev_rust_6`, resuming `dev_rust_5`)** — Scope: `rust_core/**`, `research/native/dlmm_core.node`
   - Audit on-disk `rust_core/src/*.rs` & `dev_rust_5/progress.md`; fix any half-finished edits; compress & deduplicate `rust_core/src/*.rs` to `<= 2,050` clean non-test lines (`<= 120` cols, `0` `;`-packing, unit tests in `rust_core/tests/`, empty `[dependencies]`, `#![forbid(unsafe_code)]` on `math/engine/replay/cockpit`).
   - Complete latency optimization (`decideBatch <= 0.12 ms/op`, `rust_replay_segment <= 1.10 ms/op`, all other 5 kernels passing).
   - `cargo test`, `cargo build --release` (0 warnings), atomic swap `research/native/dlmm_core.node` (`cp ... .tmp && mv -f ...`), Node N-API & Python C-ABI `< 1e-9` golden parity pass.
2. **`M4a Pass 2` (`dev_cockpit_4`, resuming `dev_cockpit_3`)** — Scope: `research/live/cockpit/**`
   - Audit on-disk `research/live/cockpit/**` & `dev_cockpit_3/progress.md` + `explorer_phase_a_loc_1/handoff.md`; resolve any partial edits.
   - Finish `WeakMap` + pre-sorted `ensureMarketBinsF64` + allocation-free wrapper optimization (`quoteLpDeposit <= 0.089 ms/op` on mutable & `Object.freeze(mkt)` markets, `quoteSpotSwap <= 0.030 ms/op`, `decodeBinArraysBatch x 60 <= 0.17 ms/op`).
   - Cleanly remove dead code & redundant logic while keeping fallback parity and all 32 tests (`<= 3,285`L or lower cleanly). Pass `cockpit.test.mjs` in native & `DLMM_DISABLE_NATIVE=1` modes + `source-inventory.test.mjs`.
3. **`M2 Pass 2` (`dev_py_4`, resuming `dev_py_3`)** — Scope: `a100_research/**`
   - Audit on-disk `a100_research/*.py` & `dev_py_3/progress.md` + `explorer_phase_a_loc_1/handoff.md`; verify `_kernel.c` is absent; resolve any partial edits.
   - Complete clean PEP-8 deduplication & slimming (`<= 3,779`L or lower cleanly, removing redundant/dead code while preserving `PY-1..PY-5`, public exports, and fallback parity).
   - Pass `.venv/bin/python -m py_compile a100_research/*.py a100_research/tests/*.py` and `a100_research/tests` in BOTH native and `DLMM_DISABLE_NATIVE=1` modes (`29/29`), plus note warmed Python benchmark results.
4. **`M4b/M2b Final` (`dev_live_final_2`, resuming `dev_live_final_1`)** — Scope: `research/live/` (non-cockpit, excl. `package*.json` & `node_modules/`), `legacy_v0/*.py`, `scripts/*`, `start.sh`
   - Audit on-disk edits & `dev_live_final_1/progress.md` + `explorer_loc_blueprint_1/handoff.md`; resolve any partial edits.
   - Complete table-driven deduplication/slimming on `live-{contract,research,paper,services,inspect}.mjs`, 14 CLI wrappers, `terminal-server.mjs`, `verify-offline.mjs`, `source-inventory.mjs`, `legacy_v0/*.py`, `scripts/*`, `start.sh` while preserving all contracts (`LIVE-1..LIVE-7`, `TOKEN_2022_PROGRAM_ID`/`paperTokenSupported`, 80 single-line shims, 305 DOM IDs & 22 `<script defer>` tags, single-line relative imports).
   - Pass `legacy_v0/tests`, `py_compile legacy_v0/*.py`, `bash -n start.sh scripts/*.sh`, `node --check scripts/patch-bigint-buffer.mjs`, and targeted non-cockpit checks (defer `verify-offline.mjs` to sequential post-wave verifier).

## Wave 2: Sequential Post-Wave Validation (`dev_checkpoint_verify_1`, `Model: "flash"`)
- Verify `git diff --exit-code -- research/live/package.json research/live/package-lock.json` (zero diff).
- Verify `.gitignore` excludes `rust_core/target/` while keeping `rust_core/src/`, `Cargo.toml`, `Cargo.lock`, `PROJECT.md`, `.agents/teamwork/`, `research/native/dlmm_core.node`.
- Run sequentially on unified workspace:
  - `node research/live/verify-offline.mjs` (0 fail, 0 skip)
  - `node --test research/live/cockpit/cockpit.test.mjs` (native & `DLMM_DISABLE_NATIVE=1`)
  - `cargo test --manifest-path rust_core/Cargo.toml`
  - `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`
  - `a100_research/tests` (native & `DLMM_DISABLE_NATIVE=1`, 29/29)
  - `legacy_v0/tests`
  - `bash -n start.sh scripts/*.sh`
- Measure exact per-module & repo-wide non-test production LOC (total & pure code, excluding `data/`, `node_modules/`, tests), checking `0` `;`-packing, `<= 120` cols, zero half-finished files.

## Wave 3: State Finalization, Sentinel Handshake & Git Seal
1. Update `teamwork_preview_orchestrator_5/{BRIEFING,progress,handoff}.md` with exact verified metrics, remaining LOC gap to `<= 8,412` / `<= 7,950` (if any), and explicit next-window resume prompt (`M5` full 8-benchmark + hidden-`node_modules` CI + Challenger + Forensic Auditor + Carbon Reviewer).
2. Message Sentinel (`aa9c7bc41c46a5e0d5e7df4398c32c18`) with `"READY_TO_COMMIT"` + full metrics and wait for `"COMMIT_NOW"`.
3. Dispatch `dev_git_checkpoint_1` (`Model: "flash"`), writing its `BRIEFING.md`/`progress.md`/`handoff.md` BEFORE committing, to execute:
   `git checkout -B wip/route1-checkpoint && git add -A && git commit -m "wip: route1 rust_core + multi-track checkpoint (7/10)" && git push -u origin wip/route1-checkpoint && git status`
4. Clean up all crons/subagents and report `进度：7/10` completion to Sentinel.
