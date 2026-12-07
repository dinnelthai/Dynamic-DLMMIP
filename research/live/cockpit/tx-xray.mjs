// Real Unsigned Solana Transaction & Meteora DLMM Instruction X-Ray Compiler.
// Builds byte-accurate VersionedTransaction payloads using pinned IDL discriminators
// and PDAs, then intercepts at the Sign Gate (zero private keys, zero RPC broadcasts).
import {createHash} from 'node:crypto';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction
} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync} from '@solana/spl-token';
import {
  binIdToBinArrayIndex,
  deriveBinArray,
  deriveEventAuthority,
  toWeightDistribution
} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';

const BN = anchor.BN;
const COMPUTE_PROGRAM_ID = ComputeBudgetProgram.programId.toBase58();
const DLMM_PROGRAM_ID = PROGRAM.toBase58();

// Deterministic Anchor 8-byte global instruction discriminators (matches data/raw/dlmm-idl.json).
function ixDiscriminator(name) {
  return createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
}

const DISC = Object.freeze({
  swap: ixDiscriminator('swap'),
  initialize_position: ixDiscriminator('initialize_position'),
  add_liquidity_by_weight: ixDiscriminator('add_liquidity_by_weight'),
  add_liquidity_one_side: ixDiscriminator('add_liquidity_one_side'),
  remove_liquidity_by_range: ixDiscriminator('remove_liquidity_by_range'),
  claim_fee: ixDiscriminator('claim_fee'),
  close_position: ixDiscriminator('close_position')
});

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function deterministicCurvePubkey(seedText) {
  const seed = createHash('sha256').update(seedText).digest().subarray(0, 32);
  return Keypair.fromSeed(seed).publicKey;
}

const DEFAULT_DRY_RUN_WALLET = deterministicCurvePubkey('shadow-cockpit:dry-run-trader:v1');

export function resolveTraderPubkey(walletAddress) {
  if (typeof walletAddress === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress.trim())) {
    try {
      const pk = new PublicKey(walletAddress.trim());
      if (PublicKey.isOnCurve(pk.toBytes())) return {pubkey: pk, source: 'READONLY_WALLET_PUBKEY'};
    } catch {}
  }
  return {pubkey: DEFAULT_DRY_RUN_WALLET, source: 'SHADOW_EPHEMERAL_PUBKEY'};
}

function slotBlockhash(pool, slot) {
  const digest = createHash('sha256').update(`blockhash:${pool}:${slot ?? 0}`).digest();
  return bs58.encode(digest);
}

function deriveOraclePda(poolKey) {
  return PublicKey.findProgramAddressSync([Buffer.from('oracle'), poolKey.toBuffer()], PROGRAM)[0];
}

function u64Buf(val) {
  const b = Buffer.alloc(8);
  const n = BigInt(val);
  b.writeBigUInt64LE(n < 0n ? 0n : n > 18446744073709551615n ? 18446744073709551615n : n, 0);
  return b;
}

function i32Buf(val) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(Math.trunc(Number(val) || 0), 0);
  return b;
}

function u16Buf(val) {
  const b = Buffer.alloc(2);
  const v = Math.max(0, Math.min(65535, Math.round(Number(val) || 0)));
  b.writeUInt16LE(v, 0);
  return b;
}

function u32Buf(val) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(Math.max(0, Math.trunc(Number(val) || 0)), 0);
  return b;
}

