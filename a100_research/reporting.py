from __future__ import annotations

import csv
import datetime as dt
import json
from pathlib import Path
from typing import Any
import uuid

from .engine import REGIME_TUNING_KEYS, TUNING_KEYS
from .schemas import write_json
from .warehouse import PoolDataset, PoolSegment


class RunLogger:
    def __init__(self, output_dir: Path) -> None:
        ts = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%d-%H%M%S')
        self.run_dir = Path(output_dir).expanduser() / f'run-{ts}-{uuid.uuid4().hex[:6]}'
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self._log_path, self._events_path = self.run_dir / 'run.log', self.run_dir / 'events.jsonl'

    def log(self, event_type: str, message: str, data: dict[str, Any] | None = None, echo: bool = True) -> None:
        now = dt.datetime.now(dt.timezone.utc).isoformat()
        line = f'[{now}] [{event_type}] {message}'
        if echo:
            print(line, flush=True)
        with self._log_path.open('a', encoding='utf-8') as f:
            f.write(line + '\n')
        with self._events_path.open('a', encoding='utf-8') as f:
            f.write(json.dumps({'ts': now, 'event': event_type, 'message': message, 'data': data or {}}, ensure_ascii=False) + '\n')

def _split_meta(segs: list[PoolSegment]) -> dict[str, Any]:
    if not segs:
        return {'segmentCount': 0, 'snapshotCount': 0, 'startUtc': None, 'endUtc': None}
    t0, t1 = min(s.start_t for s in segs), max(s.end_t for s in segs)
    return {'segmentCount': len(segs), 'snapshotCount': sum(len(s.snapshots) for s in segs), 'startT': t0, 'endT': t1,
            'startUtc': dt.datetime.fromtimestamp(t0, dt.timezone.utc).isoformat(),
            'endUtc': dt.datetime.fromtimestamp(t1, dt.timezone.utc).isoformat()}

_fmt = lambda v, suf='': 'N/A' if v is None else (f'{v:+.4f}{suf}' if isinstance(v, float) and suf == '%' else (f'{v:.4f}{suf}' if isinstance(v, float) else f'{v}{suf}'))
_row_md = lambda lbl, vd, td: (
    f"| {lbl} | {_fmt(vd.get('netAlphaPct'), '%')} | {_fmt(vd.get('maxDrawdownPct'), '%')} | {_fmt(td.get('netAlphaPct'), '%')} | "
    f"{_fmt(td.get('maxDrawdownPct'), '%')} | {_fmt(td.get('grossFeeY'))} | {_fmt(td.get('costY'))} | {_fmt(td.get('activeLpPct'), '%')} | {_fmt(td.get('timeInRangePct'), '%')} |")

