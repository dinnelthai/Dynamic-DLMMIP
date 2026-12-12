import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, utimes, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {
  IDL_PATH,
  ROOT,
  importRepoModule,
  invokeAppHandler,
  loadCockpitBundle,
  withTempDir
} from '../helpers/e2e-loader.mjs';
import {
  WSOL_MINT,
  createBorshEncoder,
  encodeToken2022MintRecord,
  makeDeterministicPubkey,
  makeMeteoraPoolCandidate,
  makeSyntheticMarket
} from '../helpers/mock-dlmm-fixtures.mjs';

const execFileAsync = promisify(execFile);

test('T2-BND-1: exactHuman 0.3*1e6 boundary, >2^53 18-dec round-trip boundary, and dx=19/dx=-1 rejection', async () => {
  const {Engine} = await importRepoModule('research/engine.mjs');
  const {scaledFloat} = await importRepoModule('research/live/allocation-diagnostic.mjs');

  assert.equal(scaledFloat(0.3, 6), 299999n, 'IEEE-754 0.3 floors to 299999n at 6 decimals');

  const cfg = Engine.config({binStepBps: 20, anchorPrice: 1.0, referencePrice: 1.0});
  const spec = {width: 1, shape: 'spot', bidFraction: 1, askFraction: 1, active: 1.0};

  // Boundary dx = 300000n via proportional active bin AND ask-only 0.3000005
  const binsProp = Engine.planBins(cfg, 1.0, 1.0, 1.0, spec, 0.5, {xRaw: '300000', yRaw: '1000000000', decimalsX: 6, decimalsY: 9}, true);
  const actProp = binsProp.find(b => b.id === 0);
  assert.ok(actProp, 'expected active bin 0 in proportional planBins');
  assert.equal(scaledFloat(actProp.x, 6), 300000n, 'proportional exactHuman(300000n, 6) must round-trip to 300000n');
  assert.equal(scaledFloat(actProp.y, 9), 1000000000n);
  assert.ok(actProp.x > 0.3);

  const bins03 = Engine.planBins(cfg, 1.0, 0, 0.3000005, spec, 0, {xRaw: '300000', yRaw: '0', decimalsX: 6, decimalsY: 9}, true);
  const actAsk = bins03.find(b => b.id === 0);
  assert.ok(actAsk, 'expected active bin 0 in ask-only planBins');
  assert.equal(scaledFloat(actAsk.x, 6), 300000n, 'ask-only exactHuman(300000n, 6) must map back to exact 300000n');
  assert.ok(actAsk.x > 0.3);

  // Boundary > 2^53 (18 decimals: 9007199254740993 vs 12345678901234567) — both unconditional accept and reject
  const xBig = 9_007_199_254_740_993n;
  const yBig = 12_345_678_901_234_567n;
  const tol = yBig;
  const rawBig = {xRaw: xBig.toString(), yRaw: yBig.toString(), decimalsX: 18, decimalsY: 18};

  const binsAccept = Engine.planBins(cfg, 1.0, 0.005, 0.005, spec, 0.5, rawBig, true);
  const actAccept = binsAccept.find(b => b.id === 0);
  assert.ok(actAccept && actAccept.x > 0 && actAccept.y > 0, '18-dec within tolerance must be unconditionally accepted');
  const rx = scaledFloat(actAccept.x, 18);
  const ry = scaledFloat(actAccept.y, 18);
  const diff = rx * yBig >= ry * xBig ? rx * yBig - ry * xBig : ry * xBig - rx * yBig;
  assert.ok(diff <= tol, `round-trip diff ${diff} must not exceed tol ${tol}`);

  const binsReject = Engine.planBins(cfg, 1.0, 1.0, 1.0, spec, 0.5, rawBig, true);
  const actReject = binsReject.find(b => b.id === 0);
  assert.equal(actReject, undefined, 'post-snap >2^53 ULP drift exceeding tol must unconditionally reject active bin');

  // Boundary dx = 19 (out of [0, 18]) and dx = -1
  for (const dx of [-1, 19]) {
    let rejected = false;
    try {
      const res = Engine.planBins(cfg, 1.0, 1, 1, spec, 0.5, {xRaw: '100', yRaw: '100', decimalsX: dx, decimalsY: 9}, true);
      const a = res.find(b => b.id === 0);
      if (!a || (a.x === 0 && a.y === 0)) rejected = true;
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, `decimalsX=${dx} must be rejected cleanly`);
  }
});

