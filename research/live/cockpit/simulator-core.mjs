// Core Meteora DLMM quoting, Q64 settlement, Token-2022 checks, N-API bridge & paper session
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import anchor from '@coral-xyz/anchor'
import { PublicKey } from '@solana/web3.js'
import { IntegerKernel as K } from '../../integer.mjs'
import { Engine } from '../../engine.mjs'
import sdk from '../sdk-runtime.mjs'
import { buildSpotSwapXray, buildLpOpenXray, buildLpCloseXray } from './tx-xray.mjs'

export const Q64 = K.Q
const [K_Q, FEE_SCALE, MAX_FEE_RATE, U64_MAX] = [K.Q, 1000000000n, 100000000n, (1n << 64n) - 1n]
const [U128_MOD, U128_HALF, Q_FLOAT, MIN_EXT_SUPPLY] = [1n << 128n, 1n << 127n, Number(K_Q), K_Q]
const POW10_BI = Array.from({ length: 19 }, (_, i) => 10n ** BigInt(i))
const POW10_NUM = Array.from({ length: 19 }, (_, i) => 10 ** i)
const SHAPE_CODE = { spot: 0, curve: 1, bid_ask: 2, hybrid: 3 }
const KNOWN_QUOTE = {
  So11111111111111111111111111111111111111112: 'SOL',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
}
const [SW_P, SW_SUM, LP_P, LP_BINS, LP_SUM, POS_P, POS_SUM] = [
  new Float64Array(23), new Float64Array(24), new Float64Array(28),
  new Float64Array(70 * 26), new Float64Array(24), new Float64Array(8), new Float64Array(8),
]
let [SW_OUT, POS_IN, POS_OUT] = [new Float64Array(512 * 6), new Float64Array(70 * 24), new Float64Array(70 * 24)]
const [SB, SO, SS] = [Symbol('b'), Symbol('o'), Symbol('s')]
const [nativeBinsCache, sortedBinCache, maxFeeCache, qCache, lbPairFeeCache] = [
  new WeakMap(), new WeakMap(), new Map(), new Map(), new Map(),
]

export const nativeCore = (() => {
  if (process.env.DLMM_DISABLE_NATIVE === '1') return null
  try {
    const p = fileURLToPath(new URL('../../native/dlmm_core.node', import.meta.url))
    if (!existsSync(p)) return null
    const mod = { exports: {} }
    process.dlopen(mod, p)
    return mod.exports?.abiVersion?.() === 1 ? mod.exports : null
  } catch { return null }
})()

export const writeU64Pair = (a, o, v) => {
  const b = BigInt(v || 0)
  a[o] = Number(b & 0xffffffffn)
  a[o + 1] = Number((b >> 32n) & 0xffffffffn)
}
export const writeU128Triple = (a, o, v) => {
  const b = BigInt(v || 0)
  a[o] = Number(b & 0xffffffffffffn)
  a[o + 1] = Number((b >> 48n) & 0xffffffffffffn)
  a[o + 2] = Number((b >> 96n) & 0xffffffffn)
}
const u64Str = (a, o) => (a[o + 1] < 2097152
  ? String(a[o + 1] * 4294967296 + a[o]) : ((BigInt(a[o + 1]) << 32n) | BigInt(a[o])).toString())
const u128Str = (a, o) => (a[o + 2] === 0 && a[o + 1] < 32
  ? String(a[o + 1] * 281474976710656 + a[o])
  : ((BigInt(a[o + 2]) << 96n) | (BigInt(a[o + 1]) << 48n) | BigInt(a[o])).toString())
const u128Big = (a, o) => (BigInt(a[o + 2]) << 96n) | (BigInt(a[o + 1]) << 48n) | BigInt(a[o])
const chkDec = d => { if (!Number.isInteger(d) || d < 0 || d > 18) throw new RangeError('INVALID_DECIMALS'); return d }
const writeMaxFee = (p, o, raw) => {
  if (!raw || raw === '0') {
    p[o] = 0
    p[o + 1] = 0
    return
  }
  let hit = maxFeeCache.get(raw)
  if (!hit) {
    const b = BigInt(raw)
    hit = [Number(b & 0xffffffffn), Number((b >> 32n) & 0xffffffffn)]
    if (maxFeeCache.size >= 256) maxFeeCache.clear()
    maxFeeCache.set(raw, hit)
  }
  p[o] = hit[0]
  p[o + 1] = hit[1]
}
const clampBps = v => Math.max(0, Math.min(5000, Math.round(Number(v) || 0)))
const bi = v => BigInt(v || '0')
export const resolveQuoteSymbol = (mintY, decY = 9) => KNOWN_QUOTE[mintY] || (decY === 6 ? 'USDC' : 'SOL')
export const q64ToHumanPrice = (pq, dx, dy) => (Number(BigInt(pq)) / Q_FLOAT) * 10 ** (dx - dy)

function qPriceCached(binId, binStep) {
  const key = binStep * 0x100000 + (binId + 0x80000)
  let hit = qCache.get(key)
  if (hit) return hit
  const big = K.qPrice(binId, BigInt(binStep))
  hit = { big, str: big.toString() }
  if (qCache.size >= 8192) qCache.delete(qCache.keys().next().value)
  qCache.set(key, hit)
  return hit
}
export const binPriceHuman = (id, step, dx = 6, dy = 9) =>
  (Number(qPriceCached(id, step).big) / Q_FLOAT) * 10 ** (dx - dy)

export function humanToRaw(amount, decimals = 0) {
  const dec = chkDec(decimals)
  if (typeof amount === 'bigint') {
    const v = amount > 0n ? amount * POW10_BI[dec] : 0n
    return v > U64_MAX ? U64_MAX + 1n : v
  }
  let s = typeof amount === 'string' ? amount.trim()
    : Number.isFinite(amount) && amount > 0 ? (amount >= 1e20 ? null : amount.toString()) : ''
  if (s === null) return U64_MAX + 1n
  if (!s || s.startsWith('-')) return 0n
  if (s.startsWith('+')) s = s.slice(1)
  const m = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s) || /^\.(\d+)(?:[eE]([+-]?\d+))?$/.exec(s)
  if (!m) return 0n
  const [frac, exp] = [m.length === 4 ? (m[2] || '') : m[1], Number((m.length === 4 ? m[3] : m[2]) || 0)]
  const digits = ((m.length === 4 ? m[1] : '') + frac).replace(/^0+/, '')
  if (!digits) return 0n
  const shift = exp + dec - frac.length
  if (shift >= 0 && digits.length + shift > 21) return U64_MAX + 1n
  if (shift < 0 && digits.length + shift <= 0) return 0n
  const v = BigInt(shift >= 0 ? digits + '0'.repeat(shift) : digits.slice(0, digits.length + shift))
  return v > U64_MAX ? U64_MAX + 1n : v
}

const fastR2H = (n, b, u) => n === 0n ? 0
  : (n < 0n ? -1 : 1) * ((n < 0n ? -n : n) <= 9007199254740991n
    ? Number(n < 0n ? -n : n) / u : Number((n < 0n ? -n : n) / b) + Number((n < 0n ? -n : n) % b) / u)
const hOf = (raw, dec) => fastR2H(raw, POW10_BI[dec], POW10_NUM[dec])
export const rawToHuman = (rawVal, decimals) =>
  hOf(typeof rawVal === 'bigint' ? rawVal : bi(rawVal), chkDec(decimals))

let cachedCoder = null
async function getIdlCoder(idlPath) {
  if (!cachedCoder) {
    let obj = null
    if (idlPath) try { obj = JSON.parse(await readFile(idlPath, 'utf8')) } catch (e) { if (e?.code !== 'ENOENT') throw e }
    cachedCoder = new anchor.BorshAccountsCoder(obj || sdk.IDL)
  }
  return cachedCoder
}

export function computeEffectiveVolatilityState(
  p = {}, vp = {}, activeId = 0, nowSec = Math.floor(Date.now() / 1000),
) {
  const num = v => Math.max(0, Number(v ?? 0) || 0)
  const [rawVa, rawVr, rawIr] = [num(vp.volatility_accumulator), num(vp.volatility_reference),
    Number(vp.index_reference ?? activeId)]
  const [filtP, decP, redF, maxVa] = [num(p.filter_period), num(p.decay_period),
    num(p.reduction_factor), num(p.max_volatility_accumulator)]
  const cm = v => (maxVa > 0 ? Math.min(v, maxVa) : v)
  const lastTs = Number(vp.last_update_timestamp?.toString?.() ?? vp.last_update_timestamp ?? 0) || 0
  const el = lastTs > 0 ? Math.max(0, Math.floor(nowSec) - lastTs) : -1
  if (el < 0 || el < filtP) {
    return { volatilityAccumulator: cm(rawVa), volatilityReference: cm(rawVr), indexReference: rawIr }
  }
  const vr = decP > 0 && el < decP ? cm(Math.floor((rawVa * redF) / 10000)) : 0
  return { volatilityAccumulator: vr, volatilityReference: vr, indexReference: activeId }
}
export const computeEffectiveVolatilityAccumulator = (
  p = {}, vp = {}, a = 0, now = Math.floor(Date.now() / 1000),
) => computeEffectiveVolatilityState(p, vp, a, now).volatilityAccumulator

export function decodeFeeParams(pair, binStep, activeId, nowSec) {
  const [p, vp] = [pair.parameters ?? {}, pair.v_parameters ?? {}]
  const [bf, bpf, vc] = [Number(p.base_factor ?? 10000), Number(p.base_fee_power_factor ?? 0),
    Number(p.variable_fee_control ?? 0)]
  const eff = computeEffectiveVolatilityState(p, vp, activeId, nowSec)
  const rate = K.feeRate({
    binStep: BigInt(binStep), baseFactor: BigInt(bf), baseFeePowerFactor: BigInt(bpf),
    variableFeeControl: BigInt(vc), volatilityAccumulator: BigInt(eff.volatilityAccumulator),
  })
  const [totBps, baseBps] = [Number(rate.total) / 1e5, Math.min(Number(rate.total) / 1e5, Number(rate.base) / 1e5)]
  return {
    baseFactor: bf, baseFeePowerFactor: bpf, variableFeeControl: vc, ...eff,
    oracle: pair.oracle ? new PublicKey(pair.oracle).toBase58() : null, baseFeeBps: baseBps,
    totalFeeBps: totBps, variableFeeBps: Math.max(0, totBps - baseBps), feeRateRaw: rate.total.toString(),
    rawVolatilityAccumulator: Number(vp.volatility_accumulator ?? 0),
    protocolShare: Number(p.protocol_share ?? 500), collectFeeMode: Number(p.collect_fee_mode ?? 0),
    filterPeriod: Number(p.filter_period ?? 0), decayPeriod: Number(p.decay_period ?? 0),
    reductionFactor: Number(p.reduction_factor ?? 0), maxVolatilityAccumulator: Number(p.max_volatility_accumulator ?? 0),
  }
}

