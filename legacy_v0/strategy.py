from __future__ import annotations
import config
BENCHMARK, RUNTIME_CONTEXT = {}, {'horizon_mode': config.HORIZON_MODE, 'timeframe': config.BACKTEST_TIMEFRAME}
_BASELINE_DEFAULTS = {'NUM_BINS': 69, 'SHAPE': 'spot', 'REBALANCE_THRESHOLD': 0.7,
                      'MIN_CANDLES_BETWEEN_REBALANCE': 6, 'MA_WINDOW': 20, 'VOLATILITY_WINDOW': 12}
NUM_BINS, SHAPE, REBALANCE_THRESHOLD, MIN_CANDLES_BETWEEN_REBALANCE = 69, 'spot', 0.7, 6
INITIAL_CAPITAL, MA_WINDOW, VOLATILITY_WINDOW, _last_rebalance_idx, _price_history = (
  config.INITIAL_CAPITAL, 20, 12, 0, [])
set_benchmark = lambda features=None: globals().__setitem__('BENCHMARK', dict(features or {}))
reset = lambda: globals().update(_last_rebalance_idx=0, _price_history=[])
def set_runtime_context(context: dict | None) -> None:
  hm = config.normalize_horizon_mode((ctx := dict(context or {})).get('horizon_mode'))
  s = config.resolve_horizon_settings(hm)
  globals().__setitem__('RUNTIME_CONTEXT', {'horizon_mode': hm, 'timeframe': ctx.get('timeframe', s['timeframe'])})
  [globals().__setitem__(k, s['strategy'][k]) for k, b in _BASELINE_DEFAULTS.items() if globals().get(k) == b]
_curve_center = lambda px: px if SHAPE != 'curve' else px * (1.0 + min(max((max(float(BENCHMARK.get(
  'top_lp_p75_avg_age_hour', BENCHMARK.get('top_lp_median_avg_age_hour', BENCHMARK.get(
    'benchmark_hold_min_hours', 24.0)))), float(BENCHMARK.get('best_lp_avg_age_hours') or 0) * 0.75) - 72.0)
  / 1600.0, 0.0), 0.06))
def strategy(state, pool, candle, candle_idx: int) -> dict:
  global _last_rebalance_idx, _price_history
  px = float(candle['close'])
  if candle_idx == 0:
    _last_rebalance_idx, _price_history = 0, [px]
    return {'action': 'rebalance', 'center_price': _curve_center(px), 'num_bins': NUM_BINS, 'shape': SHAPE,
            'capital_usd': INITIAL_CAPITAL}
  _price_history.append(px)
  if (pos := state.position) is None: return {'action': 'hold'}
  ma = sum(_price_history[-MA_WINDOW:]) / MA_WINDOW if len(_price_history) >= MA_WINDOW else px
  reb = px if not pos.is_in_range(px) else (0.5 * (px + ma) if (ai := pos.get_active_bin_idx(px)) is not None
    and abs(ai - pos.num_bins / 2.0) / max(pos.num_bins / 2.0, 0.5) > REBALANCE_THRESHOLD
    and candle_idx - _last_rebalance_idx >= MIN_CANDLES_BETWEEN_REBALANCE else None)
  if reb is None: return {'action': 'hold'}
  _last_rebalance_idx = candle_idx
  return {'action': 'rebalance', 'center_price': _curve_center(reb), 'num_bins': NUM_BINS, 'shape': SHAPE,
          'capital_usd': pos.capital_usd}
