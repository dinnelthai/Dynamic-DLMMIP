import test from 'node:test';
import assert from 'node:assert/strict';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {
  WSOL_MINT,
  MIN_BID_BINS,
  MAX_BID_BINS,
  DECISION_SIGNALS,
  COINTEGRATED_MAJOR_MINTS,
  DEFAULT_POLICY_CONFIG,
  classifyLiveAssetTier,
  screenLiveCandidate,
  checkMarketSafety,
  computeSlotSeriesFeatures,
  solveKilledOuStoppingBvp,
  measurePureSolBidExternalLiquiditySol,
  computePureSolBidEvDaily,
  countDecodedBidBins,
  optimizePureSolBidWidth,
  computeWaterfillWeights,
  computeDynamicPositionSizeSol,
  evaluateEntryDecision,
  evaluatePositionDecision,
  createPositiveEvPolicyEngine
} from './positive-ev-policy.mjs';
import {quoteLpDeposit, rawToHuman} from '../cockpit/simulator-core.mjs';

const WBTC_MINT = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const STONK_MINT = new PublicKey(Buffer.alloc(32, 0x31)).toBase58();
const FRESH_MINT = new PublicKey(Buffer.alloc(32, 0x32)).toBase58();
const FAKE_WBTC_MINT = new PublicKey(Buffer.alloc(32, 0x33)).toBase58();

function makeSyntheticMarket({
  poolSeed = 1,
  mintX = STONK_MINT,
  mintY = WSOL_MINT,
  decimalsX = 6,
  decimalsY = 9,
  binStep = 20,
  baseFeeBps = 20,
  activeId = 1000,
  slot = 300000000,
  receivedAt = 1700000000000,
  bidDepthPerBinSol = 5.5,
  askDepthPerBinSol = 5.5,
  decodedHalfSpan = 35,
  decodedBelowOnly = null,
  feeXGrowthByBin = null,
  feeYGrowthByBin = null,
  token2022Flags = {}
} = {}) {
  const pool = new PublicKey(Buffer.alloc(32, poolSeed)).toBase58();
  const binMap = new Map();
  const nearbyBins = [];
  const loOff = decodedBelowOnly != null ? -decodedBelowOnly : -decodedHalfSpan;
  const hiOff = decodedHalfSpan;

  let totalPoolX = 0;
  let totalPoolY = 0;

  for (let off = loOff; off <= hiOff; off++) {
    const binId = activeId + off;
    const pq = K.qPrice(binId, BigInt(binStep));
    const price = (Number(pq) / Number(K.Q)) * 10 ** (decimalsX - decimalsY);
    const yH = binId <= activeId ? bidDepthPerBinSol : 0;
    const xH = binId >= activeId ? askDepthPerBinSol / price : 0;
    const ax = BigInt(Math.round(xH * 10 ** decimalsX));
    const ay = BigInt(Math.round(yH * 10 ** decimalsY));
    const liq = ay * K.Q + ax * pq;
    const feeXPerTokenRaw = feeXGrowthByBin?.get(binId) ?? '0';
    const feeYPerTokenRaw = feeYGrowthByBin?.get(binId) ?? '0';
    const row = {
      binId,
      priceQ64Raw: pq.toString(),
      price,
      amountXRaw: ax.toString(),
      amountYRaw: ay.toString(),
      xHuman: xH,
      yHuman: yH,
      valueInQuote: yH + xH * price,
      liquiditySupplyRaw: liq.toString(),
      feeXPerTokenRaw,
      feeYPerTokenRaw
    };
    binMap.set(binId, row);
    nearbyBins.push(row);
    totalPoolX += xH;
    totalPoolY += yH;
  }

  const activeBin = binMap.get(activeId);
  let exitDepthQuote = 0;
  for (let k = 0; k <= 10; k++) {
    exitDepthQuote += binMap.get(activeId - k)?.yHuman ?? 0;
  }

  return {
    pool,
    slot,
    receivedAt,
    mintX,
    mintY,
    vaultX: new PublicKey(Buffer.alloc(32, (poolSeed + 64) & 0xff)).toBase58(),
    vaultY: new PublicKey(Buffer.alloc(32, (poolSeed + 128) & 0xff)).toBase58(),
    decimalsX,
    decimalsY,
    binStep,
    activeId,
    activePrice: activeBin.price,
    activePriceQ64Raw: activeBin.priceQ64Raw,
    feeParams: {
      baseFactor: 10000,
      baseFeePowerFactor: 0,
      variableFeeControl: 0,
      volatilityAccumulator: 0,
      protocolShare: 500,
      baseFeeBps,
      variableFeeBps: 0,
      totalFeeBps: baseFeeBps,
      feeRateRaw: String(baseFeeBps * 100000)
    },
    totalPoolX,
    totalPoolY,
    exitDepthQuote,
    nearbyBins,
    binMap,
    transferFeeBpsX: 0,
    hasTransferHookX: false,
    hasPermanentDelegateX: false,
    isNonTransferableX: false,
    hasFreezeAuthorityX: false,
    ...token2022Flags
  };
}

function makeConsolidationSeries(basePrice, {amplitude = 0.004, count = 16, dtMs = 300000, startSlot = 300000000, startTs = 1700000000000} = {}) {
  // Strongly mean-reverting alternating consolidation: VR(4) << 0.80, efficiency << 0.35
  const pattern = [0, 1, -0.8, 0.9, -1.0, 0.7, -0.9, 0.8, -0.7, 0.9, -0.8, 0.6, -0.7, 0.8, -0.5, 0.3];
  const out = [];
  for (let i = 0; i < count; i++) {
    const mult = 1 + amplitude * pattern[i % pattern.length];
    out.push({
      slot: startSlot + i * 750,
      price: basePrice * mult,
      tsMs: startTs + i * dtMs
    });
  }
  return out;
}

function makeTrendingSeries(basePrice, {stepPct = -0.006, count = 16, dtMs = 300000, startSlot = 300000000, startTs = 1700000000000} = {}) {
  const out = [];
  let px = basePrice;
  for (let i = 0; i < count; i++) {
    out.push({
      slot: startSlot + i * 750,
      price: px,
      tsMs: startTs + i * dtMs
    });
    px *= (1 + stepPct);
  }
  return out;
}

test('classifyLiveAssetTier and screenLiveCandidate enforce Section 0 universe & anti-spoof rules', () => {
  // 1. Canonical WBTC/SOL COINTEGRATED_MAJOR admitted
  assert.equal(COINTEGRATED_MAJOR_MINTS.has(WBTC_MINT), true);
  assert.equal(
    classifyLiveAssetTier({symbolX: 'WBTC', mintX: WBTC_MINT, tvl: 230000, binStep: 5, holders: 120000, marketCap: 90e9}),
    'COINTEGRATED_MAJOR'
  );

  // 2. Spoofed "WBTC" with unknown mint and low MC must NOT be COINTEGRATED_MAJOR
  assert.notEqual(
    classifyLiveAssetTier({symbolX: 'WBTC', mintX: FAKE_WBTC_MINT, tvl: 50000, binStep: 5, holders: 300, marketCap: 500000}),
    'COINTEGRATED_MAJOR'
  );

  // 3. Mature STONK/SOL MEME_VETERAN admitted
  assert.equal(
    classifyLiveAssetTier({symbolX: 'STONK', mintX: STONK_MINT, tvl: 160000, binStep: 20, holders: 18000, marketCap: 18e6}),
    'MEME_VETERAN'
  );

  // 4. Stablecoins (USDC/SOL, USDT/SOL) strictly rejected as NON_MEME
  const usdcScreen = screenLiveCandidate({
    address: new PublicKey(Buffer.alloc(32, 0x41)).toBase58(),
    token_x: {address: USDC_MINT, symbol: 'USDC', decimals: 6, holders: 1000000, market_cap: 50e9},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 5000000,
    volume: {'24h': 10000000},
    fees: {'24h': 5000},
    bin_step: 4
  });
  assert.equal(usdcScreen.admitted, false);
  assert.equal(usdcScreen.rejectCode, 'STABLE_OR_EXCLUDED_ASSET');

  // 5. Reverse or non-SOL quote pools (SOL/USDC) strictly rejected
  const solUsdcScreen = screenLiveCandidate({
    address: new PublicKey(Buffer.alloc(32, 0x42)).toBase58(),
    token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, holders: 1000000, market_cap: 80e9},
    token_y: {address: USDC_MINT, symbol: 'USDC', decimals: 6},
    tvl: 5000000,
    volume: {'24h': 10000000},
    fees: {'24h': 5000},
    bin_step: 4
  });
  assert.equal(solUsdcScreen.admitted, false);
  assert.equal(solUsdcScreen.rejectCode, 'NON_SOL_QUOTE_BLOCKED');

  // 6. New meme waterfall (MEME_FRESH) strictly rejected
  const freshScreen = screenLiveCandidate({
    address: new PublicKey(Buffer.alloc(32, 0x43)).toBase58(),
    token_x: {address: FRESH_MINT, symbol: 'NEWDOG', decimals: 6, holders: 850, market_cap: 450000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 45000,
    volume: {'24h': 500000},
    fees: {'24h': 4000},
    bin_step: 50
  });
  assert.equal(freshScreen.admitted, false);
  assert.equal(freshScreen.rejectCode, 'MEME_FRESH_BLOCKED');
});

