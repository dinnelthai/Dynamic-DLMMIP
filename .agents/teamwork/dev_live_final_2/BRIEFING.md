# BRIEFING — 2026-12-11T14:35:15Z

## Mission
Resume and complete Phase B (`M4b/M2b`) table-driven deduplication across `research/live/` (non-cockpit), `legacy_v0/*.py`, `scripts/*`, and `start.sh` (`Total <= 7,701` / `Pure <= 7,555` or lower cleanly) with 0 `;`-packing, 0 lines `> 120` chars, and 100% targeted tests green.

## 🔒 My Identity
- Archetype: dev_live_final_2 (teamwork_preview_worker; roles: implementer, qa, specialist)
- Working directory: /home/antigravity/dinnelthai/Dynamic-DLMMIP
- State folder: /home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_final_2
- Original parent: 861864ecab116a5d472093dc4f8e3d71 (teamwork_preview_orchestrator_5)
- Milestone: M4b/M2b Final Deduplication Pass

## 🔒 Key Constraints
- Exclusive writable files: `research/live/` (EXCLUDING `cockpit/**`, `package.json`, `package-lock.json`, `node_modules/`, never weaken `*.test.mjs`), `legacy_v0/*.py` (not `legacy_v0/tests/`), `scripts/**`, `start.sh`.
- Forbidden: `rust_core/**`, `research/native/**`, `a100_research/**`, `research/engine/**`, `research/*.mjs`, `research/live/cockpit/**`, `package.json`, `package-lock.json`.
- Peer safety: Do NOT rename `research/live/node_modules`, do NOT run `node research/live/verify-offline.mjs` directly, do NOT run `git commit/checkout/add/push`.
- Formatting: ZERO multi-statement `;`-packing (outside `for(...)`), ZERO lines `> 120` chars, single-line relative `.mjs` `import`/`export ... from`, natural compact multi-line formatting with meaningful comments.
- Contracts: Keep `TOKEN_2022_PROGRAM_ID` & `paperTokenSupported` in `inspect-position.mjs` & `reconcile-position.mjs`; keep 80 re-export shims as single-line; keep `LIVE-1..LIVE-7` fixes; keep 305 DOM IDs & 22 `<script defer>` tags in `terminal.html`; zero `node_modules` imports in CI-tested live modules.

## Current Parent
- Conversation ID: 861864ecab116a5d472093dc4f8e3d71
- Updated: 2026-12-11T14:35:15Z

## Task Summary
- **What to build**: Inspect any `dev_live_final_1` on-disk state, finish clean table-driven deduplication across `live-{contract,research,paper,services,inspect}.mjs`, 14 CLI wrappers, `terminal-server.mjs`, `verify-offline.mjs`, `source-inventory.mjs`, `legacy_v0/*.py`, `scripts/*`, `start.sh`, `terminal-assets/*`.
- **Success criteria**: `Total <= 7,701` / `Pure <= 7,555` (push cleanly lower if safe), 0 `;`-packing, 0 `>120` cols, all non-cockpit `research/live/*.test.mjs` pass, `source-inventory.test.mjs` passes, `py_compile` & `legacy_v0/tests` pass, `bash -n` & `node --check` pass, `package*.json` clean.
- **Interface contracts**: `PROJECT.md`, `explorer_loc_blueprint_1/handoff.md` §4.1.

## Key Decisions Made
- Inspect on-disk Phase B state & run baseline audit first before refactoring in dependency order.

## Change Tracker
- **Files modified**: (pending audit)
- **Build status**: Pending baseline audit
- **Pending issues**: None

## Quality Status
- **Build/test result**: Pending baseline audit
- **Lint status**: Pending baseline audit
- **Tests added/modified**: None yet

## Artifact Index
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_loc_blueprint_1/handoff.md` — Blueprint §4.1
- `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_final_2/progress.md` — Liveness & step progress
