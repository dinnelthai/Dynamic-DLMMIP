import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ACCOUNT_SIZE,
  MINT_SIZE,
  AccountLayout,
  MintLayout,
  getAssociatedTokenAddressSync
} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import {deriveBinArray, getBinArrayLowerUpperBinId} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {WSOL_MINT} from './positive-ev-policy.mjs';
import {POSITION_V2_DISCRIMINATOR} from './chain-reconciler.mjs';
import {
  splitAmountRaw,
  buildCloseAtasTx,
  createJupiterLiquidator,
  runEmergencyFlatten
} from './jupiter-liquidator.mjs';

const BN = anchor.BN;
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');
const MOCK_BLOCKHASH = bs58.encode(Buffer.alloc(32, 0x33));

function makeMockSwapTxBase64(payer) {
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: MOCK_BLOCKHASH,
    instructions: [SystemProgram.transfer({fromPubkey: payer, toPubkey: payer, lamports: 0})]
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}

function encodeAccount(coder, accountName, obj) {
  const entry = coder.accountLayouts.get(accountName);
  const buf = Buffer.alloc(32768);
  const len = entry.layout.encode(obj, buf);
  return Buffer.concat([coder.accountDiscriminator(accountName), buf.subarray(0, len)]);
}

function encodeMintBuffer(decimals = 6) {
  const buf = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({
    mintAuthorityOption: 0,
    mintAuthority: PublicKey.default,
    supply: 1_000_000_000_000n,
    decimals,
    isInitialized: true,
    freezeAuthorityOption: 0,
    freezeAuthority: PublicKey.default
  }, buf);
  return buf;
}

function encodeTokenAccountBuffer({mint, owner, amount = 0n, isNative = false, rentExempt = 2039280n} = {}) {
  const buf = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({
    mint: new PublicKey(mint),
    owner: new PublicKey(owner),
    amount,
    delegateOption: 0,
    delegate: PublicKey.default,
    state: 1,
    isNativeOption: isNative ? 1 : 0,
    isNative: isNative ? rentExempt : 0n,
    delegatedAmount: 0n,
    closeAuthorityOption: 0,
    closeAuthority: PublicKey.default
  }, buf);
  return buf;
}

function toRpcAccount(owner, lamports, dataBuf) {
  return {
    owner: new PublicKey(owner).toBase58(),
    lamports: Number(lamports),
    executable: false,
    rentEpoch: 0,
    data: [dataBuf.toString('base64'), 'base64']
  };
}

test('splitAmountRaw conserves exact atomic sum across 1, 2, and 3 chunks', () => {
  const parts2 = splitAmountRaw(1001n, 2);
  assert.deepEqual(parts2, [501n, 500n]);
  assert.equal(parts2.reduce((a, b) => a + b, 0n), 1001n);

  const parts3 = splitAmountRaw(1000n, 3);
  assert.deepEqual(parts3, [334n, 333n, 333n]);
  assert.equal(parts3.reduce((a, b) => a + b, 0n), 1000n);
});

test('jupiter-liquidator auto-splits high-impact order into 3 chunks, enforces slippage cap, simulates swap + empty ATA closeAccount', async () => {
  const wallet = Keypair.generate().publicKey;
  const mintX = new PublicKey(Buffer.alloc(32, 0x55));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_2022_PROGRAM_ID);
  const swapTxB64 = makeMockSwapTxBase64(wallet);

  const quoteAmountsSeen = [];
  const simulatedTxs = [];

  const mockFetcher = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/quote')) {
      const amt = BigInt(u.searchParams.get('amount'));
      quoteAmountsSeen.push(amt);
      // Impact model: full 3_000_000 -> 2.8% (>1%), half 1_500_000 -> 1.4% (>1%), third 1_000_000 -> 0.85% (<=1%)
      const impact = amt >= 2_500_000n ? '0.028' : amt >= 1_200_000n ? '0.014' : '0.0085';
      const outAmount = (amt * 500n).toString(); // 0.5 SOL per 1_000_000 raw
      return new Response(JSON.stringify({
        inputMint: mintX.toBase58(),
        outputMint: WSOL_MINT,
        inAmount: amt.toString(),
        outAmount,
        priceImpactPct: impact
      }), {status: 200});
    }
    if (u.pathname.endsWith('/swap')) {
      return new Response(JSON.stringify({swapTransaction: swapTxB64}), {status: 200});
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const mockRpcCall = async (method, params) => {
    if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 25000}];
    if (method === 'getLatestBlockhash') return {context: {slot: 200}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 500}};
    if (method === 'simulateTransaction') {
      simulatedTxs.push(params[0]);
      return {context: {slot: 200}, value: {err: null, unitsConsumed: 110000, logs: []}};
    }
    if (method === 'sendTransaction') throw new Error('MUST_NOT_SEND_IN_DRY_RUN');
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const liq = createJupiterLiquidator({
    rpcCall: mockRpcCall,
    fetcher: mockFetcher,
    walletPubkey: wallet,
    dryRun: true
  });

  // 1. Slippage > hard cap (500bps) must be rejected immediately
  const badSlip = await liq.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 3_000_000n,
    slippageBps: 900
  });
  assert.equal(badSlip.status, 'REJECTED_SLIPPAGE_CAP');

  // 2. High-impact 3_000_000 order auto-splits into 3 chunks of 1_000_000 each + closes Token-2022 ATA in DRY_RUN
  const res = await liq.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 3_000_000n,
    ataAddress: ataX.toBase58(),
    tokenProgramId: TOKEN_2022_PROGRAM_ID.toBase58(),
    slippageBps: 150,
    closeEmptyAta: true
  });

  assert.equal(res.status, 'DRY_RUN_SIMULATED');
  assert.equal(res.broadcasted, false);
  assert.equal(res.chunkCount, 3);
  assert.equal(res.chunks.length, 3);
  assert.equal(res.totalInRaw, '3000000');
  assert.equal(res.totalOutLamports, '1500000000'); // 1.5 SOL
  assert.equal(res.ataCloseResult.status, 'DRY_RUN_SIMULATED');
  assert.equal(res.ataCloseResult.closedCount, 1);
  assert.ok(Math.abs(res.ataCloseResult.expectedRentRefundSol - 0.00203928) < 1e-9);
  assert.equal(simulatedTxs.length, 4); // 3 Jupiter swap chunks + 1 closeAccount ATA tx

  // 3. Explicit cap (5.0%) aborts safely when price impact exceeds cap even after 3-way split
  const rugLiq = createJupiterLiquidator({
    rpcCall: mockRpcCall,
    fetcher: async () => new Response(JSON.stringify({
      inputMint: mintX.toBase58(),
      outputMint: WSOL_MINT,
      inAmount: '1000000',
      outAmount: '1000',
      priceImpactPct: '0.18' // 18% impact!
    }), {status: 200}),
    walletPubkey: wallet,
    dryRun: true,
    config: {maxAllowedPriceImpactPct: 5.0}
  });
  const rugRes = await rugLiq.liquidateTokenToSol({inputMint: mintX.toBase58(), amountRaw: 3_000_000n});
  assert.equal(rugRes.status, 'ABORTED');
  assert.equal(rugRes.rejectCode, 'PRICE_IMPACT_EXCEEDS_CAP');
});

