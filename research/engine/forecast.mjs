// Synthetic and empirical 5-path scenario forecasting without shared mutable globals.
import {clip, assert, finite, defHidden, binId, getPriceLut, fastPrice} from './numeric.mjs';
import {classify, reference} from './market.mjs';

const EMP_W = [0.15, 0.225, 0.25, 0.225, 0.15], PAT_W = [0.30, 0.20, 0.20, 0.20, 0.10];
const PAT_NAMES = "range up down whipsaw stress".split(" "), EMPTY_ARR = Object.freeze([]);
function patOff(j, i, emp, amp, hSt, hN, rN, sEnd, steps, drift) {
  if (emp) return Math.trunc(emp[j][Math.min(i - 1, emp[j].length - 1)]);
  const b = j === 0 ? Math.round(amp * Math.sin(i * Math.PI / 2)) : j === 1 ? Math.round(i * hSt / hN)
    : j === 2 ? -Math.round(i * hSt / hN)
    : j === 3 ? (i <= hN ? Math.round(i * hSt / hN) : Math.round((steps - i) * hSt / rN))
    : -Math.round(i * sEnd / steps);
  return b + (j === 0 || j === 3 ? drift * Math.round(i * hSt / steps) : 0);
}
function forecast(s, c, preClassified = null) {
  const m = s.market, mid = binId(c, m.ref.price), isPaper = m.paperTargetMode === true, lut = getPriceLut(c);
  const fw = Number.isFinite(m.flowWindowSeconds) && m.flowWindowSeconds > 0 ? m.flowWindowSeconds : null;
  const stepSec = c.forecastHorizonSeconds / c.forecastSteps, rScale = isPaper ? (c.binStepBps <= 30 ? 0.80 : 0.62) : 1;
  const hScale = isPaper && fw
    ? Math.pow(2 * fw / Math.max(2 * fw, c.forecastHorizonSeconds), c.binStepBps <= 30 ? 0.08 : 0.30) * rScale : 1;
  const stepVol = fw && Number.isFinite(m.flowSol)
    ? finite(m.flowSol, "forecast observed flow") * stepSec / fw * hScale : 0;
  assert(Number.isFinite(stepVol), "FORECAST_VOLUME_NONFINITE");
  const g = preClassified ?? classify(s, c), steps = c.forecastSteps;
  const amp = clip(Math.round((g.features.volatility || 0.02) / Math.log(1 + c.binStepBps / 10000)), 2, 8);
  const drift = g.regime === "UPTREND" ? 1 : g.regime === "DOWNTREND" ? -1 : 0;
  const hSt = Math.max(1, Math.round(amp / 2)), hN = Math.max(1, steps / 2), rN = Math.max(1, steps - hN);
  const sEnd = Math.max(2, Math.round(amp * 1.5)), pb = s.poolBins;
  const emp = isPaper && Array.isArray(m.empiricalBinPaths) && m.empiricalBinPaths.length === 5 &&
    m.empiricalBinPaths.every(r => Array.isArray(r) && r.length >= 1) ? m.empiricalBinPaths : null;
  const refDepth = Math.max(10, m.ref.depth / 2), feeScale = c.feeBps / 10000 * (1 - c.protocolShare);
  const demoFb = m.pool === "DEMO_POOL" && m.syntheticFixture === true ? 80 : null;
  return Array.from({ length: 5 }, (_, j) => {
    const events = [], missingIds = new Set();
    let modeledVolumeSol = 0, missingLiquiditySteps = 0, crossedBins = 0, missingCrossedBins = 0, prevOff = 0;
    for (let i = 1; i <= steps; i++) {
      const currOff = patOff(j, i, emp, amp, hSt, hN, rN, sEnd, steps, drift);
      const prev = mid + prevOff, id = mid + currOff, px = fastPrice(c, lut, id);
      const t = s.lastTime + c.forecastHorizonSeconds * i / steps;
      prevOff = currOff;
      const mEv = {
        type: "MARKET", id: `f${j}m${i}`, t, pool: m.pool, exitDepth: m.exitDepth,
        references: [{ pool: "scenario-a", price: px, depth: refDepth, availableAt: t },
          { pool: "scenario-b", price: px, depth: refDepth, availableAt: t }],
        tokenSafe: m.tokenSafe, holderShare: m.holderShare, holderOutflow: m.holderOutflow,
        buyImbalance: m.buyImbalance, flowSol: m.flowSol, flowWindowSeconds: m.flowWindowSeconds,
        paperTargetMode: isPaper, targetReference: { pool: m.pool, price: px, depth: m.exitDepth,
          basis: "TARGET_BIN_SNAPSHOT", observedAt: t, availableAt: t }
      };
      events.push(defHidden(mEv, "_preRef", { cfg: c, ref: reference(mEv, c) }));
      const ext = pb[id] ?? demoFb, crossed = [];
      for (let k = Math.min(prev, id) + 1; k < Math.max(prev, id); k++) {
        crossedBins++;
        const l = pb[k] ?? demoFb;
        if (!Number.isFinite(l) || l <= 0) [missingCrossedBins++, missingIds.add(k)];
        else crossed.push([k, l]);
      }
      if (stepVol <= 0) continue;
      if (!Number.isFinite(ext) || ext <= 0) {
        [missingLiquiditySteps++, missingIds.add(id)];
        continue;
      }
      const baseBuy = currOff < (i === 1 ? 0 : prev - mid);
      const emit = (bid, bext, vol, isBuy, churn, idx) => {
        const bPx = fastPrice(c, lut, bid), qty = vol / bPx, fee = qty * feeScale;
        events.push({ type: "SWAP", id: `f${j}s${i}_${idx}`, t, bin: bid, side: isBuy ? "LP_BUY" : "LP_SELL",
          baseQty: qty, externalLiquiditySol: bext, mmFeeX: isBuy ? fee : 0, mmFeeY: isBuy ? 0 : fee * bPx,
          ...(churn ? { intraStepChurn: true } : {}) });
      };
      if (isPaper && !crossed.length) {
        const lExt = pb[id - 1] ?? demoFb, rExt = pb[id + 1] ?? demoFb;
        const lOk = Number.isFinite(lExt) && lExt > 0, rOk = Number.isFinite(rExt) && rExt > 0;
        const wTot = 0.50 + (lOk ? 0.25 : 0) + (rOk ? 0.25 : 0);
        const legs = [[id, ext, 0.50, baseBuy], ...(lOk ? [[id - 1, lExt, 0.25, id - 1 < mid ? true : baseBuy]] : []),
          ...(rOk ? [[id + 1, rExt, 0.25, id + 1 > mid ? false : baseBuy]] : [])];
        legs.forEach(([b, bx, w, ib], idx) => emit(b, bx, stepVol * (w / wTot), ib,
          stepVol * (w / wTot) > 0.5 * bx || stepSec >= 180, idx));
      } else {
        const volEach = stepVol / (crossed.length + 1), churnAll = isPaper && stepSec >= 180;
        [...crossed, [id, ext]].forEach(([b, bx], idx) => emit(b, bx, volEach, baseBuy,
          isPaper && (churnAll || volEach > 0.5 * bx), idx));
      }
      modeledVolumeSol += stepVol;
    }
    return {
      name: emp ? "emp_q" + j : PAT_NAMES[j], weight: emp ? EMP_W[j] : PAT_W[j], events,
      volumeDiagnostic: { flowWindowSeconds: fw, projectedVolumeSol: stepVol * steps, modeledVolumeSol,
        missingLiquiditySteps, crossedBins, missingCrossedBins,
        missingBinIds: missingIds.size ? [...missingIds].sort((a, b) => a - b) : EMPTY_ARR,
        fillBasis: "CROSSED_BIN_UNIFORM_PROXY", liquidityBasis: "FROZEN_TARGET_BIN_VALUE_PROXY", calibrated: false }
    };
  });
}
export { forecast };
