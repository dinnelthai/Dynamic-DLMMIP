// Streaming session lifecycle, risk-override cancellation, replay runner, and mode comparison.
import {clone, assert, sumBy, requestConfig} from './numeric.mjs';
import {accFill, balances, reportAt, newState, syncFast} from './accounting.mjs';
import {fresh, classify} from './market.mjs';
import {risk, liquidation} from './risk.mjs';
import {release, claim} from './liquidity.mjs';
import {event, executePending, submit} from './events.mjs';
import {forecast} from './forecast.mjs';
import {evaluate} from './evaluation.mjs';
import {decide} from './decision.mjs';

function createSession(request, overrides = {}, mode = "adaptive", options = {}) {
  const c = requestConfig(request, overrides), s = newState(request, c);
  assert(["adaptive", "spot", "curve", "bid_ask", "hybrid", "asymmetric", "hodl", "sol_hold", "manual"].includes(mode),
    "invalid mode");
  const staticMode = !["adaptive", "hodl", "sol_hold", "manual"].includes(mode);
  const streaming = options?.streaming === true;
  let lastDecision = -Infinity, staticAttempted = false;
  const maxHist = Math.max(c.regimeLookback + 16, Number(options?.maxHistory) || 600);
  const maxLog = Math.max(32, Number(options?.maxLog) || 64);
  function recordBleedBucket() {
    const m = s.market;
    if (!m?.ref?.valid || !Number.isFinite(m.t) || !(m.ref.price > 0)) return;
    const min = Math.floor(m.t / 60), p = m.ref.price;
    if (!s._bleedBuckets) Object.defineProperty(s, "_bleedBuckets",
      { value: [], enumerable: false, writable: true, configurable: true });
    const arr = s._bleedBuckets, last = arr[arr.length - 1];
    if (!last || last.min !== min) arr.push({ min, maxP: p });
    else if (p > last.maxP) last.maxP = p;
    while (arr.length && min - arr[0].min > 31) arr.shift();
  }
  function trimStreamingState() {
    if (!streaming) return;
    for (const [arr, lim] of [[s.history, maxHist], [s.curve, 240], [s.decisions, maxLog],
        [s.receipts, maxLog], [s.riskLog, maxLog], [s.quality, maxLog]]) {
      if (arr.length > lim) arr.splice(0, arr.length - lim);
    }
    const f = syncFast(s);
    if (s.seen.length > 512) [s.seen, f.seenSet] = [s.seen.slice(-256), new Set(s.seen.slice(-256))];
    const safeDrop = Math.min(f.markCursor, f.fillsTracked) - 64;
    if (safeDrop > 128) {
      if (s._evictedFills) {
        for (let i = 0; i < safeDrop; i++) accFill(s._evictedFills, s.fills[i], 1);
      }
      s.fills.splice(0, safeDrop);
      f.markCursor -= safeDrop;
      f.fillsTracked -= safeDrop;
    }
    if (s.marks.length > 256 && f.marksTracked === s.marks.length) {
      const drop = s.marks.length - 128, ev = s._evictedFills;
      if (ev) {
        for (let i = 0; i < drop; i++) {
          const m = s.marks[i], pfx = m.side === "bid" ? "bid" : "ask";
          ev[pfx + "Cnt"]++;
          ev[pfx + "Not"] += m.notional;
          ev[pfx + "Net"] += m.net;
        }
      }
      s.marks.splice(0, drop);
      f.marksTracked = s.marks.length;
    }
  }
  if (mode === "hodl" || mode === "sol_hold") [release(s), claim(s)];
  function push(e) {
    event(s, c, e);
    if (streaming) recordBleedBucket();
    const g = classify(s, c), rr = fresh(s, c) ? risk(s, c, s.market.ref.price) : null;
    const emergency = mode === "adaptive" && (!fresh(s, c) || g.regime === "STRESS" ||
      g.flags.includes("HOLDER_CONCENTRATION") || !!rr?.violations.length);
    if (emergency && s.pending && ["OPEN", "ADD", "REPOSITION"].includes(s.pending.action.type)) {
      const op = s.pending;
      s.pending = null;
      s.receipts.push({ id: op.id, t: e.t, action: op.action.type, status: "CANCELLED", reason: "RISK_OVERRIDE" });
    }
    executePending(s, c, e.t);
    if (emergency && s.bins.length && !s.pending) {
      s.decisions.push({ t: e.t, regime: g.regime, action: { type: "REMOVE_AND_HOLD" },
        reason: "HARD_RISK_OVERRIDE", selected: null, candidates: [] });
      lastDecision = e.t;
      submit(s, c, { type: "REMOVE_AND_HOLD" }, e.t);
      return trimStreamingState();
    }
    if (e.type !== "MARKET" || s.pending || ["manual", "hodl", "sol_hold"].includes(mode) ||
        e.t - lastDecision < c.cooldownSeconds) return trimStreamingState();
    let d;
    if (staticMode) {
      if (staticAttempted || !s.market.ref.valid || g.regime === "UNKNOWN") return trimStreamingState();
      staticAttempted = true;
      const shape = mode === "asymmetric" ? "hybrid" : mode;
      const act = { type: s.bins.length ? "REPOSITION" : "OPEN", label: mode, spec: { shape, width: 4,
        bidFraction: 0.5, askFraction: 0.7, active: shape === "curve" ? 0.2 : shape === "spot" ? 0.1 : 0,
        alphaBid: mode === "asymmetric" ? 0.75 : 0.5, alphaAsk: mode === "asymmetric" ? 0.25 : 0.5,
        skewBid: mode === "asymmetric" ? -1 : 0, skewAsk: mode === "asymmetric" ? 1 : 0 } };
      const v = evaluate(s, c, act, forecast(s, c), { preClassified: g });
      d = { action: v.feasible ? act : { type: "NO_LP" },
        reason: v.feasible ? "FIXED_BENCHMARK" : "FIXED_BENCHMARK_BLOCKED:" + v.reason,
        regime: g.regime, selected: v.feasible ? v : null, candidates: [v] };
    } else d = decide(s, c, mode);
    const savedSel = streaming && d.selected ? { action: d.selected.action, feasible: d.selected.feasible,
      utility: d.selected.utility ?? null, expectedFee: d.selected.expectedFee ?? null,
      cvar: d.selected.cvar ?? null } : (d.selected ?? null);
    s.decisions.push({ t: e.t, regime: d.regime, action: d.action, reason: d.reason, selected: savedSel,
      candidates: d.candidates.map(x => ({ label: x.action.label || x.action.type, action: x.action,
        utility: x.utility ?? null, feasible: x.feasible, reason: x.reason ?? null })) });
    lastDecision = e.t;
    if (d.action.type !== "HOLD" && d.action.type !== "NO_LP") submit(s, c, d.action, e.t);
    trimStreamingState();
  }
  function action(a, options = {}) {
    assert(a && typeof a === "object" && !Array.isArray(a) && typeof a.type === "string", "invalid action");
    assert(s.lastTime >= 0, "feed market event first");
    if (s.pending) {
      return s.receipts.push({ t: s.lastTime, status: "REJECTED", action: a.type, reason: "OPERATION_PENDING" });
    }
    submit(s, c, a, s.lastTime, options);
  }
  const analyze = () => (fresh(s, c) ? decide(s, c, "adaptive")
    : { action: { type: "NO_LP" }, reason: "REFERENCE_UNAVAILABLE", candidates: [], flags: ["REFERENCE_UNAVAILABLE"] });
  function snapshot(copy = true) {
    const m = s.market, valid = fresh(s, c), report = valid ? reportAt(s, m.ref.price) : null;
    if (report) assert(Math.abs(report.residual) < 1e-6 * Math.max(1, Math.abs(report.nav)), "accounting residual");
    const status = !valid ? "REFERENCE_UNAVAILABLE" : s.quality.some(q => q.reason === "FROZEN_PATH_SHARE_LIMIT")
      ? "INVALID_SHARE_ASSUMPTION" : s.pending ? "PENDING" : "SIMULATED";
    const curve = s.curve, bNow = balances(s), duration = curve.length ? curve.at(-1).t - curve[0].t : 0;
    const sumNav = sumBy(curve, ci => ci.nav);
    const capSec = sumBy(curve, (ci, i) => (i > 0 ? curve[i - 1].nav * (ci.t - curve[i - 1].t) : 0));
    if (!copy && !streaming) delete s._fast;
    const res = {
      source: "SYNTHETIC_OR_UNVERIFIED_NORMALIZED_EVENTS", calibrated: false, protocolExact: false, status, mode,
      entry: request.entry, report, liquidation: valid ? liquidation(s, c) : { status: "UNAVAILABLE", value: null },
      risk: valid ? risk(s, c, m.ref.price) : null, maxDrawdown: curve.reduce((a, ci) => Math.max(a, ci.drawdown), 0),
      avgObservedNav: curve.length ? sumNav / curve.length : null,
      timeWeightedNav: duration > 0 ? capSec / duration : null, capitalSeconds: capSec,
      netPerSolHour: report && capSec > 0 ? report.pnl * 3600 / capSec : null,
      maxInventoryX: curve.reduce((a, ci) => Math.max(a, ci.x), bNow.x),
      minObservedSol: curve.reduce((a, ci) => Math.min(a, ci.y), bNow.y),
      riskBreaches: s.riskLog.length, durationSeconds: duration, state: s, config: c
    };
    return copy ? clone(res) : res;
  }
  return { push, action, analyze, snapshot };
}
function run(request, events, overrides = {}, mode = "adaptive", manual = []) {
  assert(Array.isArray(events) && events.length, "events required");
  const session = createSession(request, overrides, mode), sorted = manual.slice().sort((a, b) => a.t - b.t);
  let mi = 0;
  for (const e of events) {
    session.push(e);
    while (mi < sorted.length && sorted[mi].t <= e.t) {
      const op = sorted[mi++];
      session.action(op.action, op.options || {});
    }
  }
  return session.snapshot(false);
}
function analyzeRequest(request, events, overrides = {}) {
  const s = createSession(request, overrides, "manual");
  for (const e of events) s.push(e);
  return { analysis: s.analyze(), snapshot: s.snapshot(false) };
}
function compare(request, events, overrides = {}) {
  const runs = ["hodl", "spot", "curve", "bid_ask", "hybrid", "asymmetric", "adaptive"]
    .map(m => run(request, events, overrides, m));
  return {
    source: runs[0].source,
    results: runs.map(r => ({ mode: r.mode, status: r.status, report: r.report, maxDrawdown: r.maxDrawdown,
      risk: r.risk, liquidation: r.liquidation })),
    runs, solHold: { mode: "sol_hold",
      note: "Frictionless initial NAV held in SOL, separate opportunity baseline; no conversion modeled",
      pnl: 0, nav: runs[0].state.initialNav }
  };
}
export { createSession, run, analyzeRequest, compare };
