import {createHash, randomBytes} from 'node:crypto';
import {chmod, mkdir, open, readdir, readFile, rename, stat, unlink} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync
} from '@solana/spl-token';
import {
  binIdToBinArrayIndex,
  deriveBinArray,
  deriveBinArrayBitmapExtension,
  deriveEventAuthority
} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {POSITION_RENT_SOL, humanToRaw} from '../cockpit/simulator-core.mjs';
import {WSOL_MINT, MIN_BID_BINS, MAX_BID_BINS} from './positive-ev-policy.mjs';

const BN = anchor.BN;
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const INTERNAL_BITMAP_MIN = -512;
const INTERNAL_BITMAP_MAX = 511;
export const SOLANA_PACKET_LIMIT_BYTES = 1232;
export const DEFAULT_POSITIONS_DIR = resolve('data', 'live-executor', 'positions');

const ixDisc = name => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
export const DLMM_IX_DISC = Object.freeze({
  initialize_position: ixDisc('initialize_position'),
  add_liquidity_by_weight: ixDisc('add_liquidity_by_weight'),
  add_liquidity_by_weight2: ixDisc('add_liquidity_by_weight2'),
  remove_liquidity_by_range: ixDisc('remove_liquidity_by_range'),
  remove_liquidity_by_range2: ixDisc('remove_liquidity_by_range2'),
  claim_fee: ixDisc('claim_fee'),
  claim_fee2: ixDisc('claim_fee2'),
  close_position: ixDisc('close_position'),
  close_position2: ixDisc('close_position2')
});

export const DEFAULT_EXECUTOR_CONFIG = Object.freeze({
  dryRun: true,
  liveTradingArmed: false,
  commitment: 'confirmed',
  maxSolPerPosition: 1.0,
  // 0 by default: a pure-SOL bid ends at activeId-1, so ANY downward active drift lands the active bin inside
  // the range, where Meteora add_liquidity_by_weight with amount_x=0 silently deposits NOTHING yet succeeds
  // (observed on mainnet: confirmed opens with AddLiquidity amounts=[0,0], paying rent for an empty position).
  maxActiveBinSlippage: 0,
  openComputeUnits: 380000,
  closeComputeUnits: 320000,
  defaultPriorityMicroLamports: 25000,
  minPriorityMicroLamports: 5000,
  maxPriorityMicroLamports: 250000,
  urgentMinPriorityMicroLamports: 100000,
  urgentMaxPriorityMicroLamports: 1500000,
  urgentPriorityMultiplier: 2.0,
  maxRetries: 2,
  confirmTimeoutMs: 95000,
  confirmPollMs: 1200,
  rpcTimeoutMs: 12000
});

const u64Buf = val => {
  const b = Buffer.alloc(8);
  const n = BigInt(val);
  if (n < 0n || n > 18446744073709551615n) throw new Error('U64_OUT_OF_RANGE');
  b.writeBigUInt64LE(n, 0);
  return b;
};
const i32Buf = val => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(Math.trunc(Number(val) || 0), 0);
  return b;
};
const u16Buf = val => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(Number(val) || 0))), 0);
  return b;
};
const u32Buf = val => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(Math.max(0, Math.trunc(Number(val) || 0)), 0);
  return b;
};
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function resolveTokenProgram(progHint) {
  if (progHint instanceof PublicKey) {
    return progHint.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  }
  return progHint === TOKEN_2022_PROGRAM_ID.toBase58() ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

function deriveSpanBinArrays(poolKey, lowerBinId, upperBinId) {
  const loIdx = binIdToBinArrayIndex(new BN(lowerBinId)).toNumber();
  const hiIdx = binIdToBinArrayIndex(new BN(upperBinId)).toNumber();
  const out = [];
  for (let idx = loIdx; idx <= hiIdx; idx++) {
    out.push({index: idx, pubkey: deriveBinArray(poolKey, new BN(idx), PROGRAM)[0]});
  }
  return out;
}

function resolveBitmapExtensionMeta(poolKey, arrayIndexes, market) {
  const needsExt = market?.bitmapExtensionExists === true ||
    arrayIndexes.some(idx => idx < INTERNAL_BITMAP_MIN || idx > INTERNAL_BITMAP_MAX);
  if (!needsExt) {
    return {pubkey: PROGRAM, isSigner: false, isWritable: false};
  }
  const extPk = market?.bitmapExtensionAddress
    ? new PublicKey(market.bitmapExtensionAddress)
    : deriveBinArrayBitmapExtension(poolKey, PROGRAM)[0];
  return {pubkey: extPk, isSigner: false, isWritable: true};
}

/**
 * Load a wallet Keypair safely from an explicit Keypair, env var, or 0600 file.
 * Rejects group/world-readable keyfiles on POSIX. Never logs secret material.
 */
export async function loadWalletKeypair({
  keypair = null,
  keypairPath = process.env.EXECUTOR_KEYPAIR_PATH || null,
  envVar = 'EXECUTOR_KEYPAIR_JSON'
} = {}) {
  if (keypair instanceof Keypair) return keypair;

  const envRaw = envVar ? process.env[envVar] : null;
  if (envRaw && envRaw.trim()) {
    return parseSecretKeyMaterial(envRaw.trim());
  }

  if (keypairPath) {
    const absPath = resolve(keypairPath);
    const st = await stat(absPath);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error('KEYPAIR_FILE_PERMISSIONS_TOO_OPEN');
    }
    const raw = (await readFile(absPath, 'utf8')).trim();
    return parseSecretKeyMaterial(raw);
  }

  throw new Error('WALLET_KEYPAIR_NOT_CONFIGURED');
}

function parseSecretKeyMaterial(raw) {
  if (raw.startsWith('[')) {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length !== 64) {
      throw new Error('INVALID_KEYPAIR_JSON_LENGTH');
    }
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  if (raw.startsWith('{')) {
    const obj = JSON.parse(raw);
    if (Array.isArray(obj.secretKey) && obj.secretKey.length === 64) {
      return Keypair.fromSecretKey(Uint8Array.from(obj.secretKey));
    }
    throw new Error('INVALID_KEYPAIR_OBJECT');
  }
  const decoded = bs58.decode(raw);
  if (decoded.length !== 64) {
    throw new Error('INVALID_KEYPAIR_BASE58_LENGTH');
  }
  return Keypair.fromSecretKey(decoded);
}

/**
 * Atomically persist a freshly generated Position Keypair to disk with 0600 permissions
 * BEFORE any simulation or broadcast, preventing crash-induced rent loss.
 */
