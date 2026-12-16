import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {q64ToHumanPrice} from '../cockpit/simulator-core.mjs';
import {DECISION_SIGNALS, WSOL_MINT} from './positive-ev-policy.mjs';
import {createShadowArm, createShadowAbRunner, settlePaperPosition, liquidateXToSol, SHADOW_ARMS} from './shadow-ab.mjs';
import {summarizeTrips} from './shadow-ab-report.mjs';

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
    feeParams: {baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, protocolShare: 500},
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
