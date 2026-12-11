# Progress

Last visited: 2026-12-11T13:20:00Z
Status: Completed mandatory reads & ABI verification (`rust_core/src/{engine,ffi,math}.rs`).
Verified `research/native/dlmm_core.node` loads via `process.dlopen` (`abiVersion() === 1`).
Verified critical parity detail: `decideBatch` in `rust_core` implements `paperTargetMode === true` forecast (`gen_paper_fops`), so `decideNative` in `decision.mjs` will run for `paperTargetMode === true` with full native-vs-JS parity, and fall back seamlessly to pure-JS `evaluate()` for non-paper mode, `DLMM_DISABLE_NATIVE=1`, browser, or custom options.
Starting Phase 1: Rewriting `research/engine/*.mjs`, `research/engine.mjs`, `research/engine-source-paths.mjs` cleanly (`<= 120` chars/line, 0 `;`-packed lines, `JS-1..JS-11` fixed, native `decideBatch` wired).
