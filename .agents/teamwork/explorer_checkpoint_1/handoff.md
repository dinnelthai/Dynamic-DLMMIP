# Hard Handoff Report — `explorer_checkpoint_1` (Post-Interruption Read-Only Checkpoint Audit)

**Core Findings:** `research/live/package.json` and `package-lock.json` are clean (`exit 0`). Current non-test production code stands at **25,997 total lines** (**25,365** code-extension lines / **24,314** non-blank-non-comment lines) across 186 files vs the final repo budget (`<= 8,412` total / `<= 7,950` pure). **`M1b` (`dev_rust_2`)** reduced `rust_core/src/*.rs` from `6,358` to **`2,839` lines** (still **+739–789 lines** over `<= 2,050–2,100`), passes `cargo check --tests` cleanly (`rc=0` in isolated scratch target), and passes 5/7 kernel latency targets on the existing `10:16:54 UTC` binaries — **however, `libdlmm_core.so` & `dlmm_core.node` are stale** relative to `math.rs` (`10:17:36`) and `engine.rs` (`10:20:00`), `decideBatch` (`0.2107 ms`) and `rust_replay_segment(T=50)` (`8.9268 ms`) still exceed M1b targets (`<= 0.12 ms` and `<= 1.10–1.23 ms`), and `rust_core/src/*.rs` uses heavy `;` packing. **`M4b/M2b` (`dev_live_noncockpit_2`)** completed `start.sh` + `scripts/` (`437 -> 259` L, but introduced `;` packing in `start.sh` and 5/6 `scripts/*`) and unpacked `legacy_v0/` (`707 -> 726` L, max 130 cols, 0 `;` packing), while `research/live/` non-cockpit (`8,002` L) and `terminal-assets` (`2,625` L) remain untouched since `dev_live_noncockpit_1` (`11,612` scope L vs `<= 3,150`). All read-only bash, Python, Node, and source-inventory tests pass 100%.

---

## 1. Observation

### 1.1 Git & Package Lock State
- `git log -1 --oneline`: `ada5a54 fix(audit): resolve all P0/P1 protocol, strategy, engine, C-kernel, security, and ops bugs`
- `git status --short --untracked-files=all`: **247 entries** total (`163` modified `M`, `17` deleted `D`, `67` untracked `??`):
  - Deleted tracked files (17): `docs/prototypes/terminal-v2.html`, `docs/prototypes/terminal-v4.5.html`, `scripts/run-stage3-ablation.mjs`, and 14 single-purpose CLIs in `research/live/` (`archive-audit.mjs`, `audit-message.mjs`, `build-local-open.mjs`, `calculate-lifecycle.mjs`, `calculate-performance-series.mjs`, `paper-fee-growth.mjs`, `paper-history-audit.mjs`, `paper-map-plans.mjs`, `paper-reconcile.mjs`, `paper-record.mjs`, `paper-run.mjs`, `paper-snapshot-run.mjs`, `shadow-run.mjs`, `simulate-local-open.mjs`). Note `docs/prototypes/` still contains `terminal-review-v2.md` (no `.html` files remain).
  - Key untracked files: `PROJECT.md`, `a100_research/_kernel.c`, `research/live/cli.mjs`, `research/native/dlmm_core.node`, `rust_core/{Cargo.toml,Cargo.lock,src/*.rs,tests/core_tests.rs}`, and `.agents/teamwork/**`.
- `git diff --stat HEAD`: `180 files changed, 15751 insertions(+), 11933 deletions(-)` (note: `163 M + 17 D = 180`).
- `git diff --exit-code -- research/live/package.json research/live/package-lock.json`: exited **`0`** (`PKG_LOCK_CLEAN=0`).

### 1.2 Exact Current Production LOC Breakdown
Measured across `.mjs/.js/.py/.sh/.c/.rs/.css/.html` excluding `node_modules/`, `data/`, `.git/`, `.venv/`, `.agents/`, `target/`, `__pycache__/`, `tests/`, `*.test.mjs`, and `research/test.mjs`:

