# BRIEFING — 2026-12-11T10:50:30Z

## Mission
Resume and complete Route 1 in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`: finish M1b (`rust_core` slimming/100x perf) and M4b/M2b (`research/live/` non-cockpit, `scripts/`, `start.sh`, `legacy_v0/`), integrate M2 (Python C-ABI `.so`, delete `_kernel.c`), M3 (JS engine `.node` + ~900L fallback), M4a (Cockpit `.node` + DLMM/Token-2022/server security), and pass M5 (E2E + 8 fair benchmarks >=100x + LOC <=8,412 / <=7,950 + Challenger + Forensic Auditor CLEAN + Carbon Reviewer 0 P0/P1).

## 🔒 My Identity
- Archetype: teamwork_preview_orchestrator (Project Orchestrator)
- Roles: orchestrator, user_liaison, human_reporter, successor
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2
- Original parent: Sentinel
- Original parent conversation ID: 82eed6fa02644ce39c6af40e6fbd6be2
- Level: Project Orchestrator (top-level, resumed from `teamwork_preview_orchestrator_1`)

## 🔒 My Workflow
- **Pattern**: Project Pattern (Checkpoint Verification -> Disjoint dev implementation [max 4 concurrent `flash`] -> Independent Verification Wave [Challenger `flash` + Forensic Auditor `flash` + strictly 1 fresh read-only Reviewer `pro` = Carbon] -> Bounce-back on ANY P0/P1 or INTEGRITY VIOLATION -> M5 Final Verification Gate -> Victory Claim)
- **Scope document**: /home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md
1. **Decompose**: Completed in `PROJECT.md` (Step 0/0b surveys preserved from `orchestrator_1`).
2. **Dispatch & Execute**:
   - **Direct (iteration loop per milestone / integration gate)**: Verify on-disk checkpoint -> Dispatch disjoint `dev` workers (`Model: "flash"`, max 4 concurrent) -> Verify independently (Challenger + Forensic Auditor [`flash`] + strictly 1 fresh read-only Reviewer [`pro` = Carbon]).
3. **On failure**:
   - Retry -> Replace -> Redesign -> Escalate never (Project Orchestrator must redesign).
   - Any Reviewer P0/P1 bounces back to `dev` and re-reviews with a fresh Reviewer until 0 P0/P1 and all tests pass.
   - Any Forensic Auditor INTEGRITY VIOLATION is a non-negotiable binary veto; forward full evidence to Explorer/Worker for remediation.
4. **Succession**: Self-succeed at >= 20 spawns (when all non-sub-orchestrator subagents complete) or if context grows too large; write soft `handoff.md`, kill crons, copy living state files to `_gen<N>`, spawn successor via `self` passing parent ID `82eed6fa02644ce39c6af40e6fbd6be2`.
- **Work items**:
  1. Checkpoint Verification of `dev_rust_2` (M1b) & `dev_live_noncockpit_2` (M4b/M2b) on-disk state [in-progress]
  2. M1b: Finish `rust_core` (`<=2,100`L clean multi-line, all 7 kernels >=100x, `.so` + `.node` rebuilt & golden-verified) [pending]
  3. M4b/M2b: Finish `research/live/` non-cockpit + `terminal-assets/` + `scripts/` + `start.sh` + `legacy_v0/` (`<=3,150`L / `<=2,980` pure clean multi-line, all tests green) [pending]
  4. M2: Python `a100_research` integration (`_c_kernel.py` `.so`, delete `_kernel.c`, fix PY-1..PY-5, `<=1,150-1,420`L) [pending]
  5. M3: JS engine integration (`research/engine/*`, `research/*.mjs`, `process.dlopen` `.node`, ~900L clean fallback, fix JS-1..JS-11) [pending]
  6. M4a: Cockpit integration (`research/live/cockpit/**`, `.node` quoting/decode/settle, fix CK-1..CK-9, `<=1,200-1,615`L) [pending]
  7. M5 & Final Verification Gate: Full E2E + hidden-`node_modules` 32 CI tests + 8 fair benchmarks >=100x + LOC <=8,412 / <=7,950 + Tier-5 Challenger + Forensic Auditor CLEAN + Carbon Reviewer 0 P0/P1 [pending]
- **Current phase**: 2 (Stage 1: M1b + M4b/M2b parallel completion)
- **Current focus**: `dev_rust_3` finishing M1b (`rust_core`) and `dev_live_noncockpit_3` finishing M4b/M2b (`live/scripts/legacy_v0`)

## 🔒 Key Constraints
- Dispatch-only orchestrator: NEVER edit source code, run builds/tests directly, or explore source code directly.
- Max 4 concurrent/active `dev` subagents (`Model: "flash"` for Neon Medium/High).
- Strictly 1 `reviewer` at a time (`Model: "pro"` for Carbon), always fresh independent context, strictly read-only, reviews ONLY against `ORIGINAL_REQUEST.md` + `git diff` from real DLMM market-making business & protocol perspective, P0/P1/P2 with `file:line` + concrete fix.
- Any P0/P1 bounces back to `dev`; any Forensic Auditor INTEGRITY VIOLATION is a non-negotiable binary veto.
- Report every key node (`dev` submission, `reviewer` rejection, `reviewer` approval, final victory claim) immediately to Sentinel `82eed6fa02644ce39c6af40e6fbd6be2` via `send_message`.
- Do NOT modify `research/live/package.json` or `research/live/package-lock.json`.
- Zero external crate dependencies in `rust_core/Cargo.toml`; `#![forbid(unsafe_code)]` on `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`.
- Production non-test LOC <= 8,412 (pure code <= 7,950), clean multi-line formatting (no minification/one-liners).
- Never reuse a subagent after handoff — always spawn fresh.
- Pass `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` verbatim in every subagent dispatch.

## Current Parent
- Conversation ID: 82eed6fa02644ce39c6af40e6fbd6be2
- Updated: 2026-12-11T10:58:20Z

## Key Decisions Made
- Resumed from `teamwork_preview_orchestrator_1` checkpoint (`PROJECT.md`, Step 0/0b surveys, `dev_rust_1`, `dev_live_noncockpit_1`, `explorer_rust_audit_1`, `explorer_live_loc_1`).
- `explorer_checkpoint_1` verified clean `package*.json`, stale `.so`/`.node` (`10:16:54`), `rust_core/src/*.rs` at `2,839`L (`decideBatch=0.2107ms`, `replay=8.9268ms`, `;` packing), and `M4b/M2b` at `11,611`L (`start.sh`/`scripts` packed with `;`, `legacy_v0` unwrapped at `726`L, `research/live/` & `terminal-assets/` untouched since `dev_live_noncockpit_1`).
- Dispatched parallel disjoint `dev_rust_3` (`M1b`) and `dev_live_noncockpit_3` (`M4b/M2b`) with `Model: "flash"` (2/4 concurrent slots).

## Team Roster
| Agent | Type | Work Item | Status | Conv ID |
|-------|------|-----------|--------|---------|
| explorer_checkpoint_1 | teamwork_preview_explorer | Verify on-disk state of M1b & M4b/M2b | completed | 2382b65ac33ab5283d84e417c2c82aaa |
| dev_rust_3 | teamwork_preview_worker | Finish M1b: `rust_core` <=2,050L clean multi-line, all 7 benchmarks, rebuild `.so`/`.node` | in-progress | 551a474dcc8bf53b4540988566318d5c |
| dev_live_noncockpit_3 | teamwork_preview_worker | Finish M4b/M2b: Option B <=3,150L/<=2,980L clean multi-line, unpack `;`, 100% tests | in-progress | 7d2026f571539b484eefa4b89234d1be |

## Succession Status
- Succession required: no
- Spawn count: 3 / 20
- Pending subagents: 551a474dcc8bf53b4540988566318d5c, 7d2026f571539b484eefa4b89234d1be
- Predecessor: none (fresh resume orchestrator taking over `orchestrator_1` checkpoint)
- Successor spawned: not yet spawned
- Successor generation: none
- Successor state folder: none

## Active Timers
- Heartbeat cron: 5848c47b0d1cc0fccb76eba9fbe385f9/task-35 (*/20 * * * *)
- Safety timer: none
- On succession: kill all timers before spawning successor
- On context truncation: handle timers per State Recovery step 4

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` — immutable user request
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md` — architecture, milestones, contracts, LOC budget, bug matrix
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2/DISPATCH.md` — Sentinel resume dispatch log
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2/BRIEFING.md` — orchestrator working memory
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2/plan.md` — execution plan
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2/progress.md` — liveness & milestone tracker
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_checkpoint_1/handoff.md` — post-interruption checkpoint report
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1/` — prior checkpoint (read-only)