let marketEpoch = 0
const makeBinEntry = (r, id) => ({
  binId: id, row: r, xStr: String(r.amountXRaw || '0'), yStr: String(r.amountYRaw || '0'),
  pStr: String(r.priceQ64Raw || '0'), lsStr: String(r.liquiditySupplyRaw || '0'), price: r.price,
  valueInQuote: r.valueInQuote || 0, xBig: bi(r.amountXRaw), yBig: bi(r.amountYRaw),
  pBig: bi(r.priceQ64Raw), lsBig: bi(r.liquiditySupplyRaw),
})
const syncBinEntry = e => {
  const r = e.row
  for (const [rk, sk, bk] of [
    ['amountXRaw', 'xStr', 'xBig'], ['amountYRaw', 'yStr', 'yBig'],
    ['priceQ64Raw', 'pStr', 'pBig'], ['liquiditySupplyRaw', 'lsStr', 'lsBig'],
  ]) if (r[rk] !== e[sk]) [e[sk], e[bk]] = [String(r[rk] || '0'), bi(r[rk])]
  e.price = r.price
  e.valueInQuote = r.valueInQuote || 0
  return e
}

export function buildSortedMarketBins(binMap, activeId) {
  const [askBins, bidBins, byId] = [[], [], new Map()]
  for (const [id, row] of binMap.entries()) {
    const e = makeBinEntry(row, id)
    byId.set(id, e)
    if (id >= activeId) askBins.push(e)
    if (id <= activeId) bidBins.push(e)
  }
  askBins.sort((a, b) => a.binId - b.binId)
  bidBins.sort((a, b) => b.binId - a.binId)
  return { askBins, bidBins, byId }
}
function getSortedMarketBins(m) {
  const bm = m.binMap
  if (m.askBins && m.bidBins && m._byId && m._binMapRef === bm &&
    m._builtActiveId === m.activeId && m._binMapSize === bm.size) return m
  let c = sortedBinCache.get(bm)
  if (!c || c.activeId !== m.activeId || c.size !== bm.size) {
    c = { ...buildSortedMarketBins(bm, m.activeId), activeId: m.activeId, size: bm.size }
    sortedBinCache.set(bm, c)
  }
  return c
}

// WeakMap cache works on both mutable and Object.freeze(mkt) markets; sorted once on miss.
export function ensureMarketBinsF64(m) {
  const bm = m?.binMap
  const arr = m?.bins
  const size = bm ? bm.size : Array.isArray(arr) ? arr.length : 0
  const c = m && typeof m === 'object' ? nativeBinsCache.get(m) : null
  if (c && c.slot === m.slot && c.aid === m.activeId && c.apx === m.activePrice &&
    c.ep === m.marketEpoch && c.bm === bm && c.arr === arr && c.size === size) return c.f64
  const rows = [...(bm ? bm.values() : Array.isArray(arr) ? arr : [])]
  let sorted = true
  for (let i = 1; i < rows.length; i++) if (rows[i].binId < rows[i - 1].binId) { sorted = false; break }
  if (!sorted) rows.sort((a, b) => a.binId - b.binId)
  const f64 = new Float64Array(rows.length * 20)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const o = i * 20
    f64[o] = r.binId
    f64[o + 1] = r.price || 0
    f64[o + 2] = r.xHuman || 0
    f64[o + 3] = r.yHuman || 0
    writeU64Pair(f64, o + 4, r.amountXRaw)
    writeU64Pair(f64, o + 6, r.amountYRaw)
    writeU128Triple(f64, o + 8, r.priceQ64Raw)
    writeU128Triple(f64, o + 11, r.liquiditySupplyRaw)
    writeU128Triple(f64, o + 14, r.feeXPerTokenRaw)
    writeU128Triple(f64, o + 17, r.feeYPerTokenRaw)
  }
  if (m && typeof m === 'object') {
    nativeBinsCache.set(m, { f64, slot: m.slot, aid: m.activeId, apx: m.activePrice, ep: m.marketEpoch, bm, arr, size })
  }
  return f64
}

export const buildMarketBase = (base, x, y) => ({
  ...base, tokenProgramX: x.tokenProgram, tokenProgramY: y.tokenProgram,
  transferFeeBpsX: Number(x.transferFeeBps) || 0, maxTransferFeeXRaw: String(x.maximumFee ?? '0'),
  hasTransferHookX: Boolean(x.hasTransferHook), hasPermanentDelegateX: Boolean(x.hasPermanentDelegate),
  isNonTransferableX: Boolean(x.isNonTransferable), transferFeeBpsY: Number(y.transferFeeBps) || 0,
  maxTransferFeeYRaw: String(y.maximumFee ?? '0'), hasTransferHookY: Boolean(y.hasTransferHook),
  hasPermanentDelegateY: Boolean(y.hasPermanentDelegate), isNonTransferableY: Boolean(y.isNonTransferable),
})

export function finalizeMarketState(base, binMap, totX, totY) {
  const { activeId, binStep, decimalsX: dx, decimalsY: dy } = base
  for (let off = -45; off <= 45; off++) {
    const bid = activeId + off
    if (!binMap.has(bid)) {
      const pq = qPriceCached(bid, binStep)
      binMap.set(bid, {
        binId: bid, priceQ64Raw: pq.str, price: (Number(pq.big) / Q_FLOAT) * 10 ** (dx - dy),
        amountXRaw: '0', amountYRaw: '0', xHuman: 0, yHuman: 0, valueInQuote: 0,
        liquiditySupplyRaw: '0', feeXPerTokenRaw: '0', feeYPerTokenRaw: '0',
      })
    }
  }
  const activeBin = binMap.get(activeId)
  const exitBins = Math.max(1, Math.round(Math.min(1000, Math.max(200, 8 * binStep)) / Math.max(1, binStep)))
  let exitDepthQuote = 0
  for (let k = 0; k <= exitBins; k++) exitDepthQuote += binMap.get(activeId - k)?.yHuman ?? 0
  const nearbyBins = Array.from({ length: 81 }, (_, k) => binMap.get(activeId - 40 + k))
  const sorted = buildSortedMarketBins(binMap, activeId)
  return {
    ...base, marketEpoch: ++marketEpoch, activePrice: activeBin.price, activePriceQ64Raw: activeBin.priceQ64Raw,
    totalPoolX: hOf(totX, dx), totalPoolY: hOf(totY, dy), exitDepthQuote, nearbyBins, binMap,
    askBins: sorted.askBins, bidBins: sorted.bidBins, _byId: sorted.byId,
    _binMapRef: binMap, _builtActiveId: activeId, _binMapSize: binMap.size,
  }
}

export async function decodeLiveMarketState(stateObj, { rootDir, idlPath } = {}) {
  const mS = stateObj?.streams?.market
  const ev = mS?.evidence ?? mS?.previousEvidence
  const [id, bEv] = [ev?.identity, ev?.bins]
  if (!ev || !id || !bEv || !Array.isArray(bEv.arrays)) return null
  const [s0, s1] = [id.sides?.[0] || {}, id.sides?.[1] || {}]
  const [dx, dy, binStep, activeId] = [chkDec(s0.decimals ?? 6), chkDec(s1.decimals ?? 9),
    Number(id.binStep), Number(id.activeId)]
  let fp = lbPairFeeCache.get(id.rawHash) ?? null
  if (!fp && rootDir && ev.capture) {
    try {
      const acc = JSON.parse(await readFile(join(resolve(rootDir, ev.capture), 'accounts.json'), 'utf8'))
      const v0 = acc?.result?.value?.[0]?.data?.[0]
      if (v0) {
        const pair = (await getIdlCoder(idlPath)).decode('LbPair', Buffer.from(v0, 'base64'))
        fp = decodeFeeParams(pair, binStep, activeId, Math.floor((mS.receivedAt ?? Date.now()) / 1000))
        lbPairFeeCache.set(id.rawHash, fp)
        if (lbPairFeeCache.size > 64) lbPairFeeCache.delete(lbPairFeeCache.keys().next().value)
      }
    } catch {}
  }
  if (!fp) {
    const fb = K.feeRate({
      binStep: BigInt(binStep), baseFactor: 10000n, baseFeePowerFactor: 0n,
      variableFeeControl: 0n, volatilityAccumulator: 0n,
    })
    fp = {
      baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500,
      oracle: null, baseFeeBps: Number(fb.base) / 1e5, variableFeeBps: 0, totalFeeBps: Number(fb.total) / 1e5,
      feeRateRaw: fb.total.toString(),
    }
  }
  const binMap = new Map()
  let [totX, totY] = [0n, 0n]
  for (const arr of bEv.arrays) {
    for (const b of arr.bins ?? []) {
      const [pqStr, axStr, ayStr] = [String(b.priceQ64Raw || qPriceCached(b.binId, binStep).str),
        String(b.amountXRaw || '0'), String(b.amountYRaw || '0')]
      const [ax, ay, price] = [BigInt(axStr), BigInt(ayStr), q64ToHumanPrice(pqStr, dx, dy)]
      totX += ax
      totY += ay
      const [xH, yH] = [hOf(ax, dx), hOf(ay, dy)]
      binMap.set(b.binId, {
        binId: b.binId, priceQ64Raw: pqStr, price, amountXRaw: axStr, amountYRaw: ayStr, xHuman: xH, yHuman: yH,
        valueInQuote: yH + xH * price, liquiditySupplyRaw: String(b.liquiditySupplyRaw || '0'),
        feeXPerTokenRaw: String(b.feeXPerTokenRaw || '0'), feeYPerTokenRaw: String(b.feeYPerTokenRaw || '0'),
      })
    }
  }
  const histEv = stateObj?.streams?.[`history:${stateObj.pool}`]?.evidence
  const [seen, recentChainTxs] = [new Set(), []]
  for (const tx of [...(histEv?.headSignatures ?? []), ...(histEv?.signatures ?? []).slice(0, 12)]) {
    if (tx?.signature && !seen.has(tx.signature)) {
      seen.add(tx.signature)
      recentChainTxs.push({ signature: tx.signature, slot: tx.slot })
      if (recentChainTxs.length >= 12) break
    }
  }
  return finalizeMarketState(buildMarketBase({
    pool: stateObj.pool, sequence: stateObj.sequence ?? 0, slot: ev.slot, rawHash: id.rawHash,
    receivedAt: mS.receivedAt ?? Date.now(), mintX: id.mintX, mintY: id.mintY, vaultX: id.vaultX, vaultY: id.vaultY,
    bitmapExtensionExists: bEv.extension === 'PRESENT', bitmapExtensionAddress: bEv.bitmap ?? null,
    decimalsX: dx, decimalsY: dy, quoteSymbol: resolveQuoteSymbol(id.mintY, dy), binStep, activeId,
    oracle: fp.oracle, feeParams: fp, recentChainTxs,
  }, s0, s1), binMap, totX, totY)
}

