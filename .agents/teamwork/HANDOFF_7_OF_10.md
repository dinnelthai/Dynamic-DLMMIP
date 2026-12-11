# Route 1 Handoff Checkpoint (`进度：7/10`, Branch: `wip/route1-checkpoint`)

**Generated**: `2026-12-11T15:45Z` (clean green checkpoint ready for window handoff)  
**Base Commit**: `main` -> Branched to `wip/route1-checkpoint` (do **not** modify `main` until final 10/10 gate).

---

## 1. Completed & Verified at `7/10`
### Architecture (Route 1 Unified Zero-Dependency Rust Core)
- **`rust_core/`**: Built zero-dependency Rust `cdylib` (`#![forbid(unsafe_code)]` across `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`; minimal `ffi.rs`), eliminating `a100_research/_kernel.c` (deleted).
- **Dual Bindings**:
  - `rust_core/target/release/libdlmm_core.so` & atomic copy `research/native/dlmm_core.node` (tracked on this WIP branch so fresh checkouts work immediately).
  - `a100_research/_c_kernel.py` loads `DLMM_NATIVE_LIB` / `rust_core/target/release/libdlmm_core.so` / `research/native/dlmm_core.node` with full pure-Python fallback (`DLMM_DISABLE_NATIVE=1`).
  - `research/engine/*` & `research/live/cockpit/*` load `dlmm_core.node` via `process.dlopen` + `process.getBuiltinModule` with full pure-JS fallback (`DLMM_DISABLE_NATIVE=1`) and zero `node_modules` dependency in `research/engine/*`.
- **Module Consolidations & Fixes Already Landed**:
  - `start.sh` + `scripts/*` slimmed to **`239`** lines (`<= 240`), `terminal.html` + `terminal.css` slimmed to **`146`** lines (`<= 150`, `305` DOM IDs / `22` scripts preserved), `terminal-assets/*` slimmed to **`278`** pure lines (`<= 280`).
  - 98 non-cockpit `research/live/*.mjs` files consolidated cleanly behind `live-{contract,research,paper,services,inspect}.mjs` + `cli.mjs` and single-line relative shims.
  - Bug fixes & regression tests landed for `PY-1..PY-5`, `JS-1..JS-11`, `CK-1..CK-8`, `LIVE-1..LIVE-7`, plus `replay.rs` `u64` (`[0.0f64; 64]`) mask fix and `live-paper.mjs`/`simulator-core.mjs` post-interruption fixes.

### Verification Status (`7/10` Gate — Executed Directly Before Commit)
- `git diff --exit-code -- research/live/package.json research/live/package-lock.json`: **PASS** (0 diff)
- `cargo test --manifest-path rust_core/Cargo.toml`: **8/8 PASS** (0 thread panics, release build 0 compiler warnings)
- `node research/live/verify-offline.mjs`: **`OFFLINE_CHECKS_PASSED` (`modules: 227, testFiles: 96, passed: 362, failed: 0, blocked: 0`)**
- `node --test research/live/cockpit/cockpit.test.mjs`: **32/32 PASS** (native AND `DLMM_DISABLE_NATIVE=1`)
- `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`: **PASS**
- `.venv/bin/python -m unittest discover -s legacy_v0/tests`: **5/5 OK**
- `.venv/bin/python -m unittest discover -s a100_research/tests`: **29/29 OK** (native, zero Rust panics) + fallback verified
- `bash -n start.sh scripts/*.sh`: **PASS**

---

## 2. Current Non-Test Production LOC Snapshot
Measured excluding `data/`, `node_modules/`, `rust_core/target/`, `.agents/`, `*.test.*`, `tests/`, `research/test.mjs`:
- `HEAD` baseline: **`17,137`** total (`15,929` pure code) -> Goal **`<= 8,412`** total (**`<= 7,950`** pure code)
- Current `7/10` snapshot: **`27,905`** total (**`27,531`** pure code):
  - `rust_core`: `5,542`
  - `research_core`: `2,582`
  - `a100_legacy` (`a100_research` + `legacy_v0`): `5,562`
  - `cockpit`: `4,708`
  - `scripts` + `start.sh`: `239`
  - `live_terminal` (`research/live/` non-cockpit + `terminal-assets`): `9,272`

---

## 3. Remaining Work in New Conversation Window (`8/10 -> 10/10`)
**Important Architectural Choice for `8/10` LOC Compaction (`27,905 -> <= 8,412` lines)**:
Because pure-JS/pure-Python fallback implementations currently coexist side-by-side with `rust_core` AND prior vertical multi-line unpacking expanded single-line expressions 2x–3x, cutting down to `<= 8,412` lines (`<= 7,950` pure code) without ugly `;`-packing requires:
1. Genuinely deduplicating shared abstractions across `rust_core`, `a100_research`, `research/engine`, `cockpit`, and `live-*` (factoring duplicate builders/validators, compact readable multi-line formatting without unnecessary line splits).
2. Confirming with the user if any non-critical standalone legacy/CLI subsystems or full-parity pure fallbacks can be retired or streamlined behind `rust_core`, OR prioritizing maximum clean structural consolidation while maintaining all required test contracts (`verify-offline.mjs`, `cockpit.test.mjs`, `a100_research/tests`, `legacy_v0/tests`).

**Exact Remaining Checklist (`8/10 -> 10/10`)**:
1. **`8/10` (Performance + LOC Compaction)**:
   - Push `rust_core` (`rust_replay_segment <= 1.10 ms`, `decideBatch <= 0.12 ms`) and route general `Engine.decide` (not just `paperTargetMode: true`, since stripping `evaluateBatchFast` slowed `Engine.demo` `short` back to ~173 ms/op) through `dlmm_core.node`.
   - Compact `rust_core` (`<= 2,050`), `a100_research + legacy_v0` (`<= 1,800`), `research_core`, `cockpit`, `live_terminal` cleanly so repo non-test prod LOC hits **`<= 8,412` (`<= 7,950` pure)** (or confirm scope with user if fallback retention requires test updates).
   - Run **all 8 warmed fair benchmarks** (`warmup >= 150ms`, `sample >= 300ms`) verifying **all 8 >= 100x** vs `HEAD` baselines (`27.4709ms`, `115.1232ms`, `3.0601ms`, `8.9435ms`, `17.3259ms`, `123.028ms`, `626.28ms`, `242.861ms`).
   - Run hidden `research/live/node_modules` test over the 32 `paper-native-engine.yml` test files (`trap` restore).
2. **`9/10` (Business-Logic Review Loop — Mandatory User Division Rule)**:
   - Dispatch **strictly ONE fresh read-only Gemini 4 Carbon (`pro`) `reviewer`** in an isolated context over `git diff main...HEAD` from a **real Meteora DLMM market-making business perspective** (do NOT accommodate dirty legacy data; output P0/P1/P2 with `file:line` and concrete fix recommendations).
   - Any P0/P1 goes back to **Neon `dev`** (max 4 concurrent `dev`) to fix and re-test, then re-reviewed until **0 P0/P1** and 100% tests pass.
3. **`10/10` (Final Delivery)**:
   - Merge/cherry-pick final clean state as requested and report concise verified results in Chinese.
