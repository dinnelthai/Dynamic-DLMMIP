from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

from .diagnostics import classify_feasibility_verdict, run_ablation_diagnostics
from .gpu_sweep import run_gpu_sweep
from .live_bridge import export_live_to_warehouse, preflight_live_environment
from .reporting import RunLogger, write_run_artifacts
from .synthetic import generate_synthetic_study
from .warehouse import discover_studies, load_catalog, load_pool_dataset, split_chronological


def _list_study_pools(catalog: dict[str, Any], min_snapshots: int = 1) -> list[tuple[str, int]]:
    counts: dict[str, int] = {}
    for rev in catalog.get('revisions', []):
        p = rev['pool']
        counts[p] = counts.get(p, 0) + max(1, int((rev.get('rowsByTable') or {}).get('pool_snapshots', 0)))
    return [(p, cnt) for p, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])) if cnt >= min_snapshots]


def _pick_default_pool(catalog: dict[str, Any]) -> str:
    if not (pools := _list_study_pools(catalog, min_snapshots=1)):
        raise ValueError('CATALOG_HAS_NO_POOLS')
    return pools[0][0]

def run_pipeline(
    study_root: Path, output_dir: Path, pool: str | None = None, selection_path: Path | None = None,
    entry: str = 'holding', initial_capital: float = 10.0, device: str = 'auto', max_configs: int = 256,
    top_k: int = 12, cache_dir: Path | None = None, verify_hashes: bool = True, purge_seconds: int = 480,
    seed: int = 42, workers: int = 0,
) -> dict[str, Any]:
    logger, study_root = RunLogger(output_dir), Path(study_root).expanduser()
    logger.log('RUN_START', f'Loading study from {study_root}')
    cat = load_catalog(study_root)
    target_pool = pool or _pick_default_pool(cat)
    logger.log('POOL_SELECTED', f'Target pool: {target_pool}', {'pool': target_pool, 'study': cat.get('study')})
    ds = load_pool_dataset(study_root=study_root, pool=target_pool, selection_path=selection_path,
                           verify_hashes=verify_hashes, cache_dir=cache_dir)
    logger.log('DATA_LOADED', f"Loaded {ds.audit['snapshotCount']} snapshots across {ds.audit['segmentCount']} "
               f"segments ({ds.quote_symbol} quote)", ds.audit)
    tr, va, te = split_chronological(ds, purge_seconds=purge_seconds)
    logger.log('DATA_SPLIT', f'Chronological splits -> train:{sum(len(s.snapshots) for s in tr)} '
               f'val:{sum(len(s.snapshots) for s in va)} test:{sum(len(s.snapshots) for s in te)} snaps')
    sweep_out = run_gpu_sweep(tr, va, te, initial_quote_y=initial_capital, device_request=device, entry=entry,
                              max_configs=max_configs, top_k=top_k, seed=seed, logger=logger, workers=workers)
    diag = run_ablation_diagnostics(ds, tr, va, te, sweep_out=sweep_out, initial_quote_y=initial_capital, entry=entry)
    logger.log('ABLATIONS_DONE', 'Completed Oracle upper bounds and O01-O07 ablation diagnostics')
    verdict = classify_feasibility_verdict(ds, tr, va, te, sweep_out=sweep_out, diagnostics=diag)
    logger.log('VERDICT', f"{verdict['verdictCode']}: {verdict['verdictTitleZh']}", verdict)
    art = write_run_artifacts(logger.run_dir, ds, tr, va, te, sweep_out, diag, verdict, entry, initial_capital)
    logger.log('RUN_COMPLETE', f'All logs and reports written to {logger.run_dir}', {k: str(v) for k, v in art.items()})
    inc_t = (sweep_out.get('incumbent') or {}).get('row', {}).get('test') or {}
    ch_t = ((sweep_out.get('challenger') or {}).get('row') or {}).get('test') or {}
    st_c = ((sweep_out.get('staticControls') or {}).get('curve') or {}).get('test') or {}
    return {
        'status': 'OK', 'runDir': str(logger.run_dir), 'pool': target_pool, 'quoteSymbol': ds.quote_symbol,
        'snapshotCount': ds.audit['snapshotCount'], 'verdict': verdict,
        'metrics': {'incumbentTestAlphaPct': inc_t.get('netAlphaPct'),
                    'incumbentTestMaxDdPct': inc_t.get('maxDrawdownPct'),
                    'tunedTestAlphaPct': ch_t.get('netAlphaPct'), 'tunedTestMaxDdPct': ch_t.get('maxDrawdownPct'),
                    'staticCurveTestAlphaPct': st_c.get('netAlphaPct'), 'timingMs': sweep_out.get('timingMs')},
        'artifacts': {k: str(v) for k, v in art.items()}}

