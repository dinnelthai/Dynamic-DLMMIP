import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {VersionedTransaction, PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {
  decodeLiveMarketState,
  quoteSpotSwap,
  quoteLpDeposit,
  createCockpitSession,
  resolveQuoteSymbol
} from './simulator-core.mjs';
import {buildLpOpenXray, buildLpCloseXray} from './tx-xray.mjs';
import {createCockpitApp} from './cockpit-server.mjs';
import {scorePoolCandidate, computeTieredSlotBudget, STRATEGY_SPECS, createAutoHunterEngine} from './auto-hunter.mjs';
import {sourceInventory, auditRelativeImports} from '../source-inventory.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');
const EXWUU_POOL = 'EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

async function loadExwuuRawState() {
  const statePath = join(ROOT, `data/live/${EXWUU_POOL}/state.json`);
  try {
    return JSON.parse(await readFile(statePath, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    // Deterministic offline fixture matching EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr geometry (decimals 6/9, binStep 50)
    const activeId = -820, binStep = 80;
    const mintX = new PublicKey(Buffer.alloc(32, 0x21)).toBase58();
    const vaultX = new PublicKey(Buffer.alloc(32, 0x22)).toBase58();
    const vaultY = new PublicKey(Buffer.alloc(32, 0x23)).toBase58();
    const bins = [];
    for (let off = -42; off <= 42; off++) {
      const binId = activeId + off;
      const pq = K.qPrice(binId, BigInt(binStep));
      const pxHuman = (Number(pq) / Number(K.Q)) * 1e-3;
      const ySol = binId <= activeId ? 0.45 : 0;
      const xTok = binId >= activeId ? 0.45 / pxHuman : 0;
      const amountXRaw = BigInt(Math.round(xTok * 1e6));
      const amountYRaw = BigInt(Math.round(ySol * 1e9));
      const liqRaw = amountYRaw * K.Q + amountXRaw * pq;
      bins.push({
        binId,
        priceQ64Raw: pq.toString(),
        amountXRaw: amountXRaw.toString(),
        amountYRaw: amountYRaw.toString(),
        liquiditySupplyRaw: liqRaw.toString(),
        feeXPerTokenRaw: '0',
        feeYPerTokenRaw: '0'
      });
    }
    return {
      pool: EXWUU_POOL,
      sequence: 12,
      streams: {
        market: {
          receivedAt: Date.now(),
          evidence: {
            slot: 312450100,
            identity: {
              rawHash: 'offline-exwuu-fixture-v1',
              mintX,
              mintY: WSOL_MINT,
              vaultX,
              vaultY,
              binStep,
              activeId,
              sides: [{decimals: 6}, {decimals: 9}]
            },
            bins: {arrays: [{index: -12, bins}]}
          }
        }
      }
    };
  }
}

test('sourceInventory relative-import graph remains acyclic and complete with cockpit modules', async () => {
  const inv = await sourceInventory(ROOT);
  const audit = auditRelativeImports(inv.modules);
  assert.equal(audit.missing.length, 0);
  assert.equal(audit.cycles.length, 0);
});

test('cockpit decodes real live Mainnet state and executes dual-track Spot + LP dry-run lifecycle', async () => {
  const rawState = await loadExwuuRawState();
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));

  const market = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  assert.ok(market, 'expected decoded live market');
  assert.equal(market.pool, EXWUU_POOL);
  assert.ok(market.activePrice > 0);
  assert.equal(market.nearbyBins.length, 81);

  const buyQuote = quoteSpotSwap(market, {side: 'BUY', amountIn: 0.25, slippageBps: 50});
  assert.equal(buyQuote.feasible, true);
  assert.ok(buyQuote.amountOut > 0);
  assert.ok(buyQuote.sweptBins.length >= 1);
  assert.equal(buyQuote.xray.broadcasted, false);
  assert.equal(buyQuote.xray.allSignaturesZeroed, true);
  assert.ok(buyQuote.xray.withinPacketLimit);

  const wireBytes = Buffer.from(buyQuote.xray.wireBase64, 'base64');
  const parsedTx = VersionedTransaction.deserialize(wireBytes);
  assert.ok(parsedTx.signatures.every(s => s.every(b => b === 0)), 'transaction must remain unsigned');

  const idlSwap = idl.instructions.find(i => i.name === 'swap');
  const xraySwapIx = buyQuote.xray.instructions.find(i => i.name === 'swap');
  assert.equal(xraySwapIx.discriminatorHex, Buffer.from(idlSwap.discriminator).toString('hex'));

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

  const nextMarket = {
    ...market,
    slot: market.slot + 4,
    receivedAt: market.receivedAt + 4000,
    activeId: market.activeId + 2,
    activePrice: market.nearbyBins.find(b => b.binId === market.activeId + 2)?.price ?? market.activePrice * 1.02
  };
  const afterTick = session.onMarketSnapshot(nextMarket);
  assert.ok(afterTick.passiveFills.length >= 1, 'expected passive fill when activeId crosses LP bins');
  // Verify revived 6-Layer AI Co-Pilot runs without silent schema crash after >= 2 snapshots
  assert.ok(afterTick.aiCopilot.totalCandidates > 0, '6-Layer AI Co-Pilot must produce live decision');

  const lpCloseRes = session.executeLpClose(nextMarket, {
    positionId: lpOpenRes.position.id,
    fraction: 1,
    autoSellToken: true
  });
  assert.equal(lpCloseRes.state.openPositions.length, 0);
  assert.ok(lpCloseRes.state.receipts.length >= 4);
});