| Bucket | Files | Total L | Code-Ext L (excl. `.css/.html`) | Non-Blank/Non-Comment Code L | `PROJECT.md` Target (Total / Pure) |
|---|---:|---:|---:|---:|---:|
| `rust_core/src` | 6 | 2,839 | 2,839 | 2,678 | `<= 2,050–2,100` (orig `~1,520`) |
| `start.sh` | 1 | 51 | 51 | 49 | `~90` (combined w/ `scripts/` `~260`) |
| `scripts/` | 6 | 208 | 208 | 197 | `~370` (combined w/ `start.sh` `~260`) |
| `legacy_v0/` | 7 | 726 | 726 | 726 | `~360–420` |
| `research/live/terminal-assets` (+ `terminal.html` + `terminal-assets.mjs`) | 25 | 2,625 | 2,330 | 2,228 | `~710` (Option B) / `~310` |
| `research/live` (non-cockpit/non-assets) | 98 | 8,002 | 8,002 | 7,550 | `~1,920` (Option B) / `~1,050` |
| `research/live/cockpit/` | 9 | 3,362 | 3,052 | 2,986 | `~1,615 / ~1,375` |
| `research/engine/` | 11 | 2,223 | 2,223 | 2,127 | `~780` |
| `research/` root | 10 | 455 | 428 | 421 | `~210 / ~183` |
| `a100_research/` (incl. `_kernel.c` 1,864L) | 13 | 5,506 | 5,506 | 5,352 | `~1,420` (no `_kernel.c`) |
| `docs/prototypes/` (`.html`) | 0 | 0 | 0 | 0 | `0 / 0` |
| **Repo-Wide Total** | **186** | **25,997** | **25,365** | **24,314** | **`<= 8,412` / `<= 7,950`** |

*(Note: `research/live/*.mjs` non-test count is **99** = `98` in `research/live (non-cockpit/non-assets)` + `1` `research/live/terminal-assets.mjs` counted in `research/live/terminal-assets`.)*

Exact per-file line counts (`wc -l` / Python `splitlines()`, identical for all files below):
- **`rust_core/`**:
  - `rust_core/src/lib.rs`: **5** (`nbc=5`)
  - `rust_core/src/math.rs`: **246** (`nbc=232`)
  - `rust_core/src/cockpit.rs`: **342** (`nbc=319`)
  - `rust_core/src/ffi.rs`: **317** (`nbc=301`)
  - `rust_core/src/replay.rs`: **801** (`nbc=758`)
  - `rust_core/src/engine.rs`: **1,128** (`nbc=1,063`)
  - **Subtotal `rust_core/src/*.rs`**: **2,839** (`nbc=2,678`)
  - Non-prod `rust_core`: `rust_core/Cargo.toml` (**15**, `202 B`), `rust_core/Cargo.lock` (**7**), `rust_core/tests/core_tests.rs` (**366**, `18,802 B`).
- **`start.sh`** (**51**, `nbc=49`) and **`scripts/`** (**208**, `nbc=197`):
  - `deploy-vps-dlmm.sh` (**51**), `status-live.sh` (**45**), `patch-bigint-buffer.mjs` (**42**), `sync-vps-logs.sh` (**34**), `init-live-configs.sh` (**23**), `start-cockpit.sh` (**13**).
- **`legacy_v0/`** (**726**, `nbc=726`):
  - `prepare.py` (**179**), `simulator.py` (**153**), `loop.py` (**121**), `backtest.py` (**85**), `config.py` (**74**), `memory.py` (**65**), `strategy.py` (**49**).
- **`research/live/terminal-assets/` + `terminal.html` + `terminal-assets.mjs`** (**2,625** total / **2,330** code-ext / **2,228** nbc):
  - `paper.js` (**387**), `strategy.js` (**222**), `research.js` (**187**), `position.js` (**176**), `terminal.css` (**161**, non-code), `market-state.js` (**149**), `review.js` (**144**), `terminal.html` (**134**, non-code), `wallet-position.js` (**120**), `market.js` (**119**), `monitor.js` (**119**), `state.js` (**106**), `performance.js` (**91**), `dom.js` (**77**), `shadow.js` (**77**), `wallet.js` (**68**), `navigation.js` (**49**), `external.js` (**47**), `app.js` (**34**), `terminal-assets.mjs` (**34**), `strategy-report.js` (**31**), `strategy-request.js` (**30**), `scope.js` (**31**), `session.js` (**17**), `api.js` (**15**).
