from __future__ import annotations; import argparse; import json; from pathlib import Path; import sys; from typing import Any
from .diagnostics import classify_feasibility_verdict, run_ablation_diagnostics; from .gpu_sweep import run_gpu_sweep
from .live_bridge import export_live_to_warehouse, preflight_live_environment; from .reporting import RunLogger, write_run_artifacts
from .synthetic import generate_synthetic_study; from .warehouse import discover_studies, load_catalog, load_pool_dataset, split_chronological
def _list_study_pools(catalog: dict[str, Any], min_snapshots: int=1) -> list[tuple[str, int]]:
    counts: dict[str, int] = {}
    for rev in catalog.get('revisions', []):
        p = rev['pool']; counts[p] = counts.get(p, 0) + max(1, int((rev.get('rowsByTable') or {}).get('pool_snapshots', 0)))
    return [(p, cnt) for p, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])) if cnt >= min_snapshots]
def _pick_default_pool(catalog: dict[str, Any]) -> str:
    pools = _list_study_pools(catalog, min_snapshots=1)
    if not pools:
        raise ValueError('CATALOG_HAS_NO_POOLS')
    return pools[0][0]
def run_pipeline(study_root: Path, output_dir: Path, pool: str | None=None, selection_path: Path | None=None, entry: str='holding', initial_capital: float=10.0, device: str='auto', max_configs: int=256, top_k: int=12, cache_dir: Path | None=None, verify_hashes: bool=True, purge_seconds: int=480, seed: int=42, workers: int=0) -> dict[str, Any]:
    logger = RunLogger(output_dir); study_root = Path(study_root).expanduser(); logger.log('RUN_START', f'Loading study from {study_root}')
    cat = load_catalog(study_root); target_pool = pool or _pick_default_pool(cat)
    logger.log('POOL_SELECTED', f'Target pool: {target_pool}', {'pool': target_pool, 'study': cat.get('study')})
    dataset = load_pool_dataset(study_root=study_root, pool=target_pool, selection_path=selection_path, verify_hashes=verify_hashes, cache_dir=cache_dir)
    logger.log('DATA_LOADED', f"Loaded {dataset.audit['snapshotCount']} snapshots across {dataset.audit['segmentCount']} segments ({dataset.quote_symbol} quote)", dataset.audit)
    train_segs, val_segs, test_segs = split_chronological(dataset, purge_seconds=purge_seconds)
    logger.log('DATA_SPLIT', f'Chronological splits -> train:{sum((len(s.snapshots) for s in train_segs))} val:{sum((len(s.snapshots) for s in val_segs))} test:{sum((len(s.snapshots) for s in test_segs))} snaps')
    sweep_out = run_gpu_sweep(train_segs=train_segs, val_segs=val_segs, test_segs=test_segs, initial_quote_y=initial_capital, entry=entry, device_request=device, max_configs=max_configs, top_k=top_k, seed=seed, logger=logger, workers=workers)
    diagnostics = run_ablation_diagnostics(dataset=dataset, train_segs=train_segs, val_segs=val_segs, test_segs=test_segs, sweep_out=sweep_out, initial_quote_y=initial_capital, entry=entry)
    logger.log('ABLATIONS_DONE', 'Completed Oracle upper bounds and O01-O07 ablation diagnostics')
    verdict = classify_feasibility_verdict(dataset=dataset, train_segs=train_segs, val_segs=val_segs, test_segs=test_segs, sweep_out=sweep_out, diagnostics=diagnostics)
    logger.log('VERDICT', f"{verdict['verdictCode']}: {verdict['verdictTitleZh']}", verdict)
    artifact_paths = write_run_artifacts(run_dir=logger.run_dir, dataset=dataset, train_segs=train_segs, val_segs=val_segs, test_segs=test_segs, sweep_out=sweep_out, diagnostics=diagnostics, verdict=verdict, entry=entry, initial_quote_y=initial_capital)
    logger.log('RUN_COMPLETE', f'All logs and reports written to {logger.run_dir}', {k: str(v) for k, v in artifact_paths.items()})
    inc_test = (sweep_out.get('incumbent') or {}).get('row', {}).get('test') or {}
    ch_test = ((sweep_out.get('challenger') or {}).get('row') or {}).get('test') or {}
    st_curve = ((sweep_out.get('staticControls') or {}).get('curve') or {}).get('test') or {}
    return {'status': 'OK', 'runDir': str(logger.run_dir), 'pool': target_pool, 'quoteSymbol': dataset.quote_symbol, 'snapshotCount': dataset.audit['snapshotCount'], 'verdict': verdict, 'metrics': {'incumbentTestAlphaPct': inc_test.get('netAlphaPct'), 'incumbentTestMaxDdPct': inc_test.get('maxDrawdownPct'), 'tunedTestAlphaPct': ch_test.get('netAlphaPct'), 'tunedTestMaxDdPct': ch_test.get('maxDrawdownPct'), 'staticCurveTestAlphaPct': st_curve.get('netAlphaPct'), 'timingMs': sweep_out.get('timingMs')}, 'artifacts': {k: str(v) for k, v in artifact_paths.items()}}
