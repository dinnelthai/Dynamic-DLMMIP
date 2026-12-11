// Reference price aggregation, freshness, market regime classification, and admission.
import {EPS, sumBy} from './numeric.mjs';
import {markoutSummary} from './accounting.mjs';
const REF_STEP = 60;

function aggregatePools(uniq, maxAge, targetPrice = null, obsBase = null) {
  let depth = 0, pMin = Infinity, pMax = -Infinity, minExp = obsBase == null ? Infinity : obsBase + maxAge;
  for (const u of uniq) {
    depth += u.depth;
    [pMin, pMax] = [Math.min(pMin, u.price), Math.max(pMax, u.price)];
    minExp = Math.min(minExp, (u.observedAt ?? u.availableAt) + maxAge);
  }
  const priceAvg = Number.isFinite(depth) && depth > 0 ? sumBy(uniq, u => u.price * (u.depth / depth)) : 0;
  return !Number.isFinite(priceAvg) || priceAvg <= 0 ? null : { depth, priceAvg,
    spread: (pMax - pMin) / priceAvg, minExp,
    targetDiv: targetPrice == null ? null : Math.abs(targetPrice - priceAvg) / priceAvg };
}
const validTargetRef = (e, minT, minD, r = e.targetReference) => !!(
  r && r.pool === e.pool && r.basis === "TARGET_BIN_SNAPSHOT" && Number.isFinite(r.price) && r.price > 0 &&
  Number.isFinite(r.depth) && r.depth >= minD && Number.isFinite(r.observedAt) &&
  Number.isFinite(r.availableAt) && r.observedAt <= r.availableAt && r.availableAt <= e.t && r.observedAt >= minT
);
function reference(e, c) {
  if (!Array.isArray(e.references)) return { valid: false, reason: "MISSING_REFERENCES" };
  const byPool = new Map(), minT = e.t - c.maxReferenceAge;
  for (const r of e.references) {
    const obs = r.observedAt ?? r.availableAt;
    if (r.pool !== e.pool && typeof r.pool === "string" && typeof r.price === "number" && r.price > 0 &&
        Number.isFinite(r.price) && typeof r.depth === "number" && Number.isFinite(r.depth) &&
        r.depth >= c.minDepthSol && Number.isFinite(r.availableAt) && r.availableAt <= e.t &&
        r.availableAt >= minT && Number.isFinite(obs) && obs <= r.availableAt && obs >= minT) {
      const prev = byPool.get(r.pool);
      if (!prev || r.availableAt >= prev.availableAt) byPool.set(r.pool, r);
    }
  }
  const uniq = byPool.size ? [...byPool.values()] : null;
  if (e.paperTargetMode === true) {
    if (!validTargetRef(e, minT, 0)) return { valid: false, reason: "REFERENCE_UNAVAILABLE" };
    const r = e.targetReference, agg = uniq ? aggregatePools(uniq, c.maxReferenceAge, r.price, r.observedAt) : null;
    if (agg && agg.spread <= c.maxReferenceDivergence && agg.targetDiv <= c.maxReferenceDivergence) {
      return { valid: true, price: r.price, referencePrice: agg.priceAvg, depth: r.depth, referenceDepth: agg.depth,
        pools: [e.pool, ...uniq.map(u => u.pool)], divergence: agg.targetDiv, referenceDivergent: false,
        basis: uniq.length > 1 ? "TARGET_CORROBORATED_MULTI" : "TARGET_CORROBORATED_SINGLE",
        confidence: uniq.length > 1 ? "HIGHER" : "MEDIUM", expiresAt: agg.minExp };
    }
    return { valid: true, price: r.price, depth: r.depth, pools: [e.pool], basis: "TARGET_POOL", confidence: "LOW",
      divergence: agg?.targetDiv ?? null, referenceDivergent: !!agg, expiresAt: r.observedAt + c.maxReferenceAge,
      ...(agg ? { referencePrice: agg.priceAvg } : {}) };
  }
  if (!uniq) {
    if (!validTargetRef(e, minT, c.minDepthSol)) return { valid: false, reason: "REFERENCE_UNAVAILABLE" };
    const r = e.targetReference;
    return { valid: true, price: r.price, depth: r.depth, pools: [e.pool], basis: "TARGET_POOL",
      confidence: "LOW", divergence: null, expiresAt: r.observedAt + c.maxReferenceAge };
  }
  const agg = aggregatePools(uniq, c.maxReferenceAge);
  if (!agg) return { valid: false, reason: "REFERENCE_NUMERIC_DOMAIN" };
  if (agg.spread > c.maxReferenceDivergence) return { valid: false, reason: "REFERENCE_DIVERGENCE" };
  return { valid: true, price: agg.priceAvg, depth: agg.depth, pools: uniq.map(r => r.pool),
    basis: uniq.length > 1 ? "MULTI_POOL" : "SINGLE_POOL", confidence: uniq.length > 1 ? "HIGHER" : "MEDIUM",
    divergence: uniq.length > 1 ? agg.spread : null, expiresAt: agg.minExp };
}
const fresh = (s, c, t = s.lastTime) => !!(s.market?.ref.valid &&
  t >= s.market.t && t <= s.market.ref.expiresAt && t - s.market.t <= c.maxReferenceAge);