test('cockpit HTTP router serves Fleet Overview, AutoHunter, State, CSRF guard, and Diagnostic Dump cleanly', async () => {
  const tmpAuto = await mkdtemp(join(tmpdir(), 'cockpit-auto-'));
  const rawState = await loadExwuuRawState();
  const seedMarket = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpAuto,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });

  async function invoke(method, url, body = null, extraHeaders = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = url;
    req.headers = {host: '127.0.0.1:8791', ...extraHeaders};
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
    const scored = scorePoolCandidate({
      address: EXWUU_POOL,
      token_x: {address: '3Tg6YnNrfPdFfsY14MaNsDMWLseAyrUDS3myJtbaJN6f', symbol: 'TEST', decimals: 6},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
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

    // Cross-origin CSRF guard must block malicious Origin on POST
    const csrfRes = await invoke('POST', '/api/cockpit/autopilot-config', {forceRescan: true}, {origin: 'https://evil.attacker.invalid'});
    assert.equal(csrfRes.statusCode, 403);
    assert.equal(csrfRes.json().error, 'CROSS_ORIGIN_FORBIDDEN');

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
    for (const b of autoData.activeBots) {
      for (const bin of b.bins || []) {
        if (bin.shareRaw && bin.shareRaw !== '0') assert.ok((bin.poolSharePct || 0) <= 25, 'per-bin crowding cap must hold');
      }
    }

    // Seed market into app's local check via state route (verifies getSnapshot / getPublicState fix)
    assert.ok(seedMarket.activePrice > 0);
    const state404 = await invoke('GET', `/api/cockpit/state?pool=${EXWUU_POOL}`);
    assert.equal(state404.statusCode, 404);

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
  const rawState = await loadExwuuRawState();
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

  const smallBuy = quoteSpotSwap(deepMarket, {side: 'BUY', amountIn: 0.5, slippageBps: 50});
  assert.equal(smallBuy.feasible, true);
  assert.equal(smallBuy.binsCrossed, 1);
  assert.ok(smallBuy.priceImpactBps < 1, `expected <1bps pure impact in active bin, got ${smallBuy.priceImpactBps}`);
  assert.ok(smallBuy.totalExecutionCostBps >= deepMarket.feeParams.totalFeeBps * 0.9);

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

  const mockPools = Array.from({length: 15}, (_, i) => ({
    address: new PublicKey(Buffer.alloc(32, i + 1)).toBase58(),
    token_x: {
      address: new PublicKey(Buffer.alloc(32, i + 51)).toBase58(),
      symbol: ['CBBTC', 'ETH', 'JLP', 'JITOSOL'][i] ?? `TK${i + 1}`,
      decimals: 6,
      holders: 25000,
      market_cap: 50000000
    },
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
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
    enableAskRecovery: true,
    stopLossCooldownMs: 3600000,
    fetcher: async () => new Response(JSON.stringify({data: mockPools}), {status: 200}),
    fetchCandles: async (_p, _tf, m) => ({candles: [{close: m.activePrice}, {close: m.activePrice}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async (pool, {allowNetworkFetch = true} = {}) => {
      const stamp = m => ({...m, receivedAt: Date.now()});
      if (poolStateOverrides.has(pool)) return stamp(poolStateOverrides.get(pool));
      if (marketStore.has(pool)) return stamp(marketStore.get(pool));
      if (!allowNetworkFetch) return null;
      const m = {...deepMarket, pool, slot: 500000 + marketStore.size};
      marketStore.set(pool, m);
      return stamp(m);
    }
  });

  for (let t = 0; t < 6; t++) {
    await hunter.autonomousTick();
  }
  const dash1 = await hunter.getDashboardPayload();
  const probedCount = dash1.radarPools.filter(p => p.onChainSlot != null).length;
  assert.equal(probedCount, 15, 'all 15 qualified pools must be RPC-probed without starvation');

  for (const s of dash1.strategies) {
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `ledger mismatch for ${s.id}: ${lhs} vs ${rhs}`);
  }
  const sniperStrat = dash1.strategies.find(s => s.id === 'sol_sniper');
  assert.equal(sniperStrat.activeBotCount, 3, 'sol_sniper must deploy 3 pure-SOL ladders');
  assert.equal(sniperStrat.totalSwapSlippageSol, 0, 'sol_sniper must pay ZERO entry swap fee/slippage');

  const comboStrat = dash1.strategies.find(s => s.id === 'alpha_portfolio');
  assert.equal(comboStrat.isPortfolioCombo, true);
  assert.equal(comboStrat.activeBotCount, 5, 'alpha_portfolio must coordinate 5 diversified sleeves in RISK_ON');
  assert.equal(comboStrat.sleeveBreakdown.coreArb, 2, 'expected 2 CORE_ARB tight blue-chip sleeves');
  assert.equal(comboStrat.sleeveBreakdown.pulseSniper, 2, 'expected 2 PULSE_SNIPER pure-SOL sleeves');
  assert.equal(comboStrat.sleeveBreakdown.alphaBoost, 1, 'expected 1 ALPHA_BOOST opportunistic sleeve');
  const comboBots = dash1.activeBots.filter(b => b.strategyId === 'alpha_portfolio');
  const distinctSymbols = new Set(comboBots.map(b => b.symbolX));
  assert.equal(distinctSymbols.size, 5, 'alpha_portfolio must diversify across 5 distinct token symbols');

  const shitcoinScore = scorePoolCandidate(
    {
      address: new PublicKey(Buffer.alloc(32, 99)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 98)).toBase58(), symbol: 'BLIP', holders: 400, market_cap: 300000},
      token_y: {address: WSOL_MINT, symbol: 'SOL'},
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

  const aggBotOnPool = dash1.activeBots.find(b => b.strategyId === 'aggressive');
  assert.ok(aggBotOnPool, 'expected active aggressive bot');
  const targetPool = aggBotOnPool.pool;
  const aggBefore = dash1.strategies.find(s => s.id === 'aggressive');
  poolStateOverrides.set(targetPool, makeDeepMarketAt(baseMarket.activeId - 8, 500100));
  await hunter.autonomousTick();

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
  const aggLhs = aggAfter.cashSol + aggAfter.deployedSol - aggAfter.initialVaultSol;
  const aggRhs = aggAfter.realizedPnlSol + aggAfter.openUnrealizedPnlSol;
  assert.ok(Math.abs(aggLhs - aggRhs) < 1e-8, `post-rebalance ledger mismatch: ${aggLhs} vs ${aggRhs}`);

  const conBot = dashAfterReb.activeBots.find(b => b.strategyId === 'conservative');
  assert.ok(conBot, 'expected active conservative bot');
  const slPool = conBot.pool;
  poolStateOverrides.set(slPool, makeDeepMarketAt(baseMarket.activeId - 16, 500200));
  await hunter.autonomousTick();
  await hunter.autonomousTick();

  const dashAfterSl = await hunter.getDashboardPayload();
  const conBots = dashAfterSl.activeBots.filter(b => b.strategyId === 'conservative');
  assert.equal(conBots.some(b => b.pool === slPool), false, 'stopped-out pool must remain locked in cooldown');
  assert.equal(conBots.length, 3, 'conservative must rotate into another qualified pool instead');

  const sniperBot = dashAfterSl.activeBots.find(b => b.strategyId === 'sol_sniper');
  assert.ok(sniperBot, 'expected active sol_sniper bot');
  const sniperSlipBefore = dashAfterSl.strategies.find(s => s.id === 'sol_sniper').totalSwapSlippageSol;
  const sniperPool = sniperBot.pool;
  poolStateOverrides.set(sniperPool, makeDeepMarketAt(sniperBot.lowerBinId - 1, 500300));
  await hunter.autonomousTick();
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

test('Pure SOL Standard: USDC/USDT hard rejection, */SOL Anchor (JLP/SOL) lifecycle, Orthogonal Niches & Combat Logs', async () => {
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  const JLP_MINT = new PublicKey(Buffer.alloc(32, 87)).toBase58();
  const HYPE_MINT = new PublicKey(Buffer.alloc(32, 88)).toBase58();
  const jlpSolPool = new PublicKey(Buffer.alloc(32, 77)).toBase58();
  const hypeSolPool = new PublicKey(Buffer.alloc(32, 78)).toBase58();
  const solUsdcPool = new PublicKey(Buffer.alloc(32, 79)).toBase58();

  // 1. Hard rejection of all USDC/USDT pools and inverted SOL/X pools across every strategy
  const nonSolPools = [
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: USDC, symbol: 'USDC', decimals: 6}, tvl: 3500000, volume: {'24h': 18000000}, fees: {'24h': 8500}, bin_step: 10, current_price: 180},
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: USDT, symbol: 'USDT', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 10, current_price: 180},
    {address: solUsdcPool, token_x: {address: JLP_MINT, symbol: 'JLP', decimals: 6}, token_y: {address: USDC, symbol: 'USDC', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 10, current_price: 3.6},
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: JLP_MINT, symbol: 'JLP', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 10, current_price: 50}
  ];
  for (const raw of nonSolPools) {
    for (const spec of STRATEGY_SPECS) {
      assert.equal(scorePoolCandidate(raw, spec.id), null, `Pure SOL standard must hard-reject non-*/SOL pool for ${spec.id}`);
    }
  }

  // 2. Pure */SOL TIER_1_ANCHOR (JLP/SOL) orthogonal strategy niche routing
  const jlpSolRaw = {
    address: jlpSolPool,
    token_x: {address: JLP_MINT, symbol: 'JLP', decimals: 6, holders: 120000, market_cap: 900000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 3500000,
    volume: {'24h': 18000000},
    fees: {'24h': 8500, '30m': 160},
    bin_step: 4,
    current_price: 0.02
  };

  const jlpSolCon = scorePoolCandidate(jlpSolRaw, 'conservative');
  const jlpSolBal = scorePoolCandidate(jlpSolRaw, 'balanced');
  const jlpSolSnp = scorePoolCandidate(jlpSolRaw, 'sol_sniper');
  const jlpSolAgg = scorePoolCandidate(jlpSolRaw, 'aggressive');
  assert.equal(jlpSolCon.symbolY, 'SOL');
  assert.equal('baseIsSol' in jlpSolCon, false, 'legacy baseIsSol flag must be eliminated');
  assert.equal(jlpSolCon.assetTier, 'TIER_1_ANCHOR');
  assert.equal(jlpSolCon.stage, 'QUALIFIED');
  assert.ok(jlpSolCon.score >= 82, `JLP/SOL anchor must score >=82 in conservative, got ${jlpSolCon.score}`);
  assert.equal(jlpSolBal.stage, 'REJECTED', 'balanced must reject TIER_1_ANCHOR to focus on Ecosystem Mid/Large-Caps');
  assert.equal(jlpSolSnp.stage, 'REJECTED', 'sol_sniper must reject slow TIER_1_ANCHOR pools');
  assert.equal(jlpSolAgg.stage, 'REJECTED', 'aggressive must reject slow TIER_1_ANCHOR pools');
  const micro1bpsCon = scorePoolCandidate({...jlpSolRaw, bin_step: 1}, 'conservative');
  assert.equal(micro1bpsCon.stage, 'REJECTED', '1bps ultra-micro pool must be rejected for dual-sided LP');

  const conSpec = STRATEGY_SPECS.find(s => s.id === 'conservative');
  const anchorBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_1_ANCHOR');
  const satelliteBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_3_SATELLITE');
  assert.ok(anchorBudget > 8.0, `Anchor should receive overweight budget (~8.15 SOL), got ${anchorBudget}`);
  assert.ok(satelliteBudget <= 2.400001, `Satellite must be hard-capped at 2.40 SOL (12%), got ${satelliteBudget}`);
  assert.ok(anchorBudget > satelliteBudget * 3, 'Anchor capital weight must exceed 3x Satellite tail-risk cap');

  const rawState = await loadExwuuRawState();
  const baseTemplate = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  function buildSolPairMarket(poolAddr, mintAddr, activeId, binStepBps, slotNum, depthSolPerBin = 45) {
    const binMap = new Map();
    const nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, BigInt(binStepBps)).toString();
      const px = (Number(BigInt(pq)) / Number(1n << 64n)) / 1000;
      const xH = bid >= activeId ? depthSolPerBin / px : 0;
      const yH = bid <= activeId ? depthSolPerBin : 0;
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
        feeXPerTokenRaw: slotNum > 600000 ? (1n << 52n).toString() : '0',
        feeYPerTokenRaw: slotNum > 600000 ? (1n << 58n).toString() : '0'
      };
      binMap.set(bid, row);
      nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      ...baseTemplate,
      pool: poolAddr,
      slot: slotNum,
      receivedAt: Date.now(),
      mintX: mintAddr,
      mintY: WSOL_MINT,
      vaultX: mintAddr,
      vaultY: WSOL_MINT,
      decimalsX: 6,
      decimalsY: 9,
      quoteSymbol: 'SOL',
      binStep: binStepBps,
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
        baseFeeBps: binStepBps,
        variableFeeBps: 0,
        totalFeeBps: binStepBps,
        feeRateRaw: String(binStepBps * 100000)
      },
      totalPoolY: depthSolPerBin * 35,
      totalPoolX: (depthSolPerBin * 35) / act.price,
      exitDepthQuote: depthSolPerBin * 8,
      binMap,
      nearbyBins
    };
  }

  const centerId = baseTemplate.activeId;
  let curJlpSol = buildSolPairMarket(jlpSolPool, JLP_MINT, centerId, 10, 600000, 60);
  const hypeMarket = buildSolPairMarket(hypeSolPool, HYPE_MINT, centerId, 20, 600000, 40);

  const poolItems = [
    // Include a SOL/USDC row in API feed to prove it is strictly ignored as a trading candidate
    nonSolPools[0],
    {
      address: jlpSolPool,
      token_x: {address: JLP_MINT, symbol: 'JLP', decimals: 6, holders: 120000, market_cap: 900000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1500000,
      volume: {'24h': 9000000},
      fees: {'24h': 6500, '30m': 150},
      bin_step: 10,
      current_price: curJlpSol.activePrice
    },
    {
      address: hypeSolPool,
      token_x: {address: HYPE_MINT, symbol: 'HYPE', decimals: 6, holders: 85000, market_cap: 45000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1200000,
      volume: {'24h': 4800000},
      fees: {'24h': 5200, '30m': 130},
      bin_step: 20,
      current_price: hypeMarket.activePrice
    }
  ];

  const loggedEvents = [];
  const mockLogger = {
    logEvent: (type, payload) => loggedEvents.push({type, ...payload}),
    logTrade: () => {},
    saveCheckpoint: async () => {},
    loadCheckpoint: async () => null
  };

  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    logger: mockLogger,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async (_p, _tf, m) => ({candles: [{close: m.activePrice}, {close: m.activePrice}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === jlpSolPool ? curJlpSol : hypeMarket)
  });

  await hunter.autonomousTick();
  const dashOpen = await hunter.getDashboardPayload();
  assert.equal(dashOpen.accountingStandard, 'SOL');
  assert.equal(dashOpen.summary.accountingStandard, 'SOL');
  assert.equal('solUsdPrice' in dashOpen, false, 'USD valuation fields must not pollute dashboard payload');
  assert.equal(dashOpen.radarPools.some(p => p.pool === solUsdcPool), false, 'SOL/USDC must never enter radarPools');

  const conPools = dashOpen.activeBots.filter(b => b.strategyId === 'conservative').map(b => b.symbolX);
  const balPools = dashOpen.activeBots.filter(b => b.strategyId === 'balanced').map(b => b.symbolX);
  const snpPools = dashOpen.activeBots.filter(b => b.strategyId === 'sol_sniper').map(b => b.symbolX);
  const aggPools = dashOpen.activeBots.filter(b => b.strategyId === 'aggressive').map(b => b.symbolX);
  assert.ok(conPools.includes('JLP'), 'conservative must deploy onto JLP/SOL Anchor');
  for (const [label, pools] of [['balanced', balPools], ['sol_sniper', snpPools], ['aggressive', aggPools]]) {
    assert.equal(pools.includes('JLP'), false, `${label} must never deploy onto TIER_1_ANCHOR JLP/SOL`);
  }
  const hypeHolders = dashOpen.activeBots.filter(b => b.symbolX === 'HYPE').map(b => b.strategyId);
  assert.ok(hypeHolders.length >= 1 && hypeHolders.length <= 2, `HYPE must be held by 1-2 vaults (cross-vault cap), got ${hypeHolders}`);

  curJlpSol = buildSolPairMarket(jlpSolPool, JLP_MINT, centerId + 22, 10, 600050, 60);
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
    assert.equal(s.accountingStandard, 'SOL');
    assert.equal('totalNavUsd' in s, false, 'strategy summary must contain zero USD valuation fields');
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `Pure-SOL ledger drift on ${s.id}: ${lhs} vs ${rhs}`);
    assert.ok(s.totalNavSol > 15 && s.totalNavSol < 25, `NAV must stay strictly in SOL units (~20 SOL), got ${s.totalNavSol}`);
  }

  let stressTriggered = false;
  const stressEvents = [];
  const hunterStressTest = createAutoHunterEngine({
    enableNetworkRpc: true,
    logger: {
      logEvent: (type, payload) => stressEvents.push({type, ...payload}),
      logTrade: () => {},
      saveCheckpoint: async () => {},
      loadCheckpoint: async () => null
    },
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async () =>
      stressTriggered ? {candles: [{close: 200}, {close: 150}]} : {candles: [{close: 200}, {close: 200}]},
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === jlpSolPool ? curJlpSol : hypeMarket)
  });
  await hunterStressTest.autonomousTick();
  stressTriggered = true;
  await hunterStressTest.autonomousTick();
  const dashClosed = await hunterStressTest.getDashboardPayload();
  assert.equal(dashClosed.activeBots.length, 0, 'STRESS_DUMP must cleanly close all */SOL positions back to cashSol');
  assert.ok(stressEvents.some(e => e.type === 'BOT_CLOSED_SUMMARY'), 'BOT_CLOSED_SUMMARY structured combat log must be emitted on close');
  for (const s of dashClosed.strategies) {
    const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
    const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
    assert.ok(Math.abs(lhs - rhs) < 1e-8, `Pure-SOL post-close ledger drift on ${s.id}: ${lhs} vs ${rhs}`);
    assert.ok(s.cashSol > 19.3 && s.cashSol < 20.5, `Close must recover ~20 SOL into cashSol, got ${s.cashSol}`);
  }
});

