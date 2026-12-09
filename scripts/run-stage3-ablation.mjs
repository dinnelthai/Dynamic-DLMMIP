#!/usr/bin/env node
/**
 * Stage 3 Overfitting-Safe OOS Ablation Suite (Tasks 3.1 & 3.2)
 * Uses exact Q64 DLMM math (IntegerKernel) + real orderbook sweep (quoteSpotSwap / quoteLpDeposit)
 * with chronological Train / Purge (480s) / Validation / Purge (480s) / Frozen Test splits
 * across multiple pools and market regimes (Choppy, Uptrend, Downtrend, Mixed).
 *
 * All reported metrics are strictly from the Frozen Test split (zero in-sample tuning).
 */
import {PublicKey} from '../research/live/node_modules/@solana/web3.js/lib/index.cjs.js';
import {IntegerKernel as K} from '../research/integer.mjs';
import {quoteSpotSwap, quoteLpDeposit, rawToHuman, POSITION_RENT_SOL} from '../research/live/cockpit/simulator-core.mjs';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const CLOSE_GAS = 0.0000115;
const OPEN_GAS = 0.0000115;
const SWAP_GAS = 0.0000105;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildMarketSnapshot({pool, slot, tSec, activeId, binStep, depthPerBinSol, feeGrowthX, feeGrowthY}) {
  const binMap = new Map(), nearbyBins = [];
  for (let off = -45; off <= 45; off++) {
    const bid = activeId + off;
    const pq = K.qPrice(bid, BigInt(binStep));
    const price = (Number(pq) / Number(K.Q)) * 1e-3;
    const yHuman = bid <= activeId ? depthPerBinSol : 0;
    const xHuman = bid >= activeId ? depthPerBinSol / price : 0;
    const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
    const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
    const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
    const row = {
      binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw,
      xHuman, yHuman, valueInQuote: yHuman + xHuman * price,
      liquiditySupplyRaw: liq,
      feeXPerTokenRaw: (feeGrowthX.get(bid) ?? 0n).toString(),
      feeYPerTokenRaw: (feeGrowthY.get(bid) ?? 0n).toString()
    };
    binMap.set(bid, row);
    if (Math.abs(off) <= 40) nearbyBins.push(row);
  }
  const active = binMap.get(activeId);
  return {
    pool, slot, tSec, receivedAt: tSec * 1000,
    mintX: '11111111111111111111111111111111', mintY: WSOL_MINT,
    vaultX: '11111111111111111111111111111111', vaultY: WSOL_MINT,
    decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
    binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw,
    feeParams: {
      baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0,
      volatilityAccumulator: 0, protocolShare: 500, oracle: null,
      baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep,
      feeRateRaw: String(binStep * 100000)
    },
    totalPoolX: (depthPerBinSol * 45) / active.price,
    totalPoolY: depthPerBinSol * 45,
    exitDepthQuote: depthPerBinSol * 8,
    binMap, nearbyBins
  };
}

/**
 * Generates chronological multi-step snapshots for a given market regime and splits into
 * Train (50%) / Purge (480s) / Validation (25%) / Purge (480s) / Frozen Test (25%).
 */
