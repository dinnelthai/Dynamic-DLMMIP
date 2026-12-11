# BRIEFING — 2026-12-11T14:35:02Z

## Mission
Complete Milestone M4a Pass 2 in `research/live/cockpit/**`: fix `quoteLpDeposit` & `quoteSpotSwap` wrapper latency (`<= 0.089 ms/op`, target `<= 0.025 ms/op` on BOTH mutable and `Object.freeze(mkt)` markets) and execute clean multi-line LOC slimming (`<= 3,285` total LOC or cleanly lower across the 9 non-test files) with `0` `;`-packing, `0` `>120` col lines, and 100% test parity.

## 🔒 My Identity
- Archetype: `teamwork_preview_worker` (`dev_cockpit_4`)
- Roles: implementer, qa
- Working directory: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_4`
- Original parent: `861864ecab116a5d472093dc4f8e3d71` (`teamwork_preview_orchestrator_5`)
- Milestone: M4a Pass 2

## 🔒 Key Constraints
- Exclusive writable files: ONLY `research/live/cockpit/**` (and own `.agents/teamwork/dev_cockpit_4/**`).
- FORBIDDEN from editing `rust_core/**`, `research/native/**`, `research/engine/**`, `research/*.mjs`, `a100_research/**`, `legacy_v0/**`, `scripts/**`, `start.sh`, `package*.json`, or non-cockpit `research/live/*`.
- Keep `!mb` out-of-range check inside `simulator-core.mjs` (do not touch `rust_core/`).
- Do NOT rename `research/live/node_modules`, do NOT run `node research/live/verify-offline.mjs`, do NOT run `git commit/checkout/add/push`.
- Never delete/weaken/skip any of the 32 tests in `cockpit.test.mjs`; keep `decodeBinArraysBatch` exported; preserve pure-JS fallback parity.
- Strictly `0` `;`-packed multi-statement lines (outside `for(...)`), `<= 120` chars/line, single-line relative `.mjs` `import`/`export ... from` statements, meaningful comments.

## Current Parent
- Conversation ID: `861864ecab116a5d472093dc4f8e3d71`
- Updated: 2026-12-11T14:35:02Z

## Task Summary
- **What to build**: WeakMap + pre-sorted `ensureMarketBinsF64` + allocation-free N-API wrapper optimization in `simulator-core.mjs`, plus clean multi-line slimming & dead-code removal across all 9 non-test Cockpit files.
- **Success criteria**: `cockpit.test.mjs` passes in native & `DLMM_DISABLE_NATIVE=1`; `source-inventory.test.mjs` passes; `quoteSpotSwap <= 0.030 ms/op`, `quoteLpDeposit <= 0.089 ms/op` (mutable & frozen), `decodeBinArraysBatch x 60 <= 0.17 ms/op`; `<= 3,285` total LOC across 9 non-test files (cleanly lower if possible); `0` `>120` cols, `0` `;`-packed lines.
- **Interface contracts**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
- **Code layout**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_phase_a_loc_1/handoff.md`

## Key Decisions Made
- Resuming from `dev_cockpit_3` checkpoint; inspecting on-disk state first before planning edits.

## Change Tracker
- **Files modified**: None yet
- **Build status**: Baseline inspection in progress
- **Pending issues**: Inspect on-disk partial edits, fix latency, slim 9 files

## Quality Status
- **Build/test result**: Pending inspection
- **Lint status**: Pending
- **Tests added/modified**: None (preserve all 32/32 existing)

## Artifact Index
- `.agents/teamwork/dev_cockpit_4/DISPATCH.md` — dispatch log
- `.agents/teamwork/dev_cockpit_4/BRIEFING.md` — persistent memory
- `.agents/teamwork/dev_cockpit_4/progress.md` — liveness heartbeat