test('T2-BND-2: stitchLiveCandle -85% flash crash (ratio ~ 6.67) vs 180x USD/SOL rescale vs inverted pair', async () => {
  const {serverMod, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 201);
  const mintX = makeDeterministicPubkey(PublicKey, 202);
  const nowSec = Math.floor(Date.now() / 1000);

  await withTempDir('e2e-t2-stitch-', async dir => {
    const app = serverMod.createCockpitApp({rootDir: ROOT, dataDir: dir, idlPath: IDL_PATH, enableNetworkRpc: false});
    try {
      const mkt = await makeSyntheticMarket({pool, mintX, activeId: -500});

      // 1. -85% flash crash: 0.01 -> 0.0015 (ratio = 6.6667) -> must NOT rescale!
      mkt.activePrice = 0.0015;
      const crash = app.stitchLiveCandle(
        {
          pool,
          timeframe: '5m',
          candles: [
            {timestamp: nowSec - 600, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 10},
            {timestamp: nowSec - 300, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 10}
          ]
        },
        mkt,
        300
      );
      assert.equal(crash.unitScale, 1, 'ratio=6.67 flash crash must preserve unitScale=1');
      assert.ok(crash.candles[0].close > 0.009, 'historical pre-crash candle must remain at 0.01');

      // 2. 180x USD/SOL rescale: 0.27 / 0.0015 = 180 -> must rescale to SOL!
      const usd = app.stitchLiveCandle(
        {
          pool,
          timeframe: '5m',
          candles: [
            {timestamp: nowSec - 600, open: 0.27, high: 0.27, low: 0.27, close: 0.27, volume: 10},
            {timestamp: nowSec - 300, open: 0.27, high: 0.27, low: 0.27, close: 0.27, volume: 10}
          ]
        },
        mkt,
        300
      );
      assert.ok(Math.abs(usd.unitScale - 1 / 180) < 1e-4, `180x USD/SOL must rescale (got ${usd.unitScale})`);

      // 3. Inverted pair (rawClose * activePrice ~= 1.0, ratio = 100): e.g. activePrice = 0.01, rawClose = 100
      mkt.activePrice = 0.01;
      const inv = app.stitchLiveCandle(
        {
          pool,
          timeframe: '5m',
          candles: [{timestamp: nowSec - 300, open: 100, high: 100, low: 100, close: 100, volume: 10}]
        },
        mkt,
        300
      );
      assert.equal(inv.candles[0].close, 0.01, 'inverted candle must flip 1/100 -> 0.01');
    } finally {
      await app.shutdown();
    }
  });
});

test('T2-BND-3: cockpit-server spoofed leftmost XFF, ?token= rejection, Host header boundary & per-IP SSE cap', async () => {
  const {serverMod, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 211);

  await withTempDir('e2e-t2-srv-', async dir => {
    const app = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      enableNetworkRpc: false,
      authToken: 'tok-bnd-1'
    });
    try {
      // ?token= always rejected even if token value matches
      const qRes = await invokeAppHandler(app, 'GET', `/api/cockpit/candles?pool=${pool}&token=tok-bnd-1`);
      assert.equal(qRes.statusCode, 401);

      // Spoofed leftmost X-Forwarded-For with constant rightmost proxy IP
      const statuses = [];
      for (let i = 0; i < 25; i++) {
        const r = await invokeAppHandler(app, 'GET', `/api/cockpit/candles?pool=${pool}`, {
          headers: {
            'x-cockpit-token': 'tok-bnd-1',
            'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.88`
          }
        });
        statuses.push(r.statusCode);
      }
      assert.ok(statuses.includes(429), 'constant rightmost XFF IP must trigger 429 despite rotating leftmost spoof');

      // Per-IP SSE quota: open streams from same IP until rejected before global 32 cap
      const sseClients = [];
      let sseRejected = false;
      for (let i = 0; i < 12; i++) {
        const {Readable} = await import('node:stream');
        const req = Readable.from([]);
        req.method = 'GET';
        req.url = '/api/cockpit/autopilot-stream';
        req.headers = {host: '127.0.0.1:8791', 'x-cockpit-token': 'tok-bnd-1', 'x-forwarded-for': '192.0.2.55'};
        req.socket = {remoteAddress: '127.0.0.1'};
        req.setTimeout = () => {};
        let code = 200;
        const res = {
          destroyed: false,
          writableEnded: false,
          writableLength: 0,
          setTimeout() {},
          writeHead(c) { code = c; },
          write() { return true; },
          end() { this.writableEnded = true; },
          on() {}
        };
        await app.handler(req, res);
        sseClients.push(res);
        if (code === 429 || code === 503) {
          sseRejected = true;
          break;
        }
      }
      assert.equal(sseRejected, true, 'per-IP SSE cap must reject excessive streams from a single IP (< 32 global cap)');
    } finally {
      await app.shutdown();
    }

    // Host header validation when authToken is empty
    const localApp = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      enableNetworkRpc: false,
      authToken: ''
    });
    try {
      const okLoop = await invokeAppHandler(localApp, 'GET', '/health', {headers: {host: '127.0.0.1:8791'}});
      assert.equal(okLoop.statusCode, 200);
      const badDns = await invokeAppHandler(localApp, 'GET', '/health', {headers: {host: 'rebind.evil.test:8791'}});
      assert.equal(badDns.statusCode, 403, 'invalid Host header must be rejected with 403 when authToken is empty');
    } finally {
      await localApp.shutdown();
    }
  });
});