test('buildCloseAtasTx builds <=1232B V0 tx closing mixed Classic SPL + Token-2022 + WSOL ATAs', () => {
  const wallet = Keypair.generate().publicKey;
  const entries = [
    {address: getAssociatedTokenAddressSync(new PublicKey(Buffer.alloc(32, 0x11)), wallet, false, TOKEN_PROGRAM_ID).toBase58(), tokenProgramId: TOKEN_PROGRAM_ID.toBase58()},
    {address: getAssociatedTokenAddressSync(new PublicKey(Buffer.alloc(32, 0x12)), wallet, false, TOKEN_2022_PROGRAM_ID).toBase58(), tokenProgramId: TOKEN_2022_PROGRAM_ID.toBase58()},
    {address: getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), wallet, false, TOKEN_PROGRAM_ID).toBase58(), tokenProgramId: TOKEN_PROGRAM_ID.toBase58()}
  ];
  const built = buildCloseAtasTx({walletPubkey: wallet, ataEntries: entries, recentBlockhash: MOCK_BLOCKHASH});
  assert.equal(built.withinPacketLimit, true);
  assert.equal(built.closedAddresses.length, 3);
  assert.ok(Math.abs(built.expectedRentRefundSol - 3 * 0.00203928) < 1e-9);
});

test('runEmergencyFlatten scans Meteora positions + residual Token X ATAs and simulates full close + Jupiter liquidation + ATA rent reclaim in DRY_RUN', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const wallet = Keypair.generate().publicKey;
  const pool = new PublicKey(Buffer.alloc(32, 0x71));
  const mintX = new PublicKey(Buffer.alloc(32, 0x72));
  const mintEmpty = new PublicKey(Buffer.alloc(32, 0x73));
  const posKey = new PublicKey(Buffer.alloc(32, 0x74));
  const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), wallet, false, TOKEN_PROGRAM_ID);
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
  const emptyAta = getAssociatedTokenAddressSync(mintEmpty, wallet, false, TOKEN_PROGRAM_ID);

  const lbPairBuf = encodeAccount(coder, 'LbPair', {
    parameters: {base_factor: 10000, filter_period: 30, decay_period: 600, reduction_factor: 5000, variable_fee_control: 0, max_volatility_accumulator: 350000, min_bin_id: -443636, max_bin_id: 443636, protocol_share: 500, base_fee_power_factor: 0, function_type: 0, _padding: [0, 0, 0, 0, 0]},
    v_parameters: {volatility_accumulator: 0, volatility_reference: 0, index_reference: 90, _padding: [0, 0, 0, 0], last_update_timestamp: new BN(1700000000), _padding_1: new Array(8).fill(0)},
    bump_seed: [255], bin_step_seed: [20, 0], pair_type: 0, active_id: 90, bin_step: 20, status: 0,
    require_base_factor_seed: 0, base_factor_seed: [0, 0], activation_type: 0, creator_pool_on_off_control: 0,
    token_x_mint: mintX, token_y_mint: new PublicKey(WSOL_MINT),
    reserve_x: new PublicKey(Buffer.alloc(32, 0x75)), reserve_y: new PublicKey(Buffer.alloc(32, 0x76)),
    protocol_fee: {amount_x: new BN(0), amount_y: new BN(0)}, _padding_1: new Array(32).fill(0),
    reward_infos: Array.from({length: 2}, () => ({mint: PublicKey.default, vault: PublicKey.default, funder: PublicKey.default, reward_duration: new BN(0), reward_duration_end: new BN(0), reward_rate: new BN(0), last_update_time: new BN(0), cumulative_seconds_with_empty_liquidity_reward: new BN(0)})),
    oracle: PublicKey.default, bin_array_bitmap: Array.from({length: 16}, () => new BN(0)), last_updated_at: new BN(1700000000),
    _padding_2: new Array(32).fill(0), pre_activation_swap_address: PublicKey.default, base_key: PublicKey.default,
    activation_point: new BN(0), pre_activation_duration: new BN(0), _padding_3: new Array(8).fill(0), _padding_4: new BN(0),
    creator: PublicKey.default, token_mint_x_program_flag: 0, token_mint_y_program_flag: 0, version: 2, _reserved: new Array(21).fill(0)
  });

  const [start] = getBinArrayLowerUpperBinId(new BN(1)).map(n => n.toNumber());
  const baBuf = encodeAccount(coder, 'BinArray', {
    index: new BN(1), version: 3, _padding_1: new Array(7).fill(0), lb_pair: pool,
    bins: Array.from({length: 70}, (_, j) => {
      const bid = start + j;
      const inPos = bid >= 95 && bid <= 98;
      return {
        amount_x: new BN(inPos ? '200000000' : '0'),
        amount_y: new BN('0'),
        price: new BN(K.qPrice(bid, 20n).toString()),
        liquidity_supply: new BN(inPos ? (1000n << 64n).toString() : '0'),
        fulfilled_order_amount_x: new BN(0), fulfilled_order_amount_y: new BN(0),
        limit_order_fee_ask_side: new BN(0), limit_order_fee_bid_side: new BN(0),
        fee_amount_x_per_token_stored: new BN(0), fee_amount_y_per_token_stored: new BN(0),
        open_order_amount: new BN(0), total_processing_order_amount: new BN(0),
        processed_order_remaining_amount: new BN(0), order_age: 0, limit_order_ask_side: 0, _padding_1: [0, 0, 0]
      };
    })
  });
  const baKey = deriveBinArray(pool, new BN(1), PROGRAM)[0];

  const posBuf = encodeAccount(coder, 'PositionV2', {
    lb_pair: pool, owner: wallet,
    liquidity_shares: Array.from({length: 70}, (_, i) => new BN(i < 4 ? (500n << 64n).toString() : '0')),
    reward_infos: Array.from({length: 70}, () => ({reward_per_token_completes: [new BN(0), new BN(0)], reward_pendings: [new BN(0), new BN(0)]})),
    fee_infos: Array.from({length: 70}, () => ({fee_x_per_token_complete: new BN(0), fee_y_per_token_complete: new BN(0), fee_x_pending: new BN(0), fee_y_pending: new BN(0)})),
    lower_bin_id: 95, upper_bin_id: 98, last_updated_at: new BN(1700000000),
    total_claimed_fee_x_amount: new BN(0), total_claimed_fee_y_amount: new BN(0), total_claimed_rewards: [new BN(0), new BN(0)],
    operator: PublicKey.default, lock_release_point: new BN(0), _padding_0: 0, fee_owner: PublicKey.default,
    version: 1, permissionless_operation_bits: 0, _reserved: new Array(85).fill(0)
  });

  const chainAccounts = new Map([
    [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 2_000_000_000n, Buffer.alloc(0))],
    [wsolAta.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 502_039_280n, encodeTokenAccountBuffer({mint: WSOL_MINT, owner: wallet, amount: 500_000_000n, isNative: true}))],
    [ataX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 100_000_000n}))],
    [emptyAta.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintEmpty, owner: wallet, amount: 0n}))],
    [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6))],
    [mintEmpty.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6))],
    [pool.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBuf)],
    [baKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baBuf)]
  ]);

  const swapTxB64 = makeMockSwapTxBase64(wallet);
  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      return {context: {slot: 333}, value: params[0].map(a => chainAccounts.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
        return {
          context: {slot: 333},
          value: [
            {pubkey: wsolAta.toBase58(), account: chainAccounts.get(wsolAta.toBase58())},
            {pubkey: ataX.toBase58(), account: chainAccounts.get(ataX.toBase58())},
            {pubkey: emptyAta.toBase58(), account: chainAccounts.get(emptyAta.toBase58())}
          ]
        };
      }
      return {context: {slot: 333}, value: []};
    }
    if (method === 'getProgramAccounts') {
      const discBytes = params[1]?.filters?.[0]?.memcmp?.bytes;
      if (discBytes === bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        return {context: {slot: 333}, value: [{pubkey: posKey.toBase58(), account: toRpcAccount(PROGRAM, 57_406_080n, posBuf)}]};
      }
      return {context: {slot: 333}, value: []};
    }
    if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 20000}];
    if (method === 'getLatestBlockhash') return {context: {slot: 333}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 900}};
    if (method === 'simulateTransaction') return {context: {slot: 333}, value: {err: null, unitsConsumed: 180000, logs: []}};
    if (method === 'sendTransaction') throw new Error('MUST_NOT_BROADCAST_IN_DRY_RUN');
    throw new Error(`Unexpected RPC method: ${method}`);
  };

  const fetcher = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/quote')) {
      const amt = BigInt(u.searchParams.get('amount'));
      return new Response(JSON.stringify({
        inputMint: mintX.toBase58(),
        outputMint: WSOL_MINT,
        inAmount: amt.toString(),
        outAmount: (amt * 1000n).toString(),
        priceImpactPct: '0.004'
      }), {status: 200});
    }
    if (u.pathname.endsWith('/swap')) {
      return new Response(JSON.stringify({swapTransaction: swapTxB64}), {status: 200});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const report = await runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    rpcCall,
    fetcher,
    idlPath: IDL_PATH,
    dryRun: true,
    unwrapWsol: true
  });

  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.broadcasted, false);
  assert.equal(report.summary.positionsDiscovered, 1);
  assert.equal(report.summary.positionsProcessed, 1);
  assert.equal(report.positionCloseReceipts[0].status, 'DRY_RUN_SIMULATED');
  assert.equal(report.summary.tokensDiscoveredToLiquidate, 1);
  assert.equal(report.summary.tokensLiquidated, 1);
  // 400_000_000 withdrawn from broken PositionV2 + 100_000_000 existing residual ATA = 500_000_000 raw merged!
  // Because 500_000_000 > 100_000_000 currently on-chain in DRY_RUN, Jupiter quote/swap packet is verified without false InsufficientFunds!
  assert.equal(report.liquidationReceipts[0].totalInRaw, '500000000');
  assert.equal(report.liquidationReceipts[0].status, 'DRY_RUN_QUOTE_VERIFIED');
  assert.equal(report.liquidationReceipts[0].ataCloseResult.status, 'DRY_RUN_ATA_CLOSE_VALIDATED');
  assert.equal(report.allFlattenedOk, true);
  assert.equal(report.summary.emptyAtasReclaimed, 1);
  assert.equal(report.summary.wsolUnwrapped, true);

  // Attempting live execution without liveTradingArmed=true MUST throw
  await assert.rejects(() => runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    rpcCall,
    fetcher,
    idlPath: IDL_PATH,
    dryRun: false,
    liveTradingArmed: false
  }), /LIVE_FLATTEN_REQUIRES_LIVE_TRADING_ARMED_TRUE/);
});