def write_run_artifacts(
    run_dir: Path, dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment],
    test_segs: list[PoolSegment], sweep_out: dict[str, Any], diagnostics: dict[str, Any],
    verdict: dict[str, Any], entry: str, initial_quote_y: float,
) -> dict[str, Path]:
    splits = {'train': _split_meta(train_segs), 'validation': _split_meta(val_segs), 'test': _split_meta(test_segs)}
    audit = {**dataset.audit, 'splits': splits, 'experimentConfig': {'entry': entry, 'initialQuoteCapital': initial_quote_y, 'quoteSymbol': dataset.quote_symbol}}
    paths: dict[str, Path] = {'data_audit': write_json(run_dir / 'data_audit.json', audit)}
    v_by_id = {r['configId']: r for r in sweep_out['verifiedRows']}
    csv_rows = [{'configId': sr['configId'], 'isIncumbent': sr['isIncumbent'], 'screenScore': sr['screenScore'],
                 'screenTrainAlphaPct': sr['screenTrainAlphaPct'], 'screenTrainMaxDrawdownPct': sr['screenTrainMaxDrawdownPct'],
                 'screenTrainActiveLpPct': sr['screenTrainActiveLpPct'], 'exactTrainAlphaPct': vr['train']['netAlphaPct'] if vr else None,
                 'exactValAlphaPct': vr['validation']['netAlphaPct'] if vr else None, 'exactTestAlphaPct': (vr.get('test') or {}).get('netAlphaPct') if vr else None,
                 'exactValMaxDrawdownPct': vr['validation']['maxDrawdownPct'] if vr else None, 'exactTestMaxDrawdownPct': (vr.get('test') or {}).get('maxDrawdownPct') if vr else None,
                 'exactTestScore': (vr.get('test') or {}).get('score') if vr else None, 'overridesJson': json.dumps(sr['overrides'], sort_keys=True)}
                for sr in sweep_out['screenRows'] for vr in (v_by_id.get(sr['configId']),)]
    p_csv = run_dir / 'sweep_results.csv'
    with p_csv.open('w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=list(csv_rows[0]) if csv_rows else ['configId'])
        w.writeheader()
        w.writerows(csv_rows)
    paths['sweep_csv'] = p_csv
    paths['sweep_json'] = write_json(run_dir / 'sweep_results.json', {k: sweep_out[k] for k in ('deviceInfo', 'timingMs', 'totalScreened', 'verifiedRows', 'staticControls')})
    paths['ablation_diagnostics'] = write_json(run_dir / 'ablation_diagnostics.json', {'verdict': verdict, **diagnostics})
    chal, inc = sweep_out['challenger'], sweep_out['incumbent']
    bt: dict[str, Any] = {'schemaVersion': 1, 'verdictCode': verdict['verdictCode'], 'pool': dataset.pool, 'study': dataset.study}
    if verdict['verdictCode'] == 'PARAM_ADAPTATION_FEASIBLE':
        ch = (chal or inc)['row']
        ov = ch['overrides']
        bt.update({'status': 'ACCEPTED_OOS', 'configId': ch['configId'], 'tuning': {k: ov[k] for k in TUNING_KEYS if k in ov},
                   'marketModel': {k: ov[k] for k in REGIME_TUNING_KEYS if k in ov}, 'validation': ch['validation'], 'test': ch['test']})
    else:
        bt.update({'status': 'NOT_RECOMMENDED', 'tuning': {}, 'marketModel': {}})
    paths['best_tuning'] = write_json(run_dir / 'best_tuning.json', bt)
    qsym, ir, cr = dataset.quote_symbol, inc['row'], chal['row'] if chal else None
    sc, ora, attr = sweep_out['staticControls'], diagnostics['oracle'], diagnostics['oosAttribution']
    o01, o02, o03, o04, o07 = (diagnostics[k] for k in ('o01PathModel', 'o02RegimeDetection', 'o03O05FeeForecast', 'o04O06ActionsAndRejections', 'o07SwapMarkout'))
    js = lambda o: json.dumps(o, ensure_ascii=False)
    lines = [
        f"# Meteora DLMM A100 数学模型可行性与诊断报告\n\n- **Pool**: `{dataset.pool}` ({qsym}, binStep={dataset.bin_step}) | **Study**: `{dataset.study}`",
        f"- **Backend**: `{sweep_out['deviceInfo']['backend']}` | Configs: {sweep_out['totalScreened']} | Capital: `{entry}` {initial_quote_y} {qsym}",
        f"\n## 1. 核心可行性结论\n\n- **`{verdict['verdictCode']}`** — {verdict['verdictTitleZh']} (`{verdict['confidence']}`)",
        *(f'- {r}' for r in verdict['recommendations']),
        f"\n## 2. 数据审计与样本切分\n\n- Snapshots: **{audit['snapshotCount']}** ({audit['segmentCount']} segs, cov={audit['estimatedCoverageRatio']:.1%}, swaps={audit['decodedSwapCount']})",
        *(f"- **{lbl}**: {splits[k]['snapshotCount']} ({splits[k]['startUtc']} -> {splits[k]['endUtc']})" for lbl, k in (('Train', 'train'), ('Validation', 'validation'), ('Frozen Test', 'test'))),
        '\n## 3. 核心策略对比矩阵（样本外 Val / Test）\n\n| 策略 | Val Alpha | Val MaxDD | Test Alpha | Test MaxDD | Test Fee | Test Cost | Active LP% | InRange% |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|',
        *(_row_md(lbl, sc[k]['validation'], sc[k]['test']) for lbl, k in (('NO_LP / HODL', 'no_lp'), ('Static Spot', 'spot'), ('Static Curve', 'curve'), ('Static Bid-Ask', 'bid_ask'))),
        _row_md('Incumbent Adaptive', ir['validation'], ir['test']),
        _row_md(f"Best Tuned (#{cr['configId']})", cr['validation'], cr['test']) if cr else '| Best Tuned | 未选出 | - | - | - | - | - | - | - |',
        *([f"\n> **Oracle OOS**: static **{ora['staticOracleAlphaPct']:+.4f}%**, dynamic **{ora['dynamicOracleAlphaPct']:+.4f}%**"] if ora.get('available') else []),
        f"\n## 4. 样本外收益归因\n\n- GrossFee=`{attr['grossFeeY']:+.6f}` | IL=`{attr['ilInventoryY']:+.6f}` | Cost=`{attr['costY']:.6f}` | NetAlpha=`{attr['netAlphaY']:+.6f}` {qsym}",
        '\n## 5. O01–O07 算法消融与瓶颈定位\n\n| 编号 | 指标 |\n|---|---|',
        f"| O01 | syn `{_fmt(o01.get('synthetic5PathOosAlphaPct'), '%')}` vs emp `{_fmt(o01.get('empiricalOosAlphaPct'), '%')}` (gain `{_fmt(o01.get('empiricalGainPct'), '%')}`) |",
        f"| O02 | switches `{o02.get('regimeSwitches')}`, dist `{js(o02.get('byRegime'))}` |",
        f"| O03/O05 | n={o03.get('sampleCount')}, pred `{o03.get('meanPredictedFeeY')}`, real `{o03.get('meanRealizedFeeY')}`, bias `{o03.get('biasRatio')}` |",
        f"| O04/O06 | actions `{js(o04.get('actionCounts'))}`, rej `{js(o04.get('topRejectionReasons'))}` |",
        f"| O07 | bid `{o07.get('lpBidMeanMarkoutBps')} bps` (n={o07.get('lpBidCount')}), ask `{o07.get('lpAskMeanMarkoutBps')} bps` (n={o07.get('lpAskCount')}) |",
        f"\n## 6. 参数产出\n\n- best_tuning.json (`{bt['status']}`), run.log, events.jsonl",
    ]
    p_md = run_dir / 'feasibility_report.md'
    p_md.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    paths['feasibility_report'] = p_md
    return paths
