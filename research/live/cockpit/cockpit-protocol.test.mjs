import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  MintLayout,
  ExtensionType,
  getMintLen,
  createInitializeMintInstruction,
  createInitializeTransferFeeConfigInstruction
} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {binIdToBinArrayIndex, deriveBinArray} from '../sdk-runtime.mjs';
import {
  POSITION_RENT_SOL,
  computeEffectiveVolatilityState,
  computeEffectiveVolatilityAccumulator,
  decodeLiveMarketState,
  inferInterSlotActivity,
  quoteSpotSwap,
  createCockpitSession
} from './simulator-core.mjs';
import {createDirectOnChainFetcher} from './onchain-fetcher.mjs';
import {buildLpOpenXray, buildLpCloseXray} from './tx-xray.mjs';
import {createAutopilotLogger, redactSecrets} from './autopilot-logger.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const BN = anchor.BN;

function makeMintAccountRec({decimals = 6, is2022 = false, mintAuthority = null, freezeAuthority = null, olderFeeBps = null, newerFeeBps = null} = {}) {
  const extensions = [];
  if (is2022 && (olderFeeBps != null || newerFeeBps != null)) {
    extensions.push(ExtensionType.TransferFeeConfig);
  }
  const len = is2022 ? getMintLen(extensions) : MintLayout.span;
  const buf = Buffer.alloc(len);
  const mintPk = new PublicKey(Buffer.alloc(32, 0xaa));
  if (is2022 && extensions.length) {
    const tfIx = createInitializeTransferFeeConfigInstruction(
      mintPk,
      PublicKey.default,
      PublicKey.default,
      olderFeeBps ?? 0,
      BigInt(1_000_000_000),
      TOKEN_2022_PROGRAM_ID
    );
    // Initialize mint after TransferFeeConfig TLV header layout via MintLayout + TransferFeeConfig offsets
    // Actually use spl-token layout directly: write base MintLayout then write Extension TLV bytes
    const initMintIx = createInitializeMintInstruction(mintPk, decimals, mintAuthority ?? PublicKey.default, freezeAuthority, TOKEN_2022_PROGRAM_ID);
    assert.ok(tfIx && initMintIx);
  }
  // Base MintLayout bytes (0..82)
  MintLayout.encode({
    mintAuthorityOption: mintAuthority ? 1 : 0,
    mintAuthority: mintAuthority ?? PublicKey.default,
    supply: 1_000_000_000n,
    decimals,
    isInitialized: true,
    freezeAuthorityOption: freezeAuthority ? 1 : 0,
    freezeAuthority: freezeAuthority ?? PublicKey.default
  }, buf);
  if (is2022 && (olderFeeBps != null || newerFeeBps != null)) {
    // AccountType::Mint = 1 at offset 165
    buf.writeUInt8(1, 165);
    // ExtensionType::TransferFeeConfig = 1, length = 108 at offset 166
    buf.writeUInt16LE(ExtensionType.TransferFeeConfig, 166);
    buf.writeUInt16LE(108, 168);
    // TransferFeeConfigLayout starts at offset 170:
    // transferFeeConfigAuthority (32B @ 170), withdrawWithheldAuthority (32B @ 202), withheldAmount (8B @ 234)
    // olderTransferFee @ 242: epoch (8B u64 @ 242), maximumFee (8B u64 @ 250), transferFeeBasisPoints (2B u16 @ 258)
    // newerTransferFee @ 260: epoch (8B u64 @ 260), maximumFee (8B u64 @ 268), transferFeeBasisPoints (2B u16 @ 276)
    buf.writeBigUInt64LE(0n, 242);
    buf.writeBigUInt64LE(1_000_000_000n, 250);
    buf.writeUInt16LE(olderFeeBps ?? 0, 258);
    buf.writeBigUInt64LE(999_999n, 260);
    buf.writeBigUInt64LE(1_000_000_000n, 268);
    buf.writeUInt16LE(newerFeeBps ?? 0, 276);
  }
  return {
    owner: (is2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(),
    executable: false,
    lamports: 2_000_000,
    data: [buf.toString('base64'), 'base64']
  };
}

function makeCoder(idl) {
  return new anchor.BorshAccountsCoder(idl);
}

function makeLbPairRec(coder, {
  activeId = -500,
  binStep = 20,
  mintX,
  mintY = WSOL_MINT,
  vaultX,
  vaultY,
  parameters = {},
  vParameters = {}
}) {
  const lbDisc = Buffer.from(coder.idl.accounts.find(a => a.name === 'LbPair').discriminator);
  const raw = Buffer.alloc(2048, 0);
  lbDisc.copy(raw, 0);
  const base = coder.decode('LbPair', raw);
  base.parameters.base_factor = parameters.base_factor ?? 10000;
  base.parameters.protocol_share = parameters.protocol_share ?? 500;
  base.parameters.variable_fee_control = parameters.variable_fee_control ?? 0;
  base.parameters.filter_period = parameters.filter_period ?? 30;
  base.parameters.decay_period = parameters.decay_period ?? 600;
  base.parameters.reduction_factor = parameters.reduction_factor ?? 5000;
  base.parameters.max_volatility_accumulator = parameters.max_volatility_accumulator ?? 350000;
  base.v_parameters.volatility_accumulator = vParameters.volatility_accumulator ?? 0;
  base.v_parameters.volatility_reference = vParameters.volatility_reference ?? 0;
  base.v_parameters.index_reference = vParameters.index_reference ?? activeId;
  base.v_parameters.last_update_timestamp = new BN(vParameters.last_update_timestamp ?? 0);
  base.active_id = activeId;
  base.bin_step = binStep;
  base.token_x_mint = new PublicKey(mintX);
  base.token_y_mint = new PublicKey(mintY);
  base.reserve_x = new PublicKey(vaultX);
  base.reserve_y = new PublicKey(vaultY);
  const out = Buffer.alloc(2048, 0);
  lbDisc.copy(out, 0);
  const len = coder.accountLayouts.get('LbPair').layout.encode(base, out, 8);
  return {
    owner: PROGRAM.toBase58(),
    executable: false,
    lamports: 10_000_000,
    data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
  };
}

function makeBinArrayRec(coder, {pool, index, binStep = 20, fillBins = []}) {
  const baDisc = Buffer.from(coder.idl.accounts.find(a => a.name === 'BinArray').discriminator);
  const raw = Buffer.alloc(16384, 0);
  baDisc.copy(raw, 0);
  const base = coder.decode('BinArray', raw);
  base.index = new BN(index);
  base.version = 2;
  base.lb_pair = new PublicKey(pool);
  const baseBinId = index * 70;
  for (const fb of fillBins) {
    const j = fb.binId - baseBinId;
    if (j >= 0 && j < base.bins.length) {
      base.bins[j].amount_x = new BN(String(fb.amountXRaw || '0'));
      base.bins[j].amount_y = new BN(String(fb.amountYRaw || '0'));
      base.bins[j].price = new BN(String(fb.priceQ64Raw || K.qPrice(fb.binId, BigInt(binStep)).toString()));
      base.bins[j].liquidity_supply = new BN(String(fb.liquiditySupplyRaw || '0'));
    }
  }
  const out = Buffer.alloc(16384, 0);
  baDisc.copy(out, 0);
  const len = coder.accountLayouts.get('BinArray').layout.encode(base, out, 8);
  return {
    owner: PROGRAM.toBase58(),
    executable: false,
    lamports: 50_000_000,
    data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
  };
}

function makeSimMarket({activeId = -500, binStep = 50, collectFeeMode = 0, transferFeeBpsX = 0, feeParamsOverrides = {}} = {}) {
  const pool = new PublicKey(Buffer.alloc(32, 0x11)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 0x12)).toBase58();
  const vaultX = new PublicKey(Buffer.alloc(32, 0x13)).toBase58();
  const vaultY = new PublicKey(Buffer.alloc(32, 0x14)).toBase58();
  const binMap = new Map();
  const nearbyBins = [];
  for (let off = -15; off <= 15; off++) {
    const bid = activeId + off;
    const pq = K.qPrice(bid, BigInt(binStep));
    const price = (Number(pq) / Number(K.Q)) * 1e-3;
    const yH = bid <= activeId ? 5 : 0;
    const xH = bid >= activeId ? 5 / price : 0;
    const ax = BigInt(Math.round(xH * 1e6)).toString();
    const ay = BigInt(Math.round(yH * 1e9)).toString();
    const liq = (BigInt(ay) * K.Q + BigInt(ax) * pq).toString();
    const row = {
      binId: bid, priceQ64Raw: pq.toString(), price, amountXRaw: ax, amountYRaw: ay,
      xHuman: xH, yHuman: yH, valueInQuote: yH + xH * price, liquiditySupplyRaw: liq,
      feeXPerTokenRaw: '0', feeYPerTokenRaw: '0'
    };
    binMap.set(bid, row);
    nearbyBins.push(row);
  }
  const act = binMap.get(activeId);
  return {
    pool, sequence: 1, slot: 1000, rawHash: 'sim-1000', receivedAt: 1_700_000_000_000, ageSeconds: 0,
    mintX, mintY: WSOL_MINT, vaultX, vaultY,
    tokenProgramX: transferFeeBpsX > 0 ? TOKEN_2022_PROGRAM_ID.toBase58() : TOKEN_PROGRAM_ID.toBase58(),
    tokenProgramY: TOKEN_PROGRAM_ID.toBase58(),
    transferFeeBpsX, transferFeeBpsY: 0,
    decimalsX: 6, decimalsY: 9, quoteSymbol: 'SOL',
    binStep, activeId, activePrice: act.price, activePriceQ64Raw: act.priceQ64Raw, oracle: null,
    feeParams: {
      baseFactor: 5000, baseFeePowerFactor: 0, variableFeeControl: 0,
      volatilityAccumulator: 0, volatilityReference: 0, indexReference: activeId,
      maxVolatilityAccumulator: 350000, collectFeeMode, protocolShare: 500, oracle: null,
      baseFeeBps: 25, variableFeeBps: 0, totalFeeBps: 25, feeRateRaw: '2500000',
      ...feeParamsOverrides
    },
    totalPoolX: 80 / act.price, totalPoolY: 80, exitDepthQuote: 45, nearbyBins, binMap, recentChainTxs: []
  };
}

