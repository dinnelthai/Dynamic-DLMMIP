import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer as createHttpServer} from 'node:http';
import {connect as netConnect} from 'node:net';
import {join} from 'node:path';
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

test('T1-HS-1 [P0-1]: canonicalAssetKey & mintX/mintY persistence enforce same-asset dedup across binSteps and MAX_VAULTS_PER_ASSET=2', async () => {
  const {hunterMod, loggerMod, PublicKey} = await loadCockpitBundle();
  const mintShared = makeDeterministicPubkey(PublicKey, 101);
  const pool20 = makeDeterministicPubkey(PublicKey, 102);
  const pool50 = makeDeterministicPubkey(PublicKey, 103);
  const pool80 = makeDeterministicPubkey(PublicKey, 104);

  const m20 = await makeSyntheticMarket({pool: pool20, mintX: mintShared, binStep: 20, activeId: -500, bidDepthSol: 20, askDepthSol: 20});
  const m50 = await makeSyntheticMarket({pool: pool50, mintX: mintShared, binStep: 50, activeId: -200, bidDepthSol: 20, askDepthSol: 20});
  const m80 = await makeSyntheticMarket({pool: pool80, mintX: mintShared, binStep: 80, activeId: -100, bidDepthSol: 20, askDepthSol: 20});
  const mktMap = new Map([[pool20, m20], [pool50, m50], [pool80, m80]]);

  const feed = [
    makeMeteoraPoolCandidate({pool: pool20, mintX: mintShared, symbolX: 'SAMECOIN', binStep: 20, tvl: 600000, vol24h: 3500000, fees24h: 18000, vol30m: 120000, fees30m: 600, currentPrice: m20.activePrice, holders: 20000, marketCap: 25000000}),
    makeMeteoraPoolCandidate({pool: pool50, mintX: mintShared, symbolX: 'SAMECOIN', binStep: 50, tvl: 580000, vol24h: 3400000, fees24h: 17000, vol30m: 110000, fees30m: 580, currentPrice: m50.activePrice, holders: 20000, marketCap: 25000000}),
    makeMeteoraPoolCandidate({pool: pool80, mintX: mintShared, symbolX: 'SAMECOIN', binStep: 80, tvl: 560000, vol24h: 3300000, fees24h: 16000, vol30m: 100000, fees30m: 560, currentPrice: m80.activePrice, holders: 20000, marketCap: 25000000})
  ];

  await withTempDir('e2e-p01-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.001, 0.999, 1.001, 1.002].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mktMap.get(p) ?? null
    });

    try {
      await hunter.autonomousTick();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      assert.ok(dash.activeBots.length >= 1, 'expected at least 1 active bot opened');

      for (const bot of dash.activeBots) {
        assert.equal(bot.mintX, mintShared, 'active bot must persist mintX');
        assert.equal(bot.mintY, WSOL_MINT, 'active bot must persist mintY');
        assert.equal(hunterMod.canonicalAssetKey(bot), mintShared, 'canonicalAssetKey(bot) must return mintX');
      }

      // Per-vault same-asset dedup: no vault may hold > 1 pool of mintShared
      const byVault = new Map();
      for (const bot of dash.activeBots) {
        byVault.set(bot.strategyId, (byVault.get(bot.strategyId) || 0) + 1);
      }
      for (const [sid, count] of byVault.entries()) {
        assert.equal(count, 1, `vault ${sid} must not open multiple binSteps of same mintX (got ${count})`);
      }

      // Non-frozen vaults holding mintShared must be <= MAX_VAULTS_PER_ASSET (2)
      const nonFrozenHolders = dash.activeBots.filter(b => b.strategyId !== 'conservative').length;
      assert.ok(nonFrozenHolders <= 2, `non-frozen vaults holding same mintX must be <= 2 (got ${nonFrozenHolders})`);

      // Checkpoint save & restore must preserve mintX/mintY
      await hunter.flushShutdown();
      const logger2 = loggerMod.createAutopilotLogger({dataDir: dir});
      const hunter2 = hunterMod.createAutoHunterEngine({
        enableNetworkRpc: false,
        logger: logger2,
        fetchCandles: async () => ({candles: []}),
        listLocalPools: async () => [],
        loadPoolMarket: async p => mktMap.get(p) ?? null
      });
      try {
        await hunter2.startLoop();
        hunter2.stopLoop();
        const dash2 = await hunter2.getDashboardPayload();
        for (const bot of dash2.activeBots) {
          assert.equal(bot.mintX, mintShared, 'restored bot must retain mintX');
          assert.equal(bot.mintY, WSOL_MINT, 'restored bot must retain mintY');
        }
      } finally {
        await hunter2.flushShutdown();
        await logger2.flush();
      }
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // (a) Legacy checkpoint missing mintX/mintY must backfill on restoreCheckpoint and dedup against pool50
  await withTempDir('e2e-p01-legacy-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 300_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        balanced: {
          cashSol: 18,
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
              id: 'bot-legacy-no-mints',
              botKey: `balanced:${pool20}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool: pool20,
              // Intentionally omit mintX and mintY to simulate legacy checkpoint
              symbolX: 'SAMECOIN',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldAt,
              openedSlot: 90,
              lastSlot: 99,
              lastRebalanceAt: oldAt,
              outOfRangeSince: null,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'curve',
              lowerBinId: -520,
              upperBinId: -480,
              binCount: 41,
              allocatedSol: 2.0,
              costBasisSol: 2.0,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: false,
              zeroSwapSkew: true,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -505, priceQ64Raw: m20.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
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
      fetchCandles: async () => ({candles: [1, 1.001, 0.999, 1.001, 1.002].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mktMap.get(p) ?? null
    });
    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const balBots = dash.activeBots.filter(b => b.strategyId === 'balanced');
      assert.equal(balBots.length, 1, 'balanced vault must dedup pool50 when legacy pool20 bot is backfilled');
      assert.equal(balBots[0].pool, pool20);
      assert.equal(balBots[0].mintX, mintShared, 'legacy restored bot must backfill mintX');
      assert.equal(balBots[0].mintY, WSOL_MINT, 'legacy restored bot must backfill mintY');
      assert.equal(hunterMod.canonicalAssetKey(balBots[0]), mintShared);
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // (b) autonomousRebalanceBot (conservative, zeroSwapSkew: false) must persist mintX/mintY on newBot
  await withTempDir('e2e-p01-rebalance-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 900_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        conservative: {
          cashSol: 18,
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
              id: 'bot-con-reb',
              botKey: `conservative:${pool20}`,
              strategyId: 'conservative',
              strategyName: '老狗宽幅被动对照',
              strategyLabel: '老狗对照',
              strategyAccent: 'cyan',
              pool: pool20,
              mintX: mintShared,
              mintY: WSOL_MINT,
              symbolX: 'SAMECOIN',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldAt,
              openedSlot: 80,
              lastSlot: 99,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'curve',
              lowerBinId: -540,
              upperBinId: -520,
              binCount: 21,
              allocatedSol: 2.0,
              costBasisSol: 2.0,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: false,
              zeroSwapSkew: false,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -530, priceQ64Raw: m20.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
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
      fetcher: async () => new Response(JSON.stringify({data: [feed[0]]}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.001, 0.999, 1.001, 1.002].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => mktMap.get(p) ?? null
    });
    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const newBot = dash.activeBots.find(b => b.strategyId === 'conservative' && b.pool === pool20);
      assert.ok(newBot, 'conservative out-of-range bot must rebalance into newBot');
      assert.equal(newBot.rebalanceCount, 1, 'rebalanced conservative newBot must have rebalanceCount === 1');
      assert.equal(newBot.mintX, mintShared, 'autonomousRebalanceBot newBot must persist mintX');
      assert.equal(newBot.mintY, WSOL_MINT, 'autonomousRebalanceBot newBot must persist mintY');
      assert.equal(hunterMod.canonicalAssetKey(newBot), mintShared, 'canonicalAssetKey(newBot) must return mintShared');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});

test('T1-HS-2 [P0-2]: auto-hunter blocks hasPermanentDelegateX and hasFreezeAuthorityX on-chain flags', async () => {
  const {hunterMod, PublicKey} = await loadCockpitBundle();
  const poolPerm = makeDeterministicPubkey(PublicKey, 111);
  const mintPerm = makeDeterministicPubkey(PublicKey, 112);
  const poolFreeze = makeDeterministicPubkey(PublicKey, 113);
  const mintFreeze = makeDeterministicPubkey(PublicKey, 114);

  const mPerm = await makeSyntheticMarket({
    pool: poolPerm,
    mintX: mintPerm,
    bidDepthSol: 20,
    askDepthSol: 20,
    hasPermanentDelegateX: true
  });
  const mFreeze = await makeSyntheticMarket({
    pool: poolFreeze,
    mintX: mintFreeze,
    bidDepthSol: 20,
    askDepthSol: 20,
    hasFreezeAuthorityX: true
  });
  const mktMap = new Map([[poolPerm, mPerm], [poolFreeze, mFreeze]]);

  // Notice API omits freeze_authority_disabled=false (defaults true/undefined), so on-chain flags must block it!
  const feed = [
    makeMeteoraPoolCandidate({pool: poolPerm, mintX: mintPerm, symbolX: 'PERMDEL', currentPrice: mPerm.activePrice, freezeAuthorityDisabled: true}),
    makeMeteoraPoolCandidate({pool: poolFreeze, mintX: mintFreeze, symbolX: 'FRZAUTH', currentPrice: mFreeze.activePrice, freezeAuthorityDisabled: true})
  ];

  const hunter = hunterMod.createAutoHunterEngine({
    enableNetworkRpc: true,
    fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
    fetchCandles: async () => ({candles: [1, 1.001, 1.0, 1.001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
    listLocalPools: async () => [],
    loadPoolMarket: async p => mktMap.get(p) ?? null
  });

  await hunter.autonomousTick();
  const dash = await hunter.getDashboardPayload();
  assert.equal(dash.activeBots.length, 0, 'pools with hasPermanentDelegateX or hasFreezeAuthorityX must be blocked');
});

test('T1-HS-3 [P0-3]: bid-vacuum / severe partial-fill decouples baseExitCostSol for infeasibleExitTicks < 3 and retains strandedTokenX on close', async () => {
  const {hunterMod, loggerMod, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 121);
  const mintX = makeDeterministicPubkey(PublicKey, 122);

  let curMkt = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    binStep: 20,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 100
  });
  const feed = [
    makeMeteoraPoolCandidate({
      pool,
      mintX,
      symbolX: 'VACUUM',
      binStep: 20,
      tvl: 800000,
      vol24h: 3000000,
      fees24h: 12000,
      vol30m: 90000,
      fees30m: 300,
      currentPrice: curMkt.activePrice,
      holders: 40000,
      marketCap: 300000000
    })
  ];

  await withTempDir('e2e-p03-stranded-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      stopLossCooldownMs: 3600000,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0002, 0.9999, 1.0001, 1.0002].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMkt
    });

    try {
      // Tick 0: open positions
      await hunter.autonomousTick();
      const openBots = (await hunter.getDashboardPayload()).activeBots;
      assert.ok(openBots.length >= 1, 'expected bot to open on deep healthy market');

      // Tick 1 & Tick 2: severe bid vacuum (only 0.001 SOL dust bid liquidity) -> must NOT false stop-loss on Tick 1 or Tick 2!
      for (const s of [101, 102]) {
        curMkt = await makeSyntheticMarket({
          pool,
          mintX,
          activeId: -500,
          binStep: 20,
          bidDepthSol: 0.001,
          askDepthSol: 20,
          slot: s
        });
        await hunter.autonomousTick();
        const botsNow = (await hunter.getDashboardPayload()).activeBots.filter(b => b.pool === pool);
        assert.ok(
          botsNow.length >= 1,
          `bot must stay alive on Tick ${s - 100} transient bid-vacuum/partial-fill (infeasibleExitTicks < 3)`
        );
      }

      // Tick 3+: 0 bid depth -> escalates at infeasibleExitTicks >= 3 and closes with strandedTokenX retained in vault ledger
      for (const s of [103, 104, 105]) {
        curMkt = await makeSyntheticMarket({
          pool,
          mintX,
          activeId: -500,
          binStep: 20,
          bidDepthSol: 0,
          askDepthSol: 20,
          slot: s
        });
        await hunter.autonomousTick();
      }

      const dashFinal = await hunter.getDashboardPayload();
      const closedWithStranded = dashFinal.closedBotHistory.find(c => c.pool === pool && c.strandedTokenX > 0);
      assert.ok(closedWithStranded, 'expected closed bot record with strandedTokenX > 0');

      const rawEvents = await logger.readRawEventsJsonl();
      const crunchLines = rawEvents
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
        .filter(ev => ev.type === 'EXIT_LIQUIDITY_CRUNCH' && ev.pool === pool);
      assert.ok(crunchLines.some(ev => ev.strandedTokenX > 0), 'EXIT_LIQUIDITY_CRUNCH JSONL event must record strandedTokenX > 0');

      const stratAtClose = dashFinal.strategies.find(s => s.id === closedWithStranded.strategyId);
      assert.ok(stratAtClose, 'expected strategy summary for closed bot');
      const cashAtClose = stratAtClose.cashSol;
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

      // Restore bidDepthSol=20 on subsequent ticks -> stranded tokens must liquidate back into vault cashSol
      for (const s of [106, 107]) {
        curMkt = await makeSyntheticMarket({
          pool,
          mintX,
          activeId: -500,
          binStep: 20,
          bidDepthSol: 20,
          askDepthSol: 20,
          slot: s
        });
        await hunter.autonomousTick();
      }
      const dashRecovered = await hunter.getDashboardPayload();
      const stratAfterRecovery = dashRecovered.strategies.find(s => s.id === closedWithStranded.strategyId);
      assert.ok(
        stratAfterRecovery.cashSol > cashAtClose + 0.01,
        `restoring bidDepthSol=20 must liquidate strandedTokenX into cashSol (atClose=${cashAtClose}, afterRecovery=${stratAfterRecovery.cashSol})`
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});

test('T1-HS-4 [P0-5]: zeroSwapSkew pureSol includes carryoverX + accruedFeeX, checks adm.admitted before close, respects upTrailThreshold & emptyChaseBlocked, and preserves two-sided core', async () => {
  const {hunterMod, loggerMod, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 131);
  const mintX = makeDeterministicPubkey(PublicKey, 132);
  let curMkt = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 200});
  const feed = [
    makeMeteoraPoolCandidate({pool, mintX, symbolX: 'SKEWX', binStep: 20, currentPrice: curMkt.activePrice, holders: 15000, marketCap: 20000000})
  ];

  // 1. Seed checkpoint for 'balanced' (zeroSwapSkew=true) with currentX=0, carryoverX=500, accruedFeeX=50, allocatedSol=2.25 (above -6.5% SL!)
  await withTempDir('e2e-p05-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldOpenedAt = Date.now() - 600_000;
    const oldRebAt = Date.now() - 300_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldOpenedAt,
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
              id: 'bot-bal-carry',
              botKey: `balanced:${pool}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'SKEWX',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldOpenedAt,
              openedSlot: 190,
              lastSlot: 199,
              lastRebalanceAt: oldRebAt,
              outOfRangeSince: oldRebAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'curve',
              lowerBinId: -520,
              upperBinId: -505,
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
              carryoverX: 500, // critical: non-zero carryoverX!
              carryoverY: 0,
              accruedFeeX: 50, // critical: non-zero accruedFeeX!
              accruedFeeY: 0,
              earnedFeesSol: 0.05,
              bins: [{binId: -510, priceQ64Raw: curMkt.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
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
      loadPoolMarket: async () => curMkt
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();

      const dash = await hunter.getDashboardPayload();
      const receipts = dash.interceptedReceipts.filter(r => r.strategyId === 'balanced' && r.pool === pool);
      const soldCarryover = receipts.some(x => x.type === 'AUTO_SELL_SWEEP');
      const fakePureSolThought = dash.decisionFeed.some(
        d => d.message && d.message.includes('零滑点兑回 100% 纯 SOL')
      );
      assert.equal(
        soldCarryover || fakePureSolThought,
        false,
        'must NEVER treat carryoverX + accruedFeeX > 0 as pureSol or dump them via AUTO_SELL_SWEEP'
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 2. Pre-close adm.admitted gate: pureSol balanced bot above upperBinId on NO_LP_NEGATIVE_EV pool must NOT be closed
  await withTempDir('e2e-p05-admitted-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 600_000;
    const lowFeeFeed = [
      makeMeteoraPoolCandidate({
        pool,
        mintX,
        symbolX: 'NEGEV',
        binStep: 20,
        tvl: 400000,
        vol24h: 100000,
        fees24h: 100, // 0.025%/day -> negative EV under 4% candle volatility
        vol30m: 2000,
        fees30m: 2,
        currentPrice: curMkt.activePrice,
        holders: 15000,
        marketCap: 20000000
      })
    ];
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
              id: 'bot-bal-negev',
              botKey: `balanced:${pool}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'NEGEV',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldAt,
              openedSlot: 190,
              lastSlot: 199,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'curve',
              lowerBinId: -520,
              upperBinId: -505,
              binCount: 16,
              allocatedSol: 2.25,
              costBasisSol: 2.25,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: false,
              zeroSwapSkew: true,
              askRecoveryMode: false,
              currentX: 0,
              currentY: 2.2,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -510, priceQ64Raw: curMkt.activePriceQ64Raw, virtualLiquidityQ64: (2_200_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.2}]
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
      fetcher: async () => new Response(JSON.stringify({data: lowFeeFeed}), {status: 200}),
      // Modest 4% oscillation -> LVR >> 0.025%/d => NO_LP_NEGATIVE_EV (adm.admitted === false)
      fetchCandles: async () => ({candles: [1.0, 1.04, 1.0, 1.04, 1.0].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => curMkt
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const botStillOpen = dash.activeBots.find(b => b.strategyId === 'balanced' && b.pool === pool);
      assert.ok(botStillOpen, 'pureSol balanced bot above upperBinId must NOT close when adm.admitted === false (NO_LP_NEGATIVE_EV)');
      assert.equal(botStillOpen.regime, 'NO_LP_NEGATIVE_EV');
      const hasRebExit = dash.interceptedReceipts.some(r => r.strategyId === 'balanced' && r.pool === pool && r.type === 'AUTO_REBALANCE_EXIT');
      assert.equal(hasRebExit, false, 'AUTO_REBALANCE_EXIT must not emit when adm.admitted === false');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 3. upTrailThreshold (consecutiveUpTrails: 1 => threshold 8, binsAbove=7 < 8 stays put) & emptyChaseBlocked on zeroSwapSkew (balanced)
  await withTempDir('e2e-p05-uptrail-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 400_000;
    const poolChase = makeDeterministicPubkey(PublicKey, 133);
    const mintChase = makeDeterministicPubkey(PublicKey, 134);
    const mktChase = await makeSyntheticMarket({pool: poolChase, mintX: mintChase, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 210});
    const chaseFeed = [
      makeMeteoraPoolCandidate({pool, mintX, symbolX: 'TRAIL', binStep: 20, currentPrice: curMkt.activePrice, holders: 15000, marketCap: 20000000}),
      makeMeteoraPoolCandidate({pool: poolChase, mintX: mintChase, symbolX: 'CHASE', binStep: 20, tvl: 300000, vol24h: 250000, fees24h: 2100, vol30m: 10000, fees30m: 4.5, currentPrice: mktChase.activePrice, holders: 15000, marketCap: 20000000})
    ];
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        balanced: {
          cashSol: 16,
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
              id: 'bot-uptrail-hold',
              botKey: `balanced:${pool}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'TRAIL',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: Date.now() - 120_000,
              openedSlot: 195,
              lastSlot: 199,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 1, // threshold = 6 + 2 = 8; binsAbove = -500 - (-507) = 7 < 8 -> must NOT upTrail
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -517,
              upperBinId: -507,
              binCount: 11,
              allocatedSol: 2.0,
              costBasisSol: 2.0,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: true,
              zeroSwapSkew: true,
              askRecoveryMode: false,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -510, priceQ64Raw: curMkt.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
            },
            {
              id: 'bot-empty-chase',
              botKey: `balanced:${poolChase}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool: poolChase,
              mintX: mintChase,
              mintY: WSOL_MINT,
              symbolX: 'CHASE',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: Date.now() - 120_000,
              openedSlot: 195,
              lastSlot: 199,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 2,
              consecutiveUpTrails: 2, // threshold = 10; binsAbove = 12 >= 10, passiveFillCount = 0, low yield < 0.8% -> emptyChaseBlocked
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -522,
              upperBinId: -512,
              binCount: 11,
              allocatedSol: 2.0,
              costBasisSol: 2.0,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: true,
              zeroSwapSkew: true,
              askRecoveryMode: false,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -515, priceQ64Raw: mktChase.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
            }
          ],
          closedBotHistory: [],
          sparkline: []
        }
      }
    });

    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      enableEconomicRebalanceGate: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: chaseFeed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.0001, 1.0, 1.0001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => (p === poolChase ? mktChase : curMkt)
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const holdBot = dash.activeBots.find(b => b.strategyId === 'balanced' && b.pool === pool);
      assert.ok(holdBot, 'balanced zeroSwapSkew consecutiveUpTrails=1 with binsAbove=7 (< threshold 8) must stay open without rebalancing');
      assert.equal(holdBot.rebalanceCount, 0);

      const chaseStillActive = dash.activeBots.find(b => b.strategyId === 'balanced' && b.pool === poolChase);
      assert.equal(chaseStillActive, undefined, 'emptyChaseBlocked must close balanced zeroSwapSkew bot after >=2 empty chases on low-yield pool');

      const closedChase = (dash.closedBotHistory ?? []).find(c => c.strategyId === 'balanced' && c.pool === poolChase);
      assert.ok(closedChase, 'closedBotHistory must record balanced poolChase closure');
      assert.match(String(closedChase.exitReason || ''), /零成交空移|emptyChase/i, `expected emptyChase closure reason (got ${closedChase.exitReason})`);

      const hasReopenChase = (dash.interceptedReceipts ?? []).some(r => r.strategyId === 'balanced' && r.pool === poolChase && r.type === 'AUTO_REBALANCE_OPEN');
      assert.equal(hasReopenChase, false, 'emptyChaseBlocked must NOT emit AUTO_REBALANCE_OPEN for balanced + poolChase');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 4. Two-sided core preservation: balanced exiting askRecoveryMode on healthy two-sided admission must NOT degenerate to singleSidedSol: true
  await withTempDir('e2e-p05-twosided-', async dir => {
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
              id: 'bot-bal-twosided',
              botKey: `balanced:${pool}`,
              strategyId: 'balanced',
              strategyName: '老狗零滑点偏斜',
              strategyLabel: '老狗偏斜',
              strategyAccent: 'violet',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'SKEWX',
              symbolY: 'SOL',
              assetTier: 'MEME_VETERAN',
              binStep: 20,
              openedAt: oldAt,
              openedSlot: 190,
              lastSlot: 199,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -520,
              upperBinId: -505,
              binCount: 16,
              allocatedSol: 2.25,
              costBasisSol: 2.25,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: false,
              zeroSwapSkew: true,
              askRecoveryMode: true,
              currentX: 0,
              currentY: 2.2,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -510, priceQ64Raw: curMkt.activePriceQ64Raw, virtualLiquidityQ64: (2_200_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.2}]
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
      loadPoolMarket: async () => curMkt
    });

    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const reopened = dash.activeBots.find(b => b.strategyId === 'balanced' && b.pool === pool);
      assert.ok(reopened, 'balanced bot exiting askRecoveryMode on healthy pool must reopen');
      assert.equal(reopened.rebalanceCount, 1);
      assert.equal(reopened.singleSidedSol, false, 'balanced two-sided core must NOT permanently degenerate to singleSidedSol: true');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});

test('T1-HS-5 [P0-8a / P1-2 / P2-1 / P2-2]: cockpit-server security, rightmost XFF, per-IP SSE, Host check, #token= in cockpit.js, stitchLiveCandle, observeExternalMarket & forceRescan', async () => {
  const bundle = await loadCockpitBundle();
  const {serverMod, PublicKey} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const poolSol = makeDeterministicPubkey(PublicKey, 141);
  const mintSol = makeDeterministicPubkey(PublicKey, 142);
  const vaultXSol = makeDeterministicPubkey(PublicKey, 143);
  const vaultYSol = makeDeterministicPubkey(PublicKey, 144);

  const poolUsdc = makeDeterministicPubkey(PublicKey, 145);
  const mintUsdc = makeDeterministicPubkey(PublicKey, 146);
  const vaultXUsdc = makeDeterministicPubkey(PublicKey, 147);
  const vaultYUsdc = makeDeterministicPubkey(PublicKey, 148);
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  // Verify cockpit.js uses #token= (fragment) and NOT ?token= query param
  const uiJs = await readFile(join(ROOT, 'research/live/cockpit/public/cockpit.js'), 'utf8');
  assert.equal(uiJs.includes("sp.get('token')"), false, 'cockpit.js must not read ?token= query param');
  assert.ok(uiJs.includes('location.hash') || uiJs.includes('#token='), 'cockpit.js must read token from URL hash fragment');

  const activeId = -500;
  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const accountDb = new Map();
  accountDb.set(poolSol, encoder.encodeLbPair({activeId, binStep: 20, mintX: mintSol, mintY: WSOL_MINT, vaultX: vaultXSol, vaultY: vaultYSol}));
  accountDb.set(mintSol, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  accountDb.set(poolUsdc, encoder.encodeLbPair({activeId, binStep: 20, mintX: mintUsdc, mintY: USDC_MINT, vaultX: vaultXUsdc, vaultY: vaultYUsdc}));
  accountDb.set(mintUsdc, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  for (const p of [poolSol, poolUsdc]) {
    for (let off = -2; off <= 2; off++) {
      const addr = bundle.sdkRuntime
        .deriveBinArray(new PublicKey(p), new bundle.anchor.BN(cIdx + off), bundle.inspectPool.PROGRAM)[0]
        .toBase58();
      accountDb.set(addr, encoder.encodeBinArray({pool: p, index: cIdx + off}));
    }
  }

  const externalCalls = [];
  const mockFetcher = async (url, init) => {
    const u = String(url);
    if (u.includes('api.dexscreener.com')) {
      externalCalls.push(u);
      return new Response(JSON.stringify([]), {status: 200});
    }
    if (u.includes('dlmm.datapi.meteora.ag/pools?')) {
      return new Response(JSON.stringify({data: []}), {status: 200});
    }
    if (u.includes('dlmm.datapi.meteora.ag/pools/')) {
      return new Response('not found', {status: 404});
    }
    const req = init?.body ? JSON.parse(init.body) : {id: 1, params: [[]]};
    const addrs = req.params?.[0] ?? [];
    return new Response(
      JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 900}, value: addrs.map(a => accountDb.get(a) ?? null)}}),
      {status: 200}
    );
  };

  await withTempDir('e2e-srv-sec-', async dir => {
    // 1. Auth-enabled server with enableNetworkRpc: true to exercise live /api/cockpit/state + observeExternalMarket
    const app = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      rpcUrl: 'https://mock.rpc.local',
      enableNetworkRpc: true,
      authToken: 'e2e-secret-999',
      fetcher: mockFetcher
    });
    try {
      // ?token= query param must be rejected!
      const qTokState = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolSol}&token=e2e-secret-999`);
      assert.equal(qTokState.statusCode, 401, '/api/cockpit/state with ?token= must return 401');

      const noAuthCandles = await invokeAppHandler(app, 'GET', `/api/cockpit/candles?pool=${poolSol}&tf=5m`);
      assert.equal(noAuthCandles.statusCode, 401, '/api/cockpit/candles without token must return 401');

      const noAuthSse = await invokeAppHandler(app, 'GET', '/api/cockpit/autopilot-stream');
      assert.equal(noAuthSse.statusCode, 401, '/api/cockpit/autopilot-stream without token must return 401');

      // Rightmost X-Forwarded-For rate limit check (25 calls from same rightmost IP with spoofed leftmost IPs)
      const missingPool = makeDeterministicPubkey(PublicKey, 149);
      let hit429 = false;
      for (let i = 0; i < 30; i++) {
        const res = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${missingPool}`, {
          headers: {
            'x-cockpit-token': 'e2e-secret-999',
            'x-forwarded-for': `10.0.0.${i + 1}, 198.51.100.77`
          },
          remoteAddress: '127.0.0.1'
        });
        if (res.statusCode === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true, 'spoofed leftmost X-Forwarded-For must NOT bypass per-IP rate limit (429)');

      // P2-1: observeExternalMarket on WSOL_MINT poolSol vs non-SOL poolUsdc (fresh client IP)
      const resSol = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolSol}`, {
        headers: {'x-cockpit-token': 'e2e-secret-999', 'x-forwarded-for': '198.51.100.78'}
      });
      assert.equal(resSol.statusCode, 200, `expected 200 for poolSol state (got ${resSol.statusCode})`);
      const bodySol = resSol.json();
      assert.ok(externalCalls.some(u => u.includes(mintSol)), 'GET /api/cockpit/state for WSOL pool must invoke DexScreener with mintSol');
      assert.equal(bodySol.external?.pool, poolSol, 'WSOL pool state must return external.pool === poolSol');

      const resUsdc = await invokeAppHandler(app, 'GET', `/api/cockpit/state?pool=${poolUsdc}`, {
        headers: {'x-cockpit-token': 'e2e-secret-999', 'x-forwarded-for': '198.51.100.78'}
      });
      assert.equal(resUsdc.statusCode, 200, `expected 200 for poolUsdc state (got ${resUsdc.statusCode})`);
      const bodyUsdc = resUsdc.json();
      assert.equal(externalCalls.some(u => u.includes(mintUsdc)), false, 'non-WSOL (USDC) pool must NEVER invoke DexScreener');
      assert.equal(bodyUsdc.external, null, 'non-WSOL (USDC) pool must return external === null');

      // stitchLiveCandle: -85% flash crash (ratio = 6.67) must preserve crash (unitScale === 1), while 180x USD/SOL rescales
      const nowSec = Math.floor(Date.now() / 1000);
      const poolCrash = makeDeterministicPubkey(PublicKey, 159);
      const crashPayload = {
        pool: poolCrash,
        timeframe: '5m',
        candles: [
          {timestamp: nowSec - 600, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 100},
          {timestamp: nowSec - 300, open: 0.01, high: 0.01, low: 0.01, close: 0.01, volume: 100}
        ]
      };
      const crashMkt = await makeSyntheticMarket({pool: poolCrash, mintX: mintSol, activeId: -500});
      crashMkt.activePrice = 0.0015; // -85% flash crash: ratio = 0.01 / 0.0015 = 6.67
      const stitchedCrash = app.stitchLiveCandle(crashPayload, crashMkt, 300);
      assert.equal(stitchedCrash.unitScale, 1, '-85% flash crash must NOT be rescaled to 0% flatline');

      const usdPayload = {
        pool: poolCrash,
        timeframe: '5m',
        candles: [
          {timestamp: nowSec - 600, open: 0.27, high: 0.27, low: 0.27, close: 0.27, volume: 100},
          {timestamp: nowSec - 300, open: 0.27, high: 0.27, low: 0.27, close: 0.27, volume: 100}
        ]
      };
      const stitchedUsd = app.stitchLiveCandle(usdPayload, crashMkt, 300); // 0.27 / 0.0015 = 180x USD/SOL
      assert.ok(stitchedUsd.unitScale < 0.02, `180x USD/SOL mismatch must still rescale (got unitScale=${stitchedUsd.unitScale})`);

      // P2-2: forceRescan serialized with concurrent autonomousTick
      const resForce = await invokeAppHandler(app, 'POST', '/api/cockpit/autopilot-config', {
        body: {forceRescan: true},
        headers: {'x-cockpit-token': 'e2e-secret-999'}
      });
      assert.equal(resForce.statusCode, 200);
    } finally {
      await app.shutdown();
    }

    // 2. Local no-auth server: Host header check (DNS Rebinding protection)
    const appNoAuth = serverMod.createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      enableNetworkRpc: false,
      authToken: '',
      fetcher: mockFetcher
    });
    try {
      const badHost = await invokeAppHandler(appNoAuth, 'GET', '/health', {
        headers: {host: 'evil-rebinding.attacker.com:8791'}
      });
      assert.equal(badHost.statusCode, 403, 'non-loopback Host header without authToken must be rejected (403)');
    } finally {
      await appNoAuth.shutdown();
    }
  });
});

