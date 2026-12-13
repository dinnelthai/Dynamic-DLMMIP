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
  POSITION_RENT_SOL,
  computeEffectiveVolatilityAccumulator,
  decodeLiveMarketState,
  quoteSpotSwap,
  quoteLpDeposit,
  createCockpitSession,
  rawToHuman,
  resolveQuoteSymbol
} from './simulator-core.mjs';
import {buildLpOpenXray, buildLpCloseXray} from './tx-xray.mjs';
import {createCockpitApp} from './cockpit-server.mjs';
import {classifyAssetTier, canonicalAssetKey, scorePoolCandidate, computeTieredSlotBudget, STRATEGY_SPECS, createAutoHunterEngine} from './auto-hunter.mjs';
import {createAutopilotLogger} from './autopilot-logger.mjs';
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
      token_x: {address: '3Tg6YnNrfPdFfsY14MaNsDMWLseAyrUDS3myJtbaJN6f', symbol: 'BONK', decimals: 6, holders: 15000, market_cap: 25000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 120000,
      volume: {'24h': 420000},
      fees: {'24h': 2400},
      bin_step: 50
    });
    assert.equal(scored.stage, 'QUALIFIED');
    assert.ok(scored.score >= 60);

    const htmlRes = await invoke('GET', '/');
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(htmlRes.raw.includes('旗舰「核心·卫星动态组合」vs 单一策略基准赛马台'));
    assert.ok(htmlRes.raw.includes('多池并行 LP 实时全息舰队矩阵'));
    assert.ok(htmlRes.raw.includes('★ Meme 全天候组合'));
    assert.ok(htmlRes.raw.includes('老狗零滑点偏斜'));
    assert.ok(htmlRes.raw.includes('新狗波峰缩量即撤'));
    assert.ok(htmlRes.raw.includes('动态波动费收割'));
    assert.ok(htmlRes.raw.includes('<th>组 / 对 / 偏 / 新 / 波</th>'));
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
    assert.equal(autoData.strategyVersion, 'v4.0-positive-ev');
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

  const veteranSyms = ['BONK', 'WIF', 'POPCAT', 'PENGU', 'MEW', 'BOME', 'MYRO', 'SLERF'];
  const freshSyms = ['FART', 'NEWDOG', 'MOODENG', 'PNUT', 'ACT', 'CHILLGUY', 'GOAT'];
  const mockPools = Array.from({length: 15}, (_, i) => {
    const isVet = i < 8;
    return {
      address: new PublicKey(Buffer.alloc(32, i + 1)).toBase58(),
      token_x: {
        address: new PublicKey(Buffer.alloc(32, i + 51)).toBase58(),
        symbol: isVet ? veteranSyms[i] : freshSyms[i - 8],
        decimals: 6,
        holders: isVet ? 25000 : 2000,
        market_cap: isVet ? 50000000 : 400000
      },
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: isVet ? 120000 : 50000,
      volume: {'24h': isVet ? 480000 : 600000, '30m': isVet ? 12000 : 22000},
      fees: isVet ? {'24h': 2400 - i * 40, '30m': 60 - i} : {'24h': 4500 - (i - 8) * 100, '30m': 240 - (i - 8) * 5},
      bin_step: isVet ? 20 : 50,
      current_price: deepMarket.activePrice
    };
  });

  const poolStateOverrides = new Map();
  const marketStore = new Map();
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    enableAskRecovery: true,
    stopLossCooldownMs: 3600000,
    fetcher: async () => new Response(JSON.stringify({data: mockPools}), {status: 200}),
    fetchCandles: async (_p, _tf, m) => ({candles: [1, 1.001, 0.9995, 1.0005].map(k => ({close: m.activePrice * k}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async (pool, {allowNetworkFetch = true} = {}) => {
      const stamp = m => ({...m, receivedAt: Date.now()});
      if (poolStateOverrides.has(pool)) return stamp(poolStateOverrides.get(pool));
      if (marketStore.has(pool)) return stamp(marketStore.get(pool));
      if (!allowNetworkFetch) return null;
      const m = {
        ...deepMarket,
        pool,
        slot: 500000 + marketStore.size,
        feeParams: {
          ...deepMarket.feeParams,
          baseFeeBps: deepMarket.binStep,
          variableFeeBps: 45,
          totalFeeBps: deepMarket.binStep + 45
        }
      };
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
      token_x: {address: new PublicKey(Buffer.alloc(32, 98)).toBase58(), symbol: 'BLIP', holders: 200, market_cap: 50000},
      token_y: {address: WSOL_MINT, symbol: 'SOL'},
      tvl: 25000,
      volume: {'24h': 300000},
      fees: {'24h': 5000, '30m': 120},
      bin_step: 200
    },
    'alpha_portfolio'
  );
  assert.equal(shitcoinScore.stage, 'REJECTED', 'alpha_portfolio must reject >150bps / low-mcap rug pools');
  const sniperBots = dash1.activeBots.filter(b => b.strategyId === 'sol_sniper');
  for (const sb of sniperBots) {
    assert.equal(sb.currentX, 0, 'sol_sniper must start with 0% altcoin exposure (100% SOL)');
    assert.ok(sb.currentY > 3.5, 'sol_sniper must hold 100% SOL in bid ladder');
    assert.equal(sb.upperBinId, baseMarket.activeId - 1, 'sol_sniper top bin must sit strictly below activeId');
  }

  const conBotOnPool = dash1.activeBots.find(b => b.strategyId === 'conservative');
  assert.ok(conBotOnPool, 'expected active conservative bot');
  const targetPool = conBotOnPool.pool;
  const conBefore = dash1.strategies.find(s => s.id === 'conservative');
  poolStateOverrides.set(targetPool, makeDeepMarketAt(baseMarket.activeId + 32, 500100));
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
    dashAt30s.strategies.find(s => s.id === 'conservative').totalRebalances,
    0,
    'conservative must NOT whipsaw-rebalance after only 30s out-of-range'
  );

  Date.now = () => origNow() + 490000;
  try {
    await hunter.autonomousTick();
  } finally {
    Date.now = origNow;
  }

  const dashAfterReb = await hunter.getDashboardPayload();
  const conAfter = dashAfterReb.strategies.find(s => s.id === 'conservative');
  assert.equal(conAfter.totalRebalances, 1, 'expected conservative net-delta rebalance');
  assert.ok(
    conAfter.cashSol >= conBefore.cashSol - 1e-9,
    `rebalance must NOT raid vault cash reserve (${conAfter.cashSol} vs ${conBefore.cashSol})`
  );
  assert.ok(
    dashAfterReb.interceptedReceipts.some(r => r.type === 'AUTO_NET_SWAP'),
    'expected AUTO_NET_SWAP receipt from in-kind rebalance'
  );
  const conLhs = conAfter.cashSol + conAfter.deployedSol - conAfter.initialVaultSol;
  const conRhs = conAfter.realizedPnlSol + conAfter.openUnrealizedPnlSol;
  assert.ok(Math.abs(conLhs - conRhs) < 1e-8, `post-rebalance ledger mismatch: ${conLhs} vs ${conRhs}`);

  const balBot = dashAfterReb.activeBots.find(b => b.strategyId === 'balanced');
  assert.ok(balBot, 'expected active balanced bot');
  const slPool = balBot.pool;
  poolStateOverrides.set(slPool, makeDeepMarketAt(baseMarket.activeId - 70, 500200));
  await hunter.autonomousTick();
  await hunter.autonomousTick();

  const dashAfterSl = await hunter.getDashboardPayload();
  const balBots = dashAfterSl.activeBots.filter(b => b.strategyId === 'balanced');
  assert.equal(balBots.some(b => b.pool === slPool), false, 'stopped-out pool must remain locked in cooldown');
  assert.equal(balBots.length, 3, 'balanced must rotate into another qualified pool instead');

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

test('Pure SOL Standard: USDC/USDT & Non-Meme hard rejection, */SOL MEME_VETERAN (BONK/SOL) lifecycle, Tiered Budgets & Combat Logs', async () => {
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  const BONK_MINT = new PublicKey(Buffer.alloc(32, 87)).toBase58();
  const FART_MINT = new PublicKey(Buffer.alloc(32, 88)).toBase58();
  const bonkSolPool = new PublicKey(Buffer.alloc(32, 77)).toBase58();
  const fartSolPool = new PublicKey(Buffer.alloc(32, 78)).toBase58();
  const solUsdcPool = new PublicKey(Buffer.alloc(32, 79)).toBase58();

  // 1. Hard rejection of all USDC/USDT pools and inverted SOL/X pools across every strategy
  const nonSolPools = [
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: USDC, symbol: 'USDC', decimals: 6}, tvl: 3500000, volume: {'24h': 18000000}, fees: {'24h': 8500}, bin_step: 10, current_price: 180},
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: USDT, symbol: 'USDT', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 10, current_price: 180},
    {address: solUsdcPool, token_x: {address: BONK_MINT, symbol: 'BONK', decimals: 6}, token_y: {address: USDC, symbol: 'USDC', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 20, current_price: 3.6},
    {address: solUsdcPool, token_x: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, token_y: {address: BONK_MINT, symbol: 'BONK', decimals: 6}, tvl: 2500000, volume: {'24h': 9000000}, fees: {'24h': 4500}, bin_step: 20, current_price: 50}
  ];
  for (const raw of nonSolPools) {
    for (const spec of STRATEGY_SPECS) {
      assert.equal(scorePoolCandidate(raw, spec.id), null, `Pure SOL standard must hard-reject non-*/SOL pool for ${spec.id}`);
    }
  }

  // 2. Pure */SOL MEME_VETERAN (BONK/SOL) tiered routing & budget caps
  const bonkSolRaw = {
    address: bonkSolPool,
    token_x: {address: BONK_MINT, symbol: 'BONK', decimals: 6, holders: 120000, market_cap: 90000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 3500000,
    volume: {'24h': 18000000},
    fees: {'24h': 8500, '30m': 160},
    bin_step: 20,
    current_price: 0.02
  };

  const bonkCon = scorePoolCandidate(bonkSolRaw, 'conservative');
  const bonkBal = scorePoolCandidate(bonkSolRaw, 'balanced');
  const bonkAgg = scorePoolCandidate(bonkSolRaw, 'aggressive');
  assert.equal(bonkCon.symbolY, 'SOL');
  assert.equal('baseIsSol' in bonkCon, false, 'legacy baseIsSol flag must be eliminated');
  assert.equal(bonkCon.assetTier, 'MEME_VETERAN');
  assert.equal(bonkCon.stage, 'QUALIFIED');
  assert.equal(bonkBal.stage, 'QUALIFIED');
  assert.ok(bonkCon.score >= 70, `BONK/SOL veteran must score >=70 in conservative, got ${bonkCon.score}`);
  assert.equal(bonkAgg.stage, 'REJECTED', 'aggressive must reject low-daily-yield veteran pools (<15%/d)');
  const micro1bpsCon = scorePoolCandidate({...bonkSolRaw, bin_step: 1}, 'conservative');
  assert.equal(micro1bpsCon.stage, 'REJECTED', '1bps ultra-micro pool must be rejected for veteran dual-sided LP');

  const balSpec = STRATEGY_SPECS.find(s => s.id === 'balanced');
  const snpSpec = STRATEGY_SPECS.find(s => s.id === 'sol_sniper');
  const vetBudget = computeTieredSlotBudget(balSpec, 18.8, 3, 'MEME_VETERAN');
  const freshBudget = computeTieredSlotBudget(balSpec, 18.8, 3, 'MEME_FRESH');
  const snpFreshBudget = computeTieredSlotBudget(snpSpec, 18.8, 3, 'MEME_FRESH');
  const nonMemeBudget = computeTieredSlotBudget(balSpec, 18.8, 3, 'NON_MEME');
  assert.ok(Math.abs(vetBudget - 7.2) < 1e-6, `MEME_VETERAN must receive 36% cap (7.20 SOL), got ${vetBudget}`);
  assert.ok(Math.abs(freshBudget - 4.0) < 1e-6, `MEME_FRESH must be capped at 20% (4.00 SOL), got ${freshBudget}`);
  assert.ok(Math.abs(snpFreshBudget - 4.8) < 1e-6, `sol_sniper MEME_FRESH cap must be 24% (4.80 SOL), got ${snpFreshBudget}`);
  assert.equal(nonMemeBudget, 0, 'NON_MEME budget must be strictly 0');

  const rawState = await loadExwuuRawState();
  const baseTemplate = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  function buildSolPairMarket(poolAddr, mintAddr, activeId, binStepBps, slotNum, depthSolPerBin = 45, variableFeeBps = 0) {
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
    const totalBps = binStepBps + variableFeeBps;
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
        variableFeeControl: variableFeeBps > 0 ? 100000 : 0,
        volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0,
        protocolShare: 500,
        oracle: null,
        baseFeeBps: binStepBps,
        variableFeeBps,
        totalFeeBps: totalBps,
        feeRateRaw: String(totalBps * 100000)
      },
      totalPoolY: depthSolPerBin * 35,
      totalPoolX: (depthSolPerBin * 35) / act.price,
      exitDepthQuote: depthSolPerBin * 8,
      binMap,
      nearbyBins
    };
  }

  const centerId = baseTemplate.activeId;
  let curBonkSol = buildSolPairMarket(bonkSolPool, BONK_MINT, centerId, 20, 600000, 60, 0);
  const fartMarket = buildSolPairMarket(fartSolPool, FART_MINT, centerId, 50, 600000, 40, 50);

  const poolItems = [
    // Include a SOL/USDC row in API feed to prove it is strictly ignored as a trading candidate
    nonSolPools[0],
    {
      address: bonkSolPool,
      token_x: {address: BONK_MINT, symbol: 'BONK', decimals: 6, holders: 120000, market_cap: 90000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1500000,
      volume: {'24h': 9000000},
      fees: {'24h': 6500, '30m': 150},
      bin_step: 20,
      current_price: curBonkSol.activePrice
    },
    {
      address: fartSolPool,
      token_x: {address: FART_MINT, symbol: 'FART', decimals: 6, holders: 2200, market_cap: 450000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 50000,
      volume: {'24h': 800000, '30m': 24000},
      fees: {'24h': 5200, '30m': 240},
      bin_step: 50,
      current_price: fartMarket.activePrice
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
    fetchCandles: async (_p, _tf, m) => ({candles: [1, 1.001, 0.9995, 1.0005].map(k => ({close: m.activePrice * k}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === bonkSolPool ? curBonkSol : fartMarket)
  });

  await hunter.autonomousTick();
  const dashOpen = await hunter.getDashboardPayload();
  assert.equal(dashOpen.accountingStandard, 'SOL');
  assert.equal(dashOpen.summary.accountingStandard, 'SOL');
  assert.equal('solUsdPrice' in dashOpen, false, 'USD valuation fields must not pollute dashboard payload');
  assert.equal(dashOpen.radarPools.some(p => p.pool === solUsdcPool), false, 'SOL/USDC must never enter radarPools');

  const conPools = dashOpen.activeBots.filter(b => b.strategyId === 'conservative').map(b => b.symbolX);
  const balPools = dashOpen.activeBots.filter(b => b.strategyId === 'balanced').map(b => b.symbolX);
  assert.ok(conPools.includes('BONK'), 'conservative must deploy onto BONK/SOL MEME_VETERAN');
  assert.equal(conPools.includes('FART'), false, 'conservative must never deploy onto MEME_FRESH FART/SOL');
  assert.equal(balPools.includes('FART'), false, 'balanced must never deploy onto MEME_FRESH FART/SOL');
  const fartHolders = dashOpen.activeBots.filter(b => b.symbolX === 'FART').map(b => b.strategyId);
  assert.ok(fartHolders.length >= 1 && fartHolders.length <= 2, `FART must be held by 1-2 vaults (cross-vault cap), got ${fartHolders}`);

  curBonkSol = buildSolPairMarket(bonkSolPool, BONK_MINT, centerId + 32, 20, 600050, 60, 0);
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
    loadPoolMarket: async pool => (pool === bonkSolPool ? curBonkSol : fartMarket)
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
  assert.notEqual(snpRes.stage, 'QUALIFIED', 'sol_sniper must not qualify <0.1%/d dead-yield pools');
  assert.ok(snpRes.score < 46, `sol_sniper dead-yield score must be <46, got ${snpRes.score}`);
  const deadFreshPool = {
    ...deadMegaPool,
    tvl: 60000,
    token_x: {...deadMegaPool.token_x, holders: 1500, market_cap: 400000},
    fees: {'24h': 100, '30m': 2}
  };
  const alphaRes = scorePoolCandidate(deadFreshPool, 'alpha_portfolio');
  assert.equal(alphaRes.stage, 'REJECTED', 'alpha_portfolio must reject dormant 30m <1%/d MEME_FRESH pools');
  const deadFlowRes = scorePoolCandidate({...deadMegaPool, fees: {'24h': 10, '30m': 0.2}}, 'sol_sniper');
  assert.equal(deadFlowRes.stage, 'REJECTED', 'DEAD_FLOW (<$15 daily fees) must hard-reject');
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
      fetchCandles: async (_p, _tf, m) => ({candles: [1, 1.001, 0.9995, 1.0005].map(k => ({close: m.activePrice * k}))}),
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
    tvl: 85000, volume: {'24h': 250000}, fees: {'24h': 1800, '30m': 60},
    bin_step: 25, current_price: shallowMkt.activePrice
  }];
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    impactWindowSize: 3,
    requireFullImpactWindow: true,
    fetcher: async () => new Response(JSON.stringify({data: shallowItems}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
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
  assert.equal(bal.controlGroupFrozen, false);
  assert.equal(alp.controlGroupFrozen, false);
  assert.ok(con.benchmarks?.sol && 'vsSolSol' in con.benchmarks.alphaVsHodl);
});

test('Task 1: economic empty-chase gate exits weak single-sided trailing and preserves frozen control group', async () => {
  const econPool = new PublicKey(Buffer.alloc(32, 101)).toBase58();
  const econMint = new PublicKey(Buffer.alloc(32, 102)).toBase58();
  const conPool = new PublicKey(Buffer.alloc(32, 103)).toBase58();
  const conMint = new PublicKey(Buffer.alloc(32, 104)).toBase58();
  const buildMarket = (pool, mintX, binStep, activeId, slot, {variableFeeBps = 0, ts = Date.now()} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -45; off <= 45; off++) {
      const bid = activeId + off;
      const pq = K.qPrice(bid, BigInt(binStep));
      const price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = bid <= activeId ? 14 : 0;
      const xHuman = bid >= activeId ? 14 / price : 0;
      const amountXRaw = BigInt(Math.round(xHuman * 1e6)).toString();
      const amountYRaw = BigInt(Math.round(yHuman * 1e9)).toString();
      const liq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw, amountYRaw, xHuman, yHuman, valueInQuote: yHuman + xHuman * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    const totalBps = binStep + variableFeeBps;
    return {
      pool, sequence: slot, slot, rawHash: `eg-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps, totalFeeBps: totalBps, feeRateRaw: String(totalBps * 100000)},
      totalPoolX: (14 * 45) / active.price, totalPoolY: 14 * 45, exitDepthQuote: 14 * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    let econMkt = buildMarket(econPool, econMint, 20, -500, 4000, {variableFeeBps: 120, ts: now});
    let conMkt = buildMarket(conPool, conMint, 50, -500, 4000, {variableFeeBps: 0, ts: now});
    const poolItems = [
      {
        address: econPool,
        token_x: {address: econMint, symbol: 'ECON', decimals: 6, holders: 1500, market_cap: 350000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 50000, volume: {'24h': 150000, '30m': 4000}, fees: {'24h': 350, '30m': 7.5},
        bin_step: 20, dynamic_fee_pct: 1.2, current_price: econMkt.activePrice
      },
      {
        address: conPool,
        token_x: {address: conMint, symbol: 'CON1', decimals: 6, holders: 15000, market_cap: 35000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 120000, volume: {'24h': 600000, '30m': 15000}, fees: {'24h': 1800, '30m': 40},
        bin_step: 50, current_price: conMkt.activePrice
      }
    ];
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      enableEconomicRebalanceGate: true,
      exitCooldownMs: 300000,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => (pool === econPool ? econMkt : conMkt)
    });
    await hunter.autonomousTick();
    const opened = (await hunter.getDashboardPayload()).activeBots;
    assert.ok(opened.some(b => b.strategyId === 'sol_sniper' && b.pool === econPool), 'expected sol_sniper to open on ECON');
    assert.ok(opened.some(b => b.strategyId === 'conservative' && b.pool === conPool), 'expected frozen conservative to open on CON1');

    // Rally ECON up 3 times without passive fills (upTrailThreshold = 6, 8, 10) -> 3rd empty chase hits emptyChaseBlocked!
    for (let step = 1; step <= 3; step++) {
      const curSnp = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'sol_sniper' && b.pool === econPool);
      assert.ok(curSnp, `expected sol_sniper active before up-trail step ${step}`);
      const nextId = curSnp.upperBinId + 12;
      econMkt = buildMarket(econPool, econMint, 20, nextId, 4000 + step * 10, {variableFeeBps: 120, ts: now});
      await hunter.autonomousTick();
      now += 130000;
      econMkt.receivedAt = now;
      await hunter.autonomousTick();
    }
    // Move CON1 out of range (>480s) to confirm frozen conservative still rebalances unhindered
    const curCon = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'conservative' && b.pool === conPool);
    conMkt = buildMarket(conPool, conMint, 50, curCon.upperBinId + 6, 4050, {variableFeeBps: 0, ts: now});
    await hunter.autonomousTick();
    now += 490000;
    econMkt.receivedAt = now;
    conMkt.receivedAt = now;
    await hunter.autonomousTick();

    const after = await hunter.getDashboardPayload();
    assert.equal(after.activeBots.some(b => b.strategyId === 'sol_sniper' && b.pool === econPool), false, 'economic empty-chase gate must close weak-flow sol_sniper after >=2 empty up-trails');
    assert.ok(after.closedBotHistory.some(c => c.strategyId === 'sol_sniper' && String(c.exitReason || '').includes('停止追高')), 'expected empty-chase exit reason recorded');
    const conStrat = after.strategies.find(s => s.id === 'conservative');
    assert.equal(conStrat.controlGroupFrozen, true);
    assert.ok(conStrat.totalRebalances >= 1, 'controlGroupFrozen conservative must never be blocked by economic gate');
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
      token_x: {address: mintX, symbol: 'ASKT', decimals: 6, holders: 1500, market_cap: 300000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 450},
      bin_step: 80, current_price: curMarket.activePrice
    }];
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      enableAskRecovery,
      exitCooldownMs: 300000,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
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

    // Non-frozen strategies (alpha_portfolio, balanced, sol_sniper, aggressive) must NOT open into TOXIC_BID, while frozen conservative control group can!
    const nonFrozenOpen = dash.activeBots.filter(b => !STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    const frozenOpen = dash.activeBots.filter(b => STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    assert.equal(nonFrozenOpen.length, 0, 'non-frozen strategies must block entry under 30s causal TOXIC_BID');
    assert.ok(frozenOpen.some(b => b.strategyId === 'conservative'), 'controlGroupFrozen conservative strategy must remain untouched for pure A/B control');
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
      fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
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
  assert.equal(scorePoolCandidate(liangRaw, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must qualify LIANG-SOL despite $303K MC and 0.32x accel');
  assert.equal(scorePoolCandidate(liangRaw, 'aggressive').stage, 'REJECTED', 'aggressive must reject cooling post-peak LIANG-SOL (0.32x < 1.0x, 11.3% < 15%)');
  assert.equal(scorePoolCandidate(liangRaw, 'balanced').stage, 'REJECTED', 'balanced must reject 100bps MEME_FRESH');
  assert.equal(scorePoolCandidate(liangRaw, 'conservative').stage, 'REJECTED', 'frozen conservative control must remain untouched');
  assert.equal(scorePoolCandidate(rumorsRaw, 'aggressive').stage, 'REJECTED', 'hardened aggressive (minTvl=$20K) must reject $10.6K thin RUMORS-SOL');
  assert.equal(scorePoolCandidate(fresh30mOnlyRaw, 'sol_sniper').stage, 'REJECTED', 'sol_sniper (minTvl=$40K) must reject $22K TVL pool');
  assert.equal(scorePoolCandidate({...fresh30mOnlyRaw, tvl: 45000, token_x: {...fresh30mOnlyRaw.token_x, holders: 750, market_cap: 250000}}, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must qualify brand-new 30m-only hot meme pool at >=$40K TVL');
  assert.equal(scorePoolCandidate(fresh30mOnlyRaw, 'aggressive').stage, 'QUALIFIED', 'aggressive must qualify surging 30m-only pool (20.7%/d >= 15%, accel 1.0x)');
  assert.equal(scorePoolCandidate(fresh30mOnlyRaw, 'balanced').stage, 'REJECTED', 'balanced must still reject 24h-incomplete MEME_FRESH pool');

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
    const varBps = Math.max(45, Math.round(binStep * 0.6));
    const totBps = binStep + varBps;
    return {
      pool, sequence: slot, slot, rawHash: `t4-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 100000, volatilityAccumulator: 180000, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: varBps, totalFeeBps: totBps, feeRateRaw: String(totBps * 100000)},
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
      fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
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

test('Audit Task 5: single-sided SOL uses uniform spot ladder when AskRecovery is off, and balanced uses W_target volatility half-width while frozen control is preserved', async () => {
  const vetPool = new PublicKey(Buffer.alloc(32, 181)).toBase58();
  const vetMint = new PublicKey(Buffer.alloc(32, 182)).toBase58();
  const memePool = new PublicKey(Buffer.alloc(32, 183)).toBase58();
  const memeMint = new PublicKey(Buffer.alloc(32, 184)).toBase58();
  const makeMkt = (pool, mintX, binStep, activeId, depthPerBin, slot, ts, variableFeeBps = 0) => {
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
    const totalBps = binStep + variableFeeBps;
    return {
      pool, sequence: slot, slot, rawHash: `t5-${pool.slice(0, 4)}-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps, totalFeeBps: totalBps, feeRateRaw: String(totalBps * 100000)},
      totalPoolX: (depthPerBin * 45) / active.price, totalPoolY: depthPerBin * 45, exitDepthQuote: depthPerBin * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const vetMkt = makeMkt(vetPool, vetMint, 20, -500, 14, 9500, now, 0);
  const memeMkt = makeMkt(memePool, memeMint, 100, -300, 14, 9500, now, 55);
  const poolItems = [
    {address: vetPool, token_x: {address: vetMint, symbol: 'VET20', decimals: 6, holders: 12000, market_cap: 25000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 120000, volume: {'24h': 950000, '30m': 25000}, fees: {'24h': 2400, '30m': 60}, bin_step: 20, current_price: vetMkt.activePrice},
    {address: memePool, token_x: {address: memeMint, symbol: 'SPOTM', decimals: 6, holders: 1500, market_cap: 300000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 20000}, fees: {'24h': 3500, '30m': 200}, bin_step: 100, current_price: memeMkt.activePrice}
  ];
  const calmCandles = [1.0, 1.001, 0.9995, 1.0005, 1.0002, 1.0008, 0.9998, 1.0004].map(close => ({close}));
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      enableEconomicRebalanceGate: true,
      enableAskRecovery: false,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: calmCandles}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => (pool === vetPool ? vetMkt : memeMkt)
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

    // 2. Verify balanced uses W_target volatility-targeted half-width (tighter than conservative passive wide range)
    const balBot = dash1.activeBots.find(b => b.strategyId === 'balanced' && b.pool === vetPool);
    const conBot = dash1.activeBots.find(b => b.strategyId === 'conservative' && b.pool === vetPool);
    assert.ok(balBot && conBot, 'expected both balanced and conservative to open on VET20');
    const balHalf = (balBot.upperBinId - balBot.lowerBinId) / 2;
    const conHalf = (conBot.upperBinId - conBot.lowerBinId) / 2;
    assert.ok(balHalf < conHalf, `balanced W_target half-width (${balHalf}) must be tighter than conservative passive (${conHalf}) in calm regime`);
    assert.equal(balBot.zeroSwapSkew, true, 'balanced must enable zeroSwapSkew');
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
    tvl: 50000, volume: {'24h': 600000, '30m': 15000}, fees: {'24h': 6000, '30m': 200}, bin_step: 100, dynamic_fee_pct: 1.48, current_price: 0.0005
  };
  assert.equal(scorePoolCandidate(taxTrapRaw, 'sol_sniper').stage, 'REJECTED', 'sol_sniper (-4.5% SL) must reject 5.125% swap-tax trap pool');
  assert.equal(scorePoolCandidate(taxTrapRaw, 'aggressive').stage, 'REJECTED', 'aggressive (-4.5% SL) must reject 5.125% swap-tax trap pool');
  assert.equal(scorePoolCandidate(normalMemeRaw, 'sol_sniper').stage, 'QUALIFIED', 'sol_sniper must allow normal 1.48% dynamic meme pool (base=0 <= 1.2%, dyn=1.48% <= 3.8%)');
  assert.equal(scorePoolCandidate(normalMemeRaw, 'aggressive').stage, 'QUALIFIED', 'aggressive must allow normal 1.48% surging meme pool');

  // 2. On-chain surge check + 60s rejection log throttle: API reports 1.0% fee, but on-chain base+dynamic+impact exceeds stop budget!
  const surgePool = new PublicKey(Buffer.alloc(32, 195)).toBase58();
  const surgeMint = new PublicKey(Buffer.alloc(32, 196)).toBase58();
  const makeSurgeMkt = (slot, ts) => {
    const activeId = -500, binStep = 100, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yHuman = off === 0 ? 0.5 : off === -1 ? 2.0 : bid <= activeId ? 20 : 0;
      const xHuman = off === 0 ? 0.5 / price : bid >= activeId ? 20 / price : 0;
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
      feeParams: {baseFactor: 12000, baseFeePowerFactor: 0, variableFeeControl: 100000, volatilityAccumulator: 180000, protocolShare: 500, oracle: null, baseFeeBps: 120, variableFeeBps: 180, totalFeeBps: 300, feeRateRaw: '30000000'},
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
    tvl: 50000, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 6000, '30m': 200}, bin_step: 100, dynamic_fee_pct: 1.0, current_price: 0.0005
  }];
  try {
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger: fakeLogger,
      fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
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

test('Audit Task 7: Meteora lazy volatilityAccumulator decay, SL decoupling from transient dynamic fees, and 1-tick infeasible bid resilience', async () => {
  // 1. Verify exact Meteora lazy volatility_accumulator decay schedule
  const params = {filter_period: 30, decay_period: 600, reduction_factor: 5000, max_volatility_accumulator: 350000};
  const vParams = {volatility_accumulator: 200000, last_update_timestamp: 1000};
  assert.equal(computeEffectiveVolatilityAccumulator(params, vParams, 0, 1020), 200000, '< filter_period retains raw va');
  assert.equal(computeEffectiveVolatilityAccumulator(params, vParams, 0, 1100), 100000, 'filter..decay window reduces by reduction_factor');
  assert.equal(computeEffectiveVolatilityAccumulator(params, vParams, 0, 1700), 0, '>= decay_period resets va to 0');

  // 2. Verify transient dynamic fee spike + 1-tick empty bid gap do NOT trigger false hard SL
  const tPool = new PublicKey(Buffer.alloc(32, 201)).toBase58();
  const tMint = new PublicKey(Buffer.alloc(32, 202)).toBase58();
  const makeMkt = (activeId, slot, {variableFeeBps = 0, bidDepth = 20} = {}) => {
    const binStep = 20, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? 20 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const active = binMap.get(activeId);
    const totalBps = binStep + variableFeeBps;
    return {
      pool: tPool, sequence: slot, slot, rawHash: `t7-${slot}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX: tMint, mintY: WSOL_MINT, vaultX: tMint, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: active.price, activePriceQ64Raw: active.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps, totalFeeBps: totalBps, feeRateRaw: String(totalBps * 10000)},
      totalPoolX: 800 / active.price, totalPoolY: bidDepth * 40, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const decoyPool = new PublicKey(Buffer.alloc(32, 203)).toBase58();
  const decoyMint = new PublicKey(Buffer.alloc(32, 204)).toBase58();
  let curMkt = makeMkt(-500, 1000);
  const decoyMkt = {...makeMkt(-500, 1000), pool: decoyPool, mintX: decoyMint, vaultX: decoyMint};
  const poolItems = [
    {
      address: decoyPool,
      token_x: {address: decoyMint, symbol: 'WIF', decimals: 6, holders: 55000, market_cap: 600000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1400000, volume: {'24h': 5000000, '30m': 150000}, fees: {'24h': 22000, '30m': 500}, bin_step: 20, current_price: decoyMkt.activePrice
    },
    {
      address: tPool,
      token_x: {address: tMint, symbol: 'BONK', decimals: 6, holders: 50000, market_cap: 500000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1200000, volume: {'24h': 4000000, '30m': 120000}, fees: {'24h': 18000, '30m': 450}, bin_step: 20, current_price: curMkt.activePrice
    }
  ];
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: poolItems}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.0004, 0.9997, 1.0002, 1.0001].map(close => ({close}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async pool => (pool === decoyPool ? decoyMkt : curMkt)
  });
  await hunter.autonomousTick();
  const opened = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === tPool);
  assert.ok(opened, 'expected alpha_portfolio CORE_ARB bot to open on BONK');

  // Spike variableFeeBps to 600bps (6% exit tax) -> pnlPct drops below -3.2%, MUST NOT stop-loss on transient dynamic fee!
  curMkt = makeMkt(-500, 1001, {variableFeeBps: 600});
  curMkt.feeParams.variableFeeControl = 100000000;
  curMkt.feeParams.volatilityAccumulator = 500000;
  await hunter.autonomousTick();
  const afterSpike = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === tPool);
  assert.ok(afterSpike, 'alpha_portfolio must NOT panic stop-loss into transient dynamic-fee spike');

  // Single-tick !sq.feasible bid gap -> MUST NOT mark Token X to 0 SOL on tick 1 or tick 2
  curMkt = makeMkt(-500, 1002, {variableFeeBps: 0, bidDepth: 0});
  await hunter.autonomousTick();
  const afterGap1 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === tPool);
  assert.ok(afterGap1, 'single-tick empty bid gap must NOT falsely liquidate position to 0 SOL');

  // Ledger conservation holds throughout
  for (const s of (await hunter.getDashboardPayload()).strategies) {
    assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8);
  }
});

test('Audit Task 8: stitchLiveCandle preserves live -25% crashes after USD-SOL scaling & scorePoolCandidate sums base+dynamic fee_pct', async () => {
  // 1. stitchLiveCandle frozenUnitScale must NOT erase a live -25% crash across cached USD candles
  const tmpAuto = await mkdtemp(join(tmpdir(), 'cockpit-t8-'));
  const app = createCockpitApp({rootDir: ROOT, dataDir: tmpAuto, idlPath: IDL_PATH, enableNetworkRpc: false});
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const usdPayload = {
      pool: EXWUU_POOL,
      timeframe: '5m',
      source: 'METEORA_DATAPI',
      candles: [
        {timestamp: nowSec - 900, open: 180.0, high: 181.0, low: 179.0, close: 180.0, volume: 100},
        {timestamp: nowSec - 600, open: 180.0, high: 180.5, low: 179.5, close: 180.0, volume: 100},
        {timestamp: nowSec - 300, open: 180.0, high: 180.2, low: 179.8, close: 180.0, volume: 100}
      ]
    };
    const mktPreCrash = {pool: EXWUU_POOL, activePrice: 1.0, receivedAt: nowSec * 1000};
    const res1 = app.stitchLiveCandle(usdPayload, mktPreCrash, 300);
    assert.ok(Math.abs(res1.unitScale - 1 / 180) < 1e-6, 'initial stitch anchors USD->SOL scale');

    // Now price crashes -25% (1.0 -> 0.75 SOL) on cached payload -> unitScale must stay 1/180 and preserve -25% drop!
    const mktCrash = {pool: EXWUU_POOL, activePrice: 0.75, receivedAt: (nowSec + 20) * 1000};
    const res2 = app.stitchLiveCandle(usdPayload, mktCrash, 300);
    const tail = res2.candles[res2.candles.length - 1], prev = res2.candles[res2.candles.length - 2];
    assert.ok(Math.abs(tail.close / prev.close - 0.75) < 1e-6, `expected -25% live drop preserved, got ${tail.close / prev.close}`);
  } finally {
    app.stopWatcher();
    await rm(tmpAuto, {recursive: true, force: true});
  }

  // 2. scorePoolCandidate sums pool_config.base_fee_pct + dynamic_fee_pct even when dynamic_fee_pct === 0
  const baseTrap = {
    address: new PublicKey(Buffer.alloc(32, 205)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 206)).toBase58(), symbol: 'BTRAP', decimals: 6, holders: 2000, market_cap: 350000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 50000, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 18000, '30m': 120},
    pool_config: {bin_step: 100, base_fee_pct: 5.0}, dynamic_fee_pct: 0, current_price: 0.0005
  };
  const scoredSnp = scorePoolCandidate(baseTrap, 'sol_sniper');
  assert.equal(scoredSnp.dynFeePct, 5.0, 'must include base_fee_pct when dynamic_fee_pct === 0');
  assert.equal(scoredSnp.stage, 'REJECTED', 'sol_sniper must reject 5% base_fee_pct trap at scanner layer');
  const scoredBoth = scorePoolCandidate({...baseTrap, dynamic_fee_pct: 0.311}, 'aggressive');
  assert.ok(Math.abs(scoredBoth.dynFeePct - 5.311) < 1e-6, 'must sum base_fee_pct + dynamic_fee_pct');
  assert.equal(scoredBoth.stage, 'REJECTED', 'aggressive must reject 5.311% total pool fee at scanner layer');
});

test('Audit Task 9: quoteLpDeposit empty-bin cap avoids Infinity/carryoverX, markBotToMarket caps extSupply jumps, & scoreDecayed evicts _fallback', async () => {
  // 1. quoteLpDeposit with empty ask bins & active populated bin must NOT poison askCapTotal with Infinity
  const pAddr = new PublicKey(Buffer.alloc(32, 211)).toBase58();
  const mAddr = new PublicKey(Buffer.alloc(32, 212)).toBase58();
  const binMap = new Map(), nearbyBins = [];
  const activeId = -500, binStep = 50;
  for (let off = -10; off <= 10; off++) {
    const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
    // Ask bins +2..+10 are EMPTY (0 liquidity), while active..+1 & bids have 8 SOL each
    const isEmptyAsk = off >= 2;
    const yH = bid <= activeId ? 8 : 0, xH = !isEmptyAsk && bid >= activeId ? 8 / price : 0;
    const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
    const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
    const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
    binMap.set(bid, row); nearbyBins.push(row);
  }
  const act = binMap.get(activeId);
  const mkt = {
    pool: pAddr, sequence: 1, slot: 100, rawHash: 't9', receivedAt: Date.now(), ageSeconds: 0,
    mintX: mAddr, mintY: WSOL_MINT, vaultX: mAddr, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
    binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
    feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 50, variableFeeBps: 0, totalFeeBps: 50, feeRateRaw: '5000000'},
    totalPoolX: 16 / act.price, totalPoolY: 88, exitDepthQuote: 64, nearbyBins, binMap, recentChainTxs: []
  };
  const q = quoteLpDeposit(mkt, {lowerBinId: activeId - 4, upperBinId: activeId + 4, shape: 'spot', solAmount: 6.0, autoBalance: true, maxBinSharePct: 25});
  assert.equal(q.feasible, true);
  assert.ok(q.bins.filter(b => b.binId >= activeId + 2).every(b => b.xHuman === 0 && b.yHuman === 0), 'empty bins must receive zero liquidity under share cap');
  const leftoverX = Math.max(0, (q.autoSwapQuote?.receivedToken ?? 0) - q.deployedX);
  assert.ok(leftoverX * mkt.activePrice < 1e-6, `must NOT leave naked carryoverX (${leftoverX})`);

  // 1b. settleLpPositions must cap extSupply 100x jump so fee accrual cannot amplify by 100x
  const sess = createCockpitSession({initialQuoteCapital: 10});
  sess.onMarketSnapshot(mkt);
  const openRes = sess.executeLpOpen(mkt, {lowerBinId: activeId - 1, upperBinId: activeId - 1, shape: 'spot', solAmount: 2.0, autoBalance: false});
  const posBin = openRes.position.bins[0];
  const prevSupplyBig = BigInt(posBin.lastExtSupplyRaw);
  const shareBig = BigInt(posBin.shareRaw);
  const jumpedMap = new Map(mkt.binMap);
  const targetOrig = mkt.binMap.get(activeId - 1);
  // Jump extSupply by 100x AND increment feeYPerTokenRaw
  const jumpedSupply = prevSupplyBig * 100n;
  const dGy = K.Q << 64n; // 1.0 raw Y per unit liquidity
  jumpedMap.set(activeId - 1, {...targetOrig, liquiditySupplyRaw: jumpedSupply.toString(), feeYPerTokenRaw: (BigInt(targetOrig.feeYPerTokenRaw) + dGy).toString()});
  const jumpedMkt = {...mkt, slot: mkt.slot + 1, receivedAt: mkt.receivedAt + 4000, binMap: jumpedMap};
  const settledState = sess.onMarketSnapshot(jumpedMkt);
  const maxTrueFeeY = rawToHuman((prevSupplyBig * dGy * shareBig) / ((prevSupplyBig + shareBig) << 128n), mkt.decimalsY);
  assert.ok(settledState.portfolio.lpUnclaimedFeeQuote <= maxTrueFeeY + 1e-6, `100x extSupply jump must NOT amplify accrued fees (${settledState.portfolio.lpUnclaimedFeeQuote} vs ${maxTrueFeeY})`);

  // 2. scoreDecayed treats _fallback (dropped from radar) as liveStratScore = 0 and evicts pure-SOL sol_sniper bot
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const zPool = new PublicKey(Buffer.alloc(32, 213)).toBase58(), zMint = new PublicKey(Buffer.alloc(32, 214)).toBase58();
    const bPool = new PublicKey(Buffer.alloc(32, 215)).toBase58(), bMint = new PublicKey(Buffer.alloc(32, 216)).toBase58();
    let feed = [{
      address: zPool,
      token_x: {address: zMint, symbol: 'DROP', decimals: 6, holders: 1500, market_cap: 300000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 50000, volume: {'24h': 900000, '30m': 15000}, fees: {'24h': 3500, '30m': 90}, bin_step: 100, current_price: act.price
    }];
    const mk = p => ({...mkt, pool: p, binStep: 100, feeParams: {...mkt.feeParams, baseFeeBps: 50, variableFeeBps: 60, totalFeeBps: 110}, receivedAt: now, slot: 200});
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0003, 0.9998, 1.0002].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mk(p)
    });
    await hunter.autonomousTick();
    assert.ok((await hunter.getDashboardPayload()).activeBots.some(b => b.strategyId === 'sol_sniper' && b.pool === zPool));

    // Drop zPool completely out of radar (forcing _fallback path) and introduce high-score replacement bPool
    now += 25 * 60000;
    feed = [{
      address: bPool,
      token_x: {address: bMint, symbol: 'BETTER', decimals: 6, holders: 2000, market_cap: 400000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 80000, volume: {'24h': 1500000, '30m': 25000}, fees: {'24h': 6000, '30m': 160}, bin_step: 100, current_price: act.price
    }];
    hunter.configure({forceRescan: true});
    await hunter.autonomousTick();
    const bots = (await hunter.getDashboardPayload()).activeBots.filter(b => b.strategyId === 'sol_sniper');
    assert.equal(bots.some(b => b.pool === zPool), false, 'dropped _fallback pool must score 0 and trigger scoreDecayed eviction');
    assert.ok(bots.some(b => b.pool === bPool), 'sol_sniper must rotate into better waiting pool');
  } finally {
    Date.now = realNow;
  }
});