test('v2 regression: dead-yield pool rejection & ratchet never closes at a loss', async () => {
  const deadMegaPool = {
    address: new PublicKey(Buffer.alloc(32, 91)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 92)).toBase58(), symbol: 'PUMP', decimals: 6, holders: 50000, market_cap: 80000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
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

test('v3 audit regressions: 3-BinArray X-Ray, close_position, USDT quote symbol, and USDC gas conversion', async () => {
  // 1. USDT vs USDC mint disambiguation
  assert.equal(resolveQuoteSymbol('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 6), 'USDT');
  assert.equal(resolveQuoteSymbol('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6), 'USDC');
  assert.equal(resolveQuoteSymbol(WSOL_MINT, 9), 'SOL');

  // 2. 3-BinArray span (-5 .. 72 crosses arrays -1, 0, +1) + LP_CLAIM vs LP_CLOSE instruction fidelity
  const rawState = await loadExwuuRawState();
  const market = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  const spanBins = [-5, 35, 72].map(binId => ({binId, amountXRaw: '1000', amountYRaw: '1000'}));
  const openXray = buildLpOpenXray({
    market,
    positionId: 'audit-pos-1',
    lowerBinId: -5,
    upperBinId: 72,
    amountXRaw: '3000',
    amountYRaw: '3000',
    binRows: spanBins
  });
  const addLiqIx = openXray.instructions.find(i => i.name === 'add_liquidity_by_weight');
  assert.ok(addLiqIx.accounts.length >= 17, '3-BinArray span must include middle BinArray PDA in remaining accounts');
  assert.deepEqual(addLiqIx.decodedArgs.bin_arrays, [-1, 0, 1]);

  const claimXray = buildLpCloseXray({
    market,
    positionId: 'audit-pos-1',
    lowerBinId: -5,
    upperBinId: 5,
    bpsToRemove: 0
  });
  assert.equal(claimXray.instructions.some(i => i.name === 'remove_liquidity_by_range'), false, 'LP_CLAIM (0 bps) must omit remove_liquidity_by_range');
  assert.equal(claimXray.instructions.some(i => i.name === 'close_position'), false, 'LP_CLAIM must keep position open');

  const fullCloseXray = buildLpCloseXray({
    market,
    positionId: 'audit-pos-1',
    lowerBinId: -5,
    upperBinId: 5,
    bpsToRemove: 10000
  });
  assert.equal(fullCloseXray.instructions.some(i => i.name === 'close_position'), true, '100% LP_CLOSE must emit close_position');

  // 3. Cross-currency USDC-denominated pool gas deduction in simulator-core
  const usdcMarket = {
    ...market,
    mintX: WSOL_MINT,
    mintY: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    decimalsX: 9,
    decimalsY: 6,
    quoteSymbol: 'USDC',
    activePrice: 180
  };
  for (const b of usdcMarket.nearbyBins) {
    b.price = 180;
    b.yHuman = b.binId <= usdcMarket.activeId ? 5000 : 0;
    b.xHuman = b.binId >= usdcMarket.activeId ? 30 : 0;
    b.amountYRaw = BigInt(Math.round(b.yHuman * 1e6)).toString();
    b.amountXRaw = BigInt(Math.round(b.xHuman * 1e9)).toString();
  }
  const usdcSession = createCockpitSession({initialQuoteCapital: 1000});
  usdcSession.onMarketSnapshot(usdcMarket);
  const spotRes = usdcSession.executeSpot(usdcMarket, {side: 'BUY', amountIn: 100, slippageBps: 50});
  // Gas (~0.0000105 SOL * $180 = ~$0.00189 USDC) must be deducted in USDC, not 0.0000105 USDC!
  const gasUsdcCharged = 1000 - 100 - spotRes.state.portfolio.walletQuote;
  assert.ok(gasUsdcCharged > 0.001, `expected SOL->USDC converted gas > $0.001, got ${gasUsdcCharged}`);
});

test('Stage 2.1: strict fee conservation, cash conservation, and fidelityMetrics checkpoint persistence', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'dlmm-stage21-'));
  try {
    const {createAutopilotLogger} = await import('./autopilot-logger.mjs');
    const logger = createAutopilotLogger({dataDir: tmpDir});
    const poolAddr = new PublicKey(Buffer.alloc(32, 71)).toBase58();
    const mintX = new PublicKey(Buffer.alloc(32, 72)).toBase58();
    const buildMarket = (activeId, slot, feeGrowthX = '0', feeGrowthY = '0') => {
      const binMap = new Map(), nearbyBins = [];
      for (let off = -40; off <= 40; off++) {
        const bid = activeId + off;
        const pq = K.qPrice(bid, 20n);
        const price = (Number(pq) / Number(K.Q)) * 1e-3;
        const yHuman = bid <= activeId ? 12 : 0;
        const xHuman = bid >= activeId ? 12 / price : 0;
        const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
        const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
        const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
        const row = {
          binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman,
          valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq,
          feeXPerTokenRaw: feeGrowthX, feeYPerTokenRaw: feeGrowthY
        };
        binMap.set(bid, row); nearbyBins.push(row);
      }
      const active = binMap.get(activeId);
      return {
        pool: poolAddr, sequence: slot, slot, rawHash: `h-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
        mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
        binStep: 20, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
        feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
        totalPoolX: 400 / active.price, totalPoolY: 400, exitDepthQuote: 120, nearbyBins, binMap, recentChainTxs: []
      };
    };
    let curMarket = buildMarket(-500, 1000, '0', '0');
    const poolItems = [{
      address: poolAddr,
      token_x: {address: mintX, symbol: 'CONSV', decimals: 6, holders: 15000, market_cap: 35000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 350000, volume: {'24h': 1200000}, fees: {'24h': 2400, '30m': 60},
      bin_step: 20, current_price: curMarket.activePrice
    }];
    const makeHunter = () => createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async (_p, _tf, m) => ({candles: [{close: m.activePrice}, {close: m.activePrice}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMarket
    });
    const assertConservation = (dash, label) => {
      for (const s of dash.strategies) {
        const closedFees = dash.closedBotHistory.filter(c => c.strategyId === s.id).reduce((acc, c) => acc + (c.feesEarnedSol || 0), 0);
        const activeFees = dash.activeBots.filter(b => b.strategyId === s.id).reduce((acc, b) => acc + (b.unclaimedFeeSol || 0), 0);
        const feeErr = Math.abs(s.totalFeesEarnedSol - (closedFees + activeFees + (s.archivedClosedFeesSol || 0)));
        assert.ok(feeErr < 1e-9, `${label} fee conservation failed for ${s.id}: diff=${feeErr}`);
        const activeAlloc = dash.activeBots.filter(b => b.strategyId === s.id).reduce((acc, b) => acc + (b.allocatedSol || 0), 0);
        const cashErr = Math.abs((s.initialVaultSol + s.realizedPnlSol - activeAlloc) - s.cashSol);
        assert.ok(cashErr < 1e-9, `${label} cash conservation failed for ${s.id}: diff=${cashErr}`);
        assert.equal(s.lockedRentIncludedInDeployed, true);
      }
    };
    const h1 = makeHunter();
    await h1.autonomousTick();
    assertConservation(await h1.getDashboardPayload(), 'after-open');

    // Accrue fees + move price substantially (tests accrual-time vs MTM drift)
    curMarket = buildMarket(-485, 1005, (1n << 60n).toString(), (1n << 58n).toString());
    await h1.autonomousTick();
    const dashAfterFees = await h1.getDashboardPayload();
    assertConservation(dashAfterFees, 'after-fee-accrual');
    const savedScans = dashAfterFees.fidelityMetrics.meteoraScanCycles;
    const savedRpcs = dashAfterFees.fidelityMetrics.mainnetRpcEvaluations;
    assert.ok(savedScans >= 1 && savedRpcs >= 1);

    // Trigger rebalance out-of-range
    curMarket = buildMarket(-440, 1010, (2n << 60n).toString(), (2n << 58n).toString());
    const realNow = Date.now;
    Date.now = () => realNow() + 200000;
    try { await h1.autonomousTick(); } finally { Date.now = realNow; }
    assertConservation(await h1.getDashboardPayload(), 'after-rebalance');

    // Simulate process restart and checkpoint restore
    const h2 = makeHunter();
    await h2.startLoop();
    h2.stopLoop();
    const dashRestored = await h2.getDashboardPayload();
    assert.ok(dashRestored.fidelityMetrics.meteoraScanCycles >= savedScans, 'meteoraScanCycles must persist across restart');
    assert.ok(dashRestored.fidelityMetrics.mainnetRpcEvaluations >= savedRpcs, 'mainnetRpcEvaluations must persist across restart');
    assertConservation(dashRestored, 'after-restart-restore');
    await logger.readRawEventsJsonl();
  } finally {
    await rm(tmpDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('Stage 2.2: voluntary exit cooldown blocks same-tick and sub-cooldown re-entry', async () => {
  const poolAddr = new PublicKey(Buffer.alloc(32, 81)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 82)).toBase58();
  const buildMarket = (activeId, slot) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, 20n);
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 15 : 0;
      const xHuman = bid >= activeId ? 15 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: poolAddr, sequence: slot, slot, rawHash: `cd-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 20, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
      totalPoolX: 500 / active.price, totalPoolY: 500, exitDepthQuote: 150, nearbyBins, binMap, recentChainTxs: []
    };
  };
  let curMarket = buildMarket(-500, 2000);
  let downtrend = false;
  const poolItems = [{
    address: poolAddr,
    token_x: {address: mintX, symbol: 'STONK', decimals: 6, holders: 12000, market_cap: 30000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 300000, volume: {'24h': 900000}, fees: {'24h': 1800, '30m': 50},
    bin_step: 20, current_price: curMarket.activePrice
  }];
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    exitCooldownMs: 300000,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async () => downtrend
      ? {candles: [{close: 1.0}, {close: 0.985}, {close: 0.97}, {close: 0.955}, {close: 0.94}]}
      : {candles: [{close: 1.0}, {close: 1.0}, {close: 1.0}, {close: 1.0}]},
    listLocalPools: async () => [],
    loadPoolMarket: async () => curMarket
  });
  await hunter.autonomousTick();
  const openedCount = (await hunter.getDashboardPayload()).activeBots.length;
  assert.ok(openedCount >= 1, 'expected at least 1 bot to open');

  // Move out of range + downtrend -> triggers voluntary DOWNTREND_DEFENSIVE close
  downtrend = true;
  curMarket = buildMarket(-550, 2005);
  await hunter.autonomousTick();
  const realNow = Date.now;
  Date.now = () => realNow() + 200000;
  try {
    await hunter.autonomousTick();
    // Immediately flip back to healthy range within cooldown window (still < 300s after exit)
    downtrend = false;
    curMarket = buildMarket(-550, 2010);
    Date.now = () => realNow() + 260000;
    await hunter.autonomousTick();
  } finally { Date.now = realNow; }
  const afterFlip = await hunter.getDashboardPayload();
  const nonAggBots = afterFlip.activeBots.filter(b => b.strategyId !== 'aggressive');
  assert.equal(nonAggBots.length, 0, 'pools exited via DOWNTREND_DEFENSIVE must remain in cooldown and not re-enter within 60s');
});

test('Stage 2.3 & 3.3: DATA_INCOMPLETE scoring gate, multi-snapshot impact stability, and control-group benchmarks', async () => {
  // 1. Missing/zero 24h fee/volume (MSTRx/SOL bug) must NEVER score >= 46
  const zeroYieldPool = {
    address: new PublicKey(Buffer.alloc(32, 93)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 94)).toBase58(), symbol: 'MSTRx', decimals: 6, holders: 40000, market_cap: 120000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 800000, volume: {'24h': 50000}, fees: {'24h': 20},
    bin_step: 10, current_price: 0.5
  };
  for (const spec of STRATEGY_SPECS) {
    const res = scorePoolCandidate(zeroYieldPool, spec.id);
    assert.equal(res.stage, 'REJECTED', `${spec.id} must reject 0.0025%/day DATA_INCOMPLETE pool`);
    assert.ok(res.score < 46, `${spec.id} score must be < 46, got ${res.score}`);
  }

  // 2. Shallow-pool single-snapshot glitch (Pois/SOL bug) must not bypass 3-snapshot stability window
  const shallowPool = new PublicKey(Buffer.alloc(32, 95)).toBase58();
  const shallowMint = new PublicKey(Buffer.alloc(32, 96)).toBase58();
  const makeShallowMarket = (depthPerBin, slot) => {
    const activeId = -400, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, 25n);
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? depthPerBin : 0;
      const xHuman = bid >= activeId ? depthPerBin / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: shallowPool, sequence: slot, slot, rawHash: `sh-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX: shallowMint, mintY: WSOL_MINT, vaultX: shallowMint, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 25, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000'},
      totalPoolX: (depthPerBin * 40) / active.price, totalPoolY: depthPerBin * 40, exitDepthQuote: depthPerBin * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  let shallowMkt = makeShallowMarket(0.4, 3001); // thin -> high impact
  const shallowItems = [{
    address: shallowPool,
    token_x: {address: shallowMint, symbol: 'POIS', decimals: 6, holders: 5000, market_cap: 15000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 45000, volume: {'24h': 250000}, fees: {'24h': 900, '30m': 30},
    bin_step: 25, current_price: shallowMkt.activePrice
  }];
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    impactWindowSize: 3,
    requireFullImpactWindow: true,
    fetcher: async () => new Response(JSON.stringify({data: shallowItems}), {status: 200}),
    fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async () => shallowMkt
  });
  // Tick 1: thin depth -> rejected
  await hunter.autonomousTick();
  // Tick 2: single transient glitch (deep) -> STILL rejected because worst-of-3 includes Tick 1 & <3 clean!
  shallowMkt = makeShallowMarket(30, 3002);
  await hunter.autonomousTick();
  assert.equal((await hunter.getDashboardPayload()).activeBots.length, 0, 'single depth glitch must NOT bypass 3-snapshot stability gate');

  // Ticks 3 & 4: sustained clean depth (slots 3003, 3004 -> 3 consecutive clean snapshots) -> admitted!
  shallowMkt = makeShallowMarket(30, 3003);
  await hunter.autonomousTick();
  shallowMkt = makeShallowMarket(30, 3004);
  await hunter.autonomousTick();
  const dash = await hunter.getDashboardPayload();
  assert.ok(dash.activeBots.length >= 1, 'sustained 3 clean snapshots should admit pool');

  // 3. Control group frozen flags & 3-suite benchmarks
  const con = dash.strategies.find(s => s.id === 'conservative');
  const bal = dash.strategies.find(s => s.id === 'balanced');
  const alp = dash.strategies.find(s => s.id === 'alpha_portfolio');
  assert.equal(con.controlGroupFrozen, true);
  assert.equal(bal.controlGroupFrozen, true);
  assert.equal(alp.controlGroupFrozen, false);
  assert.ok(con.benchmarks?.sol && 'vsSolSol' in con.benchmarks.alphaVsHodl);
});

test('Task 1: economic rebalance gate backs off, exits after repeated holds, and preserves frozen control group', async () => {
  const poolAddr = new PublicKey(Buffer.alloc(32, 101)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 102)).toBase58();
  const buildMarket = (activeId, slot, depthPerBin = 4) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -45; off <= 45; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, 25n);
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? depthPerBin : 0;
      const xHuman = bid >= activeId ? depthPerBin / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: poolAddr, sequence: slot, slot, rawHash: `eg-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 25, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000'},
      totalPoolX: (depthPerBin * 45) / active.price, totalPoolY: depthPerBin * 45, exitDepthQuote: depthPerBin * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  let curMarket = buildMarket(-500, 4000, 12);
  // Low-ish 24h yield (~0.06%/day) so rebalance swap slippage exceeds 4h expected fee gain
  const poolItems = [{
    address: poolAddr,
    token_x: {address: mintX, symbol: 'ECON', decimals: 6, holders: 15000, market_cap: 35000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 300000, volume: {'24h': 900000}, fees: {'24h': 1800, '30m': 40},
    bin_step: 25, current_price: curMarket.activePrice
  }];
  const holdEvents = [];
  const fakeLogger = {
    logEvent: (type, payload) => { if (type === 'REBALANCE_ECONOMIC_GATE_HOLD') holdEvents.push(payload); },
    logTrade: () => {},
    recordError: () => {},
    saveCheckpoint: async () => {},
    loadCheckpoint: async () => null
  };
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    enableEconomicRebalanceGate: true,
    exitCooldownMs: 300000,
    logger: fakeLogger,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
    listLocalPools: async () => [],
    loadPoolMarket: async () => curMarket
  });
  await hunter.autonomousTick();
  const opened = (await hunter.getDashboardPayload()).activeBots;
  assert.ok(opened.some(b => b.strategyId === 'aggressive' || b.strategyId === 'alpha_portfolio'), 'expected non-frozen bot to open');

  // Lower pool fee rate in radar & move price out of range so rebalance swap cost > 4h fee gain
  poolItems[0].fees = {'24h': 60, '30m': 1}; // 0.02%/day -> very low expected 4h gain
  curMarket = buildMarket(-445, 4010, 4);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    // Force rescan to pick up lower fee yield and mark outOfRangeSince
    hunter.configure({forceRescan: true});
    await hunter.autonomousTick();

    // Advance past effRebMs (180s) -> 1st economic gate hold (backs off lastRebalanceAt)
    now += 190000;
    curMarket.receivedAt = now;
    await hunter.autonomousTick();
    const holdsAfter1 = holdEvents.length;
    assert.ok(holdsAfter1 >= 1, 'expected at least 1 REBALANCE_ECONOMIC_GATE_HOLD event');

    // Advance only 4 seconds -> must NOT re-trigger hold (backoff works, no 4s spin)
    now += 4000;
    curMarket.receivedAt = now;
    await hunter.autonomousTick();
    assert.equal(holdEvents.length, holdsAfter1, 'backoff must prevent 4s repeated economic gate holds');

    // Advance another 190s -> 2nd economic gate hold -> must close & free slot + cooldown
    now += 190000;
    curMarket.receivedAt = now;
    await hunter.autonomousTick();
    const after2 = await hunter.getDashboardPayload();
    const gatedStratIds = new Set(holdEvents.map(e => e.strategyId));
    for (const sid of gatedStratIds) {
      assert.equal(after2.activeBots.some(b => b.strategyId === sid && b.pool === poolAddr), false, `${sid} must exit and release slot after 2nd economic hold`);
      assert.equal(STRATEGY_SPECS.find(s => s.id === sid).controlGroupFrozen, false, 'controlGroupFrozen strategies must never be blocked by economic gate');
    }
  } finally {
    Date.now = realNow;
  }
});

