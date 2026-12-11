# BRIEFING — 2026-12-11T08:13:06Z

## Mission
Read-only survey of Cockpit (`research/live/`), DLMM on-chain protocol, `cockpit-server.mjs`, `verify-offline.mjs`, shell scripts, Rust/Node22 N-API toolchain feasibility, and exact repo-wide `HEAD` vs working-tree LOC breakdown.

## 🔒 My Identity
- Archetype: explorer
- Roles: Survey Explorer (`explorer_survey_cockpit_1`)
- Working directory: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_cockpit_1`
- Original parent: `3a7bdffd06c335f98c3af97a62684fb2`
- Milestone: Route 1 Survey

## 🔒 Key Constraints
- Read-only investigation — do NOT implement
- Strictly read-only investigation — NEVER modify any repo file
- NEVER write source, test, or data files inside `.agents/teamwork/`
- `research/live/package.json` and `package-lock.json` MUST NEVER be modified
- Do NOT leave any temp artifacts outside dedicated state folder (and avoid `/tmp`)

## Current Parent
- Conversation ID: `3a7bdffd06c335f98c3af97a62684fb2`
- Updated: 2026-12-11T08:13:06Z

## Investigation State
- **Explored paths**: `.agents/teamwork/ORIGINAL_REQUEST.md`, `research/live/verify-offline.mjs`, `source-inventory.mjs`, `terminal-assets.mjs`, `package.json`, `sdk-runtime.mjs`, `bin-version.mjs`, `inspect-pool.mjs`, `inspect-bins.mjs`, `rpc-read.mjs`, `market-api.mjs`, `external-market.mjs`, `terminal-server.mjs`, `check-local.mjs`, `research/integer.mjs`, `research/live/cockpit/*`, `scripts/*`, `start.sh`, `.github/workflows/paper-native-engine.yml`, `/opt/nvm/current/include/node/node_api.h`, `data/raw/dlmm-idl.json`, `@meteora-ag/dlmm/dist/index.mjs`.
- **Key findings**:
  - Exact `HEAD` non-test production LOC = 195 files / 17,137 total / 15,929 pure code; WT = 196 files / 20,194 total / 19,195 pure code.
  - `rustc 1.100.0` + `node v22.23.5` (ABI 127, N-API 10, 145 exported `napi_*` symbols, `napi_register_module_v1`) supports zero-dependency `std` Rust `cdylib` loaded via `process.dlopen` without `crates.io` or `package.json` changes.
  - Baseline checks: `cockpit.test.mjs` 31/31 PASS; `bash -n` PASS; `verify-offline.mjs` 369/370 PASS (1 fail: `research/test.mjs` due to WT `fp.regimeCache.get`).
  - Documented 13 Cockpit/DLMM/server bugs across `HEAD` and `WT`.
- **Unexplored areas**: None within assigned scope.

## Key Decisions Made
- Completed full read-only audit and synthesized evidence into `handoff.md`.

## Artifact Index
- `.agents/teamwork/explorer_survey_cockpit_1/DISPATCH.md` — Dispatch log
- `.agents/teamwork/explorer_survey_cockpit_1/BRIEFING.md` — Persistent working memory
- `.agents/teamwork/explorer_survey_cockpit_1/progress.md` — Liveness heartbeat
- `.agents/teamwork/explorer_survey_cockpit_1/handoff.md` — Final survey handoff report
