import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {q64ToHumanPrice} from '../cockpit/simulator-core.mjs';
import {
  DECISION_SIGNALS,
  DEFAULT_POLICY_CONFIG,
  WSOL_MINT,
  createPositiveEvPolicyEngine
} from './positive-ev-policy.mjs';
import {
  createShadowArm,
  createShadowAbRunner,
  settlePaperPosition,
  liquidateXToSol,
  SHADOW_ARMS,
  SHADOW_EXP_ARMS,
  DEFAULT_PAPER_COSTS
} from './shadow-ab.mjs';
import {summarizeTrips, computePairedDailyDiff, tCrit95, buildReport} from './shadow-ab-report.mjs';
import {createShadowExpRunner, SHADOW_EXP_DEFAULTS} from './shadow-exp.mjs';

const pk = b => new PublicKey(Buffer.alloc(32, b)).toBase58();
const Q = K.Q;

function mkMarket({pool = pk(0x51), mintX = pk(0x52), activeId = 1000, binStep = 20, decimalsX = 6, growth = {}, extYPerBin = 10, slot = 1, receivedAt = Date.now()} = {}) {
  const binMap = new Map();
  const nearbyBins = [];
  let totalY = 0;
  let totalX = 0;
  for (let id = activeId - 40; id <= activeId + 40; id++) {
    const priceQ64Raw = K.qPrice(id, BigInt(binStep)).toString();
    const price = q64ToHumanPrice(priceQ64Raw, decimalsX, 9);
    const yH = id < activeId ? extYPerBin : id === activeId ? extYPerBin / 2 : 0;
    const xH = id > activeId ? extYPerBin / price : id === activeId ? extYPerBin / 2 / price : 0;
    const amountYRaw = BigInt(Math.round(yH * 1e9));
    const amountXRaw = BigInt(Math.round(xH * 10 ** decimalsX));
    const supply = amountYRaw * Q + amountXRaw * BigInt(priceQ64Raw);
    const g = growth[id] ?? {x: 0n, y: 0n};
    const b = {binId: id, priceQ64Raw, price, amountXRaw: amountXRaw.toString(), amountYRaw: amountYRaw.toString(), xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: supply.toString(), feeXPerTokenRaw: g.x.toString(), feeYPerTokenRaw: g.y.toString(), synthetic: false};
    binMap.set(id, b);
    nearbyBins.push(b);
    totalY += yH;
    totalX += xH;
  }
  return {
    pool, mintX, mintY: WSOL_MINT, vaultX: pk(0x53), vaultY: pk(0x54), tokenProgramX: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', tokenProgramY: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    activeId, binStep, activePrice: binMap.get(activeId).price, activePriceQ64Raw: binMap.get(activeId).priceQ64Raw,
    decimalsX, decimalsY: 9, quoteSymbol: 'SOL', poolStatus: 0, slot, receivedAt,
    feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, protocolShare: 500},
    totalPoolX: totalX, totalPoolY: totalY, exitDepthQuote: extYPerBin * 10, binMap, nearbyBins
  };
}

function openPolicy(width = 12) {
  return {
    observeMarket: () => null,
    evaluatePool: ({cand, market, position}) => {
      if (position) {
        if (market.activeId < position.lowerBinId) return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'};
        if (market.activeId > position.upperBinId && position.feeY > 0) return {signal: DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL, trigger: 'BOUNCE_PURE_SOL_LOCK'};
        return {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: 'HEALTHY_HOLD'};
      }
      return {
        signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
        plan: {lowerBinId: market.activeId - width, upperBinId: market.activeId - 1, symbolX: cand?.symbolX},
        ev: {netEvDailyPct: 1.5}
      };
    }
  };
}

