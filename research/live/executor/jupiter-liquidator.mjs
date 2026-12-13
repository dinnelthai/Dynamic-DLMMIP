import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createCloseAccountInstruction,
  createHarvestWithheldTokensToMintInstruction,
  getAssociatedTokenAddressSync,
  getTransferFeeAmount,
  unpackAccount
} from '@solana/spl-token';
import {WSOL_MINT} from './positive-ev-policy.mjs';
import {createChainReconciler, restoreExecutorStateFromSnapshot} from './chain-reconciler.mjs';
import {
  SOLANA_PACKET_LIMIT_BYTES,
  createJsonRpcCaller,
  createTxExecutor
} from './tx-executor.mjs';
import {redactSecrets} from './risk-guard.mjs';

export const DEFAULT_JUPITER_API_BASE = 'https://lite-api.jup.ag/swap/v1';
export const ATA_RENT_SOL = 0.00203928;
export const UNROUTABLE_DUST_SOL_THRESHOLD = 0.0005;
export const DEFAULT_URGENT_SLIPPAGE_LADDER_BPS = Object.freeze([150, 300, 500]);

export const DEFAULT_LIQUIDATOR_CONFIG = Object.freeze({
  dryRun: true,
  liveTradingArmed: false,
  maxSlippageBps: 150,
  hardMaxSlippageBps: 500,
  splitImpactThresholdPct: 1.0,
  maxAllowedPriceImpactPct: 15.0,
  maxChunks: 3,
  ataCloseBatchSize: 8,
  ataCloseComputeUnits: 120000,
  defaultPriorityMicroLamports: 25000,
  jupiterTimeoutMs: 12000,
  wrapAndUnwrapSol: true
});

function resolveTokenProgram(progHint) {
  if (progHint instanceof PublicKey) {
    return progHint.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  }
  return progHint === TOKEN_2022_PROGRAM_ID.toBase58() ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

/**
 * Split a BigInt raw token amount into `chunks` positive parts summing identically to `totalRaw`.
 */
export function splitAmountRaw(totalRaw, chunks) {
  const tot = BigInt(totalRaw);
  const n = Math.max(1, Math.min(3, Math.trunc(Number(chunks) || 1)));
  if (tot <= 0n) return [];
  if (n === 1 || tot < BigInt(n)) return [tot];
  const base = tot / BigInt(n);
  const rem = tot % BigInt(n);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(base + (BigInt(i) < rem ? 1n : 0n));
  }
  return out;
}

function ataEntryRentSol(entry) {
  if (entry?.rentLamports != null) {
    try {
      const lam = BigInt(entry.rentLamports);
      if (lam >= 0n) return Number(lam) / 1e9;
    } catch {
      // Fall through
    }
  }
  if (entry?.accountLamports != null) {
    try {
      const lam = BigInt(entry.accountLamports);
      if (lam >= 0n) return Number(lam) / 1e9;
    } catch {
      // Fall through
    }
  }
  if (Number.isFinite(Number(entry?.rentSol)) && Number(entry.rentSol) >= 0) {
    return Number(entry.rentSol);
  }
  return ATA_RENT_SOL;
}

/**
 * Build a single atomic V0 transaction closing up to 8 empty SPL / Token-2022 ATAs
 * (or unwrapping a WSOL ATA) to reclaim exact on-chain ATA rent per account.
 */
export function buildCloseAtasTx({
  walletPubkey,
  ataEntries,
  recentBlockhash,
  computeUnits = DEFAULT_LIQUIDATOR_CONFIG.ataCloseComputeUnits,
  priorityMicroLamports = DEFAULT_LIQUIDATOR_CONFIG.defaultPriorityMicroLamports
}) {
  const owner = walletPubkey instanceof PublicKey ? walletPubkey : new PublicKey(walletPubkey);
  if (!Array.isArray(ataEntries) || ataEntries.length === 0) {
    throw new Error('NO_ATAS_TO_CLOSE');
  }
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({units: Math.max(40000, Math.trunc(computeUnits))}),
    ComputeBudgetProgram.setComputeUnitPrice({microLamports: Math.max(0, Math.trunc(priorityMicroLamports))})
  ];
  const ixNames = ['set_compute_unit_limit', 'set_compute_unit_price'];
  const closedAddresses = [];
  let totalRentSol = 0;
  for (const entry of ataEntries) {
    const ataPk = entry.address instanceof PublicKey ? entry.address : new PublicKey(entry.address);
    const prog = resolveTokenProgram(entry.tokenProgramId);
    const withheldRaw = BigInt(entry.withheldAmountRaw || 0n);
    if (prog.equals(TOKEN_2022_PROGRAM_ID) && withheldRaw > 0n && entry.mint) {
      const mintPk = entry.mint instanceof PublicKey ? entry.mint : new PublicKey(entry.mint);
      instructions.push(createHarvestWithheldTokensToMintInstruction(mintPk, [ataPk], TOKEN_2022_PROGRAM_ID));
      ixNames.push('harvest_withheld_tokens_to_mint');
    }
    instructions.push(createCloseAccountInstruction(ataPk, owner, owner, [], prog));
    ixNames.push('close_account');
    closedAddresses.push(ataPk.toBase58());
    totalRentSol += ataEntryRentSol(entry);
  }

  const msgV0 = new TransactionMessage({
    payerKey: owner,
    recentBlockhash,
    instructions
  }).compileToV0Message();
  const tx = new VersionedTransaction(msgV0);
  const txBytes = Buffer.from(tx.serialize());
  if (txBytes.length > SOLANA_PACKET_LIMIT_BYTES) {
    throw new Error(`CLOSE_ATA_TX_PACKET_LIMIT_EXCEEDED:${txBytes.length}>${SOLANA_PACKET_LIMIT_BYTES}`);
  }

  const roundedRentSol = Number(totalRentSol.toFixed(8));
  return {
    tx,
    packetBytes: txBytes.length,
    withinPacketLimit: txBytes.length <= SOLANA_PACKET_LIMIT_BYTES,
    instructionNames: ixNames,
    closedAddresses,
    expectedRentRefundSol: roundedRentSol,
    reclaimedRentSol: roundedRentSol
  };
}

/**
 * Create a whole-network Jupiter Swap aggregator liquidator (Token X -> SOL) with:
 * - Hard slippage cap protection
 * - Impact-driven 2..3 chunk auto-splitting
 * - Mandatory simulateTransaction pre-check & DRY_RUN=true safety default
 * - Post-liquidation empty ATA closeAccount rent reclamation (~0.00203 SOL each)
 */
