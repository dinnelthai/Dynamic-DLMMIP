import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRiskGuard, redactSecrets, resolveRiskConfigFromEnv} from './risk-guard.mjs';

test('risk-guard enforces MAX_TOTAL_DEPLOY_SOL, MAX_SOL_PER_POSITION, MAX_CONCURRENT_POSITIONS & gas reserve', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-caps-'));
  try {
    const guard = createRiskGuard({dataDir: dir});
    await guard.init();

    assert.equal(guard.config.maxTotalDeploySol, 3.0);
    assert.equal(guard.config.maxSolPerPosition, 1.0);
    assert.equal(guard.config.maxConcurrentPositions, 2);

    // Valid open within all caps
    const ok1 = await guard.canOpenPosition({
      requestedSol: 1.0,
      activePositionsCount: 0,
      currentDeployedSol: 0,
      spendableLiquidSol: 2.5
    });
    assert.equal(ok1.allowed, true);
    assert.equal(ok1.approvedSol, 1.0);
    assert.equal(ok1.remainingDeploySol, 2.0);

    // Exceeds MAX_SOL_PER_POSITION (1.0)
    const tooBig = await guard.canOpenPosition({
      requestedSol: 1.25,
      activePositionsCount: 0,
      currentDeployedSol: 0,
      spendableLiquidSol: 5.0
    });
    assert.equal(tooBig.allowed, false);
    assert.equal(tooBig.rejectCode, 'MAX_SOL_PER_POSITION_EXCEEDED');

    // Exceeds MAX_CONCURRENT_POSITIONS (2)
    const tooMany = await guard.canOpenPosition({
      requestedSol: 0.5,
      activePositionsCount: 2,
      currentDeployedSol: 1.5,
      spendableLiquidSol: 5.0
    });
    assert.equal(tooMany.allowed, false);
    assert.equal(tooMany.rejectCode, 'MAX_CONCURRENT_POSITIONS_REACHED');

    // Exceeds MAX_TOTAL_DEPLOY_SOL (3.0)
    const tooMuchTotal = await guard.canOpenPosition({
      requestedSol: 0.8,
      activePositionsCount: 1,
      currentDeployedSol: 2.5,
      spendableLiquidSol: 5.0
    });
    assert.equal(tooMuchTotal.allowed, false);
    assert.equal(tooMuchTotal.rejectCode, 'MAX_TOTAL_DEPLOY_SOL_EXCEEDED');

    // Insufficient spendable SOL after 0.08 reserve
    const lowLiquid = await guard.canOpenPosition({
      requestedSol: 0.5,
      activePositionsCount: 0,
      currentDeployedSol: 0,
      spendableLiquidSol: 0.52
    });
    assert.equal(lowLiquid.allowed, false);
    assert.equal(lowLiquid.rejectCode, 'INSUFFICIENT_SPENDABLE_SOL');

    // computeSafeAllocSol clamps cleanly
    assert.equal(guard.computeSafeAllocSol({desiredSol: 2.0, currentDeployedSol: 2.4, spendableLiquidSol: 5.0}), 0.6);
    assert.equal(guard.computeSafeAllocSol({desiredSol: 1.0, currentDeployedSol: 0, spendableLiquidSol: 0.58}), 0.5);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('risk-guard persists daily NAV baseline (0600) across kill -9 restart and triggers kill-switch + emergency-flatten at 3.0% DD', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-dd-'));
  try {
    const fixedNow = Date.UTC(2026, 4, 10, 12, 0, 0);
    const flattenCalls = [];
    const alerts = [];

    // Process 1: establishes daily high-water NAV = 10.0 SOL -> rises to 10.5 SOL
    const guard1 = createRiskGuard({
      dataDir: dir,
      nowFn: () => fixedNow,
      onEmergencyFlatten: async ctx => {
        flattenCalls.push(ctx);
        return {mode: 'DRY_RUN', summary: {positionsProcessed: 1}};
      },
      onAlert: a => alerts.push(a)
    });

    const r1 = await guard1.evaluateDailyDrawdown(10.0);
    assert.equal(r1.ok, true);
    assert.equal(r1.drawdownPct, 0);

    const r2 = await guard1.evaluateDailyDrawdown(10.5);
    assert.equal(r2.ok, true);
    assert.equal(r2.referenceNavSol, 10.5);

    // Verify 0600 permissions on risk-state.json
    if (process.platform !== 'win32') {
      const st = await stat(guard1.statePath);
      assert.equal(st.mode & 0o777, 0o600, 'risk-state.json must have 0600 permissions');
    }

    // Simulate kill -9 restart: brand new RiskGuard instance in same dataDir
    const guard2 = createRiskGuard({
      dataDir: dir,
      nowFn: () => fixedNow + 60_000,
      onEmergencyFlatten: async ctx => {
        flattenCalls.push(ctx);
        return {mode: 'DRY_RUN', summary: {positionsProcessed: 2}};
      },
      onAlert: a => alerts.push(a)
    });
    await guard2.init();
    assert.equal(guard2.getStatus().dailyState.dayHighNavSol, 10.5, 'must restore high-water baseline from disk');

    // 2.0% drop from 10.5 -> 10.29 SOL: still below 3.0% threshold
    const r3 = await guard2.evaluateDailyDrawdown(10.29);
    assert.equal(r3.ok, true);
    assert.equal(r3.killSwitchActive, false);
    assert.equal(flattenCalls.length, 0);

    // 3.05% drop from 10.5 -> 10.18 SOL: MUST trigger emergency-flatten + .killswitch
    const r4 = await guard2.evaluateDailyDrawdown(10.18);
    assert.equal(r4.ok, false);
    assert.equal(r4.killSwitchActive, true);
    assert.equal(r4.newlyTriggered, true);
    assert.equal(flattenCalls.length, 1);
    assert.ok(r4.drawdownPct >= 3.0);

    // Verify .killswitch file exists with 0600 permissions and valid JSON
    const ksRaw = JSON.parse(await readFile(guard2.killSwitchPath, 'utf8'));
    assert.equal(ksRaw.flattenStatus, 'EXECUTED');
    assert.equal(ksRaw.referenceNavSol, 10.5);
    assert.equal(ksRaw.currentNavSol, 10.18);
    if (process.platform !== 'win32') {
      const st = await stat(guard2.killSwitchPath);
      assert.equal(st.mode & 0o777, 0o600, '.killswitch must have 0600 permissions');
    }
    assert.ok(alerts.some(a => a.event === 'KILLSWITCH_TRIGGERED'));

    // New opens must be permanently blocked
    const openCheck = await guard2.canOpenPosition({requestedSol: 0.5, activePositionsCount: 0, currentDeployedSol: 0});
    assert.equal(openCheck.allowed, false);
    assert.equal(openCheck.rejectCode, 'KILLSWITCH_ACTIVE');

    // Another restart MUST still see .killswitch on startup and block opens
    const guard3 = createRiskGuard({dataDir: dir, nowFn: () => fixedNow + 120_000});
    await guard3.init();
    assert.equal(guard3.isKillSwitchActive(), true);
    const openCheck3 = await guard3.canOpenPosition({requestedSol: 0.5, activePositionsCount: 0, currentDeployedSol: 0});
    assert.equal(openCheck3.allowed, false);
    assert.equal(openCheck3.rejectCode, 'KILLSWITCH_ACTIVE');

    // Manual removal of .killswitch restores trading on fresh start
    await unlink(guard3.killSwitchPath);
    const guard4 = createRiskGuard({dataDir: dir, nowFn: () => fixedNow + 180_000});
    await guard4.init();
    assert.equal(guard4.isKillSwitchActive(), false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('risk-guard detects pre-existing .killswitch on startup even if unparseable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-preks-'));
  try {
    await writeFile(join(dir, '.killswitch'), 'MANUAL_LOCK\n', {mode: 0o600});
    const guard = createRiskGuard({dataDir: dir});
    await guard.init();
    assert.equal(guard.isKillSwitchActive(), true);
    const open = await guard.canOpenPosition({requestedSol: 0.5});
    assert.equal(open.allowed, false);
    assert.equal(open.rejectCode, 'KILLSWITCH_ACTIVE');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('risk-guard pauses new opens after 3 consecutive tx failures or >60s RPC disconnect without blocking emergency closes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-cb-'));
  try {
    let now = 1_700_000_000_000;
    const alerts = [];
    const guard = createRiskGuard({
      dataDir: dir,
      nowFn: () => now,
      onAlert: a => alerts.push(a)
    });
    await guard.init();

    // 2 tx failures -> still open
    await guard.recordTxFailure(new Error('SIM_ERR_1'));
    await guard.recordTxFailure(new Error('SIM_ERR_2'));
    assert.equal((await guard.canOpenPosition({requestedSol: 0.5})).allowed, true);

    // 3rd consecutive tx failure -> pauses new opens & alerts
    await guard.recordTxFailure(new Error('SIM_ERR_3'));
    const blockedTx = await guard.canOpenPosition({requestedSol: 0.5});
    assert.equal(blockedTx.allowed, false);
    assert.equal(blockedTx.rejectCode, 'CIRCUIT_BREAKER_TX_FAILURES');
    assert.equal(guard.canExecuteEmergencyClose(), true, 'emergency closes must NEVER be blocked');
    assert.ok(alerts.some(a => a.event === 'CIRCUIT_BREAKER_TX_FAILURES'));

    // Tx success resets consecutive failure circuit breaker
    guard.recordTxSuccess();
    assert.equal((await guard.canOpenPosition({requestedSol: 0.5})).allowed, true);

    // RPC disconnect > 60s -> pauses new opens & alerts
    await guard.recordRpcFailure(new Error('RPC_TIMEOUT'), now);
    now += 30_000;
    assert.equal((await guard.canOpenPosition({requestedSol: 0.5})).allowed, true);
    now += 35_000; // total 65s > 60s
    const blockedRpc = await guard.canOpenPosition({requestedSol: 0.5});
    assert.equal(blockedRpc.allowed, false);
    assert.equal(blockedRpc.rejectCode, 'CIRCUIT_BREAKER_RPC_DISCONNECT');
    assert.equal(guard.canExecuteEmergencyClose(), true, 'emergency closes must NEVER be blocked during RPC pause');
    assert.ok(alerts.some(a => a.event === 'CIRCUIT_BREAKER_RPC_DISCONNECT'));

    // RPC recovery clears pause
    now += 5_000;
    await guard.recordRpcHealthy(now);
    assert.equal((await guard.canOpenPosition({requestedSol: 0.5})).allowed, true);
    assert.ok(alerts.some(a => a.event === 'CIRCUIT_BREAKER_RPC_RECOVERED'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P0-2/P0-3/P1-3/P2-1: nativeSol rent cap, partial flatten status, secret redaction, and background cleanup breaker hygiene', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-reg-'));
  try {
    const alerts = [];
    let flattenOk = false;
    const guard = createRiskGuard({
      dataDir: dir,
      extraSecrets: ['MY_SUPER_SECRET_KEY'],
      onEmergencyFlatten: async () => ({
        mode: 'DRY_RUN',
        allFlattenedOk: flattenOk,
        summary: {positionsProcessed: 2, positionsSucceeded: flattenOk ? 2 : 1, allFlattenedOk: flattenOk}
      }),
      onAlert: a => alerts.push(a)
    });
    await guard.init();

    // P0-2: nativeSol must cover wrapNeeded + POSITION_RENT_SOL (~0.0574) + reserveGasSol (0.08)
    const lowNative = await guard.canOpenPosition({
      requestedSol: 1.0,
      activePositionsCount: 0,
      currentDeployedSol: 0,
      spendableLiquidSol: 1.10,
      nativeSol: 0.10, // even with 1.0 WSOL, 0.10 native SOL < 0.0574 + 0.08 = 0.1374!
      existingWsolSol: 1.0
    });
    assert.equal(lowNative.allowed, false);
    assert.equal(lowNative.rejectCode, 'INSUFFICIENT_NATIVE_SOL_FOR_RENT_AND_WRAP');

    const okNative = await guard.canOpenPosition({
      requestedSol: 1.0,
      activePositionsCount: 0,
      currentDeployedSol: 0,
      spendableLiquidSol: 1.20,
      nativeSol: 0.20,
      existingWsolSol: 1.0
    });
    assert.equal(okNative.allowed, true);

    // P1-3: redactSecrets scrubs query keys, path keys, Telegram bot tokens, Basic auth, and explicit secrets
    const dirty = 'fetch https://mainnet.helius-rpc.com/?api-key=secret-abc-123 and https://eth.alchemy.com/v2/abcdefghijklmnopqrstuvwxyz1234 and https://api.telegram.org/bot12345:AAbbCCdd/sendMessage MY_SUPER_SECRET_KEY';
    const clean = redactSecrets(dirty, ['MY_SUPER_SECRET_KEY']);
    assert.ok(!clean.includes('secret-abc-123'));
    assert.ok(!clean.includes('abcdefghijklmnopqrstuvwxyz1234'));
    assert.ok(!clean.includes('AAbbCCdd'));
    assert.ok(!clean.includes('MY_SUPER_SECRET_KEY'));

    // P2-1: 3 failures trip breaker; background cleanup success does NOT clear it; real success clears & emits recovery alert
    await guard.recordTxFailure(new Error('https://mainnet.helius-rpc.com/?api-key=leak-999'));
    await guard.recordTxFailure(new Error('ERR_2'));
    await guard.recordTxFailure(new Error('ERR_3'));
    assert.equal(guard.getStatus().txFailurePaused, true);
    const bgRes = guard.recordTxSuccess({isBackgroundCleanup: true});
    assert.equal(bgRes.paused, true);
    assert.equal(guard.getStatus().txFailurePaused, true);

    const realRes = guard.recordTxSuccess();
    assert.equal(realRes.paused, false);
    assert.equal(realRes.recovered, true);
    assert.ok(alerts.some(a => a.event === 'CIRCUIT_BREAKER_TX_RECOVERED'));

    // P0-3: Partial flatten records PARTIAL_OR_FAILED (never false-positive EXECUTED), retry updates to EXECUTED
    const trig = await guard.triggerKillSwitch({
      reason: 'DAILY_MAX_DRAWDOWN_BREACHED',
      drawdownPct: 3.5,
      referenceNavSol: 10.0,
      currentNavSol: 9.65
    });
    assert.equal(trig.allFlattenedOk, false);
    assert.equal(trig.killSwitchInfo.flattenStatus, 'PARTIAL_OR_FAILED');

    flattenOk = true;
    const retry = await guard.retryKillSwitchFlatten({
      reason: 'DAILY_MAX_DRAWDOWN_BREACHED',
      drawdownPct: 3.5,
      referenceNavSol: 10.0,
      currentNavSol: 9.65
    });
    assert.equal(retry.allFlattenedOk, true);
    assert.equal(retry.killSwitchInfo.flattenStatus, 'EXECUTED');
    const ksDisk = JSON.parse(await readFile(guard.killSwitchPath, 'utf8'));
    assert.equal(ksDisk.flattenStatus, 'EXECUTED');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('P1-5: reads risk cap env vars with explicit > env > default precedence and rejects invalid env values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dlmm-risk-env-'));
  try {
    // 1. Valid env overrides defaults
    const envCfg = resolveRiskConfigFromEnv({
      MAX_TOTAL_DEPLOY_SOL: '6.5',
      MAX_SOL_PER_POSITION: '2.25',
      MAX_CONCURRENT_POSITIONS: '3',
      MAX_DAILY_DRAWDOWN_PCT: '5.5'
    });
    assert.equal(envCfg.maxTotalDeploySol, 6.5);
    assert.equal(envCfg.maxSolPerPosition, 2.25);
    assert.equal(envCfg.maxConcurrentPositions, 3);
    assert.equal(envCfg.maxDailyDrawdownPct, 5.5);

    // 2. Explicit config overrides env
    const guard = createRiskGuard({
      dataDir: dir,
      env: {
        MAX_TOTAL_DEPLOY_SOL: '6.5',
        MAX_SOL_PER_POSITION: '2.25',
        MAX_CONCURRENT_POSITIONS: '3',
        MAX_DAILY_DRAWDOWN_PCT: '5.5'
      },
      config: {maxSolPerPosition: 1.5}
    });
    assert.equal(guard.config.maxTotalDeploySol, 6.5);
    assert.equal(guard.config.maxSolPerPosition, 1.5);
    assert.equal(guard.config.maxConcurrentPositions, 3);
    assert.equal(guard.config.maxDailyDrawdownPct, 5.5);

    // 3. Invalid / non-positive / non-integer env values fail fast
    assert.throws(() => resolveRiskConfigFromEnv({MAX_SOL_PER_POSITION: '0'}), /INVALID_RISK_CONFIG_ENV:MAX_SOL_PER_POSITION/);
    assert.throws(() => resolveRiskConfigFromEnv({MAX_TOTAL_DEPLOY_SOL: '-2'}), /INVALID_RISK_CONFIG_ENV:MAX_TOTAL_DEPLOY_SOL/);
    assert.throws(() => resolveRiskConfigFromEnv({MAX_CONCURRENT_POSITIONS: '1.5'}), /INVALID_RISK_CONFIG_ENV:MAX_CONCURRENT_POSITIONS/);
    assert.throws(() => resolveRiskConfigFromEnv({MAX_DAILY_DRAWDOWN_PCT: 'abc'}), /INVALID_RISK_CONFIG_ENV:MAX_DAILY_DRAWDOWN_PCT/);
    assert.throws(() => resolveRiskConfigFromEnv({MAX_DAILY_DRAWDOWN_PCT: '150'}), /INVALID_RISK_CONFIG_ENV:MAX_DAILY_DRAWDOWN_PCT/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
