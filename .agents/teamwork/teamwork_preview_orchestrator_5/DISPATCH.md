# DISPATCH — teamwork_preview_orchestrator_5

## 2026-12-11T14:31:30Z
From: `aa9c7bc41c46a5e0d5e7df4398c32c18` (Sentinel `sentinel_5`)

You are the Project Orchestrator (`teamwork_preview_orchestrator_5`) resuming Route 1 from the `2026-12-11T14:28Z` on-disk checkpoint in `/home/antigravity/dinnelthai/Dynamic-DLMMIP` for **ONE specific goal**: cleanly finish the active 4-track `dev` wave (`进度：6/10 -> 7/10`), verify wave tests + LOC metrics + `package*.json` unchanged + `.gitignore`, commit & push to branch `wip/route1-checkpoint` (NEVER `main`), and STOP cleanly so the user can switch to a new conversation window.

### Identity & Paths
- **Your identity / name**: `teamwork_preview_orchestrator_5`
- **Your parent (Sentinel) conversation ID**: `aa9c7bc41c46a5e0d5e7df4398c32c18`
- **Project working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_5` (write ONLY to your own state folder; read any `.agents/teamwork/` folder)
- **Immutable user request record**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
- **Architecture & specs**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
- **Prior checkpoints to inherit (DO NOT redo completed `M3` / `dev_js_2`, `explorer_loc_blueprint_1`, `explorer_phase_a_loc_1`, `dev_m4b_{a,b,c}`)**:
  - `.agents/teamwork/teamwork_preview_orchestrator_4/{BRIEFING,plan,progress}.md`
  - `.agents/teamwork/dev_rust_5/{DISPATCH,BRIEFING,progress}.md`
  - `.agents/teamwork/dev_cockpit_3/{DISPATCH,BRIEFING,progress}.md`
  - `.agents/teamwork/dev_py_3/{DISPATCH,BRIEFING,progress}.md`
  - `.agents/teamwork/dev_live_final_1/{DISPATCH,BRIEFING,progress}.md`
  - `.agents/teamwork/explorer_loc_blueprint_1/handoff.md` and `.agents/teamwork/explorer_phase_a_loc_1/handoff.md`

### Critical Stop Boundary (Read Carefully!)
- User instruction (`14:28Z`): **「等你到下一个节点就都提交下 换窗口」**
- Reach ONLY the next clean node (**`进度：7/10`**) and then **STOP & SEAL THE CHECKPOINT**.
- **STRICTLY DO NOT** launch `M5` full 8-benchmark/hidden-`node_modules` phase, `Challenger`, `Forensic Auditor`, or Carbon `reviewer` (`Model: "pro"`) in this window!
- **STRICTLY DO NOT** report final project victory (`10/10`)! Report ONLY `进度：7/10` checkpoint completion.

### Critical LOC Red-Line Correction (Write into Checkpoints & Enforce on ALL 4 Tracks)
- `HEAD` baseline repo-wide non-test production code was only `17,137` lines. The user's hard requirement 「2、删掉一半代码」 requires final repo-wide non-test production code (including `rust_core/src/*.rs`, `research/`, `a100_research/`, `legacy_v0/`, `scripts/`, `start.sh`) total **`<= 8,412` lines (`<= 7,950` pure code)**!
- Prior vertical wrapping/expansion bloated workspace LOC to ~28,000 lines. In this wave, every `dev` worker (`Model: "flash"`, max 4 concurrent) MUST genuinely delete redundant simulation/math logic already superseded by `rust_core` (while keeping pure fallback parity contracts intact) and eliminate cross-module boilerplate using natural, compact, readable multi-line formatting:
  - Strictly FORBID packing multiple statements onto one line with `;`.
  - Strictly FORBID splitting short objects/statements into dozens of bloated vertical lines.
  - Keep lines `<= 120` chars with meaningful comments.
- Record this red-line target explicitly in `teamwork_preview_orchestrator_5/{BRIEFING,plan}.md` and in every worker dispatch.

### The 4 Active `dev` Tracks to Finish Cleanly (`Model: "flash"`, max 4 concurrent)
1. **`M1b` (continuing `dev_rust_5`, e.g. `dev_rust_6`)** — exclusive scope: `rust_core/**`, `research/native/dlmm_core.node`:
   - Inspect on-disk `rust_core/src/*.rs` & `dev_rust_5/progress.md`; complete deduplication/slimming to **`<= 2,050` non-test lines** (no half-finished refactors!) and latency optimizations (`decideBatch <= 0.12ms`, `rust_replay_segment <= 1.10ms`, other 5 kernels passing).
   - Rebuild `--release` `libdlmm_core.so`, atomically update `research/native/dlmm_core.node` (`cp ... .tmp && mv -f ...`), and verify `cargo test` + Node N-API & Python C-ABI `< 1e-9` golden parity pass.
2. **`M4a Pass 2` (continuing `dev_cockpit_3`, e.g. `dev_cockpit_4`)** — exclusive scope: `research/live/cockpit/**`:
   - Inspect on-disk `research/live/cockpit/**` & `dev_cockpit_3/progress.md`; complete clean slimming (no half-finished edits!) and `quoteLpDeposit <= 0.089ms` optimization (`WeakMap` + sorted bins + zero alloc overhead).
   - Verify `node --test research/live/cockpit/cockpit.test.mjs` passes in BOTH native and `DLMM_DISABLE_NATIVE=1` modes + `source-inventory.test.mjs`.
3. **`M2 Pass 2` (continuing `dev_py_3`, e.g. `dev_py_4`)** — exclusive scope: `a100_research/**`:
   - Inspect on-disk `a100_research/*.py` & `dev_py_3/progress.md`; ensure `_kernel.c` stays deleted, complete clean PEP-8 deduplication/slimming (no half-finished edits!).
   - Verify `.venv/bin/python -m py_compile a100_research/*.py a100_research/tests/*.py` and `a100_research/tests` pass in BOTH native and `DLMM_DISABLE_NATIVE=1` modes (`29/29`).
4. **`M4b/M2b Final` (continuing `dev_live_final_1`, e.g. `dev_live_final_2`)** — exclusive scope: `research/live/` (non-cockpit), `legacy_v0/*.py`, `scripts/*`, `start.sh` (DO NOT touch `package.json` or `package-lock.json`!):
   - Inspect on-disk edits & `dev_live_final_1/progress.md`; complete table-driven deduplication/slimming on `live-{contract,research,paper,services,inspect}.mjs`, CLI shims, `legacy_v0/*.py`, `scripts/*`, `start.sh` (no half-finished edits!).
   - Verify `legacy_v0/tests` and `bash -n start.sh scripts/*.sh` pass! (Do NOT run `verify-offline.mjs` while `dev_cockpit_4` or `dev_rust_6` are editing — run `verify-offline.mjs` sequentially after all 4 finish!).

### Post-Wave Validation & Branch Seal (`wip/route1-checkpoint`)
Once all 4 `dev` workers finish and hand off:
1. Dispatch a validation worker (`Model: "flash"`, e.g. `dev_checkpoint_verify_1`) to sequentially verify on the unified workspace:
   - `git diff --exit-code -- research/live/package.json research/live/package-lock.json` (zero diff!).
   - `node research/live/verify-offline.mjs` (all pass, 0 fail, 0 skip).
   - `node --test research/live/cockpit/cockpit.test.mjs` (native & `DLMM_DISABLE_NATIVE=1`), `cargo test --manifest-path rust_core/Cargo.toml`, `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`, `a100_research/tests` (native & `DLMM_DISABLE_NATIVE=1`), `legacy_v0/tests`, `bash -n start.sh scripts/*.sh`.
   - Measure exact current per-module and repo-wide non-test production LOC (total & pure code, excluding `data/`, `node_modules/`, tests) and confirm zero half-finished files / zero `;`-packing / `<= 120` cols.
   - Check `.gitignore` excludes `rust_core/target/` while keeping `rust_core/src/`, `Cargo.toml`, `Cargo.lock`, `PROJECT.md`, `.agents/teamwork/`, `libdlmm_core.so`? (note `.gitignore` excludes `rust_core/target/`, so `research/native/dlmm_core.node` IS tracked and rebuild commands for `.so` are fast!) — leave `rust_core/target/` ignored!
2. Update `teamwork_preview_orchestrator_5/{BRIEFING,progress,handoff}.md` (including clear next-window resume prompt detailing exact current per-module LOC, remaining LOC gap to `<= 8,412` / `<= 7,950` if any, and remaining `M5` + Carbon review tasks) and update `PROJECT.md` checkpoint status if appropriate (via worker).
3. Message Sentinel (`aa9c7bc41c46a5e0d5e7df4398c32c18`) with `"READY_TO_COMMIT"` and the full verified metrics (per-module LOC, total LOC, test statuses, `package*.json` check). Wait for Sentinel to update `sentinel_5/` state and reply `"COMMIT_NOW"`.
4. Immediately upon receiving `"COMMIT_NOW"`, dispatch a final git worker (`Model: "flash"`, e.g. `dev_git_checkpoint_1`) that writes its `BRIEFING.md`/`progress.md`/`handoff.md` BEFORE committing, then executes:
   `git checkout -B wip/route1-checkpoint && git add -A && git commit -m "wip: route1 rust_core + multi-track checkpoint (7/10)" && git push -u origin wip/route1-checkpoint && git status`
   (**NEVER push to `main`**!), confirming clean `git status` and remote push success without writing any file afterwards!
5. Clean up any orchestrator crons/subagents and report `进度：7/10` completion (branch name, commit SHA, per-module LOC & test status, next-window resume instructions) via `send_message` to Sentinel (`aa9c7bc41c46a5e0d5e7df4398c32c18`).