test('P0-2: onchain-fetcher uses conservative max(olderTransferFee, newerTransferFee), exposes mint/freeze authorities, and quoteSpotSwap clamps up to 10000bps', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const authPk = new PublicKey(Buffer.alloc(32, 0x99));

  const pool1 = new PublicKey(Buffer.alloc(32, 0x21)).toBase58();
  const mint1 = new PublicKey(Buffer.alloc(32, 0x22)).toBase58();
  const pool2 = new PublicKey(Buffer.alloc(32, 0x23)).toBase58();
  const mint2 = new PublicKey(Buffer.alloc(32, 0x24)).toBase58();
  const pool3 = new PublicKey(Buffer.alloc(32, 0x25)).toBase58();
  const mint3 = new PublicKey(Buffer.alloc(32, 0x26)).toBase58();

  const db = new Map();
  // Pool 1: active olderTransferFee=5000 (50%) + future newerTransferFee=0, mintAuthority=authPk, freezeAuthority=authPk
  db.set(mint1, makeMintAccountRec({decimals: 6, is2022: true, mintAuthority: authPk, freezeAuthority: authPk, olderFeeBps: 5000, newerFeeBps: 0}));
  db.set(pool1, makeLbPairRec(coder, {activeId: -500, binStep: 20, mintX: mint1, vaultX: pool1, vaultY: WSOL_MINT}));
  // Pool 2: olderTransferFee=100 + scheduled newerTransferFee=8000 (80%), authorities null
  db.set(mint2, makeMintAccountRec({decimals: 6, is2022: true, mintAuthority: null, freezeAuthority: null, olderFeeBps: 100, newerFeeBps: 8000}));
  db.set(pool2, makeLbPairRec(coder, {activeId: -500, binStep: 20, mintX: mint2, vaultX: pool2, vaultY: WSOL_MINT}));
  // Pool 3: classic mint with missing mint account -> provisional fallback must have false authorities
  db.set(pool3, makeLbPairRec(coder, {activeId: -500, binStep: 20, mintX: mint3, vaultX: pool3, vaultY: WSOL_MINT}));

  for (const p of [pool1, pool2, pool3]) {
    const cIdx = binIdToBinArrayIndex(new BN(-500)).toNumber();
    for (let off = -2; off <= 2; off++) {
      const addr = deriveBinArray(new PublicKey(p), new BN(cIdx + off), PROGRAM)[0].toBase58();
      db.set(addr, makeBinArrayRec(coder, {pool: p, index: cIdx + off}));
    }
  }

  let slot = 5000;
  const mockFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    slot += 1;
    const value = req.params[0].map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot}, value}}), {status: 200});
  };

  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  const snaps = await fetcher.fetchBatchLiveSnapshots([pool1, pool2, pool3], {maxAgeMs: 0});

  const m1 = snaps.get(pool1);
  assert.equal(m1.transferFeeBpsX, 5000, 'olderTransferFee=5000 + newerTransferFee=0 must resolve to conservative 5000bps');
  assert.equal(m1.hasMintAuthorityX, true, 'must expose active mintAuthority');
  assert.equal(m1.hasFreezeAuthorityX, true, 'must expose active freezeAuthority');

  const m2 = snaps.get(pool2);
  assert.equal(m2.transferFeeBpsX, 8000, 'olderTransferFee=100 + newerTransferFee=8000 must resolve to conservative 8000bps');
  assert.equal(m2.hasMintAuthorityX, false);
  assert.equal(m2.hasFreezeAuthorityX, false);

  const m3 = snaps.get(pool3);
  assert.equal(m3.hasMintAuthorityX, false);
  assert.equal(m3.hasFreezeAuthorityX, false);

  // Simulator clamp up to 10000bps (80% tax vs 50% tax; 100% tax safely infeasible without div-by-zero)
  const cleanBuy = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 0}), {side: 'BUY', amountIn: 1.0, slippageBps: 100});
  const tax50Buy = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 5000}), {side: 'BUY', amountIn: 1.0, slippageBps: 100});
  const tax80Buy = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 8000}), {side: 'BUY', amountIn: 1.0, slippageBps: 100});
  assert.equal(tax80Buy.feasible, true);
  assert.ok(tax80Buy.amountOut < tax50Buy.amountOut * 0.45, '8000bps transfer fee must NOT be clamped to 5000bps');
  assert.ok(Math.abs(tax80Buy.amountOut / cleanBuy.amountOut - 0.2) < 0.01);

  const tax80Sell = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 8000}), {side: 'SELL', amountIn: 2.0 / cleanBuy.spotPrice, slippageBps: 100});
  assert.equal(tax80Sell.feasible, true);
  assert.ok(tax80Sell.amountOut < 0.5, '8000bps SELL must lose ~80% to transfer tax');

  const tax100Buy = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 10000}), {side: 'BUY', amountIn: 1.0, slippageBps: 100});
  const tax100Sell = quoteSpotSwap(makeSimMarket({transferFeeBpsX: 10000}), {side: 'SELL', amountIn: 100, slippageBps: 100});
  assert.equal(tax100Buy.feasible, false, '100% transfer tax BUY must fail safely without throwing');
  assert.equal(tax100Sell.feasible, false, '100% transfer tax SELL must fail safely without div-by-zero');
});

