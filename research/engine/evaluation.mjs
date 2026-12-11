// Counterfactual scenario evaluation and matched HOLD comparison.
import {EPS, assert, sumBy, cvarN, getPriceLut, fastPrice} from './numeric.mjs';
import {balances, nav, reportAt, cloneForSim} from './accounting.mjs';
import {fresh, classify, marketAdmission} from './market.mjs';
import {risk} from './risk.mjs';
import {applyAction} from './liquidity.mjs';
import {event, executePending, submit} from './events.mjs';

function evaluate(s, c, action, scenarios, { mappedStart = null, preClassified = null, batchEnv = null } = {}) {
  try {
    assert(fresh(s, c), "REFERENCE_UNAVAILABLE_OR_STALE");
    assert(Array.isArray(scenarios) && scenarios.length > 0 &&
      scenarios.every(v => Array.isArray(v?.events) && v.events.length > 0), "SCENARIO_SAMPLE_EMPTY");
    const lut = batchEnv?.lut ?? getPriceLut(c), p = batchEnv?.p ?? s.market.ref.price;
    const holdBal = batchEnv?.holdBalances ?? balances(s), base = batchEnv?.base ?? (holdBal.x * p + holdBal.y);
    assert(Number.isFinite(base) && base > 0, "SCENARIO_BASE_INVALID");
    const start = cloneForSim(mappedStart ?? s, { evalFast: true, skipFills: true });
    start.pending = null;
    const startRes = mappedStart ? null : applyAction(start, c, action, s.lastTime);
    if (mappedStart) assert(start.pool === s.pool && start.lastTime === s.lastTime &&
      start.initialNav === s.initialNav && start.baseline.x === s.baseline.x && start.baseline.y === s.baseline.y &&
      nav(start, p) <= base + EPS && start.cost >= s.cost, "MAPPED_SCENARIO_STATE_INVALID");
    const g = !mappedStart && preClassified ? preClassified : classify(start, c), rr = risk(start, c, p, lut);
    if (["OPEN", "ADD", "REPOSITION"].includes(action.type)) {
      assert(start.bins.length > 0, "EMPTY_DEPLOYMENT");
      assert(s.market.paperTargetMode || !scenarios.some(v => v.volumeDiagnostic &&
        (!v.volumeDiagnostic.flowWindowSeconds || v.volumeDiagnostic.modeledVolumeSol <= 0)),
        "FORECAST_VOLUME_EVIDENCE_UNAVAILABLE");
      assert(s.market.paperTargetMode || !scenarios.some(v => v.volumeDiagnostic &&
        (v.volumeDiagnostic.missingLiquiditySteps > 0 || v.volumeDiagnostic.missingCrossedBins > 0)),
        "FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE");
      assert(start.turnover + start.rebalanceTurnover <= c.maxTurnoverSol && start.rebalances <= c.maxRebalances,
        "REBALANCE_BUDGET");
      assert(marketAdmission(g), "MARKET_ADMISSION");
      assert(!g.flags.includes("TOXIC_BID") || !start.bins.some(b => b.y > EPS), "TOXIC_BID");
      assert(!g.flags.includes("TOXIC_ASK") || !start.bins.some(b => b.x > EPS), "TOXIC_ASK");
    }
    assert(!rr.violations.length, rr.violations.join(","));
    const isNoop = action.type === "HOLD" || action.type === "NO_LP";
    const zeroDelay = !mappedStart && !isNoop && c.executionDelaySeconds === 0;
    if (zeroDelay) {
      const dCost = start.cost - s.cost;
      const dTurn = start.turnover + start.rebalanceTurnover - s.turnover - s.rebalanceTurnover;
      assert(Number.isFinite(dCost) && dCost >= -EPS && Number.isFinite(dTurn) && dTurn >= -EPS &&
        !["REJECTED", "FAILED", "EXPIRED", "PARTIAL"].includes(startRes?.status), "SCENARIO_EXECUTION_UNAVAILABLE");
      start.lastActionTime = s.lastTime;
    }
    const delayed = !mappedStart && !isNoop && c.executionDelaySeconds > 0, nSc = scenarios.length;
    const wVec = batchEnv?.weights ?? (() => {
      const rw = scenarios.map(v => (Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 1 / nSc));
      return Float64Array.from(rw, w => w / sumBy(rw, v => v));
    })();
    const seedState = mappedStart || zeroDelay ? start : s;
    const out = scenarios.map((sc, scIdx) => {
      const sim = cloneForSim(seedState, { evalFast: true });
      [sim.pending, sim.lastTime] = [null, s.lastTime];
      if (delayed) submit(sim, c, action, s.lastTime);
      let peakNav = base, unobs = 0;
      const pr = { minNav: base, maxDrawdownSol: 0, maxAlphaShortfall: 0, maxInventoryRatio: 0,
        maxInventoryTokens: 0, minWalletSol: Infinity, maxStressLossSol: 0, minExitHeadroomSol: Infinity,
        observations: 0, violations: new Set() };
      const fs = { swapCount: 0, eligibleCount: 0, filledCount: 0, inventoryLimitedCount: 0,
        requestedNotionalSol: 0, filledNotionalSol: 0 };
      const observe = () => {
        if (!fresh(sim, c)) return void unobs++;
        const px = sim.market.ref.price, v = nav(sim, px), stNav = holdBal.x * px + holdBal.y;
        const r = risk(sim, c, px, lut), hr = r.exitExposure.prospectiveHeadroomSol;
        assert([v, stNav, r.worstRatio, r.postX, sim.wallet.y, r.stressLoss, hr].every(Number.isFinite),
          "SCENARIO_PATH_NONFINITE");
        peakNav = Math.max(peakNav, v);
        Object.assign(pr, { minNav: Math.min(pr.minNav, v), maxDrawdownSol: Math.max(pr.maxDrawdownSol, peakNav - v),
          maxAlphaShortfall: Math.max(pr.maxAlphaShortfall, stNav - v),
          maxInventoryRatio: Math.max(pr.maxInventoryRatio, r.worstRatio),
          maxInventoryTokens: Math.max(pr.maxInventoryTokens, r.postX),
          minWalletSol: Math.min(pr.minWalletSol, sim.wallet.y),
          maxStressLossSol: Math.max(pr.maxStressLossSol, r.stressLoss),
          minExitHeadroomSol: Math.min(pr.minExitHeadroomSol, hr), observations: pr.observations + 1 });
        for (const vl of r.violations) pr.violations.add(vl);
      };
      observe();
      for (const e of sc.events) {
        const fill = event(sim, c, e);
        if (e.type === "SWAP" && fill) {
          fs.swapCount++;
          if (fill.requestedBaseQty > 0) {
            const px = fastPrice(c, lut, e.bin);
            [fs.eligibleCount, fs.requestedNotionalSol, fs.filledNotionalSol] = [fs.eligibleCount + 1,
              fs.requestedNotionalSol + fill.requestedBaseQty * px, fs.filledNotionalSol + fill.filledBaseQty * px];
            if (fill.filledBaseQty > 0) fs.filledCount++;
            if (["INVENTORY_LIMITED", "INVENTORY_UNAVAILABLE"].includes(fill.status)) fs.inventoryLimitedCount++;
          }
        }
        observe();
        if (sim.pending) [executePending(sim, c, e.t), observe()];
        else if (!fresh(sim, c)) unobs++;
        else pr.observations++;
      }
      assert(!sim.pending && !sim.receipts.some(r =>
        ["REJECTED", "FAILED", "EXPIRED", "PARTIAL"].includes(r.status)), "SCENARIO_EXECUTION_UNAVAILABLE");
      assert(fresh(sim, c), "SCENARIO_END_REFERENCE_UNAVAILABLE");
      assert(!unobs, "SCENARIO_PATH_REFERENCE_UNAVAILABLE");
      const end = reportAt(sim, sim.market.ref.price), before = reportAt(s, sim.market.ref.price);
      assert([end.nav, end.alpha, end.ratio, end.fee, end.cost, before.alpha, before.fee, before.cost]
        .every(Number.isFinite), "SCENARIO_NONFINITE_OUTPUT");
      assert(!sim.quality.some(q => q.reason === "FROZEN_PATH_SHARE_LIMIT"), "FROZEN_PATH_SHARE_LIMIT");
      return {
        name: sc.name, weight: wVec[scIdx], incrementalAlpha: end.alpha - before.alpha, pnl: end.nav - base,
        loss: Math.max(0, base - pr.minNav), alphaLoss: Math.max(0, pr.maxAlphaShortfall),
        terminalLoss: Math.max(0, base - end.nav), ratio: end.ratio, fee: end.fee - before.fee,
        cost: end.cost - before.cost, fillDiagnostics: {
          ...fs,
          filledNotionalFraction: fs.requestedNotionalSol > 0
            ? fs.filledNotionalSol / fs.requestedNotionalSol : null,
          basis: "SYNTHETIC_PARTICIPATION_NOT_PROBABILITY" },
        pathRisk: { ...pr, violations: [...pr.violations] }
      };
    });
    const mean = fn => sumBy(out, (r, i) => fn(r) * wVec[i]);
    const tail = cvarN(out.map(a => a.loss), nSc, c.beta, wVec);
    const alphaCvar = cvarN(out.map(a => a.alphaLoss), nSc, c.beta, wVec);
    const terminalCvar = cvarN(out.map(a => a.terminalLoss), nSc, c.beta, wVec);
    const utility = mean(a => a.incrementalAlpha) - c.lambda * alphaCvar -
      c.kappaSol * mean(a => (a.ratio - c.targetRatio) ** 2);
    assert(Number.isFinite(utility) && Number.isFinite(tail) && Number.isFinite(alphaCvar),
      "SCENARIO_NONFINITE_SCORE");
    const maxP = k => Math.max(...out.map(a => a.pathRisk[k])), minP = k => Math.min(...out.map(a => a.pathRisk[k]));
    return {
      action, feasible: true, ...(mappedStart ? { scoreBasis: "MAPPED_IMMEDIATE_ACTION_SCENARIOS" } : {}),
      utility, expectedPnl: mean(a => a.pnl), expectedAlpha: mean(a => a.incrementalAlpha),
      expectedFee: mean(a => a.fee), expectedOperationCost: mean(a => a.cost), cvar: tail, alphaCvar, terminalCvar,
      pathRisk: { lossBasis: "MAX_LOSS_FROM_INITIAL_NAV_ALONG_SAMPLED_PATH",
        breachScenarioCount: out.filter(a => a.pathRisk.violations.length).length, scenarioCount: nSc,
        maxDrawdownSol: maxP("maxDrawdownSol"), maxInventoryRatio: maxP("maxInventoryRatio"),
        maxInventoryTokens: maxP("maxInventoryTokens"), minWalletSol: minP("minWalletSol"),
        maxStressLossSol: maxP("maxStressLossSol"), minExitHeadroomSol: minP("minExitHeadroomSol"),
        violations: [...new Set(out.flatMap(a => a.pathRisk.violations))] },
      volumeDiagnostics: scenarios.map(v => v.volumeDiagnostic ?? null),
      fillDiagnostics: out.map(v => ({ name: v.name, ...v.fillDiagnostics })), scenarios: out,
      allocation: start.bins.map(b => ({ ...b })), allocationLabel: "IMMEDIATE_PLAN_PREVIEW_NOT_EXECUTION", risk: rr
    };
  } catch (err) {
    return { action, feasible: false, reason: err.message };
  }
}
function compareWithHold(candidate, hold, c) {
  const scA = candidate?.scenarios, scB = hold?.scenarios;
  if (!candidate?.feasible || !hold?.feasible || !Array.isArray(scA) || !Array.isArray(scB) ||
      !scA.length || scA.length !== scB.length) return { status: "HOLD_COMPARISON_UNAVAILABLE", eligible: false };
  const rows = scA.map((x, i) => {
    const h = scB[i];
    if (x.name !== h.name || ![x.pnl, h.pnl, x.cost, h.cost, x.fee, h.fee].every(Number.isFinite)) return null;
    const net = x.pnl - h.pnl, cost = x.cost - h.cost;
    const w = Number.isFinite(x.weight) && x.weight > 0 ? x.weight : 1 / scA.length;
    return { name: x.name, weight: w, netPnlDeltaSol: net, grossBeforeOperationCostDeltaSol: net + cost,
      operationCostDeltaSol: cost, feeDeltaSol: x.fee - h.fee };
  });
  if (rows.some(r => !r) || !Number.isFinite(candidate.utility) || !Number.isFinite(hold.utility)) {
    return { status: "HOLD_COMPARISON_UNAVAILABLE", eligible: false };
  }
  const wSum = sumBy(rows, r => r.weight), mean = k => sumBy(rows, r => r[k] * r.weight) / wSum;
  const net = mean("netPnlDeltaSol"), utilityDelta = candidate.utility - hold.utility;
  const margin = c.minImprovementSol + c.uncertaintySol;
  return {
    status: "MATCHED_SYNTHETIC_HOLD_COMPARISON", eligible: net > EPS && utilityDelta > margin, netPnlDeltaSol: net,
    grossBeforeOperationCostDeltaSol: mean("grossBeforeOperationCostDeltaSol"),
    operationCostDeltaSol: mean("operationCostDeltaSol"), feeDeltaSol: mean("feeDeltaSol"), utilityDelta,
    requiredUtilityMarginSol: margin, positiveNetScenarioCount: rows.filter(r => r.netPnlDeltaSol > EPS).length,
    scenarioCount: rows.length, rows, costBasis: "DECLARED_LOGICAL_OPERATION_AGGREGATE_ALREADY_IN_NET_NAV"
  };
}
export { evaluate, compareWithHold };
