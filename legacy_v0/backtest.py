from __future__ import annotations; import argparse; from datetime import datetime; import importlib; import json; from pathlib import Path; import time
from uuid import uuid4; from tabulate import tabulate; import config; from config import primary_metric_name, primary_metric_value; import memory
from prepare import aggregate_window_metrics, compute_metrics, generate_rolling_windows, get_pool_runtime_config, load_data, split_data
from simulator import PoolConfig, run_backtest
def parse_args(argv: list[str] | None=None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description='Run DLMM backtests.'); ap.add_argument('--pool', default=config.DEFAULT_POOL)
    ap.add_argument('--horizon', default=config.HORIZON_MODE); ap.add_argument('--split', default='both', choices=['train', 'val', 'both'])
    ap.add_argument('--eval-mode', default=config.DEFAULT_EVAL_MODE, choices=['split', 'rolling'])
    ap.add_argument('--window-hours', type=float, default=None); ap.add_argument('--start-every-hours', type=float, default=None)
    ap.add_argument('--objective', default=config.DEFAULT_EVAL_OBJECTIVE, choices=['balanced', 'median', 'mean', 'worst']); return ap.parse_args(argv)
def make_pool_config(pool_info: dict) -> PoolConfig:
    rt = get_pool_runtime_config(pool_info)
    return PoolConfig(bin_step_bps=rt['bin_step'], base_fee_pct=rt['base_fee_pct'], protocol_fee_pct=rt['protocol_fee_pct'], name=rt['name'])
def run_single_path(candles, pool_config: PoolConfig, strategy_fn, capital: float=1000.0):
    import strategy as strat_module
    if hasattr(strat_module, 'reset'):
        strat_module.reset()
    raw = run_backtest(candles=candles, pool=pool_config, strategy_fn=strategy_fn, initial_capital=capital); m = compute_metrics(raw)
    m.setdefault('eval_mode', 'split'); m.setdefault('primary_metric_name', 'net_pnl_pct'); m.setdefault('primary_metric_value', m['net_pnl_pct'])
    return (m, raw)
def run_rolling_windows(candles, pool_config: PoolConfig, strategy_fn, timeframe: str, capital: float, window_hours: float, step_hours: float, objective: str):
    windows = generate_rolling_windows(candles, timeframe, window_hours, step_hours)
    if not windows:
        raise ValueError(f'Not enough candles for rolling {window_hours:g}h window at {timeframe} ({len(candles)} candles).')
    summaries = []
    for idx, (s_i, e_i) in enumerate(windows, 1):
        wc = candles.iloc[s_i:e_i].reset_index(drop=True); m, raw = run_single_path(wc, pool_config, strategy_fn, capital=capital)
        summaries.append({'window_index': idx, 'start_idx': s_i, 'end_idx': e_i, 'start_timestamp': str(wc.iloc[0]['timestamp']) if 'timestamp' in wc.columns else str(s_i), 'end_timestamp': str(wc.iloc[-1]['timestamp']) if 'timestamp' in wc.columns else str(e_i), 'metrics': m, 'num_rebalances': raw.get('num_rebalances', 0)})
    agg = aggregate_window_metrics([w['metrics'] for w in summaries], objective=objective, window_hours=window_hours, step_hours=step_hours)
    return (agg, {'evaluation': {'mode': 'rolling', 'objective': objective, 'window_hours': float(window_hours), 'step_hours': float(step_hours), 'window_count': len(summaries)}, 'rolling_windows': summaries, 'rebalance_log': []})
