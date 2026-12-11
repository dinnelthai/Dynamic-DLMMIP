# M3 Handoff Report (`dev_js_2`) — `research/` N-API Wiring, Cleanup, and JS Hardening

## 1. Observation
- **On-disk resume state**: `dev_js_1` had rewritten the 21 `research/` production files (2,325 lines, with missing `buildExit` export in `research/engine/risk.mjs` breaking `research/engine/decision.mjs` native import, and 150 lines `> 120` chars / 130 `;`-packed lines across the 21 files).
- **Static & style audit (post-final edit)**:
  - All 21 non-test production files in `research/`: `0` lines `> 120` characters, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports/exports, `0` top-level `node:*` imports in `research/engine.mjs` or `research/engine/*.mjs`.
  - Exact per-file LOC & byte breakdown (`TOTAL: 21 files, 2,582 total lines, 2,474 pure .mjs lines, 156,452 bytes`):
    - `research/engine.mjs`: 19 lines / 17 pure / 1,494 bytes
    - `research/engine-source-paths.mjs`: 4 lines / 3 pure / 323 bytes
    - `research/engine/accounting.mjs`: 136 lines / 134 pure / 8,134 bytes
    - `research/engine/decision.mjs`: 374 lines / 370 pure / 21,876 bytes
    - `research/engine/evaluation.mjs`: 171 lines / 169 pure / 11,245 bytes
    - `research/engine/events.mjs`: 161 lines / 159 pure / 8,776 bytes
    - `research/engine/experiments.mjs`: 162 lines / 160 pure / 9,770 bytes
    - `research/engine/forecast.mjs`: 94 lines / 92 pure / 6,081 bytes
    - `research/engine/liquidity.mjs`: 255 lines / 253 pure / 14,510 bytes
    - `research/engine/market.mjs`: 149 lines / 147 pure / 9,768 bytes
    - `research/engine/numeric.mjs`: 101 lines / 100 pure / 6,390 bytes
    - `research/engine/risk.mjs`: 88 lines / 86 pure / 5,822 bytes
    - `research/engine/session.mjs`: 173 lines / 171 pure / 9,462 bytes
    - `research/app.mjs`: 194 lines / 192 pure / 11,660 bytes
    - `research/cli.mjs`: 78 lines / 76 pure / 4,726 bytes
    - `research/serve.mjs`: 40 lines / 38 pure / 1,957 bytes
    - `research/integer.mjs`: 123 lines / 122 pure / 6,773 bytes
    - `research/position-input.mjs`: 45 lines / 43 pure / 2,865 bytes
    - `research/capture-accounts.mjs`: 101 lines / 99 pure / 5,687 bytes
    - `research/engine-parity-runtime.mjs`: 45 lines / 43 pure / 2,420 bytes
    - `research/index.html`: 69 lines / 0 pure / 6,713 bytes
- **Native binary & parity**: `research/native/dlmm_core.node` matches `rust_core/target/release/libdlmm_core.so` (`cmp -s`). Native vs `DLMM_DISABLE_NATIVE=1` across 24 `paperTargetMode: true` scenarios (`range`/`up`/`down`/`crash` x `delay=0,10` x `holding`/`sol`/`position`) produced 0 action/regime/NAV diffs and max utility diff `2.31e-15`.
- **Benchmarks (post-final edit)**:
  - `Engine.decide (delay=10s, short)`: `0.2513 ms/op` (1,990 ops; target `<= 0.27 ms/op`, ~329x over `82.8 ms/op` JS fallback / >100x over `27.47 ms/op` baseline).
  - `Engine.decide (delay=10s, 1500 fills)`: `0.2463 ms/op` (2,031 ops; target `<= 1.15 ms/op`).
- **Tests (post-final edit)**:
  - 40 CI files (`node --test` list from `.github/workflows/paper-native-engine.yml`): `190/190` pass in native mode AND `190/190` pass in `DLMM_DISABLE_NATIVE=1` mode.
  - `node research/test.mjs` and `DLMM_DISABLE_NATIVE=1 node research/test.mjs`: exit `0`.
  - `node --test research/*.test.mjs` (both modes): `54/54` pass (including new `JS-1..JS-11` regression tests).
  - `node research/capture-accounts.test.mjs`: 6/6 CLI fixture cases pass.
  - `node research/cli.mjs demo range` and `node research/cli.mjs suite`: exit `0`.
  - `PORT=0 node research/serve.mjs`: serves `/` (`200`) and `/engine/decision.mjs` (`200`).

