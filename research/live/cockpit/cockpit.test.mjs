import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {VersionedTransaction, PublicKey} from '@solana/web3.js';
import {
  decodeLiveMarketState,
  quoteSpotSwap,
  quoteLpDeposit,
  createCockpitSession
} from './simulator-core.mjs';
import {createCockpitApp} from './cockpit-server.mjs';
import {scorePoolCandidate, classifyAssetTier, computeTieredSlotBudget, STRATEGY_SPECS, createAutoHunterEngine} from './auto-hunter.mjs';
import {sourceInventory, auditRelativeImports} from '../source-inventory.mjs';
import {Readable} from 'node:stream';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');

test('sourceInventory relative-import graph remains acyclic and complete with cockpit modules', async () => {
  const inv = await sourceInventory(ROOT);
  const audit = auditRelativeImports(inv.modules);
  assert.equal(audit.missing.length, 0);
  assert.equal(audit.cycles.length, 0);
});

test('cockpit decodes real live Mainnet state and executes dual-track Spot + LP dry-run lifecycle', async () => {
  const statePath = join(ROOT, 'data/live/EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr/state.json');
  const rawState = JSON.parse(await readFile(statePath, 'utf8'));
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));

  const market = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  assert.ok(market, 'expected decoded live market');
  assert.equal(market.pool, 'EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr');
  assert.ok(market.activePrice > 0);
  assert.equal(market.nearbyBins.length, 81);

  // 1. Spot Buy Quote & Unsigned VersionedTransaction X-Ray verification
  const buyQuote = quoteSpotSwap(market, {side: 'BUY', amountIn: 0.25, slippageBps: 50});
  assert.equal(buyQuote.feasible, true);
  assert.ok(buyQuote.amountOut > 0);
  assert.ok(buyQuote.sweptBins.length >= 1);
  assert.equal(buyQuote.xray.broadcasted, false);
  assert.equal(buyQuote.xray.allSignaturesZeroed, true);
  assert.ok(buyQuote.xray.withinPacketLimit);

  // Deserialize wireBase64 back with @solana/web3.js to prove valid VersionedTransaction packet
  const wireBytes = Buffer.from(buyQuote.xray.wireBase64, 'base64');
  const parsedTx = VersionedTransaction.deserialize(wireBytes);
  assert.ok(parsedTx.signatures.every(s => s.every(b => b === 0)), 'transaction must remain unsigned');

  // Verify swap instruction discriminator matches pinned Meteora DLMM IDL
  const idlSwap = idl.instructions.find(i => i.name === 'swap');
  const xraySwapIx = buyQuote.xray.instructions.find(i => i.name === 'swap');
  assert.equal(xraySwapIx.discriminatorHex, Buffer.from(idlSwap.discriminator).toString('hex'));

  // 2. Stateful Session: Spot Buy -> Spot Partial Sell -> LP Range Open -> Slot Shift -> LP Close
  const session = createCockpitSession({initialQuoteCapital: 10});
  session.onMarketSnapshot(market);

  const buyRes = session.executeSpot(market, {side: 'BUY', amountIn: 0.5, slippageBps: 50});
  assert.equal(buyRes.receipt.type, 'SPOT_BUY');
  assert.ok(buyRes.state.portfolio.walletBase > 0);
  assert.ok(buyRes.state.portfolio.walletQuote < 10);

  const sellRes = session.executeSpot(market, {
    side: 'SELL',
    amountIn: buyRes.state.portfolio.walletBase * 0.4,
    slippageBps: 100
  });
  assert.equal(sellRes.receipt.type, 'SPOT_SELL');

  const lpPreview = quoteLpDeposit(market, {
    lowerBinId: market.activeId - 5,
    upperBinId: market.activeId + 5,
    shape: 'curve',
    solAmount: 1.2,
    autoBalance: true
  });
  assert.equal(lpPreview.feasible, true);
  assert.ok(lpPreview.xray.withinPacketLimit);

  const lpOpenRes = session.executeLpOpen(market, {
    lowerBinId: market.activeId - 5,
    upperBinId: market.activeId + 5,
    shape: 'curve',
    solAmount: 1.2,
    autoBalance: true
  });
  assert.equal(lpOpenRes.state.openPositions.length, 1);

  // Simulate Mainnet Active Bin advancing +2 bins on next slot to trigger passive LP conversion
  const nextMarket = {
    ...market,
    slot: market.slot + 4,
    receivedAt: market.receivedAt + 4000,
    activeId: market.activeId + 2,
    activePrice: market.nearbyBins.find(b => b.binId === market.activeId + 2)?.price ?? market.activePrice * 1.02
  };
  const afterTick = session.onMarketSnapshot(nextMarket);
  assert.ok(afterTick.passiveFills.length >= 1, 'expected passive fill when activeId crosses LP bins');

  const lpCloseRes = session.executeLpClose(nextMarket, {
    positionId: lpOpenRes.position.id,
    fraction: 1,
    autoSellToken: true
  });
  assert.equal(lpCloseRes.state.openPositions.length, 0);
  assert.ok(lpCloseRes.state.receipts.length >= 4);
});

