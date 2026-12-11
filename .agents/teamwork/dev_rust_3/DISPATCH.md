# DISPATCH.md — dev_rust_3

## 2026-12-11T10:58:16Z
Role: `dev_rust_3` (Milestone M1b Completion Worker)
Parent conversation ID: `5848c47b0d1cc0fccb76eba9fbe385f9`
State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_3`

Exclusive Write Ownership:
- ONLY modify/write under `rust_core/**` and `research/native/dlmm_core.node` (plus metadata files in `.agents/teamwork/dev_rust_3/`).
- Strictly DO NOT modify `a100_research/`, `legacy_v0/`, `research/engine/`, `research/*.mjs`, `research/live/`, `scripts/`, `start.sh`, `package.json`, or `package-lock.json`.

Requirements:
1. Capture Golden Reference First (before modifying any `.rs` file) on non-trivial workloads (`eval_t0_batch`, `decideBatch`, `replay_segment`, `screen_configs`, `oracle_windows`, `decodeBinArraysBatch`, `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `marketExitDepthSol`) and verify `< 1e-9` numerical equivalence after refactors/optimizations.
2. Slim & Unpack `rust_core/src/*.rs` to `<= 2,050` clean multi-line lines (aim 1,750 - 2,000), zero `;` statement packing, `<= 120` chars/line, meaningful comments. Eliminate duplication (`rust_eval_t0_batch` via `eval_candidates_core`, unify `replay.rs` helpers). Keep `[dependencies]` empty, `#![forbid(unsafe_code)]` on `math.rs`/`engine.rs`/`replay.rs`/`cockpit.rs`, 100% identical C-ABI symbols/structs and N-API exports/buffer layouts (including `decide_batch_native` output buffer bounds validation).
3. Hit all 7 Rust performance targets (`warmup >= 150ms, sample >= 300ms`):
   - `decideBatch(pool=41, delay=10, flow=150)`: `<= 0.12 ms/op`
   - `rust_replay_segment(T=50, delay=10)`: `<= 1.10 ms/op` (strictly `<= 1.23 ms/op`)
   - `decodeBinArraysBatch(60)`: `<= 0.14 ms/op`
   - `quoteSpotSwap(BUY 5)`: `<= 0.015 ms/op`
   - `quoteLpDeposit(30 bins, autoBalance)`: `<= 0.025 ms/op` (ideally `<= 0.015 ms/op`)
   - `rust_screen_configs(B=256, T=66)`: `<= 5.0 ms/op`
   - `rust_oracle_windows(T=170)`: `<= 1.8 ms/op`
4. Build, test (`rust_core/tests/core_tests.rs`), copy `libdlmm_core.so` -> `research/native/dlmm_core.node` (`cmp -s`), verify Node v22 `process.dlopen` and Python `ctypes.CDLL`, run 7-kernel benchmark & `< 1e-9` golden parity check, write `BRIEFING.md`, `progress.md`, `handoff.md`, and send completion report.