_fmt_pct = lambda v: f'{float(v):+.4f}%' if isinstance(v, (int, float)) else 'N/A'

def run_all_pools_pipeline(
    study_root: Path, output_dir: Path, min_snapshots: int = 200, max_pools: int = 0, top_k: int = 8, **kw: Any,
) -> dict[str, Any]:
    study_root, output_dir = Path(study_root).expanduser(), Path(output_dir).expanduser()
    output_dir.mkdir(parents=True, exist_ok=True)
    cat = load_catalog(study_root)
    cands = _list_study_pools(cat, min_snapshots=min_snapshots)[:max_pools or None]
    results, errors = [], []
    for idx, (pool_addr, approx_snaps) in enumerate(cands, 1):
        print(f'\n[{idx}/{len(cands)}] Evaluating pool {pool_addr} (~{approx_snaps} snapshots)...', flush=True)
        try:
            results.append(run_pipeline(study_root=study_root, output_dir=output_dir,
                                        pool=pool_addr, top_k=top_k, **kw))
        except Exception as exc:
            errors.append({'pool': pool_addr, 'error': str(exc)})
            print(f'  [SKIP] {pool_addr}: {exc}', flush=True)
    ranked = sorted(results, reverse=True, key=lambda r: max(
        [v for v in ((r.get('metrics') or {}).get('tunedTestAlphaPct'),
                     (r.get('metrics') or {}).get('incumbentTestAlphaPct')) if isinstance(v, (int, float))] or [-1e9]))
    rows_md = [
        f"| {i} | `{r['pool']}` | {r.get('quoteSymbol', '?')} | {r.get('snapshotCount', 0)} | "
        f"{_fmt_pct((m := (r.get('metrics') or {})).get('staticCurveTestAlphaPct'))} | "
        f"{_fmt_pct(m.get('incumbentTestAlphaPct'))} | {_fmt_pct(m.get('tunedTestAlphaPct'))} | "
        f"{_fmt_pct(m.get('tunedTestMaxDdPct'))} | `{(r.get('verdict') or {}).get('verdictCode', 'UNKNOWN')}` | "
        f"`{Path(r['runDir']).name}` |" for i, r in enumerate(ranked, 1)]
    lines = [
        f"# Meteora DLMM 全 CA 跨池批量评测汇总 ({cat.get('study', study_root.name)})", '',
        f'- 评测池子总数: **{len(ranked)}**（跳过/失败: {len(errors)}，最低快照门槛: {min_snapshots}）',
        f"- 每池筛选配置数: `{kw.get('max_configs', 256)}`，精确复核 Top-K: `{top_k}`，"
        f"Purge: `{kw.get('purge_seconds', 480)}s`", '',
        '| 排名 | Pool (CA) | 计价 | 快照数 | 静态 Curve Test | 默认 Adaptive Test | 调优 Adaptive Test | '
        '调优 MaxDD | 结论 | 报告目录 |', '|---:|---|---|---:|---:|---:|---:|---:|---|---|', *rows_md,
        *(['', '## 跳过 / 异常池子', '', *(f"- `{e['pool']}`: `{e['error']}`" for e in errors)] if errors else [])]
    md_path = output_dir / 'portfolio_summary.md'
    md_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    summary = {'status': 'OK', 'study': cat.get('study', study_root.name), 'evaluatedCount': len(ranked),
               'errorCount': len(errors), 'results': ranked, 'errors': errors, 'summaryMarkdown': str(md_path)}
    (output_dir / 'portfolio_summary.json').write_text(
        json.dumps(summary, indent=2, ensure_ascii=False), encoding='utf-8')
    return summary

