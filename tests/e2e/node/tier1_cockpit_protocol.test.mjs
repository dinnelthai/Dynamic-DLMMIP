import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  IDL_PATH,
  importRepoModule,
  loadCockpitBundle,
  withTempDir
} from '../helpers/e2e-loader.mjs';
import {
  WSOL_MINT,
  createBorshEncoder,
  encodeToken2022MintRecord,
  makeDeterministicPubkey,
  makeSyntheticMarket
} from '../helpers/mock-dlmm-fixtures.mjs';

test('T1-PROTO-1 [P0-4]: computeEffectiveVolatilityState decays volatilityReference & resets indexReference; Borsh LbPair decoding & cross-bin quoteSpotSwap avoid phantom fees', async () => {
  const bundle = await loadCockpitBundle();
  const {simCore, fetcherMod, PublicKey, IntegerKernel: K} = bundle;
  assert.equal(
    typeof simCore.computeEffectiveVolatilityState,
    'function',
    'simulator-core.mjs must export computeEffectiveVolatilityState'
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const params = {
    filter_period: 30,
    decay_period: 600,
    reduction_factor: 5000,
    max_volatility_accumulator: 350000
  };
  // Case A: elapsed >= filterPeriod && elapsed < decayPeriod (e.g., 120s)
  const vParamsMid = {
    volatility_accumulator: 200000,
    volatility_reference: 200000,
    index_reference: -420,
    last_update_timestamp: nowSec - 120
  };
  const stMid = simCore.computeEffectiveVolatilityState(params, vParamsMid, -500, nowSec);
  assert.equal(stMid.indexReference, -500, 'indexReference must reset to activeId when elapsed >= filterPeriod');
  assert.equal(stMid.volatilityReference, 100000, 'volatilityReference must decay by reductionFactor/10000');
  assert.equal(stMid.volatilityAccumulator, 100000);
  assert.equal(
    simCore.computeEffectiveVolatilityAccumulator(params, vParamsMid, -500, nowSec),
    stMid.volatilityAccumulator,
    'computeEffectiveVolatilityAccumulator wrapper must match .volatilityAccumulator'
  );

  // Case B: elapsed >= decayPeriod (e.g., 900s) -> full decay to 0
  const stDecayed = simCore.computeEffectiveVolatilityState(
    params,
    {...vParamsMid, last_update_timestamp: nowSec - 900},
    -500,
    nowSec
  );
  assert.equal(stDecayed.indexReference, -500);
  assert.equal(stDecayed.volatilityReference, 0);
  assert.equal(stDecayed.volatilityAccumulator, 0);

  // Real Borsh LbPair decoding via BOTH onchain-fetcher.mjs:fetchLiveSnapshot and simulator-core.mjs:decodeLiveMarketState
  const encoder = await createBorshEncoder(bundle);
  const pool = makeDeterministicPubkey(PublicKey, 11);
  const mintX = makeDeterministicPubkey(PublicKey, 12);
  const vaultX = makeDeterministicPubkey(PublicKey, 13);
  const vaultY = makeDeterministicPubkey(PublicKey, 14);
  const activeId = -500;
  const binStep = 20;

  const lbPairRec = encoder.encodeLbPair({
    activeId,
    binStep,
    mintX,
    mintY: WSOL_MINT,
    vaultX,
    vaultY,
    parameters: {
      base_factor: 10000,
      protocol_share: 500,
      filter_period: 30,
      decay_period: 600,
      reduction_factor: 5000,
      variable_fee_control: 40000,
      max_volatility_accumulator: 350000,
      collect_fee_mode: 0
    },
    vParameters: {
      volatility_accumulator: 200000,
      volatility_reference: 200000,
      index_reference: -420,
      last_update_timestamp: nowSec - 900
    }
  });

  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const db = new Map();
  db.set(pool, lbPairRec);
  db.set(mintX, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  const decodedArrays = [];
  for (let off = -2; off <= 2; off++) {
    const idx = cIdx + off;
    const [lo, hi] = bundle.sdkRuntime.getBinArrayLowerUpperBinId(new bundle.anchor.BN(idx)).map(x => Number(x.toString()));
    const bins = [];
    for (let bid = lo; bid <= hi; bid++) {
      if (Math.abs(bid - activeId) <= 10) {
        const pq = K.qPrice(bid, BigInt(binStep));
        const px = (Number(pq) / Number(K.Q)) * 10 ** (6 - 9);
        const amountXRaw = bid >= activeId ? BigInt(Math.round((0.5 / px) * 1e6)).toString() : '0';
        const amountYRaw = bid <= activeId ? '500000000' : '0';
        const liquiditySupplyRaw = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
        bins.push({binId: bid, priceQ64Raw: pq.toString(), amountXRaw, amountYRaw, liquiditySupplyRaw});
      }
    }
    const addr = bundle.sdkRuntime
      .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(idx), bundle.inspectPool.PROGRAM)[0]
      .toBase58();
    db.set(addr, encoder.encodeBinArray({pool, index: idx, bins}));
    decodedArrays.push({index: idx, address: addr, bins});
  }

  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    spacingMs: 0,
    fetcher: async (_u, init) => {
      const req = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {context: {slot: 9001}, value: req.params[0].map(a => db.get(a) ?? null)}
        }),
        {status: 200}
      );
    }
  });
  const liveMkt = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.ok(liveMkt, 'fetchLiveSnapshot must decode Borsh LbPair');
  assert.equal(liveMkt.feeParams.volatilityReference, 0, 'fetchLiveSnapshot must decay volatilityReference to 0');
  assert.equal(liveMkt.feeParams.indexReference, -500, 'fetchLiveSnapshot must reset indexReference to activeId=-500');
  assert.equal(liveMkt.feeParams.volatilityAccumulator, 0, 'fetchLiveSnapshot must decay volatilityAccumulator to 0');
  const sqLive = simCore.quoteSpotSwap(liveMkt, {side: 'BUY', amountIn: 1.5, slippageBps: 50});
  assert.equal(sqLive.feasible, true);
  assert.ok(sqLive.binsCrossed >= 2, `fetchLiveSnapshot swap must cross >=2 bins (got ${sqLive.binsCrossed})`);
  assert.ok(sqLive.dynamicFeeBps < 50, `fetchLiveSnapshot quiet pool cross-bin swap must not invent phantom fee (got ${sqLive.dynamicFeeBps} bps)`);

  // Also test simulator-core.mjs:decodeLiveMarketState with the same Borsh LbPair account
  await withTempDir('e2e-proto1-decode-', async dir => {
    const capRel = 'data/raw/cap-proto1';
    await mkdir(join(dir, capRel), {recursive: true});
    await writeFile(join(dir, capRel, 'accounts.json'), JSON.stringify({result: {value: [lbPairRec]}}));
    const stateObj = {
      pool,
      sequence: 1,
      streams: {
        market: {
          receivedAt: nowSec * 1000,
          evidence: {
            slot: 9001,
            capture: capRel,
            identity: {
              rawHash: `proto1-borsh-${nowSec}`,
              mintX,
              mintY: WSOL_MINT,
              vaultX,
              vaultY,
              binStep,
              activeId,
              sides: [
                {decimals: 6, tokenProgram: bundle.splToken.TOKEN_PROGRAM_ID.toBase58()},
                {decimals: 9, tokenProgram: bundle.splToken.TOKEN_PROGRAM_ID.toBase58()}
              ]
            },
            bins: {extension: 'ABSENT', bitmap: null, arrays: decodedArrays}
          }
        }
      }
    };
    const decoded = await simCore.decodeLiveMarketState(stateObj, {rootDir: dir, idlPath: IDL_PATH});
    assert.ok(decoded, 'decodeLiveMarketState must decode Borsh LbPair');
    assert.equal(decoded.feeParams.volatilityReference, 0, 'decodeLiveMarketState must decay volatilityReference to 0');
    assert.equal(decoded.feeParams.indexReference, -500, 'decodeLiveMarketState must reset indexReference to activeId=-500');
    assert.equal(decoded.feeParams.volatilityAccumulator, 0, 'decodeLiveMarketState must decay volatilityAccumulator to 0');
    const sqDecoded = simCore.quoteSpotSwap(decoded, {side: 'BUY', amountIn: 1.5, slippageBps: 50});
    assert.equal(sqDecoded.feasible, true);
    assert.ok(sqDecoded.binsCrossed >= 2, `decodeLiveMarketState swap must cross >=2 bins (got ${sqDecoded.binsCrossed})`);
    assert.ok(sqDecoded.dynamicFeeBps < 50, `decodeLiveMarketState quiet pool cross-bin swap must not invent phantom fee (got ${sqDecoded.dynamicFeeBps} bps)`);
  });
});

