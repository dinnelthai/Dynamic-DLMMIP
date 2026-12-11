// Five-strategy autonomous DLMM hunter, admission gating, rebalance & checkpoint engine
import { randomUUID } from 'node:crypto'
import * as simCore from './simulator-core.mjs'
import { buildLpCloseXray } from './tx-xray.mjs'

const { quoteSpotSwap, quoteLpDeposit, inferInterSlotActivity, settlePositionBins, stepStreamingEngine } = simCore
const [WSOL, USDC, METEORA_API] = [
  'So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'https://dlmm.datapi.meteora.ag',
]
const [RENT, CLOSE_GAS, SWAP_GAS] = [0.05740608, 0.0000115, 0.0000105]
export const STRATEGY_VERSION = 'v3.0-meme'
export const ACCOUNTING_STANDARD = 'SOL'
export const NON_MEME_SYMBOLS = new Set((
  'CBBTC WBTC BTC ZBTC TBTC ETH WETH WSTETH SOL WSOL PSOL JLP USDC USDT USDS PYUSD FDUSD EURC ' +
  'USDG USD1 USDE SUSDE DAI RAY JUP ORCA JITOSOL MSOL BSOL INF JUPSOL DSOL STSOL HSOL VSOL BNSOL BONKSOL'
).split(' '))
export const NON_MEME_MINTS = new Set([
  WSOL, USDC, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4',
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
  'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE',
])
export const STRATEGY_SPECS = [
  { id: 'alpha_portfolio', name: 'Meme 全天候组合', shortLabel: '★Meme组合', accent: 'emerald',
    tagline: '老狗零滑点偏斜核 + 新狗波峰缩量翼 + 动态波动费翼 + 宽度SOL现金盾', isPortfolioCombo: true,
    controlGroupFrozen: false, initialVaultSol: 20, maxConcurrentBots: 5, minTvlUsd: 20000, minExitSol: 1.5,
    maxEntryImpactBps: 80, widthScale: 1.0, rebalanceOutMs: 120000, stopLossPct: -4.5, allowDowntrend: false },
  { id: 'conservative', name: '老狗宽幅被动对照', shortLabel: '老狗对照', accent: 'cyan',
    tagline: '冻结对照组 · 纯老狗宽幅被动双边LP基准线', controlGroupFrozen: true, initialVaultSol: 20,
    maxConcurrentBots: 3, minTvlUsd: 75000, minExitSol: 2.0, maxEntryImpactBps: 95, widthScale: 1.25,
    rebalanceOutMs: 480000, stopLossPct: -6.0, allowDowntrend: false },
  { id: 'balanced', name: '老狗零滑点偏斜', shortLabel: '老狗偏斜', accent: 'violet',
    tagline: '专打老狗 · 波动率目标定宽 + 零Swap换汇库存偏斜/Ask反抽', zeroSwapSkew: true,
    controlGroupFrozen: false, initialVaultSol: 20, maxConcurrentBots: 3, minTvlUsd: 75000, minExitSol: 2.0,
    maxEntryImpactBps: 95, widthScale: 1.0, rebalanceOutMs: 180000, stopLossPct: -6.5, allowDowntrend: false },
  { id: 'aggressive', name: '新狗波峰缩量即撤', shortLabel: '新狗波峰', accent: 'gold',
    tagline: '专打新狗 · 0开门税纯SOL入场 + 30m加速波峰 + 5m缩量即撤 + 60m硬TTL',
    singleSidedSol: true, volumeDecayExit: true, maxTtlMs: 3600000, controlGroupFrozen: false, initialVaultSol: 20,
    maxConcurrentBots: 3, minTvlUsd: 20000, minExitSol: 1.5, maxEntryImpactBps: 90, widthScale: 1.0,
    rebalanceOutMs: 90000, stopLossPct: -4.5, allowDowntrend: false },
  { id: 'sol_sniper', name: '动态波动费收割', shortLabel: '波动费收割', accent: 'rose',
    tagline: '老狗/新狗通吃 · 严拒高静态税 · 0税纯SOL收割Meteora动态波动费窗口',
    singleSidedSol: true, dynamicFeeHarvest: true, controlGroupFrozen: false, initialVaultSol: 20,
    maxConcurrentBots: 3, minTvlUsd: 40000, minExitSol: 2.0, maxEntryImpactBps: 80, widthScale: 1.1,
    rebalanceOutMs: 120000, stopLossPct: -4.5, allowDowntrend: false },
]
const SMAP = new Map(STRATEGY_SPECS.map(s => [s.id, s]))
const PROF_GATES = {
  conservative: { minS: 15, maxS: 80, minH: 5000, minMc: 5e6, msg: '老狗策略聚焦 15~80bps', vetOnly: true },
  balanced: { minS: 15, maxS: 80, minH: 5000, minMc: 5e6, msg: '老狗策略聚焦 15~80bps', vetOnly: true },
  aggressive: { minS: 20, maxS: 200, minH: 400, minMc: 100000, msg: '新狗聚焦 20~200bps', dynCap: 2.2 },
  sol_sniper: { minS: 15, maxS: 150, minH: 600, minMc: 200000, msg: '聚焦 15~150bps', baseCap: 1.2, dynCap: 3.8 },
}
const CP_KEYS = [
  'cashSol', 'realizedPnlSol', 'totalFeesEarnedSol', 'archivedClosedFeesSol', 'totalGasSimulatedSol',
  'totalSwapSlippageSol', 'totalRebalances', 'interceptedTxCount', 'peakNavSol', 'maxDrawdownPct',
]
const exitDepthSol = m => (!m || m.mintY !== WSOL ? 0 : Number(m.exitDepthQuote) || 0)
const setBounded = (m, k, v, lim) => {
  if (m.has(k)) m.delete(k)
  m.set(k, v)
  while (m.size > lim) m.delete(m.keys().next().value)
}
const pushCap = (a, v, lim) => { a.push(v); if (a.length > lim) a.shift() }
const unsafeT22 = m => Boolean(
  m.hasTransferHookX || m.hasPermanentDelegateX || m.isNonTransferableX || (Number(m.transferFeeBpsX) || 0) > 100 ||
  m.hasTransferHookY || m.hasPermanentDelegateY || m.isNonTransferableY || (Number(m.transferFeeBpsY) || 0) > 100,
)

export function classifyAssetTier({ symbolX, mintX = '', tvl = 0, binStep = 100, holders = 0, marketCap = 0 }) {
  const sym = String(symbolX || '').toUpperCase()
  if (NON_MEME_SYMBOLS.has(sym) || (mintX && NON_MEME_MINTS.has(mintX))) return 'NON_MEME'
  const [t, bs, h, mc] = [Number(tvl) || 0, Number(binStep ?? 100) || 0, Number(holders) || 0, Number(marketCap) || 0]
  return t >= 75000 && (mc >= 5e6 || t >= 300000) && (h >= 5000 || (h === 0 && mc >= 5e6)) &&
    bs >= 15 && bs <= 80 ? 'MEME_VETERAN' : 'MEME_FRESH'
}

export function canonicalAssetKey(item) {
  if (!item) return ''
  const s = String(item.symbolX || '').toUpperCase()
  if (['CBBTC', 'WBTC', 'BTC', 'ZBTC', 'TBTC'].includes(s)) return 'BTC_GROUP'
  if (['ETH', 'WETH', 'WSTETH'].includes(s)) return 'ETH_GROUP'
  return item.mintX ? String(item.mintX) : s
}

export function computeTieredSlotBudget(spec, depSol, freeSlots, tier = 'MEME_FRESH') {
  if (tier === 'NON_MEME') return 0
  const eq = depSol / Math.max(1, freeSlots)
  return tier === 'MEME_VETERAN'
    ? Math.min(depSol, spec.initialVaultSol * 0.36, eq * 1.25)
    : Math.min(depSol, spec.initialVaultSol * (spec.id === 'sol_sniper' ? 0.24 : 0.20), eq)
}

export function scorePoolCandidate(raw, prof = 'balanced') {
  const [addr, tx, ty] = [raw?.address, raw?.token_x, raw?.token_y]
  if (!addr || !tx?.address || !ty?.address || ty.address !== WSOL || tx.address === WSOL) return null
  const [spec, symbolX] = [SMAP.get(prof) || SMAP.get('balanced'), String(tx.symbol || addr.slice(0, 4)).trim().slice(0, 18)]
  const [rV24, rF24, rF30] = [raw.volume?.['24h'] ?? raw.trade_volume_24h, raw.fees?.['24h'] ?? raw.fees_24h, raw.fees?.['30m']]
  const has24 = rV24 != null && rF24 != null && Number.isFinite(Number(rV24)) && Number.isFinite(Number(rF24))
  const [v30, f30, tvl, v24, f24] = [Number(raw.volume?.['30m']) || 0, Number(rF30) || 0,
    Number(raw.tvl) || 0, Number(rV24) || 0, Number(rF24) || 0]
  const newPulse = ['aggressive', 'sol_sniper', 'alpha_portfolio'].includes(prof) && f30 >= 12 && v30 >= 1500
  const [effV, effF] = [v24 > 0 ? v24 : newPulse ? v30 * 48 : 0, f24 > 0 ? f24 : newPulse ? f30 * 48 : 0]
  const binStep = Number(raw.pool_config?.bin_step ?? raw.bin_step) || 0
  const [baseFeePct, varFeePct] = [Number(raw.pool_config?.base_fee_pct ?? raw.base_fee_pct) || 0,
    Number(raw.dynamic_fee_pct) || 0]
  const dynFeePct = Math.min(100, baseFeePct + varFeePct)
  const [holders, marketCap] = [Number(tx.holders) || 0, Number(tx.market_cap) || 0]
  const assetTier = classifyAssetTier({ symbolX, mintX: tx.address, tvl, binStep, holders, marketCap })
  const [feeTvl24hPct, turnover24h, has30] = [tvl > 0 ? (effF / tvl) * 100 : 0, tvl > 0 ? effV / tvl : 0, rF30 != null]
  const impDay = has30 ? f30 * 48 : effF
  const [livePct, pulseAccel, currentPrice] = [tvl > 0 ? (impDay / tvl) * 100 : 0,
    f24 > 0 ? impDay / f24 : 1.0, Number(raw.current_price) || 0]
  const base = {
    pool: addr, symbolX, symbolY: 'SOL', assetTier, mintX: tx.address, mintY: WSOL, tvl, vol24h: v24, fees24h: f24,
    binStep, baseFeePct, varFeePct, dynFeePct, fees30m: f30, vol30m: v30, pulseAccel, currentPrice,
  }
  const rej = (score, rejectReason, zero = false) => ({
    ...base, feeTvl24hPct: zero ? 0 : feeTvl24hPct, turnover24h: zero ? 0 : turnover24h,
    score, stage: 'REJECTED', rejectReason,
  })
  if (raw.is_blacklisted === true) return rej(0, '黑名单池已过滤', true)
  if (assetTier === 'NON_MEME') return rej(0, '非 Meme 资产硬拦截', true)
  if (tvl < spec.minTvlUsd) return rej(Math.round(Math.min(25, (tvl / spec.minTvlUsd) * 20) * 10) / 10, 'TVL 低于安全线')
  if ((!has24 && !newPulse) || effV <= 0 || effF <= 0 || feeTvl24hPct < 0.01) return rej(12, 'DATA_INCOMPLETE', true)
  if (effV < 2500 || effF < 15) return rej(28, 'DEAD_FLOW')
  if (tx.freeze_authority_disabled === false) return rej(0, 'FREEZE_RISK', true)
  if (!spec.controlGroupFrozen) {
    const sl = Math.abs(Number(spec.stopLossPct) || 5)
    const aOk = spec.isPortfolioCombo && ((baseFeePct <= 1.2 && varFeePct >= 0.35 && dynFeePct <= 3.8) ||
      (assetTier === 'MEME_FRESH' && dynFeePct <= sl * 0.45))
    if (spec.dynamicFeeHarvest && baseFeePct > sl * 0.45) return rej(16, '基础费率超止损预算')
    const maxB = prof === 'balanced' || spec.isPortfolioCombo ? (sl * 0.5) / 1.5 : sl * 0.45
    if (!spec.dynamicFeeHarvest && !aOk && dynFeePct > maxB) return rej(16, '池换汇费率超止损预算')
  }
  const isVet = assetTier === 'MEME_VETERAN'
  const gate = PROF_GATES[prof] || (prof === 'alpha_portfolio' ? {
    minS: isVet ? 15 : 20, maxS: isVet ? 80 : 150, minH: isVet ? 5000 : 400, minMc: isVet ? 5e6 : 100000, msg: '组合步长超限',
  } : null)
  if (gate) {
    if (binStep < gate.minS || binStep > gate.maxS) return rej(20, gate.msg)
    if (!Number.isFinite(Number(tx.holders)) || Number(tx.holders) < gate.minH) return rej(22, '持币人数不足')
    if (!Number.isFinite(Number(tx.market_cap)) || Number(tx.market_cap) < gate.minMc) return rej(24, '市值不足')
    if (gate.vetOnly && !isVet) return rej(21, '仅准入 MEME_VETERAN')
    if (prof === 'aggressive') {
      if (dynFeePct > gate.dynCap) return rej(16, '新狗费率过高')
      if (!(has30 ? f30 >= 12 && v30 >= 1500 && livePct >= 15 && pulseAccel >= 1.0 : feeTvl24hPct >= 15)) {
        return rej(30, '波峰未达标')
      }
    } else if (prof === 'sol_sniper' && (baseFeePct > gate.baseCap || dynFeePct > gate.dynCap)) {
      return rej(16, '静态或动态费率超限')
    } else if (prof === 'alpha_portfolio' && !isVet &&
      ((baseFeePct > 1.2 && dynFeePct > 2.2) || (has30 && (f30 < 10 || livePct < 1.0)))) {
      return rej(29, '新狗翼条件不足')
    }
  }
  const [fR, cb] = [effF / tvl, isVet ? (binStep <= 20 ? 2.4 : binStep <= 50 ? 1.7 : 1.2)
    : (binStep <= 25 ? 1.8 : binStep <= 80 ? 1.3 : 1.0)]
  const [eY, f30v] = [Math.min(0.25, fR * cb), has30 ? f30 : effF / 48]
  const [fS, dS, tS, gS] = [
    Math.min(44, Math.sqrt(eY / 0.08) * 38 + (eY > 0.008 ? 4 : 0)),
    Math.min(26, Math.max(0, Math.log10(Math.max(1000, tvl)) - 4) * 11.5 + 4),
    turnover24h > 50 ? 9 : Math.min(18, Math.log1p(turnover24h) * 6.2),
    binStep >= 15 && binStep <= 50 ? 16 : binStep <= 100 ? 13 : binStep <= 150 ? 9 : 6,
  ]
  const pSc = (cap, div) => Math.min(cap, Math.sqrt(Math.min(div, ((f30v * 48) / tvl) * cb) / 0.08) * (cap === 48 ? 40 : 38))
  const tot = prof === 'conservative' ? dS * 1.4 + fS * 0.85 + tS * 0.75 + gS * 1.05 + (isVet ? 16 : 0)
    : prof === 'balanced' ? fS * 1.1 + dS * 1.05 + tS * 0.95 + gS + (isVet ? 14 : 0) + (binStep <= 50 ? 6 : 0)
    : prof === 'aggressive' ? pSc(48, 0.4) * 1.1 + tS * 0.9 + dS * 0.65 + gS * 0.8 +
      (pulseAccel >= 1.05 ? Math.min(16, (pulseAccel - 0.9) * 12) : 0)
    : prof === 'sol_sniper' ? pSc(44, 0.3) * 0.95 + dS * 0.85 + gS * 0.9 +
      (varFeePct >= 0.35 ? Math.min(26, 12 + varFeePct * 10) : varFeePct >= 0.15 ? 6 : 0) + (baseFeePct <= 0.5 ? 6 : 0)
    : prof === 'alpha_portfolio' ? (() => {
      const [bw, y30] = [binStep <= 25 ? 2.1 : binStep <= 50 ? 1.55 : 1.15, Math.min(0.2, (f30v * 48) / tvl)]
      const pf = Math.min(52, Math.sqrt(Math.min(0.22, Math.max(fR * 0.55 + y30 * 0.45, y30) * bw) / 0.04) * 38)
      return pf - (binStep / 10000) * 140 + dS * 0.9 + (holders > 1000 ? Math.min(12, Math.log10(holders) * 2.4) : 4) +
        (binStep <= 50 ? 14 : 8) + (isVet ? 10 : 4) + (varFeePct >= 0.25 ? 6 : 0)
    })() : fS + dS + tS + gS
  const score = Math.round(Math.max(1, Math.min(99, tot)) * 10) / 10
  return {
    ...base, decimalsX: tx.decimals ?? 6, decimalsY: 9, feeTvl24hPct, turnover24h, score,
    stage: score >= 46 ? 'QUALIFIED' : 'WATCHLIST', rejectReason: score >= 46 ? null : '综合费效评分未进前排',
  }
}

