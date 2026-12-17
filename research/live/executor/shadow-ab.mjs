#!/usr/bin/env node
/**
 * Shadow A/B paper runner for the pure-SOL positive-EV DLMM policy.
 *
 * - READ-ONLY: never loads a keypair, never builds or sends a transaction.
 * - Every arm sees the SAME on-chain market snapshots (one batched fetch per tick) and runs its own
 *   policy engine instance + paper book, so arm differences are attributable to policy parameters only.
 * - Paper fees accrue from on-chain bin fee_amount_{x,y}_per_token_stored growth x virtual share
 *   (diluted by the virtual share itself), mirroring cockpit/simulator-core settle logic.
 * - Cooldowns / global breakdown pause / sizing mirror live-daemon defaults.
 */
import {mkdir, readFile, writeFile, appendFile, rename} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {IntegerKernel as K} from '../../integer.mjs';
import {quoteLpDeposit, quoteSpotSwap, rawToHuman} from '../cockpit/simulator-core.mjs';
import {createDirectOnChainFetcher} from '../cockpit/onchain-fetcher.mjs';
import {createPositiveEvPolicyEngine, DECISION_SIGNALS, WSOL_MINT, computeDynamicPositionSizeSol} from './positive-ev-policy.mjs';
import {createDefaultMeteoraCandidateFetcher} from './live-daemon.mjs';
import {loadRuntimeConfig} from './live-config.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_IDL_PATH = join(REPO_ROOT, 'data', 'raw', 'dlmm-idl.json');

export const SHADOW_ARMS = Object.freeze([
  {name: 'CONTROL_PRE_DD90EB3', policyConfig: {minFeeToBinStepRatio: 0, minHarvestFeeBps: 0, minBidBins: 4}},
  {name: 'TREATMENT_DD90EB3', policyConfig: {}}
]);

const EXP_ARM_A_POLICY = Object.freeze({
  minSampleIntervalMs: 30_000,
  minPriceSamples: 12,
  maxKappa1h: 1.35,
  lamBreak1h: 0.14,
  feeCaptureCalibration: 0.40,
  boundaryLossWidthMult: 0.95,
  minWidthPct: 0.03,
  minWidthSigmaMult: 2.2,
  minEvMarginVeteranDaily: 0.02
});

const EXP_ARM_B_POLICY = Object.freeze({
  ...EXP_ARM_A_POLICY,
  minHarvestFeeBps: 25,
  minBounceBins: 2,
  softBottomExitTokenShare: 0.75,
  softBottomExitMarkoutBps: -20,
  softBottomExitNetTrend: -0.015,
  softBottomExitEfficiency: 0.30
});

export const SHADOW_EXP_ARMS = Object.freeze([
  {name: 'CALIBRATED_GATE', policyConfig: EXP_ARM_A_POLICY},
  {name: 'ASYMMETRIC_EXIT', policyConfig: EXP_ARM_B_POLICY},
  {
    name: 'WATERFILL_SHAPE',
    policyConfig: Object.freeze({
      ...EXP_ARM_B_POLICY,
      binWeightMode: 'WATERFILL',
      waterfillConfig: Object.freeze({bottomBufferFrac: 0.22, bottomWeight: 0})
    })
  },
  {
    name: 'FAST_EXIT_2S_PROXY',
    policyConfig: EXP_ARM_B_POLICY,
    costs: Object.freeze({extraSwapSlipBps: 5})
  },
  {
    name: 'HIGH_UTIL_POSITIVE_EV',
    policyConfig: Object.freeze({
      ...EXP_ARM_B_POLICY,
      upwardDriftMinBinsRatio: 0.35,
      maxUpwardDriftBins: 7,
      maxUpwardDriftPct: 0.008
    }),
    risk: Object.freeze({
      capitalSol: 5,
      maxPositions: 6,
      minSolPerPosition: 0.5,
      maxSolPerPosition: 2.0,
      maxTotalDeploySol: 4.5,
      maxBinCrowdingPct: 22,
      baseEvDailyPct: 1.5,
      maxEvDailyPct: 5.5,
      dynamicSizing: true,
      poolStopLossCooldownMinLossSol: 0.003,
      keepWarmDuringCooldown: true
    })
  }
]);

export const DEFAULT_PAPER_COSTS = Object.freeze({
  openGasSol: 0.00002,
  closeGasSol: 0.00002,
  swapGasSol: 0.00002,
  extraSwapSlipBps: 15
});