export function createJupiterLiquidator({
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  rpcCall = null,
  fetcher = fetch,
  jupiterApiBase = process.env.JUPITER_API_BASE || DEFAULT_JUPITER_API_BASE,
  jupiterApiKey = process.env.JUPITER_API_KEY || null,
  walletKeypair = null,
  walletPubkey = null,
  dryRun = process.env.DRY_RUN !== 'false',
  liveTradingArmed = process.env.LIVE_TRADING_ARMED === 'true',
  txExecutor = null,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  onRpcCall = null,
  config = {}
} = {}) {
  const cfg = {
    ...DEFAULT_LIQUIDATOR_CONFIG,
    ...config,
    dryRun: Boolean(dryRun),
    liveTradingArmed: Boolean(liveTradingArmed)
  };
  const apiBase = String(jupiterApiBase).replace(/\/+$/, '');
  const callRpc = rpcCall ?? createJsonRpcCaller({rpcUrl, fetcher, timeoutMs: cfg.jupiterTimeoutMs, onRpcCall});
  const executor = txExecutor ?? createTxExecutor({
    rpcUrl,
    rpcCall: callRpc,
    fetcher,
    walletKeypair,
    walletPubkey,
    dryRun: cfg.dryRun,
    liveTradingArmed: cfg.liveTradingArmed
  });
  const resolvedWallet = walletKeypair
    ? walletKeypair.publicKey.toBase58()
    : (walletPubkey instanceof PublicKey ? walletPubkey.toBase58() : (walletPubkey || executor.walletPubkey));

  const sanitize = v => redactSecrets(v, [process.env.JUPITER_API_KEY, jupiterApiKey]);

  function jupiterHeaders(extra = {}) {
    const h = {'accept': 'application/json', ...extra};
    if (jupiterApiKey) h['x-api-key'] = jupiterApiKey;
    return h;
  }

  async function fetchQuote({inputMint, outputMint = WSOL_MINT, amountRaw, slippageBps = cfg.maxSlippageBps}) {
    const slip = Math.max(1, Math.min(cfg.hardMaxSlippageBps, Math.round(Number(slippageBps) || cfg.maxSlippageBps)));
    const amtStr = BigInt(amountRaw).toString();
    const qs = new URLSearchParams({
      inputMint: String(inputMint),
      outputMint: String(outputMint),
      amount: amtStr,
      slippageBps: String(slip),
      restrictIntermediateTokens: 'true'
    });
    const res = await fetcher(`${apiBase}/quote?${qs.toString()}`, {
      method: 'GET',
      headers: jupiterHeaders(),
      signal: AbortSignal.timeout(cfg.jupiterTimeoutMs),
      redirect: 'error'
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`JUPITER_QUOTE_HTTP_${res.status}:${body.slice(0, 120)}`);
    }
    const quote = await res.json();
    if (!quote || !quote.outAmount || BigInt(quote.outAmount) <= 0n) {
      throw new Error('JUPITER_QUOTE_EMPTY_OUT_AMOUNT');
    }
    return quote;
  }

  async function fetchSwapTransaction({quoteResponse, userPublicKey, wrapAndUnwrapSol = cfg.wrapAndUnwrapSol, priorityMicroLamports = cfg.defaultPriorityMicroLamports, urgent = false}) {
    const maxLamportsCap = urgent ? 600_000 : 250_000;
    const priorityLamports = Math.max(
      5_000,
      Math.min(maxLamportsCap, Math.round((Math.max(0, Number(priorityMicroLamports) || 0) * 350_000) / 1_000_000))
    );
    const res = await fetcher(`${apiBase}/swap`, {
      method: 'POST',
      headers: jupiterHeaders({'content-type': 'application/json'}),
      body: JSON.stringify({
        quoteResponse,
        userPublicKey: String(userPublicKey),
        wrapAndUnwrapSol: Boolean(wrapAndUnwrapSol),
        dynamicComputeUnitLimit: true,
        asLegacyTransaction: false,
        prioritizationFeeLamports: priorityLamports
      }),
      signal: AbortSignal.timeout(cfg.jupiterTimeoutMs),
      redirect: 'error'
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`JUPITER_SWAP_HTTP_${res.status}:${body.slice(0, 120)}`);
    }
    const payload = await res.json();
    if (!payload?.swapTransaction || typeof payload.swapTransaction !== 'string') {
      throw new Error('JUPITER_SWAP_TX_MISSING');
    }
    return payload;
  }

  function parseImpactPct(quote) {
    const raw = Number(quote?.priceImpactPct);
    if (!Number.isFinite(raw)) return 0;
    // Jupiter returns priceImpactPct as decimal fraction string (e.g. "0.0125" = 1.25%) or percentage depending on version.
    // Standard Jupiter v6 / v1 returns decimal fraction ("0.012" = 1.2%); normalize conservatively:
    return Math.abs(raw) <= 1 ? Math.abs(raw) * 100 : Math.abs(raw);
  }

  /**
   * Determine optimal chunk count (1, 2, or 3) based on Jupiter route price impact.
   */
  async function planChunkedLiquidation({
    inputMint,
    amountRaw,
    slippageBps = cfg.maxSlippageBps,
    maxAllowedPriceImpactPct = cfg.maxAllowedPriceImpactPct
  }) {
    const total = BigInt(amountRaw);
    if (total <= 0n) {
      return {feasible: false, rejectCode: 'ZERO_AMOUNT', chunks: []};
    }
    const slip = Math.max(1, Math.min(cfg.hardMaxSlippageBps, Math.round(Number(slippageBps) || cfg.maxSlippageBps)));
    const effMaxImpactPct = Number.isFinite(Number(maxAllowedPriceImpactPct)) && Number(maxAllowedPriceImpactPct) > 0
      ? Number(maxAllowedPriceImpactPct)
      : cfg.maxAllowedPriceImpactPct;
    const maxN = Math.max(1, Math.min(3, cfg.maxChunks));

    let lastQuote = null;
    let lastImpact = Infinity;

    for (let n = 1; n <= maxN; n++) {
      const parts = splitAmountRaw(total, n);
      try {
        const probeQuote = await fetchQuote({inputMint, outputMint: WSOL_MINT, amountRaw: parts[0], slippageBps: slip});
        const impactPct = parseImpactPct(probeQuote);
        lastQuote = probeQuote;
        lastImpact = impactPct;

        if (impactPct <= cfg.splitImpactThresholdPct || n === maxN) {
          if (impactPct > effMaxImpactPct) {
            return {
              feasible: false,
              rejectCode: 'PRICE_IMPACT_EXCEEDS_CAP',
              reason: `Jupiter price impact ${impactPct.toFixed(2)}% > cap ${effMaxImpactPct.toFixed(2)}% even after ${n}-way split`,
              chunkCount: n,
              probeImpactPct: impactPct,
              chunks: []
            };
          }
          return {
            feasible: true,
            rejectCode: null,
            chunkCount: parts.length,
            probeImpactPct: impactPct,
            slippageBps: slip,
            firstChunkQuote: probeQuote,
            chunks: parts.map((amt, idx) => ({index: idx + 1, amountRaw: amt.toString()}))
          };
        }
      } catch (err) {
        if (n === maxN) {
          return {
            feasible: false,
            rejectCode: 'JUPITER_ROUTE_UNAVAILABLE',
            reason: sanitize(err.message),
            chunkCount: n,
            probeImpactPct: lastImpact,
            chunks: []
          };
        }
      }
    }

    return {
      feasible: false,
      rejectCode: 'JUPITER_PLAN_FAILED',
      probeImpactPct: lastImpact,
      firstChunkQuote: lastQuote,
      chunks: []
    };
  }

  async function getAtaBalanceRaw(ataAddress, tokenProgramId, {
    minContextSlot = 0,
    maxLagRetries = 3,
    lagRetryMs = 350
  } = {}) {
    const minSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));
    const retries = minSlot > 0 ? Math.max(0, Math.trunc(Number(maxLagRetries) || 0)) : 0;
    let useMinSlotParam = minSlot > 0;
    let lastResult = {exists: null, amountRaw: null, accountLamports: null, withheldAmountRaw: 0n, known: false, slot: 0};

    const parseAcc = (res) => {
      const slot = Number(res?.context?.slot) || 0;
      const val = res?.value ?? null;
      if (!val) return {exists: false, amountRaw: 0n, accountLamports: 0n, withheldAmountRaw: 0n, known: true, slot};
      const prog = resolveTokenProgram(tokenProgramId);
      const data = Buffer.from(val.data[0], 'base64');
      const accountLamports = BigInt(val.lamports ?? 0);
      const unpacked = unpackAccount(new PublicKey(ataAddress), {
        data,
        owner: new PublicKey(val.owner),
        executable: Boolean(val.executable),
        lamports: Number(val.lamports),
        rentEpoch: val.rentEpoch ?? 0
      }, prog);
      let withheldAmountRaw = 0n;
      if (prog.equals(TOKEN_2022_PROGRAM_ID)) {
        try {
          withheldAmountRaw = getTransferFeeAmount(unpacked)?.withheldAmount ?? 0n;
        } catch {
          withheldAmountRaw = 0n;
        }
      }
      return {exists: true, amountRaw: unpacked.amount, accountLamports, withheldAmountRaw, known: true, slot};
    };

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const rpcCfg = useMinSlotParam
          ? {encoding: 'base64', commitment: 'confirmed', minContextSlot: minSlot}
          : {encoding: 'base64', commitment: 'confirmed'};
        const res = await callRpc('getAccountInfo', [ataAddress, rpcCfg]);
        const parsed = parseAcc(res);
        lastResult = parsed;
        if (minSlot > 0 && parsed.slot > 0 && parsed.slot < minSlot && attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 350) * (attempt + 1));
          continue;
        }
        return parsed;
      } catch (err) {
        const msg = String(err?.message || '');
        const isMinSlotNotReached = err?.rpcCode === -32016 || /Minimum context slot/i.test(msg);
        const isUnsupportedMinSlotParam = useMinSlotParam && err?.rpcCode === -32602;
        if (isUnsupportedMinSlotParam) {
          useMinSlotParam = false;
          if (attempt === retries) {
            try {
              const res = await callRpc('getAccountInfo', [ataAddress, {encoding: 'base64', commitment: 'confirmed'}]);
              return parseAcc(res);
            } catch {
              return {exists: null, amountRaw: null, accountLamports: null, known: false, slot: 0};
            }
          }
          continue;
        }
        if (isMinSlotNotReached && attempt < retries) {
          await sleep(Math.max(10, Number(lagRetryMs) || 350) * (attempt + 1));
          continue;
        }
        if (isMinSlotNotReached && useMinSlotParam) {
          useMinSlotParam = false;
          try {
            const res = await callRpc('getAccountInfo', [ataAddress, {encoding: 'base64', commitment: 'confirmed'}]);
            return parseAcc(res);
          } catch {
            return {exists: null, amountRaw: null, accountLamports: null, known: false, slot: 0};
          }
        }
        return {exists: null, amountRaw: null, accountLamports: null, known: false, slot: 0};
      }
    }
    return lastResult;
  }

  async function verifyAtaBalanceZero(ataAddress, tokenProgramId, {
    minContextSlot = 0,
    maxLagRetries = 3,
    lagRetryMs = 350
  } = {}) {
    const bal = await getAtaBalanceRaw(ataAddress, tokenProgramId, {minContextSlot, maxLagRetries, lagRetryMs});
    return bal.known && bal.exists === true && bal.amountRaw === 0n;
  }

  /**
   * Close a batch of zero-balance SPL / Token-2022 ATAs (up to 8 per V0 tx) to reclaim ~0.00203 SOL rent each.
   */
  async function closeEmptyAtas({ataEntries = [], minContextSlot = 0}) {
    if (!resolvedWallet) throw new Error('WALLET_PUBKEY_REQUIRED');
    if (!ataEntries.length) {
      return {status: 'NOOP', batches: [], closedCount: 0, expectedRentRefundSol: 0, reclaimedRentSol: 0};
    }

    const batches = [];
    let closedCount = 0;
    let reclaimedRentSol = 0;
    for (let i = 0; i < ataEntries.length; i += cfg.ataCloseBatchSize) {
      const slice = ataEntries.slice(i, i + cfg.ataCloseBatchSize);
      const sliceRentSol = Number(slice.reduce((s, e) => s + ataEntryRentSol(e), 0).toFixed(8));
      const res = await executor.simulateAndSubmit({
        minContextSlot,
        buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => buildCloseAtasTx({
          walletPubkey: resolvedWallet,
          ataEntries: slice,
          recentBlockhash,
          computeUnits: cfg.ataCloseComputeUnits,
          priorityMicroLamports
        }),
        priorityFeeKeys: [resolvedWallet, ...slice.map(e => e.address)]
      });
      const batchOk = res.status === 'DRY_RUN_SIMULATED' || res.status === 'CONFIRMED' || res.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
      if (batchOk) {
        closedCount += slice.length;
        reclaimedRentSol += sliceRentSol;
      }
      batches.push({
        ...res,
        closedAddresses: slice.map(e => (e.address instanceof PublicKey ? e.address.toBase58() : String(e.address))),
        expectedRentRefundSol: sliceRentSol,
        reclaimedRentSol: batchOk ? sliceRentSol : 0
      });
      if (res.status === 'SIMULATION_FAILED') continue;
    }

    const allOk = batches.every(b => b.status === 'DRY_RUN_SIMULATED' || b.status === 'CONFIRMED' || b.status === 'CONFIRMED_IDEMPOTENT_EXISTS');
    const roundedRent = Number(reclaimedRentSol.toFixed(8));
    return {
      status: allOk ? (executor.canBroadcast ? 'CONFIRMED' : 'DRY_RUN_SIMULATED') : 'PARTIAL_OR_FAILED',
      broadcasted: executor.canBroadcast && allOk,
      closedCount,
      expectedRentRefundSol: roundedRent,
      reclaimedRentSol: roundedRent,
      batches
    };
  }

  async function unwrapWsolAta({wsolAta = null} = {}) {
    if (!resolvedWallet) throw new Error('WALLET_PUBKEY_REQUIRED');
    const ata = wsolAta || getAssociatedTokenAddressSync(
      new PublicKey(WSOL_MINT),
      new PublicKey(resolvedWallet),
      false,
      TOKEN_PROGRAM_ID
    ).toBase58();
    return closeEmptyAtas({
      ataEntries: [{address: ata, mint: WSOL_MINT, tokenProgramId: TOKEN_PROGRAM_ID.toBase58()}]
    });
  }

  /**
   * Liquidate Token X to SOL via Jupiter whole-network routing (auto-splitting 2-3 chunks if impact high),
   * mandatory simulateTransaction pre-check, and automatic empty ATA closeAccount rent reclamation.
   */
  async function liquidateTokenToSol({
    inputMint,
    amountRaw,
    ataAddress = null,
    tokenProgramId = TOKEN_PROGRAM_ID.toBase58(),
    slippageBps = cfg.maxSlippageBps,
    slippageLadderBps = null,
    maxAllowedPriceImpactPct = cfg.maxAllowedPriceImpactPct,
    closeEmptyAta = true,
    onChainAtaBalanceRaw = null,
    minContextSlot = 0,
    urgent = false
  }) {
    if (!resolvedWallet) throw new Error('WALLET_PUBKEY_REQUIRED');
    const mintStr = inputMint instanceof PublicKey ? inputMint.toBase58() : String(inputMint);
    if (mintStr === WSOL_MINT) {
      return {status: 'SKIPPED_ALREADY_SOL', inputMint: mintStr, chunks: [], totalOutLamports: '0', totalOutSol: 0};
    }

    const reqSlip = Math.round(Number(slippageBps) || cfg.maxSlippageBps);
    if (reqSlip <= 0 || reqSlip > cfg.hardMaxSlippageBps) {
      return {
        status: 'REJECTED_SLIPPAGE_CAP',
        rejectCode: 'SLIPPAGE_EXCEEDS_HARD_CAP',
        reason: `Requested slippage ${reqSlip}bps exceeds hard cap ${cfg.hardMaxSlippageBps}bps`,
        inputMint: mintStr,
        chunks: []
      };
    }

    let slippageTiers = [reqSlip];
    if (Array.isArray(slippageLadderBps) && slippageLadderBps.length > 0) {
      const normalized = [...new Set(
        slippageLadderBps
          .map(v => Math.round(Number(v)))
          .filter(v => Number.isFinite(v) && v > 0 && v <= cfg.hardMaxSlippageBps)
      )].sort((a, b) => a - b);
      if (normalized.length > 0) {
        slippageTiers = normalized;
      }
    }
    const initialSlippageBps = slippageTiers[0];

    const effMaxImpactPct = Number.isFinite(Number(maxAllowedPriceImpactPct)) && Number(maxAllowedPriceImpactPct) > 0
      ? Number(maxAllowedPriceImpactPct)
      : cfg.maxAllowedPriceImpactPct;

    const prog = resolveTokenProgram(tokenProgramId);
    const targetAta = ataAddress || getAssociatedTokenAddressSync(
      new PublicKey(mintStr),
      new PublicKey(resolvedWallet),
      false,
      prog
    ).toBase58();

    const plan = await planChunkedLiquidation({
      inputMint: mintStr,
      amountRaw,
      slippageBps: initialSlippageBps,
      maxAllowedPriceImpactPct: effMaxImpactPct
    });
    if (!plan.feasible) {
      return {
        status: 'ABORTED',
        rejectCode: plan.rejectCode,
        reason: plan.reason,
        inputMint: mintStr,
        probeImpactPct: plan.probeImpactPct,
        chunks: []
      };
    }

    // In DRY_RUN, resolve currently existing on-chain ATA balance (if supplied or queryable via RPC)
    // so unwithdrawn post-close position tokens validate Jupiter quote/swap packet without false InsufficientFunds.
    let dryRunOnChainBalRaw = null;
    if (!executor.canBroadcast) {
      if (onChainAtaBalanceRaw != null) {
        dryRunOnChainBalRaw = BigInt(onChainAtaBalanceRaw);
      } else {
        const balInfo = await getAtaBalanceRaw(targetAta, prog);
        if (balInfo.known) dryRunOnChainBalRaw = balInfo.amountRaw;
      }
    }

    const chunkResults = [];
    let totalOutLamports = 0n;
    let totalInRaw = 0n;
    let maxConfirmedSlot = Math.max(0, Math.trunc(Number(minContextSlot) || 0));

    for (let i = 0; i < plan.chunks.length; i++) {
      const ch = plan.chunks[i];
      let chunkAmountRaw = BigInt(ch.amountRaw);
      let preChunkBal = {exists: null, amountRaw: null, known: false, slot: 0};

      if (executor.canBroadcast) {
        preChunkBal = await getAtaBalanceRaw(targetAta, prog, {
          minContextSlot: maxConfirmedSlot
        });
        if (Number(preChunkBal.slot) > maxConfirmedSlot) {
          maxConfirmedSlot = Number(preChunkBal.slot);
        }
        if (preChunkBal.known) {
          if (preChunkBal.amountRaw === 0n) {
            // Balance already zeroed on-chain (e.g. previous fill consumed remaining tokens)
            chunkResults.push({
              chunkIndex: ch.index,
              amountRaw: '0',
              outLamports: '0',
              outSol: 0,
              priceImpactPct: 0,
              packetBytes: 0,
              numSignatures: 0,
              status: 'CONFIRMED_IDEMPOTENT_EXISTS',
              broadcasted: false,
              signature: null,
              simulation: null
            });
            continue;
          }
          if (preChunkBal.amountRaw < chunkAmountRaw) {
            chunkAmountRaw = preChunkBal.amountRaw;
          }
        }
      }

      // DRY_RUN: when swap amount exceeds wallet's currently existing on-chain ATA balance (e.g. simulated
      // post-withdraw position Token X not yet in ATA), verify fresh /quote + /swap deserialization & <=1232B
      // packet without running mainnet simulateTransaction (which would fail InsufficientFunds).
      if (!executor.canBroadcast && dryRunOnChainBalRaw !== null && chunkAmountRaw > dryRunOnChainBalRaw) {
        const quote = (i === 0 && plan.firstChunkQuote && chunkAmountRaw === BigInt(ch.amountRaw))
          ? plan.firstChunkQuote
          : await fetchQuote({inputMint: mintStr, outputMint: WSOL_MINT, amountRaw: chunkAmountRaw, slippageBps: plan.slippageBps});
        const impactPct = parseImpactPct(quote);
        if (impactPct > effMaxImpactPct) {
          chunkResults.push({
            chunkIndex: ch.index,
            amountRaw: chunkAmountRaw.toString(),
            status: 'ABORTED_IMPACT_CAP',
            priceImpactPct: impactPct
          });
          break;
        }
        const priorityFee = await executor.estimatePriorityFeeMicroLamports([resolvedWallet, mintStr], {urgent});
        const swapResp = await fetchSwapTransaction({
          quoteResponse: quote,
          userPublicKey: resolvedWallet,
          wrapAndUnwrapSol: cfg.wrapAndUnwrapSol,
          priorityMicroLamports: priorityFee,
          urgent
        });
        const txBytes = Buffer.from(swapResp.swapTransaction, 'base64');
        if (txBytes.length > SOLANA_PACKET_LIMIT_BYTES) {
          chunkResults.push({
            chunkIndex: ch.index,
            amountRaw: chunkAmountRaw.toString(),
            status: 'ABORTED_PACKET_LIMIT',
            packetBytes: txBytes.length
          });
          break;
        }
        const parsedTx = VersionedTransaction.deserialize(txBytes);
        const outLamports = BigInt(quote.outAmount || '0');
        chunkResults.push({
          chunkIndex: ch.index,
          amountRaw: chunkAmountRaw.toString(),
          outLamports: outLamports.toString(),
          outSol: Number(outLamports) / 1e9,
          priceImpactPct: impactPct,
          packetBytes: txBytes.length,
          numSignatures: parsedTx.signatures.length,
          lastValidBlockHeight: Number(swapResp.lastValidBlockHeight) || 0,
          status: 'DRY_RUN_QUOTE_VERIFIED',
          broadcasted: false,
          signature: null,
          simulation: null
        });
        totalOutLamports += outLamports;
        totalInRaw += chunkAmountRaw;
        continue;
      }

      // LIVE (or DRY_RUN where wallet ATA holds >= chunkAmountRaw):
      // Fetch FRESH /quote + /swap INSIDE each retry attempt, use Jupiter's swapResp.lastValidBlockHeight
      // with confirmTimeoutMs >= 95s, and check actual on-chain Token X ATA balance on attempt > 1 or slippage escalation
      // to prevent double-sell while escalating slippage tiers (e.g. 150 -> 300 -> 500 bps) during crashes.
      let activeQuote = null;
      let activeImpactPct = 0;
      let activeTxBytes = null;
      let activeNumSigs = 0;
      let activeLastValidBlockHeight = 0;
      let usedSlippageBps = slippageTiers[0];
      let slippageEscalations = 0;
      let submitRes = null;

      for (let tierIdx = 0; tierIdx < slippageTiers.length; tierIdx++) {
        const tierSlippageBps = slippageTiers[tierIdx];
        usedSlippageBps = tierSlippageBps;
        slippageEscalations = tierIdx;

        if (tierIdx > 0 && executor.canBroadcast) {
          const curBal = await getAtaBalanceRaw(targetAta, prog, {minContextSlot: maxConfirmedSlot});
          if (Number(curBal.slot) > maxConfirmedSlot) {
            maxConfirmedSlot = Number(curBal.slot);
          }
          if (curBal.known) {
            if (curBal.amountRaw === 0n) {
              submitRes = {
                status: 'CONFIRMED_IDEMPOTENT_EXISTS',
                broadcasted: true,
                signature: null,
                slot: curBal.slot || maxConfirmedSlot,
                attempts: 0,
                simulation: null
              };
              break;
            }
            if (curBal.amountRaw < chunkAmountRaw) {
              chunkAmountRaw = curBal.amountRaw;
            }
          }
        }

        const isLastTier = tierIdx === slippageTiers.length - 1;
        try {
          submitRes = await executor.simulateAndSubmit({
            skipBlockhashFetch: true,
            minContextSlot: maxConfirmedSlot,
            confirmTimeoutMs: Math.max(95_000, Number(executor.config?.confirmTimeoutMs) || 0),
            priorityFeeKeys: [resolvedWallet, mintStr],
            urgent,
            idempotencyCheck: async () => {
              if (!preChunkBal.known) return false;
              const curBal = await getAtaBalanceRaw(targetAta, prog, {minContextSlot: maxConfirmedSlot});
              if (!curBal.known) return false;
              const dropped = preChunkBal.amountRaw > curBal.amountRaw
                ? preChunkBal.amountRaw - curBal.amountRaw
                : 0n;
              if (curBal.amountRaw === 0n || dropped >= chunkAmountRaw) {
                return {
                  done: true,
                  preChunkBalanceRaw: preChunkBal.amountRaw.toString(),
                  postChunkBalanceRaw: curBal.amountRaw.toString(),
                  balanceDroppedRaw: dropped.toString()
                };
              }
              return false;
            },
            buildTxForBlockhash: async ({priorityMicroLamports, attempt}) => {
              const canReuseInitialQuote = tierIdx === 0 &&
                attempt === 1 &&
                i === 0 &&
                plan.firstChunkQuote &&
                chunkAmountRaw === BigInt(ch.amountRaw);
              const quote = canReuseInitialQuote
                ? plan.firstChunkQuote
                : await fetchQuote({inputMint: mintStr, outputMint: WSOL_MINT, amountRaw: chunkAmountRaw, slippageBps: tierSlippageBps});
              const impactPct = parseImpactPct(quote);
              activeQuote = quote;
              activeImpactPct = impactPct;
              if (impactPct > effMaxImpactPct) {
                return {abortStatus: 'ABORTED_IMPACT_CAP', priceImpactPct: impactPct};
              }
              const swapResp = await fetchSwapTransaction({
                quoteResponse: quote,
                userPublicKey: resolvedWallet,
                wrapAndUnwrapSol: cfg.wrapAndUnwrapSol,
                priorityMicroLamports,
                urgent
              });
              const txBytes = Buffer.from(swapResp.swapTransaction, 'base64');
              activeTxBytes = txBytes;
              if (txBytes.length > SOLANA_PACKET_LIMIT_BYTES) {
                return {abortStatus: 'ABORTED_PACKET_LIMIT', packetBytes: txBytes.length};
              }
              const parsedTx = VersionedTransaction.deserialize(txBytes);
              activeNumSigs = parsedTx.signatures.length;
              activeLastValidBlockHeight = Number(swapResp.lastValidBlockHeight) || 0;
              return {
                tx: parsedTx,
                packetBytes: txBytes.length,
                withinPacketLimit: txBytes.length <= SOLANA_PACKET_LIMIT_BYTES,
                messageHash: null,
                instructionNames: ['jupiter_swap_v0'],
                lastValidBlockHeight: activeLastValidBlockHeight
              };
            }
          });
        } catch (err) {
          if (isLastTier) throw err;
          // On-chain failure (e.g. Jupiter 6001 SlippageToleranceExceeded) or transient swap error:
          // escalate to next slippage tier on next loop iteration (with on-chain ATA idempotency check).
          continue;
        }

        const tierOk = submitRes.status === 'DRY_RUN_SIMULATED' ||
          submitRes.status === 'DRY_RUN_QUOTE_VERIFIED' ||
          submitRes.status === 'CONFIRMED' ||
          submitRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
        const nonEscalatableAbort = submitRes.status === 'ABORTED_IMPACT_CAP' ||
          submitRes.status === 'ABORTED_PACKET_LIMIT';
        if (tierOk || nonEscalatableAbort || isLastTier) {
          break;
        }
      }

      const outLamports = BigInt(activeQuote?.outAmount || '0');
      if (Number(submitRes.slot) > maxConfirmedSlot) maxConfirmedSlot = Number(submitRes.slot);
      chunkResults.push({
        chunkIndex: ch.index,
        amountRaw: chunkAmountRaw.toString(),
        outLamports: outLamports.toString(),
        outSol: Number(outLamports) / 1e9,
        priceImpactPct: activeImpactPct,
        usedSlippageBps,
        slippageEscalations,
        packetBytes: activeTxBytes?.length ?? 0,
        numSignatures: activeNumSigs,
        lastValidBlockHeight: activeLastValidBlockHeight,
        status: submitRes.status,
        broadcasted: submitRes.broadcasted,
        signature: submitRes.signature ?? null,
        slot: submitRes.slot ?? null,
        attempts: submitRes.attempts ?? 1,
        simulation: submitRes.simulation ?? null
      });

      const chunkOk = submitRes.status === 'DRY_RUN_SIMULATED' ||
        submitRes.status === 'DRY_RUN_QUOTE_VERIFIED' ||
        submitRes.status === 'CONFIRMED' ||
        submitRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
      if (chunkOk) {
        totalOutLamports += outLamports;
        totalInRaw += chunkAmountRaw;
      } else {
        break;
      }
    }

    const isChunkOk = c => c.status === 'DRY_RUN_SIMULATED' ||
      c.status === 'DRY_RUN_QUOTE_VERIFIED' ||
      c.status === 'CONFIRMED' ||
      c.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
    const allChunksOk = chunkResults.length === plan.chunks.length && chunkResults.every(isChunkOk);

    // Close empty Token X ATA to reclaim ~0.00203 SOL rent once balance is zeroed
    let ataCloseResult = null;
    if (closeEmptyAta && allChunksOk) {
      if (!executor.canBroadcast) {
        if (dryRunOnChainBalRaw !== null && dryRunOnChainBalRaw > 0n) {
          // On mainnet DRY_RUN, wallet ATA still holds non-zero tokens on-chain; validate close-ATA
          // packet <= 1232B without calling simulateTransaction (which would fail TokenError::NonZeroBalance).
          const builtClose = buildCloseAtasTx({
            walletPubkey: resolvedWallet,
            ataEntries: [{address: targetAta, mint: mintStr, tokenProgramId: prog.toBase58()}],
            recentBlockhash: PublicKey.default.toBase58(),
            computeUnits: cfg.ataCloseComputeUnits,
            priorityMicroLamports: cfg.defaultPriorityMicroLamports
          });
          ataCloseResult = {
            status: 'DRY_RUN_ATA_CLOSE_VALIDATED',
            broadcasted: false,
            closedCount: 1,
            packetBytes: builtClose.packetBytes,
            withinPacketLimit: builtClose.withinPacketLimit,
            closedAddresses: builtClose.closedAddresses,
            expectedRentRefundSol: builtClose.expectedRentRefundSol,
            targetAta
          };
        } else {
          // Empty on-chain ATA (or offline mock RPC without getAccountInfo): simulate closing the ATA
          ataCloseResult = await closeEmptyAtas({
            ataEntries: [{address: targetAta, mint: mintStr, tokenProgramId: prog.toBase58()}]
          });
        }
      } else {
        const postBal = await getAtaBalanceRaw(targetAta, prog, {minContextSlot: maxConfirmedSlot});
        if (postBal.known && postBal.exists === true && postBal.amountRaw === 0n) {
          ataCloseResult = await closeEmptyAtas({
            ataEntries: [{
              address: targetAta,
              mint: mintStr,
              tokenProgramId: prog.toBase58(),
              rentLamports: postBal.accountLamports,
              withheldAmountRaw: postBal.withheldAmountRaw ?? 0n
            }],
            minContextSlot: maxConfirmedSlot
          });
        } else {
          ataCloseResult = {status: 'SKIPPED_NON_ZERO_OR_CLOSED', targetAta};
        }
      }
    }

    const anyQuoteVerified = chunkResults.some(c => c.status === 'DRY_RUN_QUOTE_VERIFIED');
    const finalStatus = allChunksOk
      ? (executor.canBroadcast ? 'CONFIRMED' : (anyQuoteVerified ? 'DRY_RUN_QUOTE_VERIFIED' : 'DRY_RUN_SIMULATED'))
      : 'PARTIAL_OR_FAILED';

    return {
      status: finalStatus,
      broadcasted: executor.canBroadcast && allChunksOk,
      inputMint: mintStr,
      outputMint: WSOL_MINT,
      chunkCount: plan.chunks.length,
      chunks: chunkResults,
      totalInRaw: totalInRaw.toString(),
      totalOutLamports: totalOutLamports.toString(),
      totalOutSol: Number(totalOutLamports) / 1e9,
      maxConfirmedSlot,
      ataCloseResult
    };
  }

  return {
    config: cfg,
    canBroadcast: executor.canBroadcast,
    walletPubkey: resolvedWallet,
    fetchQuote,
    fetchSwapTransaction,
    planChunkedLiquidation,
    getAtaBalanceRaw,
    verifyAtaBalanceZero,
    liquidateTokenToSol,
    closeEmptyAtas,
    unwrapWsolAta
  };
}