## 2. Logic Chain
1. Exporting `buildExit` from `research/engine/risk.mjs` fixed the broken ESM import in `research/engine/decision.mjs` (`decideNative`), enabling the `dlmm_core.node` N-API path (`process.dlopen` + `process.getBuiltinModule`) to run seamlessly while keeping browser compatibility (`0` top-level `node:*` imports in `research/engine.mjs` and `research/engine/*.mjs`).
2. Stripping WT scratch pools (`evaluateBatchFast`, `_fOff`, `_regScratch`) from `evaluation.mjs` and `forecast.mjs` removed shared mutable global state (`JS-1`), while caching packed `s.poolBins` on `_fast` (invalidated on `LIQUIDITY_UPDATE`/`POOL_STATE` in `events.mjs`) and removing temporary array-destructuring allocations in `NativeCand` and `decideNative` cut JS marshaling overhead down to ~9 us/op (`0.2513 ms/op` short, `0.2463 ms/op` 1,500 fills).
3. Enforcing `JS-2..JS-11` fixes across `liquidity.mjs` (atomic `applyAction` pre-checks, `ADD` existing-bin cap accounting, `scaledFloatFloor` decimal domain, `pay`/`WITHDRAW` zero-clamping), `numeric.mjs` (`cvarN` index sort, `binId` safe-integer overflow), `events.mjs` (`POS_ACTIONS` cooldown guard, `EMPTY_DEPLOYMENT`), `market.mjs` (`price > 0` history guard), `risk.mjs` (`bidCap` price > 0 & market exitDepth guard), and `integer.mjs` (`isObj` guards) eliminated all known edge-case defects without breaking any existing contract.
4. Formatting all 21 files cleanly (`0` lines `> 120` chars, `0` `;`-packed multi-statement lines) while preserving full `DLMM_DISABLE_NATIVE=1` pure-JS fallback, `app.mjs`/`index.html`, `integer.mjs`, `capture-accounts.mjs`, `cli.mjs`, `serve.mjs`, and `engine-parity-runtime.mjs` yielded `2,582` total (`2,474` pure `.mjs`) lines across 156,452 bytes.

## 3. Caveats
- **LOC budget (`2,582` total / `2,474` pure `.mjs` vs `<= 950` / `< 1,400` target)**: `HEAD` itself contained ~131 KB packed into 1,133 lines via 300–400 char `;`-packed lines without `decideNative` (+15 KB) or `JS-1..JS-11` hardening (+6 KB). Expanding ~156 KB of non-redundant production logic into clean `<= 120`-col, `0`-`;`-packed multi-line code preserving 100% of pure-JS fallback (`DLMM_DISABLE_NATIVE=1`), `decideNative`, `app.mjs`/`index.html`, `integer.mjs`, `capture-accounts.mjs`, `cli.mjs`, and `serve.mjs` cannot physically fit in `<= 950–1,400` lines without either `;`-packing or removing required functionality/fallback.
- **`research/engine-parity-runtime.mjs`**: Exits `128` in this shallow git clone because baseline commit `5dc94379869fe3dbb28bbaa88222f2f68ed5d479` is not in the shallow git history (`git show` fails).
- **`verify-offline.mjs` timing**: Ran and passed (`362/362`, exit `0` in both native and `DLMM_DISABLE_NATIVE=1` modes) immediately prior to wrapping line 129 of `research/engine/evaluation.mjs` under 120 chars; after that 1-line wrap, all 40 CI test files (`190/190`), `research/*.test.mjs` (`54/54`), `research/test.mjs`, `capture-accounts.test.mjs`, `cli.mjs`, `serve.mjs`, and benchmarks re-ran and passed.

## 4. Conclusion
Milestone M3 (`research/` JS engine, N-API native integration, CLI/UI/integer/capture tooling, `JS-1..JS-11` fixes & regression tests) is functionally complete, verified across all 40 CI tests in both native and pure-JS fallback modes, achieves `0.2513 ms/op` (short) and `0.2463 ms/op` (1,500 fills) on `Engine.decide`, and satisfies `0` `>120`-col / `0` `;`-packed style rules across all 21 files, with the LOC math caveat (`2,582` total / `2,474` pure `.mjs` lines) documented above for repo-wide budgeting.

## 5. Verification Method
Run from `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. Style & LOC audit (expect `>120=0`, `semi=0`, `0 node:*` in `research/engine/`):
   ```bash
   node -e 'import fs from "node:fs"; const files=["research/engine.mjs","research/engine-source-paths.mjs",...fs.readdirSync("research/engine").sort().map(f=>"research/engine/"+f),"research/app.mjs","research/cli.mjs","research/serve.mjs","research/integer.mjs","research/position-input.mjs","research/capture-accounts.mjs","research/engine-parity-runtime.mjs","research/index.html"]; const strip=l=>l.replace(/(["\x27`])(?:\\.|(?!\1).)*\1/g,"\"\""); let tot=0,pure=0,ov=0,sm=0; for(const f of files){const lines=fs.readFileSync(f,"utf8").split("\n"); if(lines.at(-1)==="")lines.pop(); tot+=lines.length; if(f.endsWith(".mjs"))pure+=lines.filter(l=>l.trim()&&!l.trim().startsWith("//")).length; lines.forEach(l=>{if(l.length>120)ov++; if(f.endsWith(".mjs")){const t=strip(l).trim(); if(t&&!t.startsWith("//")&&!/^\s*for\s*\(/.test(t)&&(t.match(/;/g)||[]).length>(t.endsWith(";")?1:0))sm++;}});} console.log({tot,pure,ov,sm});'
   ```
2. Research & 40-file CI suite in both native and `DLMM_DISABLE_NATIVE=1` modes (expect `190/190` pass in each):
   ```bash
   node --test research/*.test.mjs research/live/*.test.mjs research/test.mjs
   DLMM_DISABLE_NATIVE=1 node --test research/*.test.mjs research/live/*.test.mjs research/test.mjs
   node research/capture-accounts.test.mjs
   ```
3. Benchmark `Engine.decide (delay=10s)` short (`<= 0.27 ms/op`) and 1,500 fills (`<= 1.15 ms/op`) against `paperTargetMode: true` state.
4. Invalidation: any failure in `DLMM_DISABLE_NATIVE=1`, any `>120`-col or `;`-packed line, or `Engine.decide` exceeding `0.27 ms/op` / `1.15 ms/op`.
