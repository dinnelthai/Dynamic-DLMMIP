// Core numeric helpers, validated config, Q64/price LUTs, and exact CVaR.
const EPS = 1e-9, POW_SPAN = 4096, fullLuts = new Map(), logStepCache = new Map();
const clip = (x, l, h) => (x < l ? l : x > h ? h : x), sum = a => a.reduce((s, v) => s + v, 0);
const sumBy = (a, f) => a.reduce((s, v, i) => s + f(v, i), 0), clone = o => structuredClone(o);
const defHidden = (o, k, v) => Object.defineProperty(o, k,
  { value: v, enumerable: false, writable: true, configurable: true });
const DEFAULTS = Object.freeze({
  binStepBps: 100, anchorPrice: 1e-4, maxInventoryRatio: 0.65, maxInventoryTokens: 2e5, minSolReserve: 1,
  maxLossSol: 6, stressDrop: 0.6, maxBinShare: 0.1, lambda: 0.5, kappaSol: 0.2, targetRatio: 0.45, beta: 0.95,
  minImprovementSol: 0.005, uncertaintySol: 0.005, operationCostSol: 0.002, cooldownSeconds: 120,
  executionDelaySeconds: 10, maxRebalances: 8, maxTurnoverSol: 30, maxReferenceAge: 120, maxReferenceDivergence: 0.05,
  minDepthSol: 2, maxHolderShare: 0.55, minFlowSol: 1, markoutSeconds: 30, regimeLookback: 12,
  regimeMinObservations: 3, trendEfficiencyThreshold: 0.65, trendLogReturnThreshold: 0.025,
  stressLogReturnThreshold: 0.2, holderOutflowThreshold: 0.1, toxicMarkoutBps: 100, toxicMarkoutMinSamples: 3,
  forecastSteps: 8, forecastHorizonSeconds: 480, feeBps: 30, protocolShare: 0.05, slippageBps: 50, referencePrice: 1e-4
});
function assert(b, m) {
  if (!b) throw Error(m);
}
const isObj = (v, m = "invalid object") => (assert(v && typeof v === "object" && !Array.isArray(v), m), v);
const finite = (v, n, min = 0, max = Infinity) => (
  assert(typeof v === "number" && Number.isFinite(v) && v >= min && v <= max, `${n} invalid`), v);
const UNIT = new Set(("maxInventoryRatio stressDrop maxBinShare targetRatio beta maxReferenceDivergence " +
  "maxHolderShare protocolShare trendEfficiencyThreshold holderOutflowThreshold").split(" "));
function config(overrides = {}) {
  for (const k of Object.keys(isObj(overrides, "invalid config overrides"))) {
    assert(k in DEFAULTS, `Unknown parameter ${k}`);
  }
  const c = { ...DEFAULTS, ...overrides };
  for (const [k, v] of Object.entries(c)) finite(v, k, 0, UNIT.has(k) ? 1 : Infinity);
  assert(Number.isInteger(c.regimeLookback) && c.regimeLookback >= 3 && c.regimeLookback <= 1000 &&
    Number.isInteger(c.regimeMinObservations) && c.regimeMinObservations >= 3 &&
    c.regimeMinObservations <= c.regimeLookback && Number.isInteger(c.toxicMarkoutMinSamples) &&
    c.toxicMarkoutMinSamples >= 1 && c.beta < 1 && c.maxBinShare > 0 && c.binStepBps > 0 && c.anchorPrice > 0 &&
    c.referencePrice > 0 && c.feeBps < 10000 && c.slippageBps < 10000 && Number.isInteger(c.forecastSteps) &&
    c.forecastSteps >= 2 && c.forecastSteps <= 100 && c.forecastHorizonSeconds > 0 &&
    Number.isInteger(c.maxRebalances), "invalid config domain");
  return c;
}
const cacheSet = (m, k, v) => (m.size >= 64 && m.delete(m.keys().next().value), m.set(k, v).get(k));
function getPriceLut(c) {
  const key = `${c.anchorPrice}:${c.binStepBps}`, hit = fullLuts.get(key);
  if (hit) return hit;
  const lut = new Float64Array(POW_SPAN * 2 + 1), base = 1 + c.binStepBps / 10000;
  for (let i = -POW_SPAN; i <= POW_SPAN; i++) lut[i + POW_SPAN] = c.anchorPrice * Math.pow(base, i);
  return cacheSet(fullLuts, key, lut);
}
const fastPrice = (c, lut, id) => (id >= -POW_SPAN && id <= POW_SPAN && lut[id + POW_SPAN] > 0
  ? lut[id + POW_SPAN] : price(c, id));