test('T2-BND-4: Token-2022 txFeeBpsX=10000 (100% tax) & olderTransferFee=5000, newerTransferFee=0 epoch trap', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, fetcherMod, simCore} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const pool = makeDeterministicPubkey(PublicKey, 221);
  const mintX = makeDeterministicPubkey(PublicKey, 222);
  const vaultX = makeDeterministicPubkey(PublicKey, 223);
  const vaultY = makeDeterministicPubkey(PublicKey, 224);

  // 1. txFeeBpsX = 10000 (100% transfer tax) -> zero effective pool/output -> infeasible
  const mkt100 = await makeSyntheticMarket({pool, mintX, transferFeeBpsX: 10000});
  const sqSell100 = simCore.quoteSpotSwap(mkt100, {side: 'SELL', amountIn: 100, slippageBps: 50});
  assert.equal(sqSell100.feasible, false, '100% transfer tax SELL must be infeasible');
  const sqBuy100 = simCore.quoteSpotSwap(mkt100, {side: 'BUY', amountIn: 0.5, slippageBps: 50});
  assert.equal(sqBuy100.feasible, false, '100% transfer tax BUY must be infeasible');

  // 2. Epoch trap: olderTransferFee=5000, newerTransferFee=0 -> fetcher returns 5000 bps
  const activeId = -500;
  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const db = new Map();
  db.set(pool, encoder.encodeLbPair({activeId, binStep: 20, mintX, mintY: WSOL_MINT, vaultX, vaultY}));
  db.set(mintX, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: true, olderTransferFeeBps: 5000, newerTransferFeeBps: 0}));
  for (let off = -2; off <= 2; off++) {
    const addr = bundle.sdkRuntime.deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(cIdx + off), bundle.inspectPool.PROGRAM)[0].toBase58();
    db.set(addr, encoder.encodeBinArray({pool, index: cIdx + off}));
  }
  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    spacingMs: 0,
    fetcher: async (_u, init) => {
      const req = JSON.parse(init.body);
      return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 10}, value: req.params[0].map(a => db.get(a) ?? null)}}), {status: 200});
    }
  });
  const live = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(live.transferFeeBpsX, 5000);
});

test('T2-BND-5: infeasibleExitTicks 0, 1, 2 (decoupled) vs 3 (escalated) + 0.01 SOL dust partialFill', async () => {
  const {hunterMod, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 231);
  const mintX = makeDeterministicPubkey(PublicKey, 232);

  let curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 10});
  const feed = [makeMeteoraPoolCandidate({pool, mintX, symbolX: 'DUST', currentPrice: curMkt.activePrice, holders: 20000, marketCap: 100000000})];

  const hunter = hunterMod.createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.0001, 0.9999, 1.0001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async () => curMkt
  });

  // Tick 0: healthy open (infeasibleExitTicks = 0)
  await hunter.autonomousTick();
  const openTwoSided = (await hunter.getDashboardPayload()).activeBots.filter(b => !b.singleSidedSol && b.pool === pool);
  assert.ok(openTwoSided.length >= 1, 'expected at least one two-sided bot carrying Token X');
  const stratId = openTwoSided[0].strategyId;

  // Tick 1 & Tick 2: 0.01 SOL dust bid liquidity (severe partialFill) -> decoupled, bot survives!
  for (const s of [11, 12]) {
    curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 0.001, askDepthSol: 20, slot: s});
    await hunter.autonomousTick();
    const b = (await hunter.getDashboardPayload()).activeBots.find(x => x.strategyId === stratId && x.pool === pool);
    assert.ok(b, `bot must stay open at infeasibleExitTicks=${s - 10}`);
    assert.equal(b.infeasibleExitTicks, s - 10, `expected infeasibleExitTicks=${s - 10}`);
  }

  // Tick 3: escalated -> triggers stop-loss exit
  curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 0.001, askDepthSol: 20, slot: 13});
  await hunter.autonomousTick();
  const b3 = (await hunter.getDashboardPayload()).activeBots.find(x => x.strategyId === stratId && x.pool === pool);
  assert.equal(b3, undefined, 'infeasibleExitTicks >= 3 must escalate exit');
});