test('P0-3 / P2-B: fetchBatchLiveSnapshots unions positionRanges & extraBinIds with centerIdx+-2, respects 16-array cap, avoids false reshift, and checks cache coverage', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const pool = new PublicKey(Buffer.alloc(32, 0x31)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 0x32)).toBase58();
  const activeId = -500; // binArray index = -8 -> nearby = [-10, -9, -8, -7, -6]
  const farBidBin = -1400; // binArray index = -20 (outside centerIdx ± 2)
  const farAskBin = 700;   // binArray index = 10 (outside centerIdx ± 2)

  const db = new Map();
  db.set(mintX, makeMintAccountRec({decimals: 6, is2022: false}));
  db.set(pool, makeLbPairRec(coder, {activeId, binStep: 20, mintX, vaultX: pool, vaultY: WSOL_MINT}));
  for (let idx = -30; idx <= 20; idx++) {
    const addr = deriveBinArray(new PublicKey(pool), new BN(idx), PROGRAM)[0].toBase58();
    const fillBins = [];
    if (idx === -20) fillBins.push({binId: farBidBin, amountYRaw: '5000000000', liquiditySupplyRaw: '1000000'});
    if (idx === 10) fillBins.push({binId: farAskBin, amountXRaw: '9000000', liquiditySupplyRaw: '1000000'});
    db.set(addr, makeBinArrayRec(coder, {pool, index: idx, binStep: 20, fillBins}));
  }

  let rpcCalls = 0;
  let slot = 7000;
  const mockFetch = async (_url, init) => {
    rpcCalls += 1;
    slot += 1;
    const req = JSON.parse(init.body);
    const value = req.params[0].map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot}, value}}), {status: 200});
  };

  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  const approxPx = (Number(K.qPrice(activeId, 20n)) / Number(K.Q)) * 1e-3;
  fetcher.primePoolHint(pool, {mintX, mintY: WSOL_MINT, decimalsX: 6, decimalsY: 9, binStep: 20, currentPrice: approxPx});

  // 1. Primed hint + positionRanges [-1400..-1395] -> must resolve in 1 single RPC call (no false reshift because arraySpecs[2] != centerIdx!)
  const map1 = await fetcher.fetchBatchLiveSnapshots([
    {pool, maxAgeMs: 20000, positionRanges: [{lowerBinId: farBidBin, upperBinId: farBidBin + 5}]}
  ]);
  assert.equal(rpcCalls, 1, 'primed hint with extra positionRanges before centerIdx must NOT trigger false Pass-2 reshift');
  const m1 = map1.get(pool);
  assert.equal(m1.binMap.get(farBidBin)?.amountYRaw, '5000000000', 'far position BinArray (-20) must be decoded into binMap');
  assert.equal(m1.binMap.get(farAskBin), undefined);

  // 2. Cache hit when requesting the same positionRanges
  const mapCached = await fetcher.fetchBatchLiveSnapshots([
    {pool, maxAgeMs: 20000, positionRanges: [{lowerBinId: farBidBin, upperBinId: farBidBin + 5}]}
  ]);
  assert.equal(rpcCalls, 1, 'covered positionRanges should serve from cache');
  assert.equal(mapCached.get(pool).slot, m1.slot);

  // 3. Cache bypass when new extraBinIds requires an un-fetched BinArray (index 10)
  const map2 = await fetcher.fetchBatchLiveSnapshots([
    {pool, maxAgeMs: 20000, positionRanges: [{lowerBinId: farBidBin, upperBinId: farBidBin + 5}]},
    {pool, maxAgeMs: 20000, extraBinIds: [farAskBin]}
  ]);
  assert.equal(rpcCalls, 2, 'missing requested extraBinIds must bypass cache and fetch union');
  const m2 = map2.get(pool);
  assert.equal(m2.binMap.get(farBidBin)?.amountYRaw, '5000000000');
  assert.equal(m2.binMap.get(farAskBin)?.amountXRaw, '9000000');

  // 4. >= 16-array cap retains centerIdx ± 2 (-10..-6) and caps total arrays at 16
  const manyExtras = Array.from({length: 20}, (_, i) => (1 + i) * 70);
  const mapCap = await fetcher.fetchBatchLiveSnapshots([
    {pool, maxAgeMs: 0, extraBinIds: manyExtras}
  ]);
  const mCap = mapCap.get(pool);
  assert.equal(mCap.fetchedArrayIndices.length, 16, 'fetched BinArrays per pool must be capped at 16');
  for (let off = -2; off <= 2; off++) {
    assert.ok(mCap.fetchedArrayIndices.includes(-8 + off), `centerIdx ± 2 (${-8 + off}) must always be retained under 16-array cap`);
  }
});

test('P0-4: computeEffectiveVolatilityState decays volatilityReference and resets indexReference = activeId, eliminating phantom cross-bin fees', async () => {
  const params = {filter_period: 30, decay_period: 600, reduction_factor: 5000, max_volatility_accumulator: 350000};
  const vParams = {volatility_accumulator: 200000, volatility_reference: 180000, index_reference: -600, last_update_timestamp: 1000};

  // < filter_period -> retains raw values
  const s1 = computeEffectiveVolatilityState(params, vParams, -500, 1020);
  assert.deepEqual(s1, {volatilityAccumulator: 200000, volatilityReference: 180000, indexReference: -600});
  assert.equal(computeEffectiveVolatilityAccumulator(params, vParams, -500, 1020), 200000);

  // filter_period <= elapsed < decay_period -> decays volatilityReference & resets indexReference = activeId
  const s2 = computeEffectiveVolatilityState(params, vParams, -500, 1100);
  assert.deepEqual(s2, {volatilityAccumulator: 100000, volatilityReference: 100000, indexReference: -500});

  // >= decay_period -> resets both to 0 and indexReference = activeId
  const s3 = computeEffectiveVolatilityState(params, vParams, -500, 1700);
  assert.deepEqual(s3, {volatilityAccumulator: 0, volatilityReference: 0, indexReference: -500});

  // End-to-end with onchain-fetcher parseLbPair + quoteSpotSwap on quiet pool with stale index_reference 50 bins away
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const pool = new PublicKey(Buffer.alloc(32, 0x41)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 0x42)).toBase58();
  const activeId = -500;
  const binStep = 50;
  const db = new Map();
  db.set(mintX, makeMintAccountRec({decimals: 6, is2022: false}));
  db.set(pool, makeLbPairRec(coder, {
    activeId, binStep, mintX, vaultX: pool, vaultY: WSOL_MINT,
    parameters: {base_factor: 5000, variable_fee_control: 100000, filter_period: 30, decay_period: 600, reduction_factor: 5000, max_volatility_accumulator: 350000},
    vParameters: {volatility_accumulator: 350000, volatility_reference: 350000, index_reference: activeId - 50, last_update_timestamp: 1000}
  }));
  const cIdx = binIdToBinArrayIndex(new BN(activeId)).toNumber();
  for (let off = -2; off <= 2; off++) {
    const idx = cIdx + off;
    const bins = [];
    for (let j = 0; j < 70; j++) {
      const bid = idx * 70 + j;
      if (bid >= activeId - 10 && bid <= activeId + 10) {
        bins.push({
          binId: bid,
          amountXRaw: bid >= activeId ? '1000000000' : '0',
          amountYRaw: bid <= activeId ? '1000000000' : '0',
          liquiditySupplyRaw: '1000000000'
        });
      }
    }
    const addr = deriveBinArray(new PublicKey(pool), new BN(idx), PROGRAM)[0].toBase58();
    db.set(addr, makeBinArrayRec(coder, {pool, index: idx, binStep, fillBins: bins}));
  }

  const mockFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const value = req.params[0].map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 9001}, value}}), {status: 200});
  };
  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  const mkt = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(mkt.feeParams.volatilityAccumulator, 0);
  assert.equal(mkt.feeParams.volatilityReference, 0);
  assert.equal(mkt.feeParams.indexReference, activeId);
  assert.equal(mkt.feeParams.variableFeeBps, 0);

  // Cross 2 bins on BUY: dynamicFeeBps must reflect only 1-step increment (~27.5bps), NOT stale volRef=350000 & indexRef=activeId-50 (~3087bps!)
  const q = quoteSpotSwap(mkt, {side: 'BUY', amountIn: 0.12, slippageBps: 200});
  assert.equal(q.feasible, true);
  assert.equal(q.binsCrossed, 2);
  assert.ok(q.dynamicFeeBps < 35, `decayed quiet pool cross-bin dynamicFeeBps must stay near base fee (25bps), got ${q.dynamicFeeBps}`);
});

