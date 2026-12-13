import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import anchor from '@coral-xyz/anchor';
import {Keypair, PublicKey, SystemProgram} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ACCOUNT_SIZE,
  MINT_SIZE,
  AccountLayout,
  MintLayout,
  getAssociatedTokenAddressSync
} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import {deriveBinArray, getBinArrayLowerUpperBinId} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {WSOL_MINT} from './positive-ev-policy.mjs';
import {
  POSITION_V1_DISCRIMINATOR,
  POSITION_V2_DISCRIMINATOR,
  decodePositionAccountData,
  createChainReconciler,
  restoreExecutorStateFromSnapshot
} from './chain-reconciler.mjs';

const BN = anchor.BN;
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');

function encodeMintBuffer({decimals = 6, supply = 1000000000000n} = {}) {
  const buf = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({
    mintAuthorityOption: 0,
    mintAuthority: PublicKey.default,
    supply,
    decimals,
    isInitialized: true,
    freezeAuthorityOption: 0,
    freezeAuthority: PublicKey.default
  }, buf);
  return buf;
}

function encodeTokenAccountBuffer({mint, owner, amount = 0n, isNative = false, rentExempt = 2039280n, state = 1} = {}) {
  const buf = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({
    mint: new PublicKey(mint),
    owner: new PublicKey(owner),
    amount,
    delegateOption: 0,
    delegate: PublicKey.default,
    state,
    isNativeOption: isNative ? 1 : 0,
    isNative: isNative ? rentExempt : 0n,
    delegatedAmount: 0n,
    closeAuthorityOption: 0,
    closeAuthority: PublicKey.default
  }, buf);
  return buf;
}

function encodeAccount(coder, accountName, obj) {
  const entry = coder.accountLayouts.get(accountName);
  const buf = Buffer.alloc(32768);
  const len = entry.layout.encode(obj, buf);
  return Buffer.concat([coder.accountDiscriminator(accountName), buf.subarray(0, len)]);
}

async function encodeLbPairBuffer(coder, {mintX, mintY = WSOL_MINT, reserveX, reserveY, activeId, binStep}) {
  const obj = {
    parameters: {
      base_factor: 10000,
      filter_period: 30,
      decay_period: 600,
      reduction_factor: 5000,
      variable_fee_control: 0,
      max_volatility_accumulator: 350000,
      min_bin_id: -443636,
      max_bin_id: 443636,
      protocol_share: 500,
      base_fee_power_factor: 0,
      function_type: 0,
      _padding: new Array(5).fill(0)
    },
    v_parameters: {
      volatility_accumulator: 0,
      volatility_reference: 0,
      index_reference: activeId,
      _padding: new Array(4).fill(0),
      last_update_timestamp: new BN(1700000000),
      _padding_1: new Array(8).fill(0)
    },
    bump_seed: [255],
    bin_step_seed: [binStep & 0xff, (binStep >> 8) & 0xff],
    pair_type: 0,
    active_id: activeId,
    bin_step: binStep,
    status: 0,
    require_base_factor_seed: 0,
    base_factor_seed: [0, 0],
    activation_type: 0,
    creator_pool_on_off_control: 0,
    token_x_mint: new PublicKey(mintX),
    token_y_mint: new PublicKey(mintY),
    reserve_x: new PublicKey(reserveX),
    reserve_y: new PublicKey(reserveY),
    protocol_fee: {amount_x: new BN(0), amount_y: new BN(0)},
    _padding_1: new Array(32).fill(0),
    reward_infos: Array.from({length: 2}, () => ({
      mint: PublicKey.default,
      vault: PublicKey.default,
      funder: PublicKey.default,
      reward_duration: new BN(0),
      reward_duration_end: new BN(0),
      reward_rate: new BN(0),
      last_update_time: new BN(0),
      cumulative_seconds_with_empty_liquidity_reward: new BN(0)
    })),
    oracle: PublicKey.default,
    bin_array_bitmap: Array.from({length: 16}, () => new BN(0)),
    last_updated_at: new BN(1700000000),
    _padding_2: new Array(32).fill(0),
    pre_activation_swap_address: PublicKey.default,
    base_key: PublicKey.default,
    activation_point: new BN(0),
    pre_activation_duration: new BN(0),
    _padding_3: new Array(8).fill(0),
    _padding_4: new BN(0),
    creator: PublicKey.default,
    token_mint_x_program_flag: 0,
    token_mint_y_program_flag: 0,
    version: 2,
    _reserved: new Array(21).fill(0)
  };
  return encodeAccount(coder, 'LbPair', obj);
}

async function encodeBinArrayBuffer(coder, {lbPair, index, binStep, overrides = new Map()}) {
  const [start] = getBinArrayLowerUpperBinId(new BN(index)).map(n => n.toNumber());
  const bins = Array.from({length: 70}, (_, j) => {
    const binId = start + j;
    const ov = overrides.get(binId) ?? {};
    const priceQ64 = ov.priceQ64 ?? K.qPrice(binId, BigInt(binStep));
    return {
      amount_x: new BN((ov.amountX ?? 0n).toString()),
      amount_y: new BN((ov.amountY ?? 0n).toString()),
      price: new BN(priceQ64.toString()),
      liquidity_supply: new BN((ov.supply ?? 0n).toString()),
      fulfilled_order_amount_x: new BN(0),
      fulfilled_order_amount_y: new BN(0),
      limit_order_fee_ask_side: new BN(0),
      limit_order_fee_bid_side: new BN(0),
      fee_amount_x_per_token_stored: new BN((ov.feeGrowthX ?? 0n).toString()),
      fee_amount_y_per_token_stored: new BN((ov.feeGrowthY ?? 0n).toString()),
      open_order_amount: new BN(0),
      total_processing_order_amount: new BN(0),
      processed_order_remaining_amount: new BN(0),
      order_age: 0,
      limit_order_ask_side: 0,
      _padding_1: [0, 0, 0]
    };
  });
  return encodeAccount(coder, 'BinArray', {
    index: new BN(index),
    version: 3,
    _padding_1: new Array(7).fill(0),
    lb_pair: new PublicKey(lbPair),
    bins
  });
}