function classify(s, c) {
  const m = s.market;
  if (!m || !fresh(s, c)) return { regime: "UNKNOWN", flags: ["REFERENCE_UNAVAILABLE"], features: {} };
  const flags = [], paper = m.paperTargetMode === true;
  const fTok = m.tokenSafe === false || (!paper && m.tokenSafe !== true);
  if (fTok) flags.push("TOKEN_RISK");
  else if (m.tokenSafe !== true) flags.push("TOKEN_SAFETY_UNKNOWN");
  const fHold = !Number.isFinite(m.holderShare);
  if (fHold) flags.push("HOLDER_UNKNOWN");
  else if (m.holderShare > c.maxHolderShare) flags.push("HOLDER_CONCENTRATION");
  const fExit = !Number.isFinite(m.exitDepth) || m.exitDepth < c.minDepthSol;
  if (fExit) flags.push("EXIT_DEPTH_LOW");
  const fFlowL = (Number.isFinite(m.flowSol) && m.flowSol < c.minFlowSol) || (!paper && !Number.isFinite(m.flowSol));
  if (fFlowL) flags.push("FLOW_LOW");
  const fFlowU = !Number.isFinite(m.holderOutflow) || !Number.isFinite(m.buyImbalance);
  if (fFlowU) flags.push("FLOW_UNKNOWN");
  const H = s.history, hlen = H.length, start = Math.max(0, hlen - c.regimeLookback), nObs = hlen - start;
  let span = 0, trend = 0, sqSum = 0, path = 0, stepSt = false, cumSt = false, bleedSt = false;
  for (let i = start + 1; i < hlen; i++) {
    const p0 = H[i - 1]?.ref?.price, p1 = H[i]?.ref?.price;
    if (!(p0 > 0 && p1 > 0 && Number.isFinite(p0) && Number.isFinite(p1))) continue;
    const r = Math.log(p1 / p0), t0 = H[i - 1]?.t, t1 = H[i]?.t;
    const dt = Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 ? t1 - t0 : REF_STEP;
    [span, trend, sqSum, path] = [span + dt, trend + r, sqSum + r * r, path + Math.abs(r)];
    if (!stepSt && r < -c.stressLogReturnThreshold * Math.sqrt(Math.max(1, dt) / REF_STEP)) stepSt = true;
  }
  const rawVolatility = Math.sqrt(sqSum);
  const timeScale = span > 0 ? Math.min(2.5, Math.max(0.25, Math.sqrt(Math.max(0, nObs - 1) * REF_STEP / span))) : 1;
  const volatility = rawVolatility * timeScale, efficiency = path > EPS ? Math.abs(trend) / path : 0;
  if (nObs >= 2 && Number.isFinite(H[hlen - 1]?.t)) {
    for (let i = hlen - 1, acc = 0, tEnd = H[hlen - 1].t; i > start; i--) {
      if (Number.isFinite(H[i - 1]?.t) && tEnd - H[i - 1].t > 180) break;
      const p0 = H[i - 1]?.ref?.price, p1 = H[i]?.ref?.price;
      if (p0 > 0 && p1 > 0 && Number.isFinite(p0) && Number.isFinite(p1) &&
          (acc += Math.log(p1 / p0)) < -1.5 * c.stressLogReturnThreshold) {
        cumSt = true;
        break;
      }
    }
  }
  if (paper && hlen >= 4) {
    const tNow = H[hlen - 1]?.t, pNow = H[hlen - 1]?.ref?.price;
    if (Number.isFinite(tNow) && Number.isFinite(pNow) && pNow > 0) {
      let peakP = pNow;
      for (let k = hlen - 2; k >= 0 && !(Number.isFinite(H[k]?.t) && tNow - H[k].t > 1800); k--) {
        if (Number.isFinite(H[k]?.ref?.price) && H[k].ref.price > peakP) peakP = H[k].ref.price;
      }
      if (Array.isArray(s._bleedBuckets)) {
        for (const b of s._bleedBuckets) if (tNow - b.min * 60 <= 1800 && b.maxP > peakP) peakP = b.maxP;
      }
      const th = Math.max(0.065, Math.min(0.14, Math.max(2.6 * c.trendLogReturnThreshold, 8 * (c.binStepBps / 10000))));
      if (peakP > pNow && Math.log(pNow / peakP) < -th) [bleedSt] = [true, flags.push("SLOW_BLEED_STRESS")];
    }
  }
  const mature = markoutSummary(s), proxy = m.proxyMarkout ?? s.proxyMarkout ?? null;
  const [bCnt, bBps] = mature.bid.count > 0 ? [mature.bid.count, mature.bid.bps]
    : [proxy?.bid?.count ?? 0, proxy?.bid?.bps ?? null];
  const [aCnt, aBps] = mature.ask.count > 0 ? [mature.ask.count, mature.ask.bps]
    : [proxy?.ask?.count ?? 0, proxy?.ask?.bps ?? null];
  if (bCnt >= c.toxicMarkoutMinSamples && Number.isFinite(bBps) && bBps < -c.toxicMarkoutBps) flags.push("TOXIC_BID");
  if (aCnt >= c.toxicMarkoutMinSamples && Number.isFinite(aBps) && aBps < -c.toxicMarkoutBps) flags.push("TOXIC_ASK");
  const prev = s.lastRegime ?? null, upTh = c.trendEfficiencyThreshold * (prev === "UPTREND" ? 0.8 : 1);
  const dnTh = c.trendEfficiencyThreshold * (prev === "DOWNTREND" ? 0.8 : 1);
  let regime = "HEALTHY_RANGE";
  if (fTok || fExit || stepSt || cumSt || bleedSt) regime = "STRESS";
  else if (!paper && (fHold || fFlowU || nObs < c.regimeMinObservations)) regime = "UNKNOWN";
  else if (m.holderOutflow > c.holderOutflowThreshold && m.buyImbalance < 0) regime = "DISTRIBUTION_RANGE";
  else if (fFlowL) regime = "DEAD_RANGE";
  else if (efficiency > upTh && trend > c.trendLogReturnThreshold) regime = "UPTREND";
  else if (efficiency > dnTh && trend < -c.trendLogReturnThreshold) regime = "DOWNTREND";
  if (paper && nObs < c.regimeMinObservations) flags.push("REGIME_WARMUP_PROVISIONAL");
  return { regime, flags, calibration: "UNCALIBRATED_RULES",
    features: { trend, volatility, rawVolatility, efficiency, buyImbalance: m.buyImbalance,
      holderOutflow: m.holderOutflow, markout: mature, spanSeconds: span } };
}
function referenceUncertainty(s, c) {
  const ref = s.market?.ref, m = s.market;
  const miss = m?.paperTargetMode === true && (!Number.isFinite(m.holderShare) || !Number.isFinite(m.holderOutflow) ||
    !Number.isFinite(m.flowSol) || m.tokenSafe == null || (s.history?.length ?? 0) < c.regimeMinObservations);
  return c.uncertaintySol * Math.min(2, (ref?.confidence === "LOW" ? 1.5 : ref?.confidence === "MEDIUM" ? 1.25 : 1) +
    (miss ? 0.35 : 0) + (ref?.referenceDivergent === true ? 0.5 : 0));
}
const marketAdmission = g => ["HEALTHY_RANGE", "UPTREND", "DOWNTREND"].includes(g.regime) &&
  !g.flags.includes("HOLDER_CONCENTRATION");
export { reference, fresh, classify, marketAdmission, referenceUncertainty };
