# DISPATCH

## 2026-12-11T10:58:16Z
From: `5848c47b0d1cc0fccb76eba9fbe385f9` (Parent / Orchestrator)
Role: `dev_live_noncockpit_3` (Milestone M4b/M2b Option B Consolidation Worker)

Task Summary:
- Complete M4b/M2b Option B consolidation within exclusive write ownership:
  - `research/live/` (EXCLUDING `research/live/cockpit/**`, `research/live/package.json`, `research/live/package-lock.json`, `research/live/node_modules/**`)
  - `scripts/**`, `start.sh`, `legacy_v0/**`
  - plus metadata `.md` files in `.agents/teamwork/dev_live_noncockpit_3/`
- Combined non-test production LOC across `start.sh` + `scripts/` + `legacy_v0/` + `terminal-assets/` + `terminal.html` + `research/live/` (non-cockpit, non-test):
  - `<= 3,150` total lines AND `<= 2,980` pure code lines (aim `<= 3,050` / `<= 2,900`).
- Clean multi-line formatting: 0 `;`-packed lines outside `for(...)`/strings, executable lines `<= 120` chars/line.
- `start.sh` + `scripts/` (`~240-310` L): unpack `;`-packed lines, preserve `umask 077`, `127.0.0.1` watchdog, `patch-bigint-buffer.mjs`, `deploy-vps-dlmm.sh` (rsyncs `research/` incl. `research/native/dlmm_core.node`).
- `legacy_v0/` (`<= 400` L, `<= 120` cols): consolidate repeated HTTP/metric helpers while keeping all 7 filenames & exports, fix `simulator.py` empty `candles` (`IndexError`) + `num_bins` (non-bool int >0) + `capital_usd` (finite >0) validation.
- `research/live/*.mjs` (`<= 1,850` L): consolidate ~98 non-test modules into ~6 shared core modules + single-line `export { ... } from './live-*.mjs';` shims on ALL test/runtime-imported paths (`live_bridge.py` & `test_parity.py` included); match `source-inventory.mjs` regex; zero top-level `node_modules` imports in the 32 CI `.test.mjs` dependency trees; clean `cli.mjs` (`<= 120` cols, all 14 subcommands); preserve LIVE-1..LIVE-7 fixes & regression tests.
- `terminal-assets/` + `terminal.html` + `terminal-assets.mjs` (`<= 680` L total / `<= 550` pure code): consolidate shared UI/table/fetch/contract helpers, keep all 22 `terminalScriptNames`, `terminal.css`, `bytes.length > 0`, valid `new Function(script)`, all 305 unique DOM IDs + 22 `<script defer>` tags cleanly formatted.
- Do NOT alter `verify-offline.mjs`'s 91 `requiredTests` list or delete/weaken existing test assertions.
- Verify all checks and report exact LOC, test outputs, and `handoff.md` path to `5848c47b0d1cc0fccb76eba9fbe385f9`.
