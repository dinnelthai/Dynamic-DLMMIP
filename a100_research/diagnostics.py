from __future__ import annotations; from bisect import bisect_left; from collections import Counter, defaultdict; import math; from typing import Any
from .engine import DEFAULTS, ReplayResult, _js_round, empirical_forecast, replay_segment_exact, weights as shape_weights
from .ledger import LedgerError, interval_fees, principal_for_shares, proportional_share, raw_to_human, scaled_float
from .warehouse import PoolDataset, PoolSegment, PoolSnapshot
def _eval_fixed_window_exact(snaps: list[PoolSnapshot], shape: str, width: int, dx: int, dy: int, init_x_raw: int, init_y_raw: int, op_cost_quote: float, max_bin_share: float, min_quote_reserve: float) -> tuple[bool, float, float, float]:
    s0 = snaps[0]; cost_raw, res_raw = (scaled_float(op_cost_quote, dy, ceil=True), scaled_float(min_quote_reserve, dy, ceil=True))
    if init_y_raw < cost_raw + res_raw:
        return (False, 0.0, 0.0, 0.0)
    avail_y_raw, avail_x_raw = (init_y_raw - cost_raw - res_raw, init_x_raw)
    bid_bins = [b for b in sorted(s0.bins.values(), key=lambda x: x.bin_id, reverse=True) if b.bin_id < s0.active_id and b.amount_y_raw > 0 and (b.amount_x_raw == 0) and (b.liquidity_supply_raw > 0) and (not b.has_active_orders)][:width]
    ask_bins = [b for b in sorted(s0.bins.values(), key=lambda x: x.bin_id) if b.bin_id > s0.active_id and b.amount_x_raw > 0 and (b.amount_y_raw == 0) and (b.liquidity_supply_raw > 0) and (not b.has_active_orders)][:width]
    wb = shape_weights(len(bid_bins), shape, 0.5, 0.0) if bid_bins else []; wa = shape_weights(len(ask_bins), shape, 0.5, 0.0) if ask_bins else []
    shares: list[tuple[int, int]] = []; used_x_raw = used_y_raw = princ_x_raw = princ_y_raw = 0
    for b, w in zip(bid_bins, wb):
        dy_bin = min(int(avail_y_raw * w), int(b.amount_y_raw * max_bin_share))
        if dy_bin > 0:
            try:
                al = proportional_share(b, 0, dy_bin, s0.active_id, max_bin_share=max_bin_share); shares.append((b.bin_id, al.share_raw))
                used_y_raw += al.deposit_y_raw - al.rounding_dust_y_raw; princ_y_raw += al.opening_principal_y_raw
            except LedgerError:
                pass
    for b, w in zip(ask_bins, wa):
        dx_bin = min(int(avail_x_raw * w), int(b.amount_x_raw * max_bin_share))
        if dx_bin > 0:
            try:
                al = proportional_share(b, dx_bin, 0, s0.active_id, max_bin_share=max_bin_share); shares.append((b.bin_id, al.share_raw))
                used_x_raw += al.deposit_x_raw - al.rounding_dust_x_raw; princ_x_raw += al.opening_principal_x_raw
            except LedgerError:
                pass
    if not shares:
        return (False, 0.0, 0.0, 0.0)
    rem_x_raw, rem_y_raw = (init_x_raw - used_x_raw, init_y_raw - cost_raw - used_y_raw); acc_growth = {bid: (0, 0) for bid, _ in shares}
    fee_x_raw = fee_y_raw = 0; prev = s0
    for cur in snaps[1:]:
        try:
            fee_x_raw, fee_y_raw, acc_growth = interval_fees(prev.bins, cur.bins, shares, acc_growth)
            princ_x_raw, princ_y_raw = principal_for_shares(cur.bins, shares)
        except LedgerError:
            pass
        prev = cur
    p_end = float(snaps[-1].price_human)
    end_nav = raw_to_human(rem_x_raw + princ_x_raw + fee_x_raw, dx) * p_end + raw_to_human(rem_y_raw + princ_y_raw + fee_y_raw, dy)
    hodl_nav = raw_to_human(init_x_raw, dx) * p_end + raw_to_human(init_y_raw, dy)
    return (True, end_nav - hodl_nav, raw_to_human(fee_x_raw, dx) * p_end + raw_to_human(fee_y_raw, dy), raw_to_human(cost_raw, dy))