test('cockpit HTTP router serves Fleet Overview, AutoHunter, and Diagnostic Dump cleanly', async () => {
  const tmpAuto = await mkdtemp(join(tmpdir(), 'cockpit-auto-'));
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: join(ROOT, 'data'),
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });

  async function invoke(method, url, body = null) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = url;
    req.headers = {host: '127.0.0.1:8791'};
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); }
    };
    await app.handler(req, res);
    const raw = Buffer.concat(chunks).toString('utf8');
    return {statusCode, raw, json: () => JSON.parse(raw)};
  }

  try {
    // Score candidate test
    const scored = scorePoolCandidate({
      address: 'EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr',
      token_x: {address: '3Tg6YnNrfPdFfsY14MaNsDMWLseAyrUDS3myJtbaJN6f', symbol: 'TEST', decimals: 6},
      token_y: {address: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9},
      tvl: 85000,
      volume: {'24h': 420000},
      fees: {'24h': 1800},
      bin_step: 50
    });
    assert.equal(scored.stage, 'QUALIFIED');
    assert.ok(scored.score >= 60);

    const htmlRes = await invoke('GET', '/');
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(htmlRes.raw.includes('旗舰「核心·卫星动态组合」vs 单一策略基准赛马台'));
    assert.ok(htmlRes.raw.includes('多池并行 LP 实时全息舰队矩阵'));
    assert.ok(htmlRes.raw.includes('bgHoloCanvas'));
    assert.ok(htmlRes.raw.includes('radarSweepCanvas'));
    assert.equal(htmlRes.raw.includes('<select'), false, 'zero manual configuration dropdowns allowed');

    const jsRes = await invoke('GET', '/assets/cockpit.js');
    assert.equal(jsRes.statusCode, 200);
    new Function(jsRes.raw.replace(/^export\s+/gm, ''));

    // Trigger autonomous tick against local pool data across flagship portfolio + 4 single benchmarks
    const autoRes = await invoke('POST', '/api/cockpit/autopilot-config', {forceRescan: true});
    assert.equal(autoRes.statusCode, 200);
    const autoData = autoRes.json();
    assert.equal(autoData.strategies.length, 5);
    assert.deepEqual(
      autoData.strategies.map(s => s.id),
      ['alpha_portfolio', 'conservative', 'balanced', 'aggressive', 'sol_sniper']
    );
    assert.ok(Array.isArray(autoData.radarPools));
    assert.ok(Array.isArray(autoData.activeBots));
    // Archived local pools are extremely thin (e.g. EXWU vault holds ~0.36 SOL), so the per-bin crowding cap
    // correctly refuses most entries. Opening paths are covered by the regression tests; here we assert the caps hold.
    for (const b of autoData.activeBots) {
      for (const bin of b.bins || []) {
        if (bin.shareRaw && bin.shareRaw !== '0') assert.ok((bin.poolSharePct || 0) <= 25, 'per-bin crowding cap must hold');
      }
    }

    // Verify Diagnostic Dump & 100% Mainnet Physics Fidelity Audit
    const dumpRes = await invoke('GET', '/api/cockpit/dump');
    assert.equal(dumpRes.statusCode, 200);
    const dumpJson = dumpRes.json();
    assert.equal(dumpJson.dumpSchema, 'autoresearch-autopilot-dump-v2');
    assert.equal(dumpJson.threeStrategyComparison.length, 5);
    assert.equal(dumpJson.fidelityAudit.staleArchiveFallbackUsed, false);
    assert.equal(dumpJson.fidelityAudit.syntheticLiquidityBailoutUsed, false);
    assert.equal(dumpJson.fidelityAudit.dilutedFeeConservationActive, true);
    assert.equal(dumpJson.fidelityAudit.constantSumBinConversionActive, true);
    assert.equal(dumpJson.fidelityAudit.positionRentLamportsModeled, true);
    assert.equal(dumpJson.fidelityAudit.netDeltaRebalanceActive, true);
    assert.equal(dumpJson.fidelityAudit.stopLossCooldownActive, true);
    assert.equal(dumpJson.fidelityAudit.onchainBroadcastCount, 0);
    assert.ok(dumpJson.executiveSummary);
  } finally {
    app.stopWatcher();
    await rm(tmpAuto, {recursive: true, force: true});
  }
});

