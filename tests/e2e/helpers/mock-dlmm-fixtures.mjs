import {readFile} from 'node:fs/promises';
import {IDL_PATH, importRepoModule} from './e2e-loader.mjs';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export function makeDeterministicPubkey(PublicKey, seedByte, tagByte = 0) {
  const buf = Buffer.alloc(32, seedByte & 0xff);
  buf[0] = (seedByte + 1) & 0xff;
  buf[31] = (tagByte || seedByte) & 0xff;
  return new PublicKey(buf).toBase58();
}

export async function makeSyntheticMarket({
  pool,
  mintX,
  mintY = WSOL_MINT,
  vaultX,
  vaultY,
  activeId = -500,
  binStep = 20,
  decimalsX = 6,
  decimalsY = 9,
  bidDepthSol = 12,
  askDepthSol = 12,
  minOffset = -16,
  maxOffset = 16,
  slot = 300000000,
  receivedAt = Date.now(),
  feeParams = {},
  binOverrides = null,
  tokenProgramX = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  tokenProgramY = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  transferFeeBpsX = 0,
  hasTransferHookX = false,
  hasPermanentDelegateX = false,
  isNonTransferableX = false,
  hasMintAuthorityX = false,
  hasFreezeAuthorityX = false
} = {}) {
  const {IntegerKernel: K} = await importRepoModule('research/integer.mjs');
  const Q_FLOAT = Number(K.Q);
  const binMap = new Map();
  const nearbyBins = [];
  let totalPoolXRaw = 0n;
  let totalPoolYRaw = 0n;

  for (let off = minOffset; off <= maxOffset; off++) {
    const binId = activeId + off;
    const pq = K.qPrice(binId, BigInt(binStep));
    const price = (Number(pq) / Q_FLOAT) * 10 ** (decimalsX - decimalsY);
    const ov = binOverrides?.get?.(binId) ?? binOverrides?.[binId] ?? null;

    let yHuman = ov?.yHuman ?? (binId <= activeId ? bidDepthSol : 0);
    let xHuman = ov?.xHuman ?? (binId >= activeId && price > 0 ? askDepthSol / price : 0);
    if (ov?.amountXRaw != null) xHuman = Number(BigInt(ov.amountXRaw)) / 10 ** decimalsX;
    if (ov?.amountYRaw != null) yHuman = Number(BigInt(ov.amountYRaw)) / 10 ** decimalsY;

    const amountXRaw = ov?.amountXRaw != null ? String(ov.amountXRaw) : BigInt(Math.round(Math.max(0, xHuman) * 10 ** decimalsX)).toString();
    const amountYRaw = ov?.amountYRaw != null ? String(ov.amountYRaw) : BigInt(Math.round(Math.max(0, yHuman) * 10 ** decimalsY)).toString();
    const defaultLiq = (BigInt(amountYRaw) * K.Q + BigInt(amountXRaw) * pq).toString();
    const liquiditySupplyRaw = ov?.liquiditySupplyRaw != null ? String(ov.liquiditySupplyRaw) : defaultLiq;

    totalPoolXRaw += BigInt(amountXRaw);
    totalPoolYRaw += BigInt(amountYRaw);

    const row = {
      binId,
      priceQ64Raw: pq.toString(),
      price,
      amountXRaw,
      amountYRaw,
      xHuman,
      yHuman,
      valueInQuote: yHuman + xHuman * price,
      liquiditySupplyRaw,
      feeXPerTokenRaw: String(ov?.feeXPerTokenRaw ?? '0'),
      feeYPerTokenRaw: String(ov?.feeYPerTokenRaw ?? '0')
    };
    binMap.set(binId, row);
    if (Math.abs(off) <= 40) nearbyBins.push(row);
  }

  const activeBin = binMap.get(activeId);
  const exitDepthBins = Math.max(1, Math.round(Math.max(200, Math.min(1000, 8 * binStep)) / Math.max(1, binStep)));
  let exitDepthQuote = 0;
  for (let k = 0; k <= exitDepthBins; k++) {
    exitDepthQuote += binMap.get(activeId - k)?.yHuman ?? 0;
  }

  const mergedFee = {
    baseFactor: 10000,
    baseFeePowerFactor: 0,
    variableFeeControl: 0,
    volatilityAccumulator: 0,
    rawVolatilityAccumulator: 0,
    volatilityReference: 0,
    indexReference: activeId,
    filterPeriod: 30,
    decayPeriod: 600,
    reductionFactor: 5000,
    maxVolatilityAccumulator: 350000,
    collectFeeMode: 0,
    protocolShare: 500,
    oracle: null,
    baseFeeBps: 20,
    variableFeeBps: 0,
    totalFeeBps: 20,
    feeRateRaw: '2000000',
    ...feeParams
  };

  return {
    pool,
    sequence: slot,
    slot,
    rawHash: `e2e-slot-${slot}`,
    receivedAt,
    ageSeconds: 0,
    captureSource: 'e2e-synthetic',
    mintX,
    mintY,
    vaultX: vaultX || mintX,
    vaultY: vaultY || mintY,
    tokenProgramX,
    tokenProgramY,
    transferFeeBpsX,
    transferFeeBpsY: transferFeeBpsX,
    hasTransferHookX,
    hasPermanentDelegateX,
    isNonTransferableX,
    hasMintAuthorityX,
    hasFreezeAuthorityX,
    bitmapExtensionAddress: null,
    bitmapExtensionExists: false,
    decimalsX,
    decimalsY,
    quoteSymbol: mintY === WSOL_MINT ? 'SOL' : 'USDC',
    binStep,
    activeId,
    activePrice: activeBin?.price ?? 0.001,
    activePriceQ64Raw: activeBin?.priceQ64Raw ?? K.qPrice(activeId, BigInt(binStep)).toString(),
    oracle: mergedFee.oracle,
    feeParams: mergedFee,
    totalPoolX: Number(totalPoolXRaw) / 10 ** decimalsX,
    totalPoolY: Number(totalPoolYRaw) / 10 ** decimalsY,
    exitDepthQuote,
    nearbyBins,
    binMap,
    recentChainTxs: []
  };
}

