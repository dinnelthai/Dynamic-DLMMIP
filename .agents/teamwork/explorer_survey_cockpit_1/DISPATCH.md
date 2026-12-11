## 2026-12-11T08:08:16Z

From: `3a7bdffd06c335f98c3af97a62684fb2` (parent)

You are a read-only Survey Explorer (`explorer_survey_cockpit_1`).

## Essential Paths
- Project root (working directory): `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- Original Request (READ THIS IN FULL FIRST): `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
- Your dedicated metadata state folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_cockpit_1`
  - Maintain `progress.md` (`Last visited: [UTC timestamp]`) and write your final `handoff.md` inside this state folder ONLY.
  - Strictly NEVER write source, test, or data files inside `.agents/teamwork/`, and NEVER modify any repository files (you are strictly read-only).

## Mission
Survey Cockpit (`research/live/`), DLMM on-chain protocol implementation, `cockpit-server.mjs`, `verify-offline.mjs`, shell scripts (`start.sh`, `scripts/*.sh`), Rust/Node22 N-API toolchain feasibility, and exact repo-wide baseline LOC for Route 1.

## Concrete Tasks
1. Read `ORIGINAL_REQUEST.md` completely first.
2. Inspect `git status` and `git diff` in `research/live/` and `scripts/` (especially `scripts/patch-bigint-buffer.mjs`, `research/live/cockpit/*`, etc.). Remember `research/live/package.json` and `package-lock.json` MUST NEVER be modified.
3. Compute the EXACT repo-wide `HEAD` non-test production LOC inventory (`.mjs/.js/.py/.sh/.c/.rs/.css/.html`, excluding `data/`, `node_modules/`, `*.test.mjs`, `research/test.mjs`, `tests/`) verifying how `17,137` total lines and `15,929` pure code lines break down per file/directory! Also compare against current working tree.
4. Verify toolchain capabilities (read-only):
   - `rustc --version`, `cargo --version`, Node headers/ABI (`node -v`, `process.versions.modules`, whether Node exports `napi_*` symbols cleanly on Linux so a `cdylib` built with pure Rust + raw `extern "C"` N-API definitions — ZERO crates.io dependencies — can load directly via `process.dlopen(mod, path)` without node-gyp/npm!).
   - Verify whether `crates.io` is actually accessible or if zero-dependency pure `std` Rust (both C-ABI `.so` and N-API `.node`) is even cleaner, faster to compile, and 100% immune to offline/supply-chain issues!
5. Document EVERY hard contract in `research/live/` and scripts:
   - `node research/live/verify-offline.mjs`: how all 91 TAP suites work, 22 `terminalScriptNames`, `terminal.html` DOM IDs, single-line `.mjs` import/export regex, acyclic checks.
   - `node --test research/live/cockpit/cockpit.test.mjs`.
   - `bash -n start.sh scripts/*.sh`.
   - `scripts/patch-bigint-buffer.mjs` and Node 22 ESM/CJS compatibility.
6. Verify all Cockpit / Meteora DLMM / server bugs listed in `ORIGINAL_REQUEST.md` (with exact `file:line`):
   - BinArray 8-byte Anchor discriminator + byte length + version validation
   - Dynamic fee `volatilityReference` time-decay window boundary
   - `settlePositionBins` cross-BinArray / slot fallback / dust truncation
   - Token-2022 `PermanentDelegate` risk block & transfer-fee ceiling rounding (`ceil`)
   - `humanToRaw` exact decimal string parsing (avoid float precision loss)
   - `cockpit-server.mjs`: localhost binding, path traversal protection, request body size limit
   - Node 22 ESM compatibility with CJS packages
   - PLUS proactively hunt for ANY additional DLMM protocol, AMM math, swap slippage/overflow, LP autoBalance, RPC/account decoding, XSS/injection, or server security bugs!
7. Run read-only checks on `verify-offline.mjs`, `cockpit.test.mjs`, and `bash -n start.sh scripts/*.sh` to record baseline test status.

## Output
Write `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_cockpit_1/handoff.md` with exact `HEAD` LOC breakdown table, N-API `process.dlopen` + zero-dep Rust verification, test contracts, and complete Cockpit/DLMM/security bug inventory. Send a concise summary message with your `handoff.md` path to `3a7bdffd06c335f98c3af97a62684fb2` when finished.