async function encodePositionV2Buffer(coder, {lbPair, owner, lowerBinId, upperBinId, binEntries = new Map()}) {
  const shares = Array.from({length: 70}, (_, i) => {
    const e = binEntries.get(lowerBinId + i);
    return new BN((e?.share ?? 0n).toString());
  });
  const rewardInfos = Array.from({length: 70}, () => ({
    reward_per_token_completes: [new BN(0), new BN(0)],
    reward_pendings: [new BN(0), new BN(0)]
  }));
  const feeInfos = Array.from({length: 70}, (_, i) => {
    const e = binEntries.get(lowerBinId + i);
    return {
      fee_x_per_token_complete: new BN((e?.checkpointX ?? 0n).toString()),
      fee_y_per_token_complete: new BN((e?.checkpointY ?? 0n).toString()),
      fee_x_pending: new BN((e?.pendingX ?? 0n).toString()),
      fee_y_pending: new BN((e?.pendingY ?? 0n).toString())
    };
  });
  return encodeAccount(coder, 'PositionV2', {
    lb_pair: new PublicKey(lbPair),
    owner: new PublicKey(owner),
    liquidity_shares: shares,
    reward_infos: rewardInfos,
    fee_infos: feeInfos,
    lower_bin_id: lowerBinId,
    upper_bin_id: upperBinId,
    last_updated_at: new BN(1700000100),
    total_claimed_fee_x_amount: new BN(0),
    total_claimed_fee_y_amount: new BN(0),
    total_claimed_rewards: [new BN(0), new BN(0)],
    operator: PublicKey.default,
    lock_release_point: new BN(0),
    _padding_0: 0,
    fee_owner: PublicKey.default,
    version: 1,
    permissionless_operation_bits: 0,
    _reserved: new Array(85).fill(0)
  });
}

function encodePositionV1Buffer({lbPair, owner, lowerBinId, upperBinId, binEntries = new Map()}) {
  const buf = Buffer.alloc(7560);
  POSITION_V1_DISCRIMINATOR.copy(buf, 0);
  new PublicKey(lbPair).toBuffer().copy(buf, 8);
  new PublicKey(owner).toBuffer().copy(buf, 40);
  const width = upperBinId - lowerBinId + 1;
  for (let i = 0; i < width; i++) {
    const e = binEntries.get(lowerBinId + i);
    const shareU64 = e?.shareU64 ?? 0n;
    buf.writeBigUInt64LE(shareU64, 72 + i * 8);
    const fOff = 3992 + i * 48;
    const writeU128 = (v, off) => {
      buf.writeBigUInt64LE(v & ((1n << 64n) - 1n), off);
      buf.writeBigUInt64LE(v >> 64n, off + 8);
    };
    writeU128(e?.checkpointX ?? 0n, fOff);
    writeU128(e?.checkpointY ?? 0n, fOff + 16);
    buf.writeBigUInt64LE(e?.pendingX ?? 0n, fOff + 32);
    buf.writeBigUInt64LE(e?.pendingY ?? 0n, fOff + 40);
  }
  buf.writeInt32LE(lowerBinId, 7352);
  buf.writeInt32LE(upperBinId, 7356);
  buf.writeBigInt64LE(1700000200n, 7360);
  return buf;
}

function toRpcAccount(owner, lamports, dataBuf) {
  return {
    owner: new PublicKey(owner).toBase58(),
    lamports: Number(lamports),
    executable: false,
    rentEpoch: 0,
    data: [dataBuf.toString('base64'), 'base64']
  };
}

