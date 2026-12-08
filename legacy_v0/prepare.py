from __future__ import annotations; import argparse; from datetime import datetime, timezone; import json; import sys; import time; import numpy as np
import pandas as pd; import requests; import config
TIMEFRAME_SECONDS = {'5m': 300, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400, '12h': 43200, '24h': 86400}
def meteora_get(endpoint: str, params: dict | None=None) -> dict:
    time.sleep(config.METEORA_RATE_DELAY); resp = requests.get(f'{config.METEORA_API}{endpoint}', params=params, timeout=30); resp.raise_for_status()
    return resp.json()
def _merge_timeseries_rows(chunks: list[list[dict]]) -> list[dict]:
    merged = {row.get('timestamp', row.get('timestamp_str')): row for rows in chunks for row in rows}; return [merged[k] for k in sorted(merged)]
def meteora_timeseries_get(endpoint: str, timeframe: str, start_time: int | None=None, end_time: int | None=None) -> list:
    params: dict = {'timeframe': timeframe}
    if start_time:
        params['start_time'] = start_time
    if end_time:
        params['end_time'] = end_time
    try:
        data = meteora_get(endpoint, params=params); return data.get('data', data) if isinstance(data, dict) else data
    except requests.HTTPError as exc:
        resp = exc.response; body = resp.text.lower() if resp is not None and resp.text else ''; step = TIMEFRAME_SECONDS.get(timeframe, 3600)
        if resp is None or resp.status_code != 400 or 'time range too large' not in body or (start_time is None) or (end_time is None) or (end_time - start_time <= step):
            raise
        mid = min(end_time - step, max(start_time + step, (start_time + (end_time - start_time) // 2) // step * step))
        return _merge_timeseries_rows([meteora_timeseries_get(endpoint, timeframe, start_time, mid), meteora_timeseries_get(endpoint, timeframe, mid, end_time)])
def fetch_pool_info(pool_address: str) -> dict:
    return meteora_get(f'/pools/{pool_address}')
def fetch_ohlcv(pool_address: str, timeframe: str='1h', start_time: int | None=None, end_time: int | None=None) -> list:
    return meteora_timeseries_get(f'/pools/{pool_address}/ohlcv', timeframe, start_time=start_time, end_time=end_time)
def fetch_volume_history(pool_address: str, timeframe: str='1h', start_time: int | None=None, end_time: int | None=None) -> list:
    return meteora_timeseries_get(f'/pools/{pool_address}/volume/history', timeframe, start_time=start_time, end_time=end_time)
def lpagent_get(endpoint: str, params: dict | None=None) -> dict:
    resp = requests.get(f'{config.LPAGENT_API}{endpoint}', headers={'x-api-key': config.keys.get_key()}, params=params, timeout=30)
    resp.raise_for_status(); return resp.json()
def fetch_top_lpers(pool_address: str, order_by: str='total_pnl', sort_order: str='desc', limit: int=50, pages: int=3) -> list:
    out = []
    for page in range(1, pages + 1):
        data = lpagent_get(f'/pools/{pool_address}/top-lpers', params={'order_by': order_by, 'sort_order': sort_order, 'page': page, 'limit': limit})
        out.extend(data.get('data', []))
        if not (data.get('pagination') or {}).get('hasNextPage', False):
            break
    return out
def fetch_lper_positions(wallet: str, position_type: str='historical') -> list:
    return lpagent_get(f'/lp-positions/{position_type}', params={'owner': wallet}).get('data', [])
def fetch_lper_overview(wallet: str) -> dict:
    return lpagent_get('/lp-positions/overview', params={'owner': wallet}).get('data', {})
def fetch_lper_revenue(wallet: str) -> list:
    return lpagent_get('/lp-positions/revenue', params={'owner': wallet}).get('data', [])
def fetch_pool_details(pool_address: str) -> dict:
    return lpagent_get(f'/pools/{pool_address}').get('data', {})
def fetch_pool_positions(pool_address: str) -> list:
    return lpagent_get(f'/pools/{pool_address}/positions').get('data', [])
def fetch_pool_onchain_stats(pool_address: str) -> dict:
    return lpagent_get(f'/pools/{pool_address}/onchain-stats').get('data', {})
def _parse_timestamp_column(series: pd.Series) -> pd.Series:
    non_null = series.dropna()
    if not non_null.empty and (isinstance(non_null.iloc[0], (int, float)) or str(non_null.iloc[0]).isdigit()):
        return pd.to_datetime(pd.to_numeric(series, errors='coerce'), unit='s', utc=True, errors='coerce')
    return pd.to_datetime(series, utc=True, errors='coerce')
def _normalize_timestamp(df: pd.DataFrame) -> pd.DataFrame:
    for cand in ('timestamp', 'time', 'date', 'datetime', 'timestamp_str', 'date_str'):
        if cand in df.columns:
            df['timestamp'] = _parse_timestamp_column(df[cand]); break
    return df
def get_pool_runtime_config(pool_info: dict) -> dict:
    pc = pool_info.get('pool_config') or {}
    return {'name': pool_info.get('name', 'Unknown'), 'bin_step': int(pc.get('bin_step', pool_info.get('bin_step', 25))), 'base_fee_pct': float(pc.get('base_fee_pct', pool_info.get('base_fee_pct', 0.25))), 'protocol_fee_pct': float(pc.get('protocol_fee_pct', pool_info.get('protocol_fee_pct', 5.0)))}
def filter_lpers_for_horizon(lpers_df: pd.DataFrame, horizon_mode: str) -> pd.DataFrame:
    if lpers_df.empty or 'avg_age_hour' not in lpers_df.columns:
        return lpers_df
    lo, hi = config.benchmark_filter_range(horizon_mode); sub = lpers_df[lpers_df['avg_age_hour'].between(lo, hi, inclusive='both')].copy()
    return sub if not sub.empty else lpers_df
def process_ohlcv(raw_candles: list) -> pd.DataFrame:
    if not raw_candles:
        raise ValueError('No candle data returned from API')
    alias = {'o': 'open', 'open': 'open', 'h': 'high', 'high': 'high', 'l': 'low', 'low': 'low', 'c': 'close', 'close': 'close', 'v': 'volume', 'volume': 'volume'}
    df = _normalize_timestamp(pd.DataFrame(raw_candles).rename(columns=lambda c: alias.get(c.lower(), c)))
    for col in ('open', 'high', 'low', 'close', 'volume'):
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce')
    return df.sort_values('timestamp').reset_index(drop=True).dropna(subset=['open', 'high', 'low', 'close'])
def process_volume(raw_volume: list) -> pd.DataFrame:
    if not raw_volume:
        return pd.DataFrame(columns=['timestamp', 'volume'])
    df = _normalize_timestamp(pd.DataFrame(raw_volume).rename(columns=lambda c: 'volume' if 'vol' in c.lower() else c))
    if 'volume' in df.columns:
        df['volume'] = pd.to_numeric(df['volume'], errors='coerce')
    return df.sort_values('timestamp').reset_index(drop=True)
def process_top_lpers(raw_lpers: list) -> pd.DataFrame:
    if not raw_lpers:
        return pd.DataFrame()
    df = pd.DataFrame(raw_lpers)
    for col in ('total_inflow', 'avg_inflow', 'total_outflow', 'total_fee', 'total_pnl', 'total_lp', 'avg_age_hour', 'win_lp', 'win_rate', 'fee_percent', 'apr', 'roi', 'total_fee_native', 'total_pnl_native', 'win_rate_native', 'fee_percent_native'):
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce')
    for col in ('first_activity', 'last_activity'):
        if col in df.columns:
            df[col] = pd.to_datetime(df[col], errors='coerce', utc=True)
    return df
def extract_lper_features(lpers_df: pd.DataFrame, horizon_mode: str | None=None) -> dict:
    if lpers_df.empty:
        return {}
    hm = config.normalize_horizon_mode(horizon_mode); filt = filter_lpers_for_horizon(lpers_df, hm)
    prof = filt[filt['total_pnl'] > 0] if 'total_pnl' in filt.columns else filt
    feat: dict = {}
    if not prof.empty:
        for col in ('avg_age_hour', 'win_rate', 'fee_percent', 'apr', 'roi', 'total_lp', 'avg_inflow'):
            if col in prof.columns:
                feat[f'top_lp_median_{col}'] = float(prof[col].median()); feat[f'top_lp_p25_{col}'] = float(prof[col].quantile(0.25))
                feat[f'top_lp_p75_{col}'] = float(prof[col].quantile(0.75))
        if 'total_pnl' in prof.columns:
            best = prof.loc[prof['total_pnl'].idxmax()]
            feat.update({'best_lp_pnl': float(best.get('total_pnl', 0)), 'best_lp_win_rate': float(best.get('win_rate', 0)), 'best_lp_avg_age_hours': float(best.get('avg_age_hour', 0)), 'best_lp_fee_pct': float(best.get('fee_percent', 0)), 'best_lp_apr': float(best.get('apr', 0)), 'best_lp_positions': int(best.get('total_lp', 0))})
    lo, hi = config.benchmark_filter_range(hm)
    feat.update({'total_lpers_analyzed': len(filt), 'total_lpers_raw': len(lpers_df), 'profitable_lpers': len(prof) if not prof.empty else 0, 'benchmark_horizon_mode': hm, 'benchmark_hold_min_hours': lo, 'benchmark_hold_max_hours': hi})
    return feat
def split_data(candles: pd.DataFrame, val_ratio: float=0.2) -> tuple[pd.DataFrame, pd.DataFrame]:
    idx = int(len(candles) * (1.0 - val_ratio))
    return (candles.iloc[:idx].copy().reset_index(drop=True), candles.iloc[idx:].copy().reset_index(drop=True))
def timeframe_to_hours(timeframe: str) -> float:
    tf = str(timeframe).strip().lower()
    if tf.endswith('m'):
        return float(tf[:-1]) / 60.0
    if tf.endswith('h'):
        return float(tf[:-1])
    if tf.endswith('d'):
        return float(tf[:-1]) * 24.0
    raise ValueError(f'Unsupported timeframe: {timeframe}')
def generate_rolling_windows(candles: pd.DataFrame, timeframe: str, window_hours: float, step_hours: float) -> list[tuple[int, int]]:
    if candles.empty:
        return []
    ch = timeframe_to_hours(timeframe); wc, sc = (max(int(round(window_hours / ch)), 1), max(int(round(step_hours / ch)), 1))
    if len(candles) < wc:
        return []
    windows = [(s, s + wc) for s in range(0, len(candles) - wc + 1, sc)]
    if windows and windows[-1][0] != len(candles) - wc:
        windows.append((len(candles) - wc, len(candles)))
    return windows
def compute_metrics(results: dict) -> dict:
    fees, il = (results.get('total_fees_usd', 0.0), abs(results.get('total_il_usd', 0.0)))
    cap, reb, tir = (results.get('initial_capital_usd', 1000.0), results.get('num_rebalances', 0), results.get('time_in_range_pct', 0.0))
    hours = max(results.get('hours_elapsed', 1), 1); net_pnl = fees - il; ann = 365.0 * 24.0 / hours * 100.0
    return {'net_pnl_usd': round(net_pnl, 4), 'net_pnl_pct': round(net_pnl / cap * 100.0, 4), 'total_fees_usd': round(fees, 4), 'total_il_usd': round(il, 4), 'gross_apr': round(fees / cap * ann, 2), 'net_apr': round(net_pnl / cap * ann, 2), 'num_rebalances': reb, 'time_in_range_pct': round(tir, 2), 'fee_per_rebalance': round(fees / max(reb, 1), 4), 'final_portfolio_value_usd': round(results.get('final_portfolio_value_usd', cap), 4)}
def aggregate_window_metrics(window_metrics: list[dict], objective: str='balanced', window_hours: float | None=None, step_hours: float | None=None) -> dict:
    if not window_metrics:
        raise ValueError('No window metrics to aggregate.')
    obj = (objective or config.DEFAULT_EVAL_OBJECTIVE).strip().lower(); scores = np.array([m['net_pnl_pct'] for m in window_metrics], dtype=np.float64)
    med, mean, p25, worst, best, latest = (float(np.median(scores)), float(np.mean(scores)), float(np.quantile(scores, 0.25)), float(np.min(scores)), float(np.max(scores)), float(scores[-1]))
    if obj not in ('median', 'mean', 'worst'):
        obj = 'balanced'
    prim = {'median': med, 'mean': mean, 'worst': worst, 'balanced': (med + p25) / 2.0}[obj]
    _avg = lambda k: float(np.mean([m[k] for m in window_metrics]))
    return {'primary_metric_name': f'rolling_{obj}_net_pnl_pct', 'primary_metric_value': round(prim, 4), 'net_pnl_pct': round(prim, 4), 'net_pnl_usd': round(_avg('net_pnl_usd'), 4), 'total_fees_usd': round(_avg('total_fees_usd'), 4), 'total_il_usd': round(_avg('total_il_usd'), 4), 'gross_apr': round(_avg('gross_apr'), 2), 'net_apr': round(_avg('net_apr'), 2), 'num_rebalances': round(_avg('num_rebalances'), 2), 'time_in_range_pct': round(_avg('time_in_range_pct'), 2), 'fee_per_rebalance': round(_avg('fee_per_rebalance'), 4), 'final_portfolio_value_usd': round(_avg('final_portfolio_value_usd'), 4), 'eval_mode': 'rolling', 'rolling_objective': obj, 'window_count': len(window_metrics), 'window_hours': float(window_hours) if window_hours is not None else None, 'step_hours': float(step_hours) if step_hours is not None else None, 'avg_net_pnl_pct': round(mean, 4), 'median_net_pnl_pct': round(med, 4), 'p25_net_pnl_pct': round(p25, 4), 'worst_net_pnl_pct': round(worst, 4), 'best_net_pnl_pct': round(best, 4), 'latest_window_net_pnl_pct': round(latest, 4), 'win_rate_pct': round(float(np.mean(scores >= 0.0) * 100.0), 2), 'std_net_pnl_pct': round(float(np.std(scores, ddof=0)) if len(scores) > 1 else 0.0, 4), 'avg_time_in_range_pct': round(_avg('time_in_range_pct'), 2), 'avg_num_rebalances': round(_avg('num_rebalances'), 2)}
def save_data(pool_address: str, pool_info: dict, candles: pd.DataFrame, volume: pd.DataFrame, top_lpers: pd.DataFrame | None=None, lper_features: dict | None=None, lper_positions: dict | None=None, run_config: dict | None=None) -> None:
    pool_dir = config.DATA_DIR / pool_address[:12]; pool_dir.mkdir(parents=True, exist_ok=True)
    (pool_dir / 'pool_info.json').write_text(json.dumps(pool_info, indent=2, default=str), encoding='utf-8')
    candles.to_parquet(pool_dir / 'candles.parquet', index=False); volume.to_parquet(pool_dir / 'volume.parquet', index=False)
    if top_lpers is not None and (not top_lpers.empty):
        top_lpers.to_parquet(pool_dir / 'top_lpers.parquet', index=False)
    for fname, obj in (('lper_features.json', lper_features), ('lper_positions.json', lper_positions), ('run_config.json', run_config)):
        if obj:
            (pool_dir / fname).write_text(json.dumps(obj, indent=2, default=str), encoding='utf-8')
def load_data(pool_address: str):
    pool_dir = config.DATA_DIR / pool_address[:12]
    if not pool_dir.exists():
        raise FileNotFoundError(f'No cached data for {pool_address}. Run: uv run prepare.py')
    _rj = lambda name: json.loads((pool_dir / name).read_text(encoding='utf-8')) if (pool_dir / name).exists() else {}
    return (_rj('pool_info.json'), pd.read_parquet(pool_dir / 'candles.parquet'), pd.read_parquet(pool_dir / 'volume.parquet'), _rj('lper_features.json'), pd.read_parquet(pool_dir / 'top_lpers.parquet') if (pool_dir / 'top_lpers.parquet').exists() else None, _rj('lper_positions.json'), _rj('run_config.json'))
def main(argv: list[str] | None=None) -> None:
    ap = argparse.ArgumentParser(description='Prepare Meteora OHLCV and LP Agent benchmarks.'); ap.add_argument('--pool', default=config.DEFAULT_POOL)
    ap.add_argument('--horizon', default=config.HORIZON_MODE); ap.add_argument('--days', type=int, default=None)
    ap.add_argument('--timeframe', default=None); ap.add_argument('--top-wallets', type=int, default=5); ap.add_argument('--skip-lp', action='store_true')
    args = ap.parse_args(argv); hz = config.resolve_horizon_settings(args.horizon, timeframe=args.timeframe, days=args.days)
    pool_info = fetch_pool_info(args.pool); now = int(datetime.now(timezone.utc).timestamp()); start = now - hz['days'] * 86400
    candles = process_ohlcv(fetch_ohlcv(args.pool, timeframe=hz['timeframe'], start_time=start, end_time=now))
    volume = process_volume(fetch_volume_history(args.pool, timeframe=hz['timeframe'], start_time=start, end_time=now))
    top_lpers_df, lper_features, lper_positions = (pd.DataFrame(), {}, {})
    if not args.skip_lp and config.keys.available:
        try:
            top_lpers_df = process_top_lpers(fetch_top_lpers(args.pool, order_by='total_pnl', sort_order='desc', limit=50, pages=2))
            lper_features = extract_lper_features(top_lpers_df, horizon_mode=hz['mode'])
            for w in filter_lpers_for_horizon(top_lpers_df, hz['mode']).head(args.top_wallets).get('owner', pd.Series(dtype=str)).tolist():
                for ptype, skey in (('historical', w), ('opening', f'{w}_open')):
                    try:
                        if (pos := fetch_lper_positions(w, ptype)):
                            lper_positions[skey] = pos
                    except Exception:
                        pass
        except Exception as exc:
            print(f'  LP Agent error: {exc}', file=sys.stderr)
    save_data(args.pool, pool_info, candles, volume, top_lpers_df, lper_features, lper_positions, run_config={'pool_address': args.pool, 'horizon_mode': hz['mode'], 'days': hz['days'], 'timeframe': hz['timeframe'], 'top_wallets': args.top_wallets, 'skip_lp': args.skip_lp})
if __name__ == '__main__':
    main()
