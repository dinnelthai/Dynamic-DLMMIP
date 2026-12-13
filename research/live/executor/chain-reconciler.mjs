import {readFile, readdir} from 'node:fs/promises';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {PublicKey} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getTransferFeeAmount,
  unpackAccount,
  unpackMint
} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import sdk, {
  deriveBinArray,
  getBinArrayIndexesCoverage,
  getBinArrayLowerUpperBinId,
  positionV2Filter,
  positionOwnerFilter,
  POSITION_MAX_LENGTH
} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {q64ToHumanPrice, rawToHuman} from '../cockpit/simulator-core.mjs';
import {WSOL_MINT} from './positive-ev-policy.mjs';

const BN = anchor.BN;
const CLASSIC_TOKEN_STR = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022_STR = TOKEN_2022_PROGRAM_ID.toBase58();
const MAX_MULTI_ACCOUNTS = 100;
const POSITION_MIN_SIZE = 8112;
const POSITION_BIN_DATA_SIZE = 112;
const POSITION_V1_MIN_BYTES = 7560;
const DEFAULT_BIN_PER_POSITION = 70;

// sha256("account:Position")[0..8] and sha256("account:PositionV2")[0..8]
export const POSITION_V1_DISCRIMINATOR = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);
export const POSITION_V2_DISCRIMINATOR = Buffer.from([117, 176, 212, 199, 245, 180, 133, 182]);

const CANONICAL_MINT_DECIMALS = new Map([
  [WSOL_MINT, {decimals: 9, tokenProgramId: CLASSIC_TOKEN_STR}],
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', {decimals: 6, tokenProgramId: CLASSIC_TOKEN_STR}],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', {decimals: 6, tokenProgramId: CLASSIC_TOKEN_STR}]
]);

export function positionV1Filter() {
  return {
    memcmp: {
      bytes: bs58.encode(POSITION_V1_DISCRIMINATOR),
      offset: 0
    }
  };
}

export {positionV2Filter, positionOwnerFilter};

function readU64LE(buf, offset) {
  return buf.readBigUInt64LE(offset);
}

function readU128LE(buf, offset) {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return lo + (hi << 64n);
}

function toBigIntUint(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : 0n;
  if (v == null) return 0n;
  const s = v.toString();
  return /^\d+$/.test(s) ? BigInt(s) : 0n;
}

function decodeBase64Account(rawAcc) {
  if (!rawAcc) return null;
  if (Buffer.isBuffer(rawAcc.data)) {
    return {
      data: rawAcc.data,
      owner: rawAcc.owner instanceof PublicKey ? rawAcc.owner : new PublicKey(rawAcc.owner),
      executable: Boolean(rawAcc.executable),
      lamports: BigInt(rawAcc.lamports ?? 0),
      rentEpoch: rawAcc.rentEpoch ?? 0
    };
  }
  if (!Array.isArray(rawAcc.data) || rawAcc.data[1] !== 'base64' || typeof rawAcc.data[0] !== 'string') {
    return null;
  }
  return {
    data: Buffer.from(rawAcc.data[0], 'base64'),
    owner: new PublicKey(rawAcc.owner),
    executable: Boolean(rawAcc.executable),
    lamports: BigInt(rawAcc.lamports ?? 0),
    rentEpoch: rawAcc.rentEpoch ?? 0
  };
}

/**
 * Decode a raw Meteora DLMM Position (V1) or PositionV2 (including extended >70-bin accounts)
 * directly from on-chain account bytes.
 */
