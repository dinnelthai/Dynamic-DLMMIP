// State initialization, O(1) fill/markout tracking, and ledger valuation.
import {EPS, assert, isObj, finite, defHidden, price} from './numeric.mjs';

function accFill(d, x, k = 1) {
  d.qSum += k * x.q;
  d.qpSum += k * x.q * x.price;
  if (x.reference !== null) [d.refQSum, d.refQRSum, d.advSum] =
    [d.refQSum + k * x.q, d.refQRSum + k * x.q * x.reference, d.advSum + k * x.q * (x.price - x.reference)];
  else [d.unQSum, d.unQPSum] = [d.unQSum + k * x.q, d.unQPSum + k * x.q * x.price];
  if (x.kind === "LP") d.lpCnt += k;
  return x.reference !== null ? "ref" : "un";
}
function attachFast(s, init = null, nonEnum = true) {
  const ev = s._evictedFills;
  const f = init ?? {
    seenSet: new Set(s.seen), peakAdj: s.initialNav, markCursor: 0, evalFast: false, sharedPoolBins: false,
    qSum: ev?.qSum || 0, qpSum: ev?.qpSum || 0, refQSum: ev?.refQSum || 0, refQRSum: ev?.refQRSum || 0,
    advSum: ev?.advSum || 0, unQSum: ev?.unQSum || 0, unQPSum: ev?.unQPSum || 0, fillsTracked: 0,
    bidCnt: ev?.bidCnt || 0, bidNot: ev?.bidNot || 0, bidNet: ev?.bidNet || 0,
    askCnt: ev?.askCnt || 0, askNot: ev?.askNot || 0, askNet: ev?.askNet || 0, lpCnt: ev?.lpCnt || 0, marksTracked: 0
  };
  return nonEnum ? (defHidden(s, "_fast", f), f) : (s._fast = f);
}
function syncFast(s) {
  let f = s._fast;
  if (!f || s.fills.length < f.fillsTracked || s.marks.length < f.marksTracked) f = attachFast(s, null, !f?.evalFast);
  while (f.fillsTracked < s.fills.length) accFill(f, s.fills[f.fillsTracked++], 1);
  while (f.marksTracked < s.marks.length) {
    const m = s.marks[f.marksTracked++], pfx = m.side === "bid" ? "bid" : "ask";
    [f[pfx + "Cnt"], f[pfx + "Not"], f[pfx + "Net"]] = [f[pfx + "Cnt"] + 1, f[pfx + "Not"] + m.notional,
      f[pfx + "Net"] + m.net];
  }
  return f;
}
function cloneForSim(s, { evalFast = false, skipFills = false } = {}) {
  const sf = skipFills ? s._fast : syncFast(s), mc = sf?.markCursor ?? 0;
  const tail = skipFills ? [] : evalFast ? s.fills.slice(mc).map(x => ({ ...x }))
    : s.fills.map((x, i) => (i >= mc ? { ...x } : x));
  const emp = k => (evalFast ? [] : s[k].slice());
  const out = {
    ...s, wallet: { ...s.wallet }, pendingFees: { ...s.pendingFees }, feesEarned: { ...s.feesEarned },
    rewardsEarned: { ...s.rewardsEarned }, claimed: { ...s.claimed }, baseline: { ...s.baseline },
    bins: s.bins.map(b => ({ id: b.id, x: b.x, y: b.y, liquidity: b.liquidity })),
    poolBins: evalFast ? s.poolBins : { ...s.poolBins }, fills: tail, marks: emp("marks"),
    history: evalFast ? s.history : s.history.slice(), receipts: emp("receipts"), curve: emp("curve"),
    seen: emp("seen"), quality: emp("quality"), decisions: emp("decisions"), riskLog: emp("riskLog"),
    pending: s.pending ? { ...s.pending, options: { ...s.pending.options }, action: { ...s.pending.action,
      ...(s.pending.action?.spec ? { spec: { ...s.pending.action.spec } } : {}) } } : null
  };
  if (s._bleedBuckets) defHidden(out, "_bleedBuckets", s._bleedBuckets);
  if (sf) {
    const initFast = { ...sf, seenSet: evalFast ? null : new Set(s.seen), markCursor: evalFast ? 0 : mc, evalFast,
      sharedPoolBins: evalFast, fillsTracked: evalFast ? 0 : s.fills.length,
      marksTracked: evalFast ? 0 : s.marks.length };
    if (evalFast && !skipFills) for (const x of tail) accFill(initFast, x, -1);
    attachFast(out, initFast, !evalFast);
  }
  return out;
}
function balances(s) {
  let bx = s.wallet.x + s.pendingFees.x, by = s.wallet.y + s.pendingFees.y;
  for (const b of s.bins) [bx, by] = [bx + b.x, by + b.y];
  return { x: bx, y: by };
}
const nav = (s, p) => (b => b.x * p + b.y)(balances(s)), hodl = (s, p) => s.baseline.x * p + s.baseline.y;
function markoutSummary(s) {
  const f = syncFast(s);
  const side = k => ({ count: f[k + "Cnt"],
    bps: f[k + "Not"] > EPS ? 10000 * f[k + "Net"] / f[k + "Not"] : null, net: f[k + "Net"] });
  return { bid: side("bid"), ask: side("ask"), eligible: f.lpCnt,
    coverage: f.lpCnt ? (f.bidCnt + f.askCnt) / f.lpCnt : null };
}
function reportAt(s, p) {
  const f = syncFast(s), b = balances(s), v = b.x * p + b.y, h = hodl(s, p), fee = s.feesEarned.x * p + s.feesEarned.y;
  const reward = s.rewardsEarned.x * p + s.rewardsEarned.y, inventory = f.qSum * p - f.qpSum, alpha = v - h;
  return {
    nav: v, pnl: v - s.initialNav - s.externalFlows, alpha, hodl: h, solBenchmark: s.initialNav + s.externalFlows,
    alphaSol: v - s.initialNav - s.externalFlows, fee, reward, feeX: s.feesEarned.x, feeY: s.feesEarned.y,
    inventory, fair: f.refQSum * p - f.refQRSum, adverse: f.advSum, unattributed: f.unQSum * p - f.unQPSum,
    cost: s.cost, externalFlows: s.externalFlows, reference: p, inventoryX: b.x, inventoryY: b.y,
    ratio: v > EPS ? b.x * p / v : 0, residual: alpha - (inventory + fee + reward - s.cost),
    unclaimed: { ...s.pendingFees }, claimed: { ...s.claimed }, markout: markoutSummary(s),
    turnover: s.turnover, rebalanceTurnover: s.rebalanceTurnover, rebalances: s.rebalances
  };
}
function newState(request, c) {
  isObj(request, "invalid request");
  isObj(c, "invalid config");
  assert(["holding", "sol", "position"].includes(request.entry), "invalid entry");
  const x = finite(request.meme, "meme"), y = finite(request.sol, "sol");
  const p = finite(request.initialPrice, "initialPrice", Number.MIN_VALUE);
  assert(request.entry !== "sol" || x === 0, "SOL entry must have no MEME");
  assert(request.entry !== "position" || (Array.isArray(request.positionBins) && request.positionBins.length > 0),
    "position entry requires normalized position bins");
  const bins = (request.positionBins || []).map(b => {
    assert(isObj(b, "invalid position bin") && Number.isInteger(b.id), "invalid position bin");
    const bx = finite(b.x, "bin x"), by = finite(b.y, "bin y"), liquidity = bx * price(c, b.id) + by;
    assert(liquidity > 0, "position bin must have positive liquidity");
    return { id: b.id, x: bx, y: by, liquidity };
  });
  assert(request.entry === "position" || bins.length === 0, "unexpected position bins");
  assert(new Set(bins.map(b => b.id)).size === bins.length, "duplicate initial bin");
  const pendingFees = { x: finite(request.pendingFeeX ?? 0, "pendingFeeX"),
    y: finite(request.pendingFeeY ?? 0, "pendingFeeY") };
  assert(request.entry === "position" || pendingFees.x + pendingFees.y === 0, "pending fees require position");
  const s = {
    wallet: { x, y }, bins, pendingFees, feesEarned: { x: 0, y: 0 }, rewardsEarned: { x: 0, y: 0 }, poolBins: {},
    claimed: { x: 0, y: 0 }, fills: [], marks: [], market: null, history: [], baseline: { x: 0, y: 0 }, initialNav: 0,
    externalFlows: 0, cost: 0, turnover: 0, rebalances: 0, receipts: [], pending: null, lastActionTime: -1e12,
    curve: [], seen: [], lastTime: -1, quality: [], status: bins.length ? "OPEN" : "FLAT", decisions: [],
    allowDispose: request.allowDispose === true, pool: request.pool ?? null, goal: request.goal ?? "balanced",
    riskLog: [], rebalanceTurnover: 0
  };
  [s.baseline, s.initialNav] = [balances(s), nav(s, p)];
  assert(s.initialNav > 0, "initial capital must be positive");
  defHidden(s, "_evictedFills", { qSum: 0, qpSum: 0, refQSum: 0, refQRSum: 0, advSum: 0, unQSum: 0, unQPSum: 0,
    lpCnt: 0, bidCnt: 0, bidNot: 0, bidNet: 0, askCnt: 0, askNot: 0, askNet: 0 });
  return attachFast(s), s;
}
function mature(s, c, m) {
  if (!m.ref.valid) return;
  const f = syncFast(s), isOk = x => x.kind === "LP" && !x.marked && x.reference !== null;
  while (f.markCursor < s.fills.length && !isOk(s.fills[f.markCursor])) f.markCursor++;
  for (let i = f.markCursor; i < s.fills.length; i++) {
    const x = s.fills[i];
    if (!isOk(x)) continue;
    if (m.t < x.t + c.markoutSeconds) break;
    x.marked = true;
    if (m.t - x.t - c.markoutSeconds <= c.maxReferenceAge) {
      s.marks.push({ t: m.t, fillId: x.id, side: x.q > 0 ? "bid" : "ask", notional: Math.abs(x.q) * x.price,
        net: x.q * (m.ref.price - x.price) + x.feeX * m.ref.price + x.feeY });
    }
  }
  syncFast(s);
}
export { accFill, balances, nav, hodl, reportAt, newState, markoutSummary, mature, syncFast, cloneForSim };