export function makeMeteoraPoolCandidate({
  pool,
  mintX,
  symbolX = 'MEMEX',
  decimalsX = 6,
  tvl = 450000,
  vol24h = 2400000,
  fees24h = 12000,
  vol30m = 80000,
  fees30m = 450,
  binStep = 20,
  baseFeePct = 0.2,
  varFeePct = 0.0,
  currentPrice = 0.001,
  holders = 18000,
  marketCap = 12000000,
  freezeAuthorityDisabled = true
} = {}) {
  return {
    address: pool,
    token_x: {
      address: mintX,
      symbol: symbolX,
      decimals: decimalsX,
      holders,
      market_cap: marketCap,
      freeze_authority_disabled: freezeAuthorityDisabled
    },
    token_y: {
      address: WSOL_MINT,
      symbol: 'SOL',
      decimals: 9
    },
    tvl,
    volume: {'24h': vol24h, '30m': vol30m},
    fees: {'24h': fees24h, '30m': fees30m},
    pool_config: {bin_step: binStep, base_fee_pct: baseFeePct},
    bin_step: binStep,
    base_fee_pct: baseFeePct,
    dynamic_fee_pct: varFeePct,
    current_price: currentPrice,
    is_blacklisted: false
  };
}

export function encodeToken2022MintRecord(
  bundle,
  {
    decimals = 6,
    is2022 = true,
    mintAuthority = null,
    freezeAuthority = null,
    olderTransferFeeBps = null,
    newerTransferFeeBps = null,
    olderEpoch = 0n,
    newerEpoch = 999999n,
    permanentDelegate = null,
    transferHookProgramId = null,
    nonTransferable = false
  } = {}
) {
  const {PublicKey, splToken} = bundle;
  const {MintLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ExtensionType} = splToken;

  const baseBuf = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: mintAuthority ? 1 : 0,
      mintAuthority: mintAuthority ? new PublicKey(mintAuthority) : PublicKey.default,
      supply: 1000000000000n,
      decimals,
      isInitialized: true,
      freezeAuthorityOption: freezeAuthority ? 1 : 0,
      freezeAuthority: freezeAuthority ? new PublicKey(freezeAuthority) : PublicKey.default
    },
    baseBuf
  );

  if (!is2022) {
    return {
      owner: TOKEN_PROGRAM_ID.toBase58(),
      executable: false,
      lamports: 1461600,
      data: [baseBuf.toString('base64'), 'base64']
    };
  }

  const tlvChunks = [];
  const pushTlv = (extType, payload) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16LE(extType, 0);
    hdr.writeUInt16LE(payload.length, 2);
    tlvChunks.push(hdr, payload);
  };

  if (olderTransferFeeBps != null || newerTransferFeeBps != null) {
    // SPL Token-2022 TransferFeeConfig: 32 (authority) + 32 (withdraw) + 8 (withheld) + 18 (older) + 18 (newer) = 108 bytes
    const payload = Buffer.alloc(108, 0);
    const writeTransferFee = (offset, epoch, maxFee, bps) => {
      payload.writeBigUInt64LE(BigInt(epoch), offset);
      payload.writeBigUInt64LE(BigInt(maxFee), offset + 8);
      payload.writeUInt16LE(Number(bps) & 0xffff, offset + 16);
    };
    writeTransferFee(72, olderEpoch, 1_000_000_000_000n, olderTransferFeeBps ?? 0);
    writeTransferFee(90, newerEpoch, 1_000_000_000_000n, newerTransferFeeBps ?? 0);
    pushTlv(ExtensionType.TransferFeeConfig ?? 1, payload);
  }

  if (nonTransferable) {
    pushTlv(ExtensionType.NonTransferable ?? 9, Buffer.alloc(0));
  }

  if (permanentDelegate) {
    const payload = new PublicKey(permanentDelegate).toBuffer();
    pushTlv(ExtensionType.PermanentDelegate ?? 12, payload);
  }

  if (transferHookProgramId) {
    const payload = Buffer.alloc(64, 0);
    new PublicKey(transferHookProgramId).toBuffer().copy(payload, 32);
    pushTlv(ExtensionType.TransferHook ?? 14, payload);
  }

  let fullBuf = baseBuf;
  if (tlvChunks.length > 0) {
    const headerPad = Buffer.alloc(166 - MintLayout.span, 0);
    headerPad[165 - MintLayout.span] = 1; // AccountType::Mint
    fullBuf = Buffer.concat([baseBuf, headerPad, ...tlvChunks]);
  }

  return {
    owner: TOKEN_2022_PROGRAM_ID.toBase58(),
    executable: false,
    lamports: 2500000,
    data: [fullBuf.toString('base64'), 'base64']
  };
}

