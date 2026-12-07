// Shadow Cockpit Dual-Track Simulation Core:
// 1. Live Mainnet Q64.64 Market & Real Inter-Slot Flow Extractor
// 2. Exact Cross-Bin Q64 Spot Swap & 128-bit Virtual LP Share Ledger
// 3. Real-Time 6-Layer Adaptive AI Co-Pilot & Benchmark Session
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {Engine} from '../../engine.mjs';
import {buildSpotSwapXray, buildLpOpenXray, buildLpCloseXray} from './tx-xray.mjs';

const Q_FLOAT = Number(K.Q);
const U64_MAX = (1n << 64n) - 1n;

export function q64ToHumanPrice(priceQ64Raw, decimalsX, decimalsY) {
  const q = BigInt(priceQ64Raw);
  return (Number(q) / Q_FLOAT) * 10 ** (decimalsX - decimalsY);
}

export function humanToRaw(amount, decimals) {
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  const fixed = amount.toFixed(Math.min(18, Math.max(0, decimals)));
  const [intPart, fracPart = ''] = fixed.split('.');
  return BigInt(intPart) * 10n ** BigInt(decimals) + BigInt(fracPart.padEnd(decimals, '0').slice(0, decimals) || '0');
}

export function rawToHuman(rawVal, decimals) {
  const n = typeof rawVal === 'bigint' ? rawVal : BigInt(rawVal || '0');
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = Number(abs / base);
  const frac = Number(abs % base) / 10 ** decimals;
  return (neg ? -1 : 1) * (whole + frac);
}

// Cache decoded LbPair dynamic fee parameters keyed by capture rawHash
const lbPairFeeCache = new Map();
let cachedIdlCoder = null;

async function getIdlCoder(idlPath) {
  if (cachedIdlCoder) return cachedIdlCoder;
  const bytes = await readFile(idlPath, 'utf8');
  cachedIdlCoder = new anchor.BorshAccountsCoder(JSON.parse(bytes));
  return cachedIdlCoder;
}

export async function decodeLiveMarketState(stateObj, {rootDir, idlPath} = {}) {
  const mStream = stateObj?.streams?.market;
  const ev = mStream?.evidence ?? mStream?.previousEvidence;
  const id = ev?.identity;
  const binsEv = ev?.bins;
  if (!ev || !id || !binsEv || !Array.isArray(binsEv.arrays)) {
    return null;
  }

  const decimalsX = id.sides?.[0]?.decimals ?? 6;
  const decimalsY = id.sides?.[1]?.decimals ?? 9;
  const quoteSymbol = decimalsY === 6 ? 'USDC' : 'SOL';
  const binStep = Number(id.binStep);
  const activeId = Number(id.activeId);

  // Extract on-chain LbPair fee & volatility accumulator if capture raw file is present
  let feeParams = lbPairFeeCache.get(id.rawHash) ?? null;
  if (!feeParams && rootDir && idlPath && ev.capture) {
    try {
      const capDir = resolve(rootDir, ev.capture);
      const accJson = JSON.parse(await readFile(join(capDir, 'accounts.json'), 'utf8'));
      const firstVal = accJson?.result?.value?.[0];
      if (firstVal?.data?.[0]) {
        const coder = await getIdlCoder(idlPath);
        const pair = coder.decode('LbPair', Buffer.from(firstVal.data[0], 'base64'));
        const p = pair.parameters ?? {};
        const vp = pair.v_parameters ?? {};
        const baseFactor = Number(p.base_factor ?? 10000);
        const baseFeePowerFactor = Number(p.base_fee_power_factor ?? 0);
        const variableFeeControl = Number(p.variable_fee_control ?? 0);
        const volatilityAccumulator = Number(vp.volatility_accumulator ?? 0);
        const protocolShare = Number(p.protocol_share ?? 500);
        const oracle = pair.oracle ? new PublicKey(pair.oracle).toBase58() : null;
        const rate = K.feeRate({
          binStep: BigInt(binStep),
          baseFactor: BigInt(baseFactor),
          baseFeePowerFactor: BigInt(baseFeePowerFactor),
          variableFeeControl: BigInt(variableFeeControl),
          volatilityAccumulator: BigInt(volatilityAccumulator)
        });
        feeParams = {
          baseFactor,
          baseFeePowerFactor,
          variableFeeControl,
          volatilityAccumulator,
          protocolShare,
          oracle,
          baseFeeBps: Number(rate.base) / 1e5,
          variableFeeBps: Number(rate.variable) / 1e5,
          totalFeeBps: Number(rate.total) / 1e5,
          feeRateRaw: rate.total.toString()
        };
        lbPairFeeCache.set(id.rawHash, feeParams);
        if (lbPairFeeCache.size > 64) lbPairFeeCache.delete(lbPairFeeCache.keys().next().value);
      }
    } catch {}
  }

  if (!feeParams) {
    const fallbackRate = K.feeRate({
      binStep: BigInt(binStep),
      baseFactor: 10000n,
      baseFeePowerFactor: 0n,
      variableFeeControl: 0n,
      volatilityAccumulator: 0n
    });
    feeParams = {
      baseFactor: 10000,
      baseFeePowerFactor: 0,
      variableFeeControl: 0,
      volatilityAccumulator: 0,
      protocolShare: 500,
      oracle: null,
      baseFeeBps: Number(fallbackRate.base) / 1e5,
      variableFeeBps: 0,
      totalFeeBps: Number(fallbackRate.total) / 1e5,
      feeRateRaw: fallbackRate.total.toString()
    };
  }

  const binMap = new Map();
  let totalPoolXRaw = 0n;
  let totalPoolYRaw = 0n;

  for (const arr of binsEv.arrays) {
    for (const b of arr.bins ?? []) {
      const priceQ64Raw = String(b.priceQ64Raw || K.qPrice(b.binId, BigInt(binStep)));
      const amountXRaw = String(b.amountXRaw || '0');
      const amountYRaw = String(b.amountYRaw || '0');
      totalPoolXRaw += BigInt(amountXRaw);
      totalPoolYRaw += BigInt(amountYRaw);
      const price = q64ToHumanPrice(priceQ64Raw, decimalsX, decimalsY);
      const xHuman = rawToHuman(amountXRaw, decimalsX);
      const yHuman = rawToHuman(amountYRaw, decimalsY);
      binMap.set(b.binId, {
        binId: b.binId,
        priceQ64Raw,
        price,
        amountXRaw,
        amountYRaw,
        xHuman,
        yHuman,
        valueInQuote: yHuman + xHuman * price,
        liquiditySupplyRaw: String(b.liquiditySupplyRaw || '0'),
        feeXPerTokenRaw: String(b.feeXPerTokenRaw || '0'),
        feeYPerTokenRaw: String(b.feeYPerTokenRaw || '0')
      });
    }
  }

  // Ensure continuous ±45 grid around activeId even for unallocated empty bins so user can drag any range
  for (let offset = -45; offset <= 45; offset++) {
    const bid = activeId + offset;
    if (!binMap.has(bid)) {
      const pq = K.qPrice(bid, BigInt(binStep)).toString();
      binMap.set(bid, {
        binId: bid,
        priceQ64Raw: pq,
        price: q64ToHumanPrice(pq, decimalsX, decimalsY),
        amountXRaw: '0',
        amountYRaw: '0',
        xHuman: 0,
        yHuman: 0,
        valueInQuote: 0,
        liquiditySupplyRaw: '0',
        feeXPerTokenRaw: '0',
        feeYPerTokenRaw: '0'
      });
    }
  }

  const activeBin = binMap.get(activeId);
  const activePrice = activeBin.price;

  // Adaptive exit depth band: max(200 bps, min(1000 bps, 8 * binStep))
  const exitDepthBins = Math.max(1, Math.round(Math.max(200, Math.min(1000, 8 * binStep)) / binStep));
  let exitDepthQuote = 0;
  for (let k = 0; k <= exitDepthBins; k++) {
    const b = binMap.get(activeId - k);
    if (b) exitDepthQuote += b.yHuman;
  }

  // Extract recent real chain signatures from history stream if available
  const histKey = `history:${stateObj.pool}`;
  const histEv = stateObj?.streams?.[histKey]?.evidence;
  const recentChainTxs = [
    ...(histEv?.headSignatures ?? []),
    ...(histEv?.signatures ?? []).slice(0, 12)
  ]
    .filter((v, i, arr) => v?.signature && arr.findIndex(x => x?.signature === v.signature) === i)
    .slice(0, 12)
    .map(tx => ({signature: tx.signature, slot: tx.slot}));

  const nearbyBins = [];
  for (let offset = -40; offset <= 40; offset++) {
    nearbyBins.push(binMap.get(activeId + offset));
  }

  return {
    pool: stateObj.pool,
    sequence: stateObj.sequence ?? 0,
    slot: ev.slot,
    rawHash: id.rawHash,
    receivedAt: mStream.receivedAt ?? Date.now(),
    mintX: id.mintX,
    mintY: id.mintY,
    vaultX: id.vaultX,
    vaultY: id.vaultY,
    decimalsX,
    decimalsY,
    quoteSymbol,
    binStep,
    activeId,
    activePrice,
    activePriceQ64Raw: activeBin.priceQ64Raw,
    oracle: feeParams.oracle,
    feeParams,
    totalPoolX: rawToHuman(totalPoolXRaw, decimalsX),
    totalPoolY: rawToHuman(totalPoolYRaw, decimalsY),
    exitDepthQuote,
    nearbyBins,
    binMap,
    recentChainTxs
  };
}