def compute_oracle_bounds(segments: list[PoolSegment], initial_quote_y: float=10.0, entry: str='holding', window_seconds: int=900) -> dict[str, Any]:
    if not segments:
        return {'available': False, 'staticOracleAlphaPct': None, 'dynamicOracleAlphaPct': None}
    op_cost, max_share, min_res = (float(DEFAULTS['operationCostSol']), float(DEFAULTS['maxBinShare']), min(1.0, initial_quote_y * 0.1))
    static_best_alphas, static_best_desc, dyn_alphas, dyn_fees, dyn_costs = ([], [], [], [], []); dyn_win_count = dyn_active_wins = 0
    for seg in segments:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if len(snaps) < 3:
            continue
        p0, dx, dy = (float(snaps[0].price_human), seg.decimals_x, seg.decimals_y)
        ix, iy = (scaled_float(initial_quote_y * 0.5 / p0, dx), scaled_float(initial_quote_y * 0.5, dy)) if entry == 'holding' else (0, scaled_float(initial_quote_y, dy))
        init_nav = raw_to_human(iy, dy) + raw_to_human(ix, dx) * p0; best_stat = (0.0, 'NO_LP', 0, 0.0)
        for sh in ('spot', 'curve', 'bid_ask'):
            for w in (1, 2, 4, 8, 12):
                ok, al, gf, _ = _eval_fixed_window_exact(snaps, sh, w, dx, dy, ix, iy, op_cost, max_share, min_res)
                if ok and al > best_stat[0]:
                    best_stat = (al, sh, w, gf)
        static_best_alphas.append(best_stat[0] / init_nav * 100.0 if init_nav > 0 else 0.0)
        static_best_desc.append({'shape': best_stat[1], 'width': best_stat[2], 'alphaY': round(best_stat[0], 6), 'grossFeeY': round(best_stat[3], 6)})
        best_cand: tuple[float, float, float, int, int] | None = None
        for cand_win_sec in sorted({window_seconds, max(window_seconds, 3600)}):
            windows, cur_win = ([], [])
            for s in snaps:
                if cur_win and s.t - cur_win[0].t >= cand_win_sec and (len(cur_win) >= 3):
                    windows.append(cur_win); cur_win = [cur_win[-1], s]
                else:
                    cur_win.append(s)
            if len(cur_win) >= 2:
                windows.append(cur_win)
            c_alpha = c_fee = c_cost = 0.0; c_act = 0
            for win in windows:
                pw = float(win[0].price_human)
                wx, wy = (scaled_float(init_nav * 0.5 / pw, dx), scaled_float(init_nav * 0.5, dy)) if entry == 'holding' else (0, scaled_float(init_nav, dy))
                best_w = (0.0, 0.0, 0.0, False)
                for sh in ('spot', 'curve', 'bid_ask'):
                    for w in (1, 2, 4, 8):
                        ok, al, gf, ct = _eval_fixed_window_exact(win, sh, w, dx, dy, wx, wy, op_cost, max_share, min_res)
                        if ok and al > best_w[0]:
                            best_w = (al, gf, ct, True)
                c_alpha += best_w[0]; c_fee += best_w[1]; c_cost += best_w[2]; c_act += int(best_w[3])
            cand_tup = (c_alpha, c_fee, c_cost, len(windows), c_act)
            if best_cand is None or cand_tup[0] > best_cand[0]:
                best_cand = cand_tup
        assert best_cand is not None
        dyn_win_count += best_cand[3]; dyn_active_wins += best_cand[4]; dyn_alphas.append(best_cand[0] / init_nav * 100.0 if init_nav > 0 else 0.0)
        dyn_fees.append(best_cand[1]); dyn_costs.append(best_cand[2])
    if not static_best_alphas:
        return {'available': False, 'staticOracleAlphaPct': None, 'dynamicOracleAlphaPct': None}
    return {'available': True, 'windowSeconds': window_seconds, 'staticOracleAlphaPct': round(sum(static_best_alphas) / len(static_best_alphas), 6), 'staticOracleExamples': static_best_desc, 'dynamicOracleAlphaPct': round(sum(dyn_alphas) / len(dyn_alphas), 6), 'dynamicOracleGrossFeeY': round(sum(dyn_fees), 6), 'dynamicOracleCostY': round(sum(dyn_costs), 6), 'dynamicOracleActiveWindowRatio': round(dyn_active_wins / max(1, dyn_win_count), 4)}
