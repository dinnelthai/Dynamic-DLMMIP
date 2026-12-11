## 2026-12-11T14:18:05Z
Sender: b946185e2e0abbf55475a071959a1058 (`teamwork_preview_orchestrator_4`)

You are `dev_cockpit_3` (`teamwork_preview_worker`), a senior Cockpit performance & refactoring engineer (`Model: flash`) executing the clean LOC & `quoteLpDeposit` latency closure pass on `research/live/cockpit/**` based on `explorer_phase_a_loc_1`'s audit.

Objectives:
1. Fix `quoteLpDeposit` & `quoteSpotSwap` Wrapper Latency (`<= 0.025 ms/op` on BOTH mutable and `Object.freeze(mkt)` markets):
   - Replace `_nativeBinsCache` (`!Object.isFrozen(m)` check in `simulator-core.mjs`) with a `WeakMap` so frozen market objects get O(1) cache hits (`0.151ms -> <= 0.025ms`).
   - Emit `finalizeMarketState` bins in sorted `binId` order (or sort inside `ensureMarketBinsF64` once on cache miss) so Rust skips `sort_unstable_by_key` on every call (`-21%` Rust latency).
   - Eliminate per-call array allocations & wrapper class overhead in `simulator-core.mjs` (`fillSwapParams` scalar writes + cached `txMax`, avoid `LP_BINS.slice` + `new LpBinRow` + `[SYM_LP]` Symbol sub-objects; construct lightweight plain bin objects directly from `LP_BINS` while preserving every property/API expected by callers and tests!).
2. Execute All Clean Multi-Line Refactorings (`5,125 -> <= 3,285–3,565` L, push lower if cleanly possible!):
   - Follow `explorer_phase_a_loc_1/handoff.md` §4.1 across all 9 non-test files (`auto-hunter.mjs`, `simulator-core.mjs`, `cockpit-server.mjs`, `onchain-fetcher.mjs`, `tx-xray.mjs`, `autopilot-logger.mjs`, `public/{cockpit.js,index.html,cockpit.css}`).
   - Delete verified dead code (`quoteLpWithdraw`, `estimateNetworkFeeSol`, unused `BPS_SCALE`/`POSITION_RENT_SOL`/`DEFAULT_*` constants, `fetchMultiMarkets`, `getStats`, and the 9 unused DOM IDs in `public/index.html` — verify 0 callers/tests break!). Keep `decodeBinArraysBatch` exported for tests/benchmarks.
   - Keep `0` lines `> 120` chars, `0` `;`-packed multi-statement lines, single-line relative `.mjs` imports, clean readable code with meaningful comments, and NEVER delete/weaken/skip any of the 32 tests in `cockpit.test.mjs`.
3. Mandatory Post-Final-Edit Verification:
   - `node --test research/live/cockpit/cockpit.test.mjs` (`32/32` pass)
   - `DLMM_DISABLE_NATIVE=1 node --test research/live/cockpit/cockpit.test.mjs` (`32/32` pass)
   - `node --test research/live/source-inventory.test.mjs`
   - Warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`): `quoteSpotSwap (BUY 5 SOL) <= 0.030 ms/op`, `quoteLpDeposit (30 bins, autoBalance) <= 0.089 ms/op` (test BOTH mutable AND `Object.freeze(mkt)`!), `decodeBinArraysBatch x 60 <= 0.17 ms/op`.
   - Exact per-file LOC, bytes, `>120` cols, `;`-packing audit.
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_cockpit_3/handoff.md` and `send_message` summary to `b946185e2e0abbf55475a071959a1058`.