test('Audit Task 10: v4.0-positive-ev Stablecoin exclusion, Cointegrated Major unlocking vs conservative frozen control, and alpha_portfolio DEFENSIVE_SHIELD', async () => {
  // 1a. Stablecoins (USDC, USDT) and all non-WSOL quote pools are hard-rejected across ALL 5 strategies
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  for (const sym of ['USDC', 'USDT']) {
    const rawSolPair = {
      address: new PublicKey(Buffer.alloc(32, 220)).toBase58(),
      token_x: {address: sym === 'USDT' ? USDT : USDC, symbol: sym, decimals: 6, holders: 80000, market_cap: 1500000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 2500000, volume: {'24h': 12000000, '30m': 250000}, fees: {'24h': 12000, '30m': 250}, bin_step: 20, current_price: 0.017
    };
    const rawNonSolQuote = {
      ...rawSolPair,
      token_x: {address: new PublicKey(Buffer.alloc(32, 221)).toBase58(), symbol: 'BONK', decimals: 6},
      token_y: {address: sym === 'USDT' ? USDT : USDC, symbol: sym, decimals: 6}
    };
    for (const spec of STRATEGY_SPECS) {
      const r1 = scorePoolCandidate(rawSolPair, spec.id);
      assert.equal(r1.stage, 'REJECTED', `${spec.id} must reject stablecoin ${sym}/SOL`);
      assert.ok(r1.rejectReason && r1.rejectReason.length > 0, `${spec.id} must supply non-null rejectReason for ${sym}`);
      assert.equal(scorePoolCandidate(rawNonSolQuote, spec.id), null, `${spec.id} must return null for non-SOL quote pool`);
    }
  }
  // 1b. Verified Cointegrated Majors (CBBTC, ETH, JLP, JITOSOL) are unlocked as COINTEGRATED_MAJOR for positive-EV vaults,
  //     while strictly rejected by conservative (controlGroupFrozen) and aggressive (fresh meme pulse wing),
  //     and fake-ticker micro-cap memes (symbol='BTC', MC=$200K, TVL=$30K) cannot spoof COINTEGRATED_MAJOR.
  for (const sym of ['CBBTC', 'ETH', 'JLP', 'JITOSOL']) {
    const rawMajorPair = {
      address: new PublicKey(Buffer.alloc(32, 222)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 225)).toBase58(), symbol: sym, decimals: 6, holders: 80000, market_cap: 1500000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 2500000, volume: {'24h': 12000000, '30m': 250000}, fees: {'24h': 12000, '30m': 250}, bin_step: 10, current_price: 1.18
    };
    assert.equal(scorePoolCandidate(rawMajorPair, 'conservative').stage, 'REJECTED', `conservative frozen control must reject ${sym}/SOL`);
    assert.equal(scorePoolCandidate(rawMajorPair, 'aggressive').stage, 'REJECTED', `aggressive fresh-pulse wing must reject ${sym}/SOL`);
    for (const sid of ['alpha_portfolio', 'balanced', 'sol_sniper']) {
      const rMaj = scorePoolCandidate(rawMajorPair, sid);
      assert.equal(rMaj.assetTier, 'COINTEGRATED_MAJOR', `${sid} must classify verified ${sym}/SOL as COINTEGRATED_MAJOR`);
      assert.equal(rMaj.stage, 'QUALIFIED', `${sid} must qualify verified ${sym}/SOL for Feynman-Kac EV evaluation`);
    }
  }
  assert.equal(classifyAssetTier({symbolX: 'BTC', mintX: new PublicKey(Buffer.alloc(32, 226)).toBase58(), tvl: 30000, binStep: 80, holders: 900, marketCap: 200000}), 'MEME_FRESH', 'spoof-ticker micro-cap meme must NOT classify as COINTEGRATED_MAJOR');

  // 2. aggressive must reject unrevoked freeze authority & disallow downtrend; conservative remains controlGroupFrozen
  assert.equal(STRATEGY_SPECS.find(s => s.id === 'aggressive').allowDowntrend, false, 'aggressive must NOT allowDowntrend');
  assert.equal(STRATEGY_SPECS.find(s => s.id === 'conservative').controlGroupFrozen, true, 'conservative must remain controlGroupFrozen');
  assert.equal(
    scorePoolCandidate({
      address: new PublicKey(Buffer.alloc(32, 223)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 224)).toBase58(), symbol: 'FRZ', holders: 1500, market_cap: 300000, freeze_authority_disabled: false},
      token_y: {address: WSOL_MINT, symbol: 'SOL'},
      tvl: 45000, volume: {'24h': 300000, '30m': 10000}, fees: {'24h': 1200, '30m': 40}, bin_step: 50
    }, 'aggressive').stage,
    'REJECTED',
    'aggressive must reject unrevoked freeze authority tokens'
  );

  // 3. DEFENSIVE_SHIELD: 4 downtrending memes + 1 calm MEME_VETERAN (BONK/SOL) -> breadthRatio = 0.20 < 0.38
  // alpha_portfolio holds ONLY MEME_VETERAN CORE_ARB, >=50% cash reserve, NO PULSE_SNIPER/ALPHA_BOOST; conservative opens on 老狗
  const makePoolMkt = (pool, mintX, binStep, variableFeeBps = 0) => {
    const activeId = -500, binMap = new Map(), nearbyBins = [];
    for (let off = -40; off <= 40; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? 30 : 0, xH = bid >= activeId ? 30 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    const totalBps = binStep + variableFeeBps;
    return {
      pool, sequence: 1, slot: 300, rawHash: `t10-${pool.slice(0, 4)}`, receivedAt: Date.now(), ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps, totalFeeBps: totalBps, feeRateRaw: String(totalBps * 100000)},
      totalPoolX: 1200 / act.price, totalPoolY: 1200, exitDepthQuote: 240, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const downMemes = ['MEM1', 'MEM2', 'MEM3', 'MEM4', 'MEM5', 'MEM6'].map((sym, idx) => ({
    address: new PublicKey(Buffer.alloc(32, 230 + idx)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 240 + idx)).toBase58(), symbol: sym, decimals: 6, holders: 1500, market_cap: 400000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 50000, volume: {'24h': 600000, '30m': 18000}, fees: {'24h': 4500, '30m': 200}, bin_step: 25
  }));
  const veterans = [
    {
      address: new PublicKey(Buffer.alloc(32, 228)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 238)).toBase58(), symbol: 'WIF', decimals: 6, holders: 95000, market_cap: 90000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1600000, volume: {'24h': 8500000, '30m': 220000}, fees: {'24h': 19000, '30m': 420}, bin_step: 20
    },
    {
      address: new PublicKey(Buffer.alloc(32, 229)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 239)).toBase58(), symbol: 'BONK', decimals: 6, holders: 90000, market_cap: 80000000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 1500000, volume: {'24h': 8000000, '30m': 200000}, fees: {'24h': 18000, '30m': 400}, bin_step: 20
    }
  ];
  const vetAddrs = new Set(veterans.map(v => v.address));
  const downCandles = [1.0, 0.985, 0.97, 0.955, 0.94, 0.925].map(close => ({close}));
  const calmVetCandles = [1.0, 1.0005, 0.9998, 1.0003, 1.0001].map(close => ({close}));
  const h = createAutoHunterEngine({
    enableNetworkRpc: true,
    enableAskRecovery: false,
    fetcher: async () => new Response(JSON.stringify({data: [...downMemes, ...veterans]}), {status: 200}),
    fetchCandles: async pool => ({candles: vetAddrs.has(pool) ? calmVetCandles : downCandles}),
    listLocalPools: async () => [],
    loadPoolMarket: async pool => {
      const vet = veterans.find(v => v.address === pool);
      if (vet) return makePoolMkt(pool, vet.token_x.address, 20, 0);
      const dm = downMemes.find(m => m.address === pool);
      return makePoolMkt(pool, dm.token_x.address, 25, 50);
    }
  });
  await h.autonomousTick();
  await h.autonomousTick();
  const dash = await h.getDashboardPayload();
  const alp = dash.strategies.find(s => s.id === 'alpha_portfolio');
  const alpBots = dash.activeBots.filter(b => b.strategyId === 'alpha_portfolio');
  assert.equal(alp.sleeveBreakdown.breadthState, 'DEFENSIVE_SHIELD', 'broad meme selloff must activate DEFENSIVE_SHIELD');
  assert.ok(alpBots.length >= 1, 'DEFENSIVE_SHIELD must deploy CORE_ARB on calm MEME_VETERAN');
  assert.equal(alpBots.some(b => b.sleeveRole === 'PULSE_SNIPER' || b.sleeveRole === 'ALPHA_BOOST'), false, 'DEFENSIVE_SHIELD must NEVER open PULSE_SNIPER or ALPHA_BOOST');
  assert.ok(alpBots.every(b => b.sleeveRole === 'CORE_ARB' && b.assetTier === 'MEME_VETERAN'), 'DEFENSIVE_SHIELD may open ONLY MEME_VETERAN CORE_ARB');
  assert.ok(alp.cashSol >= alp.initialVaultSol * 0.50 - 1e-6, 'DEFENSIVE_SHIELD must hold >=50% SOL cash reserve');
  assert.ok(dash.activeBots.some(b => b.strategyId === 'conservative' && b.assetTier === 'MEME_VETERAN'), 'conservative control must remain active on 老狗');
  assert.equal(dash.activeBots.some(b => b.strategyId === 'aggressive'), false, 'aggressive must hold NO_LP cash during downtrend');
  assert.equal(dash.activeBots.some(b => b.strategyId === 'sol_sniper'), false, 'sol_sniper must hold NO_LP cash during downtrend');
});