function compileUnsignedEnvelope({payer, blockhash, instructions, slot, extraSigners = 0, positionRentSol = 0, computeUnits = 220000, microLamports = 25000}) {
  const msgV0 = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: instructions.map(x => x.ix)
  }).compileToV0Message();

  const unsignedTx = new VersionedTransaction(msgV0);
  const msgBytes = Buffer.from(msgV0.serialize());
  const txBytes = Buffer.from(unsignedTx.serialize());
  const allZeroSigs = unsignedTx.signatures.every(sig => sig.every(byte => byte === 0));
  const priorityLamports = Math.ceil((computeUnits * microLamports) / 1e6);
  const baseSigLamports = (1 + extraSigners) * 5000;
  const totalFeeLamports = baseSigLamports + priorityLamports;

  const staticKeys = msgV0.staticAccountKeys.map((k, idx) => ({
    index: idx,
    pubkey: k.toBase58(),
    signer: msgV0.isAccountSigner(idx),
    writable: msgV0.isAccountWritable(idx)
  }));

  return {
    status: 'INTERCEPTED_AT_SIGN_GATE',
    broadcasted: false,
    signatureVerified: false,
    allSignaturesZeroed: allZeroSigs,
    slotContext: slot ?? null,
    recentBlockhash: blockhash,
    messageHash: sha256Hex(msgBytes),
    wireHash: sha256Hex(txBytes),
    packetBytes: txBytes.length,
    packetLimit: 1232,
    withinPacketLimit: txBytes.length <= 1232,
    wireBase64: txBytes.toString('base64'),
    computeUnits,
    priorityMicroLamports: microLamports,
    estimatedNetworkFeeLamports: totalFeeLamports,
    estimatedNetworkFeeSol: totalFeeLamports / 1e9,
    positionRentDepositSol: positionRentSol,
    accountTable: staticKeys,
    instructions: instructions.map((entry, idx) => ({
      index: idx + 1,
      programId: entry.ix.programId.toBase58(),
      programLabel: entry.programLabel,
      name: entry.name,
      discriminatorHex: entry.discriminatorHex,
      dataLength: entry.ix.data.length,
      dataHex: Buffer.from(entry.ix.data).toString('hex'),
      decodedArgs: entry.decodedArgs,
      accounts: entry.accountsMeta
    }))
  };
}

export function buildSpotSwapXray({market, walletAddress, side, amountInRaw, minAmountOutRaw, sweptBins = [], slippageBps = 50}) {
  const {pubkey: user, source: walletSource} = resolveTraderPubkey(walletAddress);
  const poolKey = new PublicKey(market.pool);
  const mintX = new PublicKey(market.mintX);
  const mintY = new PublicKey(market.mintY);
  const vaultX = new PublicKey(market.vaultX);
  const vaultY = new PublicKey(market.vaultY);
  const oracle = market.oracle ? new PublicKey(market.oracle) : deriveOraclePda(poolKey);
  const eventAuthority = deriveEventAuthority(PROGRAM)[0];
  const userAtaX = getAssociatedTokenAddressSync(mintX, user, false, TOKEN_PROGRAM_ID);
  const userAtaY = getAssociatedTokenAddressSync(mintY, user, false, TOKEN_PROGRAM_ID);

  const buyTokenX = side === 'BUY';
  const userTokenIn = buyTokenX ? userAtaY : userAtaX;
  const userTokenOut = buyTokenX ? userAtaX : userAtaY;

  const touchedArrayIndexes = new Set();
  const binIds = sweptBins.length ? sweptBins.map(b => b.binId) : [market.activeId];
  for (const id of binIds) {
    touchedArrayIndexes.add(binIdToBinArrayIndex(new BN(id)).toNumber());
  }
  const binArrayPubkeys = [...touchedArrayIndexes]
    .slice(0, 6)
    .map(idx => ({index: idx, pubkey: deriveBinArray(poolKey, new BN(idx), PROGRAM)[0]}));

  const computeUnits = 180000 + binArrayPubkeys.length * 25000;
  const microLamports = 25000;

  const cuLimitIx = ComputeBudgetProgram.setComputeUnitLimit({units: computeUnits});
  const cuPriceIx = ComputeBudgetProgram.setComputeUnitPrice({microLamports});

  const swapData = Buffer.concat([DISC.swap, u64Buf(amountInRaw), u64Buf(minAmountOutRaw)]);
  const swapKeys = [
    {pubkey: poolKey, isSigner: false, isWritable: true, role: 'lb_pair'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'bin_array_bitmap_extension (None)'},
    {pubkey: vaultX, isSigner: false, isWritable: true, role: 'reserve_x'},
    {pubkey: vaultY, isSigner: false, isWritable: true, role: 'reserve_y'},
    {pubkey: userTokenIn, isSigner: false, isWritable: true, role: 'user_token_in'},
    {pubkey: userTokenOut, isSigner: false, isWritable: true, role: 'user_token_out'},
    {pubkey: mintX, isSigner: false, isWritable: false, role: 'token_x_mint'},
    {pubkey: mintY, isSigner: false, isWritable: false, role: 'token_y_mint'},
    {pubkey: oracle, isSigner: false, isWritable: true, role: 'oracle'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'host_fee_in (None)'},
    {pubkey: user, isSigner: true, isWritable: true, role: 'user (signer)'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_x_program'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_y_program'},
    {pubkey: eventAuthority, isSigner: false, isWritable: false, role: 'event_authority'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'program'},
    ...binArrayPubkeys.map(a => ({pubkey: a.pubkey, isSigner: false, isWritable: true, role: `bin_array[${a.index}]`}))
  ];

  const swapIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: swapKeys.map(({pubkey, isSigner, isWritable}) => ({pubkey, isSigner, isWritable})),
    data: swapData
  });

  const envelope = compileUnsignedEnvelope({
    payer: user,
    blockhash: slotBlockhash(market.pool, market.slot),
    slot: market.slot,
    computeUnits,
    microLamports,
    instructions: [
      {
        ix: cuLimitIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_limit',
        discriminatorHex: '02',
        decodedArgs: {units: computeUnits},
        accountsMeta: []
      },
      {
        ix: cuPriceIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_price',
        discriminatorHex: '03',
        decodedArgs: {microLamports},
        accountsMeta: []
      },
      {
        ix: swapIx,
        programLabel: 'Meteora DLMM',
        name: 'swap',
        discriminatorHex: DISC.swap.toString('hex'),
        decodedArgs: {
          direction: buyTokenX ? 'Quote(Y) -> Base(X) [BUY]' : 'Base(X) -> Quote(Y) [SELL]',
          amount_in: String(amountInRaw),
          min_amount_out: String(minAmountOutRaw),
          slippage_bps: slippageBps,
          bin_arrays_traversed: binArrayPubkeys.map(a => a.index)
        },
        accountsMeta: swapKeys.map(k => ({role: k.role, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable}))
      }
    ]
  });

  return {...envelope, kind: 'SPOT_SWAP', traderPubkey: user.toBase58(), walletSource, programId: DLMM_PROGRAM_ID, computeProgramId: COMPUTE_PROGRAM_ID};
}