test('P0-1 & P1-1: LIVE Jupiter retry fetches fresh /swap per attempt, guards anti-double-sell via on-chain ATA balance, and verifyAtaBalanceZero works with rpcUrl-only', async () => {
  const walletKp = Keypair.generate();
  const mintX = new PublicKey(Buffer.alloc(32, 0x81));
  const ataX = getAssociatedTokenAddressSync(mintX, walletKp.publicKey, false, TOKEN_PROGRAM_ID);
  const bh1 = bs58.encode(Buffer.alloc(32, 0x91));
  const bh2 = bs58.encode(Buffer.alloc(32, 0x92));
  const makeSwapTx = bh => {
    const msg = new TransactionMessage({
      payerKey: walletKp.publicKey,
      recentBlockhash: bh,
      instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
    }).compileToV0Message();
    return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
  };

  // Case A: Attempt 1 expires WITHOUT landing -> Attempt 2 fetches fresh /quote + /swap and lands, then closes empty ATA via rpcUrl-only!
  let swapFetchCount = 0;
  let quoteFetchCount = 0;
  let sendCount = 0;
  let blockHeight = 2000;
  let onChainAtaAmt = 1_000_000n;
  let ataCloseSimCount = 0;

  const mockFetcherA = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/quote')) {
      quoteFetchCount++;
      return new Response(JSON.stringify({
        inputMint: mintX.toBase58(),
        outputMint: WSOL_MINT,
        inAmount: '1000000',
        outAmount: '500000000',
        priceImpactPct: '0.002'
      }), {status: 200});
    }
    if (u.pathname.endsWith('/swap')) {
      swapFetchCount++;
      return new Response(JSON.stringify({
        swapTransaction: makeSwapTx(swapFetchCount === 1 ? bh1 : bh2),
        lastValidBlockHeight: swapFetchCount === 1 ? 2100 : 2300
      }), {status: 200});
    }
    // JSON-RPC calls over rpcUrl (NO rpcCall passed -> tests P1-1 internal callRpc!)
    const body = JSON.parse(init.body);
    const {id, method, params} = body;
    const reply = result => new Response(JSON.stringify({jsonrpc: '2.0', id, result}), {status: 200});
    if (method === 'getRecentPrioritizationFees') return reply([{prioritizationFee: 15000}]);
    if (method === 'getLatestBlockhash') return reply({context: {slot: 2200}, value: {blockhash: bh2, lastValidBlockHeight: 2400}});
    if (method === 'getAccountInfo') {
      assert.equal(params[0], ataX.toBase58());
      return reply({
        context: {slot: 2200},
        value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: walletKp.publicKey, amount: onChainAtaAmt}))
      });
    }
    if (method === 'simulateTransaction') {
      if (onChainAtaAmt === 0n) ataCloseSimCount++;
      return reply({context: {slot: 2200}, value: {err: null, unitsConsumed: 80000, logs: []}});
    }
    if (method === 'sendTransaction') {
      sendCount++;
      if (sendCount === 2) onChainAtaAmt = 0n; // Swap landed on attempt 2 -> ATA balance now 0n!
      return reply(`sig-${sendCount}`);
    }
    if (method === 'getSignatureStatuses') {
      const sig = params[0][0];
      if (sig === 'sig-2' || sig === 'sig-3') {
        return reply({context: {slot: 2205}, value: [{slot: 2205, err: null, confirmationStatus: 'confirmed'}]});
      }
      return reply({context: {slot: blockHeight}, value: [null]});
    }
    if (method === 'getBlockHeight') {
      blockHeight += 120; // > 2100 -> expires attempt 1
      return reply(blockHeight);
    }
    throw new Error(`Unexpected RPC over HTTP: ${method}`);
  };

  // Deliberately omit rpcCall (production config: only rpcUrl + fetcher)
  const liqLive = createJupiterLiquidator({
    rpcUrl: 'http://127.0.0.1:8899',
    fetcher: mockFetcherA,
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true
  });
  // Fast sleep via custom executor isn't needed since getBlockHeight immediately exceeds 2100 on poll 1? Wait: poll 1 checks status, then checks blockHeight -> returns expired immediately without sleeping!
  const resA = await liqLive.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataX.toBase58(),
    tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
    closeEmptyAta: true
  });
  assert.equal(resA.status, 'CONFIRMED');
  assert.equal(swapFetchCount, 2, 'must fetch FRESH /swap on retry attempt 2');
  assert.equal(quoteFetchCount, 2, 'must fetch FRESH /quote on retry attempt 2');
  assert.equal(resA.ataCloseResult.status, 'CONFIRMED', 'P1-1: verifyAtaBalanceZero must work with rpcUrl-only and close empty ATA!');
  assert.equal(ataCloseSimCount, 1);

  // Case B (Anti-double-sell): Attempt 1 expired on polling BUT actually landed on-chain (balance dropped from 2M -> 1M) -> Attempt 2 MUST NOT double-sell!
  let sendCountB = 0;
  let swapFetchCountB = 0;
  let onChainBalB = 2_000_000n;
  let bhB = 3000;
  const liqNoDouble = createJupiterLiquidator({
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getAccountInfo') {
        return {
          context: {slot: 3150},
          value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: walletKp.publicKey, amount: onChainBalB}))
        };
      }
      if (method === 'simulateTransaction') return {context: {slot: 3150}, value: {err: null, unitsConsumed: 90000, logs: []}};
      if (method === 'sendTransaction') {
        sendCountB++;
        onChainBalB = 1_000_000n; // Chunk 1 (1_000_000n) actually landed on-chain!
        return `sig-b-${sendCountB}`;
      }
      if (method === 'getSignatureStatuses') return {context: {slot: 3150}, value: [null]};
      if (method === 'getBlockHeight') {
        bhB += 200; // > 3100
        return bhB;
      }
      throw new Error(`Unexpected RPC B: ${method}`);
    },
    fetcher: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/quote')) {
        return new Response(JSON.stringify({inputMint: mintX.toBase58(), outputMint: WSOL_MINT, inAmount: '1000000', outAmount: '400000000', priceImpactPct: '0.002'}), {status: 200});
      }
      if (u.pathname.endsWith('/swap')) {
        swapFetchCountB++;
        return new Response(JSON.stringify({swapTransaction: makeSwapTx(bh1), lastValidBlockHeight: 3100}), {status: 200});
      }
      throw new Error(`Unexpected fetch B: ${url}`);
    },
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true
  });

  const resB = await liqNoDouble.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: false
  });
  assert.equal(resB.status, 'CONFIRMED');
  assert.equal(resB.chunks[0].status, 'CONFIRMED_IDEMPOTENT_EXISTS');
  assert.equal(sendCountB, 1, 'MUST NOT double-sell an already-landed chunk when on-chain ATA balance dropped by >= chunkAmount');
  assert.equal(swapFetchCountB, 1);
});