test('reconciles full wallet SOL, WSOL, PositionV2 + Position V1 principal/fees/rent, and residual Token X ATAs from raw bytes with kill -9 recovery', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);

  const wallet = new PublicKey(Buffer.alloc(32, 0x51));
  const poolA = new PublicKey(Buffer.alloc(32, 0x61)); // STONK/SOL
  const poolB = new PublicKey(Buffer.alloc(32, 0x62)); // WBTC/SOL
  const poolC = new PublicKey(Buffer.alloc(32, 0x63)); // Residual Token X pool (no LP open, only leftover ATA!)
  const mintA = new PublicKey(Buffer.alloc(32, 0x71)); // 6 dec
  const mintB = new PublicKey(Buffer.alloc(32, 0x72)); // 8 dec
  const mintC = new PublicKey(Buffer.alloc(32, 0x73)); // 6 dec Token-2022 residual
  const mintEmpty = new PublicKey(Buffer.alloc(32, 0x74)); // 6 dec empty ATA to reclaim rent

  const posV2Key = new PublicKey(Buffer.alloc(32, 0x81));
  const posV1Key = new PublicKey(Buffer.alloc(32, 0x82));
  const posEmptyKey = new PublicKey(Buffer.alloc(32, 0x83));

  const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), wallet, false, TOKEN_PROGRAM_ID);
  const residualAtaC = getAssociatedTokenAddressSync(mintC, wallet, false, TOKEN_2022_PROGRAM_ID);
  const emptyAta = getAssociatedTokenAddressSync(mintEmpty, wallet, false, TOKEN_PROGRAM_ID);

  // Pool A: activeId = 100, binStep = 20 -> PositionV2 pure-SOL bid wall [96..99] (4 bins)
  // Plus bin 99 had accrued feeY and bin 98 is still pure SOL.
  const lbPairABuf = await encodeLbPairBuffer(coder, {
    mintX: mintA,
    reserveX: new PublicKey(Buffer.alloc(32, 0x91)),
    reserveY: new PublicKey(Buffer.alloc(32, 0x92)),
    activeId: 100,
    binStep: 20
  });
  // Pool A BinArray index 1 covers bins [70..139]
  const sharePosA = 250000n << 64n; // 25% of 1_000_000 << 64 supply
  const supplyA = 1000000n << 64n;
  const binOverridesA = new Map();
  const posAEntries = new Map();
  for (let bid = 96; bid <= 99; bid++) {
    const feeGrowthY = bid === 99 ? (40000000n << 64n) / 250000n : 0n; // yields exactly ~0.04 SOL fee? Let's compute exact IntegerKernel!
    // In IntegerKernel: feeY = pendingY + ((share >> 64n) * (feeGrowthY - checkpointY)) >> 64n
    // With share >> 64n = 250_000n, if (feeGrowthY - checkpointY) = 10_000n << 64n -> feeY = (250_000 * 10_000 << 64) >> 64 = 2_500_000_000? Too big!
    // Set dGy = 40n << 64n -> (250_000n * (40n << 64n)) >> 64n = 10_000_000n lamports = 0.01 SOL!
    const dGy = bid === 99 ? (40n << 64n) : 0n;
    binOverridesA.set(bid, {
      amountX: 0n,
      amountY: 1_000_000_000n, // 1.0 SOL per bin total -> our 25% share = 0.25 SOL/bin = 1.00 SOL across 4 bins
      supply: supplyA,
      feeGrowthX: 0n,
      feeGrowthY: 100n + dGy
    });
    posAEntries.set(bid, {
      share: sharePosA,
      checkpointX: 0n,
      checkpointY: 100n,
      pendingX: 0n,
      pendingY: bid === 98 ? 5_000_000n : 0n // 0.005 SOL pending fee on bin 98
    });
  }
  const baAKey = deriveBinArray(poolA, new BN(1), PROGRAM)[0];
  const baABuf = await encodeBinArrayBuffer(coder, {lbPair: poolA, index: 1, binStep: 20, overrides: binOverridesA});
  const posV2Buf = await encodePositionV2Buffer(coder, {
    lbPair: poolA,
    owner: wallet,
    lowerBinId: 96,
    upperBinId: 99,
    binEntries: posAEntries
  });

  // Pool B: activeId = 10 (price breaks below Position V1 [12..13], so Position V1 holds 100% Token X!)
  const lbPairBBuf = await encodeLbPairBuffer(coder, {
    mintX: mintB,
    reserveX: new PublicKey(Buffer.alloc(32, 0x93)),
    reserveY: new PublicKey(Buffer.alloc(32, 0x94)),
    activeId: 10,
    binStep: 5
  });
  const baBKey = deriveBinArray(poolB, new BN(0), PROGRAM)[0];
  const binOverridesB = new Map([
    [12, {amountX: 200_000_000n, amountY: 0n, supply: 2000n << 64n, feeGrowthX: 1000n << 64n, feeGrowthY: 0n}],
    [13, {amountX: 200_000_000n, amountY: 0n, supply: 2000n << 64n, feeGrowthX: 0n, feeGrowthY: 0n}]
  ]);
  const baBBuf = await encodeBinArrayBuffer(coder, {lbPair: poolB, index: 0, binStep: 5, overrides: binOverridesB});
  const posV1Buf = encodePositionV1Buffer({
    lbPair: poolB,
    owner: wallet,
    lowerBinId: 12,
    upperBinId: 13,
    binEntries: new Map([
      // 50% share (1000n out of 2000n) -> 1.0 Token X per bin (8 decimals) + feeX = (1000 * 1000) = 1_000_000 raw (0.01 Token X)
      [12, {shareU64: 1000n, checkpointX: 0n, checkpointY: 0n, pendingX: 0n, pendingY: 2_000_000n}],
      [13, {shareU64: 1000n, checkpointX: 0n, checkpointY: 0n, pendingX: 0n, pendingY: 0n}]
    ])
  });

  // Empty PositionV2 shell on Pool A awaiting close_position to reclaim 0.05740608 SOL rent
  const posEmptyBuf = await encodePositionV2Buffer(coder, {
    lbPair: poolA,
    owner: wallet,
    lowerBinId: 90,
    upperBinId: 93,
    binEntries: new Map()
  });

  // Pool C: activeId = 0, binStep = 20 -> activePrice = (1.0) * 10^(6-9) = 0.001 SOL per Token C
  const lbPairCBuf = await encodeLbPairBuffer(coder, {
    mintX: mintC,
    reserveX: new PublicKey(Buffer.alloc(32, 0x95)),
    reserveY: new PublicKey(Buffer.alloc(32, 0x96)),
    activeId: 0,
    binStep: 20
  });

  // Wallet balances:
  // Native SOL: 3.500000000 SOL
  // WSOL ATA: 0.750000000 SOL wrapped + 0.002039280 SOL rent => account lamports = 752_039_280
  // Residual Token C ATA (Token-2022): 500.0 Token C @ 0.001 SOL = 0.500 SOL + 0.002039280 SOL rent
  // Empty ATA (mintEmpty): 0 tokens + 0.002039280 SOL rent
  const RENT_POS = 57_406_080n;
  const RENT_ATA = 2_039_280n;
  const NATIVE_SOL = 3_500_000_000n;
  const WSOL_AMT = 750_000_000n;
  const RESIDUAL_C_RAW = 500_000_000n; // 500.0 (6 decimals)

  const chainAccounts = new Map([
    [wallet.toBase58(), toRpcAccount(SystemProgram.programId, NATIVE_SOL, Buffer.alloc(0))],
    [wsolAta.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, WSOL_AMT + RENT_ATA, encodeTokenAccountBuffer({mint: WSOL_MINT, owner: wallet, amount: WSOL_AMT, isNative: true, rentExempt: RENT_ATA}))],
    [residualAtaC.toBase58(), toRpcAccount(TOKEN_2022_PROGRAM_ID, RENT_ATA, encodeTokenAccountBuffer({mint: mintC, owner: wallet, amount: RESIDUAL_C_RAW}))],
    [emptyAta.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, RENT_ATA, encodeTokenAccountBuffer({mint: mintEmpty, owner: wallet, amount: 0n}))],
    [mintA.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))],
    [mintB.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 8}))],
    [mintC.toBase58(), toRpcAccount(TOKEN_2022_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))],
    [mintEmpty.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))],
    [poolA.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairABuf)],
    [poolB.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBBuf)],
    [poolC.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairCBuf)],
    [baAKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baABuf)],
    [baBKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baBBuf)]
  ]);

  const MOCK_SLOT = 345678901;
  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const addrs = params[0];
      return {
        context: {slot: MOCK_SLOT},
        value: addrs.map(a => chainAccounts.get(a) ?? null)
      };
    }
    if (method === 'getTokenAccountsByOwner') {
      const programId = params[1]?.programId;
      const list = [];
      if (programId === TOKEN_PROGRAM_ID.toBase58()) {
        list.push({pubkey: wsolAta.toBase58(), account: chainAccounts.get(wsolAta.toBase58())});
        list.push({pubkey: emptyAta.toBase58(), account: chainAccounts.get(emptyAta.toBase58())});
      } else if (programId === TOKEN_2022_PROGRAM_ID.toBase58()) {
        list.push({pubkey: residualAtaC.toBase58(), account: chainAccounts.get(residualAtaC.toBase58())});
      }
      return {context: {slot: MOCK_SLOT}, value: list};
    }
    if (method === 'getProgramAccounts') {
      const filters = params[1]?.filters ?? [];
      const discBytes = filters[0]?.memcmp?.bytes;
      const list = [];
      if (discBytes === anchor.utils.bytes.bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        list.push({pubkey: posV2Key.toBase58(), account: toRpcAccount(PROGRAM, RENT_POS, posV2Buf)});
        list.push({pubkey: posEmptyKey.toBase58(), account: toRpcAccount(PROGRAM, RENT_POS, posEmptyBuf)});
      } else if (discBytes === anchor.utils.bytes.bs58.encode(POSITION_V1_DISCRIMINATOR)) {
        list.push({pubkey: posV1Key.toBase58(), account: toRpcAccount(PROGRAM, RENT_POS, posV1Buf)});
      }
      return {context: {slot: MOCK_SLOT}, value: list};
    }
    throw new Error(`Unexpected RPC method: ${method}`);
  };

  const reconciler = createChainReconciler({idlPath: IDL_PATH, rpcCall});
  const snap = await reconciler.reconcileWallet(wallet, {
    knownPoolByMint: {[mintC.toBase58()]: poolC.toBase58()}
  });

  // Verify basic wallet & WSOL accounting (no double-counting of WSOL rent vs amount!)
  assert.equal(snap.truthSource, 'ONCHAIN_RPC');
  assert.equal(snap.slot, MOCK_SLOT);
  assert.equal(snap.nativeSolLamports, NATIVE_SOL.toString());
  assert.equal(snap.nativeSol, 3.5);
  assert.equal(snap.wsolLamports, WSOL_AMT.toString());
  assert.equal(snap.wsolSol, 0.75);
  assert.equal(snap.spendableLiquidSol, 4.25);
  assert.ok(Math.abs(snap.navBreakdown.wsolRentSol - 0.00203928) < 1e-12);

  // Verify 3 positions decoded (PositionV2 active, Position V1 active, PositionV2 empty shell)
  assert.equal(snap.positions.length, 3);

  const recV2 = snap.positions.find(p => p.address === posV2Key.toBase58());
  assert.ok(recV2);
  assert.equal(recV2.version, 'V2');
  assert.equal(recV2.lowerBinId, 96);
  assert.equal(recV2.upperBinId, 99);
  assert.equal(recV2.amountXRaw, '0');
  assert.equal(recV2.amountYRaw, '1000000000'); // 4 * 0.25 SOL
  assert.equal(recV2.feeXRaw, '0');
  assert.equal(recV2.feeYRaw, '15000000'); // 0.01 SOL accrued (bin 99) + 0.005 SOL pending (bin 98)
  assert.equal(recV2.rentLamports, RENT_POS.toString());
  assert.equal(recV2.isPureSol, true);
  assert.equal(recV2.isEmpty, false);
  assert.equal(recV2.aboveRange, true); // activeId=100 > upperBinId=99

  const recV1 = snap.positions.find(p => p.address === posV1Key.toBase58());
  assert.ok(recV1);
  assert.equal(recV1.version, 'V1');
  assert.equal(recV1.lowerBinId, 12);
  assert.equal(recV1.upperBinId, 13);
  assert.equal(recV1.amountXRaw, '200000000'); // 2.00000000 Token B (8 dec)
  assert.equal(recV1.amountYRaw, '0');
  assert.equal(recV1.feeXRaw, '1000000'); // 0.01000000 Token B accrued fee
  assert.equal(recV1.feeYRaw, '2000000'); // 0.002 SOL pending fee
  assert.equal(recV1.belowRange, true); // activeId=10 < lowerBinId=12
  assert.equal(recV1.isPureSol, false);

  const recEmpty = snap.positions.find(p => p.address === posEmptyKey.toBase58());
  assert.ok(recEmpty);
  assert.equal(recEmpty.isEmpty, true);
  assert.equal(recEmpty.rentLamports, RENT_POS.toString());

  // Verify Token-2022 residual Token C ATA discovered & priced from on-chain LbPair C (activeId=0 -> 0.001 SOL)
  assert.equal(snap.residualTokens.length, 1);
  assert.equal(snap.residualTokens[0].mint, mintC.toBase58());
  assert.equal(snap.residualTokens[0].tokenProgramId, TOKEN_2022_PROGRAM_ID.toBase58());
  assert.equal(snap.residualTokens[0].amount, 500);
  assert.equal(snap.residualTokens[0].valuationSource, 'ONCHAIN_LBPAIR');
  assert.ok(Math.abs(snap.residualTokens[0].priceSol - 0.001) < 1e-12);
  assert.ok(Math.abs(snap.residualTokens[0].valueSol - 0.5) < 1e-9);

  // Verify empty ATA detected for rent reclamation
  assert.equal(snap.closableEmptyAtas.length, 1);
  assert.equal(snap.closableEmptyAtas[0].mint, mintEmpty.toBase58());

  // Verify exact conservation of totalNavSol
  const expectedPosBPrice = recV1.activePrice;
  const expectedTotalNav =
    3.5 + // native SOL
    0.75 + // WSOL
    1.0 + // posV2 principal Y
    0.015 + // posV2 fee Y
    2.0 * expectedPosBPrice + // posV1 principal X
    0.01 * expectedPosBPrice + 0.002 + // posV1 fees X + Y
    3 * 0.05740608 + // 3 position rents
    0.5 + // residual Token C value
    3 * 0.00203928; // WSOL + Token C + Empty ATA rents
  assert.ok(Math.abs(snap.totalNavSol - expectedTotalNav) < 1e-9, `expected totalNavSol=${expectedTotalNav}, got ${snap.totalNavSol}`);

  // Simulate `kill -9` restart: fresh reconciler instance with zero in-memory state restores identical state
  const freshReconciler = createChainReconciler({idlPath: IDL_PATH, rpcCall});
  const snapAfterRestart = await freshReconciler.reconcileWallet(wallet, {
    knownPoolByMint: {[mintC.toBase58()]: poolC.toBase58()}
  });
  assert.equal(snapAfterRestart.totalNavSol, snap.totalNavSol);

  const restored = restoreExecutorStateFromSnapshot(snapAfterRestart);
  assert.equal(restored.activePositionsByAddress.size, 2);
  assert.equal(restored.emptyPositionsToClose.length, 1);
  assert.equal(restored.emptyPositionsToClose[0].address, posEmptyKey.toBase58());
  assert.equal(restored.residualTokensToLiquidate.length, 1);
  assert.equal(restored.residualTokensToLiquidate[0].mint, mintC.toBase58());
  assert.equal(restored.closableEmptyAtas.length, 1);
});

