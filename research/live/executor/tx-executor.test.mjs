import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID} from '@solana/spl-token';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {deriveBinArray, deriveBinArrayBitmapExtension} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {WSOL_MINT} from './positive-ev-policy.mjs';
import {
  SOLANA_PACKET_LIMIT_BYTES,
  DLMM_IX_DISC,
  loadWalletKeypair,
  persistPositionKeypairAtomic,
  loadPersistedPositionKeypair,
  listPersistedPositions,
  buildAtomicPureSolOpenTx,
  buildAtomicClosePositionTx,
  buildClosePositionChunks,
  createTxExecutor
} from './tx-executor.mjs';

const BLOCKHASH_1 = bs58.encode(Buffer.alloc(32, 0x11));
const BLOCKHASH_2 = bs58.encode(Buffer.alloc(32, 0x22));

function makeMockMarket({token2022 = false, activeId = 1000} = {}) {
  return {
    pool: new PublicKey(Buffer.alloc(32, 0x41)).toBase58(),
    mintX: new PublicKey(Buffer.alloc(32, 0x42)).toBase58(),
    mintY: WSOL_MINT,
    vaultX: new PublicKey(Buffer.alloc(32, 0x43)).toBase58(),
    vaultY: new PublicKey(Buffer.alloc(32, 0x44)).toBase58(),
    tokenProgramX: token2022 ? TOKEN_2022_PROGRAM_ID.toBase58() : TOKEN_PROGRAM_ID.toBase58(),
    tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
    decimalsX: 6,
    decimalsY: 9,
    binStep: 20,
    activeId,
    bitmapExtensionExists: false
  };
}

test('buildAtomicPureSolOpenTx packs <=24-bin pure-SOL open (with WSOL wrap + ATA) within 1232 bytes for SPL and Token-2022', () => {
  const wallet = Keypair.generate().publicKey;
  const pos = Keypair.generate().publicKey;

  for (const token2022 of [false, true]) {
    const market = makeMockMarket({token2022, activeId: 1000});
    // Full 24-bin bid wall [976..999] + WSOL wrap + Token X ATA creation in ONE single V0 tx!
    const built = buildAtomicPureSolOpenTx({
      walletPubkey: wallet,
      positionPubkey: pos,
      market,
      lowerBinId: 976,
      upperBinId: 999,
      amountYRaw: 1_000_000_000n,
      recentBlockhash: BLOCKHASH_1,
      wrapLamports: 1_000_000_000n,
      createWsolAta: true,
      createTokenXAta: true,
      maxActiveBinSlippage: 1
    });

    assert.equal(built.withinPacketLimit, true);
    assert.ok(built.packetBytes <= SOLANA_PACKET_LIMIT_BYTES, `packetBytes=${built.packetBytes} exceeded 1232`);
    assert.equal(built.binCount, 24);
    assert.equal(built.amountXRaw, '0');
    assert.equal(built.amountYRaw, '1000000000');
    assert.equal(built.usesToken2022, token2022);
    assert.ok(built.instructionNames.includes('initialize_position'));
    assert.ok(built.instructionNames.includes('add_liquidity_by_weight2'));
    assert.ok(built.instructionNames.includes('sync_native'));

    // Wire deserialization roundtrip & unsigned check
    const raw = Buffer.from(built.tx.serialize());
    const parsed = VersionedTransaction.deserialize(raw);
    assert.equal(parsed.signatures.length, 2); // wallet + position
    assert.ok(parsed.signatures.every(s => s.every(b => b === 0)));
  }

  // Must hard-reject > 24 bins or upperBinId >= activeId
  const market = makeMockMarket({activeId: 1000});
  assert.throws(() => buildAtomicPureSolOpenTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market,
    lowerBinId: 970,
    upperBinId: 999, // 30 bins > 24!
    amountYRaw: 500_000_000n,
    recentBlockhash: BLOCKHASH_1
  }), /INVALID_PURE_SOL_BID_WIDTH/);

  assert.throws(() => buildAtomicPureSolOpenTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market,
    lowerBinId: 995,
    upperBinId: 1000, // touches activeId!
    amountYRaw: 500_000_000n,
    recentBlockhash: BLOCKHASH_1
  }), /PURE_SOL_BID_MUST_BE_BELOW_ACTIVE_ID/);
});