export function inferInterSlotActivity(prev, curr) {
  if (!prev || !curr || prev.pool !== curr.pool || curr.slot <= prev.slot) return []
  const protoKeep = Math.max(0.5, 1 - Math.min(0.5, (curr.feeParams?.protocolShare ?? 500) / 10000))
  const rateFloat = Math.max((curr.feeParams.totalFeeBps / 10000) * protoKeep, 0.0001)
  const touched = []
  let [accX, accY] = [0n, 0n]
  for (const [binId, cb] of curr.binMap.entries()) {
    const pb = prev.binMap.get(binId)
    if (!pb) continue
    const [ps, cs] = [bi(pb.liquiditySupplyRaw), bi(cb.liquiditySupplyRaw)]
    if (ps <= 0n || cs <= 0n) continue
    const [sup, dGx, dGy] = [ps < cs ? ps : cs, bi(cb.feeXPerTokenRaw) - bi(pb.feeXPerTokenRaw),
      bi(cb.feeYPerTokenRaw) - bi(pb.feeYPerTokenRaw)]
    if (dGx > 0n) { accX += (sup * dGx) >> 128n; touched.push(binId) }
    if (dGy > 0n) { accY += (sup * dGy) >> 128n; touched.push(binId) }
  }
  const [fx, fy, dBins] = [rawToHuman(accX, curr.decimalsX), rawToHuman(accY, curr.decimalsY), curr.activeId - prev.activeId]
  const uniq = [...new Set(touched)].slice(0, 6)
  const mkEv = (side, vol, extra, src) => ({
    id: `chain-${curr.slot}-${side.toLowerCase()}`, time: curr.receivedAt, slot: curr.slot, side,
    price: curr.activePrice, volumeQuote: vol, ...extra, deltaBins: dBins, touchedBins: uniq, source: src,
  })
  if (curr.feeParams?.collectFeeMode === 1 && fy > 0 && fx <= 0 && dBins < 0) {
    return [mkEv('SELL', fy / rateFloat, { feeQuote: fy }, 'ONCHAIN_FEE_ACCUMULATOR')]
  }
  const evs = []
  if (fy > 0 || dBins > 0) evs.push(mkEv('BUY', fy > 0 ? fy / rateFloat : Math.abs(dBins) * 0.05, { feeQuote: fy },
    fy > 0 ? 'ONCHAIN_FEE_ACCUMULATOR' : 'ACTIVE_BIN_SHIFT'))
  if (fx > 0 || dBins < 0) evs.push(mkEv('SELL', fx > 0 ? (fx * curr.activePrice) / rateFloat : Math.abs(dBins) * 0.05,
    { feeX: fx }, fx > 0 ? 'ONCHAIN_FEE_ACCUMULATOR' : 'ACTIVE_BIN_SHIFT'))
  return evs
}

export const calcTransferFeeCeil = (amt, bps, maxF = 0n) => {
  if (bps <= 0 || amt <= 0n) return 0n
  const r = (amt * BigInt(bps) + 9999n) / 10000n
  return maxF > 0n && r > maxF ? maxF : r
}

function fillSwapParams(m, p, side, amtIn, slipBps) {
  const fp = m.feeParams || {}
  p[0] = side === 'BUY' ? 0 : 1
  p[1] = Number(amtIn) || 0
  p[2] = Number(slipBps) || 50
  p[3] = m.activeId
  p[4] = Number(m.activePrice) || 0
  p[5] = m.binStep
  p[6] = m.decimalsX
  p[7] = m.decimalsY
  p[8] = Number(fp.baseFactor ?? 10000)
  p[9] = Number(fp.baseFeePowerFactor ?? 0)
  p[10] = Number(fp.variableFeeControl ?? 0)
  p[11] = Number(fp.volatilityAccumulator ?? 0)
  p[12] = Number(fp.volatilityReference ?? fp.volatilityAccumulator ?? 0)
  p[13] = Number(fp.indexReference ?? m.activeId)
  p[14] = Number(fp.maxVolatilityAccumulator ?? 0)
  p[15] = Number(fp.collectFeeMode ?? 0)
  p[16] = clampBps(m.transferFeeBpsX)
  writeMaxFee(p, 17, m.maxTransferFeeXRaw)
  p[19] = clampBps(m.transferFeeBpsY)
  writeMaxFee(p, 20, m.maxTransferFeeYRaw)
  p[22] = Number(fp.totalFeeBps ?? 0)
}

const SWAP_ERRS = ['', '请输入有效的交易数量', '扣除 Token-2022 转账税后有效输入为零',
  '流动性不足', '扣除 Token-2022 转账税后输出为零', '无效市场价格']
const LP_ERRS = ['', '单个 DLMM 仓位区间宽度需在 1–70 个 Bin 以内', '请输入拟投入的虚拟本金数量',
  '目标区间缺乏外部流动性支撑', '可用净本金不足以配平建仓',
  '投入超过链上 U64 上限', '所选方向与区间无法分配有效流动性']
const withXray = (obj, buildFn) => {
  let cached = null
  return Object.defineProperty(obj, 'xray', {
    enumerable: true, configurable: true, get() { return cached || (cached = buildFn()) },
  })
}

export function quoteSpotSwap(market, { side = 'BUY', amountIn = 0, slippageBps = 50, walletAddress = null } = {}) {
  const buy = side === 'BUY'
  const safeSlip = Math.max(1, Math.min(5000, Math.round(Number(slippageBps) || 50)))
  if (nativeCore) {
    const mF64 = ensureMarketBinsF64(market)
    const nB = (mF64.length / 20) | 0
    if (SW_OUT.length < nB * 6) SW_OUT = new Float64Array(Math.max(nB, 512) * 6)
    fillSwapParams(market, SW_P, side, amountIn, slippageBps)
    const rc = nativeCore.quoteSpotSwap(mF64, SW_P, SW_OUT, SW_SUM)
    if (rc <= 0 || SW_SUM[0] < 0.5) {
      const c = Math.round(SW_SUM[1]) || -rc
      return {
        feasible: false, sweptBins: [],
        reason: c === 3 ? (buy ? '当前池子上方卖盘(Ask)流动性不足' : '当前池子下方买盘(Bid)流动性不足')
          : (SWAP_ERRS[c] || '交易报价不可行'),
      }
    }
    const sweptBins = new Array(rc)
    for (let i = 0; i < rc; i++) {
      const o = i * 6
      sweptBins[i] = {
        binId: SW_OUT[o], price: SW_OUT[o + 1], inHuman: SW_OUT[o + 2],
        outHuman: SW_OUT[o + 3], feeHuman: SW_OUT[o + 4], fillRatio: SW_OUT[o + 5],
      }
    }
    const amtInRaw = u64Str(SW_SUM, 15)
    const minOutRaw = u64Str(SW_SUM, 19)
    return withXray({
      feasible: true, partialFill: SW_SUM[2] > 0.5, side, requestedIn: Number(amountIn), amountInUsed: SW_SUM[3],
      unfilledIn: SW_SUM[4], amountOut: SW_SUM[5], minAmountOut: SW_SUM[6], amountInRaw: amtInRaw,
      amountOutRaw: u64Str(SW_SUM, 17), minAmountOutRaw: minOutRaw, spotPrice: SW_P[4], executionPrice: SW_SUM[7],
      priceImpactBps: SW_SUM[8], totalExecutionCostBps: SW_SUM[9], feeInHuman: SW_SUM[10], feeInQuote: SW_SUM[11],
      dynamicFeeBps: SW_SUM[12], binsCrossed: SW_SUM[13], endBinId: SW_SUM[14], sweptBins,
    }, () => buildSpotSwapXray({
      market, walletAddress, side, amountInRaw: amtInRaw, minAmountOutRaw: minOutRaw, sweptBins, slippageBps: safeSlip,
    }))
  }

  const spotPx = Number(market?.activePrice)
  if (!Number.isFinite(spotPx) || spotPx <= 0) return { feasible: false, reason: SWAP_ERRS[5], sweptBins: [] }
  const [inDec, outDec] = buy ? [market.decimalsY, market.decimalsX] : [market.decimalsX, market.decimalsY]
  const rawIn = humanToRaw(amountIn, inDec)
  if (rawIn <= 0n || rawIn > U64_MAX) return { feasible: false, reason: SWAP_ERRS[1], sweptBins: [] }
  const fp = market.feeParams || {}
  const [baseVa, volRef, idxRef, maxVa, onlyY] = [
    Math.max(0, Number(fp.volatilityAccumulator ?? 0) || 0),
    Math.max(0, Number(fp.volatilityReference ?? fp.volatilityAccumulator ?? 0) || 0),
    Number(fp.indexReference ?? market.activeId), Math.max(0, Number(fp.maxVolatilityAccumulator ?? 0) || 0),
    !buy && Number(fp.collectFeeMode ?? 0) === 1,
  ]
  const [txBx, txBy, maxFx, maxFy] = [clampBps(market.transferFeeBpsX), clampBps(market.transferFeeBpsY),
    bi(market.maxTransferFeeXRaw), bi(market.maxTransferFeeYRaw)]
  const [inBps, inMax, outBps, outMax] = buy ? [txBy, maxFy, txBx, maxFx] : [txBx, maxFx, txBy, maxFy]
  const poolTgt = rawIn - calcTransferFeeCeil(rawIn, inBps, inMax)
  if (poolTgt <= 0n) return { feasible: false, reason: SWAP_ERRS[2], sweptBins: [] }
  const stepB = BigInt(market.binStep)
  const baseR = BigInt(fp.baseFactor ?? 10000) * stepB * 10n * (10n ** BigInt(fp.baseFeePowerFactor ?? 0))
  const vcB = BigInt(Math.max(0, Math.trunc(Number(fp.variableFeeControl ?? 0) || 0)))
  const list = buy ? getSortedMarketBins(market).askBins : getSortedMarketBins(market).bidBins
  let [rem, totIn, totOut, totFin, totFoutY, lastFbps, prevVa, cachedR] = [poolTgt, 0n, 0n, 0n, 0n, fp.totalFeeBps ?? 0, -1, 0n]
  const sweptBins = []
  for (let i = 0; i < list.length && rem > 0n; i++) {
    const e = syncBinEntry(list[i])
    const [bid, cap, pq] = [e.binId, buy ? e.xBig : e.yBig, e.pBig]
    if ((buy ? bid < market.activeId : bid > market.activeId) || cap <= 0n || pq <= 0n) continue
    let sva = bid === market.activeId ? baseVa : volRef + Math.abs(idxRef - bid) * 10000
    sva = Math.min(0xffffffff, Math.round(maxVa > 0 ? Math.min(sva, maxVa) : sva))
    if (sva !== prevVa) {
      const vs = BigInt(sva) * stepB
      const v = vcB > 0n && vs > 0n ? (vcB * vs * vs + 99999999999n) / 100000000000n : 0n
      prevVa = sva
      cachedR = baseR + v > MAX_FEE_RATE ? MAX_FEE_RATE : baseR + v
    }
    const rate = cachedR
    lastFbps = Number(rate) / 1e5
    let [iu, outNet, feeH, fillNum] = [0n, 0n, 0, 0n]
    if (onlyY) {
      let og = (rem * pq) >> 64n
      iu = rem
      if (og >= cap) {
        og = cap
        iu = (cap * K_Q + pq - 1n) / pq
        if (iu > rem) [iu, og] = [rem, (rem * pq) >> 64n]
      }
      if (og <= 0n || iu <= 0n) break
      const fy = (og * rate + FEE_SCALE - 1n) / FEE_SCALE
      outNet = og - fy
      if (outNet <= 0n) break
      totFoutY += fy
      feeH = hOf(fy, outDec)
      fillNum = og
    } else {
      let [g, f] = [rem, (rem * rate + FEE_SCALE - 1n) / FEE_SCALE]
      let n = g - f
      let o = !buy ? (n * pq) >> 64n : (n << 64n) / pq
      if (o >= cap) {
        o = cap
        n = !buy ? ((cap << 64n) + pq - 1n) / pq : (cap * pq + K_Q - 1n) / K_Q
        g = (n * FEE_SCALE + FEE_SCALE - rate - 1n) / (FEE_SCALE - rate)
        if (g > rem || g > U64_MAX) {
          g = rem
          f = (g * rate + FEE_SCALE - 1n) / FEE_SCALE
          n = g - f
          o = !buy ? (n * pq) >> 64n : (n << 64n) / pq
        } else f = g - n
      }
      if (o <= 0n || g <= 0n) break
      totFin += f
      iu = g
      outNet = o
      feeH = hOf(f, inDec)
      fillNum = o
    }
    totIn += iu
    totOut += outNet
    rem -= iu
    sweptBins.push({
      binId: bid, price: e.price, inHuman: hOf(iu, inDec), outHuman: hOf(outNet, outDec),
      feeHuman: feeH, fillRatio: Math.min(1, Number(fillNum) / Math.max(1, Number(cap))),
    })
  }
  if (totOut <= 0n || totIn <= 0n) {
    return {
      feasible: false, sweptBins: [],
      reason: buy ? '当前池子上方卖盘(Ask)流动性不足' : '当前池子下方买盘(Bid)流动性不足',
    }
  }
  let [wIn, inTxF, outTxF, netOut] = [totIn, 0n, 0n, totOut]
  if (inBps > 0) {
    const d = BigInt(10000 - inBps)
    const grossIn = (totIn * 10000n + d - 1n) / d
    wIn = rem === 0n ? rawIn : (grossIn > rawIn ? rawIn : grossIn)
    inTxF = wIn > totIn ? wIn - totIn : 0n
  }
  if (outBps > 0) {
    outTxF = calcTransferFeeCeil(netOut, outBps, outMax)
    netOut = netOut > outTxF ? netOut - outTxF : 0n
    if (netOut <= 0n) return { feasible: false, reason: SWAP_ERRS[4], sweptBins: [] }
  }
  const [unfilled, txFx, txFy] = [rawIn > wIn ? rawIn - wIn : 0n, buy ? outTxF : inTxF, buy ? inTxF : outTxF]
  const [inH, outH, grossH, finH, foutH] = [hOf(wIn, inDec), hOf(netOut, outDec), hOf(totOut, outDec),
    hOf(totFin, inDec), hOf(totFoutY, outDec)]
  const [txFxH, txFyH] = [hOf(txFx, market.decimalsX), hOf(txFy, market.decimalsY)]
  const exec = buy ? inH / Math.max(1e-18, outH) : outH / Math.max(1e-18, inH)
  const netInH = Math.max(1e-12, hOf(totIn, inDec) - finH)
  const pure = buy ? netInH / Math.max(1e-12, grossH) : Math.max(1e-12, grossH + foutH) / netInH
  const minOutRaw = (netOut * BigInt(10000 - safeSlip)) / 10000n
  const [amtInRaw, minOutStr] = [wIn.toString(), minOutRaw.toString()]
  return withXray({
    feasible: true, partialFill: unfilled > 0n, side, requestedIn: Number(amountIn), amountInUsed: inH,
    unfilledIn: hOf(unfilled, inDec), amountOut: outH, minAmountOut: hOf(minOutRaw, outDec),
    amountInRaw: amtInRaw, amountOutRaw: netOut.toString(), minAmountOutRaw: minOutStr, spotPrice: spotPx,
    executionPrice: exec, priceImpactBps: Math.max(0, ((buy ? pure - spotPx : spotPx - pure) / spotPx) * 10000),
    totalExecutionCostBps: Math.max(0, ((buy ? exec - spotPx : spotPx - exec) / spotPx) * 10000),
    feeInHuman: finH + (buy ? txFyH : txFxH), feeInQuote: (buy ? finH : finH * spotPx) + foutH + txFxH * spotPx + txFyH,
    dynamicFeeBps: lastFbps, binsCrossed: sweptBins.length,
    endBinId: sweptBins[sweptBins.length - 1]?.binId ?? market.activeId, sweptBins,
  }, () => buildSpotSwapXray({
    market, walletAddress, side, amountInRaw: amtInRaw, minAmountOutRaw: minOutStr, sweptBins, slippageBps: safeSlip,
  }))
}

