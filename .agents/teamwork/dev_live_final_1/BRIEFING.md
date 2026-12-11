# BRIEFING — 2026-12-11T14:09:00Z

## Mission
Execute final Phase B (`M4b/M2b`) table-driven deduplication across `research/live/` (non-cockpit), `legacy_v0/*.py`, `scripts/*`, and `start.sh` (`Total <= 7,701` / `Pure <= 7,555` or lower) with 0 `;`-packing, 0 lines `> 120` chars, and 100% test pass.

## 🔒 My Identity
- Archetype: dev_live_final_1 (teamwork_preview_worker; roles: implementer, qa, specialist)
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_final_1
- Original parent: b946185e2e0abbf55475a071959a1058 (teamwork_preview_orchestrator_4)
- Milestone: M4b/M2b Final Deduplication Pass

## 🔒 Key Constraints
- Exclusive writable files: `research/live/` (EXCLUDING `cockpit/**`, `package.json`, `package-lock.json`, `node_modules/`, and never weaken `*.test.mjs`), `legacy_v0/*.py` (not `legacy_v0/tests/`), `scripts/**`, `start.sh`.
- Forbidden: `rust_core/**`, `research/native/**`, `a100_research/**`, `research/engine/**`, `research/*.mjs`, `research/live/cockpit/**`, `package.json`, `package-lock.json`.
- Peer safety: Do NOT rename `research/live/node_modules` and do NOT run `verify-offline.mjs` directly.
- Formatting: ZERO multi-statement `;`-packing (outside `for(...)`), ZERO lines `> 120` chars, single-line relative `.mjs` `import`/`export ... from`, clean multi-line formatting.
- Contracts: Keep `TOKEN_2022_PROGRAM_ID` & `paperTokenSupported` in `inspect-position.mjs` & `reconcile-position.mjs`; keep 80 re-export shims as single-line; keep `LIVE-1..LIVE-7` fixes; keep 305 DOM IDs & 22 `<script defer>` tags in `terminal.html`; zero `node_modules` imports in CI-tested live modules.

## Current Parent
- Conversation ID: b946185e2e0abbf55475a071959a1058
- Updated: 2026-12-11T14:09:00Z

## Task Summary
- **What to build**: Table-driven deduplication across `live-{contract,research,paper,services,inspect}.mjs`, 14 CLI wrappers, `terminal-server.mjs`, `verify-offline.mjs`, `source-inventory.mjs`, `legacy_v0/*.py`, `start.sh`+`scripts/*`, `terminal-assets/*`.
- **Success criteria**: All 95 non-cockpit `research/live/*.test.mjs` pass, `sourceInventory`/`auditRelativeImports` 0 missing/cycles, `verifyTerminalMarkup` passes, `bash -n`/`node --check`/`py_compile` pass, `legacy_v0/tests` + `test_live_bridge.py` + `test_audit_regressions.py` pass, `Total <= 7,701` / `Pure <= 7,555` (or lower), 0 `;`-packing, 0 `>120` cols.
- **Interface contracts**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`, `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_loc_blueprint_1/handoff.md`

## Key Decisions Made
- Starting baseline verification & file inspection before refactoring in dependency order: `live-contract.mjs` -> `live-research.mjs` -> `live-paper.mjs` -> `live-services.mjs` -> `live-inspect.mjs` + wrappers/infra -> `legacy_v0/*.py` -> `start.sh`/`scripts/*`/`terminal-assets/*`.

## Change Tracker
- **Files modified**: (none yet)
- **Build status**: Baseline pending
- **Pending issues**: None

## Quality Status
- **Build/test result**: Pending baseline check
- **Lint status**: Pending baseline check
- **Tests added/modified**: None yet

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_loc_blueprint_1/handoff.md` — Blueprint §4.1
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_final_1/progress.md` — Liveness & step progress
