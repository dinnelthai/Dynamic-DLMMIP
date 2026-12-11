from __future__ import annotations
import sys, urllib.error, numpy as np, pandas as pd, config
from datetime import datetime, timezone

TIMEFRAME_SECONDS = {'5m': 300, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400, '12h': 43200, '24h': 86400}
meteora_get = lambda ep, p=None: config.http_json(f'{config.METEORA_API}{ep}', p, None, config.METEORA_RATE_DELAY)
lpagent_get = lambda ep, p=None: config.http_json(f'{config.LPAGENT_API}{ep}', p, {'x-api-key': config.keys.get_key()})
fetch_pool_info = lambda pool: meteora_get(f'/pools/{pool}')
fetch_lper_positions = lambda w, pt='historical': lpagent_get(f'/lp-positions/{pt}', {'owner': w}).get('data', [])
fetch_ohlcv = lambda pool, tf='1h', s=None, e=None: meteora_timeseries_get(f'/pools/{pool}/ohlcv', tf, s, e)
fetch_volume_history = lambda p, tf='1h', s=None, e=None: meteora_timeseries_get(f'/pools/{p}/volume/history', tf, s, e)
def meteora_timeseries_get(ep: str, tf: str, s: int | None = None, e: int | None = None) -> list:
    try:
        d = meteora_get(ep, {'timeframe': tf, **({'start_time': s} if s else {}), **({'end_time': e} if e else {})})
        return d.get('data', d) if isinstance(d, dict) else d
    except urllib.error.HTTPError as exc:
        step, msg = TIMEFRAME_SECONDS.get(tf, 3600), (exc.read().decode('utf-8', 'ignore') if exc.fp else '').lower()
        if exc.code != 400 or s is None or e is None or e - s <= step or 'time range too large' not in msg:
            raise
        mid = min(e - step, max(s + step, (s + (e - s) // 2) // step * step))
        m = {r.get('timestamp', r.get('timestamp_str')): r for r in meteora_timeseries_get(ep, tf, s, mid) + meteora_timeseries_get(ep, tf, mid, e)}
        return [m[k] for k in sorted(m)]
def fetch_top_lpers(pool: str, order_by='total_pnl', sort_order='desc', limit=50, pages=3) -> list:
    out = []
    for pg in range(1, pages + 1):
        d = lpagent_get(f'/pools/{pool}/top-lpers', {'order_by': order_by, 'sort_order': sort_order, 'page': pg, 'limit': limit})
        out.extend(d.get('data', []))
        if not (d.get('pagination') or {}).get('hasNextPage', False):
            break
    return out
def _norm(df: pd.DataFrame, cols=()) -> pd.DataFrame:
    for c in ('timestamp', 'time', 'date', 'datetime', 'timestamp_str', 'date_str'):
        if c in df.columns:
            nn = df[c].dropna()
            num = not nn.empty and (isinstance(nn.iloc[0], (int, float)) or str(nn.iloc[0]).isdigit())
            df['timestamp'] = pd.to_datetime(pd.to_numeric(df[c], errors='coerce') if num else df[c], unit='s' if num else None, utc=True, errors='coerce')
            break
    for c in cols:
        if c in df.columns:
            df[c] = pd.to_numeric(df[c], errors='coerce')
    return df
get_pool_runtime_config = lambda pi: {'name': pi.get('name', 'Unknown'), 'bin_step': int((pc := pi.get('pool_config') or {}).get('bin_step', pi.get('bin_step', 25))), 'base_fee_pct': float(pc.get('base_fee_pct', pi.get('base_fee_pct', 0.25))), 'protocol_fee_pct': float(pc.get('protocol_fee_pct', pi.get('protocol_fee_pct', 5.0)))}
filter_lpers_for_horizon = lambda df, hm: df if df.empty or 'avg_age_hour' not in df.columns or (s := df[df['avg_age_hour'].between(*config.benchmark_filter_range(hm), inclusive='both')].copy()).empty else s
process_volume = lambda raw: _norm(pd.DataFrame(raw).rename(columns=lambda c: 'volume' if 'vol' in c.lower() else c), ('volume',)).sort_values('timestamp').reset_index(drop=True) if raw else pd.DataFrame(columns=['timestamp', 'volume'])
def process_ohlcv(raw: list) -> pd.DataFrame:
    if not raw:
        raise ValueError('No candle data')
    ren = lambda c: {'o': 'open', 'h': 'high', 'l': 'low', 'c': 'close', 'v': 'volume'}.get(c.lower(), c.lower() if c.lower() in ('open', 'high', 'low', 'close', 'volume') else c)
    return _norm(pd.DataFrame(raw).rename(columns=ren), ('open', 'high', 'low', 'close', 'volume')).sort_values('timestamp').reset_index(drop=True).dropna(subset=['open', 'high', 'low', 'close'])
def process_top_lpers(raw: list) -> pd.DataFrame:
    if not raw:
        return pd.DataFrame()
    df = _norm(pd.DataFrame(raw), ('total_inflow', 'avg_inflow', 'total_outflow', 'total_fee', 'total_pnl', 'total_lp', 'avg_age_hour', 'win_lp', 'win_rate', 'fee_percent', 'apr', 'roi'))
    for c in ('first_activity', 'last_activity'):
        if c in df.columns:
            df[c] = pd.to_datetime(df[c], errors='coerce', utc=True)
    return df
def extract_lper_features(df: pd.DataFrame, hm: str | None = None) -> dict:
    if df.empty:
        return {}
    hm, (lo, hi) = config.normalize_horizon_mode(hm), config.benchmark_filter_range(hm)
    filt = filter_lpers_for_horizon(df, hm)
    prof = filt[filt['total_pnl'] > 0] if 'total_pnl' in filt.columns else filt
    feat = {f'top_lp_{n}_{c}': float(fn(prof[c])) for c in ('avg_age_hour', 'win_rate', 'fee_percent', 'apr', 'roi', 'total_lp', 'avg_inflow') if not prof.empty and c in prof.columns for n, fn in (('median', pd.Series.median), ('p25', lambda s: s.quantile(0.25)), ('p75', lambda s: s.quantile(0.75)))}
    if not prof.empty and 'total_pnl' in prof.columns:
        b = prof.loc[prof['total_pnl'].idxmax()]
        feat.update({k: int(b.get(s, 0)) if k == 'best_lp_positions' else float(b.get(s, 0)) for k, s in (('best_lp_pnl', 'total_pnl'), ('best_lp_win_rate', 'win_rate'), ('best_lp_avg_age_hours', 'avg_age_hour'), ('best_lp_fee_pct', 'fee_percent'), ('best_lp_apr', 'apr'), ('best_lp_positions', 'total_lp'))})
    return {**feat, 'total_lpers_analyzed': len(filt), 'total_lpers_raw': len(df), 'profitable_lpers': len(prof), 'benchmark_horizon_mode': hm, 'benchmark_hold_min_hours': lo, 'benchmark_hold_max_hours': hi}
split_data = lambda c, vr=0.2: (c.iloc[:(i := int(len(c) * (1.0 - vr)))].copy().reset_index(drop=True), c.iloc[i:].copy().reset_index(drop=True))
def timeframe_to_hours(tf: str) -> float:
    if (s := str(tf).strip().lower())[-1:] not in ('m', 'h', 'd'):
        raise ValueError(f'Unsupported timeframe: {tf}')
    return float(s[:-1]) / {'m': 60.0, 'h': 1.0, 'd': 1.0 / 24.0}[s[-1]]
def generate_rolling_windows(candles: pd.DataFrame, tf: str, wh: float, sh: float) -> list[tuple[int, int]]:
    if candles.empty:
        return []
    wc, sc = max(int(round(wh / (ch := timeframe_to_hours(tf)))), 1), max(int(round(sh / ch)), 1)
    w = [(s, s + wc) for s in range(0, len(candles) - wc + 1, sc)] if len(candles) >= wc else []
    return w + ([(len(candles) - wc, len(candles))] if w and w[-1][0] != len(candles) - wc else [])
def compute_metrics(res: dict) -> dict:
    f, il, cap, reb = res.get('total_fees_usd', 0.0), abs(res.get('total_il_usd', 0.0)), res.get('initial_capital_usd', 1000.0), res.get('num_rebalances', 0)
    net, ann = f - il, 365.0 * 24.0 / max(res.get('hours_elapsed', 1), 1) * 100.0
    return {**{k: round(v, 4) for k, v in (('net_pnl_usd', net), ('net_pnl_pct', net / cap * 100), ('total_fees_usd', f), ('total_il_usd', il), ('fee_per_rebalance', f / max(reb, 1)), ('final_portfolio_value_usd', res.get('final_portfolio_value_usd', cap)))}, 'num_rebalances': reb, 'gross_apr': round(f / cap * ann, 2), 'net_apr': round(net / cap * ann, 2), 'time_in_range_pct': round(res.get('time_in_range_pct', 0.0), 2)}
def aggregate_window_metrics(wm: list[dict], obj='balanced', wh=None, sh=None) -> dict:
    if not wm:
        raise ValueError('No window metrics.')
    obj = o if (o := (obj or config.DEFAULT_EVAL_OBJECTIVE).strip().lower()) in ('median', 'mean', 'worst') else 'balanced'
    sc = np.array([m['net_pnl_pct'] for m in wm], float)
    med, mean, p25 = float(np.median(sc)), float(np.mean(sc)), float(np.quantile(sc, 0.25))
    prim = {'median': med, 'mean': mean, 'worst': float(np.min(sc)), 'balanced': (med + p25) / 2.0}[obj]
    out = {k: round(float(np.mean([m[k] for m in wm])), d) for k, d in (('net_pnl_usd', 4), ('total_fees_usd', 4), ('total_il_usd', 4), ('gross_apr', 2), ('net_apr', 2), ('num_rebalances', 2), ('time_in_range_pct', 2), ('fee_per_rebalance', 4), ('final_portfolio_value_usd', 4))}
    return {**out, 'primary_metric_name': f'rolling_{obj}_net_pnl_pct', 'primary_metric_value': round(prim, 4), 'net_pnl_pct': round(prim, 4), 'eval_mode': 'rolling', 'rolling_objective': obj, 'window_count': len(wm), 'window_hours': float(wh) if wh is not None else None, 'step_hours': float(sh) if sh is not None else None, **{f'{k}_net_pnl_pct': round(float(v), 4) for k, v in (('avg', mean), ('median', med), ('p25', p25), ('worst', np.min(sc)), ('best', np.max(sc)), ('latest_window', sc[-1]), ('std', np.std(sc, ddof=0) if len(sc) > 1 else 0.0))}, 'win_rate_pct': round(float(np.mean(sc >= 0.0) * 100.0), 2), 'avg_time_in_range_pct': out['time_in_range_pct'], 'avg_num_rebalances': out['num_rebalances']}
def save_data(pool, pi, candles, vol, tl=None, lpf=None, lpp=None, rcfg=None) -> None:
    (d := config.DATA_DIR / pool[:12]).mkdir(parents=True, exist_ok=True)
    candles.to_parquet(d / 'candles.parquet', index=False)
    vol.to_parquet(d / 'volume.parquet', index=False)
    if tl is not None and not tl.empty:
        tl.to_parquet(d / 'top_lpers.parquet', index=False)
    for fn, obj in (('pool_info.json', pi), ('lper_features.json', lpf), ('lper_positions.json', lpp), ('run_config.json', rcfg)):
        if obj:
            config.write_json(d / fn, obj)
def load_data(pool: str):
    if not (d := config.DATA_DIR / pool[:12]).exists():
        raise FileNotFoundError(f'No cached data for {pool}.')
    pq, js = lambda n: pd.read_parquet(d / f'{n}.parquet'), lambda n: config.read_json(d / f'{n}.json')
    return js('pool_info'), pq('candles'), pq('volume'), js('lper_features'), (pq('top_lpers') if (d / 'top_lpers.parquet').exists() else None), js('lper_positions'), js('run_config')
def main(argv: list[str] | None = None) -> None:
    args = config.cli_parse('Prepare Meteora OHLCV.', (('--days', (int, None)), ('--timeframe', (str, None)), ('--top-wallets', (int, 5)), ('--skip-lp', 'flag')), argv)
    hz, now = config.resolve_horizon_settings(args.horizon, args.timeframe, args.days), int(datetime.now(timezone.utc).timestamp())
    t0 = now - hz['days'] * 86400
    pi, c, v = fetch_pool_info(args.pool), process_ohlcv(fetch_ohlcv(args.pool, hz['timeframe'], t0, now)), process_volume(fetch_volume_history(args.pool, hz['timeframe'], t0, now))
    tl_df, lpf, lpp = pd.DataFrame(), {}, {}
    if not args.skip_lp and config.keys.available:
        try:
            tl_df = process_top_lpers(fetch_top_lpers(args.pool, pages=2))
            lpf = extract_lper_features(tl_df, hz['mode'])
            for w in filter_lpers_for_horizon(tl_df, hz['mode']).head(args.top_wallets).get('owner', pd.Series(dtype=str)).tolist():
                for pt, sk in (('historical', w), ('opening', f'{w}_open')):
                    try:
                        if pos := fetch_lper_positions(w, pt):
                            lpp[sk] = pos
                    except Exception:
                        pass
        except Exception as exc:
            print(f'  LP Agent error: {exc}', file=sys.stderr)
    save_data(args.pool, pi, c, v, tl_df, lpf, lpp, {'pool_address': args.pool, 'horizon_mode': hz['mode'], 'days': hz['days'], 'timeframe': hz['timeframe'], 'top_wallets': args.top_wallets, 'skip_lp': args.skip_lp})
if __name__ == '__main__':
    main()