export async function createBorshEncoder(bundle, idlPath = IDL_PATH) {
  let idlObj = null;
  try {
    idlObj = JSON.parse(await readFile(idlPath, 'utf8'));
  } catch {
    idlObj = bundle.sdkRuntime?.default?.IDL ?? null;
  }
  if (!idlObj) {
    throw new Error(`Unable to load DLMM IDL from ${idlPath} or @meteora-ag/dlmm`);
  }
  const coder = new bundle.anchor.BorshAccountsCoder(idlObj);
  const BN = bundle.anchor.BN;
  const lbDisc = Buffer.from(idlObj.accounts.find(a => a.name === 'LbPair').discriminator);
  const baDisc = Buffer.from(idlObj.accounts.find(a => a.name === 'BinArray').discriminator);
  const programId = bundle.inspectPool.PROGRAM;

  function encodeLbPair({
    activeId = -500,
    binStep = 20,
    mintX,
    mintY = WSOL_MINT,
    vaultX,
    vaultY,
    parameters = {},
    vParameters = {}
  }) {
    const raw = Buffer.alloc(2048, 0);
    lbDisc.copy(raw, 0);
    const obj = coder.decode('LbPair', raw);
    obj.parameters.base_factor = parameters.base_factor ?? 10000;
    obj.parameters.protocol_share = parameters.protocol_share ?? 500;
    obj.parameters.filter_period = parameters.filter_period ?? 30;
    obj.parameters.decay_period = parameters.decay_period ?? 600;
    obj.parameters.reduction_factor = parameters.reduction_factor ?? 5000;
    obj.parameters.variable_fee_control = parameters.variable_fee_control ?? 0;
    obj.parameters.max_volatility_accumulator = parameters.max_volatility_accumulator ?? 350000;
    obj.parameters.collect_fee_mode = parameters.collect_fee_mode ?? 0;

    obj.v_parameters.volatility_accumulator = vParameters.volatility_accumulator ?? 0;
    obj.v_parameters.volatility_reference = vParameters.volatility_reference ?? 0;
    obj.v_parameters.index_reference = vParameters.index_reference ?? activeId;
    obj.v_parameters.last_update_timestamp = new BN(vParameters.last_update_timestamp ?? 0);

    obj.active_id = activeId;
    obj.bin_step = binStep;
    obj.token_x_mint = new bundle.PublicKey(mintX);
    obj.token_y_mint = new bundle.PublicKey(mintY);
    obj.reserve_x = new bundle.PublicKey(vaultX);
    obj.reserve_y = new bundle.PublicKey(vaultY);

    const out = Buffer.alloc(2048, 0);
    lbDisc.copy(out, 0);
    const len = coder.accountLayouts.get('LbPair').layout.encode(obj, out, 8);
    return {
      owner: programId.toBase58(),
      executable: false,
      lamports: 10000000,
      data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
    };
  }

  function encodeBinArray({pool, index, bins = []}) {
    const raw = Buffer.alloc(16384, 0);
    baDisc.copy(raw, 0);
    const obj = coder.decode('BinArray', raw);
    obj.index = new BN(index);
    obj.version = 2;
    obj.lb_pair = new bundle.PublicKey(pool);
    const [lo] = bundle.sdkRuntime.getBinArrayLowerUpperBinId(new BN(index)).map(x => Number(x.toString()));
    for (const b of bins) {
      const slotIdx = b.binId - lo;
      if (slotIdx >= 0 && slotIdx < obj.bins.length) {
        if (b.amountXRaw != null) obj.bins[slotIdx].amount_x = new BN(String(b.amountXRaw));
        if (b.amountYRaw != null) obj.bins[slotIdx].amount_y = new BN(String(b.amountYRaw));
        if (b.priceQ64Raw != null) obj.bins[slotIdx].price = new BN(String(b.priceQ64Raw));
        if (b.liquiditySupplyRaw != null) obj.bins[slotIdx].liquidity_supply = new BN(String(b.liquiditySupplyRaw));
        if (b.feeXPerTokenRaw != null) obj.bins[slotIdx].fee_amount_x_per_token_stored = new BN(String(b.feeXPerTokenRaw));
        if (b.feeYPerTokenRaw != null) obj.bins[slotIdx].fee_amount_y_per_token_stored = new BN(String(b.feeYPerTokenRaw));
      }
    }
    const out = Buffer.alloc(16384, 0);
    baDisc.copy(out, 0);
    const len = coder.accountLayouts.get('BinArray').layout.encode(obj, out, 8);
    return {
      owner: programId.toBase58(),
      executable: false,
      lamports: 50000000,
      data: [out.subarray(0, 8 + len).toString('base64'), 'base64']
    };
  }

  return {idlObj, coder, encodeLbPair, encodeBinArray};
}