class LpBinRow {
  constructor(buf, o, step, side) {
    this[SB] = buf
    this[SO] = o
    this[SS] = step
    this.binId = buf[o]
    this.price = buf[o + 1]
    this.xHuman = buf[o + 2]
    this.yHuman = buf[o + 3]
    this.valueInQuote = buf[o + 4]
    this.poolSharePct = buf[o + 5]
    this.lastActiveSide = side
  }
  get priceQ64Raw() { return qPriceCached(this.binId, this[SS]).str }
  get amountXRaw() { return u64Str(this[SB], this[SO] + 7) }
  get amountYRaw() { return u64Str(this[SB], this[SO] + 9) }
  get shareRaw() { return u128Str(this[SB], this[SO] + 11) }
  get lastExtSupplyRaw() { return u128Str(this[SB], this[SO] + 14) }
  get virtualLiquidityQ64() { return u128Str(this[SB], this[SO] + 17) }
  get checkpointFeeXRaw() { return u128Str(this[SB], this[SO] + 20) }
  get checkpointFeeYRaw() { return u128Str(this[SB], this[SO] + 23) }
  toJSON() {
    return {
      binId: this.binId, price: this.price, priceQ64Raw: this.priceQ64Raw, amountXRaw: this.amountXRaw,
      amountYRaw: this.amountYRaw, xHuman: this.xHuman, yHuman: this.yHuman, valueInQuote: this.valueInQuote,
      shareRaw: this.shareRaw, lastExtSupplyRaw: this.lastExtSupplyRaw, virtualLiquidityQ64: this.virtualLiquidityQ64,
      checkpointFeeXRaw: this.checkpointFeeXRaw, checkpointFeeYRaw: this.checkpointFeeYRaw,
      lastActiveSide: this.lastActiveSide, poolSharePct: this.poolSharePct,
    }
  }
}