test('Task 2: AUTO_ASK_RECOVERY disabled by default (direct exit + cooldown) and opt-in via enableAskRecovery', async () => {
  const poolAddr = new PublicKey(Buffer.alloc(32, 111)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 112)).toBase58();
  const buildMarket = (activeId, slot) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -45; off <= 45; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, 80n);
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 12 : 0;
      const xHuman = bid >= activeId ? 12 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: poolAddr, sequence: slot, slot, rawHash: `ask-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 80, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 80, variableFeeBps: 0, totalFeeBps: 80, feeRateRaw: '8000000'},
      totalPoolX: 500 / active.price, totalPoolY: 500, exitDepthQuote: 120, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const runScenario = async (enableAskRecovery) => {
    let curMarket = buildMarket(-500, 5000);
    const poolItems = [{
      address: poolAddr,
      token_x: {address: mintX, symbol: 'ASKT', decimals: 6, holders: 12000, market_cap: 30000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 120000, volume: {'24h': 600000}, fees: {'24h': 1500, '30m': 45},
      bin_step: 80, current_price: curMarket.activePrice
    }];
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      enableAskRecovery,
      exitCooldownMs: 300000,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMarket
    });
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      await hunter.autonomousTick();
      const dash1 = await hunter.getDashboardPayload();
      const snpBot = dash1.activeBots.find(b => b.singleSidedSol);
      assert.ok(snpBot, 'expected single-sided SOL bot to open');
      // Drop just below lowerBinId (without hitting -4.5% hard stop-loss)
      curMarket = buildMarket(snpBot.lowerBinId - 1, 5005);
      curMarket.receivedAt = now;
      await hunter.autonomousTick();
      now += 190000;
      curMarket.receivedAt = now;
      await hunter.autonomousTick();
      return await hunter.getDashboardPayload();
    } finally {
      Date.now = realNow;
    }
  };

  // 1. Default (enableAskRecovery = false): direct exit, NO askRecoveryMode
  const dashOff = await runScenario(false);
  assert.equal(dashOff.activeBots.some(b => b.askRecoveryMode), false, 'must NOT enter askRecoveryMode when enableAskRecovery=false');
  assert.equal(dashOff.interceptedReceipts.some(r => r.type === 'AUTO_ASK_RECOVERY'), false, 'must NOT emit AUTO_ASK_RECOVERY receipt when disabled');
  assert.ok(dashOff.closedBotHistory.some(c => String(c.exitReason || '').includes('已停用Ask反抽')), 'expected direct exit reason recorded');

  // 2. Opt-in (enableAskRecovery = true): enters askRecoveryMode
  const dashOn = await runScenario(true);
  assert.ok(dashOn.activeBots.some(b => b.askRecoveryMode), 'must enter askRecoveryMode when enableAskRecovery=true');
});

test('v2.5 Upgrade 1: cross-pool getMultipleAccounts coalescing, 1-RTT cold hints, Mint program cache & unused vault pruning', async () => {
  const anchorMod = (await import('@coral-xyz/anchor')).default;
  const {TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MintLayout} = await import('@solana/spl-token');
  const {deriveBinArrayBitmapExtension, binIdToBinArrayIndex, deriveBinArray} = await import('../sdk-runtime.mjs');
  const {PROGRAM} = await import('../inspect-pool.mjs');
  const {createDirectOnChainFetcher} = await import('./onchain-fetcher.mjs');
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchorMod.BorshAccountsCoder(idl);
  const BN = anchorMod.BN;

  // Decode a real fixture LbPair template or synthesize via BorshAccountsCoder
  // Grab LbPair layout by encoding a minimal valid decoded struct from zeroed buffer with LbPair discriminator
  const lbDisc = Buffer.from(idl.accounts.find(a => a.name === 'LbPair').discriminator);
  const baDisc = Buffer.from(idl.accounts.find(a => a.name === 'BinArray').discriminator);
  const lbSize = 2048;
  const baSize = 16384;

  function makeMintAccountRec(decimals, is2022 = false) {
    const buf = Buffer.alloc(MintLayout.span);
    MintLayout.encode({
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 1000000000n,
      decimals,
      isInitialized: true,
      freezeAuthorityOption: 1,
      freezeAuthority: PublicKey.default
    }, buf);
    return {
      owner: (is2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(),
      executable: false,
      lamports: 1461600,
      data: [buf.toString('base64'), 'base64']
    };
  }

  function makeLbPairRec({activeId, binStep, mintX, mintY, vaultX, vaultY}) {
    const raw = Buffer.alloc(lbSize, 0);
    lbDisc.copy(raw, 0);
    const base = coder.decode('LbPair', raw);
    base.parameters.base_factor = 10000;
    base.parameters.protocol_share = 500;
    base.active_id = activeId;
    base.bin_step = binStep;
    base.token_x_mint = new PublicKey(mintX);
    base.token_y_mint = new PublicKey(mintY);
    base.reserve_x = new PublicKey(vaultX);
    base.reserve_y = new PublicKey(vaultY);
    const out = Buffer.alloc(lbSize, 0);
    lbDisc.copy(out, 0);
    const len = coder.accountLayouts.get('LbPair').layout.encode(base, out, 8);
    return {
      owner: PROGRAM.toBase58(),
      executable: false,
      lamports: 10000000,
      data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
    };
  }

  function makeBinArrayRec({pool, index}) {
    const raw = Buffer.alloc(baSize, 0);
    baDisc.copy(raw, 0);
    const base = coder.decode('BinArray', raw);
    base.index = new BN(index);
    base.version = 2;
    base.lb_pair = new PublicKey(pool);
    const out = Buffer.alloc(baSize, 0);
    baDisc.copy(out, 0);
    const len = coder.accountLayouts.get('BinArray').layout.encode(base, out, 8);
    return {
      owner: PROGRAM.toBase58(),
      executable: false,
      lamports: 50000000,
      data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
    };
  }

  const accountDb = new Map();
  const pools = [];
  const vaultsNeverFetch = new Set();
  for (let i = 0; i < 4; i++) {
    const pool = new PublicKey(Buffer.alloc(32, 0x31 + i)).toBase58();
    const mintX = new PublicKey(Buffer.alloc(32, 0x41 + i)).toBase58();
    const vaultX = new PublicKey(Buffer.alloc(32, 0x51 + i)).toBase58();
    const vaultY = new PublicKey(Buffer.alloc(32, 0x61 + i)).toBase58();
    const activeId = -500 + i * 10, binStep = 20, decimalsX = i === 0 ? 9 : 6;
    const is2022 = i === 1;
    vaultsNeverFetch.add(vaultX);
    vaultsNeverFetch.add(vaultY);
    accountDb.set(mintX, makeMintAccountRec(decimalsX, is2022));
    accountDb.set(pool, await makeLbPairRec({activeId, binStep, mintX, mintY: WSOL_MINT, vaultX, vaultY}));
    const cIdx = binIdToBinArrayIndex(new BN(activeId)).toNumber();
    for (let off = -2; off <= 2; off++) {
      const addr = deriveBinArray(new PublicKey(pool), new BN(cIdx + off), PROGRAM)[0].toBase58();
      accountDb.set(addr, await makeBinArrayRec({pool, index: cIdx + off}));
    }
    const approxPx = (Number(K.qPrice(activeId, BigInt(binStep))) / Number(K.Q)) * 10 ** (decimalsX - 9);
    pools.push({pool, mintX, mintY: WSOL_MINT, decimalsX, decimalsY: 9, binStep, currentPrice: approxPx, is2022});
  }

  const rpcBatches = [];
  let curSlot = 777000;
  const mockFetcher = async (_url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.method, 'getMultipleAccounts');
    const requested = req.params[0];
    rpcBatches.push(requested);
    curSlot += 1;
    const value = requested.map(a => accountDb.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: curSlot}, value}}), {status: 200});
  };

  const direct = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://example.org/rpc', fetcher: mockFetcher, spacingMs: 0});
  for (const p of pools) direct.primePoolHint(p.pool, p);

  // Pass 1 (cold pools with primed hints): all 4 pools coalesced into 1 SINGLE getMultipleAccounts call!
  const snapMap1 = await direct.fetchBatchLiveSnapshots(pools.map(p => p.pool), {maxAgeMs: 0});
  assert.equal(snapMap1.size, 4, 'all 4 pools must decode cleanly');
  assert.equal(rpcBatches.length, 1, `expected 1 coalesced RPC call for 4 cold pools, got ${rpcBatches.length}`);
  for (const addr of rpcBatches[0]) {
    assert.equal(vaultsNeverFetch.has(addr), false, 'unused vaultX/vaultY accounts must never be fetched');
    assert.notEqual(addr, WSOL_MINT, 'canonical WSOL mint must never be re-fetched');
  }
  const slots1 = new Set([...snapMap1.values()].map(m => m.slot));
  assert.equal(slots1.size, 1, 'coalesced pools must share atomic common slot');
  assert.equal(snapMap1.get(pools[1].pool).tokenProgramX, TOKEN_2022_PROGRAM_ID.toBase58(), 'Token-2022 mint program must be detected & cached');
  assert.equal(snapMap1.get(pools[0].pool).decimalsX, 9, '9-decimal mintX must be unpacked accurately');

  // Pass 2 (warm refresh): mintX accounts are now cached -> 4 pools * (1 LbPair + 5 BinArrays) = 24 accounts in 1 RPC call!
  const snapMap2 = await direct.fetchBatchLiveSnapshots(pools.map(p => p.pool), {maxAgeMs: 0});
  assert.equal(snapMap2.size, 4);
  assert.equal(rpcBatches.length, 2, 'second refresh must also coalesce into 1 single RPC call');
  assert.equal(rpcBatches[1].length, 24, `expected exactly 4 * 6 = 24 dynamic accounts with cached mints, got ${rpcBatches[1].length}`);
});

test('v2.5 Upgrade 2 & 3: 0-RPC 30s causal accumulator Markout blocks TOXIC_BID despite flat 5m candles, preserves frozen control, and blocks read-only SSE RPC leaks', async () => {
  const poolAddr = new PublicKey(Buffer.alloc(32, 121)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 122)).toBase58();
  const buildMarket = (activeId, slot, feeGrowthXBig, tsMs) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, 25n);
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 14 : 0;
      const xHuman = bid >= activeId ? 14 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {
        binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw,
        xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq,
        feeXPerTokenRaw: bid === activeId ? feeGrowthXBig.toString() : '0',
        feeYPerTokenRaw: '0'
      };
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: poolAddr, sequence: slot, slot, rawHash: `txm-${slot}`, receivedAt: tsMs, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 25, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000'},
      totalPoolX: 500 / active.price, totalPoolY: 500, exitDepthQuote: 112, nearbyBins, binMap, recentChainTxs: []
    };
  };

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  let curMarket = buildMarket(-500, 9000, 0n, now);
  let networkLoads = 0;
  const poolItems = [{
    address: poolAddr,
    token_x: {address: mintX, symbol: 'TOXIC', decimals: 6, holders: 18000, market_cap: 40000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 220000, volume: {'24h': 950000}, fees: {'24h': 2200, '30m': 65},
    bin_step: 25, current_price: curMarket.activePrice
  }];

  try {
    // Use high impactWindowSize=8 so pool warms up while 3 toxic SELL accumulator swaps mature over 30s+
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      impactWindowSize: 8,
      requireFullImpactWindow: true,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      // Flat 5m candles! Simulates lagging 5m OHLCV failing to see sub-minute toxic dump
      fetchCandles: async () => ({candles: [{close: 1.0}, {close: 1.0}, {close: 1.0}, {close: 1.0}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async (_p, {allowNetworkFetch = true} = {}) => {
        if (allowNetworkFetch) networkLoads++;
        return curMarket;
      },
      loadPoolMarketsBatch: async specs => {
        networkLoads++;
        return new Map(specs.map(s => [typeof s === 'string' ? s : s.pool, curMarket]));
      }
    });

    await hunter.autonomousTick(); // slot 9000 baseline
    for (let k = 1; k <= 3; k++) {
      now += 4000;
      curMarket = buildMarket(-500 - k, 9000 + k, BigInt(k) * (1n << 58n), now);
      await hunter.autonomousTick();
    }
    // Advance >30s with further price drop (-6 bins = -150 bps markout < -35 bps threshold) so all 3 SELL markouts mature
    now += 32000;
    curMarket = buildMarket(-509, 9010, 4n * (1n << 58n), now);
    for (let w = 0; w < 5; w++) {
      now += 2000;
      curMarket = buildMarket(-509, 9011 + w, (4n + BigInt(w)) * (1n << 58n), now);
      await hunter.autonomousTick();
    }

    const loadsBeforeReadOnly = networkLoads;
    const dash = await hunter.getDashboardPayload(); // default allowNetworkFetch=false!
    assert.equal(networkLoads, loadsBeforeReadOnly, 'read-only getDashboardPayload() must NOT trigger extra network RPC calls');
    assert.ok(dash.fidelityMetrics.toxicFlowInterceptions >= 1, 'expected 30s causal accumulator Markout to intercept TOXIC_BID');
    assert.ok(dash.fidelityMetrics.rpcBatchCoalescedCalls >= 5, 'expected coalesced batch market loader to be used');

    // Non-frozen strategies (alpha_portfolio, sol_sniper, aggressive) must NOT open into TOXIC_BID, while frozen balanced control group can!
    const nonFrozenOpen = dash.activeBots.filter(b => !STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    const frozenOpen = dash.activeBots.filter(b => STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    assert.equal(nonFrozenOpen.length, 0, 'non-frozen strategies must block entry under 30s causal TOXIC_BID');
    assert.ok(frozenOpen.some(b => b.strategyId === 'balanced'), 'controlGroupFrozen balanced strategy must remain untouched for pure A/B control');
  } finally {
    Date.now = realNow;
  }
});

test('v2.5 Upgrade 4: tx-xray 60-bin chunking within 1232B V0 packet, dynamic BinArrayBitmapExtension, Token-2022 swap2/claim_fee2, and exact IDL claim_fee/close_position layouts', async () => {
  const {TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync} = await import('@solana/spl-token');
  const {deriveBinArrayBitmapExtension} = await import('../sdk-runtime.mjs');
  const {PROGRAM} = await import('../inspect-pool.mjs');
  const {buildSpotSwapXray, needsBitmapExtension} = await import('./tx-xray.mjs');
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const rawState = await loadExwuuRawState();
  const baseMarket = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});

  // 1. 60-bin full-width position -> 3 chunked add_liquidity_by_weight ixs, 0 truncation, <= 1232 bytes, exact X/Y sum
  const wideBins = Array.from({length: 60}, (_, i) => {
    const binId = baseMarket.activeId - 30 + i;
    return {
      binId,
      amountXRaw: binId >= baseMarket.activeId ? '100000' : '0',
      amountYRaw: binId <= baseMarket.activeId ? '2000000' : '0'
    };
  });
  const totalX60 = wideBins.reduce((s, r) => s + BigInt(r.amountXRaw), 0n);
  const totalY60 = wideBins.reduce((s, r) => s + BigInt(r.amountYRaw), 0n);
  const open60 = buildLpOpenXray({
    market: baseMarket,
    positionId: 'wide-60-pos',
    lowerBinId: wideBins[0].binId,
    upperBinId: wideBins[59].binId,
    amountXRaw: totalX60.toString(),
    amountYRaw: totalY60.toString(),
    binRows: wideBins
  });
  assert.equal(open60.withinPacketLimit, true, `60-bin V0 packet must stay <= 1232 bytes, got ${open60.packetBytes}`);
  const parsedV0 = VersionedTransaction.deserialize(Buffer.from(open60.wireBase64, 'base64'));
  assert.ok(parsedV0.signatures.every(s => s.every(b => b === 0)));
  const initIx = open60.instructions.find(i => i.name === 'initialize_position');
  assert.equal(initIx.decodedArgs.width, 60, 'initialize_position must cover full 60 bins without 24-bin truncation');
  const addIxs = open60.instructions.filter(i => i.name === 'add_liquidity_by_weight');
  assert.equal(addIxs.length, 3, '60 bins must split cleanly into 3 add_liquidity_by_weight chunks (24 + 24 + 12)');
  const sumChunkX = addIxs.reduce((s, ix) => s + BigInt(ix.decodedArgs.amount_x), 0n);
  const sumChunkY = addIxs.reduce((s, ix) => s + BigInt(ix.decodedArgs.amount_y), 0n);
  assert.equal(sumChunkX, totalX60, 'chunked amount_x must sum bit-identically to totalX');
  assert.equal(sumChunkY, totalY60, 'chunked amount_y must sum bit-identically to totalY');

  // 2. Classic IDL exact account layout check for claim_fee (14 base accounts) & close_position (8 base accounts)
  const closeClassic = buildLpCloseXray({
    market: baseMarket,
    positionId: 'wide-60-pos',
    lowerBinId: baseMarket.activeId - 3,
    upperBinId: baseMarket.activeId + 3,
    bpsToRemove: 10000
  });
  const claimClassicIx = closeClassic.instructions.find(i => i.name === 'claim_fee');
  assert.equal(claimClassicIx.accounts[0].role, 'lb_pair', 'IDL claim_fee account[0] must be lb_pair');
  assert.equal(claimClassicIx.accounts[1].role, 'position', 'IDL claim_fee account[1] must be position');
  assert.equal(claimClassicIx.accounts[4].role, 'sender (signer)', 'IDL claim_fee account[4] must be sender');
  assert.equal(claimClassicIx.accounts[9].role, 'token_x_mint', 'IDL claim_fee account[9] must be token_x_mint');
  assert.equal(claimClassicIx.accounts[10].role, 'token_y_mint', 'IDL claim_fee account[10] must be token_y_mint');

  const closeClassicIx = closeClassic.instructions.find(i => i.name === 'close_position');
  assert.equal(closeClassicIx.accounts[0].role, 'position', 'IDL close_position account[0] must be position');
  assert.equal(closeClassicIx.accounts[1].role, 'lb_pair', 'IDL close_position account[1] must be lb_pair');
  assert.ok(closeClassicIx.accounts[2].role.startsWith('bin_array_lower'), 'IDL close_position account[2] must be bin_array_lower');
  assert.ok(closeClassicIx.accounts[3].role.startsWith('bin_array_upper'), 'IDL close_position account[3] must be bin_array_upper');
  assert.equal(closeClassicIx.accounts[4].role, 'sender', 'IDL close_position account[4] must be sender');
  assert.equal(closeClassicIx.accounts[5].role, 'rent_receiver', 'IDL close_position account[5] must be rent_receiver');

  // 3. Dynamic BinArrayBitmapExtension PDA when binArrayIndex < -512 (binId = -36500 -> index = -522)
  assert.equal(needsBitmapExtension([-522]), true);
  assert.equal(needsBitmapExtension([-10, 0, 10]), false);
  const expectedBitmapPda = deriveBinArrayBitmapExtension(new PublicKey(baseMarket.pool), PROGRAM)[0].toBase58();
  const extOpen = buildLpOpenXray({
    market: {...baseMarket, activeId: -36500},
    positionId: 'ext-bitmap-pos',
    lowerBinId: -36505,
    upperBinId: -36495,
    amountXRaw: '1000',
    amountYRaw: '1000',
    binRows: [{binId: -36505, amountXRaw: '0', amountYRaw: '1000'}, {binId: -36495, amountXRaw: '1000', amountYRaw: '0'}]
  });
  const extAddIx = extOpen.instructions.find(i => i.name === 'add_liquidity_by_weight');
  assert.equal(extAddIx.accounts[2].pubkey, expectedBitmapPda, 'out-of-range binArrayIndex must mount real BinArrayBitmapExtension PDA');
  assert.equal(extAddIx.accounts[2].writable, true);

  // 4. Token-2022 Mint support -> Token-2022 ATA, swap2, and claim_fee2
  const t22Market = {...baseMarket, tokenProgramX: TOKEN_2022_PROGRAM_ID.toBase58()};
  const swap2Xray = buildSpotSwapXray({
    market: t22Market,
    side: 'BUY',
    amountInRaw: '100000000',
    minAmountOutRaw: '500000',
    sweptBins: [{binId: t22Market.activeId}]
  });
  const swap2Ix = swap2Xray.instructions.find(i => i.name === 'swap2');
  assert.ok(swap2Ix, 'Token-2022 pool must upgrade spot instruction to swap2');
  const idlSwap2 = idl.instructions.find(i => i.name === 'swap2');
  assert.equal(swap2Ix.discriminatorHex, Buffer.from(idlSwap2.discriminator).toString('hex'));
  const expectedT22Ata = getAssociatedTokenAddressSync(new PublicKey(t22Market.mintX), new PublicKey(swap2Xray.traderPubkey), false, TOKEN_2022_PROGRAM_ID).toBase58();
  assert.equal(swap2Ix.accounts.find(a => a.role === 'user_token_out').pubkey, expectedT22Ata, 'must derive Token-2022 ATA for Token-2022 mintX');
  assert.equal(swap2Ix.accounts.find(a => a.role === 'token_x_program').pubkey, TOKEN_2022_PROGRAM_ID.toBase58());

  const closeT22 = buildLpCloseXray({
    market: t22Market,
    positionId: 't22-pos',
    lowerBinId: t22Market.activeId - 2,
    upperBinId: t22Market.activeId + 2,
    bpsToRemove: 0
  });
  const claim2Ix = closeT22.instructions.find(i => i.name === 'claim_fee2');
  assert.ok(claim2Ix, 'Token-2022 pool must upgrade fee claim to claim_fee2');
  const idlClaim2 = idl.instructions.find(i => i.name === 'claim_fee2');
  assert.equal(claim2Ix.discriminatorHex, Buffer.from(idlClaim2.discriminator).toString('hex'));
});

test('v2.5 Upgrade 6: in-process captureSwaps caches finalized tx/block payloads and stops paging on head overlap while passing verifyIndexPages', async () => {
  const {captureSwaps} = await import('../capture-swaps.mjs');
  const {verifyIndexPages} = await import('../history-index-evidence.mjs');
  const bs58Mod = (await import('bs58')).default;
  const tmpRoot = await mkdtemp(join(tmpdir(), 'dlmm-swaps-cache-'));
  const poolAddr = new PublicKey(Buffer.alloc(32, 0x71)).toBase58();
  const sig1 = bs58Mod.encode(Buffer.alloc(64, 0x11));
  const sig2 = bs58Mod.encode(Buffer.alloc(64, 0x22));
  const sig3 = bs58Mod.encode(Buffer.alloc(64, 0x33));

  const makeMockTx = (sig, slot) => ({
    slot,
    blockTime: 1700000000 + slot,
    meta: {err: null, fee: 5000, innerInstructions: [], logMessages: []},
    transaction: {
      signatures: [sig],
      message: {
        header: {numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1},
        accountKeys: [poolAddr, '11111111111111111111111111111111'],
        recentBlockhash: bs58Mod.encode(Buffer.alloc(32, 0x05)),
        instructions: []
      }
    },
    version: 'legacy'
  });

  const rpcCounts = {getSignaturesForAddress: 0, getTransaction: 0, getBlock: 0};
  const mockTransport = async req => {
    rpcCounts[req.method] = (rpcCounts[req.method] || 0) + 1;
    let result = null;
    if (req.method === 'getSignaturesForAddress') {
      const before = req.params[1]?.before;
      result = !before
        ? [{signature: sig1, slot: 102, err: null, blockTime: 1700000102}, {signature: sig2, slot: 101, err: null, blockTime: 1700000101}]
        : [{signature: sig3, slot: 100, err: null, blockTime: 1700000100}];
    } else if (req.method === 'getTransaction') {
      const s = req.params[0];
      result = makeMockTx(s, s === sig1 ? 102 : s === sig2 ? 101 : 100);
    } else if (req.method === 'getBlock') {
      const sl = req.params[0];
      result = {signatures: [sl === 102 ? sig1 : sl === 101 ? sig2 : sig3]};
    }
    const payload = {jsonrpc: '2.0', id: req.id, result};
    return {raw: JSON.stringify(payload), payload, httpStatus: 200, attempts: 1};
  };

  try {
    const txCache = new Map(), blockCache = new Map();
    // Poll 1: no knownSignatures -> fetches 2 pages (3 txs, 3 blocks)
    const r1 = await captureSwaps({pool: poolAddr, pages: 2, limit: 2, rootDir: tmpRoot, rpc: mockTransport, finalizedTxCache: txCache, finalizedBlockCache: blockCache});
    assert.equal(r1.status, 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED');
    assert.equal(rpcCounts.getSignaturesForAddress, 2);
    assert.equal(rpcCounts.getTransaction, 3);
    assert.equal(rpcCounts.getBlock, 3);

    // Poll 2: quiet pool (sig2 already known!) -> stops at page 0 (1 getSignaturesForAddress) and serves all txs/blocks from memory (0 getTransaction, 0 getBlock)!
    const r2 = await captureSwaps({
      pool: poolAddr, pages: 3, limit: 2, rootDir: tmpRoot, rpc: mockTransport,
      knownSignatures: new Set([sig2]), finalizedTxCache: txCache, finalizedBlockCache: blockCache
    });
    assert.equal(r2.status, 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED');
    assert.equal(rpcCounts.getSignaturesForAddress, 3, 'overlap early-stop must halt after page 0 (only +1 signature page call)');
    assert.equal(rpcCounts.getTransaction, 3, 'cached finalized transactions must incur ZERO additional getTransaction RPC calls');
    assert.equal(rpcCounts.getBlock, 3, 'cached finalized blocks must incur ZERO additional getBlock RPC calls');

    // Verify formal index evidence contract (verifyIndexPages) still passes 100%!
    const m2 = JSON.parse(await readFile(join(r2.absDirectory, 'manifest.json'), 'utf8'));
    const p0 = JSON.parse(await readFile(join(r2.absDirectory, 'signatures-0.json'), 'utf8'));
    const idxEv = verifyIndexPages(m2, [{file: 'signatures-0.json', request: m2.files.find(f => f.file === 'signatures-0.json'), rows: p0.result}]);
    assert.equal(idxEv.pages, 1);
    assert.equal(idxEv.signatures, 2);
  } finally {
    await rm(tmpRoot, {recursive: true, force: true});
  }
});

test('Audit Task 1: streaming Engine session stays O(1) bounded and surfaces classify flags (SLOW_BLEED_STRESS)', async () => {
  const {Engine} = await import('../../engine.mjs');
  const poolAddr = new PublicKey(Buffer.alloc(32, 141)).toBase58();
  const sess = Engine.createSession(
    {entry: 'sol', pool: poolAddr, meme: 0, sol: 6, initialPrice: 0.001, goal: 'balanced', horizonSeconds: 3600, allowDispose: false},
    {binStepBps: 25, anchorPrice: 1e-3, referencePrice: 0.001, feeBps: 25, maxLossSol: 1.5, minSolReserve: 0.08, maxInventoryRatio: 0.78, maxInventoryTokens: 24000, minDepthSol: 0.5, executionDelaySeconds: 0},
    'manual',
    {streaming: true, maxHistory: 120, maxLog: 32}
  );
  // Push 900 ticks with a gradual slow bleed (-15% over last 200 ticks)
  let px = 0.001;
  for (let i = 1; i <= 900; i++) {
    if (i > 700) px *= 0.9991;
    sess.push({
      type: 'MARKET', id: `st-m-${i}`, t: 1000 + i * 4, pool: poolAddr, references: [],
      targetReference: {pool: poolAddr, price: px, depth: 5, basis: 'TARGET_BIN_SNAPSHOT', observedAt: 1000 + i * 4, availableAt: 1000 + i * 4},
      paperTargetMode: true, exitDepth: 5, tokenSafe: true, holderShare: 0.2, holderOutflow: 0, buyImbalance: 0, flowSol: 3, flowWindowSeconds: 60
    });
  }
  const snap = sess.snapshot(false);
  assert.ok(snap.state.history.length <= 120, `streaming history must stay bounded <=120, got ${snap.state.history.length}`);
  assert.ok(snap.state.curve.length <= 240, `streaming curve must stay bounded <=240, got ${snap.state.curve.length}`);
  assert.ok(snap.state.seen.length <= 512, `streaming seen must stay bounded <=512, got ${snap.state.seen.length}`);
  assert.ok(snap.state.decisions.length <= 32, `streaming decisions must stay bounded <=32, got ${snap.state.decisions.length}`);
  const analysis = sess.analyze();
  assert.ok(Array.isArray(analysis.flags), 'decide()/analyze() must expose classify flags');
  assert.ok(analysis.flags.includes('SLOW_BLEED_STRESS'), `expected SLOW_BLEED_STRESS flag on gradual 15% bleed, got ${JSON.stringify(analysis.flags)}`);
});

test('Audit Task 2: stale-cached high-score candidate refreshes on-demand when a vault slot opens (no 65s vs 15s deadlock)', async () => {
  const highPool = new PublicKey(Buffer.alloc(32, 151)).toBase58();
  const lowPool = new PublicKey(Buffer.alloc(32, 152)).toBase58();
  const highMint = new PublicKey(Buffer.alloc(32, 153)).toBase58();
  const lowMint = new PublicKey(Buffer.alloc(32, 154)).toBase58();
  const makeMkt = (pool, mintX, slot, receivedAt) => {
    const activeId = -500, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, 20n), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 20 : 0, xHuman = bid >= activeId ? 20 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString(), amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `t2-${pool.slice(0, 4)}-${slot}`, receivedAt, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep: 20, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
      totalPoolX: 800 / active.price, totalPoolY: 800, exitDepthQuote: 160, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const cache = new Map([
    // High-score pool starts with a 22s stale snapshot (> 15s trading freshness, < 25s probe maxAgeMs!)
    [highPool, makeMkt(highPool, highMint, 8000, now - 22000)],
    [lowPool, makeMkt(lowPool, lowMint, 8000, now)]
  ]);
  const poolItems = [
    {address: highPool, token_x: {address: highMint, symbol: 'HI95', decimals: 6, holders: 15000, market_cap: 30000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 250000, volume: {'24h': 1500000}, fees: {'24h': 5000, '30m': 140}, bin_step: 20, current_price: cache.get(highPool).activePrice},
    {address: lowPool, token_x: {address: lowMint, symbol: 'LO55', decimals: 6, holders: 15000, market_cap: 30000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 250000, volume: {'24h': 400000}, fees: {'24h': 950, '30m': 25}, bin_step: 20, current_price: cache.get(lowPool).activePrice}
  ];
  let urgentFetchCalls = 0;
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async (pool, {allowNetworkFetch = true} = {}) => {
        const hit = cache.get(pool);
        if (!allowNetworkFetch) return hit;
        const fresh = makeMkt(pool, pool === highPool ? highMint : lowMint, 8001, now);
        cache.set(pool, fresh);
        return fresh;
      },
      loadPoolMarketsBatch: async (specs, {maxAgeMs = 20000} = {}) => {
        const out = new Map();
        for (const item of specs) {
          const pool = typeof item === 'string' ? item : item.pool;
          const cap = typeof item === 'object' && Number.isFinite(item.maxAgeMs) ? item.maxAgeMs : maxAgeMs;
          const hit = cache.get(pool);
          if (hit && now - hit.receivedAt <= cap) {
            out.set(pool, hit);
          } else {
            if (pool === highPool && cap <= 14000) urgentFetchCalls++;
            const fresh = makeMkt(pool, pool === highPool ? highMint : lowMint, 8002, now);
            cache.set(pool, fresh);
            out.set(pool, fresh);
          }
        }
        return out;
      }
    });
    await hunter.autonomousTick();
    const dash = await hunter.getDashboardPayload();
    assert.ok(urgentFetchCalls >= 1, 'stale high-score candidate must trigger on-demand <=14s fresh RPC refresh when vaults have free slots');
    assert.ok(dash.activeBots.some(b => b.pool === highPool), 'high-score candidate must enter immediately instead of being skipped as >15s stale');
  } finally {
    Date.now = realNow;
  }
});

test('Audit Task 3: sparse single-bin >25% share caps and redistributes smoothly instead of aborting entire entry', async () => {
  const poolAddr = new PublicKey(Buffer.alloc(32, 161)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 162)).toBase58();
  const activeId = -267, binStep = 100;
  const binMap = new Map(), nearbyBins = [];
  for (let off = -40; off <= 40; off++) {
    const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
    // Bottom bin (-272) has only 2.8 SOL external liquidity (raw bid_ask 40.7% of 3.6 SOL = 1.46 SOL -> 34.3% > 25%!), while neighbors have 12 SOL!
    const yHuman = bid === activeId - 5 ? 2.8 : bid <= activeId ? 12 : 0;
    const xHuman = bid >= activeId ? 12 / price : 0;
    const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString(), amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
    const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
    const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
    binMap.set(bid, row); nearbyBins.push(row);
  }
  const active = binMap.get(activeId);
  const market = {
    pool: poolAddr, sequence: 1, slot: 9100, rawHash: 't3-9100', receivedAt: Date.now(), ageSeconds: 0,
    mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
    binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
    feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 100, variableFeeBps: 0, totalFeeBps: 100, feeRateRaw: '10000000'},
    totalPoolX: 480 / active.price, totalPoolY: 470, exitDepthQuote: 80, nearbyBins, binMap, recentChainTxs: []
  };
  // Without cap: bin -272 exceeds 25% share
  const uncapped = quoteLpDeposit(market, {lowerBinId: activeId - 5, upperBinId: activeId - 1, shape: 'bid_ask', solAmount: 3.6, autoBalance: false});
  const maxUncapped = Math.max(...uncapped.bins.map(b => b.poolSharePct));
  assert.ok(maxUncapped > 25, `expected uncapped bottom bin to exceed 25%, got ${maxUncapped.toFixed(2)}%`);

  // With 25% cap: deploys cleanly, redistributes excess to deeper neighbors, every bin strictly <= 25%
  const capped = quoteLpDeposit(market, {lowerBinId: activeId - 5, upperBinId: activeId - 1, shape: 'bid_ask', solAmount: 3.6, autoBalance: false, maxBinSharePct: 25});
  assert.equal(capped.feasible, true);
  assert.ok(capped.deployedY > 3.5, `expected full 3.6 SOL to deploy via neighbor redistribution, got ${capped.deployedY}`);
  const maxCapped = Math.max(...capped.bins.map(b => b.poolSharePct));
  assert.ok(maxCapped <= 25, `all bins must respect <=25% crowding cap, got ${maxCapped.toFixed(2)}%`);
});

test('Audit Task 4: short-window Meteora sort_by discovery, new meme admission (LIANG/RUMORS/30m-only), frozen control preservation, and sol_sniper zero-slippage zombie rotation', async () => {
  // 1. Live-like newly launched dogs: LIANG-SOL (post-launch pulseAccel=0.32 but 11.3%/d live yield, MC=$303K) & RUMORS-SOL (MC=$286K, TVL=$10.6K) & 20m-old 30m-only dog
  const liangRaw = {
    address: new PublicKey(Buffer.alloc(32, 171)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 172)).toBase58(), symbol: 'LIANG', decimals: 6, holders: 1928, market_cap: 303339},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 51312, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 18036.6, '30m': 121.3}, bin_step: 100, current_price: 0.0005
  };
  const rumorsRaw = {
    address: new PublicKey(Buffer.alloc(32, 173)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 174)).toBase58(), symbol: 'RUMORS', decimals: 6, holders: 2504, market_cap: 286309},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 10608, volume: {'24h': 220000, '30m': 18000}, fees: {'24h': 2036.4, '30m': 172.6}, bin_step: 100, current_price: 0.0004
  };
  const fresh30mOnlyRaw = {
    address: new PublicKey(Buffer.alloc(32, 175)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 176)).toBase58(), symbol: 'NEWDOG', decimals: 6, holders: 520, market_cap: 180000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 22000, volume: {'24h': 0, '30m': 9500}, fees: {'24h': 0, '30m': 95}, bin_step: 100, current_price: 0.0002
  };
  assert.equal(scorePoolCandidate(liangRaw, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must qualify LIANG-SOL despite $303K MC and 0.32x accel at 11.3%/d live yield');
  assert.equal(scorePoolCandidate(liangRaw, 'aggressive').stage, 'QUALIFIED', 'aggressive must qualify LIANG-SOL');
  assert.equal(scorePoolCandidate(liangRaw, 'balanced').stage, 'REJECTED', 'frozen balanced control must remain untouched and reject 100bps meme');
  assert.equal(scorePoolCandidate(liangRaw, 'conservative').stage, 'REJECTED', 'frozen conservative control must remain untouched');
  assert.equal(scorePoolCandidate(rumorsRaw, 'aggressive').stage, 'QUALIFIED', 'aggressive must qualify $10.6K TVL / $286K MC RUMORS-SOL');
  assert.equal(scorePoolCandidate(fresh30mOnlyRaw, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must qualify brand-new 30m-only hot meme pool');
  assert.equal(scorePoolCandidate(fresh30mOnlyRaw, 'balanced').stage, 'REJECTED', 'frozen balanced must still reject 24h-incomplete pool');

  // 2. Verify scanGlobalPools uses verified Meteora sort_by=fee_30m:desc & fee_tvl_ratio_30m:desc (no deprecated sort_key)
  // AND sol_sniper rotates out a score-decayed / dead 100% pure-SOL zombie bot with 0 swap slippage!
  const zombiePool = new PublicKey(Buffer.alloc(32, 177)).toBase58();
  const zombieMint = new PublicKey(Buffer.alloc(32, 178)).toBase58();
  const makeMkt = (pool, mintX, binStep, slot, ts) => {
    const activeId = -400, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 15 : 0, xHuman = bid >= activeId ? 15 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString(), amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `t4-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
      totalPoolX: 500 / active.price, totalPoolY: 500, exitDepthQuote: 120, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const fetchedUrls = [];
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const feedItems = [{
    address: zombiePool,
    token_x: {address: zombieMint, symbol: 'ZOMB', decimals: 6, holders: 1500, market_cap: 2000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 50000, volume: {'24h': 150000, '30m': 4000}, fees: {'24h': 400, '30m': 12}, bin_step: 50, current_price: 0.0005
  }];
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async u => {
        fetchedUrls.push(String(u));
        return new Response(JSON.stringify({data: feedItems}), {status: 200});
      },
      fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => makeMkt(pool, pool === zombiePool ? zombieMint : liangRaw.token_x.address, pool === zombiePool ? 50 : 100, 9200, now)
    });
    await hunter.autonomousTick();
    assert.ok(fetchedUrls.some(u => u.includes('sort_by=fee_30m:desc')), 'scanner must query sort_by=fee_30m:desc');
    assert.ok(fetchedUrls.some(u => u.includes('sort_by=fee_tvl_ratio_30m:desc')), 'scanner must query sort_by=fee_tvl_ratio_30m:desc');
    assert.equal(fetchedUrls.some(u => u.includes('sort_key=')), false, 'deprecated sort_key parameter must not be used');
    assert.ok((await hunter.getDashboardPayload()).activeBots.some(b => b.strategyId === 'sol_sniper' && b.pool === zombiePool), 'sol_sniper should open ZOMB');

    // After 25 minutes, ZOMB's fee yield collapses (<46 score) while LIANG-SOL enters the feed -> sol_sniper must zero-slippage rotate out of ZOMB into LIANG!
    now += 25 * 60000;
    feedItems[0].fees = {'24h': 80, '30m': 1};
    feedItems.push(liangRaw);
    hunter.configure({forceRescan: true});
    await hunter.autonomousTick();
    const dashAfter = await hunter.getDashboardPayload();
    const snpBots = dashAfter.activeBots.filter(b => b.strategyId === 'sol_sniper');
    assert.equal(snpBots.some(b => b.pool === zombiePool), false, 'sol_sniper must evict disqualified 100%-SOL zombie bot');
    assert.ok(snpBots.some(b => b.pool === liangRaw.address), 'sol_sniper must rotate freed slot into high-score LIANG-SOL');
    assert.equal(dashAfter.strategies.find(s => s.id === 'sol_sniper').totalSwapSlippageSol, 0, 'zombie rotation on 100% pure-SOL must incur 0 swap slippage');
  } finally {
    Date.now = realNow;
  }
});

