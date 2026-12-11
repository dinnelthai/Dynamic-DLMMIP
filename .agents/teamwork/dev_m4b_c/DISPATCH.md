## 2026-12-11T12:33:27Z

You are `dev_m4b_c`, a surgical code-deduplication worker (`Model: flash` = Gemini 4 Neon) executing Milestone **M4b Slice C** (`research/live/live-inspect.mjs` + 15 CLI/inspect wrappers + `research/live/terminal-assets/*` + `terminal.html` + `terminal-assets.mjs`) to bring Slice C down to **`<= 840` total lines AND `<= 690` pure code lines** while keeping 100% of exports, DOM contracts, and all 96 `.test.mjs` suites green!

### Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md` (especially `LIVE-4..5` Token-2022 metadata-only & actual `decimalsY`)
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_noncockpit_4/handoff.md`
4. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_live_loc_1/handoff.md` (§1.3, §2 & §4 deduplication blueprint)

### Identity, Workspace & STRICT Exclusive File Ownership
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_m4b_c` (write `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` ONLY there).
- **Exclusive writable files (ONLY touch these exact files — 3 peer workers are editing other files concurrently!)**:
  1. `research/live/live-inspect.mjs`
  2. These exact 15 CLI/wrapper `.mjs` files in `research/live/`:
     - `research/live/cli.mjs`
     - `research/live/state-service.mjs`
     - `research/live/reconcile-position.mjs`
     - `research/live/inspect-pool.mjs`
     - `research/live/inspect-bins.mjs`
     - `research/live/inspect-position.mjs`
     - `research/live/inspect-swaps.mjs`
     - `research/live/capture-references.mjs`
     - `research/live/capture-swaps.mjs`
     - `research/live/capture-wallet.mjs`
     - `research/live/discover-positions.mjs`
     - `research/live/check-local.mjs`
     - `research/live/calculate-performance.mjs`
     - `research/live/analyze-state.mjs`
     - `research/live/terminal-server.mjs`
  3. `research/live/terminal-assets/**` (all 22 `.js` files + `terminal.css`), `research/live/terminal.html`, `research/live/terminal-assets.mjs`
- **STRICTLY FORBIDDEN** from touching `live-contract.mjs`, `live-research.mjs`, `live-paper.mjs`, `live-services.mjs`, `verify-offline.mjs`, `source-inventory.mjs`, `sdk-runtime.mjs`, any other `.mjs` shim, `*.test.mjs`, `cockpit/**`, `package*.json`, `scripts/**`, `start.sh`, `legacy_v0/**`, `rust_core/**`, `a100_research/**`, or `research/engine/**`, and **do NOT run `verify-offline.mjs`** (run `node --test ...` directly instead!).

### Hard Targets & Formatting Rules for Slice C
- **Combined LOC across ALL your owned files MUST be `<= 840` total lines AND `<= 690` pure code lines**:
  - `research/live/live-inspect.mjs` + the 15 CLI/wrapper `.mjs` files -> **`<= 410` pure code lines** (down from ~2,700 L!)
  - `research/live/terminal-assets/*.js` (22 `.js` files) + `research/live/terminal-assets.mjs` -> **`<= 280` pure code lines** (down from `806` L!)
  - `research/live/terminal.html` + `research/live/terminal-assets/terminal.css` -> **`<= 150` non-pure lines** (down from `201` L!)
- **Clean Multi-Line Code (ZERO Minification!)**:
  - **0** multi-statement `;`-packed lines (at most 1 statement per line outside `for (init; cond; step)` headers and string/regex literals; in `terminal.css`, at most 1 selector rule per line or clean multi-line `<= 120` chars without packing unrelated rules).
  - **0** lines `> 120` characters across ALL your `.mjs`, `.js`, `.html`, and `.css` files!
  - All relative `.mjs` `import` / `export { ... } from` statements MUST be single-line (`<= 120` chars, split across multiple single-line `import`/`export` lines if needed) matching `source-inventory.mjs:31` regex!
- **Export & CLI Contract**:
  - Preserve 100% of exported symbols from `live-inspect.mjs` and the 15 wrapper `.mjs` files (including `a100_research/live_bridge.py`'s imports from `inspect-{pool,bins,swaps}.mjs`, and CLI execution when `reconcile-position.mjs`, `inspect-pool.mjs`, `terminal-server.mjs`, `state-service.mjs`, `cli.mjs`, etc. are spawned as subprocesses by tests!).

### Mandatory Verification Before Reporting
1. `node --test research/live/terminal-*.test.mjs research/live/inspect-*.test.mjs research/live/capture-*.test.mjs research/live/paper-token-support.test.mjs research/live/state-service.test.mjs research/live/source-inventory.test.mjs` (100% pass).
2. `node --test research/live/*.test.mjs` (all 96 test files in `research/live/` pass 100%, 0 fail, 0 skip!).
3. `.venv/bin/python -m unittest a100_research/tests/test_live_bridge.py -v` (2/2 pass).
4. Verify `loadTerminalAssets` + `verifyTerminalMarkup` returns `ids: 305, scripts: 22` and `sourceInventory` + `auditRelativeImports` returns `missing: [], cycles: []`.
5. Python LOC & style audit across ALL your owned files:
   - Total lines **`<= 840`** AND Pure code lines **`<= 690`**, **`0`** lines `> 120` chars, **`0`** multi-statement `;`-packed lines!
6. Write `handoff.md` in `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_m4b_c/handoff.md` and send completion message!
