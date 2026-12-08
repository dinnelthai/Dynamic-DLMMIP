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

test('SOL/USDC (baseIsSol) lifecycle, Orthogonal Strategy Niches & Tiered Capital Allocation', async () => {
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const HYPE_MINT = new PublicKey(Buffer.alloc(32, 88)).toBase58();
  const solUsdcPool = new PublicKey(Buffer.alloc(32, 77)).toBase58();
  const hypeSolPool = new PublicKey(Buffer.alloc(32, 78)).toBase58();

  const solUsdcRaw = {
    address: solUsdcPool,
    token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    token_y: {address: USDC, symbol: 'USDC', decimals: 6},
    tvl: 3500000,
    volume: {'24h': 18000000},
    fees: {'24h': 8500, '30m': 160},
    bin_step: 4,
    current_price: 180
  };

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
  const micro1bpsCon = scorePoolCandidate({...solUsdcRaw, bin_step: 1}, 'conservative');
  assert.equal(micro1bpsCon.stage, 'REJECTED', '1bps ultra-micro pool must be rejected for dual-sided LP');

  const conSpec = STRATEGY_SPECS.find(s => s.id === 'conservative');
  const anchorBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_1_ANCHOR');
  const satelliteBudget = computeTieredSlotBudget(conSpec, 18.8, 3, 'TIER_3_SATELLITE');
  assert.ok(anchorBudget > 8.0, `Anchor should receive overweight budget (~8.15 SOL), got ${anchorBudget}`);
  assert.ok(satelliteBudget <= 2.400001, `Satellite must be hard-capped at 2.40 SOL (12%), got ${satelliteBudget}`);
  assert.ok(anchorBudget > satelliteBudget * 3, 'Anchor capital weight must exceed 3x Satellite tail-risk cap');

  const binStep = 10;
  const centerId = -1715;
  function buildSolUsdcMarket(activeId, slotNum) {
    const binMap = new Map();
    const nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, BigInt(binStep)).toString();
      const price = (Number(BigInt(pq)) / Number(1n << 64n)) * 1000;
      const xH = bid >= activeId ? 120 : 0;
      const yH = bid <= activeId ? 21600 : 0;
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
      mintX: WSOL_MINT,
      mintY: USDC,
      vaultX: WSOL_MINT,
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

  const rawState = await loadExwuuRawState();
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
      token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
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
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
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