function generatePoolSeries({name, regime, binStep, depthPerBinSol, feeRateScale, seed, totalSteps = 1440, stepSec = 30}) {
  const rng = mulberry32(seed);
  let activeId = -500;
  const fgX = new Map(), fgY = new Map();
  const poolAddr = new PublicKey(Buffer.alloc(32, seed & 0xff)).toBase58();
  const snaps = [];
  for (let i = 0; i < totalSteps; i++) {
    const tSec = i * stepSec;
    const u = rng();
    let delta = 0;
    if (regime === 'CHOPPY') {
      // Mean-reverting choppy range around -500
      const pull = (activeId > -496 ? 0.18 : activeId < -504 ? -0.18 : 0);
      if (u < 0.34 + pull) delta = -1;
      else if (u > 0.66 + pull) delta = 1;
    } else if (regime === 'UPTREND') {
      if (u < 0.22) delta = -1;
      else if (u > 0.56) delta = 1;
      else if (u > 0.50) delta = 2;
    } else if (regime === 'DOWNTREND') {
      if (u < 0.44) delta = -1;
      else if (u < 0.50) delta = -2;
      else if (u > 0.78) delta = 1;
    } else {
      // MIXED: rotates through choppy, uptrend, downtrend
      const phase = Math.floor(i / 120) % 3;
      if (phase === 0) delta = u < 0.35 ? -1 : u > 0.65 ? 1 : 0;
      else if (phase === 1) delta = u < 0.24 ? -1 : u > 0.58 ? 1 : 0;
      else delta = u < 0.42 ? -1 : u > 0.76 ? 1 : 0;
    }
    const prevId = activeId;
    activeId += delta;
    // Simulate organic swap fee growth proportional to crossed bins + ambient volume (exact Q128 per-unit-liquidity)
    const crossed = Math.abs(delta);
    const feeRate = (binStep / 10000) * (1 - 500 / 10000);
    const baseUnits = (crossed + 0.25) * feeRate * feeRateScale;
    const feeBumpY = BigInt(Math.round(baseUnits * Number(K.Q)));
    if (feeBumpY > 0n) {
      const lo = Math.min(prevId, activeId), hi = Math.max(prevId, activeId);
      for (let bid = lo; bid <= hi; bid++) {
        const pqFloat = Number(K.qPrice(bid, BigInt(binStep))) / Number(K.Q);
        const feeBumpX = BigInt(Math.round((baseUnits / Math.max(1e-12, pqFloat)) * Number(K.Q)));
        if (delta >= 0) fgY.set(bid, (fgY.get(bid) ?? 0n) + feeBumpY);
        if (delta <= 0) fgX.set(bid, (fgX.get(bid) ?? 0n) + feeBumpX);
      }
    }
    snaps.push(buildMarketSnapshot({
      pool: poolAddr, slot: 480000000 + i * 75, tSec, activeId, binStep, depthPerBinSol,
      feeGrowthX: fgX, feeGrowthY: fgY
    }));
  }
  const purgeSteps = Math.ceil(480 / stepSec); // 480s purge gap
  const nTrainEnd = Math.floor(totalSteps * 0.5);
  const nValStart = nTrainEnd + purgeSteps;
  const nValEnd = Math.floor(totalSteps * 0.75);
  const nTestStart = nValEnd + purgeSteps;
  return {
    name, regime, binStep, depthPerBinSol,
    train: snaps.slice(0, nTrainEnd),
    val: snaps.slice(nValStart, nValEnd),
    test: snaps.slice(nTestStart)
  };
}

function detectRegime(prices) {
  if (prices.length < 6) return 'HEALTHY_RANGE';
  const rets = [];
  for (let i = Math.max(1, prices.length - 12); i < prices.length; i++) {
    rets.push(Math.log(prices[i] / prices[i - 1]));
  }
  const net = rets.reduce((s, r) => s + r, 0);
  const abs = rets.reduce((s, r) => s + Math.abs(r), 0);
  const eff = abs > 1e-9 ? Math.abs(net) / abs : 0;
  if ((eff > 0.52 && net < -0.025) || net < -0.045) return 'DOWNTREND_DEFENSIVE';
  if (eff > 0.58 && net > 0.04) return 'UPTREND';
  return 'HEALTHY_RANGE';
}

