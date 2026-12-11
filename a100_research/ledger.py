from __future__ import annotations

from dataclasses import dataclass, field
import math
from typing import TYPE_CHECKING, Any

from .schemas import is_finite_num, is_strict_int

if TYPE_CHECKING:
    from .warehouse import BinState

Q64, U64_MAX, U128_MAX = 1 << 64, (1 << 64) - 1, (1 << 128) - 1
FEE_SCALE, MAX_FEE, BPS_DEN, CAP_SCALE = 1000000000, 100000000, 10000, 1000000000
_POW10_INT, _POW10_FLT = tuple(10 ** i for i in range(19)), tuple(float(10 ** i) for i in range(19))


class LedgerError(ValueError):
    pass


def _assert(cond: bool, code: str) -> None:
    if not cond:
        raise LedgerError(code)


def _parse_uint(v: Any, code: str = 'INVALID_FEE_INT') -> int:
    _assert(not isinstance(v, (bool, float)), code)
    if isinstance(v, int):
        _assert(v >= 0, code)
        return v
    if isinstance(v, str) and (s := v.strip()) and s.isascii() and s.isdigit():
        return int(s)
    raise LedgerError(code)


def scaled_float(v: float, decimals: int, ceil: bool = False) -> int:
    if not is_finite_num(v) or v < 0 or not is_strict_int(decimals) or not 0 <= decimals <= 18:
        raise LedgerError('INVALID_RESEARCH_AMOUNT')
    if v == 0:
        return 0
    num, den = float(v).as_integer_ratio()
    scaled = num * _POW10_INT[decimals]
    q = (scaled + den - 1) // den if ceil else scaled // den
    _assert(q <= U64_MAX, 'RAW_AMOUNT_OVERFLOW')
    return q


def raw_to_human(raw: int, decimals: int) -> float:
    _assert(is_strict_int(raw) and is_strict_int(decimals) and 0 <= decimals <= 18, 'INVALID_RESEARCH_AMOUNT')
    return float(raw) / _POW10_FLT[decimals]


def fee_rate_from_state(fee_state: dict[str, Any], bin_step: int) -> tuple[int, int, int, float, float]:
    _assert(is_strict_int(bin_step) and 0 < bin_step <= 65535 and isinstance(fee_state, dict), 'INVALID_FEE_STATE')
    st, vr = fee_state['static'], fee_state['variable']
    bf, pw = _parse_uint(st['base_factor'], 'INVALID_BASE_FEE'), _parse_uint(st['base_fee_power_factor'], 'INVALID_BASE_FEE')
    vc, va = _parse_uint(st['variable_fee_control'], 'INVALID_VAR_FEE'), _parse_uint(vr['volatility_accumulator'], 'INVALID_VAR_FEE')
    proto = _parse_uint(st['protocol_share'], 'INVALID_PROTOCOL_SHARE')
    _assert(0 <= bf <= 65535 and 0 <= pw <= 18, 'INVALID_BASE_FEE')
    _assert(0 <= vc < (1 << 32) and 0 <= va < (1 << 32) and 0 <= proto <= BPS_DEN, 'INVALID_VAR_FEE')
    b = bf * bin_step * 10 * _POW10_INT[pw]
    v = (vc * (va * bin_step) ** 2 + 99999999999) // 100000000000
    tot = min(MAX_FEE, b + v)
    return (b, v, tot, tot / 100000.0, proto / float(BPS_DEN))


def checkpoint_fees(share: int, growth_x: int, growth_y: int) -> tuple[int, int]:
    _assert(all(is_strict_int(z) and 0 <= z <= U128_MAX for z in (share, growth_x, growth_y)), 'CHECKPOINT_DOMAIN')
    return (0, 0) if share == 0 else ((share >> 64) * growth_x >> 64, (share >> 64) * growth_y >> 64)


@dataclass(frozen=True)
class ShareAllocation:
    bin_id: int
    share_raw: int
    deposit_x_raw: int
    deposit_y_raw: int
    external_supply_raw: int
    projected_supply_raw: int
    opening_principal_x_raw: int
    opening_principal_y_raw: int
    rounding_dust_x_raw: int
    rounding_dust_y_raw: int


