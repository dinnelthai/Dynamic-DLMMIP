## 2026-12-11T12:33:27Z

You are `dev_m4b_a`, a surgical code-deduplication worker (`Model: flash` = Gemini 4 Neon) executing Milestone **M4b/M2b Slice A** (`start.sh` + `scripts/*` + `legacy_v0/*.py` + `research/live/live-contract.mjs` + `research/live/live-research.mjs`) to bring Slice A from `4,011` lines down to **`<= 1,220` clean multi-line lines** while keeping 100% of tests and exports green!

- Working directory: `/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- State folder: `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_m4b_a`
- Exclusive writable files:
  1. `start.sh`
  2. `scripts/**` (`deploy-vps-dlmm.sh`, `init-live-configs.sh`, `patch-bigint-buffer.mjs`, `start-cockpit.sh`, `status-live.sh`, `sync-vps-logs.sh`)
  3. `legacy_v0/*.py` (`config.py`, `prepare.py`, `simulator.py`, `strategy.py`, `backtest.py`, `loop.py`, `memory.py`)
  4. `research/live/live-contract.mjs`
  5. `research/live/live-research.mjs`
- Hard targets:
  - `start.sh` + `scripts/*`: `<= 240` lines
  - `legacy_v0/*.py`: `<= 340` lines
  - `research/live/live-contract.mjs`: `<= 190` lines
  - `research/live/live-research.mjs`: `<= 450` lines
  - Total <= `1,220` lines
  - 0 multi-statement `;`-packed lines, 0 lines `> 120` chars (`max <= 118`), single-line relative `.mjs` `import`/`export { ... } from`, 0 `node_modules` imports in `live-contract.mjs` or `live-research.mjs`, 100% exports preserved, all tests green.
  - Do NOT run `verify-offline.mjs`! Run `node --test research/live/*.test.mjs` directly.