const DEFAULT_ARM_RISK = Object.freeze({
  capitalSol: 5,
  maxPositions: 4,
  maxSolPerPosition: 1,
  minDeploySol: 0.05,
  reserveSol: 0.08 + 0.05740608,
  poolStopLossCooldownMs: 6 * 3600 * 1000,
  poolConsecutiveStopLossCooldownMs: 18 * 3600 * 1000,
  poolStopLossCooldownMinLossSol: 0.0005,
  globalBreakdownWindowMs: 90 * 60 * 1000,
  globalBreakdownDistinctPools: 2,
  globalBreakdownPauseMs: 3 * 3600 * 1000
});

const IN_RANGE_MAX_GAP_MS = 120_000;

/** Settle a paper position against a fresh market snapshot (composition + fee growth with self-dilution). */
export function settlePaperPosition(pos, market, nowMs) {
  let curX = 0;
  let curY = 0;
  for (const b of pos.bins) {
    const mb = market.binMap?.get(b.binId);
    const priceQ64 = BigInt(b.priceQ64Raw || mb?.priceQ64Raw || K.Q);
    const liqQ64 = BigInt(b.virtualLiquidityQ64 || '0');
    const extSupply = mb ? BigInt(mb.liquiditySupplyRaw || '0') : 0n;
    const extValQ64 = mb ? BigInt(mb.amountYRaw || '0') * K.Q + BigInt(mb.amountXRaw || '0') * priceQ64 : 0n;
    let share = BigInt(b.shareRaw || '0');
    if (share === 0n && liqQ64 > 0n && extSupply > 0n && extValQ64 > 0n) {
      share = (extSupply * liqQ64) / extValQ64;
      b.shareRaw = share.toString();
    }
    if (liqQ64 > 0n && priceQ64 > 0n) {
      if (b.binId < market.activeId) {
        // bins below the active bin are the bid side: pure Token Y (SOL)
        b.currentX = 0;
        b.currentY = rawToHuman(liqQ64 / K.Q, market.decimalsY);
      } else if (b.binId > market.activeId) {
        // bins above the active bin are the ask side: pure Token X
        b.currentY = 0;
        b.currentX = rawToHuman(liqQ64 / priceQ64, market.decimalsX);
      } else {
        const yValQ64 = extValQ64 > 0n ? (liqQ64 * (BigInt(mb.amountYRaw || '0') * K.Q)) / extValQ64 : liqQ64 / 2n;
        b.currentY = rawToHuman(yValQ64 / K.Q, market.decimalsY);
        b.currentX = rawToHuman((liqQ64 - yValQ64) / priceQ64, market.decimalsX);
      }
    }
    if (mb && extSupply === 0n) {
      b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
      b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
      b.lastExtSupplyRaw = '0';
    } else if (share > 0n && mb && extSupply > 0n) {
      const prevExt = BigInt(b.lastExtSupplyRaw || '0');
      if (prevExt === 0n) {
        b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
        b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
      } else {
        const effExt = prevExt < extSupply ? prevExt : extSupply;
        const total = effExt + share;
        const binVal = (b.currentY || 0) + (b.currentX || 0) * market.activePrice;
        const maxTickFee = Math.max(0.05 * Math.max(0.01, binVal), 0.005);
        const dGx = BigInt(mb.feeXPerTokenRaw || '0') - BigInt(b.checkpointFeeXRaw || '0');
        const dGy = BigInt(mb.feeYPerTokenRaw || '0') - BigInt(b.checkpointFeeYRaw || '0');
        if (dGx > 0n) {
          const fx = rawToHuman((effExt * dGx * share) / (total << 128n), market.decimalsX);
          const fxSol = Math.min(fx * market.activePrice, maxTickFee);
          if (fx > 0 && market.activePrice > 0) pos.feeX += fxSol / market.activePrice;
          b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
        }
        if (dGy > 0n) {
          const fy = rawToHuman((effExt * dGy * share) / (total << 128n), market.decimalsY);
          pos.feeY += Math.min(fy, maxTickFee);
          b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
        }
      }
      b.lastExtSupplyRaw = extSupply.toString();
    }
    curX += b.currentX || 0;
    curY += b.currentY || 0;
  }
  pos.amountX = curX;
  pos.amountY = curY;
  const inRange = market.activeId >= pos.lowerBinId && market.activeId <= pos.upperBinId;
  if (inRange) pos.touchedRange = true;
  if (Number.isFinite(pos.lastTrackTs)) {
    const dt = Math.max(0, Math.min(IN_RANGE_MAX_GAP_MS, nowMs - pos.lastTrackTs));
    pos.trackedMs += dt;
    if (pos.lastInRange) pos.inRangeMs += dt;
  }
  pos.lastTrackTs = nowMs;
  pos.lastInRange = inRange;
  return pos;
}

