from __future__ import annotations; from dataclasses import dataclass, field; import math; from typing import TYPE_CHECKING, Any
if TYPE_CHECKING:
    from .warehouse import BinState
Q64 = 1 << 64; U64_MAX = (1 << 64) - 1; U128_MAX = (1 << 128) - 1; FEE_SCALE = 1000000000; MAX_FEE = 100000000; BPS_DEN = 10000; CAP_SCALE = 1000000000
_POW10_INT = tuple((10 ** i for i in range(19))); _POW10_FLT = tuple((float(10 ** i) for i in range(19)))
class LedgerError(ValueError):
    pass
def _assert(cond: bool, code: str) -> None:
    if not cond:
        raise LedgerError(code)
def scaled_float(v: float, decimals: int, ceil: bool=False) -> int:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or (not math.isfinite(v)) or (v < 0) or (not isinstance(decimals, int)) or (not 0 <= decimals <= 18):
        raise LedgerError('INVALID_RESEARCH_AMOUNT')
    if v == 0:
        return 0
    num, den = float(v).as_integer_ratio(); scaled = num * _POW10_INT[decimals]; q = (scaled + den - 1) // den if ceil else scaled // den
    if q > U64_MAX:
        raise LedgerError('RAW_AMOUNT_OVERFLOW')
    return q
def raw_to_human(raw: int, decimals: int) -> float:
    return float(raw) / (_POW10_FLT[decimals] if 0 <= decimals <= 18 else 10 ** decimals)
def fee_rate_from_state(fee_state: dict[str, Any], bin_step: int) -> tuple[int, int, int, float, float]:
    _assert(isinstance(bin_step, int) and 0 < bin_step <= 65535, 'INVALID_BIN_STEP'); st, vr = (fee_state['static'], fee_state['variable'])
    bf, pw, vc, va, proto = (int(st['base_factor']), int(st['base_fee_power_factor']), int(st['variable_fee_control']), int(vr['volatility_accumulator']), int(st['protocol_share']))
    _assert(0 <= bf <= 65535 and 0 <= pw <= 18, 'INVALID_BASE_FEE'); _assert(0 <= vc < 1 << 32 and 0 <= va < 1 << 32, 'INVALID_VAR_FEE')
    _assert(0 <= proto <= BPS_DEN, 'INVALID_PROTOCOL_SHARE'); b = bf * bin_step * 10 * 10 ** pw
    v = (vc * (va * bin_step) ** 2 + 99999999999) // 100000000000; tot = MAX_FEE if b + v > MAX_FEE else b + v
    return (b, v, tot, tot / 100000.0, proto / float(BPS_DEN))
def checkpoint_fees(share: int, growth_x: int, growth_y: int) -> tuple[int, int]:
    _assert(0 <= share <= U128_MAX and 0 <= growth_x <= U128_MAX and (0 <= growth_y <= U128_MAX), 'CHECKPOINT_DOMAIN')
    if share == 0:
        return (0, 0)
    sh = share >> 64; return (sh * growth_x >> 64, sh * growth_y >> 64)
@dataclass(frozen=True)
class ShareAllocation:
    bin_id: int
    share_raw: int; deposit_x_raw: int; deposit_y_raw: int; external_supply_raw: int; projected_supply_raw: int; opening_principal_x_raw: int
    opening_principal_y_raw: int; rounding_dust_x_raw: int; rounding_dust_y_raw: int
