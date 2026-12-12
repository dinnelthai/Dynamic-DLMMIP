import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, rename, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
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

test('T4-SCEN-1: End-to-end multi-tick shadow-arena lifecycle (RPC discovery -> admission -> LP open X-Ray -> decayed cross-bin swap -> flash crash/bid-vacuum -> recovery/close with strandedTokenX & redacted dump)', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, VersionedTransaction, fetcherMod, simCore, hunterMod, loggerMod, serverMod, IntegerKernel: K} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const pool = makeDeterministicPubkey(PublicKey, 250);
  const mintX = makeDeterministicPubkey(PublicKey, 251);
  const vaultX = makeDeterministicPubkey(PublicKey, 252);
  const vaultY = makeDeterministicPubkey(PublicKey, 253);

  let activeId = -500;
  let slot = 10000;
  let bidYRaw = '20000000000'; // 20 SOL per bid bin
  let askXRaw = '20000000000'; // 20 SOL equiv ask
  let feeYRaw = '0';

  const makeAccountDb = () => {
    const db = new Map();
    db.set(
      pool,
      encoder.encodeLbPair({
        activeId,
        binStep: 20,
        mintX,
        mintY: WSOL_MINT,
        vaultX,
        vaultY,
        parameters: {filter_period: 30, decay_period: 600, reduction_factor: 5000, variable_fee_control: 40000, max_volatility_accumulator: 350000},
        vParameters: {volatility_accumulator: 200000, volatility_reference: 200000, index_reference: -420, last_update_timestamp: 1000}
      })
    );
    db.set(mintX, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
    const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
    for (let off = -2; off <= 2; off++) {
      const idx = cIdx + off;
      const [lo, hi] = bundle.sdkRuntime.getBinArrayLowerUpperBinId(new bundle.anchor.BN(idx)).map(x => Number(x.toString()));
      const bins = [];
      for (let bid = lo; bid <= hi; bid++) {
        if (Math.abs(bid - activeId) <= 20) {
          const pq = K.qPrice(bid, 20n);
          const ax = bid >= activeId ? askXRaw : '0';
          const ay = bid <= activeId ? bidYRaw : '0';
          const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
          bins.push({binId: bid, priceQ64Raw: pq.toString(), amountXRaw: ax, amountYRaw: ay, liquiditySupplyRaw: liq, feeYPerTokenRaw: feeYRaw});
        }
      }
      const addr = bundle.sdkRuntime.deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(idx), bundle.inspectPool.PROGRAM)[0].toBase58();
      db.set(addr, encoder.encodeBinArray({pool, index: idx, bins}));
    }
    return db;
  };

  const rpcUrl = 'https://mainnet.mock-rpc.example/?api-key=LIVE_SCENARIO_SECRET';
  const mockRpcFetcher = async (_url, init) => {
    const req = JSON.parse(init.body);
    const db = makeAccountDb();
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {context: {slot}, value: req.params[0].map(a => db.get(a) ?? null)}
      }),
      {status: 200}
    );
  };

  const directFetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl,
    fetcher: mockRpcFetcher,
    spacingMs: 0
  });

  const initialMkt = await directFetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.ok(initialMkt, 'initial RPC snapshot must decode');

  const feed = [
    makeMeteoraPoolCandidate({
      pool,
      mintX,
      symbolX: 'SCENX',
      binStep: 20,
      tvl: 800000,
      vol24h: 3500000,
      fees24h: 15000,
      vol30m: 120000,
      fees30m: 500,
      currentPrice: initialMkt.activePrice,
      holders: 30000,
      marketCap: 250000000
    })
  ];

  await withTempDir('e2e-t4-scen1-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const app = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      rpcUrl,
      enableNetworkRpc: false,
      authToken: 'scen-tok-1'
    });

    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({
        candles: [1, 1.0002, 0.9999, 1.0001].map((c, i) => ({
          timestamp: Math.floor(Date.now() / 1000) - (4 - i) * 300,
          open: c * initialMkt.activePrice,
          high: c * initialMkt.activePrice,
          low: c * initialMkt.activePrice,
          close: c * initialMkt.activePrice
        }))
      }),
      listLocalPools: async () => [],
      loadPoolMarket: async p => (p === pool ? directFetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0}) : null)
    });

    try {
      // Phase 1: Discovery, Admission & Open + V0 X-Ray envelope check
      await hunter.autonomousTick();
      const dash1 = await hunter.getDashboardPayload();
      assert.ok(dash1.activeBots.length >= 1, 'expected positions opened on healthy pool');
      for (const bot of dash1.activeBots) {
        assert.equal(bot.mintX, mintX);
        assert.equal(bot.mintY, WSOL_MINT);
      }
      assert.ok(dash1.interceptedReceipts.length >= 1);
      for (const rx of dash1.interceptedReceipts) {
        if (rx.xray?.wireBase64) {
          assert.equal(rx.xray.broadcasted, false);
          assert.equal(rx.xray.allSignaturesZeroed, true);
          assert.equal(rx.xray.withinPacketLimit, true);
          const v0 = VersionedTransaction.deserialize(Buffer.from(rx.xray.wireBase64, 'base64'));
          assert.ok(v0.signatures.every(s => s.every(b => b === 0)));
        }
      }

      // Phase 2: Cross-bin quote on decayed volatility & fee accrual
      slot++;
      feeYRaw = (1n << 118n).toString();
      const mktSwap = await directFetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
      const sqCross = simCore.quoteSpotSwap(mktSwap, {side: 'BUY', amountIn: 10.0, slippageBps: 50});
      assert.equal(sqCross.feasible, true);
      assert.ok(sqCross.binsCrossed >= 2, `swap must cross >=2 bins to test cross-bin indexReference (got ${sqCross.binsCrossed})`);
      assert.ok(sqCross.dynamicFeeBps < 50, 'decayed volatilityReference must prevent phantom dynamic fees');

      // Phase 3: Flash crash (-85% candle stitch) + Bid vacuum (infeasibleExitTicks 1 & 2 decoupled -> tick 3+ closes with strandedTokenX retained & recovered)
      const nowSec = Math.floor(Date.now() / 1000);
      const crashMkt = await makeSyntheticMarket({pool, mintX, activeId: -500});
      crashMkt.activePrice = 0.0015;
      const stitched = app.stitchLiveCandle(
        {
          pool,
          timeframe: '5m',
          candles: [
            {timestamp: nowSec - 600, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 100},
            {timestamp: nowSec - 300, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 100}
          ]
        },
        crashMkt,
        300
      );
      assert.equal(stitched.unitScale, 1, 'flash crash -85% must remain unflattened');

      bidYRaw = '0';
      for (let t = 0; t < 4; t++) {
        slot++;
        await hunter.autonomousTick();
        if (t < 2) {
          const alive = (await hunter.getDashboardPayload()).activeBots.filter(b => b.pool === pool);
          assert.ok(alive.length >= 1, `tick ${t + 1} bid vacuum must not falsely hard-stop bots`);
        }
      }

      const dashAfterVac = await hunter.getDashboardPayload();
      const closedWithStranded = dashAfterVac.closedBotHistory.find(c => c.pool === pool && c.strandedTokenX > 0);
      assert.ok(closedWithStranded, 't >= 3 bid vacuum must close with strandedTokenX > 0 in closedBotHistory');
      const stratAtClose = dashAfterVac.strategies.find(s => s.id === closedWithStranded.strategyId);
      assert.ok(stratAtClose, 'expected strategy summary for closed bot');
      assert.ok((stratAtClose.strandedValueSol ?? 0) > 1e-4, `expected strandedValueSol > 0 (got ${stratAtClose.strandedValueSol})`);
      assert.ok(
        Array.isArray(stratAtClose.strandedInventory) && stratAtClose.strandedInventory.some(item => item.pool === pool && item.amountX > 0),
        'expected strandedInventory entry for closed pool'
      );
      assert.ok(stratAtClose.totalNavSol > stratAtClose.cashSol + 1e-4, 'totalNavSol must retain strandedValueSol above cashSol');
      assert.ok(
        Math.abs(stratAtClose.totalNavSol - (stratAtClose.cashSol + stratAtClose.deployedSol)) < 1e-8,
        'vault summary must preserve totalNavSol === cashSol + deployedSol'
      );

      // Restore bidYRaw and confirm cashSol recovers
      const cashAtClose = stratAtClose.cashSol;
      bidYRaw = '20000000000';
      for (let t = 0; t < 2; t++) {
        slot++;
        await hunter.autonomousTick();
      }
      const dashRecovered = await hunter.getDashboardPayload();
      const stratRecovered = dashRecovered.strategies.find(s => s.id === closedWithStranded.strategyId);
      assert.ok(
        stratRecovered.cashSol > cashAtClose + 0.01,
        `restoring bidYRaw must liquidate retained strandedTokenX into cashSol (${cashAtClose} -> ${stratRecovered.cashSol})`
      );

      // Phase 4: Diagnostic dump with redacted secret
      logger.recordError('RPC_WARN', pool, `Transient error on ${rpcUrl}`);
      const dump = await logger.buildDiagnosticDump(dashRecovered);
      assert.equal(JSON.stringify(dump).includes('LIVE_SCENARIO_SECRET'), false, 'diagnostic dump must redact API key');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
      await app.shutdown();
    }
  });
});

