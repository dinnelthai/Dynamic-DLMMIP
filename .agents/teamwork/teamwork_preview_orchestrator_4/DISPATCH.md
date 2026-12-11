# DISPATCH — teamwork_preview_orchestrator_4

## 2026-12-11T13:32:25Z
From: `607fb6b3220325a1e0178cef30e79936` (Sentinel)

You are the Project Orchestrator (`teamwork_preview_orchestrator_4`) seamlessly resuming Route 1 execution from the `2026-12-11T13:29Z` pause checkpoint (`进度：6/10`) in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`.

### Identity & Paths
- **Your identity / name**: `teamwork_preview_orchestrator_4`
- **Your parent (Sentinel) conversation ID**: `607fb6b3220325a1e0178cef30e79936`
- **Project working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_4` (write ONLY to your own state folder; read any `.agents/teamwork/` folder)
- **Immutable user request record**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
- **Architecture & specs**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`

### Immediate Parallel Continuation & Closure (`6/10 -> 10/10`)
1. **`M4a` (`dev_cockpit_2`, continuing `dev_cockpit_1`)**: Verify already-landed 6 backend `.mjs` files (`.node` wiring + `CK-1..CK-8` fixes + 3 Cockpit >100x benchmarks), finish slimming `public/` 3 frontend files (Cockpit total `<= 1,200` lines), and pass `cockpit.test.mjs` regression tests.
2. **`M1b` (`dev_rust_5`, continuing `dev_rust_4`)**: Verify current `rust_core/src/*.rs` edits on disk, finish `decideBatch` (`<= 0.12ms`) / `rust_replay_segment` (`<= 1.10ms`) latency optimization and slimming Rust non-test source to `<= 2,050` clean multi-line lines, rebuild `.so` and `research/native/dlmm_core.node`, and pass `cargo test` + Node/Python golden parity checks.
3. **`M2` (`dev_py_2`, continuing `dev_py_1`)**: Verify current `a100_research/*.py` edits on disk, finish wiring `libdlmm_core.so`, delete `a100_research/_kernel.c` if still present, fix `PY-1..PY-5`, slim to `<= 1,150` lines, and pass `a100_research/tests` (including `test_parity.py`) + 3 Python 100x benchmarks.
4. **`M3` (`dev_js_2`, continuing `dev_js_1`)**: Verify current `research/engine/*.mjs` & `research/*.mjs` edits on disk, finish wiring `dlmm_core.node` + `<= 950`-line clean pure-JS fallback, fix `JS-1..JS-11` (including `evaluation.mjs` `regimeCache` pairing), and pass `research/*.test.mjs` + all 32 pure-engine CI tests with `research/live/node_modules` hidden.
5. On first freed `dev` slot: final table-driven deduplication on `live-{contract,research,paper,services,inspect}.mjs` & `legacy_v0/*.py` so repo-wide non-test production LOC is `<= 8,412` total (`<= 7,950` pure code, clean readable multi-line formatting with meaningful comments — zero single-line semicolon packing).
6. **`M5`**: Full acceptance matrix (`package.json` & `package-lock.json` zero diff, `verify-offline.mjs` 91 TAP suites 0 fail 0 skip, 32 pure-engine tests with hidden `node_modules`, `cockpit.test.mjs`, `py_compile`, `a100_research/tests` + `test_parity.py`, `legacy_v0/tests`, `bash -n start.sh scripts/*.sh`, all 8 warmed fair benchmarks `>= 100x`).
7. **Verification & Carbon Review Gate**: Challenger (`flash`) + Forensic Auditor (`flash`, must be `CLEAN`) + strictly ONE fresh independent, strictly read-only Gemini 4 Carbon `reviewer` (`Model: "pro"`). Any P0/P1 bounces back to Neon `dev` and re-reviews with fresh Carbon `reviewer` until 0 P0/P1 and all tests pass.
8. **Node Sync**: Immediately `send_message` to Sentinel (`607fb6b3220325a1e0178cef30e79936`) with concise 2-3 sentence summary starting with `进度：X/10` on every key node (`dev` submits, `reviewer` rejects, `reviewer` approves, final victory claim).
