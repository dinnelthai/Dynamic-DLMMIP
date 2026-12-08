from __future__ import annotations; from bisect import bisect_left, bisect_right; from dataclasses import dataclass, field; import math
from typing import Optional; import numpy as np; import pandas as pd
@dataclass
class PoolConfig:
    bin_step_bps: int = 25; base_fee_pct: float = 0.25; protocol_fee_pct: float = 5.0
    name: str = 'SOL/USDC'
    @property
    def bin_step_mult(self) -> float:
        return 1.0 + self.bin_step_bps / 10000.0
@dataclass
class Position:
    center_price: float
    num_bins: int = 69
    shape: str = 'spot'
    capital_usd: float = 1000.0
    bin_prices: np.ndarray = field(default=None, repr=False); bin_liquidity: np.ndarray = field(default=None, repr=False)
    lower_price: float = 0.0
    upper_price: float = 0.0
    _log_step: float = field(default=0.0, init=False, repr=False)
    _bp_list: list[float] = field(default_factory=list, init=False, repr=False)
    _share_cache: dict[float, np.ndarray] = field(default_factory=dict, init=False, repr=False)
    _bid_end: int = field(default=0, init=False, repr=False)
    _ask_start: int = field(default=0, init=False, repr=False); _act_liq_sum: float = field(default=0.0, init=False, repr=False)
    _bid_liq_suf: np.ndarray = field(default=None, init=False, repr=False); _bid_inv_suf: np.ndarray = field(default=None, init=False, repr=False)
    _ask_liq_pre: np.ndarray = field(default=None, init=False, repr=False)
    _ask_bp_pre: np.ndarray = field(default=None, init=False, repr=False)
    def initialize(self, pool: PoolConfig) -> None:
        half = self.num_bins // 2; idx = (np.arange(-half, half + 1) if self.num_bins % 2 == 1 else np.arange(-half, half))[:self.num_bins]
        mult = pool.bin_step_mult; self.bin_prices = self.center_price * mult ** idx
        self.lower_price, self.upper_price = (float(self.bin_prices[0]), float(self.bin_prices[-1]))
        self._log_step = math.log(mult) if mult > 1.0 else 0.0; self._bp_list = self.bin_prices.tolist(); self._share_cache.clear()
        if self.shape == 'spot':
            w = np.ones(self.num_bins, dtype=np.float64) / self.num_bins
        elif self.shape in ('curve', 'bid_ask'):
            x = np.linspace(-3.0, 3.0, self.num_bins); g = np.exp(-0.5 * x * x); raw = g if self.shape == 'curve' else 1.0 - g + 0.1; w = raw / raw.sum()
        else:
            raise ValueError(f'Unknown shape: {self.shape}')
        self.bin_liquidity = w * self.capital_usd; p0 = float(self.center_price); self._bid_end = bisect_left(self._bp_list, p0 - 1e-12)
        self._ask_start = bisect_right(self._bp_list, p0 + 1e-12)
        self._act_liq_sum = float(np.sum(self.bin_liquidity[self._bid_end:self._ask_start])) if self._ask_start > self._bid_end else 0.0
        if self._bid_end > 0:
            bl, bpx = (self.bin_liquidity[:self._bid_end], self.bin_prices[:self._bid_end])
            self._bid_liq_suf = np.concatenate((np.cumsum(bl[::-1])[::-1], [0.0]))
            self._bid_inv_suf = np.concatenate((np.cumsum((bl / bpx)[::-1])[::-1], [0.0]))
        if self._ask_start < self.num_bins:
            al, apx = (self.bin_liquidity[self._ask_start:], self.bin_prices[self._ask_start:]); self._ask_liq_pre = np.concatenate(([0.0], np.cumsum(al)))
            self._ask_bp_pre = np.concatenate(([0.0], np.cumsum(al * apx)))
    def is_in_range(self, price: float) -> bool:
        return self.lower_price <= price <= self.upper_price
    def get_active_bin_idx(self, price: float) -> Optional[int]:
        if not self.lower_price <= price <= self.upper_price:
            return None
        bp = self._bp_list; n = len(bp)
        if n <= 1 or self._log_step <= 0.0:
            return 0
        j = bisect_left(bp, price)
        if j <= 0:
            return 0
        if j >= n:
            return n - 1
        return j - 1 if price - bp[j - 1] <= bp[j] - price else j
    def _share_prefix(self, tvl_estimate_usd: float) -> np.ndarray:
        pref = self._share_cache.get(tvl_estimate_usd)
        if pref is None:
            est_bin_tvl = tvl_estimate_usd / 69.0; shares = self.bin_liquidity / (est_bin_tvl + self.bin_liquidity)
            pref = np.empty(len(shares) + 1, dtype=np.float64); pref[0] = 0.0; np.cumsum(shares, out=pref[1:]); self._share_cache[tvl_estimate_usd] = pref
        return pref