- **`research/live/cockpit/`** (**3,362** total / **3,052** code-ext / **2,986** nbc):
  - `auto-hunter.mjs` (**890**), `simulator-core.mjs` (**843**), `public/cockpit.js` (**371**), `onchain-fetcher.mjs` (**288**), `cockpit-server.mjs` (**285**), `tx-xray.mjs` (**284**), `public/cockpit.css` (**209**, non-code), `public/index.html` (**101**, non-code), `autopilot-logger.mjs` (**91**).
- **`research/live/` non-cockpit/non-assets** (**98** files, **8,002** L / **7,550** nbc):
  - Top 15 largest: `cli.mjs` (**463**), `state-service.mjs` (**346**), `review-observations.mjs` (**287**), `terminal-paper-service.mjs` (**257**), `paper-report-core.mjs` (**254**), `paper-adaptive-core.mjs` (**249**), `paper-snapshot-run-core.mjs` (**240**), `reconcile-position.mjs` (**186**), `terminal-review-service.mjs` (**175**), `inspect-position.mjs` (**165**), `inspect-swaps.mjs` (**163**), `terminal-research-service.mjs` (**145**), `terminal-runtime.mjs` (**145**), `terminal-position-service.mjs` (**131**), `terminal-market-service.mjs` (**128**).
- **`dev_live_noncockpit_2` scope sum** (`start.sh` + `scripts/` + `legacy_v0/` + `terminal-assets` + `research/live` non-cockpit): **136** non-test files, **11,611** total L / **11,316** code-ext L (vs `dev_live_noncockpit_2` target **`<= 3,150` total / `<= 2,980` pure**).

Line-length (`> 120` chars) & semicolon-packing (`>= 2` `;` on non-comment, non-`for(...)` lines) audit:
- `start.sh`: `0/1` files `> 120` chars; **`1/1`** file with `>= 2` `;` (**12–14 lines**, e.g. `set -eu; cd ...; umask 077`, `cleanup() { ...; }`).
- `scripts/`: `0/6` files `> 120` chars; **`5/6`** files with `>= 2` `;` (`patch-bigint-buffer.mjs` 6–10L, `sync-vps-logs.sh` 6L, `start-cockpit.sh` 3L, `init-live-configs.sh` 2L, `status-live.sh` 1L; only `deploy-vps-dlmm.sh` has 0).
- `legacy_v0/`: **`5/7`** files `> 120` chars (`backtest.py` 3 lines max 124, `config.py` 2 lines max 122, `simulator.py` 2 lines max 130, `loop.py` 1 line max 123, `prepare.py` 1 line max 122); **`0/7`** files with `>= 2` `;`.
- `research/live/terminal-assets` (23 JS/MJS files): **`21/23`** files `> 120` chars (up to `766` chars in `performance.js`, `648` in `paper.js`); **`18/23`** files with `>= 2` `;` (`paper.js` 52L, `research.js` 26L, `position.js` 19L, `market-state.js` 17L, `review.js` 17L, `strategy.js` 17L, etc.).
- `research/live/` (98 non-cockpit/non-assets `.mjs`): **`96/98`** files `> 120` chars (`cli.mjs` 140 lines max 1,156); **`70/98`** files with `>= 2` `;` (`cli.mjs` 27L, `inspect-swaps.mjs` 15L, `capture-swaps.mjs` 14L, etc.).

### 1.3 `M1b` (`dev_rust_2` Partial Work on Disk)
- **Safety & Dependencies**:
  - `rust_core/Cargo.toml:10`: `[dependencies]` is empty (`std`-only).
  - `#![forbid(unsafe_code)]` is present at line 1 of `math.rs`, `engine.rs`, `replay.rs`, and `cockpit.rs` (4/4 business modules). Only `ffi.rs` uses `unsafe` for C-ABI & N-API FFI.