test('paper arm: open -> fee growth accrual (diluted) -> harvest PnL = fees - gas; composition flips to X below active', async () => {
  const rows = [];
  const arm = createShadowArm({name: 'T', policyEngine: openPolicy(), onLedger: async r => rows.push(r)});
  const now = 1_800_000_000_000;
  const m0 = mkMarket({activeId: 1000});
  const r0 = await arm.onMarket(m0, {pool: m0.pool, symbolX: 'MEME'}, now);
  assert.equal(r0.action, 'OPEN');
  const p = arm.positionsList()[0];
  assert.equal(p.lowerBinId, 988);
  assert.equal(p.upperBinId, 999);
  assert.ok(Math.abs(p.allocatedSol - 1) < 1e-6);
  assert.ok(Math.abs(arm.state.cashSol - (5 - p.allocatedSol - 0.00002)) < 1e-9);

  // price dips into the range: bin 999 & 998 convert to X; fee growth accrues on bin 999
  // fee_amount_y_per_token_stored is Q64 per unit of (Q64-scaled) liquidity share: 2^64/1e4 -> 1e-4 SOL fee per SOL of bin liquidity
  const growth = {999: {x: 0n, y: Q / 10_000n}};
  const m1 = mkMarket({activeId: 997, growth: {}});
  await arm.onMarket(m1, null, now + 10_000);
  assert.ok(p.amountX > 0, 'bins above the new active (998, 999) were filled into Token X');
  const m2 = mkMarket({activeId: 997, growth});
  await arm.onMarket(m2, null, now + 20_000);
  assert.ok(p.feeY > 0 && p.feeY < 0.001, `diluted fee accrued: ${p.feeY}`);
  assert.equal(p.touchedRange, true);

  // bounce above range: pure SOL + fees -> harvest
  const m3 = mkMarket({activeId: 1001, growth});
  const r3 = await arm.onMarket(m3, null, now + 30_000);
  assert.equal(r3.action, 'EXIT');
  const row = rows[0];
  assert.equal(row.event, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.ok(Math.abs(row.realizedPnlSol - (row.feeYSol - 0.00004)) < 1e-7, 'harvest pnl = fees - open/close gas');
  assert.equal(row.swapCostSol, 0);
  assert.equal(row.inRangeTrackedSec, 30);
  assert.ok(row.inRangeSec >= 20);
  assert.equal(arm.positionsList().length, 0);
});

test('paper arm: breakdown sells X with swap cost, sets pool cooldown and global pause across 2 pools', async () => {
  const rows = [];
  const arm = createShadowArm({name: 'T', policyEngine: openPolicy(), onLedger: async r => rows.push(r)});
  const now = 1_800_000_000_000;
  const mA = mkMarket({pool: pk(0x61), mintX: pk(0x62), activeId: 1000});
  const mB = mkMarket({pool: pk(0x63), mintX: pk(0x64), activeId: 500});
  await arm.onMarket(mA, {pool: mA.pool}, now);
  await arm.onMarket(mB, {pool: mB.pool}, now);
  assert.equal(arm.positionsList().length, 2);

  await arm.onMarket(mkMarket({pool: mA.pool, mintX: pk(0x62), activeId: 985}), null, now + 60_000);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trigger, 'LOWER_BOUND_BREAKDOWN');
  assert.ok(rows[0].realizedPnlSol < -0.005, `breakdown loses ~W/2 + swap: ${rows[0].realizedPnlSol}`);
  assert.ok(rows[0].swapCostSol > 0);
  assert.ok(arm.state.poolStopLossState[mA.pool].cooldownUntil > now);

  await arm.onMarket(mkMarket({pool: mB.pool, mintX: pk(0x64), activeId: 485}), null, now + 120_000);
  assert.ok(arm.state.globalBreakdownPauseUntil > now + 120_000, 'two distinct pools within 90m -> global pause');
  const mC = mkMarket({pool: pk(0x65), mintX: pk(0x66), activeId: 300});
  const blocked = await arm.onMarket(mC, {pool: mC.pool}, now + 180_000);
  assert.equal(blocked.action, 'BLOCKED');
  assert.equal(blocked.reason, 'GLOBAL_BREAKDOWN_PAUSE');
});

test('liquidateXToSol haircuts by pool fee + slip and never exceeds fair value', () => {
  const m = mkMarket({activeId: 1000});
  const x = 1 / m.activePrice;
  const {solOut, swapCostSol} = liquidateXToSol(m, x);
  assert.ok(solOut < 1 && solOut > 0.99, `solOut=${solOut}`);
  assert.ok(Math.abs(solOut + swapCostSol - 1) < 1e-9);
});

test('arms differ only by policy config: CONTROL admits f/s=0.6 pool, TREATMENT rejects FEE_TO_BINSTEP_TOO_LOW', async () => {
  const control = createShadowArm({name: SHADOW_ARMS[0].name, policyConfig: {...SHADOW_ARMS[0].policyConfig, requireFreshSnapshot: false}});
  const treatment = createShadowArm({name: SHADOW_ARMS[1].name, policyConfig: {...SHADOW_ARMS[1].policyConfig, requireFreshSnapshot: false}});
  const m = mkMarket({activeId: 1200, binStep: 5, decimalsX: 8});
  const cand = {pool: m.pool, mintX: m.mintX, mintY: WSOL_MINT, symbolX: 'WBTC', tvl: 240000, vol24h: 5_500_000, fees24h: 1650, fees30m: 35, binStep: 5, baseFeePct: 0.03, varFeePct: 0, holders: 120000, marketCap: 95e9, assetTier: 'COINTEGRATED_MAJOR'};
  const rc = await control.onMarket(m, cand, Date.now());
  const rt = await treatment.onMarket(m, cand, Date.now());
  assert.equal(rt.action, 'NO_LP');
  assert.equal(rt.rejectCode, 'FEE_TO_BINSTEP_TOO_LOW');
  assert.notEqual(rc.rejectCode, 'FEE_TO_BINSTEP_TOO_LOW', `control must pass the structural gate (got ${rc.rejectCode})`);
});

