from __future__ import annotations

from bisect import bisect_left
from collections import Counter, defaultdict
import math
import os
from typing import Any

from . import _c_kernel
from .engine import DEFAULTS, ReplayResult, replay_segment_exact, weights as shape_weights
from .ledger import LedgerError, interval_fees, principal_for_shares, proportional_share, raw_to_human, scaled_float
from .warehouse import PoolDataset, PoolSegment, PoolSnapshot, ensure_segment_c_data

_ORACLE_SHAPES, _W_SCALE = ('spot', 'curve', 'bid_ask'), 1_000_000_000_000
_NO_ORACLE = {'available': False, 'staticOracleAlphaPct': None, 'dynamicOracleAlphaPct': None}
_entry_xy = lambda cap_y, px, entry, dx, dy: (scaled_float(cap_y * 0.5 / px, dx), scaled_float(cap_y * 0.5, dy)) if entry == 'holding' else (0, scaled_float(cap_y, dy))

def _eval_fixed_window_exact(snaps: list[PoolSnapshot], shape: str, width: int, dx: int, dy: int, init_x_raw: int, init_y_raw: int,
                             op_cost_quote: float, max_bin_share: float, min_quote_reserve: float) -> tuple[bool, float, float, float]:
    s0 = snaps[0]
    cost_r, res_r = scaled_float(op_cost_quote, dy, ceil=True), scaled_float(min_quote_reserve, dy, ceil=True)
    if init_y_raw < cost_r + res_r:
        return (False, 0.0, 0.0, 0.0)
    avail, shares, msh = (init_x_raw, init_y_raw - cost_r - res_r), [], int(round(max_bin_share * _W_SCALE))
    ux = uy = px_r = py_r = 0
    for is_bid in (True, False):
        cands = sorted((b for b in s0.bins.values() if b.liquidity_supply_raw > 0 and not b.has_active_orders and ((b.bin_id < s0.active_id and b.amount_y_raw > 0 and b.amount_x_raw == 0) if is_bid else (b.bin_id > s0.active_id and b.amount_x_raw > 0 and b.amount_y_raw == 0))), key=lambda x: x.bin_id, reverse=is_bid)[:width]
        for b, w in zip(cands, shape_weights(len(cands), shape, 0.5, 0.0) if cands else ()):
            if (amt := min(avail[int(is_bid)] * int(round(w * _W_SCALE)) // _W_SCALE, (b.amount_y_raw if is_bid else b.amount_x_raw) * msh // _W_SCALE)) > 0:
                try:
                    al = proportional_share(b, 0 if is_bid else amt, amt if is_bid else 0, s0.active_id, max_bin_share)
                    shares.append((b.bin_id, al.share_raw))
                    if is_bid:
                        uy, py_r = uy + al.deposit_y_raw - al.rounding_dust_y_raw, py_r + al.opening_principal_y_raw
                    else:
                        ux, px_r = ux + al.deposit_x_raw - al.rounding_dust_x_raw, px_r + al.opening_principal_x_raw
                except LedgerError:
                    pass
    if not shares:
        return (False, 0.0, 0.0, 0.0)
    acc_g, fx_r, fy_r, prev = {bid: (0, 0) for bid, _ in shares}, 0, 0, s0
    for cur in snaps[1:]:
        try:
            fx_r, fy_r, acc_g = interval_fees(prev.bins, cur.bins, shares, acc_g)
        except LedgerError:
            pass
        try:
            px_r, py_r = principal_for_shares(cur.bins, shares)
        except LedgerError:
            pass
        prev = cur
    pe = float(snaps[-1].price_human)
    end_nav = raw_to_human(init_x_raw - ux + px_r + fx_r, dx) * pe + raw_to_human(init_y_raw - cost_r - uy + py_r + fy_r, dy)
    return (True, end_nav - (raw_to_human(init_x_raw, dx) * pe + raw_to_human(init_y_raw, dy)), raw_to_human(fx_r, dx) * pe + raw_to_human(fy_r, dy), raw_to_human(cost_r, dy))

def compute_oracle_bounds(segments: list[PoolSegment], initial_quote_y: float = 10.0, entry: str = 'holding', window_seconds: int = 900) -> dict[str, Any]:
    if not segments:
        return dict(_NO_ORACLE)
    op_cost, max_sh, min_res = float(DEFAULTS['operationCostSol']), float(DEFAULTS['maxBinShare']), min(1.0, initial_quote_y * 0.1)
    if _c_kernel.AVAILABLE and os.environ.get('DLMM_DISABLE_NATIVE') != '1':
        seg_meta = [(cd, s.decimals_x, s.decimals_y, s.bin_step, s.anchor_price) for s in segments if (cd := ensure_segment_c_data(s))['T'] >= 3]
        if not seg_meta:
            return dict(_NO_ORACLE)
        if (out := _c_kernel.oracle_windows_c_wrap(seg_meta, int(entry == 'holding'), initial_quote_y, op_cost, max_sh, min_res, window_seconds)) is not None:
            ns = out.shape[0]
            return {'available': True, 'windowSeconds': window_seconds, 'staticOracleAlphaPct': round(float(out[:, 0].sum() / ns), 6),
                    'staticOracleExamples': [{'shape': 'NO_LP' if int(r[1]) < 0 else _ORACLE_SHAPES[int(r[1])], 'width': int(r[2]), 'alphaY': round(float(r[3]), 6), 'grossFeeY': round(float(r[4]), 6)} for r in out],
                    'dynamicOracleAlphaPct': round(float(out[:, 5].sum() / ns), 6), 'dynamicOracleGrossFeeY': round(float(out[:, 6].sum()), 6),
                    'dynamicOracleCostY': round(float(out[:, 7].sum()), 6), 'dynamicOracleActiveWindowRatio': round(float(out[:, 9].sum()) / max(1, int(round(float(out[:, 8].sum())))), 4)}
    st_a, st_d, dyn_a, dyn_f, dyn_c, d_wins, d_act = [], [], [], [], [], 0, 0
    for seg in segments:
        if len(snaps := [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]) < 3:
            continue
        p0, dx, dy = float(snaps[0].price_human), seg.decimals_x, seg.decimals_y
        ix, iy = _entry_xy(initial_quote_y, p0, entry, dx, dy)
        inav, bst = raw_to_human(iy, dy) + raw_to_human(ix, dx) * p0, (0.0, 'NO_LP', 0, 0.0)
        for sh in _ORACLE_SHAPES:
            for w in (1, 2, 4, 8, 12):
                ok, al, gf, _ = _eval_fixed_window_exact(snaps, sh, w, dx, dy, ix, iy, op_cost, max_sh, min_res)
                if ok and al > bst[0]:
                    bst = (al, sh, w, gf)
        st_a.append(bst[0] / inav * 100.0 if inav > 0 else 0.0)
        st_d.append({'shape': bst[1], 'width': bst[2], 'alphaY': round(bst[0], 6), 'grossFeeY': round(bst[3], 6)})
        best_c: tuple[float, float, float, int, int] | None = None
        for cw in sorted({window_seconds, max(window_seconds, 3600)}):
            wins, cur = [], []
            for s in snaps:
                if cur and s.t - cur[0].t >= cw and len(cur) >= 3:
                    wins.append(cur)
                    cur = [cur[-1], s]
                else:
                    cur.append(s)
            if len(cur) >= 2:
                wins.append(cur)
            ca = cf = cc = 0.0
            c_act = 0
            for win in wins:
                wx, wy = _entry_xy(inav, float(win[0].price_human), entry, dx, dy)
                bw = (0.0, 0.0, 0.0, False)
                for sh in _ORACLE_SHAPES:
                    for w in (1, 2, 4, 8):
                        ok, al, gf, ct = _eval_fixed_window_exact(win, sh, w, dx, dy, wx, wy, op_cost, max_sh, min_res)
                        if ok and al > bw[0]:
                            bw = (al, gf, ct, True)
                ca, cf, cc, c_act = ca + bw[0], cf + bw[1], cc + bw[2], c_act + int(bw[3])
            if best_c is None or ca > best_c[0]:
                best_c = (ca, cf, cc, len(wins), c_act)
        assert best_c is not None
        d_wins, d_act = d_wins + best_c[3], d_act + best_c[4]
        dyn_a.append(best_c[0] / inav * 100.0 if inav > 0 else 0.0)
        dyn_f.append(best_c[1])
        dyn_c.append(best_c[2])
    if not st_a:
        return dict(_NO_ORACLE)
    return {'available': True, 'windowSeconds': window_seconds, 'staticOracleAlphaPct': round(sum(st_a) / len(st_a), 6), 'staticOracleExamples': st_d,
            'dynamicOracleAlphaPct': round(sum(dyn_a) / len(dyn_a), 6), 'dynamicOracleGrossFeeY': round(sum(dyn_f), 6),
            'dynamicOracleCostY': round(sum(dyn_c), 6), 'dynamicOracleActiveWindowRatio': round(d_act / max(1, d_wins), 4)}

def _extract_empirical_paths(train_segs: list[PoolSegment], horizon_sec: int = 480, steps: int = 8) -> list[list[int]]:
    paths = [(p[-1], p) for seg in train_segs for snaps in ([s for s in seg.snapshots if s.price_human is not None and s.price_human > 0],)
             if len(snaps) >= steps + 1 for times in ([s.t for s in snaps],) for s0 in snaps[:-1] if s0.t + horizon_sec <= times[-1]
             for p in ([snaps[min(len(snaps) - 1, bisect_left(times, s0.t + int(round(horizon_sec * k / steps))))].active_id - s0.active_id for k in range(1, steps + 1)],)]
    if len(paths) < 5:
        return []
    paths.sort(key=lambda x: x[0])
    return [paths[min(len(paths) - 1, int(q * (len(paths) - 1)))][1] for q in (0.05, 0.25, 0.5, 0.75, 0.95)]

def _swap_markout_bps(segments: list[PoolSegment], markout_seconds: int = 30, max_age_seconds: int = 120) -> dict[str, Any]:
    bid_b, ask_b = [], []
    for seg in segments:
        if not (snaps := [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]) or not seg.swaps:
            continue
        st, sx, sy = [s.t for s in snaps], 10.0 ** seg.decimals_x, 10.0 ** seg.decimals_y
        for sw in seg.swaps:
            if sw.amount_in_raw > 0 and sw.amount_out_raw > 0 and (i := bisect_left(st, tt := sw.block_time + markout_seconds)) < len(snaps) and snaps[i].t - tt <= max_age_seconds and snaps[i].slot > sw.slot:
                pf, ix = float(snaps[i].price_human), sw.direction == 'X_TO_Y'
                xa, ya = (sw.amount_in_raw if ix else sw.amount_out_raw) / sx, (sw.amount_out_raw if ix else sw.amount_in_raw) / sy
                if xa > 0:
                    pe = ya / xa
                    (bid_b if ix else ask_b).append((pf - pe if ix else pe - pf) / pe * 10000.0)
    return {'markoutSeconds': markout_seconds, 'lpBidCount': len(bid_b), 'lpBidMeanMarkoutBps': round(sum(bid_b) / len(bid_b), 2) if bid_b else None,
            'lpAskCount': len(ask_b), 'lpAskMeanMarkoutBps': round(sum(ask_b) / len(ask_b), 2) if ask_b else None}

def run_ablation_diagnostics(dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment],
                             sweep_out: dict[str, Any], initial_quote_y: float = 10.0, entry: str = 'holding') -> dict[str, Any]:
    oos_segs = val_segs + test_segs
    oracle, focus = compute_oracle_bounds(oos_segs or train_segs, initial_quote_y=initial_quote_y, entry=entry), sweep_out['challenger'] or sweep_out['incumbent']
    fov = focus['row']['overrides'] if focus else {}
    hor = int(fov.get('forecastHorizonSeconds', DEFAULTS['forecastHorizonSeconds']))
    emp_p, o01_emp, o01_syn = _extract_empirical_paths(train_segs, hor, int(DEFAULTS['forecastSteps'])), None, None
    oos_rep: list[ReplayResult] = [r for sk in ('validation', 'test') for r in ((focus or {}).get(sk) or {}).get('replays', ())]
    if oos_segs and emp_p:
        syn = oos_rep or [replay_segment_exact(s, fov, 'adaptive', initial_quote_y, entry, record_steps=False) for s in oos_segs if len(s.snapshots) >= 2]
        emp = [replay_segment_exact(s, fov, 'adaptive', initial_quote_y, entry, record_steps=False, _emp_paths=emp_p) for s in oos_segs if len(s.snapshots) >= 2]
        if syn and emp:
            o01_syn, o01_emp = round(sum(r.net_alpha_pct for r in syn) / len(syn), 6), round(sum(r.net_alpha_pct for r in emp) / len(emp), 6)
    hrets = [math.log(float(snaps[j].price_human) / float(s0.price_human)) for seg in (oos_segs or train_segs)
             for snaps in ([s for s in seg.snapshots if s.price_human is not None and s.price_human > 0],)
             for times in ([s.t for s in snaps],) for s0 in snaps if (j := bisect_left(times, s0.t + hor)) < len(snaps)]
    hvol = math.sqrt(sum(r * r for r in hrets) / len(hrets)) if hrets else None
    if not oos_rep and focus and focus.get('train', {}).get('replays'):
        oos_rep = list(focus['train']['replays'])
    act_t, rej_t, reg_c, reg_sw, r_deltas, f_pairs = Counter(), Counter(), Counter(), 0, defaultdict(list), []
    for rep in oos_rep:
        act_t.update(rep.action_counts)
        rej_t.update(rep.rejection_counts)
        f_pairs.extend(rep.forecast_vs_realized_fees)
        pr = pa = None
        for sl in rep.step_logs:
            reg_c[reg := sl['regime']] += 1
            reg_sw += int(pr is not None and reg != pr)
            if pa is not None and pr is not None:
                r_deltas[pr].append(sl['alpha_y'] - pa)
            pr, pa = reg, sl['alpha_y']
    tot_r = max(1, sum(reg_c.values()))
    mp = sum(p for p, _ in f_pairs) / len(f_pairs) if f_pairs else None
    mr = sum(r for _, r in f_pairs) / len(f_pairs) if f_pairs else None
    return {'oracle': oracle, 'o01PathModel': {'empiricalPathCount': len(emp_p), 'synthetic5PathOosAlphaPct': o01_syn, 'empiricalOosAlphaPct': o01_emp,
            'empiricalGainPct': round(o01_emp - o01_syn, 6) if o01_emp is not None and o01_syn is not None else None, 'realizedHorizonLogVol': round(hvol, 6) if hvol is not None else None},
            'o02RegimeDetection': {'regimeSwitches': reg_sw, 'byRegime': {r: {'steps': c, 'sharePct': round(c / tot_r * 100.0, 2), 'sumStepAlphaDeltaY': round(sum(r_deltas[r]), 6)} for r, c in sorted(reg_c.items())}},
            'o03O05FeeForecast': {'sampleCount': len(f_pairs), 'meanPredictedFeeY': round(mp, 6) if mp is not None else None, 'meanRealizedFeeY': round(mr, 6) if mr is not None else None, 'biasRatio': round((mp - mr) / max(1e-9, abs(mr)), 4) if mp is not None and mr is not None else None},
            'o04O06ActionsAndRejections': {'actionCounts': dict(act_t), 'topRejectionReasons': dict(rej_t.most_common(10))},
            'o07SwapMarkout': _swap_markout_bps(oos_segs or train_segs),
            'oosAttribution': {k: round(sum(getattr(r, a) for r in oos_rep), 6) if oos_rep else 0.0 for k, a in (('grossFeeY', 'gross_fee_y'), ('ilInventoryY', 'il_inventory_y'), ('costY', 'cost_y'), ('netAlphaY', 'net_alpha_y'))}}

def classify_feasibility_verdict(dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment],
                                 test_segs: list[PoolSegment], sweep_out: dict[str, Any], diagnostics: dict[str, Any]) -> dict[str, Any]:
    scnt, cov = int(dataset.audit.get('snapshotCount', 0)), float(dataset.audit.get('estimatedCoverageRatio', 0.0))
    mk = lambda c, t, cf, b, r: {'verdictCode': c, 'verdictTitleZh': t, 'confidence': cf, 'primaryBottlenecks': b, 'recommendations': r}
    if scnt < 30 or cov < 0.4 or not train_segs or not val_segs or not test_segs:
        return mk('INSUFFICIENT_DATA_OR_COVERAGE', '样本不足或覆盖率过低，暂无法给出可靠性结论', 'LOW', ['INSUFFICIENT_SNAPSHOTS_OR_SPLITS'], ['继续前向采集以覆盖更多完整 UTC 日。'])
    ora, ir, cr, sc = diagnostics['oracle'], (sweep_out.get('incumbent') or {}).get('row') or {}, (sweep_out.get('challenger') or {}).get('row') or None, sweep_out.get('staticControls') or {}
    bor = max(x for x in (ora.get('dynamicOracleAlphaPct'), ora.get('staticOracleAlphaPct'), 0.0) if x is not None)
    real = [(ir.get('test') or {}).get('netAlphaPct'), ((cr or {}).get('test') or {}).get('netAlphaPct'), *(((sc.get(m) or {}).get('test') or {}).get('netAlphaPct') for m in _ORACLE_SHAPES)]
    if ora.get('available') and bor <= 0.05 and max((float(x) for x in real if isinstance(x, (int, float))), default=0.0) <= 0.05:
        return mk('POOL_ECONOMICS_UNFAVORABLE', '池子经济性不理想（事后最优上界亦无正超额收益）', 'HIGH', ['NEGATIVE_OR_NEGLIGIBLE_ORACLE_ALPHA'], [f'当前池 {dataset.pool} 事后动态上界 Net Alpha 仅为 {bor:.4f}%，建议评估换池。'])
    num, conf = (lambda v, d: float(v) if v is not None else d), ('MEDIUM' if scnt < 300 else 'HIGH')
    iv, it, ivs, its = num(ir['validation']['netAlphaPct'], 0.0), num(ir['test']['netAlphaPct'], 0.0), num(ir['validation']['score'], -1e9), num(ir['test']['score'], -1e9)
    bsv, bst = max(num(sc[m]['validation']['score'], -1e9) for m in ('no_lp', 'spot', 'curve', 'bid_ask')), max(num(sc[m]['test']['score'], -1e9) for m in ('no_lp', 'spot', 'curve', 'bid_ask'))
    if cr is not None:
        cv, ct, cvs, cts = num(cr['validation']['netAlphaPct'], 0.0), num(cr['test']['netAlphaPct'], 0.0), num(cr['validation']['score'], -1e9), num(cr['test']['score'], -1e9)
        if cv > 0.02 and ct > 0.02 and cvs > ivs + 1e-4 and cts > its + 1e-4 and cr['validation']['riskBreaches'] <= ir['validation']['riskBreaches'] and cr['test']['riskBreaches'] <= ir['test']['riskBreaches'] and cvs >= bsv - 1e-4 and cts >= bst - 1e-4:
            return mk('PARAM_ADAPTATION_FEASIBLE', '参数适配可行（样本外 Net Alpha 为正且跑赢基线与静态对照）', conf, [], [f'推荐回填 best_tuning.json 做前向验证（Val: {cv:+.4f}%, Test: {ct:+.4f}%）。'])
    if iv > 0.02 and it > 0.02 and ivs >= bsv and its >= bst:
        return mk('PARAM_ADAPTATION_FEASIBLE', '当前默认参数已具备样本外正超额收益（无需大幅调参）', conf, [], [f'默认参数在 Val ({iv:+.4f}%) 和 Test ({it:+.4f}%) 均跑赢静态对照。'])
    o01, o02, o03, o04, o07 = (diagnostics[k] for k in ('o01PathModel', 'o02RegimeDetection', 'o03O05FeeForecast', 'o04O06ActionsAndRejections', 'o07SwapMarkout'))
    rejs, bm, am = o04.get('topRejectionReasons', {}), o07.get('lpBidMeanMarkoutBps'), o07.get('lpAskMeanMarkoutBps')
    rules = (
        (o01.get('empiricalGainPct') is not None and o01['empiricalGainPct'] > 0.02, 'O01_SYNTHETIC_PATH_MISCALIBRATION', f"O01 路径模型瓶颈：经验路径样本外 Alpha 提升 {o01.get('empiricalGainPct')}。"),
        (o03.get('biasRatio') is not None and abs(o03['biasRatio']) > 0.5, 'O03_O05_FEE_FORECAST_BIAS', f"O03/O05 手续费预测偏差显著（bias={o03.get('biasRatio')}）。"),
        (rejs.get('PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 0) > 0, 'O04_ACTIVE_BIN_PROPORTIONAL_REJECTION', 'O04 候选映射瓶颈：部分 Active Bin 方案因整数比例检查被拒绝。'),
        (rejs.get('BASELINE_WINS_OR_MARGIN', 0) > 10 and (ir['test']['activeLpPct'] or 0.0) < 20.0, 'O06_CONSERVATIVE_ENTRY_OR_CHURN_GATE', 'O06 准入/改善门槛偏保守：大量快照停留在 NO_LP。'),
        (o02.get('regimeSwitches', 0) > max(5, scnt // 20), 'O02_REGIME_INSTABILITY', f"O02 市场状态切换频繁（OOS 切换 {o02.get('regimeSwitches')} 次）。"),
        ((bm is not None and bm < -20.0) or (am is not None and am < -20.0), 'O07_ADVERSE_SELECTION_TOXIC_FLOW', f'O07 逆向选择显著（Bid: {bm} bps, Ask: {am} bps）。'),
    )
    return mk('ALGORITHM_BOTTLENECK', '纯调参无法稳定跑赢，存在明确算法结构瓶颈', conf, [c for ok, c, _ in rules if ok] or ['O01_O06_ALGORITHMIC_STRUCTURE_GAP'], [m for ok, _, m in rules if ok] or ['需按 O01–O06 路线改造算法。'])
