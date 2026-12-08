from __future__ import annotations; from collections import defaultdict; from datetime import datetime, timezone; import hashlib; import json
from pathlib import Path; from typing import Any; import pandas as pd; import config; HISTORY_FILE = 'history.jsonl'
LEARNING_REPORT = 'learning_report.md'
_SNAP_KEYS = ('NUM_BINS', 'SHAPE', 'REBALANCE_THRESHOLD', 'MIN_CANDLES_BETWEEN_REBALANCE', 'MA_WINDOW', 'VOLATILITY_WINDOW', 'INITIAL_CAPITAL')
def record_primary_metric_name(record: dict[str, Any]) -> str:
    return config.primary_metric_name(record.get('metrics', {}))
def record_primary_metric_value(record: dict[str, Any]) -> float:
    return config.primary_metric_value(record.get('metrics', {}))
def record_eval_mode(record: dict[str, Any]) -> str:
    return record.get('metrics', {}).get('eval_mode', record.get('run_config', {}).get('eval_mode', 'split'))
def strategy_snapshot(strategy_module) -> dict[str, Any]:
    return {k: v for k in _SNAP_KEYS if hasattr(strategy_module, k) and (isinstance((v := getattr(strategy_module, k)), (int, float, str, bool)) or v is None)}
def strategy_signature(source: str) -> str:
    return hashlib.sha256(source.encode('utf-8')).hexdigest()[:12]
def summarize_market_regime(candles: pd.DataFrame) -> dict[str, Any]:
    if candles.empty:
        return {}
    closes = pd.to_numeric(candles['close'], errors='coerce')
    highs, lows = (pd.to_numeric(candles['high'], errors='coerce'), pd.to_numeric(candles['low'], errors='coerce')); returns = closes.pct_change().dropna()
    intrabar = ((highs - lows) / closes.replace(0, pd.NA) * 100.0).dropna(); avg_vol = vol_cv = None
    if 'volume' in candles.columns and (not (vol := pd.to_numeric(candles['volume'], errors='coerce').dropna()).empty):
        avg_vol = float(vol.mean())
        if avg_vol != 0.0:
            vol_cv = float(vol.std(ddof=0) / avg_vol)
    ret_pct = float((closes.iloc[-1] / closes.iloc[0] - 1.0) * 100.0) if len(closes) > 1 and float(closes.iloc[0]) != 0.0 else 0.0
    rvol = float(returns.std(ddof=0) * 100.0) if not returns.empty else 0.0
    return {'candles': int(len(candles)), 'close_return_pct': round(ret_pct, 4), 'realized_vol_pct': round(rvol, 4), 'avg_intrabar_range_pct': round(float(intrabar.mean()) if not intrabar.empty else 0.0, 4), 'avg_volume': round(avg_vol, 4) if avg_vol is not None else None, 'volume_cv': round(vol_cv, 4) if vol_cv is not None else None, 'trend': 'uptrend' if ret_pct > 2.0 else 'downtrend' if ret_pct < -2.0 else 'range', 'volatility_regime': 'high' if rvol > 1.5 else 'medium' if rvol > 0.6 else 'low'}
def append_history(record: dict[str, Any]) -> Path:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True); p = config.EXPERIMENTS_DIR / HISTORY_FILE
    with p.open('a', encoding='utf-8') as f:
        f.write(json.dumps(record, default=str) + '\n')
    return p
def load_history() -> list[dict[str, Any]]:
    p = config.EXPERIMENTS_DIR / HISTORY_FILE
    if not p.exists():
        return []
    out = []
    for line in p.read_text(encoding='utf-8').splitlines():
        if line.strip():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out
def build_experiment_record(run_id: str, pool_address: str, pool_config, run_config: dict[str, Any], label: str, metrics: dict[str, Any], strategy_source: str, strategy_params: dict[str, Any], split_candles: pd.DataFrame, benchmark: dict[str, Any] | None, result_file: Path) -> dict[str, Any]:
    return {'recorded_at': datetime.now(timezone.utc).isoformat(), 'run_id': run_id, 'pool_address': pool_address, 'pool_name': getattr(pool_config, 'name', 'Unknown'), 'pool_bin_step_bps': getattr(pool_config, 'bin_step_bps', None), 'pool_base_fee_pct': getattr(pool_config, 'base_fee_pct', None), 'pool_protocol_fee_pct': getattr(pool_config, 'protocol_fee_pct', None), 'run_config': run_config or {}, 'label': label.strip().lower(), 'metrics': metrics, 'strategy_params': strategy_params, 'strategy_signature': strategy_signature(strategy_source), 'market_regime': summarize_market_regime(split_candles), 'benchmark': benchmark or {}, 'result_file': str(result_file)}
