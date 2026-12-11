// Market/swap/pool event replay, pending operation execution, and equity curve recording.
import {EPS, assert, isObj, finite, defHidden, price} from './numeric.mjs';
import {balances, mature, syncFast, cloneForSim} from './accounting.mjs';
import {reference, fresh, classify, marketAdmission} from './market.mjs';
import {risk} from './risk.mjs';
import {applyAction} from './liquidity.mjs';

const POS_ACTIONS = new Set("OPEN ADD REPOSITION REDUCE REMOVE REMOVE_AND_HOLD REMOVE_AND_DISPOSE DISPOSE".split(" "));
const cloneAction = a => (a ? { ...a, ...(a.spec ? { spec: { ...a.spec } } : {}) } : a);
function swap(s, c, e) {
  assert(isObj(s, "invalid state") && Array.isArray(s.bins) && isObj(c, "invalid config") &&
    isObj(e, "invalid swap input"), "invalid swap input");
  assert(typeof e.id === "string" && e.id.length > 0 && Number.isInteger(e.bin), "invalid swap id/bin");
  finite(e.t, "swap time");
  const p = price(c, e.bin), q = finite(e.baseQty, "swap baseQty");
  const ext = finite(e.externalLiquiditySol ?? s.poolBins[e.bin], "external liquidity", EPS);
  const fx = finite(e.mmFeeX, "MM fee X"), fy = finite(e.mmFeeY, "MM fee Y");
  assert(e.side === "LP_BUY" || e.side === "LP_SELL", "invalid swap direction");
  const b = s.bins.find(x => x.id === e.bin);
  if (!b || b.liquidity < EPS || q === 0) {
    return { status: "NO_ACTIVE_EXPOSURE", requestedBaseQty: 0, filledBaseQty: 0 };
  }
  const share = b.liquidity / (ext + b.liquidity);
  if (share > c.maxBinShare + EPS) {
    s.quality.push({ id: e.id, reason: "FROZEN_PATH_SHARE_LIMIT", share });
    return { status: "SHARE_LIMIT", requestedBaseQty: 0, filledBaseQty: 0, share };
  }
  const requested = q * share, amount = Math.min(requested, e.side === "LP_BUY" ? b.y / p : b.x);
  if (amount < EPS) return { status: "INVENTORY_UNAVAILABLE", requestedBaseQty: requested, filledBaseQty: 0, share };
  const d = e.side === "LP_BUY" ? amount : -amount;
  const ratio = e.intraStepChurn === true && requested > amount ? requested / q : amount / q;
  const feeX = fx * ratio, feeY = fy * ratio;
  [b.x, b.y] = [Math.max(0, b.x + d), Math.max(0, b.y - d * p)];
  for (const dst of [s.pendingFees, s.feesEarned]) [dst.x, dst.y] = [dst.x + feeX, dst.y + feeY];
  s.fills.push({ id: e.id, t: e.t, kind: "LP", bin: e.bin, q: d, price: p,
    reference: fresh(s, c, e.t) ? s.market.ref.price : null, feeX, feeY, share,
    requestedBaseQty: requested, filledBaseQty: amount, inventoryLimited: amount + EPS < requested });
  return { status: amount + EPS < requested ? "INVENTORY_LIMITED" : "FILLED_PROXY",
    requestedBaseQty: requested, filledBaseQty: amount, share };
}
function record(s, p, t) {
  const f = syncFast(s), b = balances(s), v = b.x * p + b.y, adjusted = v - s.externalFlows;
  f.peakAdj = Math.max(s.curve.length ? f.peakAdj : s.initialNav, adjusted);
  const drawdown = f.peakAdj > EPS ? (f.peakAdj - adjusted) / f.peakAdj : 0;
  s.curve.push({ t, nav: v, adjusted, drawdown, x: b.x, y: b.y });
}
function event(s, c, e) {
  isObj(s, "invalid state");
  isObj(c, "invalid config");
  isObj(e, "invalid event");
  const f = syncFast(s);
  if (!f.seenSet || (!f.evalFast && f.seenSet.size !== s.seen.length)) f.seenSet = new Set(s.seen);
  assert(typeof e.id === "string" && e.id.length, "event id required");
  finite(e.t, "event time");
  assert(e.t >= s.lastTime && !f.seenSet.has(e.id), e.t < s.lastTime ? "out of order event" : "duplicate event");
  const markSeen = () => (f.seenSet.add(e.id), !f.evalFast && s.seen.push(e.id), s.lastTime = e.t);
  let fillResult;
  if (e.type === "MARKET") {
    assert(typeof e.pool === "string" && e.pool.length > 0 && (!s.pool || s.pool === e.pool), "invalid market pool");
    const ref = e._preRef?.cfg === c ? e._preRef.ref : reference(e, c);
    markSeen();
    [s.pool, s.market] = [s.pool || e.pool, { ...e, ref }];
    if (ref.valid) {
      if (f.evalFast && !f.historyCloned) [s.history, f.historyCloned] = [s.history.slice(), true];
      s.history.push(s.market);
      mature(s, c, s.market);
    } else s.quality.push({ id: e.id, reason: ref.reason });
  } else if (e.type === "SWAP") {
    assert(!e.pool || e.pool === s.pool, "swap pool mismatch");
    const saved = s.lastTime;
    s.lastTime = e.t;
    try {
      fillResult = swap(s, c, e);
    } catch (err) {
      s.lastTime = saved;
      throw err;
    }
    markSeen();
  } else if (e.type === "POOL_STATE") {
    assert(Array.isArray(e.bins), "pool snapshot bins required");
    const next = {};
    for (const b of e.bins) {
      assert(isObj(b, "invalid snapshot bin") && Number.isInteger(b.id) && !(b.id in next), "invalid snapshot bin");
      next[b.id] = finite(b.externalLiquiditySol, "external liquidity", EPS);
    }
    markSeen();
    [s.poolBins, f.sharedPoolBins] = [next, false];
  } else if (e.type === "LIQUIDITY_UPDATE") {
    assert(Number.isInteger(e.bin), "invalid update bin");
    const val = finite(e.externalLiquiditySol, "external liquidity", EPS);
    markSeen();
    if (f.sharedPoolBins) [s.poolBins, f.sharedPoolBins] = [{ ...s.poolBins }, false];
    f.poolRef = null;
    s.poolBins[e.bin] = val;
  } else if (e.type === "REWARD") {
    const x = finite(e.x ?? 0, "reward x"), y = finite(e.y ?? 0, "reward y");
    markSeen();
    if (s.bins.length) for (const dst of [s.pendingFees, s.rewardsEarned]) [dst.x, dst.y] = [dst.x + x, dst.y + y];
  } else assert(false, "unknown event type");
  syncFast(s);
  if (!f.evalFast && fresh(s, c, e.t)) {
    record(s, s.market.ref.price, e.t);
    const r = risk(s, c, s.market.ref.price);
    if (r.violations.length) s.riskLog.push({ t: e.t, event: e.id, ...r });
  }
  return fillResult;
}
function executePending(s, c, t) {
  if (!s.pending) return;
  if (s.pending.expires !== null && t > s.pending.expires) {
    const op = s.pending;
    s.pending = null;
    return void s.receipts.push({ id: op.id, t, action: op.action.type, status: "EXPIRED" });
  }
  if (t < s.pending.due) return;
  const op = s.pending, isEval = !!s._fast?.evalFast, trial = cloneForSim(s, { evalFast: isEval });
  trial.pending = null;
  try {
    const result = applyAction(trial, c, op.action, t, op.options), modeledCostSol = trial.cost - s.cost;
    const modeledTurnoverSol = trial.turnover + trial.rebalanceTurnover - s.turnover - s.rebalanceTurnover;
    assert(Number.isFinite(modeledCostSol) && modeledCostSol >= -EPS &&
      Number.isFinite(modeledTurnoverSol) && modeledTurnoverSol >= -EPS, "OPERATION_ACCOUNTING_INVALID");
    if (["OPEN", "ADD", "REPOSITION"].includes(op.action.type) && result.status !== "FAILED" &&
        result.reason !== "REMOVED_NOT_REDEPLOYED") {
      assert(trial.bins.length > 0, "EMPTY_DEPLOYMENT");
      assert(trial.market?.ref.valid && fresh(trial, c, t), "stale execution reference");
      const r = risk(trial, c, trial.market.ref.price), g = classify(trial, c);
      assert(trial.rebalances <= c.maxRebalances && trial.rebalanceTurnover + trial.turnover <= c.maxTurnoverSol,
        "turnover budget exceeded");
      assert(!g.flags.includes("TOXIC_BID") || !trial.bins.some(b => b.y > EPS), "toxic bid blocked");
      assert(!g.flags.includes("TOXIC_ASK") || !trial.bins.some(b => b.x > EPS), "toxic ask blocked");
      assert(!r.violations.length, "execution risk: " + r.violations.join(","));
      assert(marketAdmission(g), "market admission changed");
    }
    const tf = trial._fast;
    delete trial._fast;
    Object.assign(s, trial);
    if (isEval) s._fast = tf;
    else defHidden(s, "_fast", tf);
    if (result.status !== "FAILED" && POS_ACTIONS.has(op.action.type)) s.lastActionTime = t;
    s.receipts.push({ id: op.id, t, action: op.action.type, ...result, modeledCostSol, modeledTurnoverSol,
      costBasis: "DECLARED_LOGICAL_OPERATION_AGGREGATE" });
    if (!isEval && fresh(s, c, t)) record(s, s.market.ref.price, t);
  } catch (err) {
    s.pending = null;
    s.receipts.push({ id: op.id, t, action: op.action.type, status: "REJECTED", reason: String(err.message) });
  }
}
function submit(s, c, action, t, options = {}) {
  isObj(s, "invalid state");
  isObj(c, "invalid config");
  isObj(action, "invalid action");
  assert(typeof action.type === "string" && !s.pending, s.pending ? "operation already pending" : "invalid action");
  finite(t, "submit time");
  const id = "operation:" + s.receipts.length;
  const expires = options.expiresAfterSeconds == null ? null : t + finite(options.expiresAfterSeconds, "expiry");
  s.pending = { id, action: cloneAction(action), due: t + c.executionDelaySeconds, expires, options: { ...options } };
  s.receipts.push({ id, t, action: action.type, status: "SUBMITTED" });
  if (c.executionDelaySeconds === 0) executePending(s, c, t);
}
export { swap, record, event, executePending, submit };