test('T1-PROTO-2 [P0-2]: onchain-fetcher uses conservative max(older, newer) transferFee, exposes mint/freeze/delegate flags, and sim-core clamps txFeeBpsX at 10000', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, fetcherMod, simCore} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const pool = makeDeterministicPubkey(PublicKey, 21);
  const mintX = makeDeterministicPubkey(PublicKey, 22);
  const vaultX = makeDeterministicPubkey(PublicKey, 23);
  const vaultY = makeDeterministicPubkey(PublicKey, 24);
  const authPk = makeDeterministicPubkey(PublicKey, 25);
  const delPk = makeDeterministicPubkey(PublicKey, 26);

  const activeId = -500;
  const binStep = 20;
  const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  const accountDb = new Map();
  accountDb.set(pool, encoder.encodeLbPair({activeId, binStep, mintX, mintY: WSOL_MINT, vaultX, vaultY}));
  accountDb.set(
    mintX,
    encodeToken2022MintRecord(bundle, {
      decimals: 6,
      is2022: true,
      mintAuthority: authPk,
      freezeAuthority: authPk,
      olderTransferFeeBps: 5000,
      newerTransferFeeBps: 0,
      olderEpoch: 0n,
      newerEpoch: 999999n,
      permanentDelegate: delPk
    })
  );
  for (let off = -2; off <= 2; off++) {
    const addr = bundle.sdkRuntime
      .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(cIdx + off), bundle.inspectPool.PROGRAM)[0]
      .toBase58();
    accountDb.set(addr, encoder.encodeBinArray({pool, index: cIdx + off}));
  }

  const mockFetcher = async (_url, init) => {
    const req = JSON.parse(init.body);
    const addrs = req.params[0];
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {context: {slot: 1000}, value: addrs.map(a => accountDb.get(a) ?? null)}
      }),
      {status: 200}
    );
  };

  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    fetcher: mockFetcher,
    spacingMs: 0
  });
  const mkt = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.ok(mkt, 'must decode Token-2022 pool snapshot');
  assert.equal(mkt.transferFeeBpsX, 5000, 'olderTransferFee=5000 vs newerTransferFee=0 must yield conservative 5000 bps');
  assert.equal(mkt.hasPermanentDelegateX, true);
  assert.equal(mkt.hasMintAuthorityX, true);
  assert.equal(mkt.hasFreezeAuthorityX, true);

  // Simulator clamp up to 10000 bps (80% tax vs old 50% clamp)
  const highTaxMarket = await makeSyntheticMarket({
    pool,
    mintX,
    activeId,
    binStep,
    transferFeeBpsX: 8000
  });
  const sq80 = simCore.quoteSpotSwap(highTaxMarket, {side: 'BUY', amountIn: 1.0, slippageBps: 50});
  assert.equal(sq80.feasible, true);
  const grossVal = sq80.amountOut / 0.2; // 80% tax means net = 20% of gross
  const sq0 = simCore.quoteSpotSwap({...highTaxMarket, transferFeeBpsX: 0}, {side: 'BUY', amountIn: 1.0, slippageBps: 50});
  assert.ok(
    Math.abs(sq80.amountOut - sq0.amountOut * 0.2) < sq0.amountOut * 0.02,
    `80% Token-2022 tax must not be clamped to 50% (sq80=${sq80.amountOut}, sq0=${sq0.amountOut}, estGross=${grossVal})`
  );
});

