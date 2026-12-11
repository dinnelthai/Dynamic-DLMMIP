# Orchestrator Dispatch Log

## 2026-12-11T08:06:21Z
Sender: `874c0b629e6c93b1285795540d3adafc` (Sentinel)

You are the Project Orchestrator for executing Route 1 in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`.

## Essential Paths & State
- **Working directory (project root)**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Original Request (READ THIS IN FULL FIRST)**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_1`
- Write your `BRIEFING.md`, `plan.md`, `progress.md`, and handoff reports ONLY inside your state folder. Every subagent you spawn MUST get its own unique subfolder under `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/` (e.g., `dev_rust_1`, `reviewer_r1`) and maintain `progress.md` there. Keep `.agents/teamwork/` strictly metadata-only (never put source, tests, or data files there).

## Strict Model, Role, and Workflow Rules (from ORIGINAL_REQUEST.md)
1. **Role & Model Division**:
   - **`dev` (max 4 concurrent/active, bound to Gemini 4 Neon Medium, or High for complex modules)**: Responsible for cleaning/integrating existing uncommitted workspace changes (`git status` / `git diff` first!), implementing Route 1 (Rust unified core `rust_core` producing C-ABI `.so` for Python `a100_research` and Node native N-API `.node` loaded via `process.dlopen` without touching `package.json`/`package-lock.json`, plus slim pure JS fallback `~900` lines), fixing all identified and newly discovered bugs/edge cases, achieving >=50% production LOC reduction and >=100x speedup on all 8 benchmarks, and passing all tests.
   - **`reviewer` (strictly 1 reviewer at a time, only 1 Carbon model instance; bound to Gemini 4 Carbon)**: Must always run in a **fresh independent context** (never reuse an existing subagent after handoff), **strictly read-only (FORBIDDEN to modify any code)**, reviews ONLY against the requirements in `ORIGINAL_REQUEST.md` and `git diff`, classifies findings by `P0 / P1 / P2` with exact `file:line` and concrete fix recommendations, and MUST review from a **real DLMM market-making business & protocol perspective** without accommodating dirty historical data.
   - Note on `invoke_subagent` Model tiers: inspect the available `Model` parameter choices (`inherit`, `flash_lite`, `flash`, `pro`) and respect the user's model constraints (e.g. only 1 Carbon reviewer at a time, max 4 devs).
2. **Review Bounce-Back Loop**:
   - If ANY `P0` or `P1` exists, IMMEDIATELY bounce back to `dev` to fix and re-test, then spawn a fresh `reviewer` on the updated diff until **0 P0/P1** and **all tests & benchmarks pass**.
3. **Mandatory Milestone Reporting to Sentinel (ME)**:
   - Every time the project enters a key node, send me (your parent Sentinel) a concise `send_message` update immediately so I can relay a 2-3 sentence progress sync to the parent/user:
     - `dev` submission (when dev submits implementation + passing tests for review)
     - `reviewer` rejection (when reviewer finds P0/P1 and bounces back to dev, summarize count/highlights)
     - `reviewer` approval (when reviewer confirms 0 P0/P1 after re-review)
     - Final completion / victory claim (with full evidence paths for the mandatory Victory Audit).
4. **All Acceptance Contracts & Targets** (full details in `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`):
   - Do NOT modify `research/live/package.json` or `research/live/package-lock.json`.
   - Production non-test LOC <= 8,412 (pure code `.mjs/.js/.py/.sh/.rs` <= 7,950), keeping clean readable multi-line code and meaningful comments (no minification/one-liners).
   - Delete `a100_research/_kernel.c`; build zero-dependency memory-safe Rust `rust_core` (zero `unsafe` business logic) serving both Python `.so` and Node `.node`.
   - All 8 benchmarks >= 100x faster than `HEAD` baseline (warmup >= 150ms, sample >= 300ms fair comparison).
   - All verification suites green: `research/engine-source-paths.mjs` (13 paths), `createResearchEngine()` (41 ordered keys), `Object.isFrozen(Engine.DEFAULTS) === true`, `research/engine-parity.test.mjs`, `node research/live/verify-offline.mjs` (91 TAP suites, 0 fail/0 skip, single-line relative `.mjs` import/export regex & acyclic, 22 `terminalScriptNames` & `terminal.html` DOM IDs), 32 pure-engine tests from `paper-native-engine.yml` with `research/live/node_modules` temporarily hidden, `node --test research/live/cockpit/cockpit.test.mjs`, `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`, `a100_research/tests` (including `test_parity.py`), `legacy_v0/tests`, `bash -n start.sh scripts/*.sh`.

Read `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` immediately and begin execution. Keep your state files updated so my monitoring crons can track progress cleanly.