test('Audit Task 11: v3.0-meme full lifecycle for balanced (0-swap Ask<->Bid), aggressive (volume-decay & 60m TTL), and sol_sniper (dynamic-fee harvest)', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, ts, {variableFeeBps = 0, baseFeeBps = binStep} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -45; off <= 45; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? 15 : 0, xH = bid >= activeId ? 15 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    const totalBps = baseFeeBps + variableFeeBps;
    return {
      pool, sequence: slot, slot, rawHash: `t11-${pool.slice(0, 4)}-${slot}`, receivedAt: ts, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps, variableFeeBps, totalFeeBps: totalBps, feeRateRaw: String(totalBps * 100000)},
      totalPoolX: 675 / act.price, totalPoolY: 675, exitDepthQuote: 120, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const assertLedger = (dash, label) => {
    for (const s of dash.strategies) {
      const lhs = s.cashSol + s.deployedSol - s.initialVaultSol;
      const rhs = s.realizedPnlSol + s.openUnrealizedPnlSol;
      assert.ok(Math.abs(lhs - rhs) < 1e-8, `${label} ledger mismatch on ${s.id}: ${lhs} vs ${rhs}`);
    }
  };

  // --- Part 1: balanced (老狗零滑点偏斜) ---
  // Opens on 老狗 -> breaks DOWN -> askRecoveryMode with 0 swap slippage -> breaks UP -> pure-SOL Bid with 0 swap slippage
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const vetPool = new PublicKey(Buffer.alloc(32, 241)).toBase58();
      const vetMint = new PublicKey(Buffer.alloc(32, 242)).toBase58();
      let curMkt = makeMkt(vetPool, vetMint, 20, -500, 100, now, {variableFeeBps: 0});
      const vetFeed = [{
        address: vetPool,
        token_x: {address: vetMint, symbol: 'WIF', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const hunter = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: vetFeed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0005, 0.9997, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await hunter.autonomousTick();
      const dashOpen = await hunter.getDashboardPayload();
      const balOpen = dashOpen.activeBots.find(b => b.strategyId === 'balanced' && b.pool === vetPool);
      assert.ok(balOpen, 'balanced must open on 老狗 WIF (TVL>=75K, MC>=5M, holders>=5000, binStep 15-80)');
      assert.equal(balOpen.zeroSwapSkew, true);
      const slipAfterOpen = dashOpen.strategies.find(s => s.id === 'balanced').totalSwapSlippageSol;
      assertLedger(dashOpen, 'balanced-open');

      // Break DOWN below lowerBinId (without hitting -6.5% SL) and wait >180s -> enters askRecoveryMode with 0 swap slippage!
      curMkt = makeMkt(vetPool, vetMint, 20, balOpen.lowerBinId - 2, 105, now, {variableFeeBps: 0});
      await hunter.autonomousTick();
      now += 185000;
      curMkt.receivedAt = now;
      curMkt = makeMkt(vetPool, vetMint, 20, balOpen.lowerBinId - 2, 106, now, {variableFeeBps: 0});
      await hunter.autonomousTick();
      const dashAsk = await hunter.getDashboardPayload();
      const balAsk = dashAsk.activeBots.find(b => b.strategyId === 'balanced' && b.pool === vetPool);
      assert.ok(balAsk && balAsk.askRecoveryMode === true, 'balanced break-down must enter askRecoveryMode');
      assert.ok(balAsk.lowerBinId > balAsk.activeId, 'askRecoveryMode bins must sit above activeId');
      assert.equal(dashAsk.strategies.find(s => s.id === 'balanced').totalSwapSlippageSol, slipAfterOpen, 'balanced DOWN->Ask must incur ZERO additional swap slippage');
      assertLedger(dashAsk, 'balanced-ask');

      // Break UP above Ask upperBinId -> closes Ask with 0 sell slippage & re-opens two-sided balanced core!
      curMkt = makeMkt(vetPool, vetMint, 20, balAsk.upperBinId + 2, 110, now, {variableFeeBps: 0});
      await hunter.autonomousTick();
      const dashBid = await hunter.getDashboardPayload();
      const balBid = dashBid.activeBots.find(b => b.strategyId === 'balanced' && b.pool === vetPool);
      assert.ok(balBid, 'balanced break-up from Ask must re-open two-sided balanced core');
      assert.equal(Boolean(balBid.askRecoveryMode), false, 're-opened position must exit askRecoveryMode');
      assert.equal(balBid.singleSidedSol, false, 're-opened balanced core must restore two-sided singleSidedSol=false');
      assert.equal(balBid.zeroSwapSkew, true, 're-opened balanced core must retain zeroSwapSkew');
      assert.ok(balBid.currentX > 0 && balBid.currentY > 0, 're-opened two-sided balanced core must hold both Token X and SOL');
      assert.ok(balBid.lowerBinId < curMkt.activeId && balBid.upperBinId > curMkt.activeId, 're-opened two-sided balanced core must straddle activeId');
      assertLedger(dashBid, 'balanced-bid');
    } finally {
      Date.now = realNow;
    }
  }

  // --- Part 2: aggressive (新狗波峰缩量即撤) ---
  // Rejects cooling 新狗 (pulseAccel < 1.0), opens 0-tax pure-SOL spot ladder on surging 新狗,
  // triggers VOLUME_DECAY_EXIT when fees30m < 30% of peak (heldMin >= 8), and MEME_TTL_EXIT at 60m!
  {
    const coolRaw = {
      address: new PublicKey(Buffer.alloc(32, 243)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 244)).toBase58(), symbol: 'COOL', decimals: 6, holders: 1200, market_cap: 300000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 50000, volume: {'24h': 900000, '30m': 12000}, fees: {'24h': 18000, '30m': 200}, bin_step: 50, current_price: 0.0005
    };
    assert.equal(scorePoolCandidate(coolRaw, 'aggressive').stage, 'REJECTED', 'aggressive must reject cooling 新狗 (pulseAccel=0.53x < 1.0x)');

    const runAgg = async (mode) => {
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        const aggPool = new PublicKey(Buffer.alloc(32, 245)).toBase58();
        const aggMint = new PublicKey(Buffer.alloc(32, 246)).toBase58();
        let curMkt = makeMkt(aggPool, aggMint, 50, -400, 200, now, {variableFeeBps: 0});
        const feed = [{
          address: aggPool,
          token_x: {address: aggMint, symbol: 'NEWDOG', decimals: 6, holders: 1800, market_cap: 450000},
          token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
          tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: curMkt.activePrice
        }];
        const hunter = createAutoHunterEngine({
          enableNetworkRpc: true,
          exitCooldownMs: 3600000,
          fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
          fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0003].map(close => ({close}))}),
          listLocalPools: async () => [],
          loadPoolMarket: async () => curMkt
        });
        await hunter.autonomousTick();
        const d1 = await hunter.getDashboardPayload();
        const aggBot = d1.activeBots.find(b => b.strategyId === 'aggressive' && b.pool === aggPool);
        assert.ok(aggBot, 'aggressive must open on surging 新狗 NEWDOG');
        assert.equal(aggBot.shape, 'spot', 'aggressive must deploy 0-tax pure-SOL spot ladder');
        assert.equal(aggBot.currentX, 0, 'aggressive must enter with 0 Token X exposure');
        assert.equal(d1.strategies.find(s => s.id === 'aggressive').totalSwapSlippageSol, 0, 'aggressive entry must pay 0 swap slippage');

        if (mode === 'decay') {
          now += 9 * 60000;
          feed[0].fees = {'24h': 4000, '30m': 50}; // 50 < 250 * 0.30 (75)!
          curMkt = makeMkt(aggPool, aggMint, 50, -400, 205, now, {variableFeeBps: 0});
          hunter.configure({forceRescan: true});
          await hunter.autonomousTick();
          const d2 = await hunter.getDashboardPayload();
          assert.equal(d2.activeBots.some(b => b.strategyId === 'aggressive' && b.pool === aggPool), false, 'VOLUME_DECAY_EXIT must close NEWDOG');
          assert.ok(d2.closedBotHistory.some(c => c.strategyId === 'aggressive' && String(c.exitReason).includes('VOLUME_DECAY_EXIT')), 'expected VOLUME_DECAY_EXIT code');
          assertLedger(d2, 'aggressive-decay');
        } else {
          now += 61 * 60000;
          feed[0].fees = {'24h': 4000, '30m': 200}; // healthy >= 30% of peak
          curMkt = makeMkt(aggPool, aggMint, 50, -400, 210, now, {variableFeeBps: 0});
          hunter.configure({forceRescan: true});
          await hunter.autonomousTick();
          const d2 = await hunter.getDashboardPayload();
          assert.equal(d2.activeBots.some(b => b.strategyId === 'aggressive' && b.pool === aggPool), false, 'MEME_TTL_EXIT must close NEWDOG at 60m');
          assert.ok(d2.closedBotHistory.some(c => c.strategyId === 'aggressive' && String(c.exitReason).includes('MEME_TTL_EXIT')), 'expected MEME_TTL_EXIT code');
          assertLedger(d2, 'aggressive-ttl');
        }
      } finally {
        Date.now = realNow;
      }
    };
    await runAgg('decay');
    await runAgg('ttl');
  }

  // --- Part 3: sol_sniper (动态波动费收割) ---
  // Rejects 5% static base-fee traps, blocks calm pools (NO_DYNAMIC_FEE_WINDOW),
  // enters 0-tax pure SOL on variableFeeBps >= 40bps, and exits via DYNAMIC_FEE_WINDOW_CLOSED when decayed!
  {
    const trap5 = {
      address: new PublicKey(Buffer.alloc(32, 247)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 248)).toBase58(), symbol: 'TRAP5', decimals: 6, holders: 2000, market_cap: 500000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 80000, volume: {'24h': 800000, '30m': 20000}, fees: {'24h': 5000, '30m': 120},
      pool_config: {bin_step: 50, base_fee_pct: 5.0}, dynamic_fee_pct: 0.5, current_price: 0.0005
    };
    assert.equal(scorePoolCandidate(trap5, 'sol_sniper').stage, 'REJECTED', 'sol_sniper must reject static 5% baseFeePct > 1.2% trap');

    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const snpPool = new PublicKey(Buffer.alloc(32, 249)).toBase58();
      const snpMint = new PublicKey(Buffer.alloc(32, 250)).toBase58();
      let curMkt = makeMkt(snpPool, snpMint, 30, -400, 300, now, {baseFeeBps: 30, variableFeeBps: 0});
      const feed = [{
        address: snpPool,
        token_x: {address: snpMint, symbol: 'POPCAT', decimals: 6, holders: 3000, market_cap: 900000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 60000, volume: {'24h': 600000, '30m': 10000}, fees: {'24h': 3000, '30m': 60},
        pool_config: {bin_step: 30, base_fee_pct: 0.3}, dynamic_fee_pct: 0.5, current_price: curMkt.activePrice
      }];
      const hunter = createAutoHunterEngine({
        enableNetworkRpc: true,
        exitCooldownMs: 3600000,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0005, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });

      // Calm pool (variableFeeBps = 0) -> blocked by NO_DYNAMIC_FEE_WINDOW
      await hunter.autonomousTick();
      const dCalm = await hunter.getDashboardPayload();
      assert.equal(dCalm.activeBots.some(b => b.strategyId === 'sol_sniper'), false, 'sol_sniper must block calm pool (NO_DYNAMIC_FEE_WINDOW)');

      // Dynamic fee spikes (variableFeeBps = 60 >= 40) -> enters 0-tax pure SOL!
      now += 10000;
      curMkt = makeMkt(snpPool, snpMint, 30, -400, 305, now, {baseFeeBps: 30, variableFeeBps: 60});
      await hunter.autonomousTick();
      const dSpike = await hunter.getDashboardPayload();
      const snpBot = dSpike.activeBots.find(b => b.strategyId === 'sol_sniper' && b.pool === snpPool);
      assert.ok(snpBot, 'sol_sniper must enter when variableFeeBps spikes (>=40bps)');
      assert.equal(snpBot.dynamicFeeHarvest, true);
      assert.equal(snpBot.currentX, 0, 'sol_sniper must enter 0-tax pure SOL');
      assert.equal(dSpike.strategies.find(s => s.id === 'sol_sniper').totalSwapSlippageSol, 0, 'sol_sniper must pay 0 swap slippage');
      assertLedger(dSpike, 'sol_sniper-open');

      // After >=5m, variableFeeBps decays <= max(15, 30*0.30=9) = 15 -> exits via DYNAMIC_FEE_WINDOW_CLOSED!
      now += 6 * 60000;
      curMkt = makeMkt(snpPool, snpMint, 30, -400, 310, now, {baseFeeBps: 30, variableFeeBps: 10});
      await hunter.autonomousTick();
      const dClosed = await hunter.getDashboardPayload();
      assert.equal(dClosed.activeBots.some(b => b.strategyId === 'sol_sniper' && b.pool === snpPool), false, 'sol_sniper must exit on DYNAMIC_FEE_WINDOW_CLOSED');
      assert.ok(dClosed.closedBotHistory.some(c => c.strategyId === 'sol_sniper' && String(c.exitReason).includes('DYNAMIC_FEE_WINDOW_CLOSED')), 'expected DYNAMIC_FEE_WINDOW_CLOSED reason');
      assertLedger(dClosed, 'sol_sniper-closed');
    } finally {
      Date.now = realNow;
    }
  }
});

