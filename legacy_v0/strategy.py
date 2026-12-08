from __future__ import annotations; import config
BENCHMARK: dict = {}; RUNTIME_CONTEXT = {'horizon_mode': config.HORIZON_MODE, 'timeframe': config.BACKTEST_TIMEFRAME}
_BASELINE_DEFAULTS = {'NUM_BINS': 69, 'SHAPE': 'spot', 'REBALANCE_THRESHOLD': 0.7, 'MIN_CANDLES_BETWEEN_REBALANCE': 6, 'MA_WINDOW': 20, 'VOLATILITY_WINDOW': 12}
NUM_BINS = 69; SHAPE = 'spot'; REBALANCE_THRESHOLD = 0.7; MIN_CANDLES_BETWEEN_REBALANCE = 6; INITIAL_CAPITAL = config.INITIAL_CAPITAL; MA_WINDOW = 20
VOLATILITY_WINDOW = 12; _last_rebalance_idx = 0; _price_history: list[float] = []
def set_benchmark(features: dict | None) -> None:
    global BENCHMARK
    BENCHMARK = dict(features or {})
def set_runtime_context(context: dict | None) -> None:
    global RUNTIME_CONTEXT
    ctx = dict(context or {}); hm = config.normalize_horizon_mode(ctx.get('horizon_mode')); settings = config.resolve_horizon_settings(hm)
    RUNTIME_CONTEXT = {'horizon_mode': hm, 'timeframe': ctx.get('timeframe', settings['timeframe'])}; g = globals()
    for k, base in _BASELINE_DEFAULTS.items():
        if g.get(k) == base:
            g[k] = settings['strategy'][k]
def _benchmark_curve_center(price: float) -> float:
    if SHAPE != 'curve':
        return price
    med_h = BENCHMARK.get('top_lp_median_avg_age_hour', BENCHMARK.get('benchmark_hold_min_hours', 24.0))
    ref_h = float(BENCHMARK.get('top_lp_p75_avg_age_hour', med_h))
    if (best_h := BENCHMARK.get('best_lp_avg_age_hours')) is not None:
        ref_h = max(ref_h, float(best_h) * 0.75)
    return price * (1.0 + min(max((ref_h - 72.0) / 1600.0, 0.0), 0.06))
def strategy(state, pool, candle, candle_idx: int) -> dict:
    global _last_rebalance_idx, _price_history
    price = float(candle['close'])
    if candle_idx == 0:
        _last_rebalance_idx, _price_history = (0, [price])
        return {'action': 'rebalance', 'center_price': _benchmark_curve_center(price), 'num_bins': NUM_BINS, 'shape': SHAPE, 'capital_usd': INITIAL_CAPITAL}
    _price_history.append(price); pos = state.position
    if pos is None:
        return {'action': 'hold'}
    if not pos.is_in_range(price):
        _last_rebalance_idx = candle_idx
        return {'action': 'rebalance', 'center_price': _benchmark_curve_center(price), 'num_bins': NUM_BINS, 'shape': SHAPE, 'capital_usd': pos.capital_usd}
    active_idx = pos.get_active_bin_idx(price)
    if active_idx is not None:
        half_span = max(pos.num_bins / 2.0, 0.5)
        if abs(active_idx - pos.num_bins / 2.0) / half_span > REBALANCE_THRESHOLD and candle_idx - _last_rebalance_idx >= MIN_CANDLES_BETWEEN_REBALANCE:
            new_center = 0.5 * price + 0.5 * (sum(_price_history[-MA_WINDOW:]) / MA_WINDOW) if len(_price_history) >= MA_WINDOW else price
            _last_rebalance_idx = candle_idx
            return {'action': 'rebalance', 'center_price': _benchmark_curve_center(new_center), 'num_bins': NUM_BINS, 'shape': SHAPE, 'capital_usd': pos.capital_usd}
    return {'action': 'hold'}
def reset() -> None:
    global _last_rebalance_idx, _price_history
    _last_rebalance_idx, _price_history = (0, [])
