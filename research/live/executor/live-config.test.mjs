import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateKey, sign as cryptoSign} from 'node:crypto';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import bs58 from 'bs58';
import {Keypair, PublicKey} from '@solana/web3.js';
import {
  WITHDRAW_FEE_BUFFER_LAMPORTS,
  bindAndLockPhantomOwner,
  createPhantomBindChallenge,
  createRpcQuotaTracker,
  deriveWsUrlFromRpc,
  ensureCockpitAuthToken,
  executePureSolWithdrawal,
  initIsolatedHotWallet,
  loadRuntimeConfig,
  maskRuntimeConfig,
  readWithdrawLock,
  saveRuntimeConfig,
  verifyPhantomSignature
} from './live-config.mjs';

// Helper: sign message with a Solana Keypair using Node built-in Ed25519 PKCS8
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function signWithSolanaKeypair(kp, message) {
  const seed = Buffer.from(kp.secretKey.slice(0, 32));
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privKey = createPrivateKey({key: pkcs8, format: 'der', type: 'pkcs8'});
  return cryptoSign(null, Buffer.from(message, 'utf8'), privKey);
}

test('deriveWsUrlFromRpc rewrites ZAN /node/v1/ -> /node/ws/v1/ and preserves already-ws ZAN & other providers', () => {
  assert.equal(
    deriveWsUrlFromRpc('https://api.zan.top/node/v1/solana/mainnet/abc1234567890def1234567890abcdef'),
    'wss://api.zan.top/node/ws/v1/solana/mainnet/abc1234567890def1234567890abcdef'
  );
  assert.equal(
    deriveWsUrlFromRpc('wss://api.zan.top/node/ws/v1/solana/mainnet/abc1234567890def1234567890abcdef'),
    'wss://api.zan.top/node/ws/v1/solana/mainnet/abc1234567890def1234567890abcdef'
  );
  assert.equal(
    deriveWsUrlFromRpc('https://mainnet.helius-rpc.com/?api-key=secret123456'),
    'wss://mainnet.helius-rpc.com/?api-key=secret123456'
  );
  assert.equal(
    deriveWsUrlFromRpc('http://127.0.0.1:8899'),
    'ws://127.0.0.1:8899/'
  );
});

