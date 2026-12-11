from __future__ import annotations
import math, numpy as np, pandas as pd
from bisect import bisect_left, bisect_right
from dataclasses import dataclass

def _pos(v, name: str, integer: bool = False):
    if isinstance(v, bool) or not (isinstance(v, int) if integer else (isinstance(v, (int, float)) and math.isfinite(v))) or v <= 0:
        raise ValueError(f'{name} invalid')
    return int(v) if integer else float(v)
@dataclass
class PoolConfig:
    bin_step_bps: int = 25
    base_fee_pct: float = 0.25
    protocol_fee_pct: float = 5.0
    name: str = 'SOL/USDC'
    bin_step_mult = property(lambda s: 1.0 + s.bin_step_bps / 10000.0)
class Position:
    def __init__(self, center_price: float, num_bins: int = 69, shape: str = 'spot', capital_usd: float = 1000.0):
        self.center_price, self.num_bins, self.shape, self.capital_usd = center_price, num_bins, shape, capital_usd
        self.bin_prices = self.bin_liquidity = self._bls = self._bis = self._alp = self._abp = None
        self.lower_price = self.upper_price = self._ls = self._als = 0.0
        self._bp, self._sc, self._be, self._as = [], {}, 0, 0
    def initialize(self, pool: PoolConfig) -> None:
        p0, nb, cap = _pos(self.center_price, 'center'), _pos(self.num_bins, 'bins', True), _pos(self.capital_usd, 'cap')
        self.center_price, self.num_bins, self.capital_usd = p0, nb, cap
        h, m = nb // 2, pool.bin_step_mult
        self.bin_prices = p0 * m ** (np.arange(-h, h + 1) if nb % 2 else np.arange(-h, h))
        self.lower_price, self.upper_price, self._ls, self._bp = float(self.bin_prices[0]), float(self.bin_prices[-1]), math.log(m) if m > 1.0 else 0.0, self.bin_prices.tolist()
        self._sc.clear()
        if self.shape == 'spot':
            w = np.ones(nb, dtype=np.float64) / nb
        elif self.shape in ('curve', 'bid_ask'):
            g = np.exp(-0.5 * np.linspace(-3.0, 3.0, nb) ** 2)
            w = (r := g if self.shape == 'curve' else 1.1 - g) / r.sum()
        else:
            raise ValueError(f'Unknown shape: {self.shape}')
        self.bin_liquidity = w * cap
        self._be, self._as = bisect_left(self._bp, p0 - 1e-12), bisect_right(self._bp, p0 + 1e-12)
        self._als = float(np.sum(self.bin_liquidity[self._be:self._as]))
        if self._be > 0:
            bl, bp = self.bin_liquidity[:self._be], self.bin_prices[:self._be]
            self._bls, self._bis = np.concatenate((np.cumsum(bl[::-1])[::-1], [0.0])), np.concatenate((np.cumsum((bl / bp)[::-1])[::-1], [0.0]))
        if self._as < nb:
            al, ap = self.bin_liquidity[self._as:], self.bin_prices[self._as:]
            self._alp, self._abp = np.concatenate(([0.0], np.cumsum(al))), np.concatenate(([0.0], np.cumsum(al * ap)))
    is_in_range = lambda s, px: s.lower_price <= px <= s.upper_price
    def get_active_bin_idx(self, px: float):
        if not self.is_in_range(px):
            return None
        bp, n = self._bp, len(self._bp)
        if n <= 1 or self._ls <= 0.0:
            return 0
        j = bisect_left(bp, px)
        return 0 if j <= 0 else (n - 1 if j >= n else (j - 1 if px - bp[j - 1] <= bp[j] - px else j))
    def _sp(self, tvl: float) -> np.ndarray:
        if (p := self._sc.get(tvl)) is None:
            p = self._sc[tvl] = np.concatenate(([0.0], np.cumsum(self.bin_liquidity / (tvl / 69.0 + self.bin_liquidity))))
        return p
class BacktestState:
    def __init__(self) -> None:
        self.total_fees_usd = self.total_il_usd = self.realized_il_usd = self.initial_price = 0.0
        self.num_rebalances = self.candles_in_range = self.candles_total = 0
        self.position: Position | None = None
        self.fee_log, self.il_log, self.rebalance_log, self.portfolio_value_log = [], [], [], []
def fee_pct_to_fraction(val: float) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or not 0.0 <= val < 100.0:
        raise ValueError('invalid fee percentage')
    return float(val) / 100.0
def _leg_fee(pos: Position, nm: float, p1: float, p2: float, vol: float, tvl: float) -> float:
    if vol <= 0.0 or not math.isfinite(vol):
        return 0.0
    lo, hi, oi, ci, pref = bisect_left(pos._bp, min(p1, p2)), bisect_right(pos._bp, max(p1, p2)) - 1, pos.get_active_bin_idx(p1), pos.get_active_bin_idx(p2), pos._sp(tvl)
    if lo <= hi:
        for i in (oi, ci):
            if i is not None:
                lo, hi = min(lo, i), max(hi, i)
        return vol / (hi - lo + 1) * nm * float(pref[hi + 1] - pref[lo])
    if oi is None and ci is None:
        return 0.0
    if oi is not None and (ci is None or oi == ci):
        return vol * nm * float(pref[oi + 1] - pref[oi])
    return vol * nm * float(pref[ci + 1] - pref[ci]) if oi is None else vol * 0.5 * nm * float(pref[oi + 1] - pref[oi] + pref[ci + 1] - pref[ci])
