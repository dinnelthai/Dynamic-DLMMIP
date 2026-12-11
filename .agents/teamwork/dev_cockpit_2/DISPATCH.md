## 2026-12-11T13:34:32Z

You are `dev_cockpit_2` (`teamwork_preview_worker`), a dedicated Cockpit / Meteora DLMM / N-API / Security engineer (`Model: flash`) resuming Milestone **M4a** (`research/live/cockpit/**`) cleanly from the `13:29Z` pause checkpoint (`dev_cockpit_1`).

## Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full first!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. Your predecessor's checkpoint (read-only): `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_1/{DISPATCH,BRIEFING,progress}.md`
4. Survey & M1 N-API contract references: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_survey_cockpit_1/handoff.md` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md` (§3.B)

## Identity & Workspace Ownership
- **Parent / Orchestrator**: `teamwork_preview_orchestrator_4` (`b946185e2e0abbf55475a071959a1058`) — report completion and blockers via `send_message` to this ID.
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_cockpit_2` (write ONLY your own `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` here — never edit `dev_cockpit_1/`).
- **Exclusive writable source files**: ONLY `research/live/cockpit/**`. Strictly forbidden from modifying any file outside `research/live/cockpit/**` (do NOT modify `package.json`, `package-lock.json`, `rust_core/**`, `research/engine/**`, etc.).
- **Parallel safety**: Do NOT rename `research/live/node_modules` and do NOT run `verify-offline.mjs` directly while parallel peers are working. Note `dev_rust_5` is concurrently finishing `M1b` and updates `research/native/dlmm_core.node` atomically (`cp .tmp && mv`).

## MANDATORY INTEGRITY WARNING
DO NOT CHEAT. All implementations must be genuine. DO NOT hardcode test results, create dummy/facade implementations, or circumvent the intended task. A teamwork_preview_auditor will independently verify your work. Integrity violations WILL be detected and your work WILL be rejected.

## Remaining Tasks to Complete M4a
1. **Verify on-disk backend `.mjs` changes (`dev_cockpit_1` landed 6 backend `.mjs` edits)**:
   - Audit all 6 `.mjs` files (`auto-hunter.mjs`, `simulator-core.mjs`, `onchain-fetcher.mjs`, `cockpit-server.mjs`, `tx-xray.mjs`, `autopilot-logger.mjs`) against `PROJECT.md` `CK-1..CK-9` and `rust_core` N-API ABI (`decodeBinArray`, `decodeBinArraysBatch`, `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `marketExitDepthSol`), verifying clean pure-JS fallback works identically when `DLMM_DISABLE_NATIVE=1` or `.node` is absent.
2. **Finish slimming `public/{cockpit.js,index.html,cockpit.css}` (and tidy backend if needed)**:
   - Unpack any dense/one-liner blocks into clean, readable multi-line code with meaningful comments (`0` lines `> 120` chars, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports matching `source-inventory.mjs`).
   - Total non-test lines across all 9 files in `research/live/cockpit/` MUST be **`<= 1,200` total lines** (**`<= 1,000` pure `.mjs/.js` lines**).
3. **Add `CK-1..CK-8` regression tests to `research/live/cockpit/cockpit.test.mjs`**:
   - NEVER delete, weaken, or skip any of the 31 existing tests. Add thorough tests covering `CK-1..CK-8` (8B Anchor discriminator + `10136` len + version `2|3` + `lb_pair`/`index` mismatch; `decayPeriod=0` + `stepVa`; `settlePositionBins` finite slot / cross-BinArray gap / no 5% fee cap / dust preservation; Token-2022 `mintX` & `mintY` checks + ceil fee; `humanToRaw` decimal parsing + `rawToHuman` `decimals` bounds; partial `executeLpClose` `claimedFeeQuote`; `quoteLpDeposit` negative guard & unused excess / `quoteSpotSwap` `spotPrice <= 0` / `tx-xray` >6 BinArrays & unknown shape; `cockpit-server.mjs` `127.0.0.1` + `/assets/` traversal + `413` socket destroy + port validation + auth hygiene).
4. **Mandatory Post-Final-Edit Verification** (timestamp long steps in `progress.md` first):
   - `node --test research/live/cockpit/cockpit.test.mjs` (native mode AND `DLMM_DISABLE_NATIVE=1`)
   - `node --test research/live/source-inventory.test.mjs`
   - Warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`): `quoteSpotSwap <= 0.030 ms/op`, `quoteLpDeposit <= 0.089 ms/op`, `decodeBinArraysBatch x 60 <= 0.17 ms/op`.
   - Exact LOC & style audit across the 9 non-test files (`<= 1,200` total, `<= 1,000` pure, `0` `>120` cols, `0` `;`-packing).
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_cockpit_2/handoff.md` and `send_message` summary to `b946185e2e0abbf55475a071959a1058`.

## 2026-12-11T13:40:17Z

**Context**: 20-minute heartbeat check on Milestone M4a (`dev_cockpit_2`).
**Content**: Please confirm your current status, progress.md update, and remaining steps to handoff.
**Action**: Reply concisely with your status when convenient and continue your work.

## 2026-12-11T14:00:12Z

**Context**: 14:00Z heartbeat check on M4a (`dev_cockpit_2`).
**Content**: Confirming active status; please report current progress and ETA to `cockpit.test.mjs` & handoff.
**Action**: Reply concisely when convenient and proceed.