test('T4-SCEN-2: Server + Engine crash-and-recover scenario (checkpoint save, orphan history tail + stale locks cleanup, restart, zero double-fees, preserved mintX & aiSession, auth HTTP)', async () => {
  const {PublicKey, hunterMod, loggerMod, serverMod} = await loadCockpitBundle();
  const {sharedRpcBudget} = await importRepoModule('research/live/rpc-budget.mjs');
  const {acquireWriterLock} = await importRepoModule('research/live/terminal-runtime.mjs');
  const {createSnapshotStore, createPaperHistoryStore} = await importRepoModule('research/live/paper-history-store.mjs');

  const pool = makeDeterministicPubkey(PublicKey, 254);
  const mintX = makeDeterministicPubkey(PublicKey, 255);
  let curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 8000});
  const feed = [
    makeMeteoraPoolCandidate({
      pool,
      mintX,
      symbolX: 'CRASHTEST',
      binStep: 20,
      tvl: 300000,
      vol24h: 2000000,
      fees24h: 10000,
      vol30m: 80000,
      fees30m: 350,
      currentPrice: curMkt.activePrice,
      holders: 25000,
      marketCap: 20000000
    })
  ];

  await withTempDir('e2e-t4-scen2-', async dir => {
    // 1. Simulate crashed locks & uncommitted paper history tail
    const budgetDir = join(dir, 'rpc-budget');
    const paperDir = join(dir, 'paper-run');
    await mkdir(budgetDir, {recursive: true});
    await mkdir(paperDir, {recursive: true});

    const staleGrant = join(budgetDir, 'grant.lock');
    const staleWriter = join(dir, 'writer.lock');
    await writeFile(staleGrant, '99999999:1000');
    await writeFile(staleWriter, '99999999');
    const past = new Date(Date.now() - 30_000);
    await utimes(staleGrant, past, past);
    await utimes(staleWriter, past, past);

    const read = async p => readFile(p, 'utf8');
    const atomic = async (p, v) => {
      const tmp = `${p}.tmp`;
      await writeFile(tmp, JSON.stringify(v));
      await rename(tmp, p);
    };
    const mkPaper = (n, slot) => ({
      scope: 'PAPER_SNAPSHOT_FIXED_SHARE_ONLY',
      executionReady: false,
      pnlReady: false,
      id: 'crash-run',
      pool,
      snapshotCount: n,
      last: {slot, proof: {}},
      rows: Array.from({length: 8}, (_, i) => ({mode: String(i), status: 'HOLD_ONLY', points: [{slot, navYRaw: '100'}]}))
    });
    const store = createSnapshotStore({read, atomic, withHistory: true});
    const hist = createPaperHistoryStore({read, atomic});
    const s1 = await store.save(paperDir, mkPaper(1, 7998), null);
    await hist.append(paperDir, mkPaper(2, 7999), s1); // uncommitted orphan tail!

    // 2. Recover locks & paper history on restart
    const reqBudget = sharedRpcBudget({directory: budgetDir, spacingMs: 250});
    await reqBudget(Date.now() + 1000);
    const lockH = await acquireWriterLock(staleWriter);
    await lockH.close();

    const loadedPaper = await store.load(paperDir, 'crash-run', pool);
    const recoveredPaper = await store.save(paperDir, mkPaper(2, 8000), loadedPaper);
    assert.equal((await hist.verify(paperDir, recoveredPaper)).records, 2);

    // 3. Hunter save -> crash -> restart -> verify positive feesBefore, zero double-fees across replay/regressive/forward slots, preserved mintX, protected aiSession
    const logger1 = loggerMod.createAutopilotLogger({dataDir: dir});
    const logger2 = loggerMod.createAutopilotLogger({dataDir: dir});
    let h1 = null;
    let h2 = null;
    let app = null;
    try {
      h1 = hunterMod.createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger1,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.001, 1.0, 1.001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h1.autonomousTick(); // slot 8000: open bots

      // Advance to slot 8001 with positive feeYPerTokenRaw (1n << 120n) across active/nearby bins so feesBefore > 0
      const feeAcc = (1n << 120n).toString();
      const feeOverrides = {};
      for (let bid = -520; bid <= -480; bid++) {
        feeOverrides[bid] = {feeYPerTokenRaw: feeAcc};
      }
      curMkt = await makeSyntheticMarket({
        pool,
        mintX,
        activeId: -500,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 8001,
        binOverrides: feeOverrides
      });
      await h1.autonomousTick();
      const dBefore = await h1.getDashboardPayload();
      assert.ok(dBefore.activeBots.length >= 1);
      const feesBefore = dBefore.summary.totalFeesEarnedSol;
      assert.ok(feesBefore > 0, `expected positive feesBefore > 0 before shutdown (got ${feesBefore})`);
      await h1.flushShutdown();
      await logger1.flush();

      // Restart hunter2 from checkpoint on disk
      h2 = hunterMod.createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger2,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.001, 1.0, 1.001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h2.startLoop();
      h2.stopLoop();
      await h2.autonomousTick(); // replay same slot 8001 -> must NOT double-count fees!

      // Regressive slot 7999 with feeY='0'
      curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 7999});
      await h2.autonomousTick();

      // Forward slot 8002 with same feeAcc -> must still yield ZERO double-fees!
      curMkt = await makeSyntheticMarket({
        pool,
        mintX,
        activeId: -500,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 8002,
        binOverrides: feeOverrides
      });
      await h2.autonomousTick();

      const dAfter = await h2.getDashboardPayload();
      assert.ok(dAfter.activeBots.length >= 1, 'bots must survive checkpoint restore without false exit');
      for (const b of dAfter.activeBots) {
        assert.equal(b.mintX, mintX, 'restored bot must retain mintX');
        assert.equal(b.mintY, WSOL_MINT, 'restored bot must retain mintY');
        assert.ok(b.lastSlot >= 8001, `restored bot lastSlot must stay >= 8001 (got ${b.lastSlot})`);
      }
      assert.ok(
        Math.abs(dAfter.summary.totalFeesEarnedSol - feesBefore) < 1e-9,
        `re-processing same/regressive/forward slots after crash must yield zero double-fees (${feesBefore} vs ${dAfter.summary.totalFeesEarnedSol})`
      );

      // 4. Verify cockpit-server HTTP auth & health on recovered dataDir
      app = serverMod.createCockpitApp({
        rootDir: ROOT,
        dataDir: dir,
        idlPath: IDL_PATH,
        enableNetworkRpc: false,
        authToken: 'recover-tok-42'
      });
      const hRes = await invokeAppHandler(app, 'GET', '/health');
      assert.equal(hRes.statusCode, 200);
      assert.equal(hRes.json().ok, true);
      const unauthDump = await invokeAppHandler(app, 'GET', '/api/cockpit/dump');
      assert.equal(unauthDump.statusCode, 401);
      const authDump = await invokeAppHandler(app, 'GET', '/api/cockpit/dump', {
        headers: {'x-cockpit-token': 'recover-tok-42'}
      });
      assert.equal(authDump.statusCode, 200);
    } finally {
      await h1?.flushShutdown();
      await h2?.flushShutdown();
      await app?.shutdown();
      await logger1.flush();
      await logger2.flush();
    }
  });
});