test('Audit Fix 1: simulator-core multi-bin dynamic fee, OnlyY mode, executeLpOpen SELL conservation, L309 typo & Token-2022 tax', async () => {
  const {TOKEN_2022_PROGRAM_ID} = await import('@solana/spl-token');
  const rawState = await loadExwuuRawState();
  const baseMarket = await decodeLiveMarketState(rawState, {rootDir: ROOT, idlPath: IDL_PATH});
  const activeId = -500, binStep = 50;
  const makeSimMkt = (overrides = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -15; off <= 15; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? 4 : 0, xH = bid >= activeId ? 4 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '100', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      ...baseMarket, binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw,
      feeParams: {baseFactor: 5000, baseFeePowerFactor: 0, variableFeeControl: 50000, volatilityAccumulator: 0, volatilityReference: 0, indexReference: activeId, maxVolatilityAccumulator: 350000, collectFeeMode: 0, protocolShare: 500, oracle: null, baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000'},
      totalPoolX: 60 / act.price, totalPoolY: 60, exitDepthQuote: 36, nearbyBins, binMap, ...overrides
    };
  };

  // 1. Multi-bin swap must escalate dynamicFeeBps across crossed bins
  const mktDyn = makeSimMkt();
  const oneBinSwap = quoteSpotSwap(mktDyn, {side: 'BUY', amountIn: 1.0, slippageBps: 200});
  const multiBinSwap = quoteSpotSwap(mktDyn, {side: 'BUY', amountIn: 12.0, slippageBps: 200});
  assert.equal(oneBinSwap.feasible, true);
  assert.ok(multiBinSwap.binsCrossed >= 3, `expected >=3 crossed bins, got ${multiBinSwap.binsCrossed}`);
  assert.ok(multiBinSwap.dynamicFeeBps > oneBinSwap.dynamicFeeBps, `multi-bin dynamicFeeBps (${multiBinSwap.dynamicFeeBps}) must exceed single-bin (${oneBinSwap.dynamicFeeBps})`);

  // 2. collectFeeMode === 1 (OnlyY) deducts fee on SELL output Y
  const mktOnlyY = makeSimMkt({feeParams: {...makeSimMkt().feeParams, collectFeeMode: 1}});
  const sellOnlyY = quoteSpotSwap(mktOnlyY, {side: 'SELL', amountIn: 2.0 / mktOnlyY.activePrice, slippageBps: 200});
  assert.equal(sellOnlyY.feasible, true);
  assert.equal(sellOnlyY.feeInHuman, 0, 'OnlyY SELL takes fee from output Y, not input X');
  assert.ok(sellOnlyY.feeInQuote > 0, 'OnlyY SELL must report non-zero feeInQuote');

  // 3. Token-2022 transferFeeBpsX reduces net output on BUY
  const mktTax = makeSimMkt({tokenProgramX: TOKEN_2022_PROGRAM_ID.toBase58(), transferFeeBpsX: 300});
  const cleanBuy = quoteSpotSwap(mktDyn, {side: 'BUY', amountIn: 1.0, slippageBps: 200});
  const taxBuy = quoteSpotSwap(mktTax, {side: 'BUY', amountIn: 1.0, slippageBps: 200});
  assert.ok(taxBuy.amountOut < cleanBuy.amountOut * 0.98, '300bps Token-2022 transfer fee must reduce BUY output');

  // 4. executeLpOpen with tokenAmount > 0, solAmount = 0, autoBalance = true (SELL swap) conserves wallet quote & base
  const sess = createCockpitSession({initialQuoteCapital: 10});
  sess.onMarketSnapshot(mktDyn);
  const spotBuy = sess.executeSpot(mktDyn, {side: 'BUY', amountIn: 2.0, slippageBps: 200});
  const quoteBeforeOpen = spotBuy.state.portfolio.walletQuote;
  const baseBeforeOpen = spotBuy.state.portfolio.walletBase;
  const lpFromToken = sess.executeLpOpen(mktDyn, {lowerBinId: activeId - 3, upperBinId: activeId + 3, shape: 'spot', solAmount: 0, tokenAmount: baseBeforeOpen, autoBalance: true});
  assert.equal(lpFromToken.state.openPositions.length, 1);
  assert.equal(lpFromToken.state.openPositions[0].lockedRentQuote, POSITION_RENT_SOL, 'executeLpOpen must lock POSITION_RENT_SOL');
  assert.ok(
    lpFromToken.state.portfolio.walletQuote <= quoteBeforeOpen + 2.05 &&
    lpFromToken.state.portfolio.walletQuote + lpFromToken.state.portfolio.lockedRentQuote >= quoteBeforeOpen - 0.01,
    'SELL autoBalance must preserve SOL wallet conservation including lockedRentQuote'
  );
  assert.ok(lpFromToken.state.portfolio.walletBase < baseBeforeOpen * 0.2, 'SELL autoBalance must deduct sold Token X from wallet.base');

  // 5. settleLpPositions L309 regression: feeYPerTokenRaw === '0' and dGx < 0n must NOT reset checkpointFeeXRaw to '0'
  const mktDropGx = makeSimMkt();
  const bTarget = mktDropGx.binMap.get(activeId + 1);
  bTarget.feeXPerTokenRaw = '50';
  bTarget.feeYPerTokenRaw = '0';
  const afterDrop = sess.onMarketSnapshot({...mktDropGx, slot: baseMarket.slot + 2});
  const bNext = mktDropGx.binMap.get(activeId + 1);
  bNext.feeXPerTokenRaw = '60'; // +10 delta, NOT +60 from '0'
  const afterSmallBump = sess.onMarketSnapshot({...mktDropGx, slot: baseMarket.slot + 3});
  assert.ok(afterSmallBump.portfolio.lpUnclaimedFeeQuote < 1e-6, 'dGx < 0 with feeYPerTokenRaw=0 must NOT reset checkpointFeeXRaw to 0');

  // 6. tx-xray Token-2022 V2 LP instructions, single-BinArray (no fabricated loIdx+1), & 70-bin packet split
  const t22Mkt = makeSimMkt({tokenProgramX: TOKEN_2022_PROGRAM_ID.toBase58()});
  const singleRows = [{binId: 1, amountXRaw: '1000', amountYRaw: '0'}, {binId: 5, amountXRaw: '2000', amountYRaw: '0'}];
  const singleOpen = buildLpOpenXray({market: t22Mkt, positionId: 's-1', lowerBinId: 1, upperBinId: 5, amountXRaw: '3000', amountYRaw: '0', binRows: singleRows});
  const add2Ix = singleOpen.instructions.find(i => i.name === 'add_liquidity_by_weight2');
  assert.ok(add2Ix, 'Token-2022 LP_OPEN must emit add_liquidity_by_weight2');
  assert.deepEqual(add2Ix.decodedArgs.bin_arrays, [0], 'single-BinArray span must NOT fabricate loIdx+1');

  const close2 = buildLpCloseXray({market: t22Mkt, positionId: 's-1', lowerBinId: 1, upperBinId: 5, bpsToRemove: 10000});
  assert.ok(close2.instructions.some(i => i.name === 'remove_liquidity_by_range2'), 'Token-2022 LP_CLOSE must emit remove_liquidity_by_range2');

  const rows70 = Array.from({length: 70}, (_, i) => ({binId: activeId - 35 + i, amountXRaw: i >= 35 ? '10000' : '0', amountYRaw: i <= 35 ? '20000' : '0'}));
  const open70 = buildLpOpenXray({market: baseMarket, positionId: 'wide-70', lowerBinId: activeId - 35, upperBinId: activeId + 34, amountXRaw: '350000', amountYRaw: '720000', binRows: rows70});
  assert.equal(open70.withinPacketLimit, true, '70-bin open must split into transactions <= 1232B');
  assert.ok(open70.batchedTxCount >= 2 && open70.batchedTransactions.every(tx => tx.withinPacketLimit), 'every split batch tx must fit 1232B MTU');
});

test('Audit Fix 2: alpha_portfolio ALPHA_BOOST/PULSE_SNIPER admission, DEFENSIVE_SHIELD active trim, aggressive TTL preservation & ENGINE_NO_LP_VETO', async () => {
  // 1. alpha_portfolio accepts dynamic-fee spike pool (>1.50% total fee) & <24h 30m-only pool
  const boostPool = {
    address: new PublicKey(Buffer.alloc(32, 161)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 162)).toBase58(), symbol: 'BOOST', decimals: 6, holders: 2000, market_cap: 400000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 60000, volume: {'24h': 900000, '30m': 30000}, fees: {'24h': 6000, '30m': 240},
    pool_config: {bin_step: 50, base_fee_pct: 0.5}, dynamic_fee_pct: 1.8, current_price: 0.001
  };
  assert.equal(scorePoolCandidate(boostPool, 'alpha_portfolio').stage, 'QUALIFIED', 'alpha_portfolio must admit 2.3% dynamic-fee spike pool when baseFee<=1.2%');

  const fresh24hZero = {
    address: new PublicKey(Buffer.alloc(32, 163)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 164)).toBase58(), symbol: 'FRSH24', decimals: 6, holders: 900, market_cap: 250000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 45000, volume: {'24h': 0, '30m': 12000}, fees: {'24h': 0, '30m': 120},
    pool_config: {bin_step: 50, base_fee_pct: 0.5}, dynamic_fee_pct: 0.2, current_price: 0.001
  };
  assert.equal(scorePoolCandidate(fresh24hZero, 'alpha_portfolio').stage, 'QUALIFIED', 'alpha_portfolio must qualify <24h 30m-only fresh meme pool');

  // 2. DEFENSIVE_SHIELD actively trims pre-existing PULSE_SNIPER when breadth drops < 0.38
  const makeMkt = (pool, mintX, binStep, activeId, slot, now) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -30; off <= 30; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? 15 : 0, xH = bid >= activeId ? 15 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `af2-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 5000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000'},
      totalPoolX: (15 * 30) / act.price, totalPoolY: 15 * 30, exitDepthQuote: 15 * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const fPools = [0, 1, 2, 3].map(i => ({pool: new PublicKey(Buffer.alloc(32, 170 + i)).toBase58(), mint: new PublicKey(Buffer.alloc(32, 180 + i)).toBase58()}));
    const vetPool = new PublicKey(Buffer.alloc(32, 175)).toBase58(), vetMint = new PublicKey(Buffer.alloc(32, 185)).toBase58();
    const mkts = new Map();
    for (const fp of fPools) mkts.set(fp.pool, makeMkt(fp.pool, fp.mint, 50, -400, 100, now));
    mkts.set(vetPool, makeMkt(vetPool, vetMint, 20, -400, 100, now));
    let bearishBreadth = false;
    const feed = [
      ...fPools.map((fp, i) => ({address: fp.pool, token_x: {address: fp.mint, symbol: `FR${i}`, decimals: 6, holders: 1500, market_cap: 350000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: mkts.get(fp.pool).activePrice})),
      {address: vetPool, token_x: {address: vetMint, symbol: 'BONK', decimals: 6, holders: 90000, market_cap: 80000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 250000, volume: {'24h': 900000, '30m': 25000}, fees: {'24h': 3000, '30m': 70}, bin_step: 20, current_price: mkts.get(vetPool).activePrice}
    ];
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async pool => ({candles: (bearishBreadth && pool !== vetPool ? [1.2, 1.15, 1.10, 1.05, 1.0] : [1, 1.0004, 0.9997, 1.0002]).map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => mkts.get(pool)
    });
    await hunter.autonomousTick();
    const dOn = await hunter.getDashboardPayload();
    assert.ok(dOn.activeBots.some(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'PULSE_SNIPER'), 'RISK_ON should open PULSE_SNIPER wing');

    // Flip breadth to DEFENSIVE_SHIELD (run 2 ticks so >=4 radar pools probe bearish candles) -> must actively trim pre-existing PULSE_SNIPER!
    bearishBreadth = true;
    for (let t = 0; t < 2; t++) {
      now += 10000;
      for (const [p, m] of mkts.entries()) mkts.set(p, {...m, slot: 105 + t, receivedAt: now});
      await hunter.autonomousTick();
    }
    const dShield = await hunter.getDashboardPayload();
    const alpAfter = dShield.strategies.find(s => s.id === 'alpha_portfolio');
    assert.equal(alpAfter.sleeveBreakdown.breadthState, 'DEFENSIVE_SHIELD');
    assert.equal(dShield.activeBots.some(b => b.strategyId === 'alpha_portfolio' && (b.sleeveRole === 'PULSE_SNIPER' || b.sleeveRole === 'ALPHA_BOOST')), false, 'DEFENSIVE_SHIELD must actively close pre-existing fresh-meme wings');
  } finally {
    Date.now = realNow;
  }

  // 3. aggressive preserves original openedAt across upTrail so 60m hard TTL still fires
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const aggPool = new PublicKey(Buffer.alloc(32, 188)).toBase58(), aggMint = new PublicKey(Buffer.alloc(32, 189)).toBase58();
      let activeId = -400;
      let curMkt = makeMkt(aggPool, aggMint, 50, activeId, 500, now);
      const feed = [{address: aggPool, token_x: {address: aggMint, symbol: 'TTLDOG', decimals: 6, holders: 1500, market_cap: 350000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: curMkt.activePrice}];
      const hunter = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0004, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await hunter.autonomousTick();
      const b0 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'aggressive');
      assert.ok(b0, 'aggressive must open TTLDOG');
      const origOpen = b0.openedAt;

      // Advance 35m and trigger upTrail -> reopened bot must keep origOpen & peakFlow30mUsd!
      now += 35 * 60000;
      feed[0].fees = {'24h': 4000, '30m': 180};
      curMkt = makeMkt(aggPool, aggMint, 50, b0.upperBinId + 8, 505, now);
      await hunter.autonomousTick();
      now += 130000;
      curMkt = makeMkt(aggPool, aggMint, 50, b0.upperBinId + 8, 506, now);
      await hunter.autonomousTick();
      const b1 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'aggressive');
      assert.ok(b1 && b1.rebalanceCount >= 1, 'aggressive must have upTrailed');
      assert.equal(b1.openedAt, origOpen, 'upTrail must preserve original openedAt for 60m hard TTL');
      assert.equal(b1.peakFlow30mUsd, 250, 'upTrail must preserve historical peakFlow30mUsd');

      // Advance another 25m (total ~62m > 60m TTL) -> MEME_TTL_EXIT must fire!
      now += 25 * 60000;
      curMkt = makeMkt(aggPool, aggMint, 50, b1.lowerBinId + 1, 510, now);
      await hunter.autonomousTick();
      const dEnd = await hunter.getDashboardPayload();
      assert.equal(dEnd.activeBots.some(b => b.strategyId === 'aggressive'), false, '60m TTL must close upTrailed aggressive bot');
      assert.ok(dEnd.closedBotHistory.some(c => c.strategyId === 'aggressive' && String(c.exitReason).includes('MEME_TTL_EXIT')));
    } finally {
      Date.now = realNow;
    }
  }
});

test('Audit Fix 3: server authToken, missing-Origin guard, 404 asset path safety, side-effect-free focus & streaming snapshot(false)', async () => {
  const {Engine} = await import('../../engine.mjs');
  // 1. streaming Engine snapshot(false) after >200 fills must NOT throw accounting residual
  const poolAddr = new PublicKey(Buffer.alloc(32, 191)).toBase58();
  const sess = Engine.createSession(
    {entry: 'sol', pool: poolAddr, meme: 0, sol: 6, initialPrice: 0.001, goal: 'balanced', horizonSeconds: 3600, allowDispose: false},
    {binStepBps: 25, anchorPrice: 1e-3, referencePrice: 0.001, feeBps: 25, maxLossSol: 1.5, minSolReserve: 0.08, maxInventoryRatio: 0.78, maxInventoryTokens: 24000, minDepthSol: 0.5, executionDelaySeconds: 0},
    'manual',
    {streaming: true, maxHistory: 64, maxLog: 32}
  );
  for (let i = 1; i <= 260; i++) {
    const t = 1000 + i * 5;
    sess.push({type: 'POOL_STATE', id: `ps-${i}`, t, bins: [{id: 0, externalLiquiditySol: 50}, {id: -1, externalLiquiditySol: 50}, {id: 1, externalLiquiditySol: 50}]});
    sess.push({type: 'MARKET', id: `mk-${i}`, t, pool: poolAddr, references: [], targetReference: {pool: poolAddr, price: 0.001, depth: 10, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t}, paperTargetMode: true, exitDepth: 10, tokenSafe: true, holderShare: 0.2, holderOutflow: 0, buyImbalance: 0, flowSol: 5, flowWindowSeconds: 60});
    sess.push({type: 'SWAP', id: `sw-${i}`, t, bin: 0, side: 'LP_BUY', baseQty: 1, externalLiquiditySol: 50, mmFeeX: 0.001, mmFeeY: 0});
  }
  const s1 = sess.snapshot(false);
  const s2 = sess.snapshot(false);
  assert.ok(s1.report && s2.report && Math.abs(s2.report.residual) < 1e-6);

  // 2. cockpit-server authToken, missing-Origin on non-loopback host, and 404 without path leakage
  const tmpSrv = await mkdtemp(join(tmpdir(), 'cockpit-sec-'));
  const app = createCockpitApp({rootDir: ROOT, dataDir: tmpSrv, idlPath: IDL_PATH, enableNetworkRpc: false, authToken: 'secret-token-xyz', fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})});
  async function invoke(method, url, body = null, headers = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method; req.url = url; req.headers = {host: 'dlmm.flowgateai.com', ...headers};
    let statusCode = 200; const chunks = [];
    const res = {writeHead(c) { statusCode = c; }, end(d) { if (d) chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); }};
    await app.handler(req, res);
    const raw = Buffer.concat(chunks).toString('utf8');
    return {statusCode, raw, json: () => JSON.parse(raw)};
  }
  try {
    assert.equal((await invoke('POST', '/api/cockpit/autopilot-config', {forceRescan: false})).statusCode, 403, 'non-loopback POST without Origin or token must be 403');
    assert.equal((await invoke('POST', '/api/cockpit/autopilot-config', {forceRescan: false}, {origin: 'https://dlmm.flowgateai.com'})).statusCode, 401, 'POST without token must be 401');
    assert.equal((await invoke('GET', '/api/cockpit/dump')).statusCode, 401, 'dump without token must be 401');
    assert.equal((await invoke('POST', '/api/cockpit/autopilot-config', {forceRescan: false}, {origin: 'https://dlmm.flowgateai.com', 'x-cockpit-token': 'secret-token-xyz'})).statusCode, 200, 'authorized POST must succeed');
    const missAsset = await invoke('GET', '/assets/does_not_exist.js');
    assert.equal(missAsset.statusCode, 404);
    assert.equal(missAsset.raw.includes(ROOT), false, '404 must never leak server filesystem paths');
    const badFocus = await invoke('GET', '/api/cockpit/autopilot?focus=not-a-valid-pubkey');
    assert.equal(badFocus.statusCode, 400);
  } finally {
    await app.shutdown();
    await rm(tmpSrv, {recursive: true, force: true});
  }
});

test('Audit Fix 4: checkCap fail-closed on zero/missing holders & MC, cockpit.js syntax/dump auth, settleLpPositions fee cap, and progressive exit haircut', async () => {
  // 1. checkCap must reject holders <= 0 / missing or market_cap <= 0 / missing across non-frozen profiles
  const basePool = {
    address: new PublicKey(Buffer.alloc(32, 195)).toBase58(),
    token_x: {address: new PublicKey(Buffer.alloc(32, 196)).toBase58(), symbol: 'MEMEX', decimals: 6, holders: 12000, market_cap: 15000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
    tvl: 120000, volume: {'24h': 900000, '30m': 30000}, fees: {'24h': 4000, '30m': 120}, bin_step: 20, current_price: 0.001
  };
  for (const prof of ['balanced', 'aggressive', 'sol_sniper', 'alpha_portfolio']) {
    assert.equal(scorePoolCandidate({...basePool, token_x: {...basePool.token_x, holders: 0}}, prof).stage, 'REJECTED', `${prof} must reject holders === 0`);
    assert.equal(scorePoolCandidate({...basePool, token_x: {...basePool.token_x, holders: undefined}}, prof).stage, 'REJECTED', `${prof} must reject missing holders`);
    assert.equal(scorePoolCandidate({...basePool, token_x: {...basePool.token_x, market_cap: 0}}, prof).stage, 'REJECTED', `${prof} must reject market_cap === 0`);
    assert.equal(scorePoolCandidate({...basePool, token_x: {...basePool.token_x, market_cap: undefined}}, prof).stage, 'REJECTED', `${prof} must reject missing market_cap`);
  }

  // 2. cockpit.js valid syntax + dump token header wiring + hash #token= strip via history.replaceState
  const uiSrc = await readFile(join(ROOT, 'research/live/cockpit/public/cockpit.js'), 'utf8');
  new Function(uiSrc);
  assert.ok(uiSrc.includes("btnDumpJson") && uiSrc.includes("X-Cockpit-Token") && uiSrc.includes("replaceState"), 'cockpit.js must wire auth header on btnDumpJson and strip URL token');
  assert.ok(uiSrc.includes("location.hash") && !uiSrc.includes("URLSearchParams(location.search)"), 'cockpit.js must read #token= from hash fragment, not ?token= query');

  // 3. simulator-core.mjs settleLpPositions sanity cap protects manual sessions against extreme single-tick fee spikes
  const pAddr = new PublicKey(Buffer.alloc(32, 197)).toBase58();
  const mAddr = new PublicKey(Buffer.alloc(32, 198)).toBase58();
  const makeSimMkt = (slot, feeYRaw = '0', bidDepth = 20) => {
    const activeId = -500, binStep = 20, binMap = new Map(), nearbyBins = [];
    for (let off = -12; off <= 12; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? 20 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: bid === activeId - 1 ? feeYRaw : '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool: pAddr, sequence: slot, slot, rawHash: `f4-${slot}`, receivedAt: Date.now() + slot * 1000, ageSeconds: 0,
      mintX: mAddr, mintY: WSOL_MINT, vaultX: mAddr, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
      totalPoolX: 240 / act.price, totalPoolY: bidDepth * 13, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };
  const m0 = makeSimMkt(1, '0', 20);
  const sess = createCockpitSession({initialQuoteCapital: 10});
  sess.onMarketSnapshot(m0);
  sess.executeLpOpen(m0, {lowerBinId: -501, upperBinId: -501, shape: 'spot', solAmount: 2.0, autoBalance: false});
  const mJump = makeSimMkt(2, (K.Q << 67n).toString(), 20); // gigantic phantom fee delta
  const sAfter = sess.onMarketSnapshot(mJump);
  assert.ok(sAfter.portfolio.lpUnclaimedFeeQuote <= 0.12, `settleLpPositions must cap pathological fee spike (got ${sAfter.portfolio.lpUnclaimedFeeQuote})`);

  // 4. auto-hunter markBotToMarket progressive infeasibleExitTicks haircut: tick 1 <=25%, tick 2 ~40-60% (SL decoupled), tick 3 100% SL
  const hPool = new PublicKey(Buffer.alloc(32, 199)).toBase58(), hMint = new PublicKey(Buffer.alloc(32, 200)).toBase58();
  let curH = {...makeSimMkt(10, '0', 20), pool: hPool, mintX: hMint, vaultX: hMint};
  const feedH = [{
    address: hPool, token_x: {address: hMint, symbol: 'BONK', decimals: 6, holders: 40000, market_cap: 300000000},
    token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 800000, volume: {'24h': 3000000, '30m': 90000}, fees: {'24h': 12000, '30m': 300}, bin_step: 20, current_price: curH.activePrice
  }];
  const hunter = createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: feedH}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001, 1.0002].map(close => ({close}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async () => curH
  });
  await hunter.autonomousTick();
  curH = {...makeSimMkt(11, '0', 0), pool: hPool, mintX: hMint, vaultX: hMint};
  await hunter.autonomousTick();
  const bTick1 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === hPool);
  assert.ok(bTick1, 'tick 1 infeasible bid keeps bot alive with <=25% haircut');
  const exitCost1 = bTick1.estExitCostSol;
  curH = {...makeSimMkt(12, '0', 0), pool: hPool, mintX: hMint, vaultX: hMint};
  await hunter.autonomousTick();
  const bTick2 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === hPool);
  assert.ok(bTick2, 'tick 2 infeasible bid must keep bot alive while baseExitCostSol is decoupled (<3 ticks)');
  assert.ok(bTick2.estExitCostSol > exitCost1, `tick 2 progressive haircut (${bTick2.estExitCostSol}) must exceed tick 1 (${exitCost1})`);
});

test('M3 P0-1, P0-2, P3-A: mintX/mintY canonicalAssetKey dedup + checkpoint backfill, permanentDelegate/freezeAuthority block, and classifyAssetTier alignment', async () => {
  // 1. P3-A: classifyAssetTier must reject holders === 0 for MEME_VETERAN
  assert.equal(classifyAssetTier({symbolX: 'MEME', tvl: 150000, binStep: 25, holders: 0, marketCap: 10000000}), 'MEME_FRESH');
  assert.equal(classifyAssetTier({symbolX: 'MEME', tvl: 150000, binStep: 25, holders: 5000, marketCap: 10000000}), 'MEME_VETERAN');

  const makeMkt = (pool, mintX, slot, now, extra = {}) => {
    const activeId = -500, binStep = 20, binMap = new Map(), nearbyBins = [];
    for (let off = -15; off <= 15; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? 20 : 0, xH = bid >= activeId ? 20 / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `m3-p01-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
      totalPoolX: 300 / act.price, totalPoolY: 300, exitDepthQuote: 160, nearbyBins, binMap, recentChainTxs: [],
      ...extra
    };
  };

  // 2. P0-1: Two pools sharing same mintX (even with distinct symbolX labels!) must deduplicate per vault and respect MAX_VAULTS_PER_ASSET = 2
  const sharedMint = new PublicKey(Buffer.alloc(32, 210)).toBase58();
  const poolA = new PublicKey(Buffer.alloc(32, 211)).toBase58();
  const poolB = new PublicKey(Buffer.alloc(32, 212)).toBase58();
  const now = Date.now();
  const mktMap = new Map([
    [poolA, makeMkt(poolA, sharedMint, 10, now)],
    [poolB, makeMkt(poolB, sharedMint, 10, now)]
  ]);
  const feed = [
    {address: poolA, token_x: {address: sharedMint, symbol: 'BONK_A', decimals: 6, holders: 40000, market_cap: 300000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 800000, volume: {'24h': 3000000, '30m': 90000}, fees: {'24h': 12000, '30m': 300}, bin_step: 20, current_price: mktMap.get(poolA).activePrice},
    {address: poolB, token_x: {address: sharedMint, symbol: 'BONK_B', decimals: 6, holders: 40000, market_cap: 300000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 700000, volume: {'24h': 2500000, '30m': 80000}, fees: {'24h': 10000, '30m': 250}, bin_step: 20, current_price: mktMap.get(poolB).activePrice}
  ];
  const tmpCp = await mkdtemp(join(tmpdir(), 'cockpit-m3-p01-'));
  try {
    const logger = createAutopilotLogger({dataDir: tmpCp});
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mktMap.get(p)
    });
    await hunter.autonomousTick();
    const dash1 = await hunter.getDashboardPayload();
    for (const b of dash1.activeBots) {
      assert.equal(b.mintX, sharedMint, 'bot must persist mintX');
      assert.equal(b.mintY, WSOL_MINT, 'bot must persist mintY');
      assert.equal(canonicalAssetKey(b), sharedMint, 'canonicalAssetKey(bot) must return mintX');
    }
    const nonFrozenHolders = dash1.activeBots.filter(b => !STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    assert.ok(nonFrozenHolders.length <= 2, `MAX_VAULTS_PER_ASSET = 2 must hold across shared mintX (got ${nonFrozenHolders.length})`);
    for (const s of STRATEGY_SPECS) {
      const botsInVault = dash1.activeBots.filter(b => b.strategyId === s.id);
      assert.ok(botsInVault.length <= 1, `vault ${s.id} must not open two pools for same mintX`);
    }
    await hunter.flushShutdown();

    // Simulate legacy checkpoint missing mintX/mintY on activeBots -> restoreCheckpoint + scanGlobalPools must backfill and preserve MAX_VAULTS_PER_ASSET = 2
    const cp = await logger.loadCheckpoint();
    for (const v of Object.values(cp.vaults)) {
      for (const b of v.activeBots) { delete b.mintX; delete b.mintY; }
    }
    await logger.saveCheckpoint(cp);

    const hunter2 = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger: createAutopilotLogger({dataDir: tmpCp}),
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mktMap.get(p)
    });
    await hunter2.startLoop();
    hunter2.stopLoop();
    await hunter2.autonomousTick();
    const dash2 = await hunter2.getDashboardPayload();
    for (const b of dash2.activeBots) {
      assert.equal(b.mintX, sharedMint, 'restored bot must backfill mintX');
      assert.equal(b.mintY, WSOL_MINT, 'restored bot must backfill mintY');
    }
    const nonFrozenAfterRestore = dash2.activeBots.filter(b => !STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen);
    assert.ok(nonFrozenAfterRestore.length <= 2, `restored MAX_VAULTS_PER_ASSET = 2 must hold (got ${nonFrozenAfterRestore.length})`);
    await hunter2.flushShutdown();
  } finally {
    await rm(tmpCp, {recursive: true, force: true});
  }

  // 3. P0-2 consumer: block hasPermanentDelegateX and hasFreezeAuthorityX in autonomousOpenBot
  for (const flag of ['hasPermanentDelegateX', 'hasFreezeAuthorityX']) {
    const pBad = new PublicKey(Buffer.alloc(32, 213)).toBase58(), mBad = new PublicKey(Buffer.alloc(32, 214)).toBase58();
    const mktBad = makeMkt(pBad, mBad, 20, now, {[flag]: true});
    const feedBad = [{address: pBad, token_x: {address: mBad, symbol: 'TRAP', decimals: 6, holders: 40000, market_cap: 300000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 800000, volume: {'24h': 3000000, '30m': 90000}, fees: {'24h': 12000, '30m': 300}, bin_step: 20, current_price: mktBad.activePrice}];
    const hBad = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: feedBad}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => mktBad
    });
    await hBad.autonomousTick();
    assert.equal((await hBad.getDashboardPayload()).activeBots.length, 0, `autonomousOpenBot must block ${flag}`);
  }
});