const buildMiniSpectrum = (m, bot) => !m?.nearbyBins?.length ? [] : (() => {
  const bm = new Map((bot?.bins ?? []).map(b => [b.binId, b]))
  return m.nearbyBins.filter(b => Math.abs(b.binId - m.activeId) <= 16).map(b => {
    const bb = bm.get(b.binId)
    return {
      binId: b.binId, bidSol: +b.yHuman.toFixed(4), askSol: +(b.xHuman * b.price).toFixed(4),
      botSol: +(bb ? (bb.currentY || 0) + (bb.currentX || 0) * m.activePrice : 0).toFixed(4),
      isActive: b.binId === m.activeId, inBotRange: bot ? b.binId >= bot.lowerBinId && b.binId <= bot.upperBinId : false,
    }
  })
})()

const freshVault = s => ({
  id: s.id, name: s.name, shortLabel: s.shortLabel, tagline: s.tagline, accent: s.accent,
  controlGroupFrozen: Boolean(s.controlGroupFrozen), maxConcurrentBots: s.maxConcurrentBots,
  initialVaultSol: s.initialVaultSol, cashSol: s.initialVaultSol, realizedPnlSol: 0, totalFeesEarnedSol: 0,
  archivedClosedFeesSol: 0, totalGasSimulatedSol: 0, totalSwapSlippageSol: 0, totalRebalances: 0,
  interceptedTxCount: 0, peakNavSol: s.initialVaultSol, maxDrawdownPct: 0,
  cooldownPools: new Map(), activeBots: new Map(), closedBotHistory: [], sparkline: [],
})