test('buildAtomicClosePositionTx builds <=1232B single-tx withdraw + claim_fee + close_position for both SPL and Token-2022', () => {
  const wallet = Keypair.generate().publicKey;
  const pos = Keypair.generate().publicKey;

  for (const token2022 of [false, true]) {
    const market = makeMockMarket({token2022, activeId: 1000});
    const built = buildAtomicClosePositionTx({
      walletPubkey: wallet,
      positionPubkey: pos,
      market,
      lowerBinId: 976,
      upperBinId: 999,
      recentBlockhash: BLOCKHASH_1,
      bpsToRemove: 10000,
      ensureUserAtas: true
    });

    assert.equal(built.withinPacketLimit, true);
    assert.ok(built.packetBytes <= SOLANA_PACKET_LIMIT_BYTES);
    assert.equal(built.expectedRentRefundSol, 0.05740608);
    assert.equal(built.positionVersion, 'V2');
    assert.ok(built.instructionNames.includes('remove_liquidity_by_range2'));
    assert.ok(built.instructionNames.includes('claim_fee2'));
    assert.ok(built.instructionNames.includes('close_position2'));

    // Verify exact DLMM v2 instruction discriminators in compiled message
    const compiled = built.tx.message.compiledInstructions;
    const discHexes = compiled.map(ix => Buffer.from(ix.data).subarray(0, 8).toString('hex'));
    assert.ok(discHexes.includes(DLMM_IX_DISC.close_position2.toString('hex')));
  }

  // Legacy V1 close path MUST still build valid v1 instructions when positionVersion === 'V1'
  const v1Built = buildAtomicClosePositionTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market: makeMockMarket({token2022: false, activeId: 1000}),
    lowerBinId: 976,
    upperBinId: 999,
    recentBlockhash: BLOCKHASH_1,
    positionVersion: 'V1',
    bpsToRemove: 10000,
    ensureUserAtas: true
  });
  assert.equal(v1Built.positionVersion, 'V1');
  assert.ok(v1Built.instructionNames.includes('remove_liquidity_by_range'));
  assert.ok(v1Built.instructionNames.includes('claim_fee'));
  assert.ok(v1Built.instructionNames.includes('close_position'));
  const v1Discs = v1Built.tx.message.compiledInstructions.map(ix => Buffer.from(ix.data).subarray(0, 8).toString('hex'));
  assert.ok(v1Discs.includes(DLMM_IX_DISC.close_position.toString('hex')));

  // Empty shell position skips remove/claim and only runs close_position[2]
  const emptyBuilt = buildAtomicClosePositionTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market: makeMockMarket({token2022: true}),
    lowerBinId: 976,
    upperBinId: 999,
    recentBlockhash: BLOCKHASH_1,
    isEmpty: true
  });
  assert.deepEqual(emptyBuilt.instructionNames, ['set_compute_unit_limit', 'set_compute_unit_price', 'close_position2']);
});

