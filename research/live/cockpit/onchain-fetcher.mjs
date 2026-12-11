// Direct on-chain Solana RPC fetcher, Token-2022 inspector & zero-copy BinArray decoder
import { readFile } from 'node:fs/promises'
import anchor from '@coral-xyz/anchor'
import { PublicKey } from '@solana/web3.js'
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackMint, getTransferFeeConfig,
  getTransferHook, getPermanentDelegate, getNonTransferable,
} from '@solana/spl-token'
import { createReadRpc } from '../rpc-read.mjs'
import * as sdkRt from '../sdk-runtime.mjs'
import { PROGRAM } from '../inspect-pool.mjs'
import { IntegerKernel as K } from '../../integer.mjs'
import * as simCore from './simulator-core.mjs'

const { deriveBinArray, deriveBinArrayBitmapExtension } = sdkRt
const sdk = sdkRt.default
const {
  buildMarketBase, decodeFeeParams, finalizeMarketState, nativeCore, q64ToHumanPrice,
  rawToHuman, resolveQuoteSymbol, writeU128Triple, writeU64Pair,
} = simCore
const BN = anchor.BN
const [CL_STR, T22_STR, Q64_F] = [TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58(), Number(K.Q)]
const BA_DISC = Buffer.from(sdk.IDL.accounts.find(a => a.name === 'BinArray').discriminator)
const [DEF_LO, DEF_HI, HDR] = [BA_DISC.readUInt32LE(0), BA_DISC.readUInt32LE(4), new Float64Array(3)]
const P10 = Array.from({ length: 19 }, (_, i) => 10 ** i)
const CANON = new Map([
  ['So11111111111111111111111111111111111111112', { decimals: 9, tokenProgramId: CL_STR }],
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', { decimals: 6, tokenProgramId: CL_STR }],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', { decimals: 6, tokenProgramId: CL_STR }],
])
const ERR_CODE = {
  INVALID_BIN_ARRAY_SIZE: -1, INVALID_BIN_ARRAY_DISC: -2, UNSUPPORTED_BIN_ARRAY_VERSION: -3,
  BIN_ARRAY_LB_PAIR_MISMATCH: -4, BIN_ARRAY_INDEX_MISMATCH: -5,
}
const u128 = (b, o) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n)
const toBytes = v => (!v ? null : v instanceof PublicKey ? v.toBytes()
  : typeof v === 'string' ? new PublicKey(v).toBytes() : v.length === 32 ? v : null)
const setB = (m, k, v, lim) => {
  if (m.has(k)) m.delete(k)
  m.set(k, v)
  while (m.size > lim) m.delete(m.keys().next().value)
}
const safeTry = (fn, fb) => { try { return fn() } catch { return fb } }