export function buildLpOpenXray({market, walletAddress, positionId, lowerBinId, upperBinId, amountXRaw, amountYRaw, binRows = [], slippageBps = 100}) {
  const {pubkey: user, source: walletSource} = resolveTraderPubkey(walletAddress);
  const positionKey = deterministicCurvePubkey(`shadow-cockpit:position:${positionId ?? Date.now()}`);
  const poolKey = new PublicKey(market.pool);
  const mintX = new PublicKey(market.mintX);
  const mintY = new PublicKey(market.mintY);
  const vaultX = new PublicKey(market.vaultX);
  const vaultY = new PublicKey(market.vaultY);
  const eventAuthority = deriveEventAuthority(PROGRAM)[0];
  const userAtaX = getAssociatedTokenAddressSync(mintX, user, false, TOKEN_PROGRAM_ID);
  const userAtaY = getAssociatedTokenAddressSync(mintY, user, false, TOKEN_PROGRAM_ID);

  // Cap single-packet preview to 24 bins so VersionedTransaction stays <= 1232 bytes; note chunking if wider.
  const clippedRows = binRows.slice(0, 24);
  const effLo = clippedRows.length ? clippedRows[0].binId : lowerBinId;
  const effHi = clippedRows.length ? clippedRows[clippedRows.length - 1].binId : upperBinId;
  const width = Math.max(1, effHi - effLo + 1);

  const lowIdx = binIdToBinArrayIndex(new BN(effLo));
  const highIdx = BN.max(lowIdx.add(new BN(1)), binIdToBinArrayIndex(new BN(effHi)));
  const binArrayLower = deriveBinArray(poolKey, lowIdx, PROGRAM)[0];
  const binArrayUpper = deriveBinArray(poolKey, highIdx, PROGRAM)[0];

  const initData = Buffer.concat([DISC.initialize_position, i32Buf(effLo), i32Buf(width)]);
  const initKeys = [
    {pubkey: user, isSigner: true, isWritable: true, role: 'payer'},
    {pubkey: positionKey, isSigner: true, isWritable: true, role: 'position (ephemeral keypair)'},
    {pubkey: poolKey, isSigner: false, isWritable: false, role: 'lb_pair'},
    {pubkey: user, isSigner: true, isWritable: false, role: 'owner'},
    {pubkey: SystemProgram.programId, isSigner: false, isWritable: false, role: 'system_program'},
    {pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false, role: 'rent'},
    {pubkey: eventAuthority, isSigner: false, isWritable: false, role: 'event_authority'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'program'}
  ];
  const initIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: initKeys.map(({pubkey, isSigner, isWritable}) => ({pubkey, isSigner, isWritable})),
    data: initData
  });

  const totalX = BigInt(amountXRaw || '0');
  const totalY = BigInt(amountYRaw || '0');
  const distBps = clippedRows.map(r => ({
    binId: r.binId,
    xAmountBpsOfTotal: new BN(totalX > 0n ? Math.max(0, Math.min(10000, Math.round(Number(BigInt(r.amountXRaw || '0') * 10000n / totalX)))) : 0),
    yAmountBpsOfTotal: new BN(totalY > 0n ? Math.max(0, Math.min(10000, Math.round(Number(BigInt(r.amountYRaw || '0') * 10000n / totalY)))) : 0)
  }));
  // Ensure Bps sums are non-zero if side has capital
  if (totalX > 0n && distBps.length && distBps.every(d => d.xAmountBpsOfTotal.isZero())) distBps[distBps.length - 1].xAmountBpsOfTotal = new BN(10000);
  if (totalY > 0n && distBps.length && distBps.every(d => d.yAmountBpsOfTotal.isZero())) distBps[0].yAmountBpsOfTotal = new BN(10000);

  let sdkWeights = [];
  try {
    if (distBps.length) {
      sdkWeights = toWeightDistribution(new BN(totalX.toString()), new BN(totalY.toString()), distBps, market.binStep)
        .map(w => ({binId: w.binId, weight: Math.max(1, Math.min(65535, Number(w.weight) || 1))}));
    }
  } catch {}
  if (!sdkWeights.length) {
    sdkWeights = (clippedRows.length ? clippedRows : [{binId: effLo}]).map(r => ({binId: r.binId, weight: 1000}));
  }

  const maxBinSlippage = Math.max(1, Math.ceil(slippageBps / Math.max(1, market.binStep)));
  const distVecBytes = Buffer.concat([
    u32Buf(sdkWeights.length),
    ...sdkWeights.map(w => Buffer.concat([i32Buf(w.binId), u16Buf(w.weight)]))
  ]);
  const addData = Buffer.concat([
    DISC.add_liquidity_by_weight,
    u64Buf(totalX),
    u64Buf(totalY),
    i32Buf(market.activeId),
    i32Buf(maxBinSlippage),
    distVecBytes
  ]);
  const addKeys = [
    {pubkey: positionKey, isSigner: false, isWritable: true, role: 'position'},
    {pubkey: poolKey, isSigner: false, isWritable: true, role: 'lb_pair'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'bin_array_bitmap_extension (None)'},
    {pubkey: userAtaX, isSigner: false, isWritable: true, role: 'user_token_x'},
    {pubkey: userAtaY, isSigner: false, isWritable: true, role: 'user_token_y'},
    {pubkey: vaultX, isSigner: false, isWritable: true, role: 'reserve_x'},
    {pubkey: vaultY, isSigner: false, isWritable: true, role: 'reserve_y'},
    {pubkey: mintX, isSigner: false, isWritable: false, role: 'token_x_mint'},
    {pubkey: mintY, isSigner: false, isWritable: false, role: 'token_y_mint'},
    {pubkey: binArrayLower, isSigner: false, isWritable: true, role: `bin_array_lower[${lowIdx.toString()}]`},
    {pubkey: binArrayUpper, isSigner: false, isWritable: true, role: `bin_array_upper[${highIdx.toString()}]`},
    {pubkey: user, isSigner: true, isWritable: false, role: 'sender (signer)'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_x_program'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_y_program'},
    {pubkey: eventAuthority, isSigner: false, isWritable: false, role: 'event_authority'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'program'}
  ];
  const addIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: addKeys.map(({pubkey, isSigner, isWritable}) => ({pubkey, isSigner, isWritable})),
    data: addData
  });

  const computeUnits = 380000;
  const microLamports = 25000;
  const cuLimitIx = ComputeBudgetProgram.setComputeUnitLimit({units: computeUnits});
  const cuPriceIx = ComputeBudgetProgram.setComputeUnitPrice({microLamports});

  const envelope = compileUnsignedEnvelope({
    payer: user,
    blockhash: slotBlockhash(market.pool, market.slot),
    slot: market.slot,
    extraSigners: 1,
    positionRentSol: 0.05740608, // Standard Meteora PositionV2 8120-byte rent-exempt reserve (refundable on close)
    computeUnits,
    microLamports,
    instructions: [
      {
        ix: cuLimitIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_limit',
        discriminatorHex: '02',
        decodedArgs: {units: computeUnits},
        accountsMeta: []
      },
      {
        ix: cuPriceIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_price',
        discriminatorHex: '03',
        decodedArgs: {microLamports},
        accountsMeta: []
      },
      {
        ix: initIx,
        programLabel: 'Meteora DLMM',
        name: 'initialize_position',
        discriminatorHex: DISC.initialize_position.toString('hex'),
        decodedArgs: {lower_bin_id: effLo, width, total_requested_bins: binRows.length || width},
        accountsMeta: initKeys.map(k => ({role: k.role, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable}))
      },
      {
        ix: addIx,
        programLabel: 'Meteora DLMM',
        name: 'add_liquidity_by_weight',
        discriminatorHex: DISC.add_liquidity_by_weight.toString('hex'),
        decodedArgs: {
          amount_x: totalX.toString(),
          amount_y: totalY.toString(),
          active_id: market.activeId,
          max_active_bin_slippage: maxBinSlippage,
          weights_preview: sdkWeights.slice(0, 8),
          batched_tx_count: Math.max(1, Math.ceil((binRows.length || 1) / 24))
        },
        accountsMeta: addKeys.map(k => ({role: k.role, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable}))
      }
    ]
  });

  return {
    ...envelope,
    kind: 'LP_OPEN',
    traderPubkey: user.toBase58(),
    positionPubkey: positionKey.toBase58(),
    walletSource,
    programId: DLMM_PROGRAM_ID
  };
}