// Reconstruct real on-chain swap activity between two consecutive Mainnet snapshots
// using 128-bit fee accumulator deltas & active bin displacement.
export function inferInterSlotActivity(prev, curr) {
  if (!prev || !curr || prev.pool !== curr.pool || curr.slot <= prev.slot) return [];
  const events = [];
  const rateFloat = Math.max(curr.feeParams.totalFeeBps / 10000, 0.0001);
  let accruedFeeXRaw = 0n;
  let accruedFeeYRaw = 0n;
  const touchedBins = [];

  for (const [binId, cb] of curr.binMap.entries()) {
    const pb = prev.binMap.get(binId);
    if (!pb) continue;
    const supply = (BigInt(pb.liquiditySupplyRaw) + BigInt(cb.liquiditySupplyRaw)) / 2n;
    if (supply <= 0n) continue;
    const dGx = BigInt(cb.feeXPerTokenRaw) - BigInt(pb.feeXPerTokenRaw);
    const dGy = BigInt(cb.feeYPerTokenRaw) - BigInt(pb.feeYPerTokenRaw);
    if (dGx > 0n) {
      accruedFeeXRaw += ((supply >> 64n) * dGx) >> 64n;
      touchedBins.push(binId);
    }
    if (dGy > 0n) {
      accruedFeeYRaw += ((supply >> 64n) * dGy) >> 64n;
      touchedBins.push(binId);
    }
  }

  const feeXHuman = rawToHuman(accruedFeeXRaw, curr.decimalsX);
  const feeYHuman = rawToHuman(accruedFeeYRaw, curr.decimalsY);
  const deltaBins = curr.activeId - prev.activeId;

  if (feeYHuman > 0 || deltaBins > 0) {
    const impliedBuyQuoteVol = feeYHuman > 0 ? feeYHuman / rateFloat : Math.abs(deltaBins) * 0.05;
    events.push({
      id: `chain-${curr.slot}-buy`,
      time: curr.receivedAt,
      slot: curr.slot,
      side: 'BUY',
      price: curr.activePrice,
      volumeQuote: impliedBuyQuoteVol,
      deltaBins,
      touchedBins: [...new Set(touchedBins)].slice(0, 6),
      source: feeYHuman > 0 ? 'ONCHAIN_FEE_ACCUMULATOR' : 'ACTIVE_BIN_SHIFT'
    });
  }
  if (feeXHuman > 0 || deltaBins < 0) {
    const impliedSellQuoteVol = feeXHuman > 0 ? (feeXHuman * curr.activePrice) / rateFloat : Math.abs(deltaBins) * 0.05;
    events.push({
      id: `chain-${curr.slot}-sell`,
      time: curr.receivedAt,
      slot: curr.slot,
      side: 'SELL',
      price: curr.activePrice,
      volumeQuote: impliedSellQuoteVol,
      deltaBins,
      touchedBins: [...new Set(touchedBins)].slice(0, 6),
      source: feeXHuman > 0 ? 'ONCHAIN_FEE_ACCUMULATOR' : 'ACTIVE_BIN_SHIFT'
    });
  }
  return events;
}

