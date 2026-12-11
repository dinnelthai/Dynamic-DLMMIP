from __future__ import annotations

import csv
import datetime as dt
import json
from pathlib import Path
from typing import Any
import uuid

from .engine import REGIME_TUNING_KEYS, TUNING_KEYS
from .warehouse import PoolDataset, PoolSegment


class RunLogger:
    def __init__(self, output_dir: Path) -> None:
        ts = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%d-%H%M%S')
        self.run_dir = Path(output_dir).expanduser() / f'run-{ts}-{uuid.uuid4().hex[:6]}'
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self._log_path, self._events_path = self.run_dir / 'run.log', self.run_dir / 'events.jsonl'

    def log(self, event_type: str, message: str, data: dict[str, Any] | None = None, echo: bool = True) -> None:
        now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
        line = f'[{now_iso}] [{event_type}] {message}'
        if echo:
            print(line, flush=True)
        with self._log_path.open('a', encoding='utf-8') as f:
            f.write(line + '\n')
        payload = {'ts': now_iso, 'event': event_type, 'message': message, 'data': data or {}}
        with self._events_path.open('a', encoding='utf-8') as f:
            f.write(json.dumps(payload, ensure_ascii=False) + '\n')


def _split_meta(segs: list[PoolSegment]) -> dict[str, Any]:
    if not segs:
        return {'segmentCount': 0, 'snapshotCount': 0, 'startUtc': None, 'endUtc': None}
    t0, t1 = min(s.start_t for s in segs), max(s.end_t for s in segs)
    return {'segmentCount': len(segs), 'snapshotCount': sum(len(s.snapshots) for s in segs), 'startT': t0, 'endT': t1,
            'startUtc': dt.datetime.fromtimestamp(t0, dt.timezone.utc).isoformat(),
            'endUtc': dt.datetime.fromtimestamp(t1, dt.timezone.utc).isoformat()}


def _fmt(val: Any, suffix: str = '') -> str:
    if val is None:
        return 'N/A'
    if isinstance(val, float):
        return f'{val:+.4f}{suffix}' if suffix == '%' else f'{val:.4f}{suffix}'
    return f'{val}{suffix}'

def _write_json(path: Path, payload: Any) -> Path:
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    return path

def _row_md(label: str, vd: dict[str, Any], td: dict[str, Any]) -> str:
    return (f"| {label} | {_fmt(vd.get('netAlphaPct'), '%')} | {_fmt(vd.get('maxDrawdownPct'), '%')} | "
            f"{_fmt(td.get('netAlphaPct'), '%')} | {_fmt(td.get('maxDrawdownPct'), '%')} | "
            f"{_fmt(td.get('grossFeeY'))} | {_fmt(td.get('costY'))} | "
            f"{_fmt(td.get('activeLpPct'), '%')} | {_fmt(td.get('timeInRangePct'), '%')} |")