def render_rows(metrics: dict) -> list[list[object]]:
    if metrics.get('eval_mode') == 'rolling':
        return [['Primary Score', f'{primary_metric_value(metrics):+.4f}%'], ['Objective', metrics.get('rolling_objective', 'balanced')], ['Windows', metrics.get('window_count', 0)], ['Window Hours', metrics.get('window_hours', 0)], ['Start Every', f"{metrics.get('step_hours', 0)}h"], ['Median Net P&L (%)', f"{metrics.get('median_net_pnl_pct', 0.0):+.4f}%"], ['Average Net P&L (%)', f"{metrics.get('avg_net_pnl_pct', 0.0):+.4f}%"], ['P25 Net P&L (%)', f"{metrics.get('p25_net_pnl_pct', 0.0):+.4f}%"], ['Worst Net P&L (%)', f"{metrics.get('worst_net_pnl_pct', 0.0):+.4f}%"], ['Latest Window (%)', f"{metrics.get('latest_window_net_pnl_pct', 0.0):+.4f}%"], ['Win Rate', f"{metrics.get('win_rate_pct', 0.0):.1f}%"], ['Average APR', f"{metrics.get('net_apr', 0.0):.1f}%"], ['Average Time in Range', f"{metrics.get('avg_time_in_range_pct', 0.0):.1f}%"], ['Average Rebalances', metrics.get('avg_num_rebalances', 0.0)], ['Average Portfolio', f"${metrics.get('final_portfolio_value_usd', 0.0):.2f}"]]
    return [['Net P&L (USD)', f"${metrics['net_pnl_usd']:+.4f}"], ['Net P&L (%)', f"{metrics['net_pnl_pct']:+.4f}%"], ['Total Fees', f"${metrics['total_fees_usd']:.4f}"], ['Total IL', f"${metrics['total_il_usd']:.4f}"], ['Gross APR', f"{metrics['gross_apr']:.1f}%"], ['Net APR', f"{metrics['net_apr']:.1f}%"], ['Rebalances', metrics['num_rebalances']], ['Time in Range', f"{metrics['time_in_range_pct']:.1f}%"], ['Fee/Rebalance', f"${metrics['fee_per_rebalance']:.4f}"], ['Final Portfolio', f"${metrics['final_portfolio_value_usd']:.2f}"]]
def run_one(candles, pool_config: PoolConfig, strategy_fn, label: str, eval_config: dict, capital: float=1000.0):
    t0 = time.time()
    m, raw = run_rolling_windows(candles, pool_config, strategy_fn, eval_config['timeframe'], capital, eval_config['window_hours'], eval_config['step_hours'], eval_config['objective']) if eval_config['mode'] == 'rolling' else run_single_path(candles, pool_config, strategy_fn, capital=capital)
    print(f"\n{'=' * 60}\n  {label}\n{'=' * 60}"); print(tabulate(render_rows(m) + [['Backtest Time', f'{time.time() - t0:.2f}s']], tablefmt='simple'))
    return (m, raw)
def print_benchmark_comparison(metrics: dict, lper_features: dict) -> None:
    if not lper_features:
        return
    your_apr = metrics.get('net_apr', 0.0); rows = []
    for key, title, beat in (('best_lp_apr', 'Best LP APR', ('✓ BEATING', '✗ BEHIND')), ('top_lp_median_apr', 'Median LP APR', ('✓', '✗'))):
        if (val := lper_features.get(key)) is not None:
            d = your_apr - val; rows.append([title, f'{val:.1f}%', f'{your_apr:.1f}%', f'{d:+.1f}%', beat[0] if d > 0 else beat[1]])
    for key, title, fmt in (('top_lp_median_win_rate', 'Median Win Rate', '{:.1f}%'), ('best_lp_win_rate', 'Best Win Rate', '{:.1f}%'), ('top_lp_median_avg_age_hour', 'Median Hold (hrs)', '{:.1f}'), ('best_lp_positions', 'Best LP Positions', '{}')):
        if (val := lper_features.get(key)) is not None:
            rows.append([title, fmt.format(val), '—', '—', ''])
    rows.extend([['LPers Analyzed', str(lper_features.get('total_lpers_analyzed', 0)), '—', '—', ''], ['Profitable LPers', str(lper_features.get('profitable_lpers', 0)), '—', '—', '']])
    print(f"\n{'─' * 60}\n  BENCHMARK COMPARISON (vs Top LPers)\n{'─' * 60}")
    print(tabulate(rows, headers=['Metric', 'Benchmark', 'You', 'Delta', ''], tablefmt='simple'))