export function decodePositionAccountData(data, coder) {
  if (!Buffer.isBuffer(data) || data.length < 72) {
    throw new Error('POSITION_ACCOUNT_TOO_SHORT');
  }
  const disc = data.subarray(0, 8);

  if (disc.equals(POSITION_V2_DISCRIMINATOR)) {
    if (data.length < 8 + POSITION_MIN_SIZE) {
      throw new Error('POSITION_V2_DATA_TRUNCATED');
    }
    const base = coder.decode('PositionV2', data);
    const lbPair = new PublicKey(base.lb_pair).toBase58();
    const owner = new PublicKey(base.owner).toBase58();
    const operator = base.operator ? new PublicKey(base.operator).toBase58() : PublicKey.default.toBase58();
    const feeOwner = base.fee_owner ? new PublicKey(base.fee_owner).toBase58() : PublicKey.default.toBase58();
    const lowerBinId = Number(base.lower_bin_id);
    const upperBinId = Number(base.upper_bin_id);
    const width = upperBinId - lowerBinId + 1;
    const maxLen = Number(POSITION_MAX_LENGTH?.toString?.() ?? 1400);
    if (!Number.isInteger(lowerBinId) || !Number.isInteger(upperBinId) || width < 1 || width > maxLen) {
      throw new Error('POSITION_V2_INVALID_BIN_RANGE');
    }

    const liquidityShares = (base.liquidity_shares ?? []).map(toBigIntUint);
    const feeInfos = (base.fee_infos ?? []).map(f => ({
      feeXPerTokenComplete: toBigIntUint(f.fee_x_per_token_complete),
      feeYPerTokenComplete: toBigIntUint(f.fee_y_per_token_complete),
      feeXPending: toBigIntUint(f.fee_x_pending),
      feeYPending: toBigIntUint(f.fee_y_pending)
    }));
    let totalRewardPendingRaw = 0n;
    const baseRewards = base.reward_infos ?? [];
    const baseRewardCount = Math.min(width, baseRewards.length);
    for (let i = 0; i < baseRewardCount; i++) {
      const pendings = baseRewards[i]?.reward_pendings ?? [];
      for (const p of pendings) {
        totalRewardPendingRaw += toBigIntUint(p);
      }
    }

    // Decode extended PositionBinData entries if position spans > 70 bins
    if (width > DEFAULT_BIN_PER_POSITION) {
      const extCount = width - DEFAULT_BIN_PER_POSITION;
      const extStart = 8 + POSITION_MIN_SIZE;
      if (data.length < extStart + extCount * POSITION_BIN_DATA_SIZE) {
        throw new Error('POSITION_V2_EXTENDED_DATA_TRUNCATED');
      }
      for (let i = 0; i < extCount; i++) {
        const off = extStart + i * POSITION_BIN_DATA_SIZE;
        // PositionBinData layout (112 bytes):
        // liquidity_share: u128 (16), reward_info: UserRewardInfo (48 = 32 completes + 16 pendings), fee_info: FeeInfo (48)
        const share = readU128LE(data, off);
        const rewardPendingOff = off + 16 + 32;
        totalRewardPendingRaw += readU64LE(data, rewardPendingOff) + readU64LE(data, rewardPendingOff + 8);
        const feeOff = off + 16 + 48;
        const feeXPerTokenComplete = readU128LE(data, feeOff);
        const feeYPerTokenComplete = readU128LE(data, feeOff + 16);
        const feeXPending = readU64LE(data, feeOff + 32);
        const feeYPending = readU64LE(data, feeOff + 40);
        liquidityShares.push(share);
        feeInfos.push({feeXPerTokenComplete, feeYPerTokenComplete, feeXPending, feeYPending});
      }
    }

    return {
      version: 'V2',
      lbPair,
      owner,
      operator,
      feeOwner,
      lowerBinId,
      upperBinId,
      width,
      lastUpdatedAt: Number(base.last_updated_at?.toString?.() ?? 0),
      lockReleasePointRaw: toBigIntUint(base.lock_release_point).toString(),
      totalClaimedFeeXRaw: toBigIntUint(base.total_claimed_fee_x_amount).toString(),
      totalClaimedFeeYRaw: toBigIntUint(base.total_claimed_fee_y_amount).toString(),
      totalRewardPendingRaw,
      liquidityShares: liquidityShares.slice(0, width),
      feeInfos: feeInfos.slice(0, width)
    };
  }

  if (disc.equals(POSITION_V1_DISCRIMINATOR)) {
    if (data.length < POSITION_V1_MIN_BYTES) {
      throw new Error('POSITION_V1_DATA_TRUNCATED');
    }
    // Meteora DLMM Position (V1) #[repr(C)] layout (7560 bytes):
    // 0..8: discriminator
    // 8..40: lb_pair (32)
    // 40..72: owner (32)
    // 72..632: liquidity_shares [u64; 70] (560 bytes -> lifted << 64n to Q64 u128)
    // 632..3992: reward_infos [UserRewardInfo; 70] (3360 bytes)
    // 3992..7352: fee_infos [FeeInfo; 70] (3360 bytes)
    // 7352..7356: lower_bin_id i32
    // 7356..7360: upper_bin_id i32
    // 7360..7368: last_updated_at i64
    // 7368..7376: total_claimed_fee_x_amount u64
    // 7376..7384: total_claimed_fee_y_amount u64
    // 7384..7400: total_claimed_rewards [u64; 2]
    // 7400..7560: _reserved [u8; 160]
    const lbPair = new PublicKey(data.subarray(8, 40)).toBase58();
    const owner = new PublicKey(data.subarray(40, 72)).toBase58();
    const lowerBinId = data.readInt32LE(7352);
    const upperBinId = data.readInt32LE(7356);
    const width = upperBinId - lowerBinId + 1;
    if (width < 1 || width > DEFAULT_BIN_PER_POSITION) {
      throw new Error('POSITION_V1_INVALID_BIN_RANGE');
    }
    const lastUpdatedAt = Number(data.readBigInt64LE(7360));
    const totalClaimedFeeXRaw = readU64LE(data, 7368).toString();
    const totalClaimedFeeYRaw = readU64LE(data, 7376).toString();

    const liquidityShares = [];
    const feeInfos = [];
    let totalRewardPendingRaw = 0n;
    for (let i = 0; i < width; i++) {
      // Lift V1 u64 share into Q64 u128 space to match Bin.liquidity_supply and IntegerKernel.positionBin
      liquidityShares.push(readU64LE(data, 72 + i * 8) << 64n);
      const rOff = 632 + i * 48 + 32;
      totalRewardPendingRaw += readU64LE(data, rOff) + readU64LE(data, rOff + 8);
      const fOff = 3992 + i * 48;
      feeInfos.push({
        feeXPerTokenComplete: readU128LE(data, fOff),
        feeYPerTokenComplete: readU128LE(data, fOff + 16),
        feeXPending: readU64LE(data, fOff + 32),
        feeYPending: readU64LE(data, fOff + 40)
      });
    }

    return {
      version: 'V1',
      lbPair,
      owner,
      operator: PublicKey.default.toBase58(),
      feeOwner: PublicKey.default.toBase58(),
      lowerBinId,
      upperBinId,
      width,
      lastUpdatedAt,
      lockReleasePointRaw: '0',
      totalClaimedFeeXRaw,
      totalClaimedFeeYRaw,
      totalRewardPendingRaw,
      liquidityShares,
      feeInfos
    };
  }

  throw new Error('UNSUPPORTED_POSITION_DISCRIMINATOR');
}