class BinArrayView {
  #b
  #bins = null
  #lb = null
  constructor(b, index, version) {
    this.#b = b
    this.index = index
    this.version = version
  }
  get lb_pair() { return this.#lb || (this.#lb = new PublicKey(this.#b.subarray(24, 56))) }
  binAt(i) {
    const [o, b] = [56 + i * 144, this.#b]
    return {
      amount_x: b.readBigUInt64LE(o), amount_y: b.readBigUInt64LE(o + 8), price: u128(b, o + 16),
      liquidity_supply: u128(b, o + 32), fee_amount_x_per_token_stored: u128(b, o + 80),
      fee_amount_y_per_token_stored: u128(b, o + 96),
    }
  }
  get bins() { return this.#bins || (this.#bins = Array.from({ length: 70 }, (_, i) => this.binAt(i))) }
}

export function decodeBinArrayFast(buf, dLoOrOpts = DEF_LO, dHi = DEF_HI, opts = {}) {
  const isObj = typeof dLoOrOpts === 'object' && dLoOrOpts !== null
  const cfg = isObj ? dLoOrOpts : opts
  const [dLo, dh] = [isObj ? (cfg.discLo ?? DEF_LO) : dLoOrOpts, isObj ? (cfg.discHi ?? DEF_HI) : dHi]
  const [expLb, expIdx] = [toBytes(cfg.expectedLbPair), cfg.expectedIndex ?? null]
  if (!Buffer.isBuffer(buf) || buf.length !== 10136) throw new Error('INVALID_BIN_ARRAY_SIZE')
  if (nativeCore && dLo === DEF_LO && dh === DEF_HI) {
    nativeCore.decodeBinArray(buf, expLb, expIdx, HDR, null)
    return new BinArrayView(buf, HDR[0], HDR[1])
  }
  if (buf.readUInt32LE(0) !== dLo || buf.readUInt32LE(4) !== dh) throw new Error('INVALID_BIN_ARRAY_DISC')
  const ver = buf[16]
  if (ver !== 2 && ver !== 3) throw new Error('UNSUPPORTED_BIN_ARRAY_VERSION')
  if (expLb && Buffer.compare(buf.subarray(24, 56), expLb) !== 0) throw new Error('BIN_ARRAY_LB_PAIR_MISMATCH')
  const idx = Number(buf.readBigInt64LE(8))
  if (expIdx != null && idx !== Number(expIdx)) throw new Error('BIN_ARRAY_INDEX_MISMATCH')
  return new BinArrayView(buf, idx, ver)
}

export function decodeBinArraysBatch(bufs, a1 = {}, a2 = null, a3 = null, a4 = null, a5 = 6, a6 = 9) {
  const pos = a3 instanceof Float64Array
  const [expLb, expIdx] = [pos ? a1 : (a1.expectedLbPairs ?? null), pos ? a2 : (a1.expectedIndices ?? null)]
  const [outB, outM] = [pos ? a3 : (a1.outBinsF64 || new Float64Array(bufs.length * 70 * 20)),
    pos ? a4 : (a1.outMetaI32 || new Int32Array(bufs.length * 3))]
  const [dx, dy] = [pos ? a5 : (a1.decimalsX ?? 6), pos ? a6 : (a1.decimalsY ?? 9)]
  let okCount = 0
  if (nativeCore) {
    okCount = nativeCore.decodeBinArraysBatch(bufs, expLb, expIdx, outB, outM, dx, dy)
  } else {
    const validDec = Number.isInteger(dx) && Number.isInteger(dy) && dx >= 0 && dx <= 18 && dy >= 0 && dy <= 18
    const sp = validDec ? 10 ** (dx - dy) : 0
    for (let i = 0; i < bufs.length; i++) {
      const buf = bufs[i]
      if (!Buffer.isBuffer(buf)) {
        outM[i * 3] = -6
        continue
      }
      const lb = expLb ? (expLb.length === 32 ? expLb : expLb.subarray(i * 32, (i + 1) * 32)) : null
      let ba
      try {
        ba = decodeBinArrayFast(buf, {
          expectedLbPair: lb?.length === 32 ? lb : null,
          expectedIndex: expIdx && i < expIdx.length ? expIdx[i] : null,
        })
      } catch (e) {
        outM[i * 3] = ERR_CODE[e?.message] || -1
        continue
      }
      outM[i * 3] = 0
      outM[i * 3 + 1] = ba.index
      outM[i * 3 + 2] = ba.version
      for (let j = 0; j < 70; j++) {
        const [b, d] = [ba.binAt(j), (i * 70 + j) * 20]
        outB[d] = ba.index * 70 + j
        outB[d + 1] = validDec ? (Number(b.price) / Q64_F) * sp : 0
        outB[d + 2] = validDec ? Number(b.amount_x) / P10[dx] : 0
        outB[d + 3] = validDec ? Number(b.amount_y) / P10[dy] : 0
        writeU64Pair(outB, d + 4, b.amount_x)
        writeU64Pair(outB, d + 6, b.amount_y)
        writeU128Triple(outB, d + 8, b.price)
        writeU128Triple(outB, d + 11, b.liquidity_supply)
        writeU128Triple(outB, d + 14, b.fee_amount_x_per_token_stored)
        writeU128Triple(outB, d + 17, b.fee_amount_y_per_token_stored)
      }
      okCount++
    }
  }
  return pos ? okCount : { okCount, outBinsF64: outB, outMetaI32: outM }
}

export function createDirectOnChainFetcher({
  idlPath, rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  fetcher = fetch, concurrency = 3, spacingMs = 150, timeoutMs = 7500, onDiagnostic = () => {},
} = {}) {
  let [coder, lanes, cur, reqId, discLo, discHi] = [null, null, 0, 1, DEF_LO, DEF_HI]
  const [cache, inFlight, hints, mints, bad, pdas] = [
    new Map(), new Map(), new Map(), new Map(CANON), new Map(), new Map(),
  ]

  async function ensureInit() {
    if (!coder) {
      let idl = null
      if (idlPath) {
        try { idl = JSON.parse(await readFile(idlPath, 'utf8')) } catch (e) { if (e?.code !== 'ENOENT') throw e }
      }
      const eff = idl || sdk.IDL
      coder = new anchor.BorshAccountsCoder(eff)
      const d = eff.accounts?.find(a => a.name === 'BinArray')?.discriminator
      if (d?.length >= 8) {
        const b = Buffer.from(d)
        discLo = b.readUInt32LE(0)
        discHi = b.readUInt32LE(4)
      }
    }
    if (!lanes) {
      const to = Math.max(1000, Math.min(30000, Math.round(Number(timeoutMs) || 7500)))
      const sp = Math.max(0, Math.min(5000, Math.round(Number(spacingMs) || 150)))
      const n = Math.max(1, Math.min(6, Math.round(Number(concurrency) || 3)))
      lanes = Array.from({ length: n }, () => createReadRpc(rpcUrl, {
        fetcher, timeoutMs: to, totalMs: Math.min(60000, to * 2 + 2000),
        maxAttempts: 2, spacingMs: sp, maxBytes: 16 << 20, grant: null,
      }))
    }
  }

  const rpc = r => lanes[cur++ % lanes.length](r)
  const decRec = r => (!r || r.data?.[1] !== 'base64' || !r.data?.[0]) ? null : {
    data: Buffer.from(r.data[0], 'base64'), owner: new PublicKey(r.owner),
    executable: Boolean(r.executable), lamports: r.lamports ?? 0,
  }
  function parseLbPair(rec, nowSec = Math.floor(Date.now() / 1000)) {
    if (!rec || rec.executable || !rec.owner.equals(PROGRAM)) throw new Error('POOL_ACCOUNT_MISSING_OR_NOT_DLMM')
    const pair = coder.decode('LbPair', rec.data)
    const [activeId, binStep] = [Number(pair.active_id), Number(pair.bin_step)]
    const feeParams = decodeFeeParams(pair, binStep, activeId, nowSec)
    return {
      activeId, binStep, oracle: feeParams.oracle, feeParams,
      mintX: new PublicKey(pair.token_x_mint).toBase58(), mintY: new PublicKey(pair.token_y_mint).toBase58(),
      vaultX: new PublicKey(pair.reserve_x).toBase58(), vaultY: new PublicKey(pair.reserve_y).toBase58(),
    }
  }
  const nearbyArrays = (pk, cIdx) => Array.from({ length: 5 }, (_, k) => {
    const [idx, ck] = [cIdx + k - 2, `${pk.toBase58()}:${cIdx + k - 2}`]
    let a = pdas.get(ck)
    if (!a) {
      a = deriveBinArray(pk, new BN(idx), PROGRAM)[0].toBase58()
      setB(pdas, ck, a, 1024)
    }
    return { index: idx, address: a }
  })

  function cacheMint(mStr, rec, fbDec) {
    if (mints.has(mStr)) return mints.get(mStr)
    if (!rec) return { decimals: fbDec, tokenProgramId: CL_STR, transferFeeBps: 0, maxTransferFeeRaw: '0' }
    const is22 = rec.owner.equals(TOKEN_2022_PROGRAM_ID)
    return safeTry(() => {
      const u = unpackMint(new PublicKey(mStr), rec, is22 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID)
      const ext = (fn, fb) => (is22 ? safeTry(() => fn(u), fb) : fb)
      const [t, hk, pd] = [ext(getTransferFeeConfig, null), ext(getTransferHook, null), ext(getPermanentDelegate, null)]
      const tfcInfo = t ? {
        olderBps: Math.max(0, Number(t.olderTransferFee?.transferFeeBasisPoints ?? 0) || 0),
        olderMax: String(t.olderTransferFee?.maximumFee ?? 0n), newerEpoch: BigInt(t.newerTransferFee?.epoch ?? 0n),
        newerBps: Math.max(0, Number(t.newerTransferFee?.transferFeeBasisPoints ?? 0) || 0),
        newerMax: String(t.newerTransferFee?.maximumFee ?? 0n),
      } : null
      const meta = {
        decimals: u.decimals, tokenProgramId: is22 ? T22_STR : CL_STR, tfcInfo,
        hasTransferHook: Boolean(hk?.programId && !hk.programId.equals(PublicKey.default)),
        hasPermanentDelegate: Boolean(pd?.delegate && !pd.delegate.equals(PublicKey.default)),
        isNonTransferable: ext(x => Boolean(getNonTransferable(x)), false),
      }
      setB(mints, mStr, meta, 512)
      return meta
    }, { decimals: fbDec, tokenProgramId: is22 ? T22_STR : CL_STR, transferFeeBps: 0, maxTransferFeeRaw: '0' })
  }

  const feeAtEpoch = (m, ep) => (!m.tfcInfo ? { bps: m.transferFeeBps || 0, maxRaw: m.maxTransferFeeRaw || '0' }
    : BigInt(ep) >= m.tfcInfo.newerEpoch ? { bps: m.tfcInfo.newerBps, maxRaw: m.tfcInfo.newerMax }
    : { bps: m.tfcInfo.olderBps, maxRaw: m.tfcInfo.olderMax })

  function primePoolHint(pool, info = {}) {
    if (!pool || hints.has(pool)) return
    const [px, bs] = [Number(info.currentPrice), Number(info.binStep)]
    const [sc, step] = [px * 10 ** ((info.decimalsY ?? 9) - (info.decimalsX ?? 6)), 1 + bs / 10000]
    const aid = px > 0 && bs > 0 && sc > 0 && step > 1 ? Math.round(Math.log(sc) / Math.log(step)) : null
    if (info.mintX && info.mintY && Number.isSafeInteger(aid) && Math.abs(aid) < 0x7fff0) {
      setB(hints, pool, {
        mintX: info.mintX, mintY: info.mintY, decimalsXHint: info.decimalsX ?? 6,
        decimalsYHint: info.decimalsY ?? 9, centerIdx: Math.floor(aid / 70),
      }, 256)
    }
  }

  async function fetchMulti(addrs) {
    const uniq = [...new Set(addrs.filter(Boolean))]
    const map = new Map()
    if (!uniq.length) return { map, slot: 0, calls: 0 }
    const chunks = Array.from({ length: Math.ceil(uniq.length / 100) }, (_, i) => uniq.slice(i * 100, (i + 1) * 100))
    const settled = await Promise.allSettled(chunks.map(c => rpc({
      jsonrpc: '2.0', id: reqId++, method: 'getMultipleAccounts',
      params: [c, { encoding: 'base64', commitment: 'confirmed' }],
    })))
    let [maxSlot, firstErr, ok] = [0, null, 0]
    settled.forEach((s, ci) => {
      if (s.status !== 'fulfilled') {
        if (!firstErr) firstErr = s.reason
        return
      }
      ok++
      const r = s.value
      maxSlot = Math.max(maxSlot, r.payload?.result?.context?.slot ?? 0)
      chunks[ci].forEach((a, i) => map.set(a, decRec(r.payload?.result?.value?.[i])))
    })
    if (ok === 0 && firstErr) throw firstErr
    return { map, slot: maxSlot, calls: chunks.length }
  }

  function buildMarket(pool, parsed, specs, extAddr, accMap, slot, now) {
    const [prev, hint, pBytes] = [cache.get(pool), hints.get(pool), new PublicKey(pool).toBytes()]
    const [mX, mY] = [cacheMint(parsed.mintX, accMap.get(parsed.mintX), hint?.decimalsXHint ?? 6),
      cacheMint(parsed.mintY, accMap.get(parsed.mintY), hint?.decimalsYHint ?? 9)]
    const ep = Math.floor(Math.max(0, Number(slot) || 0) / 432000)
    const [fx, fy] = [feeAtEpoch(mX, ep), feeAtEpoch(mY, ep)]
    const [dx, dy, qSym] = [mX.decimals, mY.decimals, resolveQuoteSymbol(parsed.mintY, mY.decimals)]
    const { activeId: aid, binStep: bs, feeParams: fp } = parsed
    const [binMap, sB] = [new Map(), BigInt(bs)]
    let [totX, totY] = [0n, 0n]
    for (const sp of specs) {
      const rec = accMap.get(sp.address)
      if (!rec || rec.executable || !rec.owner.equals(PROGRAM)) continue
      let ba
      try { ba = decodeBinArrayFast(rec.data, discLo, discHi, { expectedLbPair: pBytes, expectedIndex: sp.index }) }
      catch { continue }
      for (let j = 0; j < 70; j++) {
        const [b, bid] = [ba.binAt(j), sp.index * 70 + j]
        const [ax, ay] = [b.amount_x, b.amount_y]
        const pq = (b.price > 0n ? b.price : K.qPrice(bid, sB)).toString()
        const [px, xH, yH] = [q64ToHumanPrice(pq, dx, dy), ax > 0n ? rawToHuman(ax, dx) : 0,
          ay > 0n ? rawToHuman(ay, dy) : 0]
        totX += ax
        totY += ay
        binMap.set(bid, {
          binId: bid, priceQ64Raw: pq, price: px, amountXRaw: ax.toString(), amountYRaw: ay.toString(),
          xHuman: xH, yHuman: yH, valueInQuote: yH + xH * px, liquiditySupplyRaw: b.liquidity_supply.toString(),
          feeXPerTokenRaw: b.fee_amount_x_per_token_stored.toString(),
          feeYPerTokenRaw: b.fee_amount_y_per_token_stored.toString(),
        })
      }
    }
    const extRec = extAddr ? accMap.get(extAddr) : null
    const mkt = finalizeMarketState(buildMarketBase({
      pool, sequence: (prev?.market?.sequence ?? 0) + 1, slot, rawHash: `rpc-slot-${slot}`, receivedAt: now,
      ageSeconds: 0, captureSource: 'mainnet-rpc-direct', mintX: parsed.mintX, mintY: parsed.mintY,
      vaultX: parsed.vaultX, vaultY: parsed.vaultY, bitmapExtensionAddress: extAddr,
      bitmapExtensionExists: Boolean(extRec?.owner.equals(PROGRAM)), decimalsX: dx, decimalsY: dy,
      quoteSymbol: qSym, binStep: bs, activeId: aid, oracle: parsed.oracle, feeParams: fp, recentChainTxs: [],
    }, { ...mX, tokenProgram: mX.tokenProgramId, transferFeeBps: fx.bps, maximumFee: fx.maxRaw },
    { ...mY, tokenProgram: mY.tokenProgramId, transferFeeBps: fy.bps, maximumFee: fy.maxRaw }), binMap, totX, totY)
    setB(cache, pool, { fetchedAt: now, market: mkt }, 64)
    return mkt
  }

  async function fetchBatchLiveSnapshots(specs, { maxAgeMs = 20000 } = {}) {
    const [now0, out, todo, waits] = [Date.now(), new Map(), [], []]
    for (const it of Array.isArray(specs) ? specs : [...specs]) {
      const p = typeof it === 'string' ? it : it?.pool
      if (!p) continue
      const [cap, hit] = [typeof it === 'object' && Number.isFinite(it?.maxAgeMs) ? it.maxAgeMs : maxAgeMs, cache.get(p)]
      if (hit && now0 - hit.fetchedAt <= cap) {
        hit.market.ageSeconds = Math.max(0, Math.round((now0 - hit.fetchedAt) / 1000))
        out.set(p, hit.market)
        continue
      }
      if (now0 - (bad.get(p) || 0) < 30000) continue
      if (inFlight.has(p)) {
        waits.push(inFlight.get(p).then(m => m && out.set(p, m)))
        continue
      }
      todo.push(p)
    }
    if (!todo.length) {
      if (waits.length) await Promise.allSettled(waits)
      return out
    }
    let resB
    const prom = new Promise(r => { resB = r })
    for (const p of todo) inFlight.set(p, prom.then(m => m.get(p) ?? cache.get(p)?.market ?? null))
    const [t0, resMap] = [Date.now(), new Map()]
    try {
      await ensureInit()
      const [p1A, plans] = [[], new Map()]
      for (const p of todo) {
        try {
          const [pk, h] = [new PublicKey(p), hints.get(p)]
          p1A.push(p)
          if (h && Number.isInteger(h.centerIdx)) {
            const bas = nearbyArrays(pk, h.centerIdx)
            const ext = bas.some(a => a.index < -512 || a.index > 511)
              ? deriveBinArrayBitmapExtension(pk, PROGRAM)[0].toBase58() : null
            bas.forEach(a => p1A.push(a.address))
            if (ext) p1A.push(ext)
            if (h.mintX && !mints.has(h.mintX)) p1A.push(h.mintX)
            if (h.mintY && !mints.has(h.mintY)) p1A.push(h.mintY)
            plans.set(p, { pk, bas, ext })
          } else plans.set(p, { pk, bas: null, ext: null })
        } catch (e) { onDiagnostic({ type: 'RPC_SNAPSHOT_ERR', pool: p, error: e?.message || 'INVALID_POOL_PUBKEY' }) }
      }
      const p1 = await fetchMulti(p1A)
      const [accMap, p2A, parsedMap] = [p1.map, [], new Map()]
      let [calls, slot] = [p1.calls, p1.slot]
      for (const [p, pl] of plans) {
        try {
          const par = parseLbPair(accMap.get(p))
          parsedMap.set(p, par)
          const [tc, ph] = [Math.floor(par.activeId / 70), hints.get(p)]
          setB(hints, p, {
            mintX: par.mintX, mintY: par.mintY, vaultX: par.vaultX, vaultY: par.vaultY,
            decimalsXHint: ph?.decimalsXHint ?? 6, decimalsYHint: ph?.decimalsYHint ?? 9, centerIdx: tc,
          }, 256)
          if (!mints.has(par.mintX) && !accMap.has(par.mintX)) p2A.push(par.mintX)
          if (!mints.has(par.mintY) && !accMap.has(par.mintY)) p2A.push(par.mintY)
          if (!pl.bas || Math.abs(tc - pl.bas[2].index) > 1) {
            pl.bas = nearbyArrays(pl.pk, tc)
            p2A.push(p)
            pl.refetch = true
            pl.bas.forEach(a => { if (!accMap.has(a.address)) p2A.push(a.address) })
          }
          if (pl.bas.some(a => a.index < -512 || a.index > 511) && !pl.ext) {
            pl.ext = deriveBinArrayBitmapExtension(pl.pk, PROGRAM)[0].toBase58()
            if (!accMap.has(pl.ext)) p2A.push(pl.ext)
          }
        } catch (e) {
          onDiagnostic({ type: 'RPC_SNAPSHOT_ERR', pool: p, error: e.message || 'POOL_DECODE_FAILED' })
          if (e?.message === 'POOL_ACCOUNT_MISSING_OR_NOT_DLMM') setB(bad, p, Date.now(), 256)
          const st = cache.get(p)?.market
          if (st) [resMap.set(p, st), out.set(p, st)]
        }
      }
      if (p2A.length) {
        const p2 = await fetchMulti(p2A)
        calls += p2.calls
        slot = Math.max(slot, p2.slot)
        p2.map.forEach((v, k) => accMap.set(k, v))
        plans.forEach((pl, p) => {
          if (pl.refetch && p2.map.has(p)) try { parsedMap.set(p, parseLbPair(p2.map.get(p))) } catch {}
        })
      }
      const now = Date.now()
      for (const [p, par] of parsedMap) {
        try {
          const mkt = buildMarket(p, par, plans.get(p).bas, plans.get(p).ext, accMap, slot, now)
          resMap.set(p, mkt)
          out.set(p, mkt)
        } catch (e) { onDiagnostic({ type: 'RPC_SNAPSHOT_ERR', pool: p, error: e?.message || 'BUILD_FAIL' }) }
      }
      onDiagnostic({
        type: todo.length > 1 ? 'RPC_BATCH_SNAPSHOT_OK' : 'RPC_SNAPSHOT_OK',
        poolCount: resMap.size, rpcCalls: calls, slot, durationMs: now - t0,
      })
    } catch (e) {
      onDiagnostic({ type: 'RPC_SNAPSHOT_ERR', pool: todo[0], error: e.message || 'RPC_FETCH_FAILED' })
      todo.forEach(p => {
        const h = cache.get(p)
        if (h) [resMap.set(p, h.market), out.set(p, h.market)]
      })
    } finally {
      resB(resMap)
      todo.forEach(p => inFlight.delete(p))
    }
    if (waits.length) await Promise.allSettled(waits)
    return out
  }

  return {
    fetchLiveSnapshot: async (pool, opts = {}) =>
      (await fetchBatchLiveSnapshots([{ pool, ...opts }], opts)).get(pool) ?? cache.get(pool)?.market ?? null,
    fetchBatchLiveSnapshots, primePoolHint,
    getCached: p => {
      const h = cache.get(p)
      if (!h) return null
      h.market.ageSeconds = Math.max(0, Math.round((Date.now() - h.fetchedAt) / 1000))
      return h.market
    },
  }
}