def render_learning_report(pool_address: str) -> Path:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True); pool_records = [r for r in load_history() if r.get('pool_address') == pool_address]
    report_path = config.EXPERIMENTS_DIR / LEARNING_REPORT
    lines = ['# Experiment Learning Report', '', f'Pool: `{pool_address}`', f"Updated: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')}", '']
    if not pool_records:
        report_path.write_text('\n'.join([*lines, 'No experiment history yet for this pool.', '', 'Run `uv run backtest.py --split both` to start building memory.']) + '\n', encoding='utf-8')
        return report_path
    val_records = [r for r in pool_records if r.get('label') in {'val', 'validation set'}]
    train_records = [r for r in pool_records if r.get('label') in {'train', 'train set'}]; last_cfg = pool_records[-1].get('run_config', {})
    cur_mode, cur_obj = (last_cfg.get('eval_mode', 'split'), last_cfg.get('eval_objective', 'net_pnl_pct'))
    display_val = [r for r in val_records if record_eval_mode(r) == cur_mode and (cur_mode != 'rolling' or r.get('metrics', {}).get('rolling_objective', cur_obj) == cur_obj)] or val_records
    lines.extend(['## Memory Snapshot', '', f"- Horizon mode: {last_cfg.get('horizon_mode', 'unknown')}", f"- Timeframe: {last_cfg.get('timeframe', 'unknown')}", f'- Eval mode: {cur_mode}', f'- Eval objective: {cur_obj}', f'- Validation records: {len(val_records)}', f'- Train records: {len(train_records)}', f"- Unique strategy signatures: {len({r['strategy_signature'] for r in pool_records})}", ''])
    if display_val:
        best = max(display_val, key=record_primary_metric_value); bm = best.get('metrics', {})
        lines.extend(['## Best Validation Run', '', f'- {record_primary_metric_name(best)}: {record_primary_metric_value(best):+.4f}%', f"- net_apr: {bm.get('net_apr', 0.0):+.2f}%", f"- time_in_range_pct: {bm.get('time_in_range_pct', 0.0):.2f}%", f"- num_rebalances: {bm.get('num_rebalances', 0)}", f"- strategy params: `{json.dumps(best.get('strategy_params', {}), sort_keys=True)}`", ''])
        if bm.get('eval_mode') == 'rolling':
            lines.extend([f"- median_net_pnl_pct: {bm.get('median_net_pnl_pct', 0.0):+.4f}%", f"- p25_net_pnl_pct: {bm.get('p25_net_pnl_pct', 0.0):+.4f}%", f"- worst_net_pnl_pct: {bm.get('worst_net_pnl_pct', 0.0):+.4f}%", f"- latest_window_net_pnl_pct: {bm.get('latest_window_net_pnl_pct', 0.0):+.4f}%", f"- win_rate_pct: {bm.get('win_rate_pct', 0.0):.2f}%", f"- window_count: {bm.get('window_count', 0)}", ''])
        grouped: dict[str, list[float]] = defaultdict(list)
        for r in display_val:
            grouped[r.get('strategy_params', {}).get('SHAPE', 'unknown')].append(record_primary_metric_value(r))
        lines.extend(['## What Has Worked So Far', ''])
        for shape, vals in sorted(grouped.items(), key=lambda kv: sum(kv[1]) / len(kv[1]), reverse=True):
            lines.append(f'- Shape `{shape}`: {len(vals)} val runs, avg {record_primary_metric_name(display_val[-1])} {sum(vals) / len(vals):+.4f}%')
        lines.extend(['', '## Recent Validation Runs', '']); recent = sorted(display_val, key=lambda r: r.get('recorded_at', ''), reverse=True)[:5]
        for r in recent:
            p, reg, m = (r.get('strategy_params', {}), r.get('market_regime', {}), r.get('metrics', {}))
            lines.append(f"- {r.get('recorded_at', 'unknown')}: {record_primary_metric_name(r)} {record_primary_metric_value(r):+.4f}%, shape={p.get('SHAPE')}, bins={p.get('NUM_BINS')}, rebalance={p.get('REBALANCE_THRESHOLD')}, cooldown={p.get('MIN_CANDLES_BETWEEN_REBALANCE')}, trend={reg.get('trend')}, vol={reg.get('volatility_regime')}")
            if m.get('eval_mode') == 'rolling':
                lines.append(f"  median={m.get('median_net_pnl_pct', 0.0):+.4f}%, p25={m.get('p25_net_pnl_pct', 0.0):+.4f}%, worst={m.get('worst_net_pnl_pct', 0.0):+.4f}%, win_rate={m.get('win_rate_pct', 0.0):.1f}%")
        lines.append('')
        if (bm_ctx := recent[0].get('benchmark', {})):
            lines.extend(['## Current Benchmark Context', '', f"- LPers analyzed: {bm_ctx.get('total_lpers_analyzed', 0)}", f"- Profitable LPers: {bm_ctx.get('profitable_lpers', 0)}", f"- Best LP APR: {bm_ctx.get('best_lp_apr', 0):.2f}%", f"- Median LP APR: {bm_ctx.get('top_lp_median_apr', 0):.2f}%", ''])
    report_path.write_text('\n'.join(lines) + '\n', encoding='utf-8'); return report_path