def _fmt_pct(v: Any) -> str:
    return f'{float(v):+.4f}%' if isinstance(v, (int, float)) else 'N/A'
def run_all_pools_pipeline(study_root: Path, output_dir: Path, min_snapshots: int=200, max_pools: int=0, selection_path: Path | None=None, entry: str='holding', initial_capital: float=10.0, device: str='auto', max_configs: int=256, top_k: int=8, cache_dir: Path | None=None, verify_hashes: bool=True, purge_seconds: int=480, seed: int=42, workers: int=0) -> dict[str, Any]:
    study_root, output_dir = (Path(study_root).expanduser(), Path(output_dir).expanduser()); output_dir.mkdir(parents=True, exist_ok=True)
    cat = load_catalog(study_root); candidates = _list_study_pools(cat, min_snapshots=min_snapshots)[:max_pools or None]; results, errors = ([], [])
    for idx, (pool_addr, approx_snaps) in enumerate(candidates, start=1):
        print(f'\n[{idx}/{len(candidates)}] Evaluating pool {pool_addr} (~{approx_snaps} snapshots)...', flush=True)
        try:
            results.append(run_pipeline(study_root=study_root, output_dir=output_dir, pool=pool_addr, selection_path=selection_path, entry=entry, initial_capital=initial_capital, device=device, max_configs=max_configs, top_k=top_k, cache_dir=cache_dir, verify_hashes=verify_hashes, purge_seconds=purge_seconds, seed=seed, workers=workers))
        except Exception as exc:
            errors.append({'pool': pool_addr, 'error': str(exc)}); print(f'  [SKIP] {pool_addr}: {exc}', flush=True)
    ranked = sorted(results, key=lambda r: max([v for v in ((r.get('metrics') or {}).get('tunedTestAlphaPct'), (r.get('metrics') or {}).get('incumbentTestAlphaPct')) if isinstance(v, (int, float))] or [-1000000000.0]), reverse=True)
    lines = [f"# Meteora DLMM 全 CA 跨池批量评测汇总 ({cat.get('study', study_root.name)})", '', f'- 评测池子总数: **{len(ranked)}**（跳过/失败: {len(errors)}，最低快照门槛: {min_snapshots}）', f'- 每池筛选配置数: `{max_configs}`，精确复核 Top-K: `{top_k}`，Purge: `{purge_seconds}s`', '', '| 排名 | Pool (CA) | 计价 | 快照数 | 静态 Curve Test | 默认 Adaptive Test | 调优 Adaptive Test | 调优 MaxDD | 结论 | 报告目录 |', '|---:|---|---|---:|---:|---:|---:|---:|---|---|', *[f"| {i} | `{r['pool']}` | {r.get('quoteSymbol', '?')} | {r.get('snapshotCount', 0)} | {_fmt_pct((m := (r.get('metrics') or {})).get('staticCurveTestAlphaPct'))} | {_fmt_pct(m.get('incumbentTestAlphaPct'))} | {_fmt_pct(m.get('tunedTestAlphaPct'))} | {_fmt_pct(m.get('tunedTestMaxDdPct'))} | `{(r.get('verdict') or {}).get('verdictCode', 'UNKNOWN')}` | `{Path(r['runDir']).name}` |" for i, r in enumerate(ranked, 1)]]
    if errors:
        lines.extend(['', '## 跳过 / 异常池子', '', *[f"- `{e['pool']}`: `{e['error']}`" for e in errors]])
    md_path = output_dir / 'portfolio_summary.md'; md_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    summary = {'status': 'OK', 'study': cat.get('study', study_root.name), 'evaluatedCount': len(ranked), 'errorCount': len(errors), 'results': ranked, 'errors': errors, 'summaryMarkdown': str(md_path)}
    (output_dir / 'portfolio_summary.json').write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding='utf-8'); return summary