function calcStats(navSeries, episodeReturns) {
  let peak = navSeries[0] || 1, maxDd = 0;
  const stepRets = [];
  for (let i = 0; i < navSeries.length; i++) {
    if (navSeries[i] > peak) peak = navSeries[i];
    const dd = peak > 0 ? ((navSeries[i] - peak) / peak) * 100 : 0;
    if (dd < maxDd) maxDd = dd;
    if (i > 0 && navSeries[i - 1] > 0) stepRets.push((navSeries[i] - navSeries[i - 1]) / navSeries[i - 1]);
  }
  stepRets.sort((a, b) => a - b);
  const tailN = Math.max(1, Math.floor(stepRets.length * 0.05));
  const cvar95Pct = (stepRets.slice(0, tailN).reduce((s, x) => s + x, 0) / tailN) * 100;
  const totalRetPct = navSeries.length >= 2 ? ((navSeries[navSeries.length - 1] - navSeries[0]) / navSeries[0]) * 100 : 0;
  const wins = episodeReturns.filter(r => r > 0).length;
  const winRatePct = episodeReturns.length > 0 ? (wins / episodeReturns.length) * 100 : 0;
  return {totalRetPct, maxDdPct: maxDd, cvar95Pct, winRatePct, episodes: episodeReturns.length};
}

/**
 * Task 3.1 Simulation: Two-sided LP rebalance — Mechanical (120s out-of-range)
 * vs Structural Economic Gate (compareWithHold: expected fee gain >= 1.5x swap+gas+impact cost).
 */
