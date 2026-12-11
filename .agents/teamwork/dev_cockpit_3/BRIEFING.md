# BRIEFING — 2026-12-11T14:18:30Z

## Mission
Execute clean multi-line LOC reduction (`5,125 -> <= 3,285–3,565` L) and `quoteLpDeposit` / `quoteSpotSwap` latency closure (`<= 0.025 ms/op` on mutable & frozen markets) across `research/live/cockpit/**`.

## 🔒 My Identity
- Archetype: `teamwork_preview_worker` (`dev_cockpit_3`)
- Roles: implementer, qa
- Working directory: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_3`
- Original parent: `b946185e2e0abbf55475a071959a1058` (`teamwork_preview_orchestrator_4`)
- Milestone: M4a closure

## 🔒 Key Constraints
- Exclusive writable files: ONLY `research/live/cockpit/**` (and own `.agents/teamwork/dev_cockpit_3/**` metadata).
- FORBIDDEN from editing `rust_core/**`, `research/native/**`, `research/engine/**`, `package*.json`, or any file outside `research/live/cockpit/**`.
- Keep `!mb` out-of-range check inside `simulator-core.mjs` (do not touch `rust_core/src/cockpit.rs`).
- Do NOT rename `research/live/node_modules` or run `verify-offline.mjs` directly.
- Keep `0` lines `> 120` chars, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports, meaningful comments, and ALL `32/32` tests in `cockpit.test.mjs` intact.
- Keep `decodeBinArraysBatch` exported for tests/benchmarks.

## Current Parent
- Conversation ID: `b946185e2e0abbf55475a071959a1058`
- Updated: 2026-12-11T14:18:30Z

## Task Summary
- **What to build**: Latency & clean LOC refactoring across all 9 non-test files in `research/live/cockpit/`.
- **Success criteria**: `32/32` tests pass in both native and `DLMM_DISABLE_NATIVE=1`; `source-inventory.test.mjs` passes; `quoteSpotSwap <= 0.030 ms/op`, `quoteLpDeposit <= 0.089 ms/op` (both mutable & frozen `Object.freeze(mkt)`), `decodeBinArraysBatch x 60 <= 0.17 ms/op`; LOC `<= 3,285–3,565` (push lower cleanly); `0` `>120` cols, `0` `;`-packed lines.
- **Interface contracts**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
- **Code layout**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_phase_a_loc_1/handoff.md`

## Key Decisions Made
- Initialized from `explorer_phase_a_loc_1/handoff.md` §4.1 blueprint.

## Change Tracker
- **Files modified**: None yet
- **Build status**: Not run yet
- **Pending issues**: Latency & LOC closure

## Quality Status
- **Build/test result**: Pending baseline check
- **Lint status**: Pending
- **Tests added/modified**: None (preserve 32/32 existing)

## Artifact Index
- `.agents/teamwork/dev_cockpit_3/DISPATCH.md` — dispatch log
- `.agents/teamwork/dev_cockpit_3/BRIEFING.md` — persistent memory
- `.agents/teamwork/dev_cockpit_3/progress.md` — liveness heartbeat
