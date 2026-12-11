// Intercepted Solana V0 transaction X-Ray & Meteora DLMM instruction serializer
import { createHash } from 'node:crypto'
import anchor from '@coral-xyz/anchor'
import bs58 from 'bs58'
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js'
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token'
import * as sdkRt from '../sdk-runtime.mjs'
import { PROGRAM } from '../inspect-pool.mjs'

const { deriveBinArray, deriveBinArrayBitmapExtension, deriveEventAuthority, toWeightDistribution } = sdkRt
const BN = anchor.BN
const COMPUTE_PROGRAM_ID = ComputeBudgetProgram.programId.toBase58()
const MEMO_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const EVENT_AUTH = deriveEventAuthority(PROGRAM)[0]
const [T22_STR, CL_STR] = [TOKEN_2022_PROGRAM_ID.toBase58(), TOKEN_PROGRAM_ID.toBase58()]
const VALID_SHAPES = new Set(['spot', 'curve', 'bid_ask', 'hybrid'])
export const DLMM_PROGRAM_ID = PROGRAM.toBase58()
const sha = b => createHash('sha256').update(b).digest()
const DISC = Object.freeze(Object.fromEntries([
  'swap', 'swap2', 'initialize_position', 'add_liquidity_by_weight', 'add_liquidity_by_weight2',
  'remove_liquidity_by_range', 'remove_liquidity_by_range2', 'claim_fee', 'claim_fee2', 'close_position',
].map(n => [n, sha(`global:${n}`).subarray(0, 8)])))
const curvePk = s => Keypair.fromSeed(sha(s).subarray(0, 32)).publicKey
const DEF_W = curvePk('shadow-cockpit:dry-run-trader:v1')
export const SIM_WALLET_PUBKEY = DEF_W.toBase58()
const DEF_RES = Object.freeze({ pubkey: DEF_W, source: 'SHADOW_EPHEMERAL_PUBKEY' })
const C = new Map()
const memo = (k, fn) => {
  if (C.has(k)) return C.get(k)
  if (C.size >= 4096) C.delete(C.keys().next().value)
  const v = fn()
  C.set(k, v)
  return v
}
const pkOf = s => memo(`p:${s}`, () => new PublicKey(s))
const posKOf = id => memo(`pos:${id}`, () => curvePk(`shadow-cockpit:position:${id}`))
const baOf = (pS, pk, i) => memo(`ba:${pS}:${i}`, () => deriveBinArray(pk, new BN(i), PROGRAM)[0])

export function resolveTraderPubkey(addr) {
  const t = typeof addr === 'string' ? addr.trim() : ''
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return DEF_RES
  return memo(`tr:${t}`, () => {
    try {
      const pk = new PublicKey(t)
      if (PublicKey.isOnCurve(pk.toBytes())) return { pubkey: pk, source: 'READONLY_WALLET_PUBKEY' }
    } catch {}
    return DEF_RES
  })
}

const bhOf = (p, sl) => bs58.encode(sha(`blockhash:${p}:${sl ?? 0}`))
const numB = (sz, fn, v) => {
  const b = Buffer.allocUnsafe(sz)
  b[fn](v, 0)
  return b
}
const u64B = v => {
  const n = BigInt(v)
  return numB(8, 'writeBigUInt64LE', n < 0n ? 0n : n > 18446744073709551615n ? 18446744073709551615n : n)
}
const i32B = v => numB(4, 'writeInt32LE', Math.trunc(Number(v) || 0))
const u16B = v => numB(2, 'writeUInt16LE', Math.max(0, Math.min(65535, Math.round(Number(v) || 0))))
const u32B = v => numB(4, 'writeUInt32LE', Math.max(0, Math.trunc(Number(v) || 0)))
const tokP = h => (h instanceof PublicKey ? h.equals(TOKEN_2022_PROGRAM_ID) : h === T22_STR)
  ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID
