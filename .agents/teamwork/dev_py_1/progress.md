# Progress — `dev_py_1` (M2)

Last visited: 2026-12-11T13:22:00Z

## Completed Investigation
- Read `ORIGINAL_REQUEST.md`, `PROJECT.md`, `explorer_survey_py_1/handoff.md`, `dev_rust_1/handoff.md`, `rust_core/src/{ffi,engine,replay,math}.rs`.
- Read all 12 `a100_research/*.py` files and existing `a100_research/tests/*.py` (23 tests).
- Verified `rust_core/target/release/libdlmm_core.so` loads via `ctypes.CDLL(..., RTLD_NOW)` with `rust_abi_version() == 1`.
- Identified exact C-ABI layouts including `EngineCfg::from_c_slice` (37 floats) and `sc_step1` slot mapping in `rust_core/src/engine.rs:1527`.

## Active Step
- Delete `a100_research/_kernel.c`
- Implement M2 changes across `a100_research/*.py` in clean dependency order:
  1. `schemas.py`, `ledger.py`, `warehouse.py`
  2. `_c_kernel.py`
  3. `engine.py`, `gpu_sweep.py`, `diagnostics.py`
  4. `live_bridge.py`, `reporting.py`, `synthetic.py`, `cli.py`
- Add regression tests in `a100_research/tests/` and run full verification & benchmarks.
