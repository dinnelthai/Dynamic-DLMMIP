// Synthetic demo paths, pool screening, paired group evaluation, and bounded parameter tuning.
import {sum, assert, config, price, strategyTuning} from './numeric.mjs';
import {newState} from './accounting.mjs';
import {classify} from './market.mjs';
import {event} from './events.mjs';
import {compare, run} from './session.mjs';

const DEMO_PATHS = {
  up: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], down: [0, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11],
  crash: [0, 1, -1, 2, 0, -1, -30, -35, -40, -43, -45, -50],
  range: [0, 1, -1, 2, -2, 3, -3, 2, -2, 1, -1, 0, 2, -2, 3, -3, 0, 1, -1, 0]
};
function demo(kind = "range", overrides = {}) {
  const c = config(overrides), ids = DEMO_PATHS[kind] ?? DEMO_PATHS.range;
  const feeScale = c.feeBps / 10000 * (1 - c.protocolShare);
  return ids.flatMap((id, i) => {
    const p = price(c, id), t = i * 60, qty = 8 / p;
    const side = i && id < ids[i - 1] ? "LP_BUY" : "LP_SELL", fee = qty * feeScale;
    return [
      { type: "MARKET", id: "m" + i, t, pool: "DEMO_POOL",
        references: [{ pool: "DEMO_A", price: p, depth: 80, availableAt: t },
          { pool: "DEMO_B", price: p, depth: 60, availableAt: t }],
        exitDepth: kind === "crash" && i >= 6 ? 0.5 : 30, tokenSafe: true, holderShare: 0.25,
        holderOutflow: 0, buyImbalance: 0, flowSol: 32, flowWindowSeconds: 240, syntheticFixture: true },
      { type: "SWAP", id: "s" + i, t: t + 1, bin: id, side, baseQty: qty, externalLiquiditySol: 80,
        mmFeeX: side === "LP_BUY" ? fee : 0, mmFeeY: side === "LP_SELL" ? fee * p : 0 }
    ];
  });
}
function opportunities(pools, cfg = {}) {
  const c = config(cfg);
  return pools.map(pool => {
    const s = newState({ entry: "sol", meme: 0, sol: 10, initialPrice: c.referencePrice }, c);
    for (const e of pool.events) event(s, c, e);
    const g = classify(s, c);
    return { pool: pool.id, ...g,
      admitted: !["UNKNOWN", "STRESS", "DISTRIBUTION_RANGE", "DEAD_RANGE"].includes(g.regime) &&
        !g.flags.includes("HOLDER_CONCENTRATION") };
  });
}
function validateSampleGroup(samples, allowedSplits, requireOrder = false) {
  const ids = new Set(), groups = new Map();
  for (const s of samples) {
    const split = s.split ?? "scenario";
    assert(typeof s.id === "string" && s.id && !ids.has(s.id) && typeof s.group === "string" && s.group &&
      allowedSplits.includes(split), "invalid sample identity or split");
    ids.add(s.id);
    assert(!groups.has(s.group) || groups.get(s.group) === split, "group crosses frozen splits");
    groups.set(s.group, split);
    if (requireOrder && split !== "test") {
      assert(Array.isArray(s.events) && s.events.length > 0 &&
        s.events.every((e, i) => Number.isSafeInteger(e.t) && e.t >= 0 && (!i || e.t >= s.events[i - 1].t)),
        "ordered sample times required");
    }
  }
}
function evaluateSamples(samples, overrides = {}) {
  assert(Array.isArray(samples) && samples.length, "samples required");
  validateSampleGroup(samples, ["train", "validation", "test", "scenario"]);
  const rows = samples.map(sample => {
    const split = sample.split ?? "scenario", out = compare(sample.request, sample.events, overrides);
    const a = out.runs.find(r => r.mode === "adaptive"), b = out.runs.find(r => r.mode === "bid_ask");
    const ok = x => x.status === "SIMULATED" && x.report !== null;
    return {
      id: sample.id, group: sample.group, split, source: "UNVERIFIED",
      result: out.results.map(x => ({ mode: x.mode, status: x.status, pnl: x.report?.pnl ?? null,
        alpha: x.report?.alpha ?? null, fee: x.report?.fee ?? null, maxDrawdown: x.maxDrawdown })),
      delta: ok(a) && ok(b) ? a.report.pnl - b.report.pnl : null,
      adaptiveRiskBreaches: a.riskBreaches, adaptiveActions: a.state.decisions.map(d => d.action.type)
    };
  });
  const summaries = {};
  for (const split of new Set(rows.map(r => r.split))) {
    const all = rows.filter(r => r.split === split), valid = all.filter(r => r.delta !== null), byGroup = new Map();
    for (const v of valid) byGroup.set(v.group, [...(byGroup.get(v.group) || []), v.delta]);
    const means = [...byGroup.values()].map(l => sum(l) / l.length).sort((a, b) => a - b), n = means.length;
    summaries[split] = {
      sampleCount: all.length, validCount: valid.length, independentGroupCount: n,
      meanGroupDelta: n ? sum(means) / n : null, medianGroupDelta: n ? means[Math.floor((n - 1) / 2)] : null,
      worstGroupDelta: n ? means[0] : null, positiveGroupFraction: n ? means.filter(x => x > 0).length / n : null,
      confidenceInterval: null, conclusion: "INCONCLUSIVE_UNVERIFIED_DATA_NO_CALIBRATION"
    };
  }
  return { source: "UNVERIFIED_OFFLINE_EXPERIMENT", parameterSelection: false,
    comparison: "Adaptive minus Static Bid-Ask, grouped by declared sample group",
    config: config(overrides), rows, summaries };
}
const scenarioSuite = (request, overrides = {}) => evaluateSamples(
  ["range", "up", "down", "crash"].map(name => ({ id: name, group: name, split: "scenario", request,
    events: demo(name, overrides) })), overrides);