@dataclass
class BacktestState:
    total_fees_usd: float = 0.0; total_il_usd: float = 0.0; realized_il_usd: float = 0.0; initial_price: float = 0.0; num_rebalances: int = 0
    candles_in_range: int = 0; candles_total: int = 0
    position: Optional[Position] = None
    fee_log: list = field(default_factory=list)
    il_log: list = field(default_factory=list); rebalance_log: list = field(default_factory=list); portfolio_value_log: list = field(default_factory=list)
def fee_pct_to_fraction(value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or (not math.isfinite(value)) or (not 0.0 <= value < 100.0):
        raise ValueError('invalid fee percentage')
    return float(value) / 100.0
def _leg_fee_fast(pos: Position, net_fee_mult: float, p1: float, p2: float, vol_usd: float, tvl_estimate_usd: float) -> float:
    if vol_usd <= 0.0 or not math.isfinite(vol_usd):
        return 0.0
    p_min, p_max = (p1, p2) if p1 <= p2 else (p2, p1); bp = pos._bp_list; n = len(bp); lo = bisect_left(bp, p_min); hi = bisect_right(bp, p_max) - 1
    o_idx = pos.get_active_bin_idx(p1); c_idx = pos.get_active_bin_idx(p2); pref = pos._share_prefix(tvl_estimate_usd)
    if lo <= hi:
        if o_idx is not None:
            if o_idx < lo:
                lo = o_idx
            elif o_idx > hi:
                hi = o_idx
        if c_idx is not None:
            if c_idx < lo:
                lo = c_idx
            elif c_idx > hi:
                hi = c_idx
        cnt = hi - lo + 1; return vol_usd / cnt * net_fee_mult * float(pref[hi + 1] - pref[lo])
    if o_idx is None and c_idx is None:
        return 0.0
    if o_idx is not None and (c_idx is None or o_idx == c_idx):
        return vol_usd * net_fee_mult * float(pref[o_idx + 1] - pref[o_idx])
    if c_idx is not None and o_idx is None:
        return vol_usd * net_fee_mult * float(pref[c_idx + 1] - pref[c_idx])
    s2 = float(pref[o_idx + 1] - pref[o_idx] + (pref[c_idx + 1] - pref[c_idx])); return vol_usd * 0.5 * net_fee_mult * s2
def simulate_candle_fees(state: BacktestState, pool: PoolConfig, price_open: float, price_close: float, volume_usd: float, tvl_estimate_usd: float=500000.0) -> float:
    pos = state.position
    if pos is None or pos.bin_liquidity is None:
        return 0.0
    net_mult = fee_pct_to_fraction(pool.base_fee_pct) * (1.0 - pool.protocol_fee_pct / 100.0)
    return _leg_fee_fast(pos, net_mult, float(price_open), float(price_close), float(volume_usd), float(tvl_estimate_usd))
def compute_position_il_usd(pos: Optional[Position], current_price: float) -> float:
    if pos is None or pos.bin_liquidity is None or pos.center_price <= 0.0 or (current_price <= 0.0):
        return 0.0
    p0, px = (float(pos.center_price), float(current_price)); bp = pos._bp_list; bid_il = 0.0
    if pos._bid_end > 0 and px < bp[pos._bid_end - 1]:
        k = bisect_right(bp, px, 0, pos._bid_end)
        if k < pos._bid_end:
            bid_il = float(pos._bid_liq_suf[k] - px * pos._bid_inv_suf[k])
    ask_il = 0.0
    if pos._ask_start < pos.num_bins and px > bp[pos._ask_start]:
        m = bisect_left(bp, px, pos._ask_start, pos.num_bins) - pos._ask_start
        if m > 0:
            ask_il = float((px * pos._ask_liq_pre[m] - pos._ask_bp_pre[m]) / p0)
    act_il = 0.5 * pos._act_liq_sum * abs(px - p0) / p0 if pos._act_liq_sum > 0.0 else 0.0; return max(0.0, bid_il + ask_il + act_il)
def simulate_candle_il(state: BacktestState, pool: PoolConfig, price_open: float, price_close: float) -> float:
    return compute_position_il_usd(state.position, price_close)
def estimate_portfolio_value(state: BacktestState, current_price: float) -> float:
    if state.position is None:
        return 0.0
    p_init = state.initial_price if state.initial_price > 0.0 else state.position.center_price
    hodl_val = state.position.capital_usd * (0.5 + 0.5 * (current_price / p_init)) if p_init > 0.0 else state.position.capital_usd
    return max(hodl_val + state.total_fees_usd - abs(state.total_il_usd), 0.0)
def run_backtest(candles: pd.DataFrame, pool: PoolConfig, strategy_fn, initial_capital: float=1000.0, tvl_estimate_usd: float=500000.0) -> dict:
    n = len(candles); state = BacktestState(); opens = candles['open'].to_numpy(dtype=np.float64, copy=False)
    highs = candles['high'].to_numpy(dtype=np.float64, copy=False); lows = candles['low'].to_numpy(dtype=np.float64, copy=False)
    closes = candles['close'].to_numpy(dtype=np.float64, copy=False); default_vol = tvl_estimate_usd * 0.01
    if 'volume' in candles.columns:
        raw_vols = pd.to_numeric(candles['volume'], errors='coerce').to_numpy(dtype=np.float64, copy=False)
        vols = np.where(np.isfinite(raw_vols) & (raw_vols >= 0.0), raw_vols, default_vol)
    else:
        vols = np.full(n, default_vol, dtype=np.float64)
    has_ts = 'timestamp' in candles.columns; ts_col = candles['timestamp'].tolist() if has_ts else None; first_price = float(closes[0])
    state.initial_price = first_price
    row_view: dict = {'open': float(opens[0]), 'high': float(highs[0]), 'low': float(lows[0]), 'close': first_price, 'volume': float(vols[0])}
    if ts_col is not None:
        row_view['timestamp'] = ts_col[0]
    init_dec = strategy_fn(state, pool, row_view, 0)
    pos = Position(center_price=init_dec.get('center_price', first_price), num_bins=init_dec.get('num_bins', 69), shape=init_dec.get('shape', 'spot'), capital_usd=init_dec.get('capital_usd', initial_capital))
    pos.initialize(pool); state.position = pos; net_mult = fee_pct_to_fraction(pool.base_fee_pct) * (1.0 - pool.protocol_fee_pct / 100.0)
    prev_total_il = 0.0; last_i = 0
    for i in range(1, n):
        last_i = i; state.candles_total += 1; po, ph, pl, pc, vv = (float(opens[i]), float(highs[i]), float(lows[i]), float(closes[i]), float(vols[i]))
        cur_pos = state.position
        if cur_pos.lower_price <= pc <= cur_pos.upper_price:
            state.candles_in_range += 1
        fees = _leg_fee_fast(cur_pos, net_mult, po, ph, vv * 0.5, tvl_estimate_usd) + _leg_fee_fast(cur_pos, net_mult, ph, pl, vv * 0.3, tvl_estimate_usd) + _leg_fee_fast(cur_pos, net_mult, pl, pc, vv * 0.2, tvl_estimate_usd)
        unrealized_il = compute_position_il_usd(cur_pos, pc); state.total_fees_usd += fees; state.total_il_usd = state.realized_il_usd + unrealized_il
        il_delta = state.total_il_usd - prev_total_il; prev_total_il = state.total_il_usd; state.fee_log.append(fees); state.il_log.append(il_delta)
        state.portfolio_value_log.append(estimate_portfolio_value(state, pc))
        row_view['open'], row_view['high'], row_view['low'], row_view['close'], row_view['volume'] = (po, ph, pl, pc, vv)
        if ts_col is not None:
            row_view['timestamp'] = ts_col[i]
        decision = strategy_fn(state, pool, row_view, i); action = decision.get('action', 'hold')
        if action == 'rebalance':
            state.realized_il_usd += unrealized_il + cur_pos.capital_usd * 0.5 * 0.0005; state.total_il_usd = prev_total_il = state.realized_il_usd
            new_pos = Position(center_price=decision.get('center_price', pc), num_bins=decision.get('num_bins', cur_pos.num_bins), shape=decision.get('shape', cur_pos.shape), capital_usd=decision.get('capital_usd', cur_pos.capital_usd))
            new_pos.initialize(pool); state.position = new_pos; state.num_rebalances += 1
            state.rebalance_log.append({'candle_idx': i, 'price': pc, 'new_center': new_pos.center_price, 'new_bins': new_pos.num_bins, 'new_shape': new_pos.shape})
        elif action == 'exit':
            break
    hours = max((pd.Timestamp(ts_col[min(last_i, n - 1)]) - pd.Timestamp(ts_col[0])).total_seconds() / 3600.0, 1.0) if ts_col is not None and n > 1 else float(n)
    return {'total_fees_usd': state.total_fees_usd, 'total_il_usd': state.total_il_usd, 'initial_capital_usd': initial_capital, 'num_rebalances': state.num_rebalances, 'time_in_range_pct': state.candles_in_range / max(state.candles_total, 1) * 100.0, 'hours_elapsed': hours, 'final_portfolio_value_usd': estimate_portfolio_value(state, float(closes[-1])), 'fee_log': state.fee_log, 'il_log': state.il_log, 'rebalance_log': state.rebalance_log, 'portfolio_value_log': state.portfolio_value_log}