/** Value Token X liquidation proceeds in SOL: pool-route quote when feasible, else fee + slip haircut. */
export function liquidateXToSol(market, amountX, costs = DEFAULT_PAPER_COSTS) {
  if (!(amountX > 0) || !(market.activePrice > 0)) return {solOut: 0, swapCostSol: 0};
  const fair = amountX * market.activePrice;
  const feeBps = Number(market.feeParams?.totalFeeBps) || Number(market.binStep) || 0;
  let solOut = fair * (1 - (feeBps + costs.extraSwapSlipBps) / 10000);
  try {
    const q = quoteSpotSwap(market, {side: 'SELL', amountIn: amountX, slippageBps: 500});
    if (q?.feasible && q.amountOut > 0 && !q.partialFill) solOut = Math.min(solOut, q.amountOut);
  } catch {
    // keep haircut estimate
  }
  return {solOut, swapCostSol: Math.max(0, fair - solOut)};
}

export function createShadowArm({
  name,
  policyConfig = {},
  policyEngine = null,
  risk = {},
  costs = DEFAULT_PAPER_COSTS,
  state = null,
  onLedger = async () => {}
}) {
  const r = {...DEFAULT_ARM_RISK, ...risk};
  const c = {...DEFAULT_PAPER_COSTS, ...(costs || {})};
  const policy = policyEngine ?? createPositiveEvPolicyEngine({
    minSampleIntervalMs: 8000,
    maxSampleGapMs: 120_000,
    requireFreshSnapshot: true,
    maxSnapshotAgeMs: 15_000,
    ...policyConfig
  });
  const st = state ?? {
    name,
    cashSol: r.capitalSol,
    positions: {},
    poolStopLossState: {},
    recentBreakdownByPool: {},
    globalBreakdownPauseUntil: 0,
    seq: 0,
    stats: {opens: 0, exits: 0, realizedPnlSol: 0}
  };

  function positionsList() {
    return Object.values(st.positions);
  }

  function navSol(marketsByPool = new Map()) {
    let nav = st.cashSol;
    for (const p of positionsList()) {
      const px = marketsByPool.get(p.pool)?.activePrice ?? p.lastPrice ?? 0;
      nav += p.amountY + p.feeY + (p.amountX + p.feeX) * px;
    }
    return nav;
  }

  async function closePosition(p, market, decision, nowMs) {
    const xTotal = p.amountX + p.feeX;
    const liq = liquidateXToSol(market, xTotal, c);
    const gas = c.closeGasSol + (xTotal > 0 ? c.swapGasSol : 0);
    const proceeds = p.amountY + p.feeY + liq.solOut;
    const pnl = proceeds - p.allocatedSol - p.openGasSol - gas;
    st.cashSol += proceeds - gas;
    delete st.positions[p.pool];
    st.stats.exits++;
    st.stats.realizedPnlSol += pnl;

    const isBreakdown = decision.signal === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN;
    if (isBreakdown && pnl <= -r.poolStopLossCooldownMinLossSol) {
      const prev = st.poolStopLossState[p.pool] ?? {consecutiveLosses: 0, cooldownUntil: 0};
      const consecutiveLosses = prev.consecutiveLosses + 1;
      const cd = consecutiveLosses >= 2 ? r.poolConsecutiveStopLossCooldownMs : r.poolStopLossCooldownMs;
      st.poolStopLossState[p.pool] = {consecutiveLosses, cooldownUntil: nowMs + cd};
      st.recentBreakdownByPool[p.pool] = nowMs;
      for (const [bp, ts] of Object.entries(st.recentBreakdownByPool)) {
        if (nowMs - ts > r.globalBreakdownWindowMs) delete st.recentBreakdownByPool[bp];
      }
      if (Object.keys(st.recentBreakdownByPool).length >= r.globalBreakdownDistinctPools) {
        st.globalBreakdownPauseUntil = Math.max(st.globalBreakdownPauseUntil, nowMs + r.globalBreakdownPauseMs);
      }
    } else if (pnl > 0) {
      delete st.poolStopLossState[p.pool];
    }

    const row = {
      schemaVersion: 1,
      arm: name,
      ts: new Date(nowMs).toISOString(),
      event: decision.signal,
      trigger: decision.trigger ?? null,
      pool: p.pool,
      pair: p.pair,
      paperPositionId: p.id,
      lowerBinId: p.lowerBinId,
      upperBinId: p.upperBinId,
      widthBins: p.upperBinId - p.lowerBinId + 1,
      binStep: p.binStep,
      activeIdAtOpen: p.activeIdAtOpen,
      activeIdAtExit: market.activeId,
      modelExpectedDailyEvPct: p.modelExpectedDailyEvPct,
      allocatedSol: p.allocatedSol,
      proceedsSol: Number(proceeds.toFixed(9)),
      realizedPnlSol: Number(pnl.toFixed(9)),
      realizedPnlPct: Number(((pnl / p.allocatedSol) * 100).toFixed(4)),
      feeXSol: Number((p.feeX * market.activePrice).toFixed(9)),
      feeYSol: Number(p.feeY.toFixed(9)),
      swapCostSol: Number(liq.swapCostSol.toFixed(9)),
      gasSol: Number((p.openGasSol + gas).toFixed(9)),
      holdDurationMs: nowMs - p.openedAt,
      inRangeSec: Math.round(p.inRangeMs / 1000),
      inRangeTrackedSec: Math.round(p.trackedMs / 1000)
    };
    await onLedger(row);
    return row;
  }

  function openPosition(market, cand, decision, allocSol, nowMs) {
    const plan = decision.plan;
    const q = quoteLpDeposit(market, {
      lowerBinId: plan.lowerBinId,
      upperBinId: plan.upperBinId,
      shape: 'spot',
      solAmount: allocSol,
      tokenAmount: 0,
      autoBalance: false,
      binWeights: plan.customBinWeights ?? null
    });
    if (!q?.feasible) return null;
    const p = {
      id: `${name}-${++st.seq}`,
      pool: market.pool,
      mintX: market.mintX,
      pair: `${cand?.symbolX || plan.symbolX || market.pool.slice(0, 6)}/SOL`,
      binStep: market.binStep,
      lowerBinId: Number.isInteger(plan.lowerBinId) ? Math.min(plan.lowerBinId, q.lowerBinId) : q.lowerBinId,
      upperBinId: Number.isInteger(plan.upperBinId) ? Math.max(plan.upperBinId, q.upperBinId) : q.upperBinId,
      activeIdAtOpen: market.activeId,
      allocatedSol: q.deployedY,
      modelExpectedDailyEvPct: decision.ev?.netEvDailyPct ?? null,
      openedAt: nowMs,
      openGasSol: c.openGasSol,
      amountX: 0,
      amountY: q.deployedY,
      feeX: 0,
      feeY: 0,
      touchedRange: false,
      inRangeMs: 0,
      trackedMs: 0,
      lastTrackTs: nowMs,
      lastInRange: false,
      lastPrice: market.activePrice,
      bins: q.bins.map(b => ({
        binId: b.binId,
        priceQ64Raw: b.priceQ64Raw,
        virtualLiquidityQ64: b.virtualLiquidityQ64,
        shareRaw: b.shareRaw,
        checkpointFeeXRaw: b.checkpointFeeXRaw,
        checkpointFeeYRaw: b.checkpointFeeYRaw,
        lastExtSupplyRaw: b.lastExtSupplyRaw,
        currentX: b.xHuman,
        currentY: b.yHuman
      }))
    };
    st.cashSol -= q.deployedY + c.openGasSol;
    st.positions[market.pool] = p;
    st.stats.opens++;
    return p;
  }

  /** Feed one market snapshot (and its candidate metadata, if any) at time nowMs. */
  async function onMarket(market, cand, nowMs) {
    if (!market?.pool) return null;
    const p = st.positions[market.pool];
    if (p) {
      settlePaperPosition(p, market, nowMs);
      p.lastPrice = market.activePrice;
      const decision = policy.evaluatePool({
        cand: null,
        market,
        position: {
          address: p.id,
          pool: p.pool,
          lowerBinId: p.lowerBinId,
          upperBinId: p.upperBinId,
          amountX: p.amountX,
          amountY: p.amountY,
          feeX: p.feeX,
          feeY: p.feeY,
          allocatedSol: p.allocatedSol,
          touchedRange: p.touchedRange
        }
      });
      if (decision.signal === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN || decision.signal === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL) {
        return {action: 'EXIT', row: await closePosition(p, market, decision, nowMs)};
      }
      return {action: 'HOLD', signal: decision.signal};
    }
    if (!cand) {
      policy.observeMarket?.(market);
      return {action: 'OBSERVE'};
    }
    const blocked = (() => {
      if (st.globalBreakdownPauseUntil > nowMs) return 'GLOBAL_BREAKDOWN_PAUSE';
      if ((st.poolStopLossState[market.pool]?.cooldownUntil ?? 0) > nowMs) return 'POOL_STOP_LOSS_COOLDOWN';
      if (positionsList().length >= r.maxPositions) return 'MAX_POSITIONS';
      if (positionsList().some(x => x.mintX && x.mintX === market.mintX)) return 'MINT_DEDUP';
      return null;
    })();
    const deployed = positionsList().reduce((s, x) => s + x.allocatedSol, 0);
    const maxTotalDeploy = Number.isFinite(Number(r.maxTotalDeploySol))
      ? Math.min(r.capitalSol, Number(r.maxTotalDeploySol))
      : r.capitalSol;
    const rawDeployRemaining = maxTotalDeploy - deployed;
    const availSol = Math.min(st.cashSol - r.reserveSol, rawDeployRemaining);

    if (!r.dynamicSizing) {
      const allocSol = Math.min(r.maxSolPerPosition, availSol);
      if (blocked || !(allocSol >= r.minDeploySol)) {
        policy.observeMarket?.(market);
        return {action: 'BLOCKED', reason: blocked ?? 'INSUFFICIENT_PAPER_CASH'};
      }
      const decision = policy.evaluatePool({cand, market, allocSol});
      if (decision.signal !== DECISION_SIGNALS.OPEN_PURE_SOL_BID || !decision.plan) {
        return {action: 'NO_LP', rejectCode: decision.rejectCode ?? null};
      }
      const opened = openPosition(market, cand, decision, allocSol, nowMs);
      return opened ? {action: 'OPEN', position: opened} : {action: 'OPEN_INFEASIBLE'};
    }

    const minSol = Math.max(r.minDeploySol, Number(r.minSolPerPosition) || 0.5);
    const maxSol = Math.max(minSol, Number(r.maxSolPerPosition) || 2.0);
    const cashAvail = st.cashSol - r.reserveSol;
    const dynAvailSol = Math.min(
      cashAvail,
      rawDeployRemaining >= minSol - 1e-5 && rawDeployRemaining < minSol ? minSol : rawDeployRemaining
    );
    if (blocked || !(dynAvailSol >= minSol)) {
      policy.observeMarket?.(market);
      return {action: 'BLOCKED', reason: blocked ?? 'INSUFFICIENT_PAPER_CASH'};
    }
    const probeSol = Math.min(dynAvailSol, maxSol, minSol);
    let decision = policy.evaluatePool({cand, market, allocSol: probeSol});
    if (decision.signal !== DECISION_SIGNALS.OPEN_PURE_SOL_BID || !decision.plan) {
      return {action: 'NO_LP', rejectCode: decision.rejectCode ?? null};
    }
    const planBinCount = decision.plan.binCount ?? Math.max(1, decision.plan.upperBinId - decision.plan.lowerBinId + 1);
    const crowdingPct = Number.isFinite(Number(r.maxBinCrowdingPct)) ? Number(r.maxBinCrowdingPct) : 18;
    const baseEvDailyPct = Number.isFinite(Number(r.baseEvDailyPct)) ? Number(r.baseEvDailyPct) : 2.0;
    const maxEvDailyPct = Number.isFinite(Number(r.maxEvDailyPct)) ? Number(r.maxEvDailyPct) : 12.0;
    const sizing = computeDynamicPositionSizeSol({
      ev: decision.ev ?? {netEvDailyPct: 0},
      market,
      binCount: planBinCount,
      availSol: dynAvailSol,
      minSolPerPosition: minSol,
      maxSolPerPosition: maxSol,
      maxBinCrowdingPct: crowdingPct,
      baseEvDailyPct,
      maxEvDailyPct
    });
    let finalSol = Number(sizing?.approvedSol) || 0;
    if (!(finalSol >= minSol)) {
      return {action: 'NO_LP', rejectCode: sizing?.cappedByCrowding ? 'BIN_CROWDING_SHARE_EXCEEDED' : 'INSUFFICIENT_ALLOC_SOL'};
    }
    if (Math.abs(finalSol - probeSol) > 1e-6) {
      const decision2 = policy.evaluatePool({cand, market, allocSol: finalSol});
      if (decision2.signal === DECISION_SIGNALS.OPEN_PURE_SOL_BID && decision2.plan) {
        decision = decision2;
      } else {
        const minSizing = computeDynamicPositionSizeSol({
          ev: decision.ev ?? {netEvDailyPct: 0},
          market,
          binCount: planBinCount,
          availSol: probeSol,
          minSolPerPosition: minSol,
          maxSolPerPosition: probeSol,
          maxBinCrowdingPct: crowdingPct,
          baseEvDailyPct,
          maxEvDailyPct
        });
        if (!(minSizing?.approvedSol >= minSol)) {
          return {action: 'NO_LP', rejectCode: decision2.rejectCode ?? 'NEGATIVE_EV_NO_LP'};
        }
        finalSol = probeSol;
      }
    }
    const opened = openPosition(market, cand, decision, finalSol, nowMs);
    return opened ? {action: 'OPEN', position: opened} : {action: 'OPEN_INFEASIBLE'};
  }

  return {
    name,
    policy,
    risk: r,
    costs: c,
    state: st,
    onMarket,
    navSol,
    positionsList,
    serialize: () => JSON.parse(JSON.stringify(st))
  };
}