test('P1-2: DRY_RUN with non-zero residual ATA simulates swap and validates CloseAccount without failing NonZeroBalance', async () => {
  const wallet = Keypair.generate().publicKey;
  const mintX = new PublicKey(Buffer.alloc(32, 0x88));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
  const swapTxB64 = makeMockSwapTxBase64(wallet);
  let simCount = 0;

  const liq = createJupiterLiquidator({
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 20000}];
      if (method === 'getAccountInfo') {
        return {
          context: {slot: 400},
          value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 1_000_000n}))
        };
      }
      if (method === 'simulateTransaction') {
        simCount++;
        return {context: {slot: 400}, value: {err: null, unitsConsumed: 100000, logs: []}};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    fetcher: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/quote')) {
        return new Response(JSON.stringify({inputMint: mintX.toBase58(), outputMint: WSOL_MINT, inAmount: '1000000', outAmount: '500000000', priceImpactPct: '0.002'}), {status: 200});
      }
      if (u.pathname.endsWith('/swap')) {
        return new Response(JSON.stringify({swapTransaction: swapTxB64}), {status: 200});
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    walletPubkey: wallet,
    dryRun: true
  });

  // Swap amount === on-chain balance (1_000_000n): swap simulates, CloseAccount validates packet without calling simulateTransaction!
  const res = await liq.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: true
  });
  assert.equal(res.status, 'DRY_RUN_SIMULATED');
  assert.equal(simCount, 1, 'should simulate swap only (not CloseAccount on non-zero ATA in DRY_RUN)');
  assert.equal(res.ataCloseResult.status, 'DRY_RUN_ATA_CLOSE_VALIDATED');
  assert.equal(res.ataCloseResult.withinPacketLimit, true);
});