def _extract_empirical_paths(train_segs: list[PoolSegment], horizon_sec: int=480, steps: int=8) -> list[list[int]]:
    paths_by_end: list[tuple[int, list[int]]] = []
    for seg in train_segs:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if len(snaps) < steps + 1:
            continue
        times = [s.t for s in snaps]
        for s0 in snaps[:-1]:
            if s0.t + horizon_sec > times[-1]:
                break
            path = [snaps[min(len(snaps) - 1, bisect_left(times, s0.t + int(round(horizon_sec * k / steps))))].active_id - s0.active_id for k in range(1, steps + 1)]
            paths_by_end.append((path[-1], path))
    if len(paths_by_end) < 5:
        return []
    paths_by_end.sort(key=lambda x: x[0]); n = len(paths_by_end)
    return [paths_by_end[min(n - 1, int(q * (n - 1)))][1] for q in (0.05, 0.25, 0.5, 0.75, 0.95)]
def _swap_markout_bps(segments: list[PoolSegment], markout_seconds: int=30, max_age_seconds: int=120) -> dict[str, Any]:
    bid_bps, ask_bps = ([], [])
    for seg in segments:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
        if not snaps or not seg.swaps:
            continue
        snap_times, sx, sy = ([s.t for s in snaps], 10.0 ** seg.decimals_x, 10.0 ** seg.decimals_y)
        for sw in seg.swaps:
            if sw.amount_in_raw <= 0 or sw.amount_out_raw <= 0:
                continue
            target_t = sw.block_time + markout_seconds; idx = bisect_left(snap_times, target_t)
            if idx >= len(snaps) or snaps[idx].t - target_t > max_age_seconds or snaps[idx].slot <= sw.slot:
                continue
            p_fut = float(snaps[idx].price_human); x_amt = (sw.amount_in_raw if sw.direction == 'X_TO_Y' else sw.amount_out_raw) / sx
            y_amt = (sw.amount_out_raw if sw.direction == 'X_TO_Y' else sw.amount_in_raw) / sy
            if x_amt > 0:
                p_exec = y_amt / x_amt
                (bid_bps if sw.direction == 'X_TO_Y' else ask_bps).append((p_fut - p_exec if sw.direction == 'X_TO_Y' else p_exec - p_fut) / p_exec * 10000.0)
    return {'markoutSeconds': markout_seconds, 'lpBidCount': len(bid_bps), 'lpBidMeanMarkoutBps': round(sum(bid_bps) / len(bid_bps), 2) if bid_bps else None, 'lpAskCount': len(ask_bps), 'lpAskMeanMarkoutBps': round(sum(ask_bps) / len(ask_bps), 2) if ask_bps else None}
