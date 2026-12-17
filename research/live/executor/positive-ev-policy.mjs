import {IntegerKernel as K} from '../../integer.mjs';
import {
  quoteSpotSwap,
  inferInterSlotActivity,
  humanToRaw,
  POSITION_RENT_SOL
} from '../cockpit/simulator-core.mjs';
import {
  COINTEGRATED_MAJOR_MINTS,
  COINTEGRATED_MAJOR_SYMBOLS,
  STABLE_OR_EXCLUDED_MINTS,
  STABLE_OR_EXCLUDED_SYMBOLS
} from '../cockpit/auto-hunter.mjs';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const POLICY_VERSION = 'v4.0-live-pure-sol-positive-ev';
export const ACCOUNTING_STANDARD = 'SOL';

export const MIN_BID_BINS = 4;
export const MAX_BID_BINS = 24;

export const DECISION_SIGNALS = Object.freeze({
  OPEN_PURE_SOL_BID: 'OPEN_PURE_SOL_BID',
  HOLD_IN_RANGE: 'HOLD_IN_RANGE',
  HARVEST_BOUNCE_PURE_SOL: 'HARVEST_BOUNCE_PURE_SOL',
  STOP_LOSS_BREAKDOWN: 'STOP_LOSS_BREAKDOWN',
  NO_LP: 'NO_LP'
});

export const ADMITTED_ASSET_TIERS = Object.freeze(['MEME_VETERAN', 'COINTEGRATED_MAJOR']);
export const ADMITTED_ASSET_TIER_SET = new Set(ADMITTED_ASSET_TIERS);