test('T1-PROTO-3 [P0-3 / P2-B]: fetchBatchLiveSnapshots unions active position BinArrays beyond centerIdx +- 2', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, fetcherMod, IntegerKernel: K} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const pool = makeDeterministicPubkey(PublicKey, 31);
  const mintX = makeDeterministicPubkey(PublicKey, 32);
  const vaultX = makeDeterministicPubkey(PublicKey, 33);
  const vaultY = makeDeterministicPubkey(PublicKey, 34);

  const activeId = -500; // binArrayIndex = -8
  const farBinId = -120; // binArrayIndex = -2 (6 arrays away, outside centerIdx ± 2 = [-10..-6])
  const farArrayIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(farBinId)).toNumber();
  const centerIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(activeId)).toNumber();
  assert.ok(Math.abs(farArrayIdx - centerIdx) > 2, 'position bin must be outside centerIdx ± 2');

  const accountDb = new Map();
  accountDb.set(pool, encoder.encodeLbPair({activeId, binStep: 20, mintX, mintY: WSOL_MINT, vaultX, vaultY}));
  accountDb.set(mintX, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
  for (let off = -2; off <= 2; off++) {
    const addr = bundle.sdkRuntime
      .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(centerIdx + off), bundle.inspectPool.PROGRAM)[0]
      .toBase58();
    accountDb.set(addr, encoder.encodeBinArray({pool, index: centerIdx + off}));
  }
  const farAddr = bundle.sdkRuntime
    .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(farArrayIdx), bundle.inspectPool.PROGRAM)[0]
    .toBase58();
  const pqFar = K.qPrice(farBinId, 20n).toString();
  accountDb.set(
    farAddr,
    encoder.encodeBinArray({
      pool,
      index: farArrayIdx,
      bins: [{binId: farBinId, priceQ64Raw: pqFar, amountXRaw: '5000000', amountYRaw: '0', liquiditySupplyRaw: '999999999999999999999999', feeXPerTokenRaw: '123456', feeYPerTokenRaw: '789'}]
    })
  );

  const mockFetcher = async (_url, init) => {
    const req = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {context: {slot: 2000}, value: req.params[0].map(a => accountDb.get(a) ?? null)}
      }),
      {status: 200}
    );
  };

  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    fetcher: mockFetcher,
    spacingMs: 0
  });
  const res = await fetcher.fetchBatchLiveSnapshots(
    [{pool, maxAgeMs: 0, positionRanges: [{lowerBinId: farBinId, upperBinId: farBinId + 5}]}],
    {maxAgeMs: 0}
  );
  const mkt = res.get(pool);
  assert.ok(mkt);
  const farBin = mkt.binMap.get(farBinId);
  assert.ok(farBin, 'far position BinArray must be fetched and decoded into binMap');
  assert.equal(farBin.amountXRaw, '5000000');
  assert.equal(farBin.feeXPerTokenRaw, '123456');
});