/**
 * One-click Emergency Flatten pipeline:
 * 1. Reconcile true wallet + Meteora Position/PositionV2 + Token ATA state from chain;
 * 2. Withdraw 100%, claim fees, and close ALL live/empty Meteora positions (reclaiming ~0.0574 SOL rent each);
 * 3. Liquidate ALL residual & withdrawn Token X balances back to 100% pure SOL via Jupiter whole-network routing;
 * 4. Close ALL zero-balance Token X ATAs (reclaiming ~0.00203 SOL rent each) + optional WSOL unwrap.
 *
 * Defaults strictly to dryRun=true (simulateTransaction only, NEVER broadcasts unless dryRun===false && liveTradingArmed===true).
 */
export async function runEmergencyFlatten({
  walletPubkey = null,
  walletKeypair = null,
  walletSource = 'EXPLICIT',
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  rpcCall = null,
  fetcher = fetch,
  jupiterApiBase = process.env.JUPITER_API_BASE || undefined,
  jupiterApiKey = process.env.JUPITER_API_KEY || undefined,
  idlPath = null,
  dryRun = true,
  liveTradingArmed = false,
  unwrapWsol = false,
  maxSlippageBps = 200,
  maxAllowedPriceImpactPct = 35.0,
  knownPoolByMint = null,
  positionsDir = undefined,
  onRpcCall = null
} = {}) {
  const effectiveDryRun = dryRun !== false;
  const effectiveArmed = !effectiveDryRun && liveTradingArmed === true;
  if (!effectiveDryRun && !effectiveArmed) {
    throw new Error('LIVE_FLATTEN_REQUIRES_LIVE_TRADING_ARMED_TRUE');
  }
  if (effectiveArmed && !walletKeypair) {
    throw new Error('LIVE_FLATTEN_REQUIRES_WALLET_KEYPAIR');
  }

  const targetWallet = walletKeypair ? walletKeypair.publicKey.toBase58() : walletPubkey;
  if (!targetWallet) {
    throw new Error('EMERGENCY_FLATTEN_WALLET_REQUIRED');
  }
  const sanitize = v => redactSecrets(v, [process.env.JUPITER_API_KEY, jupiterApiKey]);

  const effectiveMaxImpactPct = Number.isFinite(Number(maxAllowedPriceImpactPct)) && Number(maxAllowedPriceImpactPct) > 0 && Number(maxAllowedPriceImpactPct) <= 99
    ? Number(maxAllowedPriceImpactPct)
    : Math.max(35.0, DEFAULT_LIQUIDATOR_CONFIG.maxAllowedPriceImpactPct);

  const reconciler = createChainReconciler({idlPath, rpcUrl, rpcCall, fetcher, onRpcCall});
  const txExecutor = createTxExecutor({
    rpcUrl,
    rpcCall,
    fetcher,
    walletKeypair,
    walletPubkey: targetWallet,
    positionsDir,
    dryRun: effectiveDryRun,
    liveTradingArmed: effectiveArmed,
    onRpcCall
  });
  const liquidator = createJupiterLiquidator({
    rpcUrl,
    rpcCall,
    fetcher,
    jupiterApiBase,
    jupiterApiKey,
    walletKeypair,
    walletPubkey: targetWallet,
    dryRun: effectiveDryRun,
    liveTradingArmed: effectiveArmed,
    txExecutor,
    onRpcCall,
    config: {maxSlippageBps, maxAllowedPriceImpactPct: effectiveMaxImpactPct}
  });

  // Step 1: Truth-from-chain scan
  const initialSnapshot = await reconciler.reconcileWallet(targetWallet, {knownPoolByMint});
  const state = restoreExecutorStateFromSnapshot(initialSnapshot);

  // Step 2: Close all Meteora positions (active + empty rent shells)
  const positionCloseReceipts = [];
  const simulatedWithdrawnByMint = new Map();
  const withdrawnMints = new Set();
  const knownPoolMints = new Set(
    knownPoolByMint instanceof Map
      ? knownPoolByMint.keys()
      : Object.keys(knownPoolByMint ?? {})
  );

  for (const pos of initialSnapshot.positions) {
    if (pos.mintX) withdrawnMints.add(pos.mintX);
    if (pos.mintY) withdrawnMints.add(pos.mintY);
    const closeMarket = {
      pool: pos.pool,
      mintX: pos.mintX,
      mintY: pos.mintY,
      vaultX: pos.vaultX,
      vaultY: pos.vaultY,
      tokenProgramX: pos.tokenProgramX,
      tokenProgramY: pos.tokenProgramY,
      activeId: pos.activeId,
      binStep: pos.binStep
    };

    try {
      const receipt = await txExecutor.executeClosePosition({
        market: closeMarket,
        positionPubkey: pos.address,
        lowerBinId: pos.lowerBinId,
        upperBinId: pos.upperBinId,
        positionVersion: pos.version || 'V2',
        bpsToRemove: pos.isEmpty ? 0 : 10000,
        isEmpty: pos.isEmpty,
        includeClaimFee: !pos.isEmpty,
        ensureUserAtas: !pos.isEmpty,
        urgent: true
      });
      positionCloseReceipts.push({
        position: pos.address,
        pool: pos.pool,
        isEmpty: pos.isEmpty,
        amountXRaw: pos.amountXRaw,
        feeXRaw: pos.feeXRaw,
        amountYRaw: pos.amountYRaw,
        feeYRaw: pos.feeYRaw,
        rentSol: pos.rentSol,
        status: receipt.status,
        broadcasted: receipt.broadcasted,
        packetBytes: receipt.packetBytes,
        signature: receipt.signature ?? null,
        slot: receipt.slot ?? 0,
        simulationOk: receipt.simulation?.ok ?? null
      });

      if (effectiveDryRun && !pos.isEmpty) {
        const totalXRaw = BigInt(pos.amountXRaw || '0') + BigInt(pos.feeXRaw || '0');
        if (totalXRaw > 0n && pos.mintX !== WSOL_MINT) {
          const prev = simulatedWithdrawnByMint.get(pos.mintX) ?? {
            mint: pos.mintX,
            amountRaw: 0n,
            tokenProgramId: pos.tokenProgramX,
            ataAddress: null
          };
          prev.amountRaw += totalXRaw;
          simulatedWithdrawnByMint.set(pos.mintX, prev);
        }
      }
    } catch (err) {
      positionCloseReceipts.push({
        position: pos.address,
        pool: pos.pool,
        isEmpty: pos.isEmpty,
        amountXRaw: pos.amountXRaw,
        feeXRaw: pos.feeXRaw,
        amountYRaw: pos.amountYRaw,
        feeYRaw: pos.feeYRaw,
        rentSol: pos.rentSol,
        status: 'ERROR',
        error: sanitize(err?.message || String(err)),
        broadcasted: false,
        packetBytes: null,
        signature: null,
        simulationOk: false
      });
    }
  }

  // Step 3: Collect all non-zero Token X balances (re-scan chain with minContextSlot in live mode; merge withdrawn + wallet in dry-run)
  const closedPosAddrs = positionCloseReceipts
    .filter(r => r.status === 'CONFIRMED' || r.status === 'CONFIRMED_IDEMPOTENT_EXISTS')
    .map(r => r.position);
  const maxCloseSlot = positionCloseReceipts.reduce((m, r) => Math.max(m, Number(r.slot) || 0), 0);
  const postCloseSnapshot = effectiveArmed && initialSnapshot.positions.length > 0
    ? await reconciler.reconcileWallet(targetWallet, {
      knownPoolByMint,
      minContextSlot: maxCloseSlot,
      expectedAbsentPositions: closedPosAddrs
    })
    : initialSnapshot;

  const toLiquidateMap = new Map();
  for (const tok of postCloseSnapshot.residualTokens) {
    if (tok.isFrozen || tok.mint === WSOL_MINT) continue;
    const raw = BigInt(tok.amountRaw || '0');
    if (raw <= 0n) continue;
    const prev = toLiquidateMap.get(tok.mint) ?? {
      mint: tok.mint,
      amountRaw: 0n,
      onChainAtaBalanceRaw: 0n,
      tokenProgramId: tok.tokenProgramId,
      ataAddress: tok.address,
      priceSol: tok.priceSol ?? null,
      valueSol: 0
    };
    prev.amountRaw += raw;
    prev.onChainAtaBalanceRaw += raw;
    if (tok.priceSol != null && Number(tok.priceSol) > 0) prev.priceSol = Number(tok.priceSol);
    prev.valueSol += Number(tok.valueSol || 0);
    if (!prev.ataAddress) prev.ataAddress = tok.address;
    toLiquidateMap.set(tok.mint, prev);
  }
  if (effectiveDryRun) {
    for (const [mint, item] of simulatedWithdrawnByMint.entries()) {
      const prev = toLiquidateMap.get(mint) ?? {
        mint,
        amountRaw: 0n,
        onChainAtaBalanceRaw: 0n,
        tokenProgramId: item.tokenProgramId,
        ataAddress: item.ataAddress,
        priceSol: null,
        valueSol: 0
      };
      prev.amountRaw += item.amountRaw;
      toLiquidateMap.set(mint, prev);
    }
  }

  const liquidationReceipts = [];
  const alreadyClosedAtasInStep3 = new Set();
  let maxLiqSlot = maxCloseSlot;
  for (const item of [...toLiquidateMap.values()].sort((a, b) => a.mint.localeCompare(b.mint))) {
    try {
      const flattenSlippageLadder = [...new Set([
        Math.min(maxSlippageBps, 150),
        Math.min(maxSlippageBps, 300),
        maxSlippageBps
      ].filter(v => Number.isFinite(v) && v > 0))].sort((a, b) => a - b);
      let liqRes = await liquidator.liquidateTokenToSol({
        inputMint: item.mint,
        amountRaw: item.amountRaw,
        ataAddress: item.ataAddress,
        tokenProgramId: item.tokenProgramId,
        slippageBps: maxSlippageBps,
        slippageLadderBps: flattenSlippageLadder,
        maxAllowedPriceImpactPct: effectiveMaxImpactPct,
        closeEmptyAta: true,
        onChainAtaBalanceRaw: effectiveDryRun ? item.onChainAtaBalanceRaw : null,
        minContextSlot: maxCloseSlot,
        urgent: true
      });
      const isUnroutableAbort = liqRes.status === 'ABORTED' && (
        liqRes.rejectCode === 'JUPITER_ROUTE_UNAVAILABLE' ||
        liqRes.rejectCode === 'ZERO_AMOUNT' ||
        !liqRes.rejectCode
      );
      const isKnownOrWithdrawn = withdrawnMints.has(item.mint) || knownPoolMints.has(item.mint);
      const isDust = Number(item.priceSol) > 0 && Number(item.valueSol) < UNROUTABLE_DUST_SOL_THRESHOLD;
      if (isUnroutableAbort && (!isKnownOrWithdrawn || isDust)) {
        liqRes = {
          ...liqRes,
          status: 'SKIPPED_UNROUTABLE_SPAM_OR_DUST',
          originalRejectCode: liqRes.rejectCode ?? null,
          skippedReason: !isKnownOrWithdrawn ? 'UNROUTABLE_UNKNOWN_SPAM_MINT' : 'UNROUTABLE_DUST_BELOW_THRESHOLD'
        };
      }
      if (Number(liqRes.maxConfirmedSlot) > maxLiqSlot) maxLiqSlot = Number(liqRes.maxConfirmedSlot);
      if (liqRes.ataCloseResult?.status === 'CONFIRMED' && Array.isArray(liqRes.ataCloseResult.batches)) {
        for (const b of liqRes.ataCloseResult.batches) {
          for (const addr of b.closedAddresses ?? []) alreadyClosedAtasInStep3.add(addr);
        }
      }
      liquidationReceipts.push(liqRes);
    } catch (err) {
      liquidationReceipts.push({
        status: 'ERROR',
        error: sanitize(err?.message || String(err)),
        broadcasted: false,
        inputMint: item.mint,
        outputMint: WSOL_MINT,
        chunks: [],
        totalOutLamports: '0',
        totalOutSol: 0
      });
    }
  }

  // Step 4: Close pre-existing AND newly emptied zero-balance Token X ATAs (+ optional WSOL unwrap)
  const emptyAtasByAddr = new Map();
  for (const a of state.closableEmptyAtas) {
    if (!a.isFrozen && !alreadyClosedAtasInStep3.has(a.address)) {
      emptyAtasByAddr.set(a.address, a);
    }
  }
  if (effectiveArmed && liquidationReceipts.length > 0) {
    try {
      const postLiqSnap = await reconciler.reconcileWallet(targetWallet, {
        knownPoolByMint,
        minContextSlot: maxLiqSlot
      });
      for (const a of postLiqSnap.closableEmptyAtas ?? []) {
        if (!a.isFrozen && !alreadyClosedAtasInStep3.has(a.address)) {
          emptyAtasByAddr.set(a.address, a);
        }
      }
    } catch {
      // Fall back to pre-existing closableEmptyAtas if post-Step-3 scan fails
    }
  }

  let emptyAtaCloseResult = {status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0, batches: []};
  const emptyAtasToClose = [...emptyAtasByAddr.values()];
  if (emptyAtasToClose.length > 0) {
    try {
      emptyAtaCloseResult = await liquidator.closeEmptyAtas({
        ataEntries: emptyAtasToClose,
        minContextSlot: maxLiqSlot
      });
    } catch (err) {
      emptyAtaCloseResult = {status: 'ERROR', error: sanitize(err?.message || String(err)), closedCount: 0, expectedRentRefundSol: 0, reclaimedRentSol: 0, batches: []};
    }
  }

  let wsolUnwrapResult = null;
  if (unwrapWsol && postCloseSnapshot.wsolAccounts.length > 0) {
    try {
      wsolUnwrapResult = await liquidator.unwrapWsolAta({wsolAta: postCloseSnapshot.wsolAta});
    } catch (err) {
      wsolUnwrapResult = {status: 'ERROR', error: sanitize(err?.message || String(err))};
    }
  }

  const finalSnapshot = effectiveArmed
    ? await reconciler.reconcileWallet(targetWallet, {knownPoolByMint, minContextSlot: maxLiqSlot})
    : postCloseSnapshot;

  const isOkReceipt = r => Boolean(r) && (
    r.status === 'DRY_RUN_SIMULATED' ||
    r.status === 'DRY_RUN_QUOTE_VERIFIED' ||
    r.status === 'CONFIRMED' ||
    r.status === 'CONFIRMED_IDEMPOTENT_EXISTS' ||
    r.status === 'SKIPPED_ALREADY_SOL' ||
    r.status === 'SKIPPED_UNROUTABLE_SPAM_OR_DUST'
  );
  const skippedUnroutableTokens = liquidationReceipts
    .filter(r => r?.status === 'SKIPPED_UNROUTABLE_SPAM_OR_DUST' && r.inputMint)
    .map(r => r.inputMint);
  const allPositionsOk = positionCloseReceipts.length === initialSnapshot.positions.length &&
    positionCloseReceipts.every(isOkReceipt);
  const allTokensOk = liquidationReceipts.length === toLiquidateMap.size &&
    liquidationReceipts.every(isOkReceipt);
  const allFlattenedOk = allPositionsOk && allTokensOk;

  return {
    schemaVersion: 1,
    mode: effectiveArmed ? 'LIVE_EXECUTE' : 'DRY_RUN',
    dryRun: effectiveDryRun,
    broadcasted: effectiveArmed,
    allFlattenedOk,
    wallet: targetWallet,
    walletSource,
    slot: initialSnapshot.slot,
    initialNavSol: initialSnapshot.totalNavSol,
    finalNavSol: finalSnapshot.totalNavSol,
    summary: {
      positionsDiscovered: initialSnapshot.positions.length,
      positionsProcessed: positionCloseReceipts.length,
      positionsSucceeded: positionCloseReceipts.filter(isOkReceipt).length,
      tokensDiscoveredToLiquidate: toLiquidateMap.size,
      tokensLiquidated: liquidationReceipts.filter(isOkReceipt).length,
      skippedUnroutableTokens,
      emptyAtasReclaimed: emptyAtaCloseResult.closedCount,
      wsolUnwrapped: Boolean(wsolUnwrapResult && wsolUnwrapResult.status !== 'NOOP' && wsolUnwrapResult.status !== 'ERROR'),
      allFlattenedOk
    },
    positionCloseReceipts,
    liquidationReceipts,
    emptyAtaCloseResult,
    wsolUnwrapResult
  };
}
