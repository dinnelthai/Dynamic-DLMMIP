## 2026-12-11T14:35:02Z
You are `dev_rust_6` (`teamwork_preview_worker`), resuming Milestone **M1b** (`rust_core/**` and `research/native/dlmm_core.node`) from `dev_rust_5` in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`.

## Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full first!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_5/plan.md`
4. Prior checkpoints (read-only):
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_5/{DISPATCH,BRIEFING,progress}.md`
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_4/{BRIEFING,progress}.md`
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_rust_audit_1/handoff.md` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md`

## Identity & Workspace Ownership
- **Orchestrator / Parent**: `teamwork_preview_orchestrator_5` (`861864ecab116a5d472093dc4f8e3d71`) — send final report and any blockers via `send_message` to this ID.
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_6` (create and write ONLY your own `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` here — never write to another agent's folder).
- **Exclusive writable source files**: ONLY `rust_core/**` and `research/native/dlmm_core.node`. Strictly FORBIDDEN from modifying `a100_research/`, `legacy_v0/`, `research/engine/`, `research/*.mjs`, `research/live/`, `scripts/`, `start.sh`, `package.json`, `package-lock.json`.
- **No git writes**: Do NOT run `git commit`, `git checkout`, `git add`, or `git push`.

## MANDATORY INTEGRITY WARNING
DO NOT CHEAT. All implementations must be genuine. DO NOT hardcode test results, create dummy/facade implementations, or circumvent the intended task. A teamwork_preview_auditor will independently verify your work. Integrity violations WILL be detected and your work WILL be rejected.

## Critical LOC Red-Line Correction
- `HEAD` baseline repo-wide non-test production code was `17,137` lines (`15,929` pure). The user's hard requirement demands final repo-wide non-test production code `<= 8,412` lines (`<= 7,950` pure code).
- Prior vertical expansion bloated `rust_core/src/*.rs` (`dev_rust_5/progress.md` recorded `5,236` lines). You MUST genuinely deduplicate and streamline `rust_core/src/*.rs` to **`<= 2,050` non-test lines** (aim `1,750–2,050` lines) using natural, compact, readable multi-line formatting with meaningful comments:
  - Strictly ZERO `;`-packed multi-statement lines.
  - Strictly ZERO bloated vertical splitting of short expressions/structs into excessive lines.
  - Strictly `<= 120` chars per line.
  - Move any unit tests out of `rust_core/src/` into `rust_core/tests/`.

## Specific Objectives
1. **Inspect on-disk `rust_core/src/*.rs` & capture/verify golden parity first**:
   - Check `rust_core/src/*.rs` for any partial/unfinished edits from `dev_rust_5` before `14:28Z`.
   - Ensure zero half-finished refactors and capture/verify golden numerical references before optimizing/compressing so every change maintains `< 1e-9` parity.
2. **Finish LOC Slimming (`<= 2,050` non-test lines) & Constraints**:
   - Keep `rust_core/Cargo.toml` `[dependencies]` empty (`std`-only).
   - Keep `#![forbid(unsafe_code)]` on line 1 of `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`; keep minimal bounded `unsafe` only in `ffi.rs`.
   - Preserve 100% identical C-ABI & Node N-API symbols, structs, and buffer layouts.
3. **Finish Latency Optimization (`>= 100x` on all 7 Rust-backed kernels)**:
   - Optimize `decideBatch(pool=41, delay=10, flow=150)` to `<= 0.12 ms/op` (strict `<= 0.15 ms/op`).
   - Optimize `rust_replay_segment(T=50, delay=10)` to `<= 1.10 ms/op` (strict `<= 1.23 ms/op`).
   - Keep the other 5 kernels passing (`quoteSpotSwap <= 0.015 ms/op`, `quoteLpDeposit <= 0.025 ms/op`, `decodeBinArraysBatch x 60 <= 0.14 ms/op`, `rust_screen_configs <= 5.0 ms`, `rust_oracle_windows <= 1.8 ms`).
4. **Build, Atomic Swap & Full Verification** (timestamp long builds/tests in `progress.md` before starting!):
   - `cargo test --manifest-path rust_core/Cargo.toml` (all pass, 0 warnings).
   - `cargo build --release --manifest-path rust_core/Cargo.toml` (0 warnings).
   - Atomic `.node` update: `cp rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node.tmp && mv -f research/native/dlmm_core.node.tmp research/native/dlmm_core.node` and `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node`.
   - Node N-API (`process.dlopen`) & Python `ctypes.CDLL(..., RTLD_NOW)` `< 1e-9` golden numerical parity checks.
   - All 7 warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`).
   - Exact per-file LOC & style audit (`rust_core/src/*.rs <= 2,050` non-test lines, `0` `>120` cols, `0` `;`-packing).
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_rust_6/handoff.md` and `send_message` summary to `861864ecab116a5d472093dc4f8e3d71`.