test('decodes extended (>70-bin) PositionV2 accounts directly from raw trailing PositionBinData bytes', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const lbPair = new PublicKey(Buffer.alloc(32, 0xaa));
  const owner = new PublicKey(Buffer.alloc(32, 0xbb));

  // 72-bin extended PositionV2 (2 extended PositionBinData records appended after 8 + 8112 bytes)
  const baseBuf = await encodePositionV2Buffer(coder, {
    lbPair,
    owner,
    lowerBinId: 100,
    upperBinId: 171,
    binEntries: new Map([[100, {share: 500n << 64n, pendingY: 1234n}]])
  });
  const extBuf = Buffer.alloc(2 * 112);
  // Write 2nd extended bin (binId = 171, index = 1 in extBuf)
  const off = 112;
  const writeU128 = (v, o) => {
    extBuf.writeBigUInt64LE(v & ((1n << 64n) - 1n), o);
    extBuf.writeBigUInt64LE(v >> 64n, o + 8);
  };
  writeU128(999n << 64n, off); // liquidity_share
  writeU128(77n, off + 16 + 48); // fee_x_per_token_complete
  writeU128(88n, off + 16 + 48 + 16); // fee_y_per_token_complete
  extBuf.writeBigUInt64LE(555n, off + 16 + 48 + 32); // fee_x_pending
  extBuf.writeBigUInt64LE(666n, off + 16 + 48 + 40); // fee_y_pending

  const fullBuf = Buffer.concat([baseBuf, extBuf]);
  const decoded = decodePositionAccountData(fullBuf, coder);
  assert.equal(decoded.version, 'V2');
  assert.equal(decoded.width, 72);
  assert.equal(decoded.liquidityShares.length, 72);
  assert.equal(decoded.liquidityShares[0], 500n << 64n);
  assert.equal(decoded.liquidityShares[71], 999n << 64n);
  assert.equal(decoded.feeInfos[71].feeXPerTokenComplete, 77n);
  assert.equal(decoded.feeInfos[71].feeYPerTokenComplete, 88n);
  assert.equal(decoded.feeInfos[71].feeXPending, 555n);
  assert.equal(decoded.feeInfos[71].feeYPending, 666n);
});

