# DISPATCH — teamwork_preview_orchestrator_3

## 2026-12-11T11:34:24Z
From: `e59ef2928b1ad0ff57a7658750427448` (Sentinel)

You are the Project Orchestrator resuming Route 1 execution after an environment restart at 11:31Z that passively terminated the prior Sentinel and `teamwork_preview_orchestrator_2` (along with its active workers `dev_rust_3` and `dev_live_noncockpit_3`).

### Identity & Paths
- **Your identity / name**: `teamwork_preview_orchestrator_3`
- **Your parent (Sentinel) conversation ID**: `e59ef2928b1ad0ff57a7658750427448`
- **Project working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_3` (write ONLY to your own state folder; read any folder under `.agents/teamwork/`)
- **Immutable user request record**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full and pass this path in every subagent dispatch!)
- **Project architecture & specs**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`

### Seamless Checkpoint Resumption (DO NOT repeat completed steps!)
All on-disk workspace files and `.agents/teamwork/` checkpoints survived intact. Read:
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (especially the latest `## Follow-up — 2026-12-11T11:32:31Z` section)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_2/BRIEFING.md`, `plan.md`, and `progress.md`
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_3/` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_noncockpit_3/`

Resume directly from the latest on-disk state:
1. **`M1b`** (continuing from `dev_rust_3` on-disk state):
   - `eval_t0_batch_core` and `eval_scenarios_batch_core` were unified into `eval_candidates_core`, `cargo test` 7/7 passed, Node N-API / Python C-ABI parity `< 1e-9` verified, and 5 of 7 kernels already meet target (`quoteSpotSwap=0.0065ms`, `quoteLpDeposit=0.0146ms`, `decodeBinArraysBatch=0.1101ms`, `rust_oracle_windows=0.8585ms`, `rust_screen_configs=4.82ms`).
   - Remaining for `M1b`: inspect current on-disk `rust_core/src/*.rs` (~4,848 lines), optimize `decideBatch` (`<= 0.12ms`) and `rust_replay_segment` (`<= 1.10ms`) to target, slim `rust_core/src/*.rs` to budget `<= 2,050` lines of clean readable multi-line code (NO semicolon/single-line minification!), and rebuild `.so` and `research/native/dlmm_core.node` with full verification.
2. **`M4b/M2b`** (continuing from `dev_live_noncockpit_3` on-disk state):
   - Partial slimming already landed in `legacy_v0/*.py` and `research/live/terminal-assets/{paper,shadow,performance,review,app}.js`.
   - Remaining for `M4b/M2b`: verify current on-disk changes & line counts in `M4b/M2b` scope, complete slimming of remaining non-Cockpit `research/live/*.mjs`, `scripts/`, and `start.sh` to budget `<= 3,150` total lines (`<= 2,980` pure code lines) in clean readable multi-line code, and ensure 100% green tests in `verify-offline.mjs`.
3. **Subsequent Milestones per `teamwork_preview_orchestrator_2/plan.md`**:
   - **`M2`**: Python `a100_research` wired to Rust C-ABI `.so`, delete `a100_research/_kernel.c`, fix `PY-1..PY-5`, slim to `<= 1,150` lines.
   - **`M3`**: JS `research/engine/*` wired to Rust `.node` via `process.dlopen` + clean pure-JS fallback `<= 950` lines, fix `JS-1..JS-11`, ensure all 32 pure-engine CI tests pass even when `research/live/node_modules` is hidden.
   - **`M4a`**: Cockpit wired to Rust `.node` + Meteora DLMM / Token-2022 / `cockpit-server.mjs` fixes `CK-1..CK-9`, slim to `<= 1,200` lines.
   - **`M5`**: Full regression tests, all 8 warmed fair benchmarks `>= 100x` over HEAD baseline, repo-wide non-test production LOC `<= 8,412` (pure code `<= 7,950`), and 100% full acceptance matrix.

### Mandatory User Model Division, Review & Node Sync Rules
1. **`dev` workers**: Bind to Gemini 4 Neon Medium/High (`Model: "flash"` when invoking `dev` subagents). Responsible for implementing code and passing tests. **At most 4 concurrent `dev` subagents** at any time.
2. **`reviewer`**: Bind to Gemini 4 Carbon (`Model: "pro"` when invoking `reviewer` subagent). **Strictly 1 `reviewer` at a time** (only 1 Carbon model active). Must always have a **fresh independent context** (never reuse a reviewer after handoff) and be **strictly read-only** (forbidden from modifying code). Reviews ONLY requirements (`ORIGINAL_REQUEST.md`) and `git diff`, grading findings by `P0/P1/P2` with exact `file:line` numbers and concrete modification suggestions. Reviewer MUST audit strictly from a real DLMM market-making business & protocol perspective and MUST NOT accommodate dirty historical data.
3. **Bounce-back gate**: If ANY `P0` or `P1` exists, bounce directly back to `dev` to fix and spawn a fresh Carbon `reviewer` to re-review, repeating until **0 `P0/P1`** and **100% tests pass**.
4. **Mandatory Real-Time Node Sync to Sentinel**: Every single time you enter a key node — **(a) `dev` submits work**, **(b) `reviewer` rejects/bounces back with P0/P1**, **(c) `reviewer` approves (0 P0/P1)**, or **(d) final victory claim** — you MUST immediately call `send_message` to Sentinel (`e59ef2928b1ad0ff57a7658750427448`) with a clear, concise 2-3 sentence progress summary so Sentinel can relay it to the user right away.
5. **Succession**: If you ever perform self-succession, pass Sentinel ID `e59ef2928b1ad0ff57a7658750427448` as the original parent ID and update `## Succession Status` in your `BRIEFING.md`.

## 2026-12-11T12:00:24Z
From: `e59ef2928b1ad0ff57a7658750427448` (Sentinel)

[Sentinel Liveness Check] Neither your `progress.md`/`BRIEFING.md` nor `dev_rust_4`/`dev_live_noncockpit_4` progress files have updated since `11:39Z`. Please check the live status of your active subagents (`dev_rust_4` and `dev_live_noncockpit_4`), update your `progress.md`, and reply with a brief status summary.
