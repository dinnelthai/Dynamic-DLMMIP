# BRIEFING — 2026-12-11T13:34:00Z

## Mission
Seamlessly resume Route 1 execution from `13:29Z` (`进度：6/10`) in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`: finish `M4a` (`dev_cockpit_2`), `M1b` (`dev_rust_5`), `M2` (`dev_py_2`), and `M3` (`dev_js_2`), execute final `M4b/M2b` table-driven deduplication so repo-wide non-test production LOC hits `<= 8,412` total (`<= 7,950` pure), and clear `M5` acceptance matrix + 8 fair `>=100x` benchmarks + Challenger + Forensic Auditor (`CLEAN`) + strictly 1 fresh Carbon Reviewer (`0 P0/P1`).

## 🔒 My Identity
- Archetype: teamwork_preview_orchestrator (Project Orchestrator, `teamwork_preview_orchestrator_4`)
- Roles: orchestrator, user_liaison, human_reporter, successor
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_4
- Original parent: Sentinel
- Original parent conversation ID: 607fb6b3220325a1e0178cef30e79936
- Level: Project Orchestrator (top-level, resumed from `teamwork_preview_orchestrator_3` at `13:29Z` pause checkpoint)

## 🔒 My Workflow
- **Pattern**: Project Pattern (Resumed Disjoint Parallel Dev Tracks `Model: "flash"` max 4 concurrent -> Final M4b/M2b Deduplication -> M5 Full Acceptance & 8-Benchmark Verification -> Verification Gate [Challenger `flash` + Forensic Auditor `flash` + strictly 1 fresh read-only Carbon Reviewer `pro`] -> Bounce-back to `dev` + fresh Carbon Reviewer on any P0/P1 or INTEGRITY VIOLATION -> Victory Claim)
- **Scope document**: /home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md
1. **Decompose**: Inherited from `PROJECT.md` and `teamwork_preview_orchestrator_3` (`M1b`, `M2`, `M3`, `M4a`, `M4b/M2b` final pass, `M5`).
2. **Dispatch & Execute**:
   - **Direct (disjoint parallel waves + strict gate)**: Dispatch `dev_cockpit_2` (`M4a`), `dev_rust_5` (`M1b`), `dev_py_2` (`M2`), `dev_js_2` (`M3`) across 4 disjoint `dev` slots (`Model: "flash"`). On first freed `dev` slot, dispatch final table-driven deduplication of `live-{contract,research,paper,services,inspect}.mjs` & `legacy_v0/*.py` to hit repo-wide `<= 8,412` total / `<= 7,950` pure LOC. Then run `M5` full acceptance + 8 benchmarks + Challenger (`flash`) + Forensic Auditor (`flash`) + strictly 1 fresh read-only Carbon Reviewer (`pro`).
3. **On failure**:
   - Retry -> Replace -> Redistribute -> Redesign (Project Orchestrator never escalates).
   - Any Carbon Reviewer P0/P1 bounces back to `dev` to fix and re-reviews with a fresh Carbon Reviewer until 0 P0/P1 and 100% tests pass.
   - Any Forensic Auditor INTEGRITY VIOLATION is a non-negotiable binary veto; forward full evidence for remediation.
4. **Succession**: Self-succeed at >= 20 spawns (once active non-orchestrator subagents complete) or if context grows too large; write soft `handoff.md`, kill crons, copy living state files to `_gen<N>`, spawn successor passing Sentinel ID `607fb6b3220325a1e0178cef30e79936`.
- **Work items**:
  1. M4a (`dev_cockpit_2`): Verify 6 backend `.mjs` + finish `public/` 3 files (`<= 1,200`L total, `<= 1,000` pure) + `cockpit.test.mjs` + 3 benchmarks [in-progress]
  2. M1b (`dev_rust_5`): Verify `rust_core/src/*.rs` + finish `decideBatch` (`<=0.12ms`) & `rust_replay_segment` (`<=1.10ms`) + slim `<= 2,050`L + rebuild `.so`/`.node` + `cargo test` + parity [in-progress]
  3. M2 (`dev_py_2`): Verify `a100_research/*.py` + finish `.so` wiring + fix `PY-1..PY-5` + slim `<= 1,150`L + `a100_research/tests` (incl. `test_parity.py`) + 3 benchmarks [in-progress]
  4. M3 (`dev_js_2`): Verify `research/engine/*.mjs` & `research/*.mjs` + finish `.node` wiring + `<= 950`L fallback + fix `JS-1..JS-11` (incl. `regimeCache`) + `research/*.test.mjs` + 32 pure-engine CI tests [in-progress]
  5. M4b/M2b Final Deduplication: Deep table-driven deduplication on `live-{contract,research,paper,services,inspect}.mjs` & `legacy_v0/*.py` so repo-wide non-test LOC `<= 8,412` total / `<= 7,950` pure [queued]
  6. M5 & Verification Gate: Full acceptance matrix + 8 fair `>=100x` benchmarks + LOC gate + Challenger + Forensic Auditor CLEAN + strictly 1 fresh Carbon Reviewer 0 P0/P1 [pending]
- **Current phase**: 2 (Parallel continuation of `M4a`, `M1b`, `M2`, `M3` across 4 disjoint `dev` slots)
- **Current focus**: Dispatching `dev_cockpit_2`, `dev_rust_5`, `dev_py_2`, `dev_js_2`

## 🔒 Key Constraints
- Dispatch-only orchestrator: NEVER edit source code, run builds/tests directly, or explore source code directly.
- Max 4 concurrent `dev` subagents (`Model: "flash"` = Gemini 4 Neon).
- Strictly 1 active `reviewer` at a time (`Model: "pro"` = Gemini 4 Carbon), always fresh independent context, strictly read-only, audits ONLY `ORIGINAL_REQUEST.md` + `git diff` from real DLMM market-making business & protocol perspective (`P0/P1/P2` with `file:line` + concrete fix; NEVER accommodate dirty historical data).
- Any `P0` or `P1` bounces back to `dev`; any Forensic Auditor `INTEGRITY VIOLATION` is a non-negotiable binary veto.
- Mandatory Real-Time Node Sync: Immediately `send_message` to Sentinel `607fb6b3220325a1e0178cef30e79936` (2-3 sentences starting with `进度：X/10`) on every key node (`dev` submits, `reviewer` rejects, `reviewer` approves, final victory claim).
- Do NOT modify `research/live/package.json` or `research/live/package-lock.json`.
- Zero external crate dependencies in `rust_core/Cargo.toml`; `#![forbid(unsafe_code)]` on `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`.
- Production non-test LOC `<= 8,412` (pure code `<= 7,950`), clean readable multi-line formatting with meaningful comments (zero single-line semicolon packing, `<= 120` chars/line).
- Never reuse a subagent after handoff — always spawn fresh.
- Pass `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` verbatim in every subagent dispatch.

## Current Parent
- Conversation ID: 607fb6b3220325a1e0178cef30e79936
- Updated: 2026-12-11T13:34:00Z

## Key Decisions Made
- Resuming directly from `13:29Z` pause checkpoint (`进度：6/10`): completed foundation (`PROJECT.md`, `rust_core` base, `.node`/`.so`, `_kernel.c` deleted, `start.sh`+`scripts/*`=239L, `terminal.html`+`css`=146L, `terminal-assets/*`=278L, pass 1/2 live/legacy deduplication) is preserved without re-work.
- Spawning 4 fresh disjoint workers (`dev_cockpit_2`, `dev_rust_5`, `dev_py_2`, `dev_js_2`, `Model: "flash"`) with explicit instruction to inspect on-disk state + predecessor checkpoints first and enforce clean multi-line formatting (`<= 120` cols, `0` `;` packing, meaningful comments) plus aggressive clean LOC discipline so final repo-wide LOC lands safely under `<= 8,412` / `<= 7,950`.
- Parallel peer safety rule: workers MUST NOT rename `research/live/node_modules` or run `verify-offline.mjs` concurrently; `dev_rust_5` swaps `research/native/dlmm_core.node` atomically (`cp ... .tmp && mv ...`) with unchanged N-API/C-ABI contracts.

## Team Roster
| Agent | Type | Work Item | Status | Conv ID |
|---|---|---|---|---|
| `dev_cockpit_2` | teamwork_preview_worker (`flash`) | M4a: 32/32 tests pass, CK-1..CK-8 added, 0 `>120`/`;` (awaiting LOC trim & 30-bin bench) | completed (retired) | `a3948c949a6057342788dd85a709c236` |
| `dev_rust_5` | teamwork_preview_worker (`flash`) | M1b: `rust_core` `<=2,050`L, `decideBatch`/`replay` latency, rebuild `.so`/`.node` | in-progress | `53babc43ee44a8be280da61e1da257a3` |
| `dev_py_2` | teamwork_preview_worker (`flash`) | M2: `a100_research` `.so` wiring, `PY-1..PY-5`, 29/29 tests pass (pending M1b bench & LOC trim) | completed (retired) | `f9fb61007110d0b60015850fce016c2b` |
| `dev_js_2` | teamwork_preview_worker (`flash`) | M3: 190/190 CI + 54/54 + test.mjs pass, benchmarks `0.251ms`/`0.246ms`, `2,582`L | completed (retired) | `533719a9f1a20af52c3a78dd2ac4524d` |
| `explorer_loc_blueprint_1` | teamwork_preview_explorer (`inherit`) | Phase B read-only LOC deduplication blueprint for `live-*.mjs` & `legacy_v0/*.py` | completed (retired) | `43d0c710363b7772a1791d0a40eecbfe` |
| `dev_live_final_1` | teamwork_preview_worker (`flash`) | M4b/M2b Final: Table-driven deduplication on `live-5`, 14 wrappers, `legacy_v0/*.py` | in-progress | `74e151d25c2784fc0b6fbd891e61aa0b` |
| `explorer_phase_a_loc_1` | teamwork_preview_explorer (`inherit`) | Audit `cockpit/` (`5,125`L) & `a100_research/` (`5,712`L) + `quoteLpDeposit` perf | completed (retired) | `0e3dbe4a93d5a7d1752d28b6b6ab8315` |
| `dev_cockpit_3` | teamwork_preview_worker (`flash`) | M4a Pass 2: WeakMap/sort `quoteLpDeposit` <=0.025ms + clean slim `5,125 -> <=3,285..3,565`L | in-progress | `25b2331578d07ad2ec1f0bc1133c24ec` |
| `dev_py_3` | teamwork_preview_worker (`flash`) | M2 Pass 2: PEP-8 slim `5,712 -> <=3,779`L + 29/29 tests + 3x 100x bench | in-progress | `34a3caff81052b38d11fa34b81470cc9` |

## Succession Status
- Succession required: no
- Spawn count: 9 / 20
- Pending subagents: 53babc43ee44a8be280da61e1da257a3, 74e151d25c2784fc0b6fbd891e61aa0b, 25b2331578d07ad2ec1f0bc1133c24ec, 34a3caff81052b38d11fa34b81470cc9
- Predecessor: teamwork_preview_orchestrator_3
- Successor spawned: not yet spawned
- Successor generation: none
- Successor state folder: none

## Active Timers
- Heartbeat cron: b946185e2e0abbf55475a071959a1058/task-57 (`*/20 * * * *`)
- Safety timer: none
- On succession: kill all timers before spawning successor
- On context truncation: handle timers per State Recovery step 4

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` — immutable user request
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md` — architecture, milestones, contracts, LOC budget, bug matrix
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_3/` — predecessor checkpoint
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_4/{DISPATCH,BRIEFING,plan,progress}.md` — current orchestrator state
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_m4b_{a,b,c}/handoff.md` — M4b/M2b partial handoffs
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/{dev_cockpit_1,dev_rust_4,dev_py_1,dev_js_1}/` — interrupted track checkpoints