export function createAutoHunterEngine({
  loadPoolMarket, loadPoolMarketsBatch = null, primePoolHint = null, listLocalPools, fetchCandles,
  enableNetworkRpc = true, stopLossCooldownMs = 3600000, exitCooldownMs = 300000, impactWindowSize = 3,
  shallowPoolDepthSol = 20, requireFullImpactWindow = false, enableEconomicRebalanceGate = false,
  enableAskRecovery = false, toxicMarkoutBps = 35, toxicMarkoutMinSamples = 3, logger = null, fetcher = fetch,
}) {
  let [startedAt, focusKey, probeCursor, allocRot, apiSolUsd] = [Date.now(), null, 0, 0, 180]
  let [scanBusy, stepBusy, activeTickP, loopTimer, lastScanAt, lastCpAt] = [false, false, null, null, 0, 0]
  let [rawPoolCache, radarPools] = [[], []]
  const vaults = new Map(STRATEGY_SPECS.map(s => [s.id, freshVault(s)]))
  const [impHist, microSt, candleMemo, rejLogAt, toxSlots, feed, rxList, curve, trails] = [
    new Map(), new Map(), new Map(), new Map(), new Set(), [], [], [], new Map(),
  ]
  const isFresh = m => !enableNetworkRpc || (Number.isFinite(m?.receivedAt) && Date.now() - m.receivedAt <= 15000)
  let radarStats = {
    lastScanAt: 0, totalScanned: 0, solOrientedCount: 0, qualifiedCount: 0,
    rpcProbedCount: 0, activeBotCount: 0, distinctActivePools: 0,
  }
  const fidelity = {
    liveNetworkMode: Boolean(enableNetworkRpc), accountingStandard: ACCOUNTING_STANDARD, meteoraScanCycles: 0,
    mainnetRpcEvaluations: 0, rpcBatchCoalescedCalls: 0, causalEngineConnected: true, accumulatorMarkoutActive: true,
    toxicFlowInterceptions: 0, staleArchiveFallbackUsed: false, syntheticLiquidityBailoutUsed: false,
    dilutedFeeConservationActive: true, constantSumBinConversionActive: true, positionRentLamportsModeled: true,
    netDeltaRebalanceActive: true, stopLossCooldownActive: true, onchainBroadcastCount: 0, emptyBinCrossingsIgnored: 0,
  }
  const logRej = (type, key, p, ms = 60000) => {
    const now = Date.now()
    if (now - (rejLogAt.get(key) || 0) < ms) return
    setBounded(rejLogAt, key, now, 256)
    logger?.logEvent(type, p)
  }

  function checkImpact(spec, pool, slot, impBps, depth) {
    const [winN, key] = [Math.max(1, Math.round(Number(impactWindowSize) || 3)), `${spec.id}:${pool}`]
    const arr = impHist.get(key) ?? []
    const last = arr[arr.length - 1]
    if (!last || last.slot !== slot || last.impactBps !== impBps) {
      pushCap(arr, { slot, impactBps: impBps, at: Date.now() }, winN)
      setBounded(impHist, key, arr, 256)
    }
    const worst = Math.max(...arr.map(x => x.impactBps))
    const need = requireFullImpactWindow || depth < Math.max((spec.minExitSol || 0) * 4, shallowPoolDepthSol) ? winN : 1
    const ok = worst <= spec.maxEntryImpactBps && arr.length >= need
    return {
      ok, reason: worst > spec.maxEntryImpactBps ? 'WORST_IMPACT_EXCEEDED' : ok ? undefined : 'IMPACT_STABILITY_WARMING',
      worstImpactBps: worst, samples: arr.length, needed: need,
    }
  }

  function updateCausal(cand, m) {
    if (!m?.pool || !(m.activePrice > 0)) return null
    const now = Number.isFinite(m.receivedAt) ? m.receivedAt : Date.now()
    let st = microSt.get(m.pool)
    if (!st) {
      st = {
        prevM: null, lastEval: -1, ai: null, recreateOnFee: true, feeBps: 0, obsCnt: 0,
        lastSec: -1, seq: 0, interCnt: 0, flows: [], pend: [], bids: [], asks: [], latest: null,
      }
      setBounded(microSt, m.pool, st, 80)
    }
    if (st.lastEval === m.slot && st.latest) return st.latest
    const isNew = !st.prevM || m.slot > st.prevM.slot
    const inter = isNew && st.prevM ? inferInterSlotActivity(st.prevM, m) : []
    if (inter.length) {
      st.interCnt += inter.length
      const px = st.prevM?.activePrice > 0 ? (st.prevM.activePrice + m.activePrice) / 2 : m.activePrice
      for (const ev of inter) {
        st.flows.push({ at: now, volumeQuote: ev.volumeQuote || 0, side: ev.side })
        if (ev.source === 'ONCHAIN_FEE_ACCUMULATOR' && px > 0) {
          st.pend.push({ dueAt: now + 30000, slot: m.slot, side: ev.side, execPrice: px })
        }
      }
    }
    const rem = []
    for (const pm of st.pend) {
      if (now >= pm.dueAt && m.slot > pm.slot) {
        if (now - pm.dueAt <= 240000 && pm.execPrice > 0) {
          const bps = ((pm.side === 'SELL' ? m.activePrice - pm.execPrice : pm.execPrice - m.activePrice) / pm.execPrice) * 10000
          const sideArr = pm.side === 'SELL' ? st.bids : st.asks
          sideArr.push({ at: now, bps })
        }
      } else rem.push(pm)
    }
    st.pend = rem.slice(-64)
    st.flows = st.flows.filter(e => e.at >= now - 120000)
    st.bids = st.bids.filter(x => x.at >= now - 240000)
    st.asks = st.asks.filter(x => x.at >= now - 240000)
    const mean = a => (a.length ? a.reduce((s, x) => s + x.bps, 0) / a.length : null)
    const [bBps, aBps] = [mean(st.bids), mean(st.asks)]
    const proxyMarkout = { bid: { count: st.bids.length, bps: bBps }, ask: { count: st.asks.length, bps: aBps } }
    let engAn = st.latest?.engineAnalysis ?? null
    if (isNew || !st.ai) {
      try {
        const fw = st.flows.length >= 2 ? Math.max(15, Math.round((now - st.flows[0].at) / 1000)) : 60
        const oFlow = st.flows.reduce((s, e) => s + (e.volumeQuote || 0), 0)
        const fbFlow = cand?.vol24h > 0 && cand?.tvl > 0 ? Math.max(1.2, ((cand.vol24h / 1440) * 4) / Math.max(1, apiSolUsd)) : 2.0
        const bVol = st.flows.filter(e => e.side === 'BUY').reduce((s, e) => s + (e.volumeQuote || 0), 0)
        engAn = stepStreamingEngine(st, m, inter, {
          sol: 6, maxLossSol: 1.5, minSolReserve: 0.08, maxInventoryRatio: 0.78,
          minDepthSol: Math.min(1.5, Math.max(0.08, (m.exitDepthQuote || 0.5) * 0.4)),
          toxicMarkoutBps, toxicMarkoutMinSamples, mode: 'manual', prefix: 'ah', nowMs: now,
          flowSol: fw >= 45 || oFlow >= 0.25 ? oFlow * (240 / Math.max(15, fw)) : fbFlow,
          flowWindowSeconds: 240, buyImbalance: oFlow > 1e-6 ? (2 * bVol - oFlow) / oFlow : 0, proxyMarkout,
        })
      } catch (e) { logger?.recordError('ENGINE_SESSION_ERR', m.pool, e?.message?.slice(0, 120) || 'ENGINE_ERR') }
      st.prevM = m
    }
    st.lastEval = m.slot
    return (st.latest = {
      toxicBid: st.bids.length >= toxicMarkoutMinSamples && Number.isFinite(bBps) && bBps < -toxicMarkoutBps,
      toxicAsk: st.asks.length >= toxicMarkoutMinSamples && Number.isFinite(aBps) && aBps < -toxicMarkoutBps,
      proxyMarkout, interSlotCount: st.interCnt, engineObsCount: st.obsCnt,
      obsFlowSol: st.flows.reduce((s, e) => s + (e.volumeQuote || 0), 0), engineAnalysis: engAn,
    })
  }

  const addCooldown = (v, s, pool, pair, ms, reason) => {
    if (!(ms > 0)) return
    const [untilMs, prev] = [Date.now() + ms, v.cooldownPools.get(pool)]
    if (!prev || untilMs > prev.untilMs) {
      v.cooldownPools.set(pool, { untilMs, reason })
      logger?.logEvent('POOL_COOLDOWN_LOCKED', { strategyId: s.id, pool, pair, cooldownMinutes: +(ms / 60000).toFixed(2), reason })
    }
  }
  const pushThought = (level, tag, poolSymbol, message, extra = {}) => {
    feed.unshift({ id: `log-${randomUUID().slice(0, 8)}`, timestamp: Date.now(), level, tag, poolSymbol, message, ...extra })
    if (feed.length > 160) feed.length = 160
    logger?.logEvent(`THOUGHT_${level}`, { tag, poolSymbol, message, ...extra })
  }
  const emitRx = (v, s, m, pool, pair, type, summary, xray) => {
    const rx = {
      id: `rx-${randomUUID().slice(0, 8)}`, strategyId: s.id, strategyLabel: s.shortLabel,
      timestamp: Date.now(), slot: m.slot, pool, pair, type, summary, xray,
    }
    v.interceptedTxCount++
    rxList.unshift(rx)
    if (rxList.length > 100) rxList.length = 100
    logger?.logTrade({
      receiptId: rx.id, strategyId: v.id, strategyLabel: v.shortLabel, slot: rx.slot, pool: rx.pool, pair: rx.pair,
      tradeType: rx.type, summary: rx.summary, packetBytes: xray?.packetBytes, messageHash: xray?.messageHash,
      computeUnits: xray?.computeUnits, feeSol: xray?.estimatedNetworkFeeSol,
      instructions: (xray?.instructions ?? []).map(i => `${i.programLabel}::${i.name}`),
      strategyCashSolAfter: +v.cashSol.toFixed(6),
    })
  }
  const pushClosed = (v, s, b, recSol, realSol, reason, stranded = 0, slip = 0) => {
    const row = {
      id: b.id, strategyId: s.id, strategyLabel: s.shortLabel, pool: b.pool, symbolX: b.symbolX, symbolY: 'SOL',
      assetTier: b.assetTier || null, sleeveRole: b.sleeveRole || null, regime: b.regime || null, shape: b.shape,
      lowerBinId: b.lowerBinId, upperBinId: b.upperBinId, openedAt: b.openedAt, closedAt: Date.now(),
      holdMinutes: +((Date.now() - b.openedAt) / 60000).toFixed(1), allocatedSol: b.allocatedSol,
      recoveredSol: recSol, realizedSol: realSol, exitSlippageSol: +slip.toFixed(6), strandedTokenX: stranded,
      feesEarnedSol: Number.isFinite(b.earnedFeesSol) ? b.earnedFeesSol : (b.unclaimedFeeSol || 0),
      rebalanceCount: b.rebalanceCount || 0, passiveFillCount: b.passiveFillCount || 0, exitReason: reason,
    }
    v.closedBotHistory.unshift(row)
    logger?.logEvent('BOT_CLOSED_SUMMARY', row)
    while (v.closedBotHistory.length > 50) v.archivedClosedFeesSol += v.closedBotHistory.pop()?.feesEarnedSol || 0
  }

  function vaultSummary(v) {
    let [dep, openPnl, uncl, rent, coreArb, pulseSniper, alphaBoost] = [0, 0, 0, 0, 0, 0, 0]
    for (const b of v.activeBots.values()) {
      dep += b.currentValueSol
      openPnl += b.pnlSol
      uncl += b.unclaimedFeeSol
      rent += b.lockedRentSol || 0
      if (b.sleeveRole === 'CORE_ARB') coreArb++
      else if (b.sleeveRole === 'PULSE_SNIPER') pulseSniper++
      else if (b.sleeveRole === 'ALPHA_BOOST') alphaBoost++
    }
    const nav = v.cashSol + dep
    if (nav > v.peakNavSol) v.peakNavSol = nav
    const dd = v.peakNavSol > 0 ? ((nav - v.peakNavSol) / v.peakNavSol) * 100 : 0
    if (dd < v.maxDrawdownPct) v.maxDrawdownPct = dd
    const [net, closed] = [nav - v.initialVaultSol, v.closedBotHistory]
    const [pct, fric] = [v.initialVaultSol > 0 ? (net / v.initialVaultSol) * 100 : 0,
      (v.totalGasSimulatedSol || 0) + (v.totalSwapSlippageSol || 0)]
    const wins = closed.filter(c => c.realizedSol > 0).length
    return {
      id: v.id, name: v.name, shortLabel: v.shortLabel, tagline: v.tagline, accent: v.accent,
      accountingStandard: ACCOUNTING_STANDARD, isPortfolioCombo: Boolean(SMAP.get(v.id)?.isPortfolioCombo),
      controlGroupFrozen: Boolean(SMAP.get(v.id)?.controlGroupFrozen),
      sleeveBreakdown: { coreArb, pulseSniper, alphaBoost, breadthState: v.lastBreadthState || 'RISK_ON' },
      maxConcurrentBots: v.maxConcurrentBots, activeBotCount: v.activeBots.size, initialVaultSol: v.initialVaultSol,
      cashSol: v.cashSol, deployedSol: dep, lockedRentSol: rent, lockedRentIncludedInDeployed: true,
      rentModel: 'DEDUCTED_FROM_CASH_IN_ALLOCATED', utilizationPct: nav > 0 ? (dep / nav) * 100 : 0, totalNavSol: nav,
      netPnlSol: net, netPnlPct: pct, alphaVsSolHodlSol: net, alphaVsSolHodlPct: pct, realizedPnlSol: v.realizedPnlSol,
      openUnrealizedPnlSol: openPnl, totalFeesEarnedSol: v.totalFeesEarnedSol,
      archivedClosedFeesSol: v.archivedClosedFeesSol || 0, unclaimedFeesSol: uncl,
      totalGasSimulatedSol: v.totalGasSimulatedSol, totalSwapSlippageSol: v.totalSwapSlippageSol,
      totalFrictionSol: fric, netFeeAfterFrictionSol: v.totalFeesEarnedSol - fric,
      feeCoverageRatio: fric > 1e-9 ? +(v.totalFeesEarnedSol / fric).toFixed(3) : null,
      totalRebalances: v.totalRebalances, interceptedTxCount: v.interceptedTxCount, maxDrawdownPct: v.maxDrawdownPct,
      closedCount: closed.length, winRatePct: closed.length > 0 ? (wins / closed.length) * 100 : null,
      sparkline: v.sparkline, benchmarks: {
        sol: { navSol: nav, netPnlSol: net, netPnlPct: pct, maxDrawdownPct: v.maxDrawdownPct },
        alphaVsHodl: { vsSolSol: net, vsSolPct: pct },
      },
    }
  }

  const aggSummary = list => {
    const sum = k => list.reduce((s, v) => s + (v[k] || 0), 0)
    const [init, nav, dep, fees, gas, slip] = [sum('initialVaultSol'), sum('totalNavSol'), sum('deployedSol'),
      sum('totalFeesEarnedSol'), sum('totalGasSimulatedSol'), sum('totalSwapSlippageSol')]
    const [net, ldr] = [nav - init, [...list].sort((a, b) => b.netPnlPct - a.netPnlPct)[0]]
    const pct = init > 0 ? (net / init) * 100 : 0
    return {
      running: true, mode: 'THREE_STRATEGY_AUTONOMOUS_ARENA', strategyVersion: STRATEGY_VERSION,
      accountingStandard: ACCOUNTING_STANDARD, leaderStrategyId: ldr?.id ?? 'balanced',
      leaderStrategyLabel: ldr?.shortLabel ?? '老狗偏斜', initialVaultSol: init, cashSol: sum('cashSol'),
      deployedSol: dep, utilizationPct: nav > 0 ? (dep / nav) * 100 : 0, totalNavSol: nav, netPnlSol: net,
      netPnlPct: pct, alphaVsSolHodlSol: net, alphaVsSolHodlPct: pct, realizedPnlSol: sum('realizedPnlSol'),
      openUnrealizedPnlSol: sum('openUnrealizedPnlSol'), totalFeesEarnedSol: fees,
      unclaimedFeesSol: sum('unclaimedFeesSol'), totalGasSimulatedSol: gas, totalSwapSlippageSol: slip,
      totalFrictionSol: gas + slip, netFeeAfterFrictionSol: fees - (gas + slip),
      totalRebalances: sum('totalRebalances'), interceptedTxCount: sum('interceptedTxCount'),
      activeBotCount: sum('activeBotCount'), maxConcurrentBots: sum('maxConcurrentBots'),
    }
  }

  async function persistCp(force = false) {
    if (!logger || (!force && Date.now() - lastCpAt < 25000)) return
    lastCpAt = Date.now()
    try {
      const [vs, sb] = [{}, {}]
      for (const [id, v] of vaults.entries()) {
        const sum = vaultSummary(v)
        sb[id] = { controlGroupFrozen: sum.controlGroupFrozen, benchmarks: sum.benchmarks }
        const tailFees = v.closedBotHistory.slice(50).reduce((s, c) => s + (c?.feesEarnedSol || 0), 0)
        vs[id] = {
          ...Object.fromEntries(CP_KEYS.map(k => [k, v[k]])),
          archivedClosedFeesSol: (v.archivedClosedFeesSol || 0) + tailFees,
          cooldownPools: Object.fromEntries(v.cooldownPools), activeBots: [...v.activeBots.values()],
          closedBotHistory: v.closedBotHistory.slice(0, 50), sparkline: v.sparkline.slice(-120),
        }
      }
      await logger.saveCheckpoint({
        arenaSchemaVersion: 3, strategyVersion: STRATEGY_VERSION, accountingStandard: ACCOUNTING_STANDARD, startedAt,
        fidelityMetrics: fidelity, strategyBenchmarks: sb, vaults: vs, portfolioCurve: curve.slice(-240),
        decisionFeed: feed.slice(0, 80), interceptedReceipts: rxList.slice(0, 60),
      })
    } catch {}
  }

  async function restoreCp() {
    const cp = await logger?.loadCheckpoint()
    if (!cp || cp.arenaSchemaVersion !== 3 || cp.accountingStandard !== ACCOUNTING_STANDARD ||
      !cp.vaults || cp.strategyVersion !== STRATEGY_VERSION) return false
    startedAt = cp.startedAt || Date.now()
    if (cp.fidelityMetrics && typeof cp.fidelityMetrics === 'object') {
      for (const [k, v] of Object.entries(cp.fidelityMetrics)) {
        if ((k in fidelity) && (typeof fidelity[k] === 'boolean' ? typeof v === 'boolean' : Number.isFinite(v))) {
          fidelity[k] = v
        }
      }
    }
    for (const s of STRATEGY_SPECS) {
      const [sv, v] = [cp.vaults[s.id], vaults.get(s.id)]
      if (!sv || !v) continue
      for (const k of CP_KEYS) v[k] = k === 'cashSol' || k === 'peakNavSol' ? (sv[k] ?? s.initialVaultSol) : (sv[k] || 0)
      v.cooldownPools.clear()
      for (const [p, cd] of Object.entries(sv.cooldownPools ?? {})) if (cd?.untilMs > Date.now()) v.cooldownPools.set(p, cd)
      v.activeBots.clear()
      for (const b of sv.activeBots ?? []) {
        if (b?.pool && b?.mintY !== USDC) {
          v.activeBots.set(b.pool, {
            ...b, earnedFeesSol: Number.isFinite(b.earnedFeesSol) ? b.earnedFeesSol : (b.unclaimedFeeSol || 0),
            carryoverX: Number.isFinite(b.carryoverX) ? b.carryoverX : 0,
            carryoverY: Number.isFinite(b.carryoverY) ? b.carryoverY : 0,
          })
        }
      }
      v.closedBotHistory.splice(0, v.closedBotHistory.length, ...(sv.closedBotHistory ?? []))
      v.sparkline.splice(0, v.sparkline.length, ...(sv.sparkline ?? []))
    }
    curve.splice(0, curve.length, ...(cp.portfolioCurve ?? []))
    feed.splice(0, feed.length, ...(cp.decisionFeed ?? []))
    rxList.splice(0, rxList.length, ...(cp.interceptedReceipts ?? []))
    return true
  }

  async function getTrend(pool, m) {
    const [mk, hit] = [`${pool}:${m.slot}`, candleMemo.get(`${pool}:${m.slot}`)]
    if (hit) return hit
    const tr = trails.get(pool) ?? []
    if (!tr.length || tr[tr.length - 1].slot !== m.slot) {
      pushCap(tr, { t: m.receivedAt, price: m.activePrice, slot: m.slot }, 40)
      setBounded(trails, pool, tr, 96)
    }
    let [rets, fromC, vScale] = [[], false, 1]
    try {
      const cs = (await fetchCandles(pool, '5m', m))?.candles ?? []
      for (let i = 1; i < cs.length; i++) {
        if (cs[i - 1].close > 0 && cs[i].close > 0) rets.push(Math.log(cs[i].close / cs[i - 1].close))
      }
      fromC = rets.length >= 3
    } catch {}
    if (!fromC && tr.length >= 2) {
      rets = []
      let [dtS, dtC] = [0, 0]
      for (let i = 1; i < tr.length; i++) {
        if (tr[i - 1].price > 0 && tr[i].price > 0) rets.push(Math.log(tr[i].price / tr[i - 1].price))
        const dt = ((tr[i].t || 0) - (tr[i - 1].t || 0)) / 1000
        if (dt >= 2) [dtS, dtC] = [dtS + dt, dtC + 1]
      }
      if (dtC > 0) vScale = Math.min(12, Math.max(0.5, Math.sqrt(300 / (dtS / dtC))))
    }
    const r = rets.slice(-12)
    const [netTrend, absSum] = [r.reduce((s, x) => s + x, 0), r.reduce((s, x) => s + Math.abs(x), 0)]
    const out = {
      netTrend, absSum, efficiency: absSum > 1e-9 ? Math.abs(netTrend) / absSum : 0,
      stepDrop: r.length ? Math.min(...r) : 0, fromCandles: fromC,
      volatilityPct: r.length ? Math.sqrt(r.reduce((s, x) => s + x * x, 0) / r.length) * vScale * 100 : 0.8,
    }
    candleMemo.set(mk, out)
    return out
  }

  function calcNetEv({ cand, market, hw, volPct, singleSol, askRec = false, dynHarv = false }) {
    const sigD = Math.min(3.5, Math.max(0.0005, (Number(volPct) || 0) / 100) * Math.sqrt(288))
    const [hwF, bins] = [Math.max(1, hw) * (Math.max(1, market.binStep) / 10000),
      singleSol ? Math.max(1, hw) : Math.max(2, hw * 2 + 1)]
    const [lvr, conc] = [((sigD * sigD) / (4 * hwF)) * (singleSol ? 2 : 1),
      Math.min(3.5, Math.max(1.0, ((cand.tvl || 0) >= 250000 ? 36 : 24) / Math.max(4, bins)))]
    const keep = 1 - Math.min(0.5, (market.feeParams?.protocolShare ?? 500) / 10000)
    const [bf, tf] = [Number(market.feeParams?.baseFeeBps) || 0, Number(market.feeParams?.totalFeeBps) || 0]
    const dScale = dynHarv ? Math.min(1.75, 1.0 + (Math.max(0, tf - bf) * 0.15) / Math.max(1, bf || market.binStep || 10)) : 1.0
    const feeD = Math.max(0, (cand.pulseDailyYieldPct || cand.feeTvl24hPct || 0) / 100) * conc * keep * (singleSol ? 0.5 : 1.0) * dScale
    const rebRate = Math.max(0, (dynHarv ? bf || market.binStep || 10 : tf || market.binStep || 10) / 10000)
    const rebD = Math.min(48, (sigD / hwF) ** 2) * rebRate * (singleSol && askRec ? 0.15 : 0.5)
    return {
      feeDailyPct: feeD * 100, lvrDailyPct: lvr * 100, rebCostDailyPct: rebD * 100,
      netEvDailyPct: (feeD - lvr - rebD) * 100, positiveEv: feeD - lvr - rebD > 0,
    }
  }

  async function evalAdmission(spec, cand, m, sleeve = null) {
    const dynHarv = Boolean(spec.dynamicFeeHarvest || sleeve === 'ALPHA_BOOST')
    const baseF = {
      zeroSwapSkew: Boolean(spec.zeroSwapSkew || sleeve === 'CORE_ARB'),
      volumeDecayExit: Boolean(spec.volumeDecayExit || sleeve === 'PULSE_SNIPER'),
      dynamicFeeHarvest: dynHarv, maxTtlMs: sleeve === 'PULSE_SNIPER' ? 3600000 : (Number(spec.maxTtlMs) || 0),
    }
    const block = (regime, reason, extra = {}) => ({
      admitted: false, regime, volatilityPct: 0, efficiency: 0, netTrendPct: 0, ...baseF, reason, ...extra,
    })
    if (m.mintY !== WSOL || m.mintX === WSOL) return block('NON_SOL_QUOTE_BLOCKED', '非纯 */SOL 计价池')
    if (unsafeT22(m)) return block('TOKEN_2022_RISK_BLOCKED', 'Token-2022 高危扩展拦截')
    const tier = cand.assetTier || classifyAssetTier({
      symbolX: cand.symbolX, mintX: m.mintX, tvl: cand.tvl, binStep: m.binStep,
      holders: cand.holders, marketCap: cand.marketCap,
    })
    if (tier === 'NON_MEME') return block('NON_MEME_BLOCKED', '非 Meme 资产硬拦截')
    const { netTrend, absSum, efficiency, stepDrop, volatilityPct, fromCandles } = await getTrend(cand.pool, m)
    const [micro, depth, trendEx] = [updateCausal(cand, m), exitDepthSol(m),
      { volatilityPct, efficiency, netTrendPct: netTrend * 100 }]
    if (depth < spec.minExitSol && (m.totalPoolY || 0) < spec.minExitSol) return block('SHALLOW_EXIT', 'SOL 退出深度不足', trendEx)
    if (stepDrop < -0.18 || (netTrend < -0.25 && efficiency > 0.68)) return block('STRESS_DUMP', 'M02 暴跌毒流拦截', trendEx)
    const flags = micro?.engineAnalysis?.flags ?? []
    if (!spec.controlGroupFrozen && (micro?.toxicBid || flags.includes('TOXIC_BID'))) {
      const tk = `${cand.pool}:${m.slot}`
      if (!toxSlots.has(tk)) {
        toxSlots.add(tk)
        if (toxSlots.size > 256) toxSlots.delete(toxSlots.values().next().value)
        fidelity.toxicFlowInterceptions++
      }
      return block('TOXIC_BID_DEFENSE', 'M02 30s 毒流门禁拦截', trendEx)
    }
    if (!spec.controlGroupFrozen && flags.includes('SLOW_BLEED_STRESS') && !spec.allowDowntrend) {
      return block('SLOW_BLEED_DEFENSE', '慢性阴跌拦截', trendEx)
    }
    const [ea, er] = [micro?.engineAnalysis?.action?.type, micro?.engineAnalysis?.reason]
    const ignoreNoLp = flags.includes('REGIME_WARMUP_PROVISIONAL') ||
      ['WARMUP_OR_INSUFFICIENT_FEATURES', 'DEAD_RANGE_HOLD_OR_WAIT', 'REFERENCE_UNAVAILABLE'].includes(er) ||
      ((er === 'BASELINE_WINS_OR_MARGIN' || er === 'BASELINE_UNAVAILABLE_NO_DEPLOYMENT') &&
        !flags.length && micro?.engineAnalysis?.regime !== 'STRESS')
    if (!spec.controlGroupFrozen && (micro?.obsCnt ?? 0) >= 3 && ea === 'NO_LP' && !ignoreNoLp) {
      return block('ENGINE_NO_LP_VETO', '因果引擎否决入场', trendEx)
    }
    const [bf, vf] = [Number(m.feeParams?.baseFeeBps) || 0, Number(m.feeParams?.variableFeeBps) || 0]
    const tf = Number(m.feeParams?.totalFeeBps) || bf + vf
    if (dynHarv && (bf > 120 || vf < Math.max(35, bf * 0.5) || tf > 380)) {
      return block('NO_DYNAMIC_FEE_WINDOW', '无动态波动费窗口', trendEx)
    }
    const wTgt = Math.max(0.025, Math.min(0.12, Math.max(0.0005, volatilityPct / 100) * Math.sqrt(36)))
    const [volHw, pasHw, isVolTgt] = [
      Math.max(4, Math.min(30, Math.round(wTgt / (Math.max(1, m.binStep) / 10000)))),
      Math.max(4, Math.min(30, Math.round(450 / Math.max(1, m.binStep)))),
      Boolean(spec.zeroSwapSkew || sleeve === 'CORE_ARB'),
    ]
    let [regime, hw, shape] = ['HEALTHY_RANGE', Math.max(3, Math.min(33, Math.round((isVolTgt ? volHw : pasHw) * spec.widthScale))), 'curve']
    if (efficiency > 0.58 && netTrend > 0.04) {
      regime = 'UPTREND'; shape = spec.id === 'aggressive' ? 'spot' : 'bid_ask'
      hw = Math.min(isVolTgt ? 30 : 26, hw + 2)
    } else if ((efficiency > 0.52 && netTrend < -0.025) || netTrend < -0.045) {
      regime = 'DOWNTREND_DEFENSIVE'; shape = 'bid_ask'; hw = Math.min(isVolTgt ? 30 : 28, hw + 3)
    } else if (fromCandles && absSum < 0.015) {
      regime = 'TIGHT_RANGE'; shape = spec.id === 'aggressive' ? 'spot' : 'curve'
      hw = Math.max(isVolTgt ? 4 : 3, Math.round(hw * 0.8))
    } else shape = spec.id === 'conservative' ? 'curve' : spec.id === 'aggressive' ? 'spot' : cand.turnover24h > 6 ? 'spot' : 'curve'
    const engSel = !spec.controlGroupFrozen && micro?.interSlotCount >= 2 && micro?.engineAnalysis?.selected?.feasible
      ? micro.engineAnalysis.selected : null
    if (['spot', 'curve', 'bid_ask', 'hybrid'].includes(engSel?.action?.spec?.shape) && regime !== 'DOWNTREND_DEFENSIVE') {
      shape = engSel.action.spec.shape
    }
    const [liveY, role] = [cand.pulseDailyYieldPct || cand.feeTvl24hPct, spec.isPortfolioCombo ? (sleeve || 'CORE_ARB') : null]
    if (role === 'PULSE_SNIPER' && !(liveY >= 15 && (cand.pulseAccel ?? 1) >= 1.0 && (cand.baseFeePct ?? 0) <= 2.2)) {
      return block('NO_PULSE_BURST', '脉冲未达标', { singleSidedSol: true, sleeveRole: role, sleeveLabel: '新狗波峰翼', ...trendEx })
    }
    if (role === 'CORE_ARB' && tier !== 'MEME_VETERAN') {
      return block('NON_VETERAN_FOR_CORE', '仅准入 MEME_VETERAN', { sleeveRole: role, sleeveLabel: '老狗偏斜核', ...trendEx })
    }
    const sSol = role ? role !== 'CORE_ARB' : Boolean(spec.singleSidedSol)
    const effHw = sSol ? Math.max(4, Math.min(16, Math.round(480 / Math.max(10, m.binStep)))) : (role === 'CORE_ARB' ? volHw : hw)
    const effShape = sSol ? (enableAskRecovery ? 'bid_ask' : 'spot') : shape
    const ev = calcNetEv({ cand, market: m, hw: effHw, volPct: volatilityPct, singleSol: sSol, askRec: enableAskRecovery, dynHarv })
    const tOk = role === 'CORE_ARB' ? regime !== 'DOWNTREND_DEFENSIVE' && netTrend > -0.04
      : (regime !== 'DOWNTREND_DEFENSIVE' || spec.allowDowntrend)
    const admitted = tOk && (spec.controlGroupFrozen || ev.positiveEv)
    const outReg = !tOk ? regime : !admitted ? 'NO_LP_NEGATIVE_EV' : regime
    const [loBin, hiBin] = sSol ? [m.activeId - effHw, m.activeId - 1] : [m.activeId - effHw, m.activeId + effHw]
    return {
      admitted, regime: outReg, shape: effShape, singleSidedSol: sSol, sleeveRole: role,
      sleeveLabel: role === 'CORE_ARB' ? '老狗偏斜核' : role === 'PULSE_SNIPER' ? '新狗波峰翼'
        : role === 'ALPHA_BOOST' ? '动态波动费翼' : null,
      ...baseF, lowerBinId: loBin, upperBinId: hiBin, ...trendEx, evMetrics: ev,
      layers: {
        l1Depth: `[${spec.shortLabel}] #${m.activeId} · 深度 ${depth.toFixed(1)} SOL`, l2Regime: `${outReg} · ${tier}`,
        l3Budget: sSol ? '100%纯SOL单边' : `分级配额 (${tier})`,
        l4Forecast: `波动 ${volatilityPct.toFixed(2)}% · Fee ${ev.feeDailyPct.toFixed(2)}%/d`,
        l5Utility: `${effShape.toUpperCase()} [${loBin}~${hiBin}]`, l6Ledger: '纯SOL本位 Q64 精确账本',
      },
      reason: admitted ? `[${spec.shortLabel}] ${effShape.toUpperCase()} [${loBin}~${hiBin}]` : `[${spec.shortLabel}] ${outReg}`,
    }
  }

  async function scanGlobalPools(force = false) {
    if (scanBusy || (!force && Date.now() - lastScanAt < 40000 && radarPools.length > 0)) return
    scanBusy = true
    try {
      let raw = []
      if (enableNetworkRpc) {
        const urls = [
          `${METEORA_API}/pools?page=1&page_size=80&sort_by=fee_24h:desc`,
          `${METEORA_API}/pools?page=1&page_size=80&query=${WSOL}&sort_by=volume_24h:desc`,
          `${METEORA_API}/pools?page=1&page_size=80&query=${WSOL}&sort_by=fee_30m:desc&filter_by=tvl%3E%3D5000`,
          `${METEORA_API}/pools?page=1&page_size=80&query=${WSOL}&sort_by=fee_tvl_ratio_30m:desc&filter_by=tvl%3E%3D5000`,
        ]
        const res = await Promise.allSettled(urls.map(async u => {
          const r = await fetcher(u, { signal: AbortSignal.timeout(8500), redirect: 'error' })
          if (!r.ok) throw new Error('HTTP')
          const p = await r.json()
          return p?.data || p?.pairs || []
        }))
        for (const r of res) if (r.status === 'fulfilled') raw.push(...r.value)
        if (raw.length) [rawPoolCache, fidelity.meteoraScanCycles] = [raw, fidelity.meteoraScanCycles + 1]
        else raw = rawPoolCache
      } else {
        raw = (await listLocalPools()).filter(lp => !lp.symbolY || lp.symbolY === 'SOL').map(lp => ({
          address: lp.pool, token_x: {
            address: lp.mintX || '11111111111111111111111111111111', symbol: lp.symbolX || lp.pool.slice(0, 4),
            decimals: 6, holders: lp.holders ?? 6000, market_cap: lp.marketCap ?? 6e6,
          },
          token_y: { address: WSOL, symbol: 'SOL', decimals: 9 }, tvl: lp.tvlUsd || 55000,
          volume: { '24h': lp.volume24hUsd || 180000 }, fees: { '24h': lp.fees24hUsd || 620 },
          bin_step: lp.binStep || 50, dynamic_fee_pct: (lp.dynamicFeeBps || 50) / 100, current_price: lp.activePrice || 0.001,
        }))
      }
      const solRef = raw.filter(it => it?.token_x?.address === WSOL && it?.token_y?.address === USDC && Number(it.current_price) > 0)
        .sort((a, b) => (Number(b.tvl) || 0) - (Number(a.tvl) || 0))[0]
      if (solRef) apiSolUsd = Number(solRef.current_price)
      const [seen, scored] = [new Set(), []]
      for (const item of raw) {
        if (!item?.address || seen.has(item.address)) continue
        seen.add(item.address)
        const bal = scorePoolCandidate(item, 'balanced')
        if (!bal) continue
        const allS = Object.fromEntries(STRATEGY_SPECS.map(s => [s.id, s.id === 'balanced' ? bal : scorePoolCandidate(item, s.id)]))
        const f30 = Number(item.fees?.['30m']) || 0
        const pDay = bal.tvl > 0 && f30 > 0 ? ((f30 * 48) / bal.tvl) * 100 : bal.feeTvl24hPct
        const sb = Object.fromEntries(STRATEGY_SPECS.map(s => [s.id, allS[s.id]?.stage === 'QUALIFIED' ? allS[s.id].score : 0]))
        const qr = Object.values(allS).find(x => x?.stage === 'QUALIFIED') || bal
        scored.push({
          ...qr, score: Math.max(qr.score || 0, ...Object.values(sb)),
          holders: item.token_x?.holders ?? null, marketCap: item.token_x?.market_cap ?? null,
          pulseDailyYieldPct: pDay, scoresByStrategy: sb, stage: qr.stage === 'QUALIFIED' ? 'QUALIFIED' : bal.stage,
        })
      }
      scored.sort((a, b) => b.score - a.score)
      const [prevMap, activeSet, picked] = [new Map(radarPools.map(p => [p.pool, p])), new Set(), new Map()]
      for (const s of STRATEGY_SPECS) for (const p of vaults.get(s.id).activeBots.keys()) activeSet.add(p)
      for (const p of scored) if (activeSet.has(p.pool) && picked.size < 45) picked.set(p.pool, p)
      for (const tier of ['MEME_VETERAN', 'MEME_FRESH']) {
        let n = 0
        for (const p of scored) {
          if (p.assetTier === tier && p.stage === 'QUALIFIED' && !picked.has(p.pool) && n < 12 && picked.size < 45) {
            picked.set(p.pool, p)
            n++
          }
        }
      }
      for (const p of scored) if (picked.size < 45 && !picked.has(p.pool)) picked.set(p.pool, p)
      radarPools = [...picked.values()].sort((a, b) => b.score - a.score).map(p => {
        primePoolHint?.(p.pool, p)
        const [old, act] = [prevMap.get(p.pool), STRATEGY_SPECS.filter(s => vaults.get(s.id).activeBots.has(p.pool)).map(s => s.id)]
        return {
          ...p, onChainSlot: old?.onChainSlot ?? null, exitDepthSol: old?.exitDepthSol ?? null,
          regime: old?.regime ?? null, layers: old?.layers ?? null,
          gateNote: old?.gateNote ?? p.rejectReason, activeStrategies: act, botActive: act.length > 0,
        }
      })
      lastScanAt = Date.now()
      radarStats = {
        lastScanAt, totalScanned: seen.size, solOrientedCount: scored.length,
        qualifiedCount: radarPools.filter(p => p.stage === 'QUALIFIED').length,
        rpcProbedCount: radarPools.filter(p => p.onChainSlot).length,
        activeBotCount: activeSet.size, distinctActivePools: activeSet.size,
      }
    } finally { scanBusy = false }
  }

  function markBot(v, b, m) {
    const prevSlot = b.lastSlot
    const st = settlePositionBins(b, m, { onEmptyCrossed: () => { fidelity.emptyBinCrossingsIgnored++ } })
    if (!st.skippedStale) {
      b.accruedFeeX += st.addedFeeX; b.accruedFeeY += st.addedFeeYQuote
      const dFee = st.addedFeeXQuote + st.addedFeeYQuote
      b.earnedFeesSol = (b.earnedFeesSol || 0) + dFee
      v.totalFeesEarnedSol += dFee
      b.passiveFillCount += st.fills.length
    }
    const [cX, cY, isAsk] = [st.currentX, st.currentY, Boolean(b.singleSidedSol && b.askRecoveryMode)]
    const inRng = b.singleSidedSol
      ? (isAsk ? m.activeId >= b.lowerBinId - 3 && m.activeId <= b.upperBinId
        : m.activeId >= b.lowerBinId && m.activeId <= b.upperBinId + 3)
      : (m.activeId >= b.lowerBinId && m.activeId <= b.upperBinId)
    if (inRng) [b.outOfRangeSince, b.economicHoldCount] = [null, 0]
    else if (!b.outOfRangeSince) b.outOfRangeSince = Date.now()
    Object.assign(b, {
      currentX: cX, currentY: cY, inRange: inRng, lastSlot: m.slot, currentPrice: m.activePrice,
      activeId: m.activeId, exitDepthSol: exitDepthSol(m), dynamicFeeBps: m.feeParams.totalFeeBps,
    })
    const [feeV, carV, liqV] = [b.accruedFeeX * m.activePrice + b.accruedFeeY,
      (b.carryoverX || 0) * m.activePrice + (b.carryoverY || 0), cX * m.activePrice + cY]
    b.unclaimedFeeMarkToMarketSol = feeV
    b.unclaimedFeeSol = Number.isFinite(b.earnedFeesSol) ? b.earnedFeesSol : 0
    let [exitC, baseC] = [CLOSE_GAS, CLOSE_GAS]
    const totX = cX + b.accruedFeeX + (b.carryoverX || 0)
    if (totX > 0 && m.activePrice > 0) {
      const [ideal, sq] = [totX * m.activePrice, quoteSpotSwap(m, { side: 'SELL', amountIn: totX, slippageBps: 200 })]
      if (sq.feasible && sq.amountOut > 0) {
        b.infeasibleExitTicks = 0
        const swC = Math.max(0, ideal - sq.amountOut)
        const varFeeQ = Math.max(0, ((Number(m.feeParams?.variableFeeBps) || 0) / 10000) * sq.amountInUsed * m.activePrice)
        exitC += swC + SWAP_GAS; baseC += Math.max(0, swC - varFeeQ) + SWAP_GAS
      } else {
        if (m.slot !== prevSlot) b.infeasibleExitTicks = (b.infeasibleExitTicks || 0) + 1
        const bh = Math.min(ideal * 0.25, ideal * ((Number(m.feeParams?.baseFeeBps) || m.binStep || 50) + 500) / 10000)
        const pen = b.infeasibleExitTicks >= 3 ? ideal : b.infeasibleExitTicks <= 1 ? bh
          : Math.min(ideal * 0.6, Math.max(ideal * 0.4, bh * 2))
        exitC += pen + SWAP_GAS; baseC = exitC
      }
    } else b.infeasibleExitTicks = 0
    b.estExitCostSol = exitC
    b.currentValueSol = Math.max(0, liqV + feeV + carV + (b.lockedRentSol || 0) - exitC)
    b.solRatioPct = (cY / Math.max(1e-9, liqV)) * 100
    b.pnlSol = b.currentValueSol - b.allocatedSol; b.pnlPct = (b.pnlSol / b.allocatedSol) * 100
    b.peakPnlPct = Math.max(b.peakPnlPct ?? b.pnlPct, b.pnlPct)
    const cb = Number.isFinite(b.costBasisSol) && b.costBasisSol > 0 ? b.costBasisSol : b.allocatedSol
    const slPnl = Math.max(0, liqV + feeV + carV + (b.lockedRentSol || 0) - baseC) - b.allocatedSol
    b.riskPnlPct = cb > 0 ? (((b.cumulativeRealizedSol || 0) + slPnl) / cb) * 100 : (slPnl / b.allocatedSol) * 100
    b.miniSpectrum = buildMiniSpectrum(m, b)
    b.sparkline = b.sparkline ?? []
    if (!b.sparkline.length || b.sparkline[b.sparkline.length - 1].slot !== m.slot) {
      pushCap(b.sparkline, { slot: m.slot, nav: +b.currentValueSol.toFixed(5) }, 36)
    }
  }

  const makeBotRec = (s, c, m, adm, lpQ, {
    idPrefix = 'bot', alloc, basis, cumReal = 0, reb = 0, upTrails = 0, openedAt = Date.now(),
    pk30 = 0, pkObs = 0, carX = 0, imp = 0, askRec = false, sSol = false,
  } = {}) => {
    const [liqV, rows] = [lpQ.deployedValueQuote, lpQ.bins.map(b => (b.toJSON ? b.toJSON() : { ...b }))]
    const val = liqV + carX * m.activePrice + RENT
    const bot = {
      id: `${idPrefix}-${s.id.slice(0, 3)}-${randomUUID().slice(0, 6)}`, botKey: `${s.id}:${c.pool}`,
      strategyId: s.id, strategyName: s.name, strategyLabel: s.shortLabel, strategyAccent: s.accent, pool: c.pool,
      symbolX: c.symbolX, symbolY: 'SOL', assetTier: c.assetTier || 'MEME_FRESH', binStep: m.binStep, openedAt,
      openedSlot: m.slot, lastSlot: m.slot, lastEvaluatedSlot: m.slot, lastRebalanceAt: Date.now(),
      outOfRangeSince: null, rebalanceCount: reb, consecutiveUpTrails: upTrails, passiveFillCount: 0,
      shape: lpQ.shape, regime: adm.regime, layers: adm.layers, lowerBinId: lpQ.lowerBinId,
      upperBinId: lpQ.upperBinId, binCount: lpQ.binCount, allocatedSol: alloc, costBasisSol: basis,
      cumulativeRealizedSol: cumReal, lockedRentSol: RENT, singleSidedSol: sSol,
      zeroSwapSkew: Boolean(adm.zeroSwapSkew ?? s.zeroSwapSkew),
      volumeDecayExit: Boolean(adm.volumeDecayExit ?? s.volumeDecayExit),
      dynamicFeeHarvest: Boolean(adm.dynamicFeeHarvest ?? s.dynamicFeeHarvest),
      maxTtlMs: Number(adm.maxTtlMs ?? s.maxTtlMs) || 0, entryFlow30mUsd: Number(c.fees30m) || 0,
      peakFlow30mUsd: Math.max(Number(c.fees30m) || 0, pk30),
      peakObsFlowSol: Math.max(Number(microSt.get(c.pool)?.latest?.obsFlowSol) || 0, pkObs),
      sleeveRole: adm.sleeveRole || null, sleeveLabel: adm.sleeveLabel || null, peakPnlPct: 0, entryImpactBps: imp,
      initialEntryPrice: m.activePrice, askRecoveryMode: askRec, currentX: lpQ.deployedX, currentY: lpQ.deployedY,
      currentValueSol: val, solRatioPct: liqV > 0 ? (lpQ.deployedY / liqV) * 100 : 100, carryoverX: carX,
      carryoverY: 0, accruedFeeX: 0, accruedFeeY: 0, earnedFeesSol: 0, unclaimedFeeSol: 0,
      unclaimedFeeMarkToMarketSol: 0, pnlSol: val - alloc, pnlPct: ((val - alloc) / alloc) * 100,
      inRange: sSol && !askRec ? (m.activeId >= lpQ.lowerBinId && m.activeId <= lpQ.upperBinId + 1) : true,
      activeId: m.activeId, currentPrice: m.activePrice, exitDepthSol: exitDepthSol(m),
      dynamicFeeBps: m.feeParams.totalFeeBps, poolScore: c.scoresByStrategy?.[s.id] || c.score, poolTvlUsd: c.tvl,
      poolVol24hUsd: c.vol24h, poolFeeTvl24hPct: c.feeTvl24hPct,
      bins: rows.map(b => ({ ...b, currentX: b.xHuman, currentY: b.yHuman })),
      miniSpectrum: [], sparkline: [{ slot: m.slot, nav: +val.toFixed(5) }],
    }
    bot.miniSpectrum = buildMiniSpectrum(m, bot)
    return bot
  }

  function closeBot(s, v, b, m, reason, isReb = false) {
    markBot(v, b, m)
    const pair = `${b.symbolX}/SOL`
    const cx = buildLpCloseXray({ market: m, positionId: b.id, lowerBinId: b.lowerBinId, upperBinId: b.upperBinId, bpsToRemove: 10000 })
    v.totalGasSimulatedSol += cx.estimatedNetworkFeeSol
    let [rec, str, slip] = [
      (b.lockedRentSol || 0) - cx.estimatedNetworkFeeSol + b.currentY + b.accruedFeeY + (b.carryoverY || 0), 0, 0,
    ]
    const totX = b.currentX + b.accruedFeeX + (b.carryoverX || 0)
    if (totX > 0) {
      const sq = quoteSpotSwap(m, { side: 'SELL', amountIn: totX, slippageBps: 200 })
      if (sq.feasible && sq.amountOut > sq.xray.estimatedNetworkFeeSol) {
        slip = Math.max(0, sq.amountInUsed * m.activePrice - sq.amountOut)
        v.totalSwapSlippageSol += slip; rec += sq.amountOut - sq.xray.estimatedNetworkFeeSol
        v.totalGasSimulatedSol += sq.xray.estimatedNetworkFeeSol; str = Math.max(0, sq.unfilledIn || 0)
        emitRx(v, s, m, b.pool, pair, 'AUTO_SELL_SWEEP', `[${s.shortLabel}] 平仓卖出 ${sq.amountOut.toFixed(4)} SOL`, sq.xray)
      } else str = totX
    }
    const [dCash, real] = [Math.max(-v.cashSol, rec), Math.max(-v.cashSol, rec) - b.allocatedSol]
    v.cashSol += dCash; v.realizedPnlSol += real; v.activeBots.delete(b.pool)
    emitRx(v, s, m, b.pool, pair, isReb ? 'AUTO_REBALANCE_EXIT' : 'AUTO_LP_EXIT', `[${s.shortLabel}] ${reason}`, cx)
    pushClosed(v, s, b, Math.max(0, dCash), real, reason, str, slip)
    pushThought(isReb ? 'EXEC' : 'RISK', `${s.shortLabel}·撤池`, pair, reason)
    return Math.max(0, dCash)
  }

  const exitAndCool = async (s, v, b, m, reason, cdMs, cdReason, exited) => {
    closeBot(s, v, b, m, reason)
    exited?.add(`${s.id}:${b.pool}`)
    if (cdMs > 0) addCooldown(v, s, b.pool, `${b.symbolX}/SOL`, cdMs, cdReason)
    await persistCp(true)
  }

  const closeFunds = (b, m) => {
    const cx = buildLpCloseXray({ market: m, positionId: b.id, lowerBinId: b.lowerBinId, upperBinId: b.upperBinId, bpsToRemove: 10000 })
    return {
      cx, avY: b.currentY + b.accruedFeeY + (b.carryoverY || 0) + (b.lockedRentSol || 0) - cx.estimatedNetworkFeeSol,
      avX: b.currentX + b.accruedFeeX + (b.carryoverX || 0),
    }
  }

  function commitRebalance(s, v, b, c, m, adm, lpQ, {
    dCash, newAlloc, carX, gas, slip = 0, imp = 0, closedReason, rxType, rxMsg, cx = null, sq = null, askRec = false,
  }) {
    const [pair, effRec] = [`${c.symbolX}/SOL`, dCash + newAlloc]
    const [real, basis] = [effRec - b.allocatedSol, Number.isFinite(b.costBasisSol) && b.costBasisSol > 0 ? b.costBasisSol : b.allocatedSol]
    v.cashSol += dCash; v.realizedPnlSol += real; v.totalRebalances++
    v.totalGasSimulatedSol += gas; v.totalSwapSlippageSol += slip; v.activeBots.delete(b.pool)
    if (cx) emitRx(v, s, m, b.pool, pair, 'AUTO_REBALANCE_EXIT', closedReason, cx)
    if (sq?.xray) emitRx(v, s, m, b.pool, pair, 'AUTO_NET_SWAP', '净额换汇', sq.xray)
    pushClosed(v, s, b, effRec, real, closedReason, 0, slip)
    const nb = makeBotRec(s, c, m, askRec ? { ...b, shape: 'spot' } : adm, lpQ, {
      alloc: newAlloc, basis, cumReal: (b.cumulativeRealizedSol || 0) + real, reb: (b.rebalanceCount || 0) + 1,
      pk30: b.peakFlow30mUsd, pkObs: b.peakObsFlowSol, carX, imp, askRec, sSol: askRec || Boolean(b.singleSidedSol),
    })
    if (!askRec) { nb.sleeveRole = b.sleeveRole || null; nb.sleeveLabel = b.sleeveLabel || null }
    v.activeBots.set(c.pool, nb)
    emitRx(v, s, m, c.pool, pair, rxType, rxMsg, lpQ.xray)
    return true
  }

  function rebalanceBot(s, v, b, c, m, adm, reason) {
    if (!isFresh(m)) return false
    markBot(v, b, m)
    const pair = `${c.symbolX}/SOL`
    const { cx, avY: baseY, avX: baseX } = closeFunds(b, m)
    const [cGas, resRent] = [cx.estimatedNetworkFeeSol, RENT + 0.00025]
    let [avY, avX, preGas, preSlip] = [baseY, baseX, 0, 0]
    if (avY < resRent + 0.00004 && avX > 0 && m.activePrice > 0) {
      const pq = quoteSpotSwap(m, {
        side: 'SELL', amountIn: Math.min(avX * 0.5, ((resRent - avY + 0.0006) / m.activePrice) * 1.05), slippageBps: 150,
      })
      if (pq.feasible && pq.amountOut > 0) {
        avX = Math.max(0, avX - pq.amountInUsed); preGas = pq.xray.estimatedNetworkFeeSol
        avY += pq.amountOut - preGas; preSlip = Math.max(0, pq.amountInUsed * m.activePrice - pq.amountOut)
      }
    }
    const failReb = msg => {
      closeBot(s, v, b, m, `${reason}（${msg}）`)
      addCooldown(v, s, b.pool, pair, exitCooldownMs, msg)
      return false
    }
    const lpQ = quoteLpDeposit(m, {
      lowerBinId: adm.lowerBinId, upperBinId: adm.upperBinId, shape: adm.shape,
      solAmount: Math.max(0, avY - resRent - 0.00004), tokenAmount: avX,
      autoBalance: true, slippageBps: 150, maxBinSharePct: 25,
    })
    const imp = lpQ.autoSwapQuote?.priceImpactBps ?? 0
    if (!lpQ.feasible || imp > s.maxEntryImpactBps * 1.35) return failReb('深度受限')
    const sq = lpQ.autoSwapQuote
    const [swGas, oGas] = [(sq?.xray?.estimatedNetworkFeeSol || 0) + preGas, lpQ.xray.estimatedNetworkFeeSol]
    const postY = avY + (sq?.receivedSol || 0) - (sq?.swappedSol || 0) - (sq?.xray?.estimatedNetworkFeeSol || 0)
    const postX = avX + (sq?.receivedToken || 0) - (sq?.swappedToken || 0)
    if (postX + 1e-9 < lpQ.deployedX) return failReb('代币超配')
    const [carX, dCash] = [Math.max(0, postX - lpQ.deployedX), postY - lpQ.deployedY - RENT - oGas]
    if (dCash < -1e-9) return failReb('自融资不足')
    const swSlip = preSlip + (sq ? (sq.side === 'BUY'
      ? Math.max(0, sq.swappedSol - sq.receivedToken * m.activePrice)
      : Math.max(0, sq.swappedToken * m.activePrice - sq.receivedSol)) : 0)
    const newAlloc = lpQ.deployedValueQuote + carX * m.activePrice + RENT
    if (enableEconomicRebalanceGate && !s.controlGroupFrozen) {
      const [rCost, f24] = [swSlip + cGas + swGas + oGas, c.feeTvl24hPct || 0]
      const ld = Math.max(0.0001, Math.max(f24 * 0.85, f24 * 0.5 + (c.pulseDailyYieldPct || f24) * 0.5) / 100)
      const hwF = Math.max(1, (lpQ.binCount || 12) / 2) * (Math.max(1, m.binStep || 10) / 10000)
      const dw = Math.max(0.25, Math.min(4, ((hwF / Math.max(0.0025, (Number(adm.volatilityPct) || 0) / 100)) ** 2) * (5 / 60)))
      const hor = (b.rebalanceCount || 0) >= 1
        ? Math.min(dw, Math.max(0.25, 0.5 * dw + 0.5 * Math.max(0.15, (Date.now() - b.openedAt) / 3600000))) : dw
      const mult = Math.min(4, Math.max(1.2, ((c.tvl || 0) >= 250000 ? 48 : 28) / Math.max(4, lpQ.binCount || 12)))
      if (ld * (hor / 24) * newAlloc * mult < rCost * 1.5) {
        b.economicHoldCount = (b.economicHoldCount || 0) + 1; b.lastRebalanceAt = Date.now()
        const effMs = b.binStep <= 10 ? Math.max(s.rebalanceOutMs, 180000) : Math.max(s.rebalanceOutMs, 120000)
        if (b.economicHoldCount >= 2 || (b.outOfRangeSince && Date.now() - b.outOfRangeSince >= effMs * 3)) {
          return failReb('经济门禁')
        }
        return false
      }
    }
    return commitRebalance(s, v, b, c, m, adm, lpQ, {
      dCash, newAlloc, carX, gas: cGas + swGas + oGas, slip: swSlip, imp,
      closedReason: `${reason}（净额移仓）`, rxType: 'AUTO_REBALANCE_OPEN', rxMsg: reason, cx, sq,
    })
  }

  function askRecRebalance(s, v, b, c, m, reason) {
    if (!isFresh(m)) return false
    markBot(v, b, m)
    const { cx, avY, avX } = closeFunds(b, m)
    if (avX <= 1e-9) return false
    const lad = Math.max(5, Math.min(14, Math.round(520 / Math.max(8, m.binStep))))
    const lpQ = quoteLpDeposit(m, {
      lowerBinId: m.activeId + 1, upperBinId: m.activeId + lad, shape: 'spot',
      solAmount: 0, tokenAmount: avX, autoBalance: false, slippageBps: 100, maxBinSharePct: 25,
    })
    const dustX = Math.max(0, avX - lpQ.deployedX)
    if (!lpQ.feasible || dustX > avX * 0.35) return false
    const [oGas, dCash] = [lpQ.xray.estimatedNetworkFeeSol, avY - RENT - lpQ.xray.estimatedNetworkFeeSol]
    if (v.cashSol + dCash < 0.02) return false
    return commitRebalance(s, v, b, c, m, b, lpQ, {
      dCash, newAlloc: lpQ.deployedValueQuote + dustX * m.activePrice + RENT, carX: dustX,
      gas: cx.estimatedNetworkFeeSol + oGas, closedReason: `${reason}（Ask反抽）`,
      rxType: 'AUTO_ASK_RECOVERY', rxMsg: 'Ask反抽卖墙', askRec: true,
    })
  }

  function openBot(s, v, c, m, adm, allocSol, prevReb = 0, {
    consecutiveUpTrails = 0, prevCostBasisSol = null, prevCumulativeRealizedSol = 0,
    prevOpenedAt = null, prevPeakFlow30mUsd = 0, prevPeakObsFlowSol = 0,
  } = {}) {
    if (!isFresh(m) || m.mintY !== WSOL || m.mintX === WSOL || unsafeT22(m)) return false
    const [sSol, dynH, bf] = [Boolean(s.singleSidedSol || adm.singleSidedSol),
      Boolean(s.dynamicFeeHarvest || adm.dynamicFeeHarvest), Number(m.feeParams?.baseFeeBps) || 0]
    if (dynH && bf > 120) return false
    const [pDep, impB] = [Math.max(0.5, m.totalPoolY + m.totalPoolX * m.activePrice),
      Math.max(1, Math.ceil(s.maxEntryImpactBps / Math.max(4, m.binStep)))]
    let nearS = 0
    for (let k = 0; k <= impB; k++) nearS += (m.binMap.get(m.activeId + k)?.xHuman || 0) * (m.binMap.get(m.activeId + k)?.price || 0)
    const totBud = Math.min(allocSol, Math.max(0.25, pDep * 0.05),
      !sSol && nearS > 0 ? Math.max(0.22, nearS * 1.45 + RENT) : allocSol)
    const netDep = totBud - RENT
    if (totBud > v.cashSol - 0.04 || netDep < 0.15) return false
    const lpQ = quoteLpDeposit(m, {
      lowerBinId: adm.lowerBinId, upperBinId: adm.upperBinId, shape: adm.shape,
      solAmount: netDep, tokenAmount: 0, autoBalance: !sSol, slippageBps: 100, maxBinSharePct: 25,
    })
    if (!lpQ.feasible || lpQ.deployedValueQuote < 0.15) return false
    const [depth, slBps, pFee] = [exitDepthSol(m), Math.abs(Number(s.stopLossPct) || 5) * 100,
      Number(m.feeParams?.totalFeeBps) || 0]
    if (sSol && m.activePrice > 0) {
      const ep = quoteSpotSwap(m, { side: 'SELL', amountIn: lpQ.deployedValueQuote / m.activePrice, slippageBps: 200 })
      const ok = ep.feasible && !ep.partialFill && !((ep.unfilledIn || 0) > 1e-6)
      const [pImp, pCost] = [ok ? ep.priceImpactBps : 9999,
        ok ? (dynH ? bf + ep.priceImpactBps : (Number(ep.totalExecutionCostBps) || pFee + ep.priceImpactBps)) : 9999]
      if (!s.controlGroupFrozen && ok && (pCost > slBps * 0.45 || (dynH && pFee + pImp > slBps * 0.9))) {
        logRej('POOL_FEE_EXCEEDS_STOP_BUDGET', `fee:${s.id}:${c.pool}`, { strategyId: s.id, pool: c.pool })
        return false
      }
      if (!ok || !checkImpact(s, c.pool, m.slot, pImp, depth).ok) return false
    }
    if (Math.max(0, ...lpQ.bins.filter(b => b.shareRaw && b.shareRaw !== '0').map(b => b.poolSharePct || 0)) > 25) return false
    const eImp = lpQ.autoSwapQuote?.priceImpactBps ?? 0
    if (!sSol) {
      if (!s.controlGroupFrozen && 1.5 * pFee + 0.5 * eImp > slBps * 0.5) {
        logRej('POOL_FEE_EXCEEDS_STOP_BUDGET', `fee:${s.id}:${c.pool}`, { strategyId: s.id, pool: c.pool })
        return false
      }
      if (!checkImpact(s, c.pool, m.slot, eImp, depth).ok) return false
    } else if (eImp > s.maxEntryImpactBps) return false
    const sq = lpQ.autoSwapQuote
    const gas = lpQ.xray.estimatedNetworkFeeSol + (sq?.xray?.estimatedNetworkFeeSol || 0)
    const slip = sq ? Math.max(0, sq.swappedSol - sq.receivedToken * m.activePrice) : 0
    if (!sSol && slip > 0) {
      const f24 = c.feeTvl24hPct || 0
      const ld = Math.max(0.0001, Math.max(f24 * 0.85, f24 * 0.5 + (c.pulseDailyYieldPct || f24) * 0.5) / 100)
      const mult = Math.min(4.5, Math.max(1.3, ((c.tvl || 0) >= 250000 ? 48 : 28) / Math.max(4, lpQ.binCount || 12)))
      if (ld * totBud * mult < slip * 2.3) return false
    }
    if ((sq?.receivedToken ?? 0) + 1e-9 < lpQ.deployedX) return false
    const [carX, spent] = [Math.max(0, (sq?.receivedToken ?? 0) - lpQ.deployedX),
      lpQ.deployedY + (sq?.swappedSol ?? 0) + RENT + gas]
    if (spent > v.cashSol) return false
    v.cashSol = Math.max(0, v.cashSol - spent); v.totalGasSimulatedSol += gas; v.totalSwapSlippageSol += slip
    const effB = Number.isFinite(prevCostBasisSol) && prevCostBasisSol > 0
      ? (spent < prevCostBasisSol * 0.85 ? Math.min(prevCostBasisSol, spent * 1.15) : prevCostBasisSol) : spent
    const bot = makeBotRec(s, c, m, adm, lpQ, {
      alloc: spent, basis: effB, cumReal: Number(prevCumulativeRealizedSol) || 0, reb: prevReb, upTrails: consecutiveUpTrails,
      openedAt: Number.isFinite(prevOpenedAt) && prevOpenedAt > 0 ? prevOpenedAt : Date.now(),
      pk30: prevPeakFlow30mUsd, pkObs: prevPeakObsFlowSol, carX, imp: eImp, sSol,
    })
    v.activeBots.set(c.pool, bot)
    if (!focusKey) focusKey = bot.botKey
    emitRx(v, s, m, c.pool, `${c.symbolX}/SOL`, prevReb > 0 ? 'AUTO_REBALANCE_OPEN' : 'AUTO_LP_OPEN', 'LP开仓', lpQ.xray)
    return true
  }

  function reopenSingleSided(s, v, b, c, m, adm, closeMsg, cdReason, exited, openOpts = {}) {
    const basis = Number.isFinite(b.costBasisSol) && b.costBasisSol > 0 ? b.costBasisSol : b.allocatedSol
    const rec = closeBot(s, v, b, m, closeMsg, true)
    const rSol = Math.min(rec, Math.max(0, v.cashSol - 0.0405))
    if (adm.admitted && !c._fallback && rSol >= 0.35 && openBot(s, v, c, m, adm, rSol,
      (b.rebalanceCount || 0) + 1, {
        prevCostBasisSol: basis, prevCumulativeRealizedSol: (b.cumulativeRealizedSol || 0) + (rec - b.allocatedSol),
        ...openOpts,
      })) v.totalRebalances++
    else { exited.add(`${s.id}:${b.pool}`); addCooldown(v, s, b.pool, `${b.symbolX}/SOL`, exitCooldownMs, cdReason) }
  }

  function canOpenPool(s, v, c, ck, exited, now) {
    if (v.activeBots.has(c.pool) || exited.has(`${s.id}:${c.pool}`)) return false
    const cd = v.cooldownPools.get(c.pool)
    if (cd) { if (now < cd.untilMs) return false; v.cooldownPools.delete(c.pool) }
    if ((c.scoresByStrategy?.[s.id] ?? 0) < 46 || c.tvl < s.minTvlUsd) return false
    if ([...v.activeBots.values()].some(b => canonicalAssetKey(b) === ck)) return false
    const globalC = STRATEGY_SPECS.filter(x => x.id !== s.id && !x.controlGroupFrozen &&
      [...vaults.get(x.id).activeBots.values()].some(b => canonicalAssetKey(b) === ck)).length
    return s.controlGroupFrozen || globalC < 2
  }

  const allBots = () => STRATEGY_SPECS.flatMap(s => [...vaults.get(s.id).activeBots.values()])
  const findBot = fk => (!fk ? null : fk.includes(':')
    ? (vaults.get(fk.split(':')[0])?.activeBots.get(fk.split(':')[1]) ?? null)
    : (STRATEGY_SPECS.map(s => vaults.get(s.id).activeBots.get(fk)).find(Boolean) ?? null))

  async function autonomousTick() {
    if (stepBusy) return activeTickP
    stepBusy = true; allocRot++; candleMemo.clear()
    return (activeTickP = (async () => {
      try {
        const [now, activeSet, exited, tickMkts] = [Date.now(), new Set(), new Set(), new Map()]
        for (const v of vaults.values()) {
          for (const [p, cd] of v.cooldownPools) if (!cd || now >= cd.untilMs) v.cooldownPools.delete(p)
        }
        await scanGlobalPools(false)
        for (const s of STRATEGY_SPECS) for (const p of vaults.get(s.id).activeBots.keys()) activeSet.add(p)
        const [allQ, uSet] = [radarPools.filter(p => p.stage === 'QUALIFIED'), new Map()]
        const byS = STRATEGY_SPECS.map(s => allQ.filter(p => (p.scoresByStrategy?.[s.id] ?? 0) >= 46).sort((a, b) =>
          (s.id === 'sol_sniper' ? ((b.varFeePct || 0) >= 0.25 ? 1 : 0) - ((a.varFeePct || 0) >= 0.25 ? 1 : 0) : 0) ||
          (b.scoresByStrategy?.[s.id] ?? 0) - (a.scoresByStrategy?.[s.id] ?? 0)))
        for (let r = 0; r < 15 && uSet.size < 24; r++) for (const l of byS) if (r < l.length && uSet.size < 24) uSet.set(l[r].pool, l[r])
        for (const p of allQ) if (uSet.size < 24 && !uSet.has(p.pool)) uSet.set(p.pool, p)
        const [qRadar, probeAllow] = [[...uSet.values()], new Set()]
        for (const c of qRadar) if (probeAllow.size < 3 && c.onChainSlot == null && !activeSet.has(c.pool)) probeAllow.add(c.pool)
        if (qRadar.length && probeAllow.size < 3) {
          for (let st = 0; st < qRadar.length && probeAllow.size < 3; st++) {
            const p = qRadar[(probeCursor + st) % qRadar.length].pool
            if (!activeSet.has(p)) probeAllow.add(p)
          }
          probeCursor = (probeCursor + 3) % qRadar.length
        }
        const fetchMkts = async (specs, maxAge) => {
          if (!specs.length) return
          const entries = typeof loadPoolMarketsBatch === 'function'
            ? (fidelity.rpcBatchCoalescedCalls++, await loadPoolMarketsBatch(specs, { maxAgeMs: maxAge, allowNetworkFetch: true }))
            : await Promise.all(specs.map(async sp => {
              const p = typeof sp === 'string' ? sp : sp.pool
              return [p, await loadPoolMarket(p, { maxAgeMs: maxAge, allowNetworkFetch: true })]
            }))
          for (const [p, m] of entries) if (m) { tickMkts.set(p, m); fidelity.mainnetRpcEvaluations++ }
        }
        const batchSpecs = [...[...activeSet].map(pool => ({ pool, maxAgeMs: 14000 })),
          ...[...probeAllow].filter(p => !activeSet.has(p)).map(pool => ({ pool, maxAgeMs: 25000 }))]
        await fetchMkts(typeof loadPoolMarketsBatch === 'function' ? batchSpecs
          : [...activeSet].map(pool => ({ pool, maxAgeMs: 14000 })), 14000)

        for (const s of STRATEGY_SPECS) {
          const v = vaults.get(s.id)
          for (const [pool, b] of [...v.activeBots]) {
            const m = tickMkts.get(pool)
            if (!m) continue
            markBot(v, b, m)
            const c = radarPools.find(p => p.pool === pool) || {
              pool, symbolX: b.symbolX, symbolY: 'SOL', assetTier: b.assetTier, tvl: b.poolTvlUsd ?? 0,
              vol24h: b.poolVol24hUsd ?? 0, feeTvl24hPct: b.poolFeeTvl24hPct ?? 0, turnover24h: 0,
              score: b.poolScore, scoresByStrategy: { [s.id]: b.poolScore }, _fallback: true,
            }
            const [adm, riskP] = [await evalAdmission(s, c, m, b.sleeveRole), Number.isFinite(b.riskPnlPct) ? b.riskPnlPct : b.pnlPct]
            b.regime = adm.regime; b.layers = adm.layers
            if (riskP <= s.stopLossPct || adm.regime === 'STRESS_DUMP') {
              await exitAndCool(s, v, b, m, adm.regime === 'STRESS_DUMP' ? 'M02暴跌撤池' : '触发硬止损',
                stopLossCooldownMs, '止损', exited)
              continue
            }
            const [outMs, heldMs, pureSol] = [b.outOfRangeSince ? Date.now() - b.outOfRangeSince : 0,
              Date.now() - b.openedAt, b.currentX <= 1e-6]
            const [heldMin, obsF, l30] = [heldMs / 60000, Number(microSt.get(pool)?.latest?.obsFlowSol) || 0, Number(c.fees30m) || 0]
            if (l30 > (b.peakFlow30mUsd || 0)) b.peakFlow30mUsd = l30
            if (obsF > (b.peakObsFlowSol || 0)) b.peakObsFlowSol = obsF
            if (b.volumeDecayExit) {
              const ttl = b.maxTtlMs > 0 && heldMs >= b.maxTtlMs
              const vDec = heldMin >= 8 && ((c._fallback && obsF <= 0) ||
                (b.peakFlow30mUsd > 0 && l30 < b.peakFlow30mUsd * 0.3) ||
                (b.peakObsFlowSol >= 0.5 && obsF < b.peakObsFlowSol * 0.25))
              const bnc = pureSol && (b.passiveFillCount || 0) >= 1 && (b.pnlPct >= 1.5 || (heldMin >= 15 && b.pnlPct >= 0.4))
              if (ttl || vDec || bnc) {
                const code = ttl ? 'MEME_TTL_EXIT' : vDec ? 'VOLUME_DECAY_EXIT' : 'BOUNCE_PROFIT_LOCK'
                await exitAndCool(s, v, b, m, `[${code}]`, exitCooldownMs, code, exited)
                continue
              }
            }
            const baseFloor = Math.max(15, (Number(m.feeParams?.baseFeeBps) || 0) * 0.3)
            if (b.dynamicFeeHarvest && heldMin >= 5 && (Number(m.feeParams?.variableFeeBps) || 0) <= baseFloor &&
              (pureSol || b.pnlPct >= 0.2 || heldMin >= 12)) {
              await exitAndCool(s, v, b, m, '[DYNAMIC_FEE_WINDOW_CLOSED]', exitCooldownMs, 'DYNAMIC_FEE_WINDOW_CLOSED', exited)
              continue
            }
            if (s.isPortfolioCombo) {
              const hFee = heldMin > 10 ? ((b.unclaimedFeeSol / b.allocatedSol) / (heldMin / 60)) * 100 : 0.1
              const lock = b.peakPnlPct >= 0.55 && b.pnlPct >= Math.max(0.15, b.peakPnlPct * 0.25) &&
                ((!b.inRange && b.pnlPct <= b.peakPnlPct * 0.58) || (b.singleSidedSol && pureSol && b.pnlPct >= 0.32))
              const trim = heldMin >= 45 && hFee < 0.025 &&
                ((b.singleSidedSol && pureSol) || b.estExitCostSol <= b.allocatedSol * 0.015)
              if (lock || trim) {
                await exitAndCool(s, v, b, m, '组合止盈或换马', exitCooldownMs, '组合退出', exited)
                continue
              }
            }
            const effMs = b.binStep <= 10 ? Math.max(s.rebalanceOutMs, 180000) : Math.max(s.rebalanceOutMs, 120000)
            if (b.zeroSwapSkew) {
              const bear = ['DOWNTREND_DEFENSIVE', 'STRESS_DUMP', 'SLOW_BLEED_DEFENSE',
                'TOXIC_BID_DEFENSE', 'ENGINE_NO_LP_VETO'].includes(adm.regime) || c._fallback
              const bidAdm = () => {
                const lad = Math.max(5, Math.min(16, Math.round(480 / Math.max(8, m.binStep))))
                return { ...adm, singleSidedSol: true, zeroSwapSkew: true, shape: 'spot', lowerBinId: m.activeId - lad, upperBinId: m.activeId - 1 }
              }
              if (b.askRecoveryMode) {
                if (pureSol && m.activeId - b.upperBinId >= 1) reopenSingleSided(s, v, b, c, m, bidAdm(), 'Ask反抽兑回SOL转Bid', 'Ask兑回冷却', exited)
                else if (bear) await exitAndCool(s, v, b, m, 'Ask风控撤池', exitCooldownMs, 'Ask风控', exited)
                else if (m.activeId < b.lowerBinId - 6 && outMs >= effMs && Date.now() - b.lastRebalanceAt > effMs &&
                  !askRecRebalance(s, v, b, c, m, 'Ask重挂')) {
                  await exitAndCool(s, v, b, m, 'Ask重挂受阻', exitCooldownMs, 'Ask受阻', exited)
                }
                await persistCp(true)
                continue
              }
              if (!b.inRange && outMs >= effMs && Date.now() - b.lastRebalanceAt > effMs) {
                if (pureSol) reopenSingleSided(s, v, b, c, m, bidAdm(), '上行转Bid', '上行转Bid冷却', exited)
                else if (bear || adm.regime === 'NO_LP_NEGATIVE_EV' || !askRecRebalance(s, v, b, c, m, '向下偏斜转Ask')) {
                  await exitAndCool(s, v, b, m, '零偏斜下跌撤池', exitCooldownMs, '下跌撤池', exited)
                }
                await persistCp(true)
              }
              continue
            }
            if (b.singleSidedSol) {
              const hFee = heldMin > 10 ? ((b.unclaimedFeeSol / b.allocatedSol) / (heldMin / 60)) * 100 : 0.1
              const lSc = c._fallback ? 0 : (c.scoresByStrategy?.[s.id] ?? 0)
              const hasAlt = allQ.some(q => q.pool !== pool && !v.activeBots.has(q.pool) && (q.scoresByStrategy?.[s.id] ?? 0) >= 60)
              if (!s.isPortfolioCombo && !s.controlGroupFrozen && pureSol && !b.askRecoveryMode &&
                ((heldMin >= 45 && hFee < 0.025) || (heldMin >= 20 && lSc < 46 && hasAlt))) {
                await exitAndCool(s, v, b, m, '纯SOL僵尸仓轮动', Math.max(3600000, exitCooldownMs), '僵尸仓冷却', exited)
                continue
              }
              const bHarv = pureSol && ((b.askRecoveryMode && m.activeId - b.upperBinId >= 1) ||
                (b.passiveFillCount >= 2 && m.activeId - b.upperBinId >= 1 && b.pnlSol > 0.005))
              const prevUp = b.consecutiveUpTrails || 0
              const upTr = !b.askRecoveryMode && pureSol && m.activeId - b.upperBinId >= 6 + Math.min(6, prevUp * 2) &&
                outMs >= (prevUp >= 3 ? 300000 : Math.max(s.rebalanceOutMs, 120000))
              if (bHarv || upTr) {
                if (enableEconomicRebalanceGate && !s.controlGroupFrozen && upTr && !bHarv &&
                  (b.passiveFillCount || 0) === 0 && prevUp >= 2 && (c.pulseDailyYieldPct || c.feeTvl24hPct || 0) < 0.8) {
                  await exitAndCool(s, v, b, m, '停止追高换池', Math.max(1800000, exitCooldownMs), '停止追高', exited)
                  continue
                }
                reopenSingleSided(s, v, b, c, m, adm, '单边上移跟单', '单边撤池', exited, {
                  consecutiveUpTrails: bHarv ? 0 : prevUp + 1, prevOpenedAt: b.openedAt,
                  prevPeakFlow30mUsd: b.peakFlow30mUsd || 0, prevPeakObsFlowSol: b.peakObsFlowSol || 0,
                })
                await persistCp(true)
              } else if (!b.askRecoveryMode && b.currentX > 1e-6 && m.activeId < b.lowerBinId && outMs >= 180000) {
                if (enableAskRecovery) askRecRebalance(s, v, b, c, m, '跌穿买墙转Ask')
                else await exitAndCool(s, v, b, m, '跌穿买墙直接撤池（已停用Ask反抽）', exitCooldownMs, '跌穿撤池', exited)
                await persistCp(true)
              }
            } else if (!b.inRange && outMs >= effMs && Date.now() - b.lastRebalanceAt > effMs) {
              if (adm.admitted && !c._fallback) {
                if (!rebalanceBot(s, v, b, c, m, adm, '脱离区间移仓') && !v.activeBots.has(pool)) exited.add(`${s.id}:${pool}`)
              } else { await exitAndCool(s, v, b, m, '脱离区间转弱撤池', exitCooldownMs, '转弱撤池', exited); continue }
              await persistCp(true)
            }
          }
        }
        const probed = radarPools.filter(p => p.regime != null)
        const healthyR = probed.filter(p => p.breadthHealthy !== false &&
          !['DOWNTREND_DEFENSIVE', 'STRESS_DUMP', 'TOXIC_BID_DEFENSE'].includes(p.regime))
        const bState = (probed.length >= 4 ? healthyR.length / probed.length : 0.65) >= 0.38 ? 'RISK_ON' : 'DEFENSIVE_SHIELD'
        const [cSpec, cVault] = [SMAP.get('alpha_portfolio'), vaults.get('alpha_portfolio')]
        if (cVault) {
          cVault.lastBreadthState = bState
          if (bState === 'DEFENSIVE_SHIELD') {
            for (const [p, b] of [...cVault.activeBots]) {
              if (b.sleeveRole !== 'CORE_ARB' && tickMkts.get(p)) {
                await exitAndCool(cSpec, cVault, b, tickMkts.get(p), '[DEFENSIVE_SHIELD] 收敛', exitCooldownMs, 'DEFENSIVE_SHIELD', exited)
              }
            }
            const cores = [...cVault.activeBots.values()].filter(b => b.sleeveRole === 'CORE_ARB')
              .sort((a, b) => a.currentValueSol - b.currentValueSol)
            while (cores.length > 2) {
              const db = cores.shift()
              const m = tickMkts.get(db.pool)
              if (!m) break
              closeBot(cSpec, cVault, db, m, '[DEFENSIVE_SHIELD] 限槽')
              exited.add(`alpha_portfolio:${db.pool}`)
            }
          }
        }
        if (typeof loadPoolMarketsBatch !== 'function') {
          await fetchMkts([...probeAllow].filter(p => !tickMkts.has(p)).map(pool => ({ pool, maxAgeMs: 25000 })), 25000)
        }
        const maxBotsFor = s => (s.isPortfolioCombo && bState === 'DEFENSIVE_SHIELD' ? 2 : s.maxConcurrentBots)
        const openSpecs = STRATEGY_SPECS.filter(s => vaults.get(s.id).activeBots.size < maxBotsFor(s))
        if (enableNetworkRpc && openSpecs.length) {
          const urg = []
          for (const c of qRadar) {
            if (urg.length >= 3) break
            const m = tickMkts.get(c.pool) ?? await loadPoolMarket(c.pool, { maxAgeMs: 120000, allowNetworkFetch: false })
            if (m) tickMkts.set(c.pool, m)
            if (m && isFresh(m)) continue
            const ck = canonicalAssetKey(c)
            if (openSpecs.some(s => canOpenPool(s, vaults.get(s.id), c, ck, exited, now))) urg.push(c.pool)
          }
          await fetchMkts(urg.map(pool => ({ pool, maxAgeMs: 14000 })), 14000)
        }
        for (const c of qRadar) {
          const m = tickMkts.get(c.pool) ?? await loadPoolMarket(c.pool, { maxAgeMs: 120000, allowNetworkFetch: false })
          if (!m) { c.gateNote = '⛓️ 正在轮询直采主网…'; continue }
          tickMkts.set(c.pool, m); c.onChainSlot = m.slot; c.exitDepthSol = exitDepthSol(m)
          const bestId = STRATEGY_SPECS.slice()
            .sort((a, b) => (c.scoresByStrategy?.[b.id] ?? 0) - (c.scoresByStrategy?.[a.id] ?? 0))[0]?.id || 'balanced'
          const refS = SMAP.get((c.scoresByStrategy?.[bestId] ?? 0) > 0 ? bestId : 'balanced')
          const refAdm = await evalAdmission(refS, c, m)
          const [rm, rf] = [microSt.get(c.pool)?.latest, microSt.get(c.pool)?.latest?.engineAnalysis?.flags ?? []]
          const healthy = refAdm.regime !== 'DOWNTREND_DEFENSIVE' && refAdm.regime !== 'STRESS_DUMP' &&
            !rm?.toxicBid && !rf.includes('TOXIC_BID') && !rf.includes('SLOW_BLEED_STRESS')
          Object.assign(c, {
            regime: healthy ? refAdm.regime : (rm?.toxicBid || rf.includes('TOXIC_BID') ? 'TOXIC_BID_DEFENSE' : refAdm.regime),
            breadthHealthy: healthy, layers: refAdm.layers, gateNote: refAdm.reason,
          })
          if (!isFresh(m)) continue
          const [rot, ck, curNow] = [allocRot % STRATEGY_SPECS.length, canonicalAssetKey(c), Date.now()]
          for (const s of [...STRATEGY_SPECS.slice(rot), ...STRATEGY_SPECS.slice(0, rot)]) {
            const v = vaults.get(s.id)
            if (v.activeBots.size >= maxBotsFor(s) || !canOpenPool(s, v, c, ck, exited, curNow)) continue
            if (s.isPortfolioCombo) {
              const openL = [...v.activeBots.values()]
              const [cCnt, sCnt, bCnt] = ['CORE_ARB', 'PULSE_SNIPER', 'ALPHA_BOOST']
                .map(r => openL.filter(b => b.sleeveRole === r).length)
              const roles = bState === 'DEFENSIVE_SHIELD'
                ? (c.assetTier === 'MEME_VETERAN' && c.binStep >= 15 && c.binStep <= 80 ? ['CORE_ARB'] : [])
                : c.assetTier === 'MEME_VETERAN'
                  ? (cCnt < 2 ? ['CORE_ARB'] : [...(bCnt < 1 ? ['ALPHA_BOOST'] : []),
                    ...(bCnt === 0 && cCnt + sCnt < s.maxConcurrentBots ? ['CORE_ARB'] : [])])
                  : (sCnt < 2 ? ['PULSE_SNIPER'] : [...(bCnt < 1 ? ['ALPHA_BOOST'] : []),
                    ...(bCnt === 0 && cCnt + sCnt < s.maxConcurrentBots ? ['PULSE_SNIPER'] : [])])
              for (const role of roles) {
                const ca = await evalAdmission(s, c, m, role)
                if (!ca.admitted) continue
                const res = bState === 'DEFENSIVE_SHIELD'
                  ? Math.max(s.initialVaultSol * 0.5, vaultSummary(v).totalNavSol * 0.5) : s.initialVaultSol * 0.07
                const capRole = role === 'CORE_ARB' ? (c.assetTier === 'MEME_VETERAN' ? 4.95 : 4.4)
                  : role === 'PULSE_SNIPER' ? 3.2 : 2.6
                const bud = Math.min(Math.max(0, v.cashSol - res - 0.001), capRole)
                if (bud >= 0.5 && openBot(s, v, c, m, ca, bud, 0)) { await persistCp(true); break }
              }
              continue
            }
            const adm = refS.id === s.id ? refAdm : await evalAdmission(s, c, m)
            const bud = adm.admitted ? computeTieredSlotBudget(s, Math.max(0, v.cashSol - s.initialVaultSol * 0.06),
              s.maxConcurrentBots - v.activeBots.size, c.assetTier) : 0
            if (bud >= 0.35 && openBot(s, v, c, m, adm, bud, 0)) await persistCp(true)
          }
          c.activeStrategies = STRATEGY_SPECS.filter(s => vaults.get(s.id).activeBots.has(c.pool)).map(s => s.id)
          c.botActive = c.activeStrategies.length > 0
        }
        const aBots = allBots()
        radarStats = {
          ...radarStats, activeBotCount: aBots.length, distinctActivePools: new Set(aBots.map(b => b.pool)).size,
          rpcProbedCount: radarPools.filter(p => p.onChainSlot).length,
        }
        if (!focusKey || !findBot(focusKey)) focusKey = aBots[0]?.botKey ?? radarPools.find(p => p.onChainSlot)?.pool ?? focusKey
        const sums = STRATEGY_SPECS.map(s => {
          const [v, sum] = [vaults.get(s.id), vaultSummary(vaults.get(s.id))]
          const sp = v.sparkline[v.sparkline.length - 1]
          if (!sp || Date.now() - sp.t >= 4000) pushCap(v.sparkline, { t: Date.now(), nav: +sum.totalNavSol.toFixed(5) }, 180)
          return sum
        })
        const agg = aggSummary(sums)
        if (!curve.length || Date.now() - curve[curve.length - 1].time >= 4000) {
          pushCap(curve, {
            time: Date.now(), ...Object.fromEntries(sums.map(s => [s.id, +s.totalNavSol.toFixed(5)])),
            baselinePerStrategySol: 20, totalNavSol: +agg.totalNavSol.toFixed(5),
            baselineSol: agg.initialVaultSol, activeBots: agg.activeBotCount,
          }, 360)
        }
        await persistCp(false)
      } finally { stepBusy = false; activeTickP = null; candleMemo.clear() }
    })())
  }

  async function startLoop() {
    if (!loopTimer) {
      if (!(await restoreCp())) pushThought('BRAIN', '点火', 'SYSTEM', '五策略全自动托管已启动')
      void autonomousTick()
      loopTimer = setInterval(() => { void autonomousTick() }, 4000)
    }
  }
  const stopLoop = () => { if (loopTimer) { clearInterval(loopTimer); loopTimer = null } }
  const flushShutdown = async () => {
    stopLoop()
    if (activeTickP) try { await activeTickP } catch {}
    await persistCp(true)
  }

  async function getDashboardPayload(focusOverride = null, { allowNetworkFetch = false } = {}) {
    const [strategies, activeBots] = [STRATEGY_SPECS.map(s => vaultSummary(vaults.get(s.id))), allBots()]
    const closedBotHistory = STRATEGY_SPECS.flatMap(s => vaults.get(s.id).closedBotHistory)
      .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)).slice(0, 60)
    const fRef = focusOverride || focusKey || activeBots[0]?.botKey || radarPools[0]?.pool || null
    const fBot = findBot(fRef)
    const fPool = fBot?.pool || (fRef?.includes(':') ? fRef.split(':')[1] : fRef) || null
    const fm = fPool ? await loadPoolMarket(fPool, { maxAgeMs: 25000, allowNetworkFetch }) : null
    const fc = fPool ? radarPools.find(p => p.pool === fPool) ?? null : null
    return {
      startedAtIso: new Date(startedAt).toISOString(), strategyVersion: STRATEGY_VERSION,
      accountingStandard: ACCOUNTING_STANDARD, uptimeHours: +((Date.now() - startedAt) / 3600000).toFixed(3),
      running: true, fidelityMetrics: fidelity, summary: aggSummary(strategies), strategies, radarStats, radarPools,
      activeBots, closedBotHistory, decisionFeed: feed.slice(0, 80), interceptedReceipts: rxList.slice(0, 50),
      portfolioCurve: curve,
      focus: {
        focusKey: fBot?.botKey || fPool, pool: fPool, candidate: fc, bot: fBot,
        poolReceipts: fPool ? rxList.filter(r => r.pool === fPool && (!fBot || r.strategyId === fBot.strategyId)).slice(0, 20) : [],
        market: fm ? {
          pool: fm.pool, slot: fm.slot, ageSeconds: Math.max(0, Math.round((Date.now() - fm.receivedAt) / 1000)),
          captureSource: fm.captureSource, symbolX: fc?.symbolX || fBot?.symbolX || fm.mintX.slice(0, 4),
          symbolY: 'SOL', binStep: fm.binStep, activeId: fm.activeId, activePrice: fm.activePrice,
          totalFeeBps: fm.feeParams.totalFeeBps, baseFeeBps: fm.feeParams.baseFeeBps,
          protocolShareBps: fm.feeParams.protocolShare, totalPoolX: fm.totalPoolX, totalPoolY: fm.totalPoolY,
          exitDepthQuote: fm.exitDepthQuote, nearbyBins: fm.nearbyBins,
        } : null,
      },
    }
  }

  return {
    startLoop, stopLoop, flushShutdown, scanGlobalPools, autonomousTick,
    configure: ({ forceRescan = false } = {}) => { if (forceRescan) lastScanAt = 0 },
    getDashboardPayload, setFocusPool: p => { focusKey = p },
  }
}