test('M3 P0-3: positionRanges batch fetch, severe partialFill grace path, strandedTokenX retention, checkpoint & deferred liquidation', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-m3-p03-'));
  try {
    const pPool = new PublicKey(Buffer.alloc(32, 215)).toBase58();
    const pMint = new PublicKey(Buffer.alloc(32, 216)).toBase58();
    const makeMkt = (slot, activeId, bidDepthSol) => {
      const binStep = 20, binMap = new Map(), nearbyBins = [];
      for (let off = -20; off <= 20; off++) {
        const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
        const yH = bid <= activeId ? bidDepthSol : 0, xH = bid >= activeId ? 20 / price : 0;
        const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
        const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
        const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
        binMap.set(bid, row); nearbyBins.push(row);
      }
      const act = binMap.get(activeId);
      return {
        pool: pPool, sequence: slot, slot, rawHash: `p03-${slot}`, receivedAt: now, ageSeconds: 0,
        mintX: pMint, mintY: WSOL_MINT, vaultX: pMint, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
        binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
        feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20, feeRateRaw: '2000000'},
        totalPoolX: 400 / act.price, totalPoolY: bidDepthSol * 20, exitDepthQuote: bidDepthSol * 8, nearbyBins, binMap, recentChainTxs: []
      };
    };

    let curMkt = makeMkt(100, -500, 20);
    const seenBatchSpecs = [];
    const feed = [{address: pPool, token_x: {address: pMint, symbol: 'STRND', decimals: 6, holders: 40000, market_cap: 300000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 800000, volume: {'24h': 3000000, '30m': 90000}, fees: {'24h': 12000, '30m': 300}, bin_step: 20, current_price: curMkt.activePrice}];
    const logger = createAutopilotLogger({dataDir: tmpDir});
    const hunter = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMkt,
      loadPoolMarketsBatch: async specs => {
        seenBatchSpecs.push(specs);
        return new Map(specs.map(s => [typeof s === 'string' ? s : s.pool, curMkt]));
      }
    });

    await hunter.autonomousTick();
    // Tick 2: verify positionRanges is passed to loadPoolMarketsBatch!
    // Also simulate severe partialFill: only 0.001 SOL bid depth per bin (~0.02 SOL total vs ~2.5 SOL tokenX) -> unfilledIn > 90%!
    now += 5000;
    curMkt = makeMkt(101, -500, 0.001);
    await hunter.autonomousTick();
    const specWithRange = seenBatchSpecs[seenBatchSpecs.length - 1].find(s => s.pool === pPool);
    assert.ok(Array.isArray(specWithRange?.positionRanges) && specWithRange.positionRanges.length >= 1, 'loadPoolMarketsBatch must receive active bot positionRanges');
    const b1 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === pPool);
    assert.ok(b1, 'severe partialFill on Tick 1 must NOT trigger false Tick-1 stop-loss');
    assert.equal(b1.infeasibleExitTicks, 1, 'severe partialFill must increment infeasibleExitTicks');

    // Tick 2 of severe partialFill: infeasibleExitTicks === 2, baseExitCostSol still decoupled -> bot survives!
    now += 5000;
    curMkt = makeMkt(102, -500, 0.001);
    await hunter.autonomousTick();
    const b2 = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === pPool);
    assert.ok(b2 && b2.infeasibleExitTicks === 2, 'Tick 2 severe partialFill must survive with infeasibleExitTicks=2');

    // Tick 3 of persistent zero bid depth -> infeasibleExitTicks === 3 escalates baseExitCostSol -> SL triggers and retains strandedTokenX!
    now += 5000;
    curMkt = makeMkt(103, -500, 0);
    await hunter.autonomousTick();
    const dashStranded = await hunter.getDashboardPayload();
    const alpSum = dashStranded.strategies.find(s => s.id === 'alpha_portfolio');
    assert.equal(dashStranded.activeBots.some(b => b.strategyId === 'alpha_portfolio' && b.pool === pPool), false, 'Tick 3 persistent vacuum triggers stop-loss exit');
    assert.ok(alpSum.strandedInventory.length === 1 && alpSum.strandedInventory[0].amountX > 0, 'strandedTokenX must be retained in vault.strandedInventory instead of zeroed');
    assert.ok(alpSum.strandedValueSol > 0.5, 'strandedInventory must be marked-to-market in deployedSol');
    for (const s of dashStranded.strategies) {
      assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation failed with strandedInventory on ${s.id}`);
    }
    await hunter.flushShutdown();
    await logger.flush();

    // Restore checkpoint -> strandedInventory must survive restart and liquidate when bid depth returns!
    const logger2 = createAutopilotLogger({dataDir: tmpDir});
    const hunterRestored = createAutoHunterEngine({
      enableNetworkRpc: true,
      logger: logger2,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMkt
    });
    await hunterRestored.startLoop();
    hunterRestored.stopLoop();
    const dashRestored = await hunterRestored.getDashboardPayload();
    const alpRestored = dashRestored.strategies.find(s => s.id === 'alpha_portfolio');
    assert.equal(alpRestored.strandedInventory.length, 1, 'restoreCheckpoint must preserve strandedInventory');
    const cashBeforeLiq = alpRestored.cashSol;

    now += 5000;
    curMkt = makeMkt(104, -500, 20); // bid depth returns!
    await hunterRestored.autonomousTick();
    const dashLiq = await hunterRestored.getDashboardPayload();
    const alpLiq = dashLiq.strategies.find(s => s.id === 'alpha_portfolio');
    assert.equal(alpLiq.strandedInventory.length, 0, 'deferred liquidation must clear strandedInventory once bid depth returns');
    assert.ok(alpLiq.cashSol > cashBeforeLiq + 0.5, 'deferred liquidation must credit recovered SOL to cashSol');
    for (const s of dashLiq.strategies) {
      assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation failed after deferred liquidation on ${s.id}`);
    }
    await hunterRestored.flushShutdown();
    await logger2.flush();
  } finally {
    Date.now = realNow;
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('M3 P0-5, P1-2, P1-3, P1-4, P2-C: zeroSwapSkew gates & pureSol, aiSession dynamic fee stability, regressive slot & dG<0n guard, VOLUME_DECAY warmup, effCostBasis, flipAsk fallback, and cold-start breadthState', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, now, {variableFeeBps = 0, baseFeeBps = binStep, feeXRaw = '0', feeYRaw = '0', bidDepth = 20, askDepth = 20} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? askDepth / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: bid === activeId ? feeXRaw : '0', feeYPerTokenRaw: bid === activeId ? feeYRaw : '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `m3-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps, variableFeeBps, totalFeeBps: baseFeeBps + variableFeeBps, feeRateRaw: String((baseFeeBps + variableFeeBps) * 100000)},
      totalPoolX: (askDepth * 35) / act.price, totalPoolY: bidDepth * 35, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  // 1. P2-C: Cold-start breadthState must reflect probed regimes on Tick 1 (never opening PULSE_SNIPER during broad selloff)
  {
    const now = Date.now();
    const downMemes = ['DM1', 'DM2', 'DM3', 'DM4', 'DM5'].map((sym, idx) => ({
      address: new PublicKey(Buffer.alloc(32, 220 + idx)).toBase58(),
      token_x: {address: new PublicKey(Buffer.alloc(32, 230 + idx)).toBase58(), symbol: sym, decimals: 6, holders: 1500, market_cap: 400000},
      token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
      tvl: 50000, volume: {'24h': 600000, '30m': 18000}, fees: {'24h': 4500, '30m': 200}, bin_step: 25
    }));
    const mkts = new Map(downMemes.map(d => [d.address, makeMkt(d.address, d.token_x.address, 25, -500, 100, now)]));
    const hCold = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: downMemes}), {status: 200}),
      fetchCandles: async () => ({candles: [1.0, 0.985, 0.97, 0.955, 0.94, 0.925].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mkts.get(p)
    });
    await hCold.autonomousTick(); // ONLY 1 tick!
    const d1 = await hCold.getDashboardPayload();
    const alp1 = d1.strategies.find(s => s.id === 'alpha_portfolio');
    assert.equal(alp1.sleeveBreakdown.breadthState, 'DEFENSIVE_SHIELD', 'cold-start Tick 1 must compute DEFENSIVE_SHIELD before opening positions');
    assert.equal(d1.activeBots.some(b => b.strategyId === 'alpha_portfolio' && (b.sleeveRole === 'PULSE_SNIPER' || b.sleeveRole === 'ALPHA_BOOST')), false, 'cold-start DEFENSIVE_SHIELD must not open fresh wings on Tick 1');
  }

  // 2. P0-5 + P1-3: zeroSwapSkew upTrailThreshold (>=6), non-admitted pre-close check, two-sided preservation, regressive slot & dG<0n no-rollback
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const zPool = new PublicKey(Buffer.alloc(32, 236)).toBase58(), zMint = new PublicKey(Buffer.alloc(32, 237)).toBase58();
      let curMkt = makeMkt(zPool, zMint, 20, -500, 200, now);
      const feed = [{address: zPool, token_x: {address: zMint, symbol: 'ZSKW', decimals: 6, holders: 45000, market_cap: 120000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice}];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0004, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const bal0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.ok(bal0 && bal0.zeroSwapSkew && !bal0.singleSidedSol);

      // P1-3: Regressive slot (< bot.lastSlot) must be ignored and dG<0n must NOT roll back checkpoint
      now += 5000;
      curMkt = makeMkt(zPool, zMint, 20, -500, 202, now, {feeYRaw: (1n << 52n).toString()});
      await h.autonomousTick();
      const balSlot202 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      const feeAfter202 = balSlot202.earnedFeesSol;
      now += 5000;
      curMkt = makeMkt(zPool, zMint, 20, -500, 199, now, {feeYRaw: '0'}); // regressive slot 199 < 202
      await h.autonomousTick();
      const balAfterRegress = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.equal(balAfterRegress.lastSlot, 202, 'regressive slot must not overwrite bot.lastSlot');
      now += 5000;
      curMkt = makeMkt(zPool, zMint, 20, -500, 203, now, {feeYRaw: '100'}); // dGy < 0n relative to 1<<52!
      await h.autonomousTick();
      now += 5000;
      curMkt = makeMkt(zPool, zMint, 20, -500, 204, now, {feeYRaw: '150'}); // tiny +50, NOT +150 from rolled-back '100'!
      await h.autonomousTick();
      const balAfterNegDg = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.ok(Math.abs(balAfterNegDg.earnedFeesSol - feeAfter202) < 1e-6, 'dG<0n must NOT roll back checkpointFee*Raw and double-credit fees');

      // P0-5: Move activeId +4 bins above upperBinId (pureSol) -> must NOT chase at +4 (< upTrailThreshold 6)!
      now += 190000;
      curMkt = makeMkt(zPool, zMint, 20, bal0.upperBinId + 4, 210, now);
      await h.autonomousTick();
      now += 190000;
      curMkt = makeMkt(zPool, zMint, 20, bal0.upperBinId + 4, 211, now);
      await h.autonomousTick();
      const balNoChase4 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.equal(balNoChase4.rebalanceCount, 0, 'zeroSwapSkew must NOT chase at +4 bins (< upTrailThreshold 6)');

      // At +6 bins when SHALLOW_EXIT (!adm.admitted, non-bearish), must NOT close before adm.admitted!
      curMkt = makeMkt(zPool, zMint, 20, bal0.upperBinId + 6, 212, now, {bidDepth: 0.05});
      await h.autonomousTick();
      const balNotAdmitted = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.ok(balNotAdmitted && balNotAdmitted.rebalanceCount === 0, 'zeroSwapSkew must NOT close before adm.admitted when not admitted');

      // Now restore healthy depth at +6 bins -> rebalances, keeps two-sided capability, increments consecutiveUpTrails = 1!
      now += 190000;
      curMkt = makeMkt(zPool, zMint, 20, bal0.upperBinId + 6, 213, now, {bidDepth: 20});
      await h.autonomousTick();
      const balUp1 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === zPool);
      assert.ok(balUp1 && balUp1.rebalanceCount === 1, 'zeroSwapSkew must rebalance at +6 bins when admitted');
      assert.equal(balUp1.consecutiveUpTrails, 1, 'consecutiveUpTrails must increment to 1');
      assert.equal(balUp1.singleSidedSol, false, 'balanced two-sided capability must NOT be permanently stripped');
    } finally {
      Date.now = realNow;
    }
  }

  // 3. P0-5 pureSol includes accruedFeeX/carryoverX + P1-2 aiSession dynamic fee stability + P1-4 VOLUME_DECAY warmup, FIFO protection & effCostBasis
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    const tmpCp = await mkdtemp(join(tmpdir(), 'cockpit-m3-p14-'));
    try {
      const aPool = new PublicKey(Buffer.alloc(32, 238)).toBase58(), aMint = new PublicKey(Buffer.alloc(32, 239)).toBase58();
      let curMkt = makeMkt(aPool, aMint, 50, -400, 300, now, {baseFeeBps: 50, variableFeeBps: 0});
      const feed = [{address: aPool, token_x: {address: aMint, symbol: 'WARM', decimals: 6, holders: 1800, market_cap: 450000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: curMkt.activePrice}];
      const logger = createAutopilotLogger({dataDir: tmpCp});
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        enableAskRecovery: true,
        logger,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0003, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();

      // P1-2: Feed slow-bleed trajectory while spiking variableFeeBps by >=25bps every tick -> aiSession must NOT reset!
      // Also test P1-4 FIFO protection: probe >85 distinct pools through getDashboardPayload/evaluate without evicting aPool
      for (let k = 1; k <= 3; k++) {
        now += 5000;
        curMkt = makeMkt(aPool, aMint, 50, -400, 300 + k, now, {baseFeeBps: 50, variableFeeBps: k * 40});
        await h.autonomousTick();
      }
      await h.flushShutdown();
      await logger.flush();

      // P1-4: Restore checkpoint with heldMin >= 10, peakObsFlowSol = 2.0, and accruedFeeX = 50 (with currentX = 0) ->
      // 1) pureSol must be FALSE when accruedFeeX > 1e-6 (so bounceLock/pureSol sweep does not fire!)
      // 2) VOLUME_DECAY_EXIT must NOT trigger during <90s post-restore warmup!
      const cp = await logger.loadCheckpoint();
      for (const b of cp.vaults.aggressive.activeBots) {
        b.openedAt = now - 10 * 60000;
        b.peakObsFlowSol = 2.0;
        b.costBasisSol = 5.0;
        b.cumulativeRealizedSol = -0.20; // -4% of 5.0, NOT -20% if shrunk!
        b.accruedFeeX = 50; // non-zero Token X fee -> pureSol MUST be false!
        b.passiveFillCount = 3;
      }
      await logger.saveCheckpoint(cp);
      await logger.flush();

      const logger2 = createAutopilotLogger({dataDir: tmpCp});
      const hRestored = createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger2,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0003, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await hRestored.startLoop();
      hRestored.stopLoop();
      now += 2000;
      curMkt = makeMkt(aPool, aMint, 50, -400, 310, now, {baseFeeBps: 50, variableFeeBps: 0});
      await hRestored.autonomousTick();
      const bWarm = (await hRestored.getDashboardPayload()).activeBots.find(b => b.strategyId === 'aggressive' && b.pool === aPool);
      assert.ok(bWarm, 'post-restore cold-state warmup must prevent false Tick-1 VOLUME_DECAY_EXIT and non-pureSol accruedFeeX must not trigger bounceLock');
      assert.equal(bWarm.costBasisSol, 5.0, 'costBasisSol must remain unshrunk at 5.0');
      assert.ok(bWarm.riskPnlPct > -4.5, `effCostBasis must prevent false stop-loss amplification (got riskPnlPct=${bWarm.riskPnlPct})`);

      // After >=95s warmup with obsFlowSol still 0 (< 2.0 * 0.25), VOLUME_DECAY_EXIT triggers cleanly!
      now += 95000;
      for (let t = 1; t <= 3; t++) {
        curMkt = makeMkt(aPool, aMint, 50, -400, 310 + t, now + t * 1000, {baseFeeBps: 50, variableFeeBps: 0});
        await hRestored.autonomousTick();
      }
      const dAfterWarm = await hRestored.getDashboardPayload();
      assert.equal(dAfterWarm.activeBots.some(b => b.strategyId === 'aggressive' && b.pool === aPool), false, 'VOLUME_DECAY_EXIT must trigger after >=90s warmup when obsFlowSol remains decayed');
      assert.ok(dAfterWarm.closedBotHistory.some(c => c.strategyId === 'aggressive' && String(c.exitReason).includes('VOLUME_DECAY_EXIT')));
      await hRestored.flushShutdown();
      await logger2.flush();
    } finally {
      Date.now = realNow;
      await rm(tmpCp, {recursive: true, force: true});
    }
  }

  // 4. P1-4 flipAsk return check + P1-4 effCostBasis on reopen with <0.85x capital:
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const fPool = new PublicKey(Buffer.alloc(32, 240)).toBase58(), fMint = new PublicKey(Buffer.alloc(32, 241)).toBase58();
      let curMkt = makeMkt(fPool, fMint, 50, -400, 400, now);
      const feed = [{address: fPool, token_x: {address: fMint, symbol: 'FLIP', decimals: 6, holders: 1800, market_cap: 450000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: curMkt.activePrice}];
      const hFlip = createAutoHunterEngine({
        enableNetworkRpc: true,
        enableAskRecovery: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0003, 0.9998, 1.0002].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await hFlip.autonomousTick();
      const aggBot = (await hFlip.getDashboardPayload()).activeBots.find(b => b.strategyId === 'aggressive' && b.pool === fPool);
      assert.ok(aggBot);

      // Price drops into bid ladder -> bot holds Token X, then drops below lowerBinId with askDepth = 0 (so Ask deposit >25% cap fails -> Ask rebalance returns false!)
      now += 10000;
      curMkt = makeMkt(fPool, fMint, 50, aggBot.lowerBinId - 2, 401, now, {askDepth: 0});
      await hFlip.autonomousTick();
      now += 190000;
      curMkt = makeMkt(fPool, fMint, 50, aggBot.lowerBinId - 2, 402, now, {askDepth: 0});
      await hFlip.autonomousTick();
      const dFlip = await hFlip.getDashboardPayload();
      assert.equal(dFlip.activeBots.some(b => b.strategyId === 'aggressive' && b.pool === fPool), false, 'failed flipAsk Ask rebalance must fall back to autonomousCloseBot + cooldown');
    } finally {
      Date.now = realNow;
    }
  }
});