test('handles unpriced airdrop dust token gracefully without crashing or fabricating prices', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const wallet = new PublicKey(Buffer.alloc(32, 0xc1));
  const spamMint = new PublicKey(Buffer.alloc(32, 0xc2));
  const spamAta = getAssociatedTokenAddressSync(spamMint, wallet, false, TOKEN_PROGRAM_ID);
  const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), wallet, false, TOKEN_PROGRAM_ID);

  const chainAccounts = new Map([
    [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 2_000_000_000n, Buffer.alloc(0))],
    [spamAta.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: spamMint, owner: wallet, amount: 42_000_000n}))],
    [spamMint.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))]
  ]);

  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      return {context: {slot: 100}, value: params[0].map(a => chainAccounts.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
        return {context: {slot: 100}, value: [{pubkey: spamAta.toBase58(), account: chainAccounts.get(spamAta.toBase58())}]};
      }
      return {context: {slot: 100}, value: []};
    }
    if (method === 'getProgramAccounts') {
      return {context: {slot: 100}, value: []};
    }
    throw new Error(`Unexpected RPC method: ${method}`);
  };

  assert.ok(idl.accounts.length > 0);
  const reconciler = createChainReconciler({idlPath: IDL_PATH, rpcCall});
  const snap = await reconciler.reconcileWallet(wallet);

  assert.equal(snap.nativeSol, 2.0);
  assert.equal(snap.wsolSol, 0);
  assert.equal(snap.wsolAta, wsolAta.toBase58());
  assert.equal(snap.positions.length, 0);
  assert.equal(snap.residualTokens.length, 1);
  assert.equal(snap.residualTokens[0].valuationSource, 'UNPRICED');
  assert.equal(snap.residualTokens[0].priceSol, null);
  assert.equal(snap.residualTokens[0].valueSol, 0);
  assert.deepEqual(snap.unpricedResidualMints, [spamMint.toBase58()]);
  assert.ok(Math.abs(snap.totalNavSol - (2.0 + 0.00203928)) < 1e-9);
});

