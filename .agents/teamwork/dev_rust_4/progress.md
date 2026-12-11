# Progress — dev_rust_4 (Milestone M1b)

Last visited: 2026-12-11T13:21:00Z

## Status
- Unified `build_half_bins` / `eval_half_batch` in `engine.rs` (`rust_core/src/*.rs` reduced `6,055 -> 3,970` lines; `rust_replay_segment=2.37ms`, `decideBatch=0.25ms`, `oracle=1.03..1.25ms`, `screen=2.33..2.53ms`, `decodeBatch=0.107ms`, `quoteSpot=0.006ms`, `quoteLp=0.014ms`).
- Debugging a 1-change regression (`task-464`) from `(bm1 & bsw_m) == 0` skip + `rn10` before executing final clean LOC compression (`<= 2,050` lines, `<= 120` cols, 0 `;` packing) and performance push (`decideBatch <= 0.12ms`, `replay <= 1.10ms`).
- All `.node` swaps remain atomic (`cp ... .tmp && mv ...`) with unchanged C-ABI/N-API contracts.