test('P1-1: tx-xray V1 single-BinArray uses distinct lower/upper (loIdx+1) while Token-2022 keeps V2 arrays and emits IDL close_position2', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const mktV1 = makeSimMarket({activeId: 10, transferFeeBpsX: 0}); // bins 1..5 all in BinArray index 0

  const openV1 = buildLpOpenXray({
    market: mktV1, positionId: 'v1-single', lowerBinId: 1, upperBinId: 5,
    amountXRaw: '3000', amountYRaw: '0',
    binRows: [{binId: 1, amountXRaw: '1000', amountYRaw: '0'}, {binId: 5, amountXRaw: '2000', amountYRaw: '0'}]
  });
  const addV1Ix = openV1.instructions.find(i => i.name === 'add_liquidity_by_weight');
  assert.ok(addV1Ix);
  const loAdd = addV1Ix.accounts.find(a => a.role.startsWith('bin_array_lower'));
  const hiAdd = addV1Ix.accounts.find(a => a.role.startsWith('bin_array_upper'));
  assert.equal(loAdd.role, 'bin_array_lower[0]');
  assert.equal(hiAdd.role, 'bin_array_upper[1]');
  assert.notEqual(loAdd.pubkey, hiAdd.pubkey, 'V1 single-BinArray add_liquidity_by_weight must NOT have duplicate writable bin_array PDA');

  const closeV1 = buildLpCloseXray({market: mktV1, positionId: 'v1-single', lowerBinId: 1, upperBinId: 5, bpsToRemove: 10000});
  for (const ixName of ['remove_liquidity_by_range', 'claim_fee', 'close_position']) {
    const ix = closeV1.instructions.find(i => i.name === ixName);
    assert.ok(ix, `expected V1 ${ixName}`);
    const lo = ix.accounts.find(a => a.role.startsWith('bin_array_lower'));
    const hi = ix.accounts.find(a => a.role.startsWith('bin_array_upper'));
    assert.equal(lo.role, 'bin_array_lower[0]');
    assert.equal(hi.role, 'bin_array_upper[1]');
    assert.notEqual(lo.pubkey, hi.pubkey, `V1 ${ixName} must NOT pass duplicate writable bin_array PDA`);
  }

  // Token-2022 pool: V2 add_liquidity_by_weight2 preserves [0], and close emits IDL close_position2
  const mktT22 = makeSimMarket({activeId: 10, transferFeeBpsX: 100});
  const openT22 = buildLpOpenXray({
    market: mktT22, positionId: 't22-single', lowerBinId: 1, upperBinId: 5,
    amountXRaw: '3000', amountYRaw: '0',
    binRows: [{binId: 1, amountXRaw: '1000', amountYRaw: '0'}, {binId: 5, amountXRaw: '2000', amountYRaw: '0'}]
  });
  const add2Ix = openT22.instructions.find(i => i.name === 'add_liquidity_by_weight2');
  assert.deepEqual(add2Ix.decodedArgs.bin_arrays, [0], 'V2 add_liquidity_by_weight2 must still receive [0]');

  const closeT22 = buildLpCloseXray({market: mktT22, positionId: 't22-single', lowerBinId: 1, upperBinId: 5, bpsToRemove: 10000});
  assert.equal(closeT22.instructions.some(i => i.name === 'close_position'), false, 'Token-2022 full close must NOT emit V1 close_position');
  const close2Ix = closeT22.instructions.find(i => i.name === 'close_position2');
  assert.ok(close2Ix, 'Token-2022 full close must emit close_position2');
  const idlClose2 = idl.instructions.find(i => i.name === 'close_position2');
  assert.equal(close2Ix.discriminatorHex, Buffer.from(idlClose2.discriminator).toString('hex'));
  assert.deepEqual(
    close2Ix.accounts.map(a => ({role: a.role, signer: a.signer, writable: a.writable})),
    [
      {role: 'position', signer: false, writable: true},
      {role: 'sender', signer: true, writable: false},
      {role: 'rent_receiver', signer: false, writable: true},
      {role: 'event_authority', signer: false, writable: false},
      {role: 'program', signer: false, writable: false}
    ]
  );
});

test('P1-3: rejects regressive RPC slots across fetcher & simulator-core, never rolls back fee checkpoints on dG < 0n, and refetches all arrays on needReshift', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const pool = new PublicKey(Buffer.alloc(32, 0x51)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 0x52)).toBase58();

  let rpcMode = 'PASS1_OLD';
  const db = new Map();
  db.set(mintX, makeMintAccountRec({decimals: 6, is2022: false}));
  // Hint points to activeId = -500 (idx = -8 -> -10..-6), but chain actually moved to activeId = -350 (idx = -5 -> -7..-3, overlapping -7 & -6!)
  const shiftedActiveId = -350;
  db.set(pool, makeLbPairRec(coder, {activeId: shiftedActiveId, binStep: 20, mintX, vaultX: pool, vaultY: WSOL_MINT}));
  for (let idx = -10; idx <= -3; idx++) {
    const addr = deriveBinArray(new PublicKey(pool), new BN(idx), PROGRAM)[0].toBase58();
    const fillBins = idx === -6 ? [{binId: -400, amountYRaw: '111111', liquiditySupplyRaw: '111111'}] : [];
    db.set(addr, makeBinArrayRec(coder, {pool, index: idx, binStep: 20, fillBins}));
  }

  const rpcCalls = [];
  const mockFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const addrs = req.params[0];
    rpcCalls.push(addrs);
    if (rpcMode === 'PASS1_OLD') {
      // First call (Pass 1) at slot 1000; second call (Pass 2 reshift) at slot 1005 with updated overlapping binArray -6!
      const isPass2 = rpcCalls.length === 2;
      const callSlot = isPass2 ? 1005 : 1000;
      if (isPass2) {
        const overlapAddr = deriveBinArray(new PublicKey(pool), new BN(-6), PROGRAM)[0].toBase58();
        db.set(overlapAddr, makeBinArrayRec(coder, {pool, index: -6, binStep: 20, fillBins: [{binId: -400, amountYRaw: '999999', liquiditySupplyRaw: '999999'}]}));
      }
      const value = addrs.map(a => db.get(a) ?? null);
      return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: callSlot}, value}}), {status: 200});
    }
    // Regressive RPC response at slot 990 (< 1005)
    const value = addrs.map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 990}, value}}), {status: 200});
  };

  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  const approxPxOld = (Number(K.qPrice(-500, 20n)) / Number(K.Q)) * 1e-3;
  fetcher.primePoolHint(pool, {mintX, mintY: WSOL_MINT, decimalsX: 6, decimalsY: 9, binStep: 20, currentPrice: approxPxOld});

  const mShift = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(rpcCalls.length, 2, 'shifted center must trigger Pass-2 reshift');
  const overlapAddr = deriveBinArray(new PublicKey(pool), new BN(-6), PROGRAM)[0].toBase58();
  assert.ok(rpcCalls[1].includes(pool) && rpcCalls[1].includes(overlapAddr), 'Pass-2 must refetch pool AND ALL arraySpecs including overlapping arrays');
  assert.equal(mShift.slot, 1005, 'Pass-2 reshift market must carry consistent Pass-2 slot');
  assert.equal(mShift.binMap.get(-400)?.amountYRaw, '999999', 'Pass-2 overlapping BinArray must reflect Pass-2 slot data');

  // Regressive slot 990 must be rejected and cached slot 1005 returned
  rpcMode = 'REGRESSIVE';
  const mReg = await fetcher.fetchLiveSnapshot(pool, {maxAgeMs: 0});
  assert.equal(mReg.slot, 1005, 'fetcher must reject regressive slot 990 and preserve slot 1005');

  // Simulator-core regressive slot guard + no checkpoint rollback on dG < 0n
  const sess = createCockpitSession({initialQuoteCapital: 10});
  const m0 = makeSimMarket();
  sess.onMarketSnapshot(m0);
  sess.executeLpOpen(m0, {lowerBinId: m0.activeId - 1, upperBinId: m0.activeId - 1, shape: 'spot', solAmount: 2.0, autoBalance: false});

  // Advance to slot 1005 with fee growth
  const mAdvance = makeSimMarket();
  mAdvance.slot = 1005;
  mAdvance.binMap.get(mAdvance.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const s1005 = sess.onMarketSnapshot(mAdvance);
  const feeAt1005 = s1005.portfolio.lpUnclaimedFeeQuote;
  assert.ok(feeAt1005 > 0);

  // Feed regressive slot 1002 -> completely ignored
  const mOld = makeSimMarket();
  mOld.slot = 1002;
  mOld.binMap.get(mOld.activeId - 1).feeYPerTokenRaw = '0';
  const sOld = sess.onMarketSnapshot(mOld);
  assert.equal(sOld.portfolio.lpUnclaimedFeeQuote, feeAt1005);

  // Feed advancing slot 1006 where feeYPerTokenRaw temporarily drops to 0 (dG < 0n) -> checkpoint NOT rolled back!
  const mDrop = makeSimMarket();
  mDrop.slot = 1006;
  mDrop.binMap.get(mDrop.activeId - 1).feeYPerTokenRaw = '0';
  sess.onMarketSnapshot(mDrop);

  // Feed slot 1007 returning to slot-1005 feeYPerTokenRaw -> must NOT double-count!
  const mRecover = makeSimMarket();
  mRecover.slot = 1007;
  mRecover.binMap.get(mRecover.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const s1007 = sess.onMarketSnapshot(mRecover);
  assert.equal(s1007.portfolio.lpUnclaimedFeeQuote, feeAt1005, 'dG < 0n must NOT roll back checkpoint and cause double fee accounting');
});