simulate_candle_fees = lambda st, pool, po, pc, vol, tvl=500000.0: 0.0 if st.position is None or st.position.bin_liquidity is None else _leg_fee(st.position, fee_pct_to_fraction(pool.base_fee_pct) * (1.0 - pool.protocol_fee_pct / 100.0), float(po), float(pc), float(vol), float(tvl))
def compute_position_il_usd(pos: Position | None, px: float) -> float:
    if pos is None or pos.bin_liquidity is None or pos.center_price <= 0.0 or px <= 0.0:
        return 0.0
    p0, bp, bil, ail = float(pos.center_price), pos._bp, 0.0, 0.0
    if pos._be > 0 and px < bp[pos._be - 1] and (k := bisect_right(bp, px, 0, pos._be)) < pos._be:
        bil = float(pos._bls[k] - px * pos._bis[k])
    if pos._as < pos.num_bins and px > bp[pos._as] and (m := bisect_left(bp, px, pos._as, pos.num_bins) - pos._as) > 0:
        ail = float((px * pos._alp[m] - pos._abp[m]) / p0)
    return max(0.0, bil + ail + (0.5 * pos._als * abs(px - p0) / p0 if pos._als > 0.0 else 0.0))
simulate_candle_il = lambda st, pool, po, pc: compute_position_il_usd(st.position, pc)
estimate_portfolio_value = lambda st, px: 0.0 if st.position is None else max((st.position.capital_usd * (0.5 + 0.5 * px / p0) if (p0 := st.initial_price or st.position.center_price) > 0.0 else st.position.capital_usd) + st.total_fees_usd - abs(st.total_il_usd), 0.0)
def run_backtest(candles: pd.DataFrame, pool: PoolConfig, strategy_fn, initial_capital=1000.0, tvl_estimate_usd=500000.0) -> dict:
    if candles is None or candles.empty:
        raise ValueError('candles must not be empty')
    cap, tvl = _pos(initial_capital, 'initial_capital'), _pos(tvl_estimate_usd, 'tvl')
    n, st, dv = len(candles), BacktestState(), tvl * 0.01
    op, hi, lo, cl = [candles[k].to_numpy(dtype=np.float64, copy=False) for k in ('open', 'high', 'low', 'close')]
    rv = pd.to_numeric(candles['volume'], errors='coerce').to_numpy(dtype=np.float64, copy=False) if 'volume' in candles else None
    vols = np.where(np.isfinite(rv) & (rv >= 0.0), rv, dv) if rv is not None else np.full(n, dv, dtype=np.float64)
    ts, st.initial_price = candles['timestamp'].tolist() if 'timestamp' in candles else None, float(cl[0])
    mk = lambda i: {'open': float(op[i]), 'high': float(hi[i]), 'low': float(lo[i]), 'close': float(cl[i]), 'volume': float(vols[i]), **({'timestamp': ts[i]} if ts is not None else {})}
    d0 = strategy_fn(st, pool, mk(0), 0)
    st.position = Position(d0.get('center_price', float(cl[0])), d0.get('num_bins', 69), d0.get('shape', 'spot'), d0.get('capital_usd', cap))
    st.position.initialize(pool)
    nm, prev_il, last_i = fee_pct_to_fraction(pool.base_fee_pct) * (1.0 - pool.protocol_fee_pct / 100.0), 0.0, 0
    for i in range(1, n):
        last_i, st.candles_total = i, st.candles_total + 1
        po, ph, pl, pc, vv, cur = float(op[i]), float(hi[i]), float(lo[i]), float(cl[i]), float(vols[i]), st.position
        st.candles_in_range += int(cur.is_in_range(pc))
        fees, uil = sum(_leg_fee(cur, nm, a, b, vv * w, tvl) for a, b, w in ((po, ph, 0.5), (ph, pl, 0.3), (pl, pc, 0.2))), compute_position_il_usd(cur, pc)
        st.total_fees_usd, st.total_il_usd = st.total_fees_usd + fees, st.realized_il_usd + uil
        st.fee_log.append(fees)
        st.il_log.append(st.total_il_usd - prev_il)
        prev_il = st.total_il_usd
        st.portfolio_value_log.append(estimate_portfolio_value(st, pc))
        if (act := (dec := strategy_fn(st, pool, mk(i), i)).get('action', 'hold')) == 'rebalance':
            st.realized_il_usd += uil + cur.capital_usd * 0.5 * 0.0005
            st.total_il_usd = prev_il = st.realized_il_usd
            np_pos = Position(dec.get('center_price', pc), dec.get('num_bins', cur.num_bins), dec.get('shape', cur.shape), dec.get('capital_usd', cur.capital_usd))
            np_pos.initialize(pool)
            st.position, st.num_rebalances = np_pos, st.num_rebalances + 1
            st.rebalance_log.append({'candle_idx': i, 'price': pc, 'new_center': np_pos.center_price, 'new_bins': np_pos.num_bins, 'new_shape': np_pos.shape})
        elif act == 'exit':
            break
    hrs = max((pd.Timestamp(ts[min(last_i, n - 1)]) - pd.Timestamp(ts[0])).total_seconds() / 3600.0, 1.0) if ts and n > 1 else float(n)
    return {'total_fees_usd': st.total_fees_usd, 'total_il_usd': st.total_il_usd, 'initial_capital_usd': cap, 'num_rebalances': st.num_rebalances, 'time_in_range_pct': st.candles_in_range / max(st.candles_total, 1) * 100.0, 'hours_elapsed': hrs, 'final_portfolio_value_usd': estimate_portfolio_value(st, float(cl[-1])), 'fee_log': st.fee_log, 'il_log': st.il_log, 'rebalance_log': st.rebalance_log, 'portfolio_value_log': st.portfolio_value_log}
