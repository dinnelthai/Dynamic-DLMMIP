// Strategy decision selection, candidate generation, pure-JS fallback, and native N-API hot path.
import {EPS, clip, sumBy, DEFAULTS, binId, getPriceLut} from './numeric.mjs';
import {balances, syncFast} from './accounting.mjs';
import {fresh, classify, marketAdmission, referenceUncertainty} from './market.mjs';
import {risk, buildExit} from './risk.mjs';
import {forecast} from './forecast.mjs';
import {evaluate, compareWithHold} from './evaluation.mjs';

const _planCache = new Array(128), CFG_KEYS = Object.keys(DEFAULTS);
const MODE_ID = { adaptive: 0, asymmetric: 1, spot: 2, curve: 3, bid_ask: 4, hybrid: 5 };
const ID_TO_REG = "HEALTHY_RANGE UPTREND DOWNTREND STRESS DEAD_RANGE DISTRIBUTION_RANGE UNKNOWN".split(" ");
const REG_TO_ID = Object.fromEntries(ID_TO_REG.map((r, i) => [r, i]));
const REASONS = ("MAX_FEASIBLE_UTILITY BASELINE_WINS_OR_MARGIN UNKNOWN_REFERENCE WARMUP_OR_INSUFFICIENT_FEATURES " +
  "DEAD_RANGE_HOLD_OR_WAIT MARKET_GATE BASELINE_UNAVAILABLE_NO_DEPLOYMENT RISK_BLOCKED DOWNTREND_BID_PROTECTION")
  .split(" ");
const VIOL_NAMES = "EXIT_CAPACITY SOL_RESERVE INVENTORY_QUANTITY INVENTORY_RATIO STRESS_LOSS".split(" ");
const SCORE_KEYS = ("utility expectedPnl expectedAlpha expectedFee expectedOperationCost " +
  "cvar alphaCvar terminalCvar").split(" ");
const ERR_MAP = {
  101: "REPOSITION_REQUIRES_POSITION", 102: "REPOSITION_COOLDOWN", 103: "REBALANCE_BUDGET",
  105: "insufficient SOL for cost", 106: "OPEN requires flat position", 201: "EMPTY_DEPLOYMENT",
  202: "FORECAST_VOLUME_EVIDENCE_UNAVAILABLE", 203: "FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE", 204: "MARKET_ADMISSION",
  205: "TOXIC_BID", 206: "TOXIC_ASK", 401: "SCENARIO_PATH_REFERENCE_UNAVAILABLE",
  402: "SCENARIO_END_REFERENCE_UNAVAILABLE", 403: "FROZEN_PATH_SHARE_LIMIT",
  404: "SCENARIO_EXECUTION_UNAVAILABLE", 701: "REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED"
};
const PAT_NAMES = "range up down whipsaw stress".split(" ");
const EMP_NAMES = "emp_q0 emp_q1 emp_q2 emp_q3 emp_q4".split(" ");
const FLAG_PAIRS = [[4, "EXIT_DEPTH_LOW"], [8, "FLOW_LOW"], [16, "FLOW_UNKNOWN"], [32, "SLOW_BLEED_STRESS"],
  [64, "TOXIC_BID"], [128, "TOXIC_ASK"], [256, "REGIME_WARMUP_PROVISIONAL"]];
const CFG_F64 = new Float64Array(39), ST_F64 = new Float64Array(58), OUT_I32 = new Int32Array(512);
let BINS_F64 = new Float64Array(128 * 4), HIST_F64 = new Float64Array(2048 * 2);
let POOL_F64 = new Float64Array(1024 * 3), OUT_F64 = new Float64Array(16384), EMP_I32 = new Int32Array(500), _nat;

