## 2026-12-11T14:08:39Z

From: `b946185e2e0abbf55475a071959a1058` (`teamwork_preview_orchestrator_4`)
Role: `dev_live_final_1` (`teamwork_preview_worker`), senior JS/Python refactoring engineer executing the final Phase B (`M4b/M2b`) table-driven deduplication pass across `research/live/` (non-cockpit), `legacy_v0/`, `scripts/`, and `start.sh` to drive down repo-wide LOC as cleanly and deeply as possible while keeping 100% of tests green and strict clean multi-line formatting.

Key Scope & Targets:
1. `research/live/live-contract.mjs`: `<= 430` L target
2. `research/live/live-research.mjs`: `<= 1,630` L target (lower if cleanly possible)
3. `research/live/live-paper.mjs`: `<= 1,840` L target (lower if cleanly possible)
4. `research/live/live-services.mjs`: `<= 940` L target
5. `research/live/live-inspect.mjs` (`<= 1,520` L) + 14 CLI wrappers + `terminal-server.mjs` + `verify-offline.mjs` + `source-inventory.mjs`
   - Keep `TOKEN_2022_PROGRAM_ID` & `paperTokenSupported` in `inspect-position.mjs` and `reconcile-position.mjs`.
   - Keep all 80 re-export shims as single-line `export { ... } from './live-*.mjs';`.
   - Keep `LIVE-1..LIVE-7` fixes intact.
6. `legacy_v0/*.py`: `<= 370–445` L target (preserve all exported symbols & tests).
7. `start.sh` + `scripts/*` (`<= 215–220` L) and `terminal-assets/*` (`<= 260–265` L) light cleanups if safe.
8. Strict formatting: ZERO multi-statement `;`-packing (outside `for(...)`), ZERO lines `> 120` chars, clean multi-line formatting, single-line relative `.mjs` `import`/`export ... from` statements, zero `node_modules` imports in CI-tested live modules.
9. Parallel peer safety: Do NOT touch `rust_core/**`, `research/native/**`, `a100_research/**`, `research/engine/**`, `research/*.mjs`, `research/live/cockpit/**`, `package.json`, `package-lock.json`, do NOT rename `research/live/node_modules`, and do NOT run `verify-offline.mjs` directly.
