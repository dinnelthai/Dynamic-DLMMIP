from __future__ import annotations
import hashlib, pandas as pd, config
from datetime import datetime, timezone
HISTORY_FILE, LEARNING_REPORT = 'history.jsonl', 'learning_report.md'
_SNAP = ('NUM_BINS', 'SHAPE', 'REBALANCE_THRESHOLD', 'MIN_CANDLES_BETWEEN_REBALANCE',
         'MA_WINDOW', 'VOLATILITY_WINDOW', 'INITIAL_CAPITAL')
record_primary_metric_name = lambda r: config.primary_metric_name(r.get('metrics', {}))
record_primary_metric_value = lambda r: config.primary_metric_value(r.get('metrics', {}))
record_eval_mode = lambda r: r.get('metrics', {}).get('eval_mode', r.get('run_config', {}).get('eval_mode', 'split'))
strategy_snapshot = lambda m: {k: v for k in _SNAP if hasattr(m, k)
  and (isinstance((v := getattr(m, k)), (int, float, str, bool)) or v is None)}
strategy_signature = lambda src: hashlib.sha256(src.encode('utf-8')).hexdigest()[:12]
append_history = lambda rec: config.append_jsonl(config.EXPERIMENTS_DIR / HISTORY_FILE, rec)
load_history = lambda: [config.json.loads(ln) for ln in (config.EXPERIMENTS_DIR / HISTORY_FILE).read_text(
  'utf-8').splitlines() if ln.strip() and not ln.lstrip().startswith('#')] if (
  config.EXPERIMENTS_DIR / HISTORY_FILE).exists() else []
def summarize_market_regime(candles: pd.DataFrame) -> dict:
  if candles.empty: return {}
  c, h, l = [pd.to_numeric(candles[k], errors='coerce') for k in ('close', 'high', 'low')]
  ret, intra = c.pct_change().dropna(), ((h - l) / c.replace(0, pd.NA) * 100.0).dropna()
  vol = pd.to_numeric(candles['volume'], errors='coerce').dropna() if 'volume' in candles.columns else None
  av = float(vol.mean()) if vol is not None and not vol.empty else None
  rp = float((c.iloc[-1] / c.iloc[0] - 1.0) * 100.0) if len(c) > 1 and float(c.iloc[0]) != 0.0 else 0.0
  rv = float(ret.std(ddof=0) * 100.0) if not ret.empty else 0.0
  return {'candles': int(len(candles)), 'close_return_pct': round(rp, 4), 'realized_vol_pct': round(rv, 4),
    'avg_intrabar_range_pct': round(float(intra.mean()) if not intra.empty else 0.0, 4),
    'avg_volume': round(av, 4) if av is not None else None,
    'volume_cv': round(float(vol.std(ddof=0) / av), 4) if av else None,
    'trend': 'uptrend' if rp > 2.0 else 'downtrend' if rp < -2.0 else 'range',
    'volatility_regime': 'high' if rv > 1.5 else 'medium' if rv > 0.6 else 'low'}
build_experiment_record = lambda run_id, pool_address, pool_config, run_config, label, metrics, \
  strategy_source, strategy_params, split_candles, benchmark, result_file: {
  'recorded_at': datetime.now(timezone.utc).isoformat(), 'run_id': run_id, 'pool_address': pool_address,
  'pool_name': getattr(pool_config, 'name', 'Unknown'), 'pool_bin_step_bps': getattr(pool_config, 'bin_step_bps', None),
  'pool_base_fee_pct': getattr(pool_config, 'base_fee_pct', None),
  'pool_protocol_fee_pct': getattr(pool_config, 'protocol_fee_pct', None), 'run_config': run_config or {},
  'label': label.strip().lower(), 'metrics': metrics, 'strategy_params': strategy_params,
  'strategy_signature': strategy_signature(strategy_source), 'market_regime': summarize_market_regime(split_candles),
  'benchmark': benchmark or {}, 'result_file': str(result_file)}
def render_learning_report(pool_address: str) -> config.Path:
  config.EXPERIMENTS_DIR.mkdir(exist_ok=True)
  recs = [r for r in load_history() if r.get('pool_address') == pool_address]
  vals = [r for r in recs if r.get('label') in {'val', 'validation set'}]
  lines = ['# Experiment Learning Report', f'Pool: `{pool_address}`'] + ([
    f'- Records: {len(recs)} (val: {len(vals)})',
    f'- Best {record_primary_metric_name(b)}: {record_primary_metric_value(b):+.4f}%'
  ] if vals and (b := max(vals, key=record_primary_metric_value)) else ['No validation experiment history yet.'])
  (rp := config.EXPERIMENTS_DIR / LEARNING_REPORT).write_text('\n'.join(lines) + '\n', encoding='utf-8')
  return rp