test('P1-5: inferInterSlotActivity attributes OnlyY same-bin sells vs buys via active-bin reserve deltas', () => {
  const prev = makeSimMarket({collectFeeMode: 1});
  const actId = prev.activeId;

  // Same-bin SELL: dX > 0n, dY < 0n, feeY > 0, deltaBins === 0
  const currSell = makeSimMarket({collectFeeMode: 1});
  currSell.slot = prev.slot + 1;
  const pBin = prev.binMap.get(actId);
  const cBinSell = currSell.binMap.get(actId);
  cBinSell.amountXRaw = (BigInt(pBin.amountXRaw) + 500_000n).toString();
  cBinSell.amountYRaw = (BigInt(pBin.amountYRaw) - 100_000_000n).toString();
  cBinSell.feeYPerTokenRaw = (K.Q << 64n).toString();
  const sellEvents = inferInterSlotActivity(prev, currSell);
  assert.equal(sellEvents.length, 1);
  assert.equal(sellEvents[0].side, 'SELL', 'OnlyY same-bin sell (dX>0, dY<0) must be attributed as SELL');

  // Same-bin BUY: dX < 0n, dY > 0n, feeY > 0, deltaBins === 0
  const currBuy = makeSimMarket({collectFeeMode: 1});
  currBuy.slot = prev.slot + 1;
  const cBinBuy = currBuy.binMap.get(actId);
  cBinBuy.amountXRaw = (BigInt(pBin.amountXRaw) - 500_000n).toString();
  cBinBuy.amountYRaw = (BigInt(pBin.amountYRaw) + 100_000_000n).toString();
  cBinBuy.feeYPerTokenRaw = (K.Q << 64n).toString();
  const buyEvents = inferInterSlotActivity(prev, currBuy);
  assert.equal(buyEvents.length, 1);
  assert.equal(buyEvents[0].side, 'BUY', 'OnlyY same-bin buy (dX<0, dY>0) must be attributed as BUY');

  // Ambiguous same-bin (dX == 0, dY == 0) -> must NOT emit false BUY
  const currFlat = makeSimMarket({collectFeeMode: 1});
  currFlat.slot = prev.slot + 1;
  currFlat.binMap.get(actId).feeYPerTokenRaw = (K.Q << 64n).toString();
  const flatEvents = inferInterSlotActivity(prev, currFlat);
  assert.equal(flatEvents.length, 0, 'OnlyY same-bin with zero reserve deltas must NOT emit false BUY');
});