export const needsBitmapExtension = (idxs = [], m = null) =>
  m?.bitmapExtensionExists === true || idxs.some(i => i < -512 || i > 511)
const bmT = (pS, pk, idxs, m) => !needsBitmapExtension(idxs, m)
  ? [PROGRAM, 0, 0, 'bin_array_bitmap_extension (None)']
  : [m?.bitmapExtensionAddress ? pkOf(m.bitmapExtensionAddress)
    : memo(`ext:${pS}`, () => deriveBinArrayBitmapExtension(pk, PROGRAM)[0]), 0, 1, 'bin_array_bitmap_extension']
const spanBAs = (pS, pk, lo, hi) => Array.from({ length: Math.floor(hi / 70) - Math.floor(lo / 70) + 1 }, (_, k) => ({
  index: Math.floor(lo / 70) + k, pubkey: baOf(pS, pk, Math.floor(lo / 70) + k),
}))
const cuIxs = (cu, mu = 25000) => [
  { ix: ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), programLabel: 'ComputeBudget',
    name: 'set_compute_unit_limit', discriminatorHex: '02', decodedArgs: { units: cu }, accountsMeta: [] },
  { ix: ComputeBudgetProgram.setComputeUnitPrice({ microLamports: mu }), programLabel: 'ComputeBudget',
    name: 'set_compute_unit_price', discriminatorHex: '03', decodedArgs: { microLamports: mu }, accountsMeta: [] },
]
const mkIx = (tuples, data, name, args) => {
  const keys = tuples.map(([pubkey, s, w, role]) => ({ pubkey, isSigner: !!s, isWritable: !!w, role }))
  return {
    ix: new TransactionInstruction({
      programId: PROGRAM, data, keys: keys.map(({ pubkey, isSigner, isWritable }) => ({ pubkey, isSigner, isWritable })),
    }),
    programLabel: 'Meteora DLMM', name, discriminatorHex: DISC[name].toString('hex'), decodedArgs: args,
    accountsMeta: keys.map(k => ({
      role: k.role, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable,
    })),
  }
}
const retX = (env, kind, c, extra) => ({
  ...env, kind, traderPubkey: c.user.toBase58(), walletSource: c.walletSource, programId: DLMM_PROGRAM_ID, ...extra,
})

function compileEnv({ payer, bh, ixs, slot, signers = 0, rent = 0, cu = 220000, mu = 25000 }) {
  const msgV0 = new TransactionMessage({ payerKey: payer, recentBlockhash: bh, instructions: ixs.map(x => x.ix) })
    .compileToV0Message()
  const tx = new VersionedTransaction(msgV0)
  const [mB, tB] = [Buffer.from(msgV0.serialize()), Buffer.from(tx.serialize())]
  const fee = (1 + signers) * 5000 + Math.ceil((cu * mu) / 1e6)
  return {
    status: 'INTERCEPTED_AT_SIGN_GATE', broadcasted: false, signatureVerified: false,
    allSignaturesZeroed: tx.signatures.every(s => s.every(b => b === 0)), slotContext: slot ?? null,
    recentBlockhash: bh, messageHash: sha(mB).toString('hex'), wireHash: sha(tB).toString('hex'),
    packetBytes: tB.length, packetLimit: 1232, withinPacketLimit: tB.length <= 1232,
    wireBase64: tB.toString('base64'), computeUnits: cu, priorityMicroLamports: mu,
    estimatedNetworkFeeLamports: fee, estimatedNetworkFeeSol: fee / 1e9, positionRentDepositSol: rent,
    accountTable: msgV0.staticAccountKeys.map((k, i) => ({
      index: i, pubkey: k.toBase58(), signer: msgV0.isAccountSigner(i), writable: msgV0.isAccountWritable(i),
    })),
    instructions: ixs.map((e, i) => ({
      index: i + 1, programId: e.ix.programId.toBase58(), programLabel: e.programLabel, name: e.name,
      discriminatorHex: e.discriminatorHex, dataLength: e.ix.data.length,
      dataHex: Buffer.from(e.ix.data).toString('hex'), decodedArgs: e.decodedArgs, accounts: e.accountsMeta,
    })),
  }
}