export function createJsonRpcCaller({
  rpcUrl,
  fetcher = fetch,
  timeoutMs = 10000,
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

export function isZanRpcUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    return /(^|\.)zan\.top$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export async function loadTrackedPositionPubkeys(positionsDir) {
  if (!positionsDir) return [];
  try {
    const entries = await readdir(positionsDir);
    const out = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const base = name.slice(0, -5);
      try {
        out.push(new PublicKey(base).toBase58());
      } catch {
        // Ignore non-pubkey json files
      }
    }
    return [...new Set(out)];
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Create a Truth-from-Chain wallet & Meteora DLMM position reconciler.
 * Never trusts in-memory shadow state; reconstructs exact SOL/WSOL, Position/PositionV2,
 * BinArray principal + unclaimed fees, rent lamports, and residual Token X ATAs from chain bytes.
 */
export function createChainReconciler({
  idlPath = null,
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  rpcCall = null,
  fetcher = fetch,
  commitment = 'confirmed',
  timeoutMs = 10000,
  rateLimitRetryMs = 350,
  onRpcCall = null,
  positionsDir = null,
  useGpa = 'auto',
  tokenScanIntervalMs = 0,
  nowFn = () => Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms))
} = {}) {
  let coder = null;
  let totalRpcCalls = 0;
  let gpaDisabledUntilMs = 0;
  const defaultPositionsDir = positionsDir;
  const defaultUseGpa = useGpa;
  const defaultTokenScanIntervalMs = Math.max(0, Number(tokenScanIntervalMs) || 0);
  const lastTokenScanCache = new Map();
  const mintMetaCache = new Map(CANONICAL_MINT_DECIMALS);
  const callRpc = rpcCall ?? createJsonRpcCaller({rpcUrl, fetcher, timeoutMs, rateLimitRetryMs, onRpcCall, sleep});

  async function invokeRpc(method, params) {
    totalRpcCalls++;
    if (rpcCall && typeof onRpcCall === 'function') {
      const t0 = Date.now();
      try {
        const res = await callRpc(method, params);
        try { onRpcCall({method, latencyMs: Math.max(0, Date.now() - t0), ok: true, status: 200, is429: false, tsMs: Date.now()}); } catch {}
        return res;
      } catch (err) {
        const is429 = err?.httpStatus === 429 || err?.rpcCode === -32005 || /RPC_HTTP_429/.test(String(err?.message || ''));
        try { onRpcCall({method, latencyMs: Math.max(0, Date.now() - t0), ok: false, status: err?.httpStatus ?? 0, is429, tsMs: Date.now()}); } catch {}
        throw err;
      }
    }
    return callRpc(method, params);
  }

  async function ensureCoder() {
    if (!coder) {
      let idlObj = null;
      if (idlPath) {
        try {
          idlObj = JSON.parse(await readFile(idlPath, 'utf8'));
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
      }
      coder = new anchor.BorshAccountsCoder(idlObj || sdk.IDL);
    }
    return coder;
  }

  async function fetchMultipleAccountsBatched(addresses, {minContextSlot = 0} = {}) {
    const uniq = [...new Set(addresses.filter(Boolean))];
    const map = new Map();
    let maxSlot = 0;
    let calls = 0;
    if (!uniq.length) return {map, slot: 0, calls: 0};

    const chunks = [];
    for (let i = 0; i < uniq.length; i += MAX_MULTI_ACCOUNTS) {
      chunks.push(uniq.slice(i, i + MAX_MULTI_ACCOUNTS));
    }

    const rpcCfg = minContextSlot > 0
      ? {encoding: 'base64', commitment, minContextSlot}
      : {encoding: 'base64', commitment};
    const results = await Promise.all(chunks.map(chunk => {
      calls++;
      return invokeRpc('getMultipleAccounts', [chunk, rpcCfg]);
    }));

    results.forEach((res, ci) => {
      const slot = Number(res?.context?.slot) || 0;
      if (slot > maxSlot) maxSlot = slot;
      const vals = Array.isArray(res?.value) ? res.value : [];
      const chunk = chunks[ci];
      for (let i = 0; i < chunk.length; i++) {
        map.set(chunk[i], decodeBase64Account(vals[i]));
      }
    });

    return {map, slot: maxSlot, calls};
  }

  function resolveMintMeta(mintStr, rec) {
    const cached = mintMetaCache.get(mintStr);
    if (cached) return cached;
    if (!rec) return {decimals: 6, tokenProgramId: CLASSIC_TOKEN_STR, provisional: true};
    const is2022 = rec.owner.equals(TOKEN_2022_PROGRAM_ID);
    const prog = is2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    try {
      const unpacked = unpackMint(new PublicKey(mintStr), {
        data: rec.data,
        owner: rec.owner,
        executable: rec.executable,
        lamports: Number(rec.lamports),
        rentEpoch: rec.rentEpoch
      }, prog);
      const meta = {
        decimals: unpacked.decimals,
        tokenProgramId: is2022 ? TOKEN_2022_STR : CLASSIC_TOKEN_STR
      };
      if (mintMetaCache.size >= 512) {
        mintMetaCache.delete(mintMetaCache.keys().next().value);
      }
      mintMetaCache.set(mintStr, meta);
      return meta;
    } catch {
      return {decimals: 6, tokenProgramId: is2022 ? TOKEN_2022_STR : CLASSIC_TOKEN_STR, provisional: true};
    }
  }

  /**
   * Reconcile complete wallet + Meteora DLMM Position/PositionV2 + Token ATA state from chain.
   *
   * @param {string|PublicKey} walletInput
   * @param {object} [options]
   * @param {Record<string,string>|Map<string,string>} [options.knownPoolByMint] Optional map mintX -> lbPair address to value residual Token X ATAs on-chain
   * @param {Record<string,number>|Map<string,number>} [options.priceByMintSol] Optional fallback price map (SOL per Token X)
   * @param {number} [options.minContextSlot] Optional minimum context slot (retries with backoff on load-balanced RPC lag)
   * @param {string[]} [options.expectedAbsentPositions] Optional closed position addresses that must no longer appear
   * @param {number} [options.maxLagRetries] Max slot-lag retry attempts (default 5)
   * @param {number} [options.lagRetryMs] Base backoff delay ms for slot-lag retries (default 400)
   */
  async function reconcileWallet(walletInput, {
    knownPoolByMint = null,
    priceByMintSol = null,
    minContextSlot = 0,
    expectedAbsentPositions = null,
    maxLagRetries = 3,
    lagRetryMs = 400,
    includeV1Positions = true,
    positionsDir = defaultPositionsDir,
    knownPositionPubkeys = [],
    useGpa = defaultUseGpa,
    forceFullTokenScan = false
  } = {}) {
    const minSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));
    const absentSet = new Set(Array.isArray(expectedAbsentPositions) ? expectedAbsentPositions.filter(Boolean).map(String) : []);
    const effForceFullTokenScan = Boolean(forceFullTokenScan || minSlot > 0 || absentSet.size > 0);
    const retries = Math.max(0, Math.trunc(Number(maxLagRetries) || 0));
    let useMinSlotParam = true;
    let lastSnap = null;
    let lastErr = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const snap = await reconcileWalletOnce(walletInput, {
          knownPoolByMint,
          priceByMintSol,
          minContextSlot: useMinSlotParam ? minSlot : 0,
          allowMinContextSlotParam: useMinSlotParam,
          includeV1Positions,
          positionsDir,
          knownPositionPubkeys,
          useGpa,
          forceFullTokenScan: effForceFullTokenScan
        });
        lastSnap = snap;
        const slotLagged = minSlot > 0 && snap.slot > 0 && snap.slot < minSlot;
        const closedStillPresent = absentSet.size > 0 && snap.positions.some(p => absentSet.has(p.address));
        if (!slotLagged && !closedStillPresent) {
          return snap;
        }
        if (attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 400) * (attempt + 1));
          continue;
        }
        return snap;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || '');
        const isMinSlotNotReached = err?.rpcCode === -32016 || /Minimum context slot/i.test(msg);
        const isUnsupportedMinSlotParam = useMinSlotParam && err?.rpcCode === -32602;
        const isCrossSlotLagErr =
          /position share exceeds supply/i.test(msg) ||
          /fee checkpoint exceeds current growth/i.test(msg) ||
          /MISSING_BIN_ARRAY_FOR_ACTIVE_SHARE/i.test(msg);
        if (isUnsupportedMinSlotParam) {
          useMinSlotParam = false;
          if (attempt === retries) {
            return reconcileWalletOnce(walletInput, {
              knownPoolByMint,
              priceByMintSol,
              minContextSlot: 0,
              allowMinContextSlotParam: false,
              includeV1Positions
            });
          }
          continue;
        }
        if ((isMinSlotNotReached || isCrossSlotLagErr) && attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 400) * (attempt + 1));
          continue;
        }
        if (isMinSlotNotReached && useMinSlotParam) {
          // Final fallback without minContextSlot param if RPC node remained behind after all retries
          useMinSlotParam = false;
          return reconcileWalletOnce(walletInput, {
            knownPoolByMint,
            priceByMintSol,
            minContextSlot: 0,
            allowMinContextSlotParam: false,
            includeV1Positions
          });
        }
        throw err;
      }
    }

    if (lastSnap) return lastSnap;
    throw lastErr ?? new Error('RECONCILE_WALLET_FAILED');
  }

  async function reconcileWalletOnce(walletInput, {
    knownPoolByMint = null,
    priceByMintSol = null,
    minContextSlot = 0,
    allowMinContextSlotParam = true,
    includeV1Positions = true,
    positionsDir = defaultPositionsDir,
    knownPositionPubkeys = [],
    useGpa = defaultUseGpa,
    forceFullTokenScan = false
  } = {}) {
    const walletKey = walletInput instanceof PublicKey ? walletInput : new PublicKey(walletInput);
    const wallet = walletKey.toBase58();
    const activeCoder = await ensureCoder();
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), walletKey, false, TOKEN_PROGRAM_ID).toBase58();
    const rpcBefore = totalRpcCalls;
    const effMinSlot = allowMinContextSlotParam ? Math.max(0, Math.trunc(Number(minContextSlot) || 0)) : 0;
    let maxSlot = 0;

    const baseRpcCfg = effMinSlot > 0
      ? {encoding: 'base64', commitment, minContextSlot: effMinSlot}
      : {encoding: 'base64', commitment};
    const gpaV2Cfg = effMinSlot > 0
      ? {encoding: 'base64', commitment, withContext: true, minContextSlot: effMinSlot, filters: [positionV2Filter(), positionOwnerFilter(walletKey)]}
      : {encoding: 'base64', commitment, withContext: true, filters: [positionV2Filter(), positionOwnerFilter(walletKey)]};
    const gpaV1Cfg = effMinSlot > 0
      ? {encoding: 'base64', commitment, withContext: true, minContextSlot: effMinSlot, filters: [positionV1Filter(), positionOwnerFilter(walletKey)]}
      : {encoding: 'base64', commitment, withContext: true, filters: [positionV1Filter(), positionOwnerFilter(walletKey)]};

    const shouldTryGpa = useGpa === true || (useGpa === 'auto' && !isZanRpcUrl(rpcUrl) && Date.now() >= gpaDisabledUntilMs);

    const fetchTrackedPositionsAsGpaShape = async () => {
      const diskKeys = await loadTrackedPositionPubkeys(positionsDir);
      const memKeys = Array.isArray(knownPositionPubkeys) ? knownPositionPubkeys.filter(Boolean).map(String) : [];
      const uniqKeys = [...new Set([...diskKeys, ...memKeys])];
      if (!uniqKeys.length) return {context: {slot: 0}, value: []};
      const tracked = await fetchMultipleAccountsBatched(uniqKeys, {minContextSlot: effMinSlot});
      const items = [];
      for (const [addr, acc] of tracked.map.entries()) {
        if (!acc || !acc.owner.equals(PROGRAM) || acc.executable) continue;
        items.push({
          pubkey: addr,
          account: {
            data: [acc.data.toString('base64'), 'base64'],
            owner: acc.owner.toBase58(),
            lamports: Number(acc.lamports),
            executable: acc.executable,
            rentEpoch: acc.rentEpoch
          }
        });
      }
      return {context: {slot: tracked.slot}, value: items};
    };

    const isGpaTimeoutOrDisabled = err => {
      const msg = String(err?.message || '');
      return err?.name === 'AbortError' || err?.name === 'TimeoutError' ||
        /timeout|aborted|getProgramAccounts|disabled|excluded from account secondary indexes/i.test(msg);
    };

    // Pass 1: Parallel RPC discovery of native SOL, SPL/Token-2022 token accounts, and PositionV2 (+ optional Position V1) accounts.
    // When idle (no positions, no residuals, no closable empty ATAs, and native/WSOL lamports unchanged within tokenScanIntervalMs),
    // skip redundant getTokenAccountsByOwner calls to cut idle RPC credit burn by ~40%+.
    const nowMs = nowFn();
    const cachedScan = lastTokenScanCache.get(wallet);
    const memKeysCount = Array.isArray(knownPositionPubkeys) ? knownPositionPubkeys.filter(Boolean).length : 0;
    const canTryCachedTokenScan = Boolean(
      defaultTokenScanIntervalMs > 0 &&
      !forceFullTokenScan &&
      effMinSlot === 0 &&
      memKeysCount === 0 &&
      cachedScan &&
      (nowMs - cachedScan.scannedAtMs) < defaultTokenScanIntervalMs &&
      !cachedScan.hadActivePositions &&
      !cachedScan.hadResidualTokens &&
      !cachedScan.hadClosableEmptyAtas &&
      !cachedScan.hadNonAtaWsol
    );

    const walletBatchP = invokeRpc('getMultipleAccounts', [[wallet, wsolAta], baseRpcCfg]);
    const splTokensP = canTryCachedTokenScan ? null : invokeRpc('getTokenAccountsByOwner', [wallet, {programId: CLASSIC_TOKEN_STR}, baseRpcCfg]);
    const t22TokensP = canTryCachedTokenScan ? null : invokeRpc('getTokenAccountsByOwner', [wallet, {programId: TOKEN_2022_STR}, baseRpcCfg]);
    let posV2Res = {value: []};
    let posV1Res = {value: []};
    let walletBatchRes;
    let splTokensRes;
    let t22TokensRes;
    let usedCachedTokenScan = false;

    if (shouldTryGpa) {
      const gpaPairP = Promise.all([
        invokeRpc('getProgramAccounts', [PROGRAM.toBase58(), gpaV2Cfg]),
        includeV1Positions
          ? invokeRpc('getProgramAccounts', [PROGRAM.toBase58(), gpaV1Cfg])
          : Promise.resolve({value: []})
      ]).catch(async err => {
        if (useGpa === 'auto' && isGpaTimeoutOrDisabled(err)) {
          gpaDisabledUntilMs = Date.now() + 10 * 60_000;
          const fallbackRes = await fetchTrackedPositionsAsGpaShape();
          return [fallbackRes, {value: []}];
        }
        throw err;
      });
      if (canTryCachedTokenScan) {
        let gpaPair;
        [walletBatchRes, gpaPair] = await Promise.all([walletBatchP, gpaPairP]);
        [posV2Res, posV1Res] = gpaPair;
      } else {
        let gpaPair;
        [walletBatchRes, splTokensRes, t22TokensRes, gpaPair] = await Promise.all([
          walletBatchP, splTokensP, t22TokensP, gpaPairP
        ]);
        [posV2Res, posV1Res] = gpaPair;
      }
    } else {
      if (canTryCachedTokenScan) {
        [walletBatchRes, posV2Res] = await Promise.all([
          walletBatchP, fetchTrackedPositionsAsGpaShape()
        ]);
      } else {
        [walletBatchRes, splTokensRes, t22TokensRes, posV2Res] = await Promise.all([
          walletBatchP, splTokensP, t22TokensP, fetchTrackedPositionsAsGpaShape()
        ]);
      }
    }

    const walletRawAcc = decodeBase64Account(walletBatchRes?.value?.[0]);
    const wsolAtaRawAcc = decodeBase64Account(walletBatchRes?.value?.[1]);
    const nativeSolLamports = walletRawAcc ? walletRawAcc.lamports : 0n;
    const wsolAtaLamports = wsolAtaRawAcc ? wsolAtaRawAcc.lamports : 0n;

    if (canTryCachedTokenScan) {
      const hasDiscoveredPos = (Array.isArray(posV2Res?.value) && posV2Res.value.length > 0) ||
        (Array.isArray(posV1Res?.value) && posV1Res.value.length > 0);
      const balancesUnchanged = nativeSolLamports === cachedScan.nativeSolLamports &&
        wsolAtaLamports === cachedScan.wsolAtaLamports;
      if (balancesUnchanged && !hasDiscoveredPos) {
        splTokensRes = cachedScan.splTokensRes;
        t22TokensRes = cachedScan.t22TokensRes;
        usedCachedTokenScan = true;
      } else {
        [splTokensRes, t22TokensRes] = await Promise.all([
          invokeRpc('getTokenAccountsByOwner', [wallet, {programId: CLASSIC_TOKEN_STR}, baseRpcCfg]),
          invokeRpc('getTokenAccountsByOwner', [wallet, {programId: TOKEN_2022_STR}, baseRpcCfg])
        ]);
      }
    }

    const slotSources = usedCachedTokenScan
      ? [walletBatchRes, posV2Res, posV1Res]
      : [walletBatchRes, splTokensRes, t22TokensRes, posV2Res, posV1Res];
    for (const r of slotSources) {
      const s = Number(r?.context?.slot) || 0;
      if (s > maxSlot) maxSlot = s;
    }

    // Deduplicate all discovered token accounts (Classic SPL + Token-2022 + explicit WSOL ATA)
    const tokenAccountMap = new Map();
    const ingestTokenList = (res, expectedProgram) => {
      const list = Array.isArray(res?.value) ? res.value : [];
      for (const item of list) {
        if (!item?.pubkey || !item?.account) continue;
        const addr = new PublicKey(item.pubkey).toBase58();
        const decoded = decodeBase64Account(item.account);
        if (!decoded || !decoded.owner.equals(expectedProgram)) continue;
        tokenAccountMap.set(addr, {address: addr, programId: expectedProgram, raw: decoded});
      }
    };
    ingestTokenList(splTokensRes, TOKEN_PROGRAM_ID);
    ingestTokenList(t22TokensRes, TOKEN_2022_PROGRAM_ID);
    if (wsolAtaRawAcc && wsolAtaRawAcc.owner.equals(TOKEN_PROGRAM_ID)) {
      tokenAccountMap.set(wsolAta, {address: wsolAta, programId: TOKEN_PROGRAM_ID, raw: wsolAtaRawAcc});
    }

    const parsedTokenAccounts = [];
    const neededMints = new Set();
    for (const entry of tokenAccountMap.values()) {
      try {
        const unpacked = unpackAccount(
          new PublicKey(entry.address),
          {
            data: entry.raw.data,
            owner: entry.raw.owner,
            executable: entry.raw.executable,
            lamports: Number(entry.raw.lamports),
            rentEpoch: entry.raw.rentEpoch
          },
          entry.programId
        );
        if (!unpacked.owner.equals(walletKey)) continue;
        const mint = unpacked.mint.toBase58();
        const derivedAta = getAssociatedTokenAddressSync(unpacked.mint, walletKey, false, entry.programId).toBase58();
        let withheldAmountRaw = 0n;
        if (entry.programId.equals(TOKEN_2022_PROGRAM_ID)) {
          try {
            const tfa = getTransferFeeAmount(unpacked);
            if (tfa?.withheldAmount != null) {
              withheldAmountRaw = BigInt(tfa.withheldAmount);
            }
          } catch {
            // Ignore malformed Token-2022 TLV extension
          }
        }
        parsedTokenAccounts.push({
          address: entry.address,
          mint,
          tokenProgramId: entry.programId.toBase58(),
          amountRaw: unpacked.amount,
          withheldAmountRaw,
          accountLamports: entry.raw.lamports,
          isFrozen: Boolean(unpacked.isFrozen),
          isAta: entry.address === derivedAta
        });
        if (!mintMetaCache.has(mint)) neededMints.add(mint);
      } catch {
        // Ignore malformed non-standard token account bytes
      }
    }

    // Deduplicate and decode all discovered PositionV2 and Position (V1) accounts
    const rawPositionMap = new Map();
    const ingestPositions = res => {
      const list = Array.isArray(res?.value) ? res.value : (Array.isArray(res) ? res : []);
      for (const item of list) {
        if (!item?.pubkey || !item?.account) continue;
        const addr = new PublicKey(item.pubkey).toBase58();
        const decoded = decodeBase64Account(item.account);
        if (!decoded || !decoded.owner.equals(PROGRAM) || decoded.executable) continue;
        rawPositionMap.set(addr, {address: addr, raw: decoded});
      }
    };
    ingestPositions(posV2Res);
    ingestPositions(posV1Res);

    const decodedPositions = [];
    const lbPairAddrs = new Set();
    const binArraySpecsByPosition = new Map();
    const binArrayAddrs = new Set();

    for (const entry of rawPositionMap.values()) {
      const pos = decodePositionAccountData(entry.raw.data, activeCoder);
      if (pos.owner !== wallet) continue;
      const poolKey = new PublicKey(pos.lbPair);
      lbPairAddrs.add(pos.lbPair);
      const coverage = getBinArrayIndexesCoverage(new BN(pos.lowerBinId), new BN(pos.upperBinId));
      const specs = coverage.map(idxBN => {
        const index = idxBN.toNumber();
        const address = deriveBinArray(poolKey, idxBN, PROGRAM)[0].toBase58();
        binArrayAddrs.add(address);
        return {index, address};
      });
      binArraySpecsByPosition.set(entry.address, specs);
      decodedPositions.push({
        address: entry.address,
        rentLamports: entry.raw.lamports,
        decoded: pos
      });
    }

    // Include any caller-supplied knownPoolByMint LbPairs to price residual tokens directly from chain
    const knownPoolMap = knownPoolByMint instanceof Map
      ? knownPoolByMint
      : new Map(Object.entries(knownPoolByMint ?? {}));
    for (const ta of parsedTokenAccounts) {
      if (ta.mint !== WSOL_MINT && ta.amountRaw > 0n) {
        const poolAddr = knownPoolMap.get(ta.mint);
        if (poolAddr) lbPairAddrs.add(String(poolAddr));
      }
    }

    // Pass 2: Single batched getMultipleAccounts for all LbPairs, BinArrays, and known wallet Mints
    // Enforce minContextSlot >= Pass 1 maxSlot so BinArrays never lag behind newly updated PositionV2 accounts.
    const pass2Addrs = [...lbPairAddrs, ...binArrayAddrs, ...neededMints];
    const pass2MinSlot = allowMinContextSlotParam ? Math.max(effMinSlot, maxSlot) : 0;
    const pass2 = await fetchMultipleAccountsBatched(pass2Addrs, {minContextSlot: pass2MinSlot});
    if (pass2.slot > maxSlot) maxSlot = pass2.slot;
    const accountMap = pass2.map;

    // Decode all LbPairs and discover any missing token_x_mint / token_y_mint
    const parsedPairs = new Map();
    const pass3Mints = new Set();
    for (const pairAddr of lbPairAddrs) {
      const rec = accountMap.get(pairAddr);
      if (!rec || !rec.owner.equals(PROGRAM)) continue;
      try {
        const pair = activeCoder.decode('LbPair', rec.data);
        const mintX = new PublicKey(pair.token_x_mint).toBase58();
        const mintY = new PublicKey(pair.token_y_mint).toBase58();
        parsedPairs.set(pairAddr, {
          pool: pairAddr,
          activeId: Number(pair.active_id),
          binStep: Number(pair.bin_step),
          mintX,
          mintY,
          vaultX: new PublicKey(pair.reserve_x).toBase58(),
          vaultY: new PublicKey(pair.reserve_y).toBase58()
        });
        if (!mintMetaCache.has(mintX) && !accountMap.has(mintX)) pass3Mints.add(mintX);
        if (!mintMetaCache.has(mintY) && !accountMap.has(mintY)) pass3Mints.add(mintY);
      } catch {
        // Ignore unparseable pair account
      }
    }

    // Pass 2b (if needed): Fetch remaining Mint accounts referenced by LbPairs
    if (pass3Mints.size > 0) {
      const pass3MinSlot = allowMinContextSlotParam ? Math.max(effMinSlot, maxSlot) : 0;
      const pass3 = await fetchMultipleAccountsBatched([...pass3Mints], {minContextSlot: pass3MinSlot});
      if (pass3.slot > maxSlot) maxSlot = pass3.slot;
      for (const [k, v] of pass3.map.entries()) accountMap.set(k, v);
    }

    // Decode all fetched BinArrays into per-pool bin maps
    const decodedBinArrays = new Map();
    for (const baAddr of binArrayAddrs) {
      const rec = accountMap.get(baAddr);
      if (!rec || !rec.owner.equals(PROGRAM)) continue;
      try {
        const ba = activeCoder.decode('BinArray', rec.data);
        const lbPair = new PublicKey(ba.lb_pair).toBase58();
        const index = Number(ba.index.toString());
        const [start] = getBinArrayLowerUpperBinId(new BN(index)).map(n => n.toNumber());
        const binsById = new Map();
        for (let j = 0; j < (ba.bins?.length ?? 0); j++) {
          binsById.set(start + j, ba.bins[j]);
        }
        decodedBinArrays.set(baAddr, {lbPair, index, version: Number(ba.version), binsById});
      } catch {
        // Ignore corrupt BinArray
      }
    }

    // Build on-chain price lookup for all */SOL LbPairs
    const onchainPriceByMintSol = new Map();
    for (const pair of parsedPairs.values()) {
      const metaX = resolveMintMeta(pair.mintX, accountMap.get(pair.mintX));
      const metaY = resolveMintMeta(pair.mintY, accountMap.get(pair.mintY));
      pair.decimalsX = metaX.decimals;
      pair.decimalsY = metaY.decimals;
      pair.tokenProgramX = metaX.tokenProgramId;
      pair.tokenProgramY = metaY.tokenProgramId;
      const activePriceQ64 = K.qPrice(pair.activeId, BigInt(pair.binStep)).toString();
      pair.activePriceQ64Raw = activePriceQ64;
      pair.activePrice = q64ToHumanPrice(activePriceQ64, pair.decimalsX, pair.decimalsY);
      if (pair.mintY === WSOL_MINT && pair.activePrice > 0) {
        onchainPriceByMintSol.set(pair.mintX, {priceSol: pair.activePrice, pool: pair.pool});
      }
    }

    // Reconcile every Position / PositionV2 using exact IntegerKernel 128-bit arithmetic
    const positions = [];
    const nonSolQuotePositions = [];
    let positionsPrincipalSol = 0;
    let positionsUnclaimedFeeSol = 0;
    let positionsRentLamports = 0n;

    for (const entry of decodedPositions) {
      const {address, rentLamports, decoded} = entry;
      const pair = parsedPairs.get(decoded.lbPair);
      if (!pair) {
        throw new Error(`MISSING_LB_PAIR_FOR_POSITION:${address}:${decoded.lbPair}`);
      }

      const poolBins = new Map();
      const specs = binArraySpecsByPosition.get(address) ?? [];
      for (const sp of specs) {
        const ba = decodedBinArrays.get(sp.address);
        if (!ba || ba.lbPair !== decoded.lbPair || ba.index !== sp.index) continue;
        for (const [bid, bin] of ba.binsById.entries()) {
          poolBins.set(bid, bin);
        }
      }

      // If active bin was decoded in one of our BinArrays and has a non-zero stored price, prefer it
      const activeBinObj = poolBins.get(pair.activeId);
      const activeBinStoredPrice = activeBinObj ? toBigIntUint(activeBinObj.price) : 0n;
      const activePriceQ64Raw = activeBinStoredPrice > 0n ? activeBinStoredPrice.toString() : pair.activePriceQ64Raw;
      const activePrice = q64ToHumanPrice(activePriceQ64Raw, pair.decimalsX, pair.decimalsY);
      if (pair.mintY === WSOL_MINT && activePrice > 0) {
        onchainPriceByMintSol.set(pair.mintX, {priceSol: activePrice, pool: pair.pool});
      }

      let totalAmountXRaw = 0n;
      let totalAmountYRaw = 0n;
      let totalFeeXRaw = 0n;
      let totalFeeYRaw = 0n;
      let totalLiquiditySharesRaw = 0n;
      const activeBins = [];

      for (let i = 0; i < decoded.width; i++) {
        const binId = decoded.lowerBinId + i;
        const share = decoded.liquidityShares[i] ?? 0n;
        const feeInfo = decoded.feeInfos[i] ?? {
          feeXPerTokenComplete: 0n,
          feeYPerTokenComplete: 0n,
          feeXPending: 0n,
          feeYPending: 0n
        };
        totalLiquiditySharesRaw += share;

        if (share === 0n && feeInfo.feeXPending === 0n && feeInfo.feeYPending === 0n) {
          continue;
        }

        const bin = poolBins.get(binId);
        let row;
        if (share === 0n) {
          row = {
            binId,
            principalX: 0n,
            principalY: 0n,
            feeX: feeInfo.feeXPending,
            feeY: feeInfo.feeYPending
          };
        } else {
          if (!bin) {
            throw new Error(`MISSING_BIN_ARRAY_FOR_ACTIVE_SHARE:${address}:bin=${binId}`);
          }
          row = K.positionBin({
            binId,
            supply: toBigIntUint(bin.liquidity_supply),
            share,
            amountX: toBigIntUint(bin.amount_x),
            amountY: toBigIntUint(bin.amount_y),
            feeGrowthX: toBigIntUint(bin.fee_amount_x_per_token_stored),
            feeGrowthY: toBigIntUint(bin.fee_amount_y_per_token_stored),
            checkpointX: feeInfo.feeXPerTokenComplete,
            checkpointY: feeInfo.feeYPerTokenComplete,
            pendingX: feeInfo.feeXPending,
            pendingY: feeInfo.feeYPending
          });
        }

        totalAmountXRaw += row.principalX;
        totalAmountYRaw += row.principalY;
        totalFeeXRaw += row.feeX;
        totalFeeYRaw += row.feeY;

        activeBins.push({
          binId,
          shareRaw: share.toString(),
          amountXRaw: row.principalX.toString(),
          amountYRaw: row.principalY.toString(),
          feeXRaw: row.feeX.toString(),
          feeYRaw: row.feeY.toString(),
          amountX: rawToHuman(row.principalX, pair.decimalsX),
          amountY: rawToHuman(row.principalY, pair.decimalsY),
          feeX: rawToHuman(row.feeX, pair.decimalsX),
          feeY: rawToHuman(row.feeY, pair.decimalsY)
        });
      }

      const amountX = rawToHuman(totalAmountXRaw, pair.decimalsX);
      const amountY = rawToHuman(totalAmountYRaw, pair.decimalsY);
      const feeX = rawToHuman(totalFeeXRaw, pair.decimalsX);
      const feeY = rawToHuman(totalFeeYRaw, pair.decimalsY);
      const rentSol = rawToHuman(rentLamports, 9);
      const quoteIsSol = pair.mintY === WSOL_MINT;
      const principalValueSol = quoteIsSol ? amountY + amountX * activePrice : 0;
      const unclaimedFeeValueSol = quoteIsSol ? feeY + feeX * activePrice : 0;
      const positionValueSol = principalValueSol + unclaimedFeeValueSol + rentSol;
      // Gate isPureSol strictly on principal (amountX === 0), NOT unclaimed feeX
      const isPureSol = quoteIsSol && totalAmountXRaw === 0n;
      const totalRewardPendingRaw = decoded.totalRewardPendingRaw ?? 0n;
      const isEmpty = totalLiquiditySharesRaw === 0n &&
        totalFeeXRaw === 0n &&
        totalFeeYRaw === 0n &&
        totalRewardPendingRaw === 0n;

      const posRecord = {
        address,
        version: decoded.version,
        lbPair: decoded.lbPair,
        pool: decoded.lbPair,
        owner: decoded.owner,
        operator: decoded.operator,
        feeOwner: decoded.feeOwner,
        mintX: pair.mintX,
        mintY: pair.mintY,
        vaultX: pair.vaultX,
        vaultY: pair.vaultY,
        decimalsX: pair.decimalsX,
        decimalsY: pair.decimalsY,
        tokenProgramX: pair.tokenProgramX,
        tokenProgramY: pair.tokenProgramY,
        binStep: pair.binStep,
        activeId: pair.activeId,
        activePrice,
        lowerBinId: decoded.lowerBinId,
        upperBinId: decoded.upperBinId,
        binCount: decoded.width,
        inRange: pair.activeId >= decoded.lowerBinId && pair.activeId <= decoded.upperBinId,
        belowRange: pair.activeId < decoded.lowerBinId,
        aboveRange: pair.activeId > decoded.upperBinId,
        quoteIsSol,
        isPureSol,
        isEmpty,
        totalLiquiditySharesRaw: totalLiquiditySharesRaw.toString(),
        amountXRaw: totalAmountXRaw.toString(),
        amountYRaw: totalAmountYRaw.toString(),
        feeXRaw: totalFeeXRaw.toString(),
        feeYRaw: totalFeeYRaw.toString(),
        totalRewardPendingRaw: totalRewardPendingRaw.toString(),
        amountX,
        amountY,
        feeX,
        feeY,
        rentLamports: rentLamports.toString(),
        rentSol,
        principalValueSol,
        unclaimedFeeValueSol,
        positionValueSol,
        lastUpdatedAt: decoded.lastUpdatedAt,
        totalClaimedFeeXRaw: decoded.totalClaimedFeeXRaw,
        totalClaimedFeeYRaw: decoded.totalClaimedFeeYRaw,
        bins: activeBins
      };

      positions.push(posRecord);
      if (!quoteIsSol) nonSolQuotePositions.push(address);
      positionsPrincipalSol += principalValueSol;
      positionsUnclaimedFeeSol += unclaimedFeeValueSol;
      positionsRentLamports += rentLamports;
    }

    // Reconcile WSOL, non-zero residual Token X ATAs, and closable empty ATAs
    const externalPriceMap = priceByMintSol instanceof Map
      ? priceByMintSol
      : new Map(Object.entries(priceByMintSol ?? {}));

    let wsolLamports = 0n;
    let wsolRentLamports = 0n;
    let residualAtaRentLamports = 0n;
    let emptyAtaRentLamports = 0n;
    let residualTokensSol = 0;
    const wsolAccounts = [];
    const residualTokens = [];
    const closableEmptyAtas = [];
    const unpricedResidualMints = [];

    for (const ta of parsedTokenAccounts) {
      if (ta.mint === WSOL_MINT) {
        // WSOL native token account lamports = rentExempt + wrapped amount; subtract amount to avoid double counting!
        const rentOnly = ta.accountLamports > ta.amountRaw ? ta.accountLamports - ta.amountRaw : 0n;
        wsolLamports += ta.amountRaw;
        wsolRentLamports += rentOnly;
        wsolAccounts.push({
          address: ta.address,
          isAta: ta.isAta,
          amountRaw: ta.amountRaw.toString(),
          amountSol: rawToHuman(ta.amountRaw, 9),
          rentLamports: rentOnly.toString(),
          rentSol: rawToHuman(rentOnly, 9)
        });
        continue;
      }

      const meta = resolveMintMeta(ta.mint, accountMap.get(ta.mint));
      if (ta.amountRaw === 0n) {
        emptyAtaRentLamports += ta.accountLamports;
        closableEmptyAtas.push({
          address: ta.address,
          mint: ta.mint,
          tokenProgramId: ta.tokenProgramId,
          decimals: meta.decimals,
          isAta: ta.isAta,
          isFrozen: ta.isFrozen,
          withheldAmountRaw: ta.withheldAmountRaw ?? 0n,
          rentLamports: ta.accountLamports.toString(),
          rentSol: rawToHuman(ta.accountLamports, 9)
        });
        continue;
      }

      const amount = rawToHuman(ta.amountRaw, meta.decimals);
      const onchainPx = onchainPriceByMintSol.get(ta.mint);
      const extPx = Number(externalPriceMap.get(ta.mint));
      let priceSol = null;
      let valuationSource = 'UNPRICED';
      let pricePool = null;
      if (onchainPx && onchainPx.priceSol > 0) {
        priceSol = onchainPx.priceSol;
        valuationSource = 'ONCHAIN_LBPAIR';
        pricePool = onchainPx.pool;
      } else if (Number.isFinite(extPx) && extPx > 0) {
        priceSol = extPx;
        valuationSource = 'EXTERNAL_PRICE_MAP';
      } else {
        unpricedResidualMints.push(ta.mint);
      }

      const valueSol = priceSol != null ? amount * priceSol : 0;
      residualTokensSol += valueSol;
      residualAtaRentLamports += ta.accountLamports;
      residualTokens.push({
        address: ta.address,
        mint: ta.mint,
        tokenProgramId: ta.tokenProgramId,
        decimals: meta.decimals,
        isAta: ta.isAta,
        isFrozen: ta.isFrozen,
        amountRaw: ta.amountRaw.toString(),
        withheldAmountRaw: ta.withheldAmountRaw ?? 0n,
        amount,
        priceSol,
        pricePool,
        valuationSource,
        valueSol,
        rentLamports: ta.accountLamports.toString(),
        rentSol: rawToHuman(ta.accountLamports, 9)
      });
    }

    // Deterministic sorting for reproducible snapshots and crash recovery
    positions.sort((a, b) => a.address.localeCompare(b.address));
    wsolAccounts.sort((a, b) => a.address.localeCompare(b.address));
    residualTokens.sort((a, b) => a.mint.localeCompare(b.mint) || a.address.localeCompare(b.address));
    closableEmptyAtas.sort((a, b) => a.mint.localeCompare(b.mint) || a.address.localeCompare(b.address));
    unpricedResidualMints.sort();
    nonSolQuotePositions.sort();

    const nativeSol = rawToHuman(nativeSolLamports, 9);
    const wsolSol = rawToHuman(wsolLamports, 9);
    const spendableLiquidSol = nativeSol + wsolSol;
    const positionsRentSol = rawToHuman(positionsRentLamports, 9);
    const positionsTotalSol = positionsPrincipalSol + positionsUnclaimedFeeSol + positionsRentSol;
    const tokenAccountsRentLamports = wsolRentLamports + residualAtaRentLamports + emptyAtaRentLamports;
    const tokenAccountsRentSol = rawToHuman(tokenAccountsRentLamports, 9);
    const totalNavSol = spendableLiquidSol + positionsTotalSol + residualTokensSol + tokenAccountsRentSol;

    if (!usedCachedTokenScan && defaultTokenScanIntervalMs > 0) {
      lastTokenScanCache.set(wallet, {
        scannedAtMs: nowFn(),
        nativeSolLamports,
        wsolAtaLamports,
        hadActivePositions: positions.length > 0,
        hadResidualTokens: residualTokens.length > 0,
        hadClosableEmptyAtas: closableEmptyAtas.length > 0,
        hadNonAtaWsol: wsolAccounts.some(w => !w.isAta),
        splTokensRes,
        t22TokensRes
      });
    }

    return {
      schemaVersion: 1,
      truthSource: 'ONCHAIN_RPC',
      accountingStandard: 'SOL',
      wallet,
      wsolAta,
      slot: maxSlot,
      reconciledAt: Date.now(),
      rpcCallsUsed: totalRpcCalls - rpcBefore,
      tokenScanCached: usedCachedTokenScan,
      nativeSolLamports: nativeSolLamports.toString(),
      nativeSol,
      wsolLamports: wsolLamports.toString(),
      wsolSol,
      spendableLiquidSol,
      wsolAccounts,
      positions,
      residualTokens,
      closableEmptyAtas,
      unpricedResidualMints,
      nonSolQuotePositions,
      navBreakdown: {
        nativeSol,
        wsolSol,
        spendableLiquidSol,
        positionsPrincipalSol,
        positionsUnclaimedFeeSol,
        positionsRentSol,
        positionsTotalSol,
        residualTokensSol,
        wsolRentSol: rawToHuman(wsolRentLamports, 9),
        residualAtaRentSol: rawToHuman(residualAtaRentLamports, 9),
        emptyAtaRentSol: rawToHuman(emptyAtaRentLamports, 9),
        tokenAccountsRentSol
      },
      totalNavSol
    };
  }

  async function fetchWalletSpendableSol(walletInput, {
    minContextSlot = 0,
    maxLagRetries = 3,
    lagRetryMs = 350
  } = {}) {
    const walletKey = walletInput instanceof PublicKey ? walletInput : new PublicKey(walletInput);
    const wallet = walletKey.toBase58();
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), walletKey, false, TOKEN_PROGRAM_ID).toBase58();
    const minSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));
    const retries = minSlot > 0 ? Math.max(0, Math.trunc(Number(maxLagRetries) || 0)) : 0;
    let useMinSlotParam = minSlot > 0;
    let lastRes = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const batch = await fetchMultipleAccountsBatched([wallet, wsolAta], {
          minContextSlot: useMinSlotParam ? minSlot : 0
        });
        const walletRawAcc = batch.map.get(wallet);
        const wsolRawAcc = batch.map.get(wsolAta);
        const nativeSolLamports = walletRawAcc ? walletRawAcc.lamports : 0n;
        let wsolLamports = 0n;
        if (wsolRawAcc && wsolRawAcc.owner.equals(TOKEN_PROGRAM_ID)) {
          try {
            const unpacked = unpackAccount(
              new PublicKey(wsolAta),
              {
                data: wsolRawAcc.data,
                owner: wsolRawAcc.owner,
                executable: wsolRawAcc.executable,
                lamports: Number(wsolRawAcc.lamports),
                rentEpoch: wsolRawAcc.rentEpoch
              },
              TOKEN_PROGRAM_ID
            );
            if (unpacked.owner.equals(walletKey)) {
              wsolLamports = unpacked.amount;
            }
          } catch {
            // Ignore malformed WSOL ATA bytes
          }
        }
        const nativeSol = rawToHuman(nativeSolLamports, 9);
        const wsolSol = rawToHuman(wsolLamports, 9);
        lastRes = {
          slot: batch.slot,
          wallet,
          wsolAta,
          wsolAtaExists: Boolean(wsolRawAcc),
          nativeSolLamports: nativeSolLamports.toString(),
          nativeSol,
          wsolLamports: wsolLamports.toString(),
          wsolSol,
          spendableLiquidSol: nativeSol + wsolSol
        };
        if (minSlot > 0 && batch.slot > 0 && batch.slot < minSlot && attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 350) * (attempt + 1));
          continue;
        }
        return lastRes;
      } catch (err) {
        const msg = String(err?.message || '');
        const isMinSlotNotReached = err?.rpcCode === -32016 || /Minimum context slot/i.test(msg);
        const isUnsupportedMinSlotParam = useMinSlotParam && err?.rpcCode === -32602;
        if (isUnsupportedMinSlotParam) {
          useMinSlotParam = false;
          if (attempt === retries) {
            return fetchWalletSpendableSol(walletInput, {minContextSlot: 0, maxLagRetries: 0});
          }
          continue;
        }
        if (isMinSlotNotReached && attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 350) * (attempt + 1));
          continue;
        }
        if (isMinSlotNotReached && useMinSlotParam) {
          return fetchWalletSpendableSol(walletInput, {minContextSlot: 0, maxLagRetries: 0});
        }
        throw err;
      }
    }
    return lastRes;
  }

  return {
    reconcileWallet,
    fetchWalletSpendableSol,
    decodePositionAccount: async data => decodePositionAccountData(data, await ensureCoder()),
    getStats: () => ({totalRpcCalls, cachedMints: mintMetaCache.size})
  };
}