test('P0-2: reconcileWallet passes minContextSlot and retries with backoff on RPC -32016 / slot lag / expectedAbsentPositions', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const wallet = Keypair.generate().publicKey;
  const pool = new PublicKey(Buffer.alloc(32, 0xd2));
  const mintX = new PublicKey(Buffer.alloc(32, 0xd3));
  const posKey = new PublicKey(Buffer.alloc(32, 0xd4));
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);

  const lbPairBuf = await encodeLbPairBuffer(coder, {
    mintX,
    reserveX: new PublicKey(Buffer.alloc(32, 0xd5)),
    reserveY: new PublicKey(Buffer.alloc(32, 0xd6)),
    activeId: 100,
    binStep: 20
  });
  const baKey = deriveBinArray(pool, new BN(1), PROGRAM)[0];
  const baBuf = await encodeBinArrayBuffer(coder, {lbPair: pool, index: 1, binStep: 20});
  const posBuf = await encodePositionV2Buffer(coder, {lbPair: pool, owner: wallet, lowerBinId: 96, upperBinId: 99});

  let callWave = 0;
  const seenMinContextSlots = [];
  const sleepDelays = [];

  const rpcCall = async (method, params) => {
    const cfgObj = params[params.length - 1];
    if (cfgObj?.minContextSlot) seenMinContextSlots.push(cfgObj.minContextSlot);

    if (method === 'getMultipleAccounts' && params[0][0] === wallet.toBase58()) {
      callWave++;
    }

    // Wave 1: backend node behind minContextSlot -> throws JSON-RPC -32016
    if (callWave === 1) {
      const err = new Error('RPC_ERROR_-32016: Minimum context slot has not been reached');
      err.rpcCode = -32016;
      throw err;
    }

    // Wave 2: returns stale slot 499 (< 500) where closed position still exists & Token X ATA is still 0
    const isStale = callWave === 2;
    const slot = isStale ? 499 : 501;

    if (method === 'getMultipleAccounts') {
      const map = new Map([
        [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 2_000_000_000n, Buffer.alloc(0))],
        [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))],
        [pool.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBuf)],
        [baKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baBuf)]
      ]);
      return {context: {slot}, value: params[0].map(a => map.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (!isStale && params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
        return {
          context: {slot},
          value: [{
            pubkey: ataX.toBase58(),
            account: toRpcAccount(TOKEN_PROGRAM_ID, 2_039_280n, encodeTokenAccountBuffer({mint: mintX, owner: wallet, amount: 750_000_000n}))
          }]
        };
      }
      return {context: {slot}, value: []};
    }
    if (method === 'getProgramAccounts') {
      const disc = params[1]?.filters?.[0]?.memcmp?.bytes;
      if (isStale && disc === anchor.utils.bytes.bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        return {context: {slot}, value: [{pubkey: posKey.toBase58(), account: toRpcAccount(PROGRAM, 57_406_080n, posBuf)}]};
      }
      return {context: {slot}, value: []};
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const reconciler = createChainReconciler({
    idlPath: IDL_PATH,
    rpcCall,
    sleep: async ms => { sleepDelays.push(ms); }
  });
  const snap = await reconciler.reconcileWallet(wallet, {
    minContextSlot: 500,
    expectedAbsentPositions: [posKey.toBase58()],
    maxLagRetries: 4,
    lagRetryMs: 50
  });

  assert.ok(seenMinContextSlots.length > 0 && seenMinContextSlots.every(s => s >= 500));
  assert.equal(callWave, 3, 'should retry through -32016 and stale slot 499 until slot 501');
  assert.equal(sleepDelays.length, 2);
  assert.equal(snap.slot, 501);
  assert.equal(snap.positions.length, 0);
  assert.equal(snap.residualTokens.length, 1);
  assert.equal(snap.residualTokens[0].amountRaw, '750000000');
});

test('P0-1 & P1-4: chain-reconciler marks isPureSol on principal only (ignoring feeX), enforces Pass 2/3 minContextSlot=maxSlot, and retries cross-slot K.positionBin lag when minContextSlot===0', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const wallet = Keypair.generate().publicKey;
  const pool = new PublicKey(Buffer.alloc(32, 0xe1));
  const mintX = new PublicKey(Buffer.alloc(32, 0xe2));
  const posKey = new PublicKey(Buffer.alloc(32, 0xe3));
  const baKey = deriveBinArray(pool, new BN(1), PROGRAM)[0];

  const lbPairBuf = await encodeLbPairBuffer(coder, {
    mintX,
    reserveX: new PublicKey(Buffer.alloc(32, 0xe4)),
    reserveY: new PublicKey(Buffer.alloc(32, 0xe5)),
    activeId: 100,
    binStep: 20
  });

  // Bin 99 has 0 amountX principal, 1.0 SOL amountY, AND large unclaimed feeX (worth ~0.005 SOL)!
  const share = 500n << 64n;
  const baFreshBuf = await encodeBinArrayBuffer(coder, {
    lbPair: pool,
    index: 1,
    binStep: 20,
    overrides: new Map([
      [99, {amountX: 0n, amountY: 1_000_000_000n, supply: 1000n << 64n, feeGrowthX: 0n, feeGrowthY: 0n}]
    ])
  });
  // Lagged BinArray (1 slot behind Pass 1): liquidity_supply < position share -> causes K.positionBin to throw!
  const baStaleBuf = await encodeBinArrayBuffer(coder, {
    lbPair: pool,
    index: 1,
    binStep: 20,
    overrides: new Map([
      [99, {amountX: 0n, amountY: 1_000_000_000n, supply: 100n << 64n, feeGrowthX: 0n, feeGrowthY: 0n}]
    ])
  });
  // Position has 5_000_000 raw pending feeX (5.0 Token X @ ~0.001 SOL = 0.005 SOL) and 0 amountX principal
  const posBuf = await encodePositionV2Buffer(coder, {
    lbPair: pool,
    owner: wallet,
    lowerBinId: 96,
    upperBinId: 99,
    binEntries: new Map([[99, {share, pendingX: 5_000_000n, pendingY: 0n}]])
  });

  let pass2Calls = 0;
  const pass2MinSlots = [];
  const sleepDelays = [];

  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const addrs = params[0];
      const cfg = params[1] ?? {};
      if (addrs.includes(baKey.toBase58())) {
        pass2Calls++;
        pass2MinSlots.push(cfg.minContextSlot ?? 0);
        // Attempt 1 returns lagged BinArray causing K.positionBin "position share exceeds supply"
        const useStale = pass2Calls === 1;
        const map = new Map([
          [pool.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBuf)],
          [baKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, useStale ? baStaleBuf : baFreshBuf)],
          [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))]
        ]);
        return {context: {slot: useStale ? 899 : 900}, value: addrs.map(a => map.get(a) ?? null)};
      }
      if (addrs.includes(mintX.toBase58())) {
        // Pass 3 mint fetch
        pass2MinSlots.push(cfg.minContextSlot ?? 0);
        return {context: {slot: 900}, value: [toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))]};
      }
      return {
        context: {slot: 900},
        value: [toRpcAccount(SystemProgram.programId, 2_000_000_000n, Buffer.alloc(0)), null]
      };
    }
    if (method === 'getTokenAccountsByOwner') {
      return {context: {slot: 900}, value: []};
    }
    if (method === 'getProgramAccounts') {
      const disc = params[1]?.filters?.[0]?.memcmp?.bytes;
      if (disc === anchor.utils.bytes.bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        return {context: {slot: 900}, value: [{pubkey: posKey.toBase58(), account: toRpcAccount(PROGRAM, 57_406_080n, posBuf)}]};
      }
      return {context: {slot: 900}, value: []};
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const reconciler = createChainReconciler({
    idlPath: IDL_PATH,
    rpcCall,
    sleep: async ms => { sleepDelays.push(ms); }
  });

  // Note: initial minContextSlot === 0 (normal heartbeat!)
  const snap = await reconciler.reconcileWallet(wallet, {lagRetryMs: 20});
  assert.equal(pass2Calls, 2, 'P1-4: reconcileWallet must retry cross-slot K.positionBin error even when minContextSlot===0');
  assert.equal(sleepDelays.length, 1);
  assert.ok(pass2MinSlots.every(s => s === 900), `P1-4: Pass 2 & Pass 3 must enforce minContextSlot=900, got ${JSON.stringify(pass2MinSlots)}`);
  assert.equal(snap.positions.length, 1);
  assert.equal(snap.positions[0].amountXRaw, '0');
  assert.equal(snap.positions[0].feeXRaw, '5000000');
  assert.equal(snap.positions[0].isPureSol, true, 'P0-1: isPureSol must be true when principal amountXRaw===0n despite non-zero feeX');

  // Verify lightweight fetchWalletSpendableSol helper (P1-5)
  const spend = await reconciler.fetchWalletSpendableSol(wallet);
  assert.equal(spend.nativeSol, 2.0);
  assert.equal(spend.wsolSol, 0);
  assert.equal(spend.spendableLiquidSol, 2.0);
});

