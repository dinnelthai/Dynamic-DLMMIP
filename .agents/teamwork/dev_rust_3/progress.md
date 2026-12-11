# Progress — dev_rust_3

Last visited: 2026-12-11T11:21:00Z

- [2026-12-11T11:00:39Z] Captured golden numerical reference (`$SCRATCH/golden_node.json`, `$SCRATCH/golden_py.json`) and baseline benchmarks.
- [2026-12-11T11:18:39Z] Refactored `math.rs`, `cockpit.rs`, `engine.rs`, `ffi.rs`, `replay.rs`; eliminated `eval_t0_batch_core` + `eval_scenarios_batch_core` by routing `rust_eval_t0_batch` through unified `eval_candidates_core`.
  - Verified `cargo test` (7/7 pass) and `< 1e-9` parity on BOTH Node N-API and Python C-ABI golden suites.
  - Current timings: `quoteSpotSwap=0.0065ms` (PASS), `quoteLpDeposit=0.0146ms` (PASS), `decodeBinArraysBatch=0.1101ms` (PASS), `rust_oracle_windows=0.8585ms` (PASS), `decideBatch=0.2107ms` (need <=0.12ms), `rust_replay_segment=8.22ms` (need <=1.10ms), `rust_screen_configs=4.82ms`.
- [2026-12-11T11:21:00Z] Now optimizing `eval_candidates_core` / `replay_segment_core` (`<=1.10ms` and `<=0.12ms`) and slimming `rust_core/src/*.rs` to `<=2,050` clean multi-line lines.
