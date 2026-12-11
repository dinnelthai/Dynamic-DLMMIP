## 2026-12-11T14:35:03Z

You are `dev_py_4` (`teamwork_preview_worker`), resuming Milestone **M2 Pass 2** (`a100_research/**`) from `dev_py_3` in `/home/antigravity/dinnelthai/Dynamic-DLMMIP`.

### Mandatory First Reads
1. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/ORIGINAL_REQUEST.md`
2. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/PROJECT.md`
3. `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/teamwork_preview_orchestrator_5/plan.md`
4. Prior checkpoints & blueprint (read-only):
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_py_3/{DISPATCH,BRIEFING,progress}.md`
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/dev_py_2/handoff.md`
   - `/home/antigravity/dinnelthai/Dynamic-DLMMIP/.agents/teamwork/explorer_phase_a_loc_1/handoff.md` (§1.3, §4.2)

### Exclusive Writable Files
ONLY `a100_research/**`. Strictly FORBIDDEN from modifying `legacy_v0/**`, `rust_core/**`, `research/**`, `scripts/**`, `start.sh`, `package.json`, `package-lock.json`. No git writes.

### Critical LOC Red-Line Correction & Objectives
- Target `<= 3,779` lines across the 12 production `.py` files (push cleanly lower wherever genuine deduplication allows without breaking fallback parity or readability), natural compact multi-line PEP-8 formatting, zero `;`-packed lines, zero bloated vertical splitting, `<= 120` chars per line.
- Inspect on-disk `a100_research/*.py` & tests, resolve any partial edits from `dev_py_3`, ensure `_kernel.c` stays absent, remove dead functions (`hodl`, `report_at`, `exit_exposure`, `_fee_rate_from_state`, `_req_signed_int`) & redundant boilerplate while preserving `PY-1..PY-5`, public/test exports, all 5 CLI subcommands, and `DLMM_DISABLE_NATIVE=1`.
- Verify: `py_compile`, native unittest (`29/29`), `DLMM_DISABLE_NATIVE=1` unittest (`29/29`), warmed fair Python benchmarks, LOC/bytes/`>120`/`;`-packing audit, handoff.md, and `send_message` to `861864ecab116a5d472093dc4f8e3d71`.
