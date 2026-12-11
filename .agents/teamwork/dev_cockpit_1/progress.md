# Progress — dev_cockpit_1 (M4a)

Last visited: 2026-12-11T13:21:00Z

- [x] Read ORIGINAL_REQUEST.md, PROJECT.md, explorer_survey_cockpit_1/handoff.md, dev_rust_1/handoff.md
- [x] Inspect `rust_core/src/{cockpit,ffi,math}.rs` & `research/live/cockpit/**` & `cockpit.test.mjs`
- [x] Run baseline tests (`cockpit.test.mjs` 31/31 PASS, `source-inventory.test.mjs` 3/3 PASS)
- [x] Wire `research/native/dlmm_core.node` + `CK-1..CK-8` fixes across all 6 `.mjs` backend modules (`quoteSpotSwap=0.0097ms`, `quoteLpDeposit=0.0248ms`, `decodeBinArraysBatch=0.129ms`)
- [ ] Slim `public/{cockpit.js,index.html,cockpit.css}` & enforce `<= 1,200` LOC + `<= 120` chars/line + 0 `;`-packing across all 9 files
- [ ] Add `CK-1..CK-8` regression tests to `cockpit.test.mjs`
- [ ] Run full verification (both modes, benchmarks, LOC/style audit) & write `handoff.md`
