// Autonomous 3-Strategy Parallel Meteora Global Pool Hunter & 100% Mainnet-Physics Shadow Bot Engine.
// Zero manual configuration, zero signing, zero sendTransaction:
// 1. Live Meteora global pool discovery + strategy-specific multi-factor scoring
// 2. Shared zero-bloat Mainnet RPC BinArray snapshots across 3 concurrent strategy vaults:
//    - CONSERVATIVE (稳健深水护城河)
//    - BALANCED     (均衡六层自适应)
//    - AGGRESSIVE   (激进高频捕费猎手)
// 3. 100% Authentic Mainnet DLMM Physics:
//    - Exact constant-sum Q64.64 bin inventory conversion (binId < activeId => 100% SOL, binId > activeId => 100% Token X)
//    - Exact diluted pro-rata fee conservation: myFee = realOnChainBinFee * L_bot / (L_chain + L_bot)
//    - Exact IntegerKernel.quoteMMExactIn entry/exit cross-bin swap slippage (zero synthetic liquidity bailout)
//    - Solana position rent lockup (0.0574 SOL refunded on close_position) + burned priority/base tx fees
import {randomUUID} from 'node:crypto';
import {IntegerKernel as K} from '../../integer.mjs';
import {quoteSpotSwap, quoteLpDeposit, rawToHuman} from './simulator-core.mjs';
import {buildLpCloseXray} from './tx-xray.mjs';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const STABLE_QUOTE_MINTS = new Set([USDC_MINT, USDT_MINT]);
const TIER1_ANCHOR_SYMBOLS = new Set([
  'SOL',
  'CBBTC',
  'WBTC',
  'BTC',
  'ETH',
  'WETH',
  'WSTETH',
  'JLP',
  'JITOSOL',
  'MSOL',
  'BSOL',
  'INF'
]);
const TIER2_MAJOR_SYMBOLS = new Set([
  'HYPE',
  'JUP',
  'RAY',
  'MET',
  'PYTH',
  'DOGE',
  'ZEC',
  'BONK',
  'WIF',
  'LINK',
  'SUI'
]);
const METEORA_API_BASE = 'https://dlmm.datapi.meteora.ag';
const POSITION_RENT_SOL = 0.0574; // Real Solana Meteora Position V2 rent-exempt lamports (refunded on close)
// Frozen shadow-arena version. Any rule change must bump this and start a fresh, archived run.
export const STRATEGY_VERSION = 'v2';
// Never open / rebalance on a snapshot older than this: shadow fills must use prices that still exist on-chain.
const MAX_SNAPSHOT_AGE_MS = 15000;
// Our liquidity may be at most this share of total pool depth, and at most this share of any non-empty bin.
const MAX_POOL_DEPTH_SHARE = 0.05;
const MAX_BIN_SHARE_PCT = 25;

function snapshotIsFresh(market) {
  return Number.isFinite(market?.receivedAt) && Date.now() - market.receivedAt <= MAX_SNAPSHOT_AGE_MS;
}

export function classifyAssetTier({symbolX, mintX, mintY, tvl = 0, binStep = 100, holders = 0, marketCap = 0}) {
  const symUpper = String(symbolX || '').toUpperCase();
  const baseIsSol = mintX === WSOL_MINT && STABLE_QUOTE_MINTS.has(mintY);
  if (baseIsSol && tvl >= 35000 && binStep <= 20) return 'TIER_1_ANCHOR';
  if (TIER1_ANCHOR_SYMBOLS.has(symUpper) && tvl >= 45000 && binStep <= 20) return 'TIER_1_ANCHOR';
  if (
    tvl >= 75000 &&
    binStep <= 55 &&
    (TIER2_MAJOR_SYMBOLS.has(symUpper) || (marketCap >= 25000000 && holders >= 8000) || tvl >= 250000)
  ) {
    return 'TIER_2_LARGE_CAP';
  }
  return 'TIER_3_SATELLITE';
}

function isBaseSolMarket(market) {
  return market?.mintX === WSOL_MINT;
}

export function canonicalAssetKey(item) {
  if (!item) return '';
  if (item.baseIsSol || item.mintX === WSOL_MINT) return 'SOL_USD_STABLE';
  const sym = String(item.symbolX || '').toUpperCase();
  if (sym === 'CBBTC' || sym === 'WBTC' || sym === 'BTC') return 'BTC_GROUP';
  if (sym === 'ETH' || sym === 'WETH' || sym === 'WSTETH') return 'ETH_GROUP';
  return sym;
}

function marketExitDepthSol(market) {
  if (!market) return 0;
  if (!isBaseSolMarket(market)) return market.exitDepthQuote || 0;
  // For SOL/USDC (mintX=WSOL, mintY=USDC), closing converts USDC -> SOL by buying X across Ask bins [activeId..+exitDepthBins]
  const exitBins = Math.max(1, Math.round(Math.max(200, Math.min(1000, 8 * (market.binStep || 10))) / Math.max(1, market.binStep || 10)));
  let askSol = 0;
  for (let k = 0; k <= exitBins; k++) {
    const b = market.binMap?.get(market.activeId + k);
    if (b) askSol += b.xHuman || 0;
  }
  return askSol;
}

export function computeTieredSlotBudget(spec, deployableSol, freeSlots, assetTier = 'TIER_2_LARGE_CAP') {
  const baseEqual = deployableSol / Math.max(1, freeSlots);
  if (assetTier === 'TIER_1_ANCHOR') {
    const anchorCap = spec.initialVaultSol * (spec.id === 'conservative' || spec.id === 'balanced' ? 0.42 : 0.38);
    return Math.min(deployableSol, anchorCap, baseEqual * 1.3);
  }
  if (assetTier === 'TIER_2_LARGE_CAP') {
    return Math.min(deployableSol, spec.initialVaultSol * 0.34, baseEqual);
  }
  // TIER_3_SATELLITE: hard tail-risk cap so no single meme/altcoin can ever blow up a vault!
  const satCapRatio =
    spec.id === 'conservative' ? 0.12 : spec.id === 'balanced' ? 0.16 : spec.id === 'sol_sniper' ? 0.18 : 0.22;
  return Math.min(deployableSol, spec.initialVaultSol * satCapRatio, baseEqual);
}

export const STRATEGY_SPECS = [
  {
    id: 'alpha_portfolio',
    name: '全天候核心·卫星组合',
    shortLabel: '★核心卫星组合',
    tagline: '蓝筹窄幅套利底仓 + 30m脉冲纯SOL翼 + 市场宽度现金盾 + 棘轮锁利',
    accent: 'emerald',
    isPortfolioCombo: true,
    initialVaultSol: 20,
    maxConcurrentBots: 5,
    minTvlUsd: 20000,
    minExitSol: 4.0,
    maxEntryImpactBps: 55,
    widthScale: 0.72,
    rebalanceOutMs: 120000,
    stopLossPct: -3.2,
    allowDowntrend: false
  },
  {
    id: 'conservative',
    name: '稳健深水护城河',
    shortLabel: '稳健深水',
    tagline: 'TVL≥$40K深水池 · 宽幅防守区间 · 严控无常与滑点',
    accent: 'cyan',
    initialVaultSol: 20,
    maxConcurrentBots: 3,
    minTvlUsd: 40000,
    minExitSol: 2.0,
    maxEntryImpactBps: 95,
    widthScale: 1.22,
    rebalanceOutMs: 480000,
    stopLossPct: -5.0,
    allowDowntrend: false
  },
  {
    id: 'balanced',
    name: '均衡六层自适应',
    shortLabel: '均衡自适应',
    tagline: '六层动态Regime切换 · 费效与深度最优夏普',
    accent: 'violet',
    initialVaultSol: 20,
    maxConcurrentBots: 3,
    minTvlUsd: 12000,
    minExitSol: 0.45,
    maxEntryImpactBps: 165,
    widthScale: 1.0,
    rebalanceOutMs: 180000,
    stopLossPct: -7.5,
    allowDowntrend: false
  },
  {
    id: 'aggressive',
    name: '激进高频捕费猎手',
    shortLabel: '激进高频',
    tagline: '窄幅聚拢高周转 · 贴身追单极致捕获链上手续费',
    accent: 'gold',
    initialVaultSol: 20,
    maxConcurrentBots: 3,
    minTvlUsd: 5000,
    minExitSol: 0.12,
    maxEntryImpactBps: 220,
    widthScale: 0.62,
    rebalanceOutMs: 22000,
    stopLossPct: -10.0,
    allowDowntrend: true
  },
  {
    id: 'sol_sniper',
    name: '单边纯SOL脉冲接针',
    shortLabel: '纯SOL接针',
    tagline: '0买币0开门税 · 30m实时脉冲选池 · 100%纯SOL倒金字塔接针吃反抽',
    accent: 'rose',
    singleSidedSol: true,
    initialVaultSol: 20,
    maxConcurrentBots: 3,
    minTvlUsd: 15000,
    minExitSol: 1.0,
    maxEntryImpactBps: 80,
    widthScale: 1.15,
    rebalanceOutMs: 28000,
    stopLossPct: -4.5,
    allowDowntrend: false
  }
];

const STRATEGY_MAP = new Map(STRATEGY_SPECS.map(s => [s.id, s]));