test('admits STONK/SOL (MEME_VETERAN) and WBTC/SOL (COINTEGRATED_MAJOR) consolidating pools with pure-SOL SPOT bid plan <= 24 bins', () => {
  // STONK/SOL sparse active band (5.5 SOL/bin, 20bps step, healthy fees)
  const stonkMkt = makeSyntheticMarket({
    poolSeed: 11,
    mintX: STONK_MINT,
    binStep: 20,
    baseFeeBps: 20,
    activeId: -500,
    bidDepthPerBinSol: 5.5,
    askDepthPerBinSol: 5.5
  });
  const stonkCand = {
    pool: stonkMkt.pool,
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 165000,
    vol24h: 1200000,
    fees24h: 2400,
    fees30m: 52,
    binStep: 20,
    baseFeePct: 0.20,
    varFeePct: 0,
    holders: 24000,
    marketCap: 22000000
  };
  const stonkSamples = makeConsolidationSeries(stonkMkt.activePrice, {amplitude: 0.003, count: 16});
  const stonkDec = evaluateEntryDecision({
    cand: stonkCand,
    market: stonkMkt,
    priceSamples: stonkSamples,
    allocSol: 1.0
  });

  assert.equal(stonkDec.signal, DECISION_SIGNALS.OPEN_PURE_SOL_BID);
  assert.equal(stonkDec.admitted, true);
  assert.equal(stonkDec.assetTier, 'MEME_VETERAN');
  assert.equal(stonkDec.plan.shape, 'spot');
  assert.equal(stonkDec.plan.amountX, 0);
  assert.equal(stonkDec.plan.amountXRaw, '0');
  assert.equal(stonkDec.plan.entrySwapSlippageSol, 0);
  assert.equal(stonkDec.plan.autoBalance, false);
  assert.equal(stonkDec.plan.askRecoveryAllowed, false);
  assert.equal(stonkDec.plan.perpHedgeAllowed, false);
  assert.equal(stonkDec.plan.upperBinId, stonkMkt.activeId - 1);
  assert.equal(stonkDec.plan.lowerBinId, stonkMkt.activeId - stonkDec.plan.binCount);
  assert.ok(stonkDec.plan.binCount >= 8 && stonkDec.plan.binCount <= MAX_BID_BINS, 'default width floor is 8 bins');
  assert.ok(stonkDec.ev.netEvDailyPct > 0);
  assert.ok(stonkDec.features.vr4 <= 0.80);
  assert.ok(stonkDec.features.efficiency <= 0.35);

  // WBTC/SOL cointegrated major (5bps step, 3bps baseFee, tight low-vol consolidation)
  const wbtcMkt = makeSyntheticMarket({
    poolSeed: 12,
    mintX: WBTC_MINT,
    decimalsX: 8,
    binStep: 5,
    baseFeeBps: 3,
    activeId: 1200,
    bidDepthPerBinSol: 18,
    askDepthPerBinSol: 18
  });
  const wbtcCand = {
    pool: wbtcMkt.pool,
    mintX: WBTC_MINT,
    mintY: WSOL_MINT,
    symbolX: 'WBTC',
    tvl: 240000,
    vol24h: 5500000,
    fees24h: 1650,
    fees30m: 35,
    binStep: 5,
    baseFeePct: 0.03,
    varFeePct: 0,
    holders: 120000,
    marketCap: 95000000000
  };
  const wbtcSamples = makeConsolidationSeries(wbtcMkt.activePrice, {amplitude: 0.0008, count: 16});
  // Default policy: WBTC/SOL (fee 0.03% / binStep 0.05% = 0.6) is structurally rejected by the fee/binStep gate.
  const wbtcGated = evaluateEntryDecision({
    cand: wbtcCand,
    market: wbtcMkt,
    priceSamples: wbtcSamples,
    allocSol: 1.0
  });
  assert.equal(wbtcGated.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(wbtcGated.rejectCode, 'FEE_TO_BINSTEP_TOO_LOW');

  // With the structural gate disabled, the EV / width engine still produces a valid pure-SOL plan.
  const wbtcDec = evaluateEntryDecision({
    cand: wbtcCand,
    market: wbtcMkt,
    priceSamples: wbtcSamples,
    allocSol: 1.0,
    config: {minFeeToBinStepRatio: 0}
  });

  assert.equal(wbtcDec.signal, DECISION_SIGNALS.OPEN_PURE_SOL_BID);
  assert.equal(wbtcDec.admitted, true);
  assert.equal(wbtcDec.assetTier, 'COINTEGRATED_MAJOR');
  assert.equal(wbtcDec.plan.amountX, 0);
  assert.equal(wbtcDec.plan.upperBinId, wbtcMkt.activeId - 1);
  assert.ok(wbtcDec.plan.binCount >= MIN_BID_BINS && wbtcDec.plan.binCount <= MAX_BID_BINS);
  assert.ok(wbtcDec.ev.netEvDailyPct > 0);
});

test('rejects JUP/SOL crowded active-band LVR trap (NO_LP) and rejects trending/high-VR4 markets', () => {
  // Crowded JUP/SOL 80bps pool (350 SOL per bin -> severe fee dilution vs LVR)
  const jupMkt = makeSyntheticMarket({
    poolSeed: 13,
    mintX: JUP_MINT,
    decimalsX: 6,
    binStep: 80,
    baseFeeBps: 15,
    activeId: -200,
    bidDepthPerBinSol: 350,
    askDepthPerBinSol: 350
  });
  const jupCand = {
    pool: jupMkt.pool,
    mintX: JUP_MINT,
    mintY: WSOL_MINT,
    symbolX: 'JUP',
    tvl: 1800000,
    vol24h: 220000,
    fees24h: 330,
    fees30m: 6,
    binStep: 80,
    baseFeePct: 0.15,
    varFeePct: 0,
    holders: 250000,
    marketCap: 1500000000
  };
  const jupSamples = makeConsolidationSeries(jupMkt.activePrice, {amplitude: 0.015, count: 16});
  // Default: fee 0.15% / binStep 0.80% = 0.19 is rejected structurally before EV.
  const jupGated = evaluateEntryDecision({cand: jupCand, market: jupMkt, priceSamples: jupSamples, allocSol: 1.0});
  assert.equal(jupGated.rejectCode, 'FEE_TO_BINSTEP_TOO_LOW');
  const jupDec = evaluateEntryDecision({
    cand: jupCand,
    market: jupMkt,
    priceSamples: jupSamples,
    allocSol: 1.0,
    config: {minFeeToBinStepRatio: 0}
  });

  assert.equal(jupDec.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(jupDec.admitted, false);
  assert.equal(jupDec.rejectCode, 'NEGATIVE_EV_NO_LP');
  assert.ok(jupDec.ev.netEvDailyPct < 0);

  // Trending market on STONK/SOL -> rejected by VR(4) / path efficiency gate
  const stonkMkt = makeSyntheticMarket({poolSeed: 14, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100});
  const stonkCand = {
    pool: stonkMkt.pool,
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 180000,
    vol24h: 1500000,
    fees24h: 3000,
    binStep: 20,
    baseFeePct: 0.20,
    holders: 20000,
    marketCap: 25000000
  };
  const trendSamples = makeTrendingSeries(stonkMkt.activePrice, {stepPct: 0.005, count: 16});
  const trendFeat = computeSlotSeriesFeatures(trendSamples);
  assert.ok(trendFeat.vr4 > 0.80 || trendFeat.efficiency > 0.35);
  const trendDec = evaluateEntryDecision({
    cand: stonkCand,
    market: stonkMkt,
    priceSamples: trendSamples,
    allocSol: 1.0
  });
  assert.equal(trendDec.signal, DECISION_SIGNALS.NO_LP);
  assert.ok(['VR4_NON_CONSOLIDATING', 'EFFICIENCY_TRENDING'].includes(trendDec.rejectCode));
});

test('enforces strict 4 <= binCount <= 24 cap and decoded market.binMap boundary constraint', () => {
  const mktFull = makeSyntheticMarket({poolSeed: 15, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 3, activeId: 500, decodedHalfSpan: 40});
  const cand = {
    pool: mktFull.pool,
    mintX: WBTC_MINT,
    mintY: WSOL_MINT,
    symbolX: 'WBTC',
    assetTier: 'COINTEGRATED_MAJOR',
    tvl: 220000,
    vol24h: 3500000,
    fees24h: 1100,
    binStep: 5,
    baseFeePct: 0.03,
    holders: 100000,
    marketCap: 90e9
  };

  // Even if caller requests maxBidBins=50, policy MUST clamp strictly to <= 24
  const optClamped = optimizePureSolBidWidth({
    cand,
    market: mktFull,
    sigma1h: 0.004,
    vr4: 0.55,
    kappa1h: 2.2,
    allocSol: 1.0,
    config: {maxBidBins: 50}
  });
  assert.equal(optClamped.feasible, true);
  assert.ok(optClamped.bestBins >= 4 && optClamped.bestBins <= 24);

  // Market with only 10 decoded bid bins below activeId must cap search at <= 10
  const mktPartial = makeSyntheticMarket({poolSeed: 16, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 3, activeId: 500, decodedBelowOnly: 10});
  const optPartial = optimizePureSolBidWidth({
    cand,
    market: mktPartial,
    sigma1h: 0.004,
    vr4: 0.55,
    kappa1h: 2.2,
    allocSol: 1.0
  });
  assert.equal(optPartial.decodedBidBins, 10);
  assert.ok(optPartial.bestBins <= 10);

  // Market with only 3 decoded bid bins (< 4 minimum) MUST be rejected
  const mktTooShort = makeSyntheticMarket({poolSeed: 17, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 3, activeId: 500, decodedBelowOnly: 3});
  const optTooShort = optimizePureSolBidWidth({
    cand,
    market: mktTooShort,
    sigma1h: 0.004,
    vr4: 0.55,
    kappa1h: 2.2,
    allocSol: 1.0
  });
  assert.equal(optTooShort.feasible, false);
  assert.equal(optTooShort.rejectCode, 'INSUFFICIENT_DECODED_BID_BINS');
});

test('emits exact position lifecycle signals: HOLD_IN_RANGE -> HARVEST_BOUNCE_PURE_SOL and STOP_LOSS_BREAKDOWN', () => {
  const mkt = makeSyntheticMarket({poolSeed: 18, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100});
  const consSamples = makeConsolidationSeries(mkt.activePrice, {amplitude: 0.004, count: 14});

  // 1. Right after opening: activeId = 100, wall = [88..99], 100% SOL, 0 fills/fees -> MUST HOLD_IN_RANGE (no premature harvest!)
  const justOpened = {lowerBinId: 88, upperBinId: 99, amountX: 0, amountY: 1.0, feeX: 0, feeY: 0, allocatedSol: 1.0, hadFill: false};
  const dOpen = evaluatePositionDecision({position: justOpened, market: mkt, priceSamples: consSamples});
  assert.equal(dOpen.signal, DECISION_SIGNALS.HOLD_IN_RANGE);

  // 2. Price dips inside wall: activeId = 95, partial Token X inventory -> HOLD_IN_RANGE
  const mktDip = makeSyntheticMarket({poolSeed: 18, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 95});
  const inDip = {lowerBinId: 88, upperBinId: 99, amountX: 400, amountY: 0.5, feeX: 0, feeY: 0.002, allocatedSol: 1.0, hadFill: true};
  const dDip = evaluatePositionDecision({position: inDip, market: mktDip, priceSamples: consSamples});
  assert.equal(dDip.signal, DECISION_SIGNALS.HOLD_IN_RANGE);

  // 3. Price bounces back above upperBinId (activeId = 100 > 99) & 100% converted back to pure SOL with fees -> HARVEST_BOUNCE_PURE_SOL
  const bounced = {lowerBinId: 88, upperBinId: 99, amountX: 0, amountY: 1.004, feeX: 0, feeY: 0.003, allocatedSol: 1.0, hadFill: true};
  const dBounce = evaluatePositionDecision({position: bounced, market: mkt, priceSamples: consSamples});
  assert.equal(dBounce.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dBounce.trigger, 'BOUNCE_PURE_SOL_LOCK');

  // 4. Price breaks below lowerBinId (activeId = 87 < 88) -> IMMEDIATE STOP_LOSS_BREAKDOWN
  const mktBreak = makeSyntheticMarket({poolSeed: 18, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 87});
  const brokenPos = {lowerBinId: 88, upperBinId: 99, amountX: 980, amountY: 0, feeX: 1, feeY: 0.001, allocatedSol: 1.0, hadFill: true};
  const dBreak = evaluatePositionDecision({position: brokenPos, market: mktBreak, priceSamples: consSamples});
  assert.equal(dBreak.signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
  assert.equal(dBreak.urgency, 'IMMEDIATE');
  assert.equal(dBreak.trigger, 'LOWER_BOUND_BREAKDOWN');

  // 5. Toxic 30s flow while still in-range -> IMMEDIATE STOP_LOSS_BREAKDOWN
  const dToxic = evaluatePositionDecision({
    position: inDip,
    market: mktDip,
    priceSamples: consSamples,
    toxicFlow: {toxicBid: true, bidMarkoutCount: 4, bidMarkoutBps: -62.5}
  });
  assert.equal(dToxic.signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
  assert.equal(dToxic.trigger, 'TOXIC_FLOW_30S');
});

test('stateful createPositiveEvPolicyEngine tracks on-chain slot series, 30s toxic accumulator markout, and range-touch bounce harvest', () => {
  const engine = createPositiveEvPolicyEngine({minPriceSamples: 9, markoutHorizonMs: 30000, toxicMarkoutMinSamples: 3, toxicMarkoutBps: 35});
  const baseTs = 1700000000000;
  const stonkCand = {
    pool: new PublicKey(Buffer.alloc(32, 22)).toBase58(),
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 170000,
    vol24h: 1400000,
    fees24h: 2800,
    fees30m: 60,
    binStep: 20,
    baseFeePct: 0.20,
    holders: 25000,
    marketCap: 25000000
  };

  // Feed 12 oscillating slot snapshots (no HTTP candles!)
  const offsets = [0, 1, -1, 1, -1, 0, 1, -1, 1, -1, 0, 0];
  let lastMkt = null;
  for (let i = 0; i < offsets.length; i++) {
    lastMkt = makeSyntheticMarket({
      poolSeed: 22,
      mintX: STONK_MINT,
      binStep: 20,
      baseFeeBps: 20,
      activeId: 100 + offsets[i],
      slot: 400000 + i * 750,
      receivedAt: baseTs + i * 300000,
      bidDepthPerBinSol: 5.5,
      askDepthPerBinSol: 5.5
    });
    engine.observeMarket(lastMkt);
  }

  // Flat evaluation should emit OPEN_PURE_SOL_BID
  const openDecision = engine.evaluatePool({cand: stonkCand, market: lastMkt, allocSol: 1.0});
  assert.equal(openDecision.signal, DECISION_SIGNALS.OPEN_PURE_SOL_BID);
  const {lowerBinId, upperBinId} = openDecision.plan;

  // Dip into range -> HOLD_IN_RANGE (engine records range touch)
  const dipMkt = makeSyntheticMarket({
    poolSeed: 22,
    mintX: STONK_MINT,
    binStep: 20,
    baseFeeBps: 20,
    activeId: upperBinId - 1,
    slot: 420000,
    receivedAt: baseTs + 13 * 300000,
    bidDepthPerBinSol: 5.5,
    askDepthPerBinSol: 5.5
  });
  const holdDec = engine.evaluatePool({
    cand: stonkCand,
    market: dipMkt,
    position: {address: 'pos-1', lowerBinId, upperBinId, amountX: 0.3 / dipMkt.activePrice, amountY: 0.7, feeX: 0, feeY: 0.001, allocatedSol: 1.0}
  });
  assert.equal(holdDec.signal, DECISION_SIGNALS.HOLD_IN_RANGE);

  // Bounce back above upperBinId with 100% pure SOL -> HARVEST_BOUNCE_PURE_SOL
  const bounceMkt = makeSyntheticMarket({
    poolSeed: 22,
    mintX: STONK_MINT,
    binStep: 20,
    baseFeeBps: 20,
    activeId: upperBinId + 1,
    slot: 421000,
    receivedAt: baseTs + 14 * 300000,
    bidDepthPerBinSol: 5.5,
    askDepthPerBinSol: 5.5
  });
  const harvestDec = engine.evaluatePool({
    cand: stonkCand,
    market: bounceMkt,
    position: {address: 'pos-1', lowerBinId, upperBinId, amountX: 0, amountY: 1.002, feeX: 0, feeY: 0.002, allocatedSol: 1.0}
  });
  assert.equal(harvestDec.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);

  // Now simulate 3 toxic SELL accumulator events followed by -80bps price drops after 35s
  const toxEngine = createPositiveEvPolicyEngine({minPriceSamples: 9, markoutHorizonMs: 30000, toxicMarkoutMinSamples: 3, toxicMarkoutBps: 35});
  let slot = 500000;
  let ts = baseTs;
  let aid = 200;
  let feeXAcc = 0n;
  const seed = 23;
  // Seed 10 quiet observations first
  for (let i = 0; i < 10; i++) {
    toxEngine.observeMarket(makeSyntheticMarket({poolSeed: seed, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: aid + (i % 2 === 0 ? 0 : 1), slot: (slot += 50), receivedAt: (ts += 5000)}));
  }
  // 3 sell fee-accumulator increments followed by immediate adverse drop > 35bps
  for (let k = 0; k < 3; k++) {
    feeXAcc += 1n << 128n;
    const feeMap = new Map([[aid, feeXAcc.toString()]]);
    toxEngine.observeMarket(makeSyntheticMarket({poolSeed: seed, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: aid, slot: (slot += 50), receivedAt: (ts += 5000), feeXGrowthByBin: feeMap}));
    aid -= 4; // -80bps drop
    toxEngine.observeMarket(makeSyntheticMarket({poolSeed: seed, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: aid, slot: (slot += 90), receivedAt: (ts += 35000), feeXGrowthByBin: feeMap}));
  }
  const toxState = toxEngine.getPoolState(new PublicKey(Buffer.alloc(32, seed)).toBase58());
  assert.equal(toxState.toxicFlow.toxicBid, true);
  assert.ok(toxState.toxicFlow.bidMarkoutBps < -35);
});

test('Token-2022 unsafe extensions (TransferHook / FreezeAuthority / TransferFee > 100bps) are blocked', () => {
  const stonkCand = {
    pool: new PublicKey(Buffer.alloc(32, 31)).toBase58(),
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 180000,
    vol24h: 1400000,
    fees24h: 2800,
    binStep: 20,
    baseFeePct: 0.20,
    holders: 25000,
    marketCap: 25000000
  };
  const hookMkt = makeSyntheticMarket({poolSeed: 31, mintX: STONK_MINT, token2022Flags: {hasTransferHookX: true}});
  const samples = makeConsolidationSeries(hookMkt.activePrice, {amplitude: 0.004, count: 14});
  const decHook = evaluateEntryDecision({cand: stonkCand, market: hookMkt, priceSamples: samples, allocSol: 1.0});
  assert.equal(decHook.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(decHook.rejectCode, 'TOKEN_2022_TRANSFER_HOOK');

  const feeMkt = makeSyntheticMarket({poolSeed: 31, mintX: STONK_MINT, token2022Flags: {transferFeeBpsX: 250}});
  const decFee = evaluateEntryDecision({cand: stonkCand, market: feeMkt, priceSamples: samples, allocSol: 1.0});
  assert.equal(decFee.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(decFee.rejectCode, 'TOKEN_2022_TRANSFER_FEE_TOO_HIGH');
});

test('Feynman-Kac BVP solver and external liquidity measurement satisfy monotonicity & bounds', () => {
  const stop = solveKilledOuStoppingBvp({W: 0.032, sigma1h: 0.016, kappa1h: 1.9, lamBreak1h: 0.14});
  assert.ok(stop.eTau > 0.02);
  assert.ok(stop.eTauInBid > 0 && stop.eTauInBid <= stop.eTau);
  assert.ok(stop.pUp >= 0 && stop.pUp <= 1);
  assert.ok(stop.pDn >= 0 && stop.pDn <= 1);
  assert.ok(Math.abs(stop.pUp + stop.pDn + stop.pReg - 1) < 1e-9);

  const mkt = makeSyntheticMarket({poolSeed: 40, bidDepthPerBinSol: 7.5, activeId: 200});
  const ext = measurePureSolBidExternalLiquiditySol(mkt, 12);
  assert.equal(ext.complete, true);
  assert.equal(ext.observedBins, 12);
  assert.ok(Math.abs(ext.totalSol - 90) < 1e-6);

  const ev = computePureSolBidEvDaily({
    cand: {assetTier: 'MEME_VETERAN', tvl: 160000, fees24h: 2400},
    market: mkt,
    binCount: 12,
    sigma1h: 0.015,
    vr4: 0.65,
    kappa1h: 1.8,
    allocSol: 1.0
  });
  assert.equal(ev.decodedBandComplete, true);
  assert.ok(Number.isFinite(ev.netEvDailyPct));
});

test('P0-4: empty-binMap WS ticks preserve full-binMap baseline for 30s toxic flow, throttle WS sampling, and guard flat quantized v1===0', () => {
  const baseTs = 1700000000000;
  const seed = 41;
  const pool = new PublicKey(Buffer.alloc(32, seed)).toBase58();
  const toxEngine = createPositiveEvPolicyEngine({
    minPriceSamples: 9,
    minSampleIntervalMs: 5000,
    markoutHorizonMs: 30000,
    toxicMarkoutMinSamples: 3,
    toxicMarkoutBps: 35
  });

  // 1. Throttle rapid 400ms WS ticks so 16-sample regime window cannot collapse into 6s
  let slot = 600000;
  let ts = baseTs;
  for (let i = 0; i < 15; i++) {
    toxEngine.observeMarket({
      pool,
      slot: slot + i,
      receivedAt: ts + i * 400, // 400ms ticks within 5s bucket!
      activeId: 200 - (i % 2),
      activePrice: 0.001 * (1 - 0.002 * (i % 2)),
      binMap: new Map()
    });
  }
  // 15 ticks over 5.6s -> at most 2 samples (t=0 bucket + t=5200ms bucket), NOT 15!
  const throttledCount = toxEngine.getPoolState(pool).sampleCount;
  assert.ok(throttledCount <= 2, `expected <=2 throttled samples over 5.6s, got ${throttledCount}`);

  // 2. Interleave empty-binMap WS updates between full-binMap heartbeat snapshots -> 30s toxic flow MUST STILL FIRE!
  let aid = 200;
  let feeXAcc = 0n;
  ts += 10000;
  slot += 100;
  // Seed initial full-binMap snapshot
  toxEngine.observeMarket(makeSyntheticMarket({poolSeed: seed, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: aid, slot, receivedAt: ts}));
  for (let k = 0; k < 3; k++) {
    // Interleaved empty-binMap WS tick right before fee accumulator snapshot
    toxEngine.observeMarket({
      pool,
      slot: (slot += 5),
      receivedAt: (ts += 500),
      activeId: aid,
      activePrice: makeSyntheticMarket({poolSeed: seed, binStep: 20, activeId: aid}).activePrice,
      binMap: new Map()
    });
    feeXAcc += 1n << 128n;
    const feeMap = new Map([[aid, feeXAcc.toString()]]);
    toxEngine.observeMarket(makeSyntheticMarket({poolSeed: seed, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: aid, slot: (slot += 40), receivedAt: (ts += 5000), feeXGrowthByBin: feeMap}));
    // Interleaved empty-binMap WS drop tick after 35s settles markout
    aid -= 4; // -80bps adverse drop
    const droppedPx = makeSyntheticMarket({poolSeed: seed, binStep: 20, activeId: aid}).activePrice;
    toxEngine.observeMarket({
      pool,
      slot: (slot += 90),
      receivedAt: (ts += 35000),
      activeId: aid,
      activePrice: droppedPx,
      binMap: new Map()
    });
  }
  const st = toxEngine.getPoolState(pool);
  assert.equal(st.toxicFlow.toxicBid, true, '30s toxic flow MUST still fire despite interleaved empty-binMap WS ticks');
  assert.ok(st.toxicFlow.bidMarkoutBps < -35);

  // 3. Flat quantized series (v1 === 0 across 12 samples) must NOT fake consolidation or admit entry
  const flatSamples = Array.from({length: 12}, (_, i) => ({
    slot: 700000 + i * 25,
    price: 0.0025,
    tsMs: baseTs + i * 10000
  }));
  const flatFeat = computeSlotSeriesFeatures(flatSamples);
  assert.equal(flatFeat.flatQuantized, true);
  assert.equal(flatFeat.isConsolidating, false);
  assert.equal(flatFeat.vr4, 1.0);

  const mkt = makeSyntheticMarket({poolSeed: 42, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100});
  const cand = {
    pool: mkt.pool,
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 165000,
    vol24h: 1200000,
    fees24h: 2400,
    binStep: 20,
    baseFeePct: 0.20,
    holders: 24000,
    marketCap: 22000000
  };
  const flatDec = evaluateEntryDecision({cand, market: mkt, priceSamples: flatSamples, allocSol: 1.0});
  assert.equal(flatDec.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(flatDec.rejectCode, 'FLAT_QUANTIZED_PRICE_SERIES');
});

test('P1-3 & P1-5: uses live token_y.price solUsd for EV calibration and stops bid-bin scan at synthetic padded bins', () => {
  // P1-3: screenLiveCandidate extracts solUsd from token_y.price and computePureSolBidEvDaily scales feeDaily accordingly
  const poolAddr = new PublicKey(Buffer.alloc(32, 43)).toBase58();
  const screened = screenLiveCandidate({
    address: poolAddr,
    token_x: {address: STONK_MINT, symbol: 'STONK', decimals: 6, holders: 18000, market_cap: 18e6},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 57.4},
    tvl: 160000,
    volume: {'24h': 1000000},
    fees: {'24h': 1800},
    bin_step: 20,
    base_fee_pct: 0.20
  });
  assert.equal(screened.admitted, true);
  assert.equal(screened.solUsd, 57.4);

  const mkt = makeSyntheticMarket({poolSeed: 43, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 200, bidDepthPerBinSol: 8});
  const evLiveSol = computePureSolBidEvDaily({cand: screened, market: mkt, binCount: 10, sigma1h: 0.015, vr4: 0.65, kappa1h: 1.8, allocSol: 1.0});
  const evFallback180 = computePureSolBidEvDaily({cand: {...screened, solUsd: 0}, market: mkt, binCount: 10, sigma1h: 0.015, vr4: 0.65, kappa1h: 1.8, allocSol: 1.0});
  const ratio = evLiveSol.feeDailyPct / evFallback180.feeDailyPct;
  assert.ok(Math.abs(ratio - (180 / 57.4)) < 1e-6, `expected feeDaily ratio ~${(180 / 57.4).toFixed(3)}, got ${ratio.toFixed(3)}`);

  // P1-5: Mark bins below activeId - 6 as synthetic: true (uninitialized adjacent BinArray) -> must stop at 6 bins!
  const synthMkt = makeSyntheticMarket({poolSeed: 44, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 200, decodedHalfSpan: 45});
  for (let off = -45; off <= -7; off++) {
    const row = synthMkt.binMap.get(200 + off);
    if (row) synthMkt.binMap.set(200 + off, {...row, amountXRaw: '0', amountYRaw: '0', xHuman: 0, yHuman: 0, valueInQuote: 0, synthetic: true});
  }
  assert.equal(countDecodedBidBins(synthMkt, 24), 6);
  const ext10 = measurePureSolBidExternalLiquiditySol(synthMkt, 10);
  assert.equal(ext10.complete, false);
  assert.equal(ext10.observedBins, 6);
  const opt = optimizePureSolBidWidth({cand: screened, market: synthMkt, sigma1h: 0.012, vr4: 0.65, kappa1h: 1.8, allocSol: 1.0});
  assert.equal(opt.decodedBidBins, 6);
  assert.ok(opt.bestBins <= 6);
});

test('P0-1 & P1-6: isPureSol gates strictly on principal (ignores unclaimed feeX) and canonical major mints enforce $75K TVL floor', () => {
  // P0-1: On collect_fee_mode==0 pools, dipped-and-bounced position has amountX=0 but feeX worth 0.005 SOL.
  // isPureSol MUST still be true so HARVEST_BOUNCE_PURE_SOL fires!
  const mkt = makeSyntheticMarket({poolSeed: 51, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100});
  const consSamples = makeConsolidationSeries(mkt.activePrice, {amplitude: 0.004, count: 14});
  const feeXWorth5mSol = 0.005 / mkt.activePrice;

  const bouncedWithFeeX = {
    lowerBinId: 88,
    upperBinId: 99,
    amountX: 0,
    amountY: 1.0,
    feeX: feeXWorth5mSol,
    feeY: 0,
    allocatedSol: 1.0,
    hadFill: true
  };
  const dBounce = evaluatePositionDecision({position: bouncedWithFeeX, market: mkt, priceSamples: consSamples});
  assert.equal(dBounce.positionSummary.isPureSol, true, 'isPureSol must depend strictly on principal amountX, not unclaimed feeX');
  assert.equal(dBounce.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dBounce.trigger, 'BOUNCE_PURE_SOL_LOCK');

  // Upward drift reclaim also fires with unclaimed feeX > 0 when principal amountX === 0
  const mktDrift = makeSyntheticMarket({poolSeed: 51, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 106});
  const driftedWithFeeX = {
    lowerBinId: 88,
    upperBinId: 99,
    amountX: 0,
    amountY: 1.0,
    feeX: feeXWorth5mSol,
    feeY: 0,
    allocatedSol: 1.0,
    hadFill: false
  };
  const dDrift = evaluatePositionDecision({position: driftedWithFeeX, market: mktDrift, priceSamples: consSamples});
  assert.equal(dDrift.positionSummary.isPureSol, true);
  assert.equal(dDrift.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dDrift.trigger, 'BOUNCE_PURE_SOL_LOCK');

  // If principal amountX IS non-zero (worth 0.05 SOL), isPureSol must remain false
  const stillHoldingPrincipalX = {
    lowerBinId: 88,
    upperBinId: 99,
    amountX: 0.05 / mkt.activePrice,
    amountY: 0.95,
    feeX: feeXWorth5mSol,
    feeY: 0,
    allocatedSol: 1.0,
    hadFill: true
  };
  const dHold = evaluatePositionDecision({position: stillHoldingPrincipalX, market: mkt, priceSamples: consSamples});
  assert.equal(dHold.positionSummary.isPureSol, false);
  assert.equal(dHold.signal, DECISION_SIGNALS.HOLD_IN_RANGE);

  // P1-6: Canonical major mint (WBTC/JUP) with tiny secondary pool TVL ($500 or $50,000 < $75,000) MUST be rejected!
  assert.notEqual(
    classifyLiveAssetTier({symbolX: 'WBTC', mintX: WBTC_MINT, tvl: 500, binStep: 10, holders: 120000, marketCap: 90e9}),
    'COINTEGRATED_MAJOR'
  );
  assert.notEqual(
    classifyLiveAssetTier({symbolX: 'JUP', mintX: JUP_MINT, tvl: 74999, binStep: 10, holders: 250000, marketCap: 1.5e9}),
    'COINTEGRATED_MAJOR'
  );
  assert.equal(
    classifyLiveAssetTier({symbolX: 'JUP', mintX: JUP_MINT, tvl: 75000, binStep: 10, holders: 250000, marketCap: 1.5e9}),
    'COINTEGRATED_MAJOR'
  );

  const tinyWbtcPool = screenLiveCandidate({
    address: new PublicKey(Buffer.alloc(32, 0x52)).toBase58(),
    token_x: {address: WBTC_MINT, symbol: 'WBTC', decimals: 8, holders: 120000, market_cap: 90e9},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 1200,
    volume: {'24h': 15000},
    fees: {'24h': 120},
    bin_step: 10,
    base_fee_pct: 0.1
  });
  assert.equal(tinyWbtcPool.admitted, false, 'tiny $1.2K secondary WBTC/SOL pool must NOT pass screenLiveCandidate');
});

test('P2-3: rejects farmed pools (has_farm=true in screenLiveCandidate and active non-default reward_infos in checkMarketSafety)', () => {
  const farmedPool = screenLiveCandidate({
    address: new PublicKey(Buffer.alloc(32, 0x61)).toBase58(),
    token_x: {address: STONK_MINT, symbol: 'STONK', decimals: 6, holders: 20000, market_cap: 20e6},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 180000,
    volume: {'24h': 1500000},
    fees: {'24h': 3000},
    bin_step: 20,
    base_fee_pct: 0.20,
    has_farm: true
  });
  assert.equal(farmedPool.admitted, false);
  assert.equal(farmedPool.rejectCode, 'FARMED_POOL_BLOCKED');

  const rewardMint = new PublicKey(Buffer.alloc(32, 0x62)).toBase58();
  const baseMkt = makeSyntheticMarket({poolSeed: 61, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100});
  const nowMs = 1_750_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  // Active non-default reward mint (future duration end) -> rejected
  const activeFarmSafety = checkMarketSafety({
    ...baseMkt,
    reward_infos: [
      {mint: PublicKey.default.toBase58(), reward_rate: '0', reward_duration_end: 0},
      {mint: rewardMint, reward_rate: '5000', reward_duration_end: nowSec + 3600}
    ]
  }, {nowMs});
  assert.equal(activeFarmSafety.ok, false);
  assert.equal(activeFarmSafety.rejectCode, 'FARMED_POOL_BLOCKED');

  // Non-default reward mint without schedule fields -> rejected
  const activeFarmNoSched = checkMarketSafety({
    ...baseMkt,
    reward_infos: [{mint: rewardMint}]
  }, {nowMs});
  assert.equal(activeFarmNoSched.ok, false);
  assert.equal(activeFarmNoSched.rejectCode, 'FARMED_POOL_BLOCKED');

  // Default pubkey or expired reward farm -> allowed
  const cleanSafety = checkMarketSafety({
    ...baseMkt,
    reward_infos: [
      {mint: PublicKey.default.toBase58(), reward_rate: '0', reward_duration_end: 0},
      {mint: rewardMint, reward_rate: '5000', reward_duration_end: nowSec - 60}
    ]
  }, {nowMs});
  assert.equal(cleanSafety.ok, true);

  // P2-4: LbPair.status !== 0 must be rejected with POOL_DISABLED
  const disabledSafety = checkMarketSafety({...baseMkt, poolStatus: 1}, {nowMs});
  assert.equal(disabledSafety.ok, false);
  assert.equal(disabledSafety.rejectCode, 'POOL_DISABLED');
  const enabledSafety = checkMarketSafety({...baseMkt, poolStatus: 0}, {nowMs});
  assert.equal(enabledSafety.ok, true);
});

test('P0-1: narrow 4-bin wall does not inflate fee capture and medium-horizon noisy falling knife is blocked (DOWNTREND_BLOCKED)', () => {
  // 1. Narrow 4-bin EV calibration: 4-bin fee capture must scale down with nBins / visitedSpanBins
  //    so narrow 4-bin walls cannot claim 60%+ of whole-pool fees on sparse pools.
  const stonkMkt = makeSyntheticMarket({
    poolSeed: 71,
    mintX: STONK_MINT,
    binStep: 20,
    baseFeeBps: 20,
    activeId: -3414,
    bidDepthPerBinSol: 5.5,
    askDepthPerBinSol: 5.5
  });
  const stonkCand = {
    pool: stonkMkt.pool,
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    assetTier: 'MEME_VETERAN',
    tvl: 165000,
    vol24h: 1200000,
    fees24h: 2400,
    fees30m: 52,
    binStep: 20,
    baseFeePct: 0.20,
    varFeePct: 0,
    holders: 24000,
    marketCap: 22000000
  };
  const ev4 = computePureSolBidEvDaily({
    cand: stonkCand,
    market: stonkMkt,
    binCount: 4,
    sigma1h: 0.02,
    vr4: 0.65,
    kappa1h: 1.5,
    allocSol: 1.0
  });
  const ev12 = computePureSolBidEvDaily({
    cand: stonkCand,
    market: stonkMkt,
    binCount: 12,
    sigma1h: 0.02,
    vr4: 0.65,
    kappa1h: 1.5,
    allocSol: 1.0
  });
  assert.ok(ev4.feeDailyPct < 10, `4-bin feeDailyPct (${ev4.feeDailyPct.toFixed(2)}%/d) must not inflate to 20-30%/d`);
  assert.ok(ev12.netEvDailyPct > ev4.netEvDailyPct, '12-bin width should outperform overly narrow 4-bin wall under moderate vol');

  // 2. Noisy falling knife over 30 samples (10s interval = 5 min) dropping ~4% with small zigzags
  //    so the last 16 samples alone look choppy, yet the full retained window is a sustained downtrend.
  const knifeSamples = [];
  let px = stonkMkt.activePrice;
  for (let i = 0; i < 30; i++) {
    const zig = i % 2 === 0 ? -0.0038 : 0.0012;
    px *= (1 + zig);
    knifeSamples.push({
      slot: 300000000 + i * 25,
      price: px,
      tsMs: 1700000000000 + i * 10000
    });
  }
  const knifeFeat = computeSlotSeriesFeatures(knifeSamples);
  assert.equal(knifeFeat.downtrendBlocked, true);
  assert.ok(knifeFeat.windowNetTrend <= -0.025);
  assert.equal(knifeFeat.isConsolidating, false);

  const knifeDec = evaluateEntryDecision({
    cand: stonkCand,
    market: stonkMkt,
    priceSamples: knifeSamples,
    allocSol: 1.0
  });
  assert.equal(knifeDec.signal, DECISION_SIGNALS.NO_LP);
  assert.equal(knifeDec.admitted, false);
  assert.equal(knifeDec.rejectCode, 'DOWNTREND_BLOCKED');

  // 3. Cold-start falling knife at sample 10 (9..23 range) must also be blocked immediately once ready
  const earlyKnife = [];
  let epx = stonkMkt.activePrice;
  for (let i = 0; i < 10; i++) {
    earlyKnife.push({slot: 300100000 + i * 25, price: epx, tsMs: 1700100000000 + i * 10000});
    epx *= (1 + (i % 2 === 0 ? -0.012 : 0.004));
  }
  const earlyFeat = computeSlotSeriesFeatures(earlyKnife);
  assert.equal(earlyFeat.ready, true);
  assert.equal(earlyFeat.downtrendBlocked, true, 'DOWNTREND_BLOCKED must activate as soon as feat.ready at sample >= 9');

  // 4. Stale sample gap (> maxSampleGapMs) resets priceSamples in observeMarket & slices in computeSlotSeriesFeatures
  const gapEngine = createPositiveEvPolicyEngine({minPriceSamples: 4, minSampleIntervalMs: 0, maxSampleGapMs: 120_000});
  let gTs = 1700200000000;
  let gSlot = 300200000;
  for (let i = 0; i < 6; i++) {
    gapEngine.observeMarket(makeSyntheticMarket({poolSeed: 72, mintX: STONK_MINT, activeId: -500 + (i % 2), slot: (gSlot += 25), receivedAt: (gTs += 10_000)}));
  }
  assert.equal(gapEngine.getPoolState(makeSyntheticMarket({poolSeed: 72}).pool).sampleCount, 6);
  // 25-minute gap -> must reset to 1 fresh sample (not ready)
  const afterGap = gapEngine.observeMarket(makeSyntheticMarket({poolSeed: 72, mintX: STONK_MINT, activeId: -500, slot: (gSlot += 3750), receivedAt: (gTs += 25 * 60_000)}));
  assert.equal(afterGap.features.sampleCount, 1);
  assert.equal(afterGap.features.ready, false);

  // Defensively slice inside computeSlotSeriesFeatures as well
  const gappedSeries = [
    ...earlyKnife.slice(0, 6),
    {slot: 300500000, price: stonkMkt.activePrice, tsMs: 1700100000000 + 30 * 60_000}
  ];
  const gappedFeat = computeSlotSeriesFeatures(gappedSeries, {maxSampleGapMs: 120_000});
  assert.equal(gappedFeat.sampleCount, 1);
  assert.equal(gappedFeat.ready, false);
});

test('Live-profitability hardening: anti-churn harvest gate, pct-based upward drift, and 30m fee spike cap', () => {
  const mkt = makeSyntheticMarket({poolSeed: 81, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 5, activeId: 100});
  const consSamples = makeConsolidationSeries(mkt.activePrice, {amplitude: 0.002, count: 14});

  // 1. Zero/tiny fee bounce with touchedRange=true MUST HOLD_IN_RANGE (prevents 81% zero-fee churn)
  const tinyFeePos = {
    lowerBinId: 76,
    upperBinId: 99,
    amountX: 0,
    amountY: 1.0,
    feeX: 0,
    feeY: 0.00001, // < 0.0003 SOL minHarvestFeeSol
    allocatedSol: 1.0,
    touchedRange: true,
    hadFill: true
  };
  const dTiny = evaluatePositionDecision({position: tinyFeePos, market: mkt, priceSamples: consSamples});
  assert.equal(dTiny.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'tiny fee < minHarvestFeeSol must not churn');

  // 2. Narrow binStep=5 pool drifting +6 bins (0.30% < 1.2% maxUpwardDriftPct) MUST HOLD_IN_RANGE
  const mktSmallDrift = makeSyntheticMarket({poolSeed: 81, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 5, activeId: 105});
  const dSmallDrift = evaluatePositionDecision({position: tinyFeePos, market: mktSmallDrift, priceSamples: consSamples});
  assert.equal(dSmallDrift.signal, DECISION_SIGNALS.HOLD_IN_RANGE, '0.30% drift on binStep=5 must not trigger upward drift reclaim');

  // 3. Drifting +24 bins (1.20% >= maxUpwardDriftPct and >= max(10, 0.5*24)) triggers UPWARD_DRIFT_PURE_SOL_RECLAIM
  const mktBigDrift = makeSyntheticMarket({poolSeed: 81, mintX: WBTC_MINT, decimalsX: 8, binStep: 5, baseFeeBps: 5, activeId: 123});
  const dBigDrift = evaluatePositionDecision({position: tinyFeePos, market: mktBigDrift, priceSamples: consSamples});
  assert.equal(dBigDrift.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dBigDrift.trigger, 'UPWARD_DRIFT_PURE_SOL_RECLAIM');

  // 4. 30m volume/fee spike (10x normal) MUST NOT inflate feeDailyPct above 24h baseline
  const stonkMkt = makeSyntheticMarket({poolSeed: 82, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: -500, bidDepthPerBinSol: 5.5, askDepthPerBinSol: 5.5});
  const baseCand = {pool: stonkMkt.pool, assetTier: 'MEME_VETERAN', tvl: 165000, fees24h: 2400, fees30m: 50, solUsd: 180};
  const spikeCand = {...baseCand, fees30m: 500}; // 10x 30m spike -> 24000/day annualized
  const evBase = computePureSolBidEvDaily({cand: baseCand, market: stonkMkt, binCount: 16, sigma1h: 0.01, vr4: 0.5, kappa1h: 2.0});
  const evSpike = computePureSolBidEvDaily({cand: spikeCand, market: stonkMkt, binCount: 16, sigma1h: 0.01, vr4: 0.5, kappa1h: 2.0});
  assert.equal(evSpike.feeDailyPct, evBase.feeDailyPct, '30m fee spike must be capped at 24h baseline');

  // 5. Pure-SOL position strictly above upperBinId with stale low amountY MUST NEVER trigger SOL_STOP_LOSS_PCT
  const staleAboveFeePos = {
    lowerBinId: 76,
    upperBinId: 99,
    amountX: 0,
    amountY: 0.4, // stale partial amountY before bounce conversion
    feeX: 0,
    feeY: 0.002,
    allocatedSol: 1.0,
    touchedRange: true
  };
  const dAboveHarvest = evaluatePositionDecision({position: staleAboveFeePos, market: mkt, priceSamples: consSamples});
  assert.equal(dAboveHarvest.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dAboveHarvest.trigger, 'BOUNCE_PURE_SOL_LOCK');

  const staleAboveTinyFeePos = {...staleAboveFeePos, feeY: 0.00005};
  const dAboveHold = evaluatePositionDecision({position: staleAboveTinyFeePos, market: mkt, priceSamples: consSamples});
  assert.equal(dAboveHold.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'stale amountY above upperBinId with tiny fee must hold, not trigger SOL_STOP_LOSS_PCT');
});

test('Structural gates: fee/binStep >= 1.0 admission, 8-bin width floor, and allocation-scaled harvest threshold', () => {
  const base = {
    pool: new PublicKey(Buffer.alloc(32, 0x91)).toBase58(),
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    tvl: 165000,
    vol24h: 1200000,
    fees24h: 2400,
    holders: 24000,
    marketCap: 22000000
  };
  // fee 0.20% / binStep 20bps -> 1.0 admitted; fee 0.10% / binStep 20bps -> 0.5 rejected
  assert.equal(screenLiveCandidate({...base, binStep: 20, baseFeePct: 0.20, varFeePct: 0}).admitted, true);
  const low = screenLiveCandidate({...base, binStep: 20, baseFeePct: 0.10, varFeePct: 0});
  assert.equal(low.admitted, false);
  assert.equal(low.rejectCode, 'FEE_TO_BINSTEP_TOO_LOW');
  // variable (dynamic) fee counts toward the ratio
  assert.equal(screenLiveCandidate({...base, binStep: 20, baseFeePct: 0.10, varFeePct: 0.12}).admitted, true);
  // gate can be disabled explicitly
  assert.equal(screenLiveCandidate({...base, binStep: 20, baseFeePct: 0.10, varFeePct: 0}, {minFeeToBinStepRatio: 0}).admitted, true);

  // Width optimizer never proposes < 8 bins by default
  const mkt = makeSyntheticMarket({poolSeed: 92, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: -500, bidDepthPerBinSol: 5.5, askDepthPerBinSol: 5.5});
  const opt = optimizePureSolBidWidth({cand: {...base, assetTier: 'MEME_VETERAN', fees30m: 52}, market: mkt, sigma1h: 0.01, vr4: 0.5, kappa1h: 2.0});
  assert.ok(opt.candidates.every(c => c.binCount >= 8), 'all evaluated widths must be >= 8 bins');

  // Harvest threshold = max(0.0003, 10bps * allocatedSol): 1 SOL -> 0.001 SOL
  const above = makeSyntheticMarket({poolSeed: 93, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 101});
  const pos = {lowerBinId: 88, upperBinId: 99, amountX: 0, amountY: 1.0, feeX: 0, allocatedSol: 1.0, touchedRange: true};
  const hold = evaluatePositionDecision({position: {...pos, feeY: 0.0006}, market: above});
  assert.equal(hold.signal, DECISION_SIGNALS.HOLD_IN_RANGE, '0.0006 SOL fee < 0.001 threshold on 1 SOL must hold');
  assert.equal(hold.positionSummary.minHarvestFeeSol, 0.001);
  const harvest = evaluatePositionDecision({position: {...pos, feeY: 0.0011}, market: above});
  assert.equal(harvest.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(harvest.trigger, 'BOUNCE_PURE_SOL_LOCK');
  // Small allocation keeps the absolute 0.0003 SOL floor
  const small = evaluatePositionDecision({position: {...pos, amountY: 0.1, allocatedSol: 0.1, feeY: 0.0002}, market: above});
  assert.equal(small.positionSummary.minHarvestFeeSol, 0.0003);
  assert.equal(small.signal, DECISION_SIGNALS.HOLD_IN_RANGE);
});

test('DEFAULT_POLICY_CONFIG remains frozen and exact dd90eb3 live defaults are unchanged', () => {
  assert.equal(Object.isFrozen(DEFAULT_POLICY_CONFIG), true);
  assert.deepEqual(DEFAULT_POLICY_CONFIG, {
    maxVr4: 0.80,
    maxEfficiency: 0.35,
    breakdownVr4: 1.15,
    breakdownEfficiency: 0.58,
    breakdownNetTrend: -0.025,
    stressStepDrop: -0.10,
    stressNetTrend: -0.06,
    minPriceSamples: 9,
    maxPriceSamples: 240,
    downtrendMinSamples: 9,
    downtrendNetTrend: -0.025,
    downtrendDrawdownFromHigh: -0.03,
    minSampleIntervalMs: 5000,
    maxSampleGapMs: 600_000,
    defaultSampleDtSec: 300,
    markoutHorizonMs: 30000,
    markoutRetentionMs: 240000,
    toxicMarkoutBps: 35,
    toxicMarkoutMinSamples: 3,
    minBidBins: 8,
    maxBidBins: MAX_BID_BINS,
    minExitDepthSol: 2.0,
    maxExitImpactBps: 120,
    maxBinSharePct: 25,
    maxTransferFeeBps: 100,
    maxBaseFeePct: 1.2,
    maxDynFeePct: 2.5,
    minFeeToBinStepRatio: 1.0,
    stopLossPct: -2.2,
    pureSolDustSol: 1e-5,
    minHarvestFeeSol: 0.0003,
    minHarvestFeeBps: 10,
    maxUpwardDriftBins: 10,
    maxUpwardDriftPct: 0.012,
    feeCaptureCalibration: 0.75,
    boundaryLossWidthMult: 0.70,
    maxSnapshotAgeMs: 15000,
    requireFreshSnapshot: false,
    solUsdHint: 180,
    estCloseGasSol: 0.0000115,
    estSwapGasSol: 0.0000105,
    minEvMarginMajorDaily: 0.0015,
    minEvMarginVeteranDaily: 0.0020
  });
});

test('Optional calibrated-gate extensions: maxKappa1h, lamBreak1h, and minWidthPct/minWidthSigmaMult floor', () => {
  const mkt = makeSyntheticMarket({poolSeed: 101, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 500, bidDepthPerBinSol: 5.5, askDepthPerBinSol: 5.5});
  const cand = {
    pool: mkt.pool,
    mintX: STONK_MINT,
    mintY: WSOL_MINT,
    symbolX: 'STONK',
    assetTier: 'MEME_VETERAN',
    tvl: 165000,
    vol24h: 1200000,
    fees24h: 2400,
    fees30m: 52,
    binStep: 20,
    baseFeePct: 0.20,
    holders: 24000,
    marketCap: 22000000
  };

  // maxKappa1h caps mean-reversion speed to exact equivalent of passing capped kappa1h directly
  const evCapped = computePureSolBidEvDaily({
    cand, market: mkt, binCount: 12, sigma1h: 0.015, vr4: 0.60, kappa1h: 5.0,
    config: {maxKappa1h: 1.35}
  });
  const evDirect = computePureSolBidEvDaily({
    cand, market: mkt, binCount: 12, sigma1h: 0.015, vr4: 0.60, kappa1h: 1.35
  });
  assert.equal(evCapped.netEvDailyPct, evDirect.netEvDailyPct);
  assert.equal(evCapped.eTauHours, evDirect.eTauHours);

  // lamBreak1h override reduces stopping time and boundary exit probability vs default 0.02
  const evDefaultLam = computePureSolBidEvDaily({cand, market: mkt, binCount: 12, sigma1h: 0.015, vr4: 0.60, kappa1h: 1.35});
  const evHighLam = computePureSolBidEvDaily({
    cand, market: mkt, binCount: 12, sigma1h: 0.015, vr4: 0.60, kappa1h: 1.35,
    config: {lamBreak1h: 0.14}
  });
  const bvpHighLam = solveKilledOuStoppingBvp({W: 12 * 0.002, sigma1h: 0.015, kappa1h: 1.35, lamBreak1h: 0.14});
  assert.ok(evHighLam.eTauHours < evDefaultLam.eTauHours);
  assert.ok(evHighLam.pDn < evDefaultLam.pDn);
  assert.equal(evHighLam.eTauHours, bvpHighLam.eTau);
  assert.equal(evHighLam.pDn, bvpHighLam.pDn);
  assert.notEqual(evHighLam.netEvDailyPct, evDefaultLam.netEvDailyPct);

  // Width floor: W_min = max(3.0%, 2.2 * 0.02) = 4.4% -> ceil(0.044 / 0.002) = 22 bins
  const optFloor = optimizePureSolBidWidth({
    cand, market: mkt, sigma1h: 0.02, vr4: 0.60, kappa1h: 1.35,
    config: {minWidthPct: 0.03, minWidthSigmaMult: 2.2}
  });
  assert.ok(optFloor.candidates.every(c => c.binCount >= 22), 'all evaluated widths must respect 22-bin floor');
  assert.ok(optFloor.bestBins >= 22);

  // Insufficient decoded bins below floor -> rejected cleanly
  const shortMkt = makeSyntheticMarket({poolSeed: 102, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 500, decodedBelowOnly: 16});
  const optShort = optimizePureSolBidWidth({
    cand, market: shortMkt, sigma1h: 0.02, vr4: 0.60, kappa1h: 1.35,
    config: {minWidthPct: 0.03, minWidthSigmaMult: 2.2}
  });
  assert.equal(optShort.feasible, false);
  assert.equal(optShort.rejectCode, 'INSUFFICIENT_DECODED_BID_BINS');
});

test('Optional asymmetric exit & upward-drift extensions: minBounceBins, soft bottom early-exit, upwardDriftMinBinsRatio', () => {
  const mkt = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 100});
  const consSamples = makeConsolidationSeries(mkt.activePrice, {amplitude: 0.003, count: 14});

  // 1. minBounceBins = 2 requires activeId >= upperBinId + 2
  const bouncedPos = {lowerBinId: 80, upperBinId: 99, amountX: 0, amountY: 1.0, feeX: 0, feeY: 0.003, allocatedSol: 1.0, touchedRange: true};
  const mktPlus1 = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 100});
  const mktPlus2 = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 101});
  assert.equal(evaluatePositionDecision({position: bouncedPos, market: mktPlus1, priceSamples: consSamples, config: {minBounceBins: 2}}).signal, DECISION_SIGNALS.HOLD_IN_RANGE);
  const dBounce2 = evaluatePositionDecision({position: bouncedPos, market: mktPlus2, priceSamples: consSamples, config: {minBounceBins: 2}});
  assert.equal(dBounce2.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dBounce2.trigger, 'BOUNCE_PURE_SOL_LOCK');

  // 2. Soft bottom early-exit when Token X share >= 75% and bidMarkoutBps < -20 (while omitted config holds)
  const mktInRange = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 85});
  const heavyXPos = {lowerBinId: 80, upperBinId: 99, amountX: 0.80 / mktInRange.activePrice, amountY: 0.20, feeX: 0, feeY: 0.001, allocatedSol: 1.0};
  const mildToxic = {toxicBid: false, bidMarkoutCount: 3, bidMarkoutBps: -25};
  assert.equal(
    evaluatePositionDecision({position: heavyXPos, market: mktInRange, priceSamples: consSamples, toxicFlow: mildToxic}).signal,
    DECISION_SIGNALS.HOLD_IN_RANGE
  );
  const dSoft = evaluatePositionDecision({
    position: heavyXPos,
    market: mktInRange,
    priceSamples: consSamples,
    toxicFlow: mildToxic,
    config: {softBottomExitTokenShare: 0.75, softBottomExitMarkoutBps: -20}
  });
  assert.equal(dSoft.signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
  assert.equal(dSoft.urgency, 'IMMEDIATE');
  assert.equal(dSoft.trigger, 'SOFT_BOTTOM_EARLY_EXIT');

  // Below 75% Token X share does not trigger soft bottom exit
  const lightXPos = {...heavyXPos, amountX: 0.50 / mktInRange.activePrice, amountY: 0.50};
  assert.equal(
    evaluatePositionDecision({
      position: lightXPos,
      market: mktInRange,
      priceSamples: consSamples,
      toxicFlow: mildToxic,
      config: {softBottomExitTokenShare: 0.75, softBottomExitMarkoutBps: -20}
    }).signal,
    DECISION_SIGNALS.HOLD_IN_RANGE
  );

  // 3. Zero-slippage upward-drift recenter with upwardDriftMinBinsRatio: 0, maxUpwardDriftBins: 4, maxUpwardDriftPct: 0.004
  const pureDriftPos = {lowerBinId: 80, upperBinId: 99, amountX: 0, amountY: 1.0, feeX: 0, feeY: 0, allocatedSol: 1.0};
  const mktDrift3 = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 102});
  const mktDrift4 = makeSyntheticMarket({poolSeed: 103, mintX: STONK_MINT, binStep: 10, baseFeeBps: 10, activeId: 103});
  const driftCfg = {maxUpwardDriftBins: 4, upwardDriftMinBinsRatio: 0, maxUpwardDriftPct: 0.004};
  assert.equal(evaluatePositionDecision({position: pureDriftPos, market: mktDrift3, priceSamples: consSamples, config: driftCfg}).signal, DECISION_SIGNALS.HOLD_IN_RANGE);
  const dDrift4 = evaluatePositionDecision({position: pureDriftPos, market: mktDrift4, priceSamples: consSamples, config: driftCfg});
  assert.equal(dDrift4.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dDrift4.trigger, 'UPWARD_DRIFT_PURE_SOL_RECLAIM');
  // Default config (10 bins / 0.5 ratio / 1.2% pct) stays HOLD_IN_RANGE at +4 bins
  assert.equal(evaluatePositionDecision({position: pureDriftPos, market: mktDrift4, priceSamples: consSamples}).signal, DECISION_SIGNALS.HOLD_IN_RANGE);
});