test('P1-7f: autopilot-logger redacts RPC API keys, bearer/basic tokens, URL userinfo, and Error stacks with cycle safety', async () => {
  // Unit tests on redactSecrets
  const cyclic = {url: 'https://user:superpass@rpc.example.com/v2/mySecretKey123?api-key=secretA&token=secretB'};
  cyclic.self = cyclic;
  const err = new Error('Fetch failed for https://rpc.io/?apikey=k123&api_key=k456&key=k789&secret=s1&auth=a1 /v3/v3secret');
  const scrubbed = redactSecrets({
    cyclic,
    err,
    headers: ['Bearer eyJhbGciOiJIUzI1NiJ9.abc', 'Basic dXNlcjpwYXNz']
  });
  const dumpStr = JSON.stringify(scrubbed);
  for (const secret of ['superpass', 'mySecretKey123', 'secretA', 'secretB', 'k123', 'k456', 'k789', 's1', 'a1', 'v3secret', 'eyJhbGciOiJIUzI1NiJ9.abc', 'dXNlcjpwYXNz']) {
    assert.equal(dumpStr.includes(secret), false, `secret "${secret}" must be redacted`);
  }
  assert.equal(scrubbed.cyclic.self, '[Circular]');

  const tmpDir = await mkdtemp(join(tmpdir(), 'dlmm-logger-redact-'));
  try {
    const logger = createAutopilotLogger({dataDir: tmpDir});
    logger.recordError('RPC_ERR https://rpc.helius.xyz/?api-key=HELIUS_KEY_999', 'pool1', {detailUrl: 'https://eth.alchemy.com/v2/ALCH_SECRET_777'});
    logger.logEvent('RPC_SNAPSHOT_ERR', {
      pool: 'pool1',
      error: 'Request failed: Bearer TOP_SECRET_JWT',
      detail: {endpoint: 'https://alice:pw123@node.example.com/?token=TOK_888'}
    });
    await logger.flush();
    const rawEvents = await logger.readRawEventsJsonl();
    assert.equal(rawEvents.includes('TOP_SECRET_JWT'), false);
    assert.equal(rawEvents.includes('TOK_888'), false);
    assert.equal(rawEvents.includes('pw123'), false);

    const dump = await logger.buildDiagnosticDump({summary: {}, strategies: [], activeBots: [], closedBotHistory: []});
    const breakdownJson = JSON.stringify(dump.errorBreakdown);
    assert.equal(breakdownJson.includes('HELIUS_KEY_999'), false);
    assert.equal(breakdownJson.includes('ALCH_SECRET_777'), false);
    assert.equal(breakdownJson.includes('TOP_SECRET_JWT'), false);

    await logger.saveCheckpoint({accountingStandard: 'SOL', strategies: []});
    const cpRaw = await readFile(join(tmpDir, 'autopilot', 'checkpoint.json'), 'utf8');
    assert.equal(cpRaw.includes('HELIUS_KEY_999'), false);
    assert.equal(cpRaw.includes('ALCH_SECRET_777'), false);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('P2-D: createCockpitSession locks POSITION_RENT_SOL on open, refunds on 100% close, and preserves claimedFeeQuote on partial close', () => {
  const mkt = makeSimMarket();
  const sess = createCockpitSession({initialQuoteCapital: 2.0});
  sess.onMarketSnapshot(mkt);

  // 1. Insufficient balance when wallet covers deposit but NOT deposit + POSITION_RENT_SOL
  assert.throws(() => {
    sess.executeLpOpen(mkt, {lowerBinId: mkt.activeId - 1, upperBinId: mkt.activeId - 1, shape: 'spot', solAmount: 1.99, autoBalance: false});
  }, /余额不足/, 'executeLpOpen must require solAmount + gas + POSITION_RENT_SOL');

  // 2. Open valid LP position -> deducts POSITION_RENT_SOL from wallet.quote and stores lockedRentQuote
  const openRes = sess.executeLpOpen(mkt, {lowerBinId: mkt.activeId - 1, upperBinId: mkt.activeId - 1, shape: 'spot', solAmount: 1.0, autoBalance: false});
  const pos = openRes.position;
  assert.ok(Math.abs(pos.lockedRentQuote - POSITION_RENT_SOL) < 1e-9);
  assert.ok(openRes.state.portfolio.walletQuote < 2.0 - 1.0 - POSITION_RENT_SOL + 1e-9);
  assert.ok(Math.abs(openRes.state.portfolio.humanNav - (2.0 - openRes.receipt.feeInQuote)) < 1e-6, 'humanNav must conserve locked rent');

  // 3. Accrue and claim fees, then partial close (50%) -> claimedFeeQuote must NOT shrink and rent stays locked
  const mktFee = makeSimMarket();
  mktFee.slot = mkt.slot + 1;
  mktFee.binMap.get(mkt.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  sess.onMarketSnapshot(mktFee);
  const claimRes = sess.executeLpClaim(mktFee, {positionId: pos.id});
  const claimedAfter = claimRes.state.openPositions[0].claimedFeeQuote;
  assert.ok(claimedAfter > 0);

  const partialRes = sess.executeLpClose(mktFee, {positionId: pos.id, fraction: 0.5, autoSellToken: false});
  assert.equal(partialRes.state.openPositions[0].claimedFeeQuote, claimedAfter, 'partial executeLpClose must NOT shrink claimedFeeQuote');
  assert.equal(partialRes.state.openPositions[0].lockedRentQuote, pos.lockedRentQuote, 'partial close must NOT refund rent early');

  // 4. Full close (100%) -> refunds lockedRentQuote to walletQuote and zeroes pos.lockedRentQuote
  const quoteBeforeFull = partialRes.state.portfolio.walletQuote;
  const fullRes = sess.executeLpClose(mktFee, {positionId: pos.id, fraction: 1, autoSellToken: false});
  assert.equal(fullRes.state.openPositions.length, 0);
  const closedPos = fullRes.state.closedPositions[0];
  assert.equal(closedPos.lockedRentQuote, 0);
  assert.ok(fullRes.state.portfolio.walletQuote > quoteBeforeFull + POSITION_RENT_SOL * 0.9, '100% close must refund lockedRentQuote to walletQuote');
});

test('Regression (M2-1 / P1-1): 70-bin V1 buildLpOpenXray splits across <=1232B transactions without RangeError even when trailing chunk hits single BinArray (loIdx+1)', () => {
  const activeId = -500;
  const mktV1 = makeSimMarket({activeId, transferFeeBpsX: 0});
  const rows70 = Array.from({length: 70}, (_, i) => ({
    binId: activeId - 35 + i,
    amountXRaw: i >= 35 ? '10000' : '0',
    amountYRaw: i <= 35 ? '20000' : '0'
  }));
  const open70 = buildLpOpenXray({
    market: mktV1,
    positionId: 'wide-70-v1',
    lowerBinId: activeId - 35,
    upperBinId: activeId + 34,
    amountXRaw: '350000',
    amountYRaw: '720000',
    binRows: rows70
  });
  assert.equal(open70.withinPacketLimit, true, '70-bin V1 open must split into transactions <= 1232B');
  assert.ok(open70.batchedTxCount >= 2, '70-bin V1 open must split into >= 2 batched transactions');
  assert.ok(open70.batchedTransactions.every(tx => tx.withinPacketLimit && tx.packetBytes <= 1232), 'every batched tx must fit 1232B MTU');
  const addIxs = open70.batchedTransactions.flatMap(tx => tx.instructions.filter(i => i.name === 'add_liquidity_by_weight'));
  assert.equal(addIxs.length, 3, '70 bins at 24/ix must produce 3 add_liquidity_by_weight chunks');
  for (const ix of addIxs) {
    const lo = ix.accounts.find(a => a.role.startsWith('bin_array_lower'));
    const hi = ix.accounts.find(a => a.role.startsWith('bin_array_upper'));
    assert.ok(lo && hi);
    assert.notEqual(lo.pubkey, hi.pubkey, 'every V1 add chunk must have distinct bin_array_lower and bin_array_upper');
  }
});

test('Regression (M2-2 / P1-7f): saveCheckpoint, buildDiagnosticDump, and loadCheckpoint redact secrets and handle BigInt / circular refs', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'dlmm-logger-iter2-'));
  try {
    const logger = createAutopilotLogger({dataDir: tmpDir});
    const cyclic = {endpoint: 'https://alice:cpSecret@rpc.example.com/v2/cpAlchemy?api-key=cpKey123'};
    cyclic.self = cyclic;
    await logger.saveCheckpoint({
      accountingStandard: 'SOL',
      lastRpcUrl: 'https://mainnet.infura.io/v3/cpInfura99?token=cpTok88',
      lastError: new Error('Auth Bearer cpBearerToken failed'),
      bigCounter: 98765432109876543210n,
      cyclic,
      strategies: []
    });
    const cpRaw = await readFile(join(tmpDir, 'autopilot', 'checkpoint.json'), 'utf8');
    for (const s of ['cpSecret', 'cpAlchemy', 'cpKey123', 'cpInfura99', 'cpTok88', 'cpBearerToken']) {
      assert.equal(cpRaw.includes(s), false, `checkpoint.json must redact "${s}"`);
    }
    const cpParsed = JSON.parse(cpRaw);
    assert.equal(cpParsed.bigCounter, '98765432109876543210');
    assert.equal(cpParsed.cyclic.self, '[Circular]');

    const dump = await logger.buildDiagnosticDump({
      summary: {rpcHint: 'https://bob:sumPass@rpc.io/?secret=sumSecret'},
      fidelityMetrics: {note: 'Bearer sumBearer99'},
      activeBots: [{id: 'b1', note: 'https://rpc.io/v2/botAlch'}],
      closedBotHistory: [{id: 'c1', realizedSol: 0.1, err: 'https://rpc.io/?apikey=closedKey'}],
      radarPools: [{pool: 'p1', url: 'https://rpc.io/?auth=radarAuth'}],
      portfolioCurve: [{t: 1, tag: 'Basic ZHVtbXk='}],
      strategies: []
    });
    const dumpStr = JSON.stringify(dump);
    for (const s of ['sumPass', 'sumSecret', 'sumBearer99', 'botAlch', 'closedKey', 'radarAuth', 'ZHVtbXk=']) {
      assert.equal(dumpStr.includes(s), false, `buildDiagnosticDump must redact "${s}"`);
    }

    // Pre-existing checkpoint on disk with unredacted errorBreakdown -> loadCheckpoint redacts keys & values
    const prePath = join(tmpDir, 'autopilot', 'checkpoint.json');
    await mkdir(join(tmpDir, 'autopilot'), {recursive: true});
    await writeFile(prePath, JSON.stringify({
      schemaVersion: 3,
      accountingStandard: 'SOL',
      errorBreakdown: {
        'ERR https://rpc.io/?api-key=diskSecret1': {count: 2, samplePool: 'p1', detail: 'Bearer diskBearer2'}
      }
    }));
    const logger2 = createAutopilotLogger({dataDir: tmpDir});
    const loaded = await logger2.loadCheckpoint();
    const loadedStr = JSON.stringify(loaded);
    assert.equal(loadedStr.includes('diskSecret1'), false, 'loadCheckpoint must redact errorBreakdown keys');
    assert.equal(loadedStr.includes('diskBearer2'), false, 'loadCheckpoint must redact errorBreakdown values');
    const dump2 = await logger2.buildDiagnosticDump({summary: {}, strategies: [], activeBots: [], closedBotHistory: []});
    const bd2 = JSON.stringify(dump2.errorBreakdown);
    assert.equal(bd2.includes('diskSecret1'), false);
    assert.equal(bd2.includes('diskBearer2'), false);
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Regression (M2-3 / P0-2): CANONICAL_MINTS (WSOL/USDC/USDT) remain pinned after caching > 515 unique mints', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const authPk = new PublicKey(Buffer.alloc(32, 0x99));
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

  const db = new Map();
  // Even if mock RPC has authority-bearing records for canonical mints, fetcher must never query or use them
  db.set(USDC_MINT, makeMintAccountRec({decimals: 6, is2022: false, mintAuthority: authPk, freezeAuthority: authPk}));
  db.set(WSOL_MINT, makeMintAccountRec({decimals: 9, is2022: false, mintAuthority: authPk, freezeAuthority: authPk}));
  db.set(USDT_MINT, makeMintAccountRec({decimals: 6, is2022: false, mintAuthority: authPk, freezeAuthority: authPk}));

  const fillerPools = [];
  for (let i = 0; i < 520; i++) {
    const seedPool = Buffer.alloc(32, 0);
    seedPool.writeUInt32BE(i + 1000, 0);
    seedPool[31] = 0x77;
    const poolAddr = new PublicKey(seedPool).toBase58();
    const seedMint = Buffer.alloc(32, 0);
    seedMint.writeUInt32BE(i + 10000, 0);
    seedMint[31] = 0x88;
    const mintAddr = new PublicKey(seedMint).toBase58();
    db.set(mintAddr, makeMintAccountRec({decimals: 6, is2022: false, mintAuthority: authPk, freezeAuthority: authPk}));
    db.set(poolAddr, makeLbPairRec(coder, {activeId: 0, binStep: 20, mintX: mintAddr, mintY: WSOL_MINT, vaultX: poolAddr, vaultY: WSOL_MINT}));
    const cIdx = 0;
    for (let off = -2; off <= 2; off++) {
      const baAddr = deriveBinArray(new PublicKey(poolAddr), new BN(cIdx + off), PROGRAM)[0].toBase58();
      db.set(baAddr, makeBinArrayRec(coder, {pool: poolAddr, index: cIdx + off}));
    }
    fillerPools.push(poolAddr);
  }

  const poolUsdc = new PublicKey(Buffer.alloc(32, 0xd1)).toBase58();
  const poolUsdt = new PublicKey(Buffer.alloc(32, 0xd2)).toBase58();
  db.set(poolUsdc, makeLbPairRec(coder, {activeId: 0, binStep: 20, mintX: USDC_MINT, mintY: WSOL_MINT, vaultX: poolUsdc, vaultY: WSOL_MINT}));
  db.set(poolUsdt, makeLbPairRec(coder, {activeId: 0, binStep: 20, mintX: USDT_MINT, mintY: WSOL_MINT, vaultX: poolUsdt, vaultY: WSOL_MINT}));
  for (const p of [poolUsdc, poolUsdt]) {
    for (let off = -2; off <= 2; off++) {
      db.set(deriveBinArray(new PublicKey(p), new BN(off), PROGRAM)[0].toBase58(), makeBinArrayRec(coder, {pool: p, index: off}));
    }
  }

  const requestedAddrs = [];
  const mockFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    requestedAddrs.push(...req.params[0]);
    const value = req.params[0].map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 2000}, value}}), {status: 200});
  };

  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  // Populate > 515 unique mints in mintMetaCache (evicts initial FIFO entries if not pinned)
  await fetcher.fetchBatchLiveSnapshots(fillerPools, {maxAgeMs: 0});
  const canonicalSnaps = await fetcher.fetchBatchLiveSnapshots([poolUsdc, poolUsdt], {maxAgeMs: 0});

  const mUsdc = canonicalSnaps.get(poolUsdc);
  const mUsdt = canonicalSnaps.get(poolUsdt);
  assert.equal(mUsdc.hasMintAuthorityX, false, 'USDC must remain pinned with hasMintAuthorityX=false');
  assert.equal(mUsdc.hasFreezeAuthorityX, false, 'USDC must remain pinned with hasFreezeAuthorityX=false');
  assert.equal(mUsdc.decimalsX, 6);
  assert.equal(mUsdc.decimalsY, 9);
  assert.equal(mUsdt.hasMintAuthorityX, false, 'USDT must remain pinned with hasMintAuthorityX=false');
  assert.equal(mUsdt.hasFreezeAuthorityX, false, 'USDT must remain pinned with hasFreezeAuthorityX=false');
  assert.equal(requestedAddrs.includes(USDC_MINT), false, 'pinned CANONICAL_MINTS must never be requested from RPC');
  assert.equal(requestedAddrs.includes(WSOL_MINT), false, 'pinned WSOL must never be requested from RPC');
  assert.equal(requestedAddrs.includes(USDT_MINT), false, 'pinned USDT must never be requested from RPC');
});