- **Completed vs Remaining vs `explorer_rust_audit_1/handoff.md`**:
  - **Implemented**:
    1. `lib.rs` slimmed (`343 -> 5` L); 5 unit/integration tests moved to `rust_core/tests/core_tests.rs` (`366` L), including `test_knuth_mul_div_rem_u128_exhaustive_vs_bitloop` and `test_cvar5_all_120_permutations`.
    2. `math.rs` (`445 -> 246` L): `div_128_by_64_fast` + `div_3by2` (`math.rs:44-66`) replacing bit-loop in `mul_div_rem_u128` (`68-90`), `cvar5` 9-swap network (`149-159`), zero-alloc stack `<= 16` `cvar` (`160-179`).
    3. `cockpit.rs` (`952 -> 342` L): `with_mkt_bins` TLS buffer (`71-84`), `redistribute_excess` (`155-170`), `settle_side_fee` (`275-278`), `decode_bin_array` validation (`23-48`).
    4. `ffi.rs` (`884 -> 317` L): generic `sl`/`sl_mut`/`ta`/`ta_mut`/`cb_args`/`napi_i32` (`22-29, 213-244`), `decide_batch_native` output buffer bounds check (`engine.rs:966` returns `-2`, verified by `core_tests.rs:251`).
    5. `engine.rs` (`2,102 -> 1,128` L): table-driven `EngineCfg::from_slice` (`35-52`), 129-entry stack `PriceWin` replacing 262KB `TLS_LUT` (`54-73`), `OnceLock<WeightTables>` (`75-90`), `FastOp` + `BinMeta` (`430-440`), unified `eval_candidates_core` (`670-915`) with `BinBuf` (`576-590`, 24-bin stack / `MAX_BINS` fallback) and `HalfRes` separable `hybrid_w` path (`568-635, 724-799`), and `decide_batch_native` (`917-1015`).
    6. `replay.rs` (`1,632 -> 801` L): `replay_segment_core` (`203-362`) delegates candidate evaluation to `engine::eval_candidates_core` (eliminating `[BinRow; MAX_BINS]; 64` 256KB stack copy); `MarkoutTracker` unified (`155-172`); `screen_configs_multi` (`455-668`) uses prefix sums + monotonic deque `max_px_30m` + `vw_table` + sparse `ub_by_r`/`ua_by_r` + `std::thread::scope`; `oracle_windows_multi` (`797-801`) uses `oracle_weights` `OnceLock`, `WinCache` (`676-705`), reverse `principal` early-break (`730-738`), stack `[u128; 24]`, and `std::thread::scope`.
  - **Remaining / Gaps**:
    1. **Stale Compiled Binaries**: `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node` is true (`916,216 B`), **both stamped `2026-12-11 10:16:54 UTC`**, which is **OLDER** than `rust_core/src/math.rs` (`10:17:36 UTC`) and `rust_core/src/engine.rs` (`10:20:00 UTC`). (`cockpit.rs` `10:04:33`, `ffi.rs` `10:12:20`, `replay.rs` `10:16:38`, `lib.rs` `09:04:41`).
    2. **Rust LOC Budget**: `2,839` L vs M1b target `<= 2,050–2,100` L (**+739 to +789 L over**). `engine.rs` (`1,128` L) still keeps `eval_t0_batch_core` + `eval_scenarios_batch_core` (`1017-1128`, 112 L, used by `ffi.rs:rust_eval_t0_batch`), and `engine.rs`/`replay.rs`/`ffi.rs`/`cockpit.rs` also pack multiple `;` statements per line (`~85 B/L` average), which would expand line count if `rustfmt`-unpacked without further factoring.
    3. **Non-Mutating Compile Check**: `cargo check --manifest-path rust_core/Cargo.toml --tests --target-dir <scratch> --message-format=short` passed with **`0` warnings, `0` errors** (`CARGO_CHECK_RC=0`, finished in `1.19s`; scratch target deleted immediately).
    4. **Read-Only Smoke & Benchmark on EXISTING (`10:16:54`, stale vs `math.rs`/`engine.rs`) Binaries**:
       - `dlmm_core.node` exports all 8 N-API symbols (`abiVersion`, `decideBatch`, `decodeBinArray`, `decodeBinArraysBatch`, `quoteSpotSwap`, `quoteLpDeposit`, `settlePositionBins`, `marketExitDepthSol`), `abiVersion() === 1`. `libdlmm_core.so` `rust_abi_version() === 1`.
       - Measured benchmarks (`warmup >= 160ms, sample >= 320ms`):