test('T2-BND-6: regressive slot (slot - 1), dG = -(1n<<122n) non-rollback, and needReshift across concurrent slot advance', async () => {
  const bundle = await loadCockpitBundle();
  const {simCore, fetcherMod, PublicKey} = bundle;
  const pool = makeDeterministicPubkey(PublicKey, 241);
  const mintX = makeDeterministicPubkey(PublicKey, 242);
  const liq = (10_000_000_000n * simCore.Q64).toString();
  const baseFee = 1n << 122n;
  const nextFee = baseFee + (1n << 120n);

  const sim = simCore.createCockpitSession({initialQuoteCapital: 10});
  const m100 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 100,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: baseFee.toString()}}
  });
  sim.onMarketSnapshot(m100);
  sim.executeLpOpen(m100, {lowerBinId: -501, upperBinId: -501, shape: 'spot', solAmount: 2.0, autoBalance: false});

  // dGy = -(1n << 122n) on slot 101 must NOT roll checkpointFeeYRaw backward to '0'
  const m101 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 101,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: '0'}}
  });
  sim.onMarketSnapshot(m101);

  // Returning to (1n << 122n) at slot 102 must yield 0 phantom fee (unpatched rollback yields > 0.02 SOL!)
  const m102 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 102,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: baseFee.toString()}}
  });
  const st102 = sim.onMarketSnapshot(m102);
  assert.equal(st102.portfolio.lpUnclaimedFeeQuote, 0, 'dGy = -(1n<<122n) must not roll checkpoint back to create phantom fee');

  // Advance to slot 103 with (1n<<122n) + (1n<<120n), record positive fee103
  const m103 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 103,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: nextFee.toString()}}
  });
  const st103 = sim.onMarketSnapshot(m103);
  const fee103 = st103.portfolio.lpUnclaimedFeeQuote;
  assert.ok(fee103 > 0, `slot 103 must accrue positive fee (got ${fee103})`);

  // Feed regressive slot 102 ('0') then replay forward slot 104 (nextFee) -> must yield zero double-fees
  const mReg102 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 102,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: '0'}}
  });
  sim.onMarketSnapshot(mReg102);

  const m104 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 104,
    binOverrides: {[-501]: {yHuman: 10, xHuman: 0, liquiditySupplyRaw: liq, feeYPerTokenRaw: nextFee.toString()}}
  });
  const st104 = sim.onMarketSnapshot(m104);
  assert.ok(
    Math.abs(st104.portfolio.lpUnclaimedFeeQuote - fee103) < 1e-9,
    `regressive slot + forward replay must not double-count fees (${fee103} vs ${st104.portfolio.lpUnclaimedFeeQuote})`
  );

  // needReshift across concurrent slot advance (slot 500 Pass 1 -> slot 501 Pass 2, primePoolHint -500 -> shift -370, trueCenter = -6)
  const encoder = await createBorshEncoder(bundle);
  const pool2 = makeDeterministicPubkey(PublicKey, 243);
  const mintX2 = makeDeterministicPubkey(PublicKey, 244);
  const vaultX2 = makeDeterministicPubkey(PublicKey, 245);
  const vaultY2 = makeDeterministicPubkey(PublicKey, 246);
  const makeDb = actId => {
    const db = new Map();
    db.set(pool2, encoder.encodeLbPair({activeId: actId, binStep: 20, mintX: mintX2, mintY: WSOL_MINT, vaultX: vaultX2, vaultY: vaultY2}));
    db.set(mintX2, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
    const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(actId)).toNumber();
    for (let off = -4; off <= 4; off++) {
      const idx = cIdx + off;
      const addr = bundle.sdkRuntime.deriveBinArray(new PublicKey(pool2), new bundle.anchor.BN(idx), bundle.inspectPool.PROGRAM)[0].toBase58();
      db.set(addr, encoder.encodeBinArray({pool: pool2, index: idx, bins: [{binId: actId, amountXRaw: '1000000', amountYRaw: '1000000000', liquiditySupplyRaw: liq}]}));
    }
    return db;
  };
  let rpcCall = 0;
  let pass2Addrs = [];
  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    spacingMs: 0,
    fetcher: async (_u, init) => {
      rpcCall++;
      const req = JSON.parse(init.body);
      const addrs = req.params[0];
      const slotOut = rpcCall === 1 ? 500 : 501;
      if (rpcCall === 2) pass2Addrs = addrs;
      const db = makeDb(-370);
      return new Response(
        JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: slotOut}, value: addrs.map(a => db.get(a) ?? null)}}),
        {status: 200}
      );
    }
  });
  const refMkt = await makeSyntheticMarket({pool: pool2, mintX: mintX2, activeId: -500, binStep: 20});
  fetcher.primePoolHint(pool2, {mintX: mintX2, mintY: WSOL_MINT, binStep: 20, currentPrice: refMkt.activePrice, decimalsX: 6, decimalsY: 9});
  const mkt = await fetcher.fetchLiveSnapshot(pool2, {maxAgeMs: 0});
  assert.ok(mkt, 'concurrent slot advance needReshift must return market');
  assert.equal(mkt.slot, 501, 'market slot must advance to Pass-2 slot 501');
  assert.equal(mkt.activeId, -370, 'market activeId must match Pass-2 -370');
  assert.ok(pass2Addrs.includes(pool2), 'Pass-2 must refetch pool account on concurrent slot advance');
  const trueCenter = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(-370)).toNumber();
  assert.equal(trueCenter, -6);
  for (let off = -2; off <= 2; off++) {
    const expected = bundle.sdkRuntime.deriveBinArray(new PublicKey(pool2), new bundle.anchor.BN(trueCenter + off), bundle.inspectPool.PROGRAM)[0].toBase58();
    assert.ok(pass2Addrs.includes(expected), `Pass-2 must refetch BinArray ${trueCenter + off} (${expected})`);
  }
});

