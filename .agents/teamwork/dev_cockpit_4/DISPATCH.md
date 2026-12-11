## 2026-12-11T14:35:02Z
From: `teamwork_preview_orchestrator_5` (`861864ecab116a5d472093dc4f8e3d71`)
Role: `dev_cockpit_4` (`teamwork_preview_worker`)
Milestone: **M4a Pass 2** (`research/live/cockpit/**`) resumed from `dev_cockpit_3`

### Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_5/plan.md`
4. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_3/{DISPATCH,BRIEFING,progress}.md`
5. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_2/handoff.md`
6. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_phase_a_loc_1/handoff.md` (§1.1, §1.2, §4.1)

### Constraints & Scope
- Exclusive writable source files: ONLY `research/live/cockpit/**` (never delete/weaken/skip any of the 32 tests in `cockpit.test.mjs`).
- Forbidden: `rust_core/**`, `research/native/**`, `research/engine/**`, `research/*.mjs`, `a100_research/**`, `legacy_v0/**`, `scripts/**`, `start.sh`, `package.json`, `package-lock.json`, non-cockpit `research/live/*`.
- Do NOT rename `research/live/node_modules`, do NOT run `node research/live/verify-offline.mjs`, do NOT run `git commit/checkout/add/push`.
- Target `<= 3,285` total LOC across the 9 non-test Cockpit files using clean compact multi-line formatting (zero `;`-packed multi-statement lines outside `for(...)`, zero vertical bloat, `<= 120` chars/line, single-line relative `.mjs` imports/exports).
- Fix `quoteLpDeposit` & `quoteSpotSwap` wrapper latency (`<= 0.089 ms/op` for `quoteLpDeposit` on BOTH mutable and frozen markets, `<= 0.030 ms/op` for `quoteSpotSwap`, `<= 0.17 ms/op` for `decodeBinArraysBatch x 60`).