| Kernel | Existing Binary (`10:16:54`) | M1b Target | Repo `>=100x` Gate | Status on Existing Binary |
|---|---:|---:|---:|---|
| `decideBatch(pool=41,delay=10)` | **0.2107 ms/op** | `<= 0.12 ms/op` | `<= 0.27 ms/op` | Beats 100x gate, **misses M1b `0.12` target (`1.76x` over)** *(note: `engine.rs` edited later at `10:20:00`)* |
| `decodeBinArraysBatch(60)` | **0.1024 ms/op** | `<= 0.11 ms/op` | `<= 0.17 ms/op` | **PASS** |
| `quoteSpotSwap(BUY 5)` | **0.0094 ms/op** | `<= 0.010 ms/op` | `<= 0.030 ms/op` | **PASS** |
| `quoteLpDeposit(30 bins, autoBalance)` | **0.0172 ms/op** | `<= 0.015 ms/op` | `<= 0.089 ms/op` | Beats 100x gate (close to `0.015`) |
| `rust_replay_segment(T=50,delay=10)` | **8.9268 ms/op** | `<= 1.10 ms/op` | `<= 1.23 ms/op` | **FAIL (`7.26x` over)** |
| `rust_screen_configs(B=256,T=66)` | **4.8058 ms/op** | `<= 5.0 ms/op` | `<= 6.26 ms/op` | **PASS** (synthetic `B=256, T=66`) |
| `rust_oracle_windows(T=170)` | **0.8827 ms/op** | `<= 1.8 ms/op` | `<= 2.42 ms/op` | **PASS** (synthetic `T=170`, active fees) |

### 1.4 `M4b/M2b` (`dev_live_noncockpit_2` Partial Work on Disk)
- **Changes on disk beyond `dev_live_noncockpit_1`** (verified via file mtimes & `git diff`):
  - `10:06:46 – 10:09:40 UTC`: `dev_live_noncockpit_2` slimmed `start.sh` (`90 -> 51` L) and all 6 `scripts/*` (`347 -> 208` L, subtotal `437 -> 259` L). However, `start.sh` (`12–14` multi-`;` lines) and 5/6 `scripts/*` (`init-live-configs.sh`, `patch-bigint-buffer.mjs`, `start-cockpit.sh`, `status-live.sh`, `sync-vps-logs.sh`) use `;` statement packing.
  - `10:16:50 – 10:18:32 UTC`: `dev_live_noncockpit_2` formatted/unpacked all 7 `legacy_v0/*.py` files (`707 -> 726` L), eliminating all `> 130` char lines (down from `1,309` chars in `prepare.py` to 9 lines at `121–130` chars across 5 files, `0` `;` packing).
  - `research/live/` non-cockpit (`98` non-test/non-asset `.mjs`, `8,002` L) and `terminal-assets/` + `terminal.html` + `terminal-assets.mjs` (`2,625` L) have timestamps `09:01..09:04 UTC` (still untouched by `dev_live_noncockpit_2` — Option B consolidation from `explorer_live_loc_1/handoff.md` has not started).
- **Read-Only Test Results (All Executed Directly, 0 Failures)**:
  - `bash -n start.sh scripts/*.sh`: exit **`0`** (`BASH_N=OK`).
  - `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`: exit **`0`** (`PY_COMPILE=OK`).
  - `.venv/bin/python -m unittest discover -s legacy_v0/tests -v`: **`Ran 5 tests in 0.016s — OK`**.
  - `.venv/bin/python -m unittest a100_research/tests/test_audit_regressions.py -v`: **`Ran 4 tests in 0.018s — OK`**.
  - `node --test research/live/*.test.mjs research/*.test.mjs`: **`tests 325, pass 325, fail 0, cancelled 0, skipped 0, todo 0`**.
  - `node --test research/live/cockpit/cockpit.test.mjs`: **`tests 31, pass 31, fail 0, cancelled 0, skipped 0, todo 0`**.
  - Read-only `sourceInventory` + `auditRelativeImports`: **`{"moduleCount":222,"missing":[],"cycles":[]}`**, `ENTRIES_COUNT: 127`.
  - Read-only `loadTerminalAssets` + `verifyTerminalMarkup`: **`{"ids":305,"scripts":22}`**.

---

## 2. Logic Chain