test('T1-HS-6 [P0-8a HTTP timeouts]: applyCockpitServerLimits enforces timeout/connection caps and closes slowloris incomplete-header socket within headersTimeout (<= 12s)', {timeout: 35000}, async () => {
  const {serverMod} = await loadCockpitBundle();
  const {createCockpitApp, applyCockpitServerLimits} = serverMod;
  assert.equal(typeof applyCockpitServerLimits, 'function', 'cockpit-server.mjs must export applyCockpitServerLimits');

  await withTempDir('e2e-p08a-limits-', async dir => {
    const app = createCockpitApp({
      rootDir: ROOT,
      dataDir: dir,
      idlPath: IDL_PATH,
      enableNetworkRpc: false,
      authToken: 'e2e-limit-tok',
      fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
    });
    const server = applyCockpitServerLimits(
      createHttpServer((req, res) => {
        void app.handler(req, res);
      })
    );

    assert.ok(
      server.headersTimeout > 0 && server.headersTimeout <= 10000,
      `expected server.headersTimeout in (0, 10000] (got ${server.headersTimeout})`
    );
    assert.ok(
      server.requestTimeout > 0 && server.requestTimeout <= 30000,
      `expected server.requestTimeout in (0, 30000] (got ${server.requestTimeout})`
    );
    assert.ok(
      server.keepAliveTimeout > 0 && server.keepAliveTimeout <= 10000,
      `expected server.keepAliveTimeout in (0, 10000] (got ${server.keepAliveTimeout})`
    );
    assert.ok(
      server.maxConnections > 0 && server.maxConnections <= 128,
      `expected server.maxConnections in (0, 128] (got ${server.maxConnections})`
    );
    assert.ok(
      server.connectionsCheckingInterval > 0 && server.connectionsCheckingInterval <= 2000,
      `expected server.connectionsCheckingInterval in (0, 2000] (got ${server.connectionsCheckingInterval})`
    );

    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const {port} = server.address();

      // Open raw TCP socket and send incomplete HTTP headers (no terminating \r\n\r\n)
      let connected = false;
      const closedWithinMs = await new Promise((resolve, reject) => {
        const t0 = Date.now();
        const sock = netConnect(port, '127.0.0.1', () => {
          connected = true;
          sock.resume();
          sock.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Slow: `);
        });
        const timer = setTimeout(() => {
          sock.destroy();
          resolve(Infinity);
        }, 12500);
        sock.on('close', () => {
          clearTimeout(timer);
          resolve(Date.now() - t0);
        });
        sock.on('error', err => {
          clearTimeout(timer);
          if (!connected) {
            reject(err);
          } else {
            resolve(Date.now() - t0);
          }
        });
      });

      assert.equal(connected, true, 'raw slowloris socket must connect to cockpit-server');
      assert.ok(
        closedWithinMs >= 2000 && closedWithinMs <= 12000,
        `server must enforce headersTimeout (~10s), but incomplete header socket stayed open ${closedWithinMs}ms`
      );
    } finally {
      await new Promise(resolve => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
      await app.shutdown();
    }
  });
});

test('T1-HS-7 [P1-2 / P1-3 / P1-4 / P2-C / P3-A]: aiSession fee continuity, VOLUME_DECAY_EXIT warmup, effCostBasis, flipAsk fallback, breadthState & classifyAssetTier', async () => {
  const {hunterMod, loggerMod, PublicKey, IntegerKernel: K} = await loadCockpitBundle();

  // P3-A: classifyAssetTier must align with checkCap(5000, 5000000) -> holders === 0 is NOT MEME_VETERAN
  assert.equal(
    hunterMod.classifyAssetTier({symbolX: 'ZERO_H', tvl: 150000, binStep: 20, holders: 0, marketCap: 10000000}),
    'MEME_FRESH',
    'holders === 0 must not classify as MEME_VETERAN'
  );

  const pool = makeDeterministicPubkey(PublicKey, 151);
  const mintX = makeDeterministicPubkey(PublicKey, 152);
  const liqStr = (10_000_000_000n * K.Q).toString();
  let curMkt = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    binStep: 20,
    bidDepthSol: 20,
    askDepthSol: 20,
    slot: 300,
    binOverrides: {
      [-500]: {amountXRaw: '1000000000', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: '0'},
      [-505]: {amountXRaw: '0', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: '0'}
    }
  });
  const feed = [
    makeMeteoraPoolCandidate({
      pool,
      mintX,
      symbolX: 'WARMUP',
      binStep: 20,
      tvl: 200000,
      vol24h: 1500000,
      fees24h: 4000,
      vol30m: 60000,
      fees30m: 200,
      currentPrice: curMkt.activePrice,
      holders: 800,
      marketCap: 600000
    })
  ];

  // 1. VOLUME_DECAY_EXIT warmup + unconditional regressive slot + forward slot zero double-fees
  await withTempDir('e2e-p14-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldOpenedAt = Date.now() - 12 * 60_000;
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldOpenedAt,
      vaults: {
        aggressive: {
          cashSol: 16,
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
              id: 'bot-agg-warm',
              botKey: `aggressive:${pool}`,
              strategyId: 'aggressive',
              strategyName: '新狗波峰缩量即撤',
              strategyLabel: '新狗波峰',
              strategyAccent: 'gold',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'WARMUP',
              symbolY: 'SOL',
              assetTier: 'MEME_FRESH',
              binStep: 20,
              openedAt: oldOpenedAt,
              openedSlot: 290,
              lastSlot: 299,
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
              peakFlow30mUsd: 200,
              peakObsFlowSol: 2.5,
              currentX: 0,
              currentY: 3.4,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -505, priceQ64Raw: curMkt.activePriceQ64Raw, virtualLiquidityQ64: (3_400_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 3.4}]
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
      loadPoolMarket: async () => curMkt
    });
    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();

      const dash1 = await hunter.getDashboardPayload();
      const closedVolDecay = dash1.closedBotHistory.find(
        c => c.strategyId === 'aggressive' && c.pool === pool && String(c.exitReason).includes('VOLUME_DECAY_EXIT')
      );
      assert.equal(
        Boolean(closedVolDecay),
        false,
        'restored volumeDecayExit bot must NOT false-trigger VOLUME_DECAY_EXIT on post-restore warmup Tick 1'
      );

      // Tick 2 (slot 301): accrue positive fee on both active bin (-500 -> obsFlowSol >= 2.5) and bot bin (-505 -> feesAt301 > 0) + >=25bps fee jump
      const feeAcc = (1n << 120n).toString();
      curMkt = await makeSyntheticMarket({
        pool,
        mintX,
        activeId: -500,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 301,
        feeParams: {baseFeeBps: 20, variableFeeBps: 45, totalFeeBps: 65},
        binOverrides: {
          [-500]: {amountXRaw: '1000000000', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: feeAcc},
          [-505]: {amountXRaw: '0', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: feeAcc}
        }
      });
      await hunter.autonomousTick();
      const feesAt301 = (await hunter.getDashboardPayload()).strategies.find(s => s.id === 'aggressive').totalFeesEarnedSol;
      assert.ok(feesAt301 > 0, `slot 301 must accrue positive fees (got ${feesAt301})`);

      // Tick 3 (regressive slot 295 with 0 fee accumulator): must NOT overwrite lastSlot or roll back checkpointFeeYRaw
      curMkt = await makeSyntheticMarket({
        pool,
        mintX,
        activeId: -500,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 295,
        binOverrides: {
          [-500]: {amountXRaw: '1000000000', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: '0'},
          [-505]: {amountXRaw: '0', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: '0'}
        }
      });
      await hunter.autonomousTick();
      const botAfterReg = (await hunter.getDashboardPayload()).activeBots.find(b => b.strategyId === 'aggressive' && b.pool === pool);
      assert.ok(botAfterReg, 'active bot must unconditionally survive regressive slot 295');
      assert.ok(botAfterReg.lastSlot >= 301, `regressive slot 295 must not overwrite bot.lastSlot (${botAfterReg.lastSlot})`);

      // Tick 4 (forward slot 302 replaying feeAcc): must yield ZERO double-fees
      curMkt = await makeSyntheticMarket({
        pool,
        mintX,
        activeId: -500,
        binStep: 20,
        bidDepthSol: 20,
        askDepthSol: 20,
        slot: 302,
        binOverrides: {
          [-500]: {amountXRaw: '1000000000', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: feeAcc},
          [-505]: {amountXRaw: '0', amountYRaw: '10000000000', liquiditySupplyRaw: liqStr, feeYPerTokenRaw: feeAcc}
        }
      });
      await hunter.autonomousTick();
      const feesAt302 = (await hunter.getDashboardPayload()).strategies.find(s => s.id === 'aggressive').totalFeesEarnedSol;
      assert.ok(
        Math.abs(feesAt302 - feesAt301) < 1e-9,
        `forward slot 302 after regressive slot 295 must yield zero double-fees (${feesAt301} vs ${feesAt302})`
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 2. P1-2 aiSession continuity across >=25bps dynamic fee jump (4 ticks, activeId -500 -> -545 => SLOW_BLEED_DEFENSE)
  await withTempDir('e2e-p12-bleed-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const poolBleed = makeDeterministicPubkey(PublicKey, 153);
    const mintBleed = makeDeterministicPubkey(PublicKey, 154);
    let bleedMkt = await makeSyntheticMarket({
      pool: poolBleed,
      mintX: mintBleed,
      activeId: -500,
      binStep: 20,
      bidDepthSol: 20,
      askDepthSol: 20,
      slot: 400,
      feeParams: {baseFeeBps: 20, variableFeeBps: 0, totalFeeBps: 20}
    });
    const bleedFeed = [
      makeMeteoraPoolCandidate({
        pool: poolBleed,
        mintX: mintBleed,
        symbolX: 'BLEED',
        binStep: 20,
        tvl: 300000,
        vol24h: 1500000,
        fees24h: 6000,
        vol30m: 50000,
        fees30m: 200,
        currentPrice: bleedMkt.activePrice,
        holders: 20000,
        marketCap: 20000000
      })
    ];
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: bleedFeed}), {status: 200}),
      // Flat candles ensure DOWNTREND_DEFENSIVE/STRESS_DUMP cannot fire from candles; only aiSession SLOW_BLEED_STRESS fires!
      fetchCandles: async () => ({candles: [1, 1, 1, 1].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => bleedMkt
    });
    try {
      const steps = [
        {slot: 400, activeId: -500, totalFeeBps: 20, variableFeeBps: 0},
        {slot: 401, activeId: -515, totalFeeBps: 65, variableFeeBps: 45}, // +45bps jump (>= 25bps)
        {slot: 402, activeId: -530, totalFeeBps: 65, variableFeeBps: 45},
        {slot: 403, activeId: -545, totalFeeBps: 20, variableFeeBps: 0}  // -45bps jump (>= 25bps)
      ];
      for (const st of steps) {
        bleedMkt = await makeSyntheticMarket({
          pool: poolBleed,
          mintX: mintBleed,
          activeId: st.activeId,
          binStep: 20,
          bidDepthSol: 20,
          askDepthSol: 20,
          slot: st.slot,
          feeParams: {baseFeeBps: 20, variableFeeBps: st.variableFeeBps, totalFeeBps: st.totalFeeBps}
        });
        await hunter.autonomousTick();
      }
      const dash = await hunter.getDashboardPayload();
      const candBleed = dash.radarPools.find(p => p.pool === poolBleed);
      assert.ok(candBleed, 'expected poolBleed in radarPools');
      assert.equal(
        candBleed.regime,
        'SLOW_BLEED_DEFENSE',
        `aiSession must preserve history across >=25bps fee jump to detect SLOW_BLEED_DEFENSE (got ${candBleed.regime})`
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 3. P1-4 effCostBasis: shrinking reopenSol (~2.0574 vs costBasisSol=4.0, cumulativeRealizedSol=-0.14) must NOT trigger false -4.5% hard stop-loss
  await withTempDir('e2e-p14-effcost-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 400_000;
    const mktCost = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 500});
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        aggressive: {
          cashSol: 18,
          realizedPnlSol: -0.14,
          totalFeesEarnedSol: 0,
          totalGasSimulatedSol: 0,
          totalSwapSlippageSol: 0,
          totalRebalances: 1,
          interceptedTxCount: 0,
          peakNavSol: 20,
          maxDrawdownPct: 0,
          cooldownPools: {},
          activeBots: [
            {
              id: 'bot-agg-effcost',
              botKey: `aggressive:${pool}`,
              strategyId: 'aggressive',
              strategyName: '新狗波峰缩量即撤',
              strategyLabel: '新狗波峰',
              strategyAccent: 'gold',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'WARMUP',
              symbolY: 'SOL',
              assetTier: 'MEME_FRESH',
              binStep: 20,
              openedAt: Date.now() - 120_000,
              openedSlot: 490,
              lastSlot: 499,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 1,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -520,
              upperBinId: -510,
              binCount: 11,
              allocatedSol: 2.05740608,
              costBasisSol: 4.0,
              cumulativeRealizedSol: -0.14,
              lockedRentSol: 0.05740608,
              singleSidedSol: true,
              currentX: 0,
              currentY: 2.0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -515, priceQ64Raw: mktCost.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 0, currentY: 2.0}]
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
      loadPoolMarket: async () => mktCost
    });
    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick(); // up-trails and reopens with ~2.0574 SOL
      await hunter.autonomousTick(); // next tick evaluates riskPnlPct on reopened bot
      const dash = await hunter.getDashboardPayload();
      const rebalanced = dash.activeBots.find(b => b.strategyId === 'aggressive' && b.pool === pool);
      assert.ok(rebalanced, 'rebalanced aggressive bot (costBasis=4.0, cumRealized=-0.14, reopen~2.0574) must NOT falsely hard stop-loss');
      assert.ok(rebalanced.rebalanceCount >= 2, `expected rebalanceCount >= 2 (got ${rebalanced.rebalanceCount})`);
      assert.ok((rebalanced.riskPnlPct ?? 0) > -4.5, `expected riskPnlPct > -4.5 (got ${rebalanced.riskPnlPct})`);
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 4. P1-4 flipAsk fallback: enableAskRecovery=true with askDepthSol=0 causes autonomousAskRecoveryRebalance=false -> bot must be closed
  await withTempDir('e2e-p14-flipask-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const oldAt = Date.now() - 400_000;
    const mktNoAsk = await makeSyntheticMarket({pool, mintX, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 0, slot: 600});
    await logger.saveCheckpoint({
      arenaSchemaVersion: 3,
      strategyVersion: hunterMod.STRATEGY_VERSION,
      accountingStandard: 'SOL',
      startedAt: oldAt,
      vaults: {
        aggressive: {
          cashSol: 18,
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
              id: 'bot-agg-flipask',
              botKey: `aggressive:${pool}`,
              strategyId: 'aggressive',
              strategyName: '新狗波峰缩量即撤',
              strategyLabel: '新狗波峰',
              strategyAccent: 'gold',
              pool,
              mintX,
              mintY: WSOL_MINT,
              symbolX: 'WARMUP',
              symbolY: 'SOL',
              assetTier: 'MEME_FRESH',
              binStep: 20,
              openedAt: Date.now() - 120_000,
              openedSlot: 590,
              lastSlot: 599,
              lastRebalanceAt: oldAt,
              outOfRangeSince: oldAt,
              rebalanceCount: 0,
              consecutiveUpTrails: 0,
              passiveFillCount: 0,
              shape: 'spot',
              lowerBinId: -495,
              upperBinId: -485, // activeId=-500 < lowerBinId=-495
              binCount: 11,
              allocatedSol: 2.0,
              costBasisSol: 2.0,
              cumulativeRealizedSol: 0,
              lockedRentSol: 0.05740608,
              singleSidedSol: true,
              askRecoveryMode: false,
              currentX: 5400,
              currentY: 0,
              carryoverX: 0,
              carryoverY: 0,
              accruedFeeX: 0,
              accruedFeeY: 0,
              earnedFeesSol: 0,
              bins: [{binId: -490, priceQ64Raw: mktNoAsk.activePriceQ64Raw, virtualLiquidityQ64: (2_000_000_000n * (1n << 64n)).toString(), shareRaw: '0', lastExtSupplyRaw: '0', currentX: 5400, currentY: 0}]
            }
          ],
          closedBotHistory: [],
          sparkline: []
        }
      }
    });
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      enableAskRecovery: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: feed}), {status: 200}),
      fetchCandles: async () => ({candles: [1, 1.001, 1.0, 1.001].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async () => mktNoAsk
    });
    try {
      await hunter.startLoop();
      hunter.stopLoop();
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const stuckBot = dash.activeBots.find(b => b.strategyId === 'aggressive' && b.pool === pool);
      assert.equal(stuckBot, undefined, 'flipAsk fallback when autonomousAskRecoveryRebalance returns false must close and remove bot from activeBots');
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });

  // 5. P2-C breadthState cold-start recomputation: >= 4 downtrending pools on 1 tick => DEFENSIVE_SHIELD
  await withTempDir('e2e-p2c-breadth-', async dir => {
    const logger = loggerMod.createAutopilotLogger({dataDir: dir});
    const downMkts = new Map();
    const downFeed = [];
    for (let i = 0; i < 5; i++) {
      const dp = makeDeterministicPubkey(PublicKey, 155 + i);
      const dm = makeDeterministicPubkey(PublicKey, 165 + i);
      const m = await makeSyntheticMarket({pool: dp, mintX: dm, activeId: -500, binStep: 20, bidDepthSol: 20, askDepthSol: 20, slot: 700});
      downMkts.set(dp, m);
      downFeed.push(
        makeMeteoraPoolCandidate({
          pool: dp,
          mintX: dm,
          symbolX: `DOWN${i}`,
          binStep: 20,
          tvl: 500000,
          vol24h: 2000000,
          fees24h: 8000,
          vol30m: 60000,
          fees30m: 240,
          currentPrice: m.activePrice,
          holders: 15000,
          marketCap: 20000000
        })
      );
    }
    const hunter = hunterMod.createAutoHunterEngine({
      enableNetworkRpc: true,
      logger,
      fetcher: async () => new Response(JSON.stringify({data: downFeed}), {status: 200}),
      fetchCandles: async () => ({candles: [1.0, 0.96, 0.92, 0.88, 0.84].map((close, i) => ({timestamp: 1000 + i * 300, open: close, high: close, low: close, close}))}),
      listLocalPools: async () => [],
      loadPoolMarket: async p => downMkts.get(p) ?? null
    });
    try {
      await hunter.autonomousTick();
      const dash = await hunter.getDashboardPayload();
      const alpha = dash.strategies.find(s => s.id === 'alpha_portfolio');
      assert.equal(
        alpha?.sleeveBreakdown?.breadthState,
        'DEFENSIVE_SHIELD',
        `cold-start with >=4 downtrending pools must recompute breadthState to DEFENSIVE_SHIELD on Tick 1 (got ${alpha?.sleeveBreakdown?.breadthState})`
      );
    } finally {
      await hunter.flushShutdown();
      await logger.flush();
    }
  });
});