function ctxOf(m, wAddr) {
  const { pubkey: user, source: walletSource } = resolveTraderPubkey(wAddr)
  const [uS, pk, tpX, tpY] = [user.toBase58(), pkOf(m.pool), tokP(m.tokenProgramX), tokP(m.tokenProgramY)]
  const [pXS, pYS] = [tpX.equals(TOKEN_2022_PROGRAM_ID) ? T22_STR : CL_STR,
    tpY.equals(TOKEN_2022_PROGRAM_ID) ? T22_STR : CL_STR]
  return {
    user, walletSource, pS: m.pool, pk, mX: pkOf(m.mintX), mY: pkOf(m.mintY),
    vX: pkOf(m.vaultX), vY: pkOf(m.vaultY), tpX, tpY, v2: pXS === T22_STR || pYS === T22_STR,
    ataX: memo(`ata:${m.mintX}:${uS}:${pXS}`, () => getAssociatedTokenAddressSync(pkOf(m.mintX), user, false, tpX)),
    ataY: memo(`ata:${m.mintY}:${uS}:${pYS}`, () => getAssociatedTokenAddressSync(pkOf(m.mintY), user, false, tpY)),
  }
}

export function buildSpotSwapXray({
  market, walletAddress, side, amountInRaw, minAmountOutRaw, sweptBins = [], slippageBps = 50,
}) {
  const [c, buy] = [ctxOf(market, walletAddress), side === 'BUY']
  const orc = market.oracle ? pkOf(market.oracle)
    : memo(`orc:${c.pS}`, () => PublicKey.findProgramAddressSync([Buffer.from('oracle'), c.pk.toBuffer()], PROGRAM)[0])
  const touched = new Set(
    (sweptBins.length ? sweptBins : [{ binId: market.activeId }]).map(b => Math.floor(b.binId / 70)),
  )
  if (touched.size > 6) throw new Error('SPOT_SWAP_TOO_MANY_BIN_ARRAYS')
  const bas = [...touched].map(index => ({ index, pubkey: baOf(c.pS, c.pk, index) }))
  const [idxs, cu, ixName] = [bas.map(a => a.index), 180000 + bas.length * 25000, c.v2 ? 'swap2' : 'swap']
  const bm = bmT(c.pS, c.pk, idxs, market)
  const keys = [
    [c.pk, 0, 1, 'lb_pair'], bm, [c.vX, 0, 1, 'reserve_x'], [c.vY, 0, 1, 'reserve_y'],
    [buy ? c.ataY : c.ataX, 0, 1, 'user_token_in'], [buy ? c.ataX : c.ataY, 0, 1, 'user_token_out'],
    [c.mX, 0, 0, 'token_x_mint'], [c.mY, 0, 0, 'token_y_mint'], [orc, 0, 1, 'oracle'],
    [PROGRAM, 0, 0, 'host_fee_in (None)'], [c.user, 1, 1, 'user (signer)'],
    [c.tpX, 0, 0, 'token_x_program'], [c.tpY, 0, 0, 'token_y_program'],
    ...(c.v2 ? [[MEMO_ID, 0, 0, 'memo_program']] : []),
    [EVENT_AUTH, 0, 0, 'event_authority'], [PROGRAM, 0, 0, 'program'],
    ...bas.map(a => [a.pubkey, 0, 1, `bin_array[${a.index}]`]),
  ]
  const data = Buffer.concat([DISC[ixName], u64B(amountInRaw), u64B(minAmountOutRaw), ...(c.v2 ? [u32B(0)] : [])])
  const env = compileEnv({
    payer: c.user, bh: bhOf(market.pool, market.slot), slot: market.slot, cu,
    ixs: [...cuIxs(cu), mkIx(keys, data, ixName, {
      amount_in: String(amountInRaw), min_amount_out: String(minAmountOutRaw), slippage_bps: slippageBps,
      bin_arrays_traversed: idxs, bitmap_extension_active: !!bm[2], token_2022: c.v2,
    })],
  })
  return retX(env, 'SPOT_SWAP', c, { computeProgramId: COMPUTE_PROGRAM_ID })
}