test('runtime-config validates bounds, preserves write-only secrets, auto-disarms on RPC/wallet change, and masks secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-live-cfg-'));
  try {
    const zanKey = '9f8e7d6c5b4a3210fedcba9876543210';
    const zanUrl = `https://api.zan.top/node/v1/solana/mainnet/${zanKey}`;
    const saved1 = await saveRuntimeConfig(dir, {
      rpcUrl: zanUrl,
      jupiterApiKey: 'jup_secret_987654',
      telegramBotToken: '123456:TG_SECRET_TOKEN',
      telegramChatId: '-10012345',
      riskCaps: {
        maxTotalDeploySol: 4.5,
        maxSolPerPosition: 1.5,
        maxConcurrentPositions: 3,
        maxDailyDrawdownPct: 4.0
      },
      zanMonthlyCreditLimit: 60_000_000,
      pauseShadowArenaWhenLiveRunning: true
    });

    assert.equal(saved1.rpcUrl, zanUrl);
    assert.equal(saved1.wsUrl, `wss://api.zan.top/node/ws/v1/solana/mainnet/${zanKey}`);
    assert.equal(saved1.dryRun, true);
    assert.equal(saved1.liveTradingArmed, false);
    assert.equal(saved1.zanDailyCreditBudget, 2_000_000);

    if (process.platform !== 'win32') {
      const st = await stat(join(dir, 'runtime-config.json'));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Arm live mode, then update only riskCaps with blank secrets -> preserves secrets & armed state
    await saveRuntimeConfig(dir, {dryRun: false, liveTradingArmed: true});
    const saved2 = await saveRuntimeConfig(dir, {
      rpcUrl: '',
      jupiterApiKey: '',
      telegramBotToken: '',
      riskCaps: {maxDailyDrawdownPct: 3.5}
    });
    assert.equal(saved2.rpcUrl, zanUrl);
    assert.equal(saved2.jupiterApiKey, 'jup_secret_987654');
    assert.equal(saved2.telegramBotToken, '123456:TG_SECRET_TOKEN');
    assert.equal(saved2.dryRun, false);
    assert.equal(saved2.liveTradingArmed, true);

    // Changing RPC URL auto-disarms live trading
    const saved3 = await saveRuntimeConfig(dir, {
      rpcUrl: 'https://api.zan.top/node/v1/solana/mainnet/11112222333344445555666677778888'
    });
    assert.equal(saved3.dryRun, true);
    assert.equal(saved3.liveTradingArmed, false);

    // Nested zanQuotaConfig & paused persistence + rpcConfigured/wsConfigured in maskRuntimeConfig
    const savedNested = await saveRuntimeConfig(dir, {
      zanQuotaConfig: {monthlyCreditLimit: 80_000_000, dailyCreditBudget: 2_500_000},
      paused: true
    });
    assert.equal(savedNested.zanMonthlyCreditLimit, 80_000_000);
    assert.equal(savedNested.zanDailyCreditBudget, 2_500_000);
    assert.equal(savedNested.paused, true);

    // Masked view leaks ZERO raw secrets
    const masked = maskRuntimeConfig(savedNested);
    const maskedStr = JSON.stringify(masked);
    assert.ok(!maskedStr.includes('11112222333344445555666677778888'));
    assert.ok(!maskedStr.includes('jup_secret_987654'));
    assert.ok(!maskedStr.includes('TG_SECRET_TOKEN'));
    assert.equal(masked.hasRpcUrl, true);
    assert.equal(masked.rpcConfigured, true);
    assert.equal(masked.wsConfigured, true);
    assert.equal(masked.paused, true);
    assert.equal(masked.zanQuotaConfig.monthlyCreditLimit, 80_000_000);
    assert.equal(masked.zanQuotaConfig.dailyCreditBudget, 2_500_000);
    assert.equal(masked.hasJupiterApiKey, true);
    assert.equal(masked.hasTelegramBotToken, true);
    assert.equal(masked.rpcHost, 'api.zan.top');
    assert.ok(masked.rpcUrlMasked.includes('••••8888'));
    assert.ok(masked.wsUrlMasked.includes('/node/ws/v1/'));

    // Reject invalid URLs & out-of-range risk caps
    await assert.rejects(() => saveRuntimeConfig(dir, {rpcUrl: 'http://evil.example.com'}), /INVALID_RPC_URL/);
    await assert.rejects(() => saveRuntimeConfig(dir, {riskCaps: {maxTotalDeploySol: 100}}), /maxTotalDeploySol/);
    await assert.rejects(() => saveRuntimeConfig(dir, {riskCaps: {maxConcurrentPositions: 0}}), /maxConcurrentPositions/);
    await assert.rejects(() => saveRuntimeConfig(dir, {riskCaps: {maxDailyDrawdownPct: 25}}), /maxDailyDrawdownPct/);

    const reloaded = await loadRuntimeConfig(dir);
    assert.equal(reloaded.rpcUrl, saved3.rpcUrl);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('initIsolatedHotWallet creates 0600 wallet-keypair.json exclusively and refuses overwrite (409)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-wallet-init-'));
  try {
    const res = await initIsolatedHotWallet(dir);
    assert.ok(new PublicKey(res.walletPubkey));
    assert.equal('secretKey' in res, false, 'must never return secretKey bytes');

    if (process.platform !== 'win32') {
      const st = await stat(res.keypairPath);
      assert.equal(st.mode & 0o777, 0o600);
    }

    await assert.rejects(
      () => initIsolatedHotWallet(dir),
      err => err.code === 'WALLET_ALREADY_EXISTS' && err.statusCode === 409
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Phantom Ed25519 signature verification & withdraw-lock.json (0600) lock enforcement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-phantom-lock-'));
  try {
    const ownerKp = Keypair.generate();
    const otherKp = Keypair.generate();
    const ownerPk = ownerKp.publicKey.toBase58();
    const otherPk = otherKp.publicKey.toBase58();

    const ch = createPhantomBindChallenge({walletPubkey: Keypair.generate().publicKey.toBase58(), ownerPhantomPubkey: ownerPk});
    assert.ok(ch.message.includes(ownerPk));
    assert.ok(ch.expiresAtMs > ch.issuedAtMs);

    const sigBytes = signWithSolanaKeypair(ownerKp, ch.message);
    const sigBase58 = bs58.encode(sigBytes);

    assert.equal(verifyPhantomSignature({publicKeyBase58: ownerPk, message: ch.message, signatureBase58OrBytes: sigBytes}), true);
    assert.equal(verifyPhantomSignature({publicKeyBase58: ownerPk, message: ch.message, signatureBase58OrBytes: sigBase58}), true);
    assert.equal(verifyPhantomSignature({publicKeyBase58: ownerPk, message: ch.message + '!', signatureBase58OrBytes: sigBase58}), false);
    assert.equal(verifyPhantomSignature({publicKeyBase58: otherPk, message: ch.message, signatureBase58OrBytes: sigBase58}), false);

    // Reject bad signature
    await assert.rejects(
      () => bindAndLockPhantomOwner(dir, {ownerPhantomPubkey: ownerPk, message: ch.message + 'tampered', signature: sigBase58}),
      err => err.code === 'INVALID_PHANTOM_SIGNATURE' && err.statusCode === 401
    );

    // Bind & lock valid signature
    const lock = await bindAndLockPhantomOwner(dir, {ownerPhantomPubkey: ownerPk, message: ch.message, signature: sigBase58});
    assert.equal(lock.ownerPhantomPubkey, ownerPk);
    assert.equal(lock.locked, true);

    if (process.platform !== 'win32') {
      const st = await stat(join(dir, 'withdraw-lock.json'));
      assert.equal(st.mode & 0o777, 0o600);
    }

    const diskLock = await readWithdrawLock(dir);
    assert.equal(diskLock.ownerPhantomPubkey, ownerPk);

    // Never downgrade locked: true -> false even if same owner re-binds with lock: false
    const chSame = createPhantomBindChallenge({ownerPhantomPubkey: ownerPk});
    const sigSame = bs58.encode(signWithSolanaKeypair(ownerKp, chSame.message));
    const rebindSame = await bindAndLockPhantomOwner(dir, {ownerPhantomPubkey: ownerPk, message: chSame.message, signature: sigSame, lock: false});
    assert.equal(rebindSame.locked, true, 'P2-1: withdraw-lock.json must NEVER downgrade locked: true -> false');

    // Refuse re-binding to a DIFFERENT Phantom pubkey once locked
    const ch2 = createPhantomBindChallenge({ownerPhantomPubkey: otherPk});
    const sig2 = bs58.encode(signWithSolanaKeypair(otherKp, ch2.message));
    await assert.rejects(
      () => bindAndLockPhantomOwner(dir, {ownerPhantomPubkey: otherPk, message: ch2.message, signature: sig2}),
      err => err.code === 'WITHDRAW_ADDRESS_LOCKED' && err.statusCode === 409
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('executePureSolWithdrawal enforces locked Phantom destination, simulates WSOL unwrap + transfer preview & live execute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-withdraw-'));
  try {
    const hotKp = Keypair.generate();
    const ownerKp = Keypair.generate();
    const attackerPk = Keypair.generate().publicKey.toBase58();
    const ownerPk = ownerKp.publicKey.toBase58();

    const ch = createPhantomBindChallenge({walletPubkey: hotKp.publicKey.toBase58(), ownerPhantomPubkey: ownerPk});
    const sig = bs58.encode(signWithSolanaKeypair(ownerKp, ch.message));
    await bindAndLockPhantomOwner(dir, {ownerPhantomPubkey: ownerPk, message: ch.message, signature: sig});

    // Reject withdrawal to non-locked address
    await assert.rejects(
      () => executePureSolWithdrawal({
        rpcUrl: 'https://api.mainnet-beta.solana.com',
        dataDir: dir,
        walletKeypair: hotKp,
        destinationPubkey: attackerPk,
        amountSol: 0.5,
        execute: false
      }),
      err => err.code === 'WITHDRAW_DESTINATION_NOT_LOCKED_OWNER' && err.statusCode === 403
    );

    assert.equal(WITHDRAW_FEE_BUFFER_LAMPORTS, 1_500_000n, 'P0-1: withdrawal rent buffer must be >= 1_500_000n (0.0015 SOL)');

    const rpcCalls = [];
    let mockOpenPositions = [];
    const mockCallRpc = async (method, params) => {
      rpcCalls.push(method);
      if (method === 'getProgramAccounts') {
        return mockOpenPositions;
      }
      if (method === 'getMultipleAccounts') {
        const addrs = params[0];
        if (addrs.length === 2) {
          return {
            context: {slot: 310_000_000},
            value: [
              {lamports: 1_500_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111'},
              {lamports: 500_000_000, data: ['', 'base64'], owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'}
            ]
          };
        }
        return {context: {slot: 310_000_001}, value: [{lamports: 2_000_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111'}]};
      }
      if (method === 'getRecentPrioritizationFees') return [{prioritizationFee: 10000}];
      if (method === 'getLatestBlockhash') return {context: {slot: 310_000_000}, value: {blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 310_000_100}};
      if (method === 'simulateTransaction') return {context: {slot: 310_000_000}, value: {err: null, unitsConsumed: 35000, logs: []}};
      if (method === 'sendTransaction') return '5MockSig11111111111111111111111111111111111111111111111111111111111111111111111111111111';
      if (method === 'getSignatureStatuses') return {value: [{err: null, slot: 310_000_002, confirmationStatus: 'confirmed'}]};
      return null;
    };

    // P0-1: Open on-chain Meteora position MUST block withdrawal with 409 POSITIONS_STILL_OPEN
    mockOpenPositions = [{pubkey: Keypair.generate().publicKey.toBase58(), account: {data: ['', 'base64']}}];
    const blockedByPos = await executePureSolWithdrawal({
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      dataDir: dir,
      walletKeypair: hotKp,
      destinationPubkey: ownerPk,
      amountSol: null,
      execute: true,
      callRpc: mockCallRpc
    });
    assert.equal(blockedByPos.ok, false);
    assert.equal(blockedByPos.status, 'POSITIONS_STILL_OPEN');
    assert.equal(blockedByPos.statusCode, 409);
    assert.equal(blockedByPos.activePositionsCount, 1);
    assert.ok(!rpcCalls.includes('sendTransaction'), 'must NEVER send tx when positions are open on-chain');

    // Clear open positions -> Dry-run preview (MAX sweep)
    mockOpenPositions = [];
    const preview = await executePureSolWithdrawal({
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      dataDir: dir,
      walletKeypair: hotKp,
      destinationPubkey: ownerPk,
      amountSol: null,
      execute: false,
      callRpc: mockCallRpc
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.mode, 'DRY_RUN_PREVIEW');
    assert.equal(preview.destinationPubkey, ownerPk);
    assert.equal(preview.unwrapWsolSol, 0.5);
    assert.equal(preview.estimatedFeeSol, 0.0015);
    assert.equal(preview.transferSol, 1.9985);
    assert.equal(preview.simulation.ok, true);

    // Live execute
    const live = await executePureSolWithdrawal({
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      dataDir: dir,
      walletKeypair: hotKp,
      destinationPubkey: ownerPk,
      amountSol: 1.0,
      execute: true,
      callRpc: mockCallRpc
    });
    assert.equal(live.ok, true);
    assert.equal(live.mode, 'EXECUTED');
    assert.equal(live.transferSol, 1.0);
    assert.ok(live.signature);
    assert.ok(rpcCalls.includes('sendTransaction'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('createRpcQuotaTracker tracks ZAN credits, rolling 1m/1h, 429s, p50/p95 latency, and persists 0600 across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-rpc-quota-'));
  try {
    let now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const tracker = createRpcQuotaTracker({
      dataDir: dir,
      monthlyCreditLimit: 50_000_000,
      dailyCreditBudget: 1_000_000,
      persistIntervalMs: 60_000,
      nowFn: () => now
    });
    await tracker.load();

    tracker.record({method: 'getProgramAccounts', latencyMs: 120, ok: true, is429: false, tsMs: now});
    tracker.record({method: 'getMultipleAccounts', latencyMs: 40, ok: true, is429: false, tsMs: now + 1000});
    tracker.record({method: 'getTokenAccountsByOwner', latencyMs: 80, ok: false, is429: true, tsMs: now + 2000});
    tracker.record({method: 'simulateTransaction', latencyMs: 250, ok: true, is429: false, tsMs: now + 3000});
    tracker.record({method: 'getSlot', latencyMs: 20, ok: true, is429: false, tsMs: now + 4000});

    const snap = tracker.getSnapshot(now + 5000);
    assert.equal(snap.callsTodayUtc, 5);
    assert.equal(snap.creditsTodayUtc, 50 + 10 + 20 + 20 + 5);
    assert.equal(snap.callsLast1m, 5);
    assert.equal(snap.rateLimit429CountToday, 1);
    assert.equal(snap.byMethod.getProgramAccounts.credits, 50);
    assert.equal(snap.byMethod.other.calls, 1);
    assert.equal(snap.p50LatencyMs, 80);
    assert.equal(snap.p95LatencyMs, 250);

    await tracker.flush();
    if (process.platform !== 'win32') {
      const st = await stat(tracker.filePath);
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Restart reloads daily/monthly totals
    const tracker2 = createRpcQuotaTracker({dataDir: dir, nowFn: () => now + 10_000});
    await tracker2.load();
    const snap2 = tracker2.getSnapshot(now + 10_000);
    assert.equal(snap2.callsTodayUtc, 5);
    assert.equal(snap2.creditsTodayUtc, 105);
    assert.equal(snap2.rateLimit429CountToday, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('ensureCockpitAuthToken prefers envToken and otherwise creates 0600 cockpit-auth.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-auth-tok-'));
  try {
    const fromEnv = await ensureCockpitAuthToken(dir, 'env-super-secret-token-123');
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.token, 'env-super-secret-token-123');

    const created = await ensureCockpitAuthToken(dir, '');
    assert.equal(created.source, 'file');
    assert.ok(created.token.length >= 32);
    if (process.platform !== 'win32') {
      const st = await stat(created.path);
      assert.equal(st.mode & 0o777, 0o600);
    }

    const reloaded = await ensureCockpitAuthToken(dir, '');
    assert.equal(reloaded.token, created.token);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