export function quoteLpDeposit(market, {
  lowerBinId, upperBinId, shape = 'curve', solAmount = 0, tokenAmount = 0,
  autoBalance = true, slippageBps = 100, walletAddress = null, maxBinSharePct = null,
} = {}) {
  const lo = Math.trunc(Number(lowerBinId))
  const hi = Math.trunc(Number(upperBinId))
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || hi - lo > 69) {
    return { feasible: false, reason: LP_ERRS[1], bins: [] }
  }
  if (shape != null && !(shape in SHAPE_CODE)) return { feasible: false, reason: '未知 LP 仓位形态', bins: [] }
  const shapeKey = shape || 'curve'
  const solN = Number(solAmount)
  const tokN = Number(tokenAmount)
  if (!Number.isFinite(solN) || solN < 0 || !Number.isFinite(tokN) || tokN < 0 || (solN <= 0 && tokN <= 0)) {
    return { feasible: false, reason: LP_ERRS[2], bins: [] }
  }
  if (nativeCore) {
    const mF64 = ensureMarketBinsF64(market)
    fillSwapParams(market, LP_P, 'BUY', 0, slippageBps)
    LP_P[0] = lo
    LP_P[1] = hi
    LP_P[2] = SHAPE_CODE[shapeKey]
    LP_P[23] = solN
    LP_P[24] = tokN
    LP_P[25] = autoBalance ? 1 : 0
    LP_P[26] = Number(slippageBps) || 100
    LP_P[27] = maxBinSharePct == null ? 0 : Number(maxBinSharePct)
    const rc = nativeCore.quoteLpDeposit(mF64, LP_P, LP_BINS, LP_SUM)
    if (rc <= 0 || LP_SUM[0] < 0.5) {
      return { feasible: false, reason: LP_ERRS[Math.round(LP_SUM[1]) || -rc] || LP_ERRS[6], bins: [] }
    }
    const snap = LP_BINS.slice(0, rc * 26)
    const rows = new Array(rc)
    const step = market.binStep
    for (let i = 0; i < rc; i++) {
      const o = i * 26
      const sd = snap[o + 6]
      rows[i] = new LpBinRow(snap, o, step, sd < -0.5 ? 'BID' : sd > 0.5 ? 'ASK' : 'ACTIVE')
    }
    const rLo = LP_SUM[3]
    const rHi = LP_SUM[4]
    const totXStr = u64Str(LP_SUM, 10)
    const totYStr = u64Str(LP_SUM, 12)
    let swapSummary = null
    if (LP_SUM[14] > 0.5) {
      const swSide = LP_SUM[15] < 0.5 ? 'BUY' : 'SELL'
      swapSummary = withXray({
        side: swSide, swappedSol: LP_SUM[16], swappedToken: LP_SUM[17], receivedToken: LP_SUM[18],
        receivedSol: LP_SUM[19], feeInQuote: LP_SUM[20], priceImpactBps: LP_SUM[21], totalExecutionCostBps: LP_SUM[22],
      }, () => quoteSpotSwap(market, {
        side: swSide, amountIn: swSide === 'BUY' ? LP_SUM[16] : LP_SUM[17], slippageBps, walletAddress,
      }).xray)
    }
    return withXray({
      feasible: true, shape: shapeKey, lowerBinId: rLo, upperBinId: rHi, binCount: rc, deployedX: LP_SUM[5],
      deployedY: LP_SUM[6], deployedValueQuote: LP_SUM[7], unusedX: LP_SUM[8], unusedY: LP_SUM[9],
      amountXRaw: totXStr, amountYRaw: totYStr, autoSwapQuote: swapSummary, bins: rows,
    }, () => buildLpOpenXray({
      market, walletAddress, shape: shapeKey, lowerBinId: rLo, upperBinId: rHi,
      amountXRaw: totXStr, amountYRaw: totYStr, binRows: rows, slippageBps,
    }))
  }

  const [width, activeId, bm] = [hi - lo + 1, market.activeId, market.binMap]
  const byId = getSortedMarketBins(market)._byId || getSortedMarketBins(market).byId
  const capFrac = Number.isFinite(maxBinSharePct) && maxBinSharePct > 0 && maxBinSharePct < 100
    ? Math.min(0.95, (maxBinSharePct * 0.98) / 100) : null
  const capRatio = capFrac != null ? capFrac / (1 - capFrac) : null
  const [hasAct, actIdx] = [lo <= activeId && activeId <= hi, lo <= activeId && activeId <= hi ? activeId - lo : -1]
  const [entries, pxs, caps, strictBid, strictAsk] = [
    new Array(width), new Float64Array(width), new Float64Array(width), [], [],
  ]
  for (let k = 0; k < width; k++) {
    const id = lo + k
    const e = byId.get(id) ? syncBinEntry(byId.get(id)) : (bm.get(id) ? makeBinEntry(bm.get(id), id) : null)
    entries[k] = e
    pxs[k] = e ? e.price : binPriceHuman(id, market.binStep, market.decimalsX, market.decimalsY)
    caps[k] = capRatio == null ? Infinity
      : (e && e.lsBig > 0n && e.valueInQuote > 0 ? Math.max(0, e.valueInQuote * capRatio) : 0)
    if (id < activeId) strictBid.push(k)
    else if (id > activeId) strictAsk.push(k)
  }
  const actR = hasAct ? entries[actIdx]?.row : null
  const actY = actR?.yHuman ?? 0
  const actTot = actY + (actR?.xHuman ?? 0) * (actR?.price ?? market.activePrice)
  const actYFrac = actTot > 1e-12 ? Math.max(0, Math.min(1, actY / actTot)) : 0.5
  let [budgetY, budgetX, autoSwapQuote] = [solN, tokN, null]
  if (autoBalance && market.activePrice > 0) {
    const totNot = budgetY + budgetX * market.activePrice
    if (totNot <= 0) return { feasible: false, reason: LP_ERRS[4], bins: [] }
    const [bLen, aLen] = [strictBid.length + (hasAct ? actYFrac : 0), strictAsk.length + (hasAct ? 1 - actYFrac : 0)]
    const tgtA = aLen <= 0 ? 0 : bLen <= 0 ? 1 : aLen / (bLen + aLen)
    let [aCap, bCap] = [Infinity, Infinity]
    if (capRatio != null) {
      aCap = (hasAct ? caps[actIdx] * (1 - actYFrac) : 0) + strictAsk.reduce((s, i) => s + caps[i], 0)
      bCap = (hasAct ? caps[actIdx] * actYFrac : 0) + strictBid.reduce((s, i) => s + caps[i], 0)
      if (aCap <= 1e-9 && bCap <= 1e-9) return { feasible: false, reason: LP_ERRS[3], bins: [] }
    }
    const dv = Math.min((capRatio != null ? Math.min(totNot, bCap + aCap) : totNot) * tgtA, aCap) -
      budgetX * market.activePrice
    if ((dv > 0.015 && budgetY > 0.01 && aLen > 0) || (dv < -0.015 && budgetX > 0)) {
      const isBuy = dv > 0.015
      const sq = quoteSpotSwap(market, {
        side: isBuy ? 'BUY' : 'SELL',
        amountIn: isBuy ? Math.min(budgetY * 0.96, dv) : Math.min(budgetX, (-dv) / market.activePrice), slippageBps,
      })
      if (sq.feasible && sq.amountOut > 0) {
        autoSwapQuote = sq
        if (isBuy) [budgetY, budgetX] = [Math.max(0, budgetY - sq.amountInUsed), budgetX + sq.amountOut]
        else [budgetX, budgetY] = [Math.max(0, budgetX - sq.amountInUsed), budgetY + sq.amountOut]
      }
    }
  }
  const [txBx, txBy] = [clampBps(market.transferFeeBpsX), clampBps(market.transferFeeBpsY)]
  if (txBx > 0 && budgetX > 0) budgetX *= (10000 - txBx) / 10000
  if (txBy > 0 && budgetY > 0) budgetY *= (10000 - txBy) / 10000
  const bidOrd = hasAct ? [actIdx, ...strictBid.slice().reverse()] : strictBid.slice().reverse()
  const askOrd = hasAct ? [actIdx, ...strictAsk] : strictAsk
  const normW = (idxs, ws) => {
    if (capRatio == null || !idxs.length) return ws
    const m = new Float64Array(idxs.length)
    let sm = 0
    for (let i = 0; i < idxs.length; i++) [m[i], sm] = [caps[idxs[i]] > 1e-12 ? ws[i] : 0, sm + (caps[idxs[i]] > 1e-12 ? ws[i] : 0)]
    if (sm <= 1e-12) return ws
    for (let i = 0; i < idxs.length; i++) m[i] /= sm
    return m
  }
  const bw = normW(bidOrd, bidOrd.length ? Engine.weights(bidOrd.length, shapeKey, 0.5, 0) : [])
  const aw = normW(askOrd, askOrd.length ? Engine.weights(askOrd.length, shapeKey, 0.5, 0) : [])
  const [xAlloc, yAlloc] = [new Float64Array(width), new Float64Array(width)]
  let [unX, unY] = [askOrd.length ? 0 : budgetX, bidOrd.length ? 0 : budgetY]
  for (let i = 0; i < bidOrd.length; i++) yAlloc[bidOrd[i]] += budgetY * bw[i]
  for (let i = 0; i < askOrd.length; i++) xAlloc[askOrd[i]] += budgetX * aw[i]
  if (hasAct && budgetY > 0 && budgetX > 0 && actYFrac > 0 && actYFrac < 1) {
    const [cpx, cav] = [pxs[actIdx] || market.activePrice, yAlloc[actIdx] + xAlloc[actIdx] * (pxs[actIdx] || market.activePrice)]
    if (cav > 1e-12 && cpx > 0) {
      const km = Math.min(cav, budgetY / actYFrac, (budgetX * cpx) / (1 - actYFrac),
        capRatio != null ? caps[actIdx] : Infinity)
      const [ty, tx] = [km * actYFrac, (km * (1 - actYFrac)) / cpx]
      const [dY, dX] = [yAlloc[actIdx] - ty, xAlloc[actIdx] - tx]
      yAlloc[actIdx] = ty
      xAlloc[actIdx] = tx
      for (const [idxs, dl, al, isX] of [[strictBid, dY, yAlloc, false], [strictAsk, dX, xAlloc, true]]) {
        if (Math.abs(dl) <= 1e-12) continue
        const valid = idxs.filter(k => capRatio == null || caps[k] > 1e-12)
        if (valid.length) {
          const add = dl / valid.length
          for (const k of valid) al[k] = Math.max(0, al[k] + add)
        } else if (dl > 0) {
          if (isX) unX += dl
          else unY += dl
        }
      }
    }
  }
  if (capRatio != null) {
    let [exY, exX] = [0, 0]
    for (let k = 0; k < width; k++) {
      const cv = yAlloc[k] + xAlloc[k] * pxs[k]
      if (Number.isFinite(caps[k]) && cv > caps[k] + 1e-12) {
        const sc = caps[k] / cv
        exY += Math.max(0, yAlloc[k] * (1 - sc))
        exX += Math.max(0, xAlloc[k] * (1 - sc))
        yAlloc[k] *= sc
        xAlloc[k] *= sc
      }
    }
    const hr = k => (Number.isFinite(caps[k]) && caps[k] > 0 ? Math.max(0, caps[k] - (yAlloc[k] + xAlloc[k] * pxs[k])) : 0)
    for (const [ord, isX] of [[bidOrd, false], [askOrd, true]]) {
      let ex = isX ? exX : exY
      for (let pass = 0; pass < 4 && ex > 1e-9 && ord.length; pass++) {
        let sum = 0
        for (const k of ord) sum += isX ? (pxs[k] > 0 ? hr(k) / pxs[k] : 0) : hr(k)
        if (!(sum > (isX ? 1e-12 : 1e-9))) break
        let used = 0
        for (const k of ord) {
          const h = isX ? (pxs[k] > 0 ? hr(k) / pxs[k] : 0) : hr(k)
          const add = h > 1e-12 ? Math.min(h, ex * (h / sum)) : 0
          if (add > 1e-12) {
            if (isX) xAlloc[k] += add
            else yAlloc[k] += add
            used += add
          }
        }
        if (used <= 1e-12) break
        ex = Math.max(0, ex - used)
      }
      if (isX) unX += ex
      else unY += ex
    }
  }
  const [dx, dy, rows] = [market.decimalsX, market.decimalsY, []]
  let [totXR, totYR] = [0n, 0n]
  for (let k = 0; k < width; k++) {
    const [dxR, dyR] = [humanToRaw(xAlloc[k], dx), humanToRaw(yAlloc[k], dy)]
    if (dxR <= 0n && dyR <= 0n) continue
    if (dxR > U64_MAX || dyR > U64_MAX || totXR + dxR > U64_MAX || totYR + dyR > U64_MAX) {
      return { feasible: false, reason: LP_ERRS[5], bins: [] }
    }
    totXR += dxR
    totYR += dyR
    const [id, e] = [lo + k, entries[k]]
    const pq = e ? null : qPriceCached(id, market.binStep)
    const [pqStr, pq64, esup, ex, ey] = [e ? e.pStr : pq.str, e ? e.pBig : pq.big,
      e ? e.lsBig : 0n, e ? e.xBig : 0n, e ? e.yBig : 0n]
    const [dvq, evq] = [dyR * K_Q + dxR * pq64, ey * K_Q + ex * pq64]
    const [shR, xH, yH] = [esup > 0n && evq > 0n ? (esup * dvq) / evq : 0n, hOf(dxR, dx), hOf(dyR, dy)]
    rows.push({
      binId: id, price: pxs[k], priceQ64Raw: pqStr, amountXRaw: dxR.toString(), amountYRaw: dyR.toString(),
      xHuman: xH, yHuman: yH, valueInQuote: yH + xH * pxs[k], shareRaw: shR.toString(),
      lastExtSupplyRaw: esup.toString(), virtualLiquidityQ64: dvq.toString(),
      checkpointFeeXRaw: e ? e.row.feeXPerTokenRaw : '0', checkpointFeeYRaw: e ? e.row.feeYPerTokenRaw : '0',
      lastActiveSide: id < activeId ? 'BID' : id > activeId ? 'ASK' : 'ACTIVE',
      poolSharePct: esup > 0n && evq > 0n ? Math.min(100, (Number(shR) / Number(esup + shR)) * 100) : 100,
    })
  }
  if (!rows.length) return { feasible: false, reason: LP_ERRS[6], bins: [] }
  const [depX, depY, totXStr, totYStr] = [hOf(totXR, dx), hOf(totYR, dy), totXR.toString(), totYR.toString()]
  const [rLo, rHi, sq] = [rows[0].binId, rows[rows.length - 1].binId, autoSwapQuote]
  const swapSummary = sq ? withXray({
    side: sq.side, swappedSol: sq.side === 'BUY' ? sq.amountInUsed : 0,
    swappedToken: sq.side === 'SELL' ? sq.amountInUsed : 0,
    receivedToken: sq.side === 'BUY' ? sq.amountOut : 0, receivedSol: sq.side === 'SELL' ? sq.amountOut : 0,
    feeInQuote: sq.feeInQuote, priceImpactBps: sq.priceImpactBps, totalExecutionCostBps: sq.totalExecutionCostBps,
  }, () => sq.xray) : null
  return withXray({
    feasible: true, shape: shapeKey, lowerBinId: rLo, upperBinId: rHi, binCount: rows.length, deployedX: depX,
    deployedY: depY, deployedValueQuote: depY + depX * market.activePrice, unusedX: unX, unusedY: unY,
    amountXRaw: totXStr, amountYRaw: totYStr, autoSwapQuote: swapSummary, bins: rows,
  }, () => buildLpOpenXray({
    market, walletAddress, shape: shapeKey, lowerBinId: rLo, upperBinId: rHi,
    amountXRaw: totXStr, amountYRaw: totYStr, binRows: rows, slippageBps,
  }))
}