export const DEFAULT_POLICY_CONFIG = Object.freeze({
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
  // Structural LP edge gate: (base + variable fee %) / (binStep %) must be >= 1.0. For a DLMM bid wall the
  // per-cycle fee income scales with f while the convexity (boundary) loss scales with ~s/2 plus exit swap
  // costs; agent-based simulation shows f/s = 0.6 (e.g. WBTC/SOL bs5 @ 0.03%) is negative EV even with
  // healthy noise flow, and live data confirmed ~0 bps/harvest over 240 WBTC round trips.
  minFeeToBinStepRatio: 1.0,
  stopLossPct: -2.2,
  pureSolDustSol: 1e-5,
  minHarvestFeeSol: 0.0003,
  // Harvest only after fees >= max(minHarvestFeeSol, allocated * minHarvestFeeBps). Simulation: raising the
  // harvest bar keeps EV while halving close/reopen cycles (less gas, fewer empty-open / tx-failure risks).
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

export {
  COINTEGRATED_MAJOR_MINTS,
  COINTEGRATED_MAJOR_SYMBOLS,
  STABLE_OR_EXCLUDED_MINTS,
  STABLE_OR_EXCLUDED_SYMBOLS
};

/**
 * Classify a Token X / SOL pool strictly under live Positive-EV Section 0 rules.
 * Only MEME_VETERAN and COINTEGRATED_MAJOR are admitted; stablecoins and MEME_FRESH are rejected.
 */
export function classifyLiveAssetTier({symbolX, mintX = '', tvl = 0, binStep = 100, holders = 0, marketCap = 0} = {}) {
  const sym = String(symbolX || '').trim().toUpperCase();
  const mint = String(mintX || '').trim();
  const nTvl = Number(tvl) || 0;
  const nBs = Number(binStep ?? 100) || 0;
  const nH = Number(holders) || 0;
  const nMc = Number(marketCap) || 0;

  if (STABLE_OR_EXCLUDED_SYMBOLS.has(sym) || (mint && STABLE_OR_EXCLUDED_MINTS.has(mint))) {
    return 'NON_MEME';
  }

  // Anti-spoof verification for Cointegrated Major:
  // either official Canonical Mint whitelist (with minimum $75K TVL floor) OR (known major symbol + TVL >= $150K + MC >= $100M + holders >= 2000)
  const isCanonicalMajorMint = Boolean(mint && COINTEGRATED_MAJOR_MINTS.has(mint));
  const isVerifiedMajorCap = COINTEGRATED_MAJOR_SYMBOLS.has(sym) && nTvl >= 150000 && nMc >= 100000000 && nH >= 2000;
  if (((isCanonicalMajorMint && nTvl >= 75000) || isVerifiedMajorCap) && nBs >= 4 && nBs <= 80) {
    return 'COINTEGRATED_MAJOR';
  }
  if (COINTEGRATED_MAJOR_SYMBOLS.has(sym) && (isCanonicalMajorMint || nMc >= 100000000)) {
    return 'NON_MEME';
  }

  // Mature veteran meme: TVL >= $75K, (MC >= $5M or TVL >= $300K), holders >= 5000, 15 <= binStep <= 80
  if (nTvl >= 75000 && (nMc >= 5000000 || nTvl >= 300000) && nH >= 5000 && nBs >= 15 && nBs <= 80) {
    return 'MEME_VETERAN';
  }

  return 'MEME_FRESH';
}

/**
 * Screen candidate pool metadata for Section 0 hard admission filters.
 */
export function screenLiveCandidate(rawPool, config = {}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  if (!rawPool || typeof rawPool !== 'object') {
    return {admitted: false, rejectCode: 'INVALID_CANDIDATE', assetTier: 'NON_MEME', reason: 'Missing candidate metadata'};
  }

  const pool = String(rawPool.pool || rawPool.address || '').trim();
  const tx = rawPool.token_x ?? {};
  const ty = rawPool.token_y ?? {};
  const mintX = String(rawPool.mintX || tx.address || '').trim();
  const mintY = String(rawPool.mintY || ty.address || '').trim();
  const symbolX = String(rawPool.symbolX || tx.symbol || pool.slice(0, 6)).trim().slice(0, 18);
  const decimalsX = Number.isFinite(Number(rawPool.decimalsX ?? tx.decimals)) ? Number(rawPool.decimalsX ?? tx.decimals) : 6;
  const tvl = Number(rawPool.tvl) || 0;
  const vol24h = Number(rawPool.vol24h ?? rawPool.volume?.['24h'] ?? rawPool.trade_volume_24h) || 0;
  const fees24h = Number(rawPool.fees24h ?? rawPool.fees?.['24h'] ?? rawPool.fees_24h) || 0;
  const fees30m = Number(rawPool.fees30m ?? rawPool.fees?.['30m']) || 0;
  const binStep = Number(rawPool.binStep ?? rawPool.pool_config?.bin_step ?? rawPool.bin_step) || 0;
  const baseFeePct = Number(rawPool.baseFeePct ?? rawPool.pool_config?.base_fee_pct ?? rawPool.base_fee_pct) || 0;
  const varFeePct = Number(rawPool.varFeePct ?? rawPool.dynamic_fee_pct) || 0;
  const dynFeePct = Number(rawPool.dynFeePct ?? Math.min(100, baseFeePct + varFeePct)) || 0;
  const holders = Number(rawPool.holders ?? tx.holders) || 0;
  const marketCap = Number(rawPool.marketCap ?? rawPool.market_cap ?? tx.market_cap) || 0;
  const solUsd = Number(rawPool.solUsd ?? ty.price) || 0;

  const baseInfo = {
    pool,
    symbolX,
    symbolY: 'SOL',
    mintX,
    mintY,
    decimalsX,
    decimalsY: 9,
    tvl,
    vol24h,
    fees24h,
    fees30m,
    binStep,
    baseFeePct,
    varFeePct,
    dynFeePct,
    holders,
    marketCap,
    solUsd
  };

  if (!pool || !mintX || !mintY) {
    return {admitted: false, rejectCode: 'MISSING_IDENTITY', assetTier: 'NON_MEME', ...baseInfo, reason: 'Pool or token mint identity missing'};
  }
  if (mintY !== WSOL_MINT || mintX === WSOL_MINT) {
    return {admitted: false, rejectCode: 'NON_SOL_QUOTE_BLOCKED', assetTier: 'NON_MEME', ...baseInfo, reason: 'Only */SOL (mintY === WSOL) pools are permitted'};
  }
  if (rawPool.is_blacklisted === true || rawPool.isBlacklisted === true) {
    return {admitted: false, rejectCode: 'BLACKLISTED_POOL', assetTier: 'NON_MEME', ...baseInfo, reason: 'Pool is blacklisted'};
  }
  if (rawPool.has_farm === true || rawPool.hasFarm === true) {
    return {admitted: false, rejectCode: 'FARMED_POOL_BLOCKED', assetTier: 'NON_MEME', ...baseInfo, reason: 'Farmed pool (has_farm=true) is blocked'};
  }
  if (tx.freeze_authority_disabled === false || rawPool.hasFreezeAuthorityX === true) {
    return {admitted: false, rejectCode: 'FREEZE_AUTHORITY_RISK', assetTier: 'NON_MEME', ...baseInfo, reason: 'Token X freeze authority is enabled'};
  }

  const assetTier = classifyLiveAssetTier({symbolX, mintX, tvl, binStep, holders, marketCap});
  if (!ADMITTED_ASSET_TIER_SET.has(assetTier)) {
    const rejectCode = assetTier === 'NON_MEME' ? 'STABLE_OR_EXCLUDED_ASSET' : 'MEME_FRESH_BLOCKED';
    return {
      admitted: false,
      rejectCode,
      assetTier,
      ...baseInfo,
      reason: assetTier === 'NON_MEME'
        ? `Excluded non-target/stablecoin asset (${symbolX})`
        : `MEME_FRESH rejected under live positive-EV policy (${symbolX}, TVL=$${Math.round(tvl)}, MC=$${Math.round(marketCap)}, holders=${holders}, binStep=${binStep})`
    };
  }

  if (vol24h < 2500 || fees24h < 15) {
    return {admitted: false, rejectCode: 'DEAD_FLOW', assetTier, ...baseInfo, reason: `Insufficient 24h flow (vol=$${vol24h.toFixed(0)}, fees=$${fees24h.toFixed(1)})`};
  }
  if (baseFeePct > cfg.maxBaseFeePct || dynFeePct > cfg.maxDynFeePct) {
    return {admitted: false, rejectCode: 'FEE_TOO_HIGH', assetTier, ...baseInfo, reason: `Pool fee too high (base=${baseFeePct.toFixed(2)}%, dyn=${dynFeePct.toFixed(2)}%)`};
  }
  const minFeeRatio = Number(cfg.minFeeToBinStepRatio) || 0;
  if (minFeeRatio > 0 && binStep > 0) {
    const effFeePct = Math.max(baseFeePct, dynFeePct);
    const feeToBinStep = effFeePct / (binStep / 100);
    if (!(feeToBinStep >= minFeeRatio - 1e-9)) {
      return {
        admitted: false,
        rejectCode: 'FEE_TO_BINSTEP_TOO_LOW',
        assetTier,
        ...baseInfo,
        feeToBinStep,
        reason: `Fee/binStep ${feeToBinStep.toFixed(2)} < ${minFeeRatio.toFixed(2)} (fee=${effFeePct.toFixed(3)}%, binStep=${binStep}bps): structurally negative LP edge`
      };
    }
  }

  return {admitted: true, rejectCode: null, assetTier, ...baseInfo, reason: `Admitted ${assetTier} candidate (${symbolX}/SOL)`};
}

/**
 * Validate on-chain Token-2022 / mint / market safety constraints.
 */
export function checkMarketSafety(market, config = {}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  if (!market || typeof market !== 'object') {
    return {ok: false, rejectCode: 'MARKET_MISSING', reason: 'Missing decoded on-chain market snapshot'};
  }
  if (market.mintY !== WSOL_MINT || market.mintX === WSOL_MINT) {
    return {ok: false, rejectCode: 'NON_SOL_QUOTE_BLOCKED', reason: 'On-chain LbPair mintY is not WSOL'};
  }
  if (!(Number(market.activePrice) > 0) || !Number.isInteger(market.activeId) || !(Number(market.binStep) > 0)) {
    return {ok: false, rejectCode: 'INVALID_MARKET_STATE', reason: 'Invalid activeId, activePrice, or binStep'};
  }
  if (market.poolStatus !== undefined && Number(market.poolStatus) !== 0) {
    return {ok: false, rejectCode: 'POOL_DISABLED', reason: `Pool LbPair.status=${market.poolStatus} is disabled (must be 0)`};
  }
  if (market.hasTransferHookX) {
    return {ok: false, rejectCode: 'TOKEN_2022_TRANSFER_HOOK', reason: 'Token X has TransferHook extension'};
  }
  if (market.isNonTransferableX) {
    return {ok: false, rejectCode: 'TOKEN_2022_NON_TRANSFERABLE', reason: 'Token X is non-transferable'};
  }
  if (market.hasPermanentDelegateX) {
    return {ok: false, rejectCode: 'TOKEN_2022_PERMANENT_DELEGATE', reason: 'Token X has PermanentDelegate extension'};
  }
  if (market.hasFreezeAuthorityX) {
    return {ok: false, rejectCode: 'FREEZE_AUTHORITY_RISK', reason: 'Token X has active freeze authority'};
  }
  if ((Number(market.transferFeeBpsX) || 0) > cfg.maxTransferFeeBps) {
    return {ok: false, rejectCode: 'TOKEN_2022_TRANSFER_FEE_TOO_HIGH', reason: `Token X transfer fee ${market.transferFeeBpsX}bps > ${cfg.maxTransferFeeBps}bps`};
  }
  const rewardInfos = Array.isArray(market.reward_infos)
    ? market.reward_infos
    : (Array.isArray(market.rewardInfos) ? market.rewardInfos : []);
  const nowSec = Math.floor((Number.isFinite(cfg.nowMs) ? cfg.nowMs : Date.now()) / 1000);
  const hasActiveRewardMint = rewardInfos.some(r => {
    const mintStr = typeof r?.mint === 'string'
      ? r.mint.trim()
      : (typeof r?.mint?.toBase58 === 'function' ? r.mint.toBase58() : '');
    if (!mintStr || mintStr === '11111111111111111111111111111111') return false;
    const rateRaw = r?.reward_rate ?? r?.rewardRate;
    const endRaw = r?.reward_duration_end ?? r?.rewardDurationEnd;
    if (rateRaw === undefined && endRaw === undefined) return true;
    const endSec = Number(endRaw?.toString?.() ?? endRaw ?? 0);
    if (Number.isFinite(endSec) && endSec > 0) return endSec > nowSec;
    const rate = Number(rateRaw?.toString?.() ?? rateRaw ?? 0);
    return Number.isFinite(rate) && rate > 0;
  });
  if (hasActiveRewardMint || market.hasFarm === true || market.has_farm === true) {
    return {ok: false, rejectCode: 'FARMED_POOL_BLOCKED', reason: 'Pool has active LM farm reward_infos mint'};
  }
  if (cfg.requireFreshSnapshot) {
    const now = Number.isFinite(cfg.nowMs) ? cfg.nowMs : Date.now();
    const ageMs = Number.isFinite(market.receivedAt) ? now - market.receivedAt : Infinity;
    if (ageMs > cfg.maxSnapshotAgeMs) {
      return {ok: false, rejectCode: 'STALE_SNAPSHOT', reason: `Market snapshot stale (${Math.round(ageMs / 1000)}s > ${Math.round(cfg.maxSnapshotAgeMs / 1000)}s)`};
    }
  }
  return {ok: true, rejectCode: null, reason: null};
}

/**
 * Compute causal VR(4), path efficiency, hourly volatility sigma1h, mean-reversion kappa1h,
 * stepDrop, and netTrend directly from an on-chain slot-ordered price series (zero HTTP candle dependency).
 */
export function computeSlotSeriesFeatures(samples, config = {}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  const clean = [];
  let lastSlot = -Infinity;

  for (const pt of Array.isArray(samples) ? samples : []) {
    const price = Number(pt?.price ?? pt?.activePrice ?? pt?.close);
    if (!Number.isFinite(price) || price <= 0) continue;
    const slot = Number.isFinite(Number(pt?.slot)) ? Number(pt.slot) : clean.length;
    const tsMs = Number.isFinite(Number(pt?.tsMs ?? pt?.receivedAt ?? pt?.t))
      ? Number(pt.tsMs ?? pt.receivedAt ?? pt.t)
      : null;
    if (clean.length > 0 && slot === lastSlot) {
      clean[clean.length - 1] = {slot, price, tsMs};
      continue;
    }
    if (clean.length > 0 && slot < lastSlot) continue;
    clean.push({slot, price, tsMs});
    lastSlot = slot;
  }

  const maxGapMs = Number(cfg.maxSampleGapMs);
  if (Number.isFinite(maxGapMs) && maxGapMs > 0 && clean.length > 1) {
    let startIdx = 0;
    for (let i = 1; i < clean.length; i++) {
      if (clean[i].tsMs != null && clean[i - 1].tsMs != null && (clean[i].tsMs - clean[i - 1].tsMs) > maxGapMs) {
        startIdx = i;
      }
    }
    if (startIdx > 0) clean.splice(0, startIdx);
  }

  const trimmed = clean.slice(-Math.max(cfg.maxPriceSamples, 37));
  const sampleCount = trimmed.length;
  const ready = sampleCount >= cfg.minPriceSamples;

  if (sampleCount < 2) {
    return {
      ready: false,
      sampleCount,
      avgDtSec: cfg.defaultSampleDtSec,
      returnsCount: 0,
      vr4: 1.0,
      rho1: 0,
      efficiency: 1.0,
      netTrend: 0,
      absSum: 0,
      stepDrop: 0,
      windowNetTrend: 0,
      windowDrawdownFromHigh: 0,
      downtrendBlocked: false,
      sigma1h: 0.02,
      volatilityPct: (0.02 / Math.sqrt(12)) * 100,
      kappa1h: 0,
      isConsolidating: false,
      flatQuantized: false,
      stressDump: false
    };
  }

  const returns = [];
  let dtSumSec = 0;
  let dtCount = 0;
  for (let i = 1; i < trimmed.length; i++) {
    returns.push(Math.log(trimmed[i].price / trimmed[i - 1].price));
    if (trimmed[i].tsMs != null && trimmed[i - 1].tsMs != null) {
      const dtSec = (trimmed[i].tsMs - trimmed[i - 1].tsMs) / 1000;
      if (dtSec >= 0.4) {
        dtSumSec += dtSec;
        dtCount++;
      }
    } else if (trimmed[i].slot > trimmed[i - 1].slot) {
      const slotDt = (trimmed[i].slot - trimmed[i - 1].slot) * 0.4;
      if (slotDt >= 0.4) {
        dtSumSec += slotDt;
        dtCount++;
      }
    }
  }

  const avgDtSec = dtCount > 0 ? Math.max(1, dtSumSec / dtCount) : cfg.defaultSampleDtSec;
  const recentRets = returns.slice(-16);
  const netTrend = recentRets.reduce((s, r) => s + r, 0);
  const absSum = recentRets.reduce((s, r) => s + Math.abs(r), 0);
  const efficiency = absSum > 1e-12 ? Math.abs(netTrend) / absSum : 0;
  const stepDrop = recentRets.length ? Math.min(...recentRets) : 0;

  const rmsRet = Math.sqrt(recentRets.reduce((s, r) => s + r * r, 0) / Math.max(1, recentRets.length));
  const sigma1h = Math.max(0.0015, Math.min(1.5, rmsRet * Math.sqrt(3600 / avgDtSec)));
  const volatilityPct = (sigma1h / Math.sqrt(12)) * 100;

  const winRets = returns.slice(-36);
  const winPrices = trimmed.slice(-37).map(p => p.price);
  let rho1 = 0;
  let vr4 = 1.0;
  let flatQuantized = false;

  if (winRets.length >= 3) {
    const m1 = winRets.reduce((s, r) => s + r, 0) / winRets.length;
    const v1 = winRets.reduce((s, r) => s + (r - m1) * (r - m1), 0) / Math.max(1, winRets.length - 1);
    if (v1 > 1e-13) {
      let num = 0;
      let d0 = 0;
      let d1 = 0;
      for (let i = 1; i < winRets.length; i++) {
        const a = winRets[i - 1] - m1;
        const b = winRets[i] - m1;
        num += a * b;
        d0 += a * a;
        d1 += b * b;
      }
      if (d0 > 1e-14 && d1 > 1e-14) {
        rho1 = Math.max(-0.95, Math.min(0.95, num / Math.sqrt(d0 * d1)));
      }
      if (winPrices.length >= 9) {
        const r4 = [];
        for (let i = 4; i < winPrices.length; i++) {
          r4.push(Math.log(winPrices[i] / winPrices[i - 4]));
        }
        const m4 = r4.reduce((s, r) => s + r, 0) / r4.length;
        const v4 = r4.reduce((s, r) => s + (r - m4) * (r - m4), 0) / Math.max(1, r4.length - 1);
        vr4 = Math.max(0.20, Math.min(2.50, v4 / (4 * v1)));
      } else {
        vr4 = Math.max(0.25, Math.min(2.0, 1 + 1.5 * rho1));
      }
    } else {
      const winAbsSum = winRets.reduce((s, r) => s + Math.abs(r), 0);
      if (winAbsSum <= 1e-12) {
        // Completely flat / unchanged quantized price across all samples:
        // do NOT fabricate vr4=0.75 or mark consolidating before observing real price variance!
        flatQuantized = true;
        vr4 = 1.0;
        rho1 = 0;
      } else {
        // Constant non-zero drift (deterministic trend): persistent non-consolidating regime
        flatQuantized = false;
        vr4 = 2.0;
        rho1 = 0.95;
      }
    }
  }

  const kappa1h = vr4 < 0.96
    ? Math.max(0, Math.min(8.0, Math.max((1 - vr4) * 4.8, rho1 < 0 ? -rho1 * 8.0 : 0)))
    : 0;

  const firstPrice = trimmed[0].price;
  const lastPrice = trimmed[trimmed.length - 1].price;
  const windowNetTrend = firstPrice > 0 ? Math.log(lastPrice / firstPrice) : 0;
  let windowPeakPrice = firstPrice;
  let windowTroughPrice = firstPrice;
  for (let i = 1; i < trimmed.length; i++) {
    const p = trimmed[i].price;
    if (p > windowPeakPrice) windowPeakPrice = p;
    if (p < windowTroughPrice) windowTroughPrice = p;
  }
  const windowDrawdownFromHigh = windowPeakPrice > 0 ? (lastPrice - windowPeakPrice) / windowPeakPrice : 0;
  const effDowntrendMinSamples = Math.min(cfg.minPriceSamples, cfg.downtrendMinSamples);
  const downtrendBlocked = trimmed.length >= effDowntrendMinSamples && (
    (windowNetTrend <= cfg.downtrendNetTrend && windowDrawdownFromHigh <= cfg.downtrendNetTrend) ||
    (windowDrawdownFromHigh <= cfg.downtrendDrawdownFromHigh && lastPrice <= windowTroughPrice * 1.005)
  );

  const stressDump = stepDrop <= cfg.stressStepDrop || (netTrend <= cfg.stressNetTrend && efficiency > 0.55);
  const isConsolidating = ready && !flatQuantized && vr4 <= cfg.maxVr4 && efficiency <= cfg.maxEfficiency && !stressDump && !downtrendBlocked;

  return {
    ready,
    sampleCount,
    avgDtSec,
    returnsCount: returns.length,
    vr4,
    rho1,
    efficiency,
    netTrend,
    absSum,
    stepDrop,
    windowNetTrend,
    windowDrawdownFromHigh,
    downtrendBlocked,
    sigma1h,
    volatilityPct,
    kappa1h,
    isConsolidating,
    flatQuantized,
    stressDump
  };
}

/**
 * Monotone upwind M-matrix tridiagonal solver for the Killed Ornstein-Uhlenbeck
 * Feynman-Kac stopping-time BVP on [-W, +W].
 */
export function solveKilledOuStoppingBvp({W, sigma1h, kappa1h, lamBreak1h = 0.02}) {
  const w = Math.max(0.002, Number(W) || 0.01);
  const sig = Math.max(0.0015, Number(sigma1h) || 0.01);
  const kap = Math.max(0, Math.min(10, Number(kappa1h) || 0));
  const lam = Math.max(0.02, Number(lamBreak1h) || 0.02);

  const nGrid = 65;
  const m = nGrid - 2;
  const h = (2 * w) / (nGrid - 1);
  const diffC = (0.5 * sig * sig) / (h * h);
  const midIdx = m >> 1;

  const lower = new Float64Array(m);
  const upper = new Float64Array(m);
  const cp = new Float64Array(m);
  const invDen = new Float64Array(m);

  for (let i = 0; i < m; i++) {
    const xi = -w + (i + 1) * h;
    const drift = -kap * xi;
    const lVal = diffC + (drift < 0 ? -drift / h : 0);
    const uVal = diffC + (drift > 0 ? drift / h : 0);
    const dVal = -(lVal + uVal + lam);
    lower[i] = lVal;
    upper[i] = uVal;
    const den = i === 0 ? dVal : (dVal - lVal * cp[i - 1]);
    invDen[i] = 1 / den;
    cp[i] = i < m - 1 ? uVal * invDen[i] : 0;
  }

  const dp = new Float64Array(m);
  const solveMid = (bcl, bcr, mode) => {
    for (let i = 0; i < m; i++) {
      let r = mode === 0 ? -1 : (mode === 1 ? (i <= midIdx ? -1 : 0) : 0);
      if (i === 0) r -= lower[0] * bcl;
      if (i === m - 1) r -= upper[m - 1] * bcr;
      dp[i] = (i === 0 ? r : r - lower[i] * dp[i - 1]) * invDen[i];
    }
    let u = dp[m - 1];
    for (let i = m - 2; i >= midIdx; i--) {
      u = dp[i] - cp[i] * u;
    }
    return u;
  };

  const eTau = Math.max(0.02, solveMid(0, 0, 0));
  const eTauInBid = Math.max(0.01, Math.min(eTau, solveMid(0, 0, 1)));
  const pUp = Math.max(0, Math.min(1, solveMid(0, 1, 2)));
  const pDn = Math.max(0, Math.min(1, solveMid(1, 0, 2)));
  const pReg = Math.max(0, 1 - pUp - pDn);
  return {eTau, eTauInBid, pUp, pDn, pReg};
}

/**
 * Count contiguous decoded bid bins strictly below activeId ([activeId - k, activeId - 1])
 * present inside market.binMap, capped at maxBins (<= 24).
 */
export function countDecodedBidBins(market, maxBins = MAX_BID_BINS) {
  const cap = Math.max(0, Math.min(MAX_BID_BINS, Math.trunc(Number(maxBins) || MAX_BID_BINS)));
  if (!market?.binMap || typeof market.binMap.get !== 'function' || !Number.isInteger(market.activeId)) {
    return 0;
  }
  let k = 0;
  while (k < cap) {
    const b = market.binMap.get(market.activeId - (k + 1));
    if (!b || b.synthetic === true) break;
    k++;
  }
  return k;
}

/**
 * Measure exact on-chain decoded external liquidity (in SOL) across the pure-SOL bid band
 * [activeId - binCount, activeId - 1]. Requires every bin in the band to exist in market.binMap
 * from an initialized on-chain BinArray (excluding synthetic padded bins).
 */
export function measurePureSolBidExternalLiquiditySol(market, binCount) {
  const nBins = Math.max(1, Math.trunc(Number(binCount) || 0));
  if (!market?.binMap || typeof market.binMap.get !== 'function' || !Number.isInteger(market.activeId)) {
    return {complete: false, observedBins: 0, totalSol: 0, minBinSol: 0, maxBinSol: 0};
  }
  let totalSol = 0;
  let observedBins = 0;
  let minBinSol = Infinity;
  let maxBinSol = 0;
  for (let off = -nBins; off <= -1; off++) {
    const b = market.binMap.get(market.activeId + off);
    if (!b || b.synthetic === true) continue;
    observedBins++;
    const v = Number.isFinite(b.valueInQuote)
      ? Math.max(0, b.valueInQuote)
      : Math.max(0, (Number(b.yHuman) || 0) + (Number(b.xHuman) || 0) * (Number(b.price) || Number(market.activePrice) || 0));
    totalSol += v;
    if (v < minBinSol) minBinSol = v;
    if (v > maxBinSol) maxBinSol = v;
  }
  return {
    complete: observedBins === nBins,
    observedBins,
    totalSol,
    minBinSol: observedBins > 0 ? minBinSol : 0,
    maxBinSol
  };
}

/**
 * Compute Feynman-Kac daily net expected value strictly for a 100% pure-SOL single-sided
 * SPOT passive bid wall [activeId - binCount, activeId - 1] with ZERO entry swap and ZERO Ask-Recovery.
 */
export function computePureSolBidEvDaily({
  cand,
  market,
  binCount,
  sigma1h,
  vr4 = 0.70,
  kappa1h = 1.5,
  allocSol = 1.0,
  config = {}
}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  const s = Math.max(1, Number(market.binStep) || 20) / 10000;
  const nBins = Math.max(MIN_BID_BINS, Math.min(MAX_BID_BINS, Math.trunc(Number(binCount) || MIN_BID_BINS)));
  const W = nBins * s;
  const effSigma1h = Math.max(0.0015, Math.min(1.5, Number(sigma1h) || 0.01));
  const tier = cand?.assetTier || 'MEME_VETERAN';
  const pDownOnBreak = tier === 'COINTEGRATED_MAJOR' ? 0.51 : 0.54;
  let effKap = vr4 <= 0.96 ? Math.max(0, Number(kappa1h) || 0) : 0;
  if (cfg.maxKappa1h != null && Number.isFinite(Number(cfg.maxKappa1h)) && Number(cfg.maxKappa1h) > 0) {
    effKap = Math.min(effKap, Number(cfg.maxKappa1h));
  }
  const lamBreak1h = cfg.lamBreak1h != null && Number.isFinite(Number(cfg.lamBreak1h)) && Number(cfg.lamBreak1h) > 0
    ? Number(cfg.lamBreak1h)
    : 0.02;

  const stop = solveKilledOuStoppingBvp({W, sigma1h: effSigma1h, kappa1h: effKap, lamBreak1h});

  const protoKeep = 1 - Math.min(0.5, (Number(market.feeParams?.protocolShare) || 500) / 10000);
  const baseFeeBps = Number(market.feeParams?.baseFeeBps) || Number(market.binStep) || 10;
  const totalFeeBps = Number(market.feeParams?.totalFeeBps) || baseFeeBps;
  const varFeeBps = Math.max(0, totalFeeBps - baseFeeBps);
  const decayH = 0.167;
  const avgVarBps = varFeeBps > 0 ? varFeeBps * (decayH / stop.eTau) * (1 - Math.exp(-stop.eTau / decayH)) : 0;
  const fEnd = (baseFeeBps + 0.25 * avgVarBps) / 10000;

  const solUsd = Number(cand?.solUsd) > 1
    ? Number(cand.solUsd)
    : (Number(cand?.token_y?.price) > 1
      ? Number(cand.token_y.price)
      : Math.max(20, Number(cfg.solUsdHint) || 180));
  const poolTotOnchainSol = Math.max(1, (Number(market.totalPoolY) || 0) + (Number(market.totalPoolX) || 0) * (Number(market.activePrice) || 0));
  const tvlUsd = Number(cand?.tvl) || 0;
  const poolTvlSol = tvlUsd > 0 ? Math.max(1, tvlUsd / solUsd) : poolTotOnchainSol;
  const fees24hUsd = Number(cand?.fees24h) || 0;
  const fees30mUsd = Number(cand?.fees30m) || 0;
  const annualized30mUsd = fees30mUsd * 48;
  // Cap 30m fee spikes at 24h baseline so falling-knife volume surges never inflate EV,
  // while still discounting pools whose recent 30m activity has dried up.
  const dailyFeesUsd = fees30mUsd > 0 && fees24hUsd > 0
    ? Math.min(fees24hUsd, 0.35 * annualized30mUsd + 0.65 * fees24hUsd)
    : (fees24hUsd > 0 ? fees24hUsd : annualized30mUsd * 0.5);
  const poolLpFeeSolPerH = ((dailyFeesUsd / solUsd) / 24) * protoKeep;

  // Measure actual decoded on-chain BinArray external liquidity on the target bid range.
  // When every bin in [activeId - nBins, activeId - 1] is decoded, use the exact on-chain BinArray SOL depth
  // so sparse active bands (e.g. STONK/SOL) are not distorted by far-out-of-range TVL, while crowded bands (JUP/SOL)
  // reflect their full on-chain dilution.
  const extBand = measurePureSolBidExternalLiquiditySol(market, nBins);
  const decodedSpanBins = Math.max(nBins, market?.nearbyBins?.length || 60);
  const estFullActiveSpanBins = Math.max(decodedSpanBins, tvlUsd >= 250000 ? 72 : 48);
  const rangeLiqShare = Math.min(1.0, Math.max(0.015, (extBand.totalSol / poolTotOnchainSol) * (decodedSpanBins / estFullActiveSpanBins)));
  const LextRange = (extBand.complete && extBand.totalSol > 0)
    ? Math.max(0.5, extBand.totalSol)
    : Math.max(0.5, extBand.totalSol, poolTvlSol * rangeLiqShare);

  const C = Math.max(0.1, Number(allocSol) || 1.0);
  const visitedSpanBins = Math.max(12, Math.round((2.4 * effSigma1h) / s));
  const binCoverageFrac = Math.min(1.0, nBins / visitedSpanBins);
  const activeCaptureFrac = Math.min(0.85, (0.55 + 0.10 * Math.min(3, nBins / 6)) * binCoverageFrac);
  const occRatio = stop.eTauInBid / stop.eTau;
  const feeHourlyFrac = ((poolLpFeeSolPerH * activeCaptureFrac) / (LextRange + C)) * occRatio;
  const feeCaptureCalibration = Math.max(0.05, Math.min(1.0, Number(cfg.feeCaptureCalibration) || 0.75));
  const feeDaily = feeHourlyFrac * 24 * feeCaptureCalibration;

  // Calibrated boundary IL (includes real breakdown overshoot/slippage beyond theoretical 0.5 * W) + interior breakdown hazard
  const boundaryLossWidthMult = Math.max(0.50, Math.min(2.0, Number(cfg.boundaryLossWidthMult) || 0.70));
  const boundaryLoss = stop.pDn * boundaryLossWidthMult * W;
  const hazardRate = tier === 'COINTEGRATED_MAJOR' ? 0.05 : 0.09;
  const vrPenalty = vr4 > 1.0 ? Math.min(1.8, 1 + 0.6 * (vr4 - 1.0)) : 1.0;
  const interiorBreakDaily = hazardRate * effSigma1h * (0.5 + pDownOnBreak) * 24 * vrPenalty;
  const lvrDaily = (boundaryLoss / stop.eTau) * 24 + interiorBreakDaily;

  // Entry cost is strictly 0 (pure SOL passive bid, 0 swap slippage).
  // Exit cost occurs on lower breakdown (pDn) with immediate market liquidation (NO Ask-Recovery).
  const lamExt = LextRange / Math.max(1e-4, W);
  let exitImpactFrac = C / (2 * Math.max(2, lamExt));
  let exitSwapFeasible = true;
  let exitImpactBps = exitImpactFrac * 10000;
  if (market.activePrice > 0 && market.binMap?.size && market.vaultX && market.vaultY) {
    const sellX = C / market.activePrice;
    const sq = quoteSpotSwap(market, {side: 'SELL', amountIn: sellX, slippageBps: 250});
    if (sq?.feasible && sq.amountOut > 0 && !sq.partialFill) {
      exitImpactBps = Math.max(0, Number(sq.priceImpactBps) || 0);
      exitImpactFrac = Math.min(0.05, exitImpactBps / 10000);
    } else if (sq?.feasible && sq.amountOut > 0) {
      exitImpactBps = Math.max(0, Number(sq.priceImpactBps) || 500);
      exitImpactFrac = Math.min(0.08, exitImpactBps / 10000);
      exitSwapFeasible = (Number(sq.unfilledIn) || 0) <= sellX * 0.05;
    } else {
      exitSwapFeasible = false;
      exitImpactBps = 9999;
      exitImpactFrac = 0.08;
    }
  }

  const exitDaily = ((stop.pDn * (fEnd + exitImpactFrac) + (2 * cfg.estCloseGasSol + stop.pDn * cfg.estSwapGasSol) / C) / stop.eTau) * 24;
  const rebCostDaily = exitDaily;

  const minEvMarginDaily = tier === 'COINTEGRATED_MAJOR' ? cfg.minEvMarginMajorDaily : cfg.minEvMarginVeteranDaily;
  const netEvDaily = feeDaily - lvrDaily - rebCostDaily;
  const avgBinExternalSol = extBand.totalSol / nBins;
  const estBinSharePct = avgBinExternalSol > 0 ? ((C / nBins) / (avgBinExternalSol + C / nBins)) * 100 : 100;

  return {
    binCount: nBins,
    widthPct: W * 100,
    feeDailyPct: feeDaily * 100,
    lvrDailyPct: lvrDaily * 100,
    rebCostDailyPct: rebCostDaily * 100,
    netEvDailyPct: netEvDaily * 100,
    minEvMarginDailyPct: minEvMarginDaily * 100,
    eTauHours: stop.eTau,
    eTauInBidHours: stop.eTauInBid,
    pUp: stop.pUp,
    pDn: stop.pDn,
    LextRangeSol: LextRange,
    decodedBandSol: extBand.totalSol,
    decodedBandComplete: extBand.complete,
    estBinSharePct,
    exitSwapFeasible,
    exitImpactBps,
    positiveEv: extBand.complete && exitSwapFeasible && netEvDaily >= minEvMarginDaily && netEvDaily > 0
  };
}

/**
 * Optimize pure-SOL bid wall width W* strictly within [4, 24] bins AND strictly inside
 * decoded market.binMap coverage.
 */
export function optimizePureSolBidWidth({
  cand,
  market,
  sigma1h,
  vr4,
  kappa1h,
  allocSol = 1.0,
  config = {}
}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  const minBins = Math.max(MIN_BID_BINS, Math.min(MAX_BID_BINS, Math.trunc(Number(cfg.minBidBins) || MIN_BID_BINS)));
  const maxBins = Math.max(minBins, Math.min(MAX_BID_BINS, Math.trunc(Number(cfg.maxBidBins) || MAX_BID_BINS)));
  const s = Math.max(1, Number(market?.binStep) || 20) / 10000;
  const minPctFloor = Math.max(
    Number(cfg.minWidthPct) || 0,
    (Number(cfg.minWidthSigmaMult) || 0) * Math.max(0.0015, Number(sigma1h) || 0.01)
  );
  const effMinBins = minPctFloor > 0
    ? Math.max(minBins, Math.min(maxBins, Math.ceil(minPctFloor / s)))
    : minBins;

  const decodedBidBins = countDecodedBidBins(market, maxBins);
  if (decodedBidBins < effMinBins) {
    return {
      feasible: false,
      rejectCode: 'INSUFFICIENT_DECODED_BID_BINS',
      reason: `Decoded bid bins ${decodedBidBins} < required minimum ${effMinBins}`,
      decodedBidBins,
      bestBins: null,
      ev: null,
      candidates: []
    };
  }

  const maxSearch = Math.min(maxBins, decodedBidBins);
  const gridSet = new Set();
  for (const n of [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24]) {
    if (n >= effMinBins && n <= maxSearch) gridSet.add(n);
  }
  gridSet.add(effMinBins);
  gridSet.add(maxSearch);
  const grid = [...gridSet].sort((a, b) => a - b);

  let bestBins = null;
  let bestEv = null;
  const candidates = [];

  for (const n of grid) {
    const ev = computePureSolBidEvDaily({
      cand,
      market,
      binCount: n,
      sigma1h,
      vr4,
      kappa1h,
      allocSol,
      config: cfg
    });
    candidates.push(ev);
    if (!bestEv || ev.netEvDailyPct > bestEv.netEvDailyPct) {
      bestEv = ev;
      bestBins = n;
    }
  }

  return {
    feasible: Boolean(bestEv?.positiveEv),
    rejectCode: bestEv?.positiveEv ? null : 'NEGATIVE_EV_NO_LP',
    reason: bestEv?.positiveEv
      ? `Optimal pure-SOL bid width W*=${bestBins} bins (NetEV +${bestEv.netEvDailyPct.toFixed(2)}%/d)`
      : `Feynman-Kac NetEV ${bestEv ? bestEv.netEvDailyPct.toFixed(2) : 'N/A'}%/d <= margin (${bestEv ? bestEv.minEvMarginDailyPct.toFixed(2) : '0'}%/d), hold pure SOL`,
    decodedBidBins,
    bestBins,
    ev: bestEv,
    candidates
  };
}

/**
 * Compute custom bin weights using bottom buffer down-weighting + inverse-external-depth waterfilling.
 * Returns a Map<binId, weight> normalized so all weights sum to 1.
 */
export function computeWaterfillWeights(market, lowerBinId, upperBinId, allocSol = 1.0, opts = {}) {
  const lo = Math.trunc(Number(lowerBinId));
  const hi = Math.trunc(Number(upperBinId));
  const out = new Map();
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo) {
    return out;
  }

  const nBins = hi - lo + 1;
  const bottomBufferFrac = opts.bottomBufferFrac != null && Number.isFinite(Number(opts.bottomBufferFrac))
    ? Math.max(0, Math.min(0.9, Number(opts.bottomBufferFrac)))
    : 0.22;
  const bottomWeight = opts.bottomWeight != null && Number.isFinite(Number(opts.bottomWeight))
    ? Math.max(0, Number(opts.bottomWeight))
    : 0;
  const bufferCount = nBins >= 5
    ? Math.min(nBins - 1, Math.max(1, Math.floor(nBins * bottomBufferFrac)))
    : 0;

  const bufferIds = [];
  const midIds = [];
  for (let id = lo; id <= hi; id++) {
    if (id - lo < bufferCount) bufferIds.push(id);
    else midIds.push(id);
  }

  const extDepths = midIds.map(id => {
    const b = market?.binMap?.get?.(id);
    if (!b || b.synthetic === true) return 0;
    if (Number.isFinite(b.valueInQuote)) return Math.max(0, b.valueInQuote);
    return Math.max(0, (Number(b.yHuman) || 0) + (Number(b.xHuman) || 0) * (Number(b.price) || Number(market?.activePrice) || 0));
  });

  const targetAlloc = Math.max(0.05, Number(allocSol) || 1.0);
  const maxShare = Number(opts.maxBinSharePct);
  const capFrac = Number.isFinite(maxShare) && maxShare > 0 && maxShare < 100
    ? Math.min(0.95, (maxShare * 0.98) / 100)
    : null;
  const capScale = capFrac != null ? capFrac / (1 - capFrac) : null;
  const caps = extDepths.map(l => (capScale != null ? (l > 0 ? l * capScale : 0) : Infinity));

  const totalCap = capScale != null ? caps.reduce((s, c) => s + c, 0) : Infinity;
  const waterTarget = Number.isFinite(totalCap) ? Math.min(targetAlloc, totalCap) : targetAlloc;

  let midRaw = new Array(midIds.length).fill(0);
  if (midIds.length > 0 && waterTarget > 1e-12) {
    let loLam = Math.min(...extDepths);
    let hiLam = Math.max(...extDepths) + targetAlloc + 1;
    for (let it = 0; it < 64; it++) {
      const midLam = 0.5 * (loLam + hiLam);
      let s = 0;
      for (let j = 0; j < midIds.length; j++) {
        s += Math.min(caps[j], Math.max(0, midLam - extDepths[j]));
      }
      if (s < waterTarget) loLam = midLam;
      else hiLam = midLam;
    }
    midRaw = midIds.map((_, j) => Math.min(caps[j], Math.max(0, hiLam - extDepths[j])));
  }

  let midSum = midRaw.reduce((s, w) => s + w, 0);
  if (!(midSum > 1e-12)) {
    midRaw = extDepths.map(l => 1 / (l + 0.05));
    midSum = midRaw.reduce((s, w) => s + w, 0);
  }
  const midBaseNorm = midRaw.map(w => (midSum > 1e-12 ? w / midSum : 1 / Math.max(1, midIds.length)));

  // Blend a minimum uniform floor across eligible mid bins so lumpy external depth
  // never collapses 100% of capital into 2-3 ultra-shallow bins while preserving
  // zero-weight bottom buffer bins and maxBinSharePct caps.
  const minMidWeightFrac = opts.minMidWeightFrac != null && Number.isFinite(Number(opts.minMidWeightFrac))
    ? Math.max(0, Math.min(1, Number(opts.minMidWeightFrac)))
    : 0.25;
  let midNorm = midBaseNorm;
  if (midIds.length > 0 && minMidWeightFrac > 0) {
    const eligible = [];
    for (let j = 0; j < midIds.length; j++) {
      if (caps[j] > 1e-12) eligible.push(j);
    }
    if (eligible.length > 0) {
      const uniShare = 1 / eligible.length;
      const blended = midIds.map((_, j) => (
        caps[j] > 1e-12
          ? (1 - minMidWeightFrac) * midBaseNorm[j] + minMidWeightFrac * uniShare
          : 0
      ));
      const bSum = blended.reduce((s, v) => s + v, 0);
      if (bSum > 1e-12) {
        const alloc = blended.map(v => (v / bSum) * waterTarget);
        if (capScale != null && waterTarget > 1e-12) {
          let excess = 0;
          for (let j = 0; j < midIds.length; j++) {
            if (alloc[j] > caps[j]) {
              excess += alloc[j] - caps[j];
              alloc[j] = caps[j];
            }
          }
          for (let pass = 0; pass < 4 && excess > 1e-12; pass++) {
            let headSum = 0;
            for (let j = 0; j < midIds.length; j++) {
              headSum += Math.max(0, caps[j] - alloc[j]);
            }
            if (!(headSum > 1e-12)) break;
            let used = 0;
            for (let j = 0; j < midIds.length; j++) {
              const head = Math.max(0, caps[j] - alloc[j]);
              if (head > 1e-12) {
                const add = Math.min(head, excess * (head / headSum));
                alloc[j] += add;
                used += add;
              }
            }
            if (!(used > 1e-12)) break;
            excess = Math.max(0, excess - used);
          }
        }
        const aSum = alloc.reduce((s, v) => s + v, 0);
        if (aSum > 1e-12) {
          midNorm = alloc.map(v => v / aSum);
        }
      }
    }
  }

  const rawById = new Map();
  const bufVal = bottomWeight > 0 && midIds.length > 0 ? bottomWeight / midIds.length : 0;
  for (const id of bufferIds) rawById.set(id, bufVal);
  for (let j = 0; j < midIds.length; j++) rawById.set(midIds[j], midNorm[j]);

  let grandSum = 0;
  for (const v of rawById.values()) grandSum += v;
  for (let id = lo; id <= hi; id++) {
    const v = rawById.get(id) ?? 0;
    out.set(id, grandSum > 1e-12 ? v / grandSum : 1 / nBins);
  }
  return out;
}

/**
 * Compute EV- and external-depth-scaled pure-SOL position size within [minSolPerPosition, maxSolPerPosition].
 */
export function computeDynamicPositionSizeSol({
  ev,
  market,
  binCount,
  availSol,
  minSolPerPosition = 0.5,
  maxSolPerPosition = 2.0,
  maxBinCrowdingPct = 18,
  baseEvDailyPct = 2.0,
  maxEvDailyPct = 12.0
} = {}) {
  const minSol = Math.max(0.05, Number(minSolPerPosition) || 0.5);
  const maxSol = Math.max(minSol, Number(maxSolPerPosition) || 2.0);
  const avail = Math.max(0, Number(availSol) || 0);
  const evPct = Number(ev?.netEvDailyPct) || 0;
  const baseEv = Number.isFinite(Number(baseEvDailyPct)) ? Number(baseEvDailyPct) : 2.0;
  const maxEv = Math.max(baseEv + 0.01, Number.isFinite(Number(maxEvDailyPct)) ? Number(maxEvDailyPct) : 12.0);

  const t = Math.max(0, Math.min(1, (evPct - baseEv) / (maxEv - baseEv)));
  const desiredSol = Number((minSol + t * (maxSol - minSol)).toFixed(6));

  const crowdPct = Math.max(1, Math.min(95, Number(maxBinCrowdingPct) || 18));
  const capRatio = (crowdPct / 100) / (1 - crowdPct / 100);
  const extBand = measurePureSolBidExternalLiquiditySol(market, binCount);
  const extBandCapSol = (extBand.observedBins > 0 && extBand.totalSol > 0)
    ? extBand.totalSol * capRatio
    : maxSol;

  const rawCap = Math.min(avail, extBandCapSol, desiredSol, maxSol);
  const cappedByCrowding = extBandCapSol < Math.min(avail, desiredSol, maxSol) - 1e-9;
  const approvedSol = rawCap >= minSol ? Number(rawCap.toFixed(6)) : 0;
  return {
    approvedSol,
    cappedByCrowding,
    desiredSol,
    extBandCapSol: Number(extBandCapSol.toFixed(6))
  };
}

/**
 * Evaluate entry decision for a flat pool (no open position).
 * Returns either OPEN_PURE_SOL_BID (with exact atomic SPOT bid plan, amountX=0, 4<=binCount<=24) or NO_LP.
 */
export function evaluateEntryDecision({
  cand,
  market,
  priceSamples = null,
  features = null,
  toxicFlow = null,
  allocSol = 1.0,
  config = {}
}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  const screen = screenLiveCandidate(cand, cfg);
  if (!screen.admitted) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: screen.rejectCode,
      reason: screen.reason,
      assetTier: screen.assetTier,
      plan: null,
      features: null,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  const safety = checkMarketSafety(market, cfg);
  if (!safety.ok) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: safety.rejectCode,
      reason: safety.reason,
      assetTier: screen.assetTier,
      plan: null,
      features: null,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  const exitDepthSol = Number(market.exitDepthQuote) || 0;
  const totalPoolY = Number(market.totalPoolY) || 0;
  if (exitDepthSol < cfg.minExitDepthSol && totalPoolY < cfg.minExitDepthSol) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'SHALLOW_EXIT_DEPTH',
      reason: `SOL exit depth ${exitDepthSol.toFixed(3)} SOL < ${cfg.minExitDepthSol} SOL`,
      assetTier: screen.assetTier,
      plan: null,
      features: null,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  const feat = features ?? computeSlotSeriesFeatures(priceSamples, cfg);
  if (!feat.ready) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'PRICE_SERIES_WARMING_UP',
      reason: `On-chain slot price series warming up (${feat.sampleCount}/${cfg.minPriceSamples} samples)`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (feat.stressDump) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'STRESS_DUMP',
      reason: `Stress dump detected (stepDrop=${(feat.stepDrop * 100).toFixed(2)}%, netTrend=${(feat.netTrend * 100).toFixed(2)}%)`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (feat.downtrendBlocked) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'DOWNTREND_BLOCKED',
      reason: `Sustained medium-horizon downtrend detected (windowNetTrend=${(feat.windowNetTrend * 100).toFixed(2)}%, drawdownFromHigh=${(feat.windowDrawdownFromHigh * 100).toFixed(2)}% over ${feat.sampleCount} samples)`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (toxicFlow?.toxicBid) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'TOXIC_FLOW_30S_BLOCKED',
      reason: `30s on-chain accumulator toxic flow detected (bidMarkout=${Number.isFinite(toxicFlow.bidMarkoutBps) ? toxicFlow.bidMarkoutBps.toFixed(1) : 'N/A'}bps)`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow
    };
  }

  if (feat.flatQuantized) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'FLAT_QUANTIZED_PRICE_SERIES',
      reason: `Zero quantized price variance across ${feat.sampleCount} samples; waiting for real price transitions`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (feat.vr4 > cfg.maxVr4) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'VR4_NON_CONSOLIDATING',
      reason: `Causal VR(4)=${feat.vr4.toFixed(3)} > ${cfg.maxVr4.toFixed(2)} consolidation threshold`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (feat.efficiency > cfg.maxEfficiency) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'EFFICIENCY_TRENDING',
      reason: `Path efficiency=${feat.efficiency.toFixed(3)} > ${cfg.maxEfficiency.toFixed(2)} consolidation threshold`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  const netSol = Math.max(0, Number(allocSol) || 0);
  if (netSol < 0.05) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'INSUFFICIENT_ALLOC_SOL',
      reason: `Allocation ${netSol.toFixed(4)} SOL below minimum deployable size`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: null,
      toxicFlow: toxicFlow ?? null
    };
  }

  const opt = optimizePureSolBidWidth({
    cand: {...screen, assetTier: screen.assetTier},
    market,
    sigma1h: feat.sigma1h,
    vr4: feat.vr4,
    kappa1h: feat.kappa1h,
    allocSol: netSol,
    config: cfg
  });

  if (!opt.feasible || !opt.ev?.positiveEv) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: opt.rejectCode || 'NEGATIVE_EV_NO_LP',
      reason: opt.reason,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: opt.ev,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (opt.ev.exitImpactBps > cfg.maxExitImpactBps) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'EXIT_IMPACT_TOO_HIGH',
      reason: `Estimated stop-loss exit impact ${opt.ev.exitImpactBps.toFixed(1)}bps > ${cfg.maxExitImpactBps}bps`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: opt.ev,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (opt.ev.estBinSharePct > cfg.maxBinSharePct) {
    return {
      signal: DECISION_SIGNALS.NO_LP,
      admitted: false,
      rejectCode: 'BIN_CROWDING_SHARE_EXCEEDED',
      reason: `Position share per bin ${opt.ev.estBinSharePct.toFixed(1)}% > ${cfg.maxBinSharePct}%`,
      assetTier: screen.assetTier,
      plan: null,
      features: feat,
      ev: opt.ev,
      toxicFlow: toxicFlow ?? null
    };
  }

  const binCount = opt.bestBins;
  const lowerBinId = market.activeId - binCount;
  const upperBinId = market.activeId - 1;
  const amountYRaw = humanToRaw(netSol, 9).toString();
  const useWaterfill = cfg.binWeightMode === 'WATERFILL';
  const customBinWeights = useWaterfill
    ? Object.fromEntries(computeWaterfillWeights(market, lowerBinId, upperBinId, netSol, {
      ...(cfg.waterfillConfig && typeof cfg.waterfillConfig === 'object' ? cfg.waterfillConfig : {}),
      maxBinSharePct: cfg.maxBinSharePct
    }))
    : null;

  return {
    signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
    admitted: true,
    rejectCode: null,
    reason: `OPEN_PURE_SOL_BID ${screen.symbolX}/SOL [${lowerBinId}..${upperBinId}] (${binCount} bins, NetEV +${opt.ev.netEvDailyPct.toFixed(2)}%/d, VR4=${feat.vr4.toFixed(2)}, eff=${feat.efficiency.toFixed(2)})`,
    assetTier: screen.assetTier,
    plan: {
      pool: market.pool,
      mintX: market.mintX,
      mintY: WSOL_MINT,
      symbolX: screen.symbolX,
      assetTier: screen.assetTier,
      strategyType: 'SPOT_PURE_SOL_BID',
      shape: useWaterfill ? 'waterfill' : 'spot',
      ...(customBinWeights ? {customBinWeights} : {}),
      side: 'BID_ONLY',
      singleSidedSol: true,
      autoBalance: false,
      askRecoveryAllowed: false,
      perpHedgeAllowed: false,
      activeIdAtSignal: market.activeId,
      lowerBinId,
      upperBinId,
      binCount,
      amountX: 0,
      amountXRaw: '0',
      amountYSol: netSol,
      amountYRaw,
      positionRentSol: POSITION_RENT_SOL,
      entrySwapSlippageSol: 0
    },
    features: feat,
    ev: opt.ev,
    toxicFlow: toxicFlow ?? null
  };
}