export function buildLpCloseXray({market, walletAddress, positionId, lowerBinId, upperBinId, bpsToRemove = 10000}) {
  const {pubkey: user, source: walletSource} = resolveTraderPubkey(walletAddress);
  const positionKey = deterministicCurvePubkey(`shadow-cockpit:position:${positionId}`);
  const poolKey = new PublicKey(market.pool);
  const mintX = new PublicKey(market.mintX);
  const mintY = new PublicKey(market.mintY);
  const vaultX = new PublicKey(market.vaultX);
  const vaultY = new PublicKey(market.vaultY);
  const eventAuthority = deriveEventAuthority(PROGRAM)[0];
  const userAtaX = getAssociatedTokenAddressSync(mintX, user, false, TOKEN_PROGRAM_ID);
  const userAtaY = getAssociatedTokenAddressSync(mintY, user, false, TOKEN_PROGRAM_ID);

  const lowIdx = binIdToBinArrayIndex(new BN(lowerBinId));
  const highIdx = BN.max(lowIdx.add(new BN(1)), binIdToBinArrayIndex(new BN(upperBinId)));
  const binArrayLower = deriveBinArray(poolKey, lowIdx, PROGRAM)[0];
  const binArrayUpper = deriveBinArray(poolKey, highIdx, PROGRAM)[0];

  const commonKeys = [
    {pubkey: positionKey, isSigner: false, isWritable: true, role: 'position'},
    {pubkey: poolKey, isSigner: false, isWritable: true, role: 'lb_pair'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'bin_array_bitmap_extension (None)'},
    {pubkey: userAtaX, isSigner: false, isWritable: true, role: 'user_token_x'},
    {pubkey: userAtaY, isSigner: false, isWritable: true, role: 'user_token_y'},
    {pubkey: vaultX, isSigner: false, isWritable: true, role: 'reserve_x'},
    {pubkey: vaultY, isSigner: false, isWritable: true, role: 'reserve_y'},
    {pubkey: mintX, isSigner: false, isWritable: false, role: 'token_x_mint'},
    {pubkey: mintY, isSigner: false, isWritable: false, role: 'token_y_mint'},
    {pubkey: binArrayLower, isSigner: false, isWritable: true, role: `bin_array_lower[${lowIdx.toString()}]`},
    {pubkey: binArrayUpper, isSigner: false, isWritable: true, role: `bin_array_upper[${highIdx.toString()}]`},
    {pubkey: user, isSigner: true, isWritable: false, role: 'sender (signer)'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_x_program'},
    {pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false, role: 'token_y_program'},
    {pubkey: eventAuthority, isSigner: false, isWritable: false, role: 'event_authority'},
    {pubkey: PROGRAM, isSigner: false, isWritable: false, role: 'program'}
  ];

  const remData = Buffer.concat([
    DISC.remove_liquidity_by_range,
    i32Buf(lowerBinId),
    i32Buf(upperBinId),
    u16Buf(bpsToRemove)
  ]);
  const remIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: commonKeys.map(({pubkey, isSigner, isWritable}) => ({pubkey, isSigner, isWritable})),
    data: remData
  });

  const claimIx = new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      commonKeys[0],
      commonKeys[1],
      commonKeys[9],
      commonKeys[10],
      commonKeys[5],
      commonKeys[6],
      commonKeys[3],
      commonKeys[4],
      commonKeys[11],
      commonKeys[12],
      commonKeys[14],
      commonKeys[15]
    ].map(({pubkey, isSigner, isWritable}) => ({pubkey, isSigner, isWritable})),
    data: DISC.claim_fee
  });

  const computeUnits = 260000;
  const microLamports = 25000;
  const cuLimitIx = ComputeBudgetProgram.setComputeUnitLimit({units: computeUnits});
  const cuPriceIx = ComputeBudgetProgram.setComputeUnitPrice({microLamports});

  const envelope = compileUnsignedEnvelope({
    payer: user,
    blockhash: slotBlockhash(market.pool, market.slot),
    slot: market.slot,
    positionRentSol: bpsToRemove >= 10000 ? -0.05740608 : 0,
    computeUnits,
    microLamports,
    instructions: [
      {
        ix: cuLimitIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_limit',
        discriminatorHex: '02',
        decodedArgs: {units: computeUnits},
        accountsMeta: []
      },
      {
        ix: cuPriceIx,
        programLabel: 'ComputeBudget',
        name: 'set_compute_unit_price',
        discriminatorHex: '03',
        decodedArgs: {microLamports},
        accountsMeta: []
      },
      {
        ix: remIx,
        programLabel: 'Meteora DLMM',
        name: 'remove_liquidity_by_range',
        discriminatorHex: DISC.remove_liquidity_by_range.toString('hex'),
        decodedArgs: {from_bin_id: lowerBinId, to_bin_id: upperBinId, bps_to_remove: bpsToRemove},
        accountsMeta: commonKeys.map(k => ({role: k.role, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable}))
      },
      {
        ix: claimIx,
        programLabel: 'Meteora DLMM',
        name: 'claim_fee',
        discriminatorHex: DISC.claim_fee.toString('hex'),
        decodedArgs: {position: positionKey.toBase58()},
        accountsMeta: []
      }
    ]
  });

  return {
    ...envelope,
    kind: bpsToRemove === 0 ? 'LP_CLAIM' : 'LP_CLOSE',
    traderPubkey: user.toBase58(),
    positionPubkey: positionKey.toBase58(),
    walletSource,
    programId: DLMM_PROGRAM_ID
  };
}