test('T2-BND-7: stale grant.lock vs fresh active grant.lock, and BigInt (1n<<64n) overflow vs (1n<<64n)-1n in patch-bigint-buffer', async () => {
  const {sharedRpcBudget} = await importRepoModule('research/live/rpc-budget.mjs');
  await withTempDir('e2e-t2-lock-bnd-', async dir => {
    // Active lock held by current live PID must NOT be broken prematurely
    const liveDir = join(dir, 'live-lock');
    await mkdir(liveDir, {recursive: true});
    await writeFile(join(liveDir, 'grant.lock'), `${process.pid}:${Date.now()}`);
    const reqLive = sharedRpcBudget({directory: liveDir, spacingMs: 250});
    await assert.rejects(() => reqLive(Date.now() + 80), /RPC_SHARED_BUDGET_TIMEOUT/, 'fresh active PID lock must not be broken');

    // Stale lock held by dead PID must recover
    const staleDir = join(dir, 'stale-lock');
    await mkdir(staleDir, {recursive: true});
    const staleLock = join(staleDir, 'grant.lock');
    await writeFile(staleLock, '99999999:1000');
    const oldTime = new Date(Date.now() - 20_000);
    await utimes(staleLock, oldTime, oldTime);
    const reqStale = sharedRpcBudget({directory: staleDir, spacingMs: 250});
    await reqStale(Date.now() + 1000);
  });

  // patch-bigint-buffer width boundaries
  await withTempDir('e2e-t2-bigint-', async dir => {
    const target = join(dir, 'node.js');
    await writeFile(target, 'exports.toBigIntLE = function() {};\n', 'utf8');
    await execFileAsync(process.execPath, [join(ROOT, 'scripts/patch-bigint-buffer.mjs'), target]);
    const req = createRequire(import.meta.url);
    const mod = req(target);

    assert.deepEqual(mod.toBufferLE(0n, 0), Buffer.alloc(0));
    assert.throws(() => mod.toBufferLE(1n, 0), RangeError);
    assert.equal(mod.toBigIntBE(mod.toBufferBE((1n << 64n) - 1n, 8)), (1n << 64n) - 1n);
    assert.throws(() => mod.toBufferLE(1n << 64n, 8), RangeError);
    assert.throws(() => mod.toBufferBE(1n << 64n, 8), RangeError);
  });
});
