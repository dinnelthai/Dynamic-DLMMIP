// Position sizing, bin weights, pool-share capping, integer active-bin snapping, and atomic actions.
import {EPS, assert, isObj, finite, sumBy, price, binId, getPriceLut, fastPrice} from './numeric.mjs';
import {fresh} from './market.mjs';
import {bidCap} from './risk.mjs';

const weightCache = new Map(), POW10_BIG = Array.from({ length: 19 }, (_, i) => 10n ** BigInt(i));
const _f64 = new Float64Array(1), _u64 = new BigUint64Array(_f64.buffer), absB = n => (n < 0n ? -n : n);
function scaledFloatFloor(v, decimals) {
  assert(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18, "invalid decimals");
  if (!Number.isFinite(v) || v <= 0) return 0n;
  _f64[0] = v;
  const bits = _u64[0], be = Number((bits >> 52n) & 0x7ffn);
  const mant = (bits & ((1n << 52n) - 1n)) | (be === 0 ? 0n : (1n << 52n));
  const sh = be === 0 ? 1074 : 52 - (be - 1023), num = mant * POW10_BIG[decimals];
  return sh <= 0 ? (num << BigInt(-sh)) : (sh >= 128 ? 0n : (num >> BigInt(sh)));
}
function exactHuman(rawInt, dec) {
  assert(Number.isInteger(dec) && dec >= 0 && dec <= 18, "invalid decimals");
  if (rawInt <= 0n) return 0;
  let v = Number(rawInt) / Number(POW10_BIG[dec]);
  if (scaledFloatFloor(v, dec) < rawInt) [_f64[0], _u64[0], v] = [v, (_f64[0] = v, _u64[0] + 1n), _f64[0]];
  return v;
}
function snapActiveBinInteger(actX, actY, raw) {
  const xr = BigInt(raw.xRaw), yr = BigInt(raw.yRaw), dxD = Number(raw.decimalsX), dyD = Number(raw.decimalsY);
  const okD = d => Number.isInteger(d) && d >= 0 && d <= 18;
  if ((xr <= 0n && yr <= 0n) || !okD(dxD) || !okD(dyD)) return [0, 0];
  if (xr === 0n || yr === 0n) {
    const d = scaledFloatFloor(xr === 0n ? actY : actX, xr === 0n ? dyD : dxD);
    const h = d > 0n ? exactHuman(d, xr === 0n ? dyD : dxD) : 0;
    return xr === 0n ? [0, h] : [h, 0];
  }
  const dxL = scaledFloatFloor(actX, dxD), dyL = scaledFloatFloor(actY, dyD);
  if (dxL <= 0n || dyL <= 0n) return [0, 0];
  const xDom = dxL * yr <= dyL * xr, minB = (a, b) => (a > b ? b : a);
  const dx = xDom ? dxL : minB((dyL * xr + yr / 2n) / yr, dxL);
  const dy = !xDom ? dyL : minB((dxL * yr + xr / 2n) / xr, dyL);
  return dx <= 0n || dy <= 0n || absB(dx * yr - dy * xr) > (xr >= yr ? xr : yr)
    ? [0, 0] : [exactHuman(dx, dxD), exactHuman(dy, dyD)];
}
const pay = (s, cost) => (finite(cost, "cost"), assert(s.wallet.y + EPS >= cost, "insufficient SOL for cost"),
  [s.wallet.y, s.cost] = [Math.max(0, s.wallet.y - cost), s.cost + cost]);