test('runner: one batched snapshot feeds every arm; state/status/meta persisted and restored on restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-ab-'));
  try {
    let now = 1_800_000_000_000;
    let active = 1000;
    let fetchCalls = 0;
    const pool = pk(0x71);
    const marketFetcher = {
      primePoolHint: () => {},
      fetchBatchLiveSnapshots: async specs => {
        fetchCalls++;
        return new Map(specs.map(s => [s.pool, mkMarket({pool: s.pool, activeId: active})]));
      }
    };
    const candidateFetcher = async () => [{pool, symbolX: 'MEME'}];
    const arms = [
      {name: 'A', policyConfig: {}, policyEngine: openPolicy(12)},
      {name: 'B', policyConfig: {}, policyEngine: openPolicy(8)}
    ];
    const runner = createShadowAbRunner({dataDir: dir, rpcUrl: 'http://x', arms, marketFetcher, candidateFetcher, nowFn: () => now});
    await runner.init();
    const t1 = await runner.tick();
    assert.equal(fetchCalls, 1, 'single batched fetch per tick');
    assert.equal(t1.results.filter(r => r.action === 'OPEN').length, 2);
    const sA = JSON.parse(await readFile(join(dir, 'A', 'status.json'), 'utf8'));
    assert.equal(sA.openPositions.length, 1);
    assert.equal(sA.openPositions[0].lowerBinId, 988);
    const sB = JSON.parse(await readFile(join(dir, 'B', 'status.json'), 'utf8'));
    assert.equal(sB.openPositions[0].lowerBinId, 992);
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    assert.deepEqual(meta.arms.map(a => a.name), ['A', 'B']);

    // restart restores positions; breakdown then writes per-arm ledger
    const runner2 = createShadowAbRunner({dataDir: dir, rpcUrl: 'http://x', arms, marketFetcher, candidateFetcher, nowFn: () => now});
    await runner2.init();
    assert.equal(runner2.arms[0].positionsList().length, 1);
    now += 60_000;
    active = 980;
    await runner2.tick();
    const ledA = (await readFile(join(dir, 'A', 'ledger.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(ledA.length, 1);
    assert.equal(ledA[0].trigger, 'LOWER_BOUND_BREAKDOWN');
    const sum = summarizeTrips(ledA);
    assert.equal(sum.n, 1);
    assert.ok(sum.pnlSol < 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('settlePaperPosition is a no-op on fees when external supply is zero and tracks in-range time with gap cap', () => {
  const m = mkMarket({activeId: 1000});
  const pos = {lowerBinId: 990, upperBinId: 999, feeX: 0, feeY: 0, amountX: 0, amountY: 0, inRangeMs: 0, trackedMs: 0, lastTrackTs: 0, lastInRange: true, bins: []};
  settlePaperPosition(pos, m, 500_000);
  assert.equal(pos.trackedMs, 120_000, 'gap capped at 120s');
  assert.equal(pos.inRangeMs, 120_000);
});

test('shadow-ab-report: rejects null realizedPnlSol, uses exact small-n tCrit95, and computes paired daily diff CI', () => {
  assert.equal(tCrit95(2), 12.706);
  assert.equal(tCrit95(4), 3.182);
  assert.equal(tCrit95(5), 2.776);

  const rowsA = [
    {ts: '2026-12-16T08:00:00Z', event: 'HARVEST_BOUNCE_PURE_SOL', trigger: 'BOUNCE_PURE_SOL_LOCK', pool: 'p1', pair: 'A/SOL', allocatedSol: 1, realizedPnlSol: 0.005, holdDurationMs: 3_600_000},
    {ts: '2026-12-16T10:00:00Z', event: 'STOP_LOSS_BREAKDOWN', trigger: 'LOWER_BOUND_BREAKDOWN', pool: 'p2', pair: 'B/SOL', allocatedSol: 1, realizedPnlSol: null, holdDurationMs: 3_600_000},
    {ts: '2026-12-17T08:00:00Z', event: 'STOP_LOSS_BREAKDOWN', trigger: 'LOWER_BOUND_BREAKDOWN', pool: 'p2', pair: 'B/SOL', allocatedSol: 1, realizedPnlSol: -0.002, holdDurationMs: 3_600_000}
  ];
  const rowsB = [
    {ts: '2026-12-16T08:00:00Z', event: 'HARVEST_BOUNCE_PURE_SOL', trigger: 'BOUNCE_PURE_SOL_LOCK', pool: 'p1', pair: 'A/SOL', allocatedSol: 1, realizedPnlSol: 0.001, holdDurationMs: 3_600_000},
    {ts: '2026-12-17T08:00:00Z', event: 'STOP_LOSS_BREAKDOWN', trigger: 'LOWER_BOUND_BREAKDOWN', pool: 'p2', pair: 'B/SOL', allocatedSol: 1, realizedPnlSol: -0.008, holdDurationMs: 3_600_000}
  ];

  const sumA = summarizeTrips(rowsA);
  assert.equal(sumA.n, 2, 'null realizedPnlSol row must be excluded rather than coerced to 0');
  assert.equal(sumA.harvestCount, 1);
  assert.equal(sumA.stopLossCount, 1);
  assert.equal(sumA.harvestToStopLossRatio, 1);
  assert.ok(Math.abs(sumA.meanBreakdownPnlSol - (-0.002)) < 1e-9);

  const pd = computePairedDailyDiff(rowsA, rowsB);
  assert.equal(pd.days, 2);
  // Day 1 diff: +0.005 - +0.001 = +0.004; Day 2 diff: -0.002 - (-0.008) = +0.006 -> mean = +0.005
  assert.ok(Math.abs(pd.meanDiffSol - 0.005) < 1e-9);
  assert.ok(Array.isArray(pd.ci95DiffSol) && pd.ci95DiffSol[0] < pd.meanDiffSol && pd.ci95DiffSol[1] > pd.meanDiffSol);
});

test('runner passes positionRanges and stamps tick time after RPC I/O completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-ab-ts-'));
  try {
    let now = 1_800_000_000_000;
    const seenSpecs = [];
    const pool = pk(0x81);
    const marketFetcher = {
      primePoolHint: () => {},
      fetchBatchLiveSnapshots: async specs => {
        seenSpecs.push(specs);
        now += 2500; // simulate 2.5s RPC latency
        return new Map(specs.map(s => [s.pool, mkMarket({pool: s.pool, activeId: 1000, receivedAt: now})]));
      }
    };
    const runner = createShadowAbRunner({
      dataDir: dir,
      rpcUrl: 'http://x',
      arms: [{name: 'T', policyConfig: {}, policyEngine: openPolicy(12)}],
      marketFetcher,
      candidateFetcher: async () => [{pool, symbolX: 'MEME'}],
      nowFn: () => now
    });
    await runner.init();
    await runner.tick(); // opens position
    const openAt = runner.arms[0].positionsList()[0].openedAt;
    assert.equal(openAt, 1_800_000_002_500, 'openedAt must reflect post-RPC clock');
    await runner.tick(); // second tick must include positionRanges for the open position
    assert.deepEqual(seenSpecs[1][0].positionRanges, [{lowerBinId: 988, upperBinId: 999}]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('frozen dd90eb3 defaults & SHADOW_ARMS remain unchanged and pure-spot', () => {
  assert.equal(DEFAULT_POLICY_CONFIG.minFeeToBinStepRatio, 1.0);
  assert.equal(DEFAULT_POLICY_CONFIG.minBidBins, 8);
  assert.equal(DEFAULT_POLICY_CONFIG.minHarvestFeeSol, 0.0003);
  assert.equal(DEFAULT_POLICY_CONFIG.minHarvestFeeBps, 10);
  assert.equal(DEFAULT_POLICY_CONFIG.maxUpwardDriftBins, 10);
  assert.equal(DEFAULT_POLICY_CONFIG.maxUpwardDriftPct, 0.012);
  assert.equal(DEFAULT_POLICY_CONFIG.feeCaptureCalibration, 0.75);
  assert.equal(DEFAULT_POLICY_CONFIG.boundaryLossWidthMult, 0.70);
  assert.equal(DEFAULT_POLICY_CONFIG.minEvMarginVeteranDaily, 0.0020);

  assert.deepEqual(SHADOW_ARMS, [
    {name: 'CONTROL_PRE_DD90EB3', policyConfig: {minFeeToBinStepRatio: 0, minHarvestFeeBps: 0, minBidBins: 4}},
    {name: 'TREATMENT_DD90EB3', policyConfig: {}}
  ]);
  assert.deepEqual(DEFAULT_PAPER_COSTS, {
    openGasSol: 0.00002,
    closeGasSol: 0.00002,
    swapGasSol: 0.00002,
    extraSwapSlipBps: 15
  });
});

function buildWarmSamples({basePrice, stepFrac = 0.0003, count = 14, startSlot = 100, startTs = 1_800_000_000_000, intervalMs = 35_000}) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const sign = i % 2 === 0 ? 1 : -1;
    const price = basePrice * (1 + sign * stepFrac);
    samples.push({slot: startSlot + i * 70, price, tsMs: startTs + i * intervalMs});
  }
  return samples;
}

function mkExpPool({pool = pk(0x91), mintX = pk(0x92), activeId = 1000, binStep = 20, extYPerBin = 12, fees24h = 18000, tvl = 120_000} = {}) {
  const m = mkMarket({pool, mintX, activeId, binStep, extYPerBin});
  const cand = {
    pool,
    mintX,
    mintY: WSOL_MINT,
    symbolX: 'VET',
    tvl,
    vol24h: 1_500_000,
    fees24h,
    fees30m: fees24h / 48,
    binStep,
    baseFeePct: 0.20,
    varFeePct: 0.05,
    holders: 12000,
    marketCap: 25_000_000,
    solUsd: 180,
    assetTier: 'MEME_VETERAN'
  };
  return {m, cand};
}

test('SHADOW_EXP_ARMS config, FAST_EXIT_2S_PROXY cost forwarding & WATERFILL_SHAPE bin weights', async () => {
  const names = SHADOW_EXP_ARMS.map(a => a.name);
  assert.deepEqual(names, [
    'CALIBRATED_GATE',
    'ASYMMETRIC_EXIT',
    'WATERFILL_SHAPE',
    'FAST_EXIT_2S_PROXY',
    'HIGH_UTIL_POSITIVE_EV'
  ]);

  const armA = SHADOW_EXP_ARMS.find(a => a.name === 'CALIBRATED_GATE');
  assert.equal(armA.policyConfig.minSampleIntervalMs, 30_000);
  assert.equal(armA.policyConfig.minPriceSamples, 12);
  assert.equal(armA.policyConfig.maxKappa1h, 1.35);
  assert.equal(armA.policyConfig.lamBreak1h, 0.14);
  assert.equal(armA.policyConfig.feeCaptureCalibration, 0.40);
  assert.equal(armA.policyConfig.boundaryLossWidthMult, 0.95);
  assert.equal(armA.policyConfig.minWidthPct, 0.03);
  assert.equal(armA.policyConfig.minWidthSigmaMult, 2.2);
  assert.equal(armA.policyConfig.minEvMarginVeteranDaily, 0.02);

  const armD = SHADOW_EXP_ARMS.find(a => a.name === 'FAST_EXIT_2S_PROXY');
  assert.equal(armD.costs.extraSwapSlipBps, 5);

  // Compare FAST_EXIT_2S_PROXY vs ASYMMETRIC_EXIT (15 bps default slip) on identical breakdown liquidation
  const ledBase = [];
  const ledFast = [];
  const armBase = createShadowArm({name: 'BASE', policyEngine: openPolicy(10), onLedger: async r => ledBase.push(r)});
  const armFast = createShadowArm({name: 'FAST', policyEngine: openPolicy(10), costs: armD.costs, onLedger: async r => ledFast.push(r)});
  const now = 1_800_000_000_000;
  const mOpen = mkMarket({activeId: 1000});
  await armBase.onMarket(mOpen, {pool: mOpen.pool, symbolX: 'VET'}, now);
  await armFast.onMarket(mOpen, {pool: mOpen.pool, symbolX: 'VET'}, now);
  const mDrop = mkMarket({activeId: 985});
  await armBase.onMarket(mDrop, null, now + 30_000);
  await armFast.onMarket(mDrop, null, now + 30_000);
  assert.ok(ledFast[0].swapCostSol < ledBase[0].swapCostSol, '5 bps proxy slip must incur lower swapCostSol than 15 bps default');
  assert.ok(ledFast[0].realizedPnlSol > ledBase[0].realizedPnlSol);

  // CALIBRATED_GATE enforces >= 3% width floor (15 bins @ bs20), and WATERFILL_SHAPE zeroes bottom buffer bins
  const armCDef = SHADOW_EXP_ARMS.find(a => a.name === 'WATERFILL_SHAPE');
  const armADev = createShadowArm({
    name: armA.name,
    policyConfig: {...armA.policyConfig, requireFreshSnapshot: false}
  });
  const armC = createShadowArm({
    name: armCDef.name,
    policyConfig: {...armCDef.policyConfig, requireFreshSnapshot: false}
  });
  const {m, cand} = mkExpPool({activeId: 1000, binStep: 20, extYPerBin: 15, fees24h: 18000});
  let ts = 1_800_000_000_000;
  for (const s of buildWarmSamples({basePrice: m.activePrice, count: 14, startTs: ts})) {
    const snap = mkMarket({pool: m.pool, mintX: m.mintX, activeId: m.activeId, binStep: 20, extYPerBin: 15, slot: s.slot, receivedAt: s.tsMs});
    // Make upper bins thinner than mid bins (with 999 thinnest) so waterfill tilts SOL weight upward
    for (let id = 995; id <= 999; id++) {
      const b = snap.binMap.get(id);
      const yVal = id === 999 ? 5.5 : 6.0;
      b.yHuman = yVal;
      b.valueInQuote = yVal;
      b.amountYRaw = BigInt(Math.round(yVal * 1e9)).toString();
      b.liquiditySupplyRaw = (BigInt(Math.round(yVal * 1e9)) * Q).toString();
    }
    snap.activePrice = s.price;
    await armADev.onMarket(snap, cand, s.tsMs);
    const res = await armC.onMarket(snap, cand, s.tsMs);
    ts = s.tsMs;
    if (res?.action === 'OPEN') break;
  }
  const posA = armADev.positionsList()[0];
  assert.ok(posA, 'CALIBRATED_GATE arm should open on high-EV veteran pool');
  assert.ok(posA.upperBinId - posA.lowerBinId + 1 >= 15, 'CALIBRATED_GATE minWidthPct >= 3% (15 bins @ bs20)');

  const posC = armC.positionsList()[0];
  assert.ok(posC, 'WATERFILL_SHAPE arm should open on high-EV veteran pool');
  assert.equal(posC.amountX, 0, 'pure-SOL invariant: zero Token X on open');
  assert.ok(Math.abs(posC.allocatedSol - 1.0) < 1e-4, `allocatedSol conserved (${posC.allocatedSol})`);
  const sortedBins = [...posC.bins].sort((a, b) => a.binId - b.binId);
  assert.ok(sortedBins.length < (posA.upperBinId - posA.lowerBinId + 1), 'waterfill zeroes bottom buffer bins');
  assert.equal(posC.lowerBinId, posA.lowerBinId, 'WATERFILL_SHAPE must preserve planned protective lowerBinId (no upward stop-loss collapse)');
  assert.equal(posC.upperBinId, posA.upperBinId, 'WATERFILL_SHAPE must preserve planned upperBinId');
  assert.ok(sortedBins[0].binId > posC.lowerBinId, 'bottom buffer bins remain empty below first deposited bin');
  assert.ok(sortedBins[sortedBins.length - 1].currentY > sortedBins[0].currentY, 'waterfill tilts SOL toward thinner upper bins');
});

test('ASYMMETRIC_EXIT minBounceBins=2 & soft bottom early-exit + HIGH_UTIL upward-drift recenter', async () => {
  const armBDef = SHADOW_EXP_ARMS.find(a => a.name === 'ASYMMETRIC_EXIT');
  const armHDef = SHADOW_EXP_ARMS.find(a => a.name === 'HIGH_UTIL_POSITIVE_EV');
  const policyB = createPositiveEvPolicyEngine({...armBDef.policyConfig, requireFreshSnapshot: false});
  const policyH = createPositiveEvPolicyEngine({...armHDef.policyConfig, requireFreshSnapshot: false});
  const m = mkMarket({activeId: 1000, binStep: 20});

  // 1. minBounceBins = 2: activeId = upperBinId + 1 must HOLD, activeId = upperBinId + 2 must HARVEST
  const pos = {lowerBinId: 985, upperBinId: 999, amountX: 0, amountY: 1, feeX: 0, feeY: 0.003, allocatedSol: 1, touchedRange: true};
  const d1 = policyB.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1000, slot: 10}), position: pos});
  assert.equal(d1.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'activeId = upper+1 holds when minBounceBins=2');
  const d2 = policyB.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1001, slot: 11}), position: pos});
  assert.equal(d2.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(d2.trigger, 'BOUNCE_PURE_SOL_LOCK');

  // 2. Upward-drift recenter on HIGH_UTIL_POSITIVE_EV: holds at +4 bins (no 0.4% whipsaw), reclaims at +7 bins (1.4% >= 0.8%)
  const posNoFee = {lowerBinId: 985, upperBinId: 999, amountX: 0, amountY: 1, feeX: 0, feeY: 0, allocatedSol: 1, touchedRange: true};
  const dHoldB = policyB.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1003, slot: 12}), position: posNoFee});
  assert.equal(dHoldB.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'Arm B keeps holding at +4 bins');
  const dHoldH4 = policyH.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1003, slot: 12}), position: posNoFee});
  assert.equal(dHoldH4.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'HIGH_UTIL holds at +4 bins to avoid zero-fee whipsaw');
  const dHoldB7 = policyB.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1006, slot: 13}), position: posNoFee});
  assert.equal(dHoldB7.signal, DECISION_SIGNALS.HOLD_IN_RANGE, 'Arm B still holds at +7 bins (< 10 bins default)');
  const dDriftH = policyH.evaluatePool({cand: null, market: mkMarket({pool: m.pool, activeId: 1006, slot: 13}), position: posNoFee});
  assert.equal(dDriftH.signal, DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL);
  assert.equal(dDriftH.trigger, 'UPWARD_DRIFT_PURE_SOL_RECLAIM');

  // 3. Soft bottom early-exit when Token X share >= 75% + downtrend (without tripping hard -2.2% SOL stop-loss)
  const armB = createShadowArm({name: armBDef.name, policyConfig: {...armBDef.policyConfig, requireFreshSnapshot: false}});
  const mDown = mkMarket({pool: pk(0x95), mintX: pk(0x96), activeId: 1000});
  let ts = 1_800_000_000_000;
  for (let i = 0; i < 12; i++) {
    const snap = mkMarket({pool: mDown.pool, mintX: mDown.mintX, activeId: 1000, slot: 100 + i * 70, receivedAt: ts});
    snap.activePrice = mDown.activePrice * (1 - i * 0.002);
    armB.policy.observeMarket(snap);
    ts += 35_000;
  }
  const snapNow = mkMarket({pool: mDown.pool, mintX: mDown.mintX, activeId: 987, slot: 2000, receivedAt: ts});
  snapNow.activePrice = mDown.activePrice * (1 - 12 * 0.002);
  const softPos = {
    lowerBinId: 985,
    upperBinId: 999,
    amountX: 0.85 / snapNow.activePrice,
    amountY: 0.15,
    feeX: 0,
    feeY: 0,
    allocatedSol: 1,
    touchedRange: true
  };
  const dSoft = armB.policy.evaluatePool({cand: null, market: snapNow, position: softPos});
  assert.equal(dSoft.signal, DECISION_SIGNALS.STOP_LOSS_BREAKDOWN);
  assert.equal(dSoft.trigger, 'SOFT_BOTTOM_EARLY_EXIT');
});