/**
 * Evaluate management decision for an existing open pure-SOL bid position.
 * Strictly emits one of: STOP_LOSS_BREAKDOWN, HARVEST_BOUNCE_PURE_SOL, HOLD_IN_RANGE.
 * Never flips into Ask-Recovery and never forces 45m rotation while holding Token X.
 */
export function evaluatePositionDecision({
  position,
  market,
  priceSamples = null,
  features = null,
  toxicFlow = null,
  config = {}
}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  if (!position || !Number.isInteger(position.lowerBinId) || !Number.isInteger(position.upperBinId)) {
    throw new Error('INVALID_POSITION_FOR_POLICY');
  }
  if (!market || !Number.isInteger(market.activeId) || !(Number(market.activePrice) > 0)) {
    throw new Error('INVALID_MARKET_FOR_POLICY');
  }

  const feat = features ?? (Array.isArray(priceSamples) ? computeSlotSeriesFeatures(priceSamples, cfg) : null);
  const amountX = Math.max(0, Number(position.amountX ?? position.currentX ?? 0));
  const amountY = Math.max(0, Number(position.amountY ?? position.currentY ?? 0));
  const feeX = Math.max(0, Number(position.feeX ?? position.unclaimedFeeX ?? 0));
  const feeY = Math.max(0, Number(position.feeY ?? position.unclaimedFeeY ?? 0));
  const activePrice = Number(market.activePrice);
  const totalX = amountX + feeX;
  const totalXValSol = totalX * activePrice;
  const principalXValSol = amountX * activePrice;
  const feeSol = feeY + feeX * activePrice;
  // Gate isPureSol strictly on principal (amountX), NOT unclaimed feeX:
  // collect_fee_mode==0 pools accrue swap fees in Token X that never convert back to SOL on bounce.
  const isPureSol = principalXValSol <= cfg.pureSolDustSol;
  const markSol = amountY + feeY + totalXValSol;
  const allocatedSol = Number(position.allocatedSol);
  const pnlPct = Number.isFinite(allocatedSol) && allocatedSol > 0
    ? ((markSol - allocatedSol) / allocatedSol) * 100
    : null;

  const summary = {
    pool: market.pool,
    activeId: market.activeId,
    lowerBinId: position.lowerBinId,
    upperBinId: position.upperBinId,
    amountX,
    amountY,
    feeX,
    feeY,
    feeSol,
    totalXValSol,
    markSol,
    pnlPct,
    isPureSol
  };

  // 1. Hard lower-boundary breakdown: activeId < lowerBinId -> IMMEDIATE STOP_LOSS_BREAKDOWN (never Ask-Recovery)
  if (market.activeId < position.lowerBinId) {
    return {
      signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
      urgency: 'IMMEDIATE',
      trigger: 'LOWER_BOUND_BREAKDOWN',
      reason: `Active bin #${market.activeId} broke below lowerBinId #${position.lowerBinId}; withdraw & liquidate via Jupiter immediately`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  // 2. 30s on-chain accumulator toxic flow -> IMMEDIATE STOP_LOSS_BREAKDOWN
  if (toxicFlow?.toxicBid) {
    return {
      signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
      urgency: 'IMMEDIATE',
      trigger: 'TOXIC_FLOW_30S',
      reason: `30s toxic bid markout detected (${Number.isFinite(toxicFlow.bidMarkoutBps) ? toxicFlow.bidMarkoutBps.toFixed(1) : 'N/A'}bps); withdraw immediately`,
      positionSummary: summary,
      features: feat,
      toxicFlow
    };
  }

  // 3. Stress dump or downside trend breakdown -> IMMEDIATE STOP_LOSS_BREAKDOWN
  if (feat?.stressDump) {
    return {
      signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
      urgency: 'IMMEDIATE',
      trigger: 'STRESS_DUMP',
      reason: `Stress dump triggered (stepDrop=${(feat.stepDrop * 100).toFixed(2)}%, netTrend=${(feat.netTrend * 100).toFixed(2)}%)`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  if (feat?.ready && feat.vr4 > cfg.breakdownVr4 && feat.efficiency > cfg.breakdownEfficiency && feat.netTrend < cfg.breakdownNetTrend) {
    return {
      signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
      urgency: 'IMMEDIATE',
      trigger: 'REGIME_TREND_BREAKDOWN',
      reason: `Consolidation broken into downtrend (VR4=${feat.vr4.toFixed(2)}, eff=${feat.efficiency.toFixed(2)}, netTrend=${(feat.netTrend * 100).toFixed(2)}%)`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  // 4. Hard SOL drawdown stop-loss (impossible for a 100% pure-SOL bid position strictly above upperBinId)
  const isAboveRangePureSol = market.activeId > position.upperBinId && isPureSol;
  if (!isAboveRangePureSol && pnlPct !== null && pnlPct <= cfg.stopLossPct) {
    return {
      signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
      urgency: 'IMMEDIATE',
      trigger: 'SOL_STOP_LOSS_PCT',
      reason: `Position SOL PnL ${pnlPct.toFixed(2)}% <= stop-loss ${cfg.stopLossPct}%`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  // 4b. Optional soft bottom early-exit when Token X principal share is elevated under toxic flow or downtrend
  const posPrincipalSol = amountY + principalXValSol;
  const tokenXShare = posPrincipalSol > 0
    ? principalXValSol / posPrincipalSol
    : (markSol > 0 ? totalXValSol / markSol : 0);
  summary.tokenXShare = tokenXShare;
  const softShare = Number(cfg.softBottomExitTokenShare);
  if (Number.isFinite(softShare) && softShare > 0 && tokenXShare >= softShare) {
    const markoutThresh = cfg.softBottomExitMarkoutBps != null && Number.isFinite(Number(cfg.softBottomExitMarkoutBps))
      ? Number(cfg.softBottomExitMarkoutBps)
      : -20;
    const netTrendThresh = cfg.softBottomExitNetTrend != null && Number.isFinite(Number(cfg.softBottomExitNetTrend))
      ? Number(cfg.softBottomExitNetTrend)
      : -0.015;
    const effThresh = cfg.softBottomExitEfficiency != null && Number.isFinite(Number(cfg.softBottomExitEfficiency))
      ? Number(cfg.softBottomExitEfficiency)
      : 0.30;
    const markoutTriggered = toxicFlow?.bidMarkoutBps != null &&
      Number.isFinite(Number(toxicFlow.bidMarkoutBps)) &&
      Number(toxicFlow.bidMarkoutBps) < markoutThresh;
    const trendTriggered = Boolean(feat?.downtrendBlocked) || Boolean(
      feat?.ready &&
      Number(feat.netTrend) <= netTrendThresh &&
      Number(feat.efficiency) >= effThresh
    );
    if (toxicFlow?.toxicBid || markoutTriggered || trendTriggered) {
      return {
        signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
        urgency: 'IMMEDIATE',
        trigger: 'SOFT_BOTTOM_EARLY_EXIT',
        reason: `Soft bottom early-exit: Token X principal share ${(tokenXShare * 100).toFixed(1)}% >= ${(softShare * 100).toFixed(0)}% with adverse flow/trend`,
        positionSummary: summary,
        features: feat,
        toxicFlow: toxicFlow ?? null
      };
    }
  }

  // 5. Bounce profit harvest: price bounced strictly above upperBinId AND position is 100% pure SOL
  //    AND earned meaningful fees covering round-trip gas/friction (never churn on zero-fee range touches).
  const binsAboveUpper = market.activeId - position.upperBinId;
  const minBounceBins = Math.max(1, Math.trunc(Number(cfg.minBounceBins) || 1));
  const harvestFeeBps = Math.max(0, Number(cfg.minHarvestFeeBps) || 0);
  const harvestBaseSol = Number.isFinite(allocatedSol) && allocatedSol > 0 ? allocatedSol : markSol;
  const minHarvestFeeSol = Math.max(Number(cfg.minHarvestFeeSol) || 0, harvestBaseSol * harvestFeeBps / 10000);
  summary.minHarvestFeeSol = minHarvestFeeSol;
  const earnedMeaningfulFee = feeSol >= minHarvestFeeSol;
  if (binsAboveUpper >= minBounceBins && isPureSol && earnedMeaningfulFee) {
    return {
      signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL,
      urgency: 'NORMAL',
      trigger: 'BOUNCE_PURE_SOL_LOCK',
      reason: `Price bounced above upperBinId #${position.upperBinId} (active #${market.activeId}) with 100% pure SOL and +${feeSol.toFixed(6)} SOL fees; harvest zero-slippage profit`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  const posBinCount = Math.max(1, (Number(position.upperBinId) - Number(position.lowerBinId) + 1) || 1);
  const driftRatio = cfg.upwardDriftMinBinsRatio != null && Number.isFinite(Number(cfg.upwardDriftMinBinsRatio))
    ? Math.max(0, Number(cfg.upwardDriftMinBinsRatio))
    : 0.5;
  const minDriftBins = Math.max(cfg.maxUpwardDriftBins, Math.ceil(posBinCount * driftRatio));
  const binStepNum = Number(market.binStep ?? position.binStep) || 0;
  const upwardDriftPct = binStepNum > 0 ? (binsAboveUpper * binStepNum) / 10000 : Infinity;
  const minDriftPct = Math.max(0, Number(cfg.maxUpwardDriftPct) || 0);
  if (binsAboveUpper >= minDriftBins && upwardDriftPct >= minDriftPct && isPureSol) {
    return {
      signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL,
      urgency: 'NORMAL',
      trigger: 'UPWARD_DRIFT_PURE_SOL_RECLAIM',
      reason: `Price drifted +${binsAboveUpper} bins (${Number.isFinite(upwardDriftPct) ? `${(upwardDriftPct * 100).toFixed(2)}%` : 'N/A'}) above pure-SOL bid wall (#${position.upperBinId}); close zero-slippage to reclaim SOL`,
      positionSummary: summary,
      features: feat,
      toxicFlow: toxicFlow ?? null
    };
  }

  // 6. Otherwise remain calmly in range (or waiting right below activeId for passive bid fills)
  return {
    signal: DECISION_SIGNALS.HOLD_IN_RANGE,
    urgency: 'NONE',
    trigger: 'HEALTHY_HOLD',
    reason: `Holding pure-SOL bid [${position.lowerBinId}..${position.upperBinId}] at active #${market.activeId} (${isPureSol ? '100% SOL' : `inventory ${totalXValSol.toFixed(4)} SOL`})`,
    positionSummary: summary,
    features: feat,
    toxicFlow: toxicFlow ?? null
  };
}

/**
 * Stateful real-time policy engine that ingests on-chain slot snapshots, computes causal
 * slot-series features + 30s accumulator toxic-flow markouts, and emits standardized decisions.
 */
export function createPositiveEvPolicyEngine(config = {}) {
  const cfg = {...DEFAULT_POLICY_CONFIG, ...config};
  const poolStates = new Map();

  function getOrCreatePoolState(pool) {
    let st = poolStates.get(pool);
    if (!st) {
      st = {
        prevMarket: null,
        lastSlot: -Infinity,
        lastPriceSlot: -Infinity,
        lastBinMapSlot: -Infinity,
        priceSamples: [],
        pendingMarkouts: [],
        bidMarkouts: [],
        askMarkouts: [],
        touchedPositions: new Set(),
        latestToxicFlow: {
          toxicBid: false,
          toxicAsk: false,
          bidMarkoutCount: 0,
          bidMarkoutBps: null,
          askMarkoutCount: 0,
          askMarkoutBps: null
        }
      };
      poolStates.set(pool, st);
    }
    return st;
  }

  function observeMarket(market) {
    if (!market?.pool || !(Number(market.activePrice) > 0)) return null;
    const st = getOrCreatePoolState(market.pool);
    const slot = Number.isFinite(Number(market.slot)) ? Number(market.slot) : st.priceSamples.length;
    const nowMs = Number.isFinite(Number(market.receivedAt)) ? Number(market.receivedAt) : Date.now();

    if (st.priceSamples.length > 0 && slot < st.lastPriceSlot) {
      return {
        features: computeSlotSeriesFeatures(st.priceSamples, cfg),
        toxicFlow: st.latestToxicFlow
      };
    }

    // Record causal slot price observation with minSampleIntervalMs bucketing so 400ms WS ticks
    // cannot collapse the 16-sample regime window into 6 seconds, and reset stale series after > maxSampleGapMs gaps.
    const minIntervalMs = Math.max(0, Number(cfg.minSampleIntervalMs) || 0);
    const maxGapMs = Number(cfg.maxSampleGapMs);
    const prevLastPt = st.priceSamples[st.priceSamples.length - 1];
    if (Number.isFinite(maxGapMs) && maxGapMs > 0 && prevLastPt?.tsMs != null && (nowMs - prevLastPt.tsMs) > maxGapMs) {
      st.priceSamples = [];
      st.prevMarket = null;
      st.pendingMarkouts = [];
    }
    const lastPt = st.priceSamples[st.priceSamples.length - 1];
    if (!lastPt) {
      st.priceSamples.push({slot, price: Number(market.activePrice), tsMs: nowMs});
    } else if (slot === lastPt.slot || (minIntervalMs > 0 && lastPt.tsMs != null && (nowMs - lastPt.tsMs) < minIntervalMs)) {
      lastPt.slot = slot;
      lastPt.price = Number(market.activePrice);
    } else if (slot > lastPt.slot) {
      st.priceSamples.push({slot, price: Number(market.activePrice), tsMs: nowMs});
      while (st.priceSamples.length > Math.max(cfg.maxPriceSamples, 64)) {
        st.priceSamples.shift();
      }
    }
    st.lastPriceSlot = slot;
    st.lastSlot = slot;

    // Update 30s on-chain accumulator markout tracker ONLY when market carries a populated binMap,
    // preserving the full-binMap baseline across empty-binMap WebSocket updates.
    const hasFullBinMap = Boolean(market.binMap && typeof market.binMap.size === 'number' && market.binMap.size > 0);
    if (hasFullBinMap) {
      const isNewBinMapSlot = !st.prevMarket || slot > st.lastBinMapSlot;
      if (isNewBinMapSlot && st.prevMarket) {
        const interSlot = inferInterSlotActivity(st.prevMarket, market);
        const execPx = st.prevMarket.activePrice > 0
          ? (st.prevMarket.activePrice + market.activePrice) / 2
          : market.activePrice;
        for (const ev of interSlot) {
          if (ev.source === 'ONCHAIN_FEE_ACCUMULATOR' && execPx > 0) {
            st.pendingMarkouts.push({
              dueAt: nowMs + cfg.markoutHorizonMs,
              slot,
              side: ev.side,
              execPrice: execPx
            });
          }
        }
      }
      if (isNewBinMapSlot) {
        st.prevMarket = market;
        st.lastBinMapSlot = slot;
      }
    }

    const stillPending = [];
    for (const pm of st.pendingMarkouts) {
      if (nowMs >= pm.dueAt && slot > pm.slot) {
        if (nowMs - pm.dueAt <= cfg.markoutRetentionMs && pm.execPrice > 0) {
          const bps = pm.side === 'SELL'
            ? ((market.activePrice - pm.execPrice) / pm.execPrice) * 10000
            : ((pm.execPrice - market.activePrice) / pm.execPrice) * 10000;
          if (pm.side === 'SELL') st.bidMarkouts.push({at: nowMs, bps});
          else st.askMarkouts.push({at: nowMs, bps});
        }
      } else {
        stillPending.push(pm);
      }
    }
    st.pendingMarkouts = stillPending.slice(-64);
    const cutMs = nowMs - cfg.markoutRetentionMs;
    st.bidMarkouts = st.bidMarkouts.filter(m => m.at >= cutMs);
    st.askMarkouts = st.askMarkouts.filter(m => m.at >= cutMs);

    const mean = arr => arr.length ? arr.reduce((s, x) => s + x.bps, 0) / arr.length : null;
    const bidBps = mean(st.bidMarkouts);
    const askBps = mean(st.askMarkouts);
    const toxicBid = st.bidMarkouts.length >= cfg.toxicMarkoutMinSamples && Number.isFinite(bidBps) && bidBps < -cfg.toxicMarkoutBps;
    const toxicAsk = st.askMarkouts.length >= cfg.toxicMarkoutMinSamples && Number.isFinite(askBps) && askBps < -cfg.toxicMarkoutBps;

    st.latestToxicFlow = {
      toxicBid,
      toxicAsk,
      bidMarkoutCount: st.bidMarkouts.length,
      bidMarkoutBps: bidBps,
      askMarkoutCount: st.askMarkouts.length,
      askMarkoutBps: askBps
    };

    return {
      features: computeSlotSeriesFeatures(st.priceSamples, cfg),
      toxicFlow: st.latestToxicFlow
    };
  }

  function evaluatePool({cand, market, position = null, allocSol = 1.0}) {
    const obs = observeMarket(market);
    const st = market?.pool ? poolStates.get(market.pool) : null;

    if (position) {
      const posKey = String(position.address || position.id || `${market.pool}:${position.lowerBinId}:${position.upperBinId}`);
      if (market.activeId >= position.lowerBinId && market.activeId <= position.upperBinId) {
        st?.touchedPositions.add(posKey);
      }
      const enrichedPos = {
        ...position,
        touchedRange: Boolean(position.touchedRange || st?.touchedPositions.has(posKey))
      };
      return evaluatePositionDecision({
        position: enrichedPos,
        market,
        features: obs?.features ?? null,
        toxicFlow: obs?.toxicFlow ?? null,
        config: cfg
      });
    }

    return evaluateEntryDecision({
      cand,
      market,
      features: obs?.features ?? null,
      toxicFlow: obs?.toxicFlow ?? null,
      allocSol,
      config: cfg
    });
  }

  function getPoolState(pool) {
    const st = poolStates.get(pool);
    if (!st) return null;
    return {
      sampleCount: st.priceSamples.length,
      lastSlot: st.lastSlot,
      features: computeSlotSeriesFeatures(st.priceSamples, cfg),
      toxicFlow: {...st.latestToxicFlow}
    };
  }

  function clearPool(pool) {
    poolStates.delete(pool);
  }

  return {
    version: POLICY_VERSION,
    config: cfg,
    observeMarket,
    evaluatePool,
    getPoolState,
    clearPool
  };
}