test('Regression (M2-4 / P0-3): non-safe / out-of-i32-range positionRanges and extraBinIds do not crash fetchBatchLiveSnapshots', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = makeCoder(idl);
  const pool = new PublicKey(Buffer.alloc(32, 0xe1)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 0xe2)).toBase58();

  const db = new Map();
  db.set(mintX, makeMintAccountRec({decimals: 6, is2022: false}));
  db.set(pool, makeLbPairRec(coder, {activeId: 10, binStep: 20, mintX, vaultX: pool, vaultY: WSOL_MINT}));
  for (let off = -2; off <= 2; off++) {
    db.set(deriveBinArray(new PublicKey(pool), new BN(off), PROGRAM)[0].toBase58(), makeBinArrayRec(coder, {pool, index: off}));
  }

  const mockFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const value = req.params[0].map(a => db.get(a) ?? null);
    return new Response(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {context: {slot: 3000}, value}}), {status: 200});
  };

  const fetcher = createDirectOnChainFetcher({idlPath: IDL_PATH, rpcUrl: 'https://rpc.example.com', fetcher: mockFetch, spacingMs: 0});
  const snaps = await fetcher.fetchBatchLiveSnapshots([{
    pool,
    maxAgeMs: 0,
    positionRanges: [
      {lowerBinId: 1e30, upperBinId: 1e30 + 5},
      {lowerBinId: -3_000_000_000, upperBinId: 3_000_000_000}
    ],
    extraBinIds: [1e30, NaN, Infinity, -2147483649, 2147483648]
  }]);
  const m = snaps.get(pool);
  assert.ok(m, 'invalid bin IDs/ranges must be safely ignored without throwing BN assertion error');
  assert.deepEqual(m.fetchedArrayIndices, [-2, -1, 0, 1, 2]);
});

test('Regression (M2-5 / P0-4): computeEffectiveVolatilityState clamps decayed volatilityReference to max_volatility_accumulator', () => {
  const params = {filter_period: 10, decay_period: 120, reduction_factor: 5000, max_volatility_accumulator: 30000};
  const vParams = {volatility_accumulator: 100000, volatility_reference: 80000, index_reference: 50, last_update_timestamp: 1000};
  const st = computeEffectiveVolatilityState(params, vParams, 100, 1050);
  assert.deepEqual(st, {volatilityAccumulator: 30000, volatilityReference: 30000, indexReference: 100});
});