test('P0-2 & P1-1: runEmergencyFlatten LIVE passes minContextSlot after close and Step 4 closes newly emptied Token X ATAs', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const walletKp = Keypair.generate();
  const wallet = walletKp.publicKey;
  const pool = new PublicKey(Buffer.alloc(32, 0xa1));
  const mintX = new PublicKey(Buffer.alloc(32, 0xa2));
  const posKey = new PublicKey(Buffer.alloc(32, 0xa3));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);

  const lbPairBuf = encodeAccount(coder, 'LbPair', {
    parameters: {base_factor: 10000, filter_period: 30, decay_period: 600, reduction_factor: 5000, variable_fee_control: 0, max_volatility_accumulator: 350000, min_bin_id: -443636, max_bin_id: 443636, protocol_share: 500, base_fee_power_factor: 0, function_type: 0, _padding: [0, 0, 0, 0, 0]},
    v_parameters: {volatility_accumulator: 0, volatility_reference: 0, index_reference: 90, _padding: [0, 0, 0, 0], last_update_timestamp: new BN(1700000000), _padding_1: new Array(8).fill(0)},
    bump_seed: [255], bin_step_seed: [20, 0], pair_type: 0, active_id: 90, bin_step: 20, status: 0,
    require_base_factor_seed: 0, base_factor_seed: [0, 0], activation_type: 0, creator_pool_on_off_control: 0,
    token_x_mint: mintX, token_y_mint: new PublicKey(WSOL_MINT),
    reserve_x: new PublicKey(Buffer.alloc(32, 0xa5)), reserve_y: new PublicKey(Buffer.alloc(32, 0xa6)),
    protocol_fee: {amount_x: new BN(0), amount_y: new BN(0)}, _padding_1: new Array(32).fill(0),
    reward_infos: Array.from({length: 2}, () => ({mint: PublicKey.default, vault: PublicKey.default, funder: PublicKey.default, reward_duration: new BN(0), reward_duration_end: new BN(0), reward_rate: new BN(0), last_update_time: new BN(0), cumulative_seconds_with_empty_liquidity_reward: new BN(0)})),
    oracle: PublicKey.default, bin_array_bitmap: Array.from({length: 16}, () => new BN(0)), last_updated_at: new BN(1700000000),
    _padding_2: new Array(32).fill(0), pre_activation_swap_address: PublicKey.default, base_key: PublicKey.default,
    activation_point: new BN(0), pre_activation_duration: new BN(0), _padding_3: new Array(8).fill(0), _padding_4: new BN(0),
    creator: PublicKey.default, token_mint_x_program_flag: 0, token_mint_y_program_flag: 0, version: 2, _reserved: new Array(21).fill(0)
  });
  const [start] = getBinArrayLowerUpperBinId(new BN(1)).map(n => n.toNumber());
  const baBuf = encodeAccount(coder, 'BinArray', {
    index: new BN(1), version: 3, _padding_1: new Array(7).fill(0), lb_pair: pool,
    bins: Array.from({length: 70}, (_, j) => {
      const bid = start + j;
      const inPos = bid >= 95 && bid <= 98;
      return {
        amount_x: new BN(inPos ? '200000000' : '0'), amount_y: new BN('0'),
        price: new BN(K.qPrice(bid, 20n).toString()), liquidity_supply: new BN(inPos ? (1000n << 64n).toString() : '0'),
        fulfilled_order_amount_x: new BN(0), fulfilled_order_amount_y: new BN(0),
        limit_order_fee_ask_side: new BN(0), limit_order_fee_bid_side: new BN(0),
        fee_amount_x_per_token_stored: new BN(0), fee_amount_y_per_token_stored: new BN(0),
        open_order_amount: new BN(0), total_processing_order_amount: new BN(0),
        processed_order_remaining_amount: new BN(0), order_age: 0, limit_order_ask_side: 0, _padding_1: [0, 0, 0]
      };
    })
  });
  const baKey = deriveBinArray(pool, new BN(1), PROGRAM)[0];
  const posBuf = encodeAccount(coder, 'PositionV2', {
    lb_pair: pool, owner: wallet,
    liquidity_shares: Array.from({length: 70}, (_, i) => new BN(i < 4 ? (500n << 64n).toString() : '0')),
    reward_infos: Array.from({length: 70}, () => ({reward_per_token_completes: [new BN(0), new BN(0)], reward_pendings: [new BN(0), new BN(0)]})),
    fee_infos: Array.from({length: 70}, () => ({fee_x_per_token_complete: new BN(0), fee_y_per_token_complete: new BN(0), fee_x_pending: new BN(0), fee_y_pending: new BN(0)})),
    lower_bin_id: 95, upper_bin_id: 98, last_updated_at: new BN(1700000000),
    total_claimed_fee_x_amount: new BN(0), total_claimed_fee_y_amount: new BN(0), total_claimed_rewards: [new BN(0), new BN(0)],
    operator: PublicKey.default, lock_release_point: new BN(0), _padding_0: 0, fee_owner: PublicKey.default,
    version: 1, permissionless_operation_bits: 0, _reserved: new Array(85).fill(0)
  });

  let posClosed = false;
  let swapLanded = false;
  let ataClosed = false;
  let postCloseMinSlots = [];
  let sendSeq = 0;
  let getAccountInfoCountAfterSwap = 0;

  const swapTxB64 = makeMockSwapTxBase64(wallet);
  const rpcCall = async (method, params) => {
    const lastParam = params[params.length - 1];
    if (posClosed && lastParam?.minContextSlot) postCloseMinSlots.push(lastParam.minContextSlot);
    const slot = ataClosed ? 520 : (swapLanded ? 515 : (posClosed ? 510 : 500));

    if (method === 'getMultipleAccounts') {
      const map = new Map([
        [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 2_000_000_000n, Buffer.alloc(0))],
        [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6))],
        [pool.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBuf)],
        [baKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baBuf)]
      ]);
      return {context: {slot}, value: params[0].map(a => map.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58() && posClosed && !ataClosed) {
        const amt = swapLanded ? 0n : 400_000_000n;
        return {context: {slot}, value: [{pubkey: ataX.toBase58(), account: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: amt}))}]};
      }
      return {context: {slot}, value: []};
    }
    if (method === 'getProgramAccounts') {
      const discBytes = params[1]?.filters?.[0]?.memcmp?.bytes;
      if (!posClosed && discBytes === bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        return {context: {slot}, value: [{pubkey: posKey.toBase58(), account: toRpcAccount(PROGRAM, 57_406_080n, posBuf)}]};
      }
      return {context: {slot}, value: []};
    }
    if (method === 'getAccountInfo') {
      // Simulate momentary RPC lag right after swap so Step 3 inline verifyAtaBalanceZero sees non-zero once,
      // proving Step 4 post-liquidation re-reconcile ALSO catches and closes newly emptied Token X ATAs!
      if (swapLanded) {
        getAccountInfoCountAfterSwap++;
        const amt = getAccountInfoCountAfterSwap === 1 ? 400_000_000n : 0n;
        return {context: {slot}, value: ataClosed ? null : toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: amt}))};
      }
      return {context: {slot}, value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 400_000_000n}))};
    }
    if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 15000}];
    if (method === 'getLatestBlockhash') return {context: {slot}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 900}};
    if (method === 'simulateTransaction') return {context: {slot}, value: {err: null, unitsConsumed: 150000, logs: []}};
    if (method === 'sendTransaction') {
      sendSeq++;
      if (sendSeq === 1) posClosed = true;
      else if (sendSeq === 2) swapLanded = true;
      else if (sendSeq === 3) ataClosed = true;
      return `live-sig-${sendSeq}`;
    }
    if (method === 'getSignatureStatuses') {
      const sig = params[0][0];
      const confSlot = sig === 'live-sig-1' ? 510 : (sig === 'live-sig-2' ? 515 : 520);
      return {context: {slot: confSlot}, value: [{slot: confSlot, err: null, confirmationStatus: 'confirmed'}]};
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const fetcher = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/quote')) {
      const amt = BigInt(u.searchParams.get('amount'));
      return new Response(JSON.stringify({inputMint: mintX.toBase58(), outputMint: WSOL_MINT, inAmount: amt.toString(), outAmount: (amt * 500n).toString(), priceImpactPct: '0.002'}), {status: 200});
    }
    if (u.pathname.endsWith('/swap')) {
      return new Response(JSON.stringify({swapTransaction: swapTxB64, lastValidBlockHeight: 900}), {status: 200});
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const report = await runEmergencyFlatten({
    walletKeypair: walletKp,
    rpcCall,
    fetcher,
    idlPath: IDL_PATH,
    dryRun: false,
    liveTradingArmed: true
  });

  assert.equal(report.mode, 'LIVE_EXECUTE');
  assert.equal(report.allFlattenedOk, true);
  assert.ok(postCloseMinSlots.includes(510), 'P0-2: post-close reconcile must pass minContextSlot=510');
  assert.equal(report.emptyAtaCloseResult.status, 'CONFIRMED', 'P1-1: Step 4 must close newly emptied Token X ATAs after Step 3');
  assert.equal(report.emptyAtaCloseResult.closedCount, 1);
  assert.equal(ataClosed, true);
});

test('P1-3: multi-chunk LIVE swap passes minContextSlot=maxConfirmedSlot to inter-chunk getAtaBalanceRaw and post-swap verifyAtaBalanceZero, preventing stale-slot double-skip and ATA rent leak', async () => {
  const walletKp = Keypair.generate();
  const wallet = walletKp.publicKey;
  const mintX = new PublicKey(Buffer.alloc(32, 0xb1));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
  const swapTxB64 = makeMockSwapTxBase64(wallet);

  let sendCount = 0;
  let onChainBal = 3_000_000n;
  let chunk2PreCalls = 0;
  let postSwapZeroCalls = 0;
  let ataClosed = false;
  const seenGetAccMinSlots = [];
  const sleepDelays = [];

  const liq = createJupiterLiquidator({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async ms => { sleepDelays.push(ms); },
    fetcher: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/quote')) {
        const amt = BigInt(u.searchParams.get('amount'));
        // Force 2-chunk split: 3M -> 1.8% (>1%), 1.5M -> 0.7% (<=1%)
        const impact = amt > 2_000_000n ? '0.018' : '0.007';
        return new Response(JSON.stringify({
          inputMint: mintX.toBase58(),
          outputMint: WSOL_MINT,
          inAmount: amt.toString(),
          outAmount: (amt * 500n).toString(),
          priceImpactPct: impact
        }), {status: 200});
      }
      if (u.pathname.endsWith('/swap')) {
        return new Response(JSON.stringify({swapTransaction: swapTxB64, lastValidBlockHeight: 900}), {status: 200});
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 15000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 620}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 900}};
      if (method === 'simulateTransaction') return {context: {slot: 620}, value: {err: null, unitsConsumed: 100000, logs: []}};
      if (method === 'getAccountInfo') {
        const cfg = params[1] ?? {};
        seenGetAccMinSlots.push(cfg.minContextSlot ?? 0);
        // After Chunk 1 confirms at slot 610: first call simulates RPC -32016 behind minContextSlot=610!
        if (sendCount === 1) {
          chunk2PreCalls++;
          if (chunk2PreCalls === 1) {
            const err = new Error('RPC_ERROR_-32016: Minimum context slot has not been reached');
            err.rpcCode = -32016;
            throw err;
          }
          return {
            context: {slot: 610},
            value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: onChainBal}))
          };
        }
        // After Chunk 2 confirms at slot 615: first verifyAtaBalanceZero call returns lagged slot 614 (non-zero!) -> retry reads slot 615 (0n)!
        if (sendCount === 2) {
          postSwapZeroCalls++;
          if (postSwapZeroCalls === 1) {
            return {
              context: {slot: 614},
              value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 1_500_000n}))
            };
          }
          return {
            context: {slot: 615},
            value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 0n}))
          };
        }
        return {
          context: {slot: 605},
          value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: onChainBal}))
        };
      }
      if (method === 'sendTransaction') {
        sendCount++;
        if (sendCount === 1) onChainBal = 1_500_000n;
        else if (sendCount === 2) onChainBal = 0n;
        else if (sendCount === 3) ataClosed = true;
        return `chunk-sig-${sendCount}`;
      }
      if (method === 'getSignatureStatuses') {
        const sig = params[0][0];
        const confSlot = sig === 'chunk-sig-1' ? 610 : (sig === 'chunk-sig-2' ? 615 : 620);
        return {context: {slot: confSlot}, value: [{slot: confSlot, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  const res = await liq.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 3_000_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: true
  });

  assert.equal(res.status, 'CONFIRMED');
  assert.equal(res.chunkCount, 2);
  assert.equal(res.chunks[0].status, 'CONFIRMED');
  assert.equal(res.chunks[1].status, 'CONFIRMED');
  assert.ok(seenGetAccMinSlots.includes(610), 'P1-3: chunk 2 pre-balance check must pass minContextSlot=610');
  assert.ok(seenGetAccMinSlots.includes(615), 'P1-3: post-swap verifyAtaBalanceZero must pass minContextSlot=615');
  assert.equal(chunk2PreCalls, 2, 'must retry through -32016 on chunk 2');
  assert.equal(postSwapZeroCalls, 2, 'must retry through lagged slot 614 on verifyAtaBalanceZero');
  assert.equal(res.ataCloseResult.status, 'CONFIRMED', 'ATA must be closed after slot 615 confirms 0 balance');
  assert.equal(ataClosed, true);
  assert.equal(sleepDelays.length, 2);
});