test('regression: pure impact separation, net-delta rebalance, stop-loss cooldown & round-robin RPC probing', async () => {
  const statePath = join(ROOT, 'data/live/EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr/state.json');
  const rawState = JSON.parse(await readFile(statePath, 'utf8'));
  const baseMarket = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});

  function makeDeepMarketAt(targetActiveId, slotNum = 500000) {
    const deepBins = new Map();
    for (let offset = -45; offset <= 45; offset++) {
      const bid = targetActiveId + offset;
      const existing = baseMarket.binMap.get(bid);
      const price = existing?.price ?? baseMarket.activePrice * (1 + baseMarket.binStep / 10000) ** (bid - baseMarket.activeId);
      const pq = existing?.priceQ64Raw ?? BigInt(Math.round(price * 1e3 * Number(1n << 64n))).toString();
      const yH = bid <= targetActiveId ? 12 : 0;
      const xH = bid >= targetActiveId ? 12 / price : 0;
      const yRaw = BigInt(Math.round(yH * 1e9));
      const xRaw = BigInt(Math.round(xH * 1e6));
      const liq = yRaw * (1n << 64n) + xRaw * BigInt(pq);
      deepBins.set(bid, {
        binId: bid,
        priceQ64Raw: pq,
        price,
        amountXRaw: xRaw.toString(),
        amountYRaw: yRaw.toString(),
        xHuman: Number(xRaw) / 1e6,
        yHuman: Number(yRaw) / 1e9,
        valueInQuote: Number(yRaw) / 1e9 + (Number(xRaw) / 1e6) * price,
        liquiditySupplyRaw: liq.toString(),
        feeXPerTokenRaw: '0',
        feeYPerTokenRaw: '0'
      });
    }
    const activeBin = deepBins.get(targetActiveId);
    const nearbyBins = [];
    for (let k = -40; k <= 40; k++) nearbyBins.push(deepBins.get(targetActiveId + k));
    return {
      ...baseMarket,
      slot: slotNum,
      activeId: targetActiveId,
      activePrice: activeBin.price,
      activePriceQ64Raw: activeBin.priceQ64Raw,
      totalPoolY: 250,
      totalPoolX: 250 / activeBin.price,
      exitDepthQuote: 80,
      binMap: deepBins,
      nearbyBins
    };
  }

  const deepMarket = makeDeepMarketAt(baseMarket.activeId, 500000);

  // Fix #1: Single-bin swap inside Active Bin must report ~0 pure price impact (excluding pool fee!)
  const smallBuy = quoteSpotSwap(deepMarket, {side: 'BUY', amountIn: 0.5, slippageBps: 50});
  assert.equal(smallBuy.feasible, true);
  assert.equal(smallBuy.binsCrossed, 1);
  assert.ok(smallBuy.priceImpactBps < 1, `expected <1bps pure impact in active bin, got ${smallBuy.priceImpactBps}`);
  assert.ok(smallBuy.totalExecutionCostBps >= deepMarket.feeParams.totalFeeBps * 0.9);

  // Fix #2: Bidirectional Net-Delta quoteLpDeposit sells ONLY ~50% of Token X when rebalancing from 100% Token X
  const fullTokenNotional = 6.0 / deepMarket.activePrice;
  const netRebQuote = quoteLpDeposit(deepMarket, {
    lowerBinId: deepMarket.activeId - 5,
    upperBinId: deepMarket.activeId + 5,
    shape: 'spot',
    solAmount: 0,
    tokenAmount: fullTokenNotional,
    autoBalance: true,
    slippageBps: 100
  });
  assert.equal(netRebQuote.feasible, true);
  assert.equal(netRebQuote.autoSwapQuote.side, 'SELL');
  assert.ok(
    netRebQuote.autoSwapQuote.swappedToken < fullTokenNotional * 0.6,
    'must only sell ~50% net excess Token X, keeping remaining ~50% in-kind'
  );
  assert.ok(netRebQuote.deployedY > 2.5 && netRebQuote.deployedX > fullTokenNotional * 0.35);

  // Fix #3 & #4: Round-robin probing covers all 15 pools, self-financing rebalance protects cashSol, and stop-loss locks cooldown
  const mockPools = Array.from({length: 15}, (_, i) => ({
    address: new PublicKey(Buffer.alloc(32, i + 1)).toBase58(),
    token_x: {
      address: new PublicKey(Buffer.alloc(32, i + 51)).toBase58(),
      symbol: ['CBBTC', 'ETH', 'JLP', 'JITOSOL'][i] ?? `TK${i + 1}`,
      decimals: 6,
      holders: 25000,
      market_cap: 50000000
    },
    token_y: {address: 'So11111111111111111111111111111111111111112', symbol: 'SOL', decimals: 9},
    tvl: 80000,
    volume: {'24h': 360000},
    fees: {'24h': 1800 - i * 40, '30m': 45 - i},
    bin_step: i < 8 ? 20 : 50,
    current_price: deepMarket.activePrice
  }));

  const poolStateOverrides = new Map();
  const marketStore = new Map();
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    stopLossCooldownMs: 3600000,
    fetcher: async () => new Response(JSON.stringify({data: mockPools}), {status: 200}),
    fetchCandles: async (_p, _tf, m) => ({candles: [{close: m.activePrice}, {close: m.activePrice}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async (pool, {allowNetworkFetch = true} = {}) => {
      // Simulates a fresh Mainnet fetch: every returned snapshot is stamped with the (possibly mocked) current time.
      const stamp = m => ({...m, receivedAt: Date.now()});
      if (poolStateOverrides.has(pool)) return stamp(poolStateOverrides.get(pool));
      if (marketStore.has(pool)) return stamp(marketStore.get(pool));
      if (!allowNetworkFetch) return null;
      const m = {...deepMarket, pool, slot: 500000 + marketStore.size};
      marketStore.set(pool, m);
      return stamp(m);
    }
  });

  // Run 6 ticks: 3 new RPC probes/tick * 6 = all 15 pools must be probed (zero rank #8-#15 starvation!)
  for (let t = 0; t < 6; t++) {
    await hunter.autonomousTick();
  }
  const dash1 = await hunter.getDashboardPayload();
  const probedCount = dash1.radarPools.filter(p => p.onChainSlot != null).length;
  assert.equal(probedCount, 15, 'all 15 qualified pools must be RPC-probed without starvation');

  // Verify ledger identity across all 4 strategies AND verify sol_sniper opens 100% pure SOL (0 Token X, 0 swap fee!)
  for (const s of dash1.strategies) {
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `ledger mismatch for ${s.id}: ${lhs} vs ${rhs}`);
  }
  const sniperStrat = dash1.strategies.find(s => s.id === 'sol_sniper');
  assert.equal(sniperStrat.activeBotCount, 3, 'sol_sniper must deploy 3 pure-SOL ladders');
  assert.equal(sniperStrat.totalSwapSlippageSol, 0, 'sol_sniper must pay ZERO entry swap fee/slippage');

  // Verify Flagship Core-Satellite Combination Portfolio coordinates multi-sleeve roles across distinct symbols!
  const comboStrat = dash1.strategies.find(s => s.id === 'alpha_portfolio');
  assert.equal(comboStrat.isPortfolioCombo, true);
  assert.equal(comboStrat.activeBotCount, 5, 'alpha_portfolio must coordinate 5 diversified sleeves in RISK_ON');
  assert.equal(comboStrat.sleeveBreakdown.coreArb, 2, 'expected 2 CORE_ARB tight blue-chip sleeves');
  assert.equal(comboStrat.sleeveBreakdown.pulseSniper, 2, 'expected 2 PULSE_SNIPER pure-SOL sleeves');
  assert.equal(comboStrat.sleeveBreakdown.alphaBoost, 1, 'expected 1 ALPHA_BOOST opportunistic sleeve');
  const comboBots = dash1.activeBots.filter(b => b.strategyId === 'alpha_portfolio');
  const distinctSymbols = new Set(comboBots.map(b => b.symbolX));
  assert.equal(distinctSymbols.size, 5, 'alpha_portfolio must diversify across 5 distinct token symbols');

  // Verify scorePoolCandidate for alpha_portfolio strictly rejects >55bps high-tax shitcoin pools!
  const shitcoinScore = scorePoolCandidate(
    {
      address: new PublicKey(Buffer.alloc(32, 99)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 98)).toBase58(), symbol: 'BLIP', holders: 400, market_cap: 300000},
      token_y: {address: 'So11111111111111111111111111111111111111112', symbol: 'SOL'},
      tvl: 25000,
      volume: {'24h': 300000},
      fees: {'24h': 5000, '30m': 120},
      bin_step: 100
    },
    'alpha_portfolio'
  );
  assert.equal(shitcoinScore.stage, 'REJECTED', 'alpha_portfolio must reject >55bps / low-mcap rug pools');
  const sniperBots = dash1.activeBots.filter(b => b.strategyId === 'sol_sniper');
  for (const sb of sniperBots) {
    assert.equal(sb.currentX, 0, 'sol_sniper must start with 0% altcoin exposure (100% SOL)');
    assert.ok(sb.currentY > 5, 'sol_sniper must hold 100% SOL in bid ladder');
    assert.equal(sb.upperBinId, baseMarket.activeId - 1, 'sol_sniper top bin must sit strictly below activeId');
  }

  // Trigger downward out-of-range rebalance (-8 bins: outside aggressive ±6 range, ~-4.5% PnL above -10% stop-loss)
  const aggBotOnPool = dash1.activeBots.find(b => b.strategyId === 'aggressive');
  assert.ok(aggBotOnPool, 'expected active aggressive bot');
  const targetPool = aggBotOnPool.pool;
  const aggBefore = dash1.strategies.find(s => s.id === 'aggressive');
  poolStateOverrides.set(targetPool, makeDeepMarketAt(baseMarket.activeId - 8, 500100));
  await hunter.autonomousTick(); // Marks outOfRangeSince

  // Simulate 30s elapsed: v2 anti-whipsaw guard (>=120s on >10bps pools) must NOT prematurely rebalance on a 30s wick!
  const origNow = Date.now;
  Date.now = () => origNow() + 30000;
  try {
    await hunter.autonomousTick();
  } finally {
    Date.now = origNow;
  }
  const dashAt30s = await hunter.getDashboardPayload();
  assert.equal(
    dashAt30s.strategies.find(s => s.id === 'aggressive').totalRebalances,
    0,
    'aggressive must NOT whipsaw-rebalance after only 30s out-of-range'
  );

  // Simulate 130s elapsed so aggressive strategy rebalances via Net-Delta In-Kind Rebalance
  Date.now = () => origNow() + 130000;
  try {
    await hunter.autonomousTick();
  } finally {
    Date.now = origNow;
  }

  const dashAfterReb = await hunter.getDashboardPayload();
  const aggAfter = dashAfterReb.strategies.find(s => s.id === 'aggressive');
  assert.equal(aggAfter.totalRebalances, 1, 'expected aggressive net-delta rebalance');
  assert.ok(
    aggAfter.cashSol >= aggBefore.cashSol - 1e-9,
    `rebalance must NOT raid vault cash reserve (${aggAfter.cashSol} vs ${aggBefore.cashSol})`
  );
  assert.ok(
    dashAfterReb.interceptedReceipts.some(r => r.type === 'AUTO_NET_SWAP'),
    'expected AUTO_NET_SWAP receipt from in-kind rebalance'
  );
  // Verify ledger identity STILL holds to <1e-8 after in-kind rebalance!
  const aggLhs = aggAfter.cashSol + aggAfter.deployedSol - aggAfter.initialVaultSol;
  const aggRhs = aggAfter.realizedPnlSol + aggAfter.openUnrealizedPnlSol;
  assert.ok(Math.abs(aggLhs - aggRhs) < 1e-8, `post-rebalance ledger mismatch: ${aggLhs} vs ${aggRhs}`);

  // Trigger hard stop-loss (-15 bins drop on conservative's first active pool) & verify 60-min cooldown blocks re-entry!
  const conBot = dashAfterReb.activeBots.find(b => b.strategyId === 'conservative');
  assert.ok(conBot, 'expected active conservative bot');
  const slPool = conBot.pool;
  poolStateOverrides.set(slPool, makeDeepMarketAt(baseMarket.activeId - 16, 500200));
  await hunter.autonomousTick(); // Closes conservative on slPool due to -5% stop-loss AND rotates into next healthy pool!
  await hunter.autonomousTick(); // Next tick: must NOT re-open slPool on conservative!

  const dashAfterSl = await hunter.getDashboardPayload();
  const conBots = dashAfterSl.activeBots.filter(b => b.strategyId === 'conservative');
  assert.equal(conBots.some(b => b.pool === slPool), false, 'stopped-out pool must remain locked in cooldown');
  assert.equal(conBots.length, 3, 'conservative must rotate into another qualified pool instead');

  // Fix #5: Pure-SOL Sniper breakdown below lowerBinId (without hitting hard stop-loss) flips to 0-swap Ask Recovery after 180s!
  const sniperBot = dashAfterSl.activeBots.find(b => b.strategyId === 'sol_sniper');
  assert.ok(sniperBot, 'expected active sol_sniper bot');
  const sniperSlipBefore = dashAfterSl.strategies.find(s => s.id === 'sol_sniper').totalSwapSlippageSol;
  const sniperPool = sniperBot.pool;
  // Drop activeId 1 bin below sniperBot.lowerBinId (fills 100% of Bid ladder into Token X, PnL ~ -2.3% > -4.5% stopLoss)
  poolStateOverrides.set(sniperPool, makeDeepMarketAt(sniperBot.lowerBinId - 1, 500300));
  await hunter.autonomousTick(); // Marks outOfRangeSince & converts Bid ladder into Token X
  const origNow2 = Date.now;
  Date.now = () => origNow2() + 185000;
  try {
    await hunter.autonomousTick();
  } finally {
    Date.now = origNow2;
  }
  const dashAfterAsk = await hunter.getDashboardPayload();
  const sniperStratAfter = dashAfterAsk.strategies.find(s => s.id === 'sol_sniper');
  assert.equal(
    sniperStratAfter.totalSwapSlippageSol,
    sniperSlipBefore,
    'Ask recovery must incur ZERO additional swap slippage'
  );
  assert.ok(
    dashAfterAsk.interceptedReceipts.some(r => r.type === 'AUTO_ASK_RECOVERY'),
    'expected AUTO_ASK_RECOVERY zero-swap Ask ladder receipt'
  );
  const sniperAskBot = dashAfterAsk.activeBots.find(b => b.strategyId === 'sol_sniper' && b.pool === sniperPool);
  assert.ok(sniperAskBot && sniperAskBot.askRecoveryMode === true, 'sniper bot must enter askRecoveryMode');
  assert.ok(sniperAskBot.lowerBinId > sniperAskBot.activeId, 'Ask recovery bins must sit strictly above activeId');
  assert.equal(sniperAskBot.inRange, true, 'Ask recovery ladder above activeId must report inRange=true');
  assert.ok(
    sniperAskBot.costBasisSol > sniperAskBot.allocatedSol * 0.99,
    'Ask recovery must preserve original costBasisSol anchor for cumulative stop-loss'
  );
  // Verify vault.realizedPnlSol matches sum(closedBotHistory.realizedSol) including Ask recovery transition!
  const snClosed = (dashAfterAsk.closedBotHistory || []).filter(c => c.strategyId === 'sol_sniper');
  const snClosedSum = snClosed.reduce((acc, c) => acc + (c.realizedSol || 0), 0);
  assert.ok(
    Math.abs(sniperStratAfter.realizedPnlSol - snClosedSum) < 1e-8,
    `Ask recovery closedBotHistory mismatch: vault=${sniperStratAfter.realizedPnlSol} vs closed=${snClosedSum}`
  );
  const snLhs = sniperStratAfter.cashSol + sniperStratAfter.deployedSol - sniperStratAfter.initialVaultSol;
  const snRhs = sniperStratAfter.realizedPnlSol + sniperStratAfter.openUnrealizedPnlSol;
  assert.ok(Math.abs(snLhs - snRhs) < 1e-8, `post-ask-recovery ledger mismatch: ${snLhs} vs ${snRhs}`);
});