test('persists Position Keypair atomically with 0600 permissions BEFORE simulateTransaction, defaults to DRY_RUN=true without broadcasting', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'tx-exec-pos-'));
  try {
    const walletKp = Keypair.generate();
    const posKp = Keypair.generate();
    const market = makeMockMarket({activeId: 1000});
    const events = [];

    const rpcCall = async (method) => {
      events.push(method);
      if (method === 'getAccountInfo') {
        // Verify the Position Keypair file ALREADY exists on disk with 0600 permissions BEFORE any RPC call!
        const keyFile = join(tmpDir, `${posKp.publicKey.toBase58()}.json`);
        const st = await stat(keyFile);
        if (process.platform !== 'win32') {
          assert.equal(st.mode & 0o777, 0o600, 'Position Keypair must be persisted with 0600 BEFORE RPC');
        }
        return {context: {slot: 100}, value: null};
      }
      if (method === 'getRecentPrioritizationFees') {
        return [{slot: 99, prioritizationFee: 32000}, {slot: 100, prioritizationFee: 40000}];
      }
      if (method === 'getLatestBlockhash') {
        return {context: {slot: 100}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 500}};
      }
      if (method === 'simulateTransaction') {
        return {context: {slot: 100}, value: {err: null, unitsConsumed: 185000, logs: ['Program log: Instruction: InitializePosition']}};
      }
      if (method === 'sendTransaction') {
        throw new Error('MUST_NOT_BROADCAST_IN_DRY_RUN');
      }
      throw new Error(`Unexpected method: ${method}`);
    };

    const executor = createTxExecutor({
      rpcCall,
      walletPubkey: walletKp.publicKey,
      positionsDir: tmpDir,
      keypairFactory: () => posKp
    });

    assert.equal(executor.config.dryRun, true);
    assert.equal(executor.canBroadcast, false);

    const res = await executor.executeOpenPureSolBid({
      market,
      plan: {lowerBinId: 984, upperBinId: 999, amountYSol: 0.75, amountX: 0}
    });

    assert.equal(res.status, 'DRY_RUN_SIMULATED');
    assert.equal(res.broadcasted, false);
    assert.equal(res.positionPubkey, posKp.publicKey.toBase58());
    assert.equal(res.withinPacketLimit, true);
    assert.equal(res.simulation.ok, true);
    assert.equal(res.priorityMicroLamports, 40000);
    assert.equal(events.includes('sendTransaction'), false);

    // Reload persisted keypair and verify metadata list does NOT leak secretKey
    const reloaded = await loadPersistedPositionKeypair(posKp.publicKey.toBase58(), tmpDir);
    assert.equal(reloaded.publicKey.toBase58(), posKp.publicKey.toBase58());
    const listed = await listPersistedPositions(tmpDir);
    assert.equal(listed.length, 1);
    assert.equal('secretKey' in listed[0], false);
    assert.equal(JSON.stringify(res).includes(String(posKp.secretKey[0] + ',' + posKp.secretKey[1] + ',' + posKp.secretKey[2])), false);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('aborts immediately on simulateTransaction error and prevents duplicate open via idempotent on-chain check on blockhash expiry', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'tx-exec-idemp-'));
  try {
    const walletKp = Keypair.generate();
    const posKpFail = Keypair.generate();
    const market = makeMockMarket({activeId: 1000});

    // 1. Simulation error must abort without sending even when liveTradingArmed=true
    let sendCallsOnSimFail = 0;
    const simFailExec = createTxExecutor({
      rpcCall: async (method) => {
        if (method === 'getAccountInfo') return {context: {slot: 10}, value: null};
        if (method === 'getRecentPrioritizationFees') return [];
        if (method === 'getLatestBlockhash') return {context: {slot: 10}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 50}};
        if (method === 'simulateTransaction') return {context: {slot: 10}, value: {err: {InstructionError: [3, {Custom: 6003}]}, logs: ['ExceededBinSlippage']}};
        if (method === 'sendTransaction') { sendCallsOnSimFail++; return 'sig-bad'; }
        throw new Error(`Unexpected method: ${method}`);
      },
      walletKeypair: walletKp,
      positionsDir: tmpDir,
      dryRun: false,
      liveTradingArmed: true,
      keypairFactory: () => posKpFail
    });
    const failRes = await simFailExec.executeOpenPureSolBid({
      market,
      plan: {lowerBinId: 988, upperBinId: 999, amountYSol: 0.5, amountX: 0}
    });
    assert.equal(failRes.status, 'SIMULATION_FAILED');
    assert.equal(failRes.broadcasted, false);
    assert.equal(sendCallsOnSimFail, 0);

    // 2. Blockhash expiry retry: position actually landed on-chain between attempt 1 and retry -> MUST NOT send a second tx!
    const posKpRetry = Keypair.generate();
    let sendCalls = 0;
    let accountChecks = 0;
    let blockHeight = 50;

    const idempExec = createTxExecutor({
      rpcCall: async (method) => {
        if (method === 'getAccountInfo') {
          accountChecks++;
          // Check 1 (pre-open): does not exist yet. Check 2 (before retry): ALREADY EXISTS on-chain!
          return {context: {slot: 60}, value: accountChecks >= 2 ? {lamports: 57406080, data: ['', 'base64']} : null};
        }
        if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 20000}];
        if (method === 'getLatestBlockhash') return {context: {slot: 10}, value: {blockhash: BLOCKHASH_2, lastValidBlockHeight: 55}};
        if (method === 'simulateTransaction') return {context: {slot: 10}, value: {err: null, unitsConsumed: 150000, logs: []}};
        if (method === 'sendTransaction') {
          sendCalls++;
          return '5mockSig111111111111111111111111111111111111111111111111111111111111111111111111111111';
        }
        if (method === 'getSignatureStatuses') return {context: {slot: 56}, value: [null]};
        if (method === 'getBlockHeight') {
          blockHeight += 10; // > lastValidBlockHeight (55) -> triggers expiry
          return blockHeight;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      walletKeypair: walletKp,
      positionsDir: tmpDir,
      dryRun: false,
      liveTradingArmed: true,
      sleep: async () => {},
      keypairFactory: () => posKpRetry
    });

    const retryRes = await idempExec.executeOpenPureSolBid({
      market,
      plan: {lowerBinId: 988, upperBinId: 999, amountYSol: 0.5, amountX: 0}
    });
    assert.equal(retryRes.status, 'CONFIRMED_IDEMPOTENT_EXISTS');
    assert.equal(retryRes.alreadyOnChain, true);
    assert.equal(sendCalls, 1, 'must NOT broadcast a duplicate second transaction when position already exists on-chain');
    assert.ok(accountChecks >= 2);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('loadWalletKeypair enforces 0600 file permissions and persistPositionKeypairAtomic works cleanly', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'tx-exec-kp-'));
  try {
    const kp = Keypair.generate();
    const insecureFile = join(tmpDir, 'insecure.json');
    await writeFile(insecureFile, JSON.stringify(Array.from(kp.secretKey)), {mode: 0o644});
    if (process.platform !== 'win32') {
      await chmod(insecureFile, 0o644);
      await assert.rejects(() => loadWalletKeypair({keypairPath: insecureFile, envVar: ''}), /KEYPAIR_FILE_PERMISSIONS_TOO_OPEN/);
      await chmod(insecureFile, 0o600);
    }
    const loaded = await loadWalletKeypair({keypairPath: insecureFile, envVar: ''});
    assert.equal(loaded.publicKey.toBase58(), kp.publicKey.toBase58());

    const persisted = await persistPositionKeypairAtomic({
      positionKeypair: kp,
      pool: new PublicKey(Buffer.alloc(32, 0x99)).toBase58(),
      lowerBinId: 100,
      upperBinId: 111,
      positionsDir: tmpDir
    });
    const raw = JSON.parse(await readFile(persisted.filePath, 'utf8'));
    assert.equal(raw.positionPubkey, kp.publicKey.toBase58());
    assert.equal(raw.secretKey.length, 64);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('P0-1: simulateAndSubmit supports async buildTxForBlockhash, skipBlockhashFetch, and custom lastValidBlockHeight per retry attempt', async () => {
  const walletKp = Keypair.generate();
  const attemptsSeen = [];
  let blockHeight = 1000;
  let sendCount = 0;

  const exec = createTxExecutor({
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 15000}];
      if (method === 'getLatestBlockhash') throw new Error('SHOULD_SKIP_BLOCKHASH_FETCH');
      if (method === 'simulateTransaction') return {context: {slot: 1000}, value: {err: null, unitsConsumed: 100000, logs: []}};
      if (method === 'sendTransaction') {
        sendCount++;
        return `sig-attempt-${sendCount}`;
      }
      if (method === 'getSignatureStatuses') {
        if (sendCount === 2) {
          return {context: {slot: 1210}, value: [{slot: 1210, err: null, confirmationStatus: 'confirmed'}]};
        }
        return {context: {slot: blockHeight}, value: [null]};
      }
      if (method === 'getBlockHeight') {
        blockHeight += 110; // Poll 1: 1110 <= 1200 (keep waiting), Poll 2: 1220 > 1200 (expired!)
        return blockHeight;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {}
  });

  const res = await exec.simulateAndSubmit({
    skipBlockhashFetch: true,
    confirmTimeoutMs: 95000,
    buildTxForBlockhash: async ({attempt}) => {
      attemptsSeen.push(attempt);
      const bh = attempt === 1 ? BLOCKHASH_1 : BLOCKHASH_2;
      const msg = new TransactionMessage({
        payerKey: walletKp.publicKey,
        recentBlockhash: bh,
        instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
      }).compileToV0Message();
      const tx = new VersionedTransaction(msg);
      return {
        tx,
        packetBytes: tx.serialize().length,
        withinPacketLimit: true,
        messageHash: null,
        instructionNames: ['mock_swap'],
        lastValidBlockHeight: attempt === 1 ? 1200 : 1400
      };
    }
  });

  assert.equal(res.status, 'CONFIRMED');
  assert.equal(res.slot, 1210);
  assert.deepEqual(attemptsSeen, [1, 2], 'must rebuild fresh tx inside each retry attempt');
  assert.equal(sendCount, 2);
  assert.ok(blockHeight > 1200, 'must wait until blockHeight > custom lastValidBlockHeight (1200)');
});

