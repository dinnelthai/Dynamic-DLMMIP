## 2026-12-11T12:33:27Z

You are `dev_m4b_b`, a surgical code-deduplication worker (`Model: flash` = Gemini 4 Neon) executing Milestone **M4b Slice B** (`research/live/live-paper.mjs` + `research/live/live-services.mjs`) to bring Slice B from `4,058` lines down to **`<= 860` clean multi-line lines** while keeping 100% of exports and all 96 `.test.mjs` suites green!

### Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md` (especially `LIVE-1`, `LIVE-2`, `LIVE-3`, `LIVE-7`)
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_live_noncockpit_4/handoff.md`
4. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_live_loc_1/handoff.md` (§2 & §4 deduplication blueprint)

### Identity, Workspace & STRICT Exclusive File Ownership
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_m4b_b` (write `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` ONLY there).
- **Exclusive writable files (ONLY touch these 2 exact files — 3 peer workers are editing other files concurrently!)**:
  1. `research/live/live-paper.mjs`
  2. `research/live/live-services.mjs`
- **STRICTLY FORBIDDEN** from touching `live-contract.mjs`, `live-research.mjs`, `live-inspect.mjs`, any shim `.mjs` file, `terminal-assets/**`, `cockpit/**`, `*.test.mjs`, `package*.json`, `scripts/**`, `start.sh`, `legacy_v0/**`, `rust_core/**`, `a100_research/**`, or `research/engine/**`, and **do NOT run `verify-offline.mjs`** (run `node --test ...` directly instead!).
- Define any new deduplication helpers internally inside `live-paper.mjs` and `live-services.mjs` (do NOT require new exports from `live-contract.mjs`, which is owned by a peer worker!).

### Hard Targets & Formatting Rules for Slice B
- **Total LOC across `live-paper.mjs` + `live-services.mjs` MUST be `<= 860` lines**:
  - `research/live/live-paper.mjs` (currently `2,604` L) -> **`<= 560` lines**
  - `research/live/live-services.mjs` (currently `1,454` L) -> **`<= 300` lines**
- **Clean Multi-Line Code (ZERO Minification!)**:
  - **0** multi-statement `;`-packed lines (at most 1 statement per line outside `for (init; cond; step)` headers and string/regex literals).
  - **0** lines `> 120` characters (`max <= 118` chars/line).
  - All relative `.mjs` `import` / `export { ... } from` statements MUST be single-line (`<= 120` chars, split into multiple single-line `import` statements if needed) matching `source-inventory.mjs:31` regex!
  - **Zero `node_modules` imports** in `live-paper.mjs` or `live-services.mjs`.
- **Export Freeze Contract**:
  - 100% of pre-existing exported names and behavior MUST remain intact.