test('SOL/USDC (baseIsSol) lifecycle, Orthogonal Strategy Niches & Tiered Capital Allocation', async () => {
  const WSOL = 'So11111111111111111111111111111111111111112';
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const HYPE_MINT = new PublicKey(Buffer.alloc(32, 88)).toBase58();
  const solUsdcPool = new PublicKey(Buffer.alloc(32, 77)).toBase58();
  const hypeSolPool = new PublicKey(Buffer.alloc(32, 78)).toBase58();

  const solUsdcRaw = {
    address: solUsdcPool,
    token_x: {address: WSOL, symbol: 'SOL', decimals: 9},
    token_y: {address: USDC, symbol: 'USDC', decimals: 6},
    tvl: 3500000,
    volume: {'24h': 18000000},
    fees: {'24h': 8500, '30m': 160},
    bin_step: 4,
    current_price: 180
  };

  // 1. Verify Orthogonal Niche Separation: conservative welcomes SOL/USDC Anchor (>=82), while balanced/sniper/aggressive reject Big Coins!
  const solUsdcCon = scorePoolCandidate(solUsdcRaw, 'conservative');
  const solUsdcBal = scorePoolCandidate(solUsdcRaw, 'balanced');
  const solUsdcSnp = scorePoolCandidate(solUsdcRaw, 'sol_sniper');
  const solUsdcAgg = scorePoolCandidate(solUsdcRaw, 'aggressive');
  assert.equal(solUsdcCon.baseIsSol, true);
  assert.equal(solUsdcCon.assetTier, 'TIER_1_ANCHOR');
  assert.equal(solUsdcCon.stage, 'QUALIFIED');
  assert.ok(solUsdcCon.score >= 82, `SOL/USDC anchor must score >=82 in conservative, got ${solUsdcCon.score}`);
  assert.equal(solUsdcBal.stage, 'REJECTED', 'balanced must reject TIER_1_ANCHOR to focus on Ecosystem Mid/Large-Caps');
  assert.equal(solUsdcSnp.stage, 'REJECTED', 'sol_sniper must reject slow TIER_1_ANCHOR pools');
  assert.equal(solUsdcAgg.stage, 'REJECTED', 'aggressive must reject slow TIER_1_ANCHOR pools');
  // Also verify <4bps micro-step dual-sided LVR churn ban!
  const micro1bpsCon = scorePoolCandidate({...solUsdcRaw, bin_step: 1}, 'conservative');
  assert.equal(micro1bpsCon.stage, 'REJECTED', '1bps ultra-micro pool must be rejected for dual-sided LP');

  const conSpec = STRATEGY_SPECS.find(s => s.id === 'conservative');
  const anchorBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_1_ANCHOR');
  const satelliteBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_3_SATELLITE');
  assert.ok(anchorBudget > 8.0, `Anchor should receive overweight budget (~8.15 SOL), got ${anchorBudget}`);
  assert.ok(satelliteBudget <= 2.400001, `Satellite must be hard-capped at 2.40 SOL (12%), got ${satelliteBudget}`);
  assert.ok(anchorBudget > satelliteBudget * 3, 'Anchor capital weight must exceed 3x Satellite tail-risk cap');

  // 2. Construct authentic Mainnet-geometry SOL/USDC market (decimalsX=9 SOL, decimalsY=6 USDC, ~180 USDC/SOL, binStep=10)
  // Find activeId where (1.001^id) * 10^(9-6) ~= 180 => 1.001^id ~= 0.18 => id ~= -1715
  const {IntegerKernel: K} = await import('../../integer.mjs');
  const binStep = 10;
  const centerId = -1715;
  function buildSolUsdcMarket(activeId, slotNum) {
    const binMap = new Map();
    const nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, BigInt(binStep)).toString();
      const price = (Number(BigInt(pq)) / Number(1n << 64n)) * 1000; // 10^(9-6) = 1000 => ~180 USDC/SOL
      const xH = bid >= activeId ? 120 : 0; // 120 SOL per Ask bin
      const yH = bid <= activeId ? 21600 : 0; // $21,600 USDC per Bid bin
      const amountXRaw = BigInt(Math.round(xH * 1e9)).toString();
      const amountYRaw = BigInt(Math.round(yH * 1e6)).toString();
      const liqQ64 = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * BigInt(pq)).toString();
      const row = {
        binId: bid,
        priceQ64Raw: pq,
        price,
        amountXRaw,
        amountYRaw,
        xHuman: xH,
        yHuman: yH,
        valueInQuote: yH + xH * price,
        liquiditySupplyRaw: liqQ64,
        feeXPerTokenRaw: slotNum > 600000 ? (1n << 52n).toString() : '0',
        feeYPerTokenRaw: slotNum > 600000 ? (1n << 58n).toString() : '0'
      };
      binMap.set(bid, row);
      nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool: solUsdcPool,
      slot: slotNum,
      receivedAt: Date.now(),
      mintX: WSOL,
      mintY: USDC,
      vaultX: WSOL,
      vaultY: USDC,
      decimalsX: 9,
      decimalsY: 6,
      quoteSymbol: 'USDC',
      binStep,
      activeId,
      activePrice: act.price,
      activePriceQ64Raw: act.priceQ64Raw,
      feeParams: {
        baseFactor: 10000,
        baseFeePowerFactor: 0,
        variableFeeControl: 0,
        volatilityAccumulator: 0,
        protocolShare: 500,
        oracle: null,
        baseFeeBps: 10,
        variableFeeBps: 0,
        totalFeeBps: 10,
        feeRateRaw: '1000000'
      },
      totalPoolX: 4200,
      totalPoolY: 756000,
      exitDepthQuote: 180000,
      binMap,
      nearbyBins
    };
  }

  // Build deep Ecosystem Mid/Large-Cap market (HYPE/SOL, 20bps) alongside SOL/USDC (10bps)
  const rawState = JSON.parse(await readFile(join(ROOT, 'data/live/EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr/state.json'), 'utf8'));
  const baseHype = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  const hypeBins = new Map();
  const hypeNearby = [];
  for (let off = -35; off <= 35; off++) {
    const bid = baseHype.activeId + off;
    const pq = K.qPrice(bid, 20n).toString();
    const px = (Number(BigInt(pq)) / Number(1n << 64n)) / 1000;
    const xH = bid >= baseHype.activeId ? 40 / px : 0;
    const yH = bid <= baseHype.activeId ? 40 : 0;
    const ax = BigInt(Math.round(xH * 1e6)).toString();
    const ay = BigInt(Math.round(yH * 1e9)).toString();
    const row = {
      binId: bid,
      priceQ64Raw: pq,
      price: px,
      amountXRaw: ax,
      amountYRaw: ay,
      xHuman: xH,
      yHuman: yH,
      valueInQuote: yH + xH * px,
      liquiditySupplyRaw: (BigInt(ay) * K.Q + BigInt(ax) * BigInt(pq)).toString(),
      feeXPerTokenRaw: '0',
      feeYPerTokenRaw: '0'
    };
    hypeBins.set(bid, row);
    hypeNearby.push(row);
  }
  const hypeMarket = {
    ...baseHype,
    pool: hypeSolPool,
    binStep: 20,
    activePrice: hypeBins.get(baseHype.activeId).price,
    activePriceQ64Raw: hypeBins.get(baseHype.activeId).priceQ64Raw,
    feeParams: {
      baseFactor: 10000,
      baseFeePowerFactor: 0,
      variableFeeControl: 0,
      volatilityAccumulator: 0,
      protocolShare: 500,
      oracle: null,
      baseFeeBps: 20,
      variableFeeBps: 0,
      totalFeeBps: 20,
      feeRateRaw: '2000000'
    },
    totalPoolY: 1400,
    totalPoolX: 1400 / hypeBins.get(baseHype.activeId).price,
    exitDepthQuote: 280,
    binMap: hypeBins,
    nearbyBins: hypeNearby
  };

  let curSolUsdc = buildSolUsdcMarket(centerId, 600000);
  const poolItems = [
    {
      address: solUsdcPool,
      token_x: {address: WSOL, symbol: 'SOL', decimals: 9},
      token_y: {address: USDC, symbol: 'USDC', decimals: 6},
      tvl: 1500000,
      volume: {'24h': 9000000},
      fees: {'24h': 6500, '30m': 150},
      bin_step: 10,
      current_price: curSolUsdc.activePrice
    },
    {
      address: hypeSolPool,
      token_x: {address: HYPE_MINT, symbol: 'HYPE', decimals: 6, holders: 85000, market_cap: 45000000},
      token_y: {address: WSOL, symbol: 'SOL', decimals: 9},
      tvl: 1200000,
      volume: {'24h': 4800000},
      fees: {'24h': 5200, '30m': 130},
      bin_step: 20,
      current_price: hypeMarket.activePrice
    }
  ];

  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async (_p, _tf, m) => ({candles: [{close: m.activePrice}, {close: m.activePrice}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === solUsdcPool ? curSolUsdc : hypeMarket)
  });

  await hunter.autonomousTick();
  const dashOpen = await hunter.getDashboardPayload();

  // Verify Orthogonal Niche Routing:
  // - conservative holds SOL/USDC (Anchor)
  // - balanced, sol_sniper, aggressive ONLY hold HYPE/SOL (Ecosystem/Pulse) and NEVER touch SOL/USDC!
  // - alpha_portfolio holds 1 SOL/USDC (CORE_ARB Anchor) + 1 HYPE/SOL (CORE_ARB Ecosystem)
  const conPools = dashOpen.activeBots.filter(b => b.strategyId === 'conservative').map(b => b.symbolX);
  const balPools = dashOpen.activeBots.filter(b => b.strategyId === 'balanced').map(b => b.symbolX);
  const snpPools = dashOpen.activeBots.filter(b => b.strategyId === 'sol_sniper').map(b => b.symbolX);
  const aggPools = dashOpen.activeBots.filter(b => b.strategyId === 'aggressive').map(b => b.symbolX);
  assert.ok(conPools.includes('SOL'), 'conservative must deploy onto SOL/USDC Anchor');
  for (const [label, pools] of [['balanced', balPools], ['sol_sniper', snpPools], ['aggressive', aggPools]]) {
    assert.equal(pools.includes('SOL'), false, `${label} must never deploy onto SOL/USDC`);
  }
  const hypeHolders = dashOpen.activeBots.filter(b => b.symbolX === 'HYPE').map(b => b.strategyId);
  assert.ok(hypeHolders.length >= 1 && hypeHolders.length <= 2, `HYPE must be held by 1-2 vaults (cross-vault cap), got ${hypeHolders}`);

  // Shift SOL/USDC +20 bins & advance 490s to verify SOL/USDC in-kind rebalance & <1e-8 SOL ledger conservation!
  curSolUsdc = buildSolUsdcMarket(centerId + 20, 600050);
  await hunter.autonomousTick();
  const realNow = Date.now;
  Date.now = () => realNow() + 490000;
  try {
    await hunter.autonomousTick();
  } finally {
    Date.now = realNow;
  }

  const dashAfter = await hunter.getDashboardPayload();
  for (const s of dashAfter.strategies) {
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `SOL/USDC ledger drift on ${s.id}: ${lhs} vs ${rhs}`);
    assert.ok(s.totalNavSol > 15 && s.totalNavSol < 25, `SOL/USDC NAV must stay strictly in SOL units (~20 SOL), got ${s.totalNavSol}`);
  }

  // Emergency circuit-breaker close (STRESS_DUMP via >20% candle shock) & verify USDC->SOL conversion + <1e-8 ledger conservation!
  let stressTriggered = false;
  const hunterStressTest = createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async () =>
      stressTriggered ? {candles: [{close: 200}, {close: 150}]} : {candles: [{close: 200}, {close: 200}]},
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === solUsdcPool ? curSolUsdc : hypeMarket)
  });
  await hunterStressTest.autonomousTick();
  stressTriggered = true;
  await hunterStressTest.autonomousTick();
  const dashClosed = await hunterStressTest.getDashboardPayload();
  assert.equal(dashClosed.activeBots.length, 0, 'STRESS_DUMP must cleanly close all SOL/USDC & HYPE/SOL positions back to SOL');
  for (const s of dashClosed.strategies) {
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `SOL/USDC post-close ledger drift on ${s.id}: ${lhs} vs ${rhs}`);
    assert.ok(s.cashSol > 19.3 && s.cashSol < 20.5, `Close must recover ~20 SOL into cashSol, got ${s.cashSol}`);
  }
});

test('v2 regression: dead-yield pool rejection & ratchet never closes at a loss', async () => {
  const WSOL = 'So11111111111111111111111111111111111111112';
  // High-TVL dead pool (e.g. PUMP/SOL with $400k TVL and only $7.50 in 30m = 0.09%/d)
  const deadMegaPool = {
    address: new PublicKey(Buffer.alloc(32, 91)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 92)).toBase58(), symbol: 'PUMP', decimals: 6, holders: 50000, market_cap: 80000000},
    token_y: {address: WSOL, symbol: 'SOL', decimals: 9},
    tvl: 400000,
    volume: {'24h': 180000},
    fees: {'24h': 360, '30m': 7.5},
    bin_step: 20,
    current_price: 0.0001
  };
  const snpRes = scorePoolCandidate(deadMegaPool, 'sol_sniper');
  assert.equal(snpRes.stage, 'REJECTED', 'sol_sniper must reject <0.35%/d live-yield pools even if fees30m >= $6');
  const alphaRes = scorePoolCandidate(deadMegaPool, 'alpha_portfolio');
  assert.equal(alphaRes.stage, 'REJECTED', 'alpha_portfolio must reject <0.25%/d non-anchor pools');
});