test('P2-2 & P2-3: decodes Token-2022 TransferFeeAmount withheldAmountRaw and includes reward_infos.reward_pendings in PositionV2 isEmpty', async () => {
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const wallet = Keypair.generate().publicKey;
  const pool = new PublicKey(Buffer.alloc(32, 0xf1));
  const mintX = new PublicKey(Buffer.alloc(32, 0xf2));
  const posKey = new PublicKey(Buffer.alloc(32, 0xf3));
  const t22Mint = new PublicKey(Buffer.alloc(32, 0xf4));
  const t22Ata = getAssociatedTokenAddressSync(t22Mint, wallet, false, TOKEN_2022_PROGRAM_ID);
  const baKey = deriveBinArray(pool, new BN(1), PROGRAM)[0];

  // Build Token-2022 zero-balance ATA with AccountType=2 (Account) at byte 165 + TLV ExtensionType.TransferFeeAmount (2), len=8, withheldAmount=77777n
  const baseAtaBuf = encodeTokenAccountBuffer({mint: t22Mint, owner: wallet, amount: 0n});
  const tlvExt = Buffer.alloc(1 + 2 + 2 + 8);
  tlvExt.writeUInt8(2, 0); // AccountType::Account
  tlvExt.writeUInt16LE(2, 1); // ExtensionType::TransferFeeAmount
  tlvExt.writeUInt16LE(8, 3); // length = 8
  tlvExt.writeBigUInt64LE(77_777n, 5); // withheldAmount = 77777
  const t22AtaBuf = Buffer.concat([baseAtaBuf, tlvExt]);

  // Build PositionV2 with 0 liquidity_shares and 0 fee_pendings, BUT non-zero reward_pendings=[12345, 0]
  const posRewardBuf = encodeAccount(coder, 'PositionV2', {
    lb_pair: pool,
    owner: wallet,
    liquidity_shares: Array.from({length: 70}, () => new BN(0)),
    reward_infos: Array.from({length: 70}, (_, i) => ({
      reward_per_token_completes: [new BN(0), new BN(0)],
      reward_pendings: i === 0 ? [new BN(12345), new BN(0)] : [new BN(0), new BN(0)]
    })),
    fee_infos: Array.from({length: 70}, () => ({
      fee_x_per_token_complete: new BN(0),
      fee_y_per_token_complete: new BN(0),
      fee_x_pending: new BN(0),
      fee_y_pending: new BN(0)
    })),
    lower_bin_id: 96,
    upper_bin_id: 99,
    last_updated_at: new BN(1700000000),
    total_claimed_fee_x_amount: new BN(0),
    total_claimed_fee_y_amount: new BN(0),
    total_claimed_rewards: [new BN(0), new BN(0)],
    operator: PublicKey.default,
    lock_release_point: new BN(0),
    _padding_0: 0,
    fee_owner: PublicKey.default,
    version: 1,
    permissionless_operation_bits: 0,
    _reserved: new Array(85).fill(0)
  });

  const decodedPos = decodePositionAccountData(posRewardBuf, coder);
  assert.equal(decodedPos.totalRewardPendingRaw, 12345n);

  const lbPairBuf = await encodeLbPairBuffer(coder, {
    mintX,
    reserveX: new PublicKey(Buffer.alloc(32, 0xf5)),
    reserveY: new PublicKey(Buffer.alloc(32, 0xf6)),
    activeId: 100,
    binStep: 20
  });
  const baBuf = await encodeBinArrayBuffer(coder, {lbPair: pool, index: 1, binStep: 20});

  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const map = new Map([
        [wallet.toBase58(), toRpcAccount(SystemProgram.programId, 1_000_000_000n, Buffer.alloc(0))],
        [pool.toBase58(), toRpcAccount(PROGRAM, 10_000_000n, lbPairBuf)],
        [baKey.toBase58(), toRpcAccount(PROGRAM, 75_000_000n, baBuf)],
        [mintX.toBase58(), toRpcAccount(TOKEN_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))],
        [t22Mint.toBase58(), toRpcAccount(TOKEN_2022_PROGRAM_ID, 1_461_600n, encodeMintBuffer({decimals: 6}))]
      ]);
      return {context: {slot: 950}, value: params[0].map(a => map.get(a) ?? null)};
    }
    if (method === 'getTokenAccountsByOwner') {
      if (params[1]?.programId === TOKEN_2022_PROGRAM_ID.toBase58()) {
        return {context: {slot: 950}, value: [{pubkey: t22Ata.toBase58(), account: toRpcAccount(TOKEN_2022_PROGRAM_ID, 2_157_600n, t22AtaBuf)}]};
      }
      return {context: {slot: 950}, value: []};
    }
    if (method === 'getProgramAccounts') {
      const disc = params[1]?.filters?.[0]?.memcmp?.bytes;
      if (disc === anchor.utils.bytes.bs58.encode(POSITION_V2_DISCRIMINATOR)) {
        return {context: {slot: 950}, value: [{pubkey: posKey.toBase58(), account: toRpcAccount(PROGRAM, 57_406_080n, posRewardBuf)}]};
      }
      return {context: {slot: 950}, value: []};
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const reconciler = createChainReconciler({idlPath: IDL_PATH, rpcCall});
  const snap = await reconciler.reconcileWallet(wallet);

  assert.equal(snap.positions.length, 1);
  assert.equal(snap.positions[0].totalRewardPendingRaw, '12345');
  assert.equal(snap.positions[0].isEmpty, false, 'P2-3: PositionV2 with pending rewards MUST NOT be treated as empty shell');
  assert.equal(snap.closableEmptyAtas.length, 1);
  assert.equal(snap.closableEmptyAtas[0].withheldAmountRaw, 77_777n, 'P2-2: Token-2022 withheldAmountRaw must decode as BigInt 77777n');
});