// Exact Q64.64 Cross-Bin Spot Swap Quote (uses IntegerKernel.quoteMMExactIn per bin)
export function quoteSpotSwap(market, {side = 'BUY', amountIn = 0, slippageBps = 50, walletAddress = null}) {
  const buy = side === 'BUY'; // BUY: Quote(Y) -> Token(X), swapForY = false
  const swapForY = !buy;
  const inDecimals = buy ? market.decimalsY : market.decimalsX;
  const outDecimals = buy ? market.decimalsX : market.decimalsY;
  const rawInTotal = humanToRaw(Number(amountIn), inDecimals);

  if (rawInTotal <= 0n || rawInTotal > U64_MAX) {
    return {feasible: false, reason: '请输入有效的交易数量', sweptBins: []};
  }

  const parameters = {
    binStep: BigInt(market.binStep),
    baseFactor: BigInt(market.feeParams.baseFactor),
    baseFeePowerFactor: BigInt(market.feeParams.baseFeePowerFactor),
    variableFeeControl: BigInt(market.feeParams.variableFeeControl),
    volatilityAccumulator: BigInt(market.feeParams.volatilityAccumulator),
    protocolShare: BigInt(market.feeParams.protocolShare)
  };

  // Traverse bins in price impact direction
  const sortedIds = [...market.binMap.keys()]
    .filter(id => (buy ? id >= market.activeId : id <= market.activeId))
    .sort((a, b) => (buy ? a - b : b - a));

  let remaining = rawInTotal;
  let totalInUsed = 0n;
  let totalOut = 0n;
  let totalFeeIn = 0n;
  let totalProtocolFee = 0n;
  const sweptBins = [];

  for (const binId of sortedIds) {
    if (remaining <= 0n) break;
    const b = market.binMap.get(binId);
    const capRaw = BigInt(buy ? b.amountXRaw : b.amountYRaw);
    if (capRaw <= 0n) continue;

    const q = K.quoteMMExactIn(
      {
        priceQ64: b.priceQ64Raw,
        amountX: b.amountXRaw,
        amountY: b.amountYRaw,
        supportLimitOrder: false,
        feeOnInput: true,
        tokenExtensions: false
      },
      remaining,
      swapForY,
      parameters
    );

    if (q.amountOut > 0n && q.amountIn > 0n) {
      totalInUsed += q.amountIn;
      totalOut += q.amountOut;
      totalFeeIn += q.fee;
      totalProtocolFee += q.protocolFee;
      remaining = q.remaining;

      const fillRatio = Number(q.amountOut) / Math.max(1, Number(capRaw));
      sweptBins.push({
        binId,
        price: b.price,
        inHuman: rawToHuman(q.amountIn, inDecimals),
        outHuman: rawToHuman(q.amountOut, outDecimals),
        feeHuman: rawToHuman(q.fee, inDecimals),
        fillRatio: Math.min(1, fillRatio)
      });
    } else {
      break;
    }
  }

  if (totalOut <= 0n || totalInUsed <= 0n) {
    return {
      feasible: false,
      reason: buy ? '当前池子上方卖盘(Ask)流动性不足' : '当前池子下方买盘(Bid)流动性不足',
      sweptBins: []
    };
  }

  const inUsedHuman = rawToHuman(totalInUsed, inDecimals);
  const outHuman = rawToHuman(totalOut, outDecimals);
  const unfilledHuman = rawToHuman(remaining, inDecimals);
  const feeInHuman = rawToHuman(totalFeeIn, inDecimals);
  const feeInQuote = buy ? feeInHuman : feeInHuman * market.activePrice;

  const execPrice = buy ? inUsedHuman / outHuman : outHuman / inUsedHuman;
  const netInHuman = Math.max(1e-12, inUsedHuman - feeInHuman);
  const pureExecPrice = buy ? netInHuman / outHuman : outHuman / netInHuman;
  const spotPrice = market.activePrice;
  const rawTotalCostBps = buy
    ? ((execPrice - spotPrice) / spotPrice) * 10000
    : ((spotPrice - execPrice) / spotPrice) * 10000;
  const rawPureImpactBps = buy
    ? ((pureExecPrice - spotPrice) / spotPrice) * 10000
    : ((spotPrice - pureExecPrice) / spotPrice) * 10000;
  // Separate pure cross-bin liquidity depth impact from the pool's own swap fee rate!
  const priceImpactBps = Math.max(0, rawPureImpactBps);
  const totalExecutionCostBps = Math.max(0, rawTotalCostBps);

  const safeSlippage = Math.max(1, Math.min(5000, Math.round(Number(slippageBps) || 50)));
  const minOutRaw = (totalOut * BigInt(10000 - safeSlippage)) / 10000n;

  const xray = buildSpotSwapXray({
    market,
    walletAddress,
    side,
    amountInRaw: totalInUsed.toString(),
    minAmountOutRaw: minOutRaw.toString(),
    sweptBins,
    slippageBps: safeSlippage
  });

  return {
    feasible: true,
    partialFill: remaining > 0n,
    side,
    requestedIn: Number(amountIn),
    amountInUsed: inUsedHuman,
    unfilledIn: unfilledHuman,
    amountOut: outHuman,
    minAmountOut: rawToHuman(minOutRaw, outDecimals),
    amountInRaw: totalInUsed.toString(),
    amountOutRaw: totalOut.toString(),
    minAmountOutRaw: minOutRaw.toString(),
    spotPrice,
    executionPrice: execPrice,
    priceImpactBps,
    totalExecutionCostBps,
    feeInHuman,
    feeInQuote,
    dynamicFeeBps: market.feeParams.totalFeeBps,
    binsCrossed: sweptBins.length,
    endBinId: sweptBins[sweptBins.length - 1]?.binId ?? market.activeId,
    sweptBins,
    xray
  };
}