1. **Package lock & baseline contracts**: `git diff --exit-code` confirms `package.json`/`package-lock.json` are untouched, and every read-only Node/Python/Bash/DOM/import test (`325 + 31 + 5 + 4 + 222` inventory) passes without mutation.
2. **Why `M1b` needs a focused finish pass before `M2`/`M3`/`M4a` integration**:
   - `cargo check --tests` passes on the latest `math.rs` (`10:17:36`) and `engine.rs` (`10:20:00`), but `libdlmm_core.so` and `dlmm_core.node` were built at `10:16:54`, so the on-disk binaries do not yet reflect the final `math.rs`/`engine.rs` edits and must be rebuilt + `cargo test`ed.
   - Even after `dev_rust_2`'s substantial reduction (`6,358 -> 2,839` L), `rust_core/src/*.rs` sits ~739–789 lines above the `<= 2,050–2,100` budget and packs statements with `;`. Removing/routing `eval_t0_batch_core` + `eval_scenarios_batch_core` (112 L) through `eval_candidates_core` (or keeping only what `a100_research` actually calls after M2 wires `rust_replay_segment`/`rust_screen_configs`/`rust_oracle_windows`) and trimming `engine.rs`/`replay.rs` helper verbosity can save ~750 lines cleanly.
   - `rust_replay_segment(T=50, delay=10)` at `8.9268 ms/op` (`~178 us/step`) misses `<= 1.23 ms` (`<= 24 us/step`) by `7.26x` because `replay_segment_core` still executes full `PriceWin` + `build_paper_ops` (into `Vec`) + `eval_candidates_core` + `update_emp_paths` (sorting `Vec<Vec<i32>>`) per snapshot, and in `replay.rs:314` calls `build_candidates_for_mode(0, ...)` every step (~55–80 candidates). Precomputing `PriceWin` / `emp` reuse / stack ops buffers / fast-pathing `eval_candidates_core` inside `replay_segment_core` is required to clear `<= 1.23 ms`.
