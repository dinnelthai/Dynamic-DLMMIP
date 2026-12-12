import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IDL_PATH,
  ROOT,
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

test('T3-COMB-1: Token-2022 transfer fee + canonicalAssetKey dedup + zeroSwapSkew carryoverX pureSol interaction', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, fetcherMod, hunterMod, loggerMod} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const mintShared = makeDeterministicPubkey(PublicKey, 151);
  const poolTax = makeDeterministicPubkey(PublicKey, 152);
  const poolClean = makeDeterministicPubkey(PublicKey, 153);
  const poolClean2 = makeDeterministicPubkey(PublicKey, 157);
  const mintClean = makeDeterministicPubkey(PublicKey, 156);
  const vaultX = makeDeterministicPubkey(PublicKey, 154);
  const vaultY = makeDeterministicPubkey(PublicKey, 155);

  const activeId = -500;
  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const db = new Map();
  // Pool 1: mintShared, Token-2022 with olderTransferFee=500bps > 100bps limit
  db.set(poolTax, encoder.encodeLbPair({activeId, binStep: 20, mintX: mintShared, mintY: WSOL_MINT, vaultX, vaultY}));
  db.set(mintShared, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: true, olderTransferFeeBps: 500, newerTransferFeeBps: 0}));
  for (let off = -2; off <= 2; off++) {
    const addr = bundle.sdkRuntime.deriveBinArray(new PublicKey(poolTax), new bundle.anchor.BN(cIdx + off), bundle.inspectPool.PROGRAM)[0].toBase58();
    db.set(addr, encoder.encodeBinArray({
      pool: poolTax,
      index: cIdx + off,
      bins: [{binId: activeId + off, amountXRaw: '10000000', amountYRaw: '15000000000', liquiditySupplyRaw: '150000000000000000000000000'}]
    }));
  }

  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    spacingMs: 0,
    fetcher: async (_u, init) => {
      const req = JSON.parse(init.body);
      return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 500}, value: req.params[0].map(a => db.get(a) ?? null)}}), {status: 200});
    }
  });
  const mktTax = await fetcher.fetchLiveSnapshot(poolTax, {maxAgeMs: 0});
  assert.equal(mktTax.transferFeeBpsX, 500);

  const mktClean = await makeSyntheticMarket({
    pool: poolClean,
    mintX: mintClean,
    activeId: -500,
    binStep: 20,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 501
  });
  const mktClean2 = await makeSyntheticMarket({
    pool: poolClean2,
    mintX: mintClean,
    activeId: -500,
    binStep: 50,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 502
  });
  const feed = [
    makeMeteoraPoolCandidate({pool: poolTax, mintX: mintShared, symbolX: 'TAXED', currentPrice: mktTax.activePrice, holders: 20000, marketCap: 30000000}),
    makeMeteoraPoolCandidate({pool: poolClean, mintX: mintClean, symbolX: 'CLEAN', binStep: 20, currentPrice: mktClean.activePrice, holders: 20000, marketCap: 30000000}),
    makeMeteoraPoolCandidate({pool: poolClean2, mintX: mintClean, symbolX: 'CLEAN', binStep: 50, currentPrice: mktClean2.activePrice, holders: 20000, marketCap: 30000000})
  ];

  await withTempDir('e2e-t3-c1-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 600_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        balanced: {
          cashSol: 17.75,
          realizedPnlSol: 0,
          totalFeesEarnedSol: 0,
          totalGasSimulatedSol: 0,
          totalSwapSlippageSol: 0,
          totalRebalances: 0,
          interceptedTxCount: 0,
          peakNavSol: 20,
          maxDrawdownPct: 0,
          cooldownPools: {},
          activeBots: [
            {
              id: 'bot-t3-bal-carry',
              botKey: `balanced:${poolClean}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool: poolClean,
              mintX: mintClean,
              mintY: WSOL_MINT,
              symbolX: 'CLEAN',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldAt,
              openedSlot: 490,
              lastSlot: 499,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'curve',
              lowerBinId: -520,
              upperBinId: -505, // activeId=-500 > upperBinId
              binCount: 16,
              allocatedSol: 2.25,
              costBasisSol: 2.25,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: false,
              zeroSwapSkew: true,
              askRecoveryMode: true,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 500,
              carryoverY: 0,
              accruedFeeX: 50,
              accruedFeeY: 0,
              earnedFeesSol: 0.05,
              bins: [{binId: -510, priceQ64Raw: mktClean.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
            }
          ],
          closedBotHistory: [],
          sparkline: []
        }
      }
    });

    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.001, 1.0, 1.001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => (p === poolTax ? mktTax : p === poolClean2 ? mktClean2 : mktClean)
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      // 1. PoolTax must be blocked (500bps > 100bps)
      assert.equal(dash.activeBots.some(b => b.pool === poolTax), false, 'Token-2022 pool with olderTransferFee=500bps must be blocked');
      // 2. balanced must NOT dump carryoverX + accruedFeeX via AUTO_SELL_SWEEP
      const balSweep = dash.interceptedReceipts.some(r => r.strategyId === 'balanced' && r.pool === poolClean && r.type === 'AUTO_SELL_SWEEP');
      assert.equal(balSweep, false, 'balanced bot with carryoverX=500 + accruedFeeX=50 must NOT dump via AUTO_SELL_SWEEP');
      // 3. balanced must NOT open a duplicate bot on poolClean2 sharing mintClean
      const balMintCleanBots = dash.activeBots.filter(b => b.strategyId === 'balanced' && b.mintX === mintClean);
      assert.equal(balMintCleanBots.length, 1, 'balanced must dedup poolClean2 sharing mintClean');
      assert.equal(balMintCleanBots[0].pool, poolClean);
      // 4. All active bots on mintClean persist mintX & canonicalAssetKey
      const cleanBots = dash.activeBots.filter(b => b.pool === poolClean || b.pool === poolClean2);
      assert.ok(cleanBots.length >= 1, 'clean pool must stay open / open');
      for (const b of cleanBots) {
        assert.equal(b.mintX, mintClean);
        assert.equal(hunterMod.canonicalAssetKey(b), mintClean);
      }
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});

test('T3-COMB-2: computeEffectiveVolatilityState decay + CollectFeeMode::OnlyY same-bin sell inference + markBotToMarket bid-vacuum interaction', async () => {
  const {simCore, hunterMod, PublicKey, IntegerKernel: K} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 161);
  const mintX = makeDeterministicPubkey(PublicKey, 162);

  // Decay stale volatility reference before quoting/running
  const effVol = simCore.computeEffectiveVolatilityState(
    {filter_period: 30, decay_period: 600, reduction_factor: 5000, max_volatility_accumulator: 350000},
    {volatility_accumulator: 300000, volatility_reference: 300000, index_reference: -450, last_update_timestamp: 1000},
    -500,
    1700 // >= 600s -> fully decayed to 0, indexReference = -500
  );
  assert.equal(effVol.volatilityReference, 0);
  assert.equal(effVol.indexReference, -500);

  const liq = (20_000_000_000n * K.Q).toString();
  const baseNow = Date.now();
  let curMkt = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    binStep: 20,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 600,
    receivedAt: baseNow,
    feeParams: {collectFeeMode: 1, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, ...effVol},
    binOverrides: {[-500]: {amountXRaw: '1000000000', amountYRaw: '2000000', liquiditySupplyRaw: liq, feeYPerTokenRaw: '0'}}
  });

  const feed = [makeMeteoraPoolCandidate({pool, mintX, symbolX: 'ONLYY', currentPrice: curMkt.activePrice, holders: 20000, marketCap: 40000000})];
  const hunter = hunterMod.createAutoHunterEngine({
    enableNetworkRpc: true,
    toxicMarkoutMinSamples: 1,
    toxicMarkoutBps: 10,
    fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.0001, 1.0, 1.0001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async () => curMkt
  });

  try {
    await hunter.autonomousTick();
    const mkt600 = curMkt;
    const openedTwoSided = (await hunter.getDashboardPayload()).activeBots.filter(b => b.pool === pool && !b.singleSidedSol && b.currentX > 0);
    assert.ok(openedTwoSided.length >= 1, 'Tick 0 must open at least one two-sided bot with currentX > 0');

    // Next slot: OnlyY same-bin sell (deltaBins=0, dX>0, dY<0, feeY>0) + simultaneous bid vacuum (0.001 SOL dust)
    curMkt = await makeSyntheticMarket({
      pool,
      mintX,
      activeId: -500,
      binStep: 20,
      bidDepthSol: 0.001,
      askDepthSol: 20,
      slot: 601,
      receivedAt: baseNow + 1000,
      feeParams: {collectFeeMode: 1, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, ...effVol},
      binOverrides: {[-500]: {amountXRaw: '1250000000', amountYRaw: '1000000', liquiditySupplyRaw: liq, feeYPerTokenRaw: (1n << 120n).toString()}}
    });
    const inferred = simCore.inferInterSlotActivity(mkt600, curMkt);
    assert.equal(inferred.length, 1, 'OnlyY same-bin sell must infer exactly 1 event');
    assert.equal(inferred[0].side, 'SELL', 'OnlyY same-bin sell must classify as SELL');
    assert.equal(inferred[0].deltaBins, 0, 'OnlyY same-bin sell must have deltaBins === 0');

    await hunter.autonomousTick();

    // Bots survive Tick 1 transient bid-vacuum with infeasibleExitTicks === 1
    const afterT1 = (await hunter.getDashboardPayload()).activeBots.filter(b => b.pool === pool);
    for (const prevBot of openedTwoSided) {
      const survived = afterT1.find(b => b.strategyId === prevBot.strategyId);
      assert.ok(survived, `two-sided bot ${prevBot.strategyId} must survive Tick 1 transient bid-vacuum`);
      assert.equal(survived.infeasibleExitTicks, 1, `two-sided bot ${prevBot.strategyId} must record infeasibleExitTicks === 1 on partial-fill/bid-vacuum`);
    }

    // Tick 2 (>= 35s later, activeId drops to -515): OnlyY SELL markout triggers TOXIC_BID_DEFENSE
    curMkt = await makeSyntheticMarket({
      pool,
      mintX,
      activeId: -515,
      binStep: 20,
      bidDepthSol: 20,
      askDepthSol: 20,
      slot: 602,
      receivedAt: baseNow + 35_000,
      feeParams: {collectFeeMode: 1, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, ...effVol}
    });
    await hunter.autonomousTick();

    const dash2 = await hunter.getDashboardPayload();
    assert.ok(dash2.fidelityMetrics.toxicFlowInterceptions >= 1, `expected toxicFlowInterceptions >= 1 after OnlyY SELL adverse move (got ${dash2.fidelityMetrics.toxicFlowInterceptions})`);
    assert.equal(dash2.radarPools.find(p => p.pool === pool)?.regime, 'TOXIC_BID_DEFENSE');
  } finally {
    await hunter.flushShutdown();
  }
});

test('T3-COMB-3: cockpit-server auth + observeExternalMarket WSOL_MINT guard + forceRescan concurrency + logger secret redaction', async () => {
  const bundle = await loadCockpitBundle();
  const {serverMod, PublicKey} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const poolSol = makeDeterministicPubkey(PublicKey, 171);
  const mintSol = makeDeterministicPubkey(PublicKey, 173);
  const vaultXSol = makeDeterministicPubkey(PublicKey, 174);
  const vaultYSol = makeDeterministicPubkey(PublicKey, 175);

  const poolUsdc = makeDeterministicPubkey(PublicKey, 172);
  const mintUsdc = makeDeterministicPubkey(PublicKey, 176);
  const vaultXUsdc = makeDeterministicPubkey(PublicKey, 177);
  const vaultYUsdc = makeDeterministicPubkey(PublicKey, 178);

  const poolSol2 = makeDeterministicPubkey(PublicKey, 179);
  const mintSol2 = makeDeterministicPubkey(PublicKey, 180);
  const poolErr = makeDeterministicPubkey(PublicKey, 183);
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  const activeId = -500;
  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const db = new Map();
  db.set(poolSol, encoder.encodeLbPair({activeId, binStep: 20, mintX: mintSol, mintY: WSOL_MINT, vaultX: vaultXSol, vaultY: vaultYSol}));
  db.set(mintSol, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  db.set(poolUsdc, encoder.encodeLbPair({activeId, binStep: 20, mintX: mintUsdc, mintY: USDC_MINT, vaultX: vaultXUsdc, vaultY: vaultYUsdc}));
  db.set(mintUsdc, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  for (const p of [poolSol, poolUsdc]) {
    for (let off = -2; off <= 2; off++) {
      const addr = bundle.sdkRuntime.deriveBinArray(new PublicKey(p), new bundle.anchor.BN(cIdx + off), bundle.inspectPool.PROGRAM)[0].toBase58();
      db.set(addr, encoder.encodeBinArray({pool: p, index: cIdx + off}));
    }
  }

  await withTempDir('e2e-t3-c3-', async dir => {
    const extRequests = [];
    const cand1 = makeMeteoraPoolCandidate({pool: poolSol, mintX: mintSol, symbolX: 'SOLA', holders: 20000, marketCap: 20000000});
    const cand2 = makeMeteoraPoolCandidate({pool: poolSol2, mintX: mintSol2, symbolX: 'SOLB', holders: 20000, marketCap: 20000000});
    let scanHttpCalls = 0;
    let signalFirstScanEntered;
    const firstScanEntered = new Promise(r => { signalFirstScanEntered = r; });
    let releaseFirstScan;
    const firstScanBarrier = new Promise(r => { releaseFirstScan = r; });

    const mockFetcher = async (url, init) => {
      const u = String(url);
      if (u.includes('api.dexscreener.com')) {
        extRequests.push(u);
        return new Response(JSON.stringify([]), {status: 200});
      }
      if (u.includes('dlmm.datapi.meteora.ag/pools?')) {
        scanHttpCalls++;
        if (scanHttpCalls === 1) {
          signalFirstScanEntered();
          await firstScanBarrier;
        }
        const feed = scanHttpCalls <= 4 ? [cand1] : [cand1, cand2];
        return new Response(JSON.stringify({data: feed}), {status: 200});
      }
      if (u.includes('dlmm.datapi.meteora.ag/pools/')) {
        return new Response('not found', {status: 404});
      }
      const req = init?.body ? JSON.parse(init.body) : {id: 1, params: [[]]};
      const addrs = req.params?.[0] ?? [];
      if (addrs.includes(poolErr)) {
        throw new Error('GET https://rpc.secret.local/?api-key=TOP_SECRET_KEY_XYZ failed');
      }
      return new Response(
        JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 500}, value: addrs.map(a => db.get(a) ?? null)}}),
        {status: 200}
      );
    };

    const app = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      rpcUrl: 'https://rpc.secret.local/?api-key=TOP_SECRET_KEY_XYZ',
      enableNetworkRpc: true,
      authToken: 'comb-tok-1',
      fetcher: mockFetcher
    });
    try {
      // Unauthenticated request to /api/cockpit/state must fail with 401
      const unauth = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolSol}`);
      assert.equal(unauth.statusCode, 401);

      // Concurrent forceRescan calls must serialize: first scan sees 1 candidate, second serialized scan sees >= 2
      const p1 = invokeAppHandler(app, 'POST', '/api/cockpit/autopilot-config', {
        body: {forceRescan: true},
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      await firstScanEntered;
      const p2 = invokeAppHandler(app, 'POST', '/api/cockpit/autopilot-config', {
        body: {forceRescan: true},
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      await new Promise(r => setTimeout(r, 25));
      releaseFirstScan();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);
      assert.equal(r1.json().radarStats.totalScanned, 1, `1st forceRescan must observe 1-candidate feed (got ${r1.json().radarStats.totalScanned})`);
      assert.ok(r2.json().radarStats.totalScanned >= 2, `serialized 2nd forceRescan must observe updated 2-candidate feed (got ${r2.json().radarStats.totalScanned})`);

      // Live /api/cockpit/state calls DexScreener only for WSOL poolSol (with external.pool === poolSol) and never for USDC poolUsdc
      const resSol = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolSol}`, {
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      assert.equal(resSol.statusCode, 200);
      assert.ok(extRequests.some(u => u.includes(mintSol)), 'WSOL pool state must invoke DexScreener with mintSol');
      assert.equal(resSol.json().external?.pool, poolSol, 'WSOL pool state must return external.pool === poolSol');

      const resUsdc = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolUsdc}`, {
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      assert.equal(resUsdc.statusCode, 200);
      assert.equal(extRequests.some(u => u.includes(mintUsdc)), false, 'USDC pool state must NOT invoke DexScreener');
      assert.equal(resUsdc.json().external, null, 'USDC pool state must return external === null');

      // Trigger RPC error via poolErr and confirm diagnostic dump redacts API key
      await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolErr}`, {
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      const dumpRes = await invokeAppHandler(app, 'GET', '/api/cockpit/dump', {
        headers: {'x-cockpit-token': 'comb-tok-1'}
      });
      assert.equal(dumpRes.statusCode, 200);
      assert.equal(dumpRes.raw.includes('TOP_SECRET_KEY_XYZ'), false, 'diagnostic dump must redact RPC API key');
    } finally {
      await app.shutdown();
    }
  });
});

test('T3-COMB-4: restoreCheckpoint + >80 poolMicroState churn + >=25bps dynamic fee swing preserves aiSession & prevents false VOLUME_DECAY_EXIT', async () => {
  const {hunterMod, loggerMod, PublicKey, IntegerKernel: K} = await loadCockpitBundle();
  const activePool = makeDeterministicPubkey(PublicKey, 181);
  const activeMint = makeDeterministicPubkey(PublicKey, 182);
  const liqStr = (20_000_000_000n * K.Q).toString();

  let activeMkt = await makeSyntheticMarket({
    pool: activePool,
    mintX: activeMint,
    activeId: -500,
    binStep: 20,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 1000,
    feeParams: {baseFeeBps: 20, variableFeeBps: 5, totalFeeBps: 25},
    binOverrides: {[-500]: {amountXRaw: '1000000000', amountYRaw: '20000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: '0'}}
  });

  // Build 100 distinct filler pools in 5 batches of 20 (transferFeeBpsX: 200 blocks opens while populating poolMicroState)
  const batches = [[], [], [], [], []];
  const mktMap = new Map([[activePool, activeMkt]]);
  for (let i = 0; i < 100; i++) {
    const p = makeDeterministicPubkey(PublicKey, 190 + (i % 50), i + 1);
    const mx = makeDeterministicPubkey(PublicKey, 10 + (i % 50), i + 101);
    const m = await makeSyntheticMarket({
      pool: p,
      mintX: mx,
      activeId: -500,
      binStep: 20,
      bidDepthSol: 20,
      askDepthSol: 20,
      slot: 1000,
      transferFeeBpsX: 200
    });
    mktMap.set(p, m);
    batches[Math.floor(i / 20)].push(
      makeMeteoraPoolCandidate({pool: p, mintX: mx, symbolX: `FILL${i}`, currentPrice: m.activePrice, holders: 1000, marketCap: 500000})
    );
  }

  const activeCand = makeMeteoraPoolCandidate({
    pool: activePool,
    mintX: activeMint,
    symbolX: 'ACTIVE80',
    binStep: 20,
    tvl: 250000,
    vol24h: 2000000,
    fees24h: 8000,
    vol30m: 80000,
    fees30m: 320,
    currentPrice: activeMkt.activePrice,
    holders: 1000,
    marketCap: 800000
  });

  await withTempDir('e2e-t3-c4-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldOpenedAt = Date.now() - 10 * 60_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldOpenedAt,
      vaults: {
        aggressive: {
          cashSol: 16.5,
          realizedPnlSol: 0,
          totalFeesEarnedSol: 0,
          totalGasSimulatedSol: 0,
          totalSwapSlippageSol: 0,
          totalRebalances: 0,
          interceptedTxCount: 0,
          peakNavSol: 20,
          maxDrawdownPct: 0,
          cooldownPools: {},
          activeBots: [
            {
              id: 'bot-churn',
              botKey: `aggressive:${activePool}`,
              strategyId: 'aggressive',
              strategyName: '新狗波峰缩量即撤',
              strategyLabel: '新狗波峰',
              strategyAccent: 'gold',
              pool: activePool,
              mintX: activeMint,
              mintY: WSOL_MINT,
              symbolX: 'ACTIVE80',
              symbolY: 'SOL',
              assetTier: 'MEME_FRESH',
              binStep: 20,
              openedAt: oldOpenedAt,
              openedSlot: 990,
              lastSlot: 999,
              lastRebalanceAt: oldOpenedAt,
              outOfRangeSince: null,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -510,
              upperBinId: -501,
              binCount: 10,
              allocatedSol: 3.5,
              costBasisSol: 3.5,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: true,
              volumeDecayExit: true,
              maxTtlMs: 3600000,
              peakFlow30mUsd: 320,
              peakObsFlowSol: 4.0,
              currentX: 0,
              currentY: 3.4,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -505, priceQ64Raw: activeMkt.activePriceQ64Raw, virtualLiquidityQ64: (3_400_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 3.4}]
            }
          ],
          closedBotHistory: [],
          sparkline: []
        }
      }
    });

    let currentFeed = [activeCand, ...batches[0]];
    const probedFillers = new Set();
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: currentFeed}), {status: 200}),
      // Flat candles isolate aiSession history survival as the sole source of SLOW_BLEED_DEFENSE on Tick 36
      fetchCandles: async () => ({candles: [1, 1, 1, 1].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async (p, opts = {}) => {
        if (p !== activePool && opts.allowNetworkFetch === false && !probedFillers.has(p)) {
          return null;
        }
        if (p !== activePool) probedFillers.add(p);
        return mktMap.get(p) ?? null;
      }
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();

      // Ticks 1..35: rotate 5 batches of 20 fillers (100 total > 80 FIFO cap) while oscillating totalFeeBps 60 <-> 25
      const feeHigh = (1n << 122n).toString();
      for (let t = 1; t <= 35; t++) {
        if ((t - 1) % 7 === 0) {
          currentFeed = [activeCand, ...batches[(t - 1) / 7]];
          hunter.configure({forceRescan: true});
        }
        activeMkt = await makeSyntheticMarket({
          pool: activePool,
          mintX: activeMint,
          activeId: -500,
          binStep: 20,
          bidDepthSol: 20,
          askDepthSol: 20,
          slot: 1000 + t,
          feeParams: {baseFeeBps: 20, variableFeeBps: t % 2 === 1 ? 40 : 5, totalFeeBps: t % 2 === 1 ? 60 : 25},
          binOverrides: {[-500]: {amountXRaw: '1000000000', amountYRaw: '20000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: t >= 2 ? feeHigh : '0'}}
        });
        mktMap.set(activePool, activeMkt);
        await hunter.autonomousTick();
      }

      assert.ok(probedFillers.size >= 85, `expected >= 85 distinct filler pools probed into poolMicroState (got ${probedFillers.size})`);
      const dash35 = await hunter.getDashboardPayload();
      const stillActive = dash35.activeBots.find(b => b.strategyId === 'aggressive' && b.pool === activePool);
      assert.ok(stillActive, 'active bot must survive restoreCheckpoint + >80 pool churn + >=25bps fee swing without false VOLUME_DECAY_EXIT');

      // Tick 36: verify aiSession history survived across >=25bps fee swings & pool churn by dropping activeId to -545 in 1 step + 40bps jump
      activeMkt = await makeSyntheticMarket({
        pool: activePool,
        mintX: activeMint,
        activeId: -545,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 1036,
        feeParams: {baseFeeBps: 20, variableFeeBps: 40, totalFeeBps: 60}
      });
      mktMap.set(activePool, activeMkt);
      await hunter.autonomousTick();

      const dash36 = await hunter.getDashboardPayload();
      const candAfter = dash36.radarPools.find(p => p.pool === activePool);
      assert.equal(
        candAfter?.regime,
        'SLOW_BLEED_DEFENSE',
        `aiSession must retain pre-Tick-36 history across >80 churn and >=25bps swings to classify SLOW_BLEED_DEFENSE (got ${candAfter?.regime})`
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});