export async function persistPositionKeypairAtomic({
  positionKeypair,
  pool,
  lowerBinId,
  upperBinId,
  positionsDir = DEFAULT_POSITIONS_DIR
}) {
  if (!(positionKeypair instanceof Keypair)) {
    throw new Error('INVALID_POSITION_KEYPAIR');
  }
  const positionPubkey = positionKeypair.publicKey.toBase58();
  const dir = resolve(positionsDir);
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }

  const finalPath = join(dir, `${positionPubkey}.json`);
  const tmpPath = join(dir, `.${positionPubkey}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const payload = JSON.stringify({
    schemaVersion: 1,
    positionPubkey,
    pool: String(pool || ''),
    lowerBinId: Number(lowerBinId),
    upperBinId: Number(upperBinId),
    createdAt: new Date().toISOString(),
    secretKey: Array.from(positionKeypair.secretKey)
  }) + '\n';

  let fh = null;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await rename(tmpPath, finalPath);
    if (process.platform !== 'win32') {
      await chmod(finalPath, 0o600);
    }
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  // Never return secretKey bytes
  return {positionPubkey, filePath: finalPath, mode: 0o600};
}

export async function loadPersistedPositionKeypair(positionPubkey, positionsDir = DEFAULT_POSITIONS_DIR) {
  const pk = new PublicKey(positionPubkey).toBase58();
  const filePath = join(resolve(positionsDir), `${pk}.json`);
  const st = await stat(filePath);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error('POSITION_KEYPAIR_PERMISSIONS_TOO_OPEN');
  }
  const obj = JSON.parse(await readFile(filePath, 'utf8'));
  const kp = Keypair.fromSecretKey(Uint8Array.from(obj.secretKey));
  if (kp.publicKey.toBase58() !== pk) {
    throw new Error('POSITION_KEYPAIR_PUBKEY_MISMATCH');
  }
  return kp;
}

export async function listPersistedPositions(positionsDir = DEFAULT_POSITIONS_DIR) {
  const dir = resolve(positionsDir);
  let names = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const obj = JSON.parse(await readFile(join(dir, name), 'utf8'));
      out.push({
        positionPubkey: obj.positionPubkey,
        pool: obj.pool,
        lowerBinId: obj.lowerBinId,
        upperBinId: obj.upperBinId,
        createdAt: obj.createdAt,
        filePath: join(dir, name)
      });
    } catch {
      // Ignore corrupt file
    }
  }
  return out;
}

export function createJsonRpcCaller({
  rpcUrl,
  fetcher = fetch,
  timeoutMs = 12000,
  maxRateLimitRetries = 2,
  rateLimitRetryMs = 350,
  onRpcCall = null,
  sleep = ms => new Promise(r => setTimeout(r, ms))
}) {
  const url = new URL(rpcUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('RPC_SCHEME_INVALID');
  }
  const retries = Math.max(0, Math.trunc(Number(maxRateLimitRetries) || 0));
  const baseDelayMs = Math.max(10, Number(rateLimitRetryMs) || 350);
  let nextId = 1;
  const emitMetric = evt => {
    if (typeof onRpcCall === 'function') {
      try { onRpcCall(evt); } catch { /* telemetry must never break RPC */ }
    }
  };
  return async function rpcCall(method, params) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const id = nextId++;
      const t0 = Date.now();
      try {
        const res = await fetcher(url, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({jsonrpc: '2.0', id, method, params}),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error'
        });
        const latencyMs = Math.max(0, Date.now() - t0);
        if (!res.ok) {
          const is429 = res.status === 429;
          emitMetric({method, latencyMs, ok: false, status: res.status, is429, tsMs: Date.now()});
          if (is429 && attempt < retries) {
            const jitter = 0.75 + Math.random() * 0.5;
            await sleep(Math.round(baseDelayMs * (2 ** attempt) * jitter));
            continue;
          }
          const err = new Error(`RPC_HTTP_${res.status}`);
          err.httpStatus = res.status;
          throw err;
        }
        const payload = await res.json();
        if (payload?.jsonrpc !== '2.0' || payload.id !== id) {
          emitMetric({method, latencyMs, ok: false, status: res.status, is429: false, tsMs: Date.now()});
          throw new Error('RPC_BAD_ENVELOPE');
        }
        if (payload.error) {
          const isRateLimit = payload.error.code === -32005;
          emitMetric({method, latencyMs, ok: false, status: res.status, is429: isRateLimit, tsMs: Date.now()});
          if (isRateLimit && attempt < retries) {
            const jitter = 0.75 + Math.random() * 0.5;
            await sleep(Math.round(baseDelayMs * (2 ** attempt) * jitter));
            continue;
          }
          const err = new Error(`RPC_ERROR_${payload.error.code ?? 'UNKNOWN'}: ${payload.error.message ?? ''}`);
          err.rpcCode = payload.error.code ?? null;
          throw err;
        }
        emitMetric({method, latencyMs, ok: true, status: res.status, is429: false, tsMs: Date.now()});
        return payload.result;
      } catch (err) {
        if (err?.httpStatus === undefined && err?.rpcCode === undefined && err?.message !== 'RPC_BAD_ENVELOPE') {
          emitMetric({method, latencyMs: Math.max(0, Date.now() - t0), ok: false, status: 0, is429: false, tsMs: Date.now()});
        }
        throw err;
      }
    }
    throw new Error('RPC_RATE_LIMIT_EXHAUSTED');
  };
}

/**
 * Build a single atomic V0 VersionedTransaction to open a <=24-bin 100% pure-SOL SPOT bid wall:
 * ComputeBudget + idempotent ATA setup / WSOL wrap + initialize_position + add_liquidity_by_weight[2].
 * Enforces hard Section 0 invariants: mintY === WSOL, 4 <= binCount <= 24, amountX === 0, packet <= 1232 bytes.
 */
export function buildAtomicPureSolOpenTx({
  walletPubkey,
  positionPubkey,
  market,
  lowerBinId,
  upperBinId,
  amountYRaw,
  recentBlockhash,
  wrapLamports = 0n,
  createWsolAta = false,
  createTokenXAta = false,
  maxActiveBinSlippage = 0,
  computeUnits = DEFAULT_EXECUTOR_CONFIG.openComputeUnits,
  priorityMicroLamports = DEFAULT_EXECUTOR_CONFIG.defaultPriorityMicroLamports
}) {
  const user = walletPubkey instanceof PublicKey ? walletPubkey : new PublicKey(walletPubkey);
  const posKey = positionPubkey instanceof PublicKey ? positionPubkey : new PublicKey(positionPubkey);
  if (!market || market.mintY !== WSOL_MINT || market.mintX === WSOL_MINT) {
    throw new Error('NON_SOL_QUOTE_POOL_FORBIDDEN');
  }
  const lo = Math.trunc(Number(lowerBinId));
  const hi = Math.trunc(Number(upperBinId));
  const width = hi - lo + 1;
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || width < MIN_BID_BINS || width > MAX_BID_BINS) {
    throw new Error(`INVALID_PURE_SOL_BID_WIDTH:${width}`);
  }
  if (!Number.isInteger(market.activeId) || hi >= market.activeId) {
    throw new Error(`PURE_SOL_BID_MUST_BE_BELOW_ACTIVE_ID:upper=${hi},active=${market.activeId}`);
  }
  const amtY = BigInt(amountYRaw);
  if (amtY <= 0n) {
    throw new Error('INVALID_SOL_DEPOSIT_AMOUNT');
  }
  // Invariant: the active bin must never be allowed to drift INTO [lo..hi]. With amount_x=0, Meteora
  // add_liquidity_by_weight degenerates to a zero deposit (still succeeds) once activeId <= hi, so cap the
  // tolerated slippage at the gap between activeId and the upper bin (gap 0 when hi = activeId-1).
  const requestedSlippageBins = Math.max(0, Math.min(10, Math.trunc(Number(maxActiveBinSlippage) || 0)));
  const slippageBins = Math.min(requestedSlippageBins, Math.max(0, market.activeId - hi - 1));
  const poolKey = new PublicKey(market.pool);
  const mintX = new PublicKey(market.mintX);
  const mintY = new PublicKey(WSOL_MINT);
  const vaultX = new PublicKey(market.vaultX);
  const vaultY = new PublicKey(market.vaultY);
  const tokenProgramX = resolveTokenProgram(market.tokenProgramX);
  const tokenProgramY = resolveTokenProgram(market.tokenProgramY);
  const usesToken2022 = tokenProgramX.equals(TOKEN_2022_PROGRAM_ID) || tokenProgramY.equals(TOKEN_2022_PROGRAM_ID);
  const userAtaX = getAssociatedTokenAddressSync(mintX, user, false, tokenProgramX);
  const userAtaY = getAssociatedTokenAddressSync(mintY, user, false, tokenProgramY);
  const eventAuthority = deriveEventAuthority(PROGRAM)[0];

  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({units: Math.max(50000, Math.trunc(computeUnits))}),
    ComputeBudgetProgram.setComputeUnitPrice({microLamports: Math.max(0, Math.trunc(priorityMicroLamports))})
  ];
  const ixNames = ['set_compute_unit_limit', 'set_compute_unit_price'];

  const wrapAmt = BigInt(wrapLamports || 0n);
  if (createWsolAta || wrapAmt > 0n) {
    instructions.push(createAssociatedTokenAccountIdempotentInstruction(user, userAtaY, user, mintY, tokenProgramY));
    ixNames.push('create_wsol_ata_idempotent');
  }
  if (wrapAmt > 0n) {
    instructions.push(SystemProgram.transfer({fromPubkey: user, toPubkey: userAtaY, lamports: wrapAmt}));
    instructions.push(createSyncNativeInstruction(userAtaY, tokenProgramY));
    ixNames.push('system_transfer_wsol', 'sync_native');
  }
  if (createTokenXAta) {
    instructions.push(createAssociatedTokenAccountIdempotentInstruction(user, userAtaX, user, mintX, tokenProgramX));
    ixNames.push('create_token_x_ata_idempotent');
  }

  // 1. initialize_position(lower_bin_id: i32, width: i32)
  const initIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      {pubkey: user, isSigner: true, isWritable: true},
      {pubkey: posKey, isSigner: true, isWritable: true},
      {pubkey: poolKey, isSigner: false, isWritable: false},
      {pubkey: user, isSigner: true, isWritable: false},
      {pubkey: SystemProgram.programId, isSigner: false, isWritable: false},
      {pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false},
      {pubkey: eventAuthority, isSigner: false, isWritable: false},
      {pubkey: PROGRAM, isSigner: false, isWritable: false}
    ],
    data: Buffer.concat([DLMM_IX_DISC.initialize_position, i32Buf(lo), i32Buf(width)])
  });
  instructions.push(initIx);
  ixNames.push('initialize_position');

  // 2. ALWAYS use Meteora v2 add_liquidity_by_weight2 for PositionV2 on BOTH Classic SPL and Token-2022:
  //    passes exact spanArrays without fabricating BinArray(k + 1) or triggering false k===511->512 bitmapExtension.
  //    Uniform SPOT pure-Y weights (amount_x = 0, amount_y = amtY)
  const spanArrays = deriveSpanBinArrays(poolKey, lo, hi);
  const weights = [];
  for (let bid = lo; bid <= hi; bid++) {
    weights.push({binId: bid, weight: 1000});
  }
  const weightData = Buffer.concat([
    u64Buf(0n), // amount_x = 0 (strictly pure SOL bid!)
    u64Buf(amtY), // amount_y = pure SOL lamports
    i32Buf(market.activeId),
    i32Buf(slippageBins),
    u32Buf(weights.length),
    ...weights.map(w => Buffer.concat([i32Buf(w.binId), u16Buf(w.weight)]))
  ]);

  const bitmapMeta = resolveBitmapExtensionMeta(poolKey, spanArrays.map(a => a.index), market);
  const addKeys = [
    {pubkey: posKey, isSigner: false, isWritable: true},
    {pubkey: poolKey, isSigner: false, isWritable: true},
    bitmapMeta,
    {pubkey: userAtaX, isSigner: false, isWritable: true},
    {pubkey: userAtaY, isSigner: false, isWritable: true},
    {pubkey: vaultX, isSigner: false, isWritable: true},
    {pubkey: vaultY, isSigner: false, isWritable: true},
    {pubkey: mintX, isSigner: false, isWritable: false},
    {pubkey: mintY, isSigner: false, isWritable: false},
    {pubkey: user, isSigner: true, isWritable: false},
    {pubkey: tokenProgramX, isSigner: false, isWritable: false},
    {pubkey: tokenProgramY, isSigner: false, isWritable: false},
    {pubkey: eventAuthority, isSigner: false, isWritable: false},
    {pubkey: PROGRAM, isSigner: false, isWritable: false},
    ...spanArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
  ];
  const addData = Buffer.concat([DLMM_IX_DISC.add_liquidity_by_weight2, weightData, u32Buf(0)]);
  const addName = 'add_liquidity_by_weight2';

  instructions.push(new TransactionInstruction({programId: PROGRAM, keys: addKeys, data: addData}));
  ixNames.push(addName);

  const msgV0 = new TransactionMessage({
    payerKey: user,
    recentBlockhash,
    instructions
  }).compileToV0Message();
  const tx = new VersionedTransaction(msgV0);
  const txBytes = Buffer.from(tx.serialize());
  if (txBytes.length > SOLANA_PACKET_LIMIT_BYTES) {
    throw new Error(`TX_PACKET_LIMIT_EXCEEDED:${txBytes.length}>${SOLANA_PACKET_LIMIT_BYTES}`);
  }

  return {
    tx,
    messageHash: sha256Hex(Buffer.from(msgV0.serialize())),
    packetBytes: txBytes.length,
    withinPacketLimit: txBytes.length <= SOLANA_PACKET_LIMIT_BYTES,
    usesToken2022,
    instructionNames: ixNames,
    lowerBinId: lo,
    upperBinId: hi,
    binCount: width,
    amountXRaw: '0',
    amountYRaw: amtY.toString(),
    maxActiveBinSlippage: slippageBins,
    positionPubkey: posKey.toBase58(),
    spanArrayIndexes: spanArrays.map(a => a.index)
  };
}

export const MAX_BINS_PER_CLOSE_CHUNK = 70;

export function buildClosePositionChunks(lowerBinId, upperBinId, maxBinsPerChunk = MAX_BINS_PER_CLOSE_CHUNK) {
  const lo = Math.trunc(Number(lowerBinId));
  const hi = Math.trunc(Number(upperBinId));
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo) {
    throw new Error('INVALID_CLOSE_BIN_RANGE');
  }
  const step = Math.max(1, Math.min(MAX_BINS_PER_CLOSE_CHUNK, Math.trunc(Number(maxBinsPerChunk) || MAX_BINS_PER_CLOSE_CHUNK)));
  const chunks = [];
  for (let cur = lo; cur <= hi; cur += step) {
    const end = Math.min(hi, cur + step - 1);
    chunks.push({lowerBinId: cur, upperBinId: end, binCount: end - cur + 1});
  }
  return chunks;
}

/**
 * Build a single atomic V0 VersionedTransaction to remove 100% liquidity + claim fees + close position
 * (reclaiming ~0.0574 SOL rent immediately). Compatible with both Classic SPL and Token-2022 v2 instructions.
 */
export function buildAtomicClosePositionTx({
  walletPubkey,
  positionPubkey,
  market,
  lowerBinId,
  upperBinId,
  recentBlockhash,
  positionVersion = 'V2',
  bpsToRemove = 10000,
  isEmpty = false,
  includeClaimFee = true,
  includeClosePosition = undefined,
  ensureUserAtas = false,
  computeUnits = DEFAULT_EXECUTOR_CONFIG.closeComputeUnits,
  priorityMicroLamports = DEFAULT_EXECUTOR_CONFIG.defaultPriorityMicroLamports
}) {
  const user = walletPubkey instanceof PublicKey ? walletPubkey : new PublicKey(walletPubkey);
  const posKey = positionPubkey instanceof PublicKey ? positionPubkey : new PublicKey(positionPubkey);
  const lo = Math.trunc(Number(lowerBinId));
  const hi = Math.trunc(Number(upperBinId));
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo) {
    throw new Error('INVALID_CLOSE_BIN_RANGE');
  }
  const width = hi - lo + 1;
  const bps = isEmpty ? 0 : Math.max(0, Math.min(10000, Math.round(Number(bpsToRemove) || 0)));

  const poolKey = new PublicKey(market.pool);
  const mintX = new PublicKey(market.mintX);
  const mintY = new PublicKey(market.mintY || WSOL_MINT);
  const vaultX = new PublicKey(market.vaultX);
  const vaultY = new PublicKey(market.vaultY);
  const tokenProgramX = resolveTokenProgram(market.tokenProgramX);
  const tokenProgramY = resolveTokenProgram(market.tokenProgramY);
  const usesToken2022 = tokenProgramX.equals(TOKEN_2022_PROGRAM_ID) || tokenProgramY.equals(TOKEN_2022_PROGRAM_ID);
  // Use Meteora v2 instructions for ALL PositionV2 closes (both Classic SPL and Token-2022);
  // keep legacy v1 close path ONLY for legacy Position V1 accounts.
  const useV2Ix = String(positionVersion || 'V2').toUpperCase() !== 'V1' || usesToken2022;
  const userAtaX = getAssociatedTokenAddressSync(mintX, user, false, tokenProgramX);
  const userAtaY = getAssociatedTokenAddressSync(mintY, user, false, tokenProgramY);
  const eventAuthority = deriveEventAuthority(PROGRAM)[0];

  const spanArrays = deriveSpanBinArrays(poolKey, lo, hi);
  const bitmapMetaV2 = useV2Ix
    ? resolveBitmapExtensionMeta(poolKey, spanArrays.map(a => a.index), market)
    : null;
  const lowerArr = !useV2Ix ? spanArrays[0] : null;
  const upperArr = !useV2Ix
    ? (spanArrays.length === 1
      ? {index: lowerArr.index + 1, pubkey: deriveBinArray(poolKey, new BN(lowerArr.index + 1), PROGRAM)[0]}
      : spanArrays[spanArrays.length - 1])
    : null;
  const extraArrays = !useV2Ix ? spanArrays.slice(1, -1) : [];
  const bitmapMetaV1 = !useV2Ix
    ? resolveBitmapExtensionMeta(
      poolKey,
      spanArrays.length === 1 ? [lowerArr.index, upperArr.index] : spanArrays.map(a => a.index),
      market
    )
    : null;

  const scaledCu = isEmpty
    ? Math.max(80_000, Math.trunc(computeUnits))
    : Math.min(900_000, Math.max(Math.trunc(computeUnits), 220_000 + width * 6_500));

  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({units: scaledCu}),
    ComputeBudgetProgram.setComputeUnitPrice({microLamports: Math.max(0, Math.trunc(priorityMicroLamports))})
  ];
  const ixNames = ['set_compute_unit_limit', 'set_compute_unit_price'];

  if (ensureUserAtas && !isEmpty) {
    instructions.push(createAssociatedTokenAccountIdempotentInstruction(user, userAtaX, user, mintX, tokenProgramX));
    instructions.push(createAssociatedTokenAccountIdempotentInstruction(user, userAtaY, user, mintY, tokenProgramY));
    ixNames.push('create_token_x_ata_idempotent', 'create_wsol_ata_idempotent');
  }

  // 1. remove_liquidity_by_range[2] (10000 bps)
  if (bps > 0) {
    if (useV2Ix) {
      const rem2Keys = [
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: poolKey, isSigner: false, isWritable: true},
        bitmapMetaV2,
        {pubkey: userAtaX, isSigner: false, isWritable: true},
        {pubkey: userAtaY, isSigner: false, isWritable: true},
        {pubkey: vaultX, isSigner: false, isWritable: true},
        {pubkey: vaultY, isSigner: false, isWritable: true},
        {pubkey: mintX, isSigner: false, isWritable: false},
        {pubkey: mintY, isSigner: false, isWritable: false},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: tokenProgramX, isSigner: false, isWritable: false},
        {pubkey: tokenProgramY, isSigner: false, isWritable: false},
        {pubkey: MEMO_PROGRAM_ID, isSigner: false, isWritable: false},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false},
        ...spanArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
      ];
      const rem2Data = Buffer.concat([DLMM_IX_DISC.remove_liquidity_by_range2, i32Buf(lo), i32Buf(hi), u16Buf(bps), u32Buf(0)]);
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: rem2Keys, data: rem2Data}));
      ixNames.push('remove_liquidity_by_range2');
    } else {
      const remKeys = [
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: poolKey, isSigner: false, isWritable: true},
        bitmapMetaV1,
        {pubkey: userAtaX, isSigner: false, isWritable: true},
        {pubkey: userAtaY, isSigner: false, isWritable: true},
        {pubkey: vaultX, isSigner: false, isWritable: true},
        {pubkey: vaultY, isSigner: false, isWritable: true},
        {pubkey: mintX, isSigner: false, isWritable: false},
        {pubkey: mintY, isSigner: false, isWritable: false},
        {pubkey: lowerArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: upperArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: tokenProgramX, isSigner: false, isWritable: false},
        {pubkey: tokenProgramY, isSigner: false, isWritable: false},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false},
        ...extraArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
      ];
      const remData = Buffer.concat([DLMM_IX_DISC.remove_liquidity_by_range, i32Buf(lo), i32Buf(hi), u16Buf(bps)]);
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: remKeys, data: remData}));
      ixNames.push('remove_liquidity_by_range');
    }
  }

  // 2. claim_fee[2]
  if (includeClaimFee && !isEmpty) {
    if (useV2Ix) {
      const claim2Keys = [
        {pubkey: poolKey, isSigner: false, isWritable: true},
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: vaultX, isSigner: false, isWritable: true},
        {pubkey: vaultY, isSigner: false, isWritable: true},
        {pubkey: userAtaX, isSigner: false, isWritable: true},
        {pubkey: userAtaY, isSigner: false, isWritable: true},
        {pubkey: mintX, isSigner: false, isWritable: false},
        {pubkey: mintY, isSigner: false, isWritable: false},
        {pubkey: tokenProgramX, isSigner: false, isWritable: false},
        {pubkey: tokenProgramY, isSigner: false, isWritable: false},
        {pubkey: MEMO_PROGRAM_ID, isSigner: false, isWritable: false},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false},
        ...spanArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
      ];
      const claim2Data = Buffer.concat([DLMM_IX_DISC.claim_fee2, i32Buf(lo), i32Buf(hi), u32Buf(0)]);
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: claim2Keys, data: claim2Data}));
      ixNames.push('claim_fee2');
    } else {
      const claimKeys = [
        {pubkey: poolKey, isSigner: false, isWritable: true},
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: lowerArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: upperArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: vaultX, isSigner: false, isWritable: true},
        {pubkey: vaultY, isSigner: false, isWritable: true},
        {pubkey: userAtaX, isSigner: false, isWritable: true},
        {pubkey: userAtaY, isSigner: false, isWritable: true},
        {pubkey: mintX, isSigner: false, isWritable: false},
        {pubkey: mintY, isSigner: false, isWritable: false},
        {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false},
        ...extraArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
      ];
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: claimKeys, data: DLMM_IX_DISC.claim_fee}));
      ixNames.push('claim_fee');
    }
  }

  // 3. close_position[2] (reclaim ~0.0574 SOL rent)
  const shouldClosePosition = includeClosePosition !== undefined
    ? Boolean(includeClosePosition)
    : (isEmpty || bps >= 10000);
  if (shouldClosePosition) {
    if (useV2Ix) {
      const close2Keys = [
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: user, isSigner: false, isWritable: true},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false}
      ];
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: close2Keys, data: DLMM_IX_DISC.close_position2}));
      ixNames.push('close_position2');
    } else {
      const closeKeys = [
        {pubkey: posKey, isSigner: false, isWritable: true},
        {pubkey: poolKey, isSigner: false, isWritable: true},
        {pubkey: lowerArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: upperArr.pubkey, isSigner: false, isWritable: true},
        {pubkey: user, isSigner: true, isWritable: false},
        {pubkey: user, isSigner: false, isWritable: true},
        {pubkey: eventAuthority, isSigner: false, isWritable: false},
        {pubkey: PROGRAM, isSigner: false, isWritable: false},
        ...extraArrays.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true}))
      ];
      instructions.push(new TransactionInstruction({programId: PROGRAM, keys: closeKeys, data: DLMM_IX_DISC.close_position}));
      ixNames.push('close_position');
    }
  }

  const msgV0 = new TransactionMessage({
    payerKey: user,
    recentBlockhash,
    instructions
  }).compileToV0Message();
  const tx = new VersionedTransaction(msgV0);
  const txBytes = Buffer.from(tx.serialize());
  if (txBytes.length > SOLANA_PACKET_LIMIT_BYTES) {
    throw new Error(`TX_PACKET_LIMIT_EXCEEDED:${txBytes.length}>${SOLANA_PACKET_LIMIT_BYTES}`);
  }

  return {
    tx,
    messageHash: sha256Hex(Buffer.from(msgV0.serialize())),
    packetBytes: txBytes.length,
    withinPacketLimit: txBytes.length <= SOLANA_PACKET_LIMIT_BYTES,
    usesToken2022,
    positionVersion: useV2Ix ? 'V2' : 'V1',
    computeUnits: scaledCu,
    instructionNames: ixNames,
    expectedRentRefundSol: shouldClosePosition ? POSITION_RENT_SOL : 0,
    positionPubkey: posKey.toBase58(),
    spanArrayIndexes: spanArrays.map(a => a.index)
  };
}

/**
 * Create the Meteora DLMM single-tx atomic execution engine.
 * Defaults strictly to DRY_RUN=true (simulateTransaction only, NEVER signs or broadcasts).
 */
export function createTxExecutor({
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  rpcCall = null,
  fetcher = fetch,
  walletKeypair = null,
  walletPubkey = null,
  positionsDir = DEFAULT_POSITIONS_DIR,
  dryRun = process.env.DRY_RUN !== 'false',
  liveTradingArmed = process.env.LIVE_TRADING_ARMED === 'true',
  onRpcCall = null,
  rateLimitRetryMs = 350,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  keypairFactory = () => Keypair.generate(),
  config = {}
} = {}) {
  const cfg = {
    ...DEFAULT_EXECUTOR_CONFIG,
    ...config,
    dryRun: Boolean(dryRun),
    liveTradingArmed: Boolean(liveTradingArmed)
  };
  const rawCallRpc = rpcCall ?? createJsonRpcCaller({rpcUrl, fetcher, timeoutMs: cfg.rpcTimeoutMs, rateLimitRetryMs, onRpcCall, sleep});
  const callRpc = (rpcCall && typeof onRpcCall === 'function')
    ? async (method, params) => {
      const t0 = Date.now();
      try {
        const res = await rawCallRpc(method, params);
        try { onRpcCall({method, latencyMs: Math.max(0, Date.now() - t0), ok: true, status: 200, is429: false, tsMs: Date.now()}); } catch {}
        return res;
      } catch (err) {
        const is429 = err?.httpStatus === 429 || err?.rpcCode === -32005 || /RPC_HTTP_429/.test(String(err?.message || ''));
        try { onRpcCall({method, latencyMs: Math.max(0, Date.now() - t0), ok: false, status: err?.httpStatus ?? 0, is429, tsMs: Date.now()}); } catch {}
        throw err;
      }
    }
    : rawCallRpc;
  const canBroadcast = !cfg.dryRun && cfg.liveTradingArmed;

  const resolvedWalletPubkey = walletKeypair
    ? walletKeypair.publicKey
    : (walletPubkey instanceof PublicKey ? walletPubkey : (walletPubkey ? new PublicKey(walletPubkey) : null));

  async function estimatePriorityFeeMicroLamports(writableKeys = [], {urgent = false} = {}) {
    const minFee = urgent
      ? Math.max(cfg.minPriorityMicroLamports, cfg.urgentMinPriorityMicroLamports)
      : cfg.minPriorityMicroLamports;
    const maxFee = urgent
      ? Math.max(cfg.maxPriorityMicroLamports, cfg.urgentMaxPriorityMicroLamports)
      : cfg.maxPriorityMicroLamports;
    const mult = urgent ? Math.max(1, Number(cfg.urgentPriorityMultiplier) || 2.0) : 1;
    try {
      const addresses = [...new Set(writableKeys.map(k => (k instanceof PublicKey ? k.toBase58() : String(k))))].slice(0, 32);
      const fees = await callRpc('getRecentPrioritizationFees', [addresses]);
      if (Array.isArray(fees) && fees.length > 0) {
        const vals = fees
          .map(f => Number(f?.prioritizationFee))
          .filter(v => Number.isFinite(v) && v >= 0)
          .sort((a, b) => a - b);
        if (vals.length > 0) {
          const p75 = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.75))];
          return Math.max(minFee, Math.min(maxFee, Math.round(p75 * mult)));
        }
      }
    } catch {
      // Fallback to configured default
    }
    return urgent ? Math.max(cfg.defaultPriorityMicroLamports, minFee) : cfg.defaultPriorityMicroLamports;
  }

  async function getLatestBlockhash() {
    const res = await callRpc('getLatestBlockhash', [{commitment: cfg.commitment}]);
    const val = res?.value ?? res;
    if (!val?.blockhash) throw new Error('RPC_LATEST_BLOCKHASH_MISSING');
    return {
      blockhash: val.blockhash,
      lastValidBlockHeight: Number(val.lastValidBlockHeight) || 0,
      slot: Number(res?.context?.slot) || 0
    };
  }

  async function checkAccountExistsOnChain(pubkeyStr) {
    const res = await callRpc('getAccountInfo', [pubkeyStr, {encoding: 'base64', commitment: cfg.commitment}]);
    const val = res?.value ?? null;
    return Boolean(val && val.lamports > 0);
  }

  function isBlockhashNotFoundErr(simErr) {
    if (!simErr) return false;
    if (simErr === 'BlockhashNotFound') return true;
    if (typeof simErr === 'string') return simErr.includes('BlockhashNotFound');
    try {
      return JSON.stringify(simErr).includes('BlockhashNotFound');
    } catch {
      return false;
    }
  }

  async function simulateVersionedTx(tx, {
    sigVerify = false,
    minContextSlot = 0,
    maxMinSlotRetries = 3,
    retryDelayMs = 300
  } = {}) {
    const wireBase64 = Buffer.from(tx.serialize()).toString('base64');
    const minSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));
    const retries = minSlot > 0 ? Math.max(0, Math.trunc(Number(maxMinSlotRetries) || 0)) : 0;
    const effRetryDelayMs = Math.max(10, Number(retryDelayMs) || 300);
    const baseCfg = {
      encoding: 'base64',
      commitment: cfg.commitment,
      sigVerify,
      replaceRecentBlockhash: false
    };
    let useMinSlotParam = minSlot > 0;
    let simRes;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const simCfg = useMinSlotParam ? {...baseCfg, minContextSlot: minSlot} : baseCfg;
      try {
        simRes = await callRpc('simulateTransaction', [wireBase64, simCfg]);
        break;
      } catch (err) {
        const msg = String(err?.message || '');
        const isUnsupportedParam = useMinSlotParam && (
          err?.rpcCode === -32602 ||
          /invalid param/i.test(msg)
        );
        const isMinSlotNotReached = useMinSlotParam && (
          err?.rpcCode === -32016 ||
          /Minimum context slot/i.test(msg)
        );
        if (isUnsupportedParam) {
          useMinSlotParam = false;
          simRes = await callRpc('simulateTransaction', [wireBase64, baseCfg]);
          break;
        }
        if (isMinSlotNotReached) {
          if (attempt < retries) {
            await sleep(effRetryDelayMs * (attempt + 1));
            continue;
          }
          useMinSlotParam = false;
          simRes = await callRpc('simulateTransaction', [wireBase64, baseCfg]);
          break;
        }
        throw err;
      }
    }
    const val = simRes?.value ?? simRes;
    return {
      ok: val?.err === null,
      err: val?.err ?? null,
      unitsConsumed: Number(val?.unitsConsumed ?? 0),
      logs: Array.isArray(val?.logs) ? val.logs : [],
      slot: Number(simRes?.context?.slot ?? 0)
    };
  }

  async function confirmSignature(signature, lastValidBlockHeight, {confirmTimeoutMs = null, rebroadcastFn = null} = {}) {
    const effTimeout = Number.isFinite(Number(confirmTimeoutMs)) && Number(confirmTimeoutMs) > 0
      ? Number(confirmTimeoutMs)
      : cfg.confirmTimeoutMs;
    const deadline = Date.now() + effTimeout;
    let pollCount = 0;
    while (Date.now() < deadline) {
      let st = null;
      try {
        const statusRes = await callRpc('getSignatureStatuses', [[signature], {searchTransactionHistory: true}]);
        st = statusRes?.value?.[0] ?? null;
      } catch {
        // Transient RPC/HTTP 429/502/503/timeout error: ignore and keep polling until deadline or blockHeight expiry
        st = null;
      }
      if (st) {
        if (st.err !== null && st.err !== undefined) {
          const err = new Error(`TX_ONCHAIN_FAILED:${JSON.stringify(st.err)}`);
          err.onChainErr = st.err;
          throw err;
        }
        if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') {
          return {confirmed: true, slot: Number(st.slot ?? 0), confirmationStatus: st.confirmationStatus};
        }
      } else if (pollCount > 0 && pollCount % 2 === 0 && typeof rebroadcastFn === 'function') {
        try {
          await rebroadcastFn();
        } catch {
          // Ignore transient rebroadcast errors; keep polling
        }
      }
      pollCount++;
      if (lastValidBlockHeight > 0) {
        try {
          const h = Number(await callRpc('getBlockHeight', [{commitment: cfg.commitment}]));
          if (Number.isFinite(h) && h > lastValidBlockHeight) {
            return {confirmed: false, expired: true, expiredByBlockHeight: true};
          }
        } catch {
          // Continue polling until deadline
        }
      }
      await sleep(cfg.confirmPollMs);
    }
    return {confirmed: false, expired: true, expiredByBlockHeight: false};
  }

  /**
   * Simulate and (only when dryRun===false && liveTradingArmed===true) sign, broadcast, and confirm a V0 tx.
   * Supports async buildTxForBlockhash, custom lastValidBlockHeight override (e.g. Jupiter /swap),
   * and idempotent on-chain existence check before any blockhash-expiry retry.
   */
  async function simulateAndSubmit({
    buildTxForBlockhash,
    extraSigners = [],
    priorityFeeKeys = [],
    idempotencyCheck = null,
    skipBlockhashFetch = false,
    confirmTimeoutMs = null,
    minContextSlot = 0,
    retryDelayMs = 300,
    urgent = false
  }) {
    const basePriorityMicroLamports = await estimatePriorityFeeMicroLamports(priorityFeeKeys, {urgent});
    const urgentCap = Math.max(cfg.maxPriorityMicroLamports, cfg.urgentMaxPriorityMicroLamports);
    const maxAttempts = Math.max(1, cfg.maxRetries + 1);
    const callerMinSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));
    const effRetryDelayMs = Math.max(10, Number(retryDelayMs) || 300);
    let lastError = null;
    let lastCandidateSig = null;
    let priorityMicroLamports = basePriorityMicroLamports;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      priorityMicroLamports = urgent && attempt > 1
        ? Math.min(urgentCap, Math.round(basePriorityMicroLamports * Math.pow(1.5, attempt - 1)))
        : basePriorityMicroLamports;
      // Idempotency guard BEFORE any retry: verify position/action didn't already land on-chain!
      if (canBroadcast && attempt > 1 && typeof idempotencyCheck === 'function') {
        const alreadyDone = await idempotencyCheck(attempt);
        if (alreadyDone) {
          return {
            status: 'CONFIRMED_IDEMPOTENT_EXISTS',
            broadcasted: true,
            alreadyOnChain: true,
            ...(lastCandidateSig ? {signature: lastCandidateSig} : {}),
            attempts: attempt - 1,
            priorityMicroLamports,
            ...(typeof alreadyDone === 'object' ? {idempotencyDetails: alreadyDone} : {})
          };
        }
      }

      let blockhash = null;
      let lastValidBlockHeight = 0;
      let blockhashSlot = 0;
      if (!skipBlockhashFetch) {
        ({blockhash, lastValidBlockHeight, slot: blockhashSlot} = await getLatestBlockhash());
      }
      const built = await buildTxForBlockhash({recentBlockhash: blockhash, priorityMicroLamports, attempt});
      if (built?.abortStatus) {
        return {
          status: built.abortStatus,
          broadcasted: false,
          priorityMicroLamports,
          attempts: attempt,
          details: built
        };
      }
      const tx = built.tx;
      const effectiveLastValidBlockHeight = Number(built.lastValidBlockHeight) > 0
        ? Number(built.lastValidBlockHeight)
        : lastValidBlockHeight;
      const effMinContextSlot = Math.max(callerMinSlot, Math.max(0, Math.trunc(Number(blockhashSlot) || 0)));

      // Mandatory pre-flight simulateTransaction
      if (canBroadcast) {
        if (!(walletKeypair instanceof Keypair)) {
          throw new Error('LIVE_BROADCAST_REQUIRES_WALLET_KEYPAIR');
        }
        tx.sign([walletKeypair, ...extraSigners]);
      }

      const simulation = await simulateVersionedTx(tx, {
        sigVerify: canBroadcast,
        minContextSlot: effMinContextSlot,
        retryDelayMs: effRetryDelayMs
      });
      if (!simulation.ok) {
        if (isBlockhashNotFoundErr(simulation.err) && attempt < maxAttempts) {
          await sleep(effRetryDelayMs * attempt);
          continue;
        }
        return {
          status: 'SIMULATION_FAILED',
          broadcasted: false,
          simulation,
          packetBytes: built.packetBytes,
          withinPacketLimit: built.withinPacketLimit,
          messageHash: built.messageHash,
          instructionNames: built.instructionNames,
          priorityMicroLamports,
          attempts: attempt,
          details: built
        };
      }

      // DRY_RUN safety stop: never sign/broadcast
      if (!canBroadcast) {
        return {
          status: 'DRY_RUN_SIMULATED',
          broadcasted: false,
          dryRun: true,
          liveTradingArmed: cfg.liveTradingArmed,
          simulation,
          packetBytes: built.packetBytes,
          withinPacketLimit: built.withinPacketLimit,
          messageHash: built.messageHash,
          instructionNames: built.instructionNames,
          priorityMicroLamports,
          attempts: attempt,
          details: built
        };
      }

      // Live armed broadcast
      const sigBytes = tx.signatures?.[0];
      if (sigBytes && sigBytes.length === 64 && sigBytes.some(b => b !== 0)) {
        lastCandidateSig = bs58.encode(sigBytes);
      }
      const wireBase64 = Buffer.from(tx.serialize()).toString('base64');
      const sendOpts = {encoding: 'base64', skipPreflight: true, maxRetries: 0, preflightCommitment: cfg.commitment};
      let signature;
      try {
        signature = await callRpc('sendTransaction', [wireBase64, sendOpts]);
      } catch (err) {
        lastError = err;
        // On transient transport/timeout error (no deterministic rpcCode), pause briefly before next attempt
        // so idempotencyCheck at top of attempt+1 catches any tx that actually reached the leader.
        if (err?.rpcCode == null && attempt < maxAttempts) {
          await sleep(effRetryDelayMs * attempt);
        }
        continue;
      }

      const rebroadcastFn = async () => {
        await callRpc('sendTransaction', [wireBase64, sendOpts]);
      };
      const conf = await confirmSignature(signature, effectiveLastValidBlockHeight, {confirmTimeoutMs, rebroadcastFn});
      if (conf.confirmed) {
        return {
          status: 'CONFIRMED',
          broadcasted: true,
          signature,
          slot: conf.slot,
          confirmationStatus: conf.confirmationStatus,
          simulation,
          packetBytes: built.packetBytes,
          withinPacketLimit: built.withinPacketLimit,
          messageHash: built.messageHash,
          instructionNames: built.instructionNames,
          priorityMicroLamports,
          attempts: attempt,
          details: built
        };
      }
      lastError = new Error('BLOCKHASH_EXPIRED_BEFORE_CONFIRMATION');
    }

    // Final idempotency check after retries exhausted
    if (typeof idempotencyCheck === 'function') {
      const alreadyDone = await idempotencyCheck(maxAttempts + 1);
      if (alreadyDone) {
        return {
          status: 'CONFIRMED_IDEMPOTENT_EXISTS',
          broadcasted: true,
          alreadyOnChain: true,
          ...(lastCandidateSig ? {signature: lastCandidateSig} : {}),
          attempts: maxAttempts,
          priorityMicroLamports,
          ...(typeof alreadyDone === 'object' ? {idempotencyDetails: alreadyDone} : {})
        };
      }
    }

    throw lastError ?? new Error('TX_SUBMISSION_FAILED');
  }

  /**
   * Execute Task 3 atomic <=24-bin pure-SOL single-sided open:
   * 1) Validate Section 0 bounds & capital cap;
   * 2) Generate & atomically persist Position Keypair (0600) BEFORE simulation/broadcast;
   * 3) Check WSOL/TokenX ATA state;
   * 4) Build <=1232B single V0 tx, simulateTransaction, and (if armed) broadcast with idempotent retry.
   */
  async function executeOpenPureSolBid({
    market,
    plan,
    existingWsolLamports = 0n,
    wsolAtaExists = false,
    tokenXAtaExists = false,
    positionKeypair = null
  }) {
    if (!resolvedWalletPubkey) {
      throw new Error('WALLET_PUBKEY_REQUIRED');
    }
    const lowerBinId = plan?.lowerBinId;
    const upperBinId = plan?.upperBinId;
    const binCount = upperBinId - lowerBinId + 1;
    if (binCount < MIN_BID_BINS || binCount > MAX_BID_BINS) {
      throw new Error(`OPEN_BIN_COUNT_OUT_OF_BOUNDS:${binCount}`);
    }
    const amountYSol = Number(plan?.amountYSol ?? 0);
    if (!Number.isFinite(amountYSol) || amountYSol <= 0) {
      throw new Error('INVALID_PLAN_AMOUNT_Y_SOL');
    }
    if (amountYSol > cfg.maxSolPerPosition + 1e-9) {
      throw new Error(`POSITION_SOL_CAP_EXCEEDED:${amountYSol}>${cfg.maxSolPerPosition}`);
    }
    if (plan?.amountX != null && Number(plan.amountX) !== 0) {
      throw new Error('PURE_SOL_OPEN_FORBIDS_TOKEN_X');
    }
    const amountYRaw = plan?.amountYRaw ? BigInt(plan.amountYRaw) : humanToRaw(amountYSol, 9);
    const haveWsol = BigInt(existingWsolLamports || 0n);
    const wrapLamports = amountYRaw > haveWsol ? amountYRaw - haveWsol : 0n;

    // Step 1: Generate Position Keypair and ATOMICALLY PERSIST (0600) BEFORE any RPC simulation/broadcast!
    const posKp = positionKeypair instanceof Keypair ? positionKeypair : keypairFactory();
    const persisted = await persistPositionKeypairAtomic({
      positionKeypair: posKp,
      pool: market.pool,
      lowerBinId,
      upperBinId,
      positionsDir
    });

    // Step 2: Check on-chain idempotency before first attempt (in case a persisted keypair is replayed)
    const alreadyOnChain = await checkAccountExistsOnChain(persisted.positionPubkey);
    if (alreadyOnChain) {
      return {
        status: 'CONFIRMED_IDEMPOTENT_EXISTS',
        action: 'OPEN_PURE_SOL_BID',
        broadcasted: false,
        alreadyOnChain: true,
        positionPubkey: persisted.positionPubkey,
        positionKeyFile: persisted.filePath,
        pool: market.pool
      };
    }

    const res = await simulateAndSubmit({
      buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => buildAtomicPureSolOpenTx({
        walletPubkey: resolvedWalletPubkey,
        positionPubkey: posKp.publicKey,
        market,
        lowerBinId,
        upperBinId,
        amountYRaw,
        recentBlockhash,
        wrapLamports,
        createWsolAta: !wsolAtaExists || wrapLamports > 0n,
        createTokenXAta: !tokenXAtaExists,
        maxActiveBinSlippage: plan?.maxActiveBinSlippage ?? cfg.maxActiveBinSlippage,
        computeUnits: cfg.openComputeUnits,
        priorityMicroLamports
      }),
      extraSigners: [posKp],
      priorityFeeKeys: [market.pool, market.vaultY],
      idempotencyCheck: () => checkAccountExistsOnChain(persisted.positionPubkey)
    });

    return {
      ...res,
      action: 'OPEN_PURE_SOL_BID',
      pool: market.pool,
      positionPubkey: persisted.positionPubkey,
      positionKeyFile: persisted.filePath,
      amountYSol,
      wrapLamports: wrapLamports.toString()
    };
  }

  /**
   * Execute Task 3 atomic withdraw (10000 bps) + claim_fee + close_position (reclaiming ~0.0574 SOL rent).
   * For extended PositionV2 accounts (> 70 bins), automatically chunks into sequential <= 70-bin V0 txs
   * with close_position2 on the final chunk so every tx remains <= 1232 bytes.
   */
  async function executeClosePosition({
    market,
    positionPubkey,
    lowerBinId,
    upperBinId,
    positionVersion = 'V2',
    bpsToRemove = 10000,
    isEmpty = false,
    includeClaimFee = true,
    ensureUserAtas = true,
    urgent = false
  }) {
    if (!resolvedWalletPubkey) {
      throw new Error('WALLET_PUBKEY_REQUIRED');
    }
    const posStr = positionPubkey instanceof PublicKey ? positionPubkey.toBase58() : new PublicKey(positionPubkey).toBase58();
    const lo = Math.trunc(Number(lowerBinId));
    const hi = Math.trunc(Number(upperBinId));
    const width = hi - lo + 1;
    const isV1 = String(positionVersion || 'V2').toUpperCase() === 'V1';

    if (!isV1 && !isEmpty && width > MAX_BINS_PER_CLOSE_CHUNK) {
      const chunks = buildClosePositionChunks(lo, hi, MAX_BINS_PER_CLOSE_CHUNK);
      const chunkReceipts = [];
      let maxPacketBytes = 0;
      let maxSlot = 0;
      let finalClosePacketBytes = null;

      for (let idx = 0; idx < chunks.length; idx++) {
        const ch = chunks[idx];
        const isFinal = idx === chunks.length - 1;
        // In DRY_RUN, prior chunks are not broadcast, so simulating close_position2 on the final chunk
        // would fail 6030 NonEmptyPosition; verify the final close tx packet <= 1232B separately, and
        // simulate remove_liquidity_by_range2 + claim_fee2 on every chunk.
        if (isFinal && !canBroadcast && bpsToRemove >= 10000) {
          const builtWithClose = buildAtomicClosePositionTx({
            walletPubkey: resolvedWalletPubkey,
            positionPubkey: posStr,
            market,
            lowerBinId: ch.lowerBinId,
            upperBinId: ch.upperBinId,
            recentBlockhash: PublicKey.default.toBase58(),
            positionVersion: 'V2',
            bpsToRemove,
            isEmpty: false,
            includeClaimFee,
            includeClosePosition: true,
            ensureUserAtas: false,
            computeUnits: cfg.closeComputeUnits,
            priorityMicroLamports: cfg.defaultPriorityMicroLamports
          });
          finalClosePacketBytes = builtWithClose.packetBytes;
          if (finalClosePacketBytes > maxPacketBytes) maxPacketBytes = finalClosePacketBytes;
        }

        const includeCloseForSimOrLive = isFinal && canBroadcast && bpsToRemove >= 10000;
        const chRes = await simulateAndSubmit({
          minContextSlot: maxSlot,
          buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => buildAtomicClosePositionTx({
            walletPubkey: resolvedWalletPubkey,
            positionPubkey: posStr,
            market,
            lowerBinId: ch.lowerBinId,
            upperBinId: ch.upperBinId,
            recentBlockhash,
            positionVersion: 'V2',
            bpsToRemove,
            isEmpty: false,
            includeClaimFee,
            includeClosePosition: includeCloseForSimOrLive,
            ensureUserAtas: ensureUserAtas && idx === 0,
            computeUnits: cfg.closeComputeUnits,
            priorityMicroLamports
          }),
          extraSigners: [],
          priorityFeeKeys: [market.pool, posStr],
          urgent,
          idempotencyCheck: isFinal ? (async () => !(await checkAccountExistsOnChain(posStr))) : null
        });

        const chBytes = Number(chRes.packetBytes) || 0;
        if (chBytes > maxPacketBytes) maxPacketBytes = chBytes;
        if (Number(chRes.slot) > maxSlot) maxSlot = Number(chRes.slot);
        chunkReceipts.push({
          chunkIndex: idx + 1,
          lowerBinId: ch.lowerBinId,
          upperBinId: ch.upperBinId,
          binCount: ch.binCount,
          includeClosePosition: isFinal && bpsToRemove >= 10000,
          ...chRes
        });

        const chOk = chRes.status === 'DRY_RUN_SIMULATED' ||
          chRes.status === 'CONFIRMED' ||
          chRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
        if (!chOk) {
          return {
            ...chRes,
            action: 'CLOSE_POSITION_CHUNKED',
            pool: market.pool,
            positionPubkey: posStr,
            chunked: true,
            chunkCount: chunks.length,
            chunks: chunkReceipts,
            packetBytes: maxPacketBytes,
            withinPacketLimit: maxPacketBytes <= SOLANA_PACKET_LIMIT_BYTES,
            finalClosePacketBytes
          };
        }
      }

      const lastChunk = chunkReceipts[chunkReceipts.length - 1];
      return {
        ...lastChunk,
        action: 'CLOSE_POSITION_CHUNKED',
        pool: market.pool,
        positionPubkey: posStr,
        chunked: true,
        chunkCount: chunks.length,
        chunks: chunkReceipts,
        packetBytes: maxPacketBytes,
        withinPacketLimit: maxPacketBytes <= SOLANA_PACKET_LIMIT_BYTES,
        finalClosePacketBytes,
        slot: maxSlot || lastChunk?.slot || 0
      };
    }

    const res = await simulateAndSubmit({
      buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => buildAtomicClosePositionTx({
        walletPubkey: resolvedWalletPubkey,
        positionPubkey: posStr,
        market,
        lowerBinId,
        upperBinId,
        recentBlockhash,
        positionVersion,
        bpsToRemove,
        isEmpty,
        includeClaimFee,
        ensureUserAtas,
        computeUnits: cfg.closeComputeUnits,
        priorityMicroLamports
      }),
      extraSigners: [],
      priorityFeeKeys: [market.pool, posStr],
      urgent,
      // On close retry, if position account is already gone (null), close already succeeded!
      idempotencyCheck: async () => !(await checkAccountExistsOnChain(posStr))
    });

    return {
      ...res,
      action: isEmpty ? 'CLOSE_EMPTY_POSITION' : 'CLOSE_POSITION_ATOMIC',
      pool: market.pool,
      positionPubkey: posStr
    };
  }

  return {
    config: cfg,
    canBroadcast,
    walletPubkey: resolvedWalletPubkey?.toBase58() ?? null,
    executeOpenPureSolBid,
    executeClosePosition,
    simulateAndSubmit,
    estimatePriorityFeeMicroLamports,
    checkAccountExistsOnChain
  };
}