def run_ablation_diagnostics(dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment], sweep_out: dict[str, Any], initial_quote_y: float=10.0, entry: str='holding') -> dict[str, Any]:
    oos_segs = val_segs + test_segs; oracle = compute_oracle_bounds(oos_segs or train_segs, initial_quote_y=initial_quote_y, entry=entry)
    focus_bundle = sweep_out['challenger'] or sweep_out['incumbent']; focus_ov = focus_bundle['row']['overrides'] if focus_bundle else {}
    hor = int(focus_ov.get('forecastHorizonSeconds', DEFAULTS['forecastHorizonSeconds']))
    ref_segs = oos_segs or train_segs
    bin_step = float(getattr(dataset, 'bin_step', None) or (ref_segs[0].bin_step if ref_segs else DEFAULTS['binStepBps']))
    eff_hor = int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, bin_step)) ** 1.65))) if bin_step <= 50 and hor == int(DEFAULTS['forecastHorizonSeconds']) else hor
    emp_paths = _extract_empirical_paths(train_segs, horizon_sec=eff_hor, steps=int(DEFAULTS['forecastSteps'])); o01_emp_alpha = o01_syn_alpha = None
    if oos_segs and emp_paths:
        syn_replays = [r for sk in ('validation', 'test') for r in ((focus_bundle or {}).get(sk) or {}).get('replays', ())]
        if not syn_replays:
            syn_replays = [replay_segment_exact(s, cfg_overrides=focus_ov, mode='adaptive', initial_quote_y=initial_quote_y, entry=entry, record_steps=False) for s in oos_segs if sum(1 for snap in s.snapshots if snap.price_human is not None and snap.price_human > 0) >= 2]
        emp_res = [replay_segment_exact(s, cfg_overrides=focus_ov, mode='adaptive', initial_quote_y=initial_quote_y, entry=entry, forecast_fn=lambda st, cf: empirical_forecast(st, cf, emp_paths), record_steps=False) for s in oos_segs if sum(1 for snap in s.snapshots if snap.price_human is not None and snap.price_human > 0) >= 2]
        if syn_replays and emp_res:
            o01_syn_alpha = round(sum((r.net_alpha_pct for r in syn_replays)) / len(syn_replays), 6)
            o01_emp_alpha = round(sum((r.net_alpha_pct for r in emp_res)) / len(emp_res), 6)
    realized_hor_rets = []
    for seg in oos_segs or train_segs:
        snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]; times = [s.t for s in snaps]
        for s0 in snaps:
            if (j := bisect_left(times, s0.t + eff_hor)) < len(snaps):
                realized_hor_rets.append(math.log(float(snaps[j].price_human) / float(s0.price_human)))
    realized_hor_vol = math.sqrt(sum((r * r for r in realized_hor_rets)) / len(realized_hor_rets)) if realized_hor_rets else None
    oos_replays: list[ReplayResult] = [r for sk in ('validation', 'test') for r in ((focus_bundle or {}).get(sk) or {}).get('replays', ())]
    if not oos_replays and focus_bundle and focus_bundle.get('train', {}).get('replays'):
        oos_replays = list(focus_bundle['train']['replays'])
    action_totals, rejection_totals, reg_counts = (Counter(), Counter(), Counter())
    reg_step_alpha_deltas: defaultdict[str, list[float]] = defaultdict(list)
    fee_pairs: list[tuple[float, float]] = []; regime_switches = 0
    for rep in oos_replays:
        action_totals.update(rep.action_counts); rejection_totals.update(rep.rejection_counts); fee_pairs.extend(rep.forecast_vs_realized_fees)
        prev_reg = prev_alpha = None
        for sl in rep.step_logs:
            reg = sl['regime']; reg_counts[reg] += 1
            if prev_reg is not None and reg != prev_reg:
                regime_switches += 1
            if prev_alpha is not None and prev_reg is not None:
                reg_step_alpha_deltas[prev_reg].append(sl['alpha_y'] - prev_alpha)
            prev_reg, prev_alpha = (reg, sl['alpha_y'])
    total_reg_steps = max(1, sum(reg_counts.values()))
    regime_stats = {reg: {'steps': cnt, 'sharePct': round(cnt / total_reg_steps * 100.0, 2), 'sumStepAlphaDeltaY': round(sum(reg_step_alpha_deltas[reg]), 6)} for reg, cnt in sorted(reg_counts.items())}
    fee_diag: dict[str, Any] = {'sampleCount': len(fee_pairs), 'meanPredictedFeeY': None, 'meanRealizedFeeY': None, 'biasRatio': None}
    if fee_pairs:
        mp, mr = (sum((p for p, _ in fee_pairs)) / len(fee_pairs), sum((r for _, r in fee_pairs)) / len(fee_pairs))
        fee_diag = {'sampleCount': len(fee_pairs), 'meanPredictedFeeY': round(mp, 6), 'meanRealizedFeeY': round(mr, 6), 'biasRatio': round((mp - mr) / max(1e-09, abs(mr)), 4)}
    oos_attr = {'grossFeeY': round(sum((r.gross_fee_y for r in oos_replays)), 6), 'ilInventoryY': round(sum((r.il_inventory_y for r in oos_replays)), 6), 'costY': round(sum((r.cost_y for r in oos_replays)), 6), 'netAlphaY': round(sum((r.net_alpha_y for r in oos_replays)), 6)} if oos_replays else {'grossFeeY': 0.0, 'ilInventoryY': 0.0, 'costY': 0.0, 'netAlphaY': 0.0}
    return {'oracle': oracle, 'o01PathModel': {'empiricalPathCount': len(emp_paths), 'synthetic5PathOosAlphaPct': o01_syn_alpha, 'empiricalOosAlphaPct': o01_emp_alpha, 'empiricalGainPct': round(o01_emp_alpha - o01_syn_alpha, 6) if o01_emp_alpha is not None and o01_syn_alpha is not None else None, 'realizedHorizonLogVol': round(realized_hor_vol, 6) if realized_hor_vol is not None else None}, 'o02RegimeDetection': {'regimeSwitches': regime_switches, 'byRegime': regime_stats}, 'o03O05FeeForecast': fee_diag, 'o04O06ActionsAndRejections': {'actionCounts': dict(action_totals), 'topRejectionReasons': dict(rejection_totals.most_common(10))}, 'o07SwapMarkout': _swap_markout_bps(oos_segs or train_segs), 'oosAttribution': oos_attr}