test('HIGH_UTIL_POSITIVE_EV dynamic sizing (0.5..2.0 SOL, 4.5 SOL cap, crowding cap, Positive-EV-first) & 0.003 SOL cooldown', async () => {
  const armHDef = SHADOW_EXP_ARMS.find(a => a.name === 'HIGH_UTIL_POSITIVE_EV');
  const led = [];
  const fixedEvPolicy = (evPct, width = 12, rejectNegative = true) => ({
    observeMarket: () => null,
    evaluatePool: ({cand, market, position, allocSol = 1}) => {
      if (position) {
        if (market.activeId < position.lowerBinId) return {signal: DECISION_SIGNALS.STOP_LOSS_BREAKDOWN, trigger: 'LOWER_BOUND_BREAKDOWN'};
        return {signal: DECISION_SIGNALS.HOLD_IN_RANGE, trigger: 'HEALTHY_HOLD'};
      }
      if (rejectNegative && evPct < 2.0) {
        return {signal: DECISION_SIGNALS.NO_LP, rejectCode: 'NEGATIVE_EV_NO_LP'};
      }
      return {
        signal: DECISION_SIGNALS.OPEN_PURE_SOL_BID,
        plan: {lowerBinId: market.activeId - width, upperBinId: market.activeId - 1, binCount: width, symbolX: cand?.symbolX},
        ev: {netEvDailyPct: evPct}
      };
    }
  });

  // Positive-EV-first: negative EV pool is rejected even when 5 SOL idle cash is available
  const armNeg = createShadowArm({
    name: armHDef.name,
    risk: armHDef.risk,
    policyEngine: fixedEvPolicy(0.5)
  });
  const mNeg = mkMarket({pool: pk(0xa1), mintX: pk(0xa2), activeId: 1000, extYPerBin: 50});
  const rNeg = await armNeg.onMarket(mNeg, {pool: mNeg.pool, symbolX: 'NEG'}, 1_800_000_000_000);
  assert.equal(rNeg.action, 'NO_LP');
  assert.equal(rNeg.rejectCode, 'NEGATIVE_EV_NO_LP');

  // Dynamic sizing: 2 high-EV deep pools size to 2.0 SOL each, 3rd pool sizes to 0.5 SOL (total = 4.5 SOL cap)
  const armH = createShadowArm({
    name: armHDef.name,
    risk: armHDef.risk,
    policyEngine: fixedEvPolicy(14.0, 12),
    onLedger: async r => led.push(r)
  });
  const now = 1_800_000_000_000;
  const m1 = mkMarket({pool: pk(0xa3), mintX: pk(0xa4), activeId: 1000, extYPerBin: 50});
  const m2 = mkMarket({pool: pk(0xa5), mintX: pk(0xa6), activeId: 1000, extYPerBin: 50});
  const m3 = mkMarket({pool: pk(0xa7), mintX: pk(0xa8), activeId: 1000, extYPerBin: 50});
  const r1 = await armH.onMarket(m1, {pool: m1.pool, symbolX: 'P1'}, now);
  const r2 = await armH.onMarket(m2, {pool: m2.pool, symbolX: 'P2'}, now);
  const r3 = await armH.onMarket(m3, {pool: m3.pool, symbolX: 'P3'}, now);
  assert.equal(r1.action, 'OPEN');
  assert.equal(r2.action, 'OPEN');
  assert.equal(r3.action, 'OPEN');
  assert.ok(Math.abs(r1.position.allocatedSol - 2.0) < 1e-4, `pool 1 sized to 2.0 SOL (got ${r1.position.allocatedSol})`);
  assert.ok(Math.abs(r2.position.allocatedSol - 2.0) < 1e-4, `pool 2 sized to 2.0 SOL (got ${r2.position.allocatedSol})`);
  assert.ok(Math.abs(r3.position.allocatedSol - 0.5) < 1e-4, `pool 3 capped by 4.5 SOL cap to 0.5 SOL (got ${r3.position.allocatedSol})`);

  // Calibrated EV (~3.1%/d) sizes > 1.0 SOL under baseEv=1.5..maxEv=5.5 (instead of shrinking to 0.66 SOL)
  const armMidEv = createShadowArm({
    name: armHDef.name,
    risk: armHDef.risk,
    policyEngine: fixedEvPolicy(3.1, 12)
  });
  const mMid = mkMarket({pool: pk(0xa8), mintX: pk(0xaf), activeId: 1000, extYPerBin: 50});
  const rMid = await armMidEv.onMarket(mMid, {pool: mMid.pool, symbolX: 'MID'}, now);
  assert.equal(rMid.action, 'OPEN');
  assert.ok(rMid.position.allocatedSol >= 1.05 && rMid.position.allocatedSol <= 1.2,
    `3.1%/d calibrated EV should size ~1.10 SOL (got ${rMid.position.allocatedSol})`);

  // Crowding cap: shallow pool (0.4 SOL/bin * 12 = 4.8 SOL band -> 22% crowding cap = 4.8 * 0.22/0.78 = 1.3538 SOL < 2.0)
  const armCrowd = createShadowArm({
    name: armHDef.name,
    risk: armHDef.risk,
    policyEngine: fixedEvPolicy(14.0, 12)
  });
  const mShallow = mkMarket({pool: pk(0xa9), mintX: pk(0xaa), activeId: 1000, extYPerBin: 0.4});
  const rShallow = await armCrowd.onMarket(mShallow, {pool: mShallow.pool, symbolX: 'SH'}, now);
  assert.equal(rShallow.action, 'OPEN');
  assert.ok(rShallow.position.allocatedSol >= 0.5 && rShallow.position.allocatedSol <= 1.4,
    `crowding cap constrains size (${rShallow.position.allocatedSol})`);

  // Pool cooldown threshold 0.003 SOL: small loss (> -0.003 SOL) does NOT trigger cooldown, large loss (<= -0.003 SOL) DOES
  const armCd = createShadowArm({
    name: armHDef.name,
    risk: armHDef.risk,
    policyEngine: fixedEvPolicy(2.0, 4)
  });
  const mSmall = mkMarket({pool: pk(0xab), mintX: pk(0xac), activeId: 1000, binStep: 2, extYPerBin: 20});
  await armCd.onMarket(mSmall, {pool: mSmall.pool, symbolX: 'SM'}, now);
  // ActiveId drops 1 bin below lowerBinId=996 at binStep=2 (tiny ~0.001 SOL loss < 0.003 SOL)
  const rSmallExit = await armCd.onMarket(mkMarket({pool: mSmall.pool, mintX: mSmall.mintX, activeId: 995, binStep: 2, extYPerBin: 20}), null, now + 10_000);
  assert.equal(rSmallExit.action, 'EXIT');
  assert.ok(rSmallExit.row.realizedPnlSol < 0 && rSmallExit.row.realizedPnlSol > -0.003, `small loss ${rSmallExit.row.realizedPnlSol}`);
  assert.equal(armCd.state.poolStopLossState[mSmall.pool], undefined, 'loss < 0.003 SOL must not trigger 6h cooldown');

  // Larger loss (> 0.003 SOL) DOES trigger cooldown
  const mBig = mkMarket({pool: pk(0xad), mintX: pk(0xae), activeId: 1000, binStep: 40, extYPerBin: 20});
  await armCd.onMarket(mBig, {pool: mBig.pool, symbolX: 'BG'}, now + 20_000);
  const rBigExit = await armCd.onMarket(mkMarket({pool: mBig.pool, mintX: mBig.mintX, activeId: 990, binStep: 40, extYPerBin: 20}), null, now + 30_000);
  assert.ok(rBigExit.row.realizedPnlSol <= -0.003);
  assert.ok(armCd.state.poolStopLossState[mBig.pool].cooldownUntil > now + 30_000);
});