const lpKeys = (c, posK, bas, m, { v2 = false, memo: addMemo = false } = {}) => {
  const head = [
    [posK, 0, 1, 'position'], [c.pk, 0, 1, 'lb_pair'], bmT(c.pS, c.pk, bas.map(a => a.index), m),
    [c.ataX, 0, 1, 'user_token_x'], [c.ataY, 0, 1, 'user_token_y'], [c.vX, 0, 1, 'reserve_x'],
    [c.vY, 0, 1, 'reserve_y'], [c.mX, 0, 0, 'token_x_mint'], [c.mY, 0, 0, 'token_y_mint'],
  ]
  const tail = [
    [c.user, 1, 0, 'sender (signer)'], [c.tpX, 0, 0, 'token_x_program'], [c.tpY, 0, 0, 'token_y_program'],
    ...(v2 && addMemo ? [[MEMO_ID, 0, 0, 'memo_program']] : []),
    [EVENT_AUTH, 0, 0, 'event_authority'], [PROGRAM, 0, 0, 'program'],
  ]
  return v2 ? [...head, ...tail, ...bas.map(a => [a.pubkey, 0, 1, `bin_array[${a.index}]`])]
    : [...head, [bas[0].pubkey, 0, 1, `bin_array_lower[${bas[0].index}]`],
      [bas[bas.length - 1].pubkey, 0, 1, `bin_array_upper[${bas[bas.length - 1].index}]`],
      ...tail, ...bas.slice(1, -1).map(a => [a.pubkey, 0, 1, `bin_array_mid[${a.index}]`])]
}