async function atomicWriteJson(path, obj) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(obj), {mode: 0o600});
  await rename(tmp, path);
}

export function createShadowAbRunner({
  dataDir,
  rpcUrl,
  idlPath = DEFAULT_IDL_PATH,
  arms = SHADOW_ARMS,
  heartbeatMs = 15_000,
  maxProbePools = 7,
  fetchMaxCandidates = 8,
  excludeCooldownBeforeSlice = false,
  candidateRefreshMs = 60_000,
  navHistoryEveryMs = 15 * 60 * 1000,
  fetcher = fetch,
  marketFetcher = null,
  candidateFetcher = null,
  nowFn = () => Date.now(),
  onLog = () => {}
}) {
  const dir = resolve(dataDir);
  const direct = marketFetcher ?? createDirectOnChainFetcher({idlPath, rpcUrl, fetcher, concurrency: 1, spacingMs: 250});
  const fetchCap = Math.max(1, Math.trunc(Number(fetchMaxCandidates) || 8));
  let armObjs = [];
  let candCache = {at: 0, list: []};
  const knownCandByPool = new Map();
  let lastNavAt = 0;
  let timer = null;
  let running = false;
  let tickCount = 0;
  const startedAt = nowFn();

  function isPoolBlockedForArm(arm, pool, mintX, nowMs) {
    if (arm.state.positions?.[pool]) return true;
    if ((arm.state.poolStopLossState?.[pool]?.cooldownUntil ?? 0) > nowMs) return true;
    if (mintX && arm.positionsList().some(x => x.mintX && x.mintX === mintX)) return true;
    return false;
  }

  function isExcludedAcrossAllArms({pool, mintX}, nowMs = nowFn()) {
    if (!armObjs.length) return false;
    return armObjs.every(a => isPoolBlockedForArm(a, pool, mintX, nowMs));
  }

  const fetchCands = candidateFetcher ?? createDefaultMeteoraCandidateFetcher({
    fetcher,
    maxCandidates: fetchCap,
    // superset universe: each arm re-screens with its own policy config in evaluateEntryDecision
    screenConfig: {minFeeToBinStepRatio: 0},
    ...(excludeCooldownBeforeSlice ? {isExcluded: c => isExcludedAcrossAllArms(c)} : {}),
    onError: err => onLog('WARN', `candidate scan error: ${err?.message || err}`)
  });

  async function init() {
    await mkdir(dir, {recursive: true, mode: 0o700});
    armObjs = [];
    for (const a of arms) {
      const armDir = join(dir, a.name);
      await mkdir(armDir, {recursive: true, mode: 0o700});
      let saved = null;
      try {
        saved = JSON.parse(await readFile(join(armDir, 'state.json'), 'utf8'));
      } catch {
        saved = null;
      }
      armObjs.push(createShadowArm({
        name: a.name,
        policyConfig: a.policyConfig,
        policyEngine: a.policyEngine ?? null,
        risk: a.risk ?? {},
        costs: a.costs ? {...DEFAULT_PAPER_COSTS, ...a.costs} : DEFAULT_PAPER_COSTS,
        state: saved,
        onLedger: async row => {
          await appendFile(join(armDir, 'ledger.jsonl'), `${JSON.stringify(row)}\n`, {mode: 0o600});
          onLog('INFO', `[${a.name}] EXIT ${row.pair} ${row.event}/${row.trigger} pnl=${row.realizedPnlSol.toFixed(6)}SOL (${row.realizedPnlPct}%) hold=${Math.round(row.holdDurationMs / 60000)}m`);
        }
      }));
    }
    try {
      const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
      if (!meta?.startedAt) throw new Error('no meta');
    } catch {
      await atomicWriteJson(join(dir, 'meta.json'), {
        schemaVersion: 1,
        startedAt: new Date(startedAt).toISOString(),
        arms: arms.map(a => ({
          name: a.name,
          policyConfig: a.policyConfig,
          ...(a.costs ? {costs: a.costs} : {}),
          risk: {capitalSol: a.risk?.capitalSol ?? DEFAULT_ARM_RISK.capitalSol, ...(a.risk || {})}
        })),
        heartbeatMs,
        maxProbePools
      });
    }
    return armObjs;
  }

  async function tick() {
    const tickStartMs = nowFn();
    tickCount++;
    if (tickStartMs - candCache.at >= candidateRefreshMs || candCache.list.length === 0) {
      const list = await fetchCands({maxCandidates: fetchCap});
      if (Array.isArray(list) && list.length) {
        candCache = {at: tickStartMs, list};
        for (const c of list) {
          if (c?.pool) {
            knownCandByPool.set(c.pool, c);
            if (knownCandByPool.size > 200) knownCandByPool.delete(knownCandByPool.keys().next().value);
          }
        }
      }
    }
    const candByPool = new Map(candCache.list.map(c => [c.pool, c]));
    const pools = new Set();
    const rangesByPool = new Map();
    for (const a of armObjs) {
      for (const p of a.positionsList()) {
        pools.add(p.pool);
        if (!rangesByPool.has(p.pool)) rangesByPool.set(p.pool, []);
        rangesByPool.get(p.pool).push({lowerBinId: p.lowerBinId, upperBinId: p.upperBinId});
      }
      if (a.risk?.keepWarmDuringCooldown) {
        for (const [pool, cd] of Object.entries(a.state.poolStopLossState || {})) {
          if ((cd?.cooldownUntil ?? 0) > tickStartMs) pools.add(pool);
        }
      }
    }
    const candListForProbe = excludeCooldownBeforeSlice
      ? candCache.list.filter(c => !isExcludedAcrossAllArms(c, tickStartMs))
      : candCache.list;
    for (const c of candListForProbe.slice(0, maxProbePools)) pools.add(c.pool);
    for (const pool of pools) {
      const c = candByPool.get(pool) ?? knownCandByPool.get(pool);
      if (c && typeof direct.primePoolHint === 'function') direct.primePoolHint(pool, c);
    }
    const markets = await direct.fetchBatchLiveSnapshots([...pools].map(pool => ({
      pool,
      positionRanges: rangesByPool.get(pool) ?? [],
      maxAgeMs: Math.max(1000, heartbeatMs - 2000)
    })));
    // Capture nowMs AFTER network I/O so timestamps align with market.receivedAt rather than pre-RPC wall time.
    const nowMs = nowFn();
    const results = [];
    for (const [pool, market] of markets.entries()) {
      if (!market || !(market.activePrice > 0) || market.mintY !== WSOL_MINT) continue;
      const cand = candByPool.get(pool) ?? knownCandByPool.get(pool) ?? null;
      for (const a of armObjs) {
        try {
          results.push({arm: a.name, pool, ...(await a.onMarket(market, cand, nowMs))});
        } catch (err) {
          onLog('WARN', `[${a.name}] onMarket ${pool} error: ${err?.message || err}`);
        }
      }
    }
    for (const r of results) {
      if (r.action === 'OPEN') {
        onLog('INFO', `[${r.arm}] OPEN ${r.position.pair} bins=[${r.position.lowerBinId}..${r.position.upperBinId}] size=${r.position.allocatedSol.toFixed(4)} ev=${r.position.modelExpectedDailyEvPct?.toFixed?.(2)}%/d`);
      }
    }
    if (tickCount === 1 || tickCount % 40 === 0) {
      const byArm = {};
      for (const r of results) {
        const k = r.action === 'NO_LP' ? r.rejectCode : (r.action === 'BLOCKED' ? r.reason : r.action);
        byArm[r.arm] = byArm[r.arm] || {};
        byArm[r.arm][k] = (byArm[r.arm][k] || 0) + 1;
      }
      onLog('INFO', `tick ${tickCount}: probed=${pools.size} fetched=${markets.size} ${Object.entries(byArm).map(([a, h]) => `${a}{${Object.entries(h).map(([k, v]) => `${k}:${v}`).join(',')}}`).join(' ')}`);
    }
    for (const a of armObjs) {
      const armDir = join(dir, a.name);
      await atomicWriteJson(join(armDir, 'state.json'), a.serialize());
      const status = {
        arm: a.name,
        updatedAt: new Date(nowMs).toISOString(),
        tick: tickCount,
        cashSol: a.state.cashSol,
        navSol: a.navSol(markets),
        openPositions: a.positionsList().map(p => ({pair: p.pair, pool: p.pool, lowerBinId: p.lowerBinId, upperBinId: p.upperBinId, amountX: p.amountX, amountY: p.amountY, feeXSol: p.feeX * (p.lastPrice || 0), feeYSol: p.feeY, openedAt: new Date(p.openedAt).toISOString()})),
        stats: a.state.stats,
        globalBreakdownPauseUntil: a.state.globalBreakdownPauseUntil || null
      };
      await atomicWriteJson(join(armDir, 'status.json'), status);
      if (nowMs - lastNavAt >= navHistoryEveryMs) {
        await appendFile(join(armDir, 'nav-history.jsonl'), `${JSON.stringify({ts: status.updatedAt, navSol: status.navSol, cashSol: status.cashSol, open: status.openPositions.length})}\n`, {mode: 0o600});
      }
    }
    if (nowMs - lastNavAt >= navHistoryEveryMs) lastNavAt = nowMs;
    return {tick: tickCount, pools: [...pools], marketsFetched: markets.size, results};
  }

  async function loop() {
    if (!running) return;
    try {
      await tick();
    } catch (err) {
      onLog('WARN', `tick error: ${err?.message || err}`);
    }
    if (running) timer = setTimeout(loop, heartbeatMs);
  }

  return {
    init,
    tick,
    get arms() { return armObjs; },
    async start() {
      await init();
      running = true;
      await loop();
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
    }
  };
}