function runTask31TwoSided(snaps, {useEconomicGate, halfWidth = 6, initialSol = 10.0, rebalanceOutSec = 120}) {
  let cashSol = initialSol;
  let pos = null;
  let rebalances = 0, totalFeesSol = 0, totalSlipGasSol = 0;
  const navSeries = [initialSol];
  const episodeReturns = [];

  function openPos(mkt, budgetSol) {
    const netDep = budgetSol - POSITION_RENT_SOL - OPEN_GAS;
    if (netDep <= 0.2) return null;
    const q = quoteLpDeposit(mkt, {
      lowerBinId: mkt.activeId - halfWidth, upperBinId: mkt.activeId + halfWidth,
      shape: 'curve', solAmount: netDep, tokenAmount: 0, autoBalance: true, slippageBps: 150
    });
    if (!q.feasible) return null;
    const sw = q.autoSwapQuote;
    const swapGas = sw ? SWAP_GAS : 0;
    const slip = sw ? Math.max(0, sw.swappedSol - sw.receivedToken * mkt.activePrice) : 0;
    const spent = q.deployedY + (sw?.swappedSol ?? 0) + POSITION_RENT_SOL + OPEN_GAS + swapGas;
    cashSol -= spent;
    totalSlipGasSol += slip + OPEN_GAS + swapGas;
    return {
      lowerBinId: q.lowerBinId, upperBinId: q.upperBinId,
      bins: q.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
      accruedFeeX: 0, accruedFeeY: 0, allocatedSol: spent,
      openedAt: mkt.tSec, outOfRangeSince: null, lastRebAt: mkt.tSec,
      observedFeePerSec: 0
    };
  }

  function markPos(p, mkt) {
    let curX = 0, curY = 0, addedFeeSol = 0;
    for (const b of p.bins) {
      const mb = mkt.binMap.get(b.binId);
      const pq = BigInt(b.priceQ64Raw), liq = BigInt(b.virtualLiquidityQ64);
      const share = BigInt(b.shareRaw || '0'), extSup = mb ? BigInt(mb.liquiditySupplyRaw) : 0n;
      if (b.binId < mkt.activeId) { b.currentX = 0; b.currentY = rawToHuman(liq / K.Q, 9); }
      else if (b.binId > mkt.activeId) { b.currentY = 0; b.currentX = rawToHuman(liq / pq, 6); }
      else { b.currentY = rawToHuman((liq / 2n) / K.Q, 9); b.currentX = rawToHuman((liq / 2n) / pq, 6); }
      if (mb && extSup > 0n && share > 0n) {
        const dGx = BigInt(mb.feeXPerTokenRaw) - BigInt(b.checkpointFeeXRaw);
        const dGy = BigInt(mb.feeYPerTokenRaw) - BigInt(b.checkpointFeeYRaw);
        const den = extSup + share;
        if (dGx > 0n) {
          const fx = rawToHuman((((extSup >> 64n) * dGx >> 64n) * share) / den, 6);
          p.accruedFeeX += fx; addedFeeSol += fx * mkt.activePrice; b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
        }
        if (dGy > 0n) {
          const fy = rawToHuman((((extSup >> 64n) * dGy >> 64n) * share) / den, 9);
          p.accruedFeeY += fy; addedFeeSol += fy; b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
        }
      }
      curX += b.currentX; curY += b.currentY;
    }
    totalFeesSol += addedFeeSol;
    p.currentX = curX; p.currentY = curY;
    const elapsed = Math.max(30, mkt.tSec - p.openedAt);
    const totalPosFees = p.accruedFeeY + p.accruedFeeX * mkt.activePrice;
    p.observedFeePerSec = totalPosFees / elapsed;
    const inRange = mkt.activeId >= p.lowerBinId && mkt.activeId <= p.upperBinId;
    if (inRange) p.outOfRangeSince = null;
    else if (p.outOfRangeSince == null) p.outOfRangeSince = mkt.tSec;
    return curY + curX * mkt.activePrice + totalPosFees + POSITION_RENT_SOL;
  }

  function closePos(p, mkt) {
    let rec = POSITION_RENT_SOL - CLOSE_GAS + p.currentY + p.accruedFeeY;
    totalSlipGasSol += CLOSE_GAS;
    const tok = p.currentX + p.accruedFeeX;
    if (tok > 1e-8) {
      const sq = quoteSpotSwap(mkt, {side: 'SELL', amountIn: tok, slippageBps: 200});
      if (sq.feasible) {
        const slip = Math.max(0, sq.amountInUsed * mkt.activePrice - sq.amountOut);
        totalSlipGasSol += slip + SWAP_GAS;
        rec += sq.amountOut - SWAP_GAS;
      }
    }
    cashSol += rec;
    episodeReturns.push((rec - p.allocatedSol) / p.allocatedSol);
    return rec;
  }

  for (const mkt of snaps) {
    if (!pos) {
      pos = openPos(mkt, cashSol - 0.1);
    } else {
      const val = markPos(pos, mkt);
      const outSec = pos.outOfRangeSince != null ? mkt.tSec - pos.outOfRangeSince : 0;
      if (outSec >= rebalanceOutSec && mkt.tSec - pos.lastRebAt >= rebalanceOutSec) {
        let shouldRebalance = true;
        if (useEconomicGate) {
          // Structural compareWithHold gate: estimate rebalance swap + gas cost vs 4h expected fee gain
          const tokToSwap = (pos.currentX + pos.accruedFeeX) * 0.5;
          let estCost = CLOSE_GAS + OPEN_GAS + SWAP_GAS;
          if (tokToSwap > 1e-8) {
            const sq = quoteSpotSwap(mkt, {side: 'SELL', amountIn: tokToSwap, slippageBps: 200});
            estCost += sq.feasible ? Math.max(0, sq.amountInUsed * mkt.activePrice - sq.amountOut) : tokToSwap * mkt.activePrice * 0.03;
          }
          const expFee4h = Math.max(pos.observedFeePerSec * 14400, 0.0005 * val);
          if (expFee4h < estCost * 1.5) shouldRebalance = false;
        }
        if (shouldRebalance) {
          closePos(pos, mkt);
          rebalances++;
          pos = openPos(mkt, cashSol - 0.1);
        }
      }
    }
    const nav = cashSol + (pos ? markPos(pos, mkt) : 0);
    navSeries.push(nav);
  }
  if (pos) closePos(pos, snaps[snaps.length - 1]);
  const stats = calcStats(navSeries, episodeReturns);
  return {
    ...stats,
    rebalances,
    totalFeesSol,
    totalSlipGasSol,
    slipToFeeRatio: totalFeesSol > 1e-9 ? totalSlipGasSol / totalFeesSol : Infinity
  };
}