test('P0-2 & P1-1: PositionV2 single-BinArray open/close at k=511 NEVER fabricate BinArray(512) or bitmapExtension, and close CU scales with bin width', () => {
  const BN = anchor.BN;
  const wallet = Keypair.generate().publicKey;
  const pos = Keypair.generate().publicKey;
  // BinArray k = 511 covers bins [511*70 .. 511*70 + 69] = [35770 .. 35839]
  const lo = 511 * 70 + 10; // 35780
  const hi = 511 * 70 + 21; // 35791 (12 bins strictly inside BinArray 511)
  const activeId = hi + 1;

  for (const token2022 of [false, true]) {
    const market = makeMockMarket({token2022, activeId});
    const poolKey = new PublicKey(market.pool);
    const ba511 = deriveBinArray(poolKey, new BN(511), PROGRAM)[0].toBase58();
    const ba512 = deriveBinArray(poolKey, new BN(512), PROGRAM)[0].toBase58();
    const bitmapExt = deriveBinArrayBitmapExtension(poolKey, PROGRAM)[0].toBase58();

    const openBuilt = buildAtomicPureSolOpenTx({
      walletPubkey: wallet,
      positionPubkey: pos,
      market,
      lowerBinId: lo,
      upperBinId: hi,
      amountYRaw: 500_000_000n,
      recentBlockhash: BLOCKHASH_1
    });
    const openKeys = openBuilt.tx.message.staticAccountKeys.map(k => k.toBase58());
    assert.deepEqual(openBuilt.spanArrayIndexes, [511]);
    assert.ok(openBuilt.instructionNames.includes('add_liquidity_by_weight2'));
    assert.ok(openKeys.includes(ba511), 'must include actual BinArray(511)');
    assert.equal(openKeys.includes(ba512), false, 'P0-2: must NEVER fabricate BinArray(512)');
    assert.equal(openKeys.includes(bitmapExt), false, 'P0-2: must NEVER falsely trigger bitmapExtension at k=511');

    const closeBuilt = buildAtomicClosePositionTx({
      walletPubkey: wallet,
      positionPubkey: pos,
      market,
      lowerBinId: lo,
      upperBinId: hi,
      recentBlockhash: BLOCKHASH_1,
      positionVersion: 'V2'
    });
    const closeKeys = closeBuilt.tx.message.staticAccountKeys.map(k => k.toBase58());
    assert.deepEqual(closeBuilt.spanArrayIndexes, [511]);
    assert.ok(closeBuilt.instructionNames.includes('remove_liquidity_by_range2'));
    assert.ok(closeBuilt.instructionNames.includes('claim_fee2'));
    assert.ok(closeBuilt.instructionNames.includes('close_position2'));
    assert.ok(closeKeys.includes(ba511));
    assert.equal(closeKeys.includes(ba512), false, 'P0-2: close must NEVER fabricate BinArray(512)');
    assert.equal(closeKeys.includes(bitmapExt), false, 'P0-2: close must NEVER falsely trigger bitmapExtension at k=511');
  }

  // P1-1: Verify CU limit scales with bin width (70-bin close gets 675,000 CU; 58-bin gets 597,000 CU; empty stays <= default)
  const market70 = makeMockMarket({token2022: true, activeId: 1000});
  const close70 = buildAtomicClosePositionTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market: market70,
    lowerBinId: 930,
    upperBinId: 999, // 70 bins
    recentBlockhash: BLOCKHASH_1,
    positionVersion: 'V2'
  });
  assert.equal(close70.computeUnits, 675_000, '70-bin close must allocate 220,000 + 70*6,500 = 675,000 CU');
  // Also inspect encoded ComputeBudget setComputeUnitLimit instruction bytes (tag=2, u32 LE units)
  const cuIx70 = close70.tx.message.compiledInstructions[0];
  assert.equal(Buffer.from(cuIx70.data).readUInt32LE(1), 675_000);

  const close58 = buildAtomicClosePositionTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market: market70,
    lowerBinId: 942,
    upperBinId: 999, // 58 bins
    recentBlockhash: BLOCKHASH_1,
    positionVersion: 'V2'
  });
  assert.equal(close58.computeUnits, 597_000);

  const closeEmpty = buildAtomicClosePositionTx({
    walletPubkey: wallet,
    positionPubkey: pos,
    market: market70,
    lowerBinId: 930,
    upperBinId: 999,
    recentBlockhash: BLOCKHASH_1,
    isEmpty: true,
    computeUnits: 120_000
  });
  assert.equal(closeEmpty.computeUnits, 120_000);
});