def save_results(metrics: dict, raw_results: dict, label: str, run_id: str, pool_address: str, pool_config: PoolConfig, run_config: dict, split_candles, strategy_module, lper_features: dict | None=None) -> Path:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True); result_file = config.EXPERIMENTS_DIR / f'{run_id}_{label}.json'
    strat_path = Path(__file__).parent / 'strategy.py'; source = strat_path.read_text(encoding='utf-8') if strat_path.exists() else ''
    params = memory.strategy_snapshot(strategy_module)
    entry = {'timestamp': run_id, 'research_scope': 'LEGACY_EXPLORATORY_NOT_OUT_OF_SAMPLE', 'run_id': run_id, 'pool_address': pool_address, 'pool_name': pool_config.name, 'label': label, 'metrics': metrics, 'strategy_params': params, 'strategy_source': source, 'benchmark': lper_features or {}, 'market_regime': memory.summarize_market_regime(split_candles), 'evaluation': raw_results.get('evaluation', {}), 'rebalance_log': raw_results.get('rebalance_log', [])}
    if raw_results.get('rolling_windows'):
        entry['rolling_windows'] = raw_results['rolling_windows']
    result_file.write_text(json.dumps(entry, indent=2, default=str), encoding='utf-8')
    memory.append_history(memory.build_experiment_record(run_id, pool_address, pool_config, run_config, label, metrics, source, params, split_candles, lper_features, result_file))
    return result_file
def main() -> None:
    print('LEGACY_CANDLE_HEURISTIC: research only; not protocol-accurate LP or realized PnL.'); args = parse_args()
    pool_info, candles, _, lper_features, _, _, run_config = load_data(args.pool); hz = config.resolve_horizon_settings(args.horizon)
    rc = {**(run_config or {}), 'horizon_mode': config.normalize_horizon_mode(args.horizon), 'eval_mode': args.eval_mode, 'eval_objective': args.objective, 'eval_window_hours': float(args.window_hours if args.window_hours is not None else hz['eval_window_hours']), 'eval_step_hours': float(args.start_every_hours if args.start_every_hours is not None else hz['eval_step_hours'])}
    rc.setdefault('timeframe', hz['timeframe'])
    pool_cfg, run_id = (make_pool_config(pool_info), datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + uuid4().hex[:12]); train, val = split_data(candles)
    import strategy; importlib.reload(strategy); strategy.set_benchmark({}) if hasattr(strategy, 'set_benchmark') else setattr(strategy, 'BENCHMARK', {})
    if hasattr(strategy, 'set_runtime_context'):
        strategy.set_runtime_context(rc)
    ev_cfg = {'mode': args.eval_mode, 'timeframe': rc['timeframe'], 'window_hours': rc['eval_window_hours'], 'step_hours': rc['eval_step_hours'], 'objective': rc['eval_objective']}
    if args.split in ('train', 'both'):
        tm, tr = run_one(train, pool_cfg, strategy.strategy, 'TRAIN SET', ev_cfg, capital=strategy.INITIAL_CAPITAL)
        save_results(tm, tr, 'train', run_id, args.pool, pool_cfg, rc, train, strategy, lper_features)
    if args.split in ('val', 'both'):
        vm, vr = run_one(val, pool_cfg, strategy.strategy, 'VALIDATION SET', ev_cfg, capital=strategy.INITIAL_CAPITAL)
        save_results(vm, vr, 'val', run_id, args.pool, pool_cfg, rc, val, strategy, lper_features); print_benchmark_comparison(vm, lper_features)
        memory.render_learning_report(args.pool)
        print(f"\n{'=' * 60}\n  >>> PRIMARY METRIC ({primary_metric_name(vm)}): {primary_metric_value(vm):+.4f}% <<<\n{'=' * 60}")
    else:
        memory.render_learning_report(args.pool)
if __name__ == '__main__':
    main()