function getNative() {
  if (_nat !== undefined) return _nat;
  _nat = null;
  if (typeof process === "undefined" || typeof process.dlopen !== "function" ||
      typeof process.getBuiltinModule !== "function" || process.env.DLMM_DISABLE_NATIVE === "1") return null;
  try {
    const fs = process.getBuiltinModule("node:fs"), path = process.getBuiltinModule("node:path");
    const dir = path.dirname(process.getBuiltinModule("node:url").fileURLToPath(import.meta.url));
    const p = path.resolve(dir, "../native/dlmm_core.node");
    if (!fs.existsSync(p)) return null;
    const mod = { exports: {} };
    process.dlopen(mod, p);
    if (typeof mod.exports?.decideBatch === "function" && mod.exports.abiVersion?.() === 1) _nat = mod.exports;
  } catch {
    _nat = null;
  }
  return _nat;
}
class NativeCand {
  constructor(action, k, f, i32, nSc, names) {
    this.action = action;
    this._k = k;
    this._f = f;
    this._i = i32;
    this._nSc = nSc;
    this._names = names;
    const io = 16 + k * 5, fo = 16 + k * 60;
    this.feasible = i32[io + 1] === 1;
    if (this.feasible) {
      this.utility = f[fo + 12];
      this.expectedPnl = f[fo + 13];
      this.expectedAlpha = f[fo + 14];
      this.expectedFee = f[fo + 15];
      this.expectedOperationCost = f[fo + 16];
      this.cvar = f[fo + 17];
      this.alphaCvar = f[fo + 18];
      this.terminalCvar = f[fo + 19];
    } else {
      const ec = i32[io + 2];
      this.reason = ec >= 300 && ec < 400
        ? VIOL_NAMES.filter((_, i) => ((ec - 300) >> i) & 1).join(",") : (ERR_MAP[ec] || "INVALID_CANDIDATE");
    }
  }
  get scenarios() {
    if (!this.feasible) return undefined;
    const f = this._f, out = Array.from({ length: this._nSc }, (_, j) => {
      const o = 16 + this._k * 60 + 20 + j * 8;
      return { name: this._names[j], weight: f[10 + j], incrementalAlpha: f[o], pnl: f[o + 1], loss: f[o + 2],
        alphaLoss: f[o + 3], terminalLoss: f[o + 4], ratio: f[o + 5], fee: f[o + 6], cost: f[o + 7] };
    });
    return Object.defineProperty(this, "scenarios", { value: out, enumerable: true }).scenarios;
  }
  get allocation() {
    if (!this.feasible) return undefined;
    const io = 16 + this._k * 5, ao = this._i[io + 4], f = this._f;
    const out = Array.from({ length: this._i[io + 3] }, (_, i) => (
      { id: f[ao + i * 4], x: f[ao + i * 4 + 1], y: f[ao + i * 4 + 2], liquidity: f[ao + i * 4 + 3] }));
    return Object.defineProperty(this, "allocation", { value: out, enumerable: true }).allocation;
  }
}
for (const p of ["scenarios", "allocation"]) Object.defineProperty(NativeCand.prototype, p,
  { enumerable: true, configurable: true, get: Object.getOwnPropertyDescriptor(NativeCand.prototype, p).get });