const calcFeeDelta = (cur, prev) => (cur >= prev ? cur - prev
  : (prev < U128_MOD && prev - cur > U128_HALF ? U128_MOD - prev + cur : -1n))

export function settlePositionBins(pos, market, { minExtSupply = MIN_EXT_SUPPLY, onEmptyCrossed = null } = {}) {
  const [mSlot, lastSlot] = [market?.slot, pos.lastEvaluatedSlot]
  if (!Number.isInteger(mSlot) || (Number.isFinite(lastSlot) && mSlot < lastSlot)) {
    return {
      skippedStale: true, currentX: pos.currentX || 0, currentY: pos.currentY || 0,
      addedFeeX: 0, addedFeeY: 0, addedFeeXQuote: 0, addedFeeYQuote: 0, fills: [],
    }
  }
  const [sameSlot, prevAid, dx, dy] = [Number.isFinite(lastSlot) && mSlot === lastSlot,
    pos.activeId ?? market.activeId, market.decimalsX, market.decimalsY]
  const fills = []
  const mkFill = (b, dir) => ({
    id: `fill-${mSlot}-${pos.id.slice(0, 6)}-${b.binId}`, time: market.receivedAt, slot: mSlot,
    positionId: pos.id, binId: b.binId, direction: dir, price: b.price,
    notionalQuote: (b.currentY || 0) + (b.currentX || 0) * market.activePrice,
  })
  if (nativeCore) {
    const nPos = pos.bins.length
    if (POS_IN.length < nPos * 24) [POS_IN, POS_OUT] = [new Float64Array(nPos * 24), new Float64Array(nPos * 24)]
    for (let i = 0; i < nPos; i++) {
      const [b, o] = [pos.bins[i], i * 24]
      POS_IN[o] = b.binId
      POS_IN[o + 1] = b.price || 0
      POS_IN[o + 2] = b.currentX || 0
      POS_IN[o + 3] = b.currentY || 0
      POS_IN[o + 4] = b.lastActiveSide === 'BID' ? -1 : b.lastActiveSide === 'ASK' ? 1
        : b.lastActiveSide === 'ACTIVE' ? 0 : -99
      writeU128Triple(POS_IN, o + 5, b.priceQ64Raw)
      writeU128Triple(POS_IN, o + 8, b.virtualLiquidityQ64)
      writeU128Triple(POS_IN, o + 11, b.shareRaw)
      writeU128Triple(POS_IN, o + 14, b.lastExtSupplyRaw)
      writeU128Triple(POS_IN, o + 17, b.checkpointFeeXRaw)
      writeU128Triple(POS_IN, o + 20, b.checkpointFeeYRaw)
      POS_IN[o + 23] = 0
    }
    POS_P[0] = mSlot
    POS_P[1] = Number.isFinite(lastSlot) ? lastSlot : NaN
    POS_P[2] = prevAid
    POS_P[3] = market.activeId
    POS_P[4] = market.activePrice
    POS_P[5] = dx
    POS_P[6] = dy
    POS_P[7] = Number(minExtSupply)
    nativeCore.settlePositionBins(POS_IN.subarray(0, nPos * 24), ensureMarketBinsF64(market), POS_P, POS_OUT, POS_SUM)
    let [curX, curY] = [0, 0]
    for (let i = 0; i < nPos; i++) {
      const [b, o] = [pos.bins[i], i * 24]
      b.currentX = POS_OUT[o + 2]
      b.currentY = POS_OUT[o + 3]
      // Preserve out-of-range constant-sum conversion when bin is outside loaded BinArray window
      if (!market.binMap.has(b.binId) && b.binId !== market.activeId) {
        const [lq64, pq64] = [u128Big(POS_OUT, o + 8), u128Big(POS_OUT, o + 5)]
        if (lq64 > 0n && pq64 > 0n) {
          b.currentX = b.binId > market.activeId ? hOf(lq64 / pq64, dx) : 0
          b.currentY = b.binId < market.activeId ? hOf(lq64 / K_Q, dy) : 0
        }
      }
      if (!sameSlot) b.lastActiveSide = POS_OUT[o + 4] < -0.5 ? 'BID' : POS_OUT[o + 4] > 0.5 ? 'ASK' : 'ACTIVE'
      b.shareRaw = u128Str(POS_OUT, o + 11)
      b.lastExtSupplyRaw = u128Str(POS_OUT, o + 14)
      b.checkpointFeeXRaw = u128Str(POS_OUT, o + 17)
      b.checkpointFeeYRaw = u128Str(POS_OUT, o + 20)
      const ff = Math.round(POS_OUT[o + 23])
      if (ff >= 3) onEmptyCrossed?.(b)
      if (ff > 0) fills.push(mkFill(b, ff === 1 || ff === 3 ? 'BID_FILLED_TO_TOKEN' : 'ASK_FILLED_TO_SOL'))
      curX += b.currentX || 0
      curY += b.currentY || 0
    }
    pos.lastEvaluatedSlot = mSlot
    return {
      skippedStale: false, currentX: curX, currentY: curY, addedFeeX: POS_SUM[3],
      addedFeeY: POS_SUM[4], addedFeeXQuote: POS_SUM[5], addedFeeYQuote: POS_SUM[6], fills,
    }
  }

  let [curX, curY, addFX, addFY, addFXQ, addFYQ] = [0, 0, 0, 0, 0, 0]
  for (const b of pos.bins) {
    const mb = market.binMap.get(b.binId)
    const pq64 = bi(b.priceQ64Raw || mb?.priceQ64Raw || K_Q)
    const [lq64, extSup] = [bi(b.virtualLiquidityQ64), mb ? bi(mb.liquiditySupplyRaw) : 0n]
    const extVQ = mb ? bi(mb.amountYRaw) * K_Q + bi(mb.amountXRaw) * pq64 : 0n
    let sh = bi(b.shareRaw)
    if (mb && sh === 0n && lq64 > 0n && extSup >= minExtSupply && extVQ > 0n) {
      sh = (extSup * lq64) / extVQ
      b.shareRaw = sh.toString()
    }
    if (lq64 > 0n && pq64 > 0n && (mb || b.binId !== market.activeId)) {
      if (b.binId < market.activeId) [b.currentX, b.currentY] = [0, hOf(lq64 / K_Q, dy)]
      else if (b.binId > market.activeId) [b.currentY, b.currentX] = [0, hOf(lq64 / pq64, dx)]
      else {
        const yv = extVQ > 0n ? (lq64 * (bi(mb.amountYRaw) * K_Q)) / extVQ : lq64 / 2n
        b.currentY = hOf(yv / K_Q, dy)
        b.currentX = hOf((lq64 - yv) / pq64, dx)
      }
    }
    if (!sameSlot && mb && lq64 > 0n && extSup >= minExtSupply && extSup > 0n) {
      const prevSup = bi(b.lastExtSupplyRaw)
      if (prevSup < minExtSupply || prevSup <= 0n) {
        b.checkpointFeeXRaw = mb.feeXPerTokenRaw
        b.checkpointFeeYRaw = mb.feeYPerTokenRaw
      } else {
        const effSup = prevSup < extSup ? prevSup : extSup
        const [num, den] = [sh > 0n ? sh : lq64, sh > 0n ? effSup + sh : extVQ > 0n ? extVQ + lq64 : 0n]
        for (const [fgS, ckKey, dec, isX] of [
          [mb.feeXPerTokenRaw, 'checkpointFeeXRaw', dx, true],
          [mb.feeYPerTokenRaw, 'checkpointFeeYRaw', dy, false],
        ]) {
          const dG = calcFeeDelta(bi(fgS), bi(b[ckKey] || fgS))
          if (dG > 0n && den > 0n) {
            const rawF = (effSup * dG * num) / (den << 128n)
            if (rawF > 0n) {
              const fH = hOf(rawF, dec)
              if (isX) [addFX, addFXQ] = [addFX + fH, addFXQ + fH * market.activePrice]
              else [addFY, addFYQ] = [addFY + fH, addFYQ + fH]
              b[ckKey] = fgS
            }
          } else if (dG < 0n) b[ckKey] = fgS
        }
      }
      b.lastExtSupplyRaw = extSup.toString()
    }
    const nowSide = b.binId < market.activeId ? 'BID' : b.binId > market.activeId ? 'ASK' : 'ACTIVE'
    if (!sameSlot && mb && b.lastActiveSide && b.lastActiveSide !== nowSide) {
      if (extSup === 0n && lq64 > 0n &&
        ((prevAid < b.binId && market.activeId > b.binId) || (prevAid > b.binId && market.activeId < b.binId))) {
        onEmptyCrossed?.(b)
      }
      fills.push(mkFill(b, nowSide === 'ASK' ? 'BID_FILLED_TO_TOKEN' : 'ASK_FILLED_TO_SOL'))
    }
    if (!sameSlot) b.lastActiveSide = nowSide
    curX += b.currentX || 0
    curY += b.currentY || 0
  }
  pos.lastEvaluatedSlot = mSlot
  return {
    skippedStale: false, currentX: curX, currentY: curY, addedFeeX: addFX, addedFeeY: addFY,
    addedFeeXQuote: addFXQ, addedFeeYQuote: addFYQ, fills,
  }
}