test('P0-1 & P2-4: default stop-loss cap allows 5.5% oracle-lagged quote, runEmergencyFlatten allows 25% impact, and /swap scales prioritizationFeeLamports', async () => {
  const wallet = Keypair.generate().publicKey;
  const mintX = new PublicKey(Buffer.alloc(32, 0xc1));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
  const swapTxB64 = makeMockSwapTxBase64(wallet);
  const seenPriorityLamports = [];
  let mockPriorityMicro = 100_000; // 100k microLamports/CU * 350k CU / 1e6 = 35,000 lamports

  const rpcCall = async (method) => {
    if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: mockPriorityMicro}];
    if (method === 'getLatestBlockhash') return {context: {slot: 700}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 999}};
    if (method === 'simulateTransaction') return {context: {slot: 700}, value: {err: null, unitsConsumed: 120000, logs: []}};
    if (method === 'getAccountInfo') return {context: {slot: 700}, value: null};
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const makeFetcherWithImpact = (impactStr) => async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/quote')) {
      const amt = BigInt(u.searchParams.get('amount'));
      return new Response(JSON.stringify({
        inputMint: mintX.toBase58(),
        outputMint: WSOL_MINT,
        inAmount: amt.toString(),
        outAmount: (amt * 500n).toString(),
        priceImpactPct: impactStr
      }), {status: 200});
    }
    if (u.pathname.endsWith('/swap')) {
      const body = JSON.parse(init.body);
      seenPriorityLamports.push(body.prioritizationFeeLamports);
      return new Response(JSON.stringify({swapTransaction: swapTxB64}), {status: 200});
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // 1. 5.5% oracle-lagged quote MUST succeed under default 15.0% stop-loss cap
  const liqDefault = createJupiterLiquidator({
    rpcCall,
    fetcher: makeFetcherWithImpact('0.055'),
    walletPubkey: wallet,
    dryRun: true
  });
  assert.equal(liqDefault.config.maxAllowedPriceImpactPct, 15.0);
  const res55 = await liqDefault.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: false
  });
  assert.equal(res55.status, 'DRY_RUN_QUOTE_VERIFIED');
  assert.equal(seenPriorityLamports[0], 35_000, 'P2-4: 100k microLamports/CU * 350k CU / 1e6 = 35,000 lamports');

  // Verify clamping at [5_000, 250_000] lamports
  mockPriorityMicro = 5_000; // 5k * 0.35 = 1750 -> clamped to 5_000
  await liqDefault.liquidateTokenToSol({inputMint: mintX.toBase58(), amountRaw: 1_000_000n, ataAddress: ataX.toBase58(), closeEmptyAta: false});
  assert.equal(seenPriorityLamports[seenPriorityLamports.length - 1], 5_000);

  // 2. 25% impact aborts under default 15% cap, but SUCCEEDS under runEmergencyFlatten (default 35% cap)
  const liqHighImpact = createJupiterLiquidator({
    rpcCall,
    fetcher: makeFetcherWithImpact('0.25'),
    walletPubkey: wallet,
    dryRun: true
  });
  const abort25 = await liqHighImpact.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: false
  });
  assert.equal(abort25.status, 'ABORTED');
  assert.equal(abort25.rejectCode, 'PRICE_IMPACT_EXCEEDS_CAP');

  // runEmergencyFlatten with a 25% price-impact residual token MUST succeed under default 35% cap
  const flattenRpc = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const map = new Map([
        [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 1_000_000_000n, Buffer.alloc(0))],
        [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6))]
      ]);
      return {context: {slot: 710}, value: params[0].map(a => map.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
        return {
          context: {slot: 710},
          value: [{pubkey: ataX.toBase58(), account: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 1_000_000n}))}]
        };
      }
      return {context: {slot: 710}, value: []};
    }
    if (method === 'getProgramAccounts') return {context: {slot: 710}, value: []};
    return rpcCall(method, params);
  };
  const report25 = await runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    rpcCall: flattenRpc,
    fetcher: makeFetcherWithImpact('0.25'),
    idlPath: IDL_PATH,
    dryRun: true
  });
  assert.equal(report25.allFlattenedOk, true, 'P0-1: 25% impact token MUST liquidate under runEmergencyFlatten default 35% cap');
  assert.equal(report25.summary.tokensLiquidated, 1);
});