test('T1-PROTO-4 [P1-1]: tx-xray single-BinArray V1 uses upper = loIdx + 1 (no duplicate writable PDA) and Token-2022 full close emits V2 close', async () => {
  const {txXray, PublicKey, VersionedTransaction, splToken} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 41);
  const mintX = makeDeterministicPubkey(PublicKey, 42);
  const vaultX = makeDeterministicPubkey(PublicKey, 43);
  const vaultY = makeDeterministicPubkey(PublicKey, 44);

  // Bins 10..20 all lie in BinArray index 0
  const classicMarket = await makeSyntheticMarket({pool, mintX, vaultX, vaultY, activeId: 15, binStep: 20});
  const openEnv = txXray.buildLpOpenXray({
    market: classicMarket,
    positionId: 'single-ba-v1',
    lowerBinId: 10,
    upperBinId: 20,
    amountXRaw: '100000',
    amountYRaw: '100000',
    binRows: [
      {binId: 10, amountXRaw: '0', amountYRaw: '100000'},
      {binId: 20, amountXRaw: '100000', amountYRaw: '0'}
    ]
  });
  const addIx = openEnv.instructions.find(i => i.name === 'add_liquidity_by_weight');
  assert.ok(addIx, 'expected V1 add_liquidity_by_weight');
  const addLower = addIx.accounts.find(a => a.role.startsWith('bin_array_lower'));
  const addUpper = addIx.accounts.find(a => a.role.startsWith('bin_array_upper'));
  assert.notEqual(addLower.pubkey, addUpper.pubkey, 'V1 add_liquidity_by_weight must not pass duplicate bin_array PDA');
  assert.ok(addUpper.role.includes('[1]'), `expected upper array index loIdx+1=[1], got ${addUpper.role}`);

  const closeV1Env = txXray.buildLpCloseXray({
    market: classicMarket,
    positionId: 'single-ba-v1',
    lowerBinId: 10,
    upperBinId: 20,
    bpsToRemove: 10000
  });
  for (const ixName of ['remove_liquidity_by_range', 'claim_fee', 'close_position']) {
    const ix = closeV1Env.instructions.find(i => i.name === ixName);
    assert.ok(ix, `expected ${ixName}`);
    const lo = ix.accounts.find(a => a.role.startsWith('bin_array_lower'));
    const hi = ix.accounts.find(a => a.role.startsWith('bin_array_upper'));
    assert.notEqual(lo.pubkey, hi.pubkey, `${ixName} must not pass duplicate bin_array writable PDAs`);
  }

  // Token-2022 full close must use V2 close instruction (not V1 close_position)
  const t22Market = {
    ...classicMarket,
    tokenProgramX: splToken.TOKEN_2022_PROGRAM_ID.toBase58()
  };
  const closeT22 = txXray.buildLpCloseXray({
    market: t22Market,
    positionId: 't22-close',
    lowerBinId: 10,
    upperBinId: 20,
    bpsToRemove: 10000
  });
  assert.equal(closeT22.allSignaturesZeroed, true);
  VersionedTransaction.deserialize(Buffer.from(closeT22.wireBase64, 'base64'));
  const v1Close = closeT22.instructions.find(i => i.name === 'close_position');
  const v2Close = closeT22.instructions.find(i => i.name === 'close_position2' || i.name === 'close_position_if_empty');
  assert.equal(v1Close, undefined, 'Token-2022 full close must NOT emit V1 close_position');
  assert.ok(v2Close, 'Token-2022 full close must emit V2 close_position2 / close_position_if_empty');
});

