import { execFile, spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { lstat, link, mkdir, mkdtemp, opendir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import anchor from '@coral-xyz/anchor';
import { Connection, Message, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from '@solana/web3.js';
import { VersionedTransaction } from '@solana/web3.js';
import { ACCOUNT_SIZE, ExtensionType, getAssociatedTokenAddressSync, getExtensionTypes } from '@solana/spl-token';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackAccount, unpackMint } from '@solana/spl-token';
import bs58 from 'bs58';
import DLMM, { binIdToBinArrayIndex, createProgram, deriveBinArray } from './sdk-runtime.mjs';
import { deriveBinArrayBitmapExtension, deriveEventAuthority, getBinArrayLowerUpperBinId } from './sdk-runtime.mjs';
import { getBinArrayIndexesCoverage, POSITION_MAX_LENGTH, positionLbPairFilter } from './sdk-runtime.mjs';
import { positionOwnerFilter, positionV2Filter, toWeightDistribution, wrapPosition } from './sdk-runtime.mjs';
import { Engine } from '../engine.mjs';
import { engineSourcePaths } from '../engine-source-paths.mjs';
import { IntegerKernel as K } from '../integer.mjs';
import { captureAccounts } from '../capture-accounts.mjs';
import { acquireWriterLock, assert, atomicJson, bitmapIndexes, blob, classifyErrorReason } from './live-contract.mjs';
import { classifyLocal, createReadRpc, createTerminalRuntime, decodeMarketBin } from './live-contract.mjs';
import { dependencyPlan, diagnosticLog, errorCode, hash, intIn, lam, LIMITATIONS } from './live-contract.mjs';
import { localHttpProbe, MAX_READ_TRANSACTION_VERSION, poolAddress, positionBinFields } from './live-contract.mjs';
import { quoteInfo, raw, rawStr, resolveReadMessage, runCollectorLanes, sameAccounts } from './live-contract.mjs';
import { sanitizeDiagnosticDetail, serializedWriter, sha, watchLocked, writePrivate } from './live-contract.mjs';
import { advanceRepair, allocationDiagnostic, buildReview, checkFunding } from './live-research.mjs';
import { checkOpenInstructions, compareInverse, completeEmptyEventIndex, COMPUTE } from './live-research.mjs';
import { currentMarket, decodeOpenArgs, DLMM as PROGRAM_ADDRESS, extractMarket } from './live-research.mjs';
import { failedRepair, feeEvidence, historyBatch, historyCoverage, holderDistribution } from './live-research.mjs';
import { inspectStructure, inspectWeightShape, mergeHistory, mintSafety, observedStream } from './live-research.mjs';
import { pendingStream, quoteMath, reconcileOpenSimulation, referenceProbeSizes } from './live-research.mjs';
import { repairPlan, reviewMatches, streamHealth, validateFreeze, validateSample } from './live-research.mjs';
import { replayWindow, summarize, verifyIndexPages } from './live-research.mjs';
import { advancePaperCapture, assembleLedger, calculateLifecycle, calculatePaper } from './live-paper.mjs';
import { calculateSeries, calibratePaperOpening, captureObservation, collapseSingleSwapTwin } from './live-paper.mjs';
import { createPaperHistoryStore, createPaperReport, createPaperSnapshotReader } from './live-paper.mjs';
import { createSnapshotStore, estimateFeeGrowth, getSamePairReferences, historyHeadEligible } from './live-paper.mjs';
import { loadPerformanceWindow, mapPaperPlans, mappedFeeDiagnostics, nextJournal } from './live-paper.mjs';
import { openSnapshotExperiment, PAPER_JOURNAL_MAX_BYTES, paperConfig, preparePaper } from './live-paper.mjs';
import { readSnapshotCheckpoint, reconcileInterval, reconcilePositionTransaction } from './live-paper.mjs';
import { sourceInventory } from './source-inventory.mjs';
import { loadTerminalAssets } from './terminal-assets.mjs';

export const SDK_COMMIT = '1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1';
export const IDL_BLOB = '6715f5cf19dffa8651a185ac0dd823218c6a2a75';
export const PROGRAM = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
export { blob };
export const key = (v) => new PublicKey(v).toBase58();
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', idlCache = new Map();
const pk = (v, m = 'INVALID_PUBLIC_KEY') => ((p) => (assert(p.toBase58() === v, m), p))(new PublicKey(v));
const rpcUrl = (u = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', req = false,
  m = 'RPC_SCHEME_INVALID') => ((e) => (assert((!req || process.env.SOLANA_RPC_URL) && (e.protocol === 'https:'
  || (e.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(e.hostname))), m), e))(new URL(u));
const uStr = (v, bits = 64, m = 'invalid unsigned integer') => ((n) => (assert(n >= 0n && n < (1n << BigInt(bits)), m),
  n.toString()))(BigInt(v.toString()));
const decodeAcct = (v, m = 'invalid raw account') => {
  if (v === null) return null;
  assert(v && v.data?.[1] === 'base64' && typeof v.data[0] === 'string' && typeof v.executable === 'boolean', m);
  const data = Buffer.from(v.data[0], 'base64');
  assert(data.toString('base64') === v.data[0], m);
  return { data, owner: new PublicKey(v.owner), executable: v.executable,
    lamports: v.lamports, rentEpoch: v.rentEpoch };
};
const tokenProgram = (i) => (assert(i && !i.executable && (i.owner.equals(TOKEN_PROGRAM_ID)
  || i.owner.equals(TOKEN_2022_PROGRAM_ID)), 'unknown token program'), i.owner);
export const paperTokenSupported = (s) => !s.vaultFrozen && !s.vaultExtensions.length
  && ((s.tokenProgram === TOKEN_PROGRAM_ID.toBase58() && !s.mintExtensions.length)
    || (s.tokenProgram === TOKEN_2022_PROGRAM_ID.toBase58() && s.mintExtensions.every(
      (x) => [ExtensionType.MetadataPointer, ExtensionType.TokenMetadata].includes(x))));
export const cliRun = (metaUrl, options, usage, fn, onErr) => {
  if (!process.argv[1] || metaUrl !== pathToFileURL(process.argv[1]).href) return;
  const { values: v } = parseArgs({ options: { ...options, help: { type: 'boolean' } } });
  if (v.help) return void console.log(usage);
  Promise.resolve(fn(v)).catch((e) => (onErr ? onErr(e) : console.error(e.message), process.exitCode = 1));
};
async function loadPinnedIdl(idlPath) {
  if (idlCache.has(idlPath)) return idlCache.get(idlPath);
  const bytes = await readFile(idlPath);
  assert(blob(bytes) === IDL_BLOB, 'pinned IDL mismatch');
  const idl = JSON.parse(bytes);
  assert(idl.address === PROGRAM.toBase58(), 'IDL program mismatch');
  const coder = new anchor.BorshCoder(idl);
  const c = { idl, coder, parser: new anchor.EventParser(PROGRAM, coder),
    swaps: idl.instructions.filter((x) => /^swap/i.test(x.name)).map((x) => Buffer.from(x.discriminator)) };
  return idlCache.set(idlPath, c), c;
}
export async function readCapture(dir) {
  const m = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  assert(m.schemaVersion === 1 && m.commitment === 'finalized' && m.raw?.file === 'accounts.json'
    && ['CAPTURED_UNVERIFIED', 'PARTIAL'].includes(m.status), 'invalid T01 capture');
  const raw = await readFile(join(dir, 'accounts.json'));
  assert(sha(raw) === m.raw.sha256, 'raw capture hash mismatch');
  const p = JSON.parse(raw);
  assert(p.jsonrpc === '2.0' && p.id === 1 && !p.error && Number.isSafeInteger(p.result?.context?.slot)
    && p.result.context.slot === m.contextSlot && Array.isArray(m.addresses) && m.addresses[0] === m.pool
    && new Set(m.addresses).size === m.addresses.length && p.result.value.length === m.addresses.length,
  'invalid RPC context or mapping');
  const accounts = new Map(m.addresses.map((a, i) => (assert(key(a) === a, 'invalid account address'),
  [a, decodeAcct(p.result.value[i])])));
  return { m, accounts };
}
export async function loadMarketCapture(capture, idlPath) {
  const { coder } = await loadPinnedIdl(idlPath), { m, accounts } = await readCapture(capture);
  const raw = accounts.get(m.pool);
  assert(raw && !raw.executable && raw.owner.equals(PROGRAM), 'Pool account owner mismatch or missing');
  return { m, accounts, coder: coder.accounts, pair: coder.accounts.decode('LbPair', raw.data) };
}
export function decodePool({ m, accounts, pair }) {
  const poolKey = new PublicKey(m.pool), mintX = key(pair.token_x_mint), mintY = key(pair.token_y_mint);
  const vaultX = key(pair.reserve_x), vaultY = key(pair.reserve_y), required = [mintX, mintY, vaultX, vaultY];
  assert(new Set([...required, m.pool]).size === 5 && Number.isInteger(pair.active_id)
    && Number.isInteger(pair.bin_step) && pair.bin_step > 0, 'invalid pool identity or grid');
  const result = { sdkCommit: SDK_COMMIT, idlBlob: IDL_BLOB, slot: m.contextSlot, rawHash: m.raw.sha256,
    pool: m.pool, mintX, mintY, vaultX, vaultY, activeId: pair.active_id, binStep: pair.bin_step,
    poolStatus: pair.status, requiredAccounts: required, status: 'POOL_DECODED_UNVERIFIED' };
  const missing = required.filter((a) => !accounts.get(a));
  if (missing.length) return result.missing = missing, result;
  const sides = [[mintX, vaultX], [mintY, vaultY]].map(([mint, vault]) => {
    const mi = accounts.get(mint), vi = accounts.get(vault), program = tokenProgram(mi);
    assert(tokenProgram(vi).equals(program), 'mint/vault token program mismatch');
    const dm = unpackMint(new PublicKey(mint), mi, program), dv = unpackAccount(new PublicKey(vault), vi, program);
    assert(dm.isInitialized && dv.isInitialized && dv.mint.toBase58() === mint
      && dv.owner.equals(poolKey), 'vault identity mismatch');
    return { mint, vault, tokenProgram: program.toBase58(), decimals: dm.decimals,
      mintExtensions: getExtensionTypes(dm.tlvData), vaultExtensions: getExtensionTypes(dv.tlvData),
      vaultAmountRaw: dv.amount.toString(), vaultFrozen: dv.isFrozen };
  });
  const qInfo = quoteInfo(mintY);
  result.sides = sides, result.limitations = LIMITATIONS.UNVERIFIED_CAPTURE;
  result.orientation = qInfo ? qInfo.orientation : (mintX === NATIVE_MINT.toBase58() ? 'SOL_X_MEME_Y' : 'NON_SOL');
  result.status = !!qInfo && sides[1].decimals === qInfo.decimals && sides.every(paperTokenSupported)
    ? 'IDENTITY_CHECKED_UNVERIFIED' : 'UNSUPPORTED_ENGINE_INPUT';
  return result;
}
export function decodeBins({ m, accounts, coder, pair }) {
  const pool = new PublicKey(m.pool);
  const int = (v) => ((n) => (assert(Number.isSafeInteger(n), 'invalid integer'), n))(Number(v.toString()));
  const dec = (a, nm) => ((r) => (assert(r && !r.executable && r.owner.equals(PROGRAM),
    'missing account or owner mismatch: ' + a), coder.decode(nm, r.data)))(accounts.get(a));
  const bitmap = deriveBinArrayBitmapExtension(pool, PROGRAM)[0].toBase58();
  const report = { schemaVersion: 1, sdkCommit: SDK_COMMIT, idlBlob: IDL_BLOB, slot: m.contextSlot,
    rawHash: m.raw.sha256, pool: m.pool, mintX: key(pair.token_x_mint), mintY: key(pair.token_y_mint),
    activeId: int(pair.active_id), binStep: int(pair.bin_step), bitmap, scope: 'BITMAP_MARKED_ARRAYS_ONLY',
    status: 'PARTIAL', limitations: [...LIMITATIONS.UNVERIFIED_CAPTURE] };
  assert(report.binStep > 0, 'invalid bin step');
  if (!accounts.has(bitmap)) return report.missing = [bitmap], report;
  const ext = accounts.get(bitmap) ? dec(bitmap, 'BinArrayBitmapExtension') : null;
  if (ext) assert(key(ext.lb_pair) === m.pool, 'extension pool mismatch');
  report.extension = ext ? 'PRESENT' : 'ABSENT_AT_CAPTURE_SLOT';
  const indexes = bitmapIndexes(pair.bin_array_bitmap, ext?.positive_bin_array_bitmap ?? null,
    ext?.negative_bin_array_bitmap ?? null);
  report.expected = indexes.map((index) => ({ index,
    address: deriveBinArray(pool, new anchor.BN(index), PROGRAM)[0].toBase58() }));
  assert(new Set(report.expected.map((e) => e.address)).size === report.expected.length, 'duplicate array address');
  report.singleCapturePossible = indexes.length <= 98;
  report.missing = report.expected.filter((e) => !accounts.get(e.address)).map((e) => e.address);
  report.arrays = [], report.unsupported = [];
  let totalX = 0n, totalY = 0n;
  for (const e of report.expected) {
    if (!accounts.get(e.address)) continue;
    const ba = dec(e.address, 'BinArray'), version = int(ba.version);
    assert(key(ba.lb_pair) === m.pool && int(ba.index) === e.index && ba.bins?.length === 70, 'BinArray mismatch');
    if (version !== 2 && version !== 3) {
      report.unsupported.push({ address: e.address, index: e.index, version,
        reason: 'Bin layout semantics require version-specific validation' });
      continue;
    }
    const [lo, hi] = getBinArrayLowerUpperBinId(new anchor.BN(e.index)).map(int);
    assert(hi - lo === 69, 'SDK bin bounds mismatch');
    const bins = ba.bins.map((b, i) => ((row) => (totalX += BigInt(row.amountXRaw), totalY += BigInt(row.amountYRaw),
      row))(decodeMarketBin(b, lo + i, version)));
    report.arrays.push({ ...e, version, lowerBinId: lo, upperBinId: hi, bins });
  }
  report.coverage = { expected: indexes.length, decoded: report.arrays.length, missing: report.missing.length,
    unsupported: report.unsupported.length };
  report.decodedMmAmountsRaw = { x: totalX.toString(), y: totalY.toString() };
  if (!report.missing.length && !report.unsupported.length) report.status = 'BITMAP_COVERAGE_CHECKED_UNVERIFIED';
  return report;
}
export const decodeMarketCapture = async (c, i) => ((x) => ({ identity: decodePool(x), bins: decodeBins(x) }))(
  await loadMarketCapture(c, i));
let cachedPosProg = null;
export async function inspectPositionCapture({ capture, idl: idlPath, position: rawPosition, owner: rawOwner = null,
  observeV2: allowV2 = false }) {
  assert(capture && idlPath && rawPosition && (!allowV2 || rawOwner), 'invalid position capture inputs');
  const position = key(rawPosition), { idl, coder } = await loadPinnedIdl(idlPath);
  const program = cachedPosProg ?? (cachedPosProg = createProgram(
    new Connection('http://127.0.0.1:8899', 'finalized'), { programId: PROGRAM }));
  const { m, accounts } = await readCapture(capture);
  const progAcct = (a) => ((v) => (assert(v && !v.executable && v.owner.equals(PROGRAM),
    'missing or wrong program account: ' + a), v))(accounts.get(a));
  const pair = coder.accounts.decode('LbPair', progAcct(m.pool).data);
  const miX = key(pair.token_x_mint), miY = key(pair.token_y_mint);
  const report = { schemaVersion: 1, sdkCommit: SDK_COMMIT, idlBlob: IDL_BLOB, pool: m.pool, position,
    slot: m.contextSlot, rawHash: m.raw.sha256, status: 'PARTIAL', requiredAccounts: [miX, miY, position],
    limitations: ['No historical cash flow, market valuation, reward entitlement or net PnL.',
      'Calculated from supplied capture; no independent live verification.'] };
  if (!accounts.get(position)) return report.missing = [position], report;
  const actual = progAcct(position), disc = idl.accounts.find((a) => a.name === 'PositionV2')?.discriminator;
  assert(disc && actual.data.subarray(0, 8).equals(Buffer.from(disc)), 'unsupported position account');
  const base = coder.accounts.decode('PositionV2', actual.data);
  assert(Number.isInteger(base.lower_bin_id) && Number.isInteger(base.upper_bin_id) && base.upper_bin_id >=
    base.lower_bin_id && base.upper_bin_id - base.lower_bin_id + 1 <= POSITION_MAX_LENGTH.toNumber(), 'invalid width');
  const pos = wrapPosition(program, new PublicKey(position), actual), owner = pos.owner().toBase58();
  assert(pos.lbPair().toBase58() === m.pool && (!rawOwner || owner === key(rawOwner)), 'position identity mismatch');
  const lo = pos.lowerBinId().toNumber(), hi = pos.upperBinId().toNumber(), width = hi - lo + 1;
  assert(lo === base.lower_bin_id && hi === base.upper_bin_id, 'SDK/pinned IDL range mismatch');
  Object.assign(report, { owner, lowerBinId: lo, upperBinId: hi, operator: pos.operator().toBase58(),
    feeOwner: pos.feeOwner().toBase58(), lockReleasePointRaw: uStr(pos.lockReleasePoint()),
    claimedLifetimeRaw: { x: uStr(pos.totalClaimedFeeXAmount()), y: uStr(pos.totalClaimedFeeYAmount()) },
    claimedRewardsRaw: pos.totalClaimedRewards().map((v) => uStr(v)) });
  const arrayEntries = getBinArrayIndexesCoverage(pos.lowerBinId(), pos.upperBinId()).map((index) => ({
    index: index.toNumber(), address: deriveBinArray(new PublicKey(m.pool), index, PROGRAM)[0].toBase58() }));
  report.requiredAccounts.push(...arrayEntries.map((a) => a.address));
  report.missing = report.requiredAccounts.filter((a) => !accounts.get(a));
  if (report.missing.length) return report;
  const mintInfo = (a) => {
    const info = accounts.get(a), p = tokenProgram(info), v = unpackMint(new PublicKey(a), info, p);
    const mintExtensions = getExtensionTypes(v.tlvData);
    assert(v.isInitialized && paperTokenSupported({ tokenProgram: p.toBase58(), mintExtensions,
      vaultExtensions: [], vaultFrozen: false }), 'unsupported mint');
    return { decimals: v.decimals, tokenProgram: p.toBase58(), mintExtensions };
  };
  const x = mintInfo(miX), y = mintInfo(miY), qInfo = quoteInfo(miY);
  assert(qInfo && miX !== miY && y.decimals === qInfo.decimals, 'unsupported quote token orientation');
  const shares = pos.liquidityShares(), fees = pos.feeInfos(), bins = new Map(), versions = new Set();
  assert(shares.length >= width && fees.length >= width, 'position bin data incomplete');
  for (const e of arrayEntries) {
    const arr = coder.accounts.decode('BinArray', progAcct(e.address).data);
    assert(key(arr.lb_pair) === m.pool && Number(arr.index.toString()) === e.index && arr.bins.length === 70,
      'unsupported/mismatched BinArray');
    if (arr.version !== 3 && !(arr.version === 2 && allowV2)) {
      return report.reason = 'POSITION_BIN_VERSION_UNSUPPORTED', report.binArrayVersion = arr.version, report;
    }
    const [start, end] = getBinArrayLowerUpperBinId(new anchor.BN(e.index)).map((n) => n.toNumber());
    assert(end - start === 69, 'invalid array bounds'), versions.add(arr.version);
    for (let i = 0; i < 70; i++) bins.set(start + i, { bin: arr.bins[i], version: arr.version });
  }
  const snapshot = { sdkCommit: SDK_COMMIT, pool: m.pool, position, slot: m.contextSlot, binStep: uStr(pair.bin_step),
    tokenOrientation: qInfo.orientation, tokenExtensions: false, decimalsX: x.decimals, decimalsY: y.decimals,
    bins: Array.from({ length: width }, (_, i) => ((b, f) => (assert(b && f, 'missing position bin or checkpoint'),
      positionBinFields(b.bin, b.version, lo + i, shares[i], f, { allowV2 })))(bins.get(lo + i), fees[i])) };
  const calc = JSON.parse(K.stringify(K.reconcile(snapshot)));
  Object.assign(report, { snapshot, accounting: calc, tokenPrograms: [x.tokenProgram, y.tokenProgram],
    currentPrincipalRaw: { x: calc.totals.principalX, y: calc.totals.principalY },
    pendingFeeRaw: { x: calc.totals.feeX, y: calc.totals.feeY }, binArrayVersions: [...versions].sort(),
    status: versions.has(2) ? 'V2_POSITION_OBSERVATION_UNVERIFIED' : 'POSITION_CALCULATED_UNVERIFIED' });
  if (versions.has(2)) {
    Object.assign(report, { scope: 'WALLET_DISPLAY_ONLY', decisionReady: false, executionReady: false });
    report.limitations.push('V2 common fields only; no reward/order semantics or acceptance.');
  }
  report.limitations.push('Claimed lifetime fees are historical counters, NOT current NAV.');
  return report;
}
export async function inspectSwapsCapture({ capture, idl: idlPath, identityPath = null }) {
  assert(capture && idlPath, 'capture and IDL required');
  const { coder, parser, swaps } = await loadPinnedIdl(idlPath), TAG = Buffer.from('e445a52e51cb9a1d', 'hex');
  const i32 = (v) => (assert(Number.isInteger(v) && v >= -2147483648 && v <= 2147483647, 'invalid bin id'), v);
  const m = JSON.parse(await readFile(join(capture, 'manifest.json'), 'utf8'));
  assert(m.schemaVersion === 1 && m.commitment === 'finalized' && key(m.pool) === m.pool && Array.isArray(m.files)
    && Array.isArray(m.signatures), 'invalid capture manifest');
  const position = m.position ? key(m.position) : null;
  const identity = identityPath ? JSON.parse(await readFile(identityPath, 'utf8')) : null;
  if (identity) assert(identity.pool === m.pool && identity.sdkCommit === SDK_COMMIT
    && identity.idlBlob === IDL_BLOB, 'identity report mismatch');
  const files = new Map();
  for (const f of m.files) {
    assert(typeof f.file === 'string' && /^(signatures-\d+|block-\d+|tx-[1-9A-HJ-NP-Za-km-z]{64,88})\.json$/
      .test(f.file) && !files.has(f.file), 'invalid or duplicate evidence path');
    files.set(f.file, f);
  }
  const load = async (file, method, param) => {
    const f = files.get(file);
    assert(f?.method === method && f.params?.[0] === param && f.params?.[1]?.commitment === 'finalized',
      'missing/mismatched finalized request evidence');
    const b = await readFile(join(capture, file)), p = JSON.parse(b);
    assert(sha(b) === f.sha256 && p.jsonrpc === '2.0' && p.id === f.requestId && !p.error && p.result != null,
      'invalid evidence payload');
    return p.result;
  };
  const normalize = (e, pool) => {
    const d = e.data;
    if (!['Swap', 'Swap2Evt'].includes(e.name) || key(d.lb_pair) !== pool) return null;
    assert(typeof d.swap_for_y === 'boolean', 'direction absent');
    const row = { event: e.name, pool, from: key(d.from), startBinId: i32(d.start_bin_id),
      endBinId: i32(d.end_bin_id), swapForY: d.swap_for_y, direction: d.swap_for_y ? 'X_TO_Y' : 'Y_TO_X',
      amountInRaw: uStr(d.amount_in), amountOutRaw: uStr(d.amount_out), feeBpsFieldRaw: uStr(d.fee_bps, 128),
      protocolFeeRaw: uStr(d.protocol_fee), hostFeeRaw: uStr(d.host_fee), perBinStatus: 'UNAVAILABLE' };
    if (e.name !== 'Swap2Evt') return { ...row, legacyFeeRaw: uStr(d.fee), mmFeeRaw: null, feeToken: null };
    assert(typeof d.fees_on_input === 'boolean' && typeof d.fees_on_token_x === 'boolean', 'fee flags absent');
    return { ...row, amountLeftRaw: uStr(d.amount_left), mmFeeRaw: uStr(d.mm_fee),
      limitOrderFeeRaw: uStr(d.limit_order_fee), feeOnInput: d.fees_on_input, feeToken: d.fees_on_token_x ? 'X' : 'Y' };
  };
  const posEvt = (e, pool) => {
    if (!position) return null;
    const d = e.data, nms = ['PositionCreate', 'PositionClose', 'AddLiquidity', 'RemoveLiquidity', 'ClaimFee',
      'ClaimFee2', 'Rebalancing'];
    if (!nms.includes(e.name) || key(d.position) !== position) return null;
    if (e.name !== 'PositionClose' && key(d.lb_pair) !== pool) throw Error('position event pool mismatch');
    const r = { event: e.name, position, pool: e.name === 'PositionClose' ? null : pool,
      actor: key(d.owner ?? d.from), amountsStatus: 'EVENT_FIELDS_NOT_TRANSFER_RECONCILED' };
    if (['AddLiquidity', 'RemoveLiquidity'].includes(e.name)) {
      assert(d.amounts?.length === 2, 'invalid lifecycle amounts');
      r.amountXRaw = uStr(d.amounts[0]), r.amountYRaw = uStr(d.amounts[1]);
    }
    if (['ClaimFee', 'ClaimFee2'].includes(e.name)) r.feeXRaw = uStr(d.fee_x), r.feeYRaw = uStr(d.fee_y);
    if (e.name === 'Rebalancing') Object.assign(r, { withdrawXRaw: uStr(d.x_withdrawn_amount),
      withdrawYRaw: uStr(d.y_withdrawn_amount), addXRaw: uStr(d.x_added_amount), addYRaw: uStr(d.y_added_amount),
      feeXRaw: uStr(d.x_fee_amount), feeYRaw: uStr(d.y_fee_amount), rewardAmountsRaw: d.rewards.map((v) => uStr(v)) });
    return r;
  };
  const balances = (meta, keys, address) => {
    const idx = keys.indexOf(address);
    if (idx < 0) return null;
    const pre = meta.preTokenBalances?.filter((b) => b.accountIndex === idx);
    const post = meta.postTokenBalances?.filter((b) => b.accountIndex === idx);
    if (pre?.length !== 1 || post?.length !== 1 || pre[0].mint !== post[0].mint) return null;
    const preRaw = uStr(pre[0].uiTokenAmount.amount), postRaw = uStr(post[0].uiTokenAmount.amount);
    return { mint: pre[0].mint, preRaw, postRaw, deltaRaw: (BigInt(postRaw) - BigInt(preRaw)).toString() };
  };
  const report = { pool: m.pool, sdkCommit: SDK_COMMIT, idlBlob: IDL_BLOB, status: 'PARTIAL', position,
    events: [], positionEvents: [], transactions: [], gaps: [...(m.gaps ?? [])],
    limitations: [...LIMITATIONS.UNVERIFIED_CAPTURE] };
  try {
    const sigFiles = [...files.keys()].filter((k) => k.startsWith('signatures-'))
      .sort((a, b) => Number(a.slice(11, -5)) - Number(b.slice(11, -5))), pages = [];
    for (const file of sigFiles) pages.push({ file, request: files.get(file),
      rows: await load(file, 'getSignaturesForAddress', m.indexAddress) });
    report.indexEvidence = verifyIndexPages(m, pages);
  } catch { report.gaps.push({ reason: 'HISTORY_INDEX_EVIDENCE_INVALID' }); }
  const seen = new Set(), blocks = new Map(), fp = (r) => JSON.stringify(
    Object.fromEntries(Object.entries(r).filter(([k]) => !['outerIndex', 'innerIndex', 'source'].includes(k))));
  for (const s of m.signatures) {
    try {
      assert(typeof s.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s.signature)
        && Number.isSafeInteger(s.slot) && s.slot >= 0 && !seen.has(s.signature), 'invalid or duplicate signature');
      seen.add(s.signature);
      const tx = await load('tx-' + s.signature + '.json', 'getTransaction', s.signature);
      assert(tx.slot === s.slot && tx.transaction.signatures[0] === s.signature && tx.meta && 'err' in s
        && 'err' in tx.meta && JSON.stringify(s.err) === JSON.stringify(tx.meta.err)
        && s.blockTime === tx.blockTime, 'transaction identity or outcome mismatch');
      if (!blocks.has(s.slot)) {
        const b = await load('block-' + s.slot + '.json', 'getBlock', s.slot);
        assert(Array.isArray(b.signatures) && new Set(b.signatures).size === b.signatures.length, 'bad block order');
        blocks.set(s.slot, b.signatures);
      }
      const txIndex = blocks.get(s.slot).indexOf(s.signature);
      assert(txIndex >= 0, 'transaction missing in block');
      const { meta, msg, keys, version } = resolveReadMessage(tx);
      const record = { signature: s.signature, slot: s.slot, txIndex, blockTime: tx.blockTime,
        transactionVersion: version, success: meta.err === null,
        networkFeeLamports: Number.isSafeInteger(meta.fee) ? String(meta.fee) : null, eventCount: 0 };
      if (identity) {
        record.vaultX = balances(meta, keys, identity.vaultX), record.vaultY = balances(meta, keys, identity.vaultY);
        assert(!record.vaultX || record.vaultX.mint === identity.mintX, 'vault mint mismatch');
        assert(!record.vaultY || record.vaultY.mint === identity.mintY, 'vault mint mismatch');
        record.vaultStatus = record.vaultX && record.vaultY ? 'DELTA_OBSERVED_NOT_RECONCILED' : 'MISSING';
      }
      if (!record.success) {
        report.transactions.push(record);
        continue;
      }
      const cpi = [], logs = [], posCpi = [], posLogs = [];
      for (const g of meta.innerInstructions ?? []) for (const [ii, ix] of g.instructions.entries()) {
        if (keys[ix.programIdIndex] !== PROGRAM.toBase58() || typeof ix.data !== 'string') continue;
        const b = Buffer.from(bs58.decode(ix.data));
        if (b.length < 8 || !b.subarray(0, 8).equals(TAG)) continue;
        const e = coder.events.decode(b.subarray(8).toString('base64'));
        if (!e) {
          report.gaps.push({ signature: s.signature, reason: 'UNKNOWN_CPI_EVENT' });
          continue;
        }
        const row = normalize(e, m.pool), life = posEvt(e, m.pool);
        if (row) cpi.push({ ...row, outerIndex: g.index, innerIndex: ii, source: 'CPI' });
        if (life) posCpi.push({ ...life, outerIndex: g.index, innerIndex: ii, source: 'CPI' });
      }
      if (Array.isArray(meta.logMessages)) {
        for (const e of parser.parseLogs(meta.logMessages)) {
          const row = normalize(e, m.pool), life = posEvt(e, m.pool);
          if (row) logs.push({ ...row, outerIndex: null, innerIndex: null, source: 'LOG' });
          if (life) posLogs.push({ ...life, outerIndex: null, innerIndex: null, source: 'LOG' });
        }
      } else report.gaps.push({ signature: s.signature, reason: 'LOGS_UNAVAILABLE' });
      if (cpi.length && logs.length && JSON.stringify(cpi.map(fp)) !== JSON.stringify(logs.map(fp))) {
        report.gaps.push({ signature: s.signature, reason: 'CPI_LOG_EVENT_MISMATCH' });
      }
      if (!cpi.length && logs.length) report.gaps.push({ signature: s.signature,
        reason: 'LOG_ONLY_NO_INSTRUCTION_PATH' });
      let calls = 0;
      for (const ix of [...(msg.instructions ?? []),
        ...(meta.innerInstructions ?? []).flatMap((g) => g.instructions)]) {
        if (keys[ix.programIdIndex] !== PROGRAM.toBase58() || keys[ix.accounts?.[0]] !== m.pool
          || typeof ix.data !== 'string') continue;
        const d = Buffer.from(bs58.decode(ix.data));
        if (swaps.some((tag) => d.subarray(0, tag.length).equals(tag))) calls++;
      }
      const rows = collapseSingleSwapTwin(cpi.length ? cpi : logs, calls);
      if (calls !== rows.length) report.gaps.push({ signature: s.signature, reason: 'SWAP_CALL_EVENT_COUNT_MISMATCH',
        calls, events: rows.length });
      if (meta.innerInstructions == null) report.gaps.push({ signature: s.signature,
        reason: 'INNER_INSTRUCTIONS_UNAVAILABLE' });
      rows.forEach((row, eventIndex) => report.events.push({ ...row, signature: s.signature, slot: s.slot, txIndex,
        eventIndex, blockTime: tx.blockTime,
        id: `${s.signature}:${row.source}:${row.outerIndex ?? 'unknown'}:${row.innerIndex ?? eventIndex}` }));
      if (posCpi.length && posLogs.length && JSON.stringify(posCpi.map(fp)) !== JSON.stringify(posLogs.map(fp))) {
        report.gaps.push({ signature: s.signature, reason: 'POSITION_CPI_LOG_MISMATCH' });
      }
      if (!posCpi.length && posLogs.length) report.gaps.push({ signature: s.signature,
        reason: 'POSITION_LOG_ONLY_NO_INSTRUCTION_PATH' });
      (posCpi.length ? posCpi : posLogs).forEach((row, eventIndex) => report.positionEvents.push({ ...row,
        signature: s.signature, slot: s.slot, txIndex, eventIndex, blockTime: tx.blockTime,
        id: `${s.signature}:position:${row.source}:${row.outerIndex ?? 'unknown'}:${row.innerIndex ?? eventIndex}` }));
      record.eventCount = rows.length, record.swapCalls = calls, report.transactions.push(record);
    } catch (e) { report.gaps.push({ signature: s.signature, reason: 'TRANSACTION_INSPECTION_FAILED',
      detail: e.message.slice(0, 180) }); }
  }
  report.events.sort((a, b) => a.slot - b.slot || a.txIndex - b.txIndex || a.eventIndex - b.eventIndex);
  report.positionEvents.sort((a, b) => a.slot - b.slot || a.txIndex - b.txIndex || a.eventIndex - b.eventIndex);
  report.transactions.sort((a, b) => a.slot - b.slot || a.txIndex - b.txIndex);
  report.status = (position ? report.positionEvents.length : report.events.length) && !report.gaps.length
    ? 'EVENTS_DECODED_UNVERIFIED' : 'PARTIAL';
  return report;
}
export const holderIndexFilters = (program, mint) => [
  ...(program.equals(TOKEN_PROGRAM_ID) ? [{ dataSize: 165 }] : []), { memcmp: { offset: 0, bytes: mint } }];
export async function captureHolderFeatures(m, { endpoint = process.env.SOLANA_RPC_URL, archive,
  fetcher = fetch } = {}) {
  assert(endpoint && typeof archive === 'function' && intIn(m.slot) && Number.isInteger(m.decimalsX),
    'HOLDER_RPC_NOT_CONFIGURED');
  assert(m.mintX !== 'So11111111111111111111111111111111111111112', 'HOLDER_NATIVE_MINT_NOT_APPLICABLE');
  const mint = pk(m.mintX, 'HOLDER_PUBLIC_KEY_INVALID'), files = [], transport = createReadRpc(endpoint,
    { fetcher, maxBytes: 16 * 1024 * 1024, timeoutMs: 12000, totalMs: 20000, maxAttempts: 2 });
  let id = 0;
  const read = async (method, params, file) => {
    const request = { jsonrpc: '2.0', id: ++id, method, params }, startedAt = Date.now(), r = await transport(request);
    await archive(file, r.raw);
    files.push({ file, request, startedAt, receivedAt: Date.now(), sha256: sha(r.raw), attempts: r.attempts });
    return r.payload.result;
  };
  assert((await read('getGenesisHash', [], 'genesis.json')) === GENESIS, 'HOLDER_GENESIS_MISMATCH');
  const before = await read('getMultipleAccounts', [[mint.toBase58()],
    { encoding: 'base64', commitment: 'finalized', minContextSlot: m.slot }], 'mint-before.json');
  const programKey = new PublicKey(before?.value?.[0]?.owner ?? TOKEN_PROGRAM_ID), program = programKey.toBase58();
  assert(programKey.equals(TOKEN_PROGRAM_ID) || programKey.equals(TOKEN_2022_PROGRAM_ID), 'HOLDER_MINT_UNSUPPORTED');
  const mintInfo = (r, min) => {
    assert(intIn(r?.context?.slot, min) && r.value?.length === 1, 'HOLDER_MINT_CONTEXT_INVALID');
    const a = decodeAcct(r.value[0], 'HOLDER_MINT_LAYOUT_INVALID');
    assert(a?.owner.equals(programKey) && a.data.length >= 82 && Number.isSafeInteger(a.lamports),
      'HOLDER_MINT_UNSUPPORTED');
    const v = unpackMint(mint, a, programKey);
    assert(paperTokenSupported({ tokenProgram: program, mintExtensions: getExtensionTypes(v.tlvData),
      vaultExtensions: [], vaultFrozen: false }) && v.isInitialized && v.decimals === m.decimalsX,
    'HOLDER_MINT_UNSUPPORTED');
    return { slot: r.context.slot, supplyRaw: v.supply.toString(), safety: mintSafety({
      mintAuthority: v.mintAuthority?.toBase58() ?? null, freezeAuthority: v.freezeAuthority?.toBase58() ?? null,
      classic: programKey.equals(TOKEN_PROGRAM_ID), supported: true, initialized: v.isInitialized,
      decimals: v.decimals }) };
  };
  const b = mintInfo(before, m.slot);
  const index = await read('getProgramAccounts', [program, { commitment: 'finalized', encoding: 'base64',
    withContext: true, minContextSlot: b.slot, filters: holderIndexFilters(programKey, mint.toBase58()),
    dataSlice: { offset: 0, length: 109 } }], 'holder-index.json');
  assert(intIn(index?.context?.slot, b.slot) && Array.isArray(index.value) && index.value.length <= 50000,
    'HOLDER_INDEX_CONTEXT_OR_LIMIT');
  const slot = index.context.slot, rows = index.value.map((x) => {
    const a = decodeAcct(x.account, 'HOLDER_ACCOUNT_LAYOUT_INVALID');
    assert(a?.owner.equals(programKey) && a.data.length === 109 && new PublicKey(a.data.subarray(0, 32)).equals(mint)
      && [1, 2].includes(a.data[108]), 'HOLDER_ACCOUNT_LAYOUT_INVALID');
    return { account: pk(x.pubkey, 'HOLDER_PUBLIC_KEY_INVALID').toBase58(),
      owner: new PublicKey(a.data.subarray(32, 64)).toBase58(),
      amountRaw: a.data.readBigUInt64LE(64).toString(), frozen: a.data[108] === 2 };
  });
  const after = mintInfo(await read('getMultipleAccounts', [[mint.toBase58()],
    { encoding: 'base64', commitment: 'finalized', minContextSlot: slot }], 'mint-after.json'), slot);
  const stable = b.supplyRaw === after.supplyRaw && JSON.stringify(b.safety) === JSON.stringify(after.safety)
    && after.slot - b.slot <= 150;
  const distribution = holderDistribution(rows, after.supplyRaw);
  if (programKey.equals(TOKEN_2022_PROGRAM_ID)) {
    distribution.scope = 'ALL_TOKEN_2022_ACCOUNT_OWNERS_INCLUDING_VAULTS';
  }
  if (!stable) distribution.supplyConserved = false, distribution.topShare = null, distribution.largestShare = null;
  const gaps = [...(!stable ? ['MINT_BRACKET_CHANGED_OR_TOO_WIDE'] : []),
    ...(!distribution.supplyConserved ? ['SUPPLY_CONSERVATION_NOT_ESTABLISHED'] : [])];
  return { scope: 'HOLDER_DIAGNOSTIC_ONLY', status: gaps.length ? 'PARTIAL' : 'OBSERVED_UNVERIFIED', pool: m.pool,
    mint: mint.toBase58(), genesis: GENESIS, requestMarketSlot: m.slot, requestMarketRawHash: m.rawHash, slot,
    receivedAt: Date.now(), bracket: { before: b.slot, after: after.slot }, distribution, safety: after.safety, gaps,
    files, decisionReady: false, executionReady: false, modelEligible: false };
}
export async function captureSwaps({ pool: rawPool, position: rawPosition = null, pages = 1, limit = 50,
  before = null, provider = 'solana-rpc', rootDir = '', rpc = null,
  rpcUrl: urlStr = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  knownSignatures = null, finalizedTxCache = null, finalizedBlockCache = null }) {
  const pool = key(rawPool), position = rawPosition ? key(rawPosition) : null, indexAddress = position ?? pool;
  assert(pool === rawPool && (!position || position !== pool) && intIn(pages, 1, 20) && intIn(limit, 1, 1000)
    && /^[a-zA-Z0-9_-]{1,48}$/.test(provider), 'invalid capture parameters');
  const endpoint = rpcUrl(urlStr, false, 'RPC requires HTTPS or local HTTP');
  const rawRoot = rootDir ? join(rootDir, 'data', 'raw') : join('data', 'raw');
  await mkdir(rawRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(rawRoot, 'swaps-'));
  const relDir = rootDir ? dir.slice(rootDir.endsWith('/') ? rootDir.length : rootDir.length + 1) : dir;
  const manifest = { schemaVersion: 1, pool, position, indexAddress, provider, commitment: 'finalized',
    requestedAt: new Date().toISOString(), pagesRequested: pages, pageLimit: limit, before: before ?? null,
    files: [], gaps: [], signatures: [], blocks: [], status: 'PARTIAL', limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  let id = 0;
  const transport = rpc || createReadRpc(endpoint, { maxBytes: 16 * 1024 * 1024 });
  async function execRpc(method, params, file, cacheMap = null, cacheKey = null) {
    const requestedAt = new Date().toISOString(), rid = ++id;
    if (cacheMap && cacheKey && cacheMap.has(cacheKey)) {
      const cachedResult = cacheMap.get(cacheKey);
      const raw = JSON.stringify({ jsonrpc: '2.0', id: rid, result: cachedResult });
      await writePrivate(join(dir, file), raw);
      manifest.files.push({ file, method, params, requestId: rid, requestedAt, receivedAt: new Date().toISOString(),
        attempts: 0, sha256: sha(raw) });
      return cachedResult;
    }
    try {
      const r = await transport({ jsonrpc: '2.0', id: rid, method, params }), raw = r.raw, p = r.payload;
      await writePrivate(join(dir, file), raw);
      manifest.files.push({ file, method, params, requestId: rid, requestedAt, receivedAt: new Date().toISOString(),
        attempts: r.attempts, sha256: sha(raw) });
      if (p.result === null) manifest.gaps.push({ method, file, reason: 'NULL_RESULT' });
      else if (cacheMap && cacheKey) {
        if (cacheMap.size >= 4000) cacheMap.delete(cacheMap.keys().next().value);
        cacheMap.set(cacheKey, p.result);
      }
      return p.result;
    } catch (e) {
      manifest.gaps.push({ method, file, reason: /^RPC_[A-Z0-9_]+$/.test(e.message) ? e.message
        : 'NETWORK_OR_STORAGE_FAILURE', ...(Number.isSafeInteger(e.rpcCode) ? { rpcCode: e.rpcCode } : {}),
      ...(Number.isSafeInteger(e.attempts) ? { attempts: e.attempts } : {}) });
      return null;
    }
  }
  let cursor = before ?? undefined;
  manifest.nextBefore = cursor ?? null;
  const seen = new Set(), slots = new Set();
  for (let i = 0; i < pages; i++) {
    const rows = await execRpc('getSignaturesForAddress', [indexAddress, { commitment: 'finalized', limit,
      ...(cursor ? { before: cursor } : {}) }], 'signatures-' + i + '.json');
    if (!Array.isArray(rows)) {
      manifest.gaps.push({ reason: 'SIGNATURE_PAGE_UNAVAILABLE', page: i });
      break;
    }
    if (rows.length > limit) {
      manifest.gaps.push({ reason: 'SIGNATURE_PAGE_LIMIT_EXCEEDED', page: i });
      break;
    }
    if (!rows.length) {
      manifest.stopReason = 'EMPTY_PAGE';
      break;
    }
    let hitKnownOverlap = false;
    for (const row of rows) {
      if (typeof row.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(row.signature)
        || !intIn(row.slot) || seen.has(row.signature)) {
        manifest.gaps.push({ reason: 'INVALID_OR_DUPLICATE_SIGNATURE', page: i });
        continue;
      }
      seen.add(row.signature), slots.add(row.slot);
      manifest.signatures.push({ signature: row.signature, slot: row.slot, err: row.err, blockTime: row.blockTime });
      if (knownSignatures?.has(row.signature)) hitKnownOverlap = true;
      const tx = await execRpc('getTransaction', [row.signature, { commitment: 'finalized', encoding: 'json',
        maxSupportedTransactionVersion: MAX_READ_TRANSACTION_VERSION }], 'tx-' + row.signature + '.json',
      finalizedTxCache, row.signature);
      if (!tx || tx.slot !== row.slot || tx.transaction?.signatures?.[0] !== row.signature) {
        manifest.gaps.push({ signature: row.signature, reason: 'TRANSACTION_IDENTITY_OR_AVAILABILITY' });
      } else {
        try { resolveReadMessage(tx); }
        catch (e) { manifest.gaps.push({ signature: row.signature, reason: 'TRANSACTION_MESSAGE_UNSUPPORTED',
          detail: e.message }); }
      }
    }
    const next = rows.at(-1)?.signature;
    if (!next || next === cursor) {
      manifest.gaps.push({ reason: 'CURSOR_DID_NOT_ADVANCE', page: i });
      break;
    }
    cursor = next, manifest.nextBefore = cursor;
    if (rows.length < limit) {
      manifest.stopReason = 'SHORT_PAGE';
      break;
    }
    if (!before && hitKnownOverlap) {
      manifest.stopReason = 'HEAD_OVERLAP_REACHED';
      break;
    }
  }
  for (const slot of [...slots].sort((a, b) => a - b)) {
    const b = await execRpc('getBlock', [slot, { commitment: 'finalized', transactionDetails: 'signatures',
      rewards: false, maxSupportedTransactionVersion: MAX_READ_TRANSACTION_VERSION }], 'block-' + slot + '.json',
    finalizedBlockCache, slot);
    if (!Array.isArray(b?.signatures) || new Set(b.signatures).size !== b.signatures.length) {
      manifest.gaps.push({ slot, reason: 'BLOCK_ORDER_UNAVAILABLE' });
      continue;
    }
    manifest.blocks.push({ slot, file: 'block-' + slot + '.json' });
    for (const s of manifest.signatures.filter((x) => x.slot === slot)) {
      if (!b.signatures.includes(s.signature)) manifest.gaps.push({ signature: s.signature, slot,
        reason: 'SIGNATURE_NOT_IN_BLOCK' });
    }
  }
  manifest.stopReason ??= 'PAGE_BUDGET_OR_ERROR';
  manifest.status = !manifest.gaps.length ? (manifest.signatures.length ? 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED'
    : manifest.stopReason === 'EMPTY_PAGE' ? 'EMPTY_PAGE_OBSERVED_UNVERIFIED' : 'PARTIAL') : 'PARTIAL';
  manifest.completedAt = new Date().toISOString();
  await writePrivate(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory: relDir, absDirectory: dir, status: manifest.status,
    signatures: manifest.signatures.length, gaps: manifest.gaps.length, nextBefore: manifest.nextBefore };
}
export async function sdkWeightDiagnostic(d, market, config = {}, captureDir = null) {
  const blocked = (reason, detail = {}) => ({ status: 'BLOCKED', reason, decisionReady: false, executionReady: false,
    signingAvailable: false, ...detail });
  if (d?.status === 'NO_OPERATION') return { ...blocked('NO_LP_BASELINE'), status: 'NO_OPERATION' };
  if (config.enabled !== true) return blocked('SDK_WEIGHT_DIAGNOSTIC_DISABLED');
  let shape;
  try {
    const sdk = await import('./sdk-runtime.mjs');
    const convert = (x, y, bps, binStep) => sdk.toWeightDistribution(new anchor.BN(x), new anchor.BN(y),
      bps.map((b) => ({ binId: b.binId, xAmountBpsOfTotal: new anchor.BN(b.xBps),
        yAmountBpsOfTotal: new anchor.BN(b.yBps) })), binStep)
      .map((b) => ({ binId: b.binId, weight: b.weight.toNumber() }));
    shape = inspectWeightShape(d, market, { maxDeviationBps: config.maxDeviationBps,
      positionLimit: sdk.POSITION_MAX_LENGTH?.toNumber?.() ?? 0,
      singleMessageExclusiveLimit: sdk.MAX_BIN_LENGTH_ALLOWED_IN_ONE_TX?.toNumber?.() ?? 0, convert });
  } catch { return blocked('SDK_WEIGHT_RUNTIME_UNAVAILABLE'); }
  if (shape.status !== 'SDK_WEIGHT_SHAPE_DIAGNOSTIC_ONLY') return shape;
  if (config.inverseEnabled !== true) return { ...shape, inverseEstimate: blocked('SDK_INVERSE_DIAGNOSTIC_DISABLED') };
  const inverseEstimate = await (async () => {
    if (typeof captureDir !== 'string') return blocked('INVERSE_CAPTURE_REQUIRED');
    if (!intIn(config.maxAmountErrorBps, 0, 10000)) return blocked('INVERSE_TOLERANCE_REQUIRED');
    try {
      const sdk = await import('./sdk-runtime.mjs'), BN = anchor.BN, { m, accounts } = await readCapture(captureDir);
      if (m.pool !== market.pool || m.contextSlot !== market.slot || m.raw.sha256 !== market.rawHash) {
        return blocked('INVERSE_CAPTURE_MISMATCH');
      }
      const clockRaw = accounts.get('SysvarC1ock11111111111111111111111111111111');
      if (!clockRaw || !clockRaw.owner.equals(new PublicKey('Sysvar1111111111111111111111111111111111111'))
        || clockRaw.data.length < 40) return blocked('INVERSE_CLOCK_SYSVAR_UNAVAILABLE');
      const clock = { slot: new BN(clockRaw.data.readBigUInt64LE(0).toString()),
        epochStartTimestamp: new BN(clockRaw.data.readBigInt64LE(8).toString()),
        epoch: new BN(clockRaw.data.readBigUInt64LE(16).toString()),
        leaderScheduleEpoch: new BN(clockRaw.data.readBigUInt64LE(24).toString()),
        unixTimestamp: new BN(clockRaw.data.readBigInt64LE(32).toString()) };
      const weights = shape.sdkWeights.map((b) => ({ binId: b.binId, weight: b.weight }));
      const [mx, my] = [market.mintX, market.mintY].map((a) => {
        const info = accounts.get(a);
        if (!info || !info.owner.equals(TOKEN_PROGRAM_ID)) throw Error('INVERSE_MINT_UNSUPPORTED');
        const mint = unpackMint(new PublicKey(a), info, TOKEN_PROGRAM_ID);
        if (getExtensionTypes(mint.tlvData).length) throw Error('INVERSE_MINT_UNSUPPORTED');
        return mint;
      });
      const x = new BN(d.totalMemeRaw), y = new BN(d.totalSolRaw);
      let result, helper, activeContext = null;
      if (x.isZero()) {
        if (typeof sdk.toAmountBidSide !== 'function') return blocked('SDK_INVERSE_HELPER_UNAVAILABLE');
        helper = 'toAmountBidSide', result = sdk.toAmountBidSide(market.activeId, y, weights, my, clock)
          .map((b) => ({ binId: b.binId, memeRaw: '0', solRaw: b.amount.toString() }));
      } else if (y.isZero()) {
        if (typeof sdk.toAmountAskSide !== 'function') return blocked('SDK_INVERSE_HELPER_UNAVAILABLE');
        helper = 'toAmountAskSide', result = sdk.toAmountAskSide(market.activeId, market.binStep, x, weights, mx, clock)
          .map((b) => ({ binId: b.binId, memeRaw: b.amount.toString(), solRaw: '0' }));
      } else {
        if (typeof sdk.toAmountBothSide !== 'function') return blocked('SDK_INVERSE_HELPER_UNAVAILABLE');
        const active = market.bins.find((b) => b.binId === market.activeId);
        const valid = (v) => typeof v === 'string' && /^\d{1,20}$/.test(v) && BigInt(v) <= 18446744073709551615n;
        if (!active || !valid(active.amountXRaw) || !valid(active.amountYRaw)) {
          return blocked('INVERSE_ACTIVE_BIN_UNAVAILABLE');
        }
        activeContext = { binId: active.binId, memeRaw: active.amountXRaw, solRaw: active.amountYRaw };
        helper = 'toAmountBothSide', result = sdk.toAmountBothSide(market.activeId, market.binStep, x, y,
          new BN(active.amountXRaw), new BN(active.amountYRaw), weights, mx, my, clock)
          .map((b) => ({ binId: b.binId, memeRaw: b.amountX.toString(), solRaw: b.amountY.toString() }));
      }
      return { ...compareInverse(d, market, result, config.maxAmountErrorBps), helper, activeContext,
        slot: market.slot, rawHash: market.rawHash, clockEpoch: clock.epoch.toString() };
    } catch (e) { return blocked(e.message === 'INVERSE_MINT_UNSUPPORTED' ? e.message
      : 'SDK_INVERSE_RUNTIME_UNAVAILABLE'); }
  })();
  return { ...shape, inverseEstimate };
}
export async function runDiscoverPositions(argv = process.argv.slice(2)) {
  const { values: v } = parseArgs({ args: argv, options: { pool: { type: 'string' }, owner: { type: 'string' },
    provider: { type: 'string', default: 'solana-rpc' }, help: { type: 'boolean' } } });
  if (v.help) return void console.log('node research/live/discover-positions.mjs --pool ADDRESS [--owner WALLET]');
  const pool = new PublicKey(v.pool), owner = v.owner ? new PublicKey(v.owner) : null;
  assert(/^[a-zA-Z0-9_-]{1,48}$/.test(v.provider), 'invalid provider label');
  const endpoint = rpcUrl(undefined, false, 'invalid RPC endpoint');
  const filters = [positionV2Filter(), positionLbPairFilter(pool), ...(owner ? [positionOwnerFilter(owner)] : [])];
  const params = [PROGRAM.toBase58(), { commitment: 'finalized', encoding: 'base64', withContext: true,
    filters, dataSlice: { offset: 0, length: 72 } }], root = join('data', 'raw');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, 'positions-'));
  const report = { sdkCommit: SDK_COMMIT, pool: pool.toBase58(), owner: owner?.toBase58() ?? null,
    provider: v.provider, requestedAt: new Date().toISOString(), status: 'BLOCKED',
    scope: 'POSITION_V2_ACCOUNT_INDEX_ONLY', positions: [] };
  try {
    const r = await createReadRpc(endpoint, { maxBytes: 4 * 1024 * 1024 })({
      jsonrpc: '2.0', id: 1, method: 'getProgramAccounts', params });
    report.httpStatus = r.httpStatus, report.rpcAttempts = r.attempts;
    const raw = r.raw, p = r.payload, seen = new Set();
    assert(p.id === 1 && p.jsonrpc === '2.0' && !p.error && intIn(p.result?.context?.slot)
      && Array.isArray(p.result.value) && p.result.value.length <= 5000, 'invalid context or response');
    for (const x of p.result.value) {
      const address = new PublicKey(x.pubkey).toBase58(), a = decodeAcct(x.account, 'index record mismatch');
      assert(!seen.has(address) && a?.owner.equals(PROGRAM) && !a.executable && a.data.length === 72
        && new PublicKey(a.data.subarray(8, 40)).equals(pool)
        && (!owner || new PublicKey(a.data.subarray(40, 72)).equals(owner)), 'index record mismatch');
      seen.add(address), report.positions.push({ address, owner: new PublicKey(a.data.subarray(40, 72)).toBase58() });
    }
    await writePrivate(join(dir, 'accounts.json'), raw);
    report.rawHash = sha(raw), report.slot = p.result.context.slot, report.status = 'INDEX_CAPTURED_UNVERIFIED';
  } catch (e) {
    report.positions = [], report.failure = 'RPC, decoding or storage failure';
    if (/^RPC_[A-Z0-9_]+$/.test(e.message)) report.rpcReason = e.message;
  }
  report.receivedAt = new Date().toISOString(), report.limitations = LIMITATIONS.UNVERIFIED_CAPTURE;
  await writePrivate(join(dir, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ directory: dir, status: report.status, count: report.positions.length,
    slot: report.slot }));
  if (report.status !== 'INDEX_CAPTURED_UNVERIFIED') process.exitCode = 1;
}
export async function runCaptureWallet(argv = process.argv.slice(2)) {
  const { values: v } = parseArgs({ args: argv, options: { wallet: { type: 'string' }, 'mint-x': { type: 'string' },
    'mint-y': { type: 'string' }, 'decimals-x': { type: 'string' }, 'min-slot': { type: 'string' },
    genesis: { type: 'string' }, help: { type: 'boolean' } } });
  if (v.help) return void console.log('SOLANA_RPC_URL=... node research/live/capture-wallet.mjs --wallet ...');
  const lamR = (n) => (assert(intIn(n), 'WALLET_LAMPORTS_PRECISION_UNSUPPORTED'), String(n));
  const tokObs = (a) => !a ? { status: 'MISSING', amountRaw: '0', frozen: false, delegated: false }
    : (assert(a.isInitialized === true && /^\d{1,20}$/.test(a.amount.toString()), 'TOKEN_ACCOUNT_INVALID'),
    { status: a.isFrozen ? 'FROZEN' : 'PRESENT', amountRaw: a.amount.toString(),
      frozen: !!a.isFrozen, delegated: !!a.delegate });
  const wallet = pk(v.wallet), x = pk(v['mint-x']), y = pk(v['mint-y']);
  const dx = Number(v['decimals-x']), minSlot = Number(v['min-slot']), genesis = v.genesis;
  assert(y.equals(NATIVE_MINT) && !x.equals(y) && intIn(dx, 0, 18) && intIn(minSlot) && typeof genesis === 'string'
    && /^[1-9A-HJ-NP-Za-km-z]{20,64}$/.test(genesis), 'WALLET_CAPTURE_ARGUMENTS_INVALID');
  assert(process.env.SOLANA_RPC_URL, 'WALLET_RPC_NOT_CONFIGURED');
  const endpoint = rpcUrl(process.env.SOLANA_RPC_URL, true, 'WALLET_RPC_SCHEME_INVALID');
  const ax = getAssociatedTokenAddressSync(x, wallet, false, TOKEN_PROGRAM_ID);
  const ay = getAssociatedTokenAddressSync(y, wallet, false, TOKEN_PROGRAM_ID);
  const addresses = [wallet, x, y, ax, ay].map((k) => k.toBase58());
  assert(new Set(addresses).size === 5, 'WALLET_CAPTURE_ADDRESS_COLLISION');
  const calls = [], transport = createReadRpc(endpoint, { maxBytes: 524288, totalMs: 8000, timeoutMs: 4000,
    maxAttempts: 2 });
  const rpc = async (method, params) => {
    const request = { jsonrpc: '2.0', id: calls.length + 1, method, params }, rec = { request, startedAt: Date.now() };
    calls.push(rec);
    const r = await transport(request);
    return rec.receivedAt = Date.now(), rec.body = r.raw, rec.attempts = r.attempts, r.payload.result;
  };
  assert((await rpc('getGenesisHash', [])) === genesis, 'WALLET_RPC_GENESIS_MISMATCH');
  const result = await rpc('getMultipleAccounts', [addresses, { encoding: 'base64', commitment: 'finalized',
    minContextSlot: minSlot }]), receivedAt = Date.now();
  assert(intIn(result?.context?.slot, minSlot) && result.value?.length === 5, 'WALLET_CAPTURE_CONTEXT_INVALID');
  const [w, mx, my, tx, ty] = result.value.map((a) => {
    const d = decodeAcct(a, 'WALLET_ACCOUNT_INVALID');
    if (d) assert(!d.executable, 'WALLET_ACCOUNT_INVALID'), lamR(d.lamports);
    return d;
  });
  assert(w === null || (w.owner.equals(SystemProgram.programId) && !w.data.length), 'WALLET_ACCOUNT_UNSUPPORTED');
  for (const [mint, info, dec] of [[x, mx, dx], [y, my, 9]]) {
    assert(info?.owner.equals(TOKEN_PROGRAM_ID), 'WALLET_MINT_UNSUPPORTED');
    const decoded = unpackMint(mint, info, TOKEN_PROGRAM_ID);
    assert(decoded.isInitialized && decoded.decimals === dec && !getExtensionTypes(decoded.tlvData).length,
      'WALLET_MINT_MISMATCH');
  }
  const decodeAta = (ata, mint, info) => {
    if (!info) return { address: ata.toBase58(), ...tokObs(null) };
    assert(info.owner.equals(TOKEN_PROGRAM_ID) && info.data.length === ACCOUNT_SIZE, 'WALLET_ATA_UNSUPPORTED');
    const a = unpackAccount(ata, info, TOKEN_PROGRAM_ID);
    return assert(a.owner.equals(wallet) && a.mint.equals(mint), 'WALLET_ATA_IDENTITY_MISMATCH'),
    { address: ata.toBase58(), ...tokObs(a) };
  };
  const memeAta = decodeAta(ax, x, tx), wsolAta = decodeAta(ay, y, ty);
  const rent = lamR(await rpc('getMinimumBalanceForRentExemption', [ACCOUNT_SIZE, { commitment: 'finalized' }]));
  const raw = JSON.stringify(calls), rawHash = sha(raw), root = join('data', 'raw');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'wallet-'));
  await writePrivate(join(directory, 'rpc.json'), raw);
  const report = { schemaVersion: 1, status: 'WALLET_CAPTURED_UNVERIFIED', decisionReady: false, executionReady: false,
    wallet: wallet.toBase58(), mintX: x.toBase58(), mintY: y.toBase58(), decimalsX: dx, decimalsY: 9,
    genesisHash: genesis, commitment: 'finalized', slot: result.context.slot, receivedAt,
    walletAccountStatus: w ? 'SYSTEM_ACCOUNT' : 'MISSING', nativeSolRaw: lamR(w?.lamports ?? 0),
    memeAta, wsolAta, classicTokenAccountRentRaw: rent, rawHash, directory };
  await writePrivate(join(directory, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
}
export async function runCaptureReferences(argv = process.argv.slice(2)) {
  const amtU = (s) => (assert(/^[1-9]\d*$/.test(s ?? '') && BigInt(s) < 1n << 64n, 'invalid u64 amount'), s);
  const { values: v } = parseArgs({ args: argv, options: { pool: { type: 'string' },
    reference: { type: 'string', multiple: true }, 'probe-sol-raw': { type: 'string' },
    'sell-raw': { type: 'string', multiple: true }, 'max-discount-bps': { type: 'string', default: '200' },
    'slippage-bps': { type: 'string', default: '50' }, provider: { type: 'string', default: 'solana-rpc' },
    help: { type: 'boolean' } } });
  if (v.help) return void console.log('node research/live/capture-references.mjs --pool TARGET --reference POOL_A ...');
  const pool = key(v.pool), refs = (v.reference ?? []).map(key), probe = amtU(v['probe-sol-raw']);
  const ladder = (v['sell-raw'] ?? []).map(amtU), maxDiscount = Number(v['max-discount-bps']);
  const slippage = Number(v['slippage-bps']), endpoint = rpcUrl(undefined, false, 'invalid RPC endpoint');
  assert(refs.length >= 1 && refs.length <= 8 && new Set(refs).size === refs.length && !refs.includes(pool),
    'require 1–8 distinct non-target pools');
  assert(ladder.length >= 1 && ladder.length <= 12
    && ladder.every((x, i) => i === 0 || BigInt(x) > BigInt(ladder[i - 1])), 'require increasing sell sizes');
  assert([maxDiscount, slippage].every((x) => intIn(x, 0, 9999)) && slippage <= maxDiscount
    && /^[a-zA-Z0-9_-]{1,48}$/.test(v.provider), 'invalid bps or provider');
  const root = join('data', 'raw');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, 'references-'));
  const report = { schemaVersion: 1, pool, referencePools: refs, provider: v.provider, sdkCommit: SDK_COMMIT,
    commitment: 'finalized', requestedAt: new Date().toISOString(), probeSolRaw: probe, sellLadderRaw: ladder,
    maxDiscountBps: maxDiscount, slippageBps: slippage, status: 'BLOCKED', rpcEvidence: [], references: [],
    gaps: [], limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  let serial = 0;
  const conn = new Connection(endpoint.href, { commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: async (url, opts) => {
      const i = ++serial, reqStr = typeof opts?.body === 'string' ? opts.body : null;
      assert(reqStr, 'unexpected SDK RPC request format');
      const q = JSON.parse(reqStr), batch = Array.isArray(q) ? q : [q];
      const allowed = new Set(['getAccountInfo', 'getMultipleAccounts', 'getSlot', 'getBlockTime',
        'getEpochInfo', 'getProgramAccounts', 'getMinimumBalanceForRentExemption']);
      assert(batch.every((x) => allowed.has(x.method)), 'unexpected non-read RPC method');
      const startedAt = new Date().toISOString();
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000), redirect: 'error' });
      const rawResponse = await res.clone().text(), file = 'rpc-' + i + '.json';
      await writePrivate(join(dir, file), rawResponse);
      report.rpcEvidence.push({ file, request: batch.map((x) => ({ id: x.id, method: x.method, params: x.params })),
        startedAt, receivedAt: new Date().toISOString(), httpStatus: res.status, sha256: sha(rawResponse) });
      return res;
    } });
  const loadPool = async (address) => {
    const pKey = new PublicKey(address), rawAcct = await conn.getAccountInfo(pKey, 'finalized');
    assert(rawAcct && !rawAcct.executable && rawAcct.owner.equals(PROGRAM), 'not a Meteora pool');
    const dlmm = await DLMM.create(conn, pKey, { programId: PROGRAM }), x = dlmm.tokenX, y = dlmm.tokenY;
    assert([x, y].every((t) => paperTokenSupported({ tokenProgram: t.owner.toBase58(),
      mintExtensions: getExtensionTypes(t.mint.tlvData), vaultExtensions: [], vaultFrozen: false })),
    'unsupported token program/extensions');
    const qInfo = quoteInfo(y.publicKey.toBase58());
    return assert(qInfo && y.mint.decimals === qInfo.decimals && !x.publicKey.equals(y.publicKey),
      'unsupported token orientation'), dlmm;
  };
  const bracket = async () => {
    const slot = await conn.getSlot('finalized'), blockTime = await conn.getBlockTime(slot);
    return assert(intIn(slot) && intIn(blockTime, 1), 'chain-time unavailable'),
    { slot, blockTime, receivedAt: new Date().toISOString() };
  };
  const quote = (dlmm, arrays, inRaw, sell) => {
    try {
      const q = dlmm.swapQuote(new anchor.BN(inRaw), sell, new anchor.BN(slippage), arrays, false);
      const out = uStr(q.outAmount, 256), min = uStr(q.minOutAmount, 256);
      assert(uStr(q.consumedInAmount, 256) === inRaw && BigInt(out) > 0n && BigInt(min) > 0n
        && BigInt(min) <= BigInt(out), 'partial or invalid quote');
      return { status: 'FULL_QUOTE', inRaw, outRaw: out, minOutRaw: min, feeRaw: uStr(q.fee, 256),
        protocolFeeRaw: uStr(q.protocolFee, 256), feeOnInput: q.feeOnInput,
        binArrays: q.binArraysPubkey.map((k) => k.toBase58()) };
    } catch { return { status: 'QUOTE_UNAVAILABLE', inRaw }; }
  };
  try {
    const target = await loadPool(pool), mint = target.tokenX.publicKey.toBase58(), dec = target.tokenX.mint.decimals;
    report.mint = mint, report.decimals = dec;
    for (const address of refs) {
      try {
        const before = await bracket(), dlmm = await loadPool(address);
        assert(dlmm.tokenX.publicKey.toBase58() === mint && dlmm.tokenX.mint.decimals === dec
          && dlmm.tokenY.publicKey.equals(target.tokenY.publicKey)
          && dlmm.tokenY.mint.decimals === target.tokenY.mint.decimals, 'reference mint mismatch');
        const ask = quote(dlmm, await dlmm.getBinArrayForSwap(false), probe, false);
        const sellArrays = await dlmm.getBinArrayForSwap(true);
        const sell = ladder.map((x) => quote(dlmm, sellArrays, x, true)), bid = sell[0], after = await bracket();
        assert(after.slot >= before.slot && after.blockTime >= before.blockTime
          && bid.status === 'FULL_QUOTE' && ask.status === 'FULL_QUOTE', 'two-sided probe unavailable');
        report.references.push({ pool: address, venue: 'METEORA_DLMM', before, after, bid, ask,
          ...quoteMath(bid, ask, sell, maxDiscount), status: 'QUOTES_CAPTURED_UNVERIFIED' });
      } catch { report.gaps.push({ pool: address, reason: 'REFERENCE_READ_OR_QUOTE_FAILED' }); }
    }
    report.status = report.references.length >= 1 ? 'REFERENCE_EVIDENCE_UNVERIFIED' : 'PARTIAL';
  } catch { report.gaps.push({ pool, reason: 'TARGET_IDENTITY_OR_RPC_FAILED' }); }
  report.completedAt = new Date().toISOString();
  await writePrivate(join(dir, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ directory: dir, status: report.status,
    references: report.references.length, gaps: report.gaps.length }));
  if (report.status !== 'REFERENCE_EVIDENCE_UNVERIFIED') process.exitCode = 1;
}
export async function runCheckLocal(argv = process.argv.slice(2)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { values: v } = parseArgs({ args: argv, options: { terminal: { type: 'string', default: '8790' },
    collector: { type: 'string', default: '8788' },
    'terminal-config': { type: 'string', default: 'data/terminal-config.json' },
    'live-config': { type: 'string', default: 'data/live-config.json' } } });
  const port = (s) => ((n) => (assert(intIn(n, 1024, 65535), 'INVALID_PORT'), n))(Number(s));
  const readCfg = async (p) => {
    try {
      const f = resolve(root, p);
      if ((await stat(f)).size > 32768) return null;
      const a = JSON.parse(await readFile(f, 'utf8'));
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.pool ?? '') ? { pool: a.pool } : null;
    } catch { return null; }
  };
  const tp = port(v.terminal), cp = port(v.collector);
  const [tc, lc] = await Promise.all([readCfg(v['terminal-config']), readCfg(v['live-config'])]);
  const pool = tc?.pool ?? null, { assetHash } = await loadTerminalAssets(root);
  const { backendHash } = await sourceInventory(root);
  const hashes = { assetHash, backendHash, htmlHash: sha(await readFile(join(root, 'research/live/terminal.html'))),
    serverHash: sha(await readFile(join(root, 'research/live/terminal-server.mjs'))) };
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  let vendorHash = null;
  try {
    const vp = join(root, 'data/vendor/meteora-ag-dlmm-1.9.15.tgz');
    if ((await stat(vp)).size < 100 * 1024 * 1024) vendorHash = sha(await readFile(vp));
  } catch {}
  const dep = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import('./sdk-runtime.mjs').then(m=>{if(typeof m.wrapPosition!=='function')process.exitCode=1})"],
  { cwd: join(root, 'research/live'), timeout: 15000, stdio: 'ignore' });
  let eps = await Promise.all([localHttpProbe(tp, '/health'), localHttpProbe(cp, '/health'),
    localHttpProbe(tp, '/api/terminal/state'), localHttpProbe(tp, '/api/terminal/input-status')]);
  if (eps[2].data?.market && (eps[3].data?.marketSlot !== eps[2].data.market.slot
    || eps[3].data?.marketRawHash !== eps[2].data.market.rawHash)) {
    [eps[2], eps[3]] = await Promise.all([localHttpProbe(tp, '/api/terminal/state'),
      localHttpProbe(tp, '/api/terminal/input-status')]);
  }
  const result = classifyLocal({ pool, health: eps[0].data, collector: eps[1].data,
    state: eps[2].data, input: eps[3].data, ...hashes });
  const environment = [
    { id: 'node', status: Number(process.versions.node.split('.')[0]) >= 20 ? 'PASS' : 'BLOCKED' },
    { id: 'configs-match', status: pool && lc?.pool === pool ? 'PASS' : 'BLOCKED' },
    { id: 'sdk-tarball', status: vendorHash === '7e8da2ee2e528a5aba4c1efd3909dcd74ac94cfed380fa9636f256ade1a41b3b'
      ? 'PASS' : 'BLOCKED' },
    { id: 'sdk-runtime-import', status: dep.status === 0 ? 'PASS' : 'BLOCKED' },
  ];
  const tasks = eps[3].data?.tasks, markets = eps[2].data?.market;
  const report = {
    ...result, status: environment.every((x) => x.status === 'PASS') ? result.status : 'LOCAL_READ_CHECKS_BLOCKED',
    scope: 'LOCAL_READ_ONLY', commit: git.status === 0 ? git.stdout.trim() : null,
    dirty: dirty.status === 0 ? Boolean(dirty.stdout.trim()) : null, node: process.version,
    createdAt: new Date().toISOString(), pool, ...hashes, vendorHash, environment,
    endpointStatus: eps.map(({ port: pt, path, ok, httpStatus, reason, errorCode: ec, elapsedMs }) =>
      ({ port: pt, path, ok, httpStatus, reason, errorCode: ec, elapsedMs })),
    functionalGates: { review: eps[2].data?.reviewGate ?? null, modelInputReady: eps[3].data?.modelInputReady === true,
      marketSlot: markets?.slot ?? null, marketRawHash: markets?.rawHash ?? null,
      collectorStreams: eps[1].data?.streamHealth ?? null, liveAcceptance: 'NOT_ESTABLISHED_BY_LOCAL_READ_CHECK' },
    missingModelInputs: Array.isArray(tasks)
      ? tasks.filter((x) => x.state !== 'OBSERVED').map((x) => ({ id: x.id, reason: x.reason })) : [],
  };
  const dir = join(root, 'data', 'acceptance');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'local-read-' + Date.now() + '.json');
  await writePrivate(path, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ...report, report: path }, null, 2));
  if (report.status !== 'LOCAL_READ_CHECKS_PASSED') process.exitCode = 1;
}
export async function runStateService(argv = process.argv.slice(2)) {
  const ROOT = fileURLToPath(new URL('../../', import.meta.url)), RAW = resolve(ROOT, 'data/raw');
  const wrapScriptErr = (name, fn) => fn().catch((e) => {
    if (e && typeof e === 'object' && !e.script) e.script = name;
    throw e;
  });
  const { values } = parseArgs({ args: argv, options: { config: { type: 'string' }, once: { type: 'boolean' },
    'market-only': { type: 'boolean' }, port: { type: 'string', default: '8788' }, help: { type: 'boolean' } } });
  if (values.help) {
    return void console.log('node research/live/state-service.mjs --config data/live-config.json [--once|--port 8788]');
  }
  assert(values.config, 'config required');
  const marketOnly = values['market-only'] === true;
  assert((!marketOnly || values.once === true) && (await stat(values.config)).size <= 32768, 'invalid config');
  const cfg = JSON.parse(await readFile(values.config, 'utf8')), pool = key(cfg.pool);
  const positions = (cfg.positions ?? []).map(key), references = (cfg.references ?? []).map(key);
  assert(positions.length <= 10 && new Set(positions).size === positions.length && !positions.includes(pool),
    'invalid positions');
  assert(references.length <= 8 && new Set(references).size === references.length && !references.includes(pool),
    'invalid references');
  const provider = cfg.provider ?? 'solana-rpc', interval = cfg.pollSeconds ?? 60, maxAge = cfg.maxAgeSeconds ?? 180;
  const historyPages = cfg.historyPages ?? 2, historyLimit = cfg.historyLimit ?? 20;
  const historyRetention = cfg.historyRetention ?? 2000, historyTimeoutSeconds = cfg.historyTimeoutSeconds ?? 120;
  const positionSeconds = cfg.positionPollSeconds ?? interval;
  const referenceSeconds = cfg.referencePollSeconds ?? Math.max(interval, 60);
  const historySeconds = cfg.historyPollSeconds ?? interval;
  assert(/^[a-zA-Z0-9_-]{1,48}$/.test(provider) && intIn(interval, 15, 3600) && intIn(maxAge, interval, 86400)
    && intIn(historyPages, 1, 20) && intIn(historyLimit, 1, 100)
    && intIn(historyRetention, historyPages * historyLimit, 20000) && intIn(historyTimeoutSeconds, 30, 900)
    && [positionSeconds, referenceSeconds, historySeconds].every((v) => intIn(v, 15, 3600)), 'invalid config bounds');
  const idl = resolve(ROOT, cfg.idl ?? 'data/raw/dlmm-idl.json');
  const dir = join(ROOT, 'data', marketOnly ? 'live-preview' : 'live', pool);
  const rpcEndpoint = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const sharedAccountRpc = createReadRpc(rpcEndpoint, { maxBytes: 32 * 1024 * 1024 });
  const sharedHistoryRpc = createReadRpc(rpcEndpoint, { maxBytes: 16 * 1024 * 1024 });
  const finalizedTxCache = new Map(), finalizedBlockCache = new Map();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, 'state.json'), lockPath = join(dir, 'writer.lock');
  const lock = await acquireWriterLock(lockPath);
  let state = { schemaVersion: 1, pool, sequence: 0, streams: {}, history: {}, decisionReady: false,
    limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  let stopping = false, server = null, historyCursor = 0, marketHints = [], referenceDiscovery = null;
  const positionHints = new Map(), children = new Set(), controller = new AbortController();
  try {
    await lock.writeFile(String(process.pid));
    try {
      assert((await stat(stateFile)).size <= 64 * 1024 * 1024, 'persisted state exceeds size cap');
      const old = JSON.parse(await readFile(stateFile, 'utf8'));
      assert(old.pool === pool && old.schemaVersion === 1 && Number.isSafeInteger(old.sequence)
        && old.streams && old.history, 'invalid persisted state');
      state = { ...old, decisionReady: false }, historyCursor = intIn(old.historyCursor) ? old.historyCursor : 0;
      for (const [k, v] of Object.entries(state.streams)) state.streams[k] = pendingStream(v, Date.now());
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const capturePath = async (value) => {
      assert(typeof value === 'string', 'missing capture directory');
      const p = await realpath(resolve(ROOT, value)), rel = relative(await realpath(RAW), p);
      return assert(rel && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes('/') && !rel.includes('\\'),
        'invalid capture directory'), p;
    };
    const run = async (script, args, timeout = 180000) => {
      assert(!stopping, 'service stopping');
      const scriptName = basename(script);
      const res = await new Promise((ok, fail) => {
        const ch = spawn(process.execPath, [join(ROOT, script), ...args],
          { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        children.add(ch);
        let chunks = [], errChunks = [], size = 0, errSize = 0, timed = false, overflow = false;
        const kill = setTimeout(() => (timed = true, ch.kill('SIGKILL')), timeout);
        ch.stdout.on('data', (b) => ((size += b.length) > 32 * 1024 * 1024
          ? (overflow = true, ch.kill('SIGKILL')) : chunks.push(b)));
        ch.stderr.on('data', (b) => errSize < 2048
          && (errChunks.push(b.subarray(0, 2048 - errSize)), errSize += b.length));
        ch.once('error', (e) => (children.delete(ch), clearTimeout(kill), fail(e)));
        ch.once('close', (code) => (children.delete(ch), clearTimeout(kill), ok({ code, timed, overflow,
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderrHint: sanitizeDiagnosticDetail(Buffer.concat(errChunks).toString('utf8')) })));
      });
      const fail = (msg) => {
        const e = new Error(msg);
        e.script = scriptName, e.stderrHint = res.stderrHint;
        throw e;
      };
      if (res.timed || res.overflow) fail('child timeout or output cap');
      let report;
      try { report = JSON.parse(res.stdout); }
      catch { fail('child did not return a JSON report (exit ' + String(res.code) + ')'); }
      return { code: res.code, report, script: scriptName, stderrHint: res.stderrHint };
    };
    const readManifest = async (p) => {
      const file = join(p, 'manifest.json');
      return assert((await stat(file)).size <= 16 * 1024 * 1024, 'manifest too large'),
      JSON.parse(await readFile(file, 'utf8'));
    };
    const accounts = async (addresses) => {
      assert(!stopping, 'service stopping');
      const unique = [...new Set(addresses)].filter((a) => a !== pool);
      assert(unique.length <= 99, 'snapshot exceeds one RPC request; no cross-slot stitching');
      const out = await wrapScriptErr('capture-accounts.mjs', () => captureAccounts({ pool, accounts: unique,
        provider, rootDir: ROOT, rpc: sharedAccountRpc, rpcUrl: rpcEndpoint }));
      const p = await capturePath(out.directory), m = await readManifest(p);
      return assert(m.pool === pool && m.raw && Number.isSafeInteger(m.contextSlot), 'raw snapshot unavailable'),
      { p, m };
    };
    const market = async () => {
      const clock = 'SysvarC1ock11111111111111111111111111111111';
      const plan = () => dependencyPlan({ pool, market: marketHints, positions, positionHints,
        clock: cfg.includeClock === true ? clock : null });
      let required = plan().accounts, fallback = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const { p, m } = await accounts(required), { identity, bins } = await decodeMarketCapture(p, idl);
        assert(identity.slot === m.contextSlot && bins.slot === m.contextSlot && identity.rawHash === m.raw.sha256
          && bins.rawHash === m.raw.sha256, 'snapshot evidence mismatch');
        if (identity.status === 'UNSUPPORTED_ENGINE_INPUT') throw Error('unsupported market identity');
        const base = [...new Set([...(identity.requiredAccounts ?? []), bins.bitmap,
          ...(bins.expected ?? []).map((x) => x.address)].filter(Boolean))].filter((a) => a !== pool);
        const marketReady = identity.status === 'IDENTITY_CHECKED_UNVERIFIED'
          && bins.status === 'BITMAP_COVERAGE_CHECKED_UNVERIFIED';
        if (base.length <= 99) marketHints = base;
        const positionReports = {};
        if (marketReady) {
          for (const address of positions) {
            try {
              const report = await wrapScriptErr('inspect-position.mjs',
                () => inspectPositionCapture({ capture: p, idl, position: address }));
              assert(report.slot === m.contextSlot && report.rawHash === m.raw.sha256
                && report.position === address, 'position evidence mismatch');
              if (Array.isArray(report.requiredAccounts)) positionHints.set(address, report.requiredAccounts);
              if (report.status === 'POSITION_CALCULATED_UNVERIFIED') positionReports[address] = report;
            } catch {}
          }
          fallback = { capture: relative(ROOT, p), slot: m.contextSlot, identity, bins, positionReports,
            dependencyPlan: { requested: required.length, marketAccounts: marketHints.length,
              deferred: plan().deferred, positionsMatched: Object.keys(positionReports).length } };
          if (Object.keys(positionReports).length === positions.length || !values.once) return fallback;
        }
        if (base.length > 99) throw Error('market snapshot exceeds one RPC request (' + base.length + ' accounts)');
        const next = plan().accounts;
        if (sameAccounts(next, required)) {
          if (marketReady) return fallback;
          throw Error('snapshot remains partial or unsupported');
        }
        if (marketReady && attempt === 4) return fallback;
        required = next;
      }
      if (fallback) return fallback;
      throw Error('snapshot discovery did not converge');
    };
    const position = async (address) => {
      const cs = state.streams.market;
      const common = streamHealth(cs, Date.now(), maxAge * 1000) === 'RECENT_UNVERIFIED' ? cs.evidence : null;
      const shared = common?.positionReports?.[address];
      if (shared?.status === 'POSITION_CALCULATED_UNVERIFIED') {
        return { capture: common.capture, slot: common.slot, report: shared,
          commonMarketCapture: true, commonReceivedAt: cs.receivedAt };
      }
      let required = [...new Set([address, ...(positionHints.get(address) ?? [])])].filter((a) => a !== pool);
      if (required.length > 99) required = [address];
      for (let attempt = 0; attempt < 3; attempt++) {
        const { p, m } = await accounts(required), report = await wrapScriptErr('inspect-position.mjs',
          () => inspectPositionCapture({ capture: p, idl, position: address }));
        assert(report.slot === m.contextSlot && report.rawHash === m.raw.sha256 && report.position === address,
          'position evidence mismatch');
        if (Array.isArray(report.requiredAccounts)) positionHints.set(address, report.requiredAccounts);
        if (report.status === 'POSITION_CALCULATED_UNVERIFIED') {
          return { capture: relative(ROOT, p), slot: m.contextSlot, report, commonMarketCapture: false };
        }
        const next = [...new Set([...required, ...(report.requiredAccounts ?? [])])];
        assert(next.length > required.length, 'position missing or unsupported');
        required = next;
      }
      throw Error('position discovery did not converge');
    };
    const history = async (address) => {
      assert(!stopping, 'service stopping');
      const oldHead = observedStream(state.streams['history:' + address]);
      const head = oldHead?.evidence?.repairCapture === true ? oldHead.evidence.recentHead : oldHead;
      const previous = state.history[address], turn = (previous?.repairTurn ?? 0) + 1;
      const plan = values.once ? { repair: false, before: null } : repairPlan(previous, turn);
      if (previous) state.history[address] = { ...previous, repairTurn: turn };
      const failRepair = (reason) => {
        if (plan.repair && previous) {
          state.history[address] = { ...state.history[address],
            repair: failedRepair(previous, plan, reason), repairTurn: turn };
        }
      };
      const knownSignatures = !plan.repair && previous?.headSignatures?.length
        ? new Set(previous.headSignatures.map((s) => s.signature)) : null;
      let out, p, m;
      try {
        out = await wrapScriptErr('capture-swaps.mjs', () => captureSwaps({ pool,
          position: address === pool ? null : address, pages: historyPages, limit: historyLimit,
          before: plan.before, provider, rootDir: ROOT, rpc: sharedHistoryRpc, rpcUrl: rpcEndpoint,
          knownSignatures, finalizedTxCache, finalizedBlockCache }));
        p = await capturePath(out.directory), m = await readManifest(p);
      } catch (e) {
        failRepair('CAPTURE_FAILED');
        throw e;
      }
      assert(m.pool === pool && m.indexAddress === address && m.position === (address === pool ? null : address)
        && m.commitment === 'finalized' && Array.isArray(m.signatures) && m.before === plan.before,
      'history identity mismatch');
      if (m.status === 'EMPTY_PAGE_OBSERVED_UNVERIFIED' && m.signatures.length === 0 && !m.gaps?.length) {
        return failRepair('EMPTY_PAGE'), { capture: relative(ROOT, p), historyStatus: 'EMPTY_OR_UNAVAILABLE',
          repairCapture: plan.repair, repair: state.history[address]?.repair ?? null, added: 0, overlap: 0 };
      }
      if (m.status !== 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' || m.gaps?.length) {
        return failRepair('CAPTURE_PARTIAL'), { capture: relative(ROOT, p), historyStatus: 'CAPTURE_PARTIAL',
          repairCapture: plan.repair, repair: state.history[address]?.repair ?? null,
          signatureCount: m.signatures.length, gapCount: m.gaps?.length ?? 0,
          gapReasons: [...new Set((m.gaps ?? []).map((g) => g.reason))].slice(0, 20), added: 0, overlap: 0 };
      }
      let decoded;
      try { decoded = await wrapScriptErr('inspect-swaps.mjs', () => inspectSwapsCapture({ capture: p, idl })); }
      catch (e) {
        failRepair('DECODE_FAILED');
        throw e;
      }
      assert(decoded.pool === pool && decoded.position === (address === pool ? null : address)
        && Array.isArray(decoded.transactions) && Array.isArray(decoded.gaps), 'history report mismatch');
      const emptyIndex = completeEmptyEventIndex(m, decoded);
      if ((decoded.status !== 'EVENTS_DECODED_UNVERIFIED' && !emptyIndex) || decoded.gaps.length) {
        return failRepair('DECODE_PARTIAL'), { capture: relative(ROOT, p), historyStatus: 'DECODE_PARTIAL',
          repairCapture: plan.repair, repair: state.history[address]?.repair ?? null, added: 0, overlap: 0, decoded };
      }
      const merged = mergeHistory(state.history[address], m.signatures.map((s) => ({
        signature: s.signature, slot: s.slot, capture: relative(ROOT, p) })), historyRetention);
      const repair = advanceRepair(previous, m.signatures, m, plan);
      const headSignatures = plan.repair ? previous?.headSignatures ?? null
        : m.signatures.map((x) => ({ signature: x.signature, slot: x.slot }));
      if (!plan.repair && previous?.headSignatures?.length
        && !previous.headSignatures.some((o) => m.signatures.some((n) => n.signature === o.signature))) {
        merged.gapObserved = true, merged.status = 'OVERLAP_MISSING';
      }
      const coverage = historyCoverage(merged, repair);
      state.history[address] = { ...merged, repair, repairTurn: turn, headSignatures, coverage };
      return { capture: relative(ROOT, p),
        ...(plan.repair && head?.evidence?.decoded?.status === 'EVENTS_DECODED_UNVERIFIED' ? { recentHead: {
          status: head.status, receivedAt: head.receivedAt, evidence: { capture: head.evidence.capture,
            historyStatus: head.evidence.historyStatus, repairCapture: false,
            decoded: head.evidence.decoded } } } : {}),
        historyStatus: emptyIndex ? 'DECODE_PARTIAL' : coverage, historyGapObserved: merged.gapObserved,
        historyComplete: false, added: merged.added, overlap: merged.overlap, repair,
        repairCapture: plan.repair, decoded };
    };
    const reference = async () => {
      assert(cfg.autoReferenceDiscovery !== false || references.length >= 1, 'REFERENCES_NOT_CONFIGURED');
      let ms;
      try { ms = extractMarket(state); }
      catch { throw Error('REFERENCE_WAITING_FOR_MARKET'); }
      assert(Date.now() - ms.receivedAt <= maxAge * 1000, 'REFERENCE_TARGET_MARKET_STALE');
      let refs = references;
      if (!refs.length) {
        if (!referenceDiscovery || referenceDiscovery.mint !== ms.mintX
          || Date.now() - referenceDiscovery.at >= 300000) {
          referenceDiscovery = { mint: ms.mintX, at: Date.now(), pools: await getSamePairReferences(ms) };
        }
        refs = referenceDiscovery.pools;
      }
      assert(refs.length >= 1, 'OPTIONAL_REFERENCE_POOLS_UNAVAILABLE');
      const probes = referenceProbeSizes(ms, cfg);
      const r = await run('research/live/capture-references.mjs', ['--pool', pool, '--provider', provider,
        ...refs.flatMap((a) => ['--reference', a]), '--probe-sol-raw', probes.buyRaw,
        ...probes.sellRaw.flatMap((a) => ['--sell-raw', a])]);
      const p = await capturePath(r.report.directory), m = await readManifest(p);
      assert(m.pool === pool && m.mint === ms.mintX && m.decimals === ms.decimalsX
        && m.status === 'REFERENCE_EVIDENCE_UNVERIFIED', 'METEORA_REFERENCE_IDENTITY_OR_PARTIAL');
      return { capture: relative(ROOT, p), report: m, manifestHash: sha(await readFile(join(p, 'manifest.json'))) };
    };
    const writeState = serializedWriter(async (data) => {
      const tmp = stateFile + '.tmp';
      await writeFile(tmp, data, { mode: 0o600 }), await rename(tmp, stateFile);
    });
    const persist = async () => {
      const data = JSON.stringify(state) + '\n';
      assert(Buffer.byteLength(data) <= 64 * 1024 * 1024, 'state exceeds size cap');
      await writeState(data);
    };
    const collect = async (name, fn) => {
      const startedAt = Date.now(), before = state.streams[name];
      const superseded = () => name.startsWith('position:') && state.streams[name] !== before
        && state.streams[name]?.status === 'CAPTURED_UNVERIFIED'
        && state.streams[name].evidence?.commonMarketCapture === true;
      try {
        const evidence = await fn();
        if (superseded()) return;
        const partial = ['OVERLAP_MISSING', 'BACKFILL_PENDING', 'UNRESOLVED_GAP', 'DECODE_PARTIAL',
          'EMPTY_OR_UNAVAILABLE', 'CAPTURE_PARTIAL'].includes(evidence.historyStatus)
          || (evidence.decoded && evidence.decoded.status !== 'EVENTS_DECODED_UNVERIFIED');
        state.streams[name] = { status: partial ? 'PARTIAL' : 'CAPTURED_UNVERIFIED', startedAt,
          receivedAt: evidence.commonMarketCapture === true
            ? Math.min(startedAt, evidence.commonReceivedAt) : startedAt, completedAt: Date.now(), evidence };
      } catch (e) {
        if (superseded()) return;
        const reason = classifyErrorReason(e, 'CAPTURE_OR_VALIDATION_FAILED');
        const detail = sanitizeDiagnosticDetail([e?.message, e?.stderrHint].filter(Boolean).join(' | '));
        const failedScript = typeof e?.script === 'string' ? e.script : null;
        state.streams[name] = { status: 'BLOCKED', startedAt, receivedAt: Date.now(), reason, detail, failedScript,
          previousEvidence: state.streams[name]?.evidence ?? state.streams[name]?.previousEvidence ?? null };
        diagnosticLog({ component: 'COLLECTOR', pool, event: 'STREAM_CAPTURE', status: 'BLOCKED', reason,
          stream: name, script: failedScript, durationMs: Date.now() - startedAt, detail });
      }
      if (name === 'market' && state.streams.market.status === 'CAPTURED_UNVERIFIED') {
        const m = state.streams.market;
        for (const [address, report] of Object.entries(m.evidence.positionReports ?? {})) {
          if (report.status !== 'POSITION_CALCULATED_UNVERIFIED') continue;
          state.streams['position:' + address] = { status: 'CAPTURED_UNVERIFIED', startedAt, receivedAt: m.receivedAt,
            completedAt: Date.now(), evidence: { capture: m.evidence.capture, slot: m.evidence.slot, report,
              commonMarketCapture: true, commonReceivedAt: m.receivedAt } };
        }
      }
      const cur = state.streams[name];
      console.log(JSON.stringify({ pool, sequence: state.sequence, stream: name, status: cur.status,
        ...(cur.status === 'BLOCKED' ? { reason: cur.reason, failedScript: cur.failedScript, detail: cur.detail } : {}),
        at: new Date().toISOString() }));
      await persist();
    };
    const pruneStreams = () => {
      const wanted = new Set(['market', ...positions.map((a) => 'position:' + a), 'history:' + pool,
        ...positions.map((a) => 'history:' + a), 'references']);
      for (const k of Object.keys(state.streams)) if (!wanted.has(k)) delete state.streams[k];
      for (const a of Object.keys(state.history)) if (![pool, ...positions].includes(a)) delete state.history[a];
    };
    const cycle = async () => {
      state.sequence++, state.cycleStartedAt = Date.now(), state.cycleCompletedAt = null;
      if (marketOnly) {
        state.streams = { market: pendingStream(state.streams.market, Date.now()) }, state.history = {};
        await persist(), await collect('market', market);
        return state.cycleCompletedAt = Date.now(), void (await persist());
      }
      pruneStreams();
      const batch = historyBatch([pool, ...positions], historyCursor, values.once === true);
      historyCursor = batch.nextCursor, state.historyCursor = historyCursor;
      for (const name of ['market', ...positions.map((a) => 'position:' + a), 'references',
        ...batch.addresses.map((a) => 'history:' + a)]) {
        state.streams[name] = pendingStream(state.streams[name], Date.now());
      }
      await persist(), await collect('market', market);
      for (const a of positions) { if (stopping) break; await collect('position:' + a, () => position(a)); }
      if (!stopping) await collect('references', reference);
      for (const a of batch.addresses) { if (stopping) break; await collect('history:' + a, () => history(a)); }
      state.cycleCompletedAt = Date.now(), await persist();
    };
    const refreshLane = async (name, fn) => {
      if (stopping) return;
      const old = state.streams[name];
      state.streams[name] = name === 'market' && streamHealth(old, Date.now(), maxAge * 1000) === 'RECENT_UNVERIFIED'
        ? { ...old, refreshing: true, refreshStartedAt: Date.now() } : pendingStream(old, Date.now());
      await persist();
      if (!stopping) await collect(name, fn);
    };
    const positionTick = async () => {
      for (const a of positions) {
        if (stopping) break;
        const m = state.streams.market, p = state.streams['position:' + a];
        if (streamHealth(m, Date.now(), maxAge * 1000) === 'RECENT_UNVERIFIED'
          && streamHealth(p, Date.now(), maxAge * 1000) === 'RECENT_UNVERIFIED'
          && p.evidence?.commonMarketCapture === true && p.evidence.slot === m.evidence.slot
          && p.evidence.report.rawHash === m.evidence.identity.rawHash) continue;
        await refreshLane('position:' + a, () => position(a));
      }
    };
    const publicState = () => {
      const now = Date.now();
      return { ...state, decisionReady: false,
        streamHealth: Object.fromEntries(Object.entries(state.streams).map(
          ([k, v]) => [k, streamHealth(v, now, maxAge * 1000)])),
        streamDiagnostics: Object.fromEntries(Object.entries(state.streams)
          .filter(([, v]) => v?.status === 'BLOCKED' || v?.status === 'PARTIAL')
          .map(([k, v]) => [k, { status: v.status, reason: v.reason ?? v.evidence?.historyStatus ?? null,
            failedScript: v.failedScript ?? null, detail: v.detail ?? null, receivedAt: v.receivedAt ?? null }])),
        freshnessBasis: 'CONSERVATIVE_LOCAL_COLLECTION_START; CHAIN FRESHNESS UNVERIFIED' };
    };
    await persist();
    if (!values.once) {
      const port = Number(values.port);
      assert(intIn(port, 1024, 65535), 'invalid port');
      server = createServer((req, res) => {
        if (req.headers.host !== '127.0.0.1:' + port || req.headers.origin) {
          return res.writeHead(403), void res.end('{}');
        }
        res.setHeader('Cache-Control', 'no-store'), res.setHeader('Content-Type', 'application/json');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.method !== 'GET' || !['/health', '/api/state'].includes(req.url)) {
          return res.writeHead(404), void res.end('{}');
        }
        const p = publicState();
        res.end(JSON.stringify(req.url === '/health' ? { pool, sequence: p.sequence, decisionReady: false,
          streamHealth: p.streamHealth, streamDiagnostics: p.streamDiagnostics } : p));
      });
      Object.assign(server, { requestTimeout: 10000, headersTimeout: 5000,
        keepAliveTimeout: 2000, maxConnections: 16 });
      await new Promise((ok, fail) => (server.once('error', fail), server.listen(port, '127.0.0.1', ok)));
      console.log('Read-only state API: http://127.0.0.1:' + port);
    }
    const stop = () => {
      stopping = true, controller.abort();
      for (const ch of children) ch.kill('SIGKILL');
      server?.close();
    };
    process.once('SIGINT', stop), process.once('SIGTERM', stop);
    if (values.once) { if (!stopping) await cycle(); }
    else {
      pruneStreams();
      const lanes = [
        { name: 'market', intervalMs: interval * 1000, run: async () => {
          state.sequence++, state.cycleStartedAt = Date.now(), state.cycleCompletedAt = null;
          await refreshLane('market', market);
          state.cycleCompletedAt = Date.now(), await persist();
        } },
        { name: 'history', intervalMs: historySeconds * 1000, run: async () => {
          const batch = historyBatch([pool, ...positions], historyCursor);
          historyCursor = batch.nextCursor, state.historyCursor = historyCursor;
          await refreshLane('history:' + batch.addresses[0], () => history(batch.addresses[0]));
        } },
      ];
      if (positions.length) lanes.push({ name: 'positions', intervalMs: positionSeconds * 1000, run: positionTick });
      if (references.length >= 1 || cfg.autoReferenceDiscovery !== false) {
        lanes.push({ name: 'references', intervalMs: referenceSeconds * 1000,
          run: () => refreshLane('references', reference) });
      } else state.streams.references = { status: 'BLOCKED', reason: 'REFERENCES_NOT_CONFIGURED' };
      await persist(), await runCollectorLanes(lanes, controller, { onFatal: stop });
    }
    if (stopping && !values.once) {
      for (const [k, v] of Object.entries(state.streams)) state.streams[k] = {
        status: 'BLOCKED', reason: 'SERVICE_STOPPED', previousEvidence: v.evidence ?? v.previousEvidence ?? null };
      await persist();
    }
    if (values.once && Object.values(state.streams).some((s) => s.status !== 'CAPTURED_UNVERIFIED')) {
      process.exitCode = 1;
    }
  } finally {
    if (server) server.closeAllConnections(), await new Promise((r) => server.close(() => r()));
    await lock.close();
    try { await unlink(lockPath); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
export async function simulateLocalOpen({ endpoint, genesis, msg, messageHash, market, cfg, coder, program,
  addresses, low, high, allocation, funding, capturedAccounts }) {
  const url = new URL(endpoint);
  assert(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && funding.status === 'CAP_BUDGET_DIAGNOSTIC_ONLY', 'LOCAL_RPC_OR_FUNDING_BLOCKED');
  const message = Buffer.from(msg.serialize()), unsigned = new VersionedTransaction(msg);
  assert(sha(message) === messageHash && unsigned.signatures.every((s) => s.every((v) => v === 0)),
    'SIM_MESSAGE_INVALID');
  const bytes = Buffer.from(unsigned.serialize()), calls = [];
  assert(bytes.length <= 1232, 'SIM_PACKET_LIMIT');
  const rpc = async (method, params) => {
    const request = { jsonrpc: '2.0', id: calls.length + 1, method, params }, entry = { request,
      startedAt: Date.now() };
    calls.push(entry);
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request), signal: AbortSignal.timeout(15000), redirect: 'error' });
    assert(r.ok, 'SIM_RPC_HTTP_FAILURE');
    const text = await r.text();
    assert(text.length <= 4 * 1024 * 1024, 'SIM_RPC_RESPONSE_TOO_LARGE');
    entry.body = text, entry.receivedAt = Date.now();
    const p = JSON.parse(text);
    return assert(p.id === request.id && p.jsonrpc === '2.0' && !p.error, 'SIM_RPC_ERROR'), p.result;
  };
  const acct = (v) => {
    const d = decodeAcct(v, 'SIM_ACCOUNT_INVALID');
    return d ? { ...d, lamports: lam(d.lamports, 'SIM_RPC_INTEGER_UNSAFE') } : null;
  };
  const ident = (a) => (a === null ? null : [a.owner.toBase58(), a.lamports, a.executable, sha(a.data)]);
  try {
    assert((await rpc('getGenesisHash', [])) === genesis, 'SIM_GENESIS_MISMATCH');
    const names = addresses.map((a) => a.toBase58());
    assert(names.length === 11 && new Set(names).size === 11, 'SIM_ACCOUNT_SCOPE_INVALID');
    const opts = { encoding: 'base64', commitment: 'confirmed', minContextSlot: market.slot };
    const first = await rpc('getMultipleAccounts', [names, opts]);
    assert(first.context.slot >= market.slot && first.value.length === 11, 'SIM_PRE_CONTEXT_INVALID');
    const pre = first.value.map(acct);
    for (const i of [2, 3, 4, 5, 6, 9, 10]) {
      const old = capturedAccounts.get(names[i]);
      assert(old && pre[i] && old.owner.equals(pre[i].owner) && old.data.equals(pre[i].data),
        'SIM_CAPTURE_STATE_CHANGED');
    }
    const fee = await rpc('getFeeForMessage', [message.toString('base64'),
      { commitment: 'confirmed', minContextSlot: first.context.slot }]);
    assert(fee.context.slot >= first.context.slot
      && String(lam(fee.value, 'SIM_RPC_INTEGER_UNSAFE')) === funding.fee.feeLamportsRaw, 'SIM_FEE_CHANGED');
    const sim = await rpc('simulateTransaction', [bytes.toString('base64'), { encoding: 'base64',
      commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false, minContextSlot: fee.context.slot,
      accounts: { encoding: 'base64', addresses: names } }]);
    assert(sim.context.slot >= fee.context.slot, 'SIM_CONTEXT_TOO_OLD');
    const last = await rpc('getMultipleAccounts', [names, { ...opts, minContextSlot: sim.context.slot }]);
    assert(last.context.slot === sim.context.slot && first.context.slot === fee.context.slot
      && fee.context.slot === sim.context.slot && last.value.length === 11
      && JSON.stringify(pre.map(ident)) === JSON.stringify(last.value.map(acct).map(ident)),
    'SIM_BASE_STATE_CHANGED');
    if (sim.value.err !== null) {
      return { result: { status: 'SIMULATION_PROGRAM_ERROR', decisionReady: false, executionReady: false,
        signingAvailable: false, error: sim.value.err, slot: sim.context.slot,
        unitsConsumed: sim.value.unitsConsumed ?? null }, calls };
    }
    assert(Array.isArray(sim.value.accounts) && sim.value.accounts.length === 11, 'SIM_POST_ACCOUNTS_MISSING');
    const post = sim.value.accounts.map(acct), [w, p, lp, mx, my, rx, ry, tx, ty, bl, bu] = addresses;
    assert(pre[1] === null && post[1] && post[1].owner.equals(program) && !post[1].executable
      && pre[0].owner.equals(SystemProgram.programId) && !pre[0].data.length && !post[0].data.length,
    'SIM_POSITION_OR_WALLET_INVALID');
    for (const i of [0, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      assert(pre[i] && post[i] && pre[i].owner.equals(post[i].owner)
        && pre[i].executable === post[i].executable, 'SIM_ACCOUNT_OWNER_CHANGED');
    }
    for (const i of [3, 4]) assert(JSON.stringify(ident(pre[i])) === JSON.stringify(ident(post[i])),
      'SIM_MINT_CHANGED');
    for (const i of [2, 5, 6, 7, 8, 9, 10]) assert(pre[i].lamports === post[i].lamports, 'SIM_RENT_CHANGED');
    const tok = (a, i, o, m) => {
      const t = unpackAccount(addresses[i], a[i], TOKEN_PROGRAM_ID);
      assert(t.owner.equals(o) && t.mint.equals(m) && t.isInitialized && !t.isFrozen
        && !t.delegate && !t.closeAuthority, 'SIM_TOKEN_IDENTITY_CHANGED');
      return uStr(t.amount, 64, 'SIM_RAW_INVALID');
    };
    const bal = (a) => ({ nativeRaw: String(a[0].lamports), memeRaw: tok(a, 7, w, mx), wsolRaw: tok(a, 8, w, my),
      vaultXRaw: tok(a, 5, lp, mx), vaultYRaw: tok(a, 6, lp, my), positionRentRaw: String(a[1]?.lamports ?? 0) });
    const pos = coder.decode('PositionV2', post[1].data), a0 = coder.decode('LbPair', pre[2].data);
    const a1 = coder.decode('LbPair', post[2].data);
    assert(new PublicKey(pos.owner).equals(w) && new PublicKey(pos.lb_pair).equals(lp)
      && pos.lower_bin_id === allocation.lowerBinId && pos.upper_bin_id === allocation.upperBinId
      && pos.liquidity_shares?.length >= allocation.rangeWidth, 'SIM_POSITION_IDENTITY_INVALID');
    assert(a0.active_id === market.activeId && a1.active_id === market.activeId
      && a0.bin_step === market.binStep && a1.bin_step === market.binStep, 'SIM_ACTIVE_GRID_CHANGED');
    const bins = [];
    for (const [i, index] of [[9, low], [10, high]]) {
      const b = coder.decode('BinArray', pre[i].data), a = coder.decode('BinArray', post[i].data);
      assert(b.version === 3 && a.version === 3 && b.index.toString() === index.toString()
        && a.index.toString() === index.toString() && new PublicKey(b.lb_pair).equals(lp)
        && new PublicKey(a.lb_pair).equals(lp) && b.bins.length === 70 && a.bins.length === 70, 'SIM_ARRAY_INVALID');
      for (let j = 0; j < 70; j++) {
        const id = Number(index.toString()) * 70 + j, old = b.bins[j], next = a.bins[j];
        const off = id - pos.lower_bin_id;
        bins.push({ binId: id, beforeX: uStr(old.amount_x, 64, 'SIM_RAW_INVALID'),
          beforeY: uStr(old.amount_y, 64, 'SIM_RAW_INVALID'), afterX: uStr(next.amount_x, 64, 'SIM_RAW_INVALID'),
          afterY: uStr(next.amount_y, 64, 'SIM_RAW_INVALID'), beforeSupply: uStr(old.liquidity_supply, 128),
          supply: uStr(next.liquidity_supply, 128), version: Number(b.version), priceQ64Raw: uStr(old.price, 128),
          openOrderAmountRaw: old.open_order_amount == null ? null : uStr(old.open_order_amount),
          totalProcessingOrderAmountRaw: old.total_processing_order_amount == null ? null
            : uStr(old.total_processing_order_amount),
          processedOrderRemainingAmountRaw: old.processed_order_remaining_amount == null ? null
            : uStr(old.processed_order_remaining_amount),
          share: off >= 0 && off < allocation.rangeWidth ? uStr(pos.liquidity_shares[off], 128) : '0' });
      }
    }
    const result = reconcileOpenSimulation({ before: bal(pre), after: bal(post), bins,
      expected: { amountXRaw: allocation.totalMemeRaw, amountYRaw: allocation.totalSolRaw, rows: allocation.rows },
      feeRaw: String(fee.value), rentCapRaw: funding.rentCapRaw, reserveRaw: funding.fee.minReserveRaw,
      maxAmountErrorBps: cfg.maxAmountErrorBps });
    const paperCalibration = cfg.paperCalibration ? calibratePaperOpening({ simulation: result, bins,
      activeId: market.activeId, tolerance: cfg.paperCalibration, declaredCostRaw: allocation.modelCostReserveRaw })
      : { status: 'NOT_REQUESTED', calibrated: false, protocolExact: false, pnlReady: false, executionReady: false };
    return { result: { ...result, paperCalibration, slot: sim.context.slot,
      unitsConsumed: sim.value.unitsConsumed ?? null, messageHash, positionDataLength: post[1].data.length,
      signatureVerification: false, blockhashReplaced: false,
      limitations: [...result.limitations, 'Same reported RPC slot and stable prestate.'] }, calls };
  } catch (e) {
    return { result: { status: 'SIMULATION_BLOCKED', reason: errorCode(e, 'SIMULATION_VALIDATION_FAILED'),
      decisionReady: false, executionReady: false, signingAvailable: false }, calls };
  }
}
export async function runReconcilePosition(v) {
  const run = promisify(execFile), script = (n) => fileURLToPath(new URL(n, import.meta.url));
  const TOKEN = TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022 = TOKEN_2022_PROGRAM_ID.toBase58();
  const KIND = { PositionCreate: 'CREATE', PositionClose: 'CLOSE', AddLiquidity: 'ADD',
    RemoveLiquidity: 'REMOVE', ClaimFee: 'CLAIM' };
  const CALL = { initialize_position: 'CREATE', close_position: 'CLOSE', add_liquidity_by_weight: 'ADD',
    add_liquidity_one_side: 'ADD', remove_liquidity: 'REMOVE', claim_fee: 'CLAIM' };
  const inspect = async (n, args) => {
    try { return JSON.parse((await run(process.execPath, [script(n), ...args],
      { maxBuffer: 32 * 1024 * 1024, timeout: 120000 })).stdout); }
    catch (e) {
      if (e.stdout) try { return JSON.parse(e.stdout); } catch {}
      throw Error('UPSTREAM_INSPECTION_FAILED');
    }
  };
  assert(v.capture?.length && v.capture.length <= 20 && v['pool-capture'] && v.idl, 'CAPTURE_INPUT_REQUIRED');
  const owner = key(v.owner), position = key(v.position), idlBytes = await readFile(v.idl);
  assert(owner === v.owner && position === v.position && blob(idlBytes) === IDL_BLOB, 'PINNED_IDL_MISMATCH');
  const idl = JSON.parse(idlBytes), defs = new Map(idl.instructions.map((i) => [
    Buffer.from(i.discriminator).toString('hex'), i]));
  const ident = await inspect('inspect-pool.mjs', ['--capture', v['pool-capture'], '--idl', v.idl]);
  assert(ident.status === 'IDENTITY_CHECKED_UNVERIFIED' && ident.sdkCommit === SDK_COMMIT
    && ident.idlBlob === IDL_BLOB, 'POOL_IDENTITY_REQUIRED');
  const { pool, mintX, mintY, vaultX, vaultY, sides } = ident;
  assert(sides?.length === 2 && sides.every(paperTokenSupported), 'POOL_TOKEN_PROGRAM_UNSUPPORTED');
  assert(new Set([owner, position, pool, mintX, mintY, vaultX, vaultY]).size === 7, 'IDENTITY_COLLISION');
  const progXStr = sides[0].tokenProgram ?? TOKEN, progYStr = sides[1].tokenProgram ?? TOKEN;
  assert([TOKEN, TOKEN_2022].includes(progXStr) && [TOKEN, TOKEN_2022].includes(progYStr),
    'POOL_TOKEN_PROGRAM_UNSUPPORTED');
  const decX = sides[0].decimals, decY = sides[1].decimals;
  const ax = getAssociatedTokenAddressSync(new PublicKey(mintX), new PublicKey(owner), false,
    new PublicKey(progXStr)).toBase58();
  const ay = getAssociatedTokenAddressSync(new PublicKey(mintY), new PublicKey(owner), false,
    new PublicKey(progYStr)).toBase58();
  const observations = [], sources = [], archiveGaps = [];
  for (const dir of v.capture) {
    const mb = await readFile(join(dir, 'manifest.json')), m = JSON.parse(mb);
    assert(m.schemaVersion === 1 && m.pool === pool && m.position === position && m.indexAddress === position
      && m.commitment === 'finalized' && Array.isArray(m.files) && Array.isArray(m.signatures),
    'POSITION_CAPTURE_MISMATCH');
    const decoded = await inspect('inspect-swaps.mjs', ['--capture', dir, '--idl', v.idl]);
    assert(decoded.pool === pool && decoded.position === position && Array.isArray(decoded.transactions)
      && Array.isArray(decoded.positionEvents), 'DECODED_HISTORY_MISMATCH');
    sources.push({ directory: dir, manifestHash: sha(mb), status: m.status, stopReason: m.stopReason,
      signatureCount: m.signatures.length });
    for (const g of decoded.gaps ?? []) archiveGaps.push({ directory: dir, ...g });
    const files = new Map(m.files.map((f) => [f.file, f]));
    assert(files.size === m.files.length, 'DUPLICATE_ARCHIVE_FILE');
    for (const s of m.signatures) {
      let slot = s.slot, txIndex = null;
      try {
        assert(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s.signature) && Number.isSafeInteger(slot), 'INVALID_SIGNATURE');
        const filename = 'tx-' + s.signature + '.json', f = files.get(filename);
        assert(f?.method === 'getTransaction' && f.params?.[0] === s.signature
          && f.params?.[1]?.commitment === 'finalized', 'TRANSACTION_REQUEST_MISMATCH');
        const b = await readFile(join(dir, filename)), env = JSON.parse(b), tx = env.result;
        assert(sha(b) === f.sha256 && env.jsonrpc === '2.0' && env.id === f.requestId && !env.error && tx?.slot === slot
          && tx.transaction?.signatures?.[0] === s.signature && tx.meta, 'TRANSACTION_IDENTITY_MISMATCH');
        const rec = decoded.transactions.find((t) => t.signature === s.signature);
        assert(rec && rec.slot === slot && Number.isSafeInteger(rec.txIndex)
          && rec.success === (tx.meta.err === null), 'DECODED_TRANSACTION_MISSING');
        txIndex = rec.txIndex;
        assert(!(decoded.gaps ?? []).some((g) => g.signature === s.signature || (g.slot === slot && !g.signature)),
          'TRANSACTION_EVIDENCE_GAP');
        const { meta, msg, keys } = resolveReadMessage(tx), sigCount = msg.header.numRequiredSignatures;
        assert(keys.every((k) => key(k) === k) && new Set(keys).size === keys.length && keys[0] === owner
          && keys.includes(position) && intIn(sigCount, 1, 2)
          && keys.slice(0, sigCount).every((k) => k === owner || k === position), 'OWNER_SIGNER_SCOPE_UNSUPPORTED');
        const calls = [];
        for (const [index, ix] of msg.instructions.entries()) {
          const program = keys[ix.programIdIndex];
          assert(Array.isArray(ix.accounts) && ix.accounts.every((i) => Number.isInteger(i) && keys[i]),
            'INSTRUCTION_ACCOUNT_INVALID');
          if (program === COMPUTE) {
            assert(!ix.accounts.length, 'COMPUTE_SCOPE_INVALID');
            continue;
          }
          assert(program === DLMM, 'UNSUPPORTED_OUTER_PROGRAM');
          const data = Buffer.from(bs58.decode(ix.data));
          const def = defs.get(data.subarray(0, 8).toString('hex')), kind = CALL[def?.name];
          assert(kind && def.accounts.length === ix.accounts.length, 'UNSUPPORTED_DLMM_CALL');
          const roles = Object.fromEntries(def.accounts.map((a, i) => [a.name, keys[ix.accounts[i]]]));
          assert(roles.position === position && roles.lb_pair === pool, 'POSITION_OR_POOL_ROLE_MISMATCH');
          assert(kind === 'CREATE' ? roles.owner === owner && roles.payer === owner : roles.sender === owner,
            'ACTOR_ROLE_MISMATCH');
          if (kind === 'CLOSE') assert(roles.rent_receiver === owner, 'RENT_RECEIVER_MISMATCH');
          if (kind === 'ADD' && def.name === 'add_liquidity_one_side') {
            const xS = roles.user_token === ax && roles.reserve === vaultX && roles.token_mint === mintX
              && roles.token_program === progXStr;
            const yS = roles.user_token === ay && roles.reserve === vaultY && roles.token_mint === mintY
              && roles.token_program === progYStr;
            assert(xS || yS, 'TOKEN_ROLE_MISMATCH');
          } else if (['ADD', 'REMOVE', 'CLAIM'].includes(kind)) {
            const progOk = kind === 'CLAIM' ? roles.token_program === progXStr && progXStr === progYStr
              : roles.token_x_program === progXStr && roles.token_y_program === progYStr;
            assert(roles.user_token_x === ax && roles.user_token_y === ay && roles.reserve_x === vaultX
              && roles.reserve_y === vaultY && roles.token_x_mint === mintX && roles.token_y_mint === mintY
              && progOk, 'TOKEN_ROLE_MISMATCH');
          }
          calls.push({ index, kind });
        }
        assert(calls.length > 0 && calls.length <= 2 && new Set(calls.map((x) => x.kind)).size === calls.length,
          'COMPOSITE_CALL_UNSUPPORTED');
        const events = decoded.positionEvents.filter((e) => e.signature === s.signature).map((e) => {
          const kind = KIND[e.event];
          assert(kind && e.actor === owner && e.source === 'CPI'
            && calls.some((c) => c.kind === kind && c.index === e.outerIndex), 'EVENT_SCOPE_UNSUPPORTED');
          return { kind, amountXRaw: e.amountXRaw ?? e.feeXRaw ?? '0', amountYRaw: e.amountYRaw ?? e.feeYRaw ?? '0' };
        });
        const success = meta.err === null;
        if (success) assert(events.length === calls.length
          && calls.every((c) => events.filter((e) => e.kind === c.kind).length === 1), 'LIFECYCLE_CALL_EVENT_MISMATCH');
        else assert(!events.length, 'FAILED_EVENT_UNEXPECTED');
        const pre = meta.preTokenBalances, post = meta.postTokenBalances;
        assert(Array.isArray(pre) && Array.isArray(post) && meta.preBalances?.length === keys.length
          && meta.postBalances?.length === keys.length, 'BALANCE_EVIDENCE_MISSING');
        const mapBal = (rows) => new Map(rows.map((r) => (assert(Number.isInteger(r.accountIndex)
          && keys[r.accountIndex], 'TOKEN_BALANCE_INVALID'), [r.accountIndex, r])));
        const pm = mapBal(pre), qm = mapBal(post);
        assert(pm.size === pre.length && qm.size === post.length, 'TOKEN_BALANCE_DUPLICATE');
        const pairBal = (address, mint, authority, decimals, programId) => {
          const i = keys.indexOf(address);
          if (i < 0) return { pre: '0', post: '0' };
          const a = pm.get(i), b = qm.get(i);
          assert(a && b && [a, b].every((r) => r.mint === mint && r.owner === authority
            && r.programId === programId && r.uiTokenAmount?.decimals === decimals), 'TOKEN_BALANCE_IDENTITY_MISMATCH');
          return { pre: rawStr(a.uiTokenAmount.amount, 64, 'TOKEN_AMOUNT_INVALID'),
            post: rawStr(b.uiTokenAmount.amount, 64, 'TOKEN_AMOUNT_INVALID') };
        };
        const walletX = pairBal(ax, mintX, owner, decX, progXStr), walletY = pairBal(ay, mintY, owner, decY, progYStr);
        const poolX = pairBal(vaultX, mintX, pool, decX, progXStr);
        const poolY = pairBal(vaultY, mintY, pool, decY, progYStr);
        const permitted = new Set([ax, ay, vaultX, vaultY]);
        let otherTokenBalancesUnchanged = true;
        for (const i of new Set([...pm.keys(), ...qm.keys()])) if (!permitted.has(keys[i])) {
          const a = pm.get(i), b = qm.get(i);
          if (!a || !b || a.owner !== b.owner || a.programId !== b.programId || a.mint !== b.mint
            || a.uiTokenAmount?.amount !== b.uiTokenAmount?.amount) otherTokenBalancesUnchanged = false;
        }
        const posIndex = keys.indexOf(position);
        const otherLamportsUnchanged = keys.every(
          (_, i) => i === 0 || i === posIndex || lam(meta.preBalances[i]) === lam(meta.postBalances[i]));
        const result = reconcilePositionTransaction({ source: 'FINALIZED_RPC_CAPTURE', scopeValidated: true,
          signature: s.signature, slot, txIndex, blockTime: tx.blockTime, success, events,
          feeRaw: String(lam(meta.fee)), preWalletLamports: meta.preBalances[0],
          postWalletLamports: meta.postBalances[0], prePositionLamports: meta.preBalances[posIndex],
          postPositionLamports: meta.postBalances[posIndex], walletX, walletY, vaultX: poolX, vaultY: poolY,
          otherLamportsUnchanged, otherTokenBalancesUnchanged });
        observations.push({ ...result, transactionHash: sha(JSON.stringify(tx)) });
      } catch (e) { observations.push({ status: 'BLOCKED', signature: s.signature, slot, txIndex,
        reason: /^[A-Z0-9_]+$/.test(e.message) ? e.message : 'ARCHIVE_TRANSACTION_RECONCILIATION_FAILED' }); }
    }
  }
  const ledger = assembleLedger({ pool, position, owner, mintX, mintY, observations });
  const result = { ...ledger, status: archiveGaps.length ? 'PARTIAL_LEDGER' : ledger.status, archiveGaps, sources,
    identityCapture: { slot: ident.slot, rawHash: ident.rawHash }, decimalsX: decX, decimalsY: decY,
    sdkCommit: SDK_COMMIT, idlBlob: IDL_BLOB, limitations: [...ledger.limitations,
      'Only narrow direct lifecycle calls with CPI events and aggregate wallet/vault deltas.'] };
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'PARTIAL_LEDGER') process.exitCode = 1;
}
export async function runCli(argv = process.argv.slice(2)) {
  const ROOT = fileURLToPath(new URL('../../', import.meta.url)), DATA = join(ROOT, 'data');
  const io = createTerminalRuntime({ ROOT, DATA });
  const readData = async (p, n) => io.boundedRead(await io.safeDataPath(p), n);
  const readJson = async (p, n = 8 * 1024 * 1024) => JSON.parse(await readData(p, n));
  const flags = (args, spec) => parseArgs({ args, options: Object.fromEntries(
    Object.entries(spec).map(([k, d]) => [k, typeof d === 'string' ? { type: d } : d])) }).values;
  const saveHashedJson = async (subdir, obj) => {
    const dir = join(DATA, subdir), body = JSON.stringify(obj), path = join(dir, sha(body) + '.json');
    return await mkdir(dir, { recursive: true, mode: 0o700 }), await writePrivate(path, body), relative(ROOT, path);
  };
  const archiveInventory = async (data = DATA, { maxEntries = 50000, maxMs = 10000,
    warningBytes = 5 * 1024 ** 3 } = {}) => {
    const roots = ['raw', 'research-snapshots', 'research-candidates', 'research-runs', 'position-observations',
      'position-accounting', 'feature-series', 'research-catalog', 'position-ledger-index', 'paper', 'paper-captures',
      'paper-intervals', 'paper-fees', 'paper-shares', 'paper-snapshot-runs', 'paper-auto', 'live', 'live-preview'];
    const start = Date.now(), groups = [];
    let scanned = 0, bytes = 0, truncated = false;
    for (const name of roots) {
      const group = { name, files: 0, bytes: 0, symlinksSkipped: 0, errors: 0, oldestMtime: null };
      groups.push(group);
      const stack = [join(data, name)];
      while (stack.length) {
        if (scanned >= maxEntries || Date.now() - start >= maxMs) {
          truncated = true;
          break;
        }
        const p = stack.pop();
        let st;
        try { st = await lstat(p); }
        catch (e) {
          if (e.code !== 'ENOENT') group.errors++;
          continue;
        }
        scanned++;
        if (st.isSymbolicLink()) {
          group.symlinksSkipped++;
          continue;
        }
        if (st.isFile()) {
          group.files++, group.bytes += st.size, bytes += st.size;
          group.oldestMtime = group.oldestMtime === null ? st.mtimeMs : Math.min(group.oldestMtime, st.mtimeMs);
          continue;
        }
        if (!st.isDirectory()) continue;
        try {
          for await (const e of await opendir(p)) {
            if (scanned + stack.length >= maxEntries || Date.now() - start >= maxMs) {
              truncated = true;
              break;
            }
            stack.push(join(p, e.name));
          }
        } catch { group.errors++; }
      }
      if (truncated) break;
    }
    return { scope: 'READ_ONLY_ARCHIVE_INVENTORY', scanned, bytes, groups, truncated,
      warning: bytes >= warningBytes ? 'ARCHIVE_SIZE_WARNING' : truncated ? 'INVENTORY_PARTIAL' : 'BELOW_WARNING',
      deletionPerformed: false, historyComplete: false };
  };
  const cmds = {
    'archive-audit': async () => console.log(JSON.stringify(await archiveInventory(), null, 2)),
    'audit-message': async (a) => {
      const v = flags(a, { input: 'string', idl: 'string' });
      assert(v.input && v.idl, 'INPUT_AND_IDL_REQUIRED');
      const inputBytes = await readFile(v.input);
      assert(inputBytes.length <= 16384, 'INPUT_TOO_LARGE');
      const x = JSON.parse(inputBytes);
      assert(x.schemaVersion === 1 && x.scope === 'LOCAL_UNSIGNED_MESSAGE_DIAGNOSTIC' && x.sdkVersion === '1.9.15'
        && hash(x.requestHash) && hash(x.marketRawHash) && intIn(x.marketSlot)
        && [x.wallet, x.position, x.pool].every((s) => key(s) === s)
        && /^[1-9A-HJ-NP-Za-km-z]{20,64}$/.test(x.expectedGenesisHash ?? '')
        && typeof x.messageBase64 === 'string' && x.messageBase64.length <= 1644, 'INPUT_IDENTITY_INVALID');
      const bytes = Buffer.from(x.messageBase64, 'base64');
      assert(bytes.length > 0 && bytes.toString('base64') === x.messageBase64 && (bytes[0] & 128) === 0,
        'LEGACY_MESSAGE_REQUIRED');
      const message = Message.from(bytes), messageHash = sha(bytes);
      assert(Buffer.from(message.serialize()).equals(bytes) && messageHash === x.messageHash
        && bytes.length + 1 + 64 * message.header.numRequiredSignatures <= 1232, 'MESSAGE_INVALID');
      const { idl } = await loadPinnedIdl(v.idl);
      const nms = new Map(idl.instructions.map((i) => [Buffer.from(i.discriminator).toString('hex'), i.name]));
      const keys = message.accountKeys.map((s) => s.toBase58());
      const instructions = message.instructions.map((ix, index) => {
        const data = Buffer.from(bs58.decode(ix.data)), program = keys[ix.programIdIndex];
        const name = program === PROGRAM_ADDRESS && data.length >= 8
          ? (nms.get(data.subarray(0, 8).toString('hex')) ?? 'unknown')
          : program === COMPUTE ? (data[0] === 2 && data.length === 5 ? 'set_compute_unit_limit'
            : data[0] === 3 && data.length === 9 ? 'set_compute_unit_price' : 'unknown') : 'unknown';
        return { index, program, name, accounts: ix.accounts.map((i) => keys[i]),
          dataHash: sha(data), dataLength: data.length };
      });
      const structural = inspectStructure({ keys,
        requiredSigners: keys.slice(0, message.header.numRequiredSignatures),
        writable: keys.map((_, i) => message.isAccountWritable(i)), instructions }, x);
      const endpoint = rpcUrl(process.env.SOLANA_RPC_URL, true, 'RPC_SCHEME_INVALID'), calls = [];
      const rpc = async (method, params) => {
        const req = { jsonrpc: '2.0', id: calls.length + 1, method, params }, e = { request: req,
          startedAt: Date.now() };
        calls.push(e);
        const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req), signal: AbortSignal.timeout(8000), redirect: 'error' });
        assert(r.ok, 'RPC_HTTP_FAILURE');
        const body = await r.text();
        assert(body.length <= 524288, 'RPC_RESPONSE_TOO_LARGE');
        e.receivedAt = Date.now(), e.body = body;
        const p = JSON.parse(body);
        return assert(p.jsonrpc === '2.0' && p.id === req.id && !p.error, 'RPC_RESPONSE_INVALID'), p.result;
      };
      assert((await rpc('getGenesisHash', [])) === x.expectedGenesisHash, 'RPC_GENESIS_MISMATCH');
      const cfg = { commitment: 'confirmed', minContextSlot: x.marketSlot };
      const [balance, fee, valid] = await Promise.all([rpc('getBalance', [x.wallet, cfg]),
        rpc('getFeeForMessage', [x.messageBase64, cfg]), rpc('isBlockhashValid', [message.recentBlockhash, cfg])]);
      for (const r of [balance, fee, valid]) assert(intIn(r?.context?.slot, x.marketSlot), 'RPC_CONTEXT_TOO_OLD');
      const cost = feeEvidence({ feeLamports: fee.value, slot: fee.context.slot, valid: valid.value,
        feeCapRaw: x.feeCapRaw, nativeSolRaw: String(lam(balance.value)), minReserveRaw: x.minReserveRaw });
      const archive = JSON.stringify(calls), dir = await mkdtemp(join(DATA, 'raw', 'message-audit-'));
      await writePrivate(join(dir, 'rpc.json'), archive);
      const report = { schemaVersion: 1, status: 'MESSAGE_DIAGNOSTIC_ONLY', decisionReady: false,
        executionReady: false, signingAvailable: false, scope: x.scope, sdkVersionDeclared: x.sdkVersion,
        sourceInputHash: sha(inputBytes), messageHash, requestHash: x.requestHash, marketRawHash: x.marketRawHash,
        marketSlot: x.marketSlot, pool: x.pool, wallet: x.wallet, position: x.position,
        genesisHash: x.expectedGenesisHash, observedAt: Date.now(), balanceSlot: balance.context.slot,
        blockhashCheckSlot: valid.context.slot, structural, cost, rawHash: sha(archive), directory: relative(ROOT, dir),
        blockers: ['MESSAGE_PROVENANCE_NOT_VERIFIED', 'SIMULATION_UNAVAILABLE', 'NO_SIGNING_OR_SUBMISSION'] };
      await writePrivate(join(dir, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify(report, null, 2));
    },
    'calculate-lifecycle': async (a) => {
      const { input } = flags(a, { input: 'string' }), cb = await readData(input, 32768), cfg = JSON.parse(cb);
      assert(cfg.schemaVersion === 1 && cfg.scope === 'CLOSED_POSITION_RETAIN_DISTRIBUTIONS', 'LIFE_SCOPE_REQUIRED');
      const lb = await readData(cfg.ledger, 32 * 1024 * 1024), mb = await readData(cfg.marks, 32 * 1024 * 1024);
      const ledger = JSON.parse(lb), marks = JSON.parse(mb), archives = [];
      assert(ledger.sources?.length >= 1 && ledger.sources.length <= 20, 'LIFE_SOURCES_REQUIRED');
      for (const s of ledger.sources) {
        const b = await readData(join(s.directory, 'manifest.json'), 32 * 1024 * 1024), m = JSON.parse(b);
        assert(sha(b) === s.manifestHash && m.files?.length <= 50000, 'LIFE_MANIFEST_INVALID');
        const files = m.files.filter((f) => f.method === 'getSignaturesForAddress'), pages = [];
        assert(files.length >= 1 && files.length <= 20, 'LIFE_PAGE_FILES');
        for (const [i, f] of files.entries()) {
          assert(f.file === 'signatures-' + i + '.json' && f.params?.[0] === ledger.position
            && f.params?.[1]?.commitment === 'finalized' && f.params?.[1]?.until == null, 'LIFE_PAGE_REQUEST_MISMATCH');
          const p = await readData(join(s.directory, f.file), 32 * 1024 * 1024), r = JSON.parse(p);
          assert(sha(p) === f.sha256 && r.jsonrpc === '2.0' && r.id === f.requestId && !r.error
            && Array.isArray(r.result), 'LIFE_PAGE_HASH_OR_ENVELOPE');
          pages.push({ before: f.params[1].before ?? null, limit: f.params[1].limit, rows: r.result });
        }
        archives.push({ manifest: m, manifestHash: sha(b), pages });
      }
      assert(Array.isArray(marks.flows) && marks.flows.length <= 20000, 'LIFE_MARKS_REQUIRED');
      for (const m of [marks.closing, ...marks.flows]) {
        assert(m?.references?.length === 2, 'LIFE_MARK_REQUIRED');
        for (const r of [m, ...m.references]) {
          assert(sha(await readData(r.evidencePath, 32 * 1024 * 1024)) === r.evidenceHash,
            'LIFE_MARK_EVIDENCE_HASH_MISMATCH');
        }
      }
      const result = calculateLifecycle({ ledger, archives, marks, policy: cfg,
        bindings: { ledgerHash: sha(lb), marksHash: sha(mb), configHash: sha(cb) } });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'BLOCKED') process.exitCode = 1;
    },
    'calculate-performance-series': async (a) => {
      const { input } = flags(a, { input: 'string' }), b = await readData(input, 32768), cfg = JSON.parse(b);
      assert(cfg.schemaVersion === 1 && cfg.scope === 'EXISTING_POSITION_SERIES_RETAIN_DISTRIBUTIONS'
        && cfg.windows?.length >= 1 && cfg.windows.length <= 100, 'SERIES_INPUT_REQUIRED');
      const windows = await Promise.all(cfg.windows.map(loadPerformanceWindow));
      const result = calculateSeries({ windows, maxIntervalSeconds: cfg.maxIntervalSeconds,
        seriesHash: sha(JSON.stringify({ configHash: sha(b), windows: windows.map((w) => w.bindings) })) });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'BLOCKED') process.exitCode = 1;
    },
    'paper-fee-growth': async (a) => {
      const v = flags(a, { before: 'string', after: 'string', allocation: 'string',
        idl: { type: 'string', default: 'data/raw/dlmm-idl.json' } });
      assert(v.before && v.after && v.allocation, 'PAPER_FEE_ARGUMENTS_REQUIRED');
      const [ap, bp, pp, idl] = await Promise.all([v.before, v.after, v.allocation, v.idl].map(io.safeDataPath));
      const snap = createPaperSnapshotReader({ ROOT, io, idl }), bytes = await io.boundedRead(pp, 131072);
      const [before, after] = await Promise.all([snap(ap), snap(bp)]);
      const report = { ...estimateFeeGrowth({ before, after, allocation: JSON.parse(bytes) }),
        generatedAt: Date.now(), sources: { before: before.proof, after: after.proof,
          allocation: { path: relative(ROOT, pp), sha256: sha(bytes) } } };
      console.log(JSON.stringify({ status: report.status, reason: report.reason, totals: report.totals,
        report: await saveHashedJson('paper-fees', report), modelEligible: false, pnlReady: false }, null, 2));
      if (report.status === 'BLOCKED') process.exitCode = 1;
    },
    'paper-history-audit': async (a) => {
      const v = flags(a, { pool: 'string', id: 'string', report: 'boolean', 'history-out': 'string' });
      assert(poolAddress(v.pool) && /^[A-Za-z0-9_-]{1,64}$/.test(v.id ?? ''), 'PAPER_HISTORY_ARGUMENTS');
      const dir = await io.safeDataPath(join(DATA, 'paper-auto', v.pool, v.id)), target = join(dir, 'checkpoint.json');
      const bytes = await readData(target, 32 * 1024 * 1024), state = readSnapshotCheckpoint(JSON.parse(bytes),
        v.id, v.pool), report = v.report ? createPaperReport(state) : null;
      const out = v['history-out'] ? resolve(v['history-out']) : null;
      const tmp = out ? out + '.' + randomUUID() + '.tmp' : null;
      let fd = null, created = false;
      try {
        if (tmp) fd = openSync(tmp, 'wx', 0o600), created = true;
        const result = await createPaperHistoryStore({ read: readData }).verify(dir, state, { committedPrefix: !!out,
          onRecord: (r) => {
            report?.add(r);
            if (fd !== null) writeFileSync(fd, JSON.stringify(r) + '\n');
          } });
        if (!out) assert(sha(await readData(target, 32 * 1024 * 1024)) === sha(bytes),
          'PAPER_HISTORY_CHECKPOINT_CHANGED');
        const summary = report ? { ...report.finish(), historyVerification: result } : { ...result, pool: state.pool,
          id: state.id, window: state.window, gapCount: state.gapCount, executionReady: false, rankingReady: false };
        if (fd !== null) {
          closeSync(fd), fd = null, await link(tmp, out);
          summary.historyExport = { path: out, records: result.records, headHash: result.headHash };
        }
        console.log(JSON.stringify(summary, null, 2));
      } finally {
        if (fd !== null) closeSync(fd);
        if (created) await unlink(tmp);
      }
    },
    'paper-map-plans': async (a) => {
      const v = flags(a, { before: 'string', after: 'string', report: 'string', budget: 'string',
        idl: { type: 'string', default: 'data/raw/dlmm-idl.json' } });
      assert(v.before && v.report, 'PAPER_SHARE_ARGUMENTS_REQUIRED');
      const [ap, rp, idl] = await Promise.all([v.before, v.report, v.idl].map(io.safeDataPath));
      const snap = createPaperSnapshotReader({ ROOT, io, idl }), bytes = await io.boundedRead(rp, 8 * 1024 * 1024);
      const report = JSON.parse(bytes), before = await snap(ap);
      const budget = v.budget ? await readJson(v.budget, 131072) : report.terminalBinding?.researchBudget;
      const mapping = mapPaperPlans({ snapshot: before, report, budget });
      const after = v.after && mapping.status !== 'BLOCKED' ? await snap(await io.safeDataPath(v.after)) : null;
      const output = { ...mapping, generatedAt: Date.now(), sources: { before: before.proof,
        after: after?.proof ?? null, report: { path: relative(ROOT, rp), sha256: sha(bytes) },
        budgetHash: sha(JSON.stringify(budget ?? null)), budget },
      feeDiagnostics: after ? mappedFeeDiagnostics({ before, after, mapping }) : null };
      console.log(JSON.stringify({ status: output.status, reason: output.reason,
        report: await saveHashedJson('paper-shares', output), pnlReady: false, executionReady: false }, null, 2));
      if (output.status === 'BLOCKED') process.exitCode = 1;
    },
    'paper-reconcile': async (a) => {
      const v = flags(a, { pool: 'string', before: 'string', after: 'string', history: 'string',
        idl: { type: 'string', default: 'data/raw/dlmm-idl.json' } });
      assert(v.pool ? !(v.before || v.after || v.history) : v.before && v.after && v.history,
        'PAPER_CAPTURE_PATHS_REQUIRED');
      let paths = [v.before, v.after, v.history];
      if (v.pool) {
        assert(poolAddress(v.pool), 'PAPER_POOL_INVALID');
        const idx = await readJson(join(DATA, 'paper-captures', v.pool, 'index.json'), PAPER_JOURNAL_MAX_BYTES);
        const distinct = [];
        for (const e of [...idx.entries].reverse()) {
          if (Number.isSafeInteger(e.marketSlot)
            && !distinct.some((x) => x.marketSlot === e.marketSlot)) distinct.push(e);
          if (distinct.length === 3) break;
        }
        assert(distinct.length === 3, 'PAPER_THREE_DISTINCT_MARKET_SLOTS_REQUIRED');
        const bundles = await Promise.all(distinct.map(async (e) => {
          const b = await readData(e.path, 72 * 1024 * 1024);
          return assert(sha(b) === e.sha256, 'PAPER_BUNDLE_HASH_MISMATCH'), JSON.parse(b);
        }));
        assert(historyHeadEligible(bundles[0].history) && !bundles[0].gaps?.length,
          'PAPER_RECENT_HISTORY_HEAD_REQUIRED');
        paths = [bundles[2].market.evidence.path, bundles[1].market.evidence.path,
          bundles[0].history.evidence.path].map(dirname);
      }
      const [bp, ap, hp, idl] = await Promise.all([...paths, v.idl].map(io.safeDataPath));
      const dir = join(DATA, 'paper-intervals');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = await mkdtemp(join(dir, '.pending-'));
      try {
        const snap = createPaperSnapshotReader({ ROOT, io, idl }), [before, after] = await Promise.all([snap(bp),
          snap(ap)]);
        const mb = await readData(join(hp, 'manifest.json'), 16 * 1024 * 1024), ip = join(tmp, 'identity.json');
        await writePrivate(ip, JSON.stringify(before.identity));
        const history = await io.run(['--capture', hp, '--idl', idl, '--identity', ip], 'inspect-swaps.mjs', 120000);
        const report = { ...reconcileInterval({ before, after, history, manifest: JSON.parse(mb) }),
          sources: { before: before.proof, after: after.proof, history: { path: relative(ROOT, hp),
            manifestHash: sha(mb) } }, generatedAt: Date.now() };
        console.log(JSON.stringify({ status: report.status, reason: report.reason,
          changedBins: report.changedBins.length, report: await saveHashedJson('paper-intervals', report),
          modelEligible: false, pnlReady: false }, null, 2));
        if (report.status === 'BLOCKED') process.exitCode = 1;
      } finally { await rm(tmp, { recursive: true, force: true }); }
    },
    'paper-record': async (a) => {
      const v = flags(a, { pool: 'string', idl: { type: 'string', default: 'data/raw/dlmm-idl.json' },
        watch: 'boolean', interval: { type: 'string', default: '30' } });
      assert(poolAddress(v.pool), 'PAPER_POOL_REQUIRED');
      const pool = v.pool, interval = Number(v.interval);
      assert(intIn(interval, 10, 600), 'PAPER_INTERVAL_INVALID');
      const dir = join(DATA, 'paper-captures', pool), idl = await io.safeDataPath(v.idl);
      const target = join(dir, 'index.json');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await watchLocked(dir, { watch: v.watch, interval, step: async () => {
        const bytes = await readData(join(DATA, 'live', pool, 'state.json'), 64 * 1024 * 1024);
        const state = JSON.parse(bytes), stateHash = sha(bytes);
        assert(state.pool === pool, 'PAPER_STATE_SCOPE');
        let previous = null;
        try { previous = await readJson(target, PAPER_JOURNAL_MAX_BYTES); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (previous?.lastStateHash === stateHash) return void console.log(JSON.stringify({
          status: 'PAPER_CAPTURE_UNCHANGED', pool }));
        let market = null, marketProof = null, history = null, historyProof = null, decoded = null, manifest = null;
        try {
          market = extractMarket(state);
          const p = await io.safeDataPath(market.capture);
          const mb = await readData(join(p, 'manifest.json'), 16 * 1024 * 1024);
          const ab = await readData(join(p, 'accounts.json'), 32 * 1024 * 1024);
          assert(sha(ab) === market.rawHash);
          marketProof = { path: relative(ROOT, join(p, 'manifest.json')), sha256: sha(mb), accountsHash: sha(ab) };
        } catch { market = marketProof = null; }
        const st = state.streams?.['history:' + pool];
        if (st?.evidence?.capture) {
          try {
            const p = await io.safeDataPath(st.evidence.capture);
            const mb = await readData(join(p, 'manifest.json'), 16 * 1024 * 1024);
            manifest = JSON.parse(mb), decoded = await io.run(['--capture', p, '--idl', idl], 'inspect-swaps.mjs',
              120000);
            history = st.evidence, historyProof = { path: relative(ROOT, join(p, 'manifest.json')), sha256: sha(mb) };
          } catch { manifest = decoded = history = historyProof = null; }
        }
        const obs = captureObservation({ pool, market, marketProof, history, historyProof, decoded, manifest,
          observedAt: Date.now() });
        const payload = JSON.stringify({ ...obs, stateHash, state, decoded }), id = sha(payload);
        const file = join(dir, id + '.json');
        await writePrivate(file, payload).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
        await atomicJson(target, { ...nextJournal(previous, obs, { path: relative(ROOT, file), sha256: id }),
          lastStateHash: stateHash });
        console.log(JSON.stringify({ status: 'PAPER_CAPTURE_RECORDED_UNVERIFIED', pool,
          marketSlot: obs.market?.slot ?? null }));
      }, onError: (e) => console.error(JSON.stringify({ status: 'PAPER_CAPTURE_BLOCKED',
        reason: errorCode(e, 'PAPER_CAPTURE_FAILED') })) });
    },
    'paper-run': async (a) => {
      const v = flags(a, { config: 'string', sample: 'string', watch: 'boolean',
        interval: { type: 'string', default: '30' } });
      assert(v.config && v.sample, 'PAPER_CONFIG_AND_SAMPLE_REQUIRED');
      const interval = Number(v.interval);
      assert(intIn(interval, 10, 600), 'PAPER_INTERVAL_INVALID');
      const config = await readJson(v.config, 131072);
      paperConfig(config);
      const { backendHash } = await sourceInventory(ROOT), dir = join(DATA, 'paper', config.id);
      const target = join(dir, 'checkpoint.json');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await watchLocked(dir, { watch: v.watch, interval, step: async () => {
        const sample = await readJson(v.sample, 32 * 1024 * 1024);
        let previous = null;
        try { previous = await readJson(target, 64 * 1024 * 1024); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        const plan = preparePaper(config, sample, { previous, backendHash });
        for (const r of plan.refs) assert(sha(await readData(r.path, 8 * 1024 * 1024)) === r.sha256,
          'PAPER_EVIDENCE_HASH_MISMATCH');
        if (plan.unchanged) return void console.log(JSON.stringify({
          status: 'PAPER_PREFIX_UNCHANGED', id: config.id, end: previous.end }));
        const cp = calculatePaper(plan, sample);
        await atomicJson(target, cp);
        console.log(JSON.stringify({ status: cp.report.status, id: config.id, end: cp.end, report: target }, null, 2));
      }, onError: (e) => console.error(JSON.stringify({ status: 'PAPER_BLOCKED',
        reason: errorCode(e, 'PAPER_INPUT_OR_EVIDENCE_FAILED') })) });
    },
    'paper-snapshot-run': async (a) => {
      const v = flags(a, { id: 'string', snapshot: 'string', report: 'string', policy: 'string',
        budget: 'string', exit: 'boolean', idl: { type: 'string', default: 'data/raw/dlmm-idl.json' } });
      assert(/^[A-Za-z0-9_-]{1,64}$/.test(v.id ?? '') && v.snapshot, 'PAPER_SNAPSHOT_ARGUMENTS');
      const idl = await io.safeDataPath(v.idl), reader = createPaperSnapshotReader({ ROOT, io, idl });
      const { paperModelHash: backendHash } = await sourceInventory(ROOT);
      const dir = join(DATA, 'paper-snapshot-runs', v.id);
      const store = createSnapshotStore({ read: readData, atomic: atomicJson });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const prior = await store.load(dir, v.id, null, { optional: true });
      const snapshot = await reader(await io.safeDataPath(v.snapshot));
      let state;
      if (!prior) {
        assert(v.report && v.policy && !v.exit, 'PAPER_SNAPSHOT_OPEN_REQUIRES_REPORT_POLICY');
        const reportBytes = await readData(v.report, 8 * 1024 * 1024), report = JSON.parse(reportBytes);
        state = openSnapshotExperiment({ id: v.id, snapshot, report,
          budget: v.budget ? await readJson(v.budget, 131072) : report.terminalBinding?.researchBudget,
          policy: await readJson(v.policy, 131072), backendHash, frozenAt: Date.now() });
        state.reportHash = sha(reportBytes);
      } else {
        assert(!v.report && !v.policy && !v.budget, 'PAPER_SNAPSHOT_CANNOT_CHANGE_FROZEN_CONFIG');
        state = await advancePaperCapture(prior, { load: reader, snapshot, backendHash,
          now: Date.now(), exit: v.exit === true });
      }
      await store.save(dir, state, prior);
      console.log(JSON.stringify({ status: state.status, slot: state.last.slot, snapshotCount: state.snapshotCount },
        null, 2));
    },
    'shadow-run': async (a) => {
      const v = flags(a, { freeze: 'string', samples: 'string', split: 'string',
        'freeze-hash': 'string', 'code-hashes': 'boolean' });
      const files = { engine: '../engine.mjs', plans: 'preview-plans.mjs', management: 'preview-management.mjs',
        contract: 'shadow-contract.mjs', policy: 'shadow-policy.mjs', runner: 'cli.mjs',
        summary: 'shadow-summary.mjs' };
      const here = dirname(fileURLToPath(import.meta.url));
      const actual = Object.fromEntries(await Promise.all([
        ...Object.entries(files).map(([k, p]) => [k, resolve(here, p)]),
        ...engineSourcePaths.map((p) => [p, resolve(ROOT, p)]),
      ].map(async ([k, p]) => [k, sha(await readFile(p))])));
      if (v['code-hashes']) return void console.log(JSON.stringify(actual, null, 2));
      assert(v.freeze && v.samples && v['freeze-hash'] && ['train', 'validation', 'test'].includes(v.split),
        'SHADOW_ARGS_REQUIRED');
      const frozenRaw = await readData(v.freeze, 8 * 1024 * 1024);
      assert(sha(frozenRaw) === v['freeze-hash'], 'freeze hash mismatch');
      const frozen = validateFreeze(JSON.parse(frozenRaw)), index = await readJson(v.samples, 8 * 1024 * 1024);
      const cache = new Map(), checked = async (p) => {
        const f = await io.safeDataPath(p.path);
        if (!cache.has(f)) cache.set(f, await io.boundedRead(f, 8 * 1024 * 1024));
        const b = cache.get(f);
        return assert(sha(b) === p.sha256, 'evidence hash mismatch'), b;
      };
      const byId = new Map(index.samples.map((x) => [x.id, x])), rows = [];
      for (const w of frozen.windows.filter((x) => x.split === v.split)) {
        try {
          const sample = JSON.parse(await checked(byId.get(w.id)));
          validateSample(w, sample, Engine.requestConfig(w.request, w.config));
          await checked(sample.coverage.evidence);
          for (const e of sample.events) {
            await checked(e.evidence);
            for (const r of e.references ?? []) await checked(r.evidence);
          }
          rows.push(replayWindow(w, sample));
        } catch (e) { rows.push({ id: w.id, group: w.group, split: w.split, status: 'BLOCKED',
          reason: String(e.message).slice(0, 220), runs: [] }); }
      }
      console.log(JSON.stringify({ status: 'SHADOW_RESEARCH_ONLY', evaluatedSplit: v.split,
        freezeHash: v['freeze-hash'], codeHashes: actual, rows, summaries: {
          [v.split]: ['hodl', 'spot', 'curve', 'bid_ask', 'hybrid'].map((b) => summarize(rows, v.split, b)) } },
      null, 2));
    },
    'build-local-open': async (a) => {
      const { input } = flags(a, { input: 'string' }), cfg = await readJson(input, 65536), BN = anchor.BN;
      assert(cfg.schemaVersion === 1 && cfg.scope === 'LOCAL_VALIDATOR_UNSIGNED_OPEN_ONLY',
        'LOCAL_TEST_SCOPE_REQUIRED');
      const wallet = pk(cfg.wallet), position = pk(cfg.position), pool = pk(cfg.pool);
      const state = await readJson(cfg.state), report = await readJson(cfg.report), review = await readJson(cfg.review);
      const now = Date.now(), market = currentMarket(state, cfg.pool, now, 180000);
      reviewMatches(review, market, now);
      const r = buildReview({ report, mode: 'plans', rowIndex: cfg.rowIndex, wallet: cfg.wallet, market,
        reviewHash: sha(await readFile(resolve(cfg.review))), now });
      assert(r.action === 'OPEN', 'OPEN_ONLY');
      const d = allocationDiagnostic({ row: report.planPreview.families[cfg.rowIndex].best, market,
        budget: report.terminalBinding.researchBudget });
      const capPath = await io.safeDataPath(market.capture), { accounts } = await readCapture(capPath);
      const wd = await sdkWeightDiagnostic(d, market, { enabled: true, inverseEnabled: true,
        maxDeviationBps: cfg.maxDeviationBps, maxAmountErrorBps: cfg.maxAmountErrorBps }, capPath);
      const { idl, coder } = await loadPinnedIdl(cfg.idl);
      const pair = coder.accounts.decode('LbPair', accounts.get(cfg.pool).data), mintX = pk(market.mintX);
      const mintY = pk(market.mintY), reserveX = new PublicKey(pair.reserve_x),
        reserveY = new PublicKey(pair.reserve_y);
      assert(mintY.equals(NATIVE_MINT), 'MINT_SCOPE_UNSUPPORTED');
      const ax = getAssociatedTokenAddressSync(mintX, wallet, false, TOKEN_PROGRAM_ID);
      const ay = getAssociatedTokenAddressSync(mintY, wallet, false, TOKEN_PROGRAM_ID);
      const low = binIdToBinArrayIndex(new BN(d.lowerBinId));
      const high = BN.max(low.add(new BN(1)), binIdToBinArrayIndex(new BN(d.upperBinId)));
      const al = deriveBinArray(pool, low, PROGRAM)[0], au = deriveBinArray(pool, high, PROGRAM)[0];
      const event = deriveEventAuthority(PROGRAM)[0];
      const endpoint = new URL(process.env.SOLANA_RPC_URL ?? 'http://127.0.0.1:8899');
      assert(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname),
        'LOCAL_RPC_REQUIRED');
      const conn = new Connection(endpoint.toString(), 'confirmed');
      const x = raw(d.totalMemeRaw, 64), y = raw(d.totalSolRaw, 64);
      const bps = wd.distributionBps.map((b) => ({ binId: b.binId, xAmountBpsOfTotal: new BN(b.xBps),
        yAmountBpsOfTotal: new BN(b.yBps) }));
      const weights = toWeightDistribution(new BN(x.toString()), new BN(y.toString()), bps, market.binStep);
      const sdk = await DLMM.create(conn, pool, { cluster: 'localhost', programId: PROGRAM,
        skipSolWrappingOperation: true });
      const tx = await sdk.initializePositionAndAddLiquidityByWeight({ positionPubKey: position,
        totalXAmount: new BN(x.toString()), totalYAmount: new BN(y.toString()),
        xYAmountDistribution: bps, user: wallet, slippage: cfg.slippageBps / 100 });
      const msg = tx.compileMessage(), bytes = Buffer.from(msg.serialize()),
        keys = msg.accountKeys.map((s) => s.toBase58()), side = x === 0n ? 'Y' : y === 0n ? 'X' : 'BOTH';
      const nms = new Map(idl.instructions.map((i) => [Buffer.from(i.discriminator).toString('hex'), i.name]));
      const instructions = tx.instructions.map((ix) => {
        const p = ix.programId.toBase58();
        const nm = p === PROGRAM_ADDRESS ? (nms.get(ix.data.subarray(0, 8).toString('hex')) ?? 'unknown') : 'unknown';
        return { program: p, name: nm, args: ['initialize_position', 'add_liquidity_one_side',
          'add_liquidity_by_weight'].includes(nm) ? decodeOpenArgs(nm, ix.data, side) : null,
        accounts: ix.keys.map((k) => k.pubkey.toBase58()), dataHash: sha(ix.data) };
      });
      const ss = (xs) => xs.map((k) => k.toBase58());
      const audit = checkOpenInstructions({ keys, requiredSigners: keys.slice(0, msg.header.numRequiredSignatures),
        writable: keys.map((_, i) => msg.isAccountWritable(i)), instructions }, {
        wallet: cfg.wallet, position: cfg.position, pool: cfg.pool,
        initAccounts: ss([wallet, position, pool, wallet, SystemProgram.programId, SYSVAR_RENT_PUBKEY, event, PROGRAM]),
        depositAccounts: side === 'BOTH'
          ? ss([position, pool, PROGRAM, ax, ay, reserveX, reserveY, mintX, mintY, al, au, wallet,
            TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, event, PROGRAM])
          : ss([position, pool, PROGRAM, side === 'X' ? ax : ay, side === 'X' ? reserveX : reserveY,
            side === 'X' ? mintX : mintY, al, au, wallet, TOKEN_PROGRAM_ID, event, PROGRAM]),
        writableAccounts: ss([wallet, position, pool, al, au, ...(side === 'BOTH' ? [ax, ay, reserveX, reserveY]
          : side === 'X' ? [ax, reserveX] : [ay, reserveY])]),
        lowerBinId: d.lowerBinId, width: d.rangeWidth,
        depositName: side === 'BOTH' ? 'add_liquidity_by_weight' : 'add_liquidity_one_side',
        activeId: market.activeId, maxActiveBinSlippage: Math.ceil(cfg.slippageBps / market.binStep),
        amountXRaw: x.toString(), amountYRaw: y.toString(), weights });
      const [q, fee, valid, rent] = await Promise.all([
        conn.getMultipleAccountsInfoAndContext([wallet], { commitment: 'confirmed' }),
        conn.getFeeForMessage(msg, 'confirmed'),
        conn.isBlockhashValid(msg.recentBlockhash, { commitment: 'confirmed' }),
        conn.getMinimumBalanceForRentExemption(cfg.positionRentReferenceBytes, 'confirmed'),
      ]);
      const funding = checkFunding({ slot: fee.context.slot, nativeSolRaw: String(q.value[0]?.lamports ?? 0),
        memeAtaRaw: '0', wsolAtaRaw: '0', amountXRaw: x.toString(), amountYRaw: y.toString(),
        feeLamports: fee.value, feeCapRaw: cfg.feeCapRaw, minReserveRaw: d.reservedSolRaw,
        rentReferenceRaw: String(rent), rentCapRaw: cfg.rentCapRaw, valid: valid.value });
      const addresses = [wallet, position, pool, mintX, mintY, reserveX, reserveY, ax, ay, al, au];
      const messageHash = sha(bytes);
      const sim = cfg.simulationEnabled === true && funding.status === 'CAP_BUDGET_DIAGNOSTIC_ONLY'
        ? await simulateLocalOpen({ endpoint: endpoint.toString(), genesis: cfg.expectedGenesisHash, msg, messageHash,
          market, cfg, coder: coder.accounts, program: PROGRAM, addresses, low, high, allocation: d, funding,
          capturedAccounts: accounts }) : { result: { status: 'SIMULATION_NOT_RUN' }, calls: [] };
      console.log(JSON.stringify({ status: 'LOCAL_UNSIGNED_OPEN_DIAGNOSTIC_ONLY', messageHash, audit,
        funding, simulation: sim.result }, null, 2));
    },
    'simulate-local-open': () => console.log(
      'Use `node research/live/cli.mjs build-local-open --input ...` or import `simulateLocalOpen` from `./cli.mjs`.'),
  };
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    return void console.log('Usage: node research/live/cli.mjs <' + Object.keys(cmds).join('|') + '> [options]');
  }
  if (!Object.hasOwn(cmds, cmd)) return console.error('Unknown subcommand: ' + cmd), void (process.exitCode = 2);
  await cmds[cmd](rest).catch((e) => {
    console.error(JSON.stringify({ status: 'BLOCKED', command: cmd, reason: errorCode(e, 'CLI_COMMAND_FAILED') }));
    process.exitCode = 1;
  });
}