function decodeFlags(fm) {
  const fl = [];
  if (fm & 512) fl.push("TOKEN_RISK");
  else if (fm & 1) fl.push("TOKEN_SAFETY_UNKNOWN");
  if (fm & 2) fl.push("HOLDER_UNKNOWN");
  else if (fm & 1024) fl.push("HOLDER_CONCENTRATION");
  for (const [b, name] of FLAG_PAIRS) if (fm & b) fl.push(name);
  return fl;
}
function packPool(s, m, mid0, f) {
  if (f.poolRef === s.poolBins && f.blkRef === m.blockedBins && f.poolMid === mid0 && f.poolArr) return f.poolArr;
  const blocked = m.blockedBins instanceof Set ? m.blockedBins : (m.blockedBins ? new Set(m.blockedBins) : null);
  let nPool = 0, allInWin = true;
  for (const k in s.poolBins) {
    if ((nPool + 1) * 3 > POOL_F64.length) {
      const nxt = new Float64Array(POOL_F64.length * 2);
      nxt.set(POOL_F64);
      POOL_F64 = nxt;
    }
    const id = Number(k), o = nPool++ * 3;
    [POOL_F64[o], POOL_F64[o + 1], POOL_F64[o + 2]] = [id, s.poolBins[k], blocked?.has(id) ? 1 : 0];
    if (id < mid0 - 128 || id > mid0 + 128) allInWin = false;
  }
  if (!allInWin && nPool > 1) {
    const idx = Array.from({ length: nPool }, (_, i) => i).sort((a, b) => POOL_F64[a * 3] - POOL_F64[b * 3]);
    const sorted = new Float64Array(nPool * 3);
    for (let i = 0; i < nPool; i++) sorted.set(POOL_F64.subarray(idx[i] * 3, idx[i] * 3 + 3), i * 3);
    POOL_F64.set(sorted);
  }
  [f.poolRef, f.blkRef, f.poolMid] = [s.poolBins, m.blockedBins, mid0];
  return (f.poolArr = POOL_F64.slice(0, nPool * 3));
}
function decideNative(s, c, mode, nat) {
  const m = s.market, p = m.ref.price, mid0 = binId(c, p);
  if (Math.abs(mid0) > 1e9) return null;
  for (let i = 0; i < 39; i++) CFG_F64[i] = c[CFG_KEYS[i]];
  const f = syncFast(s), opt = v => (Number.isFinite(v) ? v : NaN), proxy = m.proxyMarkout ?? s.proxyMarkout ?? null;
  const hlen = s.history.length, tNowH = hlen ? s.history[hlen - 1]?.t : NaN;
  let bleedMax = NaN;
  if (Array.isArray(s._bleedBuckets) && hlen >= 4 && Number.isFinite(tNowH)) {
    for (const b of s._bleedBuckets) if (tNowH - b.min * 60 <= 1800 && !(bleedMax >= b.maxP)) bleedMax = b.maxP;
  }
  const ar = m.activeBinRaw, xr = ar ? BigInt(ar.xRaw) : 0n, yr = ar ? BigInt(ar.yRaw) : 0n;
  const ep = Array.isArray(m.empiricalBinPaths) && m.empiricalBinPaths.length === 5 &&
    m.empiricalBinPaths.every(r => Array.isArray(r) && r.length >= 1) ? m.empiricalBinPaths : null;
  ST_F64.set([
    s.wallet.x, s.wallet.y, s.pendingFees.x, s.pendingFees.y, s.feesEarned.x, s.feesEarned.y, s.cost, s.turnover,
    s.rebalanceTurnover, s.rebalances, s.lastActionTime, s.initialNav, s.externalFlows, s.baseline.x, s.baseline.y,
    s.lastTime, s.allowDispose === true ? 1 : 0, REG_TO_ID[s.lastRegime] ?? 6, MODE_ID[mode], m.t,
    m.ref.valid ? 1 : 0, p, m.ref.depth, m.ref.expiresAt,
    m.ref.confidence === "LOW" ? 0 : m.ref.confidence === "MEDIUM" ? 1 : 2,
    m.ref.referenceDivergent === true ? 1 : 0, 1, opt(m.exitDepth),
    m.tokenSafe === true ? 1 : m.tokenSafe === false ? 0 : -1, opt(m.holderShare), opt(m.holderOutflow),
    opt(m.buyImbalance), opt(m.flowSol), Number.isFinite(m.flowWindowSeconds) && m.flowWindowSeconds > 0
      ? m.flowWindowSeconds : NaN, opt(m.activeBinRatio), m.activeBinAllowed !== false ? 1 : 0, ar ? 1 : 0,
    Number(xr & 0xffffffffn), Number(xr >> 32n), Number(yr & 0xffffffffn), Number(yr >> 32n),
    ar ? Number(ar.decimalsX) : 0, ar ? Number(ar.decimalsY) : 0, f.bidCnt, f.bidNot, f.bidNet, f.askCnt, f.askNot,
    f.askNet, proxy?.bid?.count ?? 0, opt(proxy?.bid?.bps), proxy?.ask?.count ?? 0, opt(proxy?.ask?.bps), bleedMax,
    ep ? 1 : 0, m.pool === "DEMO_POOL" && m.syntheticFixture === true ? 1 : 0, 1, 0
  ]);
  for (let i = 0; i < s.bins.length; i++) {
    const b = s.bins[i], o = i * 4;
    BINS_F64[o] = b.id;
    BINS_F64[o + 1] = b.x;
    BINS_F64[o + 2] = b.y;
    BINS_F64[o + 3] = b.liquidity;
  }
  let hStart = Math.max(0, hlen - Math.max(c.regimeLookback, 64));
  if (Number.isFinite(tNowH)) while (hStart > 0 && tNowH - (s.history[hStart - 1]?.t ?? -Infinity) <= 1800) hStart--;
  const hCnt = hlen - hStart;
  if (hCnt * 2 > HIST_F64.length) HIST_F64 = new Float64Array(hCnt * 2);
  for (let i = 0; i < hCnt; i++) {
    HIST_F64[i * 2] = s.history[hStart + i]?.t ?? NaN;
    HIST_F64[i * 2 + 1] = s.history[hStart + i]?.ref?.price ?? NaN;
  }
  const poolArg = packPool(s, m, mid0, f);
  let empArg = null;
  if (ep) {
    if (5 * c.forecastSteps > EMP_I32.length) EMP_I32 = new Int32Array(5 * c.forecastSteps);
    for (let j = 0; j < 5; j++) for (let i = 0; i < c.forecastSteps; i++) {
      EMP_I32[j * c.forecastSteps + i] = Math.trunc(ep[j][Math.min(i, ep[j].length - 1)]);
    }
    empArg = EMP_I32.subarray(0, 5 * c.forecastSteps);
  }
  const runBatch = () => nat.decideBatch(CFG_F64, ST_F64, BINS_F64.subarray(0, s.bins.length * 4),
    HIST_F64.subarray(0, hCnt * 2), poolArg, OUT_F64, OUT_I32, empArg);
  let rc = runBatch();
  if (rc === -2) [OUT_F64, rc] = [new Float64Array(OUT_F64.length * 2), runBatch()];
  if (rc < 0) return null;
  const reg = ID_TO_REG[OUT_I32[0]] ?? "UNKNOWN", flags = decodeFlags(OUT_I32[1]), rCode = OUT_I32[3];
  const exitExposure = OUT_I32[6] === 1
    ? buildExit(OUT_F64[6], OUT_F64[7], OUT_F64[1], OUT_F64[9], p) : buildExit(0, 0, 0, NaN, 0);
  const rObj = { bid: OUT_F64[0], postX: OUT_F64[1], postY: OUT_F64[2], worstRatio: OUT_F64[3],
    stressLoss: OUT_F64[4], stressedValue: OUT_F64[5], exitExposure,
    violations: VIOL_NAMES.filter((_, i) => (OUT_I32[5] >> i) & 1) };
  if (rc === 0) {
    s.lastRegime = reg;
    const type = (rCode === 3 || rCode === 4) && s.bins.length ? "HOLD" : s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP";
    return { action: { type }, reason: REASONS[rCode], regime: reg, flags, risk: rObj, candidates: [] };
  }
  const kCnt = OUT_I32[4], nSc = OUT_I32[7], names = ep ? EMP_NAMES : PAT_NAMES;
  const plans = candidatePlans(s, c, mode, { regime: reg, flags }, true);
  let maxEnd = 16 + kCnt * 60;
  for (let k = 0; k < kCnt; k++) if (OUT_I32[16 + k * 5 + 1] === 1) {
    maxEnd = Math.max(maxEnd, OUT_I32[16 + k * 5 + 4] + OUT_I32[16 + k * 5 + 3] * 4);
  }
  const bufF = OUT_F64.slice(0, maxEnd), bufI = OUT_I32.slice(0, 16 + kCnt * 5);
  const effCfg = { ...c, minImprovementSol: OUT_F64[15], uncertaintySol: 0 }, cands = new Array(kCnt);
  for (let k = 0; k < kCnt; k++) cands[k] = new NativeCand(plans[k], k, bufF, bufI, nSc, names);
  for (let k = 0; k < kCnt; k++) {
    if (plans[k].type === "REPOSITION" && (cands[k].feasible || bufI[16 + k * 5 + 2] === 701)) {
      cands[k].holdComparison = compareWithHold(cands[k], cands[0], effCfg);
    }
  }
  s.lastRegime = reg;
  if (rCode === 6 || rCode === 7) return {
    action: { type: rCode === 6 ? "NO_LP" : (s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP") },
    reason: REASONS[rCode], regime: reg, flags, risk: rObj, candidates: cands
  };
  const sel = OUT_I32[2] >= 0 ? cands[OUT_I32[2]]
    : { action: { type: "REMOVE_AND_HOLD" }, feasible: false, reason: "REBALANCE_BUDGET" };
  return { action: sel.action, reason: REASONS[rCode], regime: reg, flags, risk: rObj, selected: sel,
    candidates: cands, forecastLabel: "SYNTHETIC_WEIGHTED_SCENARIOS_NOT_CALIBRATED" };
}
function buildPlans(mode, open, noBid, noAsk, isUp, disposeEligible, hasZeroX, acquireAmt) {
  const plans = [{ type: open ? "HOLD" : "NO_LP" }], dep = open ? "REPOSITION" : "OPEN";
  if (open) plans.push({ type: "REDUCE", fraction: 0.5 }, { type: "REMOVE_AND_HOLD" });
  if (disposeEligible) plans.push({ type: "REMOVE_AND_DISPOSE" });
  const shapes = mode === "adaptive" ? ["spot", "curve", "bid_ask", "hybrid", "asymmetric"] : [mode];
  const widths = mode === "adaptive" ? [2, 4, 8] : [4], sizes = mode === "adaptive" ? [0.5, 0.9] : [1];
  for (const shape of shapes) {
    const isAsym = shape === "asymmetric", realShape = isAsym ? "hybrid" : shape;
    const active = shape === "curve" ? 0.2 : shape === "spot" ? 0.1 : 0;
    const [alphaBid, alphaAsk, skewBid, skewAsk] = isAsym ? [0.75, 0.25, -1, 1] : [0.5, 0.5, 0, 0];
    for (const width of widths) for (const size of sizes) {
      const action = { type: dep, label: shape, spec: { shape: realShape, width, bidFraction: noBid ? 0 : size,
        askFraction: noAsk ? 0 : (isAsym && isUp ? 0.25 * size : 0.7 * size),
        active, alphaBid, alphaAsk, skewBid, skewAsk } };
      plans.push(action);
      if (hasZeroX) plans.push({ ...action, acquireSol: acquireAmt, label: shape + "+initial_inventory" });
    }
  }
  if (mode === "adaptive") for (const a of [0, 0.25, 0.5, 0.75, 1]) for (const b of [0, 0.25, 0.5, 0.75, 1]) {
    plans.push({ type: dep, label: "hybrid_grid", spec: { shape: "hybrid", width: 4,
      bidFraction: noBid ? 0 : 0.5, askFraction: noAsk ? 0 : 0.5, alphaBid: a, alphaAsk: b, active: 0 } });
  }
  return plans;
}
function candidatePlans(s, c, mode = "adaptive", preClassified = null, readOnly = false) {
  const g = preClassified ?? classify(s, c), open = s.bins.length > 0;
  const noBid = g.regime === "DOWNTREND" || g.flags.includes("TOXIC_BID"), noAsk = g.flags.includes("TOXIC_ASK");
  const bx = balances(s).x, dispose = !!(s.allowDispose && bx > EPS);
  const hasZeroX = !open && bx < EPS && s.wallet.y > c.minSolReserve, mid = MODE_ID[mode];
  if (readOnly && mid !== undefined && !dispose && !hasZeroX) {
    const k = (mid << 4) | (open ? 8 : 0) | (noBid ? 4 : 0) | (noAsk ? 2 : 0) | (g.regime === "UPTREND" ? 1 : 0);
    if (!_planCache[k]) {
      const p = buildPlans(mode, open, noBid, noAsk, g.regime === "UPTREND", false, false, 0);
      for (const item of p) [item.spec && Object.freeze(item.spec), Object.freeze(item)];
      _planCache[k] = Object.freeze(p);
    }
    return _planCache[k];
  }
  return buildPlans(mode, open, noBid, noAsk, g.regime === "UPTREND", dispose, hasZeroX,
    hasZeroX ? (s.wallet.y - c.minSolReserve) * 0.25 : 0);
}
const normSide = (sh, a = 0.5, sk = 0) => (sh === "hybrid" && Math.abs(sk) < EPS
  ? (Math.abs(a) < EPS ? "bid_ask:0" : Math.abs(a - 1) < EPS ? "spot:0" : `${sh}:${a}:${sk}`)
  : (sh === "spot" || sh === "bid_ask") ? `${sh}:${sk}` : `${sh}:${a}:${sk}`);
function canonicalActionKey(hasX, a) {
  const sp = a.spec;
  if (!sp) return null;
  const effAsk = sp.askFraction === 0 || !(hasX || (a.acquireSol ?? 0) > 0);
  return `${a.type}|${a.acquireSol ?? 0}|${sp.width}|${sp.bidFraction}|${effAsk ? 0 : sp.askFraction}|` +
    `${sp.active ?? 0}|${sp.bidFraction === 0 ? "0" : normSide(sp.shape, sp.alphaBid, sp.skewBid ?? 0)}|` +
    `${effAsk ? "0" : normSide(sp.shape, sp.alphaAsk, sp.skewAsk ?? 0)}`;
}
function selectByUtility(rows, base, c, { scoreKey = "utility", requireBaseline = true } = {}) {
  const baseline = base?.feasible === true && Number.isFinite(base[scoreKey]) ? base : null;
  if (requireBaseline && !baseline) return null;
  let best = null, bestScore = -Infinity;
  for (const r of rows) {
    if (r !== base && r?.feasible === true && Number.isFinite(r[scoreKey]) && r[scoreKey] > bestScore) {
      [best, bestScore] = [r, r[scoreKey]];
    }
  }
  return !baseline ? best
    : (best && bestScore - baseline[scoreKey] > c.minImprovementSol + c.uncertaintySol ? best : baseline);
}
function decide(s, c, mode = "adaptive") {
  if (!fresh(s, c)) return { action: { type: s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP" },
    reason: "UNKNOWN_REFERENCE", candidates: [], regime: "UNKNOWN", flags: ["REFERENCE_UNAVAILABLE"] };
  const nat = getNative(), m = s.market;
  if (nat && MODE_ID[mode] !== undefined && m?.paperTargetMode === true && typeof m.pool === "string" &&
      m.pool.length > 0 && (!s.pool || s.pool === m.pool) && s.bins.length <= 128 &&
      Math.max(10, m.ref.depth / 2) >= c.minDepthSol) {
    const out = decideNative(s, c, mode, nat);
    if (out) return out;
  }
  syncFast(s);
  const g = classify(s, c), p = m.ref.price, lut = getPriceLut(c), r = risk(s, c, p, lut);
  const prevReg = s.lastRegime ?? null, flatOrHold = () => (s.bins.length ? "HOLD" : "NO_LP");
  const ret = (type, reason, extra = {}) => (s.lastRegime = g.regime,
    { action: { type }, reason, regime: g.regime, flags: g.flags, risk: r, candidates: [], ...extra });
  if (g.regime === "UNKNOWN" && !r.violations.length && !g.flags.includes("HOLDER_CONCENTRATION")) {
    return ret(flatOrHold(), "WARMUP_OR_INSUFFICIENT_FEATURES");
  }
  if (g.regime === "DEAD_RANGE" && !r.violations.length && !g.flags.includes("HOLDER_CONCENTRATION")) {
    return ret(flatOrHold(), "DEAD_RANGE_HOLD_OR_WAIT");
  }
  if (!marketAdmission(g)) return ret(s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP", "MARKET_GATE");
  const isPaper = m?.paperTargetMode === true;
  const stepScale = isPaper && c.binStepBps <= 50 ? clip(c.binStepBps / 100, 0.12, 1) : 1;
  const healthyOpen = isPaper && !s.bins.length && g.regime === "HEALTHY_RANGE" &&
    !g.flags.includes("TOXIC_BID") && !g.flags.includes("TOXIC_ASK");
  const effHor = isPaper && c.binStepBps <= 50 && c.forecastHorizonSeconds === DEFAULTS.forecastHorizonSeconds
    ? Math.round(480 * Math.min(15, Math.pow(100 / Math.max(10, c.binStepBps), 1.65))) : c.forecastHorizonSeconds;
  const evalCfg = isPaper && c.binStepBps <= 50
    ? { ...c, forecastHorizonSeconds: effHor, lambda: healthyOpen ? c.lambda * stepScale : c.lambda } : c;
  const rawUnc = referenceUncertainty(s, c);
  const ohScale = healthyOpen ? Math.max(0.25, stepScale) : Math.max(0.60, stepScale);
  const effCd = isPaper && c.binStepBps <= 30 && c.cooldownSeconds === DEFAULTS.cooldownSeconds
    ? Math.max(c.cooldownSeconds, 300) : c.cooldownSeconds;
  const effectiveCfg = { ...evalCfg, minImprovementSol: c.minImprovementSol * ohScale,
    uncertaintySol: rawUnc * ohScale };
  const evalG = evalCfg === c ? g : classify(s, evalCfg), sc = forecast(s, evalCfg, evalG);
  const plans = candidatePlans(s, evalCfg, mode, evalG, true), holdBal = balances(s), hasX = holdBal.x > EPS;
  const rw = sc.map(v => (Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 1 / sc.length));
  const batchEnv = { lut, p, holdBalances: holdBal, base: holdBal.x * p + holdBal.y,
    weights: Float64Array.from(rw, w => w / sumBy(rw, v => v)) };
  const evalCache = new Map();
  const results = plans.map(a => {
    const ck = canonicalActionKey(hasX, a);
    if (ck && evalCache.has(ck)) return { ...evalCache.get(ck), action: a };
    const res = evaluate(s, evalCfg, a, sc, { preClassified: evalG, batchEnv });
    return ck ? (evalCache.set(ck, res), res) : res;
  });
  const base = results[0];
  let feasCount = 0, bestNonRepo = null, bestNonRepoU = -Infinity, remCand = null;
  for (const row of results) {
    if (row.action.type === "REPOSITION" && row.feasible) {
      row.holdComparison = compareWithHold(row, base, effectiveCfg);
      if (!row.holdComparison.eligible) {
        [row.feasible, row.reason] = [false, "REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED"];
      }
    }
    if (row.feasible) {
      feasCount++;
      if (row.action.type !== "REPOSITION" && row.utility > bestNonRepoU) {
        [bestNonRepo, bestNonRepoU] = [row, row.utility];
      }
      if (!remCand && row.action.type === "REMOVE_AND_HOLD") remCand = row;
    }
  }
  if (!s.bins.length && !base?.feasible) {
    return ret("NO_LP", "BASELINE_UNAVAILABLE_NO_DEPLOYMENT", { candidates: results });
  }
  if (!feasCount) return ret(s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP", "RISK_BLOCKED", { candidates: results });
  let best = selectByUtility(results, base, effectiveCfg, { requireBaseline: !s.bins.length });
  if (!best) return ret(s.bins.length ? "REMOVE_AND_HOLD" : "NO_LP", "RISK_BLOCKED", { candidates: results });
  if (best.action.type === "REPOSITION" && (m.t - s.lastActionTime < effCd ||
      s.rebalances >= c.maxRebalances || s.turnover + s.rebalanceTurnover >= c.maxTurnoverSol)) {
    best = base.feasible ? base
      : (bestNonRepo || { action: { type: "REMOVE_AND_HOLD" }, feasible: false, reason: "REBALANCE_BUDGET" });
  }
  if (isPaper && s.bins.length && best.action.type === "HOLD" &&
      ((g.regime === "DOWNTREND" && prevReg === "DOWNTREND") || g.flags.includes("TOXIC_BID"))) {
    const totLiqY = sumBy(s.bins, b => b.liquidity), bidExpY = sumBy(s.bins, b => b.y);
    if (totLiqY > EPS && bidExpY / totLiqY > 0.15 && remCand) {
      return ret(remCand.action.type, "DOWNTREND_BID_PROTECTION", { action: remCand.action, selected: remCand,
        candidates: results, forecastLabel: "SYNTHETIC_WEIGHTED_SCENARIOS_NOT_CALIBRATED" });
    }
  }
  return ret(best.action.type, best === base ? "BASELINE_WINS_OR_MARGIN" : "MAX_FEASIBLE_UTILITY",
    { action: best.action, selected: best, candidates: results,
      forecastLabel: "SYNTHETIC_WEIGHTED_SCENARIOS_NOT_CALIBRATED" });
}
export { candidatePlans, decide, selectByUtility };