test('T1-PROTO-5 [P1-3]: regressive slot guard & Pass-2 full array refetch in onchain-fetcher and simulator-core', async () => {
  const bundle = await loadCockpitBundle();
  const {PublicKey, fetcherMod, simCore} = bundle;
  const encoder = await createBorshEncoder(bundle);

  const pool = makeDeterministicPubkey(PublicKey, 51);
  const mintX = makeDeterministicPubkey(PublicKey, 52);
  const vaultX = makeDeterministicPubkey(PublicKey, 53);
  const vaultY = makeDeterministicPubkey(PublicKey, 54);

  let activeId = -500;
  let rpcSlot = 5000;
  let forceRegressiveSlot = false;
  let triggerReshift = false;
  let pass2Requested = [];

  const makeAccountMap = (actId, feeY = '0') => {
    const db = new Map();
    db.set(pool, encoder.encodeLbPair({activeId: actId, binStep: 20, mintX, mintY: WSOL_MINT, vaultX, vaultY}));
    db.set(mintX, encodeToken2022MintRecord(bundle, {decimals: 6, is2022: false}));
    const cIdx = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(actId)).toNumber();
    for (let off = -6; off <= 6; off++) {
      const idx = cIdx + off;
      const addr = bundle.sdkRuntime
        .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(idx), bundle.inspectPool.PROGRAM)[0]
        .toBase58();
      db.set(
        addr,
        encoder.encodeBinArray({
          pool,
          index: idx,
          bins: [{binId: actId, amountXRaw: '1000000', amountYRaw: '1000000000', liquiditySupplyRaw: '1000000000000000000000000', feeYPerTokenRaw: feeY}]
        })
      );
    }
    return db;
  };

  let callCount = 0;
  const mockFetcher = async (_url, init) => {
    callCount++;
    const req = JSON.parse(init.body);
    const addrs = req.params[0];
    if (triggerReshift && callCount === 1) {
      // Shift activeId before building Pass-1 accounts so primePoolHint's centerIdx (-8) triggers needReshift
      activeId = -300;
      rpcSlot = 5010;
    } else if (triggerReshift && callCount === 2) {
      pass2Requested = addrs;
      rpcSlot = 5011;
    }
    const db = makeAccountMap(activeId);
    const slotOut = forceRegressiveSlot ? 4990 : rpcSlot;
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {context: {slot: slotOut}, value: addrs.map(a => db.get(a) ?? null)}
      }),
      {status: 200}
    );
  };

  const fetcher = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    fetcher: mockFetcher,
    spacingMs: 0
  });
  const m1 = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(m1.slot, 5000);

  // Regressive slot 4990 < 5000 must return cached slot 5000
  forceRegressiveSlot = true;
  const mReg = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(mReg.slot, 5000, 'fetcher must reject regressive slot < prevHit.market.slot');
  forceRegressiveSlot = false;

  // Trigger reshift: Pass-2 must refetch pool + ALL 5 arraySpecs around trueCenter (-5)
  const fetcher2 = fetcherMod.createDirectOnChainFetcher({
    idlPath: IDL_PATH,
    rpcUrl: 'https://mock.rpc.local',
    fetcher: mockFetcher,
    spacingMs: 0
  });
  callCount = 0;
  activeId = -500;
  fetcher2.primePoolHint(pool, {mintX, mintY: WSOL_MINT, binStep: 20, currentPrice: m1.activePrice, decimalsX: 6, decimalsY: 9});
  triggerReshift = true;
  const mReshift = await fetcher2.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(mReshift.activeId, -300);
  assert.ok(pass2Requested.includes(pool), 'Pass-2 on reshift must refetch LbPair pool account');
  const newCenter = bundle.sdkRuntime.binIdToBinArrayIndex(new bundle.anchor.BN(-300)).toNumber();
  assert.equal(newCenter, -5);
  for (let off = -2; off <= 2; off++) {
    const expectedAddr = bundle.sdkRuntime
      .deriveBinArray(new PublicKey(pool), new bundle.anchor.BN(newCenter + off), bundle.inspectPool.PROGRAM)[0]
      .toBase58();
    assert.ok(pass2Requested.includes(expectedAddr), `Pass-2 on reshift must refetch all arraySpecs including ${expectedAddr}`);
  }

  // Simulator-core regressive slot guard: no fee double-counting
  const sim = simCore.createCockpitSession({initialQuoteCapital: 10});
  const s10 = await makeSyntheticMarket({pool, mintX, activeId: -500, slot: 100});
  sim.onMarketSnapshot(s10);
  sim.executeLpOpen(s10, {lowerBinId: -501, upperBinId: -501, shape: 'spot', solAmount: 2.0, autoBalance: false});

  const fee1 = (1n << 120n).toString();
  const s11 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 101,
    binOverrides: {[-501]: {feeYPerTokenRaw: fee1, yHuman: 12, xHuman: 0, liquiditySupplyRaw: (12_000_000_000n * bundle.IntegerKernel.Q).toString()}}
  });
  const st11 = sim.onMarketSnapshot(s11);
  const feeAfter101 = st11.portfolio.lpUnclaimedFeeQuote;
  assert.ok(feeAfter101 > 0, 'slot 101 must accrue fee');

  // Regressive slot 99 with lower fee accumulator 0 must NOT reset checkpointFeeYRaw back to 0!
  const s99 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 99,
    binOverrides: {[-501]: {feeYPerTokenRaw: '0', yHuman: 12, xHuman: 0, liquiditySupplyRaw: (12_000_000_000n * bundle.IntegerKernel.Q).toString()}}
  });
  sim.onMarketSnapshot(s99);

  // Repeating slot 101 fee1 at slot 102 must yield ZERO extra fee
  const s102 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 102,
    binOverrides: {[-501]: {feeYPerTokenRaw: fee1, yHuman: 12, xHuman: 0, liquiditySupplyRaw: (12_000_000_000n * bundle.IntegerKernel.Q).toString()}}
  });
  const st102 = sim.onMarketSnapshot(s102);
  assert.ok(
    Math.abs(st102.portfolio.lpUnclaimedFeeQuote - feeAfter101) < 1e-9,
    `regressive slot must not cause double-fee accounting (expected ${feeAfter101}, got ${st102.portfolio.lpUnclaimedFeeQuote})`
  );
});