_SUBCMDS: dict[str, tuple[tuple[str, dict[str, Any]], ...]] = {
    'inspect': (('--drive-root', {'required': True}),),
    'preflight-live': (('--repo-root', {'default': '.'}), ('--live-config', {'default': None}),
                       ('--terminal-config', {'default': None})),
    'export-live': (('--repo-root', {'default': '.'}), ('--output-dir', {'required': True}),
                    ('--data-dir', {'default': None}), ('--pool', {'default': None}),
                    ('--study-name', {'default': None}), ('--idl', {'default': None})),
    'generate-synthetic': (('--output-dir', {'required': True}), ('--days', {'type': int, 'default': 3}),
                           ('--snapshots-per-day', {'type': int, 'default': 120}),
                           ('--profile', {'choices': ('mixed_profitable', 'unprofitable_zero_fee'),
                                          'default': 'mixed_profitable'})),
    'run': (('--study-root', {'required': True}), ('--output-dir', {'required': True}), ('--pool', {'default': None}),
            ('--selection', {'default': None}), ('--entry', {'choices': ('holding', 'sol'), 'default': 'holding'}),
            ('--initial-capital', {'type': float, 'default': 10.0}),
            ('--device', {'choices': ('auto', 'cuda', 'cpu'), 'default': 'auto'}),
            ('--max-configs', {'type': int, 'default': 256}), ('--top-k', {'type': int, 'default': 12}),
            ('--cache-dir', {'default': None}), ('--purge-seconds', {'type': int, 'default': 480}),
            ('--seed', {'type': int, 'default': 42}), ('--workers', {'type': int, 'default': 0}),
            ('--all-pools', {'action': 'store_true'}), ('--min-snapshots', {'type': int, 'default': 200}),
            ('--max-pools', {'type': int, 'default': 0}), ('--no-verify-hashes', {'action': 'store_true'})),
}

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog='a100_research.cli',
                                     description='Google Drive / Local Live -> A100 DLMM Feasibility Runner')
    sub = parser.add_subparsers(dest='cmd', required=True)
    for name, specs in _SUBCMDS.items():
        sp = sub.add_parser(name)
        for fl, kw in specs:
            sp.add_argument(fl, **kw)
    a = parser.parse_args(argv)
    opt_p, jprint = (lambda v: Path(v) if v else None), (lambda obj: print(json.dumps(obj, indent=2, ensure_ascii=False)))
    if a.cmd == 'inspect':
        jprint({'driveRoot': a.drive_root, 'studies': discover_studies(Path(a.drive_root))})
    elif a.cmd == 'preflight-live':
        res = preflight_live_environment(Path(a.repo_root), opt_p(a.live_config), opt_p(a.terminal_config))
        jprint(res)
        return 0 if res['readyForStartSh'] else 1
    elif a.cmd == 'export-live':
        jprint(export_live_to_warehouse(Path(a.repo_root), Path(a.output_dir), opt_p(a.data_dir),
                                        a.pool, a.study_name, opt_p(a.idl)))
    elif a.cmd == 'generate-synthetic':
        sr = generate_synthetic_study(Path(a.output_dir), days=a.days,
                                      snapshots_per_day=a.snapshots_per_day, profile=a.profile)
        jprint({'status': 'OK', 'studyRoot': str(sr)})
    else:
        kw = dict(study_root=Path(a.study_root), output_dir=Path(a.output_dir), selection_path=opt_p(a.selection),
                  entry=a.entry, initial_capital=a.initial_capital, device=a.device, max_configs=a.max_configs,
                  top_k=a.top_k, cache_dir=opt_p(a.cache_dir), verify_hashes=not a.no_verify_hashes,
                  purge_seconds=a.purge_seconds, seed=a.seed, workers=a.workers)
        jprint(run_all_pools_pipeline(min_snapshots=a.min_snapshots, max_pools=a.max_pools, **kw)
               if a.all_pools else run_pipeline(pool=a.pool, **kw))
    return 0

if __name__ == '__main__':
    sys.exit(main())