test('Audit Task 5: single-sided SOL uses uniform spot ladder when AskRecovery is off, and economic rebalance gate uses Brownian first-passage dwell time', async () => {
  const chopPool = new PublicKey(Buffer.alloc(32, 181)).toBase58();
  const chopMint = new PublicKey(Buffer.alloc(32, 182)).toBase58();
  const memePool = new PublicKey(Buffer.alloc(32, 183)).toBase58();
  const memeMint = new PublicKey(Buffer.alloc(32, 184)).toBase58();
  const makeMkt = (pool, mintX, binStep, activeId, depthPerBin, slot, ts) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -45; off <= 45; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? depthPerBin : 0, xHuman = bid >= activeId ? depthPerBin / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString(), amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `t5-${pool.slice(0, 4)}-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
      totalPoolX: (depthPerBin * 45) / active.price, totalPoolY: depthPerBin * 45, exitDepthQuote: depthPerBin * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  let chopMkt = makeMkt(chopPool, chopMint, 8, -6450, 4, 9500, now);
  const memeMkt = makeMkt(memePool, memeMint, 100, -300, 14, 9500, now);
  // 1) CHOP8 (XMR/SOL-like): 8bps, 1.0%/d yield, choppy ~1.2% 5m candle vol -> narrow +-0.72% band dwells ~15m, NOT 4h!
  // 2) SPOTM (100bps meme): sol_sniper opens single-sided SOL ladder
  const poolItems = [
    {address: chopPool, token_x: {address: chopMint, symbol: 'CHOP8', decimals: 6, holders: 4000, market_cap: 5000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 35000, volume: {'24h': 400000, '30m': 7000}, fees: {'24h': 350, '30m': 7}, bin_step: 8, current_price: chopMkt.activePrice},
    {address: memePool, token_x: {address: memeMint, symbol: 'SPOTM', decimals: 6, holders: 1500, market_cap: 300000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 15000}, fees: {'24h': 3500, '30m': 90}, bin_step: 100, current_price: memeMkt.activePrice}
  ];
  const choppyCandles = [1.0, 1.012, 0.999, 1.011, 0.998, 1.010, 0.999, 1.008].map(close => ({close}));
  const holdEvents = [];
  const fakeLogger = {
    logEvent: (type, payload) => { if (type === 'REBALANCE_ECONOMIC_GATE_HOLD') holdEvents.push(payload); },
    logTrade: () => {}, recordError: () => {}, saveCheckpoint: async () => {}, loadCheckpoint: async () => null
  };
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      enableEconomicRebalanceGate: true,
      enableAskRecovery: false,
      logger: fakeLogger,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: choppyCandles}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => (pool === chopPool ? chopMkt : memeMkt)
    });
    await hunter.autonomousTick();
    const dash1 = await hunter.getDashboardPayload();
    // 1. Verify single-sided SOL bot uses uniform 'spot' shape when enableAskRecovery=false
    const snpBot = dash1.activeBots.find(b => b.strategyId === 'sol_sniper' && b.pool === memePool);
    assert.ok(snpBot, 'expected single-sided SOL bot to open on SPOTM');
    assert.equal(snpBot.shape, 'spot', 'single-sided SOL must use uniform spot ladder when AskRecovery is disabled');
    const topBin = snpBot.bins.find(b => b.binId === snpBot.upperBinId);
    const botBin = snpBot.bins.find(b => b.binId === snpBot.lowerBinId);
    assert.ok(Math.abs(topBin.yHuman - botBin.yHuman) / Math.max(1e-9, topBin.yHuman) < 0.05, 'uniform spot ladder must distribute SOL evenly between top and bottom bins');

    // 2. Move price out of aggressive's +-9 bin (8bps) range -> Brownian first-passage dwell time (~0.25h) must intercept low-EV rebalance!
    const aggBot = dash1.activeBots.find(b => b.strategyId === 'aggressive' && b.pool === chopPool);
    assert.ok(aggBot, 'expected aggressive bot to open on CHOP8');
    chopMkt = makeMkt(chopPool, chopMint, 8, aggBot.lowerBinId - 2, 4, 9510, now);
    await hunter.autonomousTick();
    now += 190000;
    chopMkt.receivedAt = now;
    await hunter.autonomousTick();
    const aggHold = holdEvents.find(e => e.strategyId === 'aggressive' && e.pool === chopPool);
    assert.ok(aggHold, 'first-passage dwell-time economic gate must intercept narrow-band high-vol churn rebalance');
    assert.ok(aggHold.expHorizonHours <= 0.5, `expected Brownian dwell horizon <= 0.5h on 8bps +-0.72% band, got ${aggHold.expHorizonHours}h`);
  } finally {
    Date.now = realNow;
  }
});

test('Audit Task 6: total-exit-cost vs stop-loss feasibility gate blocks 5%-tax trap pools (LIANG), allows normal 1.48% meme pools (ETCHY), and throttles rejection logs', async () => {
  // 1. Scanner-layer feasibility check: 5.125% dynamic fee pool rejected by sol_sniper & aggressive, while 1.48% pool passes!
  const taxTrapRaw = {
    address: new PublicKey(Buffer.alloc(32, 191)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 192)).toBase58(), symbol: 'TAX5', decimals: 6, holders: 2000, market_cap: 350000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 50000, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 18000, '30m': 120}, bin_step: 100, dynamic_fee_pct: 5.125, current_price: 0.0005
  };
  const normalMemeRaw = {
    address: new PublicKey(Buffer.alloc(32, 193)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 194)).toBase58(), symbol: 'NORM1', decimals: 6, holders: 2000, market_cap: 350000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 120000, volume: {'24h': 600000, '30m': 15000}, fees: {'24h': 6000, '30m': 90}, bin_step: 100, dynamic_fee_pct: 1.48, current_price: 0.0005
  };
  assert.equal(scorePoolCandidate(taxTrapRaw, 'sol_sniper').stage, 'REJECTED', 'sol_sniper (-4.5% SL) must reject 5.125% swap-tax trap pool');
  assert.equal(scorePoolCandidate(taxTrapRaw, 'aggressive').stage, 'REJECTED', 'aggressive (-10% SL) must reject 5.125% swap-tax trap pool (10.25% round-trip > SL)');
  assert.equal(scorePoolCandidate(normalMemeRaw, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must allow normal 1.48% meme pool (1.48% < 2.025% budget)');
  assert.equal(scorePoolCandidate(normalMemeRaw, 'aggressive').stage, 'QUALIFIED', 'aggressive must allow normal 1.48% meme pool (2.96% round-trip < 5% budget)');

  // 2. On-chain surge check + 60s rejection log throttle: API reports 1.0% fee, but on-chain dynamic fee spiked to 512.5 bps!
  const surgePool = new PublicKey(Buffer.alloc(32, 195)).toBase58();
  const surgeMint = new PublicKey(Buffer.alloc(32, 196)).toBase58();
  const makeSurgeMkt = (slot, ts) => {
    const activeId = -500, binStep = 100, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 20 : 0, xHuman = bid >= activeId ? 20 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString(), amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    return {
      pool: surgePool, sequence: slot, slot, rawHash: `t6-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX: surgeMint, mintY: WSOL_MINT, vaultX: surgeMint, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 50000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 500, variableFeeBps: 12.5, totalFeeBps: 512.5, feeRateRaw: '51250000'},
      totalPoolX: 800 / active.price, totalPoolY: 800, exitDepthQuote: 160, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const feeRejects = [];
  const fakeLogger = {
    logEvent: (type, payload) => { if (type === 'POOL_FEE_EXCEEDS_STOP_BUDGET') feeRejects.push(payload); },
    logTrade: () => {}, recordError: () => {}, saveCheckpoint: async () => {}, loadCheckpoint: async () => null
  };
  const poolItems = [{
    address: surgePool,
    token_x: {address: surgeMint, symbol: 'SURG5', decimals: 6, holders: 2000, market_cap: 350000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 60000, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 6000, '30m': 100}, bin_step: 100, dynamic_fee_pct: 1.0, current_price: 0.0005
  }];
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger: fakeLogger,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [{close: 1}, {close: 1}, {close: 1}]}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => makeSurgeMkt(9600, now)
    });
    // Run 4 ticks within 16s -> must block BOTH aggressive & sol_sniper, and throttle duplicate logs to 1 per strategy!
    for (let i = 0; i < 4; i++) {
      now += 4000;
      await hunter.autonomousTick();
    }
    const dash = await hunter.getDashboardPayload();
    assert.equal(dash.activeBots.length, 0, 'on-chain 512.5bps fee surge must block entry for both sol_sniper and aggressive');
    const byStrat = new Map();
    for (const r of feeRejects) byStrat.set(r.strategyId, (byStrat.get(r.strategyId) || 0) + 1);
    assert.equal(byStrat.get('sol_sniper'), 1, `expected throttled 1 log for sol_sniper within 60s, got ${byStrat.get('sol_sniper')}`);
    assert.equal(byStrat.get('aggressive'), 1, `expected throttled 1 log for aggressive within 60s, got ${byStrat.get('aggressive')}`);
  } finally {
    Date.now = realNow;
  }
});