export function optimizeSamples(samples, overrides = {}, options = {}) {
  const base = config(overrides);
  const obj = { drawdownWeight: options.drawdownWeight ?? 0.5, minGain: options.minGain ?? 0.0001 };
  assert(Number.isFinite(obj.drawdownWeight) && obj.drawdownWeight >= 0 &&
    Number.isFinite(obj.minGain) && obj.minGain >= 0, "invalid optimizer objective");
  assert(Array.isArray(samples) && samples.length >= 4 && samples.length <= 100, "optimizer samples required");
  validateSampleGroup(samples, ["train", "validation", "test"], true);
  const win = { train: samples.filter(s => s.split === "train"),
    validation: samples.filter(s => s.split === "validation") };
  assert(new Set(win.train.map(s => s.group)).size >= 2 && new Set(win.validation.map(s => s.group)).size >= 2,
    "two train and two validation groups required");
  const trainEnd = Math.max(...win.train.map(s => s.events.at(-1).t));
  const validationStart = Math.min(...win.validation.map(s => s.events[0].t));
  assert(trainEnd < validationStart, "validation must follow training");
  assert(options.candidates === undefined || Array.isArray(options.candidates), "invalid optimizer candidates");
  const seen = new Set(), candidates = [{}, ...(options.candidates ?? [
    { lambda: base.lambda * 0.5 }, { lambda: Math.min(100, base.lambda * 2) },
    { targetRatio: Math.max(0, base.targetRatio - 0.1) }, { targetRatio: Math.min(1, base.targetRatio + 0.1) },
    { cooldownSeconds: Math.max(15, Math.round(base.cooldownSeconds * 0.5)) },
    { cooldownSeconds: Math.min(86400, Math.round(base.cooldownSeconds * 2)) }
  ])];
  assert(candidates.length <= 16, "too many optimizer candidates");
  const variants = candidates.map(strategyTuning).filter(p => {
    const k = JSON.stringify(Object.entries(p).sort());
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const evalSet = (tuning, items) => {
    const byGroup = new Map();
    const rows = items.map(sample => {
      const r = run(sample.request, sample.events, { ...overrides, ...tuning }, "adaptive");
      const p = r.report, init = r.state.initialNav;
      const ok = r.status === "SIMULATED" && p && init > 0 &&
        [p.pnl, p.alpha, p.fee, p.cost, r.maxDrawdown, r.riskBreaches].every(Number.isFinite);
      const row = { id: sample.id, group: sample.group, status: r.status,
        score: ok ? p.alpha / init - obj.drawdownWeight * r.maxDrawdown : null,
        alpha: ok ? p.alpha / init : null, netPnl: ok ? p.pnl / init : null, fees: ok ? p.fee / init : null,
        cost: ok ? p.cost / init : null, drawdown: ok ? r.maxDrawdown : null, riskBreaches: r.riskBreaches };
      byGroup.set(row.group, [...(byGroup.get(row.group) ?? []), row]);
      return row;
    });
    const eligible = rows.every(r => r.score !== null), gs = [...byGroup.values()];
    const mean = k => (eligible ? sum(gs.map(g => sum(g.map(r => r[k])) / g.length)) / gs.length : null);
    return { tuning, eligible, score: mean("score"), alpha: mean("alpha"), netPnl: mean("netPnl"),
      fees: mean("fees"), cost: mean("cost"), drawdown: mean("drawdown"),
      riskBreaches: sum(rows.map(r => r.riskBreaches)), rows };
  };
  const train = variants.map(t => evalSet(t, win.train)), inc = train[0];
  const best = inc.eligible ? train.slice(1).filter(r => r.eligible && r.riskBreaches <= inc.riskBreaches &&
    r.score > inc.score + obj.minGain).sort((a, b) => b.score - a.score)[0] ?? null : null;
  let validation = null, proposal = null;
  if (best) {
    const a = evalSet({}, win.validation), b = evalSet(best.tuning, win.validation);
    const accepted = a.eligible && b.eligible && b.riskBreaches <= a.riskBreaches && b.score > a.score + obj.minGain;
    validation = { incumbent: a, challenger: b, accepted };
    if (accepted) {
      const keep = new Set("lambda kappaSol targetRatio minImprovementSol uncertaintySol cooldownSeconds".split(" "));
      const baseTune = Object.fromEntries(Object.entries(overrides).filter(([k]) => keep.has(k)));
      const nextAfter = Math.max(...win.validation.map(s => s.events.at(-1).t));
      proposal = {
        tuning: strategyTuning({ ...baseTune, ...best.tuning }),
        validationPools: [...new Set(win.validation.map(s => s.request.pool))].sort(),
        nextWindowAfter: nextAfter, status: "PROPOSED_FOR_NEW_PAPER_WINDOW"
      };
    }
  }
  return { source: "UNVERIFIED_NORMALIZED_EVENT_OPTIMIZATION", objective: obj, train, validation, proposal,
    parameterSelection: !!proposal, testEvaluated: false, trainEnd, validationStart,
    liveValidated: false, calibrated: false, protocolExact: false };
}
export { demo, opportunities, evaluateSamples, scenarioSuite };