test('P1-1, P1-2 & P2-2: liquidateTokenToSol minContextSlot on chunk 0 + sim, spam airdrop SKIPPED_UNROUTABLE_SPAM_OR_DUST vs real withdrawn fail, and Token-2022 harvest + non-breaking batch loop', async () => {
  const walletKp = Keypair.generate();
  const wallet = walletKp.publicKey;
  const realMint = new PublicKey(Buffer.alloc(32, 0xd1));
  const spamMint = new PublicKey(Buffer.alloc(32, 0xd2));
  const t22Mint = new PublicKey(Buffer.alloc(32, 0xd3));
  const ataReal = getAssociatedTokenAddressSync(realMint, wallet, false, TOKEN_PROGRAM_ID);
  const ataSpam = getAssociatedTokenAddressSync(spamMint, wallet, false, TOKEN_PROGRAM_ID);
  const ataT22 = getAssociatedTokenAddressSync(t22Mint, wallet, false, TOKEN_2022_PROGRAM_ID);
  const swapTxB64 = makeMockSwapTxBase64(wallet);

  // 1. P1-1: liquidateTokenToSol passes minContextSlot to chunk 0 getAtaBalanceRaw AND simulateTransaction
  const seenGetAccSlots = [];
  const seenSimSlots = [];
  const liqSlot = createJupiterLiquidator({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    fetcher: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/quote')) {
        return new Response(JSON.stringify({inputMint: realMint.toBase58(), outputMint: WSOL_MINT, inAmount: '1000000', outAmount: '500000000', priceImpactPct: '0.002'}), {status: 200});
      }
      if (u.pathname.endsWith('/swap')) {
        return new Response(JSON.stringify({swapTransaction: swapTxB64, lastValidBlockHeight: 950}), {status: 200});
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getAccountInfo') {
        seenGetAccSlots.push(params[1]?.minContextSlot ?? 0);
        return {context: {slot: 812}, value: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: realMint, owner: wallet, amount: 1_000_000n}))};
      }
      if (method === 'simulateTransaction') {
        seenSimSlots.push(params[1]?.minContextSlot ?? 0);
        return {context: {slot: 812}, value: {err: null, unitsConsumed: 100000, logs: []}};
      }
      if (method === 'sendTransaction') return 'sig-slot-1';
      if (method === 'getSignatureStatuses') return {context: {slot: 815}, value: [{slot: 815, err: null, confirmationStatus: 'confirmed'}]};
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const resSlot = await liqSlot.liquidateTokenToSol({
    inputMint: realMint.toBase58(),
    amountRaw: 1_000_000n,
    ataAddress: ataReal.toBase58(),
    closeEmptyAta: false,
    minContextSlot: 810
  });
  assert.equal(resSlot.status, 'CONFIRMED');
  assert.equal(seenGetAccSlots[0], 810, 'P1-1: chunk 0 getAtaBalanceRaw must pass caller minContextSlot=810');
  assert.equal(seenSimSlots[0], 812, 'P1-1: simulateTransaction must pass updated maxConfirmedSlot=812');

  // 2. P1-2: runEmergencyFlatten skips unknown unroutable spam airdrop (allFlattenedOk=true) but FAILS on known-pool unroutable token (allFlattenedOk=false)
  const makeFlattenRpc = (mints) => async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const map = new Map([[wallet.toBase58(), toRpcAccount(SystemProgram.programId, 1_000_000_000n, Buffer.alloc(0))]]);
      for (const m of mints) map.set(m.mint.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6)));
      return {context: {slot: 820}, value: params[0].map(a => map.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
        return {
          context: {slot: 820},
          value: mints.map(m => ({
            pubkey: m.ata.toBase58(),
            account: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: m.mint, owner: wallet, amount: 1_000_000n}))
          }))
        };
      }
      return {context: {slot: 820}, value: []};
    }
    if (method === 'getProgramAccounts') return {context: {slot: 820}, value: []};
    throw new Error(`Unexpected RPC: ${method}`);
  };
  const noRouteFetcher = async () => new Response('no route', {status: 400});

  const spamReport = await runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    rpcCall: makeFlattenRpc([{mint: spamMint, ata: ataSpam}]),
    fetcher: noRouteFetcher,
    idlPath: IDL_PATH,
    dryRun: true
  });
  assert.equal(spamReport.allFlattenedOk, true, 'P1-2: unknown unroutable spam airdrop must NOT fail allFlattenedOk');
  assert.equal(spamReport.liquidationReceipts[0].status, 'SKIPPED_UNROUTABLE_SPAM_OR_DUST');
  assert.deepEqual(spamReport.summary.skippedUnroutableTokens, [spamMint.toBase58()]);

  const knownReport = await runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    rpcCall: makeFlattenRpc([{mint: realMint, ata: ataReal}]),
    fetcher: noRouteFetcher,
    idlPath: IDL_PATH,
    knownPoolByMint: {[realMint.toBase58()]: new PublicKey(Buffer.alloc(32, 0xd9)).toBase58()},
    dryRun: true
  });
  assert.equal(knownReport.allFlattenedOk, false, 'P1-2: real known-pool token failing route MUST fail allFlattenedOk');
  assert.equal(knownReport.liquidationReceipts[0].status, 'ABORTED');

  // 3. P2-2: buildCloseAtasTx prepends harvest_withheld_tokens_to_mint for Token-2022 withheldAmountRaw > 0n,
  //    and closeEmptyAtas continues past a failed batch instead of breaking.
  const builtHarvest = buildCloseAtasTx({
    walletPubkey: wallet,
    ataEntries: [{
      address: ataT22.toBase58(),
      mint: t22Mint.toBase58(),
      tokenProgramId: TOKEN_2022_PROGRAM_ID.toBase58(),
      withheldAmountRaw: 500n
    }],
    recentBlockhash: MOCK_BLOCKHASH
  });
  assert.deepEqual(builtHarvest.instructionNames, [
    'set_compute_unit_limit',
    'set_compute_unit_price',
    'harvest_withheld_tokens_to_mint',
    'close_account'
  ]);
  assert.equal(builtHarvest.withinPacketLimit, true);

  let batchSimIdx = 0;
  const liqBatch = createJupiterLiquidator({
    walletPubkey: wallet,
    dryRun: true,
    config: {ataCloseBatchSize: 1},
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 830}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 999}};
      if (method === 'simulateTransaction') {
        batchSimIdx++;
        if (batchSimIdx === 1) return {context: {slot: 830}, value: {err: {InstructionError: [2, {Custom: 1}]}, unitsConsumed: 10000, logs: []}};
        return {context: {slot: 830}, value: {err: null, unitsConsumed: 10000, logs: []}};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const batchRes = await liqBatch.closeEmptyAtas({
    ataEntries: [
      {address: ataReal.toBase58(), mint: realMint.toBase58(), tokenProgramId: TOKEN_PROGRAM_ID.toBase58()},
      {address: ataSpam.toBase58(), mint: spamMint.toBase58(), tokenProgramId: TOKEN_PROGRAM_ID.toBase58()}
    ]
  });
  assert.equal(batchRes.batches.length, 2, 'P2-2: closeEmptyAtas must continue past failed batch 1 to process batch 2');
  assert.equal(batchRes.batches[0].status, 'SIMULATION_FAILED');
  assert.equal(batchRes.batches[1].status, 'DRY_RUN_SIMULATED');
  assert.equal(batchRes.closedCount, 1);
});

