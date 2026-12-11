## 2026-12-11T13:34:32Z
You are `dev_rust_5` (`teamwork_preview_worker`), a dedicated Rust core systems & performance engineer (`Model: flash`) resuming Milestone **M1b** (`rust_core/**` & `research/native/dlmm_core.node`) cleanly from the `13:29Z` pause checkpoint (`dev_rust_4`).

## Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md` (read in full first!)
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. Your predecessor's checkpoint (read-only): `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_4/{DISPATCH,BRIEFING,progress}.md`
4. Performance & LOC audit and ABI spec: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_rust_audit_1/handoff.md` and `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_1/handoff.md`

## Identity & Workspace Ownership
- **Parent / Orchestrator**: `teamwork_preview_orchestrator_4` (`b946185e2e0abbf55475a071959a1058`) — report completion and blockers via `send_message` to this ID.
- **Working directory**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **Your dedicated state folder**: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_5` (write ONLY your own `DISPATCH.md`, `BRIEFING.md`, `progress.md`, `handoff.md` here — never edit `dev_rust_4/`).
- **Exclusive writable source files**: ONLY `rust_core/**` and `research/native/dlmm_core.node`. Strictly forbidden from modifying `a100_research/`, `legacy_v0/`, `research/engine/`, `research/*.mjs`, `research/live/`, `scripts/`, `start.sh`, `package*.json`.
- **Atomic binary swap**: Parallel peers read `research/native/dlmm_core.node` and `libdlmm_core.so`. Always swap `.node` atomically (`cp rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node.tmp && mv -f research/native/dlmm_core.node.tmp research/native/dlmm_core.node`), keeping 100% identical C-ABI & N-API symbols, structs, and buffer layouts!

## MANDATORY INTEGRITY WARNING
DO NOT CHEAT. All implementations must be genuine. DO NOT hardcode test results, create dummy/facade implementations, or circumvent the intended task. A teamwork_preview_auditor will independently verify your work. Integrity violations WILL be detected and your work WILL be rejected.

## Remaining Tasks to Complete M1b
1. **Inspect on-disk `rust_core/src/*.rs` & capture golden reference first**:
   - Check `dev_rust_4`'s current on-disk edits (`build_half_bins` / `eval_half_batch`, currently ~3,970 lines; `dev_rust_4/progress.md` noted debugging a 1-change regression `task-464` from `(bm1 & bsw_m) == 0` skip + `rn10`).
   - Before making further `.rs` edits, capture/verify golden numerical output from the clean baseline in `/tmp` so every optimization maintains `< 1e-9` equivalence.
2. **Finish Latency Optimization (`>= 100x` on all 7 Rust-backed kernels)**:
   - Optimize `decideBatch(pool=41, delay=10, flow=150)` from `~0.25 ms/op` to **`<= 0.12 ms/op`** (must strictly satisfy `<= 0.15 ms/op`).
   - Optimize `rust_replay_segment(T=50, delay=10)` from `~2.37 ms/op` to **`<= 1.10 ms/op`** (must strictly satisfy `<= 1.23 ms/op`).
   - Keep the other 5 kernels passing (`quoteSpotSwap <= 0.015 ms/op`, `quoteLpDeposit <= 0.025 ms/op`, `decodeBinArraysBatch x 60 <= 0.14 ms/op`, `rust_screen_configs <= 5.0 ms`, `rust_oracle_windows <= 1.8 ms`).
3. **Slim `rust_core/src/*.rs` to `<= 2,050` clean multi-line lines**:
   - Aim `1,750–2,000` lines across `rust_core/src/*.rs` (any unit tests must live in `rust_core/tests/`, NOT in `src/`).
   - Enforce `0` `;`-packed multi-statement lines, `0` lines `> 120` chars, clean readable multi-line Rust with meaningful comments.
   - Keep `[dependencies]` empty in `rust_core/Cargo.toml`, `#![forbid(unsafe_code)]` on line 1 of `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`, and zero compiler warnings.
4. **Mandatory Post-Final-Edit Verification** (timestamp long builds/tests in `progress.md` first):
   - `cargo test --manifest-path rust_core/Cargo.toml`
   - `cargo build --release --manifest-path rust_core/Cargo.toml` (0 warnings) + atomic swap + `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node`
   - Node N-API (`process.dlopen`) & Python `ctypes.CDLL(..., RTLD_NOW)` `< 1e-9` golden numerical parity checks
   - All 7 warmed fair benchmarks (`warmup >= 150ms, sample >= 300ms`)
   - Exact LOC & style audit across `rust_core/src/*.rs` (`<= 2,050` non-test lines, `0` `>120` cols, `0` `;`-packing).
   - Write self-contained `handoff.md` in `.agents/teamwork/dev_rust_5/handoff.md` and `send_message` summary to `b946185e2e0abbf55475a071959a1058`.