// DLMM Range Liquidity Preview & 128-bit Share Allocation
export function quoteLpDeposit(market, {
  lowerBinId,
  upperBinId,
  shape = 'curve',
  solAmount = 0,
  tokenAmount = 0,
  autoBalance = true,
  slippageBps = 100,
  walletAddress = null
}) {
  const lo = Math.trunc(Number(lowerBinId));
  const hi = Math.trunc(Number(upperBinId));
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || hi - lo > 69) {
    return {feasible: false, reason: '单个 DLMM 仓位区间宽度需在 1–70 个 Bin 以内', bins: []};
  }

  let budgetY = Number(solAmount) || 0;
  let budgetX = Math.max(0, Number(tokenAmount) || 0);
  if (budgetY <= 0 && budgetX <= 0) {
    return {feasible: false, reason: '请输入拟投入的虚拟本金数量', bins: []};
  }

  const bidIds = [];
  const askIds = [];
  for (let id = lo; id <= hi; id++) {
    if (id <= market.activeId) bidIds.push(id);
    if (id >= market.activeId) askIds.push(id);
  }

  let autoSwapQuote = null;
  // Bidirectional Net-Delta Auto-Balance:
  // Supports both SOL-only fresh entries (BUY Token X) AND Token-heavy rebalances (SELL only excess Token X,
  // keeping existing Token X in-kind for the new Ask bins to avoid 100% wash-swap churn!).
  if (autoBalance && market.activePrice > 0) {
    const totalNotionalSol = budgetY + budgetX * market.activePrice;
    if (totalNotionalSol <= 0) {
      return {feasible: false, reason: '可用净本金不足以配平建仓', bins: []};
    }
    const targetAskRatio =
      askIds.length === 0 ? 0 : bidIds.length === 0 ? 1 : askIds.length / (bidIds.length + askIds.length);
    const targetTokenValSol = totalNotionalSol * targetAskRatio;
    const currentTokenValSol = budgetX * market.activePrice;
    const deltaTokenValSol = targetTokenValSol - currentTokenValSol;

    if (deltaTokenValSol > 0.015 && budgetY > 0.01 && askIds.length > 0) {
      const swapSolSlice = Math.min(budgetY * 0.96, deltaTokenValSol);
      const sq = quoteSpotSwap(market, {side: 'BUY', amountIn: swapSolSlice, slippageBps});
      if (sq.feasible && sq.amountOut > 0) {
        autoSwapQuote = sq;
        budgetY = Math.max(0, budgetY - sq.amountInUsed);
        budgetX += sq.amountOut;
      }
    } else if (deltaTokenValSol < -0.015 && budgetX > 0) {
      const needSolForDeficit = budgetY < 0 ? -budgetY + 0.005 : 0;
      const sellValSol = Math.max(-deltaTokenValSol, needSolForDeficit);
      const sellTokenSlice = Math.min(budgetX, sellValSol / market.activePrice);
      const sq = quoteSpotSwap(market, {side: 'SELL', amountIn: sellTokenSlice, slippageBps});
      if (sq.feasible && sq.amountOut > 0) {
        autoSwapQuote = sq;
        budgetX = Math.max(0, budgetX - sq.amountInUsed);
        budgetY += sq.amountOut;
      }
    }
  }
  budgetY = Math.max(0, budgetY);

  const shapeKey = ['spot', 'curve', 'bid_ask', 'hybrid'].includes(shape) ? shape : 'curve';
  const bidWeights = bidIds.length ? Engine.weights(bidIds.length, shapeKey, 0.5, 0) : [];
  const askWeights = askIds.length ? Engine.weights(askIds.length, shapeKey, 0.5, 0) : [];
  // Order weights from activeId outward so 'curve' concentrates near activeId and 'bid_ask' concentrates at edges
  const bidOrdered = [...bidIds].sort((a, b) => b - a);
  const askOrdered = [...askIds].sort((a, b) => a - b);

  const allocMap = new Map();
  for (let id = lo; id <= hi; id++) allocMap.set(id, {binId: id, xHuman: 0, yHuman: 0});

  bidOrdered.forEach((id, idx) => {
    const slot = allocMap.get(id);
    slot.yHuman += budgetY * bidWeights[idx];
  });
  askOrdered.forEach((id, idx) => {
    const slot = allocMap.get(id);
    slot.xHuman += budgetX * askWeights[idx];
  });

  const rows = [];
  let totalXRaw = 0n;
  let totalYRaw = 0n;

  for (let id = lo; id <= hi; id++) {
    const item = allocMap.get(id);
    const poolBin = market.binMap.get(id) ?? {
      binId: id,
      priceQ64Raw: K.qPrice(id, BigInt(market.binStep)).toString(),
      price: q64ToHumanPrice(K.qPrice(id, BigInt(market.binStep)).toString(), market.decimalsX, market.decimalsY),
      amountXRaw: '0',
      amountYRaw: '0',
      liquiditySupplyRaw: '0',
      feeXPerTokenRaw: '0',
      feeYPerTokenRaw: '0',
      valueInQuote: 0
    };
    const dxRaw = humanToRaw(item.xHuman, market.decimalsX);
    const dyRaw = humanToRaw(item.yHuman, market.decimalsY);
    if (dxRaw <= 0n && dyRaw <= 0n) continue;

    totalXRaw += dxRaw;
    totalYRaw += dyRaw;

    const extSupply = BigInt(poolBin.liquiditySupplyRaw || '0');
    const extX = BigInt(poolBin.amountXRaw || '0');
    const extY = BigInt(poolBin.amountYRaw || '0');
    const priceQ64 = BigInt(poolBin.priceQ64Raw);

    // Mint 128-bit proportional virtual share if pool bin has supply; otherwise store virtual Q64 liquidity L = y*Q + x*P
    let shareRaw = 0n;
    let poolSharePct = 100;
    const depositValQ64 = dyRaw * K.Q + dxRaw * priceQ64;
    const extValQ64 = extY * K.Q + extX * priceQ64;

    if (extSupply > 0n && extValQ64 > 0n) {
      shareRaw = (extSupply * depositValQ64) / extValQ64;
      poolSharePct = (Number(shareRaw) / Number(extSupply + shareRaw)) * 100;
    }

    const xH = rawToHuman(dxRaw, market.decimalsX);
    const yH = rawToHuman(dyRaw, market.decimalsY);
    rows.push({
      binId: id,
      price: poolBin.price,
      priceQ64Raw: poolBin.priceQ64Raw,
      amountXRaw: dxRaw.toString(),
      amountYRaw: dyRaw.toString(),
      xHuman: xH,
      yHuman: yH,
      valueInQuote: yH + xH * poolBin.price,
      shareRaw: shareRaw.toString(),
      virtualLiquidityQ64: depositValQ64.toString(),
      checkpointFeeXRaw: poolBin.feeXPerTokenRaw,
      checkpointFeeYRaw: poolBin.feeYPerTokenRaw,
      lastActiveSide: id < market.activeId ? 'BID' : id > market.activeId ? 'ASK' : 'ACTIVE',
      poolSharePct: Math.min(100, poolSharePct)
    });
  }

  if (!rows.length) {
    return {feasible: false, reason: '所选方向与区间无法分配有效流动性（买单需在 Active Bin 及以下，卖单在以上）', bins: []};
  }

  const deployedX = rawToHuman(totalXRaw, market.decimalsX);
  const deployedY = rawToHuman(totalYRaw, market.decimalsY);
  const deployedValueQuote = deployedY + deployedX * market.activePrice;

  const xray = buildLpOpenXray({
    market,
    walletAddress,
    lowerBinId: rows[0].binId,
    upperBinId: rows[rows.length - 1].binId,
    amountXRaw: totalXRaw.toString(),
    amountYRaw: totalYRaw.toString(),
    binRows: rows,
    slippageBps
  });

  return {
    feasible: true,
    shape: shapeKey,
    lowerBinId: rows[0].binId,
    upperBinId: rows[rows.length - 1].binId,
    binCount: rows.length,
    deployedX,
    deployedY,
    deployedValueQuote,
    amountXRaw: totalXRaw.toString(),
    amountYRaw: totalYRaw.toString(),
    autoSwapQuote: autoSwapQuote
      ? {
          side: autoSwapQuote.side,
          swappedSol: autoSwapQuote.side === 'BUY' ? autoSwapQuote.amountInUsed : 0,
          swappedToken: autoSwapQuote.side === 'SELL' ? autoSwapQuote.amountInUsed : 0,
          receivedToken: autoSwapQuote.side === 'BUY' ? autoSwapQuote.amountOut : 0,
          receivedSol: autoSwapQuote.side === 'SELL' ? autoSwapQuote.amountOut : 0,
          feeInQuote: autoSwapQuote.feeInQuote,
          priceImpactBps: autoSwapQuote.priceImpactBps,
          totalExecutionCostBps: autoSwapQuote.totalExecutionCostBps,
          xray: autoSwapQuote.xray
        }
      : null,
    bins: rows,
    xray
  };
}