test('computeWaterfillWeights, WATERFILL entry plan, quoteLpDeposit custom binWeights, and computeDynamicPositionSizeSol', () => {
  const mkt = makeSyntheticMarket({poolSeed: 104, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100, bidDepthPerBinSol: 5.5, askDepthPerBinSol: 5.5});
  // Make mid/upper bins asymmetric in external depth: bin 95 shallow (1.0 SOL), bin 98 deep (8.0 SOL)
  const b95 = mkt.binMap.get(95);
  mkt.binMap.set(95, {...b95, amountYRaw: '1000000000', yHuman: 1.0, valueInQuote: 1.0, liquiditySupplyRaw: (1000000000n * K.Q).toString()});
  const b98 = mkt.binMap.get(98);
  mkt.binMap.set(98, {...b98, amountYRaw: '8000000000', yHuman: 8.0, valueInQuote: 8.0, liquiditySupplyRaw: (8000000000n * K.Q).toString()});

  const wf = computeWaterfillWeights(mkt, 90, 99, 1.0, {bottomBufferFrac: 0.22, bottomWeight: 0, maxBinSharePct: 25});
  assert.equal(wf.size, 10);
  // Bottom 2 bins (floor(10 * 0.22) = 2 -> bins 90, 91) get 0 weight
  assert.equal(wf.get(90), 0);
  assert.equal(wf.get(91), 0);
  // Shallower bin 95 receives strictly higher weight than deep bin 98
  assert.ok(wf.get(95) > wf.get(98));
  // Lumpy external depth must NOT collapse mid bins to 0 weight (floor protects against 3-bin collapse)
  for (let id = 92; id <= 99; id++) {
    assert.ok(wf.get(id) > 0, `mid bin #${id} must keep positive floor weight (got ${wf.get(id)})`);
  }
  const wSum = [...wf.values()].reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(wSum - 1) < 1e-9);

  // Extreme lumpy pool (3 ultra-thin 0.2 SOL bins + 5 deep 20 SOL bins): still spreads across all mid bins & obeys cap
  const lumpyMkt = makeSyntheticMarket({poolSeed: 108, mintX: STONK_MINT, binStep: 20, baseFeeBps: 20, activeId: 100, bidDepthPerBinSol: 20, askDepthPerBinSol: 20});
  for (const thinId of [97, 98, 99]) {
    const b = lumpyMkt.binMap.get(thinId);
    lumpyMkt.binMap.set(thinId, {...b, amountYRaw: '200000000', yHuman: 0.2, valueInQuote: 0.2, liquiditySupplyRaw: (200000000n * K.Q).toString()});
  }
  const wfLumpy = computeWaterfillWeights(lumpyMkt, 90, 99, 1.0, {bottomBufferFrac: 0.22, bottomWeight: 0, maxBinSharePct: 25});
  assert.equal(wfLumpy.get(90), 0);
  assert.equal(wfLumpy.get(91), 0);
  for (let id = 92; id <= 99; id++) {
    assert.ok(wfLumpy.get(id) > 0, `lumpy mid bin #${id} must remain active (got ${wfLumpy.get(id)})`);
  }
  const qLumpy = quoteLpDeposit(lumpyMkt, {lowerBinId: 90, upperBinId: 99, shape: 'waterfill', solAmount: 1.0, autoBalance: false, maxBinSharePct: 25, binWeights: wfLumpy});
  assert.equal(qLumpy.feasible, true);
  assert.equal(qLumpy.bins.length, 8, 'all 8 mid bins receive liquidity instead of collapsing to 3');
  assert.ok(qLumpy.bins.every(b => b.poolSharePct <= 25));

  // evaluateEntryDecision with binWeightMode: 'WATERFILL'
  const cand = {
    pool: mkt.pool, mintX: STONK_MINT, mintY: WSOL_MINT, symbolX: 'STONK',
    tvl: 165000, vol24h: 1200000, fees24h: 2400, fees30m: 52, binStep: 20, baseFeePct: 0.20, holders: 24000, marketCap: 22000000
  };
  const samples = makeConsolidationSeries(mkt.activePrice, {amplitude: 0.003, count: 16});
  const wfDec = evaluateEntryDecision({
    cand, market: mkt, priceSamples: samples, allocSol: 1.0,
    config: {binWeightMode: 'WATERFILL', waterfillConfig: {bottomBufferFrac: 0.22, bottomWeight: 0}}
  });
  assert.equal(wfDec.signal, DECISION_SIGNALS.OPEN_PURE_SOL_BID);
  assert.equal(wfDec.plan.shape, 'waterfill');
  assert.equal(wfDec.plan.perpHedgeAllowed, false);
  assert.equal(wfDec.plan.amountX, 0);
  assert.ok(wfDec.plan.customBinWeights && typeof wfDec.plan.customBinWeights === 'object');

  // quoteLpDeposit accepts Map, plain object, and array aligned with [lo..hi]
  const qMap = quoteLpDeposit(mkt, {lowerBinId: 90, upperBinId: 99, shape: 'waterfill', solAmount: 1.0, autoBalance: false, maxBinSharePct: 25, binWeights: wf});
  const qObj = quoteLpDeposit(mkt, {lowerBinId: 90, upperBinId: 99, shape: 'waterfill', solAmount: 1.0, autoBalance: false, maxBinSharePct: 25, binWeights: Object.fromEntries(wf)});
  const arr = Array.from({length: 10}, (_, i) => wf.get(90 + i));
  const qArr = quoteLpDeposit(mkt, {lowerBinId: 90, upperBinId: 99, shape: 'waterfill', solAmount: 1.0, autoBalance: false, maxBinSharePct: 25, binWeights: arr});
  assert.equal(qMap.feasible, true);
  assert.equal(qMap.shape, 'waterfill');
  assert.equal(qMap.bins.some(b => b.binId === 90 || b.binId === 91), false, 'zero-weight buffer bins must have 0 deposit');
  assert.equal(qMap.amountYRaw, qObj.amountYRaw);
  assert.equal(qMap.amountYRaw, qArr.amountYRaw);
  assert.equal(qMap.deployedY, rawToHuman(BigInt(qMap.amountYRaw), 9));
  assert.ok(qMap.bins.every(b => b.poolSharePct <= 25));

  // Default quoteLpDeposit without binWeights preserves spot shape
  const qDefault = quoteLpDeposit(mkt, {lowerBinId: 90, upperBinId: 99, shape: 'spot', solAmount: 1.0, autoBalance: false});
  assert.equal(qDefault.shape, 'spot');
  assert.equal(qDefault.bins.length, 10);

  // computeDynamicPositionSizeSol: scales 0.5..2.0 SOL and respects crowding cap
  const deepMkt = makeSyntheticMarket({poolSeed: 105, bidDepthPerBinSol: 10, activeId: 100});
  const dynLow = computeDynamicPositionSizeSol({ev: {netEvDailyPct: 2.0}, market: deepMkt, binCount: 10, availSol: 4.5});
  const dynHigh = computeDynamicPositionSizeSol({ev: {netEvDailyPct: 12.0}, market: deepMkt, binCount: 10, availSol: 4.5});
  assert.equal(dynLow.approvedSol, 0.5);
  assert.equal(dynHigh.approvedSol, 2.0);
  assert.equal(dynHigh.cappedByCrowding, false);

  const shallowMkt = makeSyntheticMarket({poolSeed: 106, bidDepthPerBinSol: 0.4, activeId: 100}); // 4 SOL across 10 bins -> ~0.878 SOL cap at 18% crowding
  const dynCrowded = computeDynamicPositionSizeSol({ev: {netEvDailyPct: 12.0}, market: shallowMkt, binCount: 10, availSol: 4.5, maxBinCrowdingPct: 18});
  assert.equal(dynCrowded.cappedByCrowding, true);
  assert.ok(dynCrowded.approvedSol >= 0.5 && dynCrowded.approvedSol < 1.0);

  const ultraShallowMkt = makeSyntheticMarket({poolSeed: 107, bidDepthPerBinSol: 0.1, activeId: 100}); // 1 SOL across 10 bins -> ~0.22 SOL < 0.5 min
  const dynTooShallow = computeDynamicPositionSizeSol({ev: {netEvDailyPct: 12.0}, market: ultraShallowMkt, binCount: 10, availSol: 4.5, minSolPerPosition: 0.5, maxBinCrowdingPct: 18});
  assert.equal(dynTooShallow.approvedSol, 0);
  assert.equal(dynTooShallow.cappedByCrowding, true);
});
