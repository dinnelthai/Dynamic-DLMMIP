// Lightweight, Zero-Disk-Bloat Direct Mainnet RPC Snapshot Fetcher for Meteora DLMM Pools.
// Uses read-only createReadRpc (physically blocks sendTransaction) and decodes LbPair + nearby
// BinArrays in memory in 2 batched RPC calls (~250ms), supporting both SPL Token & Token-2022.
import {readFile} from 'node:fs/promises';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackMint} from '@solana/spl-token';
import {createReadRpc} from '../rpc-read.mjs';
import {binIdToBinArrayIndex, deriveBinArray, getBinArrayLowerUpperBinId} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {IntegerKernel as K} from '../../integer.mjs';
import {q64ToHumanPrice, rawToHuman} from './simulator-core.mjs';

const BN = anchor.BN;

function toUintStr(v) {
  if (v == null) return '0';
  const s = v.toString();
  return /^\d+$/.test(s) ? s : '0';
}

export function createDirectOnChainFetcher({
  idlPath,
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  fetcher = fetch,
  onDiagnostic = () => {}
} = {}) {
  let coder = null;
  let rpc = null;
  const cache = new Map(); // pool -> { fetchedAt, market }
  const inFlight = new Map(); // pool -> Promise

  async function ensureInit() {
    if (!coder) {
      const idlBytes = await readFile(idlPath, 'utf8');
      coder = new anchor.BorshAccountsCoder(JSON.parse(idlBytes));
    }
    if (!rpc) {
      rpc = createReadRpc(rpcUrl, {
        fetcher,
        timeoutMs: 9000,
        totalMs: 20000,
        maxAttempts: 2,
        spacingMs: 550,
        maxBytes: 12 * 1024 * 1024,
        grant: null // Self-paced via spacingMs; avoids file lock contention on VPS
      });
    }
  }

  function decodeAccountRecord(rec) {
    if (!rec || !Array.isArray(rec.data) || rec.data[1] !== 'base64' || !rec.data[0]) return null;
    return {
      data: Buffer.from(rec.data[0], 'base64'),
      owner: new PublicKey(rec.owner),
      executable: Boolean(rec.executable),
      lamports: rec.lamports ?? 0
    };
  }

  async function fetchLiveSnapshot(pool, {maxAgeMs = 20000} = {}) {
    const hit = cache.get(pool);
    if (hit && Date.now() - hit.fetchedAt <= maxAgeMs) {
      return hit.market;
    }
    if (inFlight.has(pool)) return inFlight.get(pool);

    const job = (async () => {
      const t0 = Date.now();
      try {
        await ensureInit();
        const poolKey = new PublicKey(pool);

        // RPC Call #1: Fetch LbPair account
        const res1 = await rpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'getMultipleAccounts',
          params: [[pool], {encoding: 'base64', commitment: 'confirmed'}]
        });
        const pairRec = decodeAccountRecord(res1.payload?.result?.value?.[0]);
        if (!pairRec || !pairRec.owner.equals(PROGRAM)) {
          throw new Error('POOL_ACCOUNT_MISSING_OR_NOT_DLMM');
        }

        const pair = coder.decode('LbPair', pairRec.data);
        const activeId = Number(pair.active_id);
        const binStep = Number(pair.bin_step);
        const mintX = new PublicKey(pair.token_x_mint).toBase58();
        const mintY = new PublicKey(pair.token_y_mint).toBase58();
        const vaultX = new PublicKey(pair.reserve_x).toBase58();
        const vaultY = new PublicKey(pair.reserve_y).toBase58();
        const oracle = pair.oracle ? new PublicKey(pair.oracle).toBase58() : null;

        const p = pair.parameters ?? {};
        const vp = pair.v_parameters ?? {};
        const baseFactor = Number(p.base_factor ?? 10000);
        const baseFeePowerFactor = Number(p.base_fee_power_factor ?? 0);
        const variableFeeControl = Number(p.variable_fee_control ?? 0);
        const volatilityAccumulator = Number(vp.volatility_accumulator ?? 0);
        const protocolShare = Number(p.protocol_share ?? 500);

        const rate = K.feeRate({
          binStep: BigInt(binStep),
          baseFactor: BigInt(baseFactor),
          baseFeePowerFactor: BigInt(baseFeePowerFactor),
          variableFeeControl: BigInt(variableFeeControl),
          volatilityAccumulator: BigInt(volatilityAccumulator)
        });
        const feeParams = {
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

        // Derive 5 BinArrays centered around active_id (±175 bins coverage)
        const centerIdx = binIdToBinArrayIndex(new BN(activeId)).toNumber();
        const arraySpecs = [];
        for (let offset = -2; offset <= 2; offset++) {
          const idx = centerIdx + offset;
          arraySpecs.push({
            index: idx,
            address: deriveBinArray(poolKey, new BN(idx), PROGRAM)[0].toBase58()
          });
        }

        // RPC Call #2: Fetch mints + vaults + 5 nearby BinArrays in a single batch
        const batch2Addrs = [mintX, mintY, vaultX, vaultY, ...arraySpecs.map(a => a.address)];
        const res2 = await rpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'getMultipleAccounts',
          params: [batch2Addrs, {encoding: 'base64', commitment: 'confirmed'}]
        });
        const slot = res2.payload?.result?.context?.slot ?? res1.payload?.result?.context?.slot ?? 0;
        const vals = (res2.payload?.result?.value ?? []).map(decodeAccountRecord);

        const unpackDecimals = (pkStr, rec, fallbackDec) => {
          if (!rec) return fallbackDec;
          try {
            const prog = rec.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
            return unpackMint(new PublicKey(pkStr), rec, prog).decimals;
          } catch {
            return fallbackDec;
          }
        };
        const decimalsX = unpackDecimals(mintX, vals[0], 6);
        const decimalsY = unpackDecimals(mintY, vals[1], 9);
        const quoteSymbol = decimalsY === 6 ? 'USDC' : 'SOL';

        const binMap = new Map();
        let totalPoolXRaw = 0n;
        let totalPoolYRaw = 0n;

        for (let i = 0; i < arraySpecs.length; i++) {
          const rec = vals[4 + i];
          if (!rec || !rec.owner.equals(PROGRAM)) continue;
          let ba;
          try {
            ba = coder.decode('BinArray', rec.data);
          } catch {
            continue;
          }
          const [lo] = getBinArrayLowerUpperBinId(new BN(arraySpecs[i].index)).map(x => Number(x.toString()));
          for (let j = 0; j < (ba.bins?.length ?? 0); j++) {
            const b = ba.bins[j];
            const bid = lo + j;
            const amountXRaw = toUintStr(b.amount_x);
            const amountYRaw = toUintStr(b.amount_y);
            const rawP = toUintStr(b.price);
            const priceQ64Raw = rawP !== '0' ? rawP : K.qPrice(bid, BigInt(binStep)).toString();
            const liquiditySupplyRaw = toUintStr(b.liquidity_supply);
            const feeXPerTokenRaw = toUintStr(b.fee_amount_x_per_token_stored);
            const feeYPerTokenRaw = toUintStr(b.fee_amount_y_per_token_stored);

            totalPoolXRaw += BigInt(amountXRaw);
            totalPoolYRaw += BigInt(amountYRaw);
            const price = q64ToHumanPrice(priceQ64Raw, decimalsX, decimalsY);
            const xHuman = rawToHuman(amountXRaw, decimalsX);
            const yHuman = rawToHuman(amountYRaw, decimalsY);

            binMap.set(bid, {
              binId: bid,
              priceQ64Raw,
              price,
              amountXRaw,
              amountYRaw,
              xHuman,
              yHuman,
              valueInQuote: yHuman + xHuman * price,
              liquiditySupplyRaw,
              feeXPerTokenRaw,
              feeYPerTokenRaw
            });
          }
        }

        // Fill continuous ±45 grid around activeId for empty unallocated bins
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
        const exitDepthBins = Math.max(1, Math.round(Math.max(200, Math.min(1000, 8 * binStep)) / binStep));
        let exitDepthQuote = 0;
        for (let k = 0; k <= exitDepthBins; k++) {
          const b = binMap.get(activeId - k);
          if (b) exitDepthQuote += b.yHuman;
        }

        const nearbyBins = [];
        for (let offset = -40; offset <= 40; offset++) {
          nearbyBins.push(binMap.get(activeId + offset));
        }

        const now = Date.now();
        const market = {
          pool,
          sequence: (hit?.market?.sequence ?? 0) + 1,
          slot,
          rawHash: `rpc-slot-${slot}`,
          receivedAt: now,
          ageSeconds: 0,
          captureSource: 'mainnet-rpc-direct',
          mintX,
          mintY,
          vaultX,
          vaultY,
          decimalsX,
          decimalsY,
          quoteSymbol,
          binStep,
          activeId,
          activePrice: activeBin.price,
          activePriceQ64Raw: activeBin.priceQ64Raw,
          oracle,
          feeParams,
          totalPoolX: rawToHuman(totalPoolXRaw, decimalsX),
          totalPoolY: rawToHuman(totalPoolYRaw, decimalsY),
          exitDepthQuote,
          nearbyBins,
          binMap,
          recentChainTxs: []
        };

        cache.set(pool, {fetchedAt: now, market});
        if (cache.size > 40) cache.delete(cache.keys().next().value);
        onDiagnostic({
          type: 'RPC_SNAPSHOT_OK',
          pool,
          slot,
          durationMs: Date.now() - t0,
          activeId,
          exitDepthSol: Number(exitDepthQuote.toFixed(4))
        });
        return market;
      } catch (err) {
        onDiagnostic({
          type: 'RPC_SNAPSHOT_ERR',
          pool,
          durationMs: Date.now() - t0,
          error: err.message || 'RPC_FETCH_FAILED'
        });
        return hit?.market ?? null;
      } finally {
        inFlight.delete(pool);
      }
    })();

    inFlight.set(pool, job);
    return job;
  }

  function getCached(pool) {
    const hit = cache.get(pool);
    if (!hit) return null;
    hit.market.ageSeconds = Math.max(0, Math.round((Date.now() - hit.fetchedAt) / 1000));
    return hit.market;
  }

  return {fetchLiveSnapshot, getCached};
}