// Stateful Dual-Track Cockpit Session (Human Virtual Portfolio + 6-Layer Adaptive AI Benchmark)
export function createCockpitSession({initialQuoteCapital = 10, walletAddress = null} = {}) {
  let pool = null;
  let openingPrice = null;
  let initialCapital = initialQuoteCapital;
  let wallet = {quote: initialQuoteCapital, base: 0, avgEntryPrice: 0, realizedPnlQuote: 0, totalFeesPaidQuote: 0};
  let lpPositions = [];
  let receipts = [];
  let passiveFills = [];
  let liveTape = [];
  let equityCurve = [];
  let prevMarket = null;

  // 6-layer Adaptive AI Engine parallel benchmark state
  let aiSession = null;
  let aiLatest = {
    regime: 'WARMING_UP',
    action: 'WAIT',
    reason: '正在收集连续链上快照以激活 6 层因果状态识别…',
    feasibleCount: 0,
    totalCandidates: 0,
    recommendedRange: null,
    navQuote: initialQuoteCapital,
    alphaVsHodl: 0,
    positionOpen: false
  };

  function reset(market, nextCapital = initialQuoteCapital) {
    initialCapital = Math.max(0.1, Number(nextCapital) || 10);
    pool = market?.pool ?? null;
    openingPrice = market?.activePrice ?? null;
    wallet = {quote: initialCapital, base: 0, avgEntryPrice: 0, realizedPnlQuote: 0, totalFeesPaidQuote: 0};
    lpPositions = [];
    receipts = [];
    passiveFills = [];
    equityCurve = [];
    prevMarket = null;
    aiSession = null;
    aiLatest = {
      regime: 'WARMING_UP',
      action: 'WAIT',
      reason: '等待首个链上价格步进激活 6 层模型…',
      feasibleCount: 0,
      totalCandidates: 0,
      recommendedRange: null,
      navQuote: initialCapital,
      alphaVsHodl: 0,
      positionOpen: false
    };
    if (market) onMarketSnapshot(market);
  }

  function buildEngineMarketEvent(market, interSlotEvents) {
    const tSec = Math.floor(market.receivedAt / 1000);
    const poolBins = {};
    for (const b of market.nearbyBins) {
      if (b.valueInQuote > 0) poolBins[b.binId] = b.valueInQuote;
    }
    const recentQuoteVol = interSlotEvents.reduce((s, e) => s + (e.volumeQuote || 0), 0);
    return {
      type: 'MARKET',
      t: tSec,
      pool: market.pool,
      price: market.activePrice,
      bid: market.activePrice * (1 - market.binStep / 20000),
      ask: market.activePrice * (1 + market.binStep / 20000),
      activeBin: market.activeId,
      binStepBps: market.binStep,
      exitDepth: Math.max(0.5, market.exitDepthQuote),
      volumeSol: Math.max(0.01, recentQuoteVol),
      poolBins,
      referencePrice: market.activePrice,
      referenceAge: 1
    };
  }

  function stepAiEngine(market, interSlotEvents) {
    try {
      const req = {
        entry: 'sol',
        pool: market.pool,
        meme: 0,
        sol: initialCapital,
        initialPrice: openingPrice || market.activePrice,
        goal: 'balanced',
        horizonSeconds: 3600,
        allowDispose: false
      };
      const riskCfg = {
        binStepBps: market.binStep,
        feeBps: Math.max(1, Math.round(market.feeParams.totalFeeBps)),
        maxLossSol: initialCapital * 0.25,
        minSolReserve: Math.min(0.05, initialCapital * 0.02),
        maxInventoryRatio: 0.75,
        maxInventoryTokens: (initialCapital / Math.max(1e-12, market.activePrice)) * 2,
        executionDelaySeconds: 1
      };
      if (!aiSession) {
        aiSession = Engine.createSession(req, riskCfg, 'adaptive');
      }
      const mEvent = buildEngineMarketEvent(market, interSlotEvents);
      aiSession.push(mEvent);
      for (const sw of interSlotEvents) {
        aiSession.push({
          type: 'SWAP',
          t: mEvent.t,
          bin: market.activeId,
          price: sw.price,
          volumeSol: Math.max(0.005, sw.volumeQuote),
          side: sw.side === 'BUY' ? 'buy' : 'sell'
        });
      }
      const analysis = aiSession.analyze();
      const snap = aiSession.snapshot();
      const aiNav = Number.isFinite(snap?.report?.nav) ? snap.report.nav : initialCapital;
      const sel = analysis?.selected;
      let recRange = null;
      if (sel?.allocation?.length) {
        const ids = sel.allocation.map(b => b.id);
        recRange = {
          lowerBinId: Math.min(...ids),
          upperBinId: Math.max(...ids),
          shape: sel.action?.spec?.shape ?? 'curve'
        };
      } else {
        recRange = {lowerBinId: market.activeId - 6, upperBinId: market.activeId + 6, shape: 'curve'};
      }
      aiLatest = {
        regime: analysis?.regime ?? 'HEALTHY_RANGE',
        action: analysis?.action?.type ?? 'HOLD',
        actionLabel: analysis?.action?.label ?? analysis?.action?.type ?? 'HOLD',
        reason: analysis?.reason ?? '常态监控中',
        feasibleCount: (analysis?.candidates ?? []).filter(c => c.feasible).length,
        totalCandidates: (analysis?.candidates ?? []).length,
        recommendedRange: recRange,
        navQuote: aiNav,
        alphaVsHodl: aiNav - initialCapital,
        positionOpen: (snap?.state?.bins?.length ?? 0) > 0,
        topCandidates: (analysis?.candidates ?? [])
          .filter(c => c.feasible)
          .sort((a, b) => (b.utility ?? -Infinity) - (a.utility ?? -Infinity))
          .slice(0, 5)
          .map(c => ({
            label: c.action?.label || c.action?.type,
            utility: c.utility,
            expectedFee: c.expectedFee,
            cvar: c.cvar
          }))
      };
    } catch (err) {
      aiLatest = {
        ...aiLatest,
        recommendedRange: {lowerBinId: market.activeId - 6, upperBinId: market.activeId + 6, shape: 'curve'}
      };
    }
  }

  function settleLpPositions(market) {
    const rateFloat = Math.max(market.feeParams.totalFeeBps / 10000, 0.0005);
    for (const pos of lpPositions) {
      if (pos.status !== 'OPEN') continue;
      let curX = 0;
      let curY = 0;

      for (const b of pos.bins) {
        const mb = market.binMap.get(b.binId);
        const share = BigInt(b.shareRaw || '0');
        const extSupply = mb ? BigInt(mb.liquiditySupplyRaw || '0') : 0n;

        if (share > 0n && mb && extSupply > 0n) {
          // Protocol-accurate 128-bit proportional principal + fee growth accrual
          const totalSupply = extSupply + share;
          const pxRaw = (share * (BigInt(mb.amountXRaw) + BigInt(b.amountXRaw))) / totalSupply;
          const pyRaw = (share * (BigInt(mb.amountYRaw) + BigInt(b.amountYRaw))) / totalSupply;
          b.currentX = rawToHuman(pxRaw, market.decimalsX);
          b.currentY = rawToHuman(pyRaw, market.decimalsY);

          const dGx = BigInt(mb.feeXPerTokenRaw) - BigInt(b.checkpointFeeXRaw);
          const dGy = BigInt(mb.feeYPerTokenRaw) - BigInt(b.checkpointFeeYRaw);
          if (dGx > 0n) {
            const fx = ((share >> 64n) * dGx) >> 64n;
            pos.unclaimedFeeX += rawToHuman(fx, market.decimalsX);
            b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
          }
          if (dGy > 0n) {
            const fy = ((share >> 64n) * dGy) >> 64n;
            pos.unclaimedFeeY += rawToHuman(fy, market.decimalsY);
            b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
          }
        } else {
          // Virtual limit-bin conversion at exact Q64 bin price when pool bin had 0 external supply
          const valQuote = b.yHuman + b.xHuman * b.price;
          if (market.activeId < b.binId) {
            b.currentX = valQuote / b.price;
            b.currentY = 0;
          } else if (market.activeId > b.binId) {
            b.currentX = 0;
            b.currentY = valQuote;
          } else {
            b.currentX = valQuote / 2 / b.price;
            b.currentY = valQuote / 2;
          }
        }

        const nowSide = b.binId < market.activeId ? 'BID' : b.binId > market.activeId ? 'ASK' : 'ACTIVE';
        if (b.lastActiveSide && b.lastActiveSide !== nowSide) {
          // Active Bin crossed this user's LP bin! Credit swap fee if virtual bin & log passive fill
          const binNotional = b.currentY + b.currentX * market.activePrice;
          if (share === 0n && binNotional > 0) {
            const earnedQuoteFee = binNotional * rateFloat * 0.95;
            pos.unclaimedFeeY += earnedQuoteFee;
          }
          passiveFills.unshift({
            id: `fill-${market.slot}-${pos.id.slice(0, 6)}-${b.binId}`,
            time: market.receivedAt,
            slot: market.slot,
            positionId: pos.id,
            binId: b.binId,
            direction: nowSide === 'ASK' ? 'BID_FILLED_TO_TOKEN' : 'ASK_FILLED_TO_SOL',
            price: b.price,
            notionalQuote: binNotional
          });
          if (passiveFills.length > 40) passiveFills.length = 40;
        }
        b.lastActiveSide = nowSide;
        curX += b.currentX;
        curY += b.currentY;
      }

      pos.currentX = curX;
      pos.currentY = curY;
      pos.inRange = market.activeId >= pos.lowerBinId && market.activeId <= pos.upperBinId;
      pos.currentValueQuote =
        curY + curX * market.activePrice + pos.unclaimedFeeY + pos.unclaimedFeeX * market.activePrice;
      pos.pnlQuote = pos.currentValueQuote + pos.claimedFeeQuote - pos.initialValueQuote;
    }
  }

  function portfolioSummary(market) {
    const p = market?.activePrice ?? 0;
    const spotBaseValue = wallet.base * p;
    const unrealizedSpotPnl =
      wallet.base > 0 && wallet.avgEntryPrice > 0 ? wallet.base * (p - wallet.avgEntryPrice) : 0;
    const openLps = lpPositions.filter(x => x.status === 'OPEN');
    const lpValueQuote = openLps.reduce((s, x) => s + (x.currentValueQuote || 0), 0);
    const lpUnclaimedFeeQuote = openLps.reduce(
      (s, x) => s + x.unclaimedFeeY + x.unclaimedFeeX * p,
      0
    );
    const humanNav = wallet.quote + spotBaseValue + lpValueQuote;
    // HODL baseline holds the initial Quote (SOL/USDC) capital
    const hodlNav = initialCapital;

    return {
      initialCapital,
      quoteSymbol: market?.quoteSymbol ?? 'SOL',
      walletQuote: wallet.quote,
      walletBase: wallet.base,
      avgEntryPrice: wallet.avgEntryPrice,
      spotValueQuote: spotBaseValue,
      unrealizedSpotPnlQuote: unrealizedSpotPnl,
      realizedPnlQuote: wallet.realizedPnlQuote,
      totalFeesPaidQuote: wallet.totalFeesPaidQuote,
      openLpCount: openLps.length,
      lpValueQuote,
      lpUnclaimedFeeQuote,
      humanNav,
      humanPnlQuote: humanNav - initialCapital,
      humanPnlPct: ((humanNav - initialCapital) / initialCapital) * 100,
      aiNav: aiLatest.navQuote,
      aiPnlQuote: aiLatest.navQuote - initialCapital,
      hodlNav,
      humanVsAiQuote: humanNav - aiLatest.navQuote
    };
  }

  function onMarketSnapshot(market) {
    if (!market) return null;
    if (pool && pool !== market.pool) {
      reset(market, initialCapital);
      return getPublicState(market);
    }
    if (!pool) {
      pool = market.pool;
      openingPrice = market.activePrice;
    }

    const isNewSlot = !prevMarket || market.slot > prevMarket.slot;
    const interSlot = isNewSlot ? inferInterSlotActivity(prevMarket, market) : [];
    if (interSlot.length) {
      liveTape = [...interSlot, ...liveTape].slice(0, 50);
    }

    settleLpPositions(market);
    if (isNewSlot || !aiSession) {
      stepAiEngine(market, interSlot);
      const summary = portfolioSummary(market);
      const lastPt = equityCurve[equityCurve.length - 1];
      if (!lastPt || lastPt.slot !== market.slot) {
        equityCurve.push({
          time: market.receivedAt,
          slot: market.slot,
          price: market.activePrice,
          humanNav: summary.humanNav,
          aiNav: summary.aiNav,
          hodlNav: summary.hodlNav
        });
        if (equityCurve.length > 240) equityCurve.shift();
      }
    }
    prevMarket = market;
    return getPublicState(market);
  }

  function recordEquityTick(market) {
    if (!market) return;
    const summary = portfolioSummary(market);
    equityCurve.push({
      time: Date.now(),
      slot: market.slot,
      price: market.activePrice,
      humanNav: summary.humanNav,
      aiNav: summary.aiNav,
      hodlNav: summary.hodlNav
    });
    if (equityCurve.length > 240) equityCurve.shift();
  }

  function executeSpot(market, {side, amountIn, slippageBps = 50, traderWallet = walletAddress}) {
    const q = quoteSpotSwap(market, {side, amountIn, slippageBps, walletAddress: traderWallet});
    if (!q.feasible) throw new Error(q.reason || '模拟报价不可行');

    const netFee = q.xray.estimatedNetworkFeeSol;
    if (side === 'BUY') {
      if (q.amountInUsed + netFee > wallet.quote + 1e-9) {
        throw new Error(`虚拟 ${market.quoteSymbol} 余额不足（当前可用 ${wallet.quote.toFixed(4)}）`);
      }
      const prevCost = wallet.base * wallet.avgEntryPrice;
      const newCost = prevCost + q.amountInUsed;
      wallet.quote = Math.max(0, wallet.quote - q.amountInUsed - netFee);
      wallet.base += q.amountOut;
      wallet.avgEntryPrice = wallet.base > 0 ? newCost / wallet.base : 0;
    } else {
      if (q.amountInUsed > wallet.base + 1e-9) {
        throw new Error(`虚拟代币持仓不足（当前可用 ${wallet.base.toFixed(4)}）`);
      }
      const costBasis = q.amountInUsed * wallet.avgEntryPrice;
      const realized = q.amountOut - costBasis;
      wallet.realizedPnlQuote += realized;
      wallet.base = Math.max(0, wallet.base - q.amountInUsed);
      wallet.quote = Math.max(0, wallet.quote + q.amountOut - netFee);
      if (wallet.base <= 1e-9) {
        wallet.base = 0;
        wallet.avgEntryPrice = 0;
      }
    }
    wallet.totalFeesPaidQuote += q.feeInQuote + netFee;

    const receipt = {
      id: `rx-${randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      slot: market.slot,
      type: side === 'BUY' ? 'SPOT_BUY' : 'SPOT_SELL',
      summary:
        side === 'BUY'
          ? `模拟买入 ${q.amountOut.toLocaleString('en-US', {maximumFractionDigits: 2})} 枚 · 耗资 ${q.amountInUsed.toFixed(4)} ${market.quoteSymbol}`
          : `模拟卖出 ${q.amountInUsed.toLocaleString('en-US', {maximumFractionDigits: 2})} 枚 · 收回 ${q.amountOut.toFixed(4)} ${market.quoteSymbol}`,
      executionPrice: q.executionPrice,
      priceImpactBps: q.priceImpactBps,
      feeInQuote: q.feeInQuote,
      binsCrossed: q.binsCrossed,
      sweptBins: q.sweptBins,
      xray: q.xray
    };
    receipts.unshift(receipt);
    if (receipts.length > 60) receipts.length = 60;
    recordEquityTick(market);
    return {receipt, state: getPublicState(market)};
  }

  function executeLpOpen(market, params) {
    const q = quoteLpDeposit(market, {...params, walletAddress: params.traderWallet ?? walletAddress});
    if (!q.feasible) throw new Error(q.reason || 'LP 区间挂单不可行');

    const totalSolNeeded = q.deployedY + (q.autoSwapQuote?.swappedSol ?? 0) + q.xray.estimatedNetworkFeeSol;
    const directTokenNeeded = q.autoSwapQuote ? Math.max(0, q.deployedX - q.autoSwapQuote.receivedToken) : q.deployedX;

    if (totalSolNeeded > wallet.quote + 1e-9) {
      throw new Error(`虚拟 ${market.quoteSymbol} 余额不足（需 ${totalSolNeeded.toFixed(4)}，可用 ${wallet.quote.toFixed(4)}）`);
    }
    if (directTokenNeeded > wallet.base + 1e-6) {
      throw new Error(`虚拟代币余额不足（需 ${directTokenNeeded.toFixed(2)}，可用 ${wallet.base.toFixed(2)}，可开启「自动兑换配平」）`);
    }

    wallet.quote = Math.max(0, wallet.quote - totalSolNeeded);
    wallet.base = Math.max(0, wallet.base - directTokenNeeded);
    wallet.totalFeesPaidQuote += q.xray.estimatedNetworkFeeSol + (q.autoSwapQuote?.feeInQuote ?? 0);

    const posId = `lp-${randomUUID().slice(0, 8)}`;
    const xray = buildLpOpenXray({
      market,
      walletAddress: params.traderWallet ?? walletAddress,
      positionId: posId,
      lowerBinId: q.lowerBinId,
      upperBinId: q.upperBinId,
      amountXRaw: q.amountXRaw,
      amountYRaw: q.amountYRaw,
      binRows: q.bins,
      slippageBps: params.slippageBps ?? 100
    });

    const pos = {
      id: posId,
      positionPubkey: xray.positionPubkey,
      openedAt: Date.now(),
      openedSlot: market.slot,
      status: 'OPEN',
      shape: q.shape,
      lowerBinId: q.lowerBinId,
      upperBinId: q.upperBinId,
      binCount: q.binCount,
      initialX: q.deployedX,
      initialY: q.deployedY,
      initialValueQuote: q.deployedValueQuote + (q.autoSwapQuote?.feeInQuote ?? 0),
      currentX: q.deployedX,
      currentY: q.deployedY,
      currentValueQuote: q.deployedValueQuote,
      unclaimedFeeX: 0,
      unclaimedFeeY: 0,
      claimedFeeQuote: 0,
      pnlQuote: -(q.autoSwapQuote?.feeInQuote ?? 0),
      inRange: market.activeId >= q.lowerBinId && market.activeId <= q.upperBinId,
      bins: q.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman}))
    };
    lpPositions.unshift(pos);

    const receipt = {
      id: `rx-${randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      slot: market.slot,
      type: 'LP_OPEN',
      summary: `模拟建仓 LP [${q.lowerBinId} ~ ${q.upperBinId}] (${q.shape.toUpperCase()}) · 估值 ${q.deployedValueQuote.toFixed(4)} ${market.quoteSymbol}`,
      executionPrice: market.activePrice,
      priceImpactBps: q.autoSwapQuote?.priceImpactBps ?? 0,
      feeInQuote: q.xray.estimatedNetworkFeeSol + (q.autoSwapQuote?.feeInQuote ?? 0),
      binsCrossed: q.binCount,
      xray
    };
    receipts.unshift(receipt);
    settleLpPositions(market);
    recordEquityTick(market);
    return {receipt, position: pos, state: getPublicState(market)};
  }

  function executeLpClose(market, {positionId, fraction = 1, autoSellToken = false, traderWallet = walletAddress}) {
    const pos = lpPositions.find(p => p.id === positionId && p.status === 'OPEN');
    if (!pos) throw new Error('未找到对应的活跃模拟 LP 仓位');

    settleLpPositions(market);
    const frac = Math.max(0.1, Math.min(1, Number(fraction) || 1));
    const bps = Math.round(frac * 10000);

    const withdrawX = pos.currentX * frac + pos.unclaimedFeeX;
    const withdrawY = pos.currentY * frac + pos.unclaimedFeeY;
    const claimedFeeNowQuote = pos.unclaimedFeeY + pos.unclaimedFeeX * market.activePrice;

    const xray = buildLpCloseXray({
      market,
      walletAddress: traderWallet,
      positionId: pos.id,
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      bpsToRemove: bps
    });

    wallet.quote = Math.max(0, wallet.quote + withdrawY - xray.estimatedNetworkFeeSol);
    wallet.totalFeesPaidQuote += xray.estimatedNetworkFeeSol;
    pos.claimedFeeQuote += claimedFeeNowQuote;
    pos.unclaimedFeeX = 0;
    pos.unclaimedFeeY = 0;

    let autoSoldSol = 0;
    if (withdrawX > 0) {
      if (autoSellToken) {
        const sq = quoteSpotSwap(market, {side: 'SELL', amountIn: withdrawX, slippageBps: 100, walletAddress: traderWallet});
        if (sq.feasible) {
          autoSoldSol = sq.amountOut;
          wallet.quote += sq.amountOut;
          wallet.totalFeesPaidQuote += sq.feeInQuote;
        } else {
          wallet.base += withdrawX;
        }
      } else {
        const prevCost = wallet.base * wallet.avgEntryPrice;
        wallet.base += withdrawX;
        wallet.avgEntryPrice = wallet.base > 0 ? (prevCost + withdrawX * market.activePrice) / wallet.base : 0;
      }
    }

    if (bps >= 10000) {
      pos.status = 'CLOSED';
      pos.closedAt = Date.now();
      pos.currentX = 0;
      pos.currentY = 0;
      pos.currentValueQuote = 0;
    } else {
      const keep = 1 - frac;
      pos.initialValueQuote *= keep;
      for (const b of pos.bins) {
        b.shareRaw = ((BigInt(b.shareRaw || '0') * BigInt(10000 - bps)) / 10000n).toString();
        b.xHuman *= keep;
        b.yHuman *= keep;
        b.currentX *= keep;
        b.currentY *= keep;
      }
      settleLpPositions(market);
    }

    const receipt = {
      id: `rx-${randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      slot: market.slot,
      type: bps >= 10000 ? 'LP_CLOSE' : 'LP_REDUCE',
      summary:
        bps >= 10000
          ? `模拟撤池平仓 [${pos.lowerBinId} ~ ${pos.upperBinId}] · 收回 ${(withdrawY + autoSoldSol).toFixed(4)} ${market.quoteSymbol}` +
            (!autoSellToken && withdrawX > 0 ? ` + ${withdrawX.toFixed(2)} 枚代币` : '')
          : `模拟减仓 ${Math.round(frac * 100)}% [${pos.lowerBinId} ~ ${pos.upperBinId}]`,
      executionPrice: market.activePrice,
      priceImpactBps: 0,
      feeInQuote: xray.estimatedNetworkFeeSol,
      binsCrossed: pos.binCount,
      xray
    };
    receipts.unshift(receipt);
    recordEquityTick(market);
    return {receipt, state: getPublicState(market)};
  }

  function executeLpClaim(market, {positionId, traderWallet = walletAddress}) {
    const pos = lpPositions.find(p => p.id === positionId && p.status === 'OPEN');
    if (!pos) throw new Error('未找到对应的活跃模拟 LP 仓位');
    settleLpPositions(market);
    const feeX = pos.unclaimedFeeX;
    const feeY = pos.unclaimedFeeY;
    const feeVal = feeY + feeX * market.activePrice;
    if (feeVal <= 0) throw new Error('当前仓位暂无待领取的累积手续费');

    const xray = buildLpCloseXray({
      market,
      walletAddress: traderWallet,
      positionId: pos.id,
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      bpsToRemove: 0
    });

    wallet.quote = Math.max(0, wallet.quote + feeY - xray.estimatedNetworkFeeSol);
    if (feeX > 0) {
      const prevCost = wallet.base * wallet.avgEntryPrice;
      wallet.base += feeX;
      wallet.avgEntryPrice = wallet.base > 0 ? (prevCost + feeX * market.activePrice) / wallet.base : 0;
    }
    pos.claimedFeeQuote += feeVal;
    pos.unclaimedFeeX = 0;
    pos.unclaimedFeeY = 0;

    const receipt = {
      id: `rx-${randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      slot: market.slot,
      type: 'LP_CLAIM',
      summary: `模拟领取手续费 · +${feeVal.toFixed(6)} ${market.quoteSymbol} 等值`,
      executionPrice: market.activePrice,
      priceImpactBps: 0,
      feeInQuote: xray.estimatedNetworkFeeSol,
      binsCrossed: 0,
      xray
    };
    receipts.unshift(receipt);
    recordEquityTick(market);
    return {receipt, state: getPublicState(market)};
  }

  function getPublicState(market) {
    return {
      pool: market?.pool ?? pool,
      portfolio: portfolioSummary(market),
      openPositions: lpPositions.filter(p => p.status === 'OPEN'),
      closedPositions: lpPositions.filter(p => p.status === 'CLOSED').slice(0, 15),
      receipts: receipts.slice(0, 30),
      passiveFills: passiveFills.slice(0, 20),
      liveTape: liveTape.slice(0, 30),
      aiCopilot: aiLatest,
      equityCurve
    };
  }

  return {
    reset,
    onMarketSnapshot,
    executeSpot,
    executeLpOpen,
    executeLpClose,
    executeLpClaim,
    getPublicState
  };
}