async function main() {
  const {values} = parseArgs({
    options: {
      'data-dir': {type: 'string'},
      'live-data-dir': {type: 'string'},
      'heartbeat-ms': {type: 'string'},
      'max-probe-pools': {type: 'string'},
      rpc: {type: 'string'}
    }
  });
  const dataDir = values['data-dir'] || process.env.SHADOW_AB_DATA_DIR || join(REPO_ROOT, 'data', 'shadow-ab');
  const liveDir = values['live-data-dir'] || process.env.EXECUTOR_DATA_DIR || join(REPO_ROOT, 'data', 'live-executor');
  let rpcUrl = values.rpc || process.env.SHADOW_AB_RPC_URL || '';
  if (!rpcUrl) {
    const cfg = await loadRuntimeConfig(liveDir).catch(() => null);
    rpcUrl = cfg?.rpcUrl || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  }
  const runner = createShadowAbRunner({
    dataDir,
    rpcUrl,
    heartbeatMs: Number(values['heartbeat-ms']) || 15_000,
    maxProbePools: Number(values['max-probe-pools']) || 7,
    onLog: (level, msg) => console.error(`[shadow-ab][${level}] ${msg}`)
  });
  const shutdown = async sig => {
    console.error(`[shadow-ab] ${sig} received, stopping`);
    await runner.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', err => console.error(`[shadow-ab][WARN] unhandledRejection: ${err?.message || err}`));
  console.error(`[shadow-ab] starting arms=${SHADOW_ARMS.map(a => a.name).join(',')} dataDir=${dataDir}`);
  await runner.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[shadow-ab] FAILED: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