export async function reconcileWalletFromChain(wallet, options = {}) {
  const reconciler = createChainReconciler(options);
  return reconciler.reconcileWallet(wallet, options);
}

/**
 * Reconstruct clean executor runtime state strictly from a chain snapshot after a `kill -9` restart.
 * Guarantees zero dependence on in-memory shadow ledgers.
 */
export function restoreExecutorStateFromSnapshot(snapshot) {
  if (!snapshot || snapshot.truthSource !== 'ONCHAIN_RPC' || !snapshot.wallet) {
    throw new Error('INVALID_CHAIN_SNAPSHOT');
  }

  const activePositionsByAddress = new Map();
  const activePositionsByPool = new Map();
  const emptyPositionsToClose = [];

  for (const pos of snapshot.positions ?? []) {
    if (pos.isEmpty) {
      emptyPositionsToClose.push({...pos});
      continue;
    }
    const copy = {...pos};
    activePositionsByAddress.set(pos.address, copy);
    const list = activePositionsByPool.get(pos.pool) ?? [];
    list.push(copy);
    activePositionsByPool.set(pos.pool, list);
  }

  const residualTokensToLiquidate = (snapshot.residualTokens ?? [])
    .filter(t => !t.isFrozen && BigInt(t.amountRaw || '0') > 0n)
    .map(t => ({...t}));

  const closableEmptyAtas = (snapshot.closableEmptyAtas ?? [])
    .filter(a => !a.isFrozen)
    .map(a => ({...a}));

  return {
    wallet: snapshot.wallet,
    slot: snapshot.slot,
    totalNavSol: snapshot.totalNavSol,
    spendableLiquidSol: snapshot.spendableLiquidSol,
    activePositionsByAddress,
    activePositionsByPool,
    emptyPositionsToClose,
    residualTokensToLiquidate,
    closableEmptyAtas
  };
}