function release(s, fraction = 1) {
  finite(fraction, "fraction", 0, 1);
  const keep = 1 - fraction, next = [];
  for (const b of s.bins) {
    [s.wallet.x, s.wallet.y] = [s.wallet.x + b.x * fraction, s.wallet.y + b.y * fraction];
    [b.x, b.y, b.liquidity] = [b.x * keep, b.y * keep, b.liquidity * keep];
    if (b.liquidity > EPS) next.push(b);
  }
  [s.bins, s.status] = [next, next.length ? "OPEN" : "FLAT"];
}
function claim(s) {
  [s.wallet.x, s.wallet.y] = [s.wallet.x + s.pendingFees.x, s.wallet.y + s.pendingFees.y];
  [s.claimed.x, s.claimed.y] = [s.claimed.x + s.pendingFees.x, s.claimed.y + s.pendingFees.y];
  s.pendingFees = { x: 0, y: 0 };
}
function spot(s, c, p, q, m, t) {
  if (!m?.ref.valid || !Number.isFinite(m.exitDepth) || m.exitDepth <= 0) return 0;
  const sign = Math.sign(q), e = p * (1 + sign * c.slippageBps / 10000);
  const amt = Math.min(Math.abs(q), m.exitDepth / p, sign > 0 ? s.wallet.y / e : s.wallet.x);
  if (amt < EPS) return 0;
  const d = sign * amt;
  [s.wallet.x, s.wallet.y] = [Math.max(0, s.wallet.x + d), Math.max(0, s.wallet.y - d * e)];
  s.turnover += amt * e;
  s.fills.push({ id: "spot:" + s.fills.length, t, kind: "SPOT", q: d, price: e, reference: p, feeX: 0, feeY: 0 });
  return d;
}
const SHAPE_ID = { spot: 0, curve: 1, bid_ask: 2, hybrid: 3 };
function weights(n, shape, alpha, skew = 0) {
  const sid = SHAPE_ID[shape];
  assert(sid !== undefined && Number.isInteger(n) && n >= 1 && Number.isFinite(skew), "invalid weight args");
  finite(alpha, "hybrid alpha", 0, 1);
  const ck = `${n}:${sid}:${alpha}:${skew}`, hit = weightCache.get(ck);
  if (hit) return hit;
  const edge = Array.from({ length: n }, (_, i) => 0.1 + ((i + 1) / n) ** 2), edgeSum = edge.reduce((a, b) => a + b, 0);
  const raw = edge.map((ev, i) => {
    const u = (i + 1) / n;
    const base = sid === 0 ? 1 / n : sid === 1 ? Math.exp(-3 * u * u)
      : sid === 2 ? ev / edgeSum : alpha / n + (1 - alpha) * ev / edgeSum;
    return base * Math.exp(skew * u);
  });
  const tot = raw.reduce((a, b) => a + b, 0), out = Object.freeze(raw.map(v => v / tot));
  if (weightCache.size >= 4096) weightCache.delete(weightCache.keys().next().value);
  return weightCache.set(ck, out).get(ck);
}
function capBinsToPoolLiquidity(bins, poolBins, c, mid, activeRaw = null, blockedBins = null,
    lut = getPriceLut(c), existingBins = null) {
  if (!bins.length || !poolBins || !Object.keys(poolBins).length) return bins;
  const blocked = blockedBins instanceof Set ? blockedBins : (blockedBins ? new Set(blockedBins) : null);
  const existing = new Map((existingBins || []).map(eb => [eb.id, eb.liquidity]));
  const maxR = Math.min(c.maxBinShare, 0.10), cf = Math.min(maxR / Math.max(EPS, 1 - maxR), 0.10) * 0.90;
  const caps = new Map(), kept = [];
  let exX = 0, exY = 0;
  for (const b of bins) {
    const ext = poolBins[b.id], rawCap = blocked?.has(b.id) || !Number.isFinite(ext) || ext <= EPS ? 0 : ext * cf;
    const capVal = Math.max(0, rawCap - (existing.get(b.id) ?? 0));
    caps.set(b.id, capVal);
    if (capVal <= EPS) {
      [exX, exY] = [exX + b.x, exY + b.y];
      continue;
    }
    let nx = b.x, ny = b.y, liq = b.liquidity;
    if (liq > capVal) {
      const sc = capVal / liq;
      [nx, ny] = b.id === mid && activeRaw ? snapActiveBinInteger(nx * sc, ny * sc, activeRaw) : [nx * sc, ny * sc];
      [exX, exY, liq] = [exX + Math.max(0, b.x - nx), exY + Math.max(0, b.y - ny), nx * fastPrice(c, lut, b.id) + ny];
    }
    if (liq > EPS) kept.push({ id: b.id, x: nx, y: ny, liquidity: liq });
  }
  for (let side = 0; side < 2; side++) for (let k = 0, rem = side === 0 ? exY : exX; k < 3 && rem > EPS; k++) {
    const tg = kept.filter(kb => (side === 0 ? kb.id < mid : kb.id > mid)).map(kb => ({
      kb, h: Math.max(0, caps.get(kb.id) - kb.liquidity) / (side === 0 ? 1 : fastPrice(c, lut, kb.id))
    })).filter(t => t.h > EPS);
    const tot = sumBy(tg, t => t.h);
    if (tot <= EPS) break;
    let used = 0;
    for (const { kb, h } of tg) {
      const add = Math.min(h, rem * (h / tot));
      if (add <= EPS) continue;
      if (side === 0) [kb.y, kb.liquidity] = [kb.y + add, kb.liquidity + add];
      else [kb.x, kb.liquidity] = [kb.x + add, (kb.x + add) * fastPrice(c, lut, kb.id) + kb.y];
      used += add;
    }
    rem -= used;
  }
  return kept.filter(b => b.liquidity > EPS).sort((a, b) => a.id - b.id);
}
function planBins(c, p, bid, ask, spec, activeBinRatio = null, activeRaw = null,
    activeAllowed = true, lut = getPriceLut(c)) {
  const mid = binId(c, p), n = spec.width, pMid = fastPrice(c, lut, mid), active = spec.active ?? 0;
  const wb = weights(n, spec.shape, spec.alphaBid ?? 0.5, spec.skewBid ?? 0);
  const wa = weights(n, spec.shape, spec.alphaAsk ?? 0.5, spec.skewAsk ?? 0);
  let actX = activeAllowed && active > 0 ? ask * active : 0, actY = activeAllowed && active > 0 ? bid * active : 0;
  if (activeAllowed && active > 0 && Number.isFinite(activeBinRatio) && activeBinRatio >= 0 && activeBinRatio <= 1) {
    const tv = active * (ask * pMid + bid);
    if (activeBinRatio <= EPS) [actY, actX] = [0, Math.min(ask, tv / pMid)];
    else if (activeBinRatio >= 1 - EPS) [actX, actY] = [0, Math.min(bid, tv)];
    else {
      const mv = Math.min(tv, bid / activeBinRatio, (ask * pMid) / (1 - activeBinRatio));
      [actY, actX] = [mv * activeBinRatio, (mv * (1 - activeBinRatio)) / pMid];
    }
  }
  if (active > 0 && activeAllowed && activeRaw && (actX > 0 || actY > 0)) {
    [actX, actY] = snapActiveBinInteger(actX, actY, activeRaw);
  }
  const remBid = Math.max(0, bid - actY), remAsk = Math.max(0, ask - actX), out = [];
  if (remBid > EPS) {
    for (let i = n - 1; i >= 0; i--) {
      if (remBid * wb[i] > EPS) out.push({ id: mid - 1 - i, x: 0, y: remBid * wb[i], liquidity: remBid * wb[i] });
    }
  }
  if (actX * pMid + actY > EPS) out.push({ id: mid, x: actX, y: actY, liquidity: actX * pMid + actY });
  if (remAsk > EPS) {
    const ax = Array.from({ length: n }, (_, i) => wa[i] / fastPrice(c, lut, mid + 1 + i)), axs = sumBy(ax, v => v);
    if (axs > 0) {
      for (let i = 0; i < n; i++) {
        const x = ax[i] * (remAsk / axs), liq = x * fastPrice(c, lut, mid + 1 + i);
        if (liq > EPS) out.push({ id: mid + 1 + i, x, y: 0, liquidity: liq });
      }
    }
  }
  return out;
}
function deploy(s, c, p, spec, lut = getPriceLut(c)) {
  const mkt = s.market ?? {}, ratio = Number.isFinite(mkt.activeBinRatio) ? mkt.activeBinRatio : null;
  const activeRaw = mkt.activeBinRaw ?? null, activeAllowed = mkt.activeBinAllowed !== false;
  const cap = bidCap(s, c, p, planBins(c, p, 1, 0, spec, ratio, activeRaw, activeAllowed, lut), lut);
  const bid = Math.min(spec.bidFraction * cap, Math.max(0, s.wallet.y - c.minSolReserve));
  let bins = planBins(c, p, bid, s.wallet.x * spec.askFraction, spec, ratio, activeRaw, activeAllowed, lut);
  if (mkt.paperTargetMode === true && s.poolBins) {
    bins = capBinsToPoolLiquidity(bins, s.poolBins, c, binId(c, p), activeRaw, mkt.blockedBins, lut, s.bins);
  }
  let totY = 0, totX = 0;
  for (const b of bins) {
    [totY, totX] = [totY + b.y, totX + b.x];
    const old = s.bins.find(a => a.id === b.id);
    if (old) [old.x, old.y, old.liquidity] = [old.x + b.x, old.y + b.y, old.liquidity + b.liquidity];
    else s.bins.push(b);
  }
  [s.wallet.y, s.wallet.x, s.status] = [Math.max(0, s.wallet.y - totY), Math.max(0, s.wallet.x - totX),
    s.bins.length ? "OPEN" : "FLAT"];
  return { bid: totY, ask: totX };
}
function applyAction(s, c, action, t, opts = {}) {
  assert(isObj(s, "invalid state") && s.wallet && Array.isArray(s.bins), "invalid state");
  isObj(c, "invalid config");
  isObj(action, "invalid action");
  assert(typeof action.type === "string", "invalid action");
  finite(t, "action time");
  const k = action.type, p = fresh(s, c, t) ? s.market.ref.price : null;
  assert(!["DISPOSE", "REMOVE_AND_DISPOSE"].includes(k) || s.allowDispose === true, "DISPOSAL_NOT_ALLOWED");
  if (k === "HOLD" || k === "NO_LP") return { status: "NO_ACTION" };
  if (k === "FUND" || k === "WITHDRAW") {
    assert(p !== null, "reference required for external flows");
    const x = finite(action.x ?? 0, "flow x"), y = finite(action.y ?? 0, "flow y"), sign = k === "FUND" ? 1 : -1;
    if (sign < 0) assert(x <= Math.min(s.wallet.x, s.baseline.x) + EPS &&
      y <= Math.min(s.wallet.y, s.baseline.y) + EPS, "withdraw exceeds wallet or matched HODL inventory");
    [s.wallet.x, s.wallet.y] = [Math.max(0, s.wallet.x + sign * x), Math.max(0, s.wallet.y + sign * y)];
    [s.baseline.x, s.baseline.y] = [Math.max(0, s.baseline.x + sign * x), Math.max(0, s.baseline.y + sign * y)];
    return (s.externalFlows += sign * (x * p + y), { status: "CONFIRMED" });
  }
  const isRem = ["REDUCE", "REMOVE", "REMOVE_AND_HOLD", "REMOVE_AND_DISPOSE"].includes(k);
  const isDep = k === "OPEN" || k === "ADD" || k === "REPOSITION";
  assert(k === "CLAIM" || k === "DISPOSE" || isRem || isDep, "unsupported action " + k);
  assert(p !== null || ["CLAIM", "REMOVE", "REMOVE_AND_HOLD", "REDUCE"].includes(k), "reference required for " + k);
  const wanted = k === "DISPOSE" ? Math.min(finite(action.quantity ?? s.wallet.x, "dispose quantity"), s.wallet.x) : 0;
  const fraction = k === "REDUCE" ? finite(action.fraction ?? 0.5, "reduce fraction", 0, 1) : 1;
  if (k === "REPOSITION") {
    assert(s.bins.length > 0, "REPOSITION_REQUIRES_POSITION");
    assert(t - s.lastActionTime >= c.cooldownSeconds, "REPOSITION_COOLDOWN");
    assert(s.rebalances < c.maxRebalances && s.rebalanceTurnover + s.turnover < c.maxTurnoverSol, "REBALANCE_BUDGET");
  }
  if (k === "OPEN") assert(s.bins.length === 0, "OPEN requires flat position");
  const needPlan = isDep && !(k === "REPOSITION" && opts.partial);
  const spec = needPlan ? (isObj(action.spec, "invalid plan"), { ...action.spec }) : null;
  const acq = needPlan && action.acquireSol != null ? finite(action.acquireSol, "acquireSol") : 0;
  if (needPlan) {
    assert(Number.isInteger(spec.width) && spec.width > 0 && spec.width <= 50, "invalid plan");
    for (const key of ["bidFraction", "askFraction", "active", "alphaBid", "alphaAsk"]) {
      if (spec[key] != null || key.endsWith("Fraction")) finite(spec[key], key, 0, 1);
    }
    weights(spec.width, spec.shape, spec.alphaBid ?? 0.5, spec.skewBid ?? 0);
    weights(spec.width, spec.shape, spec.alphaAsk ?? 0.5, spec.skewAsk ?? 0);
    binId(c, p);
  }
  pay(s, c.operationCostSol);
  if (opts.fail) return { status: "FAILED", reason: "SYNTHETIC_FAILURE" };
  if (k === "CLAIM") return (claim(s), { status: "CONFIRMED" });
  if (k === "DISPOSE") {
    const sold = -spot(s, c, p, -wanted, s.market, t);
    return { status: sold + EPS < wanted ? "PARTIAL" : "CONFIRMED", sold, remainingInventory: s.wallet.x };
  }
  if (isRem) {
    release(s, fraction * (opts.partial ? 0.5 : 1));
    if (k.startsWith("REMOVE")) claim(s);
    const sold = k === "REMOVE_AND_DISPOSE" && !opts.partial ? -spot(s, c, p, -s.wallet.x, s.market, t) : 0;
    const partialDis = opts.partial ? "DISPOSE_NOT_ATTEMPTED" : "DISPOSE";
    return { status: opts.partial || (k === "REMOVE_AND_DISPOSE" && s.wallet.x > EPS) ? "PARTIAL" : "CONFIRMED",
      remainingInventory: s.wallet.x, sold,
      phases: k === "REMOVE_AND_DISPOSE" ? ["REMOVE", partialDis] : ["REMOVE"] };
  }
  if (k === "REPOSITION") {
    s.rebalanceTurnover += sumBy(s.bins, b => b.x * p + b.y);
    [release(s), claim(s), s.rebalances++];
    if (opts.partial) return { status: "PARTIAL", reason: "REMOVED_NOT_REDEPLOYED" };
  }
  if (acq > 0) spot(s, c, p, Math.min(acq, Math.max(0, s.wallet.y - c.minSolReserve)) /
    (p * (1 + c.slippageBps / 10000)), s.market, t);
  if (opts.partial) [spec.bidFraction, spec.askFraction] = [spec.bidFraction * 0.5, spec.askFraction * 0.5];
  const d = deploy(s, c, p, spec);
  if (k === "REPOSITION") s.rebalanceTurnover += d.bid + d.ask * p;
  return { status: opts.partial ? "PARTIAL" : "CONFIRMED", ...d };
}
export { pay, release, claim, spot, weights, planBins, deploy, applyAction, scaledFloatFloor };