def proportional_share(
    bin_state: BinState, deposit_x_raw: int, deposit_y_raw: int, active_id: int, max_bin_share: float = 0.1,
) -> ShareAllocation:
    _assert(is_strict_int(deposit_x_raw) and is_strict_int(deposit_y_raw) and is_strict_int(active_id), 'INVALID_INT')
    x, y, s, p = bin_state.amount_x_raw, bin_state.amount_y_raw, bin_state.liquidity_supply_raw, bin_state.price_q64_raw
    dx, dy = deposit_x_raw, deposit_y_raw
    _assert(0 <= x <= U64_MAX and 0 <= y <= U64_MAX and 0 <= dx <= U64_MAX and 0 <= dy <= U64_MAX
            and s > 0 and p > 0 and dx + dy > 0, 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT')
    _assert(bin_state.array_version in (2, 3) and not bin_state.has_active_orders, 'PAPER_SHARE_ORDER_STATE')
    _assert(not (bin_state.bin_id < active_id and (x > 0 or dx > 0))
            and not (bin_state.bin_id > active_id and (y > 0 or dy > 0)), 'PAPER_SHARE_WRONG_SIDE')
    tol = max(x, y) if x > 0 and y > 0 else 0
    _assert(x + y > 0 and (x > 0 or dx == 0) and (y > 0 or dy == 0)
            and (dx * y == dy * x if x == 0 or y == 0 else dx > 0 and dy > 0 and abs(dx * y - dy * x) <= tol),
            'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT')
    share = min(s * dx // x, s * dy // y) if x > 0 and y > 0 else (s * dx // x if x > 0 else s * dy // y)
    _assert(share > 0 and share * 10 <= s and s + share < (1 << 128), 'PAPER_SHARE_LIMIT_OR_DUST')
    cap = scaled_float(max_bin_share, 9)
    _assert(cap > 0 and share * CAP_SCALE <= cap * (s + share), 'PAPER_SHARE_CONFIGURED_LIMIT')
    px, py = share * (x + dx) // (s + share), share * (y + dy) // (s + share)
    _assert(px <= dx and py <= dy, 'PAPER_SHARE_PRINCIPAL_DOMAIN')
    return ShareAllocation(bin_state.bin_id, share, dx, dy, s, s + share, px, py, dx - px, dy - py)


def principal_for_shares(bins_map: dict[int, BinState], shares: list[tuple[int, int]]) -> tuple[int, int]:
    px = py = 0
    for bid, share in shares:
        _assert(is_strict_int(bid) and is_strict_int(share) and share > 0, 'PAPER_SNAPSHOT_SHARE_LIMIT')
        b = bins_map.get(bid)
        _assert(b is not None and b.array_version in (2, 3) and not b.has_active_orders, 'PAPER_SNAPSHOT_BIN_UNAVAILABLE')
        s = b.liquidity_supply_raw
        _assert(s > 0 and share * 10 <= s, 'PAPER_SNAPSHOT_SHARE_LIMIT')
        px, py = px + share * b.amount_x_raw // s, py + share * b.amount_y_raw // s
    return (px, py)


def interval_fees(
    prev_bins: dict[int, BinState], curr_bins: dict[int, BinState],
    shares: list[tuple[int, int]], accumulated: dict[int, tuple[int, int]] | None = None,
) -> tuple[int, int, dict[int, tuple[int, int]]]:
    prior = dict(accumulated or {})
    _assert(not prior or len(prior) == len(shares), 'PAPER_FEE_ACCUMULATOR_SCOPE')
    fx_tot = fy_tot = 0
    next_g: dict[int, tuple[int, int]] = {}
    for bid, share in shares:
        _assert(is_strict_int(bid) and is_strict_int(share) and share > 0, 'PAPER_FEE_SHARE_LIMIT')
        a, b = prev_bins.get(bid), curr_bins.get(bid)
        _assert(a is not None and b is not None and a.array_version == b.array_version
                and a.price_q64_raw == b.price_q64_raw and a.price_q64_raw > 0, 'PAPER_FEE_BIN_MISSING_OR_CHANGED')
        _assert(not a.has_active_orders and not b.has_active_orders, 'PAPER_FEE_LIMIT_ORDER_UNSUPPORTED')
        s0, s1 = a.liquidity_supply_raw, b.liquidity_supply_raw
        _assert(share * 10 <= s0 and share * 10 <= s1, 'PAPER_FEE_SHARE_LIMIT')
        _assert(not prior or bid in prior, 'PAPER_FEE_ACCUMULATOR_SCOPE')
        _assert(b.fee_x_per_token_raw >= a.fee_x_per_token_raw and b.fee_y_per_token_raw >= a.fee_y_per_token_raw,
                'PAPER_FEE_GROWTH_REGRESSED')
        s_sum, denom = s0 + s1, s0 + s1 + 2 * share
        px0, py0 = prior.get(bid, (0, 0))
        gx = px0 + (b.fee_x_per_token_raw - a.fee_x_per_token_raw) * s_sum // denom
        gy = py0 + (b.fee_y_per_token_raw - a.fee_y_per_token_raw) * s_sum // denom
        sh = share >> 64
        fx_tot, fy_tot = fx_tot + (sh * gx >> 64), fy_tot + (sh * gy >> 64)
        next_g[bid] = (gx, gy)
    return (fx_tot, fy_tot, next_g)


def map_human_bins_to_shares(
    bins_map: dict[int, BinState], active_id: int, planned_bins: list[dict[str, float]],
    decimals_x: int, decimals_y: int, wallet_x_raw: int, wallet_y_raw: int,
    min_quote_reserve: float, operation_cost_quote: float, max_bin_share: float = 0.1,
) -> list[ShareAllocation]:
    _assert(is_strict_int(active_id) and is_strict_int(decimals_x) and is_strict_int(decimals_y), 'INVALID_INT')
    _assert(0 < (n := len(planned_bins)) <= 256, 'PAPER_SHARE_DUST_OR_RANGE')
    for item in planned_bins:
        _assert(isinstance(item, dict) and {'id', 'x', 'y'} <= item.keys() and is_strict_int(item['id']),
                'BIN_NOT_OBSERVED_OR_DUPLICATE')
    ordered = (planned_bins if all(planned_bins[i]['id'] < planned_bins[i + 1]['id'] for i in range(n - 1))
               else sorted(planned_bins, key=lambda r: r['id']))
    seen, allocs, tot_x, tot_y = set(), [], 0, 0
    for item in ordered:
        bid = item['id']
        bstate = bins_map.get(bid)
        _assert(bid not in seen and bstate is not None, 'BIN_NOT_OBSERVED_OR_DUPLICATE')
        seen.add(bid)
        dx, dy = scaled_float(item['x'], decimals_x), scaled_float(item['y'], decimals_y)
        _assert(dx > 0 or dy > 0, 'PAPER_SHARE_DUST_OR_RANGE')
        tot_x, tot_y = tot_x + dx, tot_y + dy
        allocs.append(proportional_share(bstate, dx, dy, active_id, max_bin_share=max_bin_share))
    reserve = scaled_float(min_quote_reserve, decimals_y, ceil=True)
    cost = scaled_float(operation_cost_quote, decimals_y, ceil=True)
    _assert(tot_x <= wallet_x_raw and tot_y + reserve + cost <= wallet_y_raw, 'EXACT_BUDGET_EXCEEDED')
    return allocs


_SNAP_FIELDS = (
    'wallet_x_raw', 'wallet_y_raw', 'principal_x_raw', 'principal_y_raw', 'pending_fee_x_raw', 'pending_fee_y_raw',
    'fee_carry_x_raw', 'fee_carry_y_raw', 'claimed_fee_x_raw', 'claimed_fee_y_raw', 'cost_y_raw', 'turnover_y_raw',
    'rebalances', 'entries', 'last_action_time',
)


@dataclass
class PaperLedger:
    decimals_x: int
    decimals_y: int
    wallet_x_raw: int
    wallet_y_raw: int
    baseline_x_raw: int
    baseline_y_raw: int
    initial_nav_y: float
    shares: list[tuple[int, int]] = field(default_factory=list)
    acc_growth: dict[int, tuple[int, int]] = field(default_factory=dict)
    principal_x_raw: int = 0
    principal_y_raw: int = 0
    pending_fee_x_raw: int = 0
    pending_fee_y_raw: int = 0
    fee_carry_x_raw: int = 0
    fee_carry_y_raw: int = 0
    claimed_fee_x_raw: int = 0
    claimed_fee_y_raw: int = 0
    cost_y_raw: int = 0
    turnover_y_raw: int = 0
    rebalances: int = 0
    entries: int = 0
    last_action_time: int = -10 ** 12
    pending_intent: dict[str, Any] | None = None
    warnings: list[str] = field(default_factory=list)
    peak_nav_y: float = 0.0
    max_drawdown_pct: float = 0.0
    max_drawdown_y: float = 0.0

    def __post_init__(self) -> None:
        self.peak_nav_y = self.initial_nav_y

    @property
    def is_open(self) -> bool:
        return len(self.shares) > 0

    def total_balances_raw(self) -> tuple[int, int]:
        return (self.wallet_x_raw + self.principal_x_raw + self.pending_fee_x_raw,
                self.wallet_y_raw + self.principal_y_raw + self.pending_fee_y_raw)

    def mark_values(self, price_human: float) -> dict[str, float]:
        hx, hy = lambda r: raw_to_human(r, self.decimals_x), lambda r: raw_to_human(r, self.decimals_y)
        tx_r, ty_r = self.total_balances_raw()
        tx, ty = hx(tx_r), hy(ty_r)
        nav_y, hodl_y = tx * price_human + ty, hx(self.baseline_x_raw) * price_human + hy(self.baseline_y_raw)
        alpha_y, pnl_y = nav_y - hodl_y, nav_y - self.initial_nav_y
        gfee_y = (hx(self.claimed_fee_x_raw + self.pending_fee_x_raw) * price_human
                  + hy(self.claimed_fee_y_raw + self.pending_fee_y_raw))
        cost_y = hy(self.cost_y_raw)
        self.peak_nav_y = max(self.peak_nav_y, nav_y)
        dd_y = max(0.0, self.peak_nav_y - nav_y)
        dd_pct = dd_y / self.peak_nav_y if self.peak_nav_y > 1e-12 else 0.0
        self.max_drawdown_y, self.max_drawdown_pct = max(self.max_drawdown_y, dd_y), max(self.max_drawdown_pct, dd_pct)
        return {'nav_y': nav_y, 'hodl_y': hodl_y, 'alpha_y': alpha_y, 'pnl_y': pnl_y, 'gross_fee_y': gfee_y,
                'cost_y': cost_y, 'il_inventory_y': alpha_y - (gfee_y - cost_y),
                'ratio': tx * price_human / nav_y if nav_y > 1e-12 else 0.0, 'drawdown_pct': dd_pct}

    def update_on_snapshot(self, prev_bins: dict[int, BinState], curr_bins: dict[int, BinState]) -> None:
        if not self.shares:
            return
        try:
            self.principal_x_raw, self.principal_y_raw = principal_for_shares(curr_bins, self.shares)
        except LedgerError as exc:
            self.warnings.append(f'PRINCIPAL_UPDATE:{exc}')
            return
        try:
            fx, fy, self.acc_growth = interval_fees(prev_bins, curr_bins, self.shares, self.acc_growth)
            self.pending_fee_x_raw, self.pending_fee_y_raw = self.fee_carry_x_raw + fx, self.fee_carry_y_raw + fy
        except LedgerError as exc:
            self.warnings.append(f'FEE_UPDATE:{exc}')

    def _pay_cost(self, cost_quote: float) -> int:
        c_raw = scaled_float(cost_quote, self.decimals_y, ceil=True)
        _assert(c_raw <= self.wallet_y_raw, 'PAPER_ADAPTIVE_COST_UNFUNDED')
        self.wallet_y_raw -= c_raw
        self.cost_y_raw += c_raw
        return c_raw

    def _claim_pending(self) -> None:
        self.wallet_x_raw += self.pending_fee_x_raw
        self.wallet_y_raw += self.pending_fee_y_raw
        self.claimed_fee_x_raw += self.pending_fee_x_raw
        self.claimed_fee_y_raw += self.pending_fee_y_raw
        self.pending_fee_x_raw = self.pending_fee_y_raw = self.fee_carry_x_raw = self.fee_carry_y_raw = 0

    def _release_all(self, curr_bins: dict[int, BinState]) -> tuple[int, int]:
        try:
            px, py = principal_for_shares(curr_bins, self.shares) if self.shares else (0, 0)
        except LedgerError:
            px, py = self.principal_x_raw, self.principal_y_raw
        self.wallet_x_raw, self.wallet_y_raw = self.wallet_x_raw + px, self.wallet_y_raw + py
        self.principal_x_raw = self.principal_y_raw = 0
        self.shares, self.acc_growth = [], {}
        return (px, py)

    def _snap(self) -> tuple[list[Any], list[tuple[int, int]], dict[int, tuple[int, int]]]:
        return ([getattr(self, k) for k in _SNAP_FIELDS], list(self.shares), dict(self.acc_growth))

    def _restore(self, snap: tuple[list[Any], list[tuple[int, int]], dict[int, tuple[int, int]]]) -> None:
        vals, self.shares, self.acc_growth = snap
        for k, v in zip(_SNAP_FIELDS, vals):
            setattr(self, k, v)

    def apply_action(
        self, action_type: str, curr_bins: dict[int, BinState], active_id: int, price_q64_raw: int, t: int,
        operation_cost_quote: float, min_quote_reserve: float, max_bin_share: float, max_rebalances: int,
        max_turnover_y: float, planned_bins: list[dict[str, float]] | None = None, reduce_fraction: float = 0.5,
    ) -> dict[str, Any]:
        _assert(is_strict_int(active_id) and is_strict_int(price_q64_raw) and price_q64_raw > 0
                and is_strict_int(t) and is_strict_int(max_rebalances), 'INVALID_LEDGER_PARAM')
        if action_type in ('NO_LP', 'HOLD'):
            return {'status': 'NO_ACTION', 'action': action_type}
        if action_type in ('REMOVE_AND_HOLD', 'REDUCE'):
            _assert(self.is_open, 'REMOVE_REQUIRES_OPEN' if action_type == 'REMOVE_AND_HOLD'
                    else 'PAPER_ADAPTIVE_REDUCE_FRACTION')
            if action_type == 'REMOVE_AND_HOLD':
                self._pay_cost(operation_cost_quote)
                rx, ry = self._release_all(curr_bins)
                self._claim_pending()
            else:
                _assert(is_finite_num(reduce_fraction) and 0.0 < reduce_fraction < 1.0, 'PAPER_ADAPTIVE_REDUCE_FRACTION')
                den, fnum = 1000000000, scaled_float(reduce_fraction, 9)
                new_sh = [(bid, s) for bid, sh in self.shares if (s := sh * (den - fnum) // den) > 0]
                _assert(len(new_sh) > 0, 'PAPER_ADAPTIVE_REDUCE_DUST')
                ret_x, ret_y = principal_for_shares(curr_bins, new_sh)
                rx, ry = max(0, self.principal_x_raw - ret_x), max(0, self.principal_y_raw - ret_y)
                self._pay_cost(operation_cost_quote)
                self.wallet_x_raw, self.wallet_y_raw = self.wallet_x_raw + rx, self.wallet_y_raw + ry
                self.principal_x_raw, self.principal_y_raw, self.shares = ret_x, ret_y, new_sh
                self.fee_carry_x_raw, self.fee_carry_y_raw = self.pending_fee_x_raw, self.pending_fee_y_raw
                self.acc_growth = {bid: (0, 0) for bid, _ in new_sh}
            self.turnover_y_raw += ry + rx * price_q64_raw // Q64
            self.last_action_time = t
            return {'status': 'CONFIRMED', 'action': action_type}
        _assert(action_type in ('OPEN', 'REPOSITION'), f'UNSUPPORTED_ACTION:{action_type}')
        _assert(isinstance(planned_bins, list) and len(planned_bins) > 0, 'EMPTY_PLANNED_BINS')
        reentry = action_type == 'OPEN' and self.entries > 0
        _assert((not self.is_open and (not reentry or self.rebalances < max_rebalances)) if action_type == 'OPEN'
                else (self.is_open and self.rebalances < max_rebalances),
                'OPEN_REQUIRES_FLAT' if action_type == 'OPEN' and self.is_open else (
                    'PAPER_ADAPTIVE_REENTRY_BUDGET' if action_type == 'OPEN' else 'PAPER_ADAPTIVE_REPOSITION'))
        snap = self._snap()
        try:
            self._pay_cost(operation_cost_quote)
            rx, ry = (self._release_all(curr_bins), self._claim_pending())[0] if action_type == 'REPOSITION' else (0, 0)
            allocs = map_human_bins_to_shares(curr_bins, active_id, planned_bins, self.decimals_x, self.decimals_y,
                                              self.wallet_x_raw, self.wallet_y_raw, min_quote_reserve, 0.0, max_bin_share)
            dep_x, dep_y = sum(a.deposit_x_raw for a in allocs), sum(a.deposit_y_raw for a in allocs)
            add_turn = (0 if action_type == 'OPEN' and not reentry else
                        ry + rx * price_q64_raw // Q64 + dep_y + dep_x * price_q64_raw // Q64)
            _assert(self.turnover_y_raw + add_turn <= scaled_float(max_turnover_y, self.decimals_y),
                    'PAPER_ADAPTIVE_TURNOVER_OR_RESERVE')
            self.wallet_x_raw = self.wallet_x_raw - dep_x + sum(a.rounding_dust_x_raw for a in allocs)
            self.wallet_y_raw = self.wallet_y_raw - dep_y + sum(a.rounding_dust_y_raw for a in allocs)
            self.shares = [(a.bin_id, a.share_raw) for a in allocs]
            self.acc_growth = {a.bin_id: (0, 0) for a in allocs}
            self.principal_x_raw = sum(a.opening_principal_x_raw for a in allocs)
            self.principal_y_raw = sum(a.opening_principal_y_raw for a in allocs)
            self.turnover_y_raw += add_turn
            self.rebalances += int(action_type == 'REPOSITION' or reentry)
            self.entries += 1
            self.last_action_time = t
            return {'status': 'CONFIRMED', 'action': action_type, 'binCount': len(allocs),
                    'depositXRaw': dep_x, 'depositYRaw': dep_y}
        except (LedgerError, ValueError, KeyError, TypeError):
            self._restore(snap)
            raise