test('T1-PROTO-6 [P1-5]: inferInterSlotActivity classifies CollectFeeMode::OnlyY same-bin sell via reserve deltas', async () => {
  const {simCore, PublicKey, IntegerKernel: K} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 61);
  const mintX = makeDeterministicPubkey(PublicKey, 62);
  const liqStr = (10_000_000_000n * K.Q).toString();

  const prev = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 100,
    feeParams: {collectFeeMode: 1, totalFeeBps: 30},
    binOverrides: {
      [-500]: {
        amountXRaw: '1000000000',
        amountYRaw: '10000000000',
        liquiditySupplyRaw: liqStr,
        feeXPerTokenRaw: '0',
        feeYPerTokenRaw: '0'
      }
    }
  });
  // Same-bin SELL in OnlyY mode: deltaBins === 0, feeY increases, X reserve increases, Y reserve decreases
  const currSell = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 101,
    feeParams: {collectFeeMode: 1, totalFeeBps: 30},
    binOverrides: {
      [-500]: {
        amountXRaw: '1200000000',
        amountYRaw: '9800000000',
        liquiditySupplyRaw: liqStr,
        feeXPerTokenRaw: '0',
        feeYPerTokenRaw: (1n << 120n).toString()
      }
    }
  });
  const evSell = simCore.inferInterSlotActivity(prev, currSell);
  assert.ok(evSell.some(e => e.side === 'SELL'), 'OnlyY same-bin sell (dX>0, dY<0) must classify as SELL');
  assert.equal(evSell.some(e => e.side === 'BUY'), false, 'OnlyY same-bin sell must NOT misclassify as BUY');
});