test('Regression (M2-6 / P1-3): onMarketSnapshot rejects NaN/undefined slot after finite prevMarket.slot so subsequent regressive slots cannot bypass guard', () => {
  const sess = createCockpitSession({initialQuoteCapital: 10});
  const m100 = makeSimMarket();
  m100.slot = 100;
  sess.onMarketSnapshot(m100);
  sess.executeLpOpen(m100, {lowerBinId: m100.activeId - 1, upperBinId: m100.activeId - 1, shape: 'spot', solAmount: 2.0, autoBalance: false});

  const mNan = makeSimMarket();
  mNan.slot = Number.NaN;
  mNan.binMap.get(mNan.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const sNan = sess.onMarketSnapshot(mNan);
  assert.equal(sNan.portfolio.lpUnclaimedFeeQuote, 0, 'NaN slot must be ignored without settling fees');

  const mUndef = makeSimMarket();
  mUndef.slot = undefined;
  mUndef.binMap.get(mUndef.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const sUndef = sess.onMarketSnapshot(mUndef);
  assert.equal(sUndef.portfolio.lpUnclaimedFeeQuote, 0, 'undefined slot must be ignored without settling fees');

  const m99 = makeSimMarket();
  m99.slot = 99;
  m99.binMap.get(m99.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const s99 = sess.onMarketSnapshot(m99);
  assert.equal(s99.portfolio.lpUnclaimedFeeQuote, 0, 'regressive slot 99 after NaN/undefined must still be blocked by prevMarket.slot=100');

  const m101 = makeSimMarket();
  m101.slot = 101;
  m101.binMap.get(m101.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const s101 = sess.onMarketSnapshot(m101);
  assert.ok(s101.portfolio.lpUnclaimedFeeQuote > 0, 'valid advancing slot 101 must accrue fees');
});

test('Regression (M2-7 / Iter 3): cold-start slot=undefined rejects NaN, advances on slot=100 (running stepAiEngine & equityCurve), and blocks regressive slot=99', () => {
  const sess = createCockpitSession({initialQuoteCapital: 10});

  // 1. Cold-start with unslotted synthetic snapshot (slot: undefined)
  const mUndef = makeSimMarket({activeId: -500});
  mUndef.slot = undefined;
  const s0 = sess.onMarketSnapshot(mUndef);
  assert.equal(s0.equityCurve.length, 1);
  assert.equal(s0.equityCurve[0].slot, undefined);

  // 2. Subsequent NaN slot must be rejected while prevMarket.slot is still undefined
  const mNan = makeSimMarket({activeId: -490});
  mNan.slot = Number.NaN;
  const sNan = sess.onMarketSnapshot(mNan);
  assert.equal(sNan.equityCurve.length, 1, 'NaN slot after unslotted cold-start must be ignored');
  assert.equal(sNan.equityCurve[0].slot, undefined);

  // 3. inferInterSlotActivity from unslotted prevMarket to slot=100 cleanly returns []
  const m100 = makeSimMarket({activeId: -480});
  m100.slot = 100;
  m100.receivedAt = mUndef.receivedAt + 5000;
  assert.deepEqual(inferInterSlotActivity(mUndef, m100), []);
  assert.deepEqual(inferInterSlotActivity(m100, mNan), []);

  // 4. Transition from unslotted cold-start to valid slot=100 must set isNewSlot=true, run stepAiEngine, and push slot=100 to equityCurve
  const s100 = sess.onMarketSnapshot(m100);
  assert.deepEqual(
    s100.equityCurve.map(pt => pt.slot),
    [undefined, 100],
    'slot=100 after slot=undefined must push a new equityCurve point with slot=100'
  );
  assert.ok(s100.aiCopilot.recommendedRange, 'stepAiEngine must produce a recommendedRange on slot=100');
  assert.ok(
    s100.aiCopilot.recommendedRange.lowerBinId >= -500 && s100.aiCopilot.recommendedRange.upperBinId <= -460,
    `stepAiEngine recommendedRange must reflect new activeId=-480, got ${JSON.stringify(s100.aiCopilot.recommendedRange)}`
  );

  // Open LP at slot=100 and verify regressive slot=99 is now blocked
  sess.executeLpOpen(m100, {lowerBinId: m100.activeId - 1, upperBinId: m100.activeId - 1, shape: 'spot', solAmount: 2.0, autoBalance: false});
  const m99 = makeSimMarket({activeId: -480});
  m99.slot = 99;
  m99.binMap.get(m99.activeId - 1).feeYPerTokenRaw = (K.Q << 64n).toString();
  const s99 = sess.onMarketSnapshot(m99);
  assert.equal(s99.portfolio.lpUnclaimedFeeQuote, 0, 'regressive slot=99 after slot=100 must be ignored');
  assert.equal(s99.equityCurve.some(pt => pt.slot === 99), false);
});

test('Regression (M2-8 / Iter 3): loadCheckpoint sanitizes malformed errorBreakdown entries and logTrade redacts secrets with BigInt/cycle safety', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'dlmm-logger-iter3-'));
  try {
    const apDir = join(tmpDir, 'autopilot');
    await mkdir(apDir, {recursive: true});
    await writeFile(join(apDir, 'checkpoint.json'), JSON.stringify({
      schemaVersion: 3,
      accountingStandard: 'SOL',
      errorBreakdown: {
        BAD_NULL: null,
        BAD_ARRAY: ['oops'],
        BAD_PRIM: 42,
        NEG_COUNT: {count: -5, samplePool: 'pNeg'},
        STR_COUNT: {count: 'not-a-num', samplePool: 'pStr'},
        VALID_ERR: {count: 3, samplePool: 'https://rpc.io/?api-key=cpSecretIter3'}
      }
    }));

    const logger = createAutopilotLogger({dataDir: tmpDir});
    const loaded = await logger.loadCheckpoint();
    assert.ok(loaded);
    assert.equal('BAD_NULL' in loaded.errorBreakdown, false);
    assert.equal('BAD_ARRAY' in loaded.errorBreakdown, false);
    assert.equal('BAD_PRIM' in loaded.errorBreakdown, false);
    assert.equal(loaded.errorBreakdown.NEG_COUNT.count, 0);
    assert.equal(loaded.errorBreakdown.STR_COUNT.count, 0);
    assert.equal(loaded.errorBreakdown.VALID_ERR.count, 3);

    const dump = await logger.buildDiagnosticDump({summary: {}, strategies: [], activeBots: [], closedBotHistory: []});
    assert.equal(dump.executiveSummary.totalErrorOccurrences, 3);
    assert.equal(JSON.stringify(dump).includes('cpSecretIter3'), false);

    // logTrade redacts secrets and safely serializes BigInt & circular references
    const cyclicTrade = {
      pool: 'poolTrade1',
      rawAmount: 12345678901234567890n,
      rpcUrl: 'https://user:tradePass@mainnet.helius-rpc.com/v2/tradeAlch?api-key=tradeKey99',
      authHeader: 'Bearer tradeJwtSecret'
    };
    cyclicTrade.self = cyclicTrade;
    logger.logTrade(cyclicTrade);
    await logger.flush();

    const tradesRaw = await readFile(join(apDir, 'trades.jsonl'), 'utf8');
    for (const secret of ['tradePass', 'tradeAlch', 'tradeKey99', 'tradeJwtSecret']) {
      assert.equal(tradesRaw.includes(secret), false, `trades.jsonl must redact "${secret}"`);
    }
    const tradeRow = JSON.parse(tradesRaw.trim().split('\n')[0]);
    assert.equal(tradeRow.rawAmount, '12345678901234567890');
    assert.equal(tradeRow.self, '[Circular]');
  } finally {
    await rm(tmpDir, {recursive: true, force: true});
  }
});