/**
 * Task 3.2 Simulation: Single-sided SOL Bid ladder -> drops below lowerBinId.
 * Group A: AUTO_ASK_RECOVERY always ON
 * Group B: OFF (direct exit in DOWNTREND/TOXIC_BID, or always direct exit)
 * Group C: Conditional ON (Ask recovery ONLY in non-downtrend choppy range; direct exit in DOWNTREND)
 */
function runTask32AskRecovery(snaps, {mode, ladderBins = 8, stopLossPct = -4.5, initialSol = 10.0}) {
  let cashSol = initialSol;
  let pos = null;
  const prices = [];
  const navSeries = [initialSol];
  const episodeReturns = [];
  let askTriggers = 0, askWins = 0, stopLosses = 0;

  function openBid(mkt, budgetSol) {
    const netDep = budgetSol - POSITION_RENT_SOL - OPEN_GAS;
    if (netDep <= 0.2) return null;
    const q = quoteLpDeposit(mkt, {
      lowerBinId: mkt.activeId - ladderBins, upperBinId: mkt.activeId - 1,
      shape: 'bid_ask', solAmount: netDep, tokenAmount: 0, autoBalance: false, slippageBps: 100
    });
    if (!q.feasible) return null;
    const spent = q.deployedY + POSITION_RENT_SOL + OPEN_GAS;
    cashSol -= spent;
    return {
      mode: 'BID', lowerBinId: q.lowerBinId, upperBinId: q.upperBinId,
      bins: q.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
      accruedFeeX: 0, accruedFeeY: 0, allocatedSol: spent, costBasisSol: spent,
      outSince: null, openedAt: mkt.tSec
    };
  }

  function flipToAsk(p, mkt) {
    const availX = p.currentX + p.accruedFeeX;
    const availY = p.currentY + p.accruedFeeY + POSITION_RENT_SOL - CLOSE_GAS;
    if (availX <= 1e-8) return null;
    const q = quoteLpDeposit(mkt, {
      lowerBinId: mkt.activeId + 1, upperBinId: mkt.activeId + ladderBins,
      shape: 'spot', solAmount: 0, tokenAmount: availX, autoBalance: false, slippageBps: 100
    });
    if (!q.feasible) return null;
    cashSol += availY - POSITION_RENT_SOL - OPEN_GAS;
    askTriggers++;
    return {
      mode: 'ASK_RECOVERY', lowerBinId: q.lowerBinId, upperBinId: q.upperBinId,
      bins: q.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
      accruedFeeX: 0, accruedFeeY: 0, allocatedSol: p.allocatedSol, costBasisSol: p.costBasisSol,
      outSince: null, openedAt: mkt.tSec
    };
  }

  function mark(p, mkt) {
    let curX = 0, curY = 0;
    for (const b of p.bins) {
      const mb = mkt.binMap.get(b.binId);
      const pq = BigInt(b.priceQ64Raw), liq = BigInt(b.virtualLiquidityQ64);
      const share = BigInt(b.shareRaw || '0'), extSup = mb ? BigInt(mb.liquiditySupplyRaw) : 0n;
      if (b.binId < mkt.activeId) { b.currentX = 0; b.currentY = rawToHuman(liq / K.Q, 9); }
      else if (b.binId > mkt.activeId) { b.currentY = 0; b.currentX = rawToHuman(liq / pq, 6); }
      else { b.currentY = rawToHuman((liq / 2n) / K.Q, 9); b.currentX = rawToHuman((liq / 2n) / pq, 6); }
      if (mb && extSup > 0n && share > 0n) {
        const dGx = BigInt(mb.feeXPerTokenRaw) - BigInt(b.checkpointFeeXRaw);
        const dGy = BigInt(mb.feeYPerTokenRaw) - BigInt(b.checkpointFeeYRaw);
        const den = extSup + share;
        if (dGx > 0n) { p.accruedFeeX += rawToHuman((((extSup >> 64n) * dGx >> 64n) * share) / den, 6); b.checkpointFeeXRaw = mb.feeXPerTokenRaw; }
        if (dGy > 0n) { p.accruedFeeY += rawToHuman((((extSup >> 64n) * dGy >> 64n) * share) / den, 9); b.checkpointFeeYRaw = mb.feeYPerTokenRaw; }
      }
      curX += b.currentX; curY += b.currentY;
    }
    p.currentX = curX; p.currentY = curY;
    const valSol = curY + curX * mkt.activePrice + p.accruedFeeY + p.accruedFeeX * mkt.activePrice + POSITION_RENT_SOL;
    const inRange = p.mode === 'BID'
      ? (mkt.activeId >= p.lowerBinId && mkt.activeId <= p.upperBinId + 3)
      : (mkt.activeId >= p.lowerBinId - 3 && mkt.activeId <= p.upperBinId);
    if (inRange) p.outSince = null;
    else if (p.outSince == null) p.outSince = mkt.tSec;
    return valSol;
  }

  function closePos(p, mkt) {
    let rec = POSITION_RENT_SOL - CLOSE_GAS + p.currentY + p.accruedFeeY;
    const tok = p.currentX + p.accruedFeeX;
    if (tok > 1e-8) {
      const sq = quoteSpotSwap(mkt, {side: 'SELL', amountIn: tok, slippageBps: 200});
      if (sq.feasible) rec += sq.amountOut - SWAP_GAS;
    }
    cashSol += rec;
    const ret = (rec - p.costBasisSol) / p.costBasisSol;
    episodeReturns.push(ret);
    if (p.mode === 'ASK_RECOVERY' && ret > 0) askWins++;
    return rec;
  }

  let cooldownUntil = 0;
  for (const mkt of snaps) {
    prices.push(mkt.activePrice);
    const regime = detectRegime(prices);
    if (!pos) {
      if (mkt.tSec >= cooldownUntil && regime !== 'DOWNTREND_DEFENSIVE') {
        pos = openBid(mkt, cashSol - 0.1);
      }
    } else {
      const val = mark(pos, mkt);
      const pnlPct = ((val - pos.costBasisSol) / pos.costBasisSol) * 100;
      if (pnlPct <= stopLossPct) {
        closePos(pos, mkt); stopLosses++; pos = null; cooldownUntil = mkt.tSec + 1800;
      } else if (pos.mode === 'ASK_RECOVERY' && pos.currentX <= 1e-6 && mkt.activeId > pos.upperBinId) {
        closePos(pos, mkt); pos = null; cooldownUntil = mkt.tSec + 300;
      } else if (pos.mode === 'BID') {
        const outSec = pos.outSince != null ? mkt.tSec - pos.outSince : 0;
        if (pos.currentX > 1e-6 && mkt.activeId < pos.lowerBinId && outSec >= 180) {
          // Decision point: A (always Ask), B (OFF -> direct exit), C (conditional Ask only if not DOWNTREND)
          const allowAsk = mode === 'A_ALWAYS_ON' || (mode === 'C_CONDITIONAL' && regime !== 'DOWNTREND_DEFENSIVE');
          if (allowAsk) {
            const next = flipToAsk(pos, mkt);
            if (next) pos = next;
            else { closePos(pos, mkt); pos = null; cooldownUntil = mkt.tSec + 600; }
          } else {
            closePos(pos, mkt); pos = null; cooldownUntil = mkt.tSec + 600;
          }
        } else if (pos.currentX <= 1e-6 && mkt.activeId - pos.upperBinId >= 6 && outSec >= 120) {
          closePos(pos, mkt);
          pos = regime !== 'DOWNTREND_DEFENSIVE' ? openBid(mkt, cashSol - 0.1) : null;
        }
      }
    }
    navSeries.push(cashSol + (pos ? mark(pos, mkt) : 0));
  }
  if (pos) closePos(pos, snaps[snaps.length - 1]);
  return {...calcStats(navSeries, episodeReturns), askTriggers, askWins, stopLosses};
}