export function scorePoolCandidate(rawPool, strategyProfile = 'balanced') {
  const addr = rawPool?.address;
  const tx = rawPool?.token_x;
  const ty = rawPool?.token_y;
  if (!addr || !tx?.address || !ty?.address) return null;

  const spec = STRATEGY_MAP.get(strategyProfile) || STRATEGY_MAP.get('balanced');
  const symbolX = String(tx.symbol || addr.slice(0, 4)).trim().slice(0, 18);
  const symbolY = String(ty.symbol || 'SOL').trim().slice(0, 10);
  const tvl = Number(rawPool.tvl) || 0;
  const vol24h = Number(rawPool.volume?.['24h'] ?? rawPool.trade_volume_24h) || 0;
  const fees24h = Number(rawPool.fees?.['24h'] ?? rawPool.fees_24h) || 0;
  const binStep = Number(rawPool.pool_config?.bin_step ?? rawPool.bin_step) || 0;
  const dynFeePct = Number(rawPool.dynamic_fee_pct ?? rawPool.pool_config?.base_fee_pct) || 0;
  const currentPrice = Number(rawPool.current_price) || 0;
  const minTvl = spec.minTvlUsd;

  if (rawPool.is_blacklisted === true) {
    return {
      pool: addr, symbolX, symbolY, mintX: tx.address, mintY: ty.address,
      tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
      feeTvl24hPct: 0, turnover24h: 0, score: 0,
      stage: 'REJECTED', rejectReason: '黑名单池已过滤'
    };
  }
  const quoteIsSol = ty.address === WSOL_MINT && tx.address !== WSOL_MINT;
  const baseIsSol = tx.address === WSOL_MINT && STABLE_QUOTE_MINTS.has(ty.address);
  if (!quoteIsSol && !baseIsSol) return null;

  const assetTier = classifyAssetTier({
    symbolX,
    mintX: tx.address,
    mintY: ty.address,
    tvl,
    binStep,
    holders: Number(tx.holders) || 0,
    marketCap: Number(tx.market_cap) || 0
  });

  if (tvl < minTvl) {
    return {
      pool: addr, symbolX, symbolY, mintX: tx.address, mintY: ty.address,
      tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
      feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
      turnover24h: tvl > 0 ? vol24h / tvl : 0,
      score: Math.round(Math.min(25, (tvl / minTvl) * 20) * 10) / 10,
      stage: 'REJECTED',
      rejectReason: `TVL 低于安全线 ($${Math.round(tvl).toLocaleString()} < $${(minTvl / 1000).toFixed(0)}K)`
    };
  }
  if (vol24h < 2500 || fees24h < 15) {
    return {
      pool: addr, symbolX, symbolY, mintX: tx.address, mintY: ty.address,
      tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
      feeTvl24hPct: (fees24h / tvl) * 100,
      turnover24h: vol24h / tvl,
      score: 28,
      stage: 'REJECTED',
      rejectReason: '24h 换手与费产出不足 (DEAD_FLOW)'
    };
  }

  if (!baseIsSol && tx.freeze_authority_disabled === false && strategyProfile !== 'aggressive') {
    return {
      pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
      tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
      feeTvl24hPct: 0, turnover24h: 0, score: 0,
      stage: 'REJECTED', rejectReason: '代币未放弃冻结权限 (FREEZE_RISK)'
    };
  }

  if (strategyProfile === 'conservative') {
    if (binStep < 4 || binStep > 50) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 20,
        stage: 'REJECTED',
        rejectReason: binStep < 4 ? `稳健组禁做<4bps超窄HFT池 (${binStep}bps)` : `稳健组禁入高步长池 (${binStep}bps > 50bps)`
      };
    }
    if (assetTier !== 'TIER_1_ANCHOR') {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 21,
        stage: 'REJECTED', rejectReason: '稳健组只做主权大币（SOL/稳定币、BTC、ETH、LST、JLP）'
      };
    }
    if (!baseIsSol && typeof tx.holders === 'number' && tx.holders > 0 && tx.holders < 2000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 22,
        stage: 'REJECTED', rejectReason: `稳健池持币人数不足 (${tx.holders} < 2000)`
      };
    }
    if (!baseIsSol && typeof tx.market_cap === 'number' && tx.market_cap > 0 && tx.market_cap < 5000000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 24,
        stage: 'REJECTED', rejectReason: `稳健池市值低于 $5M 安全线`
      };
    }
  }

  // Orthogonal Niche #2: balanced EXCLUSIVELY hunts Ecosystem Mid/Large-Cap (6-55bps) — NEVER duplicates Sovereign Big Coins!
  if (strategyProfile === 'balanced') {
    if (assetTier === 'TIER_1_ANCHOR') {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 25,
        stage: 'REJECTED', rejectReason: '主权大币归属稳健组，均衡组专攻生态中大盘高费差池'
      };
    }
    if (binStep < 6 || binStep > 55) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 20,
        stage: 'REJECTED', rejectReason: `均衡组聚焦 6~55bps 生态费差带 (当前 ${binStep}bps)`
      };
    }
    if (!baseIsSol && typeof tx.holders === 'number' && tx.holders > 0 && tx.holders < 1200) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 22,
        stage: 'REJECTED', rejectReason: `均衡池持币人数不足 (${tx.holders} < 1200)`
      };
    }
    if (!baseIsSol && typeof tx.market_cap === 'number' && tx.market_cap > 0 && tx.market_cap < 2000000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 24,
        stage: 'REJECTED', rejectReason: `均衡池市值低于 $2M 防归零线`
      };
    }
  }

  // Orthogonal Niche #4: aggressive EXCLUSIVELY hunts >=8bps high-turnover / dynamic-fee surge pools — NEVER <8bps or Sovereign slow pools!
  if (strategyProfile === 'aggressive') {
    if (assetTier === 'TIER_1_ANCHOR' || binStep < 8) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 20,
        stage: 'REJECTED', rejectReason: '激进组禁入<8bps或主权慢池，专捕高换手动态溢价池'
      };
    }
    if (!baseIsSol && typeof tx.holders === 'number' && tx.holders > 0 && tx.holders < 600) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 18,
        stage: 'REJECTED', rejectReason: `激进池防貔貅地址底线 (${tx.holders} < 600)`
      };
    }
    if (!baseIsSol && typeof tx.market_cap === 'number' && tx.market_cap > 0 && tx.market_cap < 1000000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100, turnover24h: vol24h / tvl, score: 19,
        stage: 'REJECTED', rejectReason: `激进池市值低于 $1M 底线`
      };
    }
  }

  if (strategyProfile === 'alpha_portfolio') {
    if (!baseIsSol && tx.freeze_authority_disabled === false) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: 0, turnover24h: 0, score: 0,
        stage: 'REJECTED', rejectReason: '冻结权限风险过滤'
      };
    }
    if (binStep < 4 || binStep > 55) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 20,
        stage: 'REJECTED',
        rejectReason: binStep < 4 ? `组合禁做<4bps高频磨损池 (${binStep}bps)` : `组合严禁高税率土狗池 (${binStep}bps > 55bps)`
      };
    }
    if (!baseIsSol && typeof tx.holders === 'number' && tx.holders > 0 && tx.holders < 1500) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 22,
        stage: 'REJECTED',
        rejectReason: `持币人数不足蓝筹标准 (${tx.holders} < 1500)`
      };
    }
    if (!baseIsSol && typeof tx.market_cap === 'number' && tx.market_cap > 0 && tx.market_cap < 2000000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 24,
        stage: 'REJECTED',
        rejectReason: `市值低于组合防归零底线 ($${Math.round(tx.market_cap / 1e3)}K < $2M)`
      };
    }
    const has30m = rawPool.fees?.['30m'] != null;
    const f30 = Number(rawPool.fees?.['30m']) || 0;
    const liveDailyPct = tvl > 0 ? ((f30 * 48) / tvl) * 100 : (fees24h / tvl) * 100;
    const minLiveDailyPct = assetTier === 'TIER_1_ANCHOR' ? 0.12 : 0.25;
    const minF30Usd = assetTier === 'TIER_1_ANCHOR' ? 2.5 : 3.5;
    if (has30m && (f30 < minF30Usd || liveDailyPct < minLiveDailyPct)) {
      return {
        pool: addr, symbolX, symbolY, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100,
        turnover24h: vol24h / tvl,
        score: 29,
        stage: 'REJECTED',
        rejectReason: `30m 实时套利流休眠 (${liveDailyPct.toFixed(2)}%/日 < ${minLiveDailyPct}%/日)`
      };
    }
  }

  // Orthogonal Niche #3: sol_sniper EXCLUSIVELY hunts >=8bps high-amplitude pulse pools — NEVER wastes bullets on slow BTC/ETH/SOL-USDC!
  if (strategyProfile === 'sol_sniper') {
    if (assetTier === 'TIER_1_ANCHOR' || binStep < 8) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 20,
        stage: 'REJECTED',
        rejectReason: '纯SOL接针组禁入低波大饼/超窄慢池，专打≥8bps高弹性脉冲'
      };
    }
    if (!baseIsSol && tx.freeze_authority_disabled === false) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 0,
        stage: 'REJECTED',
        rejectReason: '代币未放弃冻结权限 (FREEZE_RISK)'
      };
    }
    if (!baseIsSol && typeof tx.holders === 'number' && tx.holders > 0 && tx.holders < 800) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 15,
        stage: 'REJECTED',
        rejectReason: `持币地址过少防貔貅/归零 (${tx.holders} < 800)`
      };
    }
    if (!baseIsSol && typeof tx.market_cap === 'number' && tx.market_cap > 0 && tx.market_cap < 1000000) {
      return {
        pool: addr, symbolX, symbolY, baseIsSol, assetTier, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: tvl > 0 ? (fees24h / tvl) * 100 : 0,
        turnover24h: tvl > 0 ? vol24h / tvl : 0,
        score: 18,
        stage: 'REJECTED',
        rejectReason: `市值低于接针防归零底线 ($${Math.round(tx.market_cap / 1e3)}K < $1M)`
      };
    }
    const has30m = rawPool.fees?.['30m'] != null;
    const fees30m = Number(rawPool.fees?.['30m']) || 0;
    const impliedDailyFee = has30m ? fees30m * 48 : fees24h;
    const liveDailyPct = tvl > 0 ? (impliedDailyFee / tvl) * 100 : 0;
    const pulseAccel = has30m && fees24h > 0 ? impliedDailyFee / fees24h : 1.0;
    if ((has30m && (fees30m < 6 || pulseAccel < 0.38)) || liveDailyPct < 0.35) {
      return {
        pool: addr, symbolX, symbolY, mintX: tx.address, mintY: ty.address,
        tvl, vol24h, fees24h, binStep, dynFeePct, currentPrice,
        feeTvl24hPct: (fees24h / tvl) * 100,
        turnover24h: vol24h / tvl,
        score: 30,
        stage: 'REJECTED',
        rejectReason:
          liveDailyPct < 0.35
            ? `实时费率过低 (${liveDailyPct.toFixed(2)}%/日 < 0.35%/日)`
            : `30m 实时热度退潮 (脉冲比 ${pulseAccel.toFixed(2)}x)`
      };
    }
  }

  const feeTvlRatio = fees24h / tvl;
  const turnover = vol24h / tvl;
  // Concentration-adjusted effective yield: ultra-tight Anchor pools (1-10bps) concentrate active LP fees 2.8x-3.8x vs wide passive TVL
  const concBoost =
    assetTier === 'TIER_1_ANCHOR'
      ? binStep <= 5 ? 3.8 : binStep <= 10 ? 3.0 : 2.1
      : binStep <= 10 ? 2.2 : binStep <= 25 ? 1.55 : 1.0;
  const effectiveYield = Math.min(0.18, feeTvlRatio * concBoost);
  const feeScore = Math.min(44, Math.sqrt(effectiveYield / 0.08) * 38 + (effectiveYield > 0.008 ? 4 : 0));
  const depthLog = Math.max(0, Math.log10(Math.max(1000, tvl)) - 4);
  const depthScore = Math.min(26, depthLog * 11.5 + 4);
  const turnScore = turnover > 50 ? 9 : Math.min(18, Math.log1p(turnover) * 6.2);
  const gridScore = binStep >= 4 && binStep <= 30 ? 16 : binStep <= 100 ? 14 : binStep <= 200 ? 9 : 6;

  let totalScore = feeScore + depthScore + turnScore + gridScore;
  if (strategyProfile === 'conservative') {
    const conTierBonus = assetTier === 'TIER_1_ANCHOR' ? 24 : 4;
    // Prefer correlated crypto pairs (WBTC/SOL, cbBTC/SOL, ETH/SOL) slightly over USD directional pairs
    const corrPairBonus = !baseIsSol && assetTier === 'TIER_1_ANCHOR' ? 5 : 0;
    totalScore = depthScore * 1.5 + feeScore * 0.8 + turnScore * 0.72 + gridScore * 1.05 + conTierBonus + corrPairBonus;
  } else if (strategyProfile === 'balanced') {
    // Ecosystem Mid/Large-Cap specialist: reward TIER_2_LARGE_CAP & 10-30bps high fee margin
    const ecoBonus = assetTier === 'TIER_2_LARGE_CAP' ? 14 : 0;
    const spreadBonus = binStep >= 10 && binStep <= 30 ? 6 : 0;
    totalScore = feeScore * 1.05 + depthScore * 1.05 + turnScore * 0.95 + gridScore + ecoBonus + spreadBonus;
  } else if (strategyProfile === 'aggressive') {
    const dynSurgeBonus = dynFeePct * 100 > binStep * 1.08 ? Math.min(12, ((dynFeePct * 100) / Math.max(8, binStep) - 1) * 18) : 0;
    totalScore = feeScore * 1.32 + turnScore * 1.25 + depthScore * 0.5 + gridScore * 0.85 + dynSurgeBonus;
  } else if (strategyProfile === 'sol_sniper') {
    const fees30m = Number(rawPool.fees?.['30m']) || (fees24h / 48);
    const liveDailyYield = Math.min(0.25, ((fees30m * 48) / tvl) * concBoost);
    const pulseFeeScore = Math.min(48, Math.sqrt(liveDailyYield / 0.08) * 40);
    const pulseAccel = fees24h > 0 ? Math.min(2.2, (fees30m * 48) / fees24h) : 1.0;
    const accelBonus = pulseAccel >= 1.05 ? Math.min(14, (pulseAccel - 0.9) * 12) : 0;
    const stepSweetSpot = binStep >= 10 && binStep <= 80 ? 6 : 0;
    totalScore = pulseFeeScore * 1.12 + depthScore * 0.8 + gridScore * 0.95 + accelBonus + stepSweetSpot;
  } else if (strategyProfile === 'alpha_portfolio') {
    const fees30m = Number(rawPool.fees?.['30m']) || (fees24h / 48);
    const liveDailyRatio = Math.min(0.12, (fees30m * 48) / tvl);
    const blendedYield = Math.max(feeTvlRatio * 0.55 + liveDailyRatio * 0.45, liveDailyRatio);
    const concMultiplier = binStep <= 5 ? 3.2 : binStep <= 10 ? 2.5 : binStep <= 25 ? 1.85 : 1.15;
    const entryTaxPenalty = (binStep / 10000) * 160;
    const netEvScore = Math.min(52, Math.sqrt(Math.min(0.18, blendedYield * concMultiplier) / 0.04) * 38) - entryTaxPenalty;
    const holderBonus = baseIsSol ? 10 : typeof tx.holders === 'number' && tx.holders > 1000 ? Math.min(12, Math.log10(tx.holders) * 2.4) : 6;
    const lowStepBonus = binStep >= 4 && binStep <= 25 ? 16 : 8;
    const tierBalanceBonus = assetTier === 'TIER_1_ANCHOR' ? 8 : assetTier === 'TIER_2_LARGE_CAP' ? 9 : -2;
    totalScore = netEvScore + depthScore * 0.9 + holderBonus + lowStepBonus + tierBalanceBonus;
  }
  const finalScore = Math.round(Math.max(1, Math.min(99, totalScore)) * 10) / 10;

  return {
    pool: addr,
    symbolX,
    symbolY,
    baseIsSol,
    assetTier,
    mintX: tx.address,
    mintY: ty.address,
    decimalsX: tx.decimals ?? 6,
    decimalsY: ty.decimals ?? 9,
    tvl,
    vol24h,
    fees24h,
    binStep,
    dynFeePct,
    currentPrice,
    feeTvl24hPct: feeTvlRatio * 100,
    turnover24h: turnover,
    score: finalScore,
    stage: finalScore >= 46 ? 'QUALIFIED' : 'WATCHLIST',
    rejectReason: finalScore >= 46 ? null : '综合费效评分未进前排'
  };
}

function buildMiniSpectrum(market, bot) {
  if (!market?.nearbyBins?.length) return [];
  const botBinMap = new Map((bot?.bins ?? []).map(b => [b.binId, b]));
  const slice = market.nearbyBins.filter(b => Math.abs(b.binId - market.activeId) <= 16);
  return slice.map(b => {
    const bb = botBinMap.get(b.binId);
    const botVal = bb ? (bb.currentY || 0) + (bb.currentX || 0) * market.activePrice : 0;
    return {
      binId: b.binId,
      bidSol: Number(b.yHuman.toFixed(4)),
      askSol: Number((b.xHuman * b.price).toFixed(4)),
      botSol: Number(botVal.toFixed(4)),
      isActive: b.binId === market.activeId,
      inBotRange: bot ? b.binId >= bot.lowerBinId && b.binId <= bot.upperBinId : false
    };
  });
}

function createFreshVaultState(spec) {
  return {
    id: spec.id,
    name: spec.name,
    shortLabel: spec.shortLabel,
    tagline: spec.tagline,
    accent: spec.accent,
    maxConcurrentBots: spec.maxConcurrentBots,
    initialVaultSol: spec.initialVaultSol,
    cashSol: spec.initialVaultSol,
    realizedPnlSol: 0,
    totalFeesEarnedSol: 0,
    totalGasSimulatedSol: 0,
    totalSwapSlippageSol: 0,
    totalRebalances: 0,
    interceptedTxCount: 0,
    peakNavSol: spec.initialVaultSol,
    maxDrawdownPct: 0,
    peakNavUsd: null,
    maxDrawdownUsdPct: 0,
    cooldownPools: new Map(), // pool -> { untilMs, reason }
    activeBots: new Map(), // pool -> bot
    closedBotHistory: [],
    sparkline: []
  };
}