test('P1-3 & P2-2: post-SIMD-0194 exact ATA rent (754_475 lamports) in getAtaBalanceRaw / closeEmptyAtas / buildCloseAtasTx and secret redaction in runEmergencyFlatten receipts', async () => {
  const walletKp = Keypair.generate();
  const wallet = walletKp.publicKey;
  const mintX = new PublicKey(Buffer.alloc(32, 0xc9));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
  const SIMD_ATA_LAMPORTS = 754_475n;

  // 1. buildCloseAtasTx uses actual rentLamports when present and falls back to ATA_RENT_SOL when absent
  const builtSimd = buildCloseAtasTx({
    walletPubkey: wallet,
    ataEntries: [{
      address: ataX.toBase58(),
      mint: mintX.toBase58(),
      tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      rentLamports: SIMD_ATA_LAMPORTS
    }],
    recentBlockhash: MOCK_BLOCKHASH
  });
  assert.ok(Math.abs(builtSimd.reclaimedRentSol - 0.00075448) < 1e-8, `expected SIMD-0194 rent 0.00075448, got ${builtSimd.reclaimedRentSol}`);
  assert.equal(builtSimd.expectedRentRefundSol, builtSimd.reclaimedRentSol);

  // 2. getAtaBalanceRaw records exact accountLamports (BigInt) and LIVE liquidateTokenToSol passes it to closeEmptyAtas
  let ataAmt = 500_000n;
  const swapTxB64 = makeMockSwapTxBase64(wallet);
  const liqSimd = createJupiterLiquidator({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    fetcher: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/quote')) {
        return new Response(JSON.stringify({inputMint: mintX.toBase58(), outputMint: WSOL_MINT, inAmount: '500000', outAmount: '250000000', priceImpactPct: '0.002'}), {status: 200});
      }
      if (u.pathname.endsWith('/swap')) {
        return new Response(JSON.stringify({swapTransaction: swapTxB64, lastValidBlockHeight: 900}), {status: 200});
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 950}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 1200}};
      if (method === 'simulateTransaction') return {context: {slot: 950}, value: {err: null, unitsConsumed: 80000, logs: []}};
      if (method === 'getAccountInfo') {
        return {
          context: {slot: 955},
          value: toRpcAccount(TOKEN_PROGRAM_ID, SIMD_ATA_LAMPORTS, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: ataAmt}))
        };
      }
      if (method === 'sendTransaction') {
        ataAmt = 0n;
        return 'sig-simd-liq';
      }
      if (method === 'getSignatureStatuses') {
        return {context: {slot: 955}, value: [{slot: 955, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  const balInfo = await liqSimd.getAtaBalanceRaw(ataX.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  assert.equal(balInfo.known, true);
  assert.equal(balInfo.accountLamports, SIMD_ATA_LAMPORTS, 'getAtaBalanceRaw must return exact BigInt accountLamports');

  const liqRes = await liqSimd.liquidateTokenToSol({
    inputMint: mintX.toBase58(),
    amountRaw: 500_000n,
    ataAddress: ataX.toBase58(),
    closeEmptyAta: true
  });
  assert.equal(liqRes.status, 'CONFIRMED');
  assert.equal(liqRes.ataCloseResult.status, 'CONFIRMED');
  assert.ok(Math.abs(liqRes.ataCloseResult.reclaimedRentSol - 0.00075448) < 1e-8, `expected SIMD-0194 reclaimedRentSol 0.00075448, got ${liqRes.ataCloseResult.reclaimedRentSol}`);

  // 3. P2-2: runEmergencyFlatten redacts jupiterApiKey from receipt error strings
  const secretKey = 'SUPER_SECRET_JUPITER_KEY_98765';
  const flatReport = await runEmergencyFlatten({
    walletPubkey: wallet.toBase58(),
    jupiterApiKey: secretKey,
    idlPath: IDL_PATH,
    dryRun: true,
    knownPoolByMint: new Map([[mintX.toBase58(), makeMockSwapTxBase64(wallet).slice(0, 32)]]),
    rpcCall: async (method, params) => {
      if (method === 'getMultipleAccounts') {
        return {
          context: {slot: 960},
          value: params[0].map(a => {
            if (a === wallet.toBase58()) return toRpcAccount(SystemProgram.programId, 1_000_000_000n, Buffer.alloc(0));
            if (a === mintX.toBase58()) return toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer(6));
            return null;
          })
        };
      }
      if (method === 'getTokenAccountsByOwner') {
        if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
          return {
            context: {slot: 960},
            value: [{pubkey: ataX.toBase58(), account: toRpcAccount(TOKEN_PROGRAM_ID, SIMD_ATA_LAMPORTS, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 1_000_000n}))}]
          };
        }
        return {context: {slot: 960}, value: []};
      }
      if (method === 'getProgramAccounts') return {context: {slot: 960}, value: []};
      throw new Error(`Unexpected RPC: ${method}`);
    },
    fetcher: async () => {
      throw new Error(`request failed with x-api-key=${secretKey}`);
    }
  });
  const serializedReport = JSON.stringify(flatReport);
  assert.equal(serializedReport.includes(secretKey), false, 'P2-2: runEmergencyFlatten report must redact jupiterApiKey from all error/reason strings');
});

test('urgent slippageLadderBps [150, 300, 500] escalates on slippage/sim failure with on-chain ATA check and urgent priority fee', async () => {
  const walletKp = Keypair.generate();
  const mintX = Keypair.generate().publicKey.toBase58();
  const ataX = getAssociatedTokenAddressSync(new PublicKey(mintX), walletKp.publicKey, false, TOKEN_PROGRAM_ID).toBase58();
  const rawSwapTx = makeMockSwapTxBase64(walletKp.publicKey);
  const quotedSlippages = [];
  const swapPriorities = [];
  let ataBalance = 5_000_000n;
  let sendCount = 0;

  const liquidator = createJupiterLiquidator({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 200_000}];
      if (method === 'getAccountInfo') {
        return {
          context: {slot: 9000},
          value: {
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM_ID.toBase58(),
            data: [encodeTokenAccountBuffer({mint: mintX, owner: walletKp.publicKey.toBase58(), amount: ataBalance}).toString('base64'), 'base64']
          }
        };
      }
      if (method === 'getLatestBlockhash') return {context: {slot: 9000}, value: {blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 9500}};
      if (method === 'simulateTransaction') {
        // Tier 2 (300bps) fails simulation; Tier 1 (150bps) and Tier 3 (500bps) pass simulation
        const lastSlip = quotedSlippages[quotedSlippages.length - 1];
        if (lastSlip === 300) {
          return {context: {slot: 9001}, value: {err: {InstructionError: [0, {Custom: 6001}]}, unitsConsumed: 50000, logs: []}};
        }
        return {context: {slot: 9001}, value: {err: null, unitsConsumed: 120000, logs: []}};
      }
      if (method === 'sendTransaction') {
        sendCount++;
        return `ladder-sig-${sendCount}`;
      }
      if (method === 'getSignatureStatuses') {
        const lastSlip = quotedSlippages[quotedSlippages.length - 1];
        if (lastSlip === 150) {
          // Tier 1 (150bps) fails on-chain with Jupiter SlippageToleranceExceeded (6001)
          return {context: {slot: 9002}, value: [{slot: 9002, err: {InstructionError: [1, {Custom: 6001}]}, confirmationStatus: 'confirmed'}]};
        }
        // Tier 3 (500bps) confirms and zeroes ATA
        ataBalance = 0n;
        return {context: {slot: 9005}, value: [{slot: 9005, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    fetcher: async (url, opts) => {
      const u = String(url);
      if (u.includes('/quote')) {
        const parsed = new URL(u);
        const slip = Number(parsed.searchParams.get('slippageBps'));
        quotedSlippages.push(slip);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            inputMint: mintX,
            outputMint: WSOL_MINT,
            inAmount: String(ataBalance),
            outAmount: '920000000',
            priceImpactPct: '0.008',
            routePlan: []
          })
        };
      }
      if (u.includes('/swap')) {
        const body = JSON.parse(opts.body);
        swapPriorities.push(Number(body?.prioritizationFeeLamports ?? 0));
        return {
          ok: true,
          status: 200,
          json: async () => ({swapTransaction: rawSwapTx, lastValidBlockHeight: 9500})
        };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    }
  });

  const res = await liquidator.liquidateTokenToSol({
    inputMint: mintX,
    amountRaw: 5_000_000n,
    ataAddress: ataX,
    slippageLadderBps: [150, 300, 500],
    urgent: true,
    closeEmptyAta: false
  });

  assert.equal(res.status, 'CONFIRMED');
  assert.deepEqual(quotedSlippages, [150, 300, 500]);
  assert.equal(res.chunks[0].usedSlippageBps, 500);
  assert.equal(res.chunks[0].slippageEscalations, 2);
  assert.ok(swapPriorities[0] >= 120_000, `urgent priority fee should scale up (got ${swapPriorities[0]})`);
});
