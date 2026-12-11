from __future__ import annotations
import importlib, time, config, memory, prepare
from datetime import datetime
from uuid import uuid4
from tabulate import tabulate
from simulator import PoolConfig, run_backtest
parse_args = lambda argv=None: config.cli_parse(
  'Run DLMM backtests.', (('--split', {'default': 'both', 'choices': ['train', 'val', 'both']}),), argv)
make_pool_config = lambda pi: (lambda r: PoolConfig(
  r['bin_step'], r['base_fee_pct'], r['protocol_fee_pct'], r['name']))(prepare.get_pool_runtime_config(pi))
def run_single_path(c, pc: PoolConfig, fn, cap: float = 1000.0):
  import strategy as sm
  if hasattr(sm, 'reset'): sm.reset()
  m = prepare.compute_metrics(raw := run_backtest(c, pc, fn, initial_capital=cap))
  return {**m, 'eval_mode': m.get('eval_mode', 'split'), 'primary_metric_name': config.primary_metric_name(m),
          'primary_metric_value': m.get('primary_metric_value', m['net_pnl_pct'])}, raw
def run_rolling_windows(c, pc: PoolConfig, fn, tf: str, cap: float, wh: float, sh: float, obj: str):
  if not (wins := prepare.generate_rolling_windows(c, tf, wh, sh)): raise ValueError(f'Too few candles for {wh:g}h')
  sums = [{'window_index': i, 'start_idx': s, 'end_idx': e, 'metrics': m,
    'start_timestamp': str(wc.iloc[0]['timestamp']) if 'timestamp' in wc.columns else str(s),
    'end_timestamp': str(wc.iloc[-1]['timestamp']) if 'timestamp' in wc.columns else str(e),
    'num_rebalances': raw.get('num_rebalances', 0)} for i, (s, e) in enumerate(wins, 1)
    for wc in (c.iloc[s:e].reset_index(drop=True),) for m, raw in (run_single_path(wc, pc, fn, cap),)]
  return prepare.aggregate_window_metrics([w['metrics'] for w in sums], obj, wh, sh), {
    'evaluation': {'mode': 'rolling', 'objective': obj, 'window_hours': float(wh), 'step_hours': float(sh),
                   'window_count': len(sums)}, 'rolling_windows': sums, 'rebalance_log': []}
def run_one(c, pc: PoolConfig, fn, lbl: str, ev: dict, cap: float = 1000.0):
  t0 = time.time()
  m, raw = (run_rolling_windows(c, pc, fn, ev['timeframe'], cap, ev['window_hours'], ev['step_hours'], ev['objective'])
            if ev['mode'] == 'rolling' else run_single_path(c, pc, fn, cap))
  print(f"\n=== {lbl} ({time.time() - t0:.2f}s) ===\n" + tabulate([[k, v] for k, v in m.items()], tablefmt='simple'))
  return m, raw
def save_results(m, raw, lbl, rid, pa, pc, rc, sc, sm, lpf=None):
  config.EXPERIMENTS_DIR.mkdir(exist_ok=True)
  rf, sp = config.EXPERIMENTS_DIR / f'{rid}_{lbl}.json', config.Path(__file__).parent / 'strategy.py'
  src, params = sp.read_text('utf-8') if sp.exists() else '', memory.strategy_snapshot(sm)
  rec = memory.build_experiment_record(rid, pa, pc, rc, lbl, m, src, params, sc, lpf, rf)
  config.write_json(rf, {**rec, 'timestamp': rid, 'research_scope': 'LEGACY_EXPLORATORY_NOT_OUT_OF_SAMPLE',
    'strategy_source': src, 'evaluation': raw.get('evaluation', {}), 'rebalance_log': raw.get('rebalance_log', []),
    **({'rolling_windows': raw['rolling_windows']} if raw.get('rolling_windows') else {})})
  memory.append_history(rec)
  return rf
def main() -> None:
  args = parse_args()
  pi, candles, _, lpf, _, _, rcfg = prepare.load_data(args.pool)
  hz, (tr, va) = config.resolve_horizon_settings(args.horizon), prepare.split_data(candles)
  rc = {**(rcfg or {}), 'horizon_mode': config.normalize_horizon_mode(args.horizon), 'eval_mode': args.eval_mode,
        'eval_objective': args.objective, 'eval_window_hours': float(args.window_hours or hz['eval_window_hours']),
        'eval_step_hours': float(args.start_every_hours or hz['eval_step_hours'])}
  rc.setdefault('timeframe', hz['timeframe'])
  pc, rid = make_pool_config(pi), datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + uuid4().hex[:12]
  import strategy
  importlib.reload(strategy)
  strategy.set_benchmark({}) if hasattr(strategy, 'set_benchmark') else setattr(strategy, 'BENCHMARK', {})
  if hasattr(strategy, 'set_runtime_context'): strategy.set_runtime_context(rc)
  ev = {'mode': args.eval_mode, 'timeframe': rc['timeframe'], 'window_hours': rc['eval_window_hours'],
        'step_hours': rc['eval_step_hours'], 'objective': rc['eval_objective']}
  for sp_k, df_k, lbl in (('train', tr, 'TRAIN SET'), ('val', va, 'VALIDATION SET')):
    if args.split in (sp_k, 'both'):
      m, r = run_one(df_k, pc, strategy.strategy, lbl, ev, strategy.INITIAL_CAPITAL)
      save_results(m, r, sp_k, rid, args.pool, pc, rc, df_k, strategy, lpf)
      if sp_k == 'val':
        print(f">>> {config.primary_metric_name(m)}: {config.primary_metric_value(m):+.4f}% <<<")
  memory.render_learning_report(args.pool)
if __name__ == '__main__': main()
