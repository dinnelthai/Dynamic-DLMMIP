# BRIEFING — 2026-12-11T08:13:30Z

## Mission
Read-only survey of the JS research engine (`research/`), its uncommitted changes, test/CI contracts, LOC baseline, pure-JS ~900-line fallback design with N-API `.node` (`process.dlopen`), and JS engine bug/edge-case hunt for Route 1.

## 🔒 My Identity
- Archetype: Explorer (Read-only)
- Roles: Investigator, Synthesizer
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1
- Original parent: 3a7bdffd06c335f98c3af97a62684fb2
- Milestone: Route 1 Pre-Implementation JS Engine Survey

## 🔒 Key Constraints
- Read-only investigation — do NOT modify any repository files
- Write ONLY inside `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1`
- Never place source, test, or data files inside `.agents/teamwork/`
- Follow 5-component Handoff Protocol (Observation, Logic Chain, Caveats, Conclusion, Verification Method)

## Current Parent
- Conversation ID: 3a7bdffd06c335f98c3af97a62684fb2
- Updated: 2026-12-11T08:13:30Z

## Investigation State
- **Explored paths**:
  - `.agents/teamwork/ORIGINAL_REQUEST.md`
  - `.github/workflows/paper-native-engine.yml`
  - `research/engine.mjs`, `research/engine-source-paths.mjs`, all 11 files in `research/engine/*.mjs`
  - `research/app.mjs`, `research/cli.mjs`, `research/serve.mjs`, `research/index.html`, `research/integer.mjs`, `research/position-input.mjs`, `research/capture-accounts.mjs`
  - `research/test.mjs`, `research/engine-parity.test.mjs`, `research/engine-parity-runtime.mjs`, all 10 `research/engine-*.test.mjs`, `research/integer.test.mjs`, `research/position-input.test.mjs`
  - `research/live/verify-offline.mjs`, `research/live/source-inventory.mjs`, `research/live/terminal-assets.mjs`, `research/live/paper-core.mjs`, `research/live/paper-adaptive-core.mjs`, `research/live/paper-share-core.mjs`, `research/live/preview-plans.mjs`, `research/live/preview-management.mjs`, `research/live/shadow-run.mjs`, `research/live/review-observations.mjs`
- **Key findings**:
  - Working tree has 1,355 added lines in `research/engine/` (885 HEAD -> 2,240 WT) from an incomplete typed-array fast path, causing `research/test.mjs:40` to crash (`TypeError: fp.regimeCache.get is not a function` at `evaluation.mjs:89`).
  - All 91 `.test.mjs` files in `verify-offline.mjs` and all 40 CI test files in `paper-native-engine.yml` (8 `research/` + 32 `research/live/`) currently pass, and 0/40 CI test files depend on `node_modules`.
  - Found critical bugs: `applyAction` mutates `s.wallet.y`/`s.cost`/`s.bins`/`s.rebalances` before argument/spec validation; `cvarN` 5-element sorting network at `numeric.mjs:89-97` mis-sorts `[1,2,5,3,4]` (`cvar(..., 0.5)` returns `4` instead of `4.2`); `executePending` sets `s.lastActionTime` even on `HOLD`/`CLAIM`/`FUND` and omits `EMPTY_DEPLOYMENT` check; `deploy` (`ADD`) skips existing bin liquidity in `capBinsToPoolLiquidity`; `binId` lacks finite-ratio check; `scaledFloatFloor` lacks `decimals <= 18` bounds check.
  - `research/serve.mjs` serves the 13 `engineSourcePaths` directly to browsers, so N-API `.node` loading inside `research/engine/` must use runtime-guarded `process.getBuiltinModule` + `process.dlopen` without top-level `node:*` imports and without adding files to `research/engine/`.
- **Unexplored areas**:
  - `research/live/cockpit/*` internals (covered by Explorer 3)
  - `a100_research/*` and `legacy_v0/*` (covered by Python explorer)

## Key Decisions Made
- Completed full read-only survey, LOC audit, bug verification + hunt, N-API integration contract, and baseline test run.

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1/DISPATCH.md` — Dispatch log
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1/progress.md` — Liveness heartbeat
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1/handoff.md` — Final 5-component report