test('T1-PROTO-7 [P1-7f]: autopilot-logger redacts RPC API keys and secrets in recordError and logEvent', async () => {
  const {createAutopilotLogger} = await importRepoModule('research/live/cockpit/autopilot-logger.mjs');
  await withTempDir('e2e-ap-logger-', async dir => {
    const logger = createAutopilotLogger({dataDir: dir});
    const secretUrl = 'https://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_KEY_12345';
    logger.recordError('RPC_TIMEOUT', 'Pool111', `Failed calling ${secretUrl} with Bearer secret_bearer_999`);
    logger.logEvent('RPC_SNAPSHOT_ERR', {
      pool: 'Pool111',
      error: 'AUTH_FAIL',
      detail: 'GET https://rpc.example.com/v2/alchemy_secret_abc?token=tok_xyz',
      endpoint: 'https://quicknode.example.com/?apikey=qn_secret_777'
    });
    const rawJsonl = await logger.readRawEventsJsonl();
    assert.equal(rawJsonl.includes('SUPER_SECRET_KEY_12345'), false, 'events.jsonl must redact ?api-key=');
    assert.equal(rawJsonl.includes('secret_bearer_999'), false, 'events.jsonl must redact Bearer token');
    assert.equal(rawJsonl.includes('alchemy_secret_abc'), false, 'events.jsonl must redact /v2/<secret>');
    assert.equal(rawJsonl.includes('tok_xyz'), false, 'events.jsonl must redact ?token=');
    assert.equal(rawJsonl.includes('qn_secret_777'), false, 'events.jsonl must redact ?apikey=');

    await logger.saveCheckpoint({accountingStandard: 'SOL', vaults: {}});
    const cpRaw = await readFile(join(dir, 'autopilot/checkpoint.json'), 'utf8');
    assert.equal(cpRaw.includes('SUPER_SECRET_KEY_12345'), false, 'checkpoint.json errorBreakdown must redact ?api-key=');
    assert.equal(cpRaw.includes('secret_bearer_999'), false, 'checkpoint.json errorBreakdown must redact Bearer token');
  });
});

