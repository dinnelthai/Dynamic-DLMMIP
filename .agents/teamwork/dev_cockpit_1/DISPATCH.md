## 2026-12-11T13:07:30Z
Sender: b749271f476e46478aeab60c9696c022
Milestone: M4a (`research/live/cockpit/**`)

Core Objectives:
1. Wire `research/native/dlmm_core.node` via `process.dlopen` + clean pure-JS fallback (`>= 100x` speedup: `quoteSpotSwap <= 0.030 ms/op`, `quoteLpDeposit <= 0.089 ms/op`, `decodeBinArraysBatch x 60 <= 0.17 ms/op`).
2. Fix ALL 13 Cockpit / Meteora DLMM / Token-2022 / Security Bugs (`CK-1..CK-9`) in both modes + add regression tests to `cockpit.test.mjs` (never deleting/weakening/skipping existing 31 tests).
3. Slim all 9 non-test files in `research/live/cockpit/` to `<= 1,200` total lines (`<= 1,000` pure `.mjs/.js` lines) in clean multi-line code (`0` `;`-packed lines, `0` lines `> 120` chars, single-line relative imports).
4. Mandatory verification checklist: `cockpit.test.mjs` (native & `DLMM_DISABLE_NATIVE=1`), `source-inventory.test.mjs`, warmed fair benchmarks, LOC/style audit, `git diff` clean on `package*.json`.