export function stepStreamingEngine(st, m, inter, {
  sol = 10, initialPrice = m.activePrice, maxLossSol = sol * 0.25, minSolReserve = Math.min(0.05, sol * 0.02),
  maxInventoryRatio = 0.75, minDepthSol = Math.min(2, Math.max(0.1, (m.exitDepthQuote || 0) * 0.5)),
  toxicMarkoutBps, toxicMarkoutMinSamples, mode = 'adaptive', prefix = 'cp', nowMs = Date.now(),
  flowSol = 1.5, flowWindowSeconds = 60, buyImbalance = 0, proxyMarkout = undefined,
} = {}) {
  const feeBps = Math.max(1, Math.min(9999, Math.round(m.feeParams.totalFeeBps)))
  if (!st.ai || (st.recreateOnFee && Math.abs(feeBps - (st.feeBps || 0)) >= 25)) {
    const cfg = {
      binStepBps: m.binStep, anchorPrice: 10 ** (m.decimalsX - m.decimalsY), referencePrice: m.activePrice, feeBps,
      maxLossSol, minSolReserve, maxInventoryRatio,
      maxInventoryTokens: Math.max(100, (sol / Math.max(1e-12, m.activePrice)) * 4),
      minDepthSol, executionDelaySeconds: 0,
    }
    if (toxicMarkoutBps !== undefined) cfg.toxicMarkoutBps = toxicMarkoutBps
    if (toxicMarkoutMinSamples !== undefined) cfg.toxicMarkoutMinSamples = toxicMarkoutMinSamples
    st.ai = Engine.createSession({
      entry: 'sol', pool: m.pool, meme: 0, sol, initialPrice, goal: 'balanced',
      horizonSeconds: 3600, allowDispose: false,
    }, cfg, mode, { streaming: true })
    st.feeBps = feeBps
    st.obsCnt = 0
  }
  const rawSec = Math.floor(nowMs / 1000)
  st.lastSec = rawSec > st.lastSec ? rawSec : st.lastSec + 1
  const tSec = st.lastSec
  st.seq++
  const pBins = m.nearbyBins.filter(b => b.valueInQuote > 1e-8)
    .map(b => ({ id: b.binId, externalLiquiditySol: b.valueInQuote }))
  if (pBins.length) st.ai.push({ type: 'POOL_STATE', id: `${prefix}-ps-${m.slot}-${st.seq}`, t: tSec, bins: pBins })
  const depth = Math.max(0.25, m.exitDepthQuote || 0.5)
  const mktEv = {
    type: 'MARKET', id: `${prefix}-m-${m.slot}-${st.seq}`, t: tSec, pool: m.pool, references: [],
    targetReference: {
      pool: m.pool, price: m.activePrice, depth, basis: 'TARGET_BIN_SNAPSHOT', observedAt: tSec, availableAt: tSec,
    },
    paperTargetMode: true, exitDepth: depth, tokenSafe: true, holderShare: 0.2,
    holderOutflow: 0, buyImbalance, flowSol, flowWindowSeconds,
  }
  if (proxyMarkout !== undefined) mktEv.proxyMarkout = proxyMarkout
  st.ai.push(mktEv)
  st.obsCnt++
  inter.forEach((sw, i) => {
    const [px, isB] = [Math.max(1e-12, m.activePrice), sw.side === 'BUY']
    const qty = Math.max(1e-8, (sw.volumeQuote || 0.01) / px)
    const fee = qty * (m.feeParams.totalFeeBps / 10000) * (1 - (m.feeParams.protocolShare || 500) / 10000)
    st.ai.push({
      type: 'SWAP', id: `${prefix}-sw-${m.slot}-${st.seq}-${i}`, t: tSec, bin: m.activeId,
      side: isB ? 'LP_SELL' : 'LP_BUY', baseQty: qty,
      externalLiquiditySol: Math.max(0.01, m.binMap.get(m.activeId)?.valueInQuote || 1),
      mmFeeX: isB ? 0 : fee, mmFeeY: isB ? fee * px : 0,
    })
  })
  return st.ai.analyze()
}

const gasInQ = (m, g) => (!Number.isFinite(g) || g <= 0) ? 0
  : (!m || m.quoteSymbol === 'SOL') ? g
  : g * (m.mintX === 'So11111111111111111111111111111111111111112' && m.activePrice > 0
    ? m.activePrice : (m.solUsdPrice || 180))