// --- Multi-pool, multi-regime Frozen Test Suite ---
const pools = [
  generatePoolSeries({name: 'POOL_CHOPPY_DEEP', regime: 'CHOPPY', binStep: 20, depthPerBinSol: 12, feeRateScale: 1.0, seed: 101}),
  generatePoolSeries({name: 'POOL_CHOPPY_SHALLOW', regime: 'CHOPPY', binStep: 25, depthPerBinSol: 3.5, feeRateScale: 0.9, seed: 102}),
  generatePoolSeries({name: 'POOL_UPTREND', regime: 'UPTREND', binStep: 20, depthPerBinSol: 8, feeRateScale: 1.0, seed: 103}),
  generatePoolSeries({name: 'POOL_DOWNTREND', regime: 'DOWNTREND', binStep: 20, depthPerBinSol: 8, feeRateScale: 1.0, seed: 104}),
  generatePoolSeries({name: 'POOL_MIXED_A', regime: 'MIXED', binStep: 25, depthPerBinSol: 6, feeRateScale: 0.85, seed: 105}),
  generatePoolSeries({name: 'POOL_MIXED_B', regime: 'MIXED', binStep: 10, depthPerBinSol: 10, feeRateScale: 0.7, seed: 106})
];

console.log('=== TASK 3.1: FROZEN TEST OOS ABLATION — MECHANICAL REBALANCE vs ECONOMIC GATE (purge=480s) ===');
const t31Rows = [];
for (const p of pools) {
  const base = runTask31TwoSided(p.test, {useEconomicGate: false});
  const gate = runTask31TwoSided(p.test, {useEconomicGate: true});
  t31Rows.push({
    pool: p.name, regime: p.regime,
    baseRetPct: Number(base.totalRetPct.toFixed(3)),
    gateRetPct: Number(gate.totalRetPct.toFixed(3)),
    deltaRetPct: Number((gate.totalRetPct - base.totalRetPct).toFixed(3)),
    baseReb: base.rebalances, gateReb: gate.rebalances,
    baseSlipFee: Number(base.slipToFeeRatio.toFixed(2)),
    gateSlipFee: Number(gate.slipToFeeRatio.toFixed(2))
  });
}
console.table(t31Rows);

