import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import anchor from '@coral-xyz/anchor';
import {Keypair, PublicKey} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import sdk from '../sdk-runtime.mjs';
import {q64ToHumanPrice} from '../cockpit/simulator-core.mjs';
import {WSOL_MINT, DECISION_SIGNALS} from './positive-ev-policy.mjs';
import {
  createLiveDaemon,
  createTelegramNotifier,
  createDefaultMeteoraCandidateFetcher,
  decodeLbPairWsBytes,
  sendControlCommand
} from './live-daemon.mjs';
import {createJsonRpcCaller as createReconcilerRpcCaller, createChainReconciler} from './chain-reconciler.mjs';
import {createJsonRpcCaller as createExecutorRpcCaller} from './tx-executor.mjs';
import {saveRuntimeConfig} from './live-config.mjs';

const BN = anchor.BN;
const CODER = new anchor.BorshAccountsCoder(sdk.IDL);

function makePubkey(seedByte) {
  return new PublicKey(Buffer.alloc(32, seedByte));
}

async function encodeLbPairBytes({
  activeId,
  binStep = 25,
  mintX = makePubkey(0x31),
  mintY = new PublicKey(WSOL_MINT),
  vaultX = makePubkey(0x32),
  vaultY = makePubkey(0x33)
}) {
  const zeroPk = PublicKey.default;
  const zeroFee = {
    fee_x: new BN(0),
    fee_y: new BN(0)
  };
  const zeroReward = {
    mint: zeroPk,
    vault: zeroPk,
    funder: zeroPk,
    reward_duration: new BN(0),
    reward_duration_end: new BN(0),
    reward_rate: new BN(0),
    last_update_time: new BN(0),
    cumulative_seconds_with_empty_liquidity_reward: new BN(0)
  };
  const pairObj = {
    parameters: {
      base_factor: 10000,
      filter_period: 30,
      decay_period: 600,
      reduction_factor: 5000,
      variable_fee_control: 20000,
      max_volatility_accumulator: 350000,
      min_bin_id: -443636,
      max_bin_id: 443636,
      protocol_share: 500,
      base_fee_power_factor: 0,
      padding: new Array(5).fill(0)
    },
    v_parameters: {
      volatility_accumulator: 0,
      volatility_reference: 0,
      index_reference: activeId,
      padding: new Array(4).fill(0),
      last_update_timestamp: new BN(1700000000),
      padding_1: new Array(8).fill(0)
    },
    bump_seed: [255],
    bin_step_seed: [binStep & 0xff, (binStep >> 8) & 0xff],
    pair_type: 0,
    active_id: activeId,
    bin_step: binStep,
    status: 0,
    require_base_factor_seed: 0,
    base_factor_seed: [0, 0],
    activation_type: 0,
    creator_pool_on_off_control: 0,
    token_x_mint: mintX,
    token_y_mint: mintY,
    reserve_x: vaultX,
    reserve_y: vaultY,
    protocol_fee: zeroFee,
    padding_1: new Array(32).fill(0),
    reward_infos: [zeroReward, zeroReward],
    oracle: zeroPk,
    bin_array_bitmap: Array.from({length: 16}, () => new BN(0)),
    last_updated_at: new BN(1700000000),
    padding_2: new Array(32).fill(0),
    pre_activation_swap_address: zeroPk,
    base_key: zeroPk,
    activation_point: new BN(0),
    pre_activation_duration: new BN(0),
    padding_3: new Array(8).fill(0),
    padding_4: new BN(0),
    creator: zeroPk,
    token_mint_x_program_flag: 0,
    token_mint_y_program_flag: 0,
    reserved: new Array(22).fill(0)
  };
  return CODER.encode('LbPair', pairObj);
}

function createMockWsSubscriber() {
  let nextId = 1;
  let connected = true;
  const subs = new Map(); // subId -> {pool, cb}
  const byPool = new Map(); // pool -> subId

  return {
    subs,
    setConnected(val) { connected = val; },
    isConnected() { return connected; },
    subscribe(pool, cb) {
      const id = nextId++;
      subs.set(id, {pool, cb});
      byPool.set(pool, id);
      return id;
    },
    unsubscribe(id) {
      const entry = subs.get(id);
      if (entry) byPool.delete(entry.pool);
      subs.delete(id);
    },
    emit(pool, data, slot = 310_000_001) {
      const id = byPool.get(pool);
      if (!id) throw new Error(`NO_WS_SUB_FOR_POOL:${pool}`);
      return subs.get(id).cb({pool, data, slot, receivedAt: Date.now()});
    },
    close() {
      subs.clear();
      byPool.clear();
    }
  };
}

function makeSnapshot({
  wallet,
  slot = 310_000_000,
  totalNavSol = 5.0,
  spendableLiquidSol = 4.0,
  positions = [],
  residualTokens = [],
  closableEmptyAtas = []
}) {
  return {
    schemaVersion: 1,
    truthSource: 'ONCHAIN_RPC',
    accountingStandard: 'SOL',
    wallet,
    wsolAta: makePubkey(0x55).toBase58(),
    slot,
    reconciledAt: Date.now(),
    nativeSolLamports: String(Math.round(spendableLiquidSol * 1e9)),
    nativeSol: spendableLiquidSol,
    wsolLamports: '0',
    wsolSol: 0,
    spendableLiquidSol,
    wsolAccounts: [],
    positions,
    residualTokens,
    closableEmptyAtas,
    totalNavSol
  };
}

function makeActivePosition({
  pool = makePubkey(0x40).toBase58(),
  address = makePubkey(0x41).toBase58(),
  mintX = makePubkey(0x31).toBase58(),
  vaultX = makePubkey(0x32).toBase58(),
  vaultY = makePubkey(0x33).toBase58(),
  lowerBinId = -510,
  upperBinId = -501,
  activeId = -500,
  binStep = 25,
  amountX = 0,
  amountXRaw = '0',
  amountY = 0.95,
  amountYRaw = '950000000',
  feeX = 0,
  feeXRaw = '0',
  feeY = 0.004,
  feeYRaw = '4000000',
  isEmpty = false
} = {}) {
  const activePrice = q64ToHumanPrice(K.qPrice(activeId, BigInt(binStep)).toString(), 6, 9);
  const principalValueSol = amountY + amountX * activePrice;
  return {
    address,
    version: 'V2',
    lbPair: pool,
    pool,
    mintX,
    mintY: WSOL_MINT,
    vaultX,
    vaultY,
    decimalsX: 6,
    decimalsY: 9,
    tokenProgramX: TOKEN_PROGRAM_ID.toBase58(),
    tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
    binStep,
    activeId,
    activePrice,
    lowerBinId,
    upperBinId,
    binCount: upperBinId - lowerBinId + 1,
    inRange: activeId >= lowerBinId && activeId <= upperBinId,
    belowRange: activeId < lowerBinId,
    aboveRange: activeId > upperBinId,
    quoteIsSol: true,
    isPureSol: amountX === 0 && feeX === 0,
    isEmpty,
    amountXRaw,
    amountYRaw,
    feeXRaw,
    feeYRaw,
    amountX,
    amountY,
    feeX,
    feeY,
    rentSol: 0.0574,
    principalValueSol,
    allocatedSol: principalValueSol > 0 ? principalValueSol : 1.0,
    unclaimedFeeValueSol: feeY + feeX * activePrice,
    positionValueSol: principalValueSol + feeY + 0.0574
  };
}

test('decodeLbPairWsBytes decodes real Anchor LbPair bytes accurately', async () => {
  const bytes = await encodeLbPairBytes({activeId: -512, binStep: 25});
  const decoded = decodeLbPairWsBytes(bytes, CODER);
  assert.equal(decoded.activeId, -512);
  assert.equal(decoded.binStep, 25);
  assert.equal(decoded.mintY, WSOL_MINT);
});

test('WS <1s breakdown triggers immediate atomic close + Jupiter liquidation + realized-ledger + Telegram alert', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-ws-sl-'));
  try {
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x40).toBase58();
    const mintX = makePubkey(0x31).toBase58();
    const pos = makeActivePosition({
      pool,
      mintX,
      lowerBinId: -510,
      upperBinId: -501,
      activeId: -505,
      amountX: 1200,
      amountXRaw: '1200000000',
      amountY: 0.1,
      amountYRaw: '100000000',
      feeX: 0,
      feeY: 0.002
    });

    const ws = createMockWsSubscriber();
    const closeCalls = [];
    const liqCalls = [];
    const tgMessages = [];

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, positions: [pos]})
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async args => {
          closeCalls.push(args);
          return {
            status: 'DRY_RUN_SIMULATED',
            broadcasted: false,
            signature: null,
            priorityMicroLamports: 25000,
            simulation: {ok: true, unitsConsumed: 180000}
          };
        }
      },
      liquidator: {
        liquidateTokenToSol: async args => {
          liqCalls.push(args);
          return {
            status: 'DRY_RUN_SIMULATED',
            broadcasted: false,
            totalOutSol: 0.86,
            chunks: [{chunkIndex: 1}],
            ataCloseResult: {expectedRentRefundSol: 0.00203928}
          };
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {
        enabled: true,
        send: async text => {
          tgMessages.push(text);
          return {sent: true};
        },
        getStats: () => ({enabled: true, sentCount: tgMessages.length, errorCount: 0})
      }
    });

    // Seed entry metadata to verify model EV vs realized PnL ledger tracking
    daemon.entryMetaByPosition.set(pos.address, {
      pool,
      allocatedSol: pos.principalValueSol,
      modelExpectedDailyEvPct: 1.85,
      modelWidthBins: 10,
      openedAt: Date.now() - 60_000
    });

    // Heartbeat registers position & subscribes WS
    const hb = await daemon.runHeartbeatCycle();
    assert.equal(hb.ok, true);
    assert.equal(ws.subs.size, 1);
    assert.equal(closeCalls.length, 0);

    // Push WS breakdown (active_id = -511 < lowerBinId = -510)
    const t0 = Date.now();
    const breakBytes = await encodeLbPairBytes({activeId: -511, binStep: 25, mintX: new PublicKey(mintX)});
    const wsRes = await daemon.handleWsLbPairUpdate({pool, data: breakBytes, slot: 310_000_005});
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 1000, `WS breakdown must react in <1s (took ${elapsedMs}ms)`);
    assert.equal(wsRes.handled, true);
    assert.equal(wsRes.actions.length, 1);
    assert.equal(wsRes.actions[0].signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
    assert.equal(wsRes.actions[0].source, 'WEBSOCKET');
    assert.equal(closeCalls.length, 1);
    assert.equal(liqCalls.length, 1);
    assert.equal(liqCalls[0].inputMint, mintX);
    assert.ok(liqCalls[0].amountRaw >= 1200000000n);

    // Verify realized-ledger.jsonl entry
    const ledgerLines = (await readFile(daemon.ledgerPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(ledgerLines.length, 1);
    assert.equal(ledgerLines[0].event, 'STOP_LOSS_BREAKDOWN');
    assert.equal(ledgerLines[0].modelExpectedDailyEvPct, 1.85);
    assert.equal(ledgerLines[0].allocatedSol, pos.principalValueSol);
    assert.ok(ledgerLines[0].realizedSolOut > 0.85);
    assert.ok(ledgerLines[0].rentRecoveredSol > 0.059);
    assert.ok(ledgerLines[0].gasSol > 0);

    // Verify Telegram alert delivered
    assert.equal(tgMessages.length, 1);
    assert.match(tgMessages[0], /STOP-LOSS BREAKDOWN/);
    assert.match(tgMessages[0], /WEBSOCKET/);

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('WS <1s bounce harvest closes pure-SOL position immediately with ZERO Jupiter swap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-ws-harvest-'));
  try {
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x42).toBase58();
    const mintX = makePubkey(0x35).toBase58();
    const pos = makeActivePosition({
      pool,
      mintX,
      lowerBinId: -510,
      upperBinId: -501,
      activeId: -500,
      amountX: 0,
      amountXRaw: '0',
      amountY: 1.0,
      amountYRaw: '1000000000',
      feeY: 0.005,
      feeYRaw: '5000000'
    });

    const closeCalls = [];
    const liqCalls = [];
    const tgMessages = [];
    const ws = createMockWsSubscriber();

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, positions: [pos]})
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async args => {
          closeCalls.push(args);
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 25000, simulation: {ok: true, unitsConsumed: 150000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async args => { liqCalls.push(args); return {status: 'DRY_RUN_SIMULATED'}; },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {
        enabled: true,
        send: async t => { tgMessages.push(t); return {sent: true}; },
        getStats: () => ({enabled: true, sentCount: tgMessages.length, errorCount: 0})
      }
    });

    // Step 1: Manually seed activePositionsByPool with 0 fees -> dipping and bouncing with 0 fees MUST NOT churn!
    daemon.activePositionsByPool.set(pool, [{...pos, feeY: 0, feeYRaw: '0', unclaimedFeeValueSol: 0}]);

    // WS dip into range (-505) -> marks touchedRange, holds
    const dipBytes = await encodeLbPairBytes({activeId: -505, binStep: 25, mintX: new PublicKey(mintX)});
    const rDip = await daemon.handleWsLbPairUpdate({pool, data: dipBytes, slot: 310_000_010});
    assert.equal(rDip.actions.length, 0);

    // WS bounce above upperBinId with 0 earned fees -> MUST HOLD (prevents zero-fee churn!)
    const bounceBytes = await encodeLbPairBytes({activeId: -500, binStep: 25, mintX: new PublicKey(mintX)});
    const rZeroFeeBounce = await daemon.handleWsLbPairUpdate({pool, data: bounceBytes, slot: 310_000_011});
    assert.equal(rZeroFeeBounce.actions.length, 0, 'zero-fee bounce must NOT churn position');

    // Step 2: Once chain reconciler refreshes real earned fees (>= minHarvestFeeSol), bounce harvest fires with ZERO Jupiter swap!
    daemon.activePositionsByPool.set(pool, [{...pos, touchedRange: true}]);
    const rBounce = await daemon.handleWsLbPairUpdate({pool, data: bounceBytes, slot: 310_000_012});
    assert.equal(rBounce.actions.length, 1);
    assert.equal(rBounce.actions[0].signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
    assert.equal(closeCalls.length, 1);
    assert.equal(liqCalls.length, 0, 'pure-SOL bounce harvest must NEVER call Jupiter swap');
    assert.equal(rBounce.actions[0].slippageBps, 0);
    assert.ok(tgMessages.some(m => m.includes('HARVEST BOUNCE PURE SOL')));

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('inFlightPools mutex prevents race / double-close between concurrent WS events and 10s heartbeat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-mutex-'));
  try {
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x44).toBase58();
    const mintX = makePubkey(0x36).toBase58();
    const pos = makeActivePosition({
      pool,
      mintX,
      lowerBinId: -510,
      upperBinId: -501,
      activeId: -515, // already broken down!
      amountX: 500,
      amountXRaw: '500000000',
      amountY: 0
    });

    let closeCalls = 0;
    const ws = createMockWsSubscriber();

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, positions: [pos]})
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => {
          closeCalls++;
          await new Promise(r => setTimeout(r, 45));
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 25000, simulation: {ok: true, unitsConsumed: 160000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.9, chunks: [{chunkIndex: 1}]}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    daemon.activePositionsByPool.set(pool, [pos]);
    const breakBytes = await encodeLbPairBytes({activeId: -515, binStep: 25, mintX: new PublicKey(mintX)});

    // Fire 2 concurrent WS updates + 1 concurrent heartbeat simultaneously
    const [ws1, ws2, hb] = await Promise.all([
      daemon.handleWsLbPairUpdate({pool, data: breakBytes, slot: 310_000_020}),
      daemon.handleWsLbPairUpdate({pool, data: breakBytes, slot: 310_000_021}),
      daemon.runHeartbeatCycle()
    ]);

    assert.equal(closeCalls, 1, 'mutex must guarantee executeClosePosition runs exactly once');
    assert.ok(
      ws1.skipped === true || ws2.skipped === true,
      'at least one concurrent WS call must be skipped by inFlightPools mutex'
    );
    const skippedRes = ws2.skipped ? ws2 : ws1;
    assert.equal(skippedRes.reason, 'POOL_ACTION_IN_FLIGHT');
    assert.equal(hb.ok, true);

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('10s heartbeat recovers dropped WS, reclaims empty shells, liquidates residual tokens & enforces kill-switch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-hb-'));
  try {
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x46).toBase58();
    const activePos = makeActivePosition({pool, lowerBinId: -510, upperBinId: -501, activeId: -500, feeY: 0});
    const emptyShell = makeActivePosition({
      pool: makePubkey(0x47).toBase58(),
      address: makePubkey(0x48).toBase58(),
      isEmpty: true,
      amountX: 0,
      amountY: 0,
      feeX: 0,
      feeY: 0
    });
    const residualToken = {
      address: makePubkey(0x49).toBase58(),
      mint: makePubkey(0x4a).toBase58(),
      tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
      amountRaw: '250000000',
      isFrozen: false
    };

    let navSol = 10.0;
    let includeExtras = true;
    const ws = createMockWsSubscriber();
    const closedPositions = [];
    const liquidatedMints = [];
    let flattenTriggeredCount = 0;
    const tgMessages = [];

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({
          wallet,
          totalNavSol: navSol,
          positions: includeExtras ? [activePos, emptyShell] : [activePos],
          residualTokens: includeExtras ? [residualToken] : []
        })
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async args => {
          closedPositions.push(args);
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 20000, simulation: {ok: true, unitsConsumed: 100000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async args => {
          liquidatedMints.push(args.inputMint);
          return {status: 'DRY_RUN_SIMULATED', totalOutSol: 0.12, ataCloseResult: {expectedRentRefundSol: 0.00203928}};
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      emergencyFlatten: async () => {
        flattenTriggeredCount++;
        return {mode: 'DRY_RUN', finalNavSol: navSol, summary: {positionsProcessed: 1}};
      },
      telegram: {
        enabled: true,
        send: async t => { tgMessages.push(t); return {sent: true}; },
        getStats: () => ({enabled: true, sentCount: tgMessages.length, errorCount: 0})
      }
    });

    // Cycle 1: subscribes WS, reclaims empty shell, liquidates residual token
    const c1 = await daemon.runHeartbeatCycle();
    assert.equal(c1.ok, true);
    assert.equal(ws.subs.size, 1);
    assert.equal(closedPositions.length, 1);
    assert.equal(closedPositions[0].isEmpty, true);
    assert.deepEqual(liquidatedMints, [residualToken.mint]);

    // Simulate WS drop -> Cycle 2 must reconnect WS
    includeExtras = false;
    ws.setConnected(false);
    const c2 = await daemon.runHeartbeatCycle();
    assert.equal(c2.ok, true);
    assert.equal(c2.wsSync.reconnected, 1);
    assert.equal(c2.wsSync.subscribed, 1);
    ws.setConnected(true);

    // Cycle 3: NAV drops 3.5% (10.0 -> 9.65 SOL) -> triggers kill-switch + emergencyFlatten + .killswitch + ledger + TG
    navSol = 9.65;
    const c3 = await daemon.runHeartbeatCycle();
    assert.equal(c3.ok, false);
    assert.equal(c3.haltedByKillSwitch, true);
    assert.equal(c3.newlyTriggeredKillSwitch, true);
    assert.equal(flattenTriggeredCount, 1);
    assert.ok(tgMessages.some(m => m.includes('KILL-SWITCH TRIGGERED')));

    const ksStat = await stat(daemon.riskGuard.killSwitchPath);
    assert.ok(ksStat.isFile());

    const ledgerLines = (await readFile(daemon.ledgerPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.ok(ledgerLines.some(r => r.event === 'EMPTY_SHELL_RECLAIM'));
    assert.ok(ledgerLines.some(r => r.event === 'RESIDUAL_LIQUIDATION'));
    assert.ok(ledgerLines.some(r => r.event === 'KILLSWITCH_FLATTEN'));

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('createTelegramNotifier sends non-blocking POST, no-ops unconfigured, and redacts token on errors', async () => {
  const noopTg = createTelegramNotifier({botToken: '', chatId: ''});
  assert.equal(noopTg.enabled, false);
  assert.deepEqual(await noopTg.send('hello'), {sent: false, skipped: true});

  const requests = [];
  const okTg = createTelegramNotifier({
    botToken: '123456:SECRET_TOKEN_XYZ',
    chatId: '-100999',
    fetcher: async (url, init) => {
      requests.push({url, body: JSON.parse(init.body)});
      return {ok: true, status: 200};
    }
  });
  const resOk = await okTg.send('Test alert');
  assert.equal(resOk.sent, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.telegram.org/bot123456:SECRET_TOKEN_XYZ/sendMessage');
  assert.equal(requests[0].body.chat_id, '-100999');
  assert.equal(requests[0].body.text, 'Test alert');

  // Error path never throws and redacts token
  const errors = [];
  const failTg = createTelegramNotifier({
    botToken: '123456:SECRET_TOKEN_XYZ',
    chatId: '-100999',
    fetcher: async () => {
      throw new Error('fetch failed for https://api.telegram.org/bot123456:SECRET_TOKEN_XYZ/sendMessage');
    },
    onError: e => errors.push(e.message)
  });
  const resFail = await failTg.send('Should not crash');
  assert.equal(resFail.sent, false);
  assert.ok(!resFail.error.includes('SECRET_TOKEN_XYZ'), 'error must redact bot token');
  assert.ok(!errors[0].includes('SECRET_TOKEN_XYZ'), 'onError must redact bot token');
});

test('P0-1: WS <1s breakdown on pure-SOL position (stale amountXRaw=0) still runs Jupiter liquidation without double-counting PnL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-p01-'));
  try {
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x61).toBase58();
    const mintX = makePubkey(0x62).toBase58();
    // Pre-sweep heartbeat saw 100% pure SOL (amountXRaw='0', amountY=1.0)
    const pos = makeActivePosition({
      pool,
      mintX,
      lowerBinId: -510,
      upperBinId: -501,
      activeId: -500,
      amountX: 0,
      amountXRaw: '0',
      amountY: 1.0,
      amountYRaw: '1000000000',
      feeX: 0,
      feeY: 0
    });

    const liqCalls = [];
    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      wsSubscriber: createMockWsSubscriber(),
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, positions: [pos]})
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => ({
          status: 'DRY_RUN_SIMULATED',
          broadcasted: false,
          priorityMicroLamports: 20000,
          simulation: {ok: true, unitsConsumed: 150000}
        })
      },
      liquidator: {
        liquidateTokenToSol: async args => {
          liqCalls.push(args);
          return {status: 'DRY_RUN_SIMULATED', totalOutSol: 0.94, chunks: [{chunkIndex: 1}], ataCloseResult: {expectedRentRefundSol: 0.00203928}};
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    await daemon.runHeartbeatCycle();
    const breakBytes = await encodeLbPairBytes({activeId: -515, binStep: 25, mintX: new PublicKey(mintX)});
    const wsRes = await daemon.handleWsLbPairUpdate({pool, data: breakBytes, slot: 310_000_050});

    assert.equal(liqCalls.length, 1, 'Jupiter liquidation MUST run even when pre-sweep amountXRaw was 0');
    assert.ok(liqCalls[0].amountRaw > 0n);
    assert.equal(wsRes.actions[0].realizedSolOut, 0.94, 'realizedSolOut must NOT double-count stale amountY + solFromJup');
    assert.ok(wsRes.actions[0].realizedPnlSol < 0, 'breakdown swap loss must produce negative realized PnL');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P0-3/P0-4/P1-1/P1-2: kill-switch crash retry, heartbeat single-flight & stop drain, WS >60s breaker, stale slot drop & persistent entry-meta SL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-p034-'));
  try {
    let now = 1_700_000_000_000;
    const wallet = Keypair.generate().publicKey.toBase58();
    const pool = makePubkey(0x63).toBase58();
    const mintX = makePubkey(0x64).toBase58();
    const pos = makeActivePosition({
      pool,
      mintX,
      lowerBinId: -510,
      upperBinId: -501,
      activeId: -505,
      amountX: 0,
      amountXRaw: '0',
      amountY: 0.90, // -10% vs persisted allocatedSol=1.0 -> triggers SOL_STOP_LOSS_PCT (-4.5%)!
      amountYRaw: '900000000',
      feeY: 0
    });
    // Strip in-memory allocatedSol from snapshot to prove P1-2 reads it from persisted entry-meta.json!
    delete pos.allocatedSol;

    // 1) Pre-persist entry-meta.json from "previous process before restart"
    const ws = createMockWsSubscriber();
    let reconnectCount = 0;
    ws.reconnect = async () => { reconnectCount++; };

    let unpricedMints = [mintX]; // Known traded mintX is unpriced -> should defer drawdown!
    let closeCalls = 0;
    let flattenCalls = 0;
    let slowReconcile = false;

    const daemon1 = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      nowFn: () => now,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => {
          if (slowReconcile) await new Promise(r => setTimeout(r, 40));
          return {
            ...makeSnapshot({wallet, totalNavSol: 5.0, positions: [pos]}),
            unpricedResidualMints: unpricedMints
          };
        }
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => {
          closeCalls++;
          await new Promise(r => setTimeout(r, 30));
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 20000, simulation: {ok: true, unitsConsumed: 150000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.1, chunks: [{chunkIndex: 1}]}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      emergencyFlatten: async () => {
        flattenCalls++;
        return {mode: 'DRY_RUN', allFlattenedOk: flattenCalls >= 2, finalNavSol: 4.5, summary: {positionsProcessed: 1}};
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Persist entryMeta with allocatedSol=1.0 -> verify 0600 permissions and restart recovery
    daemon1.entryMetaByPosition.set(pos.address, {
      pool,
      mintX,
      allocatedSol: 1.0,
      modelExpectedDailyEvPct: 2.1,
      modelWidthBins: 10,
      touchedRange: false,
      openedAt: now
    });
    await daemon1.persistEntryMeta();
    if (process.platform !== 'win32') {
      const st = await stat(daemon1.entryMetaPath);
      assert.equal(st.mode & 0o777, 0o600, 'entry-meta.json must have 0600 permissions');
    }

    // P0-4: Single-flight heartbeat + unpricedResidualMints defers drawdown
    slowReconcile = true;
    const [hb1, hb2] = await Promise.all([daemon1.runHeartbeatCycle(), daemon1.runHeartbeatCycle()]);
    assert.equal(hb2.skipped, true);
    assert.equal(hb2.reason, 'HEARTBEAT_CYCLE_IN_FLIGHT');
    assert.equal(hb1.drawdown.deferred, true);
    assert.equal(hb1.drawdown.deferReason, 'UNPRICED_KNOWN_TRADED_MINT');
    // P1-2: Because entry-meta had allocatedSol=1.0 and pos.amountY=0.90 (-10% <= -4.5%), SOL_STOP_LOSS_PCT fired!
    assert.equal(closeCalls, 1);

    // P1-1: Regressive WS slot is dropped, and WS disconnect >60s trips circuit breaker despite healthy HTTP RPC
    slowReconcile = false;
    unpricedMints = [];
    const safePos = makeActivePosition({pool, mintX, lowerBinId: -510, upperBinId: -501, activeId: -500, amountY: 1.0, feeY: 0});
    const daemon2 = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      nowFn: () => now,
      wsSubscriber: ws,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, positions: [safePos]})
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => ({status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 20000, simulation: {ok: true, unitsConsumed: 150000}})
      },
      liquidator: {
        liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.1, chunks: [{chunkIndex: 1}]}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      emergencyFlatten: async () => {
        flattenCalls++;
        return {mode: 'DRY_RUN', allFlattenedOk: true, finalNavSol: 4.5, summary: {positionsProcessed: 1}};
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    await daemon2.runHeartbeatCycle();
    const bytes1 = await encodeLbPairBytes({activeId: -500, binStep: 25, mintX: new PublicKey(mintX)});
    await daemon2.handleWsLbPairUpdate({pool, data: bytes1, slot: 500});
    const staleRes = await daemon2.handleWsLbPairUpdate({pool, data: bytes1, slot: 499});
    assert.equal(staleRes.handled, false);
    assert.equal(staleRes.reason, 'STALE_WS_SLOT');

    // Simulate WS disconnected for 65s while HTTP reconcileWallet still succeeds
    ws.setConnected(false);
    await daemon2.runHeartbeatCycle();
    assert.ok(reconnectCount >= 1, 'WS reconnect() must be called on disconnect');
    now += 65_000;
    await daemon2.runHeartbeatCycle();
    assert.equal(daemon2.riskGuard.getStatus().rpcDisconnectPaused, true, 'WS disconnect >60s must trip circuit breaker even when HTTP RPC succeeds');

    // P0-3: Trigger kill-switch with partial failure, then verify next heartbeat retries flatten while positions remain!
    ws.setConnected(true);
    await daemon2.riskGuard.triggerKillSwitch({
      reason: 'MANUAL_TEST_KILLSWITCH',
      drawdownPct: 4.0,
      referenceNavSol: 5.0,
      currentNavSol: 4.8
    });
    const prevFlattenCalls = flattenCalls;
    const ksRetryCycle = await daemon2.runHeartbeatCycle();
    assert.equal(ksRetryCycle.haltedByKillSwitch, true);
    assert.ok(flattenCalls > prevFlattenCalls, 'kill-switch heartbeat MUST retry emergencyFlatten while positions remain');

    await daemon1.stop();
    await daemon2.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P0-2: createDefaultMeteoraCandidateFetcher queries dlmm.datapi.meteora.ag/pools, parses payload.data & admits WBTC/SOL and STONK/SOL', async () => {
  const requestedUrls = [];
  const fetchCandidates = createDefaultMeteoraCandidateFetcher({
    maxCandidates: 4,
    fetcher: async url => {
      requestedUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              address: makePubkey(0x71).toBase58(),
              token_x: {address: makePubkey(0x72).toBase58(), symbol: 'STONK', decimals: 6, holders: 12000, market_cap: 15_000_000},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 57.4},
              tvl: 120_000,
              volume: {'24h': 500_000},
              fees: {'24h': 1200, '30m': 30},
              pool_config: {bin_step: 25, base_fee_pct: 0.25},
              dynamic_fee_pct: 0.1
            },
            {
              address: makePubkey(0x75).toBase58(),
              token_x: {address: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', symbol: 'WBTC', decimals: 8, holders: 25000, market_cap: 1e11},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 57.4},
              tvl: 800_000,
              volume: {'24h': 2_000_000},
              fees: {'24h': 2400, '30m': 60},
              pool_config: {bin_step: 10, base_fee_pct: 0.1},
              dynamic_fee_pct: 0.05
            },
            {
              address: makePubkey(0x73).toBase58(),
              token_x: {address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', decimals: 6, holders: 999999, market_cap: 1e10},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 57.4},
              tvl: 5_000_000,
              volume: {'24h': 10_000_000},
              fees: {'24h': 5000},
              pool_config: {bin_step: 10, base_fee_pct: 0.1}
            }
          ]
        })
      };
    }
  });

  const cands = await fetchCandidates();
  assert.ok(requestedUrls[0].startsWith('https://dlmm.datapi.meteora.ag/pools?'));
  assert.ok(requestedUrls[0].includes(`query=${WSOL_MINT}`));
  assert.equal(cands.length, 2);
  assert.deepEqual(cands.map(c => c.symbolX).sort(), ['STONK', 'WBTC']);
  const stonkCand = cands.find(c => c.symbolX === 'STONK');
  assert.equal(stonkCand.solUsd, 57.4, 'P1-3: candidate fetcher must preserve live solUsd from token_y.price');
});

