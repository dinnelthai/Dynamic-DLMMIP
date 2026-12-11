## 2026-12-11T13:34:32Z

You are `dev_js_2` (`teamwork_preview_worker`), a dedicated JS Core Engine & N-API FFI engineer (`Model: flash`) resuming Milestone **M3** (`research/engine/*.mjs` + `research/*.mjs`) cleanly from the `13:29Z` pause checkpoint (`dev_js_1`).

## Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full first!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. Your predecessor's checkpoint (read-only): `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_js_1/{DISPATCH,BRIEFING,progress}.md`
4. Survey & M1 N-API contract references: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_js_1/handoff.md` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md` (§3.B)

## Identity & Workspace Ownership
- **Parent / Orchestrator**: `teamwork_preview_orchestrator_4` (`b946185e2e0abbf55475a071959a1058`) — report completion and blockers via `send_message` to this ID.
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_js_2` (write ONLY your own `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` here — never edit `dev_js_1/`).
- **Exclusive writable files**: ONLY `research/engine/*.mjs` (exact 11 existing files — DO NOT add or remove any `.mjs` file in `research/engine/`!), `research/{engine.mjs,engine-source-paths.mjs,app.mjs,cli.mjs,serve.mjs,integer.mjs,position-input.mjs,capture-accounts.mjs,engine-parity-runtime.mjs,index.html}`, `research/test.mjs`, and `research/*.test.mjs`.
- **Forbidden**: NEVER modify `research/live/**`, `research/native/**`, `rust_core/**`, `a100_research/**`, `legacy_v0/**`, `scripts/**`, `start.sh`, `package*.json`. Do NOT rename `research/live/node_modules` or run `verify-offline.mjs` concurrently while parallel peers are editing.

## Remaining Tasks to Complete M3
1. **Inspect current on-disk `research/engine/*.mjs` & `research/*.mjs` edits**:
   - Check what `dev_js_1` already landed vs `HEAD` / WT scratch bloat (`evaluation.mjs` `fp.regimeCache` vs `forecast.mjs` `_regScratch`).
2. **Wire `research/native/dlmm_core.node` + Restore Clean `<= 950`-line Pure-JS Fallback**:
   - Strip all remaining WT typed-array scratch bloat (`evaluation.mjs`, `forecast.mjs`, etc.).
   - Inside `research/engine/decision.mjs` (~15 lines; ZERO top-level `import ... from 'node:*'` anywhere in `research/engine.mjs` or `research/engine/*.mjs` so `serve.mjs` browser serving remains 100% intact!), load `research/native/dlmm_core.node` via `process.getBuiltinModule` + `process.dlopen`, respecting `DLMM_DISABLE_NATIVE=1`.
   - Maintain O(1) incremental `syncFast` scalars on state so `Engine.decide` calls `decideBatch` with zero O(fills) serialization (`<= 0.27 ms/op` short, `<= 1.15 ms/op` 1,500 fills) when `paperTargetMode === true` and default hooks, falling back seamlessly to pure-JS `evaluate()` otherwise.
   - Preserve exact 41 ordered keys of `createResearchEngine()`, `Object.isFrozen(Engine.DEFAULTS) === true`, 13 paths in `research/engine-source-paths.mjs`, and all named submodule exports (`numeric.mjs` `strategyTuning`, `config`; `liquidity.mjs` `weights`, etc.).
   - Slim all 21 non-test production files (`research/engine/*` + `research/` root) to **`<= 950` total lines (`<= 925` pure `.mjs` lines)** in clean multi-line code (`<= 120` chars/line, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports/exports, meaningful comments).
3. **Fix ALL `JS-1..JS-11` bugs + add regression tests**:
   - `JS-1` (`evaluation.mjs` `regimeCache` vs `forecast.mjs`, eliminate shared mutable scratch), `JS-2` (atomic `applyAction`), `JS-3` (null/object/int guards + reject 0-liq `"OPEN"` bins in `newState`), `JS-4` (`cvarN` sorting network exact `cvar([1,2,5,3,4], 0.5) === 4.2`), `JS-5` (`executePending` no `lastActionTime` on `HOLD/NO_LP/CLAIM/FUND/WITHDRAW` + `EMPTY_DEPLOYMENT`), `JS-6` (`deploy` `ADD` subtracts existing `s.bins` liquidity + `snapActiveBinInteger`), `JS-7` (`scaledFloatFloor` `decimals` `0..18` & `binId` `Number.isSafeInteger`), `JS-8` (`decision.mjs` `lastRegime`/`effCooldown`/`!best`), `JS-9..11` (`classify` `price > 0`, `bidCap` `p > 0` & null market, `runCombinedSep` delayed `risk()` parity, `WITHDRAW`/`pay` EPS clamp at `0`).
   - Add regression tests in `research/` without weakening or deleting any existing test.
4. **Mandatory Post-Final-Edit Verification** (timestamp long runs in `progress.md` first):
   - `node research/test.mjs` and `node --test research/*.test.mjs` in BOTH native mode AND `DLMM_DISABLE_NATIVE=1`
   - Run all 40 pure-engine CI test files listed in `.github/workflows/paper-native-engine.yml` (8 `research/` + 32 `research/live/` via `node --test` — without touching `node_modules`!) in both native AND `DLMM_DISABLE_NATIVE=1`
   - Warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`): `Engine.decide (delay=10s, short) <= 0.27 ms/op`, `Engine.decide (delay=10s, 1500 fills) <= 1.15 ms/op`
   - Exact LOC & style audit (`<= 950` total, `<= 925` pure, `0` `>120` cols, `0` `;`-packing, zero top-level `node:*` in `research/engine/`).
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_js_2/handoff.md` and `send_message` summary to `b946185e2e0abbf55475a071959a1058`.