test('P1-3: idle token-scan caching skips getTokenAccountsByOwner within tokenScanIntervalMs and invalidates immediately on balance change or forceFullTokenScan', async () => {
  const wallet = Keypair.generate().publicKey;
  const wsolAta = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), wallet, false, TOKEN_PROGRAM_ID);
  let nowMs = 1_750_000_000_000;
  let nativeLamports = 2_000_000_000n;
  let tokenAccountCalls = 0;

  const rpcCall = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      return {
        context: {slot: 1000},
        value: params[0].map(a => {
          if (a === wallet.toBase58()) return toRpcAccount(SystemProgram.programId, nativeLamports, Buffer.alloc(0));
          if (a === wsolAta.toBase58()) return null;
          return null;
        })
      };
    }
    if (method === 'getTokenAccountsByOwner') {
      tokenAccountCalls++;
      return {context: {slot: 1000}, value: []};
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  const reconciler = createChainReconciler({
    idlPath: IDL_PATH,
    rpcCall,
    useGpa: false,
    tokenScanIntervalMs: 90_000,
    nowFn: () => nowMs
  });

  // 1st call: cold cache -> runs both SPL + Token-2022 getTokenAccountsByOwner (2 calls)
  const s1 = await reconciler.reconcileWallet(wallet);
  assert.equal(s1.tokenScanCached, false);
  assert.equal(tokenAccountCalls, 2);

  // 2nd call 10s later, idle & balance unchanged -> cache HIT (0 new getTokenAccountsByOwner calls)
  nowMs += 10_000;
  const s2 = await reconciler.reconcileWallet(wallet);
  assert.equal(s2.tokenScanCached, true);
  assert.equal(tokenAccountCalls, 2);

  // 3rd call 10s later, native SOL changed -> immediate invalidation (2 new calls)
  nowMs += 10_000;
  nativeLamports = 1_999_995_000n;
  const s3 = await reconciler.reconcileWallet(wallet);
  assert.equal(s3.tokenScanCached, false);
  assert.equal(tokenAccountCalls, 4);

  // 4th call 10s later, forceFullTokenScan: true -> bypasses cache (2 new calls)
  nowMs += 10_000;
  const s4 = await reconciler.reconcileWallet(wallet, {forceFullTokenScan: true});
  assert.equal(s4.tokenScanCached, false);
  assert.equal(tokenAccountCalls, 6);

  // 5th call 95s later -> interval expired, runs full scan (2 new calls)
  nowMs += 95_000;
  const s5 = await reconciler.reconcileWallet(wallet);
  assert.equal(s5.tokenScanCached, false);
  assert.equal(tokenAccountCalls, 8);

  // 6th call: verify non-ATA WSOL account disables cache so auxiliary WSOL accounts are never hidden
  const nonAtaWsol = Keypair.generate().publicKey;
  let nonAtaCalls = 0;
  const nonAtaReconciler = createChainReconciler({
    idlPath: IDL_PATH,
    useGpa: false,
    tokenScanIntervalMs: 90_000,
    nowFn: () => nowMs,
    rpcCall: async (method, params) => {
      if (method === 'getMultipleAccounts') {
        return {
          context: {slot: 1005},
          value: params[0].map(a => a === wallet.toBase58() ? toRpcAccount(SystemProgram.programId, nativeLamports, Buffer.alloc(0)) : null)
        };
      }
      if (method === 'getTokenAccountsByOwner') {
        nonAtaCalls++;
        if (params[1]?.programId === TOKEN_PROGRAM_ID.toBase58()) {
          return {
            context: {slot: 1005},
            value: [{
              pubkey: nonAtaWsol.toBase58(),
              account: toRpcAccount(TOKEN_PROGRAM_ID, 102_039_280n, encodeTokenAccountBuffer({mint: WSOL_MINT, owner: wallet, amount: 100_000_000n, isNative: true}))
            }]
          };
        }
        return {context: {slot: 1005}, value: []};
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  const na1 = await nonAtaReconciler.reconcileWallet(wallet);
  assert.equal(na1.tokenScanCached, false);
  assert.equal(nonAtaCalls, 2);
  nowMs += 10_000;
  const na2 = await nonAtaReconciler.reconcileWallet(wallet);
  assert.equal(na2.tokenScanCached, false, 'non-ATA WSOL account must disable idle token-scan cache');
  assert.equal(nonAtaCalls, 4);
});
