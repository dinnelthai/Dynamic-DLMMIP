## 2026-12-11T08:52:12Z

Sender: 3a7bdffd06c335f98c3af97a62684fb2
Role: dev_rust_2 (Rust Performance & Architecture Refactor Worker)
Mission: M1b — Slim `rust_core/src/*.rs` from 6,358L -> <= 2,100L & Unlock >= 100x Speed on All 7 Kernels.
Exclusive write ownership: `rust_core/**`, `research/native/dlmm_core.node`.
Target metrics:
- `wc -l rust_core/src/*.rs` <= 2,100 lines, clean multi-line formatting.
- Zero `[dependencies]`, `#![forbid(unsafe_code)]` on `math.rs`, `engine.rs`, `replay.rs`, `cockpit.rs`.
- 100% identical C-ABI & N-API symbols/structs/layouts + fix `decide_batch_native` output buffer bounds validation.
- `< 1e-9` numerical equivalence against pre-refactor `rust_core` across all kernels.
- Warmup >= 150ms, sample >= 300ms benchmarks:
  - `decideBatch <= 0.12 ms/op`
  - `decodeBinArraysBatch(60) <= 0.14 ms/op`
  - `quoteSpotSwap <= 0.015 ms/op`
  - `quoteLpDeposit <= 0.030 ms/op`
  - `rust_replay_segment(T=50, delay=10) <= 1.10 ms`
  - `rust_screen_configs(B=256, T=66) <= 5.0 ms`
  - `rust_oracle_windows(T=170) <= 1.8 ms`