test('Round 2 P0-1 & P0-2: resolveMarketSnapshot calls fetchLiveSnapshot (not fetchPool), and spam airdrop token never disables 3% kill-switch or trips tx breaker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r2-'));
  try {
    let now = 1_700_000_000_000;
    const wallet = Keypair.generate().publicKey.toBase58();
    const candPool = makePubkey(0x81).toBase58();
    const spamMint = makePubkey(0x82).toBase58();
    const spamAta = makePubkey(0x83).toBase58();

    const fetchLiveCalls = [];
    const primedPools = [];
    let liqAttempts = 0;
    let navSol = 10.0;
    let flattenCalls = 0;

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      heartbeatMs: 10_000,
      nowFn: () => now,
      wsSubscriber: createMockWsSubscriber(),
      fetchCandidates: async () => [{
        pool: candPool,
        symbolX: 'STONK',
        mintX: makePubkey(0x84).toBase58(),
        mintY: WSOL_MINT,
        tvl: 120_000,
        vol24h: 500_000,
        fees24h: 1200,
        binStep: 25,
        holders: 12000,
        marketCap: 15_000_000
      }],
      marketFetcher: {
        primePoolHint: (pool, info) => primedPools.push({pool, info}),
        fetchLiveSnapshot: async (pool, opts) => {
          fetchLiveCalls.push({pool, opts});
          return null;
        }
      },
      reconciler: {
        reconcileWallet: async () => ({
          ...makeSnapshot({
            wallet,
            totalNavSol: navSol,
            spendableLiquidSol: navSol,
            positions: [],
            residualTokens: [{
              address: spamAta,
              mint: spamMint,
              tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
              amountRaw: '1000000',
              isFrozen: false
            }]
          }),
          unpricedResidualMints: [spamMint]
        })
      },
      liquidator: {
        liquidateTokenToSol: async () => {
          liqAttempts++;
          return {status: 'ABORTED', rejectCode: 'JUPITER_ROUTE_UNAVAILABLE', reason: 'no route', chunks: []};
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      emergencyFlatten: async () => {
        flattenCalls++;
        return {mode: 'DRY_RUN', allFlattenedOk: true, finalNavSol: navSol, summary: {positionsProcessed: 0}};
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Run 4 consecutive heartbeats with unpriced unroutable spam airdrop token present
    for (let i = 0; i < 4; i++) {
      now += 10_000;
      const res = await daemon.runHeartbeatCycle();
      assert.equal(res.ok, true);
      assert.equal(res.drawdown.deferred, undefined, 'spam airdrop token must NEVER defer daily drawdown');
    }

    // Verify P0-1: fetchLiveSnapshot called with maxAgeMs <= 4000 (not non-existent fetchPool)
    assert.ok(fetchLiveCalls.length >= 1);
    assert.equal(fetchLiveCalls[0].pool, candPool);
    assert.ok(fetchLiveCalls[0].opts.maxAgeMs <= 4000);
    assert.equal(primedPools[0].pool, candPool);

    // Verify P0-2: spam mint was tried ONCE then quarantined, and tx-failure breaker was NOT tripped!
    assert.equal(liqAttempts, 1, 'spam mint must be quarantined after 1st unroutable abort');
    assert.ok(daemon.quarantinedResidualMints.has(spamMint));
    assert.equal(daemon.riskGuard.getStatus().txFailurePaused, false, 'spam airdrop must NEVER trip CIRCUIT_BREAKER_TX_FAILURES');

    // Verify P0-2: 3.5% NAV drop STILL triggers kill-switch despite unpriced spam airdrop token!
    navSol = 9.65;
    now += 10_000;
    const ddTrip = await daemon.runHeartbeatCycle();
    assert.equal(ddTrip.haltedByKillSwitch, true);
    assert.equal(ddTrip.newlyTriggeredKillSwitch, true);
    assert.equal(flattenCalls, 1);

    // Next heartbeat under active .killswitch must NOT loop retrying flatten for quarantined spam mint
    now += 10_000;
    const postKs = await daemon.runHeartbeatCycle();
    assert.equal(postKs.haltedByKillSwitch, true);
    assert.equal(flattenCalls, 1, 'quarantined spam mint must NOT cause infinite flatten retries under .killswitch');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});


test('P0-2/P0-3/P1-4/P1-5/P2-1: live open registers activePositionsByPool before WS sync, failed live open unlinks keyfile, in-range live exit uses chain SOL delta + minContextSlot, and WS CONNECTING grace prevents teardown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-audit-fixes-'));
  try {
    const walletKp = Keypair.generate();
    const wallet = walletKp.publicKey.toBase58();
    const pool = makePubkey(0x91).toBase58();
    const mintX = makePubkey(0x92).toBase58();
    const posPubkey = makePubkey(0x93).toBase58();
    const failedKeyFile = join(dir, 'failed-live-open.json');
    await writeFile(failedKeyFile, '{"secretKey":[]}\n', {mode: 0o600});

    const ws = createMockWsSubscriber();
    let reconnectCalls = 0;
    let isConnectingFlag = true;
    ws.isConnecting = () => isConnectingFlag;
    ws.reconnect = async () => { reconnectCalls++; };

    const reconcileCalls = [];
    let openAttempt = 0;
    let exitDone = false;
    let closeCalls = 0;
    let liqCalls = 0;

    // Pre-exit wallet has 4.000 SOL spendable; after in-range stop-loss exit + Jupiter liquidation,
    // wallet receives 0.920 SOL proceeds + 0.0574 SOL pos rent + 0.00203928 SOL ATA rent = 4.97943928 SOL!
    // (Stale position.amountY was 1.0 SOL and Jupiter out was 0.45 SOL -> naive sum would double-count 1.45 SOL!)
    const preExitSpendable = 4.0;
    const postExitSpendable = 4.0 + 0.92 + 0.05740608 + 0.00203928;

    const daemon = createLiveDaemon({
      walletKeypair: walletKp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      wsSubscriber: ws,
      fetchCandidates: async () => [{
        pool,
        mintX,
        mintY: WSOL_MINT,
        symbolX: 'STONK',
        tvl: 165000,
        vol24h: 1200000,
        fees24h: 2400,
        binStep: 25,
        holders: 24000,
        marketCap: 22000000,
        solUsd: 57.4
      }],
      fetchMarket: async () => ({
        pool,
        slot: 400_000_000,
        receivedAt: Date.now(),
        mintX,
        mintY: WSOL_MINT,
        vaultX: makePubkey(0x94).toBase58(),
        vaultY: makePubkey(0x95).toBase58(),
        tokenProgramX: TOKEN_PROGRAM_ID.toBase58(),
        tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
        decimalsX: 6,
        decimalsY: 9,
        binStep: 25,
        activeId: -500,
        activePrice: q64ToHumanPrice(K.qPrice(-500, 25n).toString(), 6, 9),
        binMap: new Map()
      }),
      policyEngine: {
        evaluatePool: ({position, market}) => {
          if (!position) {
            return {
              signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
              plan: {
                pool,
                mintX,
                mintY: WSOL_MINT,
                lowerBinId: -510,
                upperBinId: -501,
                binCount: 10,
                amountX: 0,
                amountXRaw: '0',
                amountYSol: 1.0,
                amountYRaw: '1000000000'
              },
              ev: {netEvDailyPct: 2.5}
            };
          }
          // In-range STRESS_DUMP breakdown at activeId = -505 (between -510 and -501!)
          if (market.activeId <= -505) {
            return {
              signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN,
              trigger: 'STRESS_DUMP',
              reason: 'in-range stress dump'
            };
          }
          return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
        }
      },
      reconciler: {
        reconcileWallet: async (_w, opts = {}) => {
          reconcileCalls.push(opts);
          if (opts.minContextSlot >= 400_000_100) {
            // Post-close / post-liquidation snapshot
            return makeSnapshot({
              wallet,
              slot: opts.minContextSlot + 1,
              totalNavSol: postExitSpendable,
              spendableLiquidSol: postExitSpendable,
              positions: [],
              residualTokens: exitDone ? [] : [{
                address: makePubkey(0x96).toBase58(),
                mint: mintX,
                tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
                amountRaw: '500000000',
                amount: 500,
                isFrozen: false
              }]
            });
          }
          return makeSnapshot({
            wallet,
            slot: 400_000_000,
            totalNavSol: 5.0,
            spendableLiquidSol: preExitSpendable,
            positions: []
          });
        }
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async () => {
          openAttempt++;
          if (openAttempt === 1) {
            // Simulate failed LIVE open -> MUST unlink failedKeyFile (P1-5)!
            return {
              status: 'SIMULATION_FAILED',
              broadcasted: false,
              alreadyOnChain: false,
              positionPubkey: makePubkey(0x99).toBase58(),
              positionKeyFile: failedKeyFile,
              simulation: {ok: false, err: {InstructionError: [4, {Custom: 3007}]}}
            };
          }
          return {
            status: 'CONFIRMED',
            broadcasted: true,
            signature: 'sig-open-live',
            slot: 400_000_010,
            positionPubkey: posPubkey,
            positionKeyFile: null,
            priorityMicroLamports: 25000,
            simulation: {ok: true, unitsConsumed: 190000}
          };
        },
        executeClosePosition: async () => {
          closeCalls++;
          return {
            status: 'CONFIRMED',
            broadcasted: true,
            signature: 'sig-close-live',
            slot: 400_000_100,
            priorityMicroLamports: 25000,
            simulation: {ok: true, unitsConsumed: 160000}
          };
        }
      },
      liquidator: {
        liquidateTokenToSol: async () => {
          liqCalls++;
          exitDone = true;
          return {
            status: 'CONFIRMED',
            broadcasted: true,
            totalOutSol: 0.45,
            maxConfirmedSlot: 400_000_105,
            chunks: [{chunkIndex: 1}],
            ataCloseResult: {status: 'CONFIRMED', expectedRentRefundSol: 0.00203928}
          };
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Heartbeat 1: LIVE open fails simulation -> P1-5 MUST unlink failedKeyFile!
    await daemon.runHeartbeatCycle();
    await assert.rejects(() => stat(failedKeyFile), {code: 'ENOENT'});

    // Heartbeat 2: LIVE open CONFIRMED -> P0-3 MUST immediately register activePositionsByPool & subscribe WS!
    // Also set ws.setConnected(false) while isConnectingFlag=true -> P2-1 MUST NOT tear down connecting handshake!
    ws.setConnected(false);
    isConnectingFlag = true;
    await daemon.runHeartbeatCycle();
    assert.equal(daemon.activePositionsByPool.get(pool)?.length, 1, 'P0-3: live open must immediately register activePositionsByPool');
    assert.equal(daemon.activePositionsByPool.get(pool)[0].address, posPubkey);
    assert.equal(ws.subs.size, 1, 'P0-3: WS must subscribe immediately after live open before next heartbeat');
    assert.equal(reconnectCalls, 0, 'P2-1: CONNECTING WS handshake must NOT be torn down');

    // Immediately push an in-range WS breakdown (-505) BEFORE any next heartbeat -> P0-3 + P0-2 + P1-4!
    const inRangeDumpBytes = await encodeLbPairBytes({activeId: -505, binStep: 25, mintX: new PublicKey(mintX)});
    const wsExit = await daemon.handleWsLbPairUpdate({pool, data: inRangeDumpBytes, slot: 400_000_050});
    assert.equal(wsExit.handled, true);
    assert.equal(wsExit.actions.length, 1);
    assert.equal(closeCalls, 1);
    assert.equal(liqCalls, 1);

    // P0-2: verify post-close reconcileWallet received minContextSlot & expectedAbsentPositions
    const postCloseCall = reconcileCalls.find(c => c.minContextSlot === 400_000_100);
    assert.ok(postCloseCall, 'P0-2: post-close reconcileWallet must pass minContextSlot=closeReceipt.slot');
    assert.deepEqual(postCloseCall.expectedAbsentPositions, [posPubkey]);

    // P1-4: verify exact chain-reconciled realizedSolOut = 0.92 (NOT double-counted 1.0 + 0.45 = 1.45!)
    assert.ok(Math.abs(wsExit.actions[0].realizedSolOut - 0.92) < 1e-6, `P1-4: expected exact chain delta 0.92 SOL, got ${wsExit.actions[0].realizedSolOut}`);
    assert.ok(Math.abs(wsExit.actions[0].realizedPnlSol - (-0.08)) < 1e-6, `P1-4: expected realizedPnlSol -0.08 SOL, got ${wsExit.actions[0].realizedPnlSol}`);

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P1-2, P1-5 & P2-2: knownPools sub-lamport dust quarantined without tripping breaker/killswitch storm, fresh pre-exit spendable SOL fixes WS PnL after open, and low nativeSol auto-unwraps WSOL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r3-'));
  try {
    let now = 1_700_000_000_000;
    const walletKp = Keypair.generate();
    const wallet = walletKp.publicKey.toBase58();
    const pool = makePubkey(0xa1).toBase58();
    const knownMint = makePubkey(0xa2).toBase58();
    const knownMintLowDust = makePubkey(0xa3).toBase58();
    const posPubkey = makePubkey(0xa4).toBase58();

    const ws = createMockWsSubscriber();
    let onChainNativeSol = 0.09; // < positionRentSol (0.0574) + reserveGasSol*1.5 (0.12) = 0.1774!
    let onChainWsolSol = 1.91; // > 0.1 WSOL -> triggers P2-2 auto-unwrap!
    let unwrapCalls = 0;
    let liqDustCalls = 0;
    let flattenCalls = 0;
    let opened = false;
    let closed = false;

    const daemon = createLiveDaemon({
      walletKeypair: walletKp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => now,
      wsSubscriber: ws,
      fetchCandidates: async () => opened ? [] : [{
        pool,
        mintX: knownMint,
        mintY: WSOL_MINT,
        symbolX: 'STONK',
        tvl: 165000,
        vol24h: 1200000,
        fees24h: 2400,
        binStep: 25,
        holders: 24000,
        marketCap: 22000000,
        solUsd: 57.4
      }],
      fetchMarket: async () => ({
        pool,
        slot: 500_000_000,
        receivedAt: now,
        mintX: knownMint,
        mintY: WSOL_MINT,
        vaultX: makePubkey(0xa5).toBase58(),
        vaultY: makePubkey(0xa6).toBase58(),
        tokenProgramX: TOKEN_PROGRAM_ID.toBase58(),
        tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
        decimalsX: 6,
        decimalsY: 9,
        binStep: 25,
        activeId: -500,
        activePrice: q64ToHumanPrice(K.qPrice(-500, 25n).toString(), 6, 9),
        binMap: new Map()
      }),
      policyEngine: {
        evaluatePool: ({position, market}) => {
          if (!position) {
            return {
              signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
              plan: {
                pool,
                mintX: knownMint,
                mintY: WSOL_MINT,
                lowerBinId: -510,
                upperBinId: -501,
                binCount: 10,
                amountX: 0,
                amountXRaw: '0',
                amountYSol: 1.0,
                amountYRaw: '1000000000'
              },
              ev: {netEvDailyPct: 2.2}
            };
          }
          if (market.activeId > position.upperBinId) {
            return {
              signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL,
              trigger: 'BOUNCE_PURE_SOL_LOCK',
              reason: 'bounce harvest'
            };
          }
          return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
        }
      },
      reconciler: {
        reconcileWallet: async () => {
          const spendable = onChainNativeSol + onChainWsolSol;
          return {
            ...makeSnapshot({
              wallet,
              slot: closed ? 500_000_200 : (opened ? 500_000_020 : 500_000_000),
              totalNavSol: opened && !closed ? spendable + 1.05740608 : spendable,
              spendableLiquidSol: spendable,
              positions: [],
              residualTokens: [
                // Sub-lamport dust (< 0.00005 SOL) on a KNOWN traded mint!
                {
                  address: makePubkey(0xa7).toBase58(),
                  mint: knownMint,
                  tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
                  amountRaw: '5',
                  amount: 0.000005,
                  priceSol: 0.001,
                  valueSol: 0.000000005,
                  isFrozen: false
                },
                // Unroutable <0.0005 SOL dust on another known mint
                {
                  address: makePubkey(0xa8).toBase58(),
                  mint: knownMintLowDust,
                  tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
                  amountRaw: '200',
                  amount: 0.0002,
                  priceSol: 0.001,
                  valueSol: 0.0002,
                  isFrozen: false
                }
              ]
            }),
            nativeSol: onChainNativeSol,
            nativeSolLamports: String(Math.round(onChainNativeSol * 1e9)),
            wsolSol: onChainWsolSol,
            wsolLamports: String(Math.round(onChainWsolSol * 1e9))
          };
        },
        fetchWalletSpendableSol: async () => ({
          slot: closed ? 500_000_200 : (opened ? 500_000_020 : 500_000_000),
          nativeSol: onChainNativeSol,
          nativeSolLamports: String(Math.round(onChainNativeSol * 1e9)),
          wsolSol: onChainWsolSol,
          wsolLamports: String(Math.round(onChainWsolSol * 1e9)),
          spendableLiquidSol: onChainNativeSol + onChainWsolSol
        })
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async () => {
          opened = true;
          // Opening 1.0 SOL + 0.05740608 SOL rent drops spendable SOL from 2.00 to 0.94259392!
          onChainNativeSol -= (1.0 + 0.05740608);
          return {
            status: 'CONFIRMED',
            broadcasted: true,
            signature: 'sig-open-r3',
            slot: 500_000_020,
            positionPubkey: posPubkey,
            priorityMicroLamports: 20000,
            simulation: {ok: true, unitsConsumed: 180000}
          };
        },
        executeClosePosition: async () => {
          closed = true;
          // Closing returns 1.004 SOL principal+fees + 0.05740608 SOL rent (so net realizedSolOut = 1.004 SOL, PnL = +0.004 SOL!)
          onChainNativeSol += 0.05740608;
          onChainWsolSol += 1.004;
          return {
            status: 'CONFIRMED',
            broadcasted: true,
            signature: 'sig-close-r3',
            slot: 500_000_190,
            priorityMicroLamports: 20000,
            simulation: {ok: true, unitsConsumed: 160000}
          };
        }
      },
      liquidator: {
        liquidateTokenToSol: async ({inputMint}) => {
          liqDustCalls++;
          return {status: 'ABORTED', rejectCode: 'JUPITER_ROUTE_UNAVAILABLE', inputMint, chunks: []};
        },
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0}),
        unwrapWsolAta: async () => {
          unwrapCalls++;
          onChainNativeSol += onChainWsolSol;
          onChainWsolSol = 0;
          return {status: 'CONFIRMED', broadcasted: true, batches: [{slot: 500_000_010}]};
        }
      },
      emergencyFlatten: async () => {
        flattenCalls++;
        return {mode: 'LIVE_EXECUTE', allFlattenedOk: true, finalNavSol: 2.0, summary: {positionsProcessed: 0}};
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Register both dust mints as KNOWN traded pools via entryMetaByPosition
    daemon.entryMetaByPosition.set('hist-1', {pool, mintX: knownMint, allocatedSol: 1.0});
    daemon.entryMetaByPosition.set('hist-2', {pool: makePubkey(0xa9).toBase58(), mintX: knownMintLowDust, allocatedSol: 1.0});

    // Heartbeat 1:
    // - P1-2: skips <0.00005 SOL sub-lamport dust directly, tries 0.0002 SOL dust once & quarantines without tripping tx breaker
    // - P2-2: auto-unwraps WSOL (0.09 nativeSol + 1.91 WSOL -> 2.00 nativeSol), refreshing snapshot so Step 6 open succeeds!
    // - Step 6: opens 1.0 SOL position, refreshing lastSnapshot to ~0.9426 SOL!
    const hb1 = await daemon.runHeartbeatCycle();
    assert.equal(hb1.ok, true);
    assert.equal(unwrapCalls, 1, 'P2-2: low nativeSol with >0.1 WSOL must trigger unwrapWsolAta');
    assert.equal(hb1.wsolUnwrapResult?.status, 'CONFIRMED');
    assert.equal(liqDustCalls, 1, 'P1-2: sub-lamport (<0.00005 SOL) dust must be skipped immediately; 0.0002 SOL unroutable dust quarantined after 1st abort');
    assert.ok(daemon.quarantinedResidualMints.has(knownMint));
    assert.ok(daemon.quarantinedResidualMints.has(knownMintLowDust));
    assert.equal(daemon.riskGuard.getStatus().txFailurePaused, false, 'P1-2: knownPools dust must NEVER trip tx failure breaker');
    assert.equal(daemon.riskGuard.getStatus().consecutiveTxFailures, 0);

    // Immediate WS bounce exit in the SAME 10s heartbeat window -> P1-5 MUST compute +0.004 SOL PnL (NOT 0.000000 SOL / -100%)!
    const bounceBytes = await encodeLbPairBytes({activeId: -500, binStep: 25, mintX: new PublicKey(knownMint)});
    const wsExit = await daemon.handleWsLbPairUpdate({pool, data: bounceBytes, slot: 500_000_050});
    assert.equal(wsExit.actions.length, 1);
    assert.ok(Math.abs(wsExit.actions[0].realizedSolOut - 1.004) < 1e-6, `P1-5: expected realizedSolOut=1.004, got ${wsExit.actions[0].realizedSolOut}`);
    assert.ok(Math.abs(wsExit.actions[0].realizedPnlSol - 0.004) < 1e-6, `P1-5: expected realizedPnlSol=+0.004, got ${wsExit.actions[0].realizedPnlSol}`);

    // P1-2 under active .killswitch: quarantined/dust knownPools mints MUST NOT trigger infinite retryKillSwitchFlatten storm!
    await daemon.riskGuard.triggerKillSwitch({
      reason: 'TEST_DUST_KS',
      drawdownPct: 4.0,
      referenceNavSol: 2.0,
      currentNavSol: 1.9
    });
    const flattenAfterTrigger = flattenCalls;
    now += 10_000;
    const ksHb = await daemon.runHeartbeatCycle();
    assert.equal(ksHb.haltedByKillSwitch, true);
    assert.equal(flattenCalls, flattenAfterTrigger, 'P1-2: quarantined/dust knownPools mints must NEVER loop retryKillSwitchFlatten under .killswitch');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});


test('P1-2, P1-3, P2-1 & P2-2: queued mint lock on exit, per-mintX entry dedup, active ATA protection, bounce feeX/ATA rent accounting, candidate field mapping, and non-SOL quote skip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-p123-'));
  try {
    const walletKp = Keypair.generate();
    const wallet = walletKp.publicKey.toBase58();
    const poolA = makePubkey(0xb1).toBase58();
    const poolB = makePubkey(0xb2).toBase58();
    const poolNonSol = makePubkey(0xb3).toBase58();
    const sharedMintX = makePubkey(0xb4).toBase58();
    const staleEmptyMint = makePubkey(0xb5).toBase58();
    const usdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const posA = makePubkey(0xb6).toBase58();
    const posNonSol = makePubkey(0xb7).toBase58();
    const activeEmptyAtaAddr = makePubkey(0xb8).toBase58();
    const staleEmptyAtaAddr = makePubkey(0xb9).toBase58();

    // 1. P2-1: createDefaultMeteoraCandidateFetcher maps currentPrice, decimalsX, baseFeePct, dynFeePct
    const candFetcher = createDefaultMeteoraCandidateFetcher({
      fetcher: async () => new Response(JSON.stringify({
        data: [{
          address: poolA,
          current_price: 0.0042,
          token_x: {address: sharedMintX, symbol: 'STONK', decimals: 8, holders: 20000, market_cap: 20e6},
          token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 150},
          tvl: 180000,
          volume: {'24h': 1500000},
          fees: {'24h': 3000},
          bin_step: 20,
          base_fee_pct: 0.2,
          dynamic_fee_pct: 0.05
        }]
      }), {status: 200})
    });
    const fetchedCands = await candFetcher();
    assert.equal(fetchedCands.length, 1);
    assert.equal(fetchedCands[0].currentPrice, 0.0042);
    assert.equal(fetchedCands[0].decimalsX, 8);
    assert.equal(fetchedCands[0].baseFeePct, 0.2);
    assert.equal(fetchedCands[0].dynFeePct, 0.25);

    // 2. P1-3 (active ATA protection + tokenXAtaExists), P1-2 (per-mintX dedup), P2-2 (skip quoteIsSol===false)
    const closedEmptyAtas = [];
    const openCalls = [];
    const logs = [];
    const ws = createMockWsSubscriber();
    let stage = 'OPEN_DEDUP';

    const daemon = createLiveDaemon({
      walletKeypair: walletKp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      wsSubscriber: ws,
      onLog: (lvl, msg) => logs.push(`[${lvl}] ${msg}`),
      fetchCandidates: async () => stage === 'OPEN_DEDUP' ? [
        {pool: poolA, mintX: sharedMintX, mintY: WSOL_MINT, symbolX: 'STONK', tvl: 180000, vol24h: 1500000, fees24h: 3000, binStep: 20, holders: 20000, marketCap: 20e6},
        {pool: poolB, mintX: sharedMintX, mintY: WSOL_MINT, symbolX: 'STONK', tvl: 180000, vol24h: 1500000, fees24h: 3000, binStep: 25, holders: 20000, marketCap: 20e6}
      ] : [],
      fetchMarket: async (pool) => ({
        pool,
        slot: 600_000_000,
        receivedAt: Date.now(),
        mintX: sharedMintX,
        mintY: WSOL_MINT,
        vaultX: makePubkey(0xba).toBase58(),
        vaultY: makePubkey(0xbb).toBase58(),
        tokenProgramX: TOKEN_PROGRAM_ID.toBase58(),
        tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
        decimalsX: 6,
        decimalsY: 9,
        binStep: 20,
        activeId: stage === 'ACTIVE_ATA_GUARD' ? 95 : 100,
        activePrice: 0.001,
        binMap: new Map()
      }),
      policyEngine: {
        evaluatePool: ({position, market}) => {
          if (!position) {
            return {
              signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
              plan: {
                pool: market.pool, mintX: market.mintX, mintY: WSOL_MINT,
                lowerBinId: 90, upperBinId: 99, binCount: 10,
                amountX: 0, amountXRaw: '0', amountYSol: 0.5, amountYRaw: '500000000'
              },
              ev: {netEvDailyPct: 2.0}
            };
          }
          if (market.activeId < position.lowerBinId) {
            return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'};
          }
          if (market.activeId > position.upperBinId) {
            return {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'};
          }
          return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
        }
      },
      reconciler: {
        reconcileWallet: async () => {
          const activePositions = stage === 'ACTIVE_ATA_GUARD' ? [
            {
              address: posA, pool: poolA, version: 'V2', mintX: sharedMintX, mintY: WSOL_MINT,
              vaultX: makePubkey(0xba).toBase58(), vaultY: makePubkey(0xbb).toBase58(),
              tokenProgramX: TOKEN_PROGRAM_ID.toBase58(), tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
              decimalsX: 6, decimalsY: 9, binStep: 20, activeId: 95, activePrice: 0.001,
              lowerBinId: 90, upperBinId: 99, binCount: 10, quoteIsSol: true, isEmpty: false,
              amountX: 0, amountXRaw: '0', amountY: 0.5, amountYRaw: '500000000', feeX: 0, feeXRaw: '0', feeY: 0, feeYRaw: '0',
              rentSol: 0.05740608, principalValueSol: 0.5
            },
            {
              address: posNonSol, pool: poolNonSol, version: 'V2', mintX: WSOL_MINT, mintY: usdcMint,
              vaultX: makePubkey(0xbc).toBase58(), vaultY: makePubkey(0xbd).toBase58(),
              tokenProgramX: TOKEN_PROGRAM_ID.toBase58(), tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
              decimalsX: 9, decimalsY: 6, binStep: 4, activeId: 50, activePrice: 150,
              lowerBinId: 40, upperBinId: 60, binCount: 21, quoteIsSol: false, isEmpty: false,
              amountX: 1, amountXRaw: '1000000000', amountY: 100, amountYRaw: '100000000', feeX: 0, feeXRaw: '0', feeY: 0, feeYRaw: '0',
              rentSol: 0.05740608, principalValueSol: 0
            }
          ] : [];
          return makeSnapshot({
            wallet,
            slot: 600_000_010,
            totalNavSol: 5.0,
            spendableLiquidSol: 4.5,
            positions: activePositions,
            closableEmptyAtas: [
              {address: activeEmptyAtaAddr, mint: sharedMintX, tokenProgramId: TOKEN_PROGRAM_ID.toBase58(), isFrozen: false},
              {address: staleEmptyAtaAddr, mint: staleEmptyMint, tokenProgramId: TOKEN_PROGRAM_ID.toBase58(), isFrozen: false}
            ]
          });
        },
        fetchWalletSpendableSol: async () => ({slot: 600_000_010, nativeSol: 4.5, wsolSol: 0, spendableLiquidSol: 4.5})
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async (opts) => {
          openCalls.push(opts);
          return {
            status: 'CONFIRMED', broadcasted: true, signature: 'sig-open-dedup', slot: 600_000_015,
            positionPubkey: posA, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}
          };
        },
        executeClosePosition: async () => ({
          status: 'CONFIRMED', broadcasted: true, signature: 'sig-close', slot: 600_000_050,
          priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}
        })
      },
      liquidator: {
        closeEmptyAtas: async ({ataEntries}) => {
          closedEmptyAtas.push(...ataEntries.map(a => a.mint));
          return {status: 'CONFIRMED', broadcasted: true, closedCount: ataEntries.length, expectedRentRefundSol: ataEntries.length * 0.00203928, batches: [{slot: 600_000_012}]};
        }
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Cycle 1: Two candidate pools share sharedMintX -> only 1 opened (P1-2 dedup), and tokenXAtaExists === true (P1-3)
    const hb1 = await daemon.runHeartbeatCycle();
    assert.equal(hb1.ok, true);
    assert.equal(openCalls.length, 1, 'P1-2: must deduplicate candidate opens sharing the same mintX');
    assert.equal(openCalls[0].tokenXAtaExists, true, 'P1-3: must pass actual tokenXAtaExists=true from snapshot');

    // Cycle 2: Active position on sharedMintX + manual SOL/USDC position (quoteIsSol=false)
    closedEmptyAtas.length = 0;
    stage = 'ACTIVE_ATA_GUARD';
    const hb2 = await daemon.runHeartbeatCycle();
    assert.equal(hb2.ok, true);
    assert.deepEqual(closedEmptyAtas, [staleEmptyMint], 'P1-3: must NOT close empty userAtaX of active position');
    assert.equal(daemon.activePositionsByPool.has(poolNonSol), false, 'P2-2: must skip quoteIsSol===false positions');
    assert.ok(logs.some(l => l.includes('quoteIsSol=false')), 'P2-2: must log warning when skipping quoteIsSol===false');

    await daemon.stop();

    // 3. P1-2 (queued withMintLock on WS exit) + P1-3 (HARVEST_BOUNCE_PURE_SOL inline feeX liquidation & exact PnL)
    const dir2 = await mkdtemp(join(tmpdir(), 'dlmm-daemon-qmint-'));
    try {
      const mintQ = makePubkey(0xc1).toBase58();
      const poolQ = makePubkey(0xc2).toBase58();
      const posQ = makePubkey(0xc3).toBase58();
      const ws2 = createMockWsSubscriber();
      let releaseStep4b;
      const step4bGate = new Promise(r => { releaseStep4b = r; });
      const callOrder = [];
      let spendableSol = 4.0;
      const getAtaCalls = [];

      const daemon2 = createLiveDaemon({
        walletKeypair: walletKp,
        dataDir: dir2,
        dryRun: false,
        liveTradingArmed: true,
        wsSubscriber: ws2,
        reconciler: {
          reconcileWallet: async () => makeSnapshot({
            wallet,
            slot: 700_000_000,
            totalNavSol: spendableSol,
            spendableLiquidSol: spendableSol,
            positions: [],
            residualTokens: [{
              address: makePubkey(0xc4).toBase58(),
              mint: mintQ,
              tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
              amountRaw: '100000',
              amount: 0.1,
              priceSol: 0.01,
              valueSol: 0.001,
              isFrozen: false
            }]
          }),
          fetchWalletSpendableSol: async () => ({slot: 700_000_000, nativeSol: spendableSol, wsolSol: 0, spendableLiquidSol: spendableSol})
        },
        policyEngine: {
          evaluatePool: () => ({signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'})
        },
        txExecutor: {
          canBroadcast: true,
          executeClosePosition: async () => {
            callOrder.push('close_pos');
            // Position returns 1.002 SOL + 0.05740608 SOL rent; ATA already existed before close
            spendableSol += 1.002 + 0.05740608;
            return {status: 'CONFIRMED', broadcasted: true, signature: 'sig-q-close', slot: 700_000_100, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}};
          }
        },
        liquidator: {
          getAtaBalanceRaw: async (_ata, _prog, opts = {}) => {
            getAtaCalls.push(opts.minContextSlot ?? 0);
            if ((opts.minContextSlot ?? 0) === 0) {
              // Pre-close check: ATA already existed
              return {exists: true, amountRaw: 0n, known: true, slot: 700_000_050};
            }
            // Post-lock check after closeSlot=700_000_100: claimed 5_000_000 raw feeX (worth 0.005 SOL)
            callOrder.push('post_lock_get_ata');
            return {exists: true, amountRaw: 5_000_000n, known: true, slot: 700_000_101};
          },
          liquidateTokenToSol: async ({amountRaw}) => {
            if (String(amountRaw) === '100000') {
              callOrder.push('step4b_start');
              await step4bGate;
              callOrder.push('step4b_end');
              return {status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.001, maxConfirmedSlot: 700_000_090, chunks: [{chunkIndex: 1}], ataCloseResult: null};
            }
            callOrder.push('exit_feex_liq');
            // feeX swap yields 0.005 SOL + 0.00203928 ATA rent refund
            spendableSol += 0.005 + 0.00203928;
            return {
              status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.005, maxConfirmedSlot: 700_000_110,
              chunks: [{chunkIndex: 1}],
              ataCloseResult: {status: 'CONFIRMED', expectedRentRefundSol: 0.00203928}
            };
          },
          closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      // Start Step 4b residual swap on mintQ (no active position yet so Step 4b starts)
      const hbPromise = daemon2.runHeartbeatCycle();
      while (!callOrder.includes('step4b_start')) {
        await new Promise(r => setTimeout(r, 5));
      }

      // Now register active position on mintQ and trigger WS bounce harvest while Step 4b holds mintQ lock!
      daemon2.activePositionsByPool.set(poolQ, [{
        address: posQ, pool: poolQ, version: 'V2', mintX: mintQ, mintY: WSOL_MINT,
        vaultX: makePubkey(0xc5).toBase58(), vaultY: makePubkey(0xc6).toBase58(),
        tokenProgramX: TOKEN_PROGRAM_ID.toBase58(), tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
        decimalsX: 6, decimalsY: 9, binStep: 20, activeId: 95, activePrice: 0.001,
        lowerBinId: 90, upperBinId: 99, binCount: 10, quoteIsSol: true, isEmpty: false,
        amountX: 0, amountXRaw: '0', amountY: 1.0, amountYRaw: '1000000000', feeX: 5, feeXRaw: '5000000', feeY: 0.002, feeYRaw: '2000000',
        rentSol: 0.05740608, principalValueSol: 1.0, allocatedSol: 1.0
      }]);
      daemon2.entryMetaByPosition.set(posQ, {pool: poolQ, mintX: mintQ, allocatedSol: 1.0, touchedRange: true});

      const bounceBytes = await encodeLbPairBytes({activeId: 100, binStep: 20, mintX: new PublicKey(mintQ)});
      const wsPromise = daemon2.handleWsLbPairUpdate({pool: poolQ, data: bounceBytes, slot: 700_000_095});

      while (!callOrder.includes('close_pos')) {
        await new Promise(r => setTimeout(r, 5));
      }
      releaseStep4b();
      const [, wsRes] = await Promise.all([hbPromise, wsPromise]);

      assert.deepEqual(callOrder, ['step4b_start', 'close_pos', 'step4b_end', 'post_lock_get_ata', 'exit_feex_liq'],
        'P1-2: exit must queue behind in-flight mintQ lock and re-fetch getAtaBalanceRaw AFTER lock acquisition');
      assert.ok(getAtaCalls.includes(700_000_100), 'P1-2: post-lock getAtaBalanceRaw must pass minContextSlot=closeSlot');
      // P1-3: realizedSolOut = 1.002 (close) + 0.005 (feeX) = 1.007 SOL (rent excluded accurately!), PnL = +0.007 SOL
      assert.ok(Math.abs(wsRes.actions[0].realizedSolOut - 1.007) < 1e-6, `expected 1.007 SOL, got ${wsRes.actions[0].realizedSolOut}`);
      assert.ok(Math.abs(wsRes.actions[0].realizedPnlSol - 0.007) < 1e-6, `expected +0.007 SOL PnL, got ${wsRes.actions[0].realizedPnlSol}`);

      await daemon2.stop();
    } finally {
      await rm(dir2, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P1-2, P1-3 & P2-1: killswitch persists skipped spam mints across restarts, Step 5 unlocks HTTP fetch + coalesces <1s WS breakdown, and concurrent exits use confirmed tx meta SOL delta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r4-'));
  try {
    // --- Part 1 (P1-2): .killswitch persists skippedUnroutableMints across daemon restart (no infinite retry storm) ---
    const wallet = Keypair.generate().publicKey.toBase58();
    const spamMint = makePubkey(0xe1).toBase58();
    let flattenCalls = 0;
    const makeKillswitchDaemon = () => createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      reconciler: {
        reconcileWallet: async () => makeSnapshot({
          wallet,
          totalNavSol: 9.0, // >3% drop from 10.0 baseline
          residualTokens: [{
            address: makePubkey(0xe2).toBase58(),
            mint: spamMint,
            tokenProgramId: TOKEN_PROGRAM_ID.toBase58(),
            amountRaw: '5000000',
            amount: 5,
            priceSol: null,
            valueSol: 0,
            valuationSource: 'UNPRICED',
            isFrozen: false
          }]
        })
      },
      emergencyFlatten: async () => {
        flattenCalls++;
        return {
          mode: 'DRY_RUN',
          allFlattenedOk: true,
          finalNavSol: 9.0,
          summary: {skippedUnroutableTokens: [spamMint]},
          liquidationReceipts: [{inputMint: spamMint, status: 'SKIPPED_UNROUTABLE_SPAM_OR_DUST'}]
        };
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Seed 10.0 SOL daily high-water mark then breach 3% DD to trigger killswitch + persist skippedUnroutableMints
    const d0 = makeKillswitchDaemon();
    await d0.riskGuard.evaluateDailyDrawdown(10.0);
    const trigCycle = await d0.runHeartbeatCycle();
    assert.equal(trigCycle.haltedByKillSwitch, true);
    assert.equal(trigCycle.newlyTriggeredKillSwitch, true);
    assert.equal(flattenCalls, 1);
    await d0.stop();

    // Restart brand-new daemon (empty in-memory quarantinedResidualMints!) -> MUST read skippedUnroutableMints from .killswitch and NOT retry flatten!
    const dRestart = makeKillswitchDaemon();
    const retryCycle = await dRestart.runHeartbeatCycle();
    assert.equal(retryCycle.haltedByKillSwitch, true);
    assert.equal(retryCycle.retryFlattenResult, null, 'P1-2: persisted skippedUnroutableMints must suppress infinite KILLSWITCH_FLATTEN_RETRY after restart');
    assert.equal(flattenCalls, 1);
    await dRestart.stop();

    // --- Part 2 (P1-3): Step 5 fetches resolveMarketSnapshot BEFORE lock & coalesces <1s WS breakdown during in-flight lock ---
    const dir2 = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r4-ws-'));
    try {
      const poolC = makePubkey(0xe3).toBase58();
      const mintC = makePubkey(0xe4).toBase58();
      const posC = makeActivePosition({
        pool: poolC,
        mintX: mintC,
        lowerBinId: 90,
        upperBinId: 99,
        activeId: 95,
        amountX: 100,
        amountXRaw: '100000000',
        amountY: 0.5
      });
      let releaseStep5Http;
      const step5HttpGate = new Promise(r => { releaseStep5Http = r; });
      let step5InHttp = false;
      let poolLockedDuringHttp = null;
      const exitSources = [];

      const dWs = createLiveDaemon({
        walletPubkey: wallet,
        dataDir: dir2,
        dryRun: true,
        dryRunSimExitCooldownMs: 0,
        wsSubscriber: createMockWsSubscriber(),
        reconciler: {
          reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, slot: 800_000_010, positions: [posC]})
        },
        fetchMarket: async () => {
          step5InHttp = true;
          poolLockedDuringHttp = dWs.inFlightPools.has(poolC);
          await step5HttpGate;
          return {
            pool: poolC, slot: 800_000_010, receivedAt: Date.now(),
            activeId: 95, binStep: 20, activePrice: 0.005,
            decimalsX: 6, decimalsY: 9, mintX: mintC, mintY: WSOL_MINT,
            vaultX: posC.vaultX, vaultY: posC.vaultY, binMap: new Map()
          };
        },
        policyEngine: {
          evaluatePool: ({market}) => {
            if (market.activeId < 90) {
              return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'WS_BREAKDOWN'};
            }
            return {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: null};
          }
        },
        txExecutor: {
          canBroadcast: false,
          executeClosePosition: async () => {
            exitSources.push('CLOSED');
            return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}};
          }
        },
        liquidator: {
          liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.9, chunks: [{chunkIndex: 1}]}),
          closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      // Start Step 5 heartbeat (pauses inside HTTP fetchMarket)
      const hbP = dWs.runHeartbeatCycle();
      while (!step5InHttp) await new Promise(r => setTimeout(r, 5));
      assert.equal(poolLockedDuringHttp, false, 'P1-3: Step 5 must NOT hold withPoolLock(pool) across HTTP resolveMarketSnapshot');

      // Fire <1s WS breakdown while Step 5 HTTP snapshot is still in-flight -> fires IMMEDIATELY without waiting for HTTP!
      const breakBytes = await encodeLbPairBytes({activeId: 85, binStep: 20, mintX: new PublicKey(mintC)});
      const wsImmediate = await dWs.handleWsLbPairUpdate({pool: poolC, data: breakBytes, slot: 800_000_020});
      assert.equal(wsImmediate.handled, true);
      assert.equal(wsImmediate.actions.length, 1);
      assert.equal(wsImmediate.actions[0].signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
      assert.equal(exitSources.length, 1);

      releaseStep5Http();
      await hbP;
      assert.equal(exitSources.length, 1, 'Step 5 stale slot 800_000_010 must not double-close after WS slot 800_000_020');

      // Also verify coalescing when a newer WS breakdown arrives WHILE pool lock IS held by an earlier non-exit WS tick!
      dWs.activePositionsByPool.set(poolC, [posC]);
      let releaseFirstWs;
      const firstWsGate = new Promise(r => { releaseFirstWs = r; });
      const holdBytes = await encodeLbPairBytes({activeId: 94, binStep: 20, mintX: new PublicKey(mintC)});
      let inLock = false;
      const lockHolder = (async () => {
        dWs.inFlightPools.add(poolC);
        inLock = true;
        await firstWsGate;
        dWs.inFlightPools.delete(poolC);
      })();
      while (!inLock) await new Promise(r => setTimeout(r, 5));
      const coalescedRes = await dWs.handleWsLbPairUpdate({pool: poolC, data: breakBytes, slot: 800_000_030});
      assert.equal(coalescedRes.skipped, true);
      assert.equal(coalescedRes.coalesced, true);
      releaseFirstWs();
      await lockHolder;
      // Next pool lock acquisition (hold tick at slot 800_000_025) drains pending newer-slot 800_000_030 breakdown!
      await dWs.handleWsLbPairUpdate({pool: poolC, data: holdBytes, slot: 800_000_025});
      assert.equal(exitSources.length, 2, 'P1-3: coalesced slot 800_000_030 WS breakdown must drain immediately on lock release');

      await dWs.stop();
    } finally {
      await rm(dir2, {recursive: true, force: true});
    }

    // --- Part 3 (P2-1): Concurrent LIVE exits derive exact per-exit SOL delta from confirmed getTransaction meta (no cross-pool crosstalk!) ---
    const dir3 = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r4-txmeta-'));
    try {
      const liveKp = Keypair.generate();
      const liveWallet = liveKp.publicKey.toBase58();
      const wsolAtaAddr = makePubkey(0xe9).toBase58();
      const poolA = makePubkey(0xe5).toBase58();
      const poolB = makePubkey(0xe6).toBase58();
      const mintA = makePubkey(0xe7).toBase58();
      const mintB = makePubkey(0xe8).toBase58();
      const posA = {...makeActivePosition({pool: poolA, mintX: mintA, lowerBinId: 90, upperBinId: 99, activeId: 100, amountX: 0, amountXRaw: '0', amountY: 1.0}), rentSol: 0.05740608};
      const posB = {...makeActivePosition({pool: poolB, mintX: mintB, lowerBinId: 90, upperBinId: 99, activeId: 100, amountX: 0, amountXRaw: '0', amountY: 2.0}), rentSol: 0.05740608};

      let sharedWalletSol = 5.0;
      const txMetaBySig = new Map([
        ['sig-close-A', {
          transaction: {message: {accountKeys: [{pubkey: liveWallet}, {pubkey: wsolAtaAddr}]}},
          meta: {
            // Native: +0.05740608 pos rent - 0.00001 gas; WSOL: +1.010 SOL
            preBalances: [5_000_000_000, 2_039_280],
            postBalances: [5_057_396_080, 1_012_039_280],
            preTokenBalances: [{accountIndex: 1, owner: liveWallet, mint: WSOL_MINT, uiTokenAmount: {amount: '0'}}],
            postTokenBalances: [{accountIndex: 1, owner: liveWallet, mint: WSOL_MINT, uiTokenAmount: {amount: '1010000000'}}]
          }
        }],
        ['sig-close-B', {
          transaction: {message: {accountKeys: [{pubkey: liveWallet}, {pubkey: wsolAtaAddr}]}},
          meta: {
            // Native: +0.05740608 pos rent + 0.00203928 WSOL ATA unwrap rent + 2.020 SOL - 0.00001 gas; WSOL ATA closed (0 -> 0)
            preBalances: [5_057_396_080, 2_039_280],
            postBalances: [7_136_831_440, 0],
            preTokenBalances: [{accountIndex: 1, owner: liveWallet, mint: WSOL_MINT, uiTokenAmount: {amount: '0'}}],
            postTokenBalances: []
          }
        }]
      ]);

      const dMeta = createLiveDaemon({
        walletKeypair: liveKp,
        dataDir: dir3,
        dryRun: false,
        liveTradingArmed: true,
        rpcCall: async (method, params) => {
          if (method === 'getTransaction') return txMetaBySig.get(params[0]) ?? null;
          throw new Error(`Unexpected RPC: ${method}`);
        },
        reconciler: {
          fetchWalletSpendableSol: async () => ({slot: 900_000_010, spendableLiquidSol: sharedWalletSol, nativeSol: sharedWalletSol, wsolSol: 0}),
          reconcileWallet: async () => makeSnapshot({wallet: liveWallet, slot: 900_000_020, totalNavSol: sharedWalletSol, spendableLiquidSol: sharedWalletSol, positions: []})
        },
        policyEngine: {
          evaluatePool: () => ({signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'})
        },
        txExecutor: {
          canBroadcast: true,
          executeClosePosition: async ({market}) => {
            if (market.pool === poolA) {
              sharedWalletSol += 1.01 + 0.05740608;
              return {status: 'CONFIRMED', broadcasted: true, signature: 'sig-close-A', slot: 900_000_015, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}};
            }
            sharedWalletSol += 2.02 + 0.05740608;
            return {status: 'CONFIRMED', broadcasted: true, signature: 'sig-close-B', slot: 900_000_016, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}};
          }
        },
        liquidator: {
          getAtaBalanceRaw: async () => ({exists: false, amountRaw: 0n, known: true, slot: 900_000_016}),
          liquidateTokenToSol: async () => { throw new Error('should not liquidate pure SOL bounce'); },
          closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      dMeta.activePositionsByPool.set(poolA, [posA]);
      dMeta.activePositionsByPool.set(poolB, [posB]);
      dMeta.entryMetaByPosition.set(posA.address, {pool: poolA, mintX: mintA, allocatedSol: 1.0, touchedRange: true});
      dMeta.entryMetaByPosition.set(posB.address, {pool: poolB, mintX: mintB, allocatedSol: 2.0, touchedRange: true});

      const bytesA = await encodeLbPairBytes({activeId: 100, binStep: 20, mintX: new PublicKey(mintA)});
      const bytesB = await encodeLbPairBytes({activeId: 100, binStep: 20, mintX: new PublicKey(mintB)});
      const [resA, resB] = await Promise.all([
        dMeta.handleWsLbPairUpdate({pool: poolA, data: bytesA, slot: 900_000_012}),
        dMeta.handleWsLbPairUpdate({pool: poolB, data: bytesB, slot: 900_000_012})
      ]);

      // Pool A realizedSolOut must be ~1.00999 (1.01 - 0.00001 gas), NOT contaminated by Pool B's +2.02!
      assert.ok(Math.abs(resA.actions[0].realizedSolOut - 1.00999) < 1e-6, `P2-1: expected Pool A ~1.00999 SOL, got ${resA.actions[0].realizedSolOut}`);
      // Pool B realizedSolOut must be ~2.01999 (2.02 - 0.00001 gas, WSOL unwrap rent excluded!), NOT contaminated by Pool A!
      assert.ok(Math.abs(resB.actions[0].realizedSolOut - 2.01999) < 1e-6, `P2-1: expected Pool B ~2.01999 SOL, got ${resB.actions[0].realizedSolOut}`);
      await dMeta.stop();
    } finally {
      await rm(dir3, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Audit #34 fixes (P0-1, P1-2, P1-3, P2-1, P2-3): Step 6 live error break, stale snapshot & Step 5 slot guard, SIMD-0194 exact rent + getTransaction retry, minSampleIntervalMs slack, and permanent safety rejection cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r5-'));
  try {
    let now = 1_750_000_000_000;
    const liveKp = Keypair.generate();
    const liveWallet = liveKp.publicKey.toBase58();

    // --- 1. P2-1 & P1-2: Default minSampleIntervalMs === 8000 (0.8 * 10000) & requireFreshSnapshot === true ---
    const dCfg = createLiveDaemon({
      walletPubkey: liveWallet,
      dataDir: dir,
      dryRun: true,
      heartbeatMs: 10_000,
      nowFn: () => now,
      reconciler: {reconcileWallet: async () => makeSnapshot({wallet: liveWallet})}
    });
    assert.equal(dCfg.policyEngine.config.minSampleIntervalMs, 8000, 'P2-1: minSampleIntervalMs must default to 0.8 * heartbeatMs');
    assert.equal(dCfg.policyEngine.config.requireFreshSnapshot, true, 'P1-2: requireFreshSnapshot must be enabled');
    await dCfg.stop();

    // --- 2. P1-2: resolveMarketSnapshot discards stale snapshot (> maxSnapshotAgeMs) & Step 5 ignores liveMarket.slot < snapshot.slot ---
    const poolStale = makePubkey(0xf1).toBase58();
    const mintStale = makePubkey(0xf2).toBase58();
    const brokenPos = makeActivePosition({
      pool: poolStale,
      mintX: mintStale,
      lowerBinId: 90,
      upperBinId: 99,
      activeId: 85, // broken below lowerBinId=90 at snapshot.slot=900_000_100!
      amountX: 100,
      amountXRaw: '100000000',
      amountY: 0
    });
    let staleCloseCalls = 0;
    let liveMarketMode = 'STALE_SLOT';
    const dStale = createLiveDaemon({
      walletPubkey: liveWallet,
      dataDir: dir,
      dryRun: true,
      dryRunSimExitCooldownMs: 0,
      nowFn: () => now,
      maxSnapshotAgeMs: 15_000,
      wsSubscriber: createMockWsSubscriber(),
      reconciler: {
        reconcileWallet: async () => makeSnapshot({
          wallet: liveWallet,
          slot: 900_000_100,
          totalNavSol: 5.0,
          positions: [brokenPos]
        })
      },
      fetchMarket: async () => {
        if (liveMarketMode === 'STALE_SLOT') {
          // Stale slot (900_000_050 < snapshot.slot 900_000_100) showing in-range activeId=95!
          return {
            pool: poolStale,
            slot: 900_000_050,
            receivedAt: now,
            activeId: 95,
            binStep: 25,
            activePrice: 0.005,
            mintX: mintStale,
            mintY: WSOL_MINT,
            binMap: new Map()
          };
        }
        // Stale timestamp (20s old > 15s maxSnapshotAgeMs)
        return {
          pool: poolStale,
          slot: 900_000_105,
          receivedAt: now - 20_000,
          activeId: 95,
          binStep: 25,
          activePrice: 0.005,
          mintX: mintStale,
          mintY: WSOL_MINT,
          binMap: new Map()
        };
      },
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => {
          staleCloseCalls++;
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 120000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.9, chunks: [{chunkIndex: 1}]}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });
    const hbStaleSlot = await dStale.runHeartbeatCycle();
    assert.equal(hbStaleSlot.ok, true);
    assert.equal(staleCloseCalls, 1, 'P1-2: Step 5 must ignore liveMarket with slot < snapshot.slot and fire STOP_LOSS_BREAKDOWN from fresher snapshot');

    // Now test stale receivedAt (> maxSnapshotAgeMs) discarded by resolveMarketSnapshot
    liveMarketMode = 'STALE_TS';
    const hbStaleTs = await dStale.runHeartbeatCycle();
    assert.equal(hbStaleTs.ok, true);
    assert.equal(staleCloseCalls, 2, 'P1-2: resolveMarketSnapshot must discard stale cached snapshot (>15s) and fall back to fresher snapshot');
    await dStale.stop();

    // --- 3. P0-1: Step 6 LIVE error breaks out of candidate loop immediately ---
    const poolE1 = makePubkey(0xf3).toBase58();
    const poolE2 = makePubkey(0xf4).toBase58();
    const mintE1 = makePubkey(0xf5).toBase58();
    const mintE2 = makePubkey(0xf6).toBase58();
    const attemptedOpenPools = [];
    const dErrBreak = createLiveDaemon({
      walletKeypair: liveKp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => now,
      wsSubscriber: createMockWsSubscriber(),
      fetchCandidates: async () => [
        {pool: poolE1, mintX: mintE1, mintY: WSOL_MINT, symbolX: 'E1'},
        {pool: poolE2, mintX: mintE2, mintY: WSOL_MINT, symbolX: 'E2'}
      ],
      fetchMarket: async (pool) => ({
        pool,
        slot: 910_000_000,
        receivedAt: now,
        mintX: pool === poolE1 ? mintE1 : mintE2,
        mintY: WSOL_MINT,
        vaultX: makePubkey(0xf7).toBase58(),
        vaultY: makePubkey(0xf8).toBase58(),
        tokenProgramX: TOKEN_PROGRAM_ID.toBase58(),
        tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
        decimalsX: 6,
        decimalsY: 9,
        binStep: 20,
        activeId: 100,
        activePrice: 0.001,
        binMap: new Map()
      }),
      policyEngine: {
        evaluatePool: ({market}) => ({
          signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
          plan: {
            pool: market.pool, mintX: market.mintX, mintY: WSOL_MINT,
            lowerBinId: 90, upperBinId: 99, binCount: 10,
            amountX: 0, amountXRaw: '0', amountYSol: 0.5, amountYRaw: '500000000'
          },
          ev: {netEvDailyPct: 2.0}
        })
      },
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet: liveWallet, slot: 910_000_000, totalNavSol: 5.0, spendableLiquidSol: 5.0})
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async ({market}) => {
          attemptedOpenPools.push(market.pool);
          throw new Error('BLOCKHASH_EXPIRED_BEFORE_CONFIRMATION');
        }
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });
    const hbErrBreak = await dErrBreak.runHeartbeatCycle();
    assert.deepEqual(attemptedOpenPools, [poolE1], 'P0-1: LIVE Step 6 must break out of candidate loop after unexpected executeOpenPureSolBid throw');
    assert.equal(hbErrBreak.openActions.length, 1);
    assert.equal(hbErrBreak.openActions[0].status, 'ERROR');
    await dErrBreak.stop();

    // --- 4. P1-3: Post-SIMD-0194 exact on-chain rent (21_238_600 PositionV2, 754_475 ATA) + V0 loadedAddresses + getTransaction retry + synthPos.rentSol ---
    const dirSimd = await mkdtemp(join(tmpdir(), 'dlmm-daemon-simd-'));
    try {
      const poolS = makePubkey(0xd1).toBase58();
      const mintS = makePubkey(0xd2).toBase58();
      const posS = makePubkey(0xd3).toBase58();
      const wsolAtaS = makePubkey(0xd4).toBase58();
      const {getAssociatedTokenAddressSync} = await import('@solana/spl-token');
      const userAtaXS = getAssociatedTokenAddressSync(new PublicKey(mintS), liveKp.publicKey, false, TOKEN_PROGRAM_ID).toBase58();
      const SIMD_POS_RENT = 21_238_600n;
      const SIMD_ATA_RENT = 754_475n;

      let getTxCalls = 0;
      let openedS = false;
      const dSimd = createLiveDaemon({
        walletKeypair: liveKp,
        dataDir: dirSimd,
        dryRun: false,
        liveTradingArmed: true,
        nowFn: () => now,
        txFetchRetryDelayMs: 1,
        sleep: async () => {},
        wsSubscriber: createMockWsSubscriber(),
        rpcCall: async (method, params) => {
          if (method === 'getAccountInfo' && params[0] === posS) {
            return {context: {slot: 920_000_010}, value: {lamports: Number(SIMD_POS_RENT), data: ['', 'base64']}};
          }
          if (method === 'getTransaction' && params[0] === 'sig-simd-close') {
            getTxCalls++;
            if (getTxCalls === 1) return null; // Simulate transient null on attempt 1 -> retry succeeds on attempt 2!
            // V0 tx: static keys = [wallet, wsolAta], loadedAddresses.writable = [posS, userAtaXS]
            // Native wallet gains: +21_238_600 (posS rent) + 754_475 (userAtaXS rent) - 10_000 (gas) = +21_983_075
            // WSOL gains: +1_015_000_000 (1.015 SOL proceeds)
            return {
              transaction: {message: {accountKeys: [{pubkey: liveWallet}, {pubkey: wsolAtaS}]}},
              meta: {
                loadedAddresses: {writable: [posS, userAtaXS], readonly: []},
                preBalances: [4_000_000_000, Number(SIMD_ATA_RENT), Number(SIMD_POS_RENT), Number(SIMD_ATA_RENT)],
                postBalances: [4_021_983_075, 1_015_000_000 + Number(SIMD_ATA_RENT), 0, 0],
                preTokenBalances: [{accountIndex: 1, owner: liveWallet, mint: WSOL_MINT, uiTokenAmount: {amount: '0'}}],
                postTokenBalances: [{accountIndex: 1, owner: liveWallet, mint: WSOL_MINT, uiTokenAmount: {amount: '1015000000'}}]
              }
            };
          }
          return null;
        },
        fetchCandidates: async () => openedS ? [] : [{pool: poolS, mintX: mintS, mintY: WSOL_MINT, symbolX: 'SIMD'}],
        fetchMarket: async () => ({
          pool: poolS, slot: 920_000_000, receivedAt: now, mintX: mintS, mintY: WSOL_MINT,
          vaultX: makePubkey(0xd5).toBase58(), vaultY: makePubkey(0xd6).toBase58(),
          tokenProgramX: TOKEN_PROGRAM_ID.toBase58(), tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
          decimalsX: 6, decimalsY: 9, binStep: 20, activeId: 100, activePrice: 0.001, binMap: new Map()
        }),
        policyEngine: {
          evaluatePool: ({position, market}) => {
            if (!position) {
              return {
                signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
                plan: {
                  pool: poolS, mintX: mintS, mintY: WSOL_MINT,
                  lowerBinId: 90, upperBinId: 99, binCount: 10,
                  amountX: 0, amountXRaw: '0', amountYSol: 1.0, amountYRaw: '1000000000'
                },
                ev: {netEvDailyPct: 2.0}
              };
            }
            if (market.activeId > position.upperBinId) {
              return {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'};
            }
            return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
          }
        },
        reconciler: {
          fetchWalletSpendableSol: async () => ({slot: 920_000_010, spendableLiquidSol: 4.0, nativeSol: 4.0, wsolSol: 0}),
          reconcileWallet: async () => makeSnapshot({wallet: liveWallet, slot: 920_000_010, totalNavSol: 5.0, spendableLiquidSol: 4.0, positions: []})
        },
        txExecutor: {
          canBroadcast: true,
          executeOpenPureSolBid: async () => {
            openedS = true;
            return {status: 'CONFIRMED', broadcasted: true, signature: 'sig-simd-open', slot: 920_000_010, positionPubkey: posS, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}};
          },
          executeClosePosition: async () => ({
            status: 'CONFIRMED', broadcasted: true, signature: 'sig-simd-close', slot: 920_000_020, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 150000}
          })
        },
        liquidator: {
          getAtaBalanceRaw: async () => ({exists: false, amountRaw: 0n, accountLamports: 0n, known: true, slot: 920_000_020}),
          closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0, reclaimedRentSol: 0})
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      await dSimd.runHeartbeatCycle();
      const synth = dSimd.activePositionsByPool.get(poolS)?.[0];
      assert.ok(synth, 'synthPos must be registered after live open');
      assert.ok(Math.abs(synth.rentSol - 0.0212386) < 1e-8, `P1-3: synthPos.rentSol must reflect actual SIMD-0194 lamports (0.0212386), got ${synth.rentSol}`);

      const bounceBytes = await encodeLbPairBytes({activeId: 100, binStep: 20, mintX: new PublicKey(mintS)});
      const exitRes = await dSimd.handleWsLbPairUpdate({pool: poolS, data: bounceBytes, slot: 920_000_025});
      assert.equal(getTxCalls, 2, 'P1-3: computeConfirmedTxSolDelta must retry getTransaction after null on attempt 1');
      // Exact realizedSolOut = 1.015 - 0.00001 gas = 1.01499 SOL (NOT corrupted by subtracting hardcoded 0.05740608!)
      assert.ok(Math.abs(exitRes.actions[0].realizedSolOut - 1.01499) < 1e-7, `P1-3: expected 1.01499 SOL, got ${exitRes.actions[0].realizedSolOut}`);
      assert.ok(Math.abs(exitRes.actions[0].rentRecoveredSol - (0.0212386 + 0.000754475)) < 1e-7, `P1-3: expected exact SIMD-0194 rentRecoveredSol, got ${exitRes.actions[0].rentRecoveredSol}`);
      await dSimd.stop();
    } finally {
      await rm(dirSimd, {recursive: true, force: true});
    }

    // --- 5. P2-3: Permanent checkMarketSafety rejections cached with TTL and skipped BEFORE .slice(0, maxCandidates) ---
    const dirSafe = await mkdtemp(join(tmpdir(), 'dlmm-daemon-safe-'));
    try {
      const badPool = makePubkey(0xd8).toBase58();
      const badMint = makePubkey(0xd9).toBase58();
      const goodPool = makePubkey(0xda).toBase58();
      const goodMint = makePubkey(0xdb).toBase58();
      const probedPools = [];

      const dSafe = createLiveDaemon({
        walletPubkey: liveWallet,
        dataDir: dirSafe,
        dryRun: true,
        nowFn: () => now,
        safetyRejectTtlMs: 30 * 60_000,
        enableDefaultCandidateScanner: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [
            {
              address: badPool,
              token_x: {address: badMint, symbol: 'BADTAX', decimals: 6, holders: 15000, market_cap: 20e6},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 150},
              tvl: 120_000, volume: {'24h': 900_000}, fees: {'24h': 5000}, bin_step: 25, base_fee_pct: 0.25
            },
            {
              address: goodPool,
              token_x: {address: goodMint, symbol: 'GOOD', decimals: 6, holders: 15000, market_cap: 20e6},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 150},
              tvl: 120_000, volume: {'24h': 800_000}, fees: {'24h': 3000}, bin_step: 25, base_fee_pct: 0.25
            }
          ]
        }), {status: 200}),
        fetchMarket: async (pool) => {
          probedPools.push(pool);
          return {
            pool, slot: 930_000_000, receivedAt: now,
            mintX: pool === badPool ? badMint : goodMint, mintY: WSOL_MINT,
            vaultX: makePubkey(0xdc).toBase58(), vaultY: makePubkey(0xdd).toBase58(),
            tokenProgramX: TOKEN_PROGRAM_ID.toBase58(), tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
            decimalsX: 6, decimalsY: 9, binStep: 25, activeId: 100, activePrice: 0.001,
            transferFeeBpsX: pool === badPool ? 500 : 0, // badPool permanently rejected (500bps > 100bps)!
            binMap: new Map()
          };
        },
        reconciler: {
          reconcileWallet: async () => makeSnapshot({wallet: liveWallet, slot: 930_000_000, totalNavSol: 5.0, spendableLiquidSol: 5.0})
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      // Cycle 1: badPool is probed and rejected with TOKEN_2022_TRANSFER_FEE_TOO_HIGH -> cached for 30m!
      await dSafe.runHeartbeatCycle();
      assert.ok(dSafe.safetyRejectedPools.has(badPool), 'P2-3: badPool must be cached in safetyRejectedPools');
      assert.ok(dSafe.safetyRejectedMints.has(badMint), 'P2-3: badMint must be cached in safetyRejectedMints');
      assert.equal(probedPools.filter(p => p === badPool).length, 1);

      // Cycle 2 (within TTL): badPool is excluded BEFORE .slice() -> NOT probed again!
      now += 10_000;
      await dSafe.runHeartbeatCycle();
      assert.equal(probedPools.filter(p => p === badPool).length, 1, 'P2-3: cached badPool must NOT be re-probed within TTL');
      assert.equal(probedPools.filter(p => p === goodPool).length, 2, 'P2-3: goodPool continues to be probed cleanly');

      // Also verify direct createDefaultMeteoraCandidateFetcher excludes BEFORE .slice(0, maxCandidates=1)
      const directFetcher = createDefaultMeteoraCandidateFetcher({
        maxCandidates: 1,
        isExcluded: ({pool}) => pool === badPool,
        fetcher: async () => new Response(JSON.stringify({
          data: [
            {
              address: badPool,
              token_x: {address: badMint, symbol: 'BADTAX', decimals: 6, holders: 15000, market_cap: 20e6},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 150},
              tvl: 120_000, volume: {'24h': 900_000}, fees: {'24h': 5000}, bin_step: 25, base_fee_pct: 0.25
            },
            {
              address: goodPool,
              token_x: {address: goodMint, symbol: 'GOOD', decimals: 6, holders: 15000, market_cap: 20e6},
              token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9, price: 150},
              tvl: 120_000, volume: {'24h': 800_000}, fees: {'24h': 3000}, bin_step: 25, base_fee_pct: 0.25
            }
          ]
        }), {status: 200})
      });
      const sliced = await directFetcher();
      assert.equal(sliced.length, 1);
      assert.equal(sliced[0].pool, goodPool, 'P2-3: excluded pool must be filtered BEFORE .slice(0, maxCandidates)');

      await dSafe.stop();
    } finally {
      await rm(dirSafe, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Wave 1: ZAN 429/-32005 RPC retry, onRpcCall telemetry, and V1 gPA throttling in reconciler + daemon', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-wave1-rpc-'));
  try {
    // 1. Both createJsonRpcCaller implementations retry HTTP 429 and RPC -32005 and fire onRpcCall
    for (const makeCaller of [createReconcilerRpcCaller, createExecutorRpcCaller]) {
      let attempt = 0;
      const metrics = [];
      const caller = makeCaller({
        rpcUrl: 'https://api.zan.top/node/v1/solana/mainnet/1234567890abcdef1234567890abcdef',
        rateLimitRetryMs: 10,
        sleep: async () => {},
        onRpcCall: evt => metrics.push(evt),
        fetcher: async (_url, init) => {
          attempt++;
          const body = JSON.parse(init.body);
          if (attempt === 1) return new Response('Too Many Requests', {status: 429});
          if (attempt === 2) {
            return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, error: {code: -32005, message: 'rate limited'}}), {status: 200});
          }
          return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: 42}), {status: 200});
        }
      });
      const res = await caller('getSlot', []);
      assert.equal(res, 42);
      assert.equal(attempt, 3);
      assert.equal(metrics.length, 3);
      assert.equal(metrics[0].is429, true);
      assert.equal(metrics[1].is429, true);
      assert.equal(metrics[2].ok, true);
    }

    // 2. chain-reconciler includeV1Positions=false skips V1 getProgramAccounts (only 1 gPA instead of 2)
    const wallet = Keypair.generate().publicKey.toBase58();
    const methodsCalled = [];
    const reconciler = createChainReconciler({
      rpcCall: async (method) => {
        methodsCalled.push(method);
        if (method === 'getMultipleAccounts') return {context: {slot: 100}, value: [{lamports: 1_000_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111'}, null]};
        return {context: {slot: 100}, value: []};
      }
    });
    await reconciler.reconcileWallet(wallet, {includeV1Positions: true});
    const gpaWithV1 = methodsCalled.filter(m => m === 'getProgramAccounts').length;
    methodsCalled.length = 0;
    await reconciler.reconcileWallet(wallet, {includeV1Positions: false});
    const gpaWithoutV1 = methodsCalled.filter(m => m === 'getProgramAccounts').length;
    assert.equal(gpaWithV1, 2);
    assert.equal(gpaWithoutV1, 1);

    // 3. Daemon passes includeV1Positions=true on cycle 1 & 6, false on cycles 2..5
    const v1Flags = [];
    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dir,
      dryRun: true,
      reconciler: {
        reconcileWallet: async (_w, opts) => {
          v1Flags.push(opts?.includeV1Positions);
          return makeSnapshot({wallet, totalNavSol: 2.0, spendableLiquidSol: 2.0});
        }
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });
    for (let i = 0; i < 6; i++) {
      await daemon.runHeartbeatCycle();
    }
    assert.deepEqual(v1Flags, [true, false, false, false, false, true]);
    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Wave 1: STANDBY_UNCONFIGURED boot, live-status.json candidate funnel, and control.sock IPC commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-w1-ipc-'));
  try {
    // 1. Boot cleanly in STANDBY_UNCONFIGURED when wallet & rpcUrl are unconfigured
    let mockNativeSol = 0.05;
    const flattenCalls = [];
    const standbyDaemon = createLiveDaemon({
      walletPubkey: null,
      rpcUrl: '',
      dataDir: dir,
      dryRun: true,
      enableControlSocket: true,
      heartbeatMs: 60_000,
      emergencyFlatten: async ctx => {
        flattenCalls.push(ctx);
        return {mode: ctx.forceExecute ? 'LIVE' : 'DRY_RUN', allFlattenedOk: true, finalNavSol: 2.0, summary: {positionsProcessed: 0}};
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    assert.equal(standbyDaemon.mode, 'STANDBY_UNCONFIGURED');
    await standbyDaemon.start();

    // Verify 0600 permissions on control.sock & live-status.json
    if (process.platform !== 'win32') {
      const sockSt = await stat(standbyDaemon.controlSocketPath);
      assert.equal(sockSt.mode & 0o777, 0o600, 'control.sock must be 0600');
      const statusSt = await stat(standbyDaemon.statusPath);
      assert.equal(statusSt.mode & 0o777, 0o600, 'live-status.json must be 0600');
    }

    const statusDisk = JSON.parse(await readFile(standbyDaemon.statusPath, 'utf8'));
    assert.equal(statusDisk.mode, 'STANDBY_UNCONFIGURED');
    assert.equal(statusDisk.daemonPid, process.pid);
    assert.ok(statusDisk.rpcQuota);
    assert.ok(statusDisk.dryRunHealth);

    // 2. Test real UDS IPC via sendControlCommand: PING, GET_STATUS, WALLET_INIT, RELOAD_CONFIG, SET_MODE, EMERGENCY_FLATTEN
    const pingRes = await sendControlCommand(standbyDaemon.controlSocketPath, 'PING');
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.pong, true);
    assert.equal(pingRes.mode, 'STANDBY_UNCONFIGURED');

    const initRes = await sendControlCommand(standbyDaemon.controlSocketPath, 'WALLET_INIT');
    assert.equal(initRes.ok, true);
    assert.ok(initRes.walletPubkey);
    assert.equal(standbyDaemon.wallet, initRes.walletPubkey);

    await saveRuntimeConfig(dir, {
      rpcUrl: 'https://api.zan.top/node/v1/solana/mainnet/abcdef0123456789abcdef0123456789',
      riskCaps: {maxTotalDeploySol: 2.5, maxSolPerPosition: 0.8, maxConcurrentPositions: 2, maxDailyDrawdownPct: 3.0}
    });
    const reloadRes = await sendControlCommand(standbyDaemon.controlSocketPath, 'RELOAD_CONFIG');
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.mode, 'DRY_RUN');
    assert.ok(!JSON.stringify(reloadRes).includes('abcdef0123456789abcdef0123456789'));

    const pauseRes = await sendControlCommand(standbyDaemon.controlSocketPath, 'SET_MODE', {mode: 'PAUSED'});
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.mode, 'PAUSED');

    // LIVE mode blocked without exact confirmPhrase
    const badPhraseRes = await sendControlCommand(standbyDaemon.controlSocketPath, 'SET_MODE', {mode: 'LIVE', confirmPhrase: 'WRONG'});
    assert.equal(badPhraseRes.ok, false);
    assert.equal(badPhraseRes.error, 'CONFIRM_PHRASE_REQUIRED');

    // EMERGENCY_FLATTEN preview & execute
    const flatPreview = await sendControlCommand(standbyDaemon.controlSocketPath, 'EMERGENCY_FLATTEN', {execute: false});
    assert.equal(flatPreview.ok, true);
    assert.equal(flatPreview.result.mode, 'DRY_RUN');

    const flatExec = await sendControlCommand(standbyDaemon.controlSocketPath, 'EMERGENCY_FLATTEN', {execute: true, reason: 'TEST_FLATTEN'});
    assert.equal(flatExec.ok, true);
    assert.equal(flatExec.result.mode, 'LIVE');

    await standbyDaemon.stop();

    // 3. Test candidate funnel telemetry & RESET_BREAKERS guard (active positions > 0 refused, 0 succeeds)
    const dir2 = await mkdtemp(join(tmpdir(), 'dlmm-w1-funnel-'));
    try {
      const wallet = Keypair.generate().publicKey.toBase58();
      const candPool = makePubkey(0x71).toBase58();
      const candMint = makePubkey(0x72).toBase58();
      const pos = makeActivePosition({pool: makePubkey(0x73).toBase58()});
      let positionsList = [];

      const d2FlattenCalls = [];
      const d2 = createLiveDaemon({
        walletPubkey: wallet,
        dataDir: dir2,
        dryRun: true,
        emergencyFlatten: async ctx => {
          d2FlattenCalls.push(ctx);
          return {mode: ctx.forceDryRun ? 'DRY_RUN' : 'LIVE', allFlattenedOk: true, finalNavSol: 5.0, summary: {positionsDiscovered: 0, tokensDiscoveredToLiquidate: 0}};
        },
        reconciler: {
          reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, spendableLiquidSol: mockNativeSol, positions: positionsList})
        },
        fetchCandidates: async () => [{
          pool: candPool,
          mintX: candMint,
          mintY: WSOL_MINT,
          symbolX: 'BONK',
          assetTier: 'MEME_VETERAN',
          decimalsX: 6,
          decimalsY: 9,
          tvl: 250_000,
          vol24h: 1_000_000,
          fees24h: 4000,
          binStep: 25,
          baseFeePct: 0.25,
          dynFeePct: 0.25,
          holders: 25_000,
          marketCap: 50_000_000,
          solUsd: 150
        }],
        fetchMarket: async () => ({
          pool: candPool,
          slot: 310_000_010,
          receivedAt: Date.now(),
          activeId: -500,
          binStep: 25,
          activePrice: 0.001,
          mintX: candMint,
          mintY: WSOL_MINT,
          vaultX: makePubkey(0x74).toBase58(),
          vaultY: makePubkey(0x75).toBase58(),
          exitDepthQuote: 10,
          totalPoolY: 20,
          binMap: new Map()
        }),
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      mockNativeSol = 2.0;
      const hb = await d2.runHeartbeatCycle();
      assert.equal(hb.ok, true);
      assert.equal(hb.candidateFunnel.stages.onchainProbed, 1);
      assert.equal(hb.candidateFunnel.candidates.length, 1);
      assert.equal(hb.candidateFunnel.candidates[0].pair, 'BONK/SOL');
      assert.equal(hb.candidateFunnel.candidates[0].status, 'WARMING_UP');
      assert.equal(hb.candidateFunnel.candidates[0].rejectCode, 'PRICE_SERIES_WARMING_UP');
      assert.ok(hb.candidateFunnel.candidates[0].rejectReasonZh.length > 0);

      // RESET_BREAKERS runs live reconcileWallet and refuses clearKillSwitch if on-chain positions > 0
      positionsList = [pos];
      const refusedReset = await d2.handleControlCommand({id: 'r1', cmd: 'RESET_BREAKERS', payload: {clearKillSwitch: true}});
      assert.equal(refusedReset.ok, false);
      assert.equal(refusedReset.error, 'RESET_KILLSWITCH_REQUIRES_ZERO_POSITIONS');
      assert.equal(refusedReset.statusCode, 409);

      // With 0 on-chain positions, RESET_BREAKERS succeeds and re-anchors NAV from live snapshot
      positionsList = [];
      const okReset = await d2.handleControlCommand({id: 'r2', cmd: 'RESET_BREAKERS', payload: {clearKillSwitch: true, clearTxFailures: true}});
      assert.equal(okReset.ok, true);
      assert.equal(okReset.result.clearedKillSwitch, true);
      assert.equal(okReset.result.reanchoredDailyNavSol, 5.0);

      // P1-4: RELOAD_CONFIG updates riskCaps in-place WITHOUT wiping txFailurePaused breaker
      await d2.riskGuard.recordTxFailure(new Error('T1'));
      await d2.riskGuard.recordTxFailure(new Error('T2'));
      await d2.riskGuard.recordTxFailure(new Error('T3'));
      assert.equal(d2.riskGuard.getStatus().txFailurePaused, true);
      await saveRuntimeConfig(dir2, {riskCaps: {maxTotalDeploySol: 4.0, maxSolPerPosition: 1.2, maxConcurrentPositions: 3, maxDailyDrawdownPct: 4.5}});
      const reloadKeep = await d2.handleControlCommand({id: 'r3', cmd: 'RELOAD_CONFIG'});
      assert.equal(reloadKeep.ok, true);
      assert.equal(d2.riskGuard.config.maxTotalDeploySol, 4.0);
      assert.equal(d2.riskGuard.getStatus().txFailurePaused, true, 'P1-4: RELOAD_CONFIG must preserve active txFailurePaused breaker');
      assert.equal(d2.riskGuard.getStatus().consecutiveTxFailures, 3);

      // P1-4: SET_MODE PAUSED persists paused: true to runtime-config.json
      const pausePersist = await d2.handleControlCommand({id: 'r4', cmd: 'SET_MODE', payload: {mode: 'PAUSED'}});
      assert.equal(pausePersist.ok, true);
      assert.equal(pausePersist.mode, 'PAUSED');
      const diskAfterPause = JSON.parse(await readFile(join(dir2, 'runtime-config.json'), 'utf8'));
      assert.equal(diskAfterPause.paused, true);

      // P1-1 #3: dryRunHealth.qualifiedForLiveArm requires 2h continuous uptime (not 10m)
      assert.equal(d2.buildLiveStatusSnapshot().dryRunHealth.qualifiedForLiveArm, false);

      // P0-1 regression: EMERGENCY_FLATTEN preview (execute: false) in LIVE mode MUST set forceDryRun: true and stay LIVE
      const wInit = await d2.handleControlCommand({id: 'r4b', cmd: 'WALLET_INIT'});
      assert.equal(wInit.ok, true);
      const armedRes = await d2.handleControlCommand({id: 'r5', cmd: 'SET_MODE', payload: {mode: 'LIVE', confirmPhrase: 'ARM LIVE SOL'}});
      assert.equal(armedRes.ok, true);
      assert.equal(armedRes.mode, 'LIVE');
      const previewRes = await d2.handleControlCommand({id: 'r6', cmd: 'EMERGENCY_FLATTEN', payload: {execute: false}});
      assert.equal(previewRes.ok, true);
      assert.equal(d2.mode, 'LIVE', 'preview must NOT disarm LIVE mode');
      assert.equal(d2FlattenCalls.length, 1);
      assert.equal(d2FlattenCalls[0].forceDryRun, true);
      assert.equal(d2FlattenCalls[0].forceExecute, false);

      await d2.stop();
    } finally {
      await rm(dir2, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P0-2 & P2-5/P2-6: DRY_RUN WS probe verifies WS for qualifiedForLiveArm, DRY_RUN_COOLDOWN keeps sampling, configSummary.updatedAt & deduplicated live-status.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-p02-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const candPool = makePubkey(0x91).toBase58();
    const candMint = makePubkey(0x92).toBase58();
    const lbPairBuf = await encodeLbPairBytes({
      mintX: makePubkey(0x92),
      vaultX: makePubkey(0x93),
      vaultY: makePubkey(0x94),
      activeId: -500,
      binStep: 20
    });

    let nowMs = 1_750_000_000_000;
    const logs = [];
    const wsCallbacks = new Map();
    const mockWs = {
      connected: true,
      isConnected: () => mockWs.connected,
      isConnecting: () => false,
      subscribe: async (pool, cb) => {
        wsCallbacks.set(pool, cb);
        return `sub-${pool}`;
      },
      unsubscribe: async () => {},
      reconnect: async () => { mockWs.connected = true; },
      close: async () => {}
    };

    let openCalls = 0;
    let slotCounter = 320_000_000;
    const reconcileCalls = [];
    const runtimeUpdatedAt = '2026-12-13T08:00:00.000Z';

    const daemon = createLiveDaemon({
      walletPubkey: wallet,
      walletKeypair: kp,
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      dataDir: dir,
      dryRun: true,
      dryRunSimCooldownMs: 300_000,
      initialRuntimeConfig: {
        rpcUrl: 'https://api.mainnet-beta.solana.com',
        walletPubkey: wallet,
        dryRun: true,
        updatedAt: runtimeUpdatedAt
      },
      policyConfig: {minPriceSamples: 2, minSampleIntervalMs: 0},
      nowFn: () => nowMs,
      onLog: (level, msg) => logs.push(`[${level}] ${msg}`),
      wsSubscriber: mockWs,
      reconciler: {
        reconcileWallet: async (_w, opts = {}) => {
          reconcileCalls.push(opts);
          return makeSnapshot({wallet, totalNavSol: 5.0, spendableLiquidSol: 5.0, positions: []});
        }
      },
      txExecutor: {
        executeOpenPureSolBid: async () => {
          openCalls++;
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, positionPubkey: makePubkey(0x99).toBase58()};
        }
      },
      fetchCandidates: async () => [{
        pool: candPool,
        mintX: candMint,
        mintY: WSOL_MINT,
        symbolX: 'STONK',
        assetTier: 'MEME_VETERAN',
        decimalsX: 6,
        decimalsY: 9,
        tvl: 200_000,
        vol24h: 1_500_000,
        fees24h: 3500,
        binStep: 20,
        baseFeePct: 0.2,
        dynFeePct: 0.2,
        holders: 25_000,
        marketCap: 25_000_000,
        solUsd: 180
      }],
      fetchMarket: async () => {
        slotCounter += 25;
        return {
          pool: candPool,
          slot: slotCounter,
          receivedAt: nowMs,
          activeId: -500,
          binStep: 20,
          activePrice: 0.001 * (slotCounter % 50 === 0 ? 1.001 : 0.999),
          mintX: candMint,
          mintY: WSOL_MINT,
          vaultX: makePubkey(0x93).toBase58(),
          vaultY: makePubkey(0x94).toBase58(),
          exitDepthQuote: 20,
          totalPoolY: 40,
          binMap: new Map()
        };
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // Heartbeat 1: subscribes top candidate pool on WS as dry-run probe
    const hb1 = await daemon.runHeartbeatCycle();
    assert.equal(hb1.ok, true);
    assert.equal(wsCallbacks.has(candPool), true, 'DRY_RUN must subscribe top candidate pool on WS');

    // Even after 2h uptime, qualifiedForLiveArm MUST be false before WS delivers a verified message
    nowMs += 2 * 3600 * 1000 + 5000;
    const stBeforeWs = daemon.buildLiveStatusSnapshot();
    assert.equal(stBeforeWs.dryRunHealth.wsVerified, false);
    assert.equal(stBeforeWs.dryRunHealth.qualifiedForLiveArm, false);

    // Check P2-6: configSummary.updatedAt preserved & live-status.json candidateFunnel deduplicated
    assert.equal(stBeforeWs.configSummary.updatedAt, runtimeUpdatedAt);
    assert.ok(Array.isArray(stBeforeWs.candidateFunnel.topCandidates));
    assert.equal('candidates' in stBeforeWs.candidateFunnel, false, 'live-status.json should not duplicate candidates alongside topCandidates');

    // Malformed WS bytes on probe pool must NOT verify WS or increment wsMessageCount
    const badRes = await daemon.handleWsLbPairUpdate({pool: candPool, data: Buffer.from([1, 2, 3, 4]), slot: slotCounter + 1, receivedAt: nowMs});
    assert.equal(badRes.handled, false);
    assert.equal(badRes.reason, 'WS_PROBE_DECODE_ERROR');
    const stAfterBadWs = daemon.buildLiveStatusSnapshot();
    assert.equal(stAfterBadWs.dryRunHealth.wsVerified, false);
    assert.equal(stAfterBadWs.dryRunHealth.wsMessageCount, 0);
    assert.equal(stAfterBadWs.dryRunHealth.qualifiedForLiveArm, false);

    // Deliver a real LbPair WS update on the probe pool -> wsVerified becomes true -> qualifiedForLiveArm becomes true
    const probeRes = await daemon.handleWsLbPairUpdate({pool: candPool, data: lbPairBuf, slot: slotCounter + 2, receivedAt: nowMs});
    assert.equal(probeRes.handled, true);
    assert.equal(probeRes.dryRunProbe, true);

    const stAfterWs = daemon.buildLiveStatusSnapshot();
    assert.equal(stAfterWs.dryRunHealth.wsVerified, true);
    assert.equal(stAfterWs.dryRunHealth.wsMessageCount, 1);
    assert.equal(stAfterWs.dryRunHealth.qualifiedForLiveArm, true);
    assert.ok(logs.some(l => l.includes('WS subscribed pool=') && l.includes('dry-run probe')));
    assert.ok(logs.some(l => l.includes('WS verified on probe pool')));

    // WS disconnect + reconnect must invalidate wsVerified until a new valid WS message arrives
    mockWs.connected = false;
    await daemon.syncWsSubscriptions();
    assert.equal(daemon.buildLiveStatusSnapshot().dryRunHealth.wsVerified, false);
    assert.equal(daemon.buildLiveStatusSnapshot().dryRunHealth.qualifiedForLiveArm, false);

    // SET_MODE PAUSED must immediately clear dryRunWsProbePools & unsubscribe WS
    const pauseRes = await daemon.handleControlCommand({id: 'p1', cmd: 'SET_MODE', payload: {mode: 'PAUSED'}});
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.status.wsStatus.subscribedPools.length, 0);

    // Control-plane RESET_BREAKERS must pass forceFullTokenScan: true
    reconcileCalls.length = 0;
    const resetRes = await daemon.handleControlCommand({id: 'p2', cmd: 'RESET_BREAKERS', payload: {clearKillSwitch: true}});
    assert.equal(resetRes.ok, true);
    assert.equal(reconcileCalls.at(-1)?.forceFullTokenScan, true);

    // Verify DRY_RUN_COOLDOWN still probes & records samples without re-calling executeOpenPureSolBid
    await daemon.stop();

    const dirCool = await mkdtemp(join(tmpdir(), 'dlmm-daemon-cool-'));
    try {
      let coolNow = 1_750_100_000_000;
      let coolSlot = 330_000_000;
      let coolOpenCalls = 0;
      let observedCount = 0;
      const stubPolicy = {
        config: {minPriceSamples: 9},
        observeMarket: () => {
          observedCount++;
          return {features: {sampleCount: observedCount, ready: true, vr4: 0.62, efficiency: 0.18}, toxicFlow: null};
        },
        evaluatePool: () => {
          observedCount++;
          return {
            signal: 'OPEN_PURE_SOL_BID',
            admitted: true,
            assetTier: 'MEME_VETERAN',
            features: {sampleCount: observedCount, ready: true, vr4: 0.62, efficiency: 0.18},
            ev: {netEvDailyPct: 2.5},
            plan: {
              pool: candPool,
              mintX: candMint,
              mintY: WSOL_MINT,
              lowerBinId: -512,
              upperBinId: -501,
              binCount: 12,
              amountYSol: 1.0,
              amountYRaw: '1000000000'
            }
          };
        }
      };
      const dCool = createLiveDaemon({
        walletPubkey: wallet,
        walletKeypair: kp,
        rpcUrl: 'https://api.mainnet-beta.solana.com',
        dataDir: dirCool,
        dryRun: true,
        dryRunSimCooldownMs: 300_000,
        nowFn: () => coolNow,
        wsSubscriber: mockWs,
        policyEngine: stubPolicy,
        reconciler: {
          reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, spendableLiquidSol: 5.0, positions: []})
        },
        txExecutor: {
          executeOpenPureSolBid: async () => {
            coolOpenCalls++;
            return {status: 'DRY_RUN_SIMULATED', broadcasted: false, positionPubkey: makePubkey(0x9a).toBase58()};
          }
        },
        fetchCandidates: async () => [{pool: candPool, mintX: candMint, mintY: WSOL_MINT, symbolX: 'STONK', assetTier: 'MEME_VETERAN'}],
        fetchMarket: async () => {
          coolSlot += 25;
          return {pool: candPool, slot: coolSlot, receivedAt: coolNow, activeId: -500, binStep: 20, activePrice: 0.001, mintX: candMint, mintY: WSOL_MINT, binMap: new Map()};
        },
        telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
      });

      const c1 = await dCool.runHeartbeatCycle();
      assert.equal(c1.ok, true);
      assert.equal(coolOpenCalls, 1);
      assert.equal(observedCount, 1);

      // 10s later: inside DRY_RUN_COOLDOWN -> MUST still probe & observeMarket (observedCount=2), NOT call executeOpenPureSolBid
      coolNow += 10_000;
      const c2 = await dCool.runHeartbeatCycle();
      assert.equal(c2.ok, true);
      assert.equal(coolOpenCalls, 1, 'must not re-open during DRY_RUN_COOLDOWN');
      assert.equal(observedCount, 2, 'must keep sampling price series during DRY_RUN_COOLDOWN');
      assert.equal(c2.candidateFunnel.topCandidates[0].status, 'COOLDOWN');
      assert.equal(c2.candidateFunnel.topCandidates[0].rejectCode, 'DRY_RUN_COOLDOWN');
      assert.equal(c2.candidateFunnel.topCandidates[0].samples, 2, 'samples must reflect real count, not hardcoded minSamplesCfg');
      assert.equal(c2.candidateFunnel.topCandidates[0].vr4, 0.62);

      await dCool.stop();
    } finally {
      await rm(dirCool, {recursive: true, force: true});
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Live-profitability hardening: stale pre-balance fallback prevents false -1 SOL, urgent SL skips pre-RPCs, and pool/global breakdown cooldowns block new opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-hardening-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const poolA = makePubkey(0x91).toBase58();
    const poolB = makePubkey(0x92).toBase58();
    const poolC = makePubkey(0x93).toBase58();
    const mintA = makePubkey(0x94).toBase58();
    const mintB = makePubkey(0x95).toBase58();
    const mintC = makePubkey(0x96).toBase58();

    const posA = makeActivePosition({
      pool: poolA,
      mintX: mintA,
      lowerBinId: 100,
      upperBinId: 112,
      activeId: 113,
      amountX: 0,
      amountXRaw: '0',
      amountY: 1.0,
      amountYRaw: '1000000000',
      feeY: 0.002,
      feeYRaw: '2000000',
      allocatedSol: 1.0
    });
    const posB = {
      ...makeActivePosition({
        pool: poolB,
        mintX: mintB,
        lowerBinId: 200,
        upperBinId: 212,
        activeId: 199,
        amountX: 100,
        amountXRaw: '100000000',
        amountY: 0,
        amountYRaw: '0',
        feeY: 0,
        feeYRaw: '0'
      }),
      allocatedSol: 1.0,
      principalValueSol: 1.0
    };

    let nowMs = 1797300000000;
    let preAtaChecks = 0;
    let openCalls = 0;
    let activeSnapPositions = [posA];
    let currentSpendableSol = 4.0;
    let nextCloseSig = 'sig-bounce-stale';

    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      poolStopLossCooldownMs: 6 * 3600_000,
      globalBreakdownWindowMs: 90 * 60_000,
      globalBreakdownDistinctPools: 2,
      globalBreakdownPauseMs: 3 * 3600_000,
      wsSubscriber: createMockWsSubscriber(),
      rpcCall: async (method) => {
        if (method === 'getTransaction') return null;
        if (method === 'getBalance') return {context: {slot: 500000}, value: Math.round(currentSpendableSol * 1e9)};
        if (method === 'getTokenAccountsByOwner') return {context: {slot: 500000}, value: []};
        return null;
      },
      reconciler: {
        fetchWalletSpendableSol: async () => ({
          slot: 500000,
          nativeSolLamports: BigInt(Math.round(currentSpendableSol * 1e9)),
          nativeSol: currentSpendableSol,
          wsolLamports: 0n,
          wsolSol: 0,
          spendableLiquidSol: currentSpendableSol
        }),
        reconcileWallet: async () => ({
          ...makeSnapshot({
            wallet,
            slot: 500001,
            totalNavSol: 5.0,
            nativeSol: currentSpendableSol,
            positions: activeSnapPositions
          }),
          spendableLiquidSol: currentSpendableSol
        })
      },
      txExecutor: {
        canBroadcast: true,
        executeClosePosition: async () => ({
          status: 'CONFIRMED',
          broadcasted: true,
          signature: nextCloseSig,
          slot: 500001,
          priorityMicroLamports: 50000
        }),
        executeOpenPureSolBid: async () => {
          openCalls++;
          return {status: 'CONFIRMED', broadcasted: true, positionPubkey: makePubkey(0x99).toBase58(), slot: 500005};
        }
      },
      liquidator: {
        getAtaBalanceRaw: async () => {
          preAtaChecks++;
          return {known: true, exists: true, amountRaw: 100000000n};
        },
        liquidateTokenToSol: async () => ({
          status: 'CONFIRMED',
          totalOutSol: 0.985,
          maxConfirmedSlot: 500002,
          chunks: [{status: 'CONFIRMED', broadcasted: true, signature: 'sig-jup-sl'}],
          ataCloseResult: {status: 'NOOP', expectedRentRefundSol: 0}
        }),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        observeMarket: () => ({features: {ready: true, sampleCount: 12, vr4: 0.5, efficiency: 0.2}}),
        evaluatePool: ({position}) => {
          if (position) {
            if (position.pool === poolA && nextCloseSig === 'sig-bounce-stale') {
              return {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'};
            }
            return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'};
          }
          return {
            signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
            plan: {lowerBinId: 90, upperBinId: 101, binCount: 12, amountYSol: 1.0, amountYRaw: '1000000000'},
            ev: {netEvDailyPct: 2.5},
            features: {ready: true, sampleCount: 12, vr4: 0.5, efficiency: 0.2}
          };
        }
      },
      fetchCandidates: async () => [
        {pool: poolA, mintX: mintA, mintY: WSOL_MINT, symbolX: 'AAA', assetTier: 'MEME_VETERAN'},
        {pool: poolC, mintX: mintC, mintY: WSOL_MINT, symbolX: 'CCC', assetTier: 'MEME_VETERAN'}
      ],
      fetchMarket: async (p) => ({
        pool: p,
        slot: 500010,
        receivedAt: nowMs,
        activeId: 105,
        binStep: 20,
        activePrice: 0.01,
        mintX: p === poolA ? mintA : mintC,
        mintY: WSOL_MINT,
        binMap: new Map()
      }),
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // 1. Stale pre-exit balance on BOUNCE_PURE_SOL_LOCK (preSpendable == postSpendable == 4.0 -> rawChainSolOut < 0):
    //    MUST fall back to estimated ~1.002 SOL instead of false 0 SOL / -1.0 SOL PnL!
    daemon.activePositionsByPool.set(poolA, [posA]);
    const bounceBytes = await encodeLbPairBytes({activeId: 113, binStep: 20, mintX: new PublicKey(mintA)});
    const rBounce = await daemon.handleWsLbPairUpdate({pool: poolA, data: bounceBytes, slot: 500002});
    assert.equal(rBounce.actions.length, 1);
    assert.ok(rBounce.actions[0].realizedSolOut > 1.0, `Expected fallback realizedSolOut > 1.0, got ${rBounce.actions[0].realizedSolOut}`);
    assert.ok(rBounce.actions[0].realizedPnlSol > 0, `Expected positive PnL, got ${rBounce.actions[0].realizedPnlSol}`);

    // 2. Urgent STOP_LOSS_BREAKDOWN on poolA (loss -0.015 SOL):
    //    MUST skip pre-close ATA check and place poolA in POOL_STOP_LOSS_COOLDOWN.
    nextCloseSig = 'sig-sl-a';
    const preChecksBeforeSl = preAtaChecks;
    const posASl = {...posA, amountX: 100, amountXRaw: '100000000', amountY: 0, amountYRaw: '0', feeY: 0, feeYRaw: '0'};
    daemon.activePositionsByPool.set(poolA, [posASl]);
    const slBytesA = await encodeLbPairBytes({activeId: 99, binStep: 20, mintX: new PublicKey(mintA)});
    const rSlA = await daemon.handleWsLbPairUpdate({pool: poolA, data: slBytesA, slot: 500003});
    assert.equal(rSlA.actions.length, 1);
    assert.ok(rSlA.actions[0].realizedPnlSol < 0, 'SL on poolA should record a loss');
    assert.equal(preAtaChecks - preChecksBeforeSl, 1, 'urgent SL must skip pre-close getAtaBalanceRaw RPC');

    // Heartbeat right after poolA SL: poolA blocked by POOL_STOP_LOSS_COOLDOWN, poolC still opens
    activeSnapPositions = [];
    const hb1 = await daemon.runHeartbeatCycle();
    const rowA1 = hb1.candidateFunnel.topCandidates.find(r => r.pool === poolA);
    assert.equal(rowA1?.rejectCode, 'POOL_STOP_LOSS_COOLDOWN');
    assert.equal(openCalls, 1, 'only poolC should open while poolA is in cooldown');

    // 3. Second distinct pool (poolB) suffers loss-making SL within 90m -> triggers GLOBAL_BREAKDOWN_PAUSE
    nextCloseSig = 'sig-sl-b';
    daemon.activePositionsByPool.set(poolB, [posB]);
    const slBytesB = await encodeLbPairBytes({activeId: 199, binStep: 20, mintX: new PublicKey(mintB)});
    const rSlB = await daemon.handleWsLbPairUpdate({pool: poolB, data: slBytesB, slot: 500004});
    assert.equal(rSlB.actions.length, 1);
    assert.ok(rSlB.actions[0].realizedPnlSol < 0);

    // Heartbeat after 2nd pool SL: ALL new opens (even clean poolC) blocked by GLOBAL_BREAKDOWN_PAUSE
    daemon.activePositionsByPool.clear();
    const hb2 = await daemon.runHeartbeatCycle();
    const rowC2 = hb2.candidateFunnel.topCandidates.find(r => r.pool === poolC);
    assert.equal(rowC2?.rejectCode, 'GLOBAL_BREAKDOWN_PAUSE');
    assert.equal(openCalls, 1, 'no new opens permitted during GLOBAL_BREAKDOWN_PAUSE');

    // 4. Observability assertions: ledger fields, live-status cooldownStatus, nav-history.jsonl, and cooldown-state.json persistence
    const ledgerLines = (await readFile(join(dir, 'realized-ledger.jsonl'), 'utf8'))
      .trim().split('\n').map(l => JSON.parse(l));
    const bounceRec = ledgerLines.find(r => r.event === 'HARVEST_BOUNCE_PURE_SOL');
    assert.equal(typeof bounceRec.exitElapsedMs, 'number');
    assert.ok(bounceRec.estimatedFeeSol >= 0.002);
    assert.equal(bounceRec.accountingFallback, 'ESTIMATED_STALE_PRE_BALANCE');

    const statusJson = JSON.parse(await readFile(join(dir, 'live-status.json'), 'utf8'));
    assert.equal(statusJson.cooldownStatus?.globalPauseActive, true);
    assert.ok(statusJson.cooldownStatus?.poolCooldowns?.some(c => c.pool === poolA));

    const navHistLines = (await readFile(join(dir, 'nav-history.jsonl'), 'utf8'))
      .trim().split('\n').map(l => JSON.parse(l));
    assert.ok(navHistLines.length >= 1, 'nav-history.jsonl should record periodic NAV snapshots');
    assert.equal(navHistLines[0].totalNavSol, 5.0);

    const cooldownPersisted = JSON.parse(await readFile(join(dir, 'cooldown-state.json'), 'utf8'));
    assert.ok(cooldownPersisted.globalBreakdownPauseUntil > nowMs);
    assert.ok(cooldownPersisted.poolStopLossState[poolA]?.cooldownUntil > nowMs);

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('WS bounce above upperBinId restores amountY (prevents false SOL_STOP_LOSS_PCT) and gas-only breakdown exits skip pool cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-ws-bounce-fix-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const poolA = makePubkey(0xa1).toBase58();
    const mintA = makePubkey(0xa2).toBase58();
    const poolB = makePubkey(0xa3).toBase58();
    const mintB = makePubkey(0xa4).toBase58();

    let nowMs = 1797400000000;
    const seenPosViews = [];
    const exitSignals = [];

    // Use real positive-ev policy engine behavior via evaluatePositionDecision
    const {evaluatePositionDecision} = await import('./positive-ev-policy.mjs');

    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      poolStopLossCooldownMinLossSol: 0.0005,
      wsSubscriber: createMockWsSubscriber(),
      rpcCall: async () => null,
      reconciler: {
        fetchWalletSpendableSol: async () => ({
          slot: 600000,
          nativeSolLamports: 4_000_000_000n,
          nativeSol: 4.0,
          wsolLamports: 0n,
          wsolSol: 0,
          spendableLiquidSol: 4.0
        }),
        reconcileWallet: async () => ({
          ...makeSnapshot({
            wallet,
            slot: 600001,
            totalNavSol: 5.0,
            nativeSol: 4.0,
            positions: []
          }),
          spendableLiquidSol: 4.0
        })
      },
      txExecutor: {
        canBroadcast: true,
        executeClosePosition: async () => ({
          status: 'CONFIRMED',
          broadcasted: true,
          signature: 'sig-ws-bounce-fix',
          slot: 600001,
          priorityMicroLamports: 25000
        })
      },
      liquidator: {
        getAtaBalanceRaw: async () => ({known: true, exists: false, amountRaw: 0n}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        evaluatePool: ({position, market}) => {
          seenPosViews.push({
            pool: position.pool,
            activeId: market.activeId,
            amountX: position.amountX,
            amountY: position.amountY,
            feeY: position.feeY
          });
          if (position.pool === poolB) {
            return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'TOXIC_FLOW_30S'};
          }
          const dec = evaluatePositionDecision({position, market});
          exitSignals.push({trigger: dec.trigger, signal: dec.signal});
          return dec;
        }
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });

    // 1. Partially-filled cached position (amountY=0.4, amountX>0, feeY=0.00005 < 0.0003) bounces above upperBinId=112:
    //    MUST restore amountY >= 1.0 and HOLD_IN_RANGE (NOT false SOL_STOP_LOSS_PCT!).
    const partialTinyFee = {
      ...makeActivePosition({
        pool: poolA,
        mintX: mintA,
        lowerBinId: 100,
        upperBinId: 112,
        activeId: 105,
        amountX: 60,
        amountXRaw: '60000000',
        amountY: 0.4,
        amountYRaw: '400000000',
        feeY: 0.00005,
        feeYRaw: '50000'
      }),
      allocatedSol: 1.0
    };
    daemon.activePositionsByPool.set(poolA, [partialTinyFee]);
    const bounceBytes1 = await encodeLbPairBytes({activeId: 113, binStep: 20, mintX: new PublicKey(mintA)});
    const rHold = await daemon.handleWsLbPairUpdate({pool: poolA, data: bounceBytes1, slot: 600002});
    assert.equal(rHold.actions.length, 0, 'sub-threshold fee bounce must HOLD_IN_RANGE, not false SL');
    assert.equal(seenPosViews[0].amountX, 0);
    assert.equal(seenPosViews[0].amountY, 1.0);
    assert.equal(exitSignals[0].signal, DECISION_SIGNALS.HOLD_IN_RANGE);

    // 2. Same partially-filled cached position with feeY=0.002 >= 0.0003 bounces above upperBinId=112:
    //    MUST emit HARVEST_BOUNCE_PURE_SOL (BOUNCE_PURE_SOL_LOCK), NOT SOL_STOP_LOSS_PCT!
    const partialGoodFee = {...partialTinyFee, feeY: 0.002, feeYRaw: '2000000'};
    daemon.activePositionsByPool.set(poolA, [partialGoodFee]);
    const rHarvest = await daemon.handleWsLbPairUpdate({pool: poolA, data: bounceBytes1, slot: 600003});
    assert.equal(rHarvest.actions.length, 1);
    assert.equal(rHarvest.actions[0].signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
    assert.equal(exitSignals[1].trigger, 'BOUNCE_PURE_SOL_LOCK');

    // 3. Gas-only defensive TOXIC_FLOW_30S exit on poolB (realizedPnlSol ~= -0.000025 SOL > -0.0005 SOL):
    //    MUST NOT place poolB into stop-loss cooldown!
    const gasOnlyPosB = {
      ...makeActivePosition({
        pool: poolB,
        mintX: mintB,
        lowerBinId: 200,
        upperBinId: 212,
        activeId: 214,
        amountX: 0,
        amountXRaw: '0',
        amountY: 1.0,
        amountYRaw: '1000000000',
        feeY: 0,
        feeYRaw: '0'
      }),
      allocatedSol: 1.0
    };
    daemon.activePositionsByPool.set(poolB, [gasOnlyPosB]);
    const toxBytesB = await encodeLbPairBytes({activeId: 214, binStep: 20, mintX: new PublicKey(mintB)});
    const rTox = await daemon.handleWsLbPairUpdate({pool: poolB, data: toxBytesB, slot: 600004});
    assert.equal(rTox.actions.length, 1);
    assert.ok(rTox.actions[0].realizedPnlSol < 0 && rTox.actions[0].realizedPnlSol > -0.0005, `Expected gas-only tiny loss, got ${rTox.actions[0].realizedPnlSol}`);
    const statusAfter = daemon.buildLiveStatusSnapshot();
    assert.equal(statusAfter.cooldownStatus.poolCooldowns.length, 0, 'gas-only defensive exit must not trigger 6h pool cooldown');
    assert.equal(statusAfter.cooldownStatus.globalPauseActive, false);

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Mode safety: PAUSED from LIVE keeps protective LIVE exits; DRY_RUN simulated exits never drop real positions or cost basis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-mode-safety-'));
  const dirDry = await mkdtemp(join(tmpdir(), 'dlmm-daemon-mode-safety-dry-'));
  const silentTg = {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})};
  const breakdownPolicy = {
    evaluatePool: ({market}) => (market.activeId < 200
      ? {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'}
      : {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: null})
  };
  try {
    // --- Part A: LIVE -> PAUSED must keep the armed executor for exits & persist armed flags ---
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const poolA = makePubkey(0xb1).toBase58();
    const mintA = makePubkey(0xb2).toBase58();
    let liveCloseCalls = 0;
    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      wsSubscriber: createMockWsSubscriber(),
      rpcCall: async () => null,
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 700000, nativeSolLamports: 4_000_000_000n, nativeSol: 4.0, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.0}),
        reconcileWallet: async () => ({...makeSnapshot({wallet, slot: 700001, totalNavSol: 5.0, nativeSol: 4.0, positions: []}), spendableLiquidSol: 4.0})
      },
      txExecutor: {
        canBroadcast: true,
        executeClosePosition: async () => {
          liveCloseCalls++;
          return {status: 'CONFIRMED', broadcasted: true, signature: 'sig-paused-protective', slot: 700001, priorityMicroLamports: 25000};
        }
      },
      liquidator: {
        getAtaBalanceRaw: async () => ({known: true, exists: false, amountRaw: 0n}),
        liquidateTokenToSol: async () => ({status: 'NOOP', totalOutSol: 0, chunks: []}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: breakdownPolicy,
      telegram: silentTg
    });

    const posA = {...makeActivePosition({pool: poolA, mintX: mintA, lowerBinId: 200, upperBinId: 211, activeId: 205, amountX: 0, amountXRaw: '0', amountY: 1.0, amountYRaw: '1000000000'}), allocatedSol: 1.0};
    daemon.activePositionsByPool.set(poolA, [posA]);

    const pauseRes = await daemon.handleControlCommand({id: 'ms1', cmd: 'SET_MODE', payload: {mode: 'PAUSED'}});
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.mode, 'PAUSED');
    assert.equal(pauseRes.exitsArmed, true, 'PAUSED from LIVE must keep protective exits armed');
    assert.equal(daemon.liveTradingArmed, true);
    assert.equal(daemon.dryRun, false);
    const disk = JSON.parse(await readFile(join(dir, 'runtime-config.json'), 'utf8'));
    assert.equal(disk.paused, true);
    assert.equal(disk.dryRun, false, 'PAUSED must persist dryRun=false so restart resumes protective LIVE exits');
    assert.equal(disk.liveTradingArmed, true);

    const breakBytes = await encodeLbPairBytes({activeId: 195, binStep: 20, mintX: new PublicKey(mintA)});
    const rBreak = await daemon.handleWsLbPairUpdate({pool: poolA, data: breakBytes, slot: 700002});
    assert.equal(rBreak.actions.length, 1);
    assert.equal(liveCloseCalls, 1, 'PAUSED must still BROADCAST the stop-loss close on a real position');
    assert.equal(daemon.activePositionsByPool.has(poolA), false, 'confirmed close removes the position');
    await daemon.stop();

    // --- Part B: DRY_RUN simulated exit must keep the real position, its entry-meta, and be throttled ---
    const poolB = makePubkey(0xb3).toBase58();
    const mintB = makePubkey(0xb4).toBase58();
    let simCloseCalls = 0;
    let nowMs = 1_797_500_000_000;
    const dDry = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dirDry,
      dryRun: true,
      nowFn: () => nowMs,
      wsSubscriber: createMockWsSubscriber(),
      reconciler: {reconcileWallet: async () => makeSnapshot({wallet, slot: 700010, totalNavSol: 5.0, positions: []})},
      txExecutor: {
        canBroadcast: false,
        executeClosePosition: async () => {
          simCloseCalls++;
          return {status: 'DRY_RUN_SIMULATED', broadcasted: false, priorityMicroLamports: 10000, simulation: {ok: true, unitsConsumed: 120000}};
        }
      },
      liquidator: {
        liquidateTokenToSol: async () => ({status: 'DRY_RUN_SIMULATED', totalOutSol: 0.99, chunks: [{chunkIndex: 1}]}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: breakdownPolicy,
      telegram: silentTg
    });
    const posB = makeActivePosition({pool: poolB, mintX: mintB, lowerBinId: 200, upperBinId: 211, activeId: 205, amountX: 0, amountXRaw: '0', amountY: 1.0, amountYRaw: '1000000000'});
    dDry.activePositionsByPool.set(poolB, [posB]);
    dDry.entryMetaByPosition.set(posB.address, {pool: poolB, mintX: mintB, allocatedSol: 1.0, openedAt: nowMs - 60_000});

    const breakBytesB = await encodeLbPairBytes({activeId: 195, binStep: 20, mintX: new PublicKey(mintB)});
    await dDry.handleWsLbPairUpdate({pool: poolB, data: breakBytesB, slot: 700011});
    assert.equal(simCloseCalls, 1);
    assert.equal(dDry.activePositionsByPool.get(poolB)?.length, 1, 'simulated close must NOT drop the real on-chain position');
    assert.equal(dDry.entryMetaByPosition.get(posB.address)?.allocatedSol, 1.0, 'simulated close must NOT delete cost basis (allocatedSol)');

    nowMs += 10_000;
    const rThrottled = await dDry.handleWsLbPairUpdate({pool: poolB, data: breakBytesB, slot: 700012});
    assert.equal(simCloseCalls, 1, 'repeated simulated exits on the same real position must be throttled');
    assert.equal(rThrottled.actions[0]?.status, 'DRY_RUN_EXIT_THROTTLED');
    await dDry.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
    await rm(dirDry, {recursive: true, force: true});
  }
});

test('Exit ledger records feeXSol/feeYSol/swapCostSol and in-range time tracked across WS ticks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-ledger-fields-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const pool = makePubkey(0xc1).toBase58();
    const mint = makePubkey(0xc2).toBase58();
    let nowMs = 1_797_600_000_000;
    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      wsSubscriber: createMockWsSubscriber(),
      rpcCall: async () => null,
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 800000, nativeSolLamports: 4_000_000_000n, nativeSol: 4.0, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.0}),
        reconcileWallet: async () => ({...makeSnapshot({wallet, slot: 800001, totalNavSol: 5.0, nativeSol: 4.0, positions: []}), spendableLiquidSol: 4.0})
      },
      txExecutor: {
        canBroadcast: true,
        executeClosePosition: async () => ({status: 'CONFIRMED', broadcasted: true, signature: 'sig-ledger-fields', slot: 800001, priorityMicroLamports: 25000})
      },
      liquidator: {
        getAtaBalanceRaw: async () => ({known: true, exists: false, amountRaw: 0n}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        evaluatePool: ({market}) => (market.activeId > 211
          ? {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'}
          : {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: null})
      },
      telegram: {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})}
    });
    const pos = {...makeActivePosition({pool, mintX: mint, lowerBinId: 200, upperBinId: 211, activeId: 212, amountX: 0, amountXRaw: '0', amountY: 1.0, amountYRaw: '1000000000', feeY: 0.002, feeYRaw: '2000000', feeX: 0.5}), allocatedSol: 1.0};
    daemon.activePositionsByPool.set(pool, [pos]);

    // t0: above range (start tracking) -> +30s in range -> +60s back above range -> harvest
    await daemon.handleWsLbPairUpdate({pool, data: await encodeLbPairBytes({activeId: 211, binStep: 20, mintX: new PublicKey(mint)}), slot: 800002});
    nowMs += 30_000;
    await daemon.handleWsLbPairUpdate({pool, data: await encodeLbPairBytes({activeId: 205, binStep: 20, mintX: new PublicKey(mint)}), slot: 800003});
    nowMs += 60_000;
    const r = await daemon.handleWsLbPairUpdate({pool, data: await encodeLbPairBytes({activeId: 213, binStep: 20, mintX: new PublicKey(mint)}), slot: 800004});
    assert.equal(r.actions.length, 1);

    const lines = (await readFile(join(dir, 'realized-ledger.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const row = lines.find(l => l.event === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
    assert.ok(row, 'harvest row recorded');
    assert.equal(row.feeYSol, 0.002);
    assert.ok(row.feeXSol > 0, 'feeX valued in SOL');
    assert.equal(row.swapCostSol, 0, 'no Jupiter swap on pure-SOL harvest');
    assert.equal(row.inRangeTrackedSec, 90);
    assert.equal(row.inRangeSec, 90, 'in range from activeId 211 (t0) through 205 until the 213 bounce');
    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Regression: SET_MODE DRY_RUN warns on unmanaged live positions, swapCostSol is signed, and stale entry-meta is pruned while preserving knownPoolByMint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-review-fixes-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const pool = makePubkey(0xd1).toBase58();
    const mint = makePubkey(0xd2).toBase58();
    const stalePool = makePubkey(0xd3).toBase58();
    const staleMint = makePubkey(0xd4).toBase58();
    const activePosAddr = makePubkey(0xd5).toBase58();
    const stalePosAddr = makePubkey(0xd6).toBase58();
    const freshPosAddr = makePubkey(0xd7).toBase58();
    let nowMs = 1_797_700_000_000;
    const logs = [];
    const tgMsgs = [];

    const activePos = {
      ...makeActivePosition({
        pool,
        mintX: mint,
        lowerBinId: 200,
        upperBinId: 211,
        activeId: 205,
        amountX: 100,
        amountXRaw: '100000000',
        amountY: 0,
        amountYRaw: '0',
        feeX: 0,
        feeXRaw: '0',
        feeY: 0,
        feeYRaw: '0'
      }),
      address: activePosAddr,
      allocatedSol: 1.0
    };

    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      wsSubscriber: createMockWsSubscriber(),
      rpcCall: async () => null,
      onLog: (lvl, msg) => logs.push(`[${lvl}] ${msg}`),
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 900000, nativeSolLamports: 4_000_000_000n, nativeSol: 4.0, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.0}),
        reconcileWallet: async () => ({
          ...makeSnapshot({wallet, slot: 900001, totalNavSol: 5.0, nativeSol: 4.0, positions: [activePos]}),
          spendableLiquidSol: 4.0
        })
      },
      txExecutor: {
        canBroadcast: true,
        executeClosePosition: async () => ({status: 'CONFIRMED', broadcasted: true, signature: 'sig-signed-slip', slot: 900005, priorityMicroLamports: 25000})
      },
      liquidator: {
        // Post-close ATA has 100 Token X (decimals=6); at activePrice ~0.0014887, expectedXSol ~0.1489; Jupiter fills at 0.16 SOL (rebound -> negative swapCostSol)
        getAtaBalanceRaw: async () => ({known: true, exists: true, amountRaw: 100_000_000n}),
        liquidateTokenToSol: async () => ({status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.16, maxConfirmedSlot: 900006, chunks: [{signature: 'sig-jup-1'}], ataCloseResult: {status: 'CONFIRMED', expectedRentRefundSol: 0.00203928, batches: []}}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        evaluatePool: ({market}) => (market.activeId < 200
          ? {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'}
          : {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: null})
      },
      telegram: {enabled: true, send: async msg => { tgMsgs.push(msg); return {sent: true}; }, getStats: () => ({enabled: true, sentCount: tgMsgs.length, errorCount: 0})}
    });

    // Seed entry-meta with 1 active position, 1 old stale closed position (>60s old), and 1 newly opened position (<60s grace)
    daemon.entryMetaByPosition.set(activePosAddr, {pool, mintX: mint, allocatedSol: 1.0, openedAt: nowMs - 600_000});
    daemon.entryMetaByPosition.set(stalePosAddr, {pool: stalePool, mintX: staleMint, allocatedSol: 1.0, openedAt: nowMs - 600_000});
    daemon.entryMetaByPosition.set(freshPosAddr, {pool: stalePool, mintX: staleMint, allocatedSol: 1.0, openedAt: nowMs - 10_000});

    // 1. Heartbeat cycle 1 (includeV1Positions=true) prunes stalePosAddr while keeping activePosAddr & freshPosAddr, and preserves staleMint -> stalePool
    const hb1 = await daemon.runHeartbeatCycle();
    assert.equal(hb1.ok, true);
    assert.equal(daemon.entryMetaByPosition.has(stalePosAddr), false, 'stale closed entry-meta must be pruned');
    assert.equal(daemon.entryMetaByPosition.has(activePosAddr), true, 'active on-chain position entry-meta must stay');
    assert.equal(daemon.entryMetaByPosition.has(freshPosAddr), true, 'freshly opened entry-meta within grace window must stay');
    const persistedMeta = JSON.parse(await readFile(join(dir, 'entry-meta.json'), 'utf8'));
    assert.equal(persistedMeta.knownPoolByMint[staleMint], stalePool, 'pruning entry-meta must preserve knownPoolByMint');

    // 2. Breakdown exit where Jupiter gets a better fill than trigger activePrice -> signed negative swapCostSol (not clamped to 0)
    await daemon.handleWsLbPairUpdate({pool, data: await encodeLbPairBytes({activeId: 195, binStep: 20, mintX: new PublicKey(mint)}), slot: 900004});
    const rows = (await readFile(join(dir, 'realized-ledger.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const exitRow = rows.find(r => r.event === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
    assert.ok(exitRow, 'breakdown exit recorded');
    assert.ok(exitRow.slippageBps < 0, `expected negative slippageBps on rebound, got ${exitRow.slippageBps}`);
    assert.ok(exitRow.swapCostSol < 0, `expected signed negative swapCostSol on rebound, got ${exitRow.swapCostSol}`);

    // 3. SET_MODE DRY_RUN from LIVE with an active real position must log WARN and alert Telegram
    daemon.activePositionsByPool.set(pool, [activePos]);
    const dryRes = await daemon.handleControlCommand({id: 'dry-warn-1', cmd: 'SET_MODE', payload: {mode: 'DRY_RUN'}});
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.mode, 'DRY_RUN');
    assert.ok(logs.some(l => l.includes('[WARN]') && l.includes('SET_MODE DRY_RUN') && l.includes('NON-ARMED mode')), 'SET_MODE DRY_RUN must log unmanaged position warning');
    assert.ok(tgMsgs.some(m => m.includes('SET_MODE DRY_RUN') && m.includes('NON-ARMED mode')), 'SET_MODE DRY_RUN must alert Telegram');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Optional high-utilization daemon flags: excludeCooldownBeforeSlice, maxCandidatesWhenActive, keepWarmDuringCooldown, and dynamicSizingConfig', async () => {
  const dirDefault = await mkdtemp(join(tmpdir(), 'dlmm-daemon-opt-def-'));
  const dirOpt = await mkdtemp(join(tmpdir(), 'dlmm-daemon-opt-on-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const silentTg = {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})};

    // 4 valid MEME_VETERAN candidates sorted by fees24h/tvl descending
    const makeApiPool = (seed, fees24h) => ({
      address: makePubkey(seed).toBase58(),
      token_x: {address: makePubkey(seed + 0x20).toBase58(), symbol: `T${seed}`, decimals: 6, holders: 20000, market_cap: 20e6},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 160000,
      volume: {'24h': 1000000},
      fees: {'24h': fees24h},
      bin_step: 20,
      base_fee_pct: 0.20,
      current_price: 0.001
    });
    const apiPools = [
      makeApiPool(0xe1, 5000),
      makeApiPool(0xe2, 4000),
      makeApiPool(0xe3, 3000),
      makeApiPool(0xe4, 2000)
    ];
    const pool1 = apiPools[0].address;
    const mint1 = apiPools[0].token_x.address;
    const pool2 = apiPools[1].address;
    const pool3 = apiPools[2].address;
    const pool4 = apiPools[3].address;

    const makeSnapForMarket = (pool, mintX, binDepthSol = 10) => {
      const binMap = new Map();
      for (let off = -15; off <= 15; off++) {
        const binId = 100 + off;
        const pq = K.qPrice(binId, 20n);
        const price = q64ToHumanPrice(pq.toString(), 6, 9);
        const yH = binId <= 100 ? binDepthSol : 0;
        const xH = binId >= 100 ? binDepthSol / price : 0;
        const ay = BigInt(Math.round(yH * 1e9));
        const ax = BigInt(Math.round(xH * 1e6));
        binMap.set(binId, {
          binId,
          priceQ64Raw: pq.toString(),
          price,
          amountXRaw: ax.toString(),
          amountYRaw: ay.toString(),
          xHuman: xH,
          yHuman: yH,
          valueInQuote: yH + xH * price,
          liquiditySupplyRaw: (ay * K.Q + ax * pq).toString(),
          feeXPerTokenRaw: '0',
          feeYPerTokenRaw: '0'
        });
      }
      return {
        pool,
        slot: 950000,
        receivedAt: 1_800_000_000_000,
        mintX,
        mintY: WSOL_MINT,
        vaultX: makePubkey(0xf1).toBase58(),
        vaultY: makePubkey(0xf2).toBase58(),
        decimalsX: 6,
        decimalsY: 9,
        binStep: 20,
        activeId: 100,
        activePrice: binMap.get(100).price,
        feeParams: {baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, protocolShare: 500},
        totalPoolX: 1000,
        totalPoolY: 200,
        exitDepthQuote: 50,
        binMap
      };
    };

    // 1. Default behavior: excludeCooldownBeforeSlice=false, maxCandidatesWhenActive=4
    const activePos1 = makeActivePosition({pool: pool1, mintX: mint1, lowerBinId: 88, upperBinId: 99, activeId: 100, feeY: 0});
    const probedDefault = [];
    const daemonDef = createLiveDaemon({
      walletPubkey: wallet,
      dataDir: dirDefault,
      dryRun: true,
      enableDefaultCandidateScanner: true,
      maxCandidatesWhenIdle: 2,
      fetcher: async () => new Response(JSON.stringify({data: apiPools}), {status: 200}),
      fetchMarket: async p => {
        probedDefault.push(p);
        return makeSnapForMarket(p, makePubkey(0xf9).toBase58());
      },
      reconciler: {
        reconcileWallet: async () => makeSnapshot({wallet, totalNavSol: 5.0, spendableLiquidSol: 4.0, positions: [activePos1]})
      },
      txExecutor: {canBroadcast: false, executeOpenPureSolBid: async () => ({status: 'DRY_RUN_SIMULATED'})},
      liquidator: {liquidateTokenToSol: async () => ({status: 'NOOP'}), closeEmptyAtas: async () => ({status: 'NOOP'})},
      wsSubscriber: createMockWsSubscriber(),
      telegram: silentTg
    });
    const hbDef = await daemonDef.runHeartbeatCycle();
    assert.equal(hbDef.ok, true);
    // Default maxCandidatesWhenActive is 4, and active pool1 was NOT excluded before slice (so topCandidates includes pool1)
    assert.equal(hbDef.candidateFunnel.topCandidates[0].pool, pool1);
    await daemonDef.stop();

    // 2. With excludeCooldownBeforeSlice=true & maxCandidatesWhenActive=2, pool1 (active) is excluded BEFORE slice so pool2 & pool3 are probed
    const probedOpt = [];
    const openedSizes = [];
    let nowMs = 1_800_000_000_000;
    const daemonOpt = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dirOpt,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      enableDefaultCandidateScanner: true,
      maxCandidatesWhenIdle: 2,
      maxCandidatesWhenActive: 2,
      excludeCooldownBeforeSlice: true,
      keepWarmDuringCooldown: true,
      riskConfig: {maxSolPerPosition: 2.0, maxTotalDeploySol: 4.5, maxConcurrentPositions: 4},
      dynamicSizingConfig: {enabled: true, minSolPerPosition: 0.5, maxSolPerPosition: 2.0, maxBinCrowdingPct: 18},
      fetcher: async () => new Response(JSON.stringify({data: apiPools}), {status: 200}),
      fetchMarket: async (p, cand) => {
        probedOpt.push(p);
        return {...makeSnapForMarket(p, cand?.mintX || makePubkey(0xf8).toBase58()), receivedAt: nowMs};
      },
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 950000, nativeSolLamports: 4_500_000_000n, nativeSol: 4.5, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.5}),
        reconcileWallet: async () => makeSnapshot({wallet, slot: 950000, totalNavSol: 5.5, spendableLiquidSol: 4.5, positions: [activePos1]})
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async ({plan}) => {
          openedSizes.push({pool: plan.pool, amountYSol: plan.amountYSol, amountX: plan.amountX, perpHedgeAllowed: plan.perpHedgeAllowed});
          return {status: 'CONFIRMED', broadcasted: true, positionPubkey: makePubkey(0xfa).toBase58(), signature: 'sig-dyn-open', slot: 950001, priorityMicroLamports: 25000};
        },
        executeClosePosition: async () => ({status: 'CONFIRMED', broadcasted: true, signature: 'sig-sl-warm', slot: 950002, priorityMicroLamports: 25000})
      },
      liquidator: {
        getAtaBalanceRaw: async () => ({known: true, exists: true, amountRaw: 100_000_000n}),
        liquidateTokenToSol: async () => ({status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.90, maxConfirmedSlot: 950003, chunks: [{signature: 'sig-j'}], ataCloseResult: {status: 'NOOP', batches: []}}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        observeMarket: m => {
          return {features: {sampleCount: 5, ready: false, vr4: 0.6, efficiency: 0.2}, toxicFlow: {bidMarkoutBps: null}};
        },
        evaluatePool: ({market, position, allocSol}) => {
          if (position) return {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: null};
          return {
            signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
            admitted: true,
            assetTier: 'MEME_VETERAN',
            features: {sampleCount: 12, ready: true, vr4: 0.55, efficiency: 0.2},
            ev: {netEvDailyPct: 12.5},
            plan: {
              pool: market.pool, mintX: market.mintX, mintY: WSOL_MINT, symbolX: 'T',
              shape: 'spot', amountX: 0, amountXRaw: '0', amountYSol: allocSol,
              amountYRaw: String(Math.round(allocSol * 1e9)),
              lowerBinId: 90, upperBinId: 99, binCount: 10, perpHedgeAllowed: false
            }
          };
        }
      },
      wsSubscriber: createMockWsSubscriber(),
      telegram: silentTg
    });

    const hbOpt = await daemonOpt.runHeartbeatCycle();
    assert.equal(hbOpt.ok, true);
    // pool1 excluded before slice(0, 2) -> pool2 and pool3 selected!
    assert.equal(hbOpt.candidateFunnel.topCandidates.some(r => r.pool === pool1), false);
    assert.ok(hbOpt.candidateFunnel.topCandidates.some(r => r.pool === pool2));
    assert.ok(hbOpt.candidateFunnel.topCandidates.some(r => r.pool === pool3));
    // Dynamic sizing opened at max 2.0 SOL (pure SOL, no perps)
    assert.equal(openedSizes.length, 2);
    assert.equal(openedSizes[0].amountYSol, 2.0);
    assert.equal(openedSizes[0].amountX, 0);
    assert.equal(openedSizes[0].perpHedgeAllowed, false);

    // 3. Test keepWarmDuringCooldown: trigger GLOBAL_BREAKDOWN_PAUSE via 2 SL cooldowns on direct fetchCandidates,
    //    verify observeMarket is called during pause without opening!
    await daemonOpt.stop();

    const dirWarm = await mkdtemp(join(tmpdir(), 'dlmm-daemon-warm-'));
    try {
      let observeCalls = 0;
      let warmOpenCalls = 0;
      let warmNow = 1_800_100_000_000;
      const poolW1 = makePubkey(0xe5).toBase58();
      const mintW1 = makePubkey(0xe6).toBase58();
      const poolW2 = makePubkey(0xe7).toBase58();
      const mintW2 = makePubkey(0xe8).toBase58();
      const poolW3 = makePubkey(0xe9).toBase58();
      const mintW3 = makePubkey(0xea).toBase58();
      const posW1 = {...makeActivePosition({pool: poolW1, mintX: mintW1, lowerBinId: 100, upperBinId: 111, activeId: 105, amountX: 100, amountXRaw: '100000000', amountY: 0, amountYRaw: '0'}), allocatedSol: 1.0};
      const posW2 = {...makeActivePosition({pool: poolW2, mintX: mintW2, lowerBinId: 100, upperBinId: 111, activeId: 105, amountX: 100, amountXRaw: '100000000', amountY: 0, amountYRaw: '0'}), allocatedSol: 1.0};

      const dWarm = createLiveDaemon({
        walletKeypair: kp,
        dataDir: dirWarm,
        dryRun: false,
        liveTradingArmed: true,
        nowFn: () => warmNow,
        sleep: async () => {},
        txFetchRetryDelayMs: 1,
        keepWarmDuringCooldown: true,
        fetchCandidates: async () => [{pool: poolW3, mintX: mintW3, symbolX: 'W3', assetTier: 'MEME_VETERAN'}],
        fetchMarket: async p => ({...makeSnapForMarket(p, mintW3), receivedAt: warmNow}),
        reconciler: {
          fetchWalletSpendableSol: async () => ({slot: 960000, nativeSolLamports: 4_000_000_000n, nativeSol: 4.0, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.0}),
          reconcileWallet: async () => makeSnapshot({wallet, slot: 960000, totalNavSol: 5.0, spendableLiquidSol: 4.0, positions: []})
        },
        txExecutor: {
          canBroadcast: true,
          executeOpenPureSolBid: async () => { warmOpenCalls++; return {status: 'CONFIRMED', broadcasted: true}; },
          executeClosePosition: async () => ({status: 'CONFIRMED', broadcasted: true, signature: 'sig-w-sl', slot: 960001, priorityMicroLamports: 25000})
        },
        liquidator: {
          getAtaBalanceRaw: async () => ({known: true, exists: true, amountRaw: 100_000_000n}),
          liquidateTokenToSol: async () => ({status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.90, maxConfirmedSlot: 960002, chunks: [{signature: 'sig-wj'}], ataCloseResult: {status: 'NOOP', batches: []}}),
          closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
        },
        policyEngine: {
          observeMarket: () => {
            observeCalls++;
            return {features: {sampleCount: observeCalls, ready: false, vr4: 0.6, efficiency: 0.2}, toxicFlow: {bidMarkoutBps: null}};
          },
          evaluatePool: ({market, position}) => (position
            ? (market.activeId < 100 ? {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'} : {signal: DECISION_SIGNALS.HOLD_IN_RANGE})
            : {signal: DECISION_SIGNALS.NO_LP})
        },
        wsSubscriber: createMockWsSubscriber(),
        telegram: silentTg
      });

      dWarm.activePositionsByPool.set(poolW1, [posW1]);
      await dWarm.handleWsLbPairUpdate({pool: poolW1, data: await encodeLbPairBytes({activeId: 99, binStep: 20, mintX: new PublicKey(mintW1)}), slot: 960001});
      dWarm.activePositionsByPool.set(poolW2, [posW2]);
      await dWarm.handleWsLbPairUpdate({pool: poolW2, data: await encodeLbPairBytes({activeId: 99, binStep: 20, mintX: new PublicKey(mintW2)}), slot: 960002});

      const hbWarm = await dWarm.runHeartbeatCycle();
      assert.equal(hbWarm.ok, true);
      assert.equal(observeCalls, 3, 'keepWarmDuringCooldown must call policy.observeMarket for GLOBAL_BREAKDOWN_PAUSE candidate and cooled-down pools');
      assert.equal(warmOpenCalls, 0, 'keepWarmDuringCooldown must NOT open positions during GLOBAL_BREAKDOWN_PAUSE');
      assert.equal(hbWarm.candidateFunnel.topCandidates[0].rejectCode, 'GLOBAL_BREAKDOWN_PAUSE');
      assert.equal(hbWarm.candidateFunnel.topCandidates[0].samples, 1);

      await dWarm.stop();
    } finally {
      await rm(dirWarm, {recursive: true, force: true});
    }
  } finally {
    await rm(dirDefault, {recursive: true, force: true});
    await rm(dirOpt, {recursive: true, force: true});
  }
});

test('R1 Carbon fixes: excludeCooldownBeforeSlice + keepWarmDuringCooldown warms POOL_STOP_LOSS_COOLDOWN pools, fetcher allows cap up to 50, and bounce post-close liquidation aligns slippageBps & swapCostSol', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-r1-fixes-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const silentTg = {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})};

    // 1. createDefaultMeteoraCandidateFetcher allows maxCandidates up to 50 (e.g. 24)
    const manyPools = Array.from({length: 30}, (_, i) => ({
      address: makePubkey(i + 1).toBase58(),
      token_x: {address: makePubkey(i + 51).toBase58(), symbol: `M${i}`, decimals: 6, holders: 20000, market_cap: 20e6},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 160000,
      volume: {'24h': 1000000},
      fees: {'24h': 3000 - i * 10},
      bin_step: 20,
      base_fee_pct: 0.20,
      current_price: 0.001
    }));
    const fetcher24 = createDefaultMeteoraCandidateFetcher({
      fetcher: async () => new Response(JSON.stringify({data: manyPools}), {status: 200}),
      maxCandidates: 24
    });
    const res24 = await fetcher24();
    assert.equal(res24.length, 24, 'createDefaultMeteoraCandidateFetcher must allow cap up to 50 (not clamped at 12)');

    // 2. excludeCooldownBeforeSlice: true + keepWarmDuringCooldown: true on POOL_STOP_LOSS_COOLDOWN:
    //    Pool1 enters POOL_STOP_LOSS_COOLDOWN; with maxCandidatesWhenIdle=1, Pool1 is excluded before slice
    //    so Pool2 gets opened AND Pool1 still receives policy.observeMarket warmup without opening!
    const pool1 = manyPools[0].address;
    const mint1 = manyPools[0].token_x.address;
    const pool2 = manyPools[1].address;
    const mint2 = manyPools[1].token_x.address;
    let nowMs = 1_800_200_000_000;
    const observedPools = [];
    const openedPools = [];

    const makeMkt = (pool, mintX) => ({
      pool,
      slot: 970000,
      receivedAt: nowMs,
      mintX,
      mintY: WSOL_MINT,
      vaultX: makePubkey(0xf3).toBase58(),
      vaultY: makePubkey(0xf4).toBase58(),
      decimalsX: 6,
      decimalsY: 9,
      binStep: 20,
      activeId: 100,
      activePrice: q64ToHumanPrice(K.qPrice(100, 20n).toString(), 6, 9),
      feeParams: {baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, protocolShare: 500},
      totalPoolX: 1000,
      totalPoolY: 200,
      exitDepthQuote: 50,
      binMap: new Map()
    });

    const slPos1 = {
      ...makeActivePosition({pool: pool1, mintX: mint1, lowerBinId: 100, upperBinId: 111, activeId: 105, amountX: 100, amountXRaw: '100000000', amountY: 0, amountYRaw: '0'}),
      allocatedSol: 1.0
    };

    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: false,
      liveTradingArmed: true,
      nowFn: () => nowMs,
      sleep: async () => {},
      txFetchRetryDelayMs: 1,
      enableDefaultCandidateScanner: true,
      maxCandidatesWhenIdle: 1,
      excludeCooldownBeforeSlice: true,
      keepWarmDuringCooldown: true,
      fetcher: async () => new Response(JSON.stringify({data: manyPools.slice(0, 2)}), {status: 200}),
      fetchMarket: async (p, cand) => makeMkt(p, cand?.mintX || mint1),
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 970000, nativeSolLamports: 4_000_000_000n, nativeSol: 4.0, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.0}),
        reconcileWallet: async () => makeSnapshot({wallet, slot: 970000, totalNavSol: 5.0, spendableLiquidSol: 4.0, positions: []})
      },
      txExecutor: {
        canBroadcast: true,
        executeOpenPureSolBid: async ({plan}) => {
          openedPools.push(plan.pool);
          return {status: 'CONFIRMED', broadcasted: true, positionPubkey: makePubkey(0xfb).toBase58(), signature: 'sig-open-p2', slot: 970001, priorityMicroLamports: 25000};
        },
        executeClosePosition: async () => ({status: 'CONFIRMED', broadcasted: true, signature: 'sig-close-r1', slot: 970002, priorityMicroLamports: 25000})
      },
      liquidator: {
        getAtaBalanceRaw: async () => ({known: true, exists: true, amountRaw: 100_000_000n}),
        liquidateTokenToSol: async () => ({status: 'CONFIRMED', broadcasted: true, totalOutSol: 0.10, maxConfirmedSlot: 970003, chunks: [{signature: 'sig-jup-r1'}], ataCloseResult: {status: 'NOOP', batches: []}}),
        closeEmptyAtas: async () => ({status: 'NOOP', closedCount: 0, expectedRentRefundSol: 0})
      },
      policyEngine: {
        observeMarket: m => {
          observedPools.push(m.pool);
          return {features: {sampleCount: 4, ready: false, vr4: 0.6, efficiency: 0.2}, toxicFlow: {bidMarkoutBps: null}};
        },
        evaluatePool: ({market, position, allocSol}) => {
          if (position) {
            if (market.activeId < 100) return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'};
            if (market.activeId > 111) return {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'};
            return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
          }
          return {
            signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
            admitted: true,
            assetTier: 'MEME_VETERAN',
            features: {sampleCount: 12, ready: true, vr4: 0.55, efficiency: 0.2},
            ev: {netEvDailyPct: 5.0},
            plan: {
              pool: market.pool, mintX: market.mintX, mintY: WSOL_MINT, symbolX: 'M',
              shape: 'spot', amountX: 0, amountXRaw: '0', amountYSol: allocSol,
              amountYRaw: String(Math.round(allocSol * 1e9)),
              lowerBinId: 90, upperBinId: 99, binCount: 10, perpHedgeAllowed: false
            }
          };
        }
      },
      wsSubscriber: createMockWsSubscriber(),
      telegram: silentTg
    });

    // Put pool1 into POOL_STOP_LOSS_COOLDOWN via WS breakdown
    daemon.activePositionsByPool.set(pool1, [slPos1]);
    await daemon.handleWsLbPairUpdate({pool: pool1, data: await encodeLbPairBytes({activeId: 99, binStep: 20, mintX: new PublicKey(mint1)}), slot: 970001});
    assert.deepEqual(openedPools, []);

    // Heartbeat cycle: pool1 excluded before slice -> pool2 opened, AND pool1 still warmed up via observeMarket without opening
    const hb = await daemon.runHeartbeatCycle();
    assert.equal(hb.ok, true);
    assert.deepEqual(openedPools, [pool2], 'uncooled pool2 must open past excluded cooled-down pool1');
    assert.ok(observedPools.includes(pool1), 'cooled-down pool1 must still be warmed up via observeMarket');

    // 3. Bounce post-close liquidation aligns slippageBps with swapCostSol (both signed & consistent)
    const bouncePos = {
      ...makeActivePosition({pool: pool2, mintX: mint2, lowerBinId: 100, upperBinId: 111, activeId: 112, amountX: 0, amountXRaw: '0', amountY: 1.0, amountYRaw: '1000000000', feeY: 0.002}),
      allocatedSol: 1.0
    };
    daemon.activePositionsByPool.set(pool2, [bouncePos]);
    await daemon.handleWsLbPairUpdate({pool: pool2, data: await encodeLbPairBytes({activeId: 112, binStep: 20, mintX: new PublicKey(mint2)}), slot: 970004});
    const rows = (await readFile(join(dir, 'realized-ledger.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const bounceRow = rows.find(r => r.event === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
    assert.ok(bounceRow, 'bounce harvest recorded');
    assert.ok(bounceRow.swapCostSol > 0, 'bounce post-close liquidation swapCostSol recorded');
    assert.ok(bounceRow.slippageBps > 0, 'bounce post-close liquidation slippageBps must align with swapCostSol');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('PAUSED idle RPC throttling skips redundant reconcileWallet when flat & disarmed, but resumes after interval, on mutation, or when positions exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-daemon-paused-throttle-'));
  try {
    const kp = Keypair.generate();
    const wallet = kp.publicKey.toBase58();
    const silentTg = {enabled: false, send: async () => ({sent: false}), getStats: () => ({enabled: false, sentCount: 0, errorCount: 0})};
    let nowMs = 1_800_300_000_000;
    let reconcileCalls = 0;
    let mockPositions = [];

    const daemon = createLiveDaemon({
      walletKeypair: kp,
      dataDir: dir,
      dryRun: true,
      liveTradingArmed: false,
      paused: true,
      pausedIdleReconcileIntervalMs: 60_000,
      nowFn: () => nowMs,
      sleep: async () => {},
      reconciler: {
        fetchWalletSpendableSol: async () => ({slot: 980000, nativeSolLamports: 4_960_000_000n, nativeSol: 4.96, wsolLamports: 0n, wsolSol: 0, spendableLiquidSol: 4.96}),
        reconcileWallet: async () => {
          reconcileCalls++;
          return makeSnapshot({wallet, slot: 980000 + reconcileCalls, totalNavSol: 4.96, spendableLiquidSol: 4.96, positions: mockPositions});
        }
      },
      wsSubscriber: createMockWsSubscriber(),
      telegram: silentTg
    });

    // 1. Cycle 1 always reconciles
    const hb1 = await daemon.runHeartbeatCycle();
    assert.equal(hb1.ok, true);
    assert.equal(hb1.mode, 'PAUSED');
    assert.equal(reconcileCalls, 1);

    // 2. 10s later, flat & disarmed PAUSED cycle is throttled (0 RPC calls)
    nowMs += 10_000;
    const hb2 = await daemon.runHeartbeatCycle();
    assert.equal(hb2.ok, true);
    assert.equal(hb2.pausedIdleThrottled, true);
    assert.equal(reconcileCalls, 1, 'flat disarmed PAUSED heartbeat within 60s must skip reconcileWallet');

    // 3. After 60s elapsed, reconciles again
    nowMs += 55_000;
    const hb3 = await daemon.runHeartbeatCycle();
    assert.equal(hb3.ok, true);
    assert.notEqual(hb3.pausedIdleThrottled, true);
    assert.equal(reconcileCalls, 2, 'PAUSED heartbeat after 60s interval must reconcileWallet');

    // 4. Control-plane mutation resets throttle immediately
    nowMs += 5_000;
    await daemon.handleControlCommand({id: 'm1', cmd: 'SET_MODE', payload: {mode: 'PAUSED'}});
    const hb4 = await daemon.runHeartbeatCycle();
    assert.equal(hb4.ok, true);
    assert.notEqual(hb4.pausedIdleThrottled, true);
    assert.equal(reconcileCalls, 3, 'control mutation must clear PAUSED idle throttle immediately');

    // 5. If an open position appears, PAUSED must NEVER throttle protective reconciles
    const pPool = makePubkey(0xe1).toBase58();
    const pMint = makePubkey(0xe2).toBase58();
    mockPositions = [makeActivePosition({pool: pPool, mintX: pMint, lowerBinId: 100, upperBinId: 111, activeId: 105, amountX: 0, amountXRaw: '0', amountY: 1, amountYRaw: '1000000000'})];
    nowMs += 65_000;
    await daemon.runHeartbeatCycle();
    assert.equal(reconcileCalls, 4);
    nowMs += 10_000;
    const hbPos = await daemon.runHeartbeatCycle();
    assert.notEqual(hbPos.pausedIdleThrottled, true);
    assert.equal(reconcileCalls, 5, 'PAUSED with active position must keep 10s protective reconciliation');

    await daemon.stop();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