test('T1-PROTO-8 [P2-D]: manual createCockpitSession locks/refunds POSITION_RENT_SOL and preserves claimedFeeQuote on partial close', async () => {
  const {simCore, PublicKey} = await loadCockpitBundle();
  const pool = makeDeterministicPubkey(PublicKey, 71);
  const mintX = makeDeterministicPubkey(PublicKey, 72);
  const m0 = await makeSyntheticMarket({pool, mintX, activeId: -500, slot: 1});
  const m1 = await makeSyntheticMarket({
    pool,
    mintX,
    activeId: -500,
    slot: 2,
    binOverrides: {
      [-501]: {
        amountXRaw: '0',
        amountYRaw: '12000000000',
        liquiditySupplyRaw: (12_000_000_000n * simCore.Q64).toString(),
        feeYPerTokenRaw: (1n << 120n).toString()
      }
    }
  });

  const sess = simCore.createCockpitSession({initialQuoteCapital: 10});
  sess.onMarketSnapshot(m0);
  const openRes = sess.executeLpOpen(m0, {lowerBinId: -501, upperBinId: -501, shape: 'spot', solAmount: 2.0, autoBalance: false});
  const walletAfterOpen = openRes.state.portfolio.walletQuote;
  // Rent must be deducted on open
  assert.ok(
    walletAfterOpen <= 10 - 2.0 - simCore.POSITION_RENT_SOL + 0.01,
    `executeLpOpen must deduct POSITION_RENT_SOL (~${simCore.POSITION_RENT_SOL}), got walletQuote=${walletAfterOpen}`
  );

  // Accrue fee & claim
  sess.onMarketSnapshot(m1);
  const claimRes = sess.executeLpClaim(m1, {positionId: openRes.position.id});
  const claimedBeforePartial = claimRes.state.openPositions[0].claimedFeeQuote;
  assert.ok(claimedBeforePartial > 0, 'must have positive claimedFeeQuote');

  // Partial 50% close must NOT shrink historical claimedFeeQuote and must NOT refund rent yet
  const partialRes = sess.executeLpClose(m1, {positionId: openRes.position.id, fraction: 0.5});
  const posAfterPartial = partialRes.state.openPositions.find(p => p.id === openRes.position.id);
  assert.ok(
    Math.abs(posAfterPartial.claimedFeeQuote - claimedBeforePartial) < 1e-9,
    `partial close must preserve claimedFeeQuote=${claimedBeforePartial}, got ${posAfterPartial.claimedFeeQuote}`
  );
  assert.ok(
    partialRes.state.portfolio.walletQuote < 10 + claimedBeforePartial - 1.0 - simCore.POSITION_RENT_SOL + 0.01,
    `partial close must NOT refund POSITION_RENT_SOL early (got walletQuote=${partialRes.state.portfolio.walletQuote})`
  );

  // Full close must refund locked rent
  const fullRes = sess.executeLpClose(m1, {positionId: openRes.position.id, fraction: 1.0});
  assert.ok(
    fullRes.state.portfolio.walletQuote >= 10 + claimedBeforePartial - 0.005,
    `full close must refund POSITION_RENT_SOL on top of claimed fees (got walletQuote=${fullRes.state.portfolio.walletQuote}, expected >= ${10 + claimedBeforePartial - 0.005})`
  );
  assert.ok(
    fullRes.state.portfolio.walletQuote - partialRes.state.portfolio.walletQuote >= 1.0 + simCore.POSITION_RENT_SOL - 0.005,
    `full close delta from partial close must include remaining 1.0 SOL + POSITION_RENT_SOL`
  );
});
