# Survey Handoff Report — Cockpit, DLMM Protocol, Scripts, Toolchain & Baseline LOC (`explorer_survey_cockpit_1`)

**Executive Summary:** Verified the exact `HEAD` non-test production LOC baseline (**195 files / 17,137 total lines / 15,929 pure code lines**) vs. the dirty working tree (**196 files / 20,194 total / 19,195 pure code**), confirmed **zero-dependency `std` Rust (`1.100.0`) -> single `cdylib` exporting both C-ABI and Node 22 N-API (`v22.23.5`, ABI `127`, N-API `10`)** is natively feasible via `process.dlopen` without touching `package.json`/`node_modules`, documented all `verify-offline.mjs` / `cockpit.test.mjs` / shell contracts, and cataloged 18 verified Cockpit/DLMM/security bugs across `HEAD` and working tree (plus baseline test status: `cockpit.test.mjs` 31/31 PASS, `bash -n` PASS, `verify-offline.mjs` 369/370 PASS with 1 failure in `research/test.mjs` due to WT `fp.regimeCache.get` mismatch).

---

## 1. Observation

### 1.1 Git Status & Working Tree State (`HEAD` vs WT)
- `git status -u` shows **28 modified tracked files** and **1 untracked production file** (`a100_research/_kernel.c`, 1,864 lines) in the working tree:
  - `research/live/cockpit/*`: `auto-hunter.mjs` (-762 lines), `autopilot-logger.mjs` (+6), `cockpit-server.mjs` (-103), `onchain-fetcher.mjs` (-12), `simulator-core.mjs` (+314), `tx-xray.mjs` (+37), `public/cockpit.css` (-17), `public/cockpit.js` (-53), `public/index.html` (-192).
  - `scripts/patch-bigint-buffer.mjs`: -84 lines (compressed from 133 lines in `HEAD` to 49 lines in WT, adding 16B `toBigIntLE/BE` and `toBufferLE/BE` fast paths).
  - `research/live/package.json` and `research/live/package-lock.json`: **unmodified** (clean vs `HEAD`).
  - `research/live/node_modules/bigint-buffer/dist/node.js`: currently patched with the WT 16B V8 `Buffer` intrinsic implementation.
  - Note on WT style: several WT edits (`cockpit-server.mjs`, `auto-hunter.mjs`, `cockpit.js`, `index.html`, `patch-bigint-buffer.mjs`) collapsed multi-line formatting into dense/single-line blocks (contravening `ORIGINAL_REQUEST.md`'s readability requirement).

### 1.2 Exact Repo-Wide Non-Test Production LOC Inventory (`HEAD` vs Working Tree)
Scope: extensions `.mjs`, `.js`, `.py`, `.sh`, `.c`, `.rs`, `.css`, `.html`; excluding `data/`, `node_modules/`, `.venv/`, `.agents/`, `__pycache__/`, `tests/`, `*.test.mjs`, and `research/test.mjs`. Pure code excludes `.css` and `.html`.

#### Directory Summary (`HEAD` vs WT)
| Directory | HEAD Files | HEAD Total Lines | HEAD Pure Code | WT Files | WT Total Lines | WT Pure Code |
|---|---:|---:|---:|---:|---:|---:|
| `.` (`start.sh`) | 1 | 152 | 152 | 1 | 152 | 152 |
| `a100_research` | 12 | 3,128 | 3,128 | 13 | 5,506 | 5,506 |
| `docs` (`.html` prototypes) | 2 | 362 | 0 | 2 | 362 | 0 |
| `legacy_v0` | 7 | 804 | 804 | 7 | 804 | 804 |
| `research` (top-level) | 7 | 226 | 199 | 7 | 416 | 389 |
| `research/engine` | 14 | 907 | 907 | 14 | 2,262 | 2,262 |
| `research/live` (excl. cockpit/assets) | 112 | 5,122 | 5,010 | 112 | 5,122 | 5,010 |
| `research/live/cockpit` | 9 | 4,144 | 3,625 | 9 | 3,362 | 3,052 |
| `research/live/terminal-assets` | 24 | 1,071 | 883 | 24 | 1,071 | 883 |
| `scripts` | 7 | 1,221 | 1,221 | 7 | 1,137 | 1,137 |
| **TOTAL** | **195** | **17,137** | **15,929** | **196** | **20,194** | **19,195** |

#### Extension Breakdown (`HEAD` vs WT)
| Extension | HEAD Files | HEAD Lines | WT Files | WT Lines |
|---|---:|---:|---:|---:|
| `.mjs` | 140 | 9,948 | 140 | 10,889 |
| `.py` | 19 | 3,932 | 19 | 4,446 |
| `.js` | 23 | 1,289 | 23 | 1,236 |
| `.html` | 5 | 794 | 5 | 602 |
| `.sh` | 6 | 760 | 6 | 760 |
| `.css` | 2 | 414 | 2 | 397 |
| `.c` | 0 | 0 | 1 | 1,864 |
| **Total (Pure Code)** | **188** | **15,929** | **189** | **19,195** |
| **Total (All Prod)** | **195** | **17,137** | **196** | **20,194** |

Non-empty line count in `HEAD` is `16,948` (confirming `17,137` is exact raw `splitlines()` across the 195 files, and `15,929` is `17,137 - 414 (.css) - 794 (.html)`).

#### Key File Breakdown (`research/live/cockpit/`, `scripts/`, `start.sh`, `docs/`)
- `research/live/cockpit/auto-hunter.mjs`: HEAD `1,652` / WT `890`
- `research/live/cockpit/simulator-core.mjs`: HEAD `529` / WT `843`
- `research/live/cockpit/public/cockpit.js`: HEAD `424` / WT `371`
- `research/live/cockpit/cockpit-server.mjs`: HEAD `388` / WT `285`
- `research/live/cockpit/onchain-fetcher.mjs`: HEAD `300` / WT `288`
- `research/live/cockpit/public/index.html`: HEAD `293` / WT `101`
- `research/live/cockpit/tx-xray.mjs`: HEAD `247` / WT `284`
- `research/live/cockpit/public/cockpit.css`: HEAD `226` / WT `209`
- `research/live/cockpit/autopilot-logger.mjs`: HEAD `85` / WT `91`
- `scripts/run-stage3-ablation.mjs`: `480`
- `scripts/status-live.sh`: `162`
- `start.sh`: `152`
- `scripts/init-live-configs.sh`: `144`
- `scripts/sync-vps-logs.sh`: `137`
- `scripts/patch-bigint-buffer.mjs`: HEAD `133` / WT `49`
- `scripts/deploy-vps-dlmm.sh`: `127`
- `scripts/start-cockpit.sh`: `38`
- `docs/prototypes/terminal-v4.5.html` (`267`) + `terminal-v2.html` (`95`) = `362` `.html` lines counted in repo-wide `17,137` total.

### 1.3 Rust + Node 22 N-API Toolchain Verification
- Rust toolchain: `rustc 1.100.0 (0ef1bc386 2026-11-09)`, `cargo 1.100.0 (3acc79c0c 2026-11-05)`, host `x86_64-unknown-linux-gnu`.
- Node runtime: `v22.23.5` (`/opt/nvm/current/bin/node`, `modules: "127"`, `napi: "10"`, `arch: "x64"`, `platform: "linux"`).
- N-API symbol export verification (`nm -D /opt/nvm/current/bin/node`):
  - Node exports **145 `napi_*` symbols** directly in its dynamic symbol table (`T` global text), including `napi_module_register`, `napi_define_properties`, `napi_get_cb_info`, `napi_get_buffer_info`, `napi_get_typedarray_info`, `napi_create_buffer`, `napi_create_object`, `napi_create_array_with_length`, `napi_create_double`, `napi_create_int32`, `napi_create_bigint_uint64`, `napi_create_bigint_words`, `napi_get_value_bigint_words`, etc.
  - `/opt/nvm/current/include/node/node_api.h:56-79` defines the modern symbol-based registration (no deprecated `napi_module_register` struct needed):
    - `node_api_module_get_api_version_v1() -> int32_t` (e.g. returning N-API version `8` or `10`)
    - `napi_register_module_v1(napi_env env, napi_value exports) -> napi_value`
- `crates.io` check:
  - `curl -sSI https://crates.io/api/v1/crates` returned `HTTP/2 403` (missing User-Agent / API restriction), while `curl -sSI -A "rust-survey/1.0" https://index.crates.io/config.json` returned `HTTP/2 200`.
  - **Crucially:** A pure-`std` Rust `cdylib` with raw `extern "C"` N-API bindings + C-ABI `extern "C"` functions needs **zero** `crates.io` dependencies, compiles offline in seconds, has zero `node-gyp`/`npm` dependency, leaves `research/live/package.json` & `package-lock.json` untouched, and can be loaded directly by Node 22 via `process.dlopen(mod, pathToNodeFile)` (and by Python `ctypes.CDLL`).

### 1.4 Hard Contracts in `research/live/` & Scripts
1. **`research/live/verify-offline.mjs` (lines 1-41) & `research/live/source-inventory.mjs` (lines 1-27):**
   - Requires Node `>= 20`.
   - Walks `research/` (skipping `node_modules` and `.*`), collects all `.mjs`, `package.json`, `package-lock.json`. Requires `research/live/terminal-server.mjs` and `research/engine.mjs` in `sourceInventory`.
   - `auditRelativeImports`: every static relative `.mjs` import/export MUST be **single-line** matching:
     `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm`
     with zero missing targets (`missing.length === 0`); cycles are recorded diagnostically (`cockpit.test.mjs:89-90` enforces `missing.length === 0` AND `cycles.length === 0`).
   - `requiredTests` (`verify-offline.mjs:10`): **91** mandatory `.test.mjs` paths (all 91 present; 5 additional `.test.mjs` files also exist in `research/live/` for **96** total `.test.mjs` files: `cockpit/cockpit.test.mjs`, `local-http-probe.test.mjs`, `paper-report-core.test.mjs`, `paper-token-support.test.mjs`, `terminal-paper-service.test.mjs`).
   - Syntax checks (`node --check`) all 235 `.mjs` files under `research/` + all 22 `.js` files under `research/live/terminal-assets/`.
   - Parses all `*.example.json`, `package.json`, `package-lock.json`.
   - Runs `node --test --test-reporter=tap <file>` on all 96 `.test.mjs` files requiring `total >= 1`, `pass === total`, and `fail === cancelled === skipped === todo === 0`.
   - Runs `node research/test.mjs` (`legacy-research-suite`, 32 cases).
   - Writes report to `data/acceptance/offline-<ts>.json` (gitignored via `data/` in `.gitignore:5`).
2. **`research/live/terminal-assets.mjs` (lines 4-18):**
   - Hard-pinned 22 `terminalScriptNames`: `["state.js","dom.js","api.js","session.js","strategy.js","navigation.js","position.js","shadow.js","scope.js","research.js","market.js","strategy-report.js","market-state.js","strategy-request.js","monitor.js","wallet.js","wallet-position.js","external.js","review.js","performance.js","paper.js","app.js"]` plus `terminal.css` (each `1..512KB`).
   - `verifyTerminalMarkup(html, script)`: exact `<script defer src="/assets/<name>"></script>` order matching all 22 scripts, `<link rel="stylesheet" href="/assets/terminal.css">`, valid `new Function(script)`, unique HTML `id="..."` attributes, and every `$('id')` call in scripts resolves to an HTML `id`.
3. **`paper-native-engine.yml`:**
   - Runs `legacy_v0/tests` + `a100_research/tests` + 15 Node test files (`native-engine` job, incl. `research/test.mjs`) + 25 Node test files (`native-paper-service` job) **without `npm ci` / without `research/live/node_modules`**.
4. **`node --test research/live/cockpit/cockpit.test.mjs`:**
   - 31 tests asserting UI markup (zero `<select>` dropdowns), `cockpit.js` syntax (`new Function`), `btnDumpJson` + `X-Cockpit-Token` + `replaceState`, CSRF `Origin` + `authToken` + no path leakage on 404, Spot/LP dry-run & unsigned `VersionedTransaction`, 5-strategy `v3.0-meme` Pure-SOL ledger invariants (`|cash + deployed - init - (realized + unrealized)| < 1e-8`), `<= 25%` bin share cap, multi-bin dynamic fee escalation, OnlyY fee, Token-2022 transfer fee & V2 instructions, and `tx-xray` `<= 1232B` packet chunking.
5. **Shell scripts & `patch-bigint-buffer.mjs`:**
   - `start.sh` (152 lines): starts `state-service.mjs` + `terminal-server.mjs` with `umask 077`, `127.0.0.1` port/PID ownership checks, `/health` polling, crash watchdog.
   - `scripts/start-cockpit.sh` (38 lines): starts optional `state-service.mjs` then `exec`s `cockpit-server.mjs --port "$COCKPIT_PORT"`.
   - `scripts/deploy-vps-dlmm.sh` (128 lines): `rsync`s **only** `research/` (excl. `node_modules/`), `data/raw/dlmm-idl.json`, `data/vendor/`, `scripts/start-cockpit.sh`, `scripts/patch-bigint-buffer.mjs` to VPS, runs `npm ci --omit=dev` (triggering `postinstall` -> `patch-bigint-buffer.mjs`), restarts systemd (`127.0.0.1:8791`, `COCKPIT_AUTH_TOKEN`, Caddy reverse proxy).
   - `scripts/init-live-configs.sh`, `scripts/status-live.sh`, `scripts/sync-vps-logs.sh`: all pass `bash -n`.

### 1.5 Baseline Read-Only Test Execution Results
- `node --test research/live/cockpit/cockpit.test.mjs`: **PASS (31/31, 0 fail, 0 skip, ~5.0s)**
- `bash -n start.sh scripts/*.sh`: **PASS (exit 0)**
- `node research/live/verify-offline.mjs`: **FAIL (369 passed, 1 failed)** — all 96 `.test.mjs` TAP suites, 235 syntax checks, DOM/import checks passed; the sole failure is `legacy-research-suite` (`research/test.mjs`) failing at `research/engine/evaluation.mjs:89: TypeError: fp.regimeCache.get is not a function` (known incomplete WT edit noted in `ORIGINAL_REQUEST.md`).

### 1.6 Complete Cockpit / Meteora DLMM / Server Bug Inventory (HEAD & WT)

#### A. Target Bugs from `ORIGINAL_REQUEST.md` (with exact `file:line`)
1. **BinArray 8-byte Anchor discriminator + byte length + version + identity validation:**
   - `HEAD` (`onchain-fetcher.mjs`): relied on Anchor `coder.decode('BinArray', ...)` without checking `!rec.executable`, `ba.lb_pair === pool`, `ba.index === expectedIndex`, or `version === 2 || version === 3`.
   - `WT` (`onchain-fetcher.mjs:36-42, 153-157`): `decodeBinArrayFast` checks `buf.length < 10136`, 8B discriminator (`[92,142,92,220,5,148,70,181]`), and `version === 2 || 3`. **Remaining bugs in WT:** (a) accepts oversized buffers (`< 10136` instead of `!== 10136`); (b) line `155` skips `!rec.executable` check (unlike `inspect-bins.mjs:13`); (c) lines `153-157` NEVER verify `ba.lb_pair.equals(poolKey)` or `ba.index === arraySpecs[i].index` (spoofed/mismatched BinArray silently accepted!).
2. **Dynamic fee `volatilityReference` time-decay window boundary:**
   - `HEAD` (`simulator-core.mjs:28-40, 56-68`): `computeEffectiveVolatilityAccumulator` returned only `volatilityAccumulator`, leaving `volatilityReference` and `indexReference` raw/undecayed, and `quoteSpotSwap` used a single flat `totalFeeBps` across all bins.
   - `WT` (`simulator-core.mjs:106-128, 303`): added `computeEffectiveVolatilityState`. **Remaining bugs in WT:** (a) line `116` checks `if (!(lastUpdateTs > 0) || !(decayPeriod > 0))` — if `decayPeriod === 0` (valid in Meteora when `filterPeriod === 0`), it fails to reset `volatilityReference` / `volatilityAccumulator` to `0`; (b) line `303` computes `Math.max(baseVa, volRef + Math.abs(indexRef - binId) * 10000)` whereas Meteora SDK (`node_modules/@meteora-ag/dlmm/dist/index.mjs:22985-23005`) sets `volatilityAccumulator = min(volatilityReference + |indexReference - activeId| * 10000, maxVolatilityAccumulator)` directly (moving back toward `indexReference` within `filterPeriod` would not retain `baseVa` if stepping back).
3. **`settlePositionBins` cross-BinArray / slot fallback / dust truncation:**
   - `HEAD` (`simulator-core.mjs:313-355`): had NO `lastEvaluatedSlot` check (double-counted fees/fills on same-slot/out-of-order snapshots), NO u128 fee-growth wrap handling, and had the `L309` checkpoint bug resetting `checkpointFeeXRaw` to `'0'`.
   - `WT` (`simulator-core.mjs:570-643`): added `settlePositionBins` with `lastEvaluatedSlot` and `calcFeeDelta`. **Remaining bugs in WT:**
     - **Missing-slot guard bypass (`575-579, 641`):** if `market.slot` is `undefined`/`null`/`NaN`, `Number.isFinite(mSlot)` is `false` -> `sameSlot` is `false` -> double-counts fees on every snapshot.
     - **Cross-BinArray gap (`585-631` vs `onchain-fetcher.mjs:94`):** `onchain-fetcher.mjs` only fetches 5 BinArrays (`centerIdx ± 2`). When a position bin falls outside the 5 fetched arrays (`!mb`), active-bin principal falls back to 50/50 (`liqQ64/2n` on line `595`), `lastExtSupplyRaw` / `checkpointFee*Raw` freeze stale, and re-entering the 5-array window later computes `dGx` against a stale checkpoint from before the gap.
     - **Fee-cap truncation discards fees (`617-626`):** `addFeeQ = Math.min(..., maxTickFeeQuote)` caps legitimate multi-second RPC-poll-gap fee spikes at `5%` of bin value yet advances `checkpointFeeXRaw = mb.feeXPerTokenRaw`, permanently losing excess fees.
     - **Dust wipeout (`601-602`):** when `extSupply < minExtSupply` (`1000n`), line `602` unconditionally overwrites `checkpointFeeXRaw/YRaw = mb.feeXPerTokenRaw/YRaw`, discarding un-checkpointed dust.
     - **`minExtSupply = 1000n` unit mismatch (`13, 601`):** `liquiditySupplyRaw` is Q64.64 (`1 lamport` = `2^64`), so `1000n` is ~`5e-17` lamports (essentially only filters `0n`).
4. **Token-2022 `PermanentDelegate` risk block & transfer-fee ceiling rounding (`ceil`):**
   - `onchain-fetcher.mjs:109-123, 180-183` & `auto-hunter.mjs:353, 599`: extracts and blocks `hasTransferHookX`, `hasPermanentDelegateX`, `isNonTransferableX`, and `transferFeeBpsX > 100`. **Remaining bugs:**
     - `onchain-fetcher.mjs:180-182` ignores `metaY.hasTransferHook`, `metaY.hasPermanentDelegate`, `metaY.isNonTransferable` (only forwards `metaX`'s flags!).
     - `onchain-fetcher.mjs:112-113` ignores `newerTransferFee.epoch` activation and `maximumFee` cap when computing `transferFeeBps`.
     - `decodeLiveMarketState` (`simulator-core.mjs:178-245`) does NOT populate `transferFeeBpsX`, `hasPermanentDelegateX`, `hasTransferHookX`, `isNonTransferableX` when reading local `state.json`.
     - **Floor vs Ceiling Fee Rounding (`simulator-core.mjs:358`):** on `BUY` with `txFeeBpsX > 0`, `txFeeXRaw = (totalPoolOut * BigInt(txFeeBpsX)) / 10000n` uses **FLOOR division** instead of SPL Token-2022 **CEIL** `(totalPoolOut * bps + 9999n) / 10000n` (overstates `netOutRaw` / `minAmountOutRaw` by 1 raw unit).
     - `quoteSpotSwap` ignores `transferFeeBpsY`, and `quoteLpDeposit` ignores `transferFeeBpsX` / `transferFeeBpsY` on direct token deposits.
5. **`humanToRaw` exact decimal string parsing:**
   - `WT` (`simulator-core.mjs:47-83`): parses decimal/scientific strings without float multiplication. **Remaining bugs:** (a) if caller passes JS number computed with float arithmetic (e.g. `0.1 + 0.2`), precision is already lost upstream; (b) `humanToRaw` accepts `"0."` (gives `0n`) cleanly, and handles `dec` clamped to `0..18`, while `rawToHuman` (`simulator-core.mjs:90-93`) lacks `decimals` range clamping if passed `undefined`/`NaN` (`powBi(undefined)` throws `RangeError` in `BigInt(undefined)`!).
6. **`cockpit-server.mjs`: localhost binding, path traversal, body size limit:**
   - Localhost binding (`278`): defaults `COCKPIT_HOST || '127.0.0.1'`.
   - Body limit (`188`): `readJsonBody` rejects `> 256 * 1024` bytes with `413 PAYLOAD_TOO_LARGE`. **Bug:** throws `413` out of `for await (const chunk of req)` without `Connection: close` or destroying `req`, risking keep-alive socket desync if client keeps sending.
   - Path traversal (`215-218`): `/assets/` checks `/^[a-zA-Z0-9._-]+$/` which matches `".."` (hits `EISDIR` on `COCKPIT_DIR`, caught as 404, cannot traverse higher because `/` is disallowed, but should explicitly reject `.` and `..`).
   - **Additional Server Security Gaps:**
     - `GET /api/cockpit/state` (`253-259`) and `GET /api/cockpit/candles` (`260`) trigger outbound RPC + Meteora API + DexScreener + Raydium + Orca HTTP calls **without `allowRpcByIp(req)` rate limiting or `authToken` check** (unlike `/api/cockpit/autopilot` which checks `allowRpcByIp`).
     - `isAuthorized` (`48-49`) accepts `?token=` in URL query strings, risking token leakage in proxy/access logs (even though `cockpit.js:29` strips it client-side via `replaceState`).
     - `port = Number(values.port)` (`279`) is not validated for `Integer` / `1..65535`.
7. **Node 22 ESM compatibility with CJS packages:**
   - `sdk-runtime.mjs:1-2` uses `createRequire(import.meta.url)('@meteora-ag/dlmm')` cleanly.
   - `simulator-core.mjs`, `onchain-fetcher.mjs`, `tx-xray.mjs`, `inspect-*.mjs` import `@coral-xyz/anchor` as default import (`import anchor from '@coral-xyz/anchor'`) and `@solana/web3.js` / `@solana/spl-token` / `bs58` via ESM named imports — verified working on `v22.23.5`.
   - `scripts/patch-bigint-buffer.mjs` replaces `bigint-buffer/dist/node.js` CJS native binding loader with V8 `Buffer` BigInt intrinsics, eliminating ABI mismatch crashes & stderr warnings on Node 22.

#### B. Additional Bugs Discovered Beyond `ORIGINAL_REQUEST.md`
8. **Partial `executeLpClose` corrupts `pos.claimedFeeQuote` (`simulator-core.mjs:793-812`):**
   - Line `793` withdraws `100%` of `unclaimedFeeX/Y`, line `797` adds `claimedFeeNowQuote` to `pos.claimedFeeQuote`, and then line `812` executes `pos.claimedFeeQuote *= keep` (`1 - frac`), wiping `(frac * 100)%` of already-realized claimed fees from `pos.pnlQuote`!
9. **`quoteLpDeposit` accepts negative `solAmount` & silently drops `dY`/`dX` on single-sided active-bin ranges (`simulator-core.mjs:392-393, 443, 473-480`):**
   - Line `392` uses `let budgetY = Number(solAmount) || 0` without `Math.max(0, ...)` (so negative `solAmount = -1` with positive `tokenAmount` passes line `393`!).
   - Lines `473-480`: if a range is `[activeId, activeId + N]` (`strictBidIdx.length === 0`), excess `dY` removed from `activeId` is silently dropped instead of returned/unallocated.
10. **`quoteSpotSwap` `execPrice` / `priceImpactBps` division-by-zero if `spotPrice <= 0` (`simulator-core.mjs:367-372`):**
    - If `market.activePrice` is `0` or non-finite, `priceImpactBps` and `totalExecutionCostBps` evaluate to `Infinity`/`NaN`.
11. **`tx-xray.mjs` silently truncates >6 BinArrays & falls back to uniform weights (`tx-xray.mjs:118, 182`):**
    - Line `118`: `[...touched].slice(0, 6)` silently drops extra BinArrays in `SPOT_SWAP` X-ray.
    - Line `182`: if `toWeightDistribution` throws, silently substitutes uniform `weight: 1000` regardless of `shape` (`curve`/`bid_ask`).
12. **`auto-hunter.mjs` `autonomousRebalanceBot` ignores negative `postSwapX - lpQ.deployedX` (`auto-hunter.mjs:543`):**
    - `carryoverFeeX = Math.max(0, postSwapX - lpQ.deployedX)` assumes `lpQ.deployedX <= postSwapX`, ignoring float-rounding over-deployment.
13. **Deployment sync gap for Route 1 (`scripts/deploy-vps-dlmm.sh:30-49`):**
    - `deploy-vps-dlmm.sh` only `rsync`s `research/`, `data/raw/dlmm-idl.json`, `data/vendor/`, `scripts/start-cockpit.sh`, `scripts/patch-bigint-buffer.mjs`. If `rust_core` lives at repo root and builds `.node` at build time, VPS deploy must either include the prebuilt Linux x64 `.node` inside `research/` (e.g. `research/native/dlmm_core.node`) or compile on VPS (only if `cargo` exists on VPS).

---

## 2. Logic Chain

1. From `git ls-tree -r --name-only HEAD` + exact extension/exclusion rules (`1.2`), we reproduced the exact `17,137` total / `15,929` pure-code `HEAD` baseline across 195 files. Comparing against the working tree (`20,194` total / `19,195` pure code) proves the prior unfinished WT edits (`_kernel.c` +1,864 lines, `research/engine/*` +1,355 lines) inflated LOC by `+3,057` and broke `research/test.mjs` (`1.5`).
2. From `rustc 1.100.0`, `node v22.23.5` (`nm -D` showing 145 exported `napi_*` symbols, `node_api.h` showing `napi_register_module_v1`), and `package.json` immutability (`1.3`, `1.4`), a single zero-dependency `std` Rust crate (`rust_core`) compiled as `cdylib` can serve BOTH Python (`ctypes` C-ABI `.so`) and Node 22 (`process.dlopen` raw `extern "C"` N-API `.node`) with zero `crates.io` or `npm` dependencies, while preserving a thin pure-JS fallback for `paper-native-engine.yml` when the binary is absent.
3. From `verify-offline.mjs` + `source-inventory.mjs` + `terminal-assets.mjs` (`1.4`), Route 1 MUST keep all relative `.mjs` `import`/`export ... from` statements single-line, keep the dependency graph acyclic, preserve all 91 `requiredTests` + `research/test.mjs`, preserve all 22 `terminalScriptNames` and `terminal.html` DOM IDs, and not alter `package.json`/`package-lock.json`.
4. From direct inspection of `simulator-core.mjs`, `onchain-fetcher.mjs`, `tx-xray.mjs`, `auto-hunter.mjs`, `cockpit-server.mjs`, and `@meteora-ag/dlmm` (`1.6`), several protocol/math/security bugs exist in `HEAD` and partially remain even in `WT` (notably BinArray `lb_pair`/`index` mismatch, `decayPeriod === 0` & `stepVa` math, Token-2022 `BUY` floor vs `ceil` fee and `mintY` extensions, `settlePositionBins` missing-slot/cross-array/fee-cap truncation, `executeLpClose` `claimedFeeQuote` scaling, and unthrottled `/state`/`/candles` RPC endpoints).

---

## 3. Caveats

- Only `research/live/`, `scripts/`, `start.sh`, `research/integer.mjs`, `.github/workflows/paper-native-engine.yml`, and repo-wide LOC were deeply audited in this role; `a100_research/*.py`, `legacy_v0/*.py`, and `research/engine/*.mjs` internals are covered by peer survey explorers (`explorer_survey_py_1`, `explorer_survey_js_1`).
- No test compilation of a prototype `.node` `cdylib` was performed because this explorer is strictly read-only and leaves no source/build files in the workspace.
- `verify-offline.mjs` wrote one gitignored baseline report at `data/acceptance/offline-1796976604023.json`.
- `research/live/terminal-server.mjs` and `terminal-router.mjs` were checked for structural contracts; full line-by-line security audit focused on `cockpit-server.mjs` and `cockpit/` as scoped.

---

## 4. Conclusion

1. **Exact Baseline:** `HEAD` has **195** non-test production files totaling **17,137** lines (**15,929** pure code); Route 1 targets **<= 8,412** total (**<= 7,950** pure code), requiring removal/consolidation of >= 8,725 lines from `HEAD` (including discarding WT `a100_research/_kernel.c` and bloated WT JS/C duplication, and restoring clean multi-line formatting).
2. **Rust + Node 22 N-API Architecture:** Zero-dependency `std` Rust (`rustc 1.100.0`) exporting C-ABI + raw `extern "C"` N-API (`node_api_module_get_api_version_v1` / `napi_register_module_v1`) loaded via `process.dlopen` is 100% viable on Node `v22.23.5` Linux x64 with zero `crates.io` or `package.json` dependencies. Keep a small pure-JS fallback so `paper-native-engine.yml` (no `node_modules`, no Rust build step) and `verify-offline.mjs` stay 100% green, and ensure `scripts/deploy-vps-dlmm.sh` ships/loads the `.node` artifact cleanly.
3. **Bug Remediation Targets:** Fix all 13 identified Cockpit/DLMM/security bugs (items 1–13 in Section 1.6) alongside Rust core unification, and add regression tests in `cockpit.test.mjs` covering BinArray `lb_pair`/`index`/size/`executable` rejection, `decayPeriod === 0` and `stepVa` decay, Token-2022 `ceil` transfer fee on `BUY` and `mintY` safety checks, `settlePositionBins` missing-slot/cross-BinArray/dust conservation, `executeLpClose` partial-close `claimedFeeQuote`, and `/assets/..` + `/state` rate-limit hardening.

---

## 5. Verification Method

- **Reproduce LOC baseline (`HEAD` vs WT):** Run the `git ls-tree -r --name-only HEAD` Python counter against `.mjs/.js/.py/.sh/.c/.rs/.css/.html` excluding `data/`, `node_modules/`, `tests/`, `.venv/`, `.agents/`, `*.test.mjs`, `research/test.mjs` (must yield `17,137` total / `15,929` pure code on `HEAD`).
- **Verify N-API host symbols & headers:**
  - `nm -D "$(readlink -f $(which node))" | grep -c ' napi_'` (returns `145`)
  - Inspect `/opt/nvm/current/include/node/node_api.h:56-79`
- **Verify test & script contracts:**
  - `node research/live/verify-offline.mjs` (all 91 `requiredTests`, 96 `.test.mjs`, `research/test.mjs`, single-line import regex, 22 `terminalScriptNames`, DOM IDs)
  - `node --test research/live/cockpit/cockpit.test.mjs`
  - `bash -n start.sh scripts/*.sh`
- **Invalidation condition:** Any change to `research/live/package.json`, `package-lock.json`, `verify-offline.mjs` required suite count, or `HEAD` commit invalidates the corresponding baseline counts.