export function buildLpOpenXray({
  market, walletAddress, positionId, shape = 'curve',
  lowerBinId, upperBinId, amountXRaw, amountYRaw, binRows = [], slippageBps = 100,
}) {
  if (!VALID_SHAPES.has(shape)) throw new Error('UNKNOWN_LP_SHAPE')
  const [c, posK] = [ctxOf(market, walletAddress), posKOf(positionId ?? Date.now())]
  const rows = binRows.length ? [...binRows].sort((a, b) => a.binId - b.binId).slice(0, 70)
    : [{ binId: lowerBinId, amountXRaw: String(amountXRaw || '0'), amountYRaw: String(amountYRaw || '0') }]
  const [effLo, effHi] = binRows.length ? [rows[0].binId, rows[rows.length - 1].binId] : [lowerBinId, upperBinId]
  const width = Math.max(1, Math.min(70, effHi - effLo + 1))
  const initIx = mkIx([
    [c.user, 1, 1, 'payer'], [posK, 1, 1, 'position'], [c.pk, 0, 0, 'lb_pair'], [c.user, 1, 0, 'owner'],
    [SystemProgram.programId, 0, 0, 'system_program'], [SYSVAR_RENT_PUBKEY, 0, 0, 'rent'],
    [EVENT_AUTH, 0, 0, 'event_authority'], [PROGRAM, 0, 0, 'program'],
  ], Buffer.concat([DISC.initialize_position, i32B(effLo), i32B(width)]), 'initialize_position', {
    lower_bin_id: effLo, width,
  })
  const [totX, totY] = [BigInt(amountXRaw || '0'), BigInt(amountYRaw || '0')]
  const maxSlip = Math.max(1, Math.ceil(slippageBps / Math.max(1, market.binStep)))
  const sumF = a => a.reduce(
    (s, r) => [s[0] + BigInt(r.amountXRaw || '0'), s[1] + BigInt(r.amountYRaw || '0')], [0n, 0n],
  )
  const [sumX, sumY] = sumF(rows)
  const chunks = Array.from({ length: Math.ceil(rows.length / 24) }, (_, i) => rows.slice(i * 24, (i + 1) * 24))
  let [remX, remY] = [totX, totY]
  const addIxs = chunks.map((cr, idx) => {
    const [last, [rX, rY]] = [idx === chunks.length - 1, sumF(cr)]
    const cx = last ? remX : sumX > 0n ? (totX * rX) / sumX : 0n
    const cy = last ? remY : sumY > 0n ? (totY * rY) / sumY : 0n
    remX = remX > cx ? remX - cx : 0n
    remY = remY > cy ? remY - cy : 0n
    const [cLo, cHi] = [cr[0].binId, cr[cr.length - 1].binId]
    const bas = spanBAs(c.pS, c.pk, cLo, cHi)
    const ixName = c.v2 ? 'add_liquidity_by_weight2' : 'add_liquidity_by_weight'
    const bpsOf = (raw, tot) =>
      new BN(tot > 0n ? Math.min(10000, Math.round(Number((BigInt(raw || '0') * 10000n) / tot))) : 0)
    const dist = cr.map(r => ({
      binId: r.binId, xAmountBpsOfTotal: bpsOf(r.amountXRaw, cx), yAmountBpsOfTotal: bpsOf(r.amountYRaw, cy),
    }))
    if (cx > 0n && dist.length && dist.every(d => d.xAmountBpsOfTotal.isZero())) {
      dist[dist.length - 1].xAmountBpsOfTotal = new BN(10000)
    }
    if (cy > 0n && dist.length && dist.every(d => d.yAmountBpsOfTotal.isZero())) {
      dist[0].yAmountBpsOfTotal = new BN(10000)
    }
    const ws = dist.length
      ? toWeightDistribution(new BN(cx.toString()), new BN(cy.toString()), dist, market.binStep)
        .map(w => ({ binId: w.binId, weight: Math.max(1, Math.min(65535, Number(w.weight) || 1)) })) : []
    const data = Buffer.concat([
      DISC[ixName], u64B(cx), u64B(cy), i32B(market.activeId), i32B(maxSlip), u32B(ws.length),
      ...ws.map(w => Buffer.concat([i32B(w.binId), u16B(w.weight)])), ...(c.v2 ? [u32B(0)] : []),
    ])
    return mkIx(lpKeys(c, posK, bas, market, { v2: c.v2 }), data, ixName, {
      lower_bin_id: cLo, upper_bin_id: cHi, amount_x: cx.toString(),
      amount_y: cy.toString(), bin_arrays: bas.map(a => a.index), token_2022: c.v2,
    })
  })
  const bh = bhOf(market.pool, market.slot)
  const comp = (adds, prim) => {
    const cu = Math.min(1200000, (prim ? 260000 : 180000) + adds.length * 120000)
    return compileEnv({
      payer: c.user, bh, slot: market.slot, signers: prim ? 1 : 0, rent: prim ? 0.05740608 : 0, cu,
      ixs: [...cuIxs(cu), ...(prim ? [initIx] : []), ...adds],
    })
  }
  const [prim, over] = [[...addIxs], []]
  let env = comp(prim, true)
  while (!env.withinPacketLimit && prim.length > 1) {
    over.unshift(prim.pop())
    env = comp(prim, true)
  }
  const txs = [env]
  for (let i = 0; i < over.length;) {
    const b = [over[i++]]
    while (i < over.length && comp([...b, over[i]], false).withinPacketLimit) b.push(over[i++])
    txs.push(comp(b, false))
  }
  return retX(env, 'LP_OPEN', c, {
    estimatedNetworkFeeSol: txs.reduce((s, t) => s + (t.estimatedNetworkFeeSol || 0), 0),
    batchedTransactions: txs, batchedTxCount: txs.length,
    withinPacketLimit: txs.every(t => t.withinPacketLimit), positionPubkey: posK.toBase58(),
  })
}