3. **Why `M4b/M2b` is at `11,611` L vs `<= 3,150` L**:
   - `dev_live_noncockpit_2` only completed Bucket 1 (`start.sh` + `scripts/`, `-178` L, though introducing `;` packing that must be unpacked) and Bucket 2 line-wrapping in `legacy_v0/` (`707 -> 726` L, still `~300–360` L above `legacy_v0/`'s `~360–420` L target).
   - The bulk of `dev_live_noncockpit_2`'s Option B target (`research/live/*.mjs` `8,002 -> ~1,920` L and `terminal-assets` `2,625 -> ~710` L) has not yet been consolidated into shared cores + 1-line `export { ... } from` shims.
4. **Repo-wide LOC budget math**:
   - Current total is `25,997` L (`25,365` code-ext / `24,314` non-blank-non-comment). Deleting `a100_research/_kernel.c` (`-1,864` L) alone leaves `24,133` L. Achieving `<= 8,412` total / `<= 7,950` pure requires all four active/planned milestones (`M1b` `<= 2,100`, `M4b/M2b` `<= 3,150`, `M2` `<= 1,150–1,420`, `M3` `<= 950`, `M4a` `<= 1,615` or tightened to fit `<= 8,412` sum) to hit their targets without `;` packing. (Note from `PROJECT.md:137-150`: `2,100 + 3,150 + 1,420 + 990 + 1,615 = 9,275` — tighter ceilings on `M1b` `<= 1,800–2,050`, `M2` `<= 1,150`, `M3` `<= 950`, `M4a` `<= 1,200`, `M4b` `<= 3,150` = **`8,250–8,500`**, so `M4a` `<= 1,200` and `M2` `<= 1,150` per `ORIGINAL_REQUEST.md:73-75` are essential to stay under `8,412` / `7,950`!).

---

## 3. Caveats

- **Read-only boundary**: `cargo test`, `cargo build`, and `node research/live/verify-offline.mjs` were intentionally NOT run so `rust_core/target/`, `research/native/dlmm_core.node`, and `data/acceptance/` remained completely unmutated. `cargo check --tests` used an isolated scratch `--target-dir` which was deleted immediately afterward.
- **`research/test.mjs` not run**: Per `dev_live_noncockpit_1/handoff.md:25` and `ORIGINAL_REQUEST.md:34`, `research/test.mjs` currently fails at `research/engine/evaluation.mjs:89` (`fp.regimeCache.get` vs `_regScratch`, owned by `M3`).
- **Benchmark representativeness**: The `libdlmm_core.so` and `dlmm_core.node` micro-benchmarks used synthetic inputs matching segment dimensions (`pool=41`, `60` BinArrays, `T=50`, `B=256 / T=66`, `T=170`) rather than Parquet study files (`data/`), and ran on the `10:16:54` binaries prior to the `10:17:36`/`10:20:00` edits to `math.rs`/`engine.rs`.
- **Semicolon-packing heuristic**: Lines with `>= 2` `;` outside comments and `for (...)` loops may occasionally count legitimate multi-clause shell pipelines or JS strings, though spot-checks (`start.sh`, `scripts/start-cockpit.sh`, `rust_core/src/*.rs`, `research/live/cli.mjs`) confirmed actual multi-statement single-line packing.

---

## 4. Conclusion

1. **Immediate Resume — `M1b` (`dev_rust_2` or successor)**:
   - Unpack `;`-packed multi-statement lines in `rust_core/src/*.rs` while slimming `rust_core/src/*.rs` from `2,839` L down to **`<= 2,050` L** (e.g., unify/remove redundant `eval_t0_batch_core` + `eval_scenarios_batch_core` if `a100_research` uses `replay_segment`/`eval_t0` via unified interface, and deduplicate `replay.rs` `update_snap` vs `WinCache`).
   - Optimize `replay_segment_core` (`8.93 ms -> <= 1.10 ms` for `T=50, delay=10`) and `decideBatch` (`0.21 ms -> <= 0.12 ms`).
   - Run `cargo test --manifest-path rust_core/Cargo.toml` and `cargo build --release --manifest-path rust_core/Cargo.toml`, copy `libdlmm_core.so` -> `research/native/dlmm_core.node`, verify `< 1e-9` parity, and re-run all 7 Rust benchmarks.
2. **Immediate Resume — `M4b/M2b` (`dev_live_noncockpit_2` or successor)**:
   - Unpack `;`-packed lines in `start.sh` and `scripts/*.sh` / `patch-bigint-buffer.mjs`, and wrap the 9 lines at `121–130` chars in `legacy_v0/*.py` while slimming `legacy_v0/` (`726 -> <= 420` L) per Option B.
   - Execute the Option B consolidation across `research/live/*.mjs` (`8,002 -> ~1,920` L using shared cores + 1-line `export { ... } from` shims matching `source-inventory.mjs:31`) and `terminal-assets/` (`2,625 -> ~710` L), bringing the total `M4b/M2b` scope from `11,611` L down to **`<= 3,150` total / `<= 2,980` pure** with `<= 120` chars/line and `0` `;` packing.
3. **Downstream Milestones (`M2`, `M3`, `M4a`)**: Can proceed cleanly once `M1b` binaries are rebuilt & verified (`<= 1.10 ms` replay, `<= 0.12 ms` decideBatch); keep `M2 <= 1,150`, `M3 <= 950`, `M4a <= 1,200` per `ORIGINAL_REQUEST.md:73-75` so the whole repo clears `<= 8,412` total / `<= 7,950` pure.

---

## 5. Verification Method

Run in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`:
1. **Git & Lock Check**:
   - `git status --short --untracked-files=all`
   - `git diff --exit-code -- research/live/package.json research/live/package-lock.json`
2. **Rust Counts, Safety & Non-Mutating Compile Check**:
   - `wc -l rust_core/src/*.rs rust_core/tests/*.rs`
   - `ls -l --time-style=full-iso rust_core/src/*.rs rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node`
   - `cmp -s rust_core/target/release/libdlmm_core.so research/native/dlmm_core.node`
   - `cargo check --manifest-path rust_core/Cargo.toml --tests --target-dir /tmp/chk_dir` (or scratch dir)
3. **Read-Only Live / Python / Bash / Inventory Tests**:
   - `bash -n start.sh scripts/*.sh`
   - `.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`
   - `.venv/bin/python -m unittest discover -s legacy_v0/tests -v`
   - `.venv/bin/python -m unittest a100_research/tests/test_audit_regressions.py -v`
   - `node --test research/live/*.test.mjs research/*.test.mjs`
   - `node --test research/live/cockpit/cockpit.test.mjs`
   - Inline `sourceInventory` + `auditRelativeImports` + `verifyTerminalMarkup` read-only check.
4. **Invalidation Conditions**: Any modification to `research/live/package*.json`, any failure in the 325 Node + 31 Cockpit + 5 `legacy_v0` + 4 `a100_research` regression tests, any `auditRelativeImports` missing/cycle entry, or rebuilding `.so`/`.node` without updating `research/native/dlmm_core.node` to match `libdlmm_core.so`.