test('P1-1: simulateAndSubmit passes minContextSlot from getLatestBlockhash (with -32602 fallback) and retries BlockhashNotFound in DRY_RUN and LIVE', async () => {
  const walletKp = Keypair.generate();
  const makeSimpleTx = bh => {
    const msg = new TransactionMessage({
      payerKey: walletKp.publicKey,
      recentBlockhash: bh,
      instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    return {tx, packetBytes: tx.serialize().length, withinPacketLimit: true, messageHash: 'h', instructionNames: ['noop']};
  };

  // Case A: DRY_RUN recovers from BlockhashNotFound on attempt 2 and passes minContextSlot=801
  let simCallsDry = 0;
  const seenMinSlotsDry = [];
  const sleepsDry = [];
  const dryExec = createTxExecutor({
    walletPubkey: walletKp.publicKey,
    dryRun: true,
    sleep: async ms => { sleepsDry.push(ms); },
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') {
        return {context: {slot: 801}, value: {blockhash: simCallsDry === 0 ? BLOCKHASH_1 : BLOCKHASH_2, lastValidBlockHeight: 999}};
      }
      if (method === 'simulateTransaction') {
        simCallsDry++;
        seenMinSlotsDry.push(params[1]?.minContextSlot ?? 0);
        if (simCallsDry === 1) {
          return {context: {slot: 800}, value: {err: 'BlockhashNotFound', unitsConsumed: 0, logs: []}};
        }
        return {context: {slot: 802}, value: {err: null, unitsConsumed: 50000, logs: []}};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const dryRes = await dryExec.simulateAndSubmit({
    buildTxForBlockhash: ({recentBlockhash}) => makeSimpleTx(recentBlockhash),
    retryDelayMs: 50
  });
  assert.equal(dryRes.status, 'DRY_RUN_SIMULATED');
  assert.equal(dryRes.attempts, 2);
  assert.deepEqual(seenMinSlotsDry, [801, 801]);
  assert.equal(sleepsDry.length, 1);

  // Case B: LIVE recovers from BlockhashNotFound + falls back cleanly if RPC rejects minContextSlot with -32602
  let simCallsLive = 0;
  let sendCallsLive = 0;
  const liveExec = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') {
        return {context: {slot: 901}, value: {blockhash: BLOCKHASH_2, lastValidBlockHeight: 1100}};
      }
      if (method === 'simulateTransaction') {
        if (params[1]?.minContextSlot) {
          const err = new Error('RPC_ERROR_-32602: invalid param minContextSlot');
          err.rpcCode = -32602;
          throw err;
        }
        simCallsLive++;
        if (simCallsLive === 1) {
          return {context: {slot: 900}, value: {err: {BlockhashNotFound: {}}, unitsConsumed: 0, logs: []}};
        }
        return {context: {slot: 902}, value: {err: null, unitsConsumed: 60000, logs: []}};
      }
      if (method === 'sendTransaction') {
        sendCallsLive++;
        return 'live-bh-sig';
      }
      if (method === 'getSignatureStatuses') {
        return {context: {slot: 905}, value: [{slot: 905, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const liveRes = await liveExec.simulateAndSubmit({
    buildTxForBlockhash: ({recentBlockhash}) => makeSimpleTx(recentBlockhash),
    retryDelayMs: 25
  });
  assert.equal(liveRes.status, 'CONFIRMED');
  assert.equal(liveRes.attempts, 2);
  assert.equal(sendCallsLive, 1);
});

test('P1-4: executeClosePosition chunks extended 460-bin PositionV2 into 7 <=1232B txs (closing on chunk 7 in LIVE) while <=70-bin stays single atomic tx', async () => {
  const walletKp = Keypair.generate();
  const posKey = Keypair.generate().publicKey;
  const market = makeMockMarket({token2022: true, activeId: 1000});

  // Verify chunking math: 460 bins [500..959] -> 7 contiguous <=70-bin chunks
  const chunks = buildClosePositionChunks(500, 959);
  assert.equal(chunks.length, 7);
  assert.equal(chunks[0].lowerBinId, 500);
  assert.equal(chunks[0].upperBinId, 569);
  assert.equal(chunks[6].lowerBinId, 920);
  assert.equal(chunks[6].upperBinId, 959);
  assert.equal(chunks.reduce((s, c) => s + c.binCount, 0), 460);

  // Case A: DRY_RUN simulates all 7 chunks (each <=1232B, no close_position2 during sim to avoid 6030 NonEmptyPosition)
  // and validates final close_position2 tx <= 1232B
  let drySims = 0;
  const dryExec = createTxExecutor({
    walletPubkey: walletKp.publicKey,
    dryRun: true,
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 15000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 1000}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 1200}};
      if (method === 'simulateTransaction') {
        drySims++;
        return {context: {slot: 1000}, value: {err: null, unitsConsumed: 350000, logs: []}};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const dryRes = await dryExec.executeClosePosition({
    market,
    positionPubkey: posKey,
    lowerBinId: 500,
    upperBinId: 959,
    positionVersion: 'V2'
  });
  assert.equal(dryRes.status, 'DRY_RUN_SIMULATED');
  assert.equal(dryRes.chunked, true);
  assert.equal(dryRes.chunkCount, 7);
  assert.equal(dryRes.chunks.length, 7);
  assert.equal(drySims, 7);
  assert.equal(dryRes.withinPacketLimit, true);
  assert.ok(dryRes.packetBytes <= SOLANA_PACKET_LIMIT_BYTES);
  assert.ok(dryRes.finalClosePacketBytes > 0 && dryRes.finalClosePacketBytes <= SOLANA_PACKET_LIMIT_BYTES);
  for (const ch of dryRes.chunks) {
    assert.ok(ch.packetBytes <= SOLANA_PACKET_LIMIT_BYTES);
    assert.ok(ch.instructionNames.includes('remove_liquidity_by_range2'));
    assert.ok(ch.instructionNames.includes('claim_fee2'));
    assert.equal(ch.instructionNames.includes('close_position2'), false, 'DRY_RUN chunk sim omits close_position2 to avoid 6030');
  }

  // Case B: LIVE executes chunks 0..6 sequentially, only chunk 7 includes close_position2
  let liveSends = 0;
  const liveExec = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 15000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 1100}, value: {blockhash: BLOCKHASH_2, lastValidBlockHeight: 1300}};
      if (method === 'simulateTransaction') return {context: {slot: 1100}, value: {err: null, unitsConsumed: 350000, logs: []}};
      if (method === 'sendTransaction') {
        liveSends++;
        return `chunk-live-sig-${liveSends}`;
      }
      if (method === 'getSignatureStatuses') {
        return {context: {slot: 1100 + liveSends}, value: [{slot: 1100 + liveSends, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const liveRes = await liveExec.executeClosePosition({
    market,
    positionPubkey: posKey,
    lowerBinId: 500,
    upperBinId: 959,
    positionVersion: 'V2'
  });
  assert.equal(liveRes.status, 'CONFIRMED');
  assert.equal(liveRes.chunked, true);
  assert.equal(liveRes.chunkCount, 7);
  assert.equal(liveSends, 7);
  assert.equal(liveRes.chunks[0].instructionNames.includes('close_position2'), false);
  assert.equal(liveRes.chunks[5].instructionNames.includes('close_position2'), false);
  assert.equal(liveRes.chunks[6].instructionNames.includes('close_position2'), true, 'final LIVE chunk must include close_position2');

  // Case C: <=70-bin PositionV2 remains single atomic tx
  const atomicRes = await dryExec.executeClosePosition({
    market,
    positionPubkey: posKey,
    lowerBinId: 930,
    upperBinId: 999,
    positionVersion: 'V2'
  });
  assert.equal(atomicRes.action, 'CLOSE_POSITION_ATOMIC');
  assert.equal(atomicRes.chunked, undefined);
  assert.ok(atomicRes.instructionNames.includes('close_position2'));
});

test('P1-1: simulateVersionedTx retries -32016 with minContextSlot intact and chunked executeClosePosition propagates maxSlot across chunks', async () => {
  const walletKp = Keypair.generate();
  const posKey = Keypair.generate().publicKey;
  const market = makeMockMarket({token2022: true, activeId: 1000});

  // 1. simulateVersionedTx retries -32016 keeping minContextSlot intact, unlike -32602 immediate fallback
  let simCalls = 0;
  const seenSimSlots = [];
  const sleepDelays = [];
  const execRetry = createTxExecutor({
    walletPubkey: walletKp.publicKey,
    dryRun: true,
    sleep: async ms => { sleepDelays.push(ms); },
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 2000}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 2200}};
      if (method === 'simulateTransaction') {
        simCalls++;
        seenSimSlots.push(params[1]?.minContextSlot ?? 0);
        if (simCalls <= 2) {
          const err = new Error('RPC_ERROR_-32016: Minimum context slot has not been reached');
          err.rpcCode = -32016;
          throw err;
        }
        return {context: {slot: 2005}, value: {err: null, unitsConsumed: 50000, logs: []}};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const msg = new TransactionMessage({
    payerKey: walletKp.publicKey,
    recentBlockhash: BLOCKHASH_1,
    instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
  }).compileToV0Message();
  const simpleTx = new VersionedTransaction(msg);
  const retryRes = await execRetry.simulateAndSubmit({
    minContextSlot: 2005,
    retryDelayMs: 15,
    buildTxForBlockhash: () => ({tx: simpleTx, packetBytes: simpleTx.serialize().length, withinPacketLimit: true, messageHash: 'h', instructionNames: ['noop']})
  });
  assert.equal(retryRes.status, 'DRY_RUN_SIMULATED');
  assert.deepEqual(seenSimSlots, [2005, 2005, 2005], 'P1-1: -32016 retries must preserve minContextSlot=2005');
  assert.equal(sleepDelays.length, 2);

  // 2. Chunked >70-bin LIVE executeClosePosition passes maxSlot from chunk 1 to chunk 2 simulateTransaction
  let sends = 0;
  const chunkSimMinSlots = [];
  const chunkExec = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 3000}, value: {blockhash: BLOCKHASH_2, lastValidBlockHeight: 3300}};
      if (method === 'simulateTransaction') {
        chunkSimMinSlots.push(params[1]?.minContextSlot ?? 0);
        return {context: {slot: 3050}, value: {err: null, unitsConsumed: 300000, logs: []}};
      }
      if (method === 'sendTransaction') {
        sends++;
        return `chunk-minslot-sig-${sends}`;
      }
      if (method === 'getSignatureStatuses') {
        const confSlot = sends === 1 ? 3020 : 3030;
        return {context: {slot: confSlot}, value: [{slot: confSlot, err: null, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const chunkRes = await chunkExec.executeClosePosition({
    market,
    positionPubkey: posKey,
    lowerBinId: 800,
    upperBinId: 900, // 101 bins -> 2 chunks
    positionVersion: 'V2'
  });
  assert.equal(chunkRes.status, 'CONFIRMED');
  assert.equal(chunkRes.chunkCount, 2);
  assert.equal(chunkSimMinSlots[0], 3000);
  assert.equal(chunkSimMinSlots[1], 3020, 'P1-1: chunk 2 must pass minContextSlot >= chunk 1 confirmed slot 3020');
});

test('P0-1 & P1-1: confirmSignature survives transient getSignatureStatuses errors, rebroadcasts same wireBase64 every 2 polls, fails fast on st.err, and checks idempotency after transient sendTransaction error', async () => {
  const walletKp = Keypair.generate();
  const makeSimpleTx = bh => {
    const msg = new TransactionMessage({
      payerKey: walletKp.publicKey,
      recentBlockhash: bh,
      instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    return {tx, packetBytes: tx.serialize().length, withinPacketLimit: true, messageHash: 'h', instructionNames: ['noop']};
  };

  // (a) + (b): Transient getSignatureStatuses HTTP 503/429 errors + null statuses trigger periodic rebroadcast of exact same wireBase64 on poll 2 & 4, then confirm on poll 5!
  const sentWires = [];
  let statusPolls = 0;
  const execRebroadcast = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method, params) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 4000}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 4500}};
      if (method === 'simulateTransaction') return {context: {slot: 4000}, value: {err: null, unitsConsumed: 50000, logs: []}};
      if (method === 'sendTransaction') {
        sentWires.push(params[0]);
        return 'rebroadcast-sig-1';
      }
      if (method === 'getBlockHeight') return 4100;
      if (method === 'getSignatureStatuses') {
        statusPolls++;
        if (statusPolls === 1) throw new Error('RPC_HTTP_429'); // poll 0: transient 429
        if (statusPolls === 2) throw new Error('RPC_HTTP_503'); // poll 1: transient 503
        if (statusPolls === 3) return {context: {slot: 4005}, value: [null]}; // poll 2: null -> triggers rebroadcast #1!
        if (statusPolls === 4) return {context: {slot: 4006}, value: [null]}; // poll 3: null
        if (statusPolls === 5) return {context: {slot: 4007}, value: [null]}; // poll 4: null -> triggers rebroadcast #2!
        return {context: {slot: 4010}, value: [{slot: 4010, err: null, confirmationStatus: 'confirmed'}]}; // poll 5: confirmed!
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  const rebRes = await execRebroadcast.simulateAndSubmit({
    buildTxForBlockhash: ({recentBlockhash}) => makeSimpleTx(recentBlockhash)
  });
  assert.equal(rebRes.status, 'CONFIRMED');
  assert.equal(rebRes.slot, 4010);
  assert.equal(rebRes.attempts, 1, 'transient getSignatureStatuses errors must NOT abort or re-sign a new tx');
  assert.equal(statusPolls, 6);
  assert.equal(sentWires.length, 3, '1 initial send + 2 periodic rebroadcasts (poll 2 and poll 4)');
  assert.equal(sentWires[1], sentWires[0], 'rebroadcast #1 must re-send exact same signed wireBase64');
  assert.equal(sentWires[2], sentWires[0], 'rebroadcast #2 must re-send exact same signed wireBase64');

  // (c): Deterministic on-chain st.err fails fast immediately with err.onChainErr attached
  let errPolls = 0;
  let errSends = 0;
  const execOnChainErr = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 5000}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 5500}};
      if (method === 'simulateTransaction') return {context: {slot: 5000}, value: {err: null, unitsConsumed: 50000, logs: []}};
      if (method === 'sendTransaction') { errSends++; return 'fail-sig-1'; }
      if (method === 'getSignatureStatuses') {
        errPolls++;
        return {context: {slot: 5001}, value: [{slot: 5001, err: {InstructionError: [2, {Custom: 6003}]}, confirmationStatus: 'confirmed'}]};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  await assert.rejects(
    () => execOnChainErr.simulateAndSubmit({buildTxForBlockhash: ({recentBlockhash}) => makeSimpleTx(recentBlockhash)}),
    err => {
      assert.match(err.message, /TX_ONCHAIN_FAILED/);
      assert.deepEqual(err.onChainErr, {InstructionError: [2, {Custom: 6003}]});
      return true;
    }
  );
  assert.equal(errPolls, 1, 'deterministic st.err must fail fast on poll 1');
  assert.equal(errSends, 1, 'deterministic st.err must NOT rebroadcast or retry');

  // (d): Transient sendTransaction transport/timeout error runs idempotencyCheck before re-signing on attempt 2
  let sendAttempts = 0;
  let idempChecks = 0;
  let buildCount = 0;
  const execSendTimeout = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 6000}, value: {blockhash: BLOCKHASH_2, lastValidBlockHeight: 6500}};
      if (method === 'simulateTransaction') return {context: {slot: 6000}, value: {err: null, unitsConsumed: 50000, logs: []}};
      if (method === 'sendTransaction') {
        sendAttempts++;
        throw new Error('fetch failed: socket timeout');
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  const timeoutRes = await execSendTimeout.simulateAndSubmit({
    buildTxForBlockhash: ({recentBlockhash}) => {
      buildCount++;
      return makeSimpleTx(recentBlockhash);
    },
    idempotencyCheck: async () => {
      idempChecks++;
      return {alreadyLanded: true};
    }
  });
  assert.equal(timeoutRes.status, 'CONFIRMED_IDEMPOTENT_EXISTS');
  assert.equal(sendAttempts, 1);
  assert.equal(buildCount, 1, 'must NOT re-sign/rebuild tx when idempotencyCheck confirms attempt 1 landed');
  assert.equal(idempChecks, 1);
});

test('urgent stop-loss priority fee boosts 2x with 100k floor / 1.5M cap and escalates 1.5x on retry', async () => {
  const walletKp = Keypair.generate();
  const makeSimpleTx = bh => {
    const msg = new TransactionMessage({
      payerKey: walletKp.publicKey,
      recentBlockhash: bh,
      instructions: [SystemProgram.transfer({fromPubkey: walletKp.publicKey, toPubkey: walletKp.publicKey, lamports: 0})]
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    return {tx, packetBytes: tx.serialize().length, withinPacketLimit: true, messageHash: 'h', instructionNames: ['noop']};
  };

  let mockFee = 200_000;
  const seenPriorities = [];
  let simCalls = 0;
  const exec = createTxExecutor({
    walletKeypair: walletKp,
    dryRun: false,
    liveTradingArmed: true,
    sleep: async () => {},
    rpcCall: async (method) => {
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: mockFee}];
      if (method === 'getLatestBlockhash') return {context: {slot: 7000}, value: {blockhash: BLOCKHASH_1, lastValidBlockHeight: 7500}};
      if (method === 'simulateTransaction') {
        simCalls++;
        if (simCalls === 1) return {context: {slot: 7000}, value: {err: 'BlockhashNotFound', unitsConsumed: 0, logs: []}};
        return {context: {slot: 7001}, value: {err: null, unitsConsumed: 50000, logs: []}};
      }
      if (method === 'sendTransaction') return 'urgent-sig-1';
      if (method === 'getSignatureStatuses') return {context: {slot: 7002}, value: [{slot: 7002, err: null, confirmationStatus: 'confirmed'}]};
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });

  // Normal vs urgent fee estimation
  assert.equal(await exec.estimatePriorityFeeMicroLamports([], {urgent: false}), 200_000);
  assert.equal(await exec.estimatePriorityFeeMicroLamports([], {urgent: true}), 400_000);

  // Urgent floor (100k) and cap (1.5M)
  mockFee = 10_000;
  assert.equal(await exec.estimatePriorityFeeMicroLamports([], {urgent: true}), 100_000);
  mockFee = 1_200_000;
  assert.equal(await exec.estimatePriorityFeeMicroLamports([], {urgent: true}), 1_500_000);

  // Retry bump: 400k -> 600k on attempt 2
  mockFee = 200_000;
  const res = await exec.simulateAndSubmit({
    urgent: true,
    buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => {
      seenPriorities.push(priorityMicroLamports);
      return makeSimpleTx(recentBlockhash);
    }
  });
  assert.equal(res.status, 'CONFIRMED');
  assert.deepEqual(seenPriorities, [400_000, 600_000]);
});

test('buildAtomicPureSolOpenTx caps active-bin slippage so the active bin can never drift into the bid range (prevents silent zero deposits)', () => {
  const wallet = Keypair.generate().publicKey;
  const pos = Keypair.generate().publicKey;
  const market = makeMockMarket({token2022: false, activeId: 1000});
  const readSlip = built => {
    const msg = built.tx.message;
    const addIx = msg.compiledInstructions.at(-1);
    const data = Buffer.from(addIx.data);
    // disc(8) + amount_x(8) + amount_y(8) + active_id(i32) + max_active_bin_slippage(i32)
    return {activeId: data.readInt32LE(24), slippage: data.readInt32LE(28)};
  };

  // Upper bin = activeId-1 (gap 0): even a requested slippage of 1 MUST be clamped to 0.
  const tight = buildAtomicPureSolOpenTx({
    walletPubkey: wallet, positionPubkey: pos, market,
    lowerBinId: 980, upperBinId: 999, amountYRaw: 1_000_000_000n,
    recentBlockhash: BLOCKHASH_1, maxActiveBinSlippage: 1
  });
  assert.equal(tight.maxActiveBinSlippage, 0);
  assert.deepEqual(readSlip(tight), {activeId: 1000, slippage: 0});

  // Default (no explicit slippage) is 0.
  const dflt = buildAtomicPureSolOpenTx({
    walletPubkey: wallet, positionPubkey: pos, market,
    lowerBinId: 980, upperBinId: 999, amountYRaw: 1_000_000_000n,
    recentBlockhash: BLOCKHASH_1
  });
  assert.equal(dflt.maxActiveBinSlippage, 0);

  // Upper bin = activeId-3 (gap 2 bins): requested 5 is capped at 2 so active can drop to 998 > 997 at most.
  const gapped = buildAtomicPureSolOpenTx({
    walletPubkey: wallet, positionPubkey: pos, market,
    lowerBinId: 978, upperBinId: 997, amountYRaw: 1_000_000_000n,
    recentBlockhash: BLOCKHASH_1, maxActiveBinSlippage: 5
  });
  assert.equal(gapped.maxActiveBinSlippage, 2);
  assert.equal(readSlip(gapped).slippage, 2);
});
