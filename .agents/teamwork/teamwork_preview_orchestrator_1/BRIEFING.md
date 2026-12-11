# BRIEFING — 2026-12-11T08:07:00Z

## Mission
Execute Route 1 in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`: replace `a100_research/_kernel.c` with a zero-dependency memory-safe Rust core (`rust_core`) serving Python (C-ABI `.so`) and Node.js (N-API `.node` via `process.dlopen` + ~900-line JS fallback), reduce production LOC >= 50% (<= 8,412 total, <= 7,950 pure code), achieve >= 100x speedup on all 8 benchmarks vs `HEAD`, eliminate DLMM/protocol/security/backtest bugs, and pass all acceptance tests with 0 P0/P1 findings from Carbon review and CLEAN forensic audit.

## 🔒 My Identity
- Archetype: teamwork_preview_orchestrator (Project Orchestrator)
- Roles: orchestrator, user_liaison, human_reporter, successor
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1
- Original parent: Sentinel
- Original parent conversation ID: 874c0b629e6c93b1285795540d3adafc
- Level: Project Orchestrator (top-level)

## 🔒 My Workflow
- **Pattern**: Project Pattern (Survey -> Decompose into interface-contracted milestones -> Disjoint dev implementation [max 4 concurrent] -> Independent Verification Wave [Auditor + Challenger + strictly 1 fresh Carbon Reviewer] -> Bounce-back on any P0/P1 or gate failure -> Final E2E + Adversarial Hardening + Whole-Project Gate)
- **Scope document**: /home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md (to be created after Survey)
1. **Decompose**: After 3-Explorer Survey, decompose by module boundaries (Rust core, Python engine/backtest, JS engine/fallback, Cockpit/protocol/server/scripts, Final integration/E2E/hardening) in `PROJECT.md` with explicit file ownership and interface contracts.
2. **Dispatch & Execute**:
   - **Direct (iteration loop per milestone / integration gate)**: Explorers/Spec-miners (when needed) -> Workers (disjoint file ownership, max 4 concurrent, `flash` = Neon tier) -> Verification (Challenger + Forensic Auditor [`flash`] + strictly 1 fresh read-only Reviewer [`pro` = Carbon]).
3. **On failure**:
   - Retry -> Replace -> Redesign -> Escalate never (Project Orchestrator must redesign).
   - Any Reviewer P0/P1 or Auditor INTEGRITY VIOLATION fails the gate and routes back to `dev` (or Explorer on Oscillation/Regression/Integrity Violation) before spawning a fresh Reviewer.
4. **Succession**: Self-succeed at >= 20 spawns (when all non-sub-orchestrator subagents complete) or if context grows too large; write soft `handoff.md`, kill crons, copy living state files to `_gen<N>`, spawn successor via `self` passing parent ID `874c0b629e6c93b1285795540d3adafc`.
- **Work items**:
  1. Step 0: 3-Explorer Survey (repo/git state, Python, JS engine, Cockpit/Rust/CI contracts) [in-progress]
  2. Architecture & Decomposition (`PROJECT.md` + interface contracts + E2E test plan) [pending]
  3. M1: `rust_core` unified engine (zero-dep Rust, C-ABI `.so` + Node N-API `.node`, math/BinArray/quotes/engine/DP/sweep) [pending]
  4. M2: Python integration & LOC slimming (`a100_research`, `legacy_v0`, delete `_kernel.c`) [pending]
  5. M3: JS engine integration & slim ~900-line fallback (`research/engine/*`, `research/*.mjs`) [pending]
  6. M4: Cockpit, DLMM protocol fixes, `cockpit-server.mjs` hardening & scripts (`research/live/*`, `scripts/*`, `start.sh`) [pending]
  7. M5: Full verification, 8 fair benchmarks (>=100x), LOC audit (<=8,412 / <=7,950), E2E + Tier-5 Adversarial Hardening, Forensic Audit, Carbon Review [pending]
- **Current phase**: 1 (Survey)
- **Current focus**: Step 0 Survey (dispatching 3 parallel Explorers)

## 🔒 Key Constraints
- Dispatch-only orchestrator: NEVER edit source code, run builds/tests directly, or explore source code directly.
- Max 4 concurrent/active `dev` subagents (`Model: "flash"` for Neon).
- Strictly 1 `reviewer` at a time (`Model: "pro"` for Carbon), always fresh independent context, strictly read-only, reviews ONLY against `ORIGINAL_REQUEST.md` + `git diff` from real DLMM market-making business & protocol perspective, P0/P1/P2 with `file:line` + concrete fix.
- Any P0/P1 bounces back to `dev`; any Forensic Auditor INTEGRITY VIOLATION is a non-negotiable binary veto.
- Report every key node (`dev` submission, `reviewer` rejection, `reviewer` approval, final victory claim) immediately to Sentinel `874c0b629e6c93b1285795540d3adafc` via `send_message`.
- Do NOT modify `research/live/package.json` or `research/live/package-lock.json`.
- Zero `unsafe` business logic in Rust; zero third-party crate dependencies if avoidable or strict zero-dep Rust core (verify `ORIGINAL_REQUEST.md`: "零依赖 Rust 核心库（rust_core）").
- Production non-test LOC <= 8,412 (pure code <= 7,950), no minification/one-liners.
- Never reuse a subagent after it has delivered `handoff.md` — always spawn fresh.
- Pass `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` verbatim in every subagent dispatch.

## Current Parent
- Conversation ID: 874c0b629e6c93b1285795540d3adafc
- Updated: 2026-12-11T08:07:00Z

## Key Decisions Made
- Initialized orchestrator state folder and mapped `Neon` -> `flash` (max 4 concurrent) and `Carbon` -> `pro` (strictly 1 reviewer at a time, never concurrent with other `pro` instances).
- Step 0 & 0b Surveys completed; `rust_core` M1 refactored/optimized via `dev_rust_2` (in-progress).
- `explorer_live_loc_1` confirmed `dev_live_noncockpit_1`'s scope can slim cleanly from `11,771L` -> `~3,100-3,250L` (`~2,940-3,090` pure code) via 6 shared live cores + ~85 1-line `export { ... } from` shims + table-driven `checkFields` + `terminal-assets` consolidation while keeping 100% of all 91+5 TAP tests green and clean `<=120` col multi-line formatting; repo-wide `<=8,412` / `<=7,950` requires tight clean targets on `M1b` (`<=2,050`), `M2` (`<=1,150`), `M3` (`<=950`), `M4a` (`<=1,200`), and `M4b` (`<=3,100`).

## Team Roster
| Agent | Type | Work Item | Status | Conv ID |
|-------|------|-----------|--------|---------|
| explorer_survey_py_1 | teamwork_preview_explorer | Step 0 Survey: Git/Python/C-ABI | completed | 4d477c7c76da75ec7811e304d1f5ef82 |
| explorer_survey_js_1 | teamwork_preview_explorer | Step 0 Survey: JS Engine/Tests/Fallback | completed | 2eeca30ed6a5dec7dd95e3271d254513 |
| explorer_survey_cockpit_1 | teamwork_preview_explorer | Step 0 Survey: Cockpit/Rust/N-API/LOC | completed | b92dd5dfae644d874f4eb64dc8d0131f |
| explorer_survey_live_modules_1 | teamwork_preview_explorer | Step 0b Survey: Live Modules/LOC/Benchmarks | completed | 6d4dea9e59a7da6f69293637c2789a4d |
| dev_rust_1 | teamwork_preview_worker | M1: rust_core (C-ABI + raw N-API + cargo tests) | completed | 1499224a7a5ce22eebc1e3f1af8c0de4 |
| dev_live_noncockpit_1 | teamwork_preview_worker | M4b/M2b: live non-cockpit, assets, scripts, legacy_v0 | completed | e67c2d3e8056b1a181aeeddc06371aa4 |
| explorer_rust_audit_1 | teamwork_preview_explorer | M1 Audit: rust_core LOC (6,358L) & perf bottlenecks | completed | c17de76ca185fec455b28f13d7f2101c |
| dev_rust_2 | teamwork_preview_worker | M1b: rust_core slim <=2,100L + 100x+ optimization | in-progress | 51165fb33636d9a39186a943c5082f54 |
| explorer_live_loc_1 | teamwork_preview_explorer | M4b Audit: plan 11,771L -> <=3,250L consolidation | completed | 5ca4c57db49a54befa1e213767613530 |
| dev_live_noncockpit_2 | teamwork_preview_worker | M4b Option B: live non-cockpit/assets/scripts/legacy_v0 <=3,150L | in-progress | fd786a67b36c4a4408175bca7d186f1d |

## Succession Status
- Succession required: no
- Spawn count: 10 / 20
- Pending subagents: 51165fb33636d9a39186a943c5082f54, fd786a67b36c4a4408175bca7d186f1d
- Predecessor: none
- Successor spawned: not yet spawned
- Successor generation: none
- Successor state folder: none

## Active Timers
- Heartbeat cron: 3a7bdffd06c335f98c3af97a62684fb2/task-16 (*/20 * * * *)
- Safety timer: none
- On succession: kill all timers before spawning successor
- On context truncation: keep single 20-minute heartbeat cron while subagents are open

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` — immutable original user request
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md` — shared architecture, feature inventory, milestones, contracts, LOC budget, bug matrix
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1/DISPATCH.md` — Sentinel dispatch log
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1/BRIEFING.md` — persistent identity & workflow
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1/progress.md` — liveness & checkpoint tracker
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1/plan.md` — phased execution plan
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_py_1/handoff.md` — Python/C/Git survey
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1/handoff.md` — JS engine/fallback/CI survey
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_cockpit_1/handoff.md` — Cockpit/DLMM/Rust/LOC survey
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_live_modules_1/handoff.md` — Live modules/LOC budget/8-benchmark survey
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md` — M1 rust_core implementation & ABI contract
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_rust_audit_1/handoff.md` — M1 rust_core LOC & perf audit
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_noncockpit_1/handoff.md` — M4b/M2b functional cleanup + LIVE-1..LIVE-7 fixes
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_live_loc_1/handoff.md` — M4b Option B 11,771L -> ~3,250L surgical consolidation blueprint
