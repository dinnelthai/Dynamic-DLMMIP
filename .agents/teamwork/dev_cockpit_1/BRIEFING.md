# BRIEFING — 2026-12-11T13:07:30Z

## Mission
Complete Milestone M4a for `research/live/cockpit/**`: wire `research/native/dlmm_core.node` + slim JS fallback, fix `CK-1..CK-9` + add regression tests, hit `>= 100x` Cockpit benchmarks, and slim the 9 non-test files to `<= 1,200` total lines (`<= 1,000` pure `.mjs/.js`) in clean multi-line code.

## 🔒 My Identity
- Archetype: dev_cockpit_1
- Roles: implementer, qa, specialist
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_1
- Original parent: b749271f476e46478aeab60c9696c022
- Milestone: M4a

## 🔒 Key Constraints
- Exclusive writable files: ONLY `research/live/cockpit/**` (and `.agents/teamwork/dev_cockpit_1/**`).
- STRICTLY FORBIDDEN from modifying any file outside `research/live/cockpit/**`.
- Do NOT touch `package.json` or `package-lock.json`, do NOT run `verify-offline.mjs` directly.
- NEVER delete, weaken, or skip any of the 31 existing tests in `cockpit.test.mjs`.
- Total non-test lines across the 9 files `<= 1,200` (pure `.mjs/.js` `<= 1,000`), `0` lines `> 120` chars, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports.
- Warmed benchmarks (`warmup >= 150ms, sample >= 300ms`): `quoteSpotSwap <= 0.030ms`, `quoteLpDeposit <= 0.089ms`, `decodeBinArraysBatch x 60 <= 0.17ms`.

## Current Parent
- Conversation ID: b749271f476e46478aeab60c9696c022
- Updated: 2026-12-11T13:07:30Z

## Task Summary
- **What to build**: Hardened, N-API accelerated, slimmed `research/live/cockpit/**` + `CK-1..CK-8` regression tests.
- **Success criteria**: Native & `DLMM_DISABLE_NATIVE=1` `cockpit.test.mjs` pass, `source-inventory.test.mjs` pass, 3 Cockpit benchmarks `>= 100x`, LOC `<= 1,200` / pure `<= 1,000`, style clean.
- **Interface contracts**: `PROJECT.md` & `dev_rust_1/handoff.md` §3.B (verify against current `rust_core/src/cockpit.rs` & `ffi.rs`).
- **Code layout**: `research/live/cockpit/{auto-hunter,simulator-core,onchain-fetcher,cockpit-server,tx-xray,autopilot-logger,cockpit.test}.mjs` + `public/{cockpit.js,cockpit.css,index.html}`.

## Key Decisions Made
- [TBD after codebase inspection]

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_1/DISPATCH.md` — dispatch log
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_1/progress.md` — heartbeat

## Change Tracker
- **Files modified**: none yet
- **Build status**: pending baseline check
- **Pending issues**: inspect `rust_core` + `research/live/cockpit/`

## Quality Status
- **Build/test result**: pending
- **Lint status**: pending
- **Tests added/modified**: pending