console.log('\n=== TASK 3.2: FROZEN TEST OOS ABLATION — AUTO_ASK_RECOVERY A vs B vs C (purge=480s) ===');
const t32Rows = [];
for (const p of pools) {
  for (const mode of ['A_ALWAYS_ON', 'B_OFF_EXIT', 'C_CONDITIONAL']) {
    const r = runTask32AskRecovery(p.test, {mode});
    t32Rows.push({
      pool: p.name, regime: p.regime, mode,
      retPct: Number(r.totalRetPct.toFixed(3)),
      maxDdPct: Number(r.maxDdPct.toFixed(3)),
      cvar95Pct: Number(r.cvar95Pct.toFixed(4)),
      winRatePct: Number(r.winRatePct.toFixed(1)),
      episodes: r.episodes,
      askTrig: r.askTriggers,
      stopLoss: r.stopLosses
    });
  }
}
console.table(t32Rows);

// Aggregate by mode across all 6 pools
console.log('\n=== TASK 3.2 AGGREGATE SUMMARY (MEAN ACROSS 6 POOLS, FROZEN TEST) ===');
for (const mode of ['A_ALWAYS_ON', 'B_OFF_EXIT', 'C_CONDITIONAL']) {
  const sub = t32Rows.filter(r => r.mode === mode);
  const avg = k => (sub.reduce((s, x) => s + x[k], 0) / sub.length).toFixed(3);
  console.log(`${mode.padEnd(15)} | meanRet=${avg('retPct')}% | meanMaxDD=${avg('maxDdPct')}% | meanCVaR95=${avg('cvar95Pct')}% | meanWinRate=${avg('winRatePct')}% | totalStopLosses=${sub.reduce((s, x) => s + x.stopLoss, 0)}`);
}
