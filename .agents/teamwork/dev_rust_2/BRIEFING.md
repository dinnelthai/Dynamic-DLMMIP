# BRIEFING — 2026-12-11T08:52:12Z

## Mission
Slim `rust_core/src/*.rs` from 6,358 lines to `<= 2,100` clean multi-line lines and optimize all 7 Rust kernels to meet `>= 100x` speedup targets with `< 1e-9` numerical equivalence.

## 🔒 My Identity
- Archetype: teamwork_preview_worker (`dev_rust_2`)
- Roles: implementer, qa, specialist
- Working directory: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_rust_2`
- Original parent: `3a7bdffd06c335f98c3af97a62684fb2`
- Milestone: M1b

## 🔒 Key Constraints
- Exclusive write ownership: `rust_core/**` and `research/native/dlmm_core.node` ONLY.
- Strictly DO NOT edit `a100_research/`, `legacy_v0/`, `research/engine/`, `research/live/`, `scripts/`, `start.sh`, `package.json`, or `package-lock.json`.
- Zero `[dependencies]` in `rust_core/Cargo.toml` (`std` only); `#![forbid(unsafe_code)]` on `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`.
- Preserve 100% identical C-ABI symbols/structs and N-API exports/buffer layouts (and fix `decide_batch_native` output buffer bounds check).
- Clean multi-line formatting (`rustfmt`-readable); ZERO one-liner/semicolon packing.
- Capture golden reference outputs BEFORE modifying any Rust file and verify `< 1e-9` numerical parity after refactoring.

## Current Parent
- Conversation ID: `3a7bdffd06c335f98c3af97a62684fb2`
- Updated: 2026-12-11T08:52:12Z

## Task Summary
- **What to build**: Refactored & optimized `rust_core/src/{lib,math,engine,replay,cockpit,ffi}.rs` + `rust_core/tests/core_tests.rs` + rebuilt `libdlmm_core.so` & `research/native/dlmm_core.node`.
- **Success criteria**: `wc -l rust_core/src/*.rs <= 2100`, 0 warnings, `cargo test` passes, `< 1e-9` parity vs pre-refactor, all 7 kernel benchmarks pass targets (`warmup>=150ms, sample>=300ms`).
- **Interface contracts**: `PROJECT.md` § Interface Contracts & `.agents/teamwork/dev_rust_1/handoff.md`.
- **Code layout**: `rust_core/src/*.rs` (`lib.rs`, `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`, `ffi.rs`) + `rust_core/tests/core_tests.rs`.

## Key Decisions Made
- Capture golden reference outputs first before touching any source files.

## Change Tracker
- **Files modified**: None yet
- **Build status**: Not yet run
- **Pending issues**: Capture golden baseline, then refactor module by module.

## Quality Status
- **Build/test result**: Pending baseline check
- **Lint status**: Pending
- **Tests added/modified**: Pending moving unit tests to `rust_core/tests/core_tests.rs` + adding numerical/edge-case tests.

## Artifact Index
- `.agents/teamwork/dev_rust_2/DISPATCH.md` — Dispatch record
- `.agents/teamwork/dev_rust_2/progress.md` — Liveness heartbeat
- `.agents/teamwork/dev_rust_2/handoff.md` — Final 5-component handoff report (to be written)