def main(argv: list[str] | None=None) -> int:
    parser = argparse.ArgumentParser(prog='a100_research.cli', description='Google Drive / Local Live -> A100 DLMM Feasibility Runner')
    sub = parser.add_subparsers(dest='cmd', required=True); sub.add_parser('inspect').add_argument('--drive-root', required=True)
    p_pre = sub.add_parser('preflight-live')
    for fl, df in (('--repo-root', '.'), ('--live-config', None), ('--terminal-config', None)):
        p_pre.add_argument(fl, default=df)
    p_exp = sub.add_parser('export-live'); p_exp.add_argument('--repo-root', default='.'); p_exp.add_argument('--output-dir', required=True)
    for fl in ('--data-dir', '--pool', '--study-name', '--idl'):
        p_exp.add_argument(fl, default=None)
    p_syn = sub.add_parser('generate-synthetic'); p_syn.add_argument('--output-dir', required=True); p_syn.add_argument('--days', type=int, default=3)
    p_syn.add_argument('--snapshots-per-day', type=int, default=120)
    p_syn.add_argument('--profile', choices=('mixed_profitable', 'unprofitable_zero_fee'), default='mixed_profitable'); p_run = sub.add_parser('run')
    p_run.add_argument('--study-root', required=True); p_run.add_argument('--output-dir', required=True); p_run.add_argument('--pool', default=None)
    p_run.add_argument('--selection', default=None); p_run.add_argument('--entry', choices=('holding', 'sol'), default='holding')
    p_run.add_argument('--initial-capital', type=float, default=10.0); p_run.add_argument('--device', choices=('auto', 'cuda', 'cpu'), default='auto')
    p_run.add_argument('--max-configs', type=int, default=256); p_run.add_argument('--top-k', type=int, default=12)
    p_run.add_argument('--cache-dir', default=None); p_run.add_argument('--purge-seconds', type=int, default=480)
    p_run.add_argument('--seed', type=int, default=42); p_run.add_argument('--workers', type=int, default=0)
    p_run.add_argument('--all-pools', action='store_true'); p_run.add_argument('--min-snapshots', type=int, default=200)
    p_run.add_argument('--max-pools', type=int, default=0); p_run.add_argument('--no-verify-hashes', action='store_true'); args = parser.parse_args(argv)
    if args.cmd == 'inspect':
        print(json.dumps({'driveRoot': args.drive_root, 'studies': discover_studies(Path(args.drive_root))}, indent=2, ensure_ascii=False)); return 0
    if args.cmd == 'preflight-live':
        res = preflight_live_environment(Path(args.repo_root), Path(args.live_config) if args.live_config else None, Path(args.terminal_config) if args.terminal_config else None)
        print(json.dumps(res, indent=2, ensure_ascii=False)); return 0 if res['readyForStartSh'] else 1
    if args.cmd == 'export-live':
        print(json.dumps(export_live_to_warehouse(Path(args.repo_root), Path(args.output_dir), Path(args.data_dir) if args.data_dir else None, args.pool, args.study_name, Path(args.idl) if args.idl else None), indent=2, ensure_ascii=False))
        return 0
    if args.cmd == 'generate-synthetic':
        print(json.dumps({'status': 'OK', 'studyRoot': str(generate_synthetic_study(Path(args.output_dir), days=args.days, snapshots_per_day=args.snapshots_per_day, profile=args.profile))}, indent=2))
        return 0
    if args.cmd == 'run':
        kw = dict(study_root=Path(args.study_root), output_dir=Path(args.output_dir), selection_path=Path(args.selection) if args.selection else None, entry=args.entry, initial_capital=args.initial_capital, device=args.device, max_configs=args.max_configs, top_k=args.top_k, cache_dir=Path(args.cache_dir) if args.cache_dir else None, verify_hashes=not args.no_verify_hashes, purge_seconds=args.purge_seconds, seed=args.seed, workers=args.workers)
        res = run_all_pools_pipeline(min_snapshots=args.min_snapshots, max_pools=args.max_pools, **kw) if args.all_pools else run_pipeline(pool=args.pool, **kw)
        print(json.dumps(res, indent=2, ensure_ascii=False)); return 0
    return 1
if __name__ == '__main__':
    sys.exit(main())