const getLogStep = bps => logStepCache.get(bps) ?? cacheSet(logStepCache, bps, Math.log(1 + bps / 10000));
const price = (c, id) => (assert(Number.isInteger(id), "bin id must be integer"),
  finite(c.anchorPrice * Math.pow(1 + c.binStepBps / 10000, id), "bin price", Number.MIN_VALUE));
function binId(c, p) {
  const id = Math.round(Math.log(finite(p, "price", Number.MIN_VALUE) / c.anchorPrice) / getLogStep(c.binStepBps));
  return (assert(Number.isSafeInteger(id), "bin id overflow"), id);
}
function cvarN(losses, n, beta, weights = null) {
  assert(n > 0 && beta < 1 && (weights === null || weights.length >= n), "invalid cvar input");
  finite(beta, "beta", 0, 1);
  const tail = 1 - beta;
  let wSum = 0, minW = Infinity, maxL = -Infinity;
  for (let i = 0; i < n; i++) {
    const l = losses[i], wi = weights ? weights[i] : 1 / n;
    assert(Number.isFinite(l) && l >= 0 && Number.isFinite(wi) && wi >= 0, "invalid loss sample");
    [wSum, maxL, minW] = [wSum + wi, wi > 0 && l > maxL ? l : maxL, wi < minW ? wi : minW];
  }
  assert(wSum > EPS, "invalid cvar weights");
  if (minW / wSum >= tail - EPS && maxL >= 0) return maxL;
  const ord = Array.from({ length: n }, (_, i) => i).sort((a, b) => losses[b] - losses[a]);
  let rem = tail, acc = 0;
  for (let i = 0; i < n && rem > EPS; i++) {
    const idx = ord[i], take = Math.min(rem, (weights ? weights[idx] : 1 / n) / wSum);
    [acc, rem] = [acc + losses[idx] * take, rem - take];
  }
  return acc / tail;
}
const cvar = (losses, beta, weights = null) => (assert(Array.isArray(losses) &&
  (weights === null || weights.length === losses.length), "invalid cvar weights"),
  cvarN(losses, losses.length, beta, weights));
const GOALS = { defensive: { lambda: 1, kappaSol: 0.3, targetRatio: 0.25 }, balanced: {},
  growth: { lambda: 0.25, kappaSol: 0.4, targetRatio: 0.65 } };
function requestConfig(request, overrides = {}) {
  const g = isObj(request, "invalid request").goal ?? "balanced";
  assert(Object.hasOwn(GOALS, g), "invalid goal");
  const h = request.horizonSeconds != null
    ? { forecastHorizonSeconds: finite(request.horizonSeconds, "horizon", 1) } : {};
  return config({ ...GOALS[g], ...h, ...overrides });
}
const TUNE = new Set("lambda kappaSol targetRatio minImprovementSol uncertaintySol cooldownSeconds".split(" "));
function strategyTuning(overrides = {}) {
  assert(Object.keys(isObj(overrides, "invalid tuning")).every(k => TUNE.has(k)), "invalid strategy tuning keys");
  for (const [k, v] of Object.entries(overrides)) {
    finite(v, k, k === "cooldownSeconds" ? 15 : 0, k === "targetRatio" ? 1 : k === "cooldownSeconds" ? 86400 : 100);
    if (k === "cooldownSeconds") assert(Number.isInteger(v), "integer cooldown required");
  }
  return { ...overrides };
}
export {
  EPS, POW_SPAN, clone, sum, sumBy, clip, DEFAULTS, assert, isObj, finite, defHidden, config,
  price, binId, cvar, cvarN, requestConfig, getPriceLut, fastPrice, getLogStep, strategyTuning
};