def classify_feasibility_verdict(dataset: PoolDataset, train_segs: list[PoolSegment], val_segs: list[PoolSegment], test_segs: list[PoolSegment], sweep_out: dict[str, Any], diagnostics: dict[str, Any]) -> dict[str, Any]:
    snap_cnt, cov = (int(dataset.audit.get('snapshotCount', 0)), float(dataset.audit.get('estimatedCoverageRatio', 0.0)))
    if snap_cnt < 30 or cov < 0.4 or (not train_segs) or (not val_segs) or (not test_segs):
        return {'verdictCode': 'INSUFFICIENT_DATA_OR_COVERAGE', 'verdictTitleZh': '样本不足或覆盖率过低，暂无法给出可靠性结论', 'confidence': 'LOW', 'primaryBottlenecks': ['INSUFFICIENT_SNAPSHOTS_OR_SPLITS'], 'recommendations': ['继续前向采集以覆盖更多完整 UTC 日与不同市场行情，确保 Train/Validation/Test 均有足够连续样本。', '检查采集器质量报告，排查 RPC 断档与未解码交易。']}
    oracle = diagnostics['oracle']
    best_oracle = max((x for x in (oracle.get('dynamicOracleAlphaPct'), oracle.get('staticOracleAlphaPct'), 0.0) if x is not None))
    inc_row = (sweep_out.get('incumbent') or {}).get('row') or {}; chal_row = (sweep_out.get('challenger') or {}).get('row') or None
    sc = sweep_out.get('staticControls') or {}
    realized = [(inc_row.get('test') or {}).get('netAlphaPct'), ((chal_row or {}).get('test') or {}).get('netAlphaPct'), *(((sc.get(m) or {}).get('test') or {}).get('netAlphaPct') for m in ('spot', 'curve', 'bid_ask'))]
    if oracle.get('available') and best_oracle <= 0.05 and (max((float(x) for x in realized if isinstance(x, (int, float))), default=0.0) <= 0.05):
        return {'verdictCode': 'POOL_ECONOMICS_UNFAVORABLE', 'verdictTitleZh': '池子经济性不理想（事后最优上界亦无正超额收益）', 'confidence': 'HIGH', 'primaryBottlenecks': ['NEGATIVE_OR_NEGLIGIBLE_ORACLE_ALPHA'], 'recommendations': [f'当前池 {dataset.pool} 在样本窗内事后动态上界 Net Alpha 仅为 {best_oracle:.4f}%，手续费无法有效覆盖无常损失与操作成本。', '这既不是调参问题也不是单纯算法缺陷，建议优先评估换池或等待高换手震荡行情再测试。']}
    _num = lambda v, d: float(v) if v is not None else d
    inc_val, inc_test = (_num(inc_row['validation']['netAlphaPct'], 0.0), _num(inc_row['test']['netAlphaPct'], 0.0))
    inc_vs, inc_ts = (_num(inc_row['validation']['score'], -1000000000.0), _num(inc_row['test']['score'], -1000000000.0))
    best_sv = max((_num(sc[m]['validation']['score'], -1000000000.0) for m in ('no_lp', 'spot', 'curve', 'bid_ask')))
    best_st = max((_num(sc[m]['test']['score'], -1000000000.0) for m in ('no_lp', 'spot', 'curve', 'bid_ask')))
    conf = 'MEDIUM' if snap_cnt < 300 else 'HIGH'
    if chal_row is not None:
        cv, ct = (_num(chal_row['validation']['netAlphaPct'], 0.0), _num(chal_row['test']['netAlphaPct'], 0.0))
        cvs, cts = (_num(chal_row['validation']['score'], -1000000000.0), _num(chal_row['test']['score'], -1000000000.0))
        if cv > 0.02 and ct > 0.02 and (cvs > inc_vs + 0.0001) and (cts > inc_ts + 0.0001) and (chal_row['validation']['riskBreaches'] <= inc_row['validation']['riskBreaches']) and (chal_row['test']['riskBreaches'] <= inc_row['test']['riskBreaches']) and (cvs >= best_sv - 0.0001) and (cts >= best_st - 0.0001):
            return {'verdictCode': 'PARAM_ADAPTATION_FEASIBLE', 'verdictTitleZh': '参数适配可行（样本外 Net Alpha 为正且跑赢基线与静态对照）', 'confidence': conf, 'primaryBottlenecks': [], 'recommendations': [f'推荐将 best_tuning.json 中的参数回填至本地 Paper 实验做前向验证（Val Net Alpha: {cv:+.4f}%, Test Net Alpha: {ct:+.4f}%）。', '注意在本地实跑前严格保持相同风控预算，继续观察后续真实 Slot 表现。']}
    if inc_val > 0.02 and inc_test > 0.02 and (inc_vs >= best_sv) and (inc_ts >= best_st):
        return {'verdictCode': 'PARAM_ADAPTATION_FEASIBLE', 'verdictTitleZh': '当前默认参数已具备样本外正超额收益（无需大幅调参）', 'confidence': conf, 'primaryBottlenecks': [], 'recommendations': [f'默认参数在 Val ({inc_val:+.4f}%) 和 Test ({inc_test:+.4f}%) 均跑赢静态对照，可直接以默认参数继续积累前向实测。']}
    bottlenecks, recs = ([], [])
    o01, o02, o03, o04, o07 = (diagnostics['o01PathModel'], diagnostics['o02RegimeDetection'], diagnostics['o03O05FeeForecast'], diagnostics['o04O06ActionsAndRejections'], diagnostics['o07SwapMarkout'])
    if o01.get('empiricalGainPct') is not None and o01['empiricalGainPct'] > 0.02:
        bottlenecks.append('O01_SYNTHETIC_PATH_MISCALIBRATION')
        recs.append(f"O01 路径模型瓶颈：将 5 条固定等权路径替换为训练集经验条件路径后，样本外 Alpha 提升 {o01['empiricalGainPct']:+.4f}%。")
    if o03.get('biasRatio') is not None and abs(o03['biasRatio']) > 0.5:
        bottlenecks.append('O03_O05_FEE_FORECAST_BIAS')
        recs.append(f"O03/O05 手续费预测偏差显著（预测均值 {o03['meanPredictedFeeY']} vs 实测 {o03['meanRealizedFeeY']}，偏差率 {o03['biasRatio']:.1%}），需校准条件成交量与流动性参与率模型。")
    rejs = o04.get('topRejectionReasons', {})
    if rejs.get('PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 0) > 0:
        bottlenecks.append('O04_ACTIVE_BIN_PROPORTIONAL_REJECTION'); recs.append('O04 候选映射瓶颈：部分带 Active Bin 权重方案因整数比例检查被拒绝，需改进 Active Bin 比例适配。')
    if rejs.get('BASELINE_WINS_OR_MARGIN', 0) > 10 and (inc_row['test']['activeLpPct'] or 0.0) < 20.0:
        bottlenecks.append('O06_CONSERVATIVE_ENTRY_OR_CHURN_GATE')
        recs.append('O06 准入/改善门槛偏保守：大量快照停留在 NO_LP，建议放宽或动态化 minImprovementSol/uncertaintySol 模型。')
    if o02.get('regimeSwitches', 0) > max(5, snap_cnt // 20):
        bottlenecks.append('O02_REGIME_INSTABILITY'); recs.append(f"O02 市场状态切换频繁（OOS 切换 {o02['regimeSwitches']} 次），建议引入多时间尺度与时间归一化特征。")
    if o07.get('lpBidMeanMarkoutBps') is not None and o07['lpBidMeanMarkoutBps'] < -20.0 or (o07.get('lpAskMeanMarkoutBps') is not None and o07['lpAskMeanMarkoutBps'] < -20.0):
        bottlenecks.append('O07_ADVERSE_SELECTION_TOXIC_FLOW')
        recs.append(f"O07 逆向选择显著（Bid Markout: {o07.get('lpBidMeanMarkoutBps')} bps, Ask Markout: {o07.get('lpAskMeanMarkoutBps')} bps），被动流动性被知情流消耗，需加入毒性防御惩罚。")
    if not bottlenecks:
        bottlenecks.append('O01_O06_ALGORITHMIC_STRUCTURE_GAP'); recs.append('事后上界为正但调参无法稳定获利，说明核心瓶颈在于现有确定性情景预测与静态候选结构，需按 O01–O06 路线改造算法。')
    return {'verdictCode': 'ALGORITHM_BOTTLENECK', 'verdictTitleZh': '纯调参无法稳定跑赢，存在明确算法结构瓶颈', 'confidence': conf, 'primaryBottlenecks': bottlenecks, 'recommendations': recs}