def proportional_share(bin_state: BinState, deposit_x_raw: int, deposit_y_raw: int, active_id: int, max_bin_share: float=0.1) -> ShareAllocation:
    x, y, s, p, dx, dy = (bin_state.amount_x_raw, bin_state.amount_y_raw, bin_state.liquidity_supply_raw, bin_state.price_q64_raw, deposit_x_raw, deposit_y_raw)
    _assert(0 <= x <= U64_MAX and 0 <= y <= U64_MAX and (0 <= dx <= U64_MAX) and (0 <= dy <= U64_MAX) and (s > 0) and (p > 0) and (dx + dy > 0), 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT')
    _assert(bin_state.array_version in (2, 3) and (not bin_state.has_active_orders), 'PAPER_SHARE_ORDER_STATE')
    _assert(not (bin_state.bin_id < active_id and (x > 0 or dx > 0)) and (not (bin_state.bin_id > active_id and (y > 0 or dy > 0))), 'PAPER_SHARE_WRONG_SIDE')
    diff, tol = (abs(dx * y - dy * x), max(x, y) if x > 0 and y > 0 else 0)
    _assert(x + y > 0 and (x > 0 or dx == 0) and (y > 0 or dy == 0) and (dx * y == dy * x if x == 0 or y == 0 else dx > 0 and dy > 0 and (diff <= tol)), 'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT')
    share = min(s * dx // x, s * dy // y) if x > 0 and y > 0 else s * dx // x if x > 0 else s * dy // y
    _assert(share > 0 and share * 10 <= s and (s + share < 1 << 128), 'PAPER_SHARE_LIMIT_OR_DUST'); cap = scaled_float(max_bin_share, 9)
    _assert(0 < cap and share * CAP_SCALE <= cap * (s + share), 'PAPER_SHARE_CONFIGURED_LIMIT')
    px, py = (share * (x + dx) // (s + share), share * (y + dy) // (s + share)); _assert(px <= dx and py <= dy, 'PAPER_SHARE_PRINCIPAL_DOMAIN')
    return ShareAllocation(bin_state.bin_id, share, dx, dy, s, s + share, px, py, dx - px, dy - py)
def principal_for_shares(bins_map: dict[int, BinState], shares: list[tuple[int, int]]) -> tuple[int, int]:
    px = py = 0
    for bid, share in shares:
        b = bins_map.get(bid); _assert(b is not None and b.array_version in (2, 3) and (not b.has_active_orders), 'PAPER_SNAPSHOT_BIN_UNAVAILABLE')
        s = b.liquidity_supply_raw; _assert(s > 0 and share * 10 <= s, 'PAPER_SNAPSHOT_SHARE_LIMIT'); px += share * b.amount_x_raw // s
        py += share * b.amount_y_raw // s
    return (px, py)
def interval_fees(prev_bins: dict[int, BinState], curr_bins: dict[int, BinState], shares: list[tuple[int, int]], accumulated: dict[int, tuple[int, int]] | None=None) -> tuple[int, int, dict[int, tuple[int, int]]]:
    prior = dict(accumulated or {}); _assert(not prior or len(prior) == len(shares), 'PAPER_FEE_ACCUMULATOR_SCOPE'); fx_tot = fy_tot = 0
    next_g: dict[int, tuple[int, int]] = {}
    for bid, share in shares:
        a, b = (prev_bins.get(bid), curr_bins.get(bid))
        _assert(a is not None and b is not None and (a.array_version == b.array_version) and (a.price_q64_raw == b.price_q64_raw) and (a.price_q64_raw > 0), 'PAPER_FEE_BIN_MISSING_OR_CHANGED')
        _assert(not a.has_active_orders and (not b.has_active_orders), 'PAPER_FEE_LIMIT_ORDER_UNSUPPORTED')
        s0, s1 = (a.liquidity_supply_raw, b.liquidity_supply_raw); _assert(share > 0 and share * 10 <= s0 and (share * 10 <= s1), 'PAPER_FEE_SHARE_LIMIT')
        _assert(not prior or bid in prior, 'PAPER_FEE_ACCUMULATOR_SCOPE')
        _assert(b.fee_x_per_token_raw >= a.fee_x_per_token_raw and b.fee_y_per_token_raw >= a.fee_y_per_token_raw, 'PAPER_FEE_GROWTH_REGRESSED')
        s_sum, denom = (s0 + s1, s0 + s1 + 2 * share); px0, py0 = prior.get(bid, (0, 0))
        gx = px0 + (b.fee_x_per_token_raw - a.fee_x_per_token_raw) * s_sum // denom
        gy = py0 + (b.fee_y_per_token_raw - a.fee_y_per_token_raw) * s_sum // denom; sh = share >> 64; fx_tot += sh * gx >> 64; fy_tot += sh * gy >> 64
        next_g[bid] = (gx, gy)
    return (fx_tot, fy_tot, next_g)
def map_human_bins_to_shares(bins_map: dict[int, BinState], active_id: int, planned_bins: list[dict[str, float]], decimals_x: int, decimals_y: int, wallet_x_raw: int, wallet_y_raw: int, min_quote_reserve: float, operation_cost_quote: float, max_bin_share: float=0.1) -> list[ShareAllocation]:
    n = len(planned_bins); _assert(0 < n <= 256, 'PAPER_SHARE_DUST_OR_RANGE')
    ordered = planned_bins if all((int(planned_bins[i]['id']) < int(planned_bins[i + 1]['id']) for i in range(n - 1))) else sorted(planned_bins, key=lambda r: int(r['id']))
    seen: set[int] = set()
    allocs: list[ShareAllocation] = []; tot_x = tot_y = 0
    for item in ordered:
        bid = int(item['id']); bstate = bins_map.get(bid); _assert(bid not in seen and bstate is not None, 'BIN_NOT_OBSERVED_OR_DUPLICATE'); seen.add(bid)
        dx, dy = (scaled_float(float(item['x']), decimals_x), scaled_float(float(item['y']), decimals_y))
        _assert(dx > 0 or dy > 0, 'PAPER_SHARE_DUST_OR_RANGE'); tot_x += dx; tot_y += dy
        allocs.append(proportional_share(bstate, dx, dy, active_id, max_bin_share=max_bin_share))
    reserve = scaled_float(min_quote_reserve, decimals_y, ceil=True); cost = scaled_float(operation_cost_quote, decimals_y, ceil=True)
    _assert(tot_x <= wallet_x_raw and tot_y + reserve + cost <= wallet_y_raw, 'EXACT_BUDGET_EXCEEDED'); return allocs
@dataclass
class PaperLedger:
    decimals_x: int
    decimals_y: int; wallet_x_raw: int; wallet_y_raw: int; baseline_x_raw: int; baseline_y_raw: int; initial_nav_y: float
    shares: list[tuple[int, int]] = field(default_factory=list)
    acc_growth: dict[int, tuple[int, int]] = field(default_factory=dict); principal_x_raw: int = 0; principal_y_raw: int = 0; pending_fee_x_raw: int = 0
    pending_fee_y_raw: int = 0; fee_carry_x_raw: int = 0; fee_carry_y_raw: int = 0; claimed_fee_x_raw: int = 0; claimed_fee_y_raw: int = 0
    cost_y_raw: int = 0; turnover_y_raw: int = 0
    rebalances: int = 0
    entries: int = 0; last_action_time: int = -10 ** 12; pending_intent: dict[str, Any] | None = None
    warnings: list[str] = field(default_factory=list)
    peak_nav_y: float = 0.0; max_drawdown_pct: float = 0.0; max_drawdown_y: float = 0.0
    def __post_init__(self) -> None:
        self.peak_nav_y = self.initial_nav_y
    @property
    def is_open(self) -> bool:
        return len(self.shares) > 0
    def total_balances_raw(self) -> tuple[int, int]:
        return (self.wallet_x_raw + self.principal_x_raw + self.pending_fee_x_raw, self.wallet_y_raw + self.principal_y_raw + self.pending_fee_y_raw)
    def mark_values(self, price_human: float) -> dict[str, float]:
        tx_r, ty_r = self.total_balances_raw(); tx, ty = (raw_to_human(tx_r, self.decimals_x), raw_to_human(ty_r, self.decimals_y))
        nav_y = tx * price_human + ty
        hodl_y = raw_to_human(self.baseline_x_raw, self.decimals_x) * price_human + raw_to_human(self.baseline_y_raw, self.decimals_y)
        alpha_y, pnl_y = (nav_y - hodl_y, nav_y - self.initial_nav_y)
        gfee_y = raw_to_human(self.claimed_fee_x_raw + self.pending_fee_x_raw, self.decimals_x) * price_human + raw_to_human(self.claimed_fee_y_raw + self.pending_fee_y_raw, self.decimals_y)
        cost_y = raw_to_human(self.cost_y_raw, self.decimals_y)
        if nav_y > self.peak_nav_y:
            self.peak_nav_y = nav_y
        dd_y = max(0.0, self.peak_nav_y - nav_y); dd_pct = dd_y / self.peak_nav_y if self.peak_nav_y > 1e-12 else 0.0
        if dd_y > self.max_drawdown_y:
            self.max_drawdown_y = dd_y
        if dd_pct > self.max_drawdown_pct:
            self.max_drawdown_pct = dd_pct
        return {'nav_y': nav_y, 'hodl_y': hodl_y, 'alpha_y': alpha_y, 'pnl_y': pnl_y, 'gross_fee_y': gfee_y, 'cost_y': cost_y, 'il_inventory_y': alpha_y - (gfee_y - cost_y), 'ratio': tx * price_human / nav_y if nav_y > 1e-12 else 0.0, 'drawdown_pct': dd_pct}
    def update_on_snapshot(self, prev_bins: dict[int, BinState], curr_bins: dict[int, BinState]) -> None:
        if not self.shares:
            return
        try:
            self.principal_x_raw, self.principal_y_raw = principal_for_shares(curr_bins, self.shares)
        except LedgerError as exc:
            self.warnings.append(f'PRINCIPAL_UPDATE:{exc}'); return
        try:
            fx, fy, self.acc_growth = interval_fees(prev_bins, curr_bins, self.shares, self.acc_growth); self.pending_fee_x_raw = self.fee_carry_x_raw + fx
            self.pending_fee_y_raw = self.fee_carry_y_raw + fy
        except LedgerError as exc:
            self.warnings.append(f'FEE_UPDATE:{exc}')
    def _pay_cost(self, cost_quote: float) -> int:
        c_raw = scaled_float(cost_quote, self.decimals_y, ceil=True); _assert(c_raw <= self.wallet_y_raw, 'PAPER_ADAPTIVE_COST_UNFUNDED')
        self.wallet_y_raw -= c_raw; self.cost_y_raw += c_raw; return c_raw
    def _claim_pending(self) -> None:
        self.wallet_x_raw += self.pending_fee_x_raw; self.wallet_y_raw += self.pending_fee_y_raw; self.claimed_fee_x_raw += self.pending_fee_x_raw
        self.claimed_fee_y_raw += self.pending_fee_y_raw; self.pending_fee_x_raw = self.pending_fee_y_raw = self.fee_carry_x_raw = self.fee_carry_y_raw = 0
    def _release_all(self, curr_bins: dict[int, BinState]) -> tuple[int, int]:
        if self.shares:
            try:
                px, py = principal_for_shares(curr_bins, self.shares)
            except LedgerError:
                px, py = (self.principal_x_raw, self.principal_y_raw)
        else:
            px = py = 0
        self.wallet_x_raw += px; self.wallet_y_raw += py; self.principal_x_raw = self.principal_y_raw = 0; self.shares, self.acc_growth = ([], {})
        return (px, py)
    def apply_action(self, action_type: str, curr_bins: dict[int, BinState], active_id: int, price_q64_raw: int, t: int, operation_cost_quote: float, min_quote_reserve: float, max_bin_share: float, max_rebalances: int, max_turnover_y: float, planned_bins: list[dict[str, float]] | None=None, reduce_fraction: float=0.5) -> dict[str, Any]:
        if action_type in ('NO_LP', 'HOLD'):
            return {'status': 'NO_ACTION', 'action': action_type}
        if action_type == 'REMOVE_AND_HOLD':
            _assert(self.is_open, 'REMOVE_REQUIRES_OPEN'); self._pay_cost(operation_cost_quote); rx, ry = self._release_all(curr_bins)
            self._claim_pending(); self.turnover_y_raw += ry + rx * price_q64_raw // Q64; self.last_action_time = t
            return {'status': 'CONFIRMED', 'action': action_type}
        if action_type == 'REDUCE':
            _assert(self.is_open and 0.0 < reduce_fraction < 1.0, 'PAPER_ADAPTIVE_REDUCE_FRACTION')
            den, fnum = (1000000000, scaled_float(reduce_fraction, 9))
            new_sh = [(bid, s) for bid, sh in self.shares if (s := (sh * (den - fnum) // den)) > 0]; _assert(len(new_sh) > 0, 'PAPER_ADAPTIVE_REDUCE_DUST')
            ret_x, ret_y = principal_for_shares(curr_bins, new_sh); dx, dy = (max(0, self.principal_x_raw - ret_x), max(0, self.principal_y_raw - ret_y))
            self._pay_cost(operation_cost_quote); self.wallet_x_raw += dx; self.wallet_y_raw += dy
            self.principal_x_raw, self.principal_y_raw, self.shares = (ret_x, ret_y, new_sh)
            self.fee_carry_x_raw, self.fee_carry_y_raw = (self.pending_fee_x_raw, self.pending_fee_y_raw)
            self.acc_growth = {bid: (0, 0) for bid, _ in new_sh}; self.turnover_y_raw += dy + dx * price_q64_raw // Q64; self.last_action_time = t
            return {'status': 'CONFIRMED', 'action': action_type}
        _assert(action_type in ('OPEN', 'REPOSITION'), f'UNSUPPORTED_ACTION:{action_type}'); _assert(bool(planned_bins), 'EMPTY_PLANNED_BINS')
        reentry = action_type == 'OPEN' and self.entries > 0
        if action_type == 'OPEN':
            _assert(not self.is_open, 'OPEN_REQUIRES_FLAT'); _assert(not reentry or self.rebalances < max_rebalances, 'PAPER_ADAPTIVE_REENTRY_BUDGET')
        else:
            _assert(self.is_open and self.rebalances < max_rebalances, 'PAPER_ADAPTIVE_REPOSITION')
        snap = (self.wallet_x_raw, self.wallet_y_raw, self.principal_x_raw, self.principal_y_raw, self.pending_fee_x_raw, self.pending_fee_y_raw, self.fee_carry_x_raw, self.fee_carry_y_raw, self.claimed_fee_x_raw, self.claimed_fee_y_raw, self.cost_y_raw, self.turnover_y_raw, list(self.shares), dict(self.acc_growth))
        try:
            self._pay_cost(operation_cost_quote); rx = ry = 0
            if action_type == 'REPOSITION':
                rx, ry = self._release_all(curr_bins); self._claim_pending()
            allocs = map_human_bins_to_shares(curr_bins, active_id, planned_bins or [], self.decimals_x, self.decimals_y, self.wallet_x_raw, self.wallet_y_raw, min_quote_reserve, 0.0, max_bin_share)
            dep_x, dep_y = (sum((a.deposit_x_raw for a in allocs)), sum((a.deposit_y_raw for a in allocs)))
            add_turn = 0 if action_type == 'OPEN' and (not reentry) else ry + rx * price_q64_raw // Q64 + dep_y + dep_x * price_q64_raw // Q64
            _assert(self.turnover_y_raw + add_turn <= scaled_float(max_turnover_y, self.decimals_y), 'PAPER_ADAPTIVE_TURNOVER_OR_RESERVE')
            self.wallet_x_raw = self.wallet_x_raw - dep_x + sum((a.rounding_dust_x_raw for a in allocs))
            self.wallet_y_raw = self.wallet_y_raw - dep_y + sum((a.rounding_dust_y_raw for a in allocs))
            self.shares = [(a.bin_id, a.share_raw) for a in allocs]; self.acc_growth = {a.bin_id: (0, 0) for a in allocs}
            self.principal_x_raw = sum((a.opening_principal_x_raw for a in allocs))
            self.principal_y_raw = sum((a.opening_principal_y_raw for a in allocs)); self.turnover_y_raw += add_turn
            if action_type == 'REPOSITION' or reentry:
                self.rebalances += 1
            self.entries += 1; self.last_action_time = t
            return {'status': 'CONFIRMED', 'action': action_type, 'binCount': len(allocs), 'depositXRaw': dep_x, 'depositYRaw': dep_y}
        except LedgerError:
            self.wallet_x_raw, self.wallet_y_raw, self.principal_x_raw, self.principal_y_raw, self.pending_fee_x_raw, self.pending_fee_y_raw, self.fee_carry_x_raw, self.fee_carry_y_raw, self.claimed_fee_x_raw, self.claimed_fee_y_raw, self.cost_y_raw, self.turnover_y_raw, self.shares, self.acc_growth = snap
            raise