export function createCockpitSession({ initialQuoteCapital = 10, walletAddress = null } = {}) {
  let [pool, openingPrice, initialCap, prevMkt] = [null, null, initialQuoteCapital, null]
  let engSt = { ai: null, seq: 0, lastSec: -1, obsCnt: 0, feeBps: 0 }
  let wallet = { quote: initialQuoteCapital, base: 0, avgEntryPrice: 0, realizedPnlQuote: 0, totalFeesPaidQuote: 0 }
  let [lpPositions, receipts, passiveFills, liveTape, equityCurve] = [[], [], [], [], []]
  let aiLatest = {
    regime: 'WARMING_UP', action: 'WAIT', reason: '等待首个链上价格步进…', feasibleCount: 0,
    totalCandidates: 0, recommendedRange: null, navQuote: initialQuoteCapital, alphaVsHodl: 0, positionOpen: false,
  }
  const zeroEmptyBase = () => { if (wallet.base <= 1e-9) [wallet.base, wallet.avgEntryPrice] = [0, 0] }
  const closeX = (m, pos, bps, w) => buildLpCloseXray({
    market: m, walletAddress: w, positionId: pos.id, lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId, bpsToRemove: bps,
  })
  const reset = (m, next = initialQuoteCapital) => {
    initialCap = Math.max(0.1, Number(next) || 10)
    pool = m?.pool ?? null
    openingPrice = m?.activePrice ?? null
    wallet = { quote: initialCap, base: 0, avgEntryPrice: 0, realizedPnlQuote: 0, totalFeesPaidQuote: 0 }
    lpPositions = []
    receipts = []
    passiveFills = []
    equityCurve = []
    prevMkt = null
    engSt = { ai: null, seq: 0, lastSec: -1, obsCnt: 0, feeBps: 0 }
    if (m) onMarketSnapshot(m)
  }
  const summary = m => {
    const [p, openLps] = [m?.activePrice ?? 0, lpPositions.filter(x => x.status === 'OPEN')]
    const [spotVal, lpVal] = [wallet.base * p, openLps.reduce((s, x) => s + (x.currentValueQuote || 0), 0)]
    const [lpFee, nav] = [openLps.reduce((s, x) => s + x.unclaimedFeeY + x.unclaimedFeeX * p, 0),
      wallet.quote + spotVal + lpVal]
    const unSpot = wallet.base > 0 && wallet.avgEntryPrice > 0 ? wallet.base * (p - wallet.avgEntryPrice) : 0
    return {
      initialCapital: initialCap, quoteSymbol: m?.quoteSymbol ?? 'SOL', walletQuote: wallet.quote,
      walletBase: wallet.base, avgEntryPrice: wallet.avgEntryPrice, spotValueQuote: spotVal,
      unrealizedSpotPnlQuote: unSpot, realizedPnlQuote: wallet.realizedPnlQuote,
      totalFeesPaidQuote: wallet.totalFeesPaidQuote, openLpCount: openLps.length, lpValueQuote: lpVal,
      lpUnclaimedFeeQuote: lpFee, humanNav: nav, humanPnlQuote: nav - initialCap,
      humanPnlPct: ((nav - initialCap) / initialCap) * 100, aiNav: aiLatest.navQuote,
      aiPnlQuote: aiLatest.navQuote - initialCap, hodlNav: initialCap, humanVsAiQuote: nav - aiLatest.navQuote,
    }
  }
  const pushEq = (m, t) => {
    const s = summary(m)
    equityCurve.push({ time: t, slot: m.slot, price: m.activePrice, humanNav: s.humanNav, aiNav: s.aiNav, hodlNav: s.hodlNav })
    if (equityCurve.length > 240) equityCurve.shift()
  }
  const commitTx = (m, type, summaryTxt, feeInQuote, binsCrossed, xray, extra = {}, ret = {}) => {
    receipts.unshift({
      id: `rx-${randomUUID().slice(0, 8)}`, timestamp: Date.now(), slot: m.slot, type, summary: summaryTxt,
      executionPrice: m.activePrice, priceImpactBps: 0, feeInQuote, binsCrossed, xray, ...extra,
    })
    if (receipts.length > 60) receipts.length = 60
    pushEq(m, Date.now())
    return { receipt: receipts[0], ...ret, state: getPublicState(m) }
  }
  function stepAiEngine(m, interSlot) {
    try {
      const vol = interSlot.reduce((s, e) => s + (e.volumeQuote || 0), 0)
      const an = stepStreamingEngine(engSt, m, interSlot, {
        sol: initialCap, initialPrice: openingPrice || m.activePrice, nowMs: m.receivedAt || Date.now(),
        flowSol: Math.max(1.5, vol), flowWindowSeconds: 60,
      })
      const [sn, sel, cands] = [engSt.ai.snapshot(false), an?.selected, an?.candidates ?? []]
      const aiNav = Number.isFinite(sn?.report?.nav) ? sn.report.nav : initialCap
      const ids = sel?.allocation?.length ? sel.allocation.map(b => b.id) : null
      aiLatest = {
        regime: an?.regime ?? 'HEALTHY_RANGE', action: an?.action?.type ?? 'HOLD',
        actionLabel: an?.action?.label ?? an?.action?.type ?? 'HOLD', reason: an?.reason ?? '常态监控中',
        feasibleCount: cands.filter(c => c.feasible).length, totalCandidates: cands.length, navQuote: aiNav,
        alphaVsHodl: aiNav - initialCap, positionOpen: (sn?.state?.bins?.length ?? 0) > 0,
        recommendedRange: ids
          ? { lowerBinId: Math.min(...ids), upperBinId: Math.max(...ids), shape: sel.action?.spec?.shape ?? 'curve' }
          : { lowerBinId: m.activeId - 6, upperBinId: m.activeId + 6, shape: 'curve' },
        topCandidates: cands.filter(c => c.feasible)
          .sort((a, b) => (b.utility ?? -Infinity) - (a.utility ?? -Infinity)).slice(0, 5)
          .map(c => ({ label: c.action?.label || c.action?.type, utility: c.utility, expectedFee: c.expectedFee, cvar: c.cvar })),
      }
    } catch {
      aiLatest = { ...aiLatest, recommendedRange: { lowerBinId: m.activeId - 6, upperBinId: m.activeId + 6, shape: 'curve' } }
    }
  }
  function settleLpPositions(m) {
    for (const pos of lpPositions) {
      if (pos.status !== 'OPEN') continue
      const r = settlePositionBins(pos, m)
      if (r.skippedStale) continue
      const posVal = Math.max(0.01, (r.currentY || 0) + (r.currentX || 0) * m.activePrice)
      const rawQ = r.addedFeeYQuote + r.addedFeeXQuote
      const sc = rawQ > Math.max(0.5, posVal) ? Math.max(0.05 * posVal, 0.005) / rawQ : 1
      pos.unclaimedFeeX += r.addedFeeX * sc
      pos.unclaimedFeeY += r.addedFeeYQuote * sc
      for (const f of r.fills) {
        passiveFills.unshift(f)
        if (passiveFills.length > 40) passiveFills.length = 40
      }
      pos.currentX = r.currentX
      pos.currentY = r.currentY
      pos.inRange = m.activeId >= pos.lowerBinId && m.activeId <= pos.upperBinId
      pos.currentValueQuote = r.currentY + r.currentX * m.activePrice + pos.unclaimedFeeY + pos.unclaimedFeeX * m.activePrice
      pos.pnlQuote = pos.currentValueQuote + pos.claimedFeeQuote - pos.initialValueQuote
    }
  }
  function onMarketSnapshot(m) {
    if (!m) return null
    if (pool && pool !== m.pool) {
      reset(m, initialCap)
      return getPublicState(m)
    }
    if (!pool) [pool, openingPrice] = [m.pool, m.activePrice]
    const isNew = !prevMkt || m.slot > prevMkt.slot
    const inter = isNew ? inferInterSlotActivity(prevMkt, m) : []
    if (inter.length) liveTape = [...inter, ...liveTape].slice(0, 50)
    settleLpPositions(m)
    if (isNew || !engSt.ai) {
      stepAiEngine(m, inter)
      const tail = equityCurve[equityCurve.length - 1]
      if (!tail || tail.slot !== m.slot) pushEq(m, m.receivedAt)
    }
    prevMkt = m
    return getPublicState(m)
  }
  const addBaseCost = (qty, px) => {
    const c = wallet.base * wallet.avgEntryPrice
    wallet.base += qty
    wallet.avgEntryPrice = wallet.base > 0 ? (c + qty * px) / wallet.base : 0
  }
  function executeSpot(m, { side, amountIn, slippageBps = 50, traderWallet = walletAddress }) {
    const q = quoteSpotSwap(m, { side, amountIn, slippageBps, walletAddress: traderWallet })
    if (!q.feasible) throw new Error(q.reason || '模拟报价不可行')
    const gasQ = gasInQ(m, q.xray.estimatedNetworkFeeSol)
    if (side === 'BUY') {
      if (q.amountInUsed + gasQ > wallet.quote + 1e-9) throw new Error(`虚拟 ${m.quoteSymbol} 余额不足`)
      const c = wallet.base * wallet.avgEntryPrice + q.amountInUsed
      wallet.quote = Math.max(0, wallet.quote - q.amountInUsed - gasQ)
      wallet.base += q.amountOut
      wallet.avgEntryPrice = wallet.base > 0 ? c / wallet.base : 0
    } else {
      if (q.amountInUsed > wallet.base + 1e-9) throw new Error('虚拟代币持仓不足')
      if (wallet.quote + q.amountOut < gasQ - 1e-9) throw new Error('虚拟网络费不足')
      wallet.realizedPnlQuote += q.amountOut - q.amountInUsed * wallet.avgEntryPrice
      wallet.base = Math.max(0, wallet.base - q.amountInUsed)
      wallet.quote = Math.max(0, wallet.quote + q.amountOut - gasQ)
      zeroEmptyBase()
    }
    wallet.totalFeesPaidQuote += q.feeInQuote + gasQ
    return commitTx(m, side === 'BUY' ? 'SPOT_BUY' : 'SPOT_SELL', `${side} ${q.amountOut.toFixed(4)}`,
      q.feeInQuote + gasQ, q.binsCrossed, q.xray,
      { executionPrice: q.executionPrice, priceImpactBps: q.priceImpactBps, sweptBins: q.sweptBins })
  }
  function executeLpOpen(m, params) {
    const q = quoteLpDeposit(m, { ...params, walletAddress: params.traderWallet ?? walletAddress })
    if (!q.feasible) throw new Error(q.reason || 'LP 区间挂单不可行')
    const [gasQ, sw] = [gasInQ(m, q.xray.estimatedNetworkFeeSol), q.autoSwapQuote]
    const [rQ, rT] = [q.deployedY + (sw?.swappedSol ?? 0) + gasQ - (sw?.receivedSol ?? 0),
      q.deployedX + (sw?.swappedToken ?? 0) - (sw?.receivedToken ?? 0)]
    const [qNeed, tNeed] = [Math.max(0, rQ), Math.max(0, rT)]
    if (qNeed > wallet.quote + 1e-9) throw new Error(`虚拟 ${m.quoteSymbol} 余额不足`)
    if (tNeed > wallet.base + 1e-6) throw new Error('虚拟代币余额不足')
    if (sw?.side === 'SELL' && (sw?.swappedToken ?? 0) > 0) {
      wallet.realizedPnlQuote += (sw.receivedSol ?? 0) - sw.swappedToken * wallet.avgEntryPrice
    }
    wallet.quote = Math.max(0, wallet.quote - qNeed + Math.max(0, -rQ))
    wallet.base = Math.max(0, wallet.base - tNeed + Math.max(0, -rT))
    zeroEmptyBase()
    wallet.totalFeesPaidQuote += gasQ + (sw?.feeInQuote ?? 0)
    const [posId, rows] = [`lp-${randomUUID().slice(0, 8)}`, q.bins.map(b => (b.toJSON ? b.toJSON() : { ...b }))]
    const xray = buildLpOpenXray({
      market: m, walletAddress: params.traderWallet ?? walletAddress, positionId: posId, shape: q.shape,
      lowerBinId: q.lowerBinId, upperBinId: q.upperBinId, amountXRaw: q.amountXRaw, amountYRaw: q.amountYRaw,
      binRows: rows, slippageBps: params.slippageBps ?? 100,
    })
    const pos = {
      id: posId, positionPubkey: xray.positionPubkey, openedAt: Date.now(), openedSlot: m.slot, status: 'OPEN',
      shape: q.shape, lowerBinId: q.lowerBinId, upperBinId: q.upperBinId, binCount: q.binCount,
      initialX: q.deployedX, initialY: q.deployedY, initialValueQuote: q.deployedValueQuote + (sw?.feeInQuote ?? 0),
      currentX: q.deployedX, currentY: q.deployedY, currentValueQuote: q.deployedValueQuote,
      unclaimedFeeX: 0, unclaimedFeeY: 0, claimedFeeQuote: 0, pnlQuote: -(sw?.feeInQuote ?? 0),
      inRange: m.activeId >= q.lowerBinId && m.activeId <= q.upperBinId,
      bins: rows.map(b => ({ ...b, currentX: b.xHuman, currentY: b.yHuman })),
    }
    lpPositions.unshift(pos)
    settleLpPositions(m)
    return commitTx(m, 'LP_OPEN', `LP [${q.lowerBinId}~${q.upperBinId}]`, gasQ + (sw?.feeInQuote ?? 0), q.binCount,
      xray, { priceImpactBps: sw?.priceImpactBps ?? 0 }, { position: pos })
  }
  const openPosOrThrow = id => {
    const pos = lpPositions.find(p => p.id === id && p.status === 'OPEN')
    if (!pos) throw new Error('未找到对应的活跃模拟 LP 仓位')
    return pos
  }
  function executeLpClose(m, { positionId, fraction = 1, autoSellToken = false, traderWallet = walletAddress }) {
    const pos = openPosOrThrow(positionId)
    settleLpPositions(m)
    const frac = Math.max(0.1, Math.min(1, Number(fraction) || 1))
    const bps = Math.round(frac * 10000)
    const [wdX, wdY, xray] = [pos.currentX * frac + pos.unclaimedFeeX,
      pos.currentY * frac + pos.unclaimedFeeY, closeX(m, pos, bps, traderWallet)]
    const gasQ = gasInQ(m, xray.estimatedNetworkFeeSol)
    pos.claimedFeeQuote += pos.unclaimedFeeY + pos.unclaimedFeeX * m.activePrice
    pos.unclaimedFeeX = 0
    pos.unclaimedFeeY = 0
    let [soldQ, swFee, swGas] = [0, 0, 0]
    if (wdX > 0) {
      const sq = autoSellToken
        ? quoteSpotSwap(m, { side: 'SELL', amountIn: wdX, slippageBps: 100, walletAddress: traderWallet }) : null
      if (sq?.feasible) {
        [soldQ, swGas] = [sq.amountOut, gasInQ(m, sq.xray.estimatedNetworkFeeSol)]
        swFee = sq.feeInQuote + swGas
        if (sq.unfilledIn > 0) wallet.base += sq.unfilledIn
      } else addBaseCost(wdX, m.activePrice)
    }
    wallet.quote = Math.max(0, wallet.quote + wdY + soldQ - gasQ - swGas)
    wallet.totalFeesPaidQuote += gasQ + swFee
    if (bps >= 10000) {
      Object.assign(pos, { status: 'CLOSED', closedAt: Date.now(), currentX: 0, currentY: 0, currentValueQuote: 0 })
    } else {
      const keep = 1 - frac
      pos.initialValueQuote *= keep
      pos.initialX *= keep
      pos.initialY *= keep
      for (const b of pos.bins) {
        b.shareRaw = ((bi(b.shareRaw) * BigInt(10000 - bps)) / 10000n).toString()
        b.virtualLiquidityQ64 = ((bi(b.virtualLiquidityQ64) * BigInt(10000 - bps)) / 10000n).toString()
        b.xHuman *= keep
        b.yHuman *= keep
        b.currentX *= keep
        b.currentY *= keep
      }
      settleLpPositions(m)
    }
    const label = bps >= 10000 ? 'CLOSE' : 'REDUCE'
    return commitTx(m, `LP_${label}`, `LP ${label}`, gasQ, pos.binCount, xray)
  }
  function executeLpClaim(m, { positionId, traderWallet = walletAddress }) {
    const pos = openPosOrThrow(positionId)
    settleLpPositions(m)
    const [feeX, feeY] = [pos.unclaimedFeeX, pos.unclaimedFeeY]
    const feeVal = feeY + feeX * m.activePrice
    if (feeVal <= 0) throw new Error('当前仓位暂无待领取的累积手续费')
    const xray = closeX(m, pos, 0, traderWallet)
    const gasQ = gasInQ(m, xray.estimatedNetworkFeeSol)
    wallet.quote = Math.max(0, wallet.quote + feeY - gasQ)
    wallet.totalFeesPaidQuote += gasQ
    if (feeX > 0) addBaseCost(feeX, m.activePrice)
    pos.claimedFeeQuote += feeVal
    pos.unclaimedFeeX = 0
    pos.unclaimedFeeY = 0
    return commitTx(m, 'LP_CLAIM', `CLAIM +${feeVal.toFixed(6)}`, gasQ, 0, xray)
  }
  const getPublicState = m => ({
    pool: m?.pool ?? pool, portfolio: summary(m), openPositions: lpPositions.filter(p => p.status === 'OPEN'),
    closedPositions: lpPositions.filter(p => p.status === 'CLOSED').slice(0, 15), receipts: receipts.slice(0, 30),
    passiveFills: passiveFills.slice(0, 20), liveTape: liveTape.slice(0, 30), aiCopilot: aiLatest, equityCurve,
  })
  return {
    reset, onMarketSnapshot, executeSpot, executeLpOpen, executeLpClose, executeLpClaim,
    getPublicState, getSnapshot: getPublicState,
  }
}