test('probe deadlock fix: excludeCooldownBeforeSlice skips active/cooled-down pools before slicing 12, while keepWarmDuringCooldown keeps observing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-exp-probe-'));
  try {
    let now = 1_800_000_000_000;
    const pools = Array.from({length: 14}, (_, i) => ({pool: pk(0xb0 + i), mintX: pk(0xd0 + i), symbolX: `T${i}`}));
    const observedCount = new Map();
    const probedBatches = [];
    const trackingPolicy = () => ({
      observeMarket: m => observedCount.set(m.pool, (observedCount.get(m.pool) || 0) + 1),
      evaluatePool: ({market, position}) => {
        if (position) return {signal: DECISION_SIGNALS.HOLD_IN_RANGE};
        return {signal: DECISION_SIGNALS.NO_LP, rejectCode: 'PRICE_SERIES_WARMING_UP'};
      }
    });
    const armCfg = {
      name: 'HIGH_UTIL_POSITIVE_EV',
      policyConfig: {},
      policyEngine: trackingPolicy(),
      risk: {capitalSol: 5, keepWarmDuringCooldown: true}
    };
    const runner = createShadowAbRunner({
      dataDir: dir,
      rpcUrl: 'http://x',
      arms: [armCfg],
      maxProbePools: 12,
      fetchMaxCandidates: 24,
      excludeCooldownBeforeSlice: true,
      marketFetcher: {
        primePoolHint: () => {},
        fetchBatchLiveSnapshots: async specs => {
          probedBatches.push(specs.map(s => s.pool));
          return new Map(specs.map(s => [s.pool, mkMarket({pool: s.pool, mintX: pk(0xe0), activeId: 1000, receivedAt: now})]));
        }
      },
      candidateFetcher: async () => pools,
      nowFn: () => now
    });
    await runner.init();
    // Put top 10 pools into active cooldown on the arm
    for (let i = 0; i < 10; i++) {
      runner.arms[0].state.poolStopLossState[pools[i].pool] = {consecutiveLosses: 1, cooldownUntil: now + 3600_000};
    }
    await runner.tick();
    const probed = probedBatches[0];
    // Must probe the 4 fresh pools (#10..#13) AND keep observing cooled-down pools (#0..#9) for warmup!
    for (let i = 10; i < 14; i++) {
      assert.ok(probed.includes(pools[i].pool), `fresh pool #${i} must not be crowded out by top-10 cooled-down pools`);
    }
    assert.equal(observedCount.get(pools[0].pool), 1, 'cooled-down pool must still receive observeMarket warmup');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('shadow-ab-report: utilizationPct and tripsPerDay in summarizeTrips and buildReport', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-exp-rep-'));
  try {
    const liveDir = join(dir, 'live');
    const expDir = join(dir, 'exp');
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(liveDir, {recursive: true});
    await mkdir(join(expDir, 'HIGH_UTIL_POSITIVE_EV'), {recursive: true});
    const startedAt = '2026-12-16T00:00:00Z';
    const nowMs = Date.parse('2026-12-17T00:00:00Z'); // exactly 1.0 wall-clock day
    await writeFile(join(expDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      startedAt,
      arms: [{name: 'HIGH_UTIL_POSITIVE_EV', policyConfig: {}, risk: {capitalSol: 5}}]
    }));
    // Two trips: 2 SOL for 12h (1.0 capDay) + 2 SOL for 18h (1.5 capDay) => 2.5 capDays / (1 day * 5 SOL) = 50% util, 2 trips/day
    const ledger = [
      {ts: '2026-12-16T12:00:00Z', event: 'HARVEST_BOUNCE_PURE_SOL', trigger: 'BOUNCE_PURE_SOL_LOCK', pool: 'p1', pair: 'A/SOL', allocatedSol: 2, realizedPnlSol: 0.01, holdDurationMs: 12 * 3_600_000},
      {ts: '2026-12-16T20:00:00Z', event: 'HARVEST_BOUNCE_PURE_SOL', trigger: 'BOUNCE_PURE_SOL_LOCK', pool: 'p2', pair: 'B/SOL', allocatedSol: 2, realizedPnlSol: 0.02, holdDurationMs: 18 * 3_600_000}
    ];
    await writeFile(join(expDir, 'HIGH_UTIL_POSITIVE_EV', 'ledger.jsonl'), ledger.map(r => JSON.stringify(r)).join('\n') + '\n');
    await writeFile(join(liveDir, 'realized-ledger.jsonl'), '');

    const sNoWall = summarizeTrips(ledger);
    assert.equal(sNoWall.utilizationPct, null);
    assert.equal(sNoWall.tripsPerDay, null);

    const rep = await buildReport({dataDir: expDir, liveDataDir: liveDir, since: startedAt, nowMs});
    const h = rep.arms.HIGH_UTIL_POSITIVE_EV;
    assert.equal(h.n, 2);
    assert.ok(Math.abs(h.capitalDays - 2.5) < 1e-9);
    assert.ok(Math.abs(h.utilizationPct - 50.0) < 1e-9);
    assert.ok(Math.abs(h.tripsPerDay - 2.0) < 1e-9);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('shadow-exp runner and systemd template are read-only and isolated from live state', async () => {
  assert.equal(SHADOW_EXP_DEFAULTS.maxProbePools, 12);
  assert.equal(SHADOW_EXP_DEFAULTS.fetchMaxCandidates, 24);
  assert.equal(SHADOW_EXP_DEFAULTS.excludeCooldownBeforeSlice, true);
  assert.ok(SHADOW_EXP_DEFAULTS.dataDir.endsWith(join('data', 'shadow-exp')));

  const dir = await mkdtemp(join(tmpdir(), 'shadow-exp-init-'));
  try {
    const runner = createShadowExpRunner({dataDir: dir, rpcUrl: 'http://x'});
    const arms = await runner.init();
    assert.equal(arms.length, 5);
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.maxProbePools, 12);
    assert.equal(meta.arms.find(a => a.name === 'HIGH_UTIL_POSITIVE_EV').risk.capitalSol, 5);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }

  const svc = await readFile(join(process.cwd(), 'scripts', 'dlmm-shadow-exp.service'), 'utf8');
  assert.match(svc, /shadow-exp\.mjs/);
  assert.match(svc, /ReadWritePaths=\/opt\/autoresearch-dlmm\/data\/shadow-exp\s*$/m);
  assert.doesNotMatch(svc, /ReadWritePaths=.*live-executor/);
});