export function createAutoHunterEngine({
  loadPoolMarket,
  listLocalPools,
  fetchCandles,
  enableNetworkRpc = true,
  stopLossCooldownMs = 60 * 60 * 1000,
  logger = null,
  fetcher = fetch
}) {
  let startedAt = Date.now();
  const running = true; // 100% Autonomous Hosting — Always-On!

  const strategyVaults = new Map(STRATEGY_SPECS.map(s => [s.id, createFreshVaultState(s)]));
  let rawPoolCache = [];
  let radarPools = [];
  let radarStats = {
    lastScanAt: 0,
    totalScanned: 0,
    solOrientedCount: 0,
    qualifiedCount: 0,
    rpcProbedCount: 0,
    activeBotCount: 0,
    distinctActivePools: 0
  };

  // Fidelity telemetry counters proving 100% live Mainnet execution physics
  const fidelityMetrics = {
    liveNetworkMode: Boolean(enableNetworkRpc),
    meteoraScanCycles: 0,
    mainnetRpcEvaluations: 0,
    staleArchiveFallbackUsed: false,
    syntheticLiquidityBailoutUsed: false,
    dilutedFeeConservationActive: true,
    constantSumBinConversionActive: true,
    positionRentLamportsModeled: true,
    netDeltaRebalanceActive: true,
    stopLossCooldownActive: true,
    onchainBroadcastCount: 0
  };

  const decisionFeed = [];
  const interceptedReceipts = [];
  const portfolioCurve = []; // { time, conservative, balanced, aggressive, totalNavSol }
  const priceTrails = new Map();

  let selectedFocusKey = null; // `${strategyId}:${pool}` or `pool`
  let probeCursor = 0;
  let allocRotation = 0; // Rotates strategy priority each tick so no vault is permanently starved by the cross-vault asset cap
  const MAX_VAULTS_PER_ASSET = 2; // Same underlying asset may be held by at most 2 of the 5 vaults (prevents correlated arena blow-ups)
  // USDC is the single accounting standard. Mechanics stay SOL-denominated; every vault is valued in USD via the SOL/USDC price.
  let solUsdPrice = null;
  let initialSolUsd = null; // SOL/USDC price when this run started -> initial USD capital of each vault
  function updateSolUsd(px) {
    if (!Number.isFinite(px) || px <= 0) return;
    solUsdPrice = px;
    if (initialSolUsd == null) initialSolUsd = px;
  }
  // Offline CI mode replays archived snapshots, so wall-clock freshness only applies to live Mainnet mode.
  function isFreshForTrading(market) {
    return !enableNetworkRpc || snapshotIsFresh(market);
  }
  let scanInFlight = false;
  let stepInFlight = false;
  let loopTimer = null;
  let lastGlobalScanAt = 0;
  let lastCheckpointAt = 0;

  function pushThought(level, tag, poolSymbol, message, extra = {}) {
    const entry = {
      id: `log-${randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      level,
      tag,
      poolSymbol,
      message,
      ...extra
    };
    decisionFeed.unshift(entry);
    if (decisionFeed.length > 160) decisionFeed.length = 160;
    logger?.logEvent(`THOUGHT_${level}`, {tag, poolSymbol, message, ...extra});
    return entry;
  }

  function recordReceipt(vault, rx) {
    vault.interceptedTxCount++;
    interceptedReceipts.unshift(rx);
    if (interceptedReceipts.length > 100) interceptedReceipts.length = 100;
    logger?.logTrade({
      receiptId: rx.id,
      strategyId: vault.id,
      strategyLabel: vault.shortLabel,
      slot: rx.slot,
      pool: rx.pool,
      pair: rx.pair,
      tradeType: rx.type,
      summary: rx.summary,
      packetBytes: rx.xray?.packetBytes,
      messageHash: rx.xray?.messageHash,
      computeUnits: rx.xray?.computeUnits,
      feeSol: rx.xray?.estimatedNetworkFeeSol,
      instructions: (rx.xray?.instructions ?? []).map(i => `${i.programLabel}::${i.name}`),
      strategyCashSolAfter: Number(vault.cashSol.toFixed(6))
    });
  }

  function computeVaultSummary(vault) {
    let deployedValueSol = 0;
    let openUnrealizedPnlSol = 0;
    let unclaimedFeesSol = 0;
    let lockedRentSol = 0;
    let coreSleeveCount = 0;
    let sniperSleeveCount = 0;
    let boostSleeveCount = 0;
    for (const bot of vault.activeBots.values()) {
      deployedValueSol += bot.currentValueSol;
      openUnrealizedPnlSol += bot.pnlSol;
      unclaimedFeesSol += bot.unclaimedFeeSol;
      lockedRentSol += bot.lockedRentSol || 0;
      if (bot.sleeveRole === 'CORE_ARB') coreSleeveCount++;
      else if (bot.sleeveRole === 'PULSE_SNIPER') sniperSleeveCount++;
      else if (bot.sleeveRole === 'ALPHA_BOOST') boostSleeveCount++;
    }
    const totalNavSol = vault.cashSol + deployedValueSol;
    if (totalNavSol > vault.peakNavSol) vault.peakNavSol = totalNavSol;
    const ddPct = vault.peakNavSol > 0 ? ((totalNavSol - vault.peakNavSol) / vault.peakNavSol) * 100 : 0;
    if (ddPct < vault.maxDrawdownPct) vault.maxDrawdownPct = ddPct;

    const netPnlSol = totalNavSol - vault.initialVaultSol;
    const closed = vault.closedBotHistory;
    const wins = closed.filter(c => c.realizedSol > 0).length;

    // USDC-standard valuation & benchmark decomposition:
    //   netPnlUsd = solPriceEffectUsd (what holding the initial SOL would have done) + strategyEffectUsd (what the strategy added)
    let usd = {};
    if (Number.isFinite(solUsdPrice) && Number.isFinite(initialSolUsd)) {
      const totalNavUsd = totalNavSol * solUsdPrice;
      const initialUsd = vault.initialVaultSol * initialSolUsd;
      const benchHoldSolUsd = vault.initialVaultSol * solUsdPrice;
      if (vault.peakNavUsd == null || totalNavUsd > vault.peakNavUsd) vault.peakNavUsd = totalNavUsd;
      const ddUsdPct = vault.peakNavUsd > 0 ? ((totalNavUsd - vault.peakNavUsd) / vault.peakNavUsd) * 100 : 0;
      if (ddUsdPct < vault.maxDrawdownUsdPct) vault.maxDrawdownUsdPct = ddUsdPct;
      usd = {
        solUsdPrice,
        initialSolUsd,
        initialUsd,
        totalNavUsd,
        netPnlUsd: totalNavUsd - initialUsd,
        netPnlUsdPct: initialUsd > 0 ? ((totalNavUsd - initialUsd) / initialUsd) * 100 : 0,
        benchHoldUsdcUsd: initialUsd,
        benchHoldSolUsd,
        solPriceEffectUsd: benchHoldSolUsd - initialUsd,
        strategyEffectUsd: totalNavUsd - benchHoldSolUsd,
        maxDrawdownUsdPct: vault.maxDrawdownUsdPct
      };
    }

    return {
      id: vault.id,
      name: vault.name,
      shortLabel: vault.shortLabel,
      tagline: vault.tagline,
      accent: vault.accent,
      isPortfolioCombo: Boolean(STRATEGY_MAP.get(vault.id)?.isPortfolioCombo),
      sleeveBreakdown: {
        coreArb: coreSleeveCount,
        pulseSniper: sniperSleeveCount,
        alphaBoost: boostSleeveCount,
        breadthState: vault.lastBreadthState || 'RISK_ON'
      },
      maxConcurrentBots: vault.maxConcurrentBots,
      activeBotCount: vault.activeBots.size,
      initialVaultSol: vault.initialVaultSol,
      cashSol: vault.cashSol,
      deployedSol: deployedValueSol,
      lockedRentSol,
      utilizationPct: totalNavSol > 0 ? (deployedValueSol / totalNavSol) * 100 : 0,
      totalNavSol,
      netPnlSol,
      netPnlPct: vault.initialVaultSol > 0 ? (netPnlSol / vault.initialVaultSol) * 100 : 0,
      realizedPnlSol: vault.realizedPnlSol,
      openUnrealizedPnlSol,
      totalFeesEarnedSol: vault.totalFeesEarnedSol,
      unclaimedFeesSol,
      totalGasSimulatedSol: vault.totalGasSimulatedSol,
      totalSwapSlippageSol: vault.totalSwapSlippageSol,
      totalRebalances: vault.totalRebalances,
      interceptedTxCount: vault.interceptedTxCount,
      maxDrawdownPct: vault.maxDrawdownPct,
      closedCount: closed.length,
      winRatePct: closed.length > 0 ? (wins / closed.length) * 100 : null,
      sparkline: vault.sparkline,
      ...usd
    };
  }

  function getAggregateSummary(strategiesList) {
    const initialVaultSol = strategiesList.reduce((s, v) => s + v.initialVaultSol, 0);
    const totalNavSol = strategiesList.reduce((s, v) => s + v.totalNavSol, 0);
    const cashSol = strategiesList.reduce((s, v) => s + v.cashSol, 0);
    const deployedSol = strategiesList.reduce((s, v) => s + v.deployedSol, 0);
    const netPnlSol = totalNavSol - initialVaultSol;
    const realizedPnlSol = strategiesList.reduce((s, v) => s + v.realizedPnlSol, 0);
    const openUnrealizedPnlSol = strategiesList.reduce((s, v) => s + v.openUnrealizedPnlSol, 0);
    const totalFeesEarnedSol = strategiesList.reduce((s, v) => s + v.totalFeesEarnedSol, 0);
    const unclaimedFeesSol = strategiesList.reduce((s, v) => s + v.unclaimedFeesSol, 0);
    const totalGasSimulatedSol = strategiesList.reduce((s, v) => s + v.totalGasSimulatedSol, 0);
    const totalSwapSlippageSol = strategiesList.reduce((s, v) => s + v.totalSwapSlippageSol, 0);
    const totalRebalances = strategiesList.reduce((s, v) => s + v.totalRebalances, 0);
    const interceptedTxCount = strategiesList.reduce((s, v) => s + v.interceptedTxCount, 0);
    const activeBotCount = strategiesList.reduce((s, v) => s + v.activeBotCount, 0);
    const maxConcurrentBots = strategiesList.reduce((s, v) => s + v.maxConcurrentBots, 0);

    // Best performing strategy right now (USDC standard when price is known)
    const hasUsd = strategiesList.every(v => Number.isFinite(v.netPnlUsdPct));
    const leader = [...strategiesList].sort((a, b) =>
      hasUsd ? b.netPnlUsdPct - a.netPnlUsdPct : b.netPnlPct - a.netPnlPct
    )[0];
    const usdAgg = {};
    if (hasUsd) {
      const sumK = k => strategiesList.reduce((s, v) => s + v[k], 0);
      usdAgg.solUsdPrice = solUsdPrice;
      usdAgg.initialSolUsd = initialSolUsd;
      usdAgg.initialUsd = sumK('initialUsd');
      usdAgg.totalNavUsd = sumK('totalNavUsd');
      usdAgg.netPnlUsd = usdAgg.totalNavUsd - usdAgg.initialUsd;
      usdAgg.netPnlUsdPct = usdAgg.initialUsd > 0 ? (usdAgg.netPnlUsd / usdAgg.initialUsd) * 100 : 0;
      usdAgg.benchHoldSolUsd = sumK('benchHoldSolUsd');
      usdAgg.solPriceEffectUsd = sumK('solPriceEffectUsd');
      usdAgg.strategyEffectUsd = sumK('strategyEffectUsd');
    }

    return {
      running: true,
      mode: 'THREE_STRATEGY_AUTONOMOUS_ARENA',
      strategyVersion: STRATEGY_VERSION,
      accountingStandard: 'USDC',
      ...usdAgg,
      leaderStrategyId: leader?.id ?? 'balanced',
      leaderStrategyLabel: leader?.shortLabel ?? '均衡自适应',
      initialVaultSol,
      cashSol,
      deployedSol,
      utilizationPct: totalNavSol > 0 ? (deployedSol / totalNavSol) * 100 : 0,
      totalNavSol,
      netPnlSol,
      netPnlPct: initialVaultSol > 0 ? (netPnlSol / initialVaultSol) * 100 : 0,
      realizedPnlSol,
      openUnrealizedPnlSol,
      totalFeesEarnedSol,
      unclaimedFeesSol,
      totalGasSimulatedSol,
      totalSwapSlippageSol,
      totalRebalances,
      interceptedTxCount,
      activeBotCount,
      maxConcurrentBots
    };
  }

  async function persistCheckpointIfDue(force = false) {
    if (!logger) return;
    if (!force && Date.now() - lastCheckpointAt < 25000) return;
    lastCheckpointAt = Date.now();
    try {
      const serializedVaults = {};
      for (const [id, v] of strategyVaults.entries()) {
        serializedVaults[id] = {
          cashSol: v.cashSol,
          realizedPnlSol: v.realizedPnlSol,
          totalFeesEarnedSol: v.totalFeesEarnedSol,
          totalGasSimulatedSol: v.totalGasSimulatedSol,
          totalSwapSlippageSol: v.totalSwapSlippageSol,
          totalRebalances: v.totalRebalances,
          interceptedTxCount: v.interceptedTxCount,
          peakNavSol: v.peakNavSol,
          maxDrawdownPct: v.maxDrawdownPct,
          peakNavUsd: v.peakNavUsd,
          maxDrawdownUsdPct: v.maxDrawdownUsdPct,
          cooldownPools: Object.fromEntries(v.cooldownPools.entries()),
          activeBots: [...v.activeBots.values()],
          closedBotHistory: v.closedBotHistory.slice(0, 40),
          sparkline: v.sparkline.slice(-120)
        };
      }
      await logger.saveCheckpoint({
        arenaSchemaVersion: 2,
        strategyVersion: STRATEGY_VERSION,
        accountingStandard: 'USDC',
        initialSolUsd,
        solUsdPrice,
        startedAt,
        fidelityMetrics,
        vaults: serializedVaults,
        portfolioCurve: portfolioCurve.slice(-240),
        decisionFeed: decisionFeed.slice(0, 80),
        interceptedReceipts: interceptedReceipts.slice(0, 60)
      });
    } catch {}
  }

  async function restoreCheckpoint() {
    if (!logger) return false;
    const cp = await logger.loadCheckpoint();
    if (!cp || cp.arenaSchemaVersion !== 2 || !cp.vaults) return false;
    // Never mix ledgers across frozen rule versions: a different version starts a fresh run.
    if (cp.strategyVersion !== STRATEGY_VERSION) return false;
    startedAt = cp.startedAt || Date.now();
    if (Number.isFinite(cp.initialSolUsd)) initialSolUsd = cp.initialSolUsd;
    if (Number.isFinite(cp.solUsdPrice)) solUsdPrice = cp.solUsdPrice;
    let restoredBots = 0;
    for (const spec of STRATEGY_SPECS) {
      const sv = cp.vaults[spec.id];
      const v = strategyVaults.get(spec.id);
      if (!sv || !v) continue;
      v.cashSol = sv.cashSol ?? spec.initialVaultSol;
      v.realizedPnlSol = sv.realizedPnlSol || 0;
      v.totalFeesEarnedSol = sv.totalFeesEarnedSol || 0;
      v.totalGasSimulatedSol = sv.totalGasSimulatedSol || 0;
      v.totalSwapSlippageSol = sv.totalSwapSlippageSol || 0;
      v.totalRebalances = sv.totalRebalances || 0;
      v.interceptedTxCount = sv.interceptedTxCount || 0;
      v.peakNavSol = sv.peakNavSol || spec.initialVaultSol;
      v.maxDrawdownPct = sv.maxDrawdownPct || 0;
      v.peakNavUsd = Number.isFinite(sv.peakNavUsd) ? sv.peakNavUsd : null;
      v.maxDrawdownUsdPct = sv.maxDrawdownUsdPct || 0;
      v.cooldownPools.clear();
      for (const [pAddr, cd] of Object.entries(sv.cooldownPools ?? {})) {
        if (cd?.untilMs > Date.now()) v.cooldownPools.set(pAddr, cd);
      }
      v.activeBots.clear();
      for (const b of sv.activeBots ?? []) {
        if (b?.pool) {
          v.activeBots.set(b.pool, b);
          restoredBots++;
        }
      }
      v.closedBotHistory.splice(0, v.closedBotHistory.length, ...(sv.closedBotHistory ?? []));
      v.sparkline.splice(0, v.sparkline.length, ...(sv.sparkline ?? []));
    }
    portfolioCurve.splice(0, portfolioCurve.length, ...(cp.portfolioCurve ?? []));
    decisionFeed.splice(0, decisionFeed.length, ...(cp.decisionFeed ?? []));
    interceptedReceipts.splice(0, interceptedReceipts.length, ...(cp.interceptedReceipts ?? []));
    pushThought('BRAIN', '三策略断点恢复', 'SYSTEM', `已从磁盘恢复三大策略母基金及 ${restoredBots} 个在途真实主网影子 LP 仓位`);
    return true;
  }

  async function evaluate6LayerAdmission(spec, cand, market, sleeveOverride = null) {
    const trail = priceTrails.get(cand.pool) ?? [];
    if (!trail.length || trail[trail.length - 1].slot !== market.slot) {
      trail.push({t: market.receivedAt, price: market.activePrice, slot: market.slot});
      if (trail.length > 40) trail.shift();
      priceTrails.set(cand.pool, trail);
    }

    let returns = [];
    try {
      const cData = await fetchCandles(cand.pool, '5m', market);
      const candles = cData?.candles ?? [];
      for (let i = 1; i < candles.length; i++) {
        if (candles[i - 1].close > 0 && candles[i].close > 0) {
          returns.push(Math.log(candles[i].close / candles[i - 1].close));
        }
      }
    } catch {}
    if (returns.length < 3 && trail.length >= 2) {
      for (let i = 1; i < trail.length; i++) {
        returns.push(Math.log(trail[i].price / trail[i - 1].price));
      }
    }

    const recentRets = returns.slice(-12);
    const netTrend = recentRets.reduce((s, r) => s + r, 0);
    const absSum = recentRets.reduce((s, r) => s + Math.abs(r), 0);
    const efficiency = absSum > 1e-9 ? Math.abs(netTrend) / absSum : 0;
    const stepDrop = recentRets.length ? Math.min(...recentRets) : 0;
    const volatilityPct = recentRets.length
      ? Math.sqrt(recentRets.reduce((s, r) => s + r * r, 0) / recentRets.length) * 100
      : 0.8;

    const baseIsSol = isBaseSolMarket(market);
    const exitSolDepth = marketExitDepthSol(market);
    const totalPoolSolSide = baseIsSol ? market.totalPoolX : market.totalPoolY;
    if (exitSolDepth < spec.minExitSol && totalPoolSolSide < spec.minExitSol) {
      return {
        admitted: false,
        regime: 'SHALLOW_EXIT',
        volatilityPct,
        efficiency,
        netTrendPct: netTrend * 100,
        reason: `[${spec.shortLabel}] SOL 退出深度 ${exitSolDepth.toFixed(3)} SOL < ${spec.minExitSol} SOL`
      };
    }

    if (stepDrop < -0.18 || (netTrend < -0.25 && efficiency > 0.68)) {
      return {
        admitted: false,
        regime: 'STRESS_DUMP',
        volatilityPct,
        efficiency,
        netTrendPct: netTrend * 100,
        reason: `M02 暴跌毒流门禁拦截 (累计 ${(netTrend * 100).toFixed(1)}%, 效率 ${efficiency.toFixed(2)})`
      };
    }

    let regime = 'HEALTHY_RANGE';
    let baseHalfWidth = Math.max(4, Math.min(30, Math.round(900 / Math.max(25, market.binStep))));
    if (market.binStep <= 10) {
      // Ultra-tight 1-10bps Anchor pools (SOL/USDC 1bps/4bps, WBTC/SOL 5bps): ensure >= ±0.30% ~ ±1.0% band within 69-bin limit!
      baseHalfWidth = market.binStep <= 2 ? 30 : market.binStep <= 5 ? 22 : 14;
    }
    let halfWidth = Math.max(3, Math.min(33, Math.round(baseHalfWidth * spec.widthScale)));
    let shape = 'curve';

    if (efficiency > 0.58 && netTrend > 0.04) {
      regime = 'UPTREND';
      shape = spec.id === 'aggressive' ? 'spot' : 'bid_ask';
      halfWidth = Math.min(26, halfWidth + 2);
    } else if ((efficiency > 0.52 && netTrend < -0.025) || netTrend < -0.045) {
      regime = 'DOWNTREND_DEFENSIVE';
      shape = 'bid_ask';
      halfWidth = Math.min(28, halfWidth + 3);
    } else if (absSum < 0.015) {
      regime = 'TIGHT_RANGE';
      shape = spec.id === 'aggressive' ? 'spot' : 'curve';
      halfWidth = Math.max(3, Math.round(halfWidth * 0.8));
    } else {
      regime = 'HEALTHY_RANGE';
      if (spec.id === 'conservative') shape = 'curve';
      else if (spec.id === 'aggressive') shape = 'spot';
      else shape = cand.turnover24h > 6 ? 'spot' : 'curve';
    }

    if (spec.isPortfolioCombo) {
      const role = sleeveOverride || 'CORE_ARB';
      const useSingleSol = role === 'PULSE_SNIPER' || (role === 'ALPHA_BOOST' && (market.binStep > 20 || volatilityPct > 0.95));
      const liveYieldPct = cand.pulseDailyYieldPct || cand.feeTvl24hPct;
      if (useSingleSol) {
        const ladderBins =
          market.binStep <= 2
            ? 32
            : market.binStep <= 5
              ? 24
              : Math.max(5, Math.min(16, Math.round(480 / Math.max(8, market.binStep))));
        const loBin = baseIsSol ? market.activeId + 1 : market.activeId - ladderBins;
        const hiBin = baseIsSol ? market.activeId + ladderBins : market.activeId - 1;
        const admittedCombo = regime !== 'DOWNTREND_DEFENSIVE';
        return {
          admitted: admittedCombo,
          regime,
          shape: 'bid_ask',
          singleSidedSol: true,
          sleeveRole: role,
          sleeveLabel: role === 'PULSE_SNIPER' ? '纯SOL脉冲翼' : '机动增强翼',
          lowerBinId: loBin,
          upperBinId: hiBin,
          volatilityPct,
          efficiency,
          netTrendPct: netTrend * 100,
          expectedFee4hSol: ((liveYieldPct / 100) / 6) * 3.8 * 1.4,
          cvar95Sol: Math.max(0.003, (volatilityPct / 100) * 0.7 * 3.8),
          utilitySol: 0.02,
          layers: {
            l1Depth: `[组合·${role === 'PULSE_SNIPER' ? '纯SOL翼' : '机动翼'}] #${market.activeId} (${market.binStep}bps) · 深度 ${exitSolDepth.toFixed(1)} SOL`,
            l2Regime: `${regime} · 30m脉冲 ${liveYieldPct.toFixed(2)}%/日 · ${cand.assetTier || 'TIER_2'}`,
            l3Budget: `卫星仓 100%纯SOL (0开门税/0山寨敞口) · 分级风控限额`,
            l4Forecast: `波动 ${volatilityPct.toFixed(2)}% · 微针捕捉带 ${ladderBins} 格`,
            l5Utility: `BID_ASK [${loBin}~${hiBin}] · 浮盈棘轮锁利 + 止损 ${spec.stopLossPct}%`,
            l6Ledger: `三层核心卫星协同 + 全市场宽度现金护盾`
          },
          reason: !admittedCombo
            ? `[组合卫星] 趋势转弱防守空仓`
            : `[组合·纯SOL脉冲翼] 0税阶梯 [${loBin}~${hiBin}]`
        };
      }
      const coreHalf =
        market.binStep <= 2
          ? 28
          : market.binStep <= 5
            ? 20
            : Math.max(4, Math.min(14, Math.round(180 / Math.max(6, market.binStep))));
      const coreShape = role === 'CORE_ARB' ? 'curve' : 'spot';
      const admittedCore = regime !== 'DOWNTREND_DEFENSIVE' && (baseIsSol ? netTrend > -0.06 : netTrend > -0.04);
      return {
        admitted: admittedCore,
        regime,
        shape: coreShape,
        singleSidedSol: false,
        sleeveRole: role,
        sleeveLabel: cand.assetTier === 'TIER_1_ANCHOR' ? '主权蓝筹核' : role === 'CORE_ARB' ? '蓝筹套利核' : '机动增强仓',
        lowerBinId: market.activeId - coreHalf,
        upperBinId: market.activeId + coreHalf,
        volatilityPct,
        efficiency,
        netTrendPct: netTrend * 100,
        expectedFee4hSol: ((liveYieldPct / 100) / 6) * 5.0 * 2.4,
        cvar95Sol: Math.max(0.004, (volatilityPct / 100) * 0.9 * 5.0),
        utilitySol: 0.03,
        layers: {
          l1Depth: `[组合·${cand.assetTier === 'TIER_1_ANCHOR' ? '主权锚定核' : '蓝筹套利核'}] #${market.activeId} (${market.binStep}bps) · 深度 ${exitSolDepth.toFixed(1)} SOL`,
          l2Regime: `${regime} · CEX套利流 ${liveYieldPct.toFixed(2)}%/日 · 趋势 ${(netTrend * 100).toFixed(2)}%`,
          l3Budget: `分级超配核心仓 (${cand.assetTier || 'TIER_1'}) · 超低门票 (${market.binStep}bps)`,
          l4Forecast: `窄幅聚拢 ±${coreHalf} 格 · 费密度放大 2.5x~4x`,
          l5Utility: `${coreShape.toUpperCase()} [±${coreHalf}格] · 浮盈棘轮锁利 + 止损 ${spec.stopLossPct}%`,
          l6Ledger: `净额移仓 + 僵尸仓45m自动换马 + 宽度现金盾`
        },
        reason: !admittedCore
          ? `[组合核心] 趋势偏弱观望`
          : `[组合·${cand.assetTier === 'TIER_1_ANCHOR' ? '主权锚定核' : '蓝筹套利核'}] ${coreShape.toUpperCase()} [±${coreHalf}格]`
      };
    }

    if (spec.singleSidedSol) {
      // Pure Single-Sided 100% SOL Ladder:
      // - On Alt/SOL (quoteIsSol): Bid-Ask Dip Ladder strictly below activeId ([activeId - ladderBins .. activeId - 1])
      // - On SOL/USDC (baseIsSol): Pure-SOL Ask Wall strictly above activeId ([activeId + 1 .. activeId + ladderBins])
      const ladderBins =
        market.binStep <= 2
          ? 32
          : market.binStep <= 5
            ? 24
            : Math.max(4, Math.min(16, Math.round(480 / Math.max(10, market.binStep))));
      const loBin = baseIsSol ? market.activeId + 1 : market.activeId - ladderBins;
      const hiBin = baseIsSol ? market.activeId + ladderBins : market.activeId - 1;
      const slotCapital = spec.initialVaultSol / spec.maxConcurrentBots;
      const liveYieldPct = cand.pulseDailyYieldPct || cand.feeTvl24hPct;
      const estHourlyYield = (liveYieldPct / 100) / 24;
      const expectedFee4h = estHourlyYield * 4 * slotCapital * 1.35;
      const cvar95Loss = Math.max(0.004, (volatilityPct / 100) * 0.85 * slotCapital);
      const utilityScore = expectedFee4h - 0.3 * cvar95Loss;
      const admittedSniper = regime !== 'DOWNTREND_DEFENSIVE';
      return {
        admitted: admittedSniper,
        regime,
        shape: 'bid_ask',
        singleSidedSol: true,
        lowerBinId: loBin,
        upperBinId: hiBin,
        volatilityPct,
        efficiency,
        netTrendPct: netTrend * 100,
        expectedFee4hSol: expectedFee4h,
        cvar95Sol: cvar95Loss,
        utilitySol: utilityScore,
        layers: {
          l1Depth: `[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,
          l2Regime: `${regime} · 30m实时费效 ${liveYieldPct.toFixed(2)}%/日 · 趋势 ${(netTrend * 100).toFixed(2)}%`,
          l3Budget: `100%纯SOL单边挂单 · 0 山寨买币敞口 · 0 进场换汇税 (${cand.assetTier || 'TIER_2'})`,
          l4Forecast: `波动振幅 ${volatilityPct.toFixed(2)}% · 插针深度覆盖 ${ladderBins} 格`,
          l5Utility: `倒金字塔 BID_ASK [${loBin}~${hiBin}] · 严控止损 ${spec.stopLossPct}%`,
          l6Ledger: `单边纯SOL挂单 + 零滑点反抽回血 + 128-bit 稀释计费`
        },
        reason: !admittedSniper
          ? `[${spec.shortLabel}] 趋势单边走弱 (${(netTrend * 100).toFixed(1)}%)，观望不接飞刀`
          : `[${spec.shortLabel}] 100%纯SOL阶梯挂单 [${loBin}~${hiBin}] (0开门税)`
      };
    }

    const slotCapital = spec.initialVaultSol / spec.maxConcurrentBots;
    const estHourlyYield = (cand.feeTvl24hPct / 100) / 24;
    const concentrationBoost = spec.id === 'aggressive' ? 1.28 : spec.id === 'conservative' ? 0.78 : 1.0;
    const expectedFee4h = estHourlyYield * 4 * slotCapital * concentrationBoost;
    const cvar95Loss = Math.max(0.005, (volatilityPct / 100) * 1.4 * slotCapital);
    const utilityScore = expectedFee4h - 0.35 * cvar95Loss;

    const admitted = regime !== 'DOWNTREND_DEFENSIVE' || spec.allowDowntrend;
    return {
      admitted,
      regime,
      shape,
      lowerBinId: market.activeId - halfWidth,
      upperBinId: market.activeId + halfWidth,
      volatilityPct,
      efficiency,
      netTrendPct: netTrend * 100,
      expectedFee4hSol: expectedFee4h,
      cvar95Sol: cvar95Loss,
      utilitySol: utilityScore,
      layers: {
        l1Depth: `[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,
        l2Regime: `${regime} · 趋势 ${(netTrend * 100).toFixed(2)}% · 效率 ${efficiency.toFixed(2)}`,
        l3Budget: `分级配额 (${cand.assetTier || 'TIER_2'}) · 冲击阈值 ≤${spec.maxEntryImpactBps}bps`,
        l4Forecast: `波动振幅 ${volatilityPct.toFixed(2)}% · 24h费效 ${cand.feeTvl24hPct.toFixed(2)}%`,
        l5Utility: `胜出形态 ${shape.toUpperCase()} [±${halfWidth}格] · 止损线 ${spec.stopLossPct}%`,
        l6Ledger: `Q64 恒定和分仓 + 真实池深稀释计费 + 0.0574 SOL 仓位租金闭环`
      },
      reason: !admitted
        ? `[${spec.shortLabel}] 单边阴跌 (${(netTrend * 100).toFixed(1)}%)，M02 门禁防御空仓`
        : `[${spec.shortLabel}] 准入通过 [${regime}] · ${shape.toUpperCase()} [±${halfWidth}格]`
    };
  }

  async function scanGlobalPools(force = false) {
    if (scanInFlight) return;
    if (!force && Date.now() - lastGlobalScanAt < 40000 && radarPools.length > 0) return;
    scanInFlight = true;
    const t0 = Date.now();

    try {
      let rawItems = [];
      if (enableNetworkRpc) {
        const urls = [
          `${METEORA_API_BASE}/pools?page=1&page_size=80&sort_key=fees&order_by=desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=80&sort_key=volume&order_by=desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=80&query=${WSOL_MINT}`
        ];
        let fetchErr = null;
        for (const u of urls.slice(0, 2)) {
          try {
            const res = await fetcher(u, {signal: AbortSignal.timeout(8500), redirect: 'error'});
            if (res.ok) {
              const payload = await res.json();
              const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.pairs) ? payload.pairs : [];
              if (list.length) {
                rawItems.push(...list);
                fetchErr = null;
              }
            } else if (!rawItems.length) {
              fetchErr = `METEORA_HTTP_${res.status}`;
            }
          } catch (e) {
            if (!rawItems.length) fetchErr = e.message || 'METEORA_FETCH_ERR';
          }
        }
        if (!rawItems.length) {
          try {
            const res = await fetcher(urls[2], {signal: AbortSignal.timeout(8500), redirect: 'error'});
            if (res.ok) {
              const payload = await res.json();
              rawItems = Array.isArray(payload?.data) ? payload.data : [];
              fetchErr = null;
            }
          } catch {}
        }
        if (fetchErr && !rawItems.length) {
          logger?.logEvent('SCAN_API_ERR', {error: fetchErr, durationMs: Date.now() - t0});
        }
        if (rawItems.length) {
          rawPoolCache = rawItems;
          fidelityMetrics.meteoraScanCycles++;
        } else if (rawPoolCache.length) {
          rawItems = rawPoolCache;
        }
      } else {
        // Offline CI unit-test fallback only (never used in production live mode)
        const locals = await listLocalPools();
        rawItems = locals.map(lp => ({
          address: lp.pool,
          token_x: {address: lp.mintX || '11111111111111111111111111111111', symbol: lp.symbolX || lp.pool.slice(0, 4), decimals: 6},
          token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
          tvl: lp.tvlUsd || 55000,
          volume: {'24h': lp.volume24hUsd || 180000},
          fees: {'24h': lp.fees24hUsd || 620},
          bin_step: lp.binStep || 50,
          dynamic_fee_pct: (lp.dynamicFeeBps || 50) / 100,
          current_price: lp.activePrice || 0.001
        }));
      }

      const seen = new Set();
      const masterScored = [];
      // USDC price reference: deepest SOL/USDC pool's current price (USDC per SOL)
      const solUsdcRef = rawItems
        .filter(it => it?.token_x?.address === WSOL_MINT && it?.token_y?.address === USDC_MINT && Number(it.current_price) > 0)
        .sort((a, b) => (Number(b.tvl) || 0) - (Number(a.tvl) || 0))[0];
      if (solUsdcRef) updateSolUsd(Number(solUsdcRef.current_price));
      for (const item of rawItems) {
        if (!item?.address || seen.has(item.address)) continue;
        seen.add(item.address);
        const bal = scorePoolCandidate(item, 'balanced');
        if (!bal) continue;
        const alp = scorePoolCandidate(item, 'alpha_portfolio');
        const con = scorePoolCandidate(item, 'conservative');
        const agg = scorePoolCandidate(item, 'aggressive');
        const snp = scorePoolCandidate(item, 'sol_sniper');
        const fees30m = Number(item.fees?.['30m']) || 0;
        const pulseDailyYieldPct = bal.tvl > 0 && fees30m > 0 ? ((fees30m * 48) / bal.tvl) * 100 : bal.feeTvl24hPct;
        const scoresByStrategy = {
          alpha_portfolio: alp?.stage === 'QUALIFIED' ? alp.score : 0,
          conservative: con?.stage === 'QUALIFIED' ? con.score : 0,
          balanced: bal.stage === 'QUALIFIED' ? bal.score : 0,
          aggressive: agg?.stage === 'QUALIFIED' ? agg.score : 0,
          sol_sniper: snp?.stage === 'QUALIFIED' ? snp.score : 0
        };
        const bestAnyScore = Math.max(
          bal.score || 0,
          scoresByStrategy.alpha_portfolio,
          scoresByStrategy.conservative,
          scoresByStrategy.balanced,
          scoresByStrategy.aggressive,
          scoresByStrategy.sol_sniper
        );
        masterScored.push({
          ...bal,
          score: bestAnyScore,
          holders: item.token_x?.holders ?? null,
          marketCap: item.token_x?.market_cap ?? null,
          pulseDailyYieldPct,
          rawItem: item,
          scoresByStrategy,
          stage:
            alp?.stage === 'QUALIFIED' ||
            con?.stage === 'QUALIFIED' ||
            bal.stage === 'QUALIFIED' ||
            agg?.stage === 'QUALIFIED' ||
            snp?.stage === 'QUALIFIED'
              ? 'QUALIFIED'
              : bal.stage
        });
      }

      masterScored.sort((a, b) => b.score - a.score);

      const prevMap = new Map(radarPools.map(p => [p.pool, p]));
      radarPools = masterScored.slice(0, 45).map(p => {
        const old = prevMap.get(p.pool);
        const activeStrategies = STRATEGY_SPECS.filter(s => strategyVaults.get(s.id).activeBots.has(p.pool)).map(s => s.id);
        const {rawItem: _omit, ...clean} = p;
        return {
          ...clean,
          onChainSlot: old?.onChainSlot ?? null,
          exitDepthSol: old?.exitDepthSol ?? null,
          regime: old?.regime ?? null,
          layers: old?.layers ?? null,
          gateNote: old?.gateNote ?? p.rejectReason,
          activeStrategies,
          botActive: activeStrategies.length > 0
        };
      });

      lastGlobalScanAt = Date.now();
      const qualified = radarPools.filter(p => p.stage === 'QUALIFIED');
      const allBotsCount = STRATEGY_SPECS.reduce((n, s) => n + strategyVaults.get(s.id).activeBots.size, 0);
      const distinctPools = new Set();
      for (const s of STRATEGY_SPECS) {
        for (const k of strategyVaults.get(s.id).activeBots.keys()) distinctPools.add(k);
      }

      radarStats = {
        lastScanAt: lastGlobalScanAt,
        totalScanned: rawItems.length,
        solOrientedCount: masterScored.length,
        qualifiedCount: qualified.length,
        rpcProbedCount: radarPools.filter(p => p.onChainSlot).length,
        activeBotCount: allBotsCount,
        distinctActivePools: distinctPools.size
      };

      logger?.logEvent('SCAN_CYCLE_OK', {
        durationMs: Date.now() - t0,
        totalScanned: radarStats.totalScanned,
        solOriented: masterScored.length,
        qualified: qualified.length,
        top3: qualified.slice(0, 3).map(x => ({
          pool: x.pool,
          pair: `${x.symbolX}/${x.symbolY || 'SOL'}`,
          tier: x.assetTier,
          scores: x.scoresByStrategy,
          tvl: Math.round(x.tvl),
          fees24h: Math.round(x.fees24h)
        }))
      });

      const topNames = qualified.slice(0, 3).map(p => `${p.symbolX}/${p.symbolY || 'SOL'}(${p.score})`).join(' · ');
      pushThought(
        'SCAN',
        '全网真实猎池扫描',
        'GLOBAL',
        `Meteora 主网扫描 ${radarStats.totalScanned} 池 → 筛出 ${qualified.length} 个候选池分发三大策略引擎${topNames ? '：' + topNames : ''}`
      );
    } finally {
      scanInFlight = false;
    }
  }

  // 100% Authentic Mainnet Constant-Sum Bin Composition & Diluted Fee Conservation (supports both */SOL and SOL/USDC)!
  function markBotToMarket(vault, bot, market) {
    const baseIsSol = Boolean(bot.baseIsSol || isBaseSolMarket(market));
    const quoteToSol = baseIsSol ? (market.activePrice > 0 ? 1 / market.activePrice : 0) : 1;
    const baseToSol = baseIsSol ? 1 : market.activePrice;
    const prevActiveId = bot.activeId ?? market.activeId;
    const mmNetFeeRate =
      (market.feeParams.totalFeeBps / 10000) * (1 - (market.feeParams.protocolShare || 500) / 10000);

    let curX = 0;
    let curY = 0;

    for (const b of bot.bins) {
      const mb = market.binMap.get(b.binId);
      const priceQ64 = BigInt(b.priceQ64Raw || mb?.priceQ64Raw || K.Q);
      const botLiqQ64 = BigInt(b.virtualLiquidityQ64 || '0');
      const extSupply = mb ? BigInt(mb.liquiditySupplyRaw || '0') : 0n;
      const extX = mb ? BigInt(mb.amountXRaw || '0') : 0n;
      const extY = mb ? BigInt(mb.amountYRaw || '0') : 0n;

      // 1. Exact DLMM Constant-Sum Bin Composition: P * X + Y = L
      if (botLiqQ64 > 0n && priceQ64 > 0n) {
        if (b.binId < market.activeId) {
          b.currentX = 0;
          b.currentY = rawToHuman(botLiqQ64 / K.Q, market.decimalsY);
        } else if (b.binId > market.activeId) {
          b.currentY = 0;
          b.currentX = rawToHuman(botLiqQ64 / priceQ64, market.decimalsX);
        } else {
          const extValQ64 = extY * K.Q + extX * priceQ64;
          let yValQ64;
          if (extValQ64 > 0n) {
            yValQ64 = (botLiqQ64 * (extY * K.Q)) / extValQ64;
          } else {
            yValQ64 = botLiqQ64 / 2n;
          }
          const xValQ64 = botLiqQ64 - yValQ64;
          b.currentY = rawToHuman(yValQ64 / K.Q, market.decimalsY);
          b.currentX = rawToHuman(xValQ64 / priceQ64, market.decimalsX);
        }
      }

      // 2. Exact Diluted Pro-Rata Mainnet Fee Conservation
      if (mb && extSupply > 0n && botLiqQ64 > 0n) {
        const dGx = BigInt(mb.feeXPerTokenRaw) - BigInt(b.checkpointFeeXRaw || mb.feeXPerTokenRaw);
        const dGy = BigInt(mb.feeYPerTokenRaw) - BigInt(b.checkpointFeeYRaw || mb.feeYPerTokenRaw);
        const totalPoolAndBotLiq = extSupply + botLiqQ64;

        if (dGx > 0n) {
          const totalBinFeeXRaw = (((extSupply >> 64n) * dGx) >> 64n);
          const myDilutedFeeXRaw = (totalBinFeeXRaw * botLiqQ64) / totalPoolAndBotLiq;
          const addFeeX = rawToHuman(myDilutedFeeXRaw, market.decimalsX);
          if (addFeeX > 0) {
            bot.accruedFeeX += addFeeX;
            vault.totalFeesEarnedSol += addFeeX * baseToSol;
          }
          b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
        } else if (dGx < 0n) {
          b.checkpointFeeXRaw = mb.feeXPerTokenRaw;
        }

        if (dGy > 0n) {
          const totalBinFeeYRaw = (((extSupply >> 64n) * dGy) >> 64n);
          const myDilutedFeeYRaw = (totalBinFeeYRaw * botLiqQ64) / totalPoolAndBotLiq;
          const addFeeY = rawToHuman(myDilutedFeeYRaw, market.decimalsY);
          if (addFeeY > 0) {
            bot.accruedFeeY += addFeeY;
            vault.totalFeesEarnedSol += addFeeY * quoteToSol;
          }
          b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
        } else if (dGy < 0n) {
          b.checkpointFeeYRaw = mb.feeYPerTokenRaw;
        }
      }

      // 3. Track real passive bin-crossing fills; if bin had 0 external supply when crossed, apply exact LbPair net MM fee
      const nowSide = b.binId < market.activeId ? 'BID' : b.binId > market.activeId ? 'ASK' : 'ACTIVE';
      if (b.lastActiveSide && b.lastActiveSide !== nowSide) {
        const crossedCompletely =
          (prevActiveId < b.binId && market.activeId > b.binId) ||
          (prevActiveId > b.binId && market.activeId < b.binId);
        if (extSupply === 0n && crossedCompletely && botLiqQ64 > 0n) {
          // No external liquidity in this bin => no real swap happened here. Never credit fabricated fees.
          fidelityMetrics.emptyBinCrossingsIgnored = (fidelityMetrics.emptyBinCrossingsIgnored || 0) + 1;
        }
        bot.passiveFillCount++;
      }
      b.lastActiveSide = nowSide;
      curX += b.currentX;
      curY += b.currentY;
    }

    const isAskLadder = Boolean(bot.singleSidedSol && (baseIsSol || bot.askRecoveryMode));
    const nowInRange = bot.singleSidedSol
      ? isAskLadder
        ? market.activeId >= bot.lowerBinId - 3 && market.activeId <= bot.upperBinId
        : market.activeId >= bot.lowerBinId && market.activeId <= bot.upperBinId + 3
      : market.activeId >= bot.lowerBinId && market.activeId <= bot.upperBinId;
    if (nowInRange) {
      bot.outOfRangeSince = null;
    } else if (!bot.outOfRangeSince) {
      bot.outOfRangeSince = Date.now();
    }

    bot.currentX = curX;
    bot.currentY = curY;
    bot.inRange = nowInRange;
    bot.lastSlot = market.slot;
    bot.currentPrice = market.activePrice;
    bot.activeId = market.activeId;
    bot.exitDepthSol = marketExitDepthSol(market);
    bot.dynamicFeeBps = market.feeParams.totalFeeBps;
    const feeValSol = bot.accruedFeeX * baseToSol + bot.accruedFeeY * quoteToSol;
    bot.unclaimedFeeSol = feeValSol;
    const liqOnlyValSol = curX * baseToSol + curY * quoteToSol;
    // Exit-cost-aware NAV: value the position at what closing it right now would actually return in SOL
    // (real bin-by-bin swap of the non-SOL side; any unfillable remainder is worth 0, exactly like autonomousCloseBot).
    let estExitCostSol = 0;
    if (baseIsSol) {
      const q = curY + bot.accruedFeeY;
      if (q > 1e-6 && market.activePrice > 0) {
        const idealSol = q / market.activePrice;
        const sq = quoteSpotSwap(market, {side: 'BUY', amountIn: q, slippageBps: 200});
        estExitCostSol = sq.feasible && sq.amountOut > 0 ? Math.max(0, idealSol - sq.amountOut) : idealSol;
      }
    } else {
      const x = curX + bot.accruedFeeX;
      if (x > 0 && market.activePrice > 0) {
        const idealSol = x * market.activePrice;
        const sq = quoteSpotSwap(market, {side: 'SELL', amountIn: x, slippageBps: 200});
        estExitCostSol = sq.feasible && sq.amountOut > 0 ? Math.max(0, idealSol - sq.amountOut) : idealSol;
      }
    }
    bot.estExitCostSol = estExitCostSol;
    bot.currentValueSol = liqOnlyValSol + feeValSol + (bot.lockedRentSol || 0) - estExitCostSol;
    const solSideVal = baseIsSol ? curX : curY;
    bot.solRatioPct = (solSideVal / Math.max(1e-9, liqOnlyValSol)) * 100;
    bot.pnlSol = bot.currentValueSol - bot.allocatedSol;
    bot.pnlPct = (bot.pnlSol / bot.allocatedSol) * 100;
    bot.peakPnlPct = Math.max(bot.peakPnlPct ?? bot.pnlPct, bot.pnlPct);
    // Position-level risk is measured in the pool's own quote currency:
    //   SOL/USDC -> USD (USDC standard); Alt/SOL -> SOL (closing returns SOL, so the stop guards Alt-vs-SOL loss only).
    if (baseIsSol) {
      if (market.mintY === USDC_MINT) updateSolUsd(market.activePrice);
      if (!Number.isFinite(bot.entrySolUsd)) bot.entrySolUsd = bot.initialEntryPrice;
      const entryUsd = bot.allocatedSol * bot.entrySolUsd;
      bot.pnlUsdPct = entryUsd > 0 ? ((bot.currentValueSol * market.activePrice) / entryUsd - 1) * 100 : 0;
      bot.riskPnlPct = bot.pnlUsdPct;
    } else {
      const costBasis = Number.isFinite(bot.costBasisSol) && bot.costBasisSol > 0 ? bot.costBasisSol : bot.allocatedSol;
      const cumulativePnlSol = (bot.cumulativeRealizedSol || 0) + bot.pnlSol;
      bot.riskPnlPct = costBasis > 0 ? (cumulativePnlSol / costBasis) * 100 : bot.pnlPct;
    }
    bot.miniSpectrum = buildMiniSpectrum(market, bot);

    bot.sparkline = bot.sparkline ?? [];
    const lastSp = bot.sparkline[bot.sparkline.length - 1];
    if (!lastSp || lastSp.slot !== market.slot) {
      bot.sparkline.push({slot: market.slot, nav: Number(bot.currentValueSol.toFixed(5))});
      if (bot.sparkline.length > 36) bot.sparkline.shift();
    }
  }

  function autonomousCloseBot(spec, vault, bot, market, reasonLabel, isRebalance = false) {
    markBotToMarket(vault, bot, market);
    const baseIsSol = Boolean(bot.baseIsSol || isBaseSolMarket(market));
    const pairLabel = `${bot.symbolX}/${bot.symbolY || 'SOL'}`;
    const closeXray = buildLpCloseXray({
      market,
      positionId: bot.id,
      lowerBinId: bot.lowerBinId,
      upperBinId: bot.upperBinId,
      bpsToRemove: 10000
    });

    vault.totalGasSimulatedSol += closeXray.estimatedNetworkFeeSol;
    let recoveredSol = (bot.lockedRentSol || 0) - closeXray.estimatedNetworkFeeSol;
    let strandedTokenX = 0;

    if (baseIsSol) {
      // SOL/USDC: Token X IS native SOL! Quote Y (USDC) is converted back to SOL via real Mainnet Ask bins (BUY X)
      recoveredSol += bot.currentX + bot.accruedFeeX;
      const totalQuoteToBuySol = bot.currentY + bot.accruedFeeY;
      if (totalQuoteToBuySol > 1e-6) {
        const sq = quoteSpotSwap(market, {side: 'BUY', amountIn: totalQuoteToBuySol, slippageBps: 200});
        if (sq.feasible && sq.amountOut > 0) {
          const idealSolOut = market.activePrice > 0 ? sq.amountInUsed / market.activePrice : 0;
          vault.totalSwapSlippageSol += Math.max(0, idealSolOut - sq.amountOut);
          recoveredSol += sq.amountOut - sq.xray.estimatedNetworkFeeSol;
          vault.totalGasSimulatedSol += sq.xray.estimatedNetworkFeeSol;
          recordReceipt(vault, {
            id: `rx-${randomUUID().slice(0, 8)}`,
            strategyId: spec.id,
            strategyLabel: spec.shortLabel,
            timestamp: Date.now(),
            slot: market.slot,
            pool: bot.pool,
            pair: pairLabel,
            type: 'AUTO_SELL_SWEEP',
            summary: `[${spec.shortLabel}·平仓兑回SOL] ${pairLabel} · 扫Ask盘兑回 ${sq.amountOut.toFixed(4)} SOL (冲击 ${sq.priceImpactBps.toFixed(0)}bps)`,
            xray: sq.xray
          });
        }
      }
    } else {
      recoveredSol += bot.currentY + bot.accruedFeeY;
      // Sell Base Token X strictly through real Mainnet Bid BinArrays (ZERO synthetic 0.985 bailout!)
      const totalTokenToSell = bot.currentX + bot.accruedFeeX;
      if (totalTokenToSell > 0) {
        const sq = quoteSpotSwap(market, {side: 'SELL', amountIn: totalTokenToSell, slippageBps: 200});
        if (sq.feasible && sq.amountOut > 0) {
          const idealOut = sq.amountInUsed * market.activePrice;
          vault.totalSwapSlippageSol += Math.max(0, idealOut - sq.amountOut);
          recoveredSol += sq.amountOut - sq.xray.estimatedNetworkFeeSol;
          vault.totalGasSimulatedSol += sq.xray.estimatedNetworkFeeSol;
          strandedTokenX = Math.max(0, sq.unfilledIn || 0);
          recordReceipt(vault, {
            id: `rx-${randomUUID().slice(0, 8)}`,
            strategyId: spec.id,
            strategyLabel: spec.shortLabel,
            timestamp: Date.now(),
            slot: market.slot,
            pool: bot.pool,
            pair: pairLabel,
            type: 'AUTO_SELL_SWEEP',
            summary: `[${spec.shortLabel}·平仓换回SOL] ${pairLabel} · 真实扫Bid盘收回 ${sq.amountOut.toFixed(4)} SOL (冲击 ${sq.priceImpactBps.toFixed(0)}bps)`,
            xray: sq.xray
          });
        } else {
          strandedTokenX = totalTokenToSell;
          logger?.logEvent('EXIT_LIQUIDITY_CRUNCH', {
            strategyId: spec.id,
            pool: bot.pool,
            pair: pairLabel,
            strandedTokenX
          });
        }
      }
    }

    recoveredSol = Math.max(0, recoveredSol);
    const realized = recoveredSol - bot.allocatedSol;
    vault.cashSol += recoveredSol;
    vault.realizedPnlSol += realized;
    vault.activeBots.delete(bot.pool);

    recordReceipt(vault, {
      id: `rx-${randomUUID().slice(0, 8)}`,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      timestamp: Date.now(),
      slot: market.slot,
      pool: bot.pool,
      pair: pairLabel,
      type: isRebalance ? 'AUTO_REBALANCE_EXIT' : 'AUTO_LP_EXIT',
      summary: `[${spec.shortLabel}·${isRebalance ? '移仓撤单' : '平仓结算'}] ${pairLabel} · 收回 ${recoveredSol.toFixed(4)} SOL (${realized >= 0 ? '+' : ''}${realized.toFixed(4)})`,
      xray: closeXray
    });

    vault.closedBotHistory.unshift({
      id: bot.id,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      pool: bot.pool,
      symbolX: bot.symbolX,
      symbolY: bot.symbolY || 'SOL',
      shape: bot.shape,
      lowerBinId: bot.lowerBinId,
      upperBinId: bot.upperBinId,
      openedAt: bot.openedAt,
      closedAt: Date.now(),
      holdMinutes: Number(((Date.now() - bot.openedAt) / 60000).toFixed(1)),
      allocatedSol: bot.allocatedSol,
      recoveredSol,
      realizedSol: realized,
      feesEarnedSol: bot.unclaimedFeeSol,
      strandedTokenX,
      passiveFillCount: bot.passiveFillCount,
      exitReason: reasonLabel
    });
    if (vault.closedBotHistory.length > 50) vault.closedBotHistory.length = 50;

    pushThought(
      isRebalance ? 'EXEC' : 'RISK',
      `${spec.shortLabel}·${isRebalance ? '动态移仓' : '自动撤池'}`,
      pairLabel,
      `${reasonLabel} → 结转 ${recoveredSol.toFixed(4)} SOL (${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL)`
    );
    return recoveredSol;
  }

  // Self-Financing In-Kind Net-Delta Rebalance (supports both */SOL and SOL/USDC):
  function autonomousRebalanceBot(spec, vault, bot, cand, market, admission, reasonLabel) {
    if (!isFreshForTrading(market)) return false; // wait for a fresh snapshot instead of rebalancing on stale prices
    markBotToMarket(vault, bot, market);
    const baseIsSol = Boolean(bot.baseIsSol || isBaseSolMarket(market));
    const pairLabel = `${cand.symbolX}/${cand.symbolY || bot.symbolY || 'SOL'}`;
    const closeXray = buildLpCloseXray({
      market,
      positionId: bot.id,
      lowerBinId: bot.lowerBinId,
      upperBinId: bot.upperBinId,
      bpsToRemove: 10000
    });
    const closeGas = closeXray.estimatedNetworkFeeSol;
    const reserveForRentAndOpenGas = POSITION_RENT_SOL + 0.00025;

    let lpQ;
    let availSolX = 0;
    let availQuoteY = 0;
    if (baseIsSol) {
      const totalSolX = bot.currentX + bot.accruedFeeX + (bot.lockedRentSol || 0) - closeGas;
      availSolX = Math.max(0, totalSolX - reserveForRentAndOpenGas);
      availQuoteY = bot.currentY + bot.accruedFeeY;
      lpQ = quoteLpDeposit(market, {
        lowerBinId: admission.lowerBinId,
        upperBinId: admission.upperBinId,
        shape: admission.shape,
        solAmount: availQuoteY,
        tokenAmount: availSolX,
        autoBalance: true,
        slippageBps: 150
      });
    } else {
      availQuoteY = bot.currentY + bot.accruedFeeY + (bot.lockedRentSol || 0) - closeGas;
      const solBudgetForLp = availQuoteY - reserveForRentAndOpenGas;
      availSolX = bot.currentX + bot.accruedFeeX;
      lpQ = quoteLpDeposit(market, {
        lowerBinId: admission.lowerBinId,
        upperBinId: admission.upperBinId,
        shape: admission.shape,
        solAmount: solBudgetForLp,
        tokenAmount: availSolX,
        autoBalance: true,
        slippageBps: 150
      });
    }

    const netImpact = lpQ.autoSwapQuote?.priceImpactBps ?? 0;
    if (!lpQ.feasible || netImpact > spec.maxEntryImpactBps * 1.35) {
      autonomousCloseBot(spec, vault, bot, market, `${reasonLabel}（净额重配深度受限，退回现金轮动新池）`, false);
      return false;
    }

    const swapQ = lpQ.autoSwapQuote;
    const swapGas = swapQ?.xray?.estimatedNetworkFeeSol || 0;
    const openGas = lpQ.xray.estimatedNetworkFeeSol;

    let leftoverY = 0;
    let carryoverQuoteFeeY = 0;
    let swapSlippageSol = 0;
    let newAllocatedSol = 0;

    if (baseIsSol) {
      const postSwapSolX = availSolX + (swapQ?.receivedToken || 0) - (swapQ?.swappedToken || 0);
      const postSwapQuoteY = availQuoteY + (swapQ?.receivedSol || 0) - (swapQ?.swappedSol || 0);
      carryoverQuoteFeeY = Math.max(0, postSwapQuoteY - lpQ.deployedY);
      leftoverY = Math.max(
        0,
        reserveForRentAndOpenGas - POSITION_RENT_SOL - swapGas - openGas + Math.max(0, postSwapSolX - lpQ.deployedX)
      );
      if (swapQ && market.activePrice > 0) {
        swapSlippageSol =
          swapQ.side === 'SELL'
            ? Math.max(0, swapQ.swappedToken - swapQ.receivedSol / market.activePrice)
            : Math.max(0, swapQ.swappedSol / market.activePrice - swapQ.receivedToken);
      }
      const quoteValSol = market.activePrice > 0 ? (lpQ.deployedY + carryoverQuoteFeeY) / market.activePrice : 0;
      newAllocatedSol = lpQ.deployedX + quoteValSol + POSITION_RENT_SOL;
    } else {
      const postSwapY = availQuoteY + (swapQ?.receivedSol || 0) - (swapQ?.swappedSol || 0) - swapGas;
      leftoverY = Math.max(0, postSwapY - lpQ.deployedY - POSITION_RENT_SOL - openGas);
      if (swapQ) {
        swapSlippageSol =
          swapQ.side === 'BUY'
            ? Math.max(0, swapQ.swappedSol - swapQ.receivedToken * market.activePrice)
            : Math.max(0, swapQ.swappedToken * market.activePrice - swapQ.receivedSol);
      }
      newAllocatedSol = lpQ.deployedValueQuote + POSITION_RENT_SOL;
    }

    const effectiveRecoveredSol = leftoverY + newAllocatedSol;
    const realized = effectiveRecoveredSol - bot.allocatedSol;
    const nextReb = (bot.rebalanceCount || 0) + 1;

    vault.cashSol += leftoverY;
    vault.realizedPnlSol += realized;
    vault.totalRebalances++;
    vault.totalGasSimulatedSol += closeGas + swapGas + openGas;
    vault.totalSwapSlippageSol += swapSlippageSol;
    vault.activeBots.delete(bot.pool);

    recordReceipt(vault, {
      id: `rx-${randomUUID().slice(0, 8)}`,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      timestamp: Date.now(),
      slot: market.slot,
      pool: bot.pool,
      pair: pairLabel,
      type: 'AUTO_REBALANCE_EXIT',
      summary: `[${spec.shortLabel}·移仓撤旧仓] ${pairLabel} · 原币留存结转估值 ${effectiveRecoveredSol.toFixed(4)} SOL (${realized >= 0 ? '+' : ''}${realized.toFixed(4)})`,
      xray: closeXray
    });

    if (swapQ?.xray) {
      const symY = cand.symbolY || bot.symbolY || 'SOL';
      const swapDesc =
        swapQ.side === 'SELL'
          ? `仅卖出差额 ${swapQ.swappedToken.toFixed(3)} ${bot.symbolX} → ${swapQ.receivedSol.toFixed(4)} ${symY}`
          : `仅换入差额 ${swapQ.swappedSol.toFixed(4)} ${symY} → ${swapQ.receivedToken.toFixed(3)} ${bot.symbolX}`;
      recordReceipt(vault, {
        id: `rx-${randomUUID().slice(0, 8)}`,
        strategyId: spec.id,
        strategyLabel: spec.shortLabel,
        timestamp: Date.now(),
        slot: market.slot,
        pool: bot.pool,
        pair: pairLabel,
        type: 'AUTO_NET_SWAP',
        summary: `[${spec.shortLabel}·移仓净额换汇] ${pairLabel} · ${swapDesc} (纯冲击 ${netImpact.toFixed(0)}bps)`,
        xray: swapQ.xray
      });
    }

    vault.closedBotHistory.unshift({
      id: bot.id,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      pool: bot.pool,
      symbolX: bot.symbolX,
      symbolY: bot.symbolY || 'SOL',
      shape: bot.shape,
      lowerBinId: bot.lowerBinId,
      upperBinId: bot.upperBinId,
      openedAt: bot.openedAt,
      closedAt: Date.now(),
      holdMinutes: Number(((Date.now() - bot.openedAt) / 60000).toFixed(1)),
      allocatedSol: bot.allocatedSol,
      recoveredSol: effectiveRecoveredSol,
      realizedSol: realized,
      feesEarnedSol: bot.unclaimedFeeSol,
      strandedTokenX: 0,
      passiveFillCount: bot.passiveFillCount,
      exitReason: `${reasonLabel}（净额换汇自融资移仓）`
    });
    if (vault.closedBotHistory.length > 50) vault.closedBotHistory.length = 50;

    const botKey = `${spec.id}:${cand.pool}`;
    const liqOnlyValSol = baseIsSol
      ? lpQ.deployedX + (market.activePrice > 0 ? lpQ.deployedY / market.activePrice : 0)
      : lpQ.deployedValueQuote;
    const solSideVal = baseIsSol ? lpQ.deployedX : lpQ.deployedY;
    const newBot = {
      id: `bot-${spec.id.slice(0, 3)}-${randomUUID().slice(0, 6)}`,
      botKey,
      strategyId: spec.id,
      strategyName: spec.name,
      strategyLabel: spec.shortLabel,
      strategyAccent: spec.accent,
      pool: cand.pool,
      symbolX: cand.symbolX,
      symbolY: cand.symbolY || bot.symbolY || 'SOL',
      baseIsSol,
      assetTier: cand.assetTier || bot.assetTier || 'TIER_2_LARGE_CAP',
      binStep: market.binStep,
      openedAt: Date.now(),
      openedSlot: market.slot,
      lastSlot: market.slot,
      lastRebalanceAt: Date.now(),
      outOfRangeSince: null,
      rebalanceCount: nextReb,
      passiveFillCount: 0,
      shape: lpQ.shape,
      regime: admission.regime,
      layers: admission.layers,
      lowerBinId: lpQ.lowerBinId,
      upperBinId: lpQ.upperBinId,
      binCount: lpQ.binCount,
      allocatedSol: newAllocatedSol,
      lockedRentSol: POSITION_RENT_SOL,
      singleSidedSol: Boolean(bot.singleSidedSol),
      sleeveRole: bot.sleeveRole || null,
      sleeveLabel: bot.sleeveLabel || null,
      peakPnlPct: 0,
      entryImpactBps: netImpact,
      initialEntryPrice: market.activePrice,
      currentX: lpQ.deployedX,
      currentY: lpQ.deployedY,
      currentValueSol: newAllocatedSol,
      solRatioPct: liqOnlyValSol > 0 ? (solSideVal / liqOnlyValSol) * 100 : 50,
      accruedFeeX: 0,
      accruedFeeY: carryoverQuoteFeeY,
      unclaimedFeeSol: baseIsSol && market.activePrice > 0 ? carryoverQuoteFeeY / market.activePrice : 0,
      pnlSol: 0,
      pnlPct: 0,
      inRange: true,
      activeId: market.activeId,
      currentPrice: market.activePrice,
      exitDepthSol: marketExitDepthSol(market),
      dynamicFeeBps: market.feeParams.totalFeeBps,
      poolScore: cand.scoresByStrategy?.[spec.id] || cand.score,
      poolTvlUsd: cand.tvl,
      poolVol24hUsd: cand.vol24h,
      poolFeeTvl24hPct: cand.feeTvl24hPct,
      bins: lpQ.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
      miniSpectrum: [],
      sparkline: [{slot: market.slot, nav: Number(newAllocatedSol.toFixed(5))}]
    };
    newBot.miniSpectrum = buildMiniSpectrum(market, newBot);
    vault.activeBots.set(cand.pool, newBot);

    recordReceipt(vault, {
      id: `rx-${randomUUID().slice(0, 8)}`,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      timestamp: Date.now(),
      slot: market.slot,
      pool: cand.pool,
      pair: pairLabel,
      type: 'AUTO_REBALANCE_OPEN',
      summary: `[${spec.shortLabel}·净额自融资重挂] ${pairLabel} · ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] · ${newAllocatedSol.toFixed(3)} SOL`,
      xray: lpQ.xray
    });

    pushThought(
      'EXEC',
      `${spec.shortLabel}·净额移仓完成`,
      pairLabel,
      `${reasonLabel} → 原币留存净额重挂 ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] (${newAllocatedSol.toFixed(3)} SOL，0 动用备用金)`
    );
    return true;
  }

    // Zero-Swap Single-Sided Ask Recovery Rebalance:
    // When a pure-SOL dip ladder gets filled and price ticks below lowerBinId (without hitting hard stop-loss),
    // NEVER panic-dump Token X at the wick bottom. Re-hang 100% Token X as a single-sided Ask ladder above spot
    // with 0 bps swap slippage so any bounce converts back to 100% SOL while earning LP fees!
    function autonomousAskRecoveryRebalance(spec, vault, bot, cand, market, reasonLabel) {
      if (!isFreshForTrading(market)) return false;
      markBotToMarket(vault, bot, market);
      const closeXray = buildLpCloseXray({
        market,
        positionId: bot.id,
        lowerBinId: bot.lowerBinId,
        upperBinId: bot.upperBinId,
        bpsToRemove: 10000
      });
      const closeGas = closeXray.estimatedNetworkFeeSol;
      const availY = bot.currentY + bot.accruedFeeY + (bot.lockedRentSol || 0) - closeGas;
      const availX = bot.currentX + bot.accruedFeeX;
      if (availX <= 1e-9) return false;

      const ladderBins = Math.max(5, Math.min(14, Math.round(520 / Math.max(8, market.binStep))));
      const loBin = market.activeId + 1;
      const hiBin = market.activeId + ladderBins;
      const lpQ = quoteLpDeposit(market, {
        lowerBinId: loBin,
        upperBinId: hiBin,
        shape: 'spot',
        solAmount: 0,
        tokenAmount: availX,
        autoBalance: false,
        slippageBps: 100
      });
      if (!lpQ.feasible) return false;

      const openGas = lpQ.xray.estimatedNetworkFeeSol;
      const netCashDelta = availY - POSITION_RENT_SOL - openGas;
      if (vault.cashSol + netCashDelta < 0.02) return false;

      const newAllocatedSol = lpQ.deployedValueQuote + POSITION_RENT_SOL;
      const effectiveRecoveredSol = netCashDelta + newAllocatedSol;
      const realized = effectiveRecoveredSol - bot.allocatedSol;
      const nextReb = (bot.rebalanceCount || 0) + 1;

      vault.cashSol += netCashDelta;
      vault.realizedPnlSol += realized;
      vault.totalRebalances++;
      vault.totalGasSimulatedSol += closeGas + openGas;
      vault.activeBots.delete(bot.pool);

      vault.closedBotHistory.unshift({
        id: bot.id,
        strategyId: spec.id,
        strategyLabel: spec.shortLabel,
        pool: bot.pool,
        symbolX: bot.symbolX,
        symbolY: bot.symbolY || 'SOL',
        shape: bot.shape,
        lowerBinId: bot.lowerBinId,
        upperBinId: bot.upperBinId,
        openedAt: bot.openedAt,
        closedAt: Date.now(),
        holdMinutes: Number(((Date.now() - bot.openedAt) / 60000).toFixed(1)),
        allocatedSol: bot.allocatedSol,
        recoveredSol: effectiveRecoveredSol,
        realizedSol: realized,
        feesEarnedSol: bot.unclaimedFeeSol,
        strandedTokenX: 0,
        passiveFillCount: bot.passiveFillCount,
        exitReason: `${reasonLabel}（转挂零滑点Ask反抽卖墙）`
      });
      if (vault.closedBotHistory.length > 50) vault.closedBotHistory.length = 50;

      const origCostBasis = Number.isFinite(bot.costBasisSol) && bot.costBasisSol > 0 ? bot.costBasisSol : bot.allocatedSol;
      const nextCumRealized = (bot.cumulativeRealizedSol || 0) + realized;
      const newBot = {
        ...bot,
        id: `bot-${spec.id.slice(0, 3)}-${randomUUID().slice(0, 6)}`,
        openedAt: Date.now(),
        openedSlot: market.slot,
        lastSlot: market.slot,
        lastRebalanceAt: Date.now(),
        outOfRangeSince: null,
        rebalanceCount: nextReb,
        consecutiveUpTrails: 0,
        passiveFillCount: 0,
        shape: 'spot',
        askRecoveryMode: true,
        lowerBinId: lpQ.lowerBinId,
        upperBinId: lpQ.upperBinId,
        binCount: lpQ.binCount,
        allocatedSol: newAllocatedSol,
        costBasisSol: origCostBasis,
        cumulativeRealizedSol: nextCumRealized,
        lockedRentSol: POSITION_RENT_SOL,
        peakPnlPct: 0,
        entryImpactBps: 0,
        initialEntryPrice: market.activePrice,
        currentX: lpQ.deployedX,
        currentY: 0,
        currentValueSol: newAllocatedSol,
        solRatioPct: 0,
        accruedFeeX: 0,
        accruedFeeY: 0,
        unclaimedFeeSol: 0,
        pnlSol: 0,
        pnlPct: 0,
        riskPnlPct: origCostBasis > 0 ? (nextCumRealized / origCostBasis) * 100 : 0,
        inRange: true,
        activeId: market.activeId,
        currentPrice: market.activePrice,
        bins: lpQ.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
        sparkline: [{slot: market.slot, nav: Number(newAllocatedSol.toFixed(5))}]
      };
      newBot.miniSpectrum = buildMiniSpectrum(market, newBot);
      vault.activeBots.set(cand.pool, newBot);

      recordReceipt(vault, {
        id: `rx-${randomUUID().slice(0, 8)}`,
        strategyId: spec.id,
        strategyLabel: spec.shortLabel,
        timestamp: Date.now(),
        slot: market.slot,
        pool: cand.pool,
        pair: `${cand.symbolX}/SOL`,
        type: 'AUTO_ASK_RECOVERY',
        summary: `[${spec.shortLabel}·零滑点Ask反抽卖墙] ${cand.symbolX}/SOL · SPOT [${loBin}~${hiBin}] · 0bps换汇挂单回血`,
        xray: lpQ.xray
      });
      pushThought(
        'EXEC',
        `${spec.shortLabel}·零滑点反抽回血`,
        `${cand.symbolX}/SOL`,
        `${reasonLabel} → 拒绝插针底割肉，100% 原币零滑点转挂 Ask 卖墙 [${loBin}~${hiBin}] 吃反抽手续费`
      );
      return true;
    }

    function autonomousOpenBot(
      spec,
      vault,
      cand,
      market,
      admission,
      allocationSol,
      prevRebalanceCount = 0,
      {consecutiveUpTrails = 0, trailBufferBins = 0} = {}
    ) {
    if (!isFreshForTrading(market)) return false;
    const isSingleSidedSol = Boolean(spec.singleSidedSol || admission.singleSidedSol);
    const baseIsSol = Boolean(cand.baseIsSol || isBaseSolMarket(market));
    const pairLabel = `${cand.symbolX}/${cand.symbolY || 'SOL'}`;
    const poolDepthSol = baseIsSol
      ? Math.max(0.5, market.totalPoolX + (market.activePrice > 0 ? market.totalPoolY / market.activePrice : 0))
      : Math.max(0.5, market.totalPoolY + market.totalPoolX * market.activePrice);
    // L3 Dynamic Depth-Aware Sizing: scale entry size to actual on-chain opposite-side depth within maxEntryImpactBps
    const impactBins = Math.max(1, Math.ceil(spec.maxEntryImpactBps / Math.max(4, market.binStep)));
    let nearSideSol = 0;
    for (let k = 0; k <= impactBins; k++) {
      const b = market.binMap.get(baseIsSol ? market.activeId - k : market.activeId + k);
      if (b) {
        nearSideSol += baseIsSol ? (b.price > 0 ? b.yHuman / b.price : 0) : b.xHuman * b.price;
      }
    }
    const maxByImpactSol =
      !isSingleSidedSol && nearSideSol > 0 ? Math.max(0.22, nearSideSol * 1.45 + POSITION_RENT_SOL) : allocationSol;
    const maxSafeByPool = Math.max(0.25, poolDepthSol * MAX_POOL_DEPTH_SHARE);
    const totalBudgetSol = Math.min(allocationSol, maxSafeByPool, maxByImpactSol);
    const netDepositSol = totalBudgetSol - POSITION_RENT_SOL;
    if (totalBudgetSol > vault.cashSol - 0.04 || netDepositSol < 0.15) return false;

    const effectiveShift = isSingleSidedSol && !baseIsSol ? Math.max(0, Math.min(2, trailBufferBins)) : 0;
    const lowerBinId = admission.lowerBinId - effectiveShift;
    const upperBinId = admission.upperBinId - effectiveShift;

    const lpQ = quoteLpDeposit(market, {
      lowerBinId,
      upperBinId,
      shape: admission.shape,
      solAmount: baseIsSol ? 0 : netDepositSol,
      tokenAmount: baseIsSol ? netDepositSol : 0,
      autoBalance: !isSingleSidedSol,
      slippageBps: 100
    });
    if (!lpQ.feasible) return false;

    // Single-sided pure-SOL Bid ladders pay 0 entry swap fee, so pre-check full-size Bid exit slippage
    // to avoid thin pools that inflict 70-150bps liquidation drag if stop-loss triggers.
    if (isSingleSidedSol && !baseIsSol && market.activePrice > 0) {
      const stressSellToken = netDepositSol / market.activePrice;
      const exitProbe = quoteSpotSwap(market, {side: 'SELL', amountIn: stressSellToken, slippageBps: 200});
      const exitImpactBps = exitProbe.feasible ? exitProbe.priceImpactBps : 9999;
      if (!exitProbe.feasible || exitImpactBps > spec.maxEntryImpactBps) {
        logger?.logEvent('POOL_EXIT_IMPACT_REJECTED', {
          strategyId: spec.id,
          pool: cand.pool,
          pair: pairLabel,
          exitImpactBps,
          limitBps: spec.maxEntryImpactBps
        });
        return false;
      }
    }

    // Per-bin crowding cap: in non-empty bins our virtual liquidity must stay a minority so the shadow fee/price path stays realistic.
    const maxBinSharePct = Math.max(0, ...lpQ.bins.filter(b => b.shareRaw && b.shareRaw !== '0').map(b => b.poolSharePct || 0));
    if (maxBinSharePct > MAX_BIN_SHARE_PCT) {
      logger?.logEvent('POOL_BIN_SHARE_TOO_HIGH', {strategyId: spec.id, pool: cand.pool, pair: pairLabel, maxBinSharePct});
      return false;
    }

    const entryImpact = lpQ.autoSwapQuote?.priceImpactBps ?? 0;
    if (entryImpact > spec.maxEntryImpactBps) {
      logger?.logEvent('POOL_IMPACT_REJECTED', {
        strategyId: spec.id,
        pool: cand.pool,
        pair: pairLabel,
        impactBps: entryImpact,
        limitBps: spec.maxEntryImpactBps
      });
      return false;
    }

    const gasSol = lpQ.xray.estimatedNetworkFeeSol;
    const swapQ = lpQ.autoSwapQuote;
    const swapSlippageSol = swapQ
      ? baseIsSol
        ? market.activePrice > 0
          ? Math.max(0, swapQ.swappedToken - swapQ.receivedSol / market.activePrice)
          : 0
        : Math.max(0, swapQ.swappedSol - swapQ.receivedToken * market.activePrice)
      : 0;

    // Positive-EV Payback Gate: dual-sided entries pay round-trip swap friction (~2x entry swap drag).
    if (!isSingleSidedSol && swapSlippageSol > 0) {
      const estRoundTripSwapDrag = swapSlippageSol * 2;
      const f24 = cand.feeTvl24hPct || 0;
      const fPulse = cand.pulseDailyYieldPct || f24;
      const liveDailyYield = Math.max(0.0001, Math.max(f24 * 0.85, f24 * 0.5 + fPulse * 0.5) / 100);
      const paybackHours = spec.id === 'aggressive' ? 12 : 24;
      const refSpanBins = (cand.tvl || 0) >= 250000 ? 48 : 28;
      const concMult = Math.min(4.5, Math.max(1.3, refSpanBins / Math.max(4, lpQ.binCount || 12)));
      const estFeeHorizon = liveDailyYield * (paybackHours / 24) * totalBudgetSol * concMult;
      if (estFeeHorizon < estRoundTripSwapDrag * 1.15) {
        logger?.logEvent('POOL_NEGATIVE_EV_SWAP_DRAG', {
          strategyId: spec.id,
          pool: cand.pool,
          pair: pairLabel,
          paybackHours,
          estFeeHorizonSol: estFeeHorizon,
          estRoundTripSwapDragSol: estRoundTripSwapDrag
        });
        return false;
      }
    }

    const leftoverQuoteY = baseIsSol ? Math.max(0, (swapQ?.receivedSol ?? 0) - lpQ.deployedY) : 0;
    const spentSol = baseIsSol
      ? lpQ.deployedX + (swapQ?.swappedToken ?? 0) + POSITION_RENT_SOL + gasSol
      : lpQ.deployedY + (swapQ?.swappedSol ?? 0) + POSITION_RENT_SOL + gasSol;
    if (spentSol > vault.cashSol) return false;

    vault.cashSol = Math.max(0, vault.cashSol - spentSol);
    vault.totalGasSimulatedSol += gasSol;
    vault.totalSwapSlippageSol += swapSlippageSol;

    const botKey = `${spec.id}:${cand.pool}`;
    const botId = `bot-${spec.id.slice(0, 3)}-${randomUUID().slice(0, 6)}`;
    const liqValSol = baseIsSol
      ? lpQ.deployedX + (market.activePrice > 0 ? (lpQ.deployedY + leftoverQuoteY) / market.activePrice : 0)
      : lpQ.deployedValueQuote;
    const initialValSol = liqValSol + POSITION_RENT_SOL;
    const solSideVal = baseIsSol ? lpQ.deployedX : lpQ.deployedY;

    const bot = {
      id: botId,
      botKey,
      strategyId: spec.id,
      strategyName: spec.name,
      strategyLabel: spec.shortLabel,
      strategyAccent: spec.accent,
      pool: cand.pool,
      symbolX: cand.symbolX,
      symbolY: cand.symbolY || 'SOL',
      baseIsSol,
      assetTier: cand.assetTier || 'TIER_2_LARGE_CAP',
      binStep: market.binStep,
      openedAt: Date.now(),
      openedSlot: market.slot,
      lastSlot: market.slot,
      lastRebalanceAt: Date.now(),
      outOfRangeSince: null,
      rebalanceCount: prevRebalanceCount,
      consecutiveUpTrails,
      passiveFillCount: 0,
      shape: lpQ.shape,
      regime: admission.regime,
      layers: admission.layers,
      lowerBinId: lpQ.lowerBinId,
      upperBinId: lpQ.upperBinId,
      binCount: lpQ.binCount,
      allocatedSol: spentSol,
      costBasisSol: spentSol,
      cumulativeRealizedSol: 0,
      lockedRentSol: POSITION_RENT_SOL,
      singleSidedSol: isSingleSidedSol,
      sleeveRole: admission.sleeveRole || null,
      sleeveLabel: admission.sleeveLabel || null,
      peakPnlPct: 0,
      entryImpactBps: entryImpact,
      initialEntryPrice: market.activePrice,
      currentX: lpQ.deployedX,
      currentY: lpQ.deployedY,
      currentValueSol: initialValSol,
      solRatioPct: liqValSol > 0 ? (solSideVal / liqValSol) * 100 : 100,
      accruedFeeX: 0,
      accruedFeeY: leftoverQuoteY,
      unclaimedFeeSol: baseIsSol && market.activePrice > 0 ? leftoverQuoteY / market.activePrice : 0,
      pnlSol: initialValSol - spentSol,
      pnlPct: ((initialValSol - spentSol) / spentSol) * 100,
      inRange: isSingleSidedSol
        ? baseIsSol
          ? market.activeId >= lpQ.lowerBinId - 1 && market.activeId <= lpQ.upperBinId
          : market.activeId >= lpQ.lowerBinId && market.activeId <= lpQ.upperBinId + 1
        : true,
      activeId: market.activeId,
      currentPrice: market.activePrice,
      exitDepthSol: marketExitDepthSol(market),
      dynamicFeeBps: market.feeParams.totalFeeBps,
      poolScore: cand.scoresByStrategy?.[spec.id] || cand.score,
      poolTvlUsd: cand.tvl,
      poolVol24hUsd: cand.vol24h,
      poolFeeTvl24hPct: cand.feeTvl24hPct,
      bins: lpQ.bins.map(b => ({...b, currentX: b.xHuman, currentY: b.yHuman})),
      miniSpectrum: [],
      sparkline: [{slot: market.slot, nav: Number(initialValSol.toFixed(5))}]
    };
    bot.miniSpectrum = buildMiniSpectrum(market, bot);

    vault.activeBots.set(cand.pool, bot);
    if (!selectedFocusKey) selectedFocusKey = botKey;

    recordReceipt(vault, {
      id: `rx-${randomUUID().slice(0, 8)}`,
      strategyId: spec.id,
      strategyLabel: spec.shortLabel,
      timestamp: Date.now(),
      slot: market.slot,
      pool: cand.pool,
      pair: pairLabel,
      type: prevRebalanceCount > 0 ? 'AUTO_REBALANCE_OPEN' : 'AUTO_LP_OPEN',
      summary: `[${spec.shortLabel}·${prevRebalanceCount > 0 ? '移仓重挂' : '自动建仓'}] ${pairLabel} · ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] · ${spentSol.toFixed(3)} SOL`,
      xray: lpQ.xray
    });

    pushThought(
      'EXEC',
      `${spec.shortLabel}·${prevRebalanceCount > 0 ? '移仓完成' : '自动入场'}`,
      pairLabel,
      `评分 ${bot.poolScore} (${cand.assetTier || 'TIER_2'} · ${cand.feeTvl24hPct.toFixed(2)}%/日) → 部署 ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] (${spentSol.toFixed(2)} SOL，冲击 ${entryImpact.toFixed(0)}bps)`
    );
    return true;
  }

  async function autonomousTick() {
    if (stepInFlight) return;
    stepInFlight = true;
    allocRotation++;
    try {
      await scanGlobalPools(false);

      // Collect union of all active pools across all 3 strategies so each pool is fetched ONCE per tick!
      const activePoolSet = new Set();
      for (const spec of STRATEGY_SPECS) {
        for (const p of strategyVaults.get(spec.id).activeBots.keys()) activePoolSet.add(p);
      }

      const tickMarkets = new Map();
      for (const pool of activePoolSet) {
        const m = await loadPoolMarket(pool, {maxAgeMs: 14000, allowNetworkFetch: true});
        if (m) {
          tickMarkets.set(pool, m);
          fidelityMetrics.mainnetRpcEvaluations++;
        }
      }

      // 1. Mark-to-market & manage active bots for each of the 3 strategies
      for (const spec of STRATEGY_SPECS) {
        const vault = strategyVaults.get(spec.id);
        for (const [pool, bot] of [...vault.activeBots.entries()]) {
          const market = tickMarkets.get(pool);
          if (!market) continue;

          markBotToMarket(vault, bot, market);
          const radarCand = radarPools.find(p => p.pool === pool);
          // If the pool dropped off the radar we have NO fresh fee/volume data: never invent numbers, never rebalance on them.
          const cand = radarCand || {
            pool,
            symbolX: bot.symbolX,
            symbolY: bot.symbolY,
            baseIsSol: bot.baseIsSol,
            assetTier: bot.assetTier,
            tvl: bot.poolTvlUsd ?? 0,
            vol24h: bot.poolVol24hUsd ?? 0,
            feeTvl24hPct: bot.poolFeeTvl24hPct ?? 0,
            turnover24h: 0,
            score: bot.poolScore,
            scoresByStrategy: {[spec.id]: bot.poolScore},
            _fallback: true
          };
          const adm = await evaluate6LayerAdmission(spec, cand, market, bot.sleeveRole);
          bot.regime = adm.regime;
          bot.layers = adm.layers;

          // Stop-loss is evaluated in each pool's own quote currency (SOL/USDC in USD, Alt/SOL in SOL) and includes exit cost.
          const riskPnlPct = Number.isFinite(bot.riskPnlPct) ? bot.riskPnlPct : bot.pnlPct;
          if (riskPnlPct <= spec.stopLossPct || adm.regime === 'STRESS_DUMP') {
            const slReason =
              adm.regime === 'STRESS_DUMP'
                ? 'M02 暴跌毒流门禁紧急撤池'
                : `触发策略 ${spec.stopLossPct}% 硬止损线（${bot.baseIsSol ? 'USD 计价' : 'SOL 计价'}，含退出成本）`;
            autonomousCloseBot(spec, vault, bot, market, slReason, false);
            if (stopLossCooldownMs > 0) {
              const untilMs = Date.now() + stopLossCooldownMs;
              vault.cooldownPools.set(pool, {untilMs, reason: slReason});
              const mins = Math.round(stopLossCooldownMs / 60000);
              logger?.logEvent('POOL_COOLDOWN_LOCKED', {
                strategyId: spec.id,
                pool,
                pair: `${bot.symbolX}/SOL`,
                cooldownMinutes: mins,
                reason: slReason
              });
              pushThought('RISK', `${spec.shortLabel}·止损冷却锁定`, `${bot.symbolX}/SOL`, `锁定 ${mins} 分钟禁入冷却，强制轮动至其他达标深水池`);
            }
            await persistCheckpointIfDue(true);
            continue;
          }

          const outDurationMs = bot.outOfRangeSince ? Date.now() - bot.outOfRangeSince : 0;
          if (spec.isPortfolioCombo) {
            const heldMinutes = (Date.now() - bot.openedAt) / 60000;
            const realizedHourlyFeePct = heldMinutes > 10 ? ((bot.unclaimedFeeSol / bot.allocatedSol) / (heldMinutes / 60)) * 100 : 0.1;
            const minProfitFloorPct = Math.max(0.15, (bot.peakPnlPct || 0) * 0.25);
            const profitRatchetTriggered =
              (bot.peakPnlPct || 0) >= 0.55 &&
              bot.pnlPct >= minProfitFloorPct &&
              ((!bot.inRange && bot.pnlPct <= bot.peakPnlPct * 0.58) ||
                (bot.singleSidedSol && bot.currentX <= 1e-6 && bot.pnlPct >= 0.32));
            const deadFlowRotate =
              heldMinutes >= 45 &&
              realizedHourlyFeePct < 0.025 &&
              ((bot.singleSidedSol && bot.currentX <= 1e-6) || bot.pnlPct >= 0.15);

            if (profitRatchetTriggered) {
              autonomousCloseBot(
                spec,
                vault,
                bot,
                market,
                `组合浮盈棘轮锁利 (峰值 +${bot.peakPnlPct.toFixed(2)}% → 锁定 ${bot.pnlPct >= 0 ? '+' : ''}${bot.pnlPct.toFixed(2)}%)`,
                false
              );
              await persistCheckpointIfDue(true);
              continue;
            }
            if (deadFlowRotate) {
              autonomousCloseBot(spec, vault, bot, market, `45m 实测收息偏慢 (${(realizedHourlyFeePct * 24).toFixed(2)}%/日)，组合主动换马高脉冲池`, false);
              vault.cooldownPools.set(pool, {untilMs: Date.now() + 120 * 60 * 1000, reason: '低费率换马冷却'});
              await persistCheckpointIfDue(true);
              continue;
            }
          }

          if (bot.singleSidedSol) {
            if (bot.baseIsSol) {
              // Single-Sided Pure SOL on SOL/USDC sits ABOVE activeId ([activeId+1..activeId+N], X = SOL):
              const binsBelowWall = bot.lowerBinId - market.activeId;
              const pureSolBack = bot.currentY <= 1e-4;
              const harvestReady = pureSolBack && bot.passiveFillCount >= 2 && binsBelowWall >= 1 && bot.pnlSol > 0.005;
              const trailDownNeeded = pureSolBack && binsBelowWall >= 4 && outDurationMs >= spec.rebalanceOutMs;
              if (harvestReady || trailDownNeeded) {
                const label = harvestReady
                  ? `SOL/稳定币冲高回落自动兑回 100% 纯 SOL 止盈 (+${bot.pnlSol.toFixed(4)} SOL)，零滑点重挂`
                  : `现价回落偏离纯SOL卖盘墙 ${binsBelowWall} 格，零滑点下移跟单`;
                const recSol = autonomousCloseBot(spec, vault, bot, market, label, true);
                vault.totalRebalances++;
                if (adm.admitted && recSol >= 0.35) {
                  autonomousOpenBot(spec, vault, cand, market, adm, recSol, (bot.rebalanceCount || 0) + 1);
                }
                await persistCheckpointIfDue(true);
              }
              continue;
            }
            // Pure-SOL Bid-Ask Sniper & Zero-Swap Ask Recovery management:
            // (a) Bounce Profit Harvest / Upward Trail: when price is above upperBinId (100% converted back to SOL!),
            //     harvest pure SOL with 0 swap slippage and trail up!
            // (b) Breakdown below Bid ladder: NEVER panic-dump at the 28s wick bottom! After 180s below lowerBinId,
            //     flip 100% Token X into a zero-swap Single-Sided Ask Recovery Ladder above spot (hard stopLossPct still guards rugs).
            const binsAboveLadder = market.activeId - bot.upperBinId;
            const pureSolReady = bot.currentX <= 1e-6;
            const bounceHarvestReady =
              pureSolReady &&
              ((bot.askRecoveryMode && binsAboveLadder >= 1) ||
                (bot.passiveFillCount >= 2 && binsAboveLadder >= 1 && bot.pnlSol > 0.005));
            const prevUpTrails = bot.consecutiveUpTrails || 0;
            const minTrailWaitMs = prevUpTrails >= 3 ? 300000 : Math.max(spec.rebalanceOutMs, 120000);
            const upwardTrailNeeded =
              !bot.askRecoveryMode &&
              pureSolReady &&
              binsAboveLadder >= 6 &&
              outDurationMs >= minTrailWaitMs;
            const flipToAskRecovery =
              !bot.askRecoveryMode &&
              bot.currentX > 1e-6 &&
              market.activeId < bot.lowerBinId &&
              outDurationMs >= 180000;

            if (bounceHarvestReady || upwardTrailNeeded) {
              const nextUpTrails = bounceHarvestReady ? 0 : prevUpTrails + 1;
              const trailBufferBins = nextUpTrails >= 2 ? 2 : 0;
              const label = bot.askRecoveryMode
                ? `Ask 反抽卖墙全部成交，零滑点兑回 100% 纯 SOL (${bot.pnlSol >= 0 ? '+' : ''}${bot.pnlSol.toFixed(4)} SOL)`
                : bounceHarvestReady
                  ? `插针反抽自动兑回 100% 纯 SOL 止盈 (+${bot.pnlSol.toFixed(4)} SOL)，零滑点上移跟挂`
                  : `现价上行偏离买盘墙 ${binsAboveLadder} 格，100% 纯 SOL 零滑点上移跟单${trailBufferBins > 0 ? ` (防追高退守 -${trailBufferBins} 格)` : ''}`;
              const recSol = autonomousCloseBot(spec, vault, bot, market, label, true);
              vault.totalRebalances++;
              if (adm.admitted && recSol >= 0.35) {
                autonomousOpenBot(spec, vault, cand, market, adm, recSol, (bot.rebalanceCount || 0) + 1, {
                  consecutiveUpTrails: nextUpTrails,
                  trailBufferBins
                });
              }
              await persistCheckpointIfDue(true);
            } else if (flipToAskRecovery) {
              autonomousAskRecoveryRebalance(
                spec,
                vault,
                bot,
                cand,
                market,
                `跌穿纯SOL接针底线 (#${bot.lowerBinId}) 满 180s`
              );
              await persistCheckpointIfDue(true);
            }
          } else {
            // Anti-churn guard across ALL dual-sided pools: >=180s on tight <=10bps, >=120s on wider >10bps!
            const effectiveRebMs =
              bot.binStep <= 10 ? Math.max(spec.rebalanceOutMs, 180000) : Math.max(spec.rebalanceOutMs, 120000);
            if (!bot.inRange && outDurationMs >= effectiveRebMs && Date.now() - bot.lastRebalanceAt > effectiveRebMs) {
              if (adm.admitted && !cand._fallback) {
                autonomousRebalanceBot(
                  spec,
                  vault,
                  bot,
                  cand,
                  market,
                  adm,
                  `游标 (#${market.activeId}) 脱离区间满 ${(effectiveRebMs / 1000).toFixed(0)}s`
                );
              } else {
                autonomousCloseBot(spec, vault, bot, market, `脱离区间且转弱 (${adm.regime})，止盈/轮动新池`, false);
              }
              await persistCheckpointIfDue(true);
            }
          }
        }
      }

      // 2. Strategy-Fair Round-Robin Union Top-24 RPC Probing:
      // Guarantees every niche (Conservative Anchor, Balanced Ecosystem, Sniper Pulse, Aggressive Surge, Combo) gets its top targets probed!
      const allQualified = radarPools.filter(p => p.stage === 'QUALIFIED');
      const byStratLists = STRATEGY_SPECS.map(s =>
        allQualified
          .filter(p => (p.scoresByStrategy?.[s.id] ?? 0) >= 46)
          .sort((a, b) => (b.scoresByStrategy?.[s.id] ?? 0) - (a.scoresByStrategy?.[s.id] ?? 0))
      );
      const unionSet = new Map();
      for (let rank = 0; rank < 15 && unionSet.size < 24; rank++) {
        for (const list of byStratLists) {
          if (rank < list.length && unionSet.size < 24) {
            unionSet.set(list[rank].pool, list[rank]);
          }
        }
      }
      for (const p of allQualified) {
        if (unionSet.size >= 24) break;
        if (!unionSet.has(p.pool)) unionSet.set(p.pool, p);
      }
      const qualifiedRadar = [...unionSet.values()];
      const probeAllowSet = new Set();
      for (const c of qualifiedRadar) {
        if (probeAllowSet.size >= 3) break;
        if (c.onChainSlot == null && !tickMarkets.has(c.pool)) probeAllowSet.add(c.pool);
      }
      if (qualifiedRadar.length > 0 && probeAllowSet.size < 3) {
        for (let step = 0; step < qualifiedRadar.length && probeAllowSet.size < 3; step++) {
          const idx = (probeCursor + step) % qualifiedRadar.length;
          const c = qualifiedRadar[idx];
          if (!tickMarkets.has(c.pool)) probeAllowSet.add(c.pool);
        }
        probeCursor = (probeCursor + 3) % qualifiedRadar.length;
      }

      // Compute Global Market Breadth across probed pools for alpha_portfolio's Macro Cash Shield!
      const probedWithRegime = radarPools.filter(p => p.regime != null);
      const healthyCount = probedWithRegime.filter(p => p.regime !== 'DOWNTREND_DEFENSIVE' && p.regime !== 'STRESS_DUMP').length;
      const breadthRatio = probedWithRegime.length >= 4 ? healthyCount / probedWithRegime.length : 0.65;
      const breadthState = breadthRatio >= 0.38 ? 'RISK_ON' : 'DEFENSIVE_SHIELD';
      const comboVault = strategyVaults.get('alpha_portfolio');
      if (comboVault) comboVault.lastBreadthState = breadthState;

      for (const cand of qualifiedRadar) {
        let market = tickMarkets.get(cand.pool) ?? null;
        if (!market) {
          const canFetch = probeAllowSet.has(cand.pool);
          market = await loadPoolMarket(cand.pool, {
            maxAgeMs: canFetch ? 65000 : 120000,
            allowNetworkFetch: canFetch
          });
          if (market) {
            tickMarkets.set(cand.pool, market);
            if (canFetch) fidelityMetrics.mainnetRpcEvaluations++;
          }
        }

        if (!market) {
          cand.gateNote = '⛓️ 正在轮询直采 Solana 主网 LbPair + BinArray…';
          continue;
        }

        cand.onChainSlot = market.slot;
        cand.exitDepthSol = marketExitDepthSol(market);

        // Evaluate balanced reference regime for global radar row display
        const refAdm = await evaluate6LayerAdmission(STRATEGY_MAP.get('balanced'), cand, market);
        cand.regime = refAdm.regime;
        cand.layers = refAdm.layers;
        cand.gateNote = refAdm.reason;

        // Never open positions on a stale snapshot (shadow fills must use prices that still exist on-chain).
        if (!isFreshForTrading(market)) {
          cand.gateNote = `快照已过旧 (${Math.round((Date.now() - (market.receivedAt || 0)) / 1000)}s > ${MAX_SNAPSHOT_AGE_MS / 1000}s)，暂不开仓`;
          continue;
        }

        // Let each of the 5 strategies independently decide whether this pool qualifies for its own vault!
        // Priority order rotates every tick so the cross-vault asset cap never permanently starves the same strategy.
        const rotOffset = allocRotation % STRATEGY_SPECS.length;
        const specOrder = [...STRATEGY_SPECS.slice(rotOffset), ...STRATEGY_SPECS.slice(0, rotOffset)];
        for (const spec of specOrder) {
          const vault = strategyVaults.get(spec.id);
          if (vault.activeBots.has(cand.pool) || vault.activeBots.size >= spec.maxConcurrentBots) continue;

          // Enforce Stop-Loss Cooldown Penalty Box so stopped-out pools cannot be immediately re-bought!
          const cd = vault.cooldownPools.get(cand.pool);
          if (cd) {
            if (Date.now() < cd.untilMs) continue;
            vault.cooldownPools.delete(cand.pool);
          }

          const stratScore = cand.scoresByStrategy?.[spec.id] ?? 0;
          if (stratScore < 46 || cand.tvl < spec.minTvlUsd) continue;

          // Universal Underlying-Asset Deduplication across ALL 5 vaults:
          // Never hold 2 SOL/USDC (or SOL/USDT) pools, 2 BTC pools, or 2 pools of the same token in the same vault!
          const openList = [...vault.activeBots.values()];
          const candKey = canonicalAssetKey(cand);
          if (openList.some(b => canonicalAssetKey(b) === candKey)) continue;

          // Cross-vault correlation cap: the same underlying asset may live in at most MAX_VAULTS_PER_ASSET vaults.
          const holdersOfAsset = STRATEGY_SPECS.filter(
            s => s.id !== spec.id && [...strategyVaults.get(s.id).activeBots.values()].some(b => canonicalAssetKey(b) === candKey)
          ).length;
          if (holdersOfAsset >= MAX_VAULTS_PER_ASSET) continue;

          if (spec.isPortfolioCombo) {
            // Macro Breadth Cash Shield: cap at 3/5 slots (holding ~40% SOL cash shield) during broad altcoin bleed!
            const effectiveMaxSlots = breadthState === 'DEFENSIVE_SHIELD' ? 3 : spec.maxConcurrentBots;
            if (openList.length >= effectiveMaxSlots) continue;

            // Cross-Track Quota inside Flagship Portfolio (prevents crowding into all big coins!):
            // - CORE_ARB (2 slots total): AT MOST 1 Sovereign Anchor (WBTC/SOL or SOL/USDC), reserving >=1 slot for Ecosystem Mid/Large-Cap (HYPE/MET/SPCX)!
            // - PULSE_SNIPER (2 slots) + ALPHA_BOOST (1 slot): Prefer >=8bps non-Anchor volatile pools whenever available in radar!
            const hasNonAnchorInRadar = qualifiedRadar.some(
              p => p.assetTier !== 'TIER_1_ANCHOR' && (p.scoresByStrategy?.alpha_portfolio ?? 0) >= 46
            );
            const coreBots = openList.filter(b => b.sleeveRole === 'CORE_ARB');
            const anchorInCombo = openList.filter(b => b.assetTier === 'TIER_1_ANCHOR').length;
            const sniperCnt = openList.filter(b => b.sleeveRole === 'PULSE_SNIPER').length;

            if (cand.assetTier === 'TIER_1_ANCHOR' && hasNonAnchorInRadar && anchorInCombo >= 1) {
              continue; // Hard cap: at most 1 Sovereign Anchor slot in the 5-slot flagship portfolio!
            }

            let nextRole = 'PULSE_SNIPER';
            if (breadthState === 'RISK_ON' && cand.binStep <= 25 && coreBots.length < 2 && cand.assetTier !== 'TIER_3_SATELLITE') {
              nextRole = 'CORE_ARB';
            } else if (sniperCnt < 2 || breadthState === 'DEFENSIVE_SHIELD') {
              if (cand.assetTier === 'TIER_1_ANCHOR' && hasNonAnchorInRadar) continue;
              nextRole = 'PULSE_SNIPER';
            } else {
              if (cand.assetTier === 'TIER_1_ANCHOR' && hasNonAnchorInRadar) continue;
              nextRole = 'ALPHA_BOOST';
            }

            // Single-sided SOL sleeves (PULSE_SNIPER / ALPHA_BOOST) need real price amplitude: <8bps pools almost never fill.
            if (nextRole !== 'CORE_ARB' && cand.binStep < 8) continue;

            const comboAdm = await evaluate6LayerAdmission(spec, cand, market, nextRole);
            if (!comboAdm.admitted) continue;

            const reserveFloor = breadthState === 'DEFENSIVE_SHIELD' ? spec.initialVaultSol * 0.36 : spec.initialVaultSol * 0.07;
            const deployableSol = Math.max(0, vault.cashSol - reserveFloor);
            let roleTargetSol;
            if (nextRole === 'CORE_ARB') {
              roleTargetSol = cand.assetTier === 'TIER_1_ANCHOR' ? 5.00 : 4.40;
            } else if (nextRole === 'PULSE_SNIPER') {
              roleTargetSol = cand.assetTier === 'TIER_3_SATELLITE' ? 2.15 : 3.15;
            } else {
              roleTargetSol = cand.assetTier === 'TIER_3_SATELLITE' ? 1.55 : 2.10;
            }
            const comboBudget = Math.min(deployableSol, roleTargetSol);
            if (comboBudget >= 0.5) {
              const opened = autonomousOpenBot(spec, vault, cand, market, comboAdm, comboBudget, 0);
              if (opened) await persistCheckpointIfDue(true);
            }
            continue;
          }

          const adm = spec.id === 'balanced' ? refAdm : await evaluate6LayerAdmission(spec, cand, market);
          if (!adm.admitted) continue;

          const freeSlots = spec.maxConcurrentBots - vault.activeBots.size;
          const reserveSol = spec.initialVaultSol * 0.06;
          const deployable = Math.max(0, vault.cashSol - reserveSol);
          const slotBudget = computeTieredSlotBudget(spec, deployable, freeSlots, cand.assetTier);
          if (slotBudget >= 0.35) {
            const opened = autonomousOpenBot(spec, vault, cand, market, adm, slotBudget, 0);
            if (opened) await persistCheckpointIfDue(true);
          }
        }

        cand.activeStrategies = STRATEGY_SPECS.filter(s => strategyVaults.get(s.id).activeBots.has(cand.pool)).map(s => s.id);
        cand.botActive = cand.activeStrategies.length > 0;
      }

      // Update radar stats & multi-strategy NAV race curve
      const allActiveBots = getAllActiveBots();
      const distinctPools = new Set(allActiveBots.map(b => b.pool));
      radarStats.activeBotCount = allActiveBots.length;
      radarStats.distinctActivePools = distinctPools.size;
      radarStats.rpcProbedCount = radarPools.filter(p => p.onChainSlot).length;

      if (!selectedFocusKey || !findBotByFocus(selectedFocusKey)) {
        selectedFocusKey = allActiveBots[0]?.botKey ?? radarPools.find(p => p.onChainSlot)?.pool ?? selectedFocusKey;
      }

      const stratSummaries = STRATEGY_SPECS.map(s => {
        const v = strategyVaults.get(s.id);
        const sum = computeVaultSummary(v);
        const prevSp = v.sparkline[v.sparkline.length - 1];
        if (!prevSp || Date.now() - prevSp.t >= 4000) {
          v.sparkline.push({t: Date.now(), nav: Number(sum.totalNavSol.toFixed(5))});
          if (v.sparkline.length > 180) v.sparkline.shift();
        }
        return sum;
      });

      const agg = getAggregateSummary(stratSummaries);
      const prevPt = portfolioCurve[portfolioCurve.length - 1];
      if (!prevPt || Date.now() - prevPt.time >= 4000) {
        const byId = Object.fromEntries(stratSummaries.map(s => [s.id, Number(s.totalNavSol.toFixed(5))]));
        portfolioCurve.push({
          time: Date.now(),
          alpha_portfolio: byId.alpha_portfolio ?? 20,
          conservative: byId.conservative ?? 20,
          balanced: byId.balanced ?? 20,
          aggressive: byId.aggressive ?? 20,
          sol_sniper: byId.sol_sniper ?? 20,
          baselinePerStrategySol: 20,
          totalNavSol: Number(agg.totalNavSol.toFixed(5)),
          baselineSol: agg.initialVaultSol,
          activeBots: agg.activeBotCount
        });
        if (portfolioCurve.length > 360) portfolioCurve.shift();
      }

      await persistCheckpointIfDue(false);
    } finally {
      stepInFlight = false;
    }
  }

  function getAllActiveBots() {
    const out = [];
    for (const spec of STRATEGY_SPECS) {
      for (const bot of strategyVaults.get(spec.id).activeBots.values()) {
        out.push(bot);
      }
    }
    return out;
  }

  function getAllClosedBots() {
    const out = [];
    for (const spec of STRATEGY_SPECS) {
      out.push(...strategyVaults.get(spec.id).closedBotHistory);
    }
    return out.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)).slice(0, 60);
  }

  function findBotByFocus(focusKey) {
    if (!focusKey) return null;
    if (focusKey.includes(':')) {
      const [sid, pool] = focusKey.split(':');
      return strategyVaults.get(sid)?.activeBots.get(pool) ?? null;
    }
    for (const spec of STRATEGY_SPECS) {
      const b = strategyVaults.get(spec.id).activeBots.get(focusKey);
      if (b) return b;
    }
    return null;
  }

  async function startLoop() {
    if (loopTimer) return;
    const restored = await restoreCheckpoint();
    if (!restored) {
      pushThought(
        'BRAIN',
        '三策略全自动托管点火',
        'SYSTEM',
        '稳健深水 / 均衡自适应 / 激进高频 三大策略母基金已并行挂载 Solana 主网实时流，签名广播物理硬拦截已锁定'
      );
    }
    void autonomousTick();
    loopTimer = setInterval(() => {
      void autonomousTick();
    }, 4000);
  }

  function stopLoop() {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
  }

  async function getDashboardPayload(focusOverride = null) {
    const strategies = STRATEGY_SPECS.map(s => computeVaultSummary(strategyVaults.get(s.id)));
    const summary = getAggregateSummary(strategies);
    const activeBots = getAllActiveBots();
    const closedBotHistory = getAllClosedBots();

    const focusRef = focusOverride || selectedFocusKey || activeBots[0]?.botKey || radarPools[0]?.pool || null;
    if (focusOverride) selectedFocusKey = focusOverride;

    const focusBot = findBotByFocus(focusRef);
    const focusPool = focusBot?.pool || (focusRef?.includes(':') ? focusRef.split(':')[1] : focusRef) || null;
    const focusMarket = focusPool ? await loadPoolMarket(focusPool, {maxAgeMs: 25000, allowNetworkFetch: true}) : null;
    const focusCand = focusPool ? radarPools.find(p => p.pool === focusPool) ?? null : null;

    return {
      startedAtIso: new Date(startedAt).toISOString(),
      strategyVersion: STRATEGY_VERSION,
      accountingStandard: 'USDC',
      solUsdPrice,
      initialSolUsd,
      uptimeHours: Number(((Date.now() - startedAt) / 3600000).toFixed(3)),
      running,
      fidelityMetrics,
      summary,
      strategies,
      radarStats,
      radarPools,
      activeBots,
      closedBotHistory,
      decisionFeed: decisionFeed.slice(0, 80),
      interceptedReceipts: interceptedReceipts.slice(0, 50),
      portfolioCurve,
      focus: {
        focusKey: focusBot?.botKey || focusPool,
        pool: focusPool,
        candidate: focusCand,
        bot: focusBot,
        poolReceipts: focusPool
          ? interceptedReceipts
              .filter(r => r.pool === focusPool && (!focusBot || r.strategyId === focusBot.strategyId))
              .slice(0, 20)
          : [],
        market: focusMarket
          ? {
              pool: focusMarket.pool,
              slot: focusMarket.slot,
              ageSeconds: Math.max(0, Math.round((Date.now() - focusMarket.receivedAt) / 1000)),
              captureSource: focusMarket.captureSource,
              symbolX: focusCand?.symbolX || focusBot?.symbolX || focusMarket.mintX.slice(0, 4),
              symbolY: focusCand?.symbolY || focusBot?.symbolY || focusMarket.quoteSymbol || 'SOL',
              binStep: focusMarket.binStep,
              activeId: focusMarket.activeId,
              activePrice: focusMarket.activePrice,
              totalFeeBps: focusMarket.feeParams.totalFeeBps,
              baseFeeBps: focusMarket.feeParams.baseFeeBps,
              protocolShareBps: focusMarket.feeParams.protocolShare,
              totalPoolX: focusMarket.totalPoolX,
              totalPoolY: focusMarket.totalPoolY,
              exitDepthQuote: focusMarket.exitDepthQuote,
              nearbyBins: focusMarket.nearbyBins
            }
          : null
      }
    };
  }

  return {
    startLoop,
    stopLoop,
    scanGlobalPools,
    autonomousTick,
    configure: ({forceRescan = false} = {}) => {
      if (forceRescan) lastGlobalScanAt = 0;
    },
    getDashboardPayload,
    setFocusPool: p => {
      selectedFocusKey = p;
    }
  };
}