export function buildLpCloseXray({ market, walletAddress, positionId, lowerBinId, upperBinId, bpsToRemove = 10000 }) {
  const [c, posK] = [ctxOf(market, walletAddress), posKOf(positionId)]
  const bas = spanBAs(c.pS, c.pk, lowerBinId, upperBinId)
  const ck = lpKeys(c, posK, bas, market)
  const [lowA, upA, extra, ixs] = [ck[9], ck[10], ck.slice(16), [...cuIxs(260000)]]
  if (bpsToRemove > 0) {
    const rn = c.v2 ? 'remove_liquidity_by_range2' : 'remove_liquidity_by_range'
    const rk = c.v2 ? lpKeys(c, posK, bas, market, { v2: true, memo: true }) : ck
    const data = Buffer.concat([
      DISC[rn], i32B(lowerBinId), i32B(upperBinId), u16B(bpsToRemove), ...(c.v2 ? [u32B(0)] : []),
    ])
    ixs.push(mkIx(rk, data, rn, {
      from_bin_id: lowerBinId, to_bin_id: upperBinId,
      bps_to_remove: bpsToRemove, bin_arrays: bas.map(a => a.index),
    }))
  }
  const clMid = [
    [c.vX, 0, 1, 'reserve_x'], [c.vY, 0, 1, 'reserve_y'], [c.ataX, 0, 1, 'user_token_x'],
    [c.ataY, 0, 1, 'user_token_y'], [c.mX, 0, 0, 'token_x_mint'], [c.mY, 0, 0, 'token_y_mint'],
  ]
  const clK = c.v2
    ? [[c.pk, 0, 1, 'lb_pair'], [posK, 0, 1, 'position'], [c.user, 1, 0, 'sender (signer)'], ...clMid,
      [c.tpX, 0, 0, 'token_program_x'], [c.tpY, 0, 0, 'token_program_y'], [MEMO_ID, 0, 0, 'memo_program'],
      [EVENT_AUTH, 0, 0, 'event_authority'], [PROGRAM, 0, 0, 'program'],
      ...bas.map(a => [a.pubkey, 0, 1, `bin_array[${a.index}]`])]
    : [[c.pk, 0, 1, 'lb_pair'], [posK, 0, 1, 'position'], lowA, upA, [c.user, 1, 0, 'sender (signer)'], ...clMid,
      [TOKEN_PROGRAM_ID, 0, 0, 'token_program'], [EVENT_AUTH, 0, 0, 'event_authority'],
      [PROGRAM, 0, 0, 'program'], ...extra]
  const clData = c.v2
    ? Buffer.concat([DISC.claim_fee2, i32B(lowerBinId), i32B(upperBinId), u32B(0)]) : DISC.claim_fee
  ixs.push(mkIx(clK, clData, c.v2 ? 'claim_fee2' : 'claim_fee', { position: posK.toBase58() }))
  if (bpsToRemove >= 10000) {
    ixs.push(mkIx([
      [posK, 0, 1, 'position'], [c.pk, 0, 1, 'lb_pair'], lowA, upA, [c.user, 1, 0, 'sender'],
      [c.user, 0, 1, 'rent_receiver'], [EVENT_AUTH, 0, 0, 'event_authority'], [PROGRAM, 0, 0, 'program'], ...extra,
    ], DISC.close_position, 'close_position', { position: posK.toBase58() }))
  }
  const env = compileEnv({
    payer: c.user, bh: bhOf(market.pool, market.slot), slot: market.slot,
    rent: bpsToRemove >= 10000 ? -0.05740608 : 0, cu: 260000, ixs,
  })
  return retX(env, bpsToRemove === 0 ? 'LP_CLAIM' : 'LP_CLOSE', c, { positionPubkey: posK.toBase58() })
}