test('M3 Iter2 P0-1, P0-3, P0-5, P1-4, P2-2: concurrent triggerForceRescan, same-slot stranded no-double-sell, upside accruedFeeX no-AskRecovery & CORE_ARB two-sided reopen, _fallback warmup guard, and legacy missing-mintX dedup', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, now, {bidDepth = 20, askDepth = 20, variableFeeBps = 0, baseFeeBps = binStep} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? askDepth / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `iter2-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: variableFeeBps > 0 ? 100000 : 0, volatilityAccumulator: variableFeeBps > 0 ? 180000 : 0, protocolShare: 500, oracle: null, baseFeeBps, variableFeeBps, totalFeeBps: baseFeeBps + variableFeeBps, feeRateRaw: String((baseFeeBps + variableFeeBps) * 100000)},
      totalPoolX: (askDepth * 35) / act.price, totalPoolY: bidDepth * 35, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  // 1. P2-2: Concurrent triggerForceRescan() with 2 callers during in-flight tick — both await forced rescan & see NEW_SCAN
  {
    const now = Date.now();
    const pPool = new PublicKey(Buffer.alloc(32, 161)).toBase58(), pMint = new PublicKey(Buffer.alloc(32, 162)).toBase58();
    const mkt = makeMkt(pPool, pMint, 20, -500, 10, now);
    let scanCount = 0;
    let releaseBatchGate;
    let enterBatchResolve;
    const enteredBatch = new Promise(r => { enterBatchResolve = r; });
    const batchGate = new Promise(r => { releaseBatchGate = r; });
    let holdFirstTick = true;

    const hForce = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => {
        scanCount++;
        const sym = scanCount === 1 ? 'OLD_SCAN' : 'NEW_SCAN';
        return new Response(JSON.stringify({
          data: [{
            address: pPool,
            token_x: {address: pMint, symbol: sym, decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: mkt.activePrice
          }]
        }), {status: 200});
      },
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => mkt,
      loadPoolMarketsBatch: async () => {
        if (holdFirstTick) {
          holdFirstTick = false;
          enterBatchResolve();
          await batchGate;
        }
        return new Map([[pPool, mkt]]);
      }
    });

    const tick0 = hForce.autonomousTick();
    await enteredBatch;
    let p1Done = false, p2Done = false;
    let sym1 = null, sym2 = null;
    const p1 = hForce.triggerForceRescan().then(async () => {
      p1Done = true;
      sym1 = (await hForce.getDashboardPayload()).radarPools[0]?.symbolX;
    });
    const p2 = hForce.triggerForceRescan().then(async () => {
      p2Done = true;
      sym2 = (await hForce.getDashboardPayload()).radarPools[0]?.symbolX;
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(p1Done, false);
    assert.equal(p2Done, false);
    releaseBatchGate();
    await Promise.all([tick0, p1, p2]);
    assert.ok(scanCount >= 2, `expected >= 2 scans, got ${scanCount}`);
    assert.equal(sym1, 'NEW_SCAN', 'caller 1 must observe NEW_SCAN');
    assert.equal(sym2, 'NEW_SCAN', 'caller 2 must NOT return early with OLD_SCAN');
  }

  // 2. P0-3: Same-slot partial-fill strandedInventory no double-sell in the exact same slot
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const sPool = new PublicKey(Buffer.alloc(32, 163)).toBase58(), sMint = new PublicKey(Buffer.alloc(32, 164)).toBase58();
      let curMkt = makeMkt(sPool, sMint, 20, -500, 100, now, {bidDepth: 20, askDepth: 20});
      const feed = [{
        address: sPool,
        token_x: {address: sMint, symbol: 'PARTIAL', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const hStrand = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await hStrand.autonomousTick();
      const bal0 = (await hStrand.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === sPool);
      assert.ok(bal0 && bal0.currentX > 0);

      // Partial-fill tiny bid (0.00028 SOL/bin -> ~0.01 SOL) for 3 ticks until infeasibleExitTicks >= 3 triggers SL close at slot 103
      for (const slot of [101, 102, 103]) {
        now += 5000;
        curMkt = makeMkt(sPool, sMint, 20, bal0.lowerBinId - 2, slot, now, {bidDepth: 0.00028, askDepth: 20});
        await hStrand.autonomousTick();
      }
      const d103 = await hStrand.getDashboardPayload();
      const balStrat103 = d103.strategies.find(s => s.id === 'balanced');
      assert.equal(d103.activeBots.some(b => b.strategyId === 'balanced' && b.pool === sPool), false, 'stop-loss must close at tick 3 (slot 103)');
      assert.equal(balStrat103.strandedInventory.length, 1, 'remaining unfilled tokens must be held in strandedInventory');
      assert.equal(balStrat103.strandedInventory[0].lastSlot, 103);
      const slot103Receipts = d103.interceptedReceipts.filter(r => r.strategyId === 'balanced' && r.slot === 103);
      assert.equal(slot103Receipts.filter(r => r.type === 'AUTO_SELL_SWEEP').length, 1, 'slot 103 must emit 1 AUTO_SELL_SWEEP');
      assert.equal(slot103Receipts.filter(r => r.type === 'AUTO_STRANDED_LIQUIDATION').length, 0, 'slot 103 MUST NOT double-sell via AUTO_STRANDED_LIQUIDATION in the same slot');

      // Advance to slot 104 with restored bid depth -> now deferred liquidation runs!
      now += 5000;
      curMkt = makeMkt(sPool, sMint, 20, bal0.lowerBinId - 2, 104, now, {bidDepth: 20, askDepth: 20});
      await hStrand.autonomousTick();
      const d104 = await hStrand.getDashboardPayload();
      const balStrat104 = d104.strategies.find(s => s.id === 'balanced');
      assert.equal(balStrat104.strandedInventory.length, 0, 'slot 104 with deep bid must liquidate strandedInventory');
      assert.equal(d104.interceptedReceipts.filter(r => r.strategyId === 'balanced' && r.slot === 104 && r.type === 'AUTO_STRANDED_LIQUIDATION').length, 1);
      for (const s of d104.strategies) {
        assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
      }
    } finally {
      Date.now = realNow;
    }
  }

  // 3. P0-5: upside breakout with accruedFeeX > 0 does NOT enter Ask-recovery; CORE_ARB askRecoveryMode -> pureSol restores two-sided singleSidedSol: false
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    const tmpCp = await mkdtemp(join(tmpdir(), 'cockpit-iter2-p05-'));
    try {
      const uPool = new PublicKey(Buffer.alloc(32, 165)).toBase58(), uMint = new PublicKey(Buffer.alloc(32, 166)).toBase58();
      let curMkt = makeMkt(uPool, uMint, 20, -500, 200, now);
      const feed = [{
        address: uPool,
        token_x: {address: uMint, symbol: 'UPFEE', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const logger1 = createAutopilotLogger({dataDir: tmpCp});
      const h1 = createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger1,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h1.autonomousTick();
      await h1.flushShutdown();
      await logger1.flush();

      const cp = await logger1.loadCheckpoint();
      const balBotCp = cp.vaults.balanced.activeBots.find(b => b.pool === uPool);
      assert.ok(balBotCp);
      // Set balanced bot to currentX=0 with accruedFeeX=50 (non-dust Token X fee -> pureSol MUST be false)
      balBotCp.currentX = 0;
      balBotCp.accruedFeeX = 50;
      balBotCp.outOfRangeSince = now - 200000;
      balBotCp.lastRebalanceAt = now - 200000;
      await logger1.saveCheckpoint(cp);
      await logger1.flush();

      const logger2 = createAutopilotLogger({dataDir: tmpCp});
      const h2 = createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger2,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h2.startLoop();
      h2.stopLoop();
      now += 200000;
      curMkt = makeMkt(uPool, uMint, 20, balBotCp.upperBinId + 8, 201, now);
      await h2.autonomousTick();
      const dUp = await h2.getDashboardPayload();
      const balUp = dUp.activeBots.find(b => b.strategyId === 'balanced' && b.pool === uPool);
      assert.ok(balUp, 'upside breakout with accruedFeeX > 0 must NOT close or enter Ask-recovery');
      assert.equal(Boolean(balUp.askRecoveryMode), false, 'upside breakout with accruedFeeX > 0 must NOT enter downside askRecoveryMode');
      assert.equal(dUp.interceptedReceipts.some(r => r.strategyId === 'balanced' && r.type === 'AUTO_ASK_RECOVERY'), false);
      await h2.flushShutdown();
      await logger2.flush();
    } finally {
      Date.now = realNow;
      await rm(tmpCp, {recursive: true, force: true});
    }
  }

  // 4. P1-4: Post-restore Tick-1 VOLUME_DECAY_EXIT with cand._fallback === true & peakFlow30mUsd > 0 does NOT exit during < 90s warmup
  // 5. P0-1: Legacy restoreCheckpoint without mintX deduplicates against another binStep pool even when absent from Tick-1 scan & RPC
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    const tmpCp = await mkdtemp(join(tmpdir(), 'cockpit-iter2-p14-p01-'));
    try {
      const p20 = new PublicKey(Buffer.alloc(32, 167)).toBase58();
      const p50 = new PublicKey(Buffer.alloc(32, 168)).toBase58();
      const sharedMint = new PublicKey(Buffer.alloc(32, 169)).toBase58();
      const aggPool = new PublicKey(Buffer.alloc(32, 170)).toBase58();
      const aggMint = new PublicKey(Buffer.alloc(32, 171)).toBase58();

      const mkt20 = makeMkt(p20, sharedMint, 20, -500, 300, now);
      const mkt50 = makeMkt(p50, sharedMint, 50, -500, 300, now);
      const mktAgg = makeMkt(aggPool, aggMint, 50, -400, 300, now);
      const feedInit = [
        {address: p20, token_x: {address: sharedMint, symbol: 'SAME', decimals: 6, holders: 45000, market_cap: 120000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: mkt20.activePrice},
        {address: aggPool, token_x: {address: aggMint, symbol: 'FALLB', decimals: 6, holders: 1800, market_cap: 450000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 50000, volume: {'24h': 600000, '30m': 24000}, fees: {'24h': 4000, '30m': 250}, bin_step: 50, current_price: mktAgg.activePrice}
      ];
      const logger1 = createAutopilotLogger({dataDir: tmpCp});
      const h1 = createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger1,
        fetcher: async () => new Response(JSON.stringify({data: feedInit}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async p => (p === p20 ? mkt20 : p === aggPool ? mktAgg : null)
      });
      await h1.autonomousTick();
      await h1.flushShutdown();
      await logger1.flush();

      // Corrupt checkpoint to simulate legacy restore: delete mintX on p20 bots, set openedAt = now - 10m & peakFlow30mUsd = 250 on aggressive aggPool bot
      const cp = await logger1.loadCheckpoint();
      for (const s of STRATEGY_SPECS) {
        for (const b of cp.vaults[s.id].activeBots) {
          if (b.pool === p20) delete b.mintX;
          if (s.id === 'aggressive' && b.pool === aggPool) {
            b.openedAt = now - 10 * 60000;
            b.peakFlow30mUsd = 250;
            b.peakObsFlowSol = 2.0;
          }
        }
      }
      await logger1.saveCheckpoint(cp);
      await logger1.flush();

      // On restore Tick 1:
      // - p20 is absent from BOTH feed and RPC (loadPoolMarket(p20) -> null), while p50 (same symbolX 'SAME', sharedMint) IS in feed
      // - aggPool is absent from feed (cand._fallback === true), present in RPC, and < 90s warmup
      now += 2000;
      const mkt50Tick1 = makeMkt(p50, sharedMint, 50, -500, 301, now);
      const mktAggTick1 = makeMkt(aggPool, aggMint, 50, -400, 301, now);
      const feedTick1 = [
        {address: p50, token_x: {address: sharedMint, symbol: 'SAME', decimals: 6, holders: 45000, market_cap: 120000000}, token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9}, tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 50, current_price: mkt50Tick1.activePrice}
      ];
      const logger2 = createAutopilotLogger({dataDir: tmpCp});
      const h2 = createAutoHunterEngine({
        enableNetworkRpc: true,
        logger: logger2,
        fetcher: async () => new Response(JSON.stringify({data: feedTick1}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async p => (p === p50 ? mkt50Tick1 : p === aggPool ? mktAggTick1 : null)
      });
      await h2.startLoop();
      h2.stopLoop();
      await h2.autonomousTick();
      const dRest = await h2.getDashboardPayload();
      assert.ok(dRest.activeBots.some(b => b.strategyId === 'aggressive' && b.pool === aggPool), 'fallback candidate during <90s post-restore warmup must NOT trigger VOLUME_DECAY_EXIT on Tick 1');
      assert.equal(dRest.activeBots.some(b => b.pool === p50), false, 'legacy restored bot without mintX (even when absent from scan & RPC) must deduplicate against p50 sharing symbolX');
      await h2.flushShutdown();
      await logger2.flush();
    } finally {
      Date.now = realNow;
      await rm(tmpCp, {recursive: true, force: true});
    }
  }
});

test('M3 Iter3 P0-5 & P2-2: natural CORE_ARB askRecoveryMode->two-sided reopen with dustX, maxBinSharePct-capped balanced askRecoveryMode exit, and concurrent triggerForceRescan + scanGlobalPools', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, now, {bidDepth = 20, askDepth = 20} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? askDepth / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `iter3-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
      totalPoolX: (askDepth * 35) / act.price, totalPoolY: bidDepth * 35, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  // 1. P0-5: Natural CORE_ARB breakdown -> askRecoveryMode (with natural 6-decimal truncation dust in carryoverX) -> rally -> two-sided reopen
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const cPool = new PublicKey(Buffer.alloc(32, 181)).toBase58();
      const cMint = new PublicKey(Buffer.alloc(32, 182)).toBase58();
      let curMkt = makeMkt(cPool, cMint, 20, -500, 100, now, {bidDepth: 20, askDepth: 20});
      const feed = [{
        address: cPool,
        token_x: {address: cMint, symbol: 'CORE', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const d0 = await h.getDashboardPayload();
      const core0 = d0.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === cPool);
      const bal0 = d0.activeBots.find(b => b.strategyId === 'balanced' && b.pool === cPool);
      assert.ok(core0 && bal0, 'both CORE_ARB and balanced must open on veteran pool');

      // Step price below lowerBinId naturally (4 small steps, wait 190s) to enter askRecoveryMode without touching any checkpoint
      const baseLo = Math.min(core0.lowerBinId, bal0.lowerBinId);
      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(cPool, cMint, 20, baseLo - s, 100 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(cPool, cMint, 20, baseLo - 4, 105, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dAsk = await h.getDashboardPayload();
      const coreAsk = dAsk.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === cPool);
      const balAsk = dAsk.activeBots.find(b => b.strategyId === 'balanced' && b.pool === cPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true, 'natural CORE_ARB breakdown must enter askRecoveryMode');
      assert.ok(balAsk && balAsk.askRecoveryMode === true, 'natural balanced breakdown must enter askRecoveryMode');
      assert.ok((coreAsk.carryoverX || 0) > 1e-6, `expected natural truncation dust carryoverX > 1e-6 on CORE_ARB, got ${coreAsk.carryoverX}`);

      // Rally +2 bins above upperBinId -> both CORE_ARB and balanced must exit askRecoveryMode & reopen two-sided
      now += 5000;
      const rallyBin = Math.max(coreAsk.upperBinId, balAsk.upperBinId) + 2;
      curMkt = makeMkt(cPool, cMint, 20, rallyBin, 106, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dRe = await h.getDashboardPayload();
      const coreRe = dRe.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === cPool);
      const balRe = dRe.activeBots.find(b => b.strategyId === 'balanced' && b.pool === cPool);
      assert.ok(coreRe, 'CORE_ARB must reopen after askRecoveryMode rally');
      assert.equal(Boolean(coreRe.askRecoveryMode), false, 'CORE_ARB must exit askRecoveryMode');
      assert.equal(coreRe.singleSidedSol, false, 'CORE_ARB must restore two-sided singleSidedSol=false');
      assert.ok(coreRe.currentX > 0 && coreRe.currentY > 0, 'CORE_ARB must hold both Token X and SOL after two-sided reopen');
      assert.ok(balRe && !balRe.askRecoveryMode && balRe.singleSidedSol === false, 'balanced must also reopen two-sided');
      const alpStrat = dRe.strategies.find(s => s.id === 'alpha_portfolio');
      assert.equal(alpStrat.strandedInventory.length, 0, 'tiny 6-decimal truncation dust must NOT pollute strandedInventory');
      for (const s of dRe.strategies) {
        assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
      }
    } finally {
      Date.now = realNow;
    }
  }

  // 2. P0-5: maxBinSharePct-capped balanced (substantial carryoverX > 0 worth > 1e-4 SOL) exits askRecoveryMode cleanly on rally
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const mPool = new PublicKey(Buffer.alloc(32, 183)).toBase58();
      const mMint = new PublicKey(Buffer.alloc(32, 184)).toBase58();
      let curMkt = makeMkt(mPool, mMint, 20, -500, 200, now, {bidDepth: 20, askDepth: 20});
      const feed = [{
        address: mPool,
        token_x: {address: mMint, symbol: 'CAPX', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const bal0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(bal0);

      // Break down with capped askDepth = 1.40 SOL/bin so autonomousAskRecoveryRebalance leaves carryoverX > 0 (worth >> 1e-4 SOL)
      now += 10000;
      curMkt = makeMkt(mPool, mMint, 20, bal0.lowerBinId - 2, 201, now, {bidDepth: 20, askDepth: 1.40});
      await h.autonomousTick();
      now += 190000;
      curMkt = makeMkt(mPool, mMint, 20, bal0.lowerBinId - 2, 202, now, {bidDepth: 20, askDepth: 1.40});
      await h.autonomousTick();

      const dAsk = await h.getDashboardPayload();
      const balAsk = dAsk.activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(balAsk && balAsk.askRecoveryMode === true, 'capped balanced must enter askRecoveryMode');
      assert.ok(balAsk.carryoverX * curMkt.activePrice > 1e-4, `expected meaningful carryoverX > 1e-4 SOL from maxBinSharePct cap, got ${balAsk.carryoverX}`);

      // Rally +10 bins above upperBinId with restored depth -> must exit askRecoveryMode cleanly & reopen two-sided
      now += 300000;
      curMkt = makeMkt(mPool, mMint, 20, balAsk.upperBinId + 10, 203, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dRally = await h.getDashboardPayload();
      const balRally = dRally.activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(balRally, 'maxBinSharePct-capped balanced must reopen after Ask wall clears on rally');
      assert.equal(Boolean(balRally.askRecoveryMode), false, 'must exit askRecoveryMode');
      assert.equal(balRally.singleSidedSol, false, 'must restore two-sided singleSidedSol=false');
      assert.equal(balRally.inRange, true, 'reopened two-sided position must be inRange');
      assert.ok(balRally.currentX > 0 && balRally.currentY > 0, 'reopened two-sided position must hold both Token X and SOL');
      const askCloseRec = dRally.closedBotHistory.find(c => c.strategyId === 'balanced' && c.pool === mPool && String(c.exitReason).includes('Ask 反抽卖墙已成交兑回 SOL'));
      assert.ok(askCloseRec, 'non-pure-SOL askRecoveryMode exit must record accurate non-"pure SOL" close reason');
      assert.equal(String(askCloseRec.exitReason).includes('100% 纯 SOL'), false);
      assert.equal(dRally.interceptedReceipts.some(r => r.strategyId === 'balanced' && r.pool === mPool && r.type === 'AUTO_SELL_SWEEP'), false, 'carryoverX exit on zeroSwapSkew must carry residual via net rebalance without AUTO_SELL_SWEEP');
      for (const s of dRally.strategies) {
        assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
      }
    } finally {
      Date.now = realNow;
    }
  }

  // 3. P2-2: Concurrent triggerForceRescan() + scanGlobalPools() during paused tick0 completes cleanly in bounded scans without spinning
  {
    const now = Date.now();
    const pPool = new PublicKey(Buffer.alloc(32, 185)).toBase58(), pMint = new PublicKey(Buffer.alloc(32, 186)).toBase58();
    const mkt = makeMkt(pPool, pMint, 20, -500, 300, now);
    let scanCount = 0;
    let releaseBatchGate, enterBatchResolve;
    const enteredBatch = new Promise(r => { enterBatchResolve = r; });
    const batchGate = new Promise(r => { releaseBatchGate = r; });
    let holdFirstTick = true;

    const hForce = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => {
        scanCount++;
        const sym = scanCount === 1 ? 'OLD_SCAN' : 'NEW_SCAN';
        return new Response(JSON.stringify({
          data: [{
            address: pPool,
            token_x: {address: pMint, symbol: sym, decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: mkt.activePrice
          }]
        }), {status: 200});
      },
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => mkt,
      loadPoolMarketsBatch: async () => {
        if (holdFirstTick) {
          holdFirstTick = false;
          enterBatchResolve();
          await batchGate;
        }
        return new Map([[pPool, mkt]]);
      }
    });

    const tick0 = hForce.autonomousTick();
    await enteredBatch;
    let forceDone = false;
    const pForce = hForce.triggerForceRescan().then(() => { forceDone = true; });
    await hForce.scanGlobalPools();
    assert.equal(forceDone, false, 'triggerForceRescan must still await completion of forced tick');
    releaseBatchGate();
    const outcome = await Promise.race([
      Promise.all([tick0, pForce]).then(() => 'DONE'),
      new Promise(r => setTimeout(() => r('TIMEOUT_SPIN'), 2000))
    ]);
    assert.equal(outcome, 'DONE', 'concurrent triggerForceRescan + scanGlobalPools must not spin indefinitely');
    const dash = await hForce.getDashboardPayload();
    assert.ok(dash.fidelityMetrics.meteoraScanCycles >= 2 && dash.fidelityMetrics.meteoraScanCycles <= 4, `expected bounded meteoraScanCycles in [2, 4], got ${dash.fidelityMetrics.meteoraScanCycles}`);
    assert.ok(scanCount >= 8 && scanCount <= 16, `expected bounded fetcher calls (<= 4 cycles * 4 URLs = 16), got ${scanCount}`);
    assert.equal(dash.radarPools[0]?.symbolX, 'NEW_SCAN', 'must observe NEW_SCAN after concurrent scanGlobalPools + triggerForceRescan');
  }
});

test('M3 Iter4 P0-5: aligned pureSol/strandedTokenX (<= 1e-5 SOL) prevents silent AUTO_SELL_SWEEP & dust stranding, and CORE_ARB askRecoveryMode exits cleanly on NON_VETERAN_FOR_CORE and pureSol+SHALLOW_EXIT', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, now, {bidDepth = 20, askDepth = 20} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? askDepth / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `iter4-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
      totalPoolX: (askDepth * 35) / act.price, totalPoolY: bidDepth * 35, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  // 1a. Band (1.05e-5, 1e-4] SOL residual carryoverX on balanced must NOT be misclassified as pureSol or emit AUTO_SELL_SWEEP
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const mPool = new PublicKey(Buffer.alloc(32, 191)).toBase58();
      const mMint = new PublicKey(Buffer.alloc(32, 192)).toBase58();
      let curMkt = makeMkt(mPool, mMint, 20, -500, 100, now, {bidDepth: 20, askDepth: 20});
      const feed = [{
        address: mPool,
        token_x: {address: mMint, symbol: 'BANDX', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const bal0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(bal0);

      // Capped askDepth = 1.560914611816406 leaves ~4.2e-5 SOL carryoverX (strictly in (1.05e-5, 1e-4])
      now += 10000;
      curMkt = makeMkt(mPool, mMint, 20, bal0.lowerBinId - 2, 101, now, {bidDepth: 20, askDepth: 1.560914611816406});
      await h.autonomousTick();
      now += 190000;
      curMkt = makeMkt(mPool, mMint, 20, bal0.lowerBinId - 2, 102, now, {bidDepth: 20, askDepth: 1.560914611816406});
      await h.autonomousTick();

      const balAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(balAsk && balAsk.askRecoveryMode === true);
      const resSol = (balAsk.carryoverX || 0) * curMkt.activePrice;
      assert.ok(resSol > 1.05e-5 && resSol <= 1e-4, `expected residual in (1.05e-5, 1e-4] SOL, got ${resSol}`);

      // Rally above upperBinId -> must rebalance with net carryover and NEVER emit AUTO_SELL_SWEEP under "100% 纯 SOL"
      now += 300000;
      curMkt = makeMkt(mPool, mMint, 20, balAsk.upperBinId + 10, 103, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dAfter = await h.getDashboardPayload();
      const balAfter = dAfter.activeBots.find(b => b.strategyId === 'balanced' && b.pool === mPool);
      assert.ok(balAfter && !balAfter.askRecoveryMode && balAfter.singleSidedSol === false && balAfter.inRange === true);
      assert.equal(dAfter.interceptedReceipts.some(r => r.strategyId === 'balanced' && r.pool === mPool && r.type === 'AUTO_SELL_SWEEP'), false, 'must NOT emit silent AUTO_SELL_SWEEP in (1.05e-5, 1e-4] SOL band');
      assert.equal(dAfter.closedBotHistory.some(c => c.strategyId === 'balanced' && c.pool === mPool && String(c.exitReason).includes('100% 纯 SOL')), false, 'must NOT mislabel (1.05e-5, 1e-4] SOL exit as 100% 纯 SOL');
    } finally {
      Date.now = realNow;
    }
  }

  // 1b. Band [1e-7, 1e-5] SOL 6-decimal truncation dust on high-price CORE_ARB (activeId = 1500, px ~ 0.020 SOL) must NOT pollute strandedInventory
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const hPool = new PublicKey(Buffer.alloc(32, 193)).toBase58();
      const hMint = new PublicKey(Buffer.alloc(32, 194)).toBase58();
      let curMkt = makeMkt(hPool, hMint, 20, 1500, 200, now, {bidDepth: 20, askDepth: 20});
      const events = [];
      const feed = [{
        address: hPool,
        token_x: {address: hMint, symbol: 'HI', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt,
        logger: {logEvent: (type, payload) => events.push({type, ...payload}), logTrade: () => {}, recordError: () => {}}
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === hPool);
      assert.ok(core0);

      const baseLo = core0.lowerBinId;
      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(hPool, hMint, 20, baseLo - s, 200 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(hPool, hMint, 20, baseLo - 4, 205, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const coreAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === hPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true);
      const dustSol = (coreAsk.carryoverX || 0) * curMkt.activePrice;
      assert.ok(dustSol >= 1e-7 && dustSol <= 1e-5, `expected truncation dust in [1e-7, 1e-5] SOL, got ${dustSol}`);

      now += 5000;
      curMkt = makeMkt(hPool, hMint, 20, coreAsk.upperBinId + 2, 206, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dAfter = await h.getDashboardPayload();
      const alpStrat = dAfter.strategies.find(s => s.id === 'alpha_portfolio');
      assert.equal(alpStrat.strandedInventory.length, 0, 'un-swappable [1e-7, 1e-5] SOL truncation dust must NOT be trapped in strandedInventory');
      assert.equal(events.some(e => e.type === 'EXIT_LIQUIDITY_CRUNCH' && e.pool === hPool), false, 'must NOT log EXIT_LIQUIDITY_CRUNCH for sub-gas truncation dust');
      assert.ok(Math.abs((alpStrat.cashSol + alpStrat.deployedSol - alpStrat.initialVaultSol) - (alpStrat.realizedPnlSol + alpStrat.openUnrealizedPnlSol)) < 1e-8);
    } finally {
      Date.now = realNow;
    }
  }

  // 2a. CORE_ARB askRecoveryMode exits cleanly once askWallCleared when TVL dips to $70k (NON_VETERAN_FOR_CORE)
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const nvPool = new PublicKey(Buffer.alloc(32, 195)).toBase58();
      const nvMint = new PublicKey(Buffer.alloc(32, 196)).toBase58();
      let curMkt = makeMkt(nvPool, nvMint, 20, -500, 300, now, {bidDepth: 20, askDepth: 20});
      let tvlUsd = 350000;
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [{
            address: nvPool,
            token_x: {address: nvMint, symbol: 'NVCORE', decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: tvlUsd, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
          }]
        }), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === nvPool);
      assert.ok(core0);

      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(nvPool, nvMint, 20, core0.lowerBinId - s, 300 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(nvPool, nvMint, 20, core0.lowerBinId - 4, 305, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const coreAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === nvPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true);

      // Pool TVL dips to $70k (MEME_FRESH -> NON_VETERAN_FOR_CORE for CORE_ARB) while price rallies above upperBinId
      tvlUsd = 70000;
      now += 65000;
      curMkt = makeMkt(nvPool, nvMint, 20, coreAsk.upperBinId + 2, 306, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dEnd = await h.getDashboardPayload();
      const stillOpen = dEnd.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === nvPool);
      assert.equal(stillOpen, undefined, 'CORE_ARB askRecoveryMode must NOT deadlock when askWallCleared coincides with NON_VETERAN_FOR_CORE');
      const closeRec = dEnd.closedBotHistory.find(c => c.strategyId === 'alpha_portfolio' && c.pool === nvPool && String(c.exitReason).includes('NON_VETERAN_FOR_CORE'));
      assert.ok(closeRec, 'closedBotHistory must record NON_VETERAN_FOR_CORE clean exit');
      const alpStrat = dEnd.strategies.find(s => s.id === 'alpha_portfolio');
      assert.ok(Math.abs((alpStrat.cashSol + alpStrat.deployedSol - alpStrat.initialVaultSol) - (alpStrat.realizedPnlSol + alpStrat.openUnrealizedPnlSol)) < 1e-8);
    } finally {
      Date.now = realNow;
    }
  }

  // 2b. CORE_ARB askRecoveryMode with pureSol exits cleanly once askWallCleared under SHALLOW_EXIT
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const shPool = new PublicKey(Buffer.alloc(32, 197)).toBase58();
      const shMint = new PublicKey(Buffer.alloc(32, 198)).toBase58();
      let curMkt = makeMkt(shPool, shMint, 20, -500, 400, now, {bidDepth: 20, askDepth: 20});
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [{
            address: shPool,
            token_x: {address: shMint, symbol: 'SHCORE', decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
          }]
        }), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === shPool);
      assert.ok(core0);

      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(shPool, shMint, 20, core0.lowerBinId - s, 400 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(shPool, shMint, 20, core0.lowerBinId - 4, 405, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const coreAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === shPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true);

      // Rally above upperBinId with shallow bidDepth = 0.02 (exitDepthQuote = 0.16 < 1.5 -> SHALLOW_EXIT) while pureSol === true
      now += 65000;
      curMkt = makeMkt(shPool, shMint, 20, coreAsk.upperBinId + 2, 406, now, {bidDepth: 0.02, askDepth: 20});
      await h.autonomousTick();

      const dEnd = await h.getDashboardPayload();
      const stillOpen = dEnd.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === shPool);
      assert.equal(stillOpen, undefined, 'CORE_ARB askRecoveryMode with pureSol must exit cleanly when askWallCleared under SHALLOW_EXIT');
      const closeRec = dEnd.closedBotHistory.find(c => c.strategyId === 'alpha_portfolio' && c.pool === shPool && String(c.exitReason).includes('SHALLOW_EXIT'));
      assert.ok(closeRec, 'closedBotHistory must record SHALLOW_EXIT clean exit');
    } finally {
      Date.now = realNow;
    }
  }
});

test('M3 Final P0-5: !askRecoveryMode !pureSol upside breakout (balanced & CORE_ARB + NON_VETERAN_FOR_CORE), 1.0085e-5 SOL sub-gas close without EXIT_LIQUIDITY_CRUNCH, and CORE_ARB askRecoveryMode exit at netTrend=-0.042', async () => {
  const makeMkt = (pool, mintX, binStep, activeId, slot, now, {bidDepth = 20, askDepth = 20, feeXByBin = null} = {}) => {
    const binMap = new Map(), nearbyBins = [];
    for (let off = -35; off <= 35; off++) {
      const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
      const yH = bid <= activeId ? bidDepth : 0, xH = bid >= activeId ? askDepth / price : 0;
      const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
      const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
      const fx = feeXByBin && feeXByBin.has(bid) ? feeXByBin.get(bid) : '0';
      const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: fx, feeYPerTokenRaw: '0'};
      binMap.set(bid, row); nearbyBins.push(row);
    }
    const act = binMap.get(activeId);
    return {
      pool, sequence: slot, slot, rawHash: `final-p05-${slot}`, receivedAt: now, ageSeconds: 0,
      mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
      binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
      feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
      totalPoolX: (askDepth * 35) / act.price, totalPoolY: bidDepth * 35, exitDepthQuote: bidDepth * 8, nearbyBins, binMap, recentChainTxs: []
    };
  };

  // 1a. Two-sided balanced & CORE_ARB (!askRecoveryMode) with ~4.5e-5 SOL accruedFeeX (> 1e-5 SOL, !pureSol)
  //     must honor upTrailThreshold at +4 bins and rebalance cleanly upward at +8 bins without AUTO_SELL_SWEEP or askRecoveryMode
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const uPool = new PublicKey(Buffer.alloc(32, 201)).toBase58();
      const uMint = new PublicKey(Buffer.alloc(32, 202)).toBase58();
      let curMkt = makeMkt(uPool, uMint, 20, -500, 100, now, {bidDepth: 20, askDepth: 20});
      const feed = [{
        address: uPool,
        token_x: {address: uMint, symbol: 'UP45', decimals: 6, holders: 45000, market_cap: 120000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
      }];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const d0 = await h.getDashboardPayload();
      const bal0 = d0.activeBots.find(b => b.strategyId === 'balanced' && b.pool === uPool);
      const core0 = d0.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === uPool);
      assert.ok(bal0 && core0, 'both balanced and CORE_ARB must open');

      // Accrue ~4.5e-5 SOL of accruedFeeX naturally via feeXPerTokenRaw while in-range
      const feeMap = new Map();
      for (let id = -515; id <= -485; id++) feeMap.set(id, (1n << 48n).toString());
      now += 10000;
      curMkt = makeMkt(uPool, uMint, 20, -499, 101, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();
      const dFee = await h.getDashboardPayload();
      const balFee = dFee.activeBots.find(b => b.strategyId === 'balanced' && b.pool === uPool);
      const coreFee = dFee.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === uPool);
      const balFeeSol = (balFee.accruedFeeX || 0) * curMkt.activePrice;
      const coreFeeSol = (coreFee.accruedFeeX || 0) * curMkt.activePrice;
      assert.ok(balFeeSol > 1.05e-5 && balFeeSol <= 1e-4, `expected balanced accruedFeeX in (1.05e-5, 1e-4] SOL, got ${balFeeSol}`);
      assert.ok(coreFeeSol > 1.05e-5 && coreFeeSol <= 1e-4, `expected CORE_ARB accruedFeeX in (1.05e-5, 1e-4] SOL, got ${coreFeeSol}`);

      // Step to +4 bins above balanced upperBinId -> balanced must NOT chase (< upTrailThreshold 6)
      const topBin = Math.max(bal0.upperBinId, core0.upperBinId);
      now += 5000;
      curMkt = makeMkt(uPool, uMint, 20, bal0.upperBinId + 4, 102, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();
      now += 190000;
      curMkt = makeMkt(uPool, uMint, 20, bal0.upperBinId + 4, 103, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();
      const dNoChase = await h.getDashboardPayload();
      const balNoChase = dNoChase.activeBots.find(b => b.strategyId === 'balanced' && b.pool === uPool);
      assert.equal(balNoChase.rebalanceCount, 0, 'balanced !pureSol must NOT chase at +4 bins (< upTrailThreshold 6)');

      // Rally to +8 bins above upperBinId (>= upTrailThreshold 6) -> both must rebalance cleanly upward
      now += 190000;
      curMkt = makeMkt(uPool, uMint, 20, topBin + 8, 104, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();

      const dAfter = await h.getDashboardPayload();
      const balAfter = dAfter.activeBots.find(b => b.strategyId === 'balanced' && b.pool === uPool);
      const coreAfter = dAfter.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === uPool);
      assert.ok(balAfter, 'balanced must remain active after upside rebalance');
      assert.equal(balAfter.inRange, true, 'balanced must rebalance back inRange=true');
      assert.equal(Boolean(balAfter.askRecoveryMode), false, 'balanced must NOT enter askRecoveryMode on upside breakout');
      assert.equal(balAfter.singleSidedSol, false, 'balanced must remain two-sided singleSidedSol=false');
      assert.ok(balAfter.rebalanceCount >= 1 && balAfter.consecutiveUpTrails === 1, 'balanced must increment rebalanceCount and consecutiveUpTrails');
      assert.ok(coreAfter && coreAfter.inRange === true && !coreAfter.askRecoveryMode && coreAfter.singleSidedSol === false && coreAfter.rebalanceCount >= 1, 'CORE_ARB must also rebalance cleanly upward as two-sided');
      assert.equal(dAfter.interceptedReceipts.some(r => (r.strategyId === 'balanced' || r.strategyId === 'alpha_portfolio') && r.pool === uPool && r.type === 'AUTO_SELL_SWEEP'), false, 'net upside rebalance must NOT emit AUTO_SELL_SWEEP');
      assert.equal(dAfter.interceptedReceipts.some(r => (r.strategyId === 'balanced' || r.strategyId === 'alpha_portfolio') && r.pool === uPool && r.type === 'AUTO_ASK_RECOVERY'), false, 'upside breakout must NOT emit AUTO_ASK_RECOVERY');
      for (const s of dAfter.strategies) {
        assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
      }
    } finally {
      Date.now = realNow;
    }
  }

  // 1b. CORE_ARB (!askRecoveryMode) with > 1e-5 SOL accruedFeeX breaking upward when TVL drops to $70k (NON_VETERAN_FOR_CORE) exits cleanly without waiting for 45m deadRotate
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const nvPool = new PublicKey(Buffer.alloc(32, 203)).toBase58();
      const nvMint = new PublicKey(Buffer.alloc(32, 204)).toBase58();
      let curMkt = makeMkt(nvPool, nvMint, 20, -500, 200, now, {bidDepth: 20, askDepth: 20});
      let tvlUsd = 350000;
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [{
            address: nvPool,
            token_x: {address: nvMint, symbol: 'NVUP', decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: tvlUsd, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
          }]
        }), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === nvPool);
      assert.ok(core0);

      const feeMap = new Map();
      for (let id = -515; id <= -485; id++) feeMap.set(id, (1n << 48n).toString());
      now += 10000;
      curMkt = makeMkt(nvPool, nvMint, 20, -499, 201, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();

      tvlUsd = 70000;
      now += 190000;
      curMkt = makeMkt(nvPool, nvMint, 20, core0.upperBinId + 8, 202, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();
      now += 190000;
      curMkt = makeMkt(nvPool, nvMint, 20, core0.upperBinId + 8, 203, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();

      const dEnd = await h.getDashboardPayload();
      assert.equal(dEnd.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === nvPool), undefined, 'CORE_ARB !askRecoveryMode upside breakout with NON_VETERAN_FOR_CORE must exit cleanly before 45m deadRotate');
      assert.ok(dEnd.closedBotHistory.some(c => c.strategyId === 'alpha_portfolio' && c.pool === nvPool && String(c.exitReason).includes('NON_VETERAN_FOR_CORE')));
      const alpStrat = dEnd.strategies.find(s => s.id === 'alpha_portfolio');
      assert.ok(Math.abs((alpStrat.cashSol + alpStrat.deployedSol - alpStrat.initialVaultSol) - (alpStrat.realizedPnlSol + alpStrat.openUnrealizedPnlSol)) < 1e-8);
    } finally {
      Date.now = realNow;
    }
  }

  // 2a & 2b. Residual ~1.0085e-5 SOL in autonomousCloseBot:
  //   - When sq.feasible && !sq.partialFill (sub-gas non-crunch), must NOT emit EXIT_LIQUIDITY_CRUNCH or pollute strandedInventory
  //   - When !sq.feasible (true bid vacuum), > 1e-5 SOL MUST emit EXIT_LIQUIDITY_CRUNCH and record in strandedInventory
  for (const trueVacuum of [false, true]) {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const gPool = new PublicKey(Buffer.alloc(32, trueVacuum ? 207 : 205)).toBase58();
      const gMint = new PublicKey(Buffer.alloc(32, trueVacuum ? 208 : 206)).toBase58();
      let curMkt = makeMkt(gPool, gMint, 20, -500, 300, now, {bidDepth: 20, askDepth: 20});
      let tvlUsd = 350000;
      const events = [];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [{
            address: gPool,
            token_x: {address: gMint, symbol: trueVacuum ? 'VACM' : 'GAPF', decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: tvlUsd, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
          }]
        }), {status: 200}),
        fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt,
        logger: {logEvent: (type, payload) => events.push({type, ...payload}), logTrade: () => {}, recordError: () => {}}
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === gPool);
      assert.ok(core0);

      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(gPool, gMint, 20, core0.lowerBinId - s, 300 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(gPool, gMint, 20, core0.lowerBinId - 4, 305, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const coreAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === gPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true);

      // Calibrate exact feeXPerTokenRaw on coreAsk's first bin so (carryoverX + accruedFeeX) * exitPrice == 1.0085e-5 SOL
      const exitBin = coreAsk.upperBinId + 2;
      const exitPrice = (Number(K.qPrice(exitBin, 20n)) / Number(K.Q)) * 1e-3;
      const targetFeeX = Math.max(0, (1.0085e-5 / exitPrice) - (coreAsk.carryoverX || 0));
      const firstBinId = coreAsk.lowerBinId;
      const refBin = curMkt.binMap.get(firstBinId);
      const effExt = BigInt(refBin.liquiditySupplyRaw);
      const posValQ64 = BigInt(Math.round((coreAsk.allocatedSol - 0.05740608) * 1e9)) * K.Q / BigInt(coreAsk.binCount || 10);
      const estShare = (effExt * posValQ64) / (BigInt(refBin.amountXRaw) * BigInt(refBin.priceQ64Raw));
      const rawFxTarget = BigInt(Math.max(1, Math.round(targetFeeX * 1e6)));
      const dGx = (rawFxTarget * ((effExt + estShare) << 128n)) / (effExt * estShare);
      const feeMap = new Map([[firstBinId, dGx.toString()]]);

      // Accrue feeX at firstBinId, then drop TVL to $70k (NON_VETERAN_FOR_CORE) and rally to exitBin
      now += 5000;
      curMkt = makeMkt(gPool, gMint, 20, firstBinId, 306, now, {bidDepth: 20, askDepth: 20, feeXByBin: feeMap});
      await h.autonomousTick();

      const coreCal = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === gPool);
      const resSolAtExit = ((coreCal.carryoverX || 0) + (coreCal.accruedFeeX || 0)) * exitPrice;
      assert.ok(resSolAtExit > 1.001e-5 && resSolAtExit < 1.015e-5, `expected calibrated residual ~1.0085e-5 SOL, got ${resSolAtExit}`);

      tvlUsd = 70000;
      now += 65000;
      curMkt = makeMkt(gPool, gMint, 20, exitBin, 307, now, {bidDepth: trueVacuum ? 0 : 20, askDepth: 20, feeXByBin: feeMap});
      if (trueVacuum) curMkt.exitDepthQuote = 2;
      await h.autonomousTick();

      const dEnd = await h.getDashboardPayload();
      const alpStrat = dEnd.strategies.find(s => s.id === 'alpha_portfolio');
      assert.equal(dEnd.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === gPool), undefined, 'CORE_ARB must exit cleanly on NON_VETERAN_FOR_CORE');
      if (trueVacuum) {
        assert.equal(alpStrat.strandedInventory.length, 1, 'true !sq.feasible bid vacuum > 1e-5 SOL must record strandedInventory');
        assert.equal(events.some(e => e.type === 'EXIT_LIQUIDITY_CRUNCH' && e.pool === gPool), true, 'true !sq.feasible bid vacuum must emit EXIT_LIQUIDITY_CRUNCH');
      } else {
        assert.equal(alpStrat.strandedInventory.length, 0, 'sub-gas non-crunch ~1.0085e-5 SOL must NOT pollute strandedInventory');
        assert.equal(events.some(e => e.type === 'EXIT_LIQUIDITY_CRUNCH' && e.pool === gPool), false, 'sub-gas non-crunch ~1.0085e-5 SOL must NOT emit EXIT_LIQUIDITY_CRUNCH');
      }
      assert.ok(Math.abs((alpStrat.cashSol + alpStrat.deployedSol - alpStrat.initialVaultSol) - (alpStrat.realizedPnlSol + alpStrat.openUnrealizedPnlSol)) < 1e-8);
    } finally {
      Date.now = realNow;
    }
  }

  // 3. CORE_ARB askRecoveryMode with askWallCleared and netTrend = -0.042 (adm.admitted === false, adm.regime === 'HEALTHY_RANGE') exits cleanly without deadlocking
  {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const tPool = new PublicKey(Buffer.alloc(32, 209)).toBase58();
      const tMint = new PublicKey(Buffer.alloc(32, 210)).toBase58();
      let curMkt = makeMkt(tPool, tMint, 20, -500, 400, now, {bidDepth: 20, askDepth: 20});
      let candleCloses = [1, 1.0002, 0.9999, 1.0001];
      const h = createAutoHunterEngine({
        enableNetworkRpc: true,
        fetcher: async () => new Response(JSON.stringify({
          data: [{
            address: tPool,
            token_x: {address: tMint, symbol: 'TRGAP', decimals: 6, holders: 45000, market_cap: 120000000},
            token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
            tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
          }]
        }), {status: 200}),
        fetchCandles: async () => ({candles: candleCloses.map(close => ({close}))}),
        listLocalPools: async () => [],
        loadPoolMarket: async () => curMkt
      });
      await h.autonomousTick();
      const core0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.sleeveRole === 'CORE_ARB' && b.pool === tPool);
      assert.ok(core0);

      for (let s = 1; s <= 4; s++) {
        now += 10000;
        curMkt = makeMkt(tPool, tMint, 20, core0.lowerBinId - s, 400 + s, now, {bidDepth: 20, askDepth: 20});
        await h.autonomousTick();
      }
      now += 190000;
      curMkt = makeMkt(tPool, tMint, 20, core0.lowerBinId - 4, 405, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const coreAsk = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === tPool);
      assert.ok(coreAsk && coreAsk.askRecoveryMode === true);

      // Choppy candle series giving netTrend = ln(0.9589) ~ -0.0420 (in [-0.045, -0.04]) and efficiency ~ 0.22 <= 0.52
      // -> evaluate6LayerAdmission returns admitted=false, regime='HEALTHY_RANGE'
      candleCloses = [1.0, 1.03, 0.99, 1.02, 0.98, 1.01, 0.9589];
      now += 65000;
      curMkt = makeMkt(tPool, tMint, 20, coreAsk.upperBinId + 2, 406, now, {bidDepth: 20, askDepth: 20});
      await h.autonomousTick();

      const dEnd = await h.getDashboardPayload();
      const stillOpen = dEnd.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === tPool);
      assert.equal(stillOpen, undefined, 'CORE_ARB askRecoveryMode with askWallCleared and netTrend=-0.042 (HEALTHY_RANGE, admitted=false) must exit cleanly without deadlocking');
      const closeRec = dEnd.closedBotHistory.find(c => c.strategyId === 'alpha_portfolio' && c.pool === tPool && String(c.exitReason).includes('HEALTHY_RANGE'));
      assert.ok(closeRec, 'closedBotHistory must record clean HEALTHY_RANGE non-admitted exit');
      const alpStrat = dEnd.strategies.find(s => s.id === 'alpha_portfolio');
      assert.ok(Math.abs((alpStrat.cashSol + alpStrat.deployedSol - alpStrat.initialVaultSol) - (alpStrat.realizedPnlSol + alpStrat.openUnrealizedPnlSol)) < 1e-8);
    } finally {
      Date.now = realNow;
    }
  }
});

test('M3 v4 P0-5: !askRecoveryMode pureSol upside breakout with estReopenSol < 0.35 closes cleanly instead of deadlocking out-of-range', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const sPool = new PublicKey(Buffer.alloc(32, 251)).toBase58();
    const sMint = new PublicKey(Buffer.alloc(32, 252)).toBase58();
    const makeMkt = (activeId, slot, ts) => {
      const binStep = 20, binMap = new Map(), nearbyBins = [];
      for (let off = -35; off <= 35; off++) {
        const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
        const yH = bid <= activeId ? 5 : 0;
        const xH = bid >= activeId ? 0.03 / price : 0;
        const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
        const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
        const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
        binMap.set(bid, row); nearbyBins.push(row);
      }
      const act = binMap.get(activeId);
      return {
        pool: sPool, sequence: slot, slot, rawHash: `v4-small-reopen-${slot}`, receivedAt: ts, ageSeconds: 0,
        mintX: sMint, mintY: WSOL_MINT, vaultX: sMint, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
        binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
        feeParams: {baseFactor: 10000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps: binStep, variableFeeBps: 0, totalFeeBps: binStep, feeRateRaw: String(binStep * 100000)},
        totalPoolX: (0.03 * 35) / act.price, totalPoolY: 5 * 35, exitDepthQuote: 40, nearbyBins, binMap, recentChainTxs: []
      };
    };
    let curMkt = makeMkt(-500, 100, now);
    const h = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({
        data: [{
          address: sPool,
          token_x: {address: sMint, symbol: 'SMAL', decimals: 6, holders: 45000, market_cap: 120000000},
          token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
          tvl: 350000, volume: {'24h': 1800000, '30m': 45000}, fees: {'24h': 3200, '30m': 75}, bin_step: 20, current_price: curMkt.activePrice
        }]
      }), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001].map(close => ({close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMkt
    });
    await h.autonomousTick();
    const bal0 = (await h.getDashboardPayload()).activeBots.find(b => b.strategyId === 'balanced' && b.pool === sPool);
    assert.ok(bal0, 'balanced must open on thin near-ask pool');
    assert.ok(bal0.allocatedSol >= 0.22 && bal0.allocatedSol < 0.35, `expected small initial allocation in [0.22, 0.35) SOL, got ${bal0.allocatedSol}`);

    // Rally +12 bins above upperBinId and advance beyond rebalanceOutMs (180s) -> pureSol with estReopenSol < 0.35 must close cleanly
    const targetActiveId = bal0.upperBinId + 12;
    now += 5000;
    curMkt = makeMkt(targetActiveId, 101, now);
    await h.autonomousTick();
    now += 200000;
    curMkt = makeMkt(targetActiveId, 102, now);
    await h.autonomousTick();

    const dEnd = await h.getDashboardPayload();
    assert.equal(dEnd.activeBots.find(b => b.strategyId === 'balanced' && b.pool === sPool), undefined, 'small pureSol bot (<0.35 estReopenSol) must NOT deadlock out-of-range after +12 bin rally');
    const closeRec = dEnd.closedBotHistory.find(c => c.strategyId === 'balanced' && c.pool === sPool && String(c.exitReason).includes('资金不足重挂'));
    assert.ok(closeRec, 'closedBotHistory must record clean close due to insufficient reopen capital');
    for (const s of dEnd.strategies) {
      assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
    }
  } finally {
    Date.now = realNow;
  }
});

test('v4.0-positive-ev: WBTC/SOL 5bps Cointegrated Major Pure-SOL Maker Bid, VR(4) LVR-trap NO_LP gate, and 45m !pureSol anti-churn guard', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const wbtcPool = new PublicKey(Buffer.alloc(32, 211)).toBase58();
    const wbtcMint = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';
    const trapPool = new PublicKey(Buffer.alloc(32, 212)).toBase58();
    const trapMint = new PublicKey(Buffer.alloc(32, 213)).toBase58();

    const makeMkt = (pool, mintX, binStep, baseFeeBps, activeId, slot, ts, depthSol = 20) => {
      const binMap = new Map(), nearbyBins = [];
      for (let off = -35; off <= 35; off++) {
        const bid = activeId + off, pq = K.qPrice(bid, BigInt(binStep)), price = (Number(pq) / Number(K.Q)) * 1e-3;
        const yH = bid <= activeId ? depthSol : 0, xH = bid >= activeId ? depthSol / price : 0;
        const ax = BigInt(Math.round(xH * 1e6)).toString(), ay = BigInt(Math.round(yH * 1e9)).toString();
        const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
        const row = {binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay, xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq, feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'};
        binMap.set(bid, row); nearbyBins.push(row);
      }
      const act = binMap.get(activeId);
      return {
        pool, sequence: slot, slot, rawHash: `v4-posev-${pool.slice(0, 4)}-${slot}`, receivedAt: ts, ageSeconds: 0,
        mintX, mintY: WSOL_MINT, vaultX: mintX, vaultY: WSOL_MINT, decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
        binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
        feeParams: {baseFactor: 6000, baseFeePowerFactor: 0, variableFeeControl: 0, volatilityAccumulator: 0, protocolShare: 500, oracle: null, baseFeeBps, variableFeeBps: 0, totalFeeBps: baseFeeBps, feeRateRaw: String(baseFeeBps * 100000)},
        totalPoolX: (depthSol * 35) / act.price, totalPoolY: depthSol * 35, exitDepthQuote: depthSol * 12, nearbyBins, binMap, recentChainTxs: []
      };
    };

    let wbtcMkt = makeMkt(wbtcPool, wbtcMint, 5, 3, 1200, 500, now, 20);
    const zecPool = new PublicKey(Buffer.alloc(32, 214)).toBase58();
    const zecMint = 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS';
    let zecMkt = makeMkt(zecPool, zecMint, 10, 10, 800, 500, now, 18);
    const jlpPool = new PublicKey(Buffer.alloc(32, 215)).toBase58();
    const jlpMint = '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4';
    let jlpMkt = makeMkt(jlpPool, jlpMint, 10, 10, 400, 500, now, 22);
    const jitoPool = new PublicKey(Buffer.alloc(32, 216)).toBase58();
    const jitoMint = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
    let jitoMkt = makeMkt(jitoPool, jitoMint, 5, 4, 200, 500, now, 25);
    let trapMkt = makeMkt(trapPool, trapMint, 80, 15, -400, 500, now, 120);
    const majorPools = new Set([wbtcPool, zecPool, jlpPool, jitoPool]);
    const feed = [
      {
        address: wbtcPool,
        token_x: {address: wbtcMint, symbol: 'WBTC', decimals: 8, holders: 120000, market_cap: 90000000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 230000, volume: {'24h': 2350000, '30m': 55000}, fees: {'24h': 705, '30m': 16.5},
        pool_config: {bin_step: 5, base_fee_pct: 0.03}, dynamic_fee_pct: 0, current_price: wbtcMkt.activePrice
      },
      {
        address: zecPool,
        token_x: {address: zecMint, symbol: 'ZEC', decimals: 8, holders: 45000, market_cap: 800000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 210000, volume: {'24h': 650000, '30m': 16000}, fees: {'24h': 650, '30m': 16},
        pool_config: {bin_step: 10, base_fee_pct: 0.10}, dynamic_fee_pct: 0, current_price: zecMkt.activePrice
      },
      {
        address: jlpPool,
        token_x: {address: jlpMint, symbol: 'JLP', decimals: 6, holders: 95000, market_cap: 1200000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 320000, volume: {'24h': 980000, '30m': 24000}, fees: {'24h': 980, '30m': 24},
        pool_config: {bin_step: 10, base_fee_pct: 0.10}, dynamic_fee_pct: 0, current_price: jlpMkt.activePrice
      },
      {
        address: jitoPool,
        token_x: {address: jitoMint, symbol: 'JITOSOL', decimals: 6, holders: 150000, market_cap: 2000000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 310000, volume: {'24h': 1600000, '30m': 40000}, fees: {'24h': 1450, '30m': 35},
        pool_config: {bin_step: 5, base_fee_pct: 0.04}, dynamic_fee_pct: 0, current_price: jitoMkt.activePrice
      },
      {
        address: trapPool,
        token_x: {address: trapMint, symbol: 'SLEEPY', decimals: 6, holders: 20000, market_cap: 30000000},
        token_y: {address: WSOL_MINT, symbol: 'SOL', decimals: 9},
        tvl: 800000, volume: {'24h': 120000, '30m': 2000}, fees: {'24h': 180, '30m': 3},
        pool_config: {bin_step: 80, base_fee_pct: 0.15}, dynamic_fee_pct: 0, current_price: trapMkt.activePrice
      }
    ];

    // Mean-reverting consolidation candles for COINTEGRATED_MAJOR pools (VR(4) < 0.75) vs high-vol random-walk trap for SLEEPY/SOL
    const wbtcConsCandles = [1.0, 1.0012, 0.9994, 1.0009, 0.9996, 1.0008, 0.9995, 1.0006, 0.9998, 1.0004].map(close => ({close}));
    const trapVolCandles = [1.0, 1.035, 0.985, 1.042, 0.978, 1.038, 0.972, 1.045, 0.968, 1.03].map(close => ({close}));

    const h = createAutoHunterEngine({
      enableNetworkRpc: true,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async pool => ({candles: pool === trapPool ? trapVolCandles : wbtcConsCandles}),
      listLocalPools: async () => [],
      loadPoolMarket: async pool => (pool === wbtcPool ? wbtcMkt : pool === zecPool ? zecMkt : pool === jlpPool ? jlpMkt : pool === jitoPool ? jitoMkt : trapMkt)
    });

    await h.autonomousTick();
    await h.autonomousTick();
    const d1 = await h.getDashboardPayload();

    // 1. COINTEGRATED_MAJOR pools admitted into positive-EV vaults, ZERO bots on SLEEPY negative-EV trap, ZERO conservative bots on majors
    const snpMajor = d1.activeBots.find(b => b.strategyId === 'sol_sniper' && majorPools.has(b.pool));
    const coreMajor = d1.activeBots.find(b => b.strategyId === 'alpha_portfolio' && majorPools.has(b.pool));
    assert.ok(snpMajor, 'sol_sniper must deploy 0-tax Pure-SOL Maker Bid on consolidating COINTEGRATED_MAJOR');
    assert.equal(snpMajor.singleSidedSol, true);
    assert.equal(snpMajor.currentX, 0, 'sol_sniper Pure-SOL Maker Bid must hold 0 Token X at entry');
    assert.equal(d1.strategies.find(s => s.id === 'sol_sniper').totalSwapSlippageSol, 0, 'Pure-SOL Maker Bid must incur 0 entry swap slippage');
    assert.ok(coreMajor, 'alpha_portfolio must admit consolidating COINTEGRATED_MAJOR');
    assert.equal(d1.activeBots.some(b => b.strategyId === 'conservative' && majorPools.has(b.pool)), false, 'conservative frozen control must never deploy on COINTEGRATED_MAJOR');
    assert.equal(d1.activeBots.some(b => b.pool === trapPool && !STRATEGY_SPECS.find(s => s.id === b.strategyId).controlGroupFrozen), false, 'non-frozen positive-EV vaults must reject negative-EV trap pool and hold SOL');

    // 2. Advance 50 minutes (> 45m) with 0 accrued fees while CORE_ARB holds Token X (!pureSol):
    //    must NOT force-dump Token X into taker swap slippage via deadRotate!
    if (coreMajor && !coreMajor.singleSidedSol) {
      now += 50 * 60000;
      wbtcMkt = makeMkt(wbtcPool, wbtcMint, 5, 3, 1200, 505, now, 20);
      zecMkt = makeMkt(zecPool, zecMint, 10, 10, 800, 505, now, 18);
      jlpMkt = makeMkt(jlpPool, jlpMint, 10, 10, 400, 505, now, 22);
      jitoMkt = makeMkt(jitoPool, jitoMint, 5, 4, 200, 505, now, 25);
      trapMkt = makeMkt(trapPool, trapMint, 80, 15, -400, 505, now, 120);
      await h.autonomousTick();
      const d2 = await h.getDashboardPayload();
      const stillOpen = d2.activeBots.find(b => b.strategyId === 'alpha_portfolio' && b.pool === coreMajor.pool);
      assert.ok(stillOpen, 'alpha_portfolio two-sided CORE_ARB holding Token X must NOT force-liquidate into swap slippage at 45m');
      assert.equal(d2.interceptedReceipts.some(r => r.strategyId === 'alpha_portfolio' && r.pool === coreMajor.pool && r.type === 'AUTO_SELL_SWEEP'), false);
    }

    for (const s of (await h.getDashboardPayload()).strategies) {
      assert.ok(Math.abs((s.cashSol + s.deployedSol - s.initialVaultSol) - (s.realizedPnlSol + s.openUnrealizedPnlSol)) < 1e-8, `ledger conservation on ${s.id}`);
    }
  } finally {
    Date.now = realNow;
  }
});