def write_run_artifacts(
    run_dir: Path, dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment],
    test_segs: list[PoolSegment], sweep_out: dict[str, Any], diagnostics: dict[str, Any],
    verdict: dict[str, Any], entry: str, initial_quote_y: float,
) -> dict[str, Path]:
    splits = {'train': _split_meta(train_segs), 'validation': _split_meta(val_segs), 'test': _split_meta(test_segs)}
    audit = {**dataset.audit, 'splits': splits,
             'experimentConfig': {'entry': entry, 'initialQuoteCapital': initial_quote_y,
                                  'quoteSymbol': dataset.quote_symbol}}
    paths: dict[str, Path] = {'data_audit': _write_json(run_dir / 'data_audit.json', audit)}
    v_by_id = {r['configId']: r for r in sweep_out['verifiedRows']}
    csv_rows = [{
        'configId': sr['configId'], 'isIncumbent': sr['isIncumbent'],
        'screenTrainAlphaPct': sr['screenTrainAlphaPct'],
        'screenTrainMaxDrawdownPct': sr['screenTrainMaxDrawdownPct'],
        'screenTrainActiveLpPct': sr['screenTrainActiveLpPct'], 'screenScore': sr['screenScore'],
        'exactTrainAlphaPct': vr['train']['netAlphaPct'] if vr else None,
        'exactValAlphaPct': vr['validation']['netAlphaPct'] if vr else None,
        'exactTestAlphaPct': (vr.get('test') or {}).get('netAlphaPct') if vr else None,
        'exactValMaxDrawdownPct': vr['validation']['maxDrawdownPct'] if vr else None,
        'exactTestMaxDrawdownPct': (vr.get('test') or {}).get('maxDrawdownPct') if vr else None,
        'exactTestScore': (vr.get('test') or {}).get('score') if vr else None,
        'overridesJson': json.dumps(sr['overrides'], sort_keys=True),
    } for sr in sweep_out['screenRows'] for vr in (v_by_id.get(sr['configId']),)]
    p_csv = run_dir / 'sweep_results.csv'
    with p_csv.open('w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=list(csv_rows[0]) if csv_rows else ['configId'])
        w.writeheader()
        w.writerows(csv_rows)
    paths['sweep_csv'] = p_csv
    sw_keys = ('deviceInfo', 'timingMs', 'totalScreened', 'verifiedRows', 'staticControls')
    paths['sweep_json'] = _write_json(run_dir / 'sweep_results.json', {k: sweep_out[k] for k in sw_keys})
    paths['ablation_diagnostics'] = _write_json(run_dir / 'ablation_diagnostics.json',
                                                {'verdict': verdict, **diagnostics})
    chal, inc = sweep_out['challenger'], sweep_out['incumbent']
    best_tuning: dict[str, Any] = {'schemaVersion': 1, 'verdictCode': verdict['verdictCode'],
                                   'pool': dataset.pool, 'study': dataset.study}
    if verdict['verdictCode'] == 'PARAM_ADAPTATION_FEASIBLE':
        chosen = (chal or inc)['row']
        ov = chosen['overrides']
        best_tuning.update({
            'status': 'ACCEPTED_OOS', 'configId': chosen['configId'],
            'tuning': {k: ov[k] for k in TUNING_KEYS if k in ov},
            'marketModel': {k: ov[k] for k in REGIME_TUNING_KEYS if k in ov},
            'validation': chosen['validation'], 'test': chosen['test']})
    else:
        best_tuning.update({'status': 'NOT_RECOMMENDED', 'tuning': {}, 'marketModel': {}})
    paths['best_tuning'] = _write_json(run_dir / 'best_tuning.json', best_tuning)
    qsym, inc_row, chal_row = dataset.quote_symbol, inc['row'], chal['row'] if chal else None
    sc, oracle, attr = sweep_out['staticControls'], diagnostics['oracle'], diagnostics['oosAttribution']
    o01, o02, o03, o04, o07 = (diagnostics[k] for k in (
        'o01PathModel', 'o02RegimeDetection', 'o03O05FeeForecast', 'o04O06ActionsAndRejections', 'o07SwapMarkout'))
    sp_tr, sp_va, sp_te = splits['train'], splits['validation'], splits['test']
    chal_line = (_row_md(f"Best Tuned Adaptive (#{chal_row['configId']})", chal_row['validation'], chal_row['test'])
                 if chal_row is not None else
                 '| Best Tuned Adaptive | 未选出样本内优于默认参数的挑战者 | - | - | - | - | - | - | - |')
    lines = [
        '# Meteora DLMM A100 数学模型可行性与诊断报告', '',
        f'- **Pool**: `{dataset.pool}` ({qsym} 计价, binStep={dataset.bin_step})',
        f'- **Study**: `{dataset.study}`',
        f"- **计算后端**: `{sweep_out['deviceInfo']['backend']}` ({sweep_out['deviceInfo'].get('gpuName') or 'CPU'})",
        f"- **筛选配置数**: {sweep_out['totalScreened']} (GPU/向量化耗时 {sweep_out['timingMs']['gpuScreenMs']} ms, "
        f"整数精确复核耗时 {sweep_out['timingMs']['exactVerifyMs']} ms)",
        f'- **初始资金设定**: `{entry}` 模式，初始总值 {initial_quote_y} {qsym}', '',
        '## 1. 核心可行性结论', '',
        f"- **结论判定 (`verdictCode`)**: **`{verdict['verdictCode']}`**",
        f"- **结论说明**: {verdict['verdictTitleZh']}（置信度: `{verdict['confidence']}`）",
        *([f"- **定位瓶颈**: {', '.join(f'`{b}`' for b in verdict['primaryBottlenecks'])}"]
          if verdict['primaryBottlenecks'] else []),
        '', '**建议动作：**', *(f'- {rec}' for rec in verdict['recommendations']), '',
        '## 2. 数据审计与样本切分', '',
        f"- 有效快照总数: **{audit['snapshotCount']}**（连续段数: {audit['segmentCount']}，"
        f"中位间隔: {audit['medianSnapshotIntervalSec']}s，估计覆盖率: {audit['estimatedCoverageRatio']:.1%}）",
        f"- `feeStateJson` 链上费率覆盖率: {audit['feeStateCoverageRatio']:.1%}",
        f"- 已解码 Swap 数: {audit['decodedSwapCount']}（交易状态分布: "
        f"`{json.dumps(audit['txDecodeCounts'], ensure_ascii=False)}`）",
        f"- **Train**: {sp_tr['snapshotCount']} 快照 ({sp_tr['startUtc']} -> {sp_tr['endUtc']})",
        f"- **Validation**: {sp_va['snapshotCount']} 快照 ({sp_va['startUtc']} -> {sp_va['endUtc']})",
        f"- **Frozen Test**: {sp_te['snapshotCount']} 快照 ({sp_te['startUtc']} -> {sp_te['endUtc']})", '',
        '## 3. 核心策略对比矩阵（样本外 Val / Test）', '',
        '| 策略 / 对照组 | Val Net Alpha | Val MaxDD | Test Net Alpha | Test MaxDD | '
        'Test Gross Fee | Test Cost | Test Active LP% | Test Time-in-Range% |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
        _row_md('NO_LP / HODL', sc['no_lp']['validation'], sc['no_lp']['test']),
        _row_md('Static Spot', sc['spot']['validation'], sc['spot']['test']),
        _row_md('Static Curve', sc['curve']['validation'], sc['curve']['test']),
        _row_md('Static Bid-Ask', sc['bid_ask']['validation'], sc['bid_ask']['test']),
        _row_md('Incumbent Adaptive (默认参数)', inc_row['validation'], inc_row['test']),
        chal_line,
        *(['', f"> **事后经济上界（Oracle Upper Bound, OOS）**：固定区间最佳上界 Net Alpha = "
           f"**{oracle['staticOracleAlphaPct']:+.4f}%**；分段动态事后上界 Net Alpha = "
           f"**{oracle['dynamicOracleAlphaPct']:+.4f}%**（窗口 {oracle['windowSeconds']}s，"
           f"事后手续费 {oracle['dynamicOracleGrossFeeY']} {qsym}）。"] if oracle.get('available') else []),
        '', '## 4. 样本外收益归因拆解（Adaptive Focus 策略）', '',
        f"- **已观察手续费收入 (`Gross Fee`)**: `{attr['grossFeeY']:+.6f}` {qsym}",
        f"- **库存/无常损失净影响 (`IL & Inventory`)**: `{attr['ilInventoryY']:+.6f}` {qsym}",
        f"- **模拟操作成本 (`Operation Cost`)**: `{attr['costY']:.6f}` {qsym}",
        f"- **净超额收益 (`Net Alpha = Fee + IL - Cost`)**: `{attr['netAlphaY']:+.6f}` {qsym}", '',
        '## 5. O01–O07 算法消融与瓶颈定位', '',
        '| 诊断编号 | 维度 | 核心观测指标 |', '|---|---|---|',
        f"| **O01** | 路径概率模型 | 5 路径合成 Alpha: `{_fmt(o01.get('synthetic5PathOosAlphaPct'), '%')}` "
        f"vs 训练集经验分位路径 Alpha: `{_fmt(o01.get('empiricalOosAlphaPct'), '%')}` "
        f"(差值 `{_fmt(o01.get('empiricalGainPct'), '%')}`, 样本外对数波动 `{_fmt(o01.get('realizedHorizonLogVol'))}`) |",
        f"| **O02** | 市场状态识别 | OOS 状态切换次数: `{o02.get('regimeSwitches')}`；"
        f"分布: `{json.dumps(o02.get('byRegime'), ensure_ascii=False)}` |",
        f"| **O03/O05** | 成交与手续费预测 | 样本数 `{o03.get('sampleCount')}`, 预测均值 `{o03.get('meanPredictedFeeY')}` "
        f"vs 实测均值 `{o03.get('meanRealizedFeeY')}`, 偏差率 `{o03.get('biasRatio')}` |",
        f"| **O04/O06** | 候选分布与调仓门槛 | 动作计数: `{json.dumps(o04.get('actionCounts'), ensure_ascii=False)}`；"
        f"主要拒绝原因: `{json.dumps(o04.get('topRejectionReasons'), ensure_ascii=False)}` |",
        f"| **O07** | Swap 级逆向选择 (Markout) | 30s LP Bid Markout: `{o07.get('lpBidMeanMarkoutBps')} bps` "
        f"(n={o07.get('lpBidCount')}), LP Ask Markout: `{o07.get('lpAskMeanMarkoutBps')} bps` "
        f"(n={o07.get('lpAskCount')}) |",
        '', '## 6. 参数产出', '',
        f"- 导出的参数文件：[best_tuning.json](file://{(run_dir / 'best_tuning.json').resolve()})"
        f"（状态: `{best_tuning['status']}`）",
        f"- 完整日志：[run.log](file://{(run_dir / 'run.log').resolve()}) / "
        f"[events.jsonl](file://{(run_dir / 'events.jsonl').resolve()})"]
    p_md = run_dir / 'feasibility_report.md'
    p_md.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    paths['feasibility_report'] = p_md
    return paths
