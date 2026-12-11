import { mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Engine } from '../engine.mjs';
import { weights } from '../engine/liquidity.mjs';
import { strategyTuning } from '../engine/numeric.mjs';
import { IntegerKernel as K } from '../integer.mjs';
import * as C from './live-contract.mjs';
import * as L from './live-research.mjs';

const { absBig, amt64, assert, atomicJson, chk, collectRefs, errorCode, fetchJsonBounded, finite, freshInt } = C;
const { hash, intIn, lam: lamBase, LIMITATIONS, lru, pick, poolAddress, raw: rawBase, rdOptJson } = C;
const { RO, RO3, rowEntries, sameFields, sha, sigFields, sigOk, tryBlk, UNV, validDecX } = C;
const { validQuoteDecimals, validQuoteOrientation, withWriterLock } = C;
const Q = K.Q, txt = (v) => v.toString(), zeroXY = () => ({ x: 0n, y: 0n });
const markY = (x, y, p) => y + (x * p) / Q, digest = (x) => sha(J(x)), J = JSON.stringify, PJ = JSON.parse;
const raw128 = (v, bits = 128, code = 'PAPER_RAW_INVALID') => rawBase(v, bits, code);
const raw80 = (v, code) => (assert(typeof v === 'string' && /^\d{1,80}$/.test(v), code), BigInt(v));
const int80 = (v, code = 'PAPER_REPORT_INTEGER') => (
  assert(typeof v === 'string' && /^-?\d{1,80}$/.test(v), code), BigInt(v));
const orders = ['openOrderAmountRaw', 'totalProcessingOrderAmountRaw', 'processedOrderRemainingAmountRaw'];
const binIdKeys = ['pool', 'slot', 'rawHash', 'mintX', 'mintY', 'binStep', 'activeId', 'sdkCommit', 'idlBlob'];
const poolKeys = ['pool', 'mintX', 'mintY', 'vaultX', 'vaultY', 'binStep', 'sdkCommit', 'idlBlob'];
const ledgerFields = ['depositXRaw', 'depositYRaw', 'withdrawXRaw', 'withdrawYRaw',
  'claimedXRaw', 'claimedYRaw', 'networkFeeRaw', 'rentLockedRaw', 'rentRecoveredRaw'];
const snapModes = ['NO_LP', 'spot', 'curve', 'bid_ask', 'hybrid', 'asymmetric', 'hybrid_grid', 'adaptive'];
const shareModes = snapModes.slice(0, 7);
const noOrders = (r) => orders.every((k) => (r.version === 2 ? r[k] === null : raw128(r[k], 64) === 0n));
const ddBps = (nav, peak) => (peak > 0n ? ((peak - nav) * 10000n) / peak : 0n);
const binFields = ['amountXRaw', 'amountYRaw', 'priceQ64Raw', 'liquiditySupplyRaw', 'feeXPerTokenRaw',
  'feeYPerTokenRaw'];
const loadBins = (b, { covErr, verErr, idErr, strict = false }) => {
  assert(b?.status === 'BITMAP_COVERAGE_CHECKED_UNVERIFIED' && Array.isArray(b.arrays) && b.arrays.length <= 98
    && b.coverage?.expected === b.arrays.length && b.coverage?.decoded === b.arrays.length
    && b.coverage?.missing === 0 && b.coverage?.unsupported === 0, covErr);
  const map = new Map();
  for (const a of b.arrays) {
    assert([2, 3].includes(a.version) && Array.isArray(a.bins) && a.bins.length === 70, verErr);
    for (const r of a.bins) {
      assert(Number.isSafeInteger(r.binId) && !map.has(r.binId), idErr);
      if (strict) {
        for (const k of binFields) raw128(r[k], k[0] === 'a' ? 64 : 128, 'PAPER_RAW_INTEGER_INVALID');
        assert(orders.every((k) => (a.version === 2 ? r[k] === null
          : raw128(r[k], 64, 'PAPER_RAW_INTEGER_INVALID') === 0n)), 'PAPER_LIMIT_ORDER_STATE_UNSUPPORTED');
      }
      map.set(r.binId, { ...r, version: a.version });
    }
  }
  return map;
};
const chkFeePair = (a, b, share, shareErr) => {
  assert(a && b && a.version === b.version && a.priceQ64Raw === b.priceQ64Raw && raw128(a.priceQ64Raw) > 0n,
    'PAPER_FEE_BIN_MISSING_OR_CHANGED');
  assert([a, b].every(noOrders), 'PAPER_FEE_LIMIT_ORDER_UNSUPPORTED');
  const s0 = raw128(a.liquiditySupplyRaw), s1 = raw128(b.liquiditySupplyRaw);
  return assert(share > 0n && s0 > 0n && s1 > 0n && share * 10n <= s0 && share * 10n <= s1, shareErr), { s0, s1 };
};

export const INTERVAL_FEE_BASIS = 'MIDPOINT_SUPPLY_INTERVAL_FEE_PROXY_V2';
export function snapshotRows(s, { scopeErr = 'PAPER_FEE_SNAPSHOT_SCOPE', covErr = 'PAPER_FEE_BIN_COVERAGE',
  verErr = 'PAPER_FEE_BIN_LAYOUT', idErr = 'PAPER_FEE_BIN_ID', strict = false } = {}) {
  const i = s?.identity, b = s?.bins;
  assert(i?.status === 'IDENTITY_CHECKED_UNVERIFIED'
    && ['MEME_X_SOL_Y', 'BASE_X_USDC_Y', 'BASE_X_USDT_Y'].includes(i.orientation)
    && (!i.sides || (i.sides.length === 2 && validQuoteOrientation(i.orientation, i.sides[1]?.decimals)))
    && poolAddress(i.pool) && poolAddress(i.mintX) && poolAddress(i.mintY) && i.mintX !== i.mintY
    && intIn(i.slot) && hash(i.rawHash) && (strict || i.sdkCommit === K.SDK_COMMIT)
    && binIdKeys.every((k) => i[k] === b?.[k]), scopeErr);
  return { identity: i, map: loadBins(b, { covErr, verErr, idErr, strict }) };
}
export const checkpointFees = (binId, share, from, to) => K.positionBin({
  binId, share: txt(share), supply: txt(share), amountX: '0', amountY: '0', feeGrowthX: txt(to.x),
  feeGrowthY: txt(to.y), checkpointX: txt(from.x), checkpointY: txt(from.y), pendingX: '0', pendingY: '0',
});
export function estimateFeeGrowth({ before, after, allocation }) {
  const res = { schemaVersion: 1, scope: 'PAPER_FEE_GROWTH_DIAGNOSTIC_ONLY', status: 'BLOCKED', reason: null,
    pool: before?.identity?.pool ?? null, fromSlot: before?.identity?.slot ?? null,
    toSlot: after?.identity?.slot ?? null, ...UNV, rows: [], totals: null };
  const out = tryBlk(res, 'PAPER_FEE_INPUT_INVALID', () => {
    const A = snapshotRows(before), B = snapshotRows(after), a = A.identity, b = B.identity;
    assert(b.slot > a.slot, 'PAPER_FEE_SNAPSHOT_SCOPE_CHANGED');
    sameFields(a, b, poolKeys, 'PAPER_FEE_SNAPSHOT_SCOPE_CHANGED');
    chk(allocation, { schemaVersion: 1, pool: a.pool, mintX: a.mintX, mintY: a.mintY, openingSlot: a.slot,
      openingRawHash: a.rawHash }, 'PAPER_FEE_ALLOCATION_SCOPE');
    assert(Array.isArray(allocation.shares) && intIn(allocation.shares.length, 1, 256), 'PAPER_FEE_ALLOCATION_SCOPE');
    const seen = new Set(), tot = { observedX: 0n, observedY: 0n, dilutedX: 0n, dilutedY: 0n };
    let allDil = true;
    for (const item of allocation.shares) {
      const id = item.binId;
      assert(Number.isSafeInteger(id) && !seen.has(id), 'PAPER_FEE_DUPLICATE_BIN');
      seen.add(id);
      const x = A.map.get(id), y = B.map.get(id), share = raw128(item.shareRaw);
      const { s0, s1 } = chkFeePair(x, y, share, 'PAPER_FEE_SHARE_LIMIT');
      const from = { x: raw128(x.feeXPerTokenRaw), y: raw128(x.feeYPerTokenRaw) };
      const to = { x: raw128(y.feeXPerTokenRaw), y: raw128(y.feeYPerTokenRaw) };
      assert(to.x >= from.x && to.y >= from.y, 'PAPER_FEE_GROWTH_REGRESSED');
      const delta = { x: to.x - from.x, y: to.y - from.y }, obs = checkpointFees(id, share, from, to);
      let dil = null;
      if (s0 === s1) {
        dil = checkpointFees(id, share, zeroXY(),
          { x: (delta.x * s0) / (s0 + share), y: (delta.y * s0) / (s0 + share) });
        tot.dilutedX += dil.feeX, tot.dilutedY += dil.feeY;
      } else allDil = false;
      tot.observedX += obs.feeX, tot.observedY += obs.feeY;
      res.rows.push({ binId: id, shareRaw: txt(share), supplyBeforeRaw: txt(s0), supplyAfterRaw: txt(s1),
        growthXDeltaRaw: txt(delta.x), growthYDeltaRaw: txt(delta.y), observedShareFeeXRaw: txt(obs.feeX),
        observedShareFeeYRaw: txt(obs.feeY), dilutedFeeXRaw: dil ? txt(dil.feeX) : null,
        dilutedFeeYRaw: dil ? txt(dil.feeY) : null,
        dilutionStatus: dil ? 'CONSTANT_SUPPLY_ASSUMPTION_ONLY' : 'ENDPOINT_SUPPLY_CHANGED' });
    }
    res.status = 'PAPER_FEE_ESTIMATES_UNVERIFIED';
    res.reason = allDil ? 'FROZEN_FEE_FLOW_ASSUMPTION' : 'DILUTION_UNAVAILABLE_FOR_CHANGED_SUPPLY';
    res.totals = { observedXRaw: txt(tot.observedX), observedYRaw: txt(tot.observedY),
      dilutedXRaw: allDil ? txt(tot.dilutedX) : null, dilutedYRaw: allDil ? txt(tot.dilutedY) : null };
    return res;
  });
  if (out.status === 'BLOCKED') [out.rows, out.totals] = [[], null];
  return { ...out, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}
export function intervalFees(previous, current, shares, accumulated = []) {
  const prior = new Map(accumulated.map((r) => [r.binId, r])), growth = [], fees = zeroXY();
  assert(prior.size === accumulated.length && (!prior.size || prior.size === shares.length),
    'PAPER_FEE_ACCUMULATOR_SCOPE');
  for (const item of shares) {
    const id = item.binId, a = previous.get(id), b = current.get(id), share = raw128(item.shareRaw), p = prior.get(id);
    const { s0, s1 } = chkFeePair(a, b, share, 'PAPER_FEE_SHARE_OR_ACCUMULATOR'), sum = s0 + s1;
    assert(!prior.size || p, 'PAPER_FEE_SHARE_OR_ACCUMULATOR');
    const disc = (k) => (assert(raw128(b[k]) >= raw128(a[k]), 'PAPER_FEE_GROWTH_REGRESSED'),
      ((raw128(b[k]) - raw128(a[k])) * sum) / (sum + 2n * share));
    const x = raw128(p?.xRaw ?? '0') + disc('feeXPerTokenRaw'), y = raw128(p?.yRaw ?? '0') + disc('feeYPerTokenRaw');
    const val = checkpointFees(id, share, zeroXY(), { x, y });
    fees.x += val.feeX, fees.y += val.feeY, growth.push({ binId: id, xRaw: txt(x), yRaw: txt(y) });
  }
  return { fees, growth };
}
export function feeEventDiagnostic(cand) {
  const a = cand.preBin, b = cand.postBin, share = raw128(a.liquiditySupplyRaw);
  assert(share > 0n && share === raw128(b.liquiditySupplyRaw) && ['X', 'Y'].includes(cand.feeToken),
    'PAPER_FEE_CALIBRATION_SCOPE');
  const from = { x: raw128(a.feeXPerTokenRaw), y: raw128(a.feeYPerTokenRaw) };
  const to = { x: raw128(b.feeXPerTokenRaw), y: raw128(b.feeYPerTokenRaw) };
  assert(to.x >= from.x && to.y >= from.y, 'PAPER_FEE_GROWTH_REGRESSED');
  const calc = checkpointFees(cand.bin, share, from, to);
  const obs = cand.feeToken === 'X' ? calc.feeX : calc.feeY, ev = raw128(cand.mmFeeRaw, 64);
  return { status: 'MARKET_SUPPLY_CHECKPOINT_COMPARISON_ONLY', feeToken: cand.feeToken, eventMmFeeRaw: txt(ev),
    wholeSupplyCheckpointFeeRaw: txt(obs), differenceRaw: txt(obs - ev),
    protocolExact: false, modelEligible: false };
}

export function proportionalShare(bin, dep, activeId) {
  const x = raw128(bin.amountXRaw, 64), y = raw128(bin.amountYRaw, 64);
  const dx = raw128(dep.memeRaw, 64), dy = raw128(dep.solRaw, 64);
  const s = raw128(bin.liquiditySupplyRaw), p = raw128(bin.priceQ64Raw);
  assert(Number.isSafeInteger(bin.binId) && bin.binId === dep.binId && Number.isSafeInteger(activeId)
    && s > 0n && p > 0n && dx + dy > 0n, 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT');
  assert([2, 3].includes(bin.version) && noOrders(bin), 'PAPER_SHARE_ORDER_STATE');
  assert(!(bin.binId < activeId && (x > 0n || dx > 0n)) && !(bin.binId > activeId && (y > 0n || dy > 0n)),
    'PAPER_SHARE_WRONG_SIDE');
  const diff = absBig(dx * y - dy * x), tol = x > 0n && y > 0n ? (x >= y ? x : y) : 0n;
  assert(x + y > 0n && (x > 0n || dx === 0n) && (y > 0n || dy === 0n)
    && (x === 0n || y === 0n ? dx * y === dy * x : dx > 0n && dy > 0n && diff <= tol),
  'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT');
  const sx = x > 0n ? (s * dx) / x : null, sy = y > 0n ? (s * dy) / y : null;
  const share = sx !== null && sy !== null ? (sx <= sy ? sx : sy) : sx ?? sy;
  assert(share > 0n && share * 10n <= s && s + share < 1n << 128n, 'PAPER_SHARE_LIMIT_OR_DUST');
  const px = (share * (x + dx)) / (s + share), py = (share * (y + dy)) / (s + share);
  assert(px <= dx && py <= dy, 'PAPER_SHARE_PRINCIPAL_DOMAIN');
  return { binId: bin.binId, shareRaw: txt(share), depositXRaw: txt(dx), depositYRaw: txt(dy),
    externalSupplyRaw: txt(s), projectedSupplyRaw: txt(s + share), openingPrincipalXRaw: txt(px),
    openingPrincipalYRaw: txt(py), roundingDustXRaw: txt(dx - px), roundingDustYRaw: txt(dy - py),
    basis: 'PROPORTIONAL_PRINCIPAL_SHARE_PROXY_NOT_PROTOCOL_MINT' };
}
export function assertProjectedShareLimit(rows, maxBinShare) {
  assert(typeof maxBinShare === 'number' && Number.isFinite(maxBinShare) && maxBinShare > 0 && maxBinShare <= 0.1,
    'PAPER_SHARE_CONFIGURED_LIMIT_INVALID');
  const cap = L.scaledFloat(maxBinShare, 9);
  assert(cap > 0n && rows.every((r) => raw128(r.shareRaw) * 1000000000n <= cap * raw128(r.projectedSupplyRaw)),
    'PAPER_SHARE_CONFIGURED_LIMIT');
}
export function mapAllocation({ mode, row, identity: i, map, budget }) {
  const d = L.allocationDiagnostic({ row, market: { activeId: i.activeId, decimalsX: i.sides[0].decimals,
    decimalsY: i.sides[1].decimals, bins: [...map.values()] }, budget });
  assert(d.status === 'INTEGER_DIAGNOSTIC_ONLY', d.reason ?? 'INTEGER_MAPPING_UNAVAILABLE');
  assert(d.rows.length <= 256 && d.zeroRows === 0, 'PAPER_SHARE_DUST_OR_RANGE');
  const rows = d.rows.map((v) => proportionalShare(map.get(v.binId), v, i.activeId));
  assertProjectedShareLimit(rows, budget.maxBinShare ?? 0.1);
  return { mode, status: 'SHARE_PROXY_MAPPED_UNVERIFIED', reason: null, integerAllocation: d, rows,
    allocation: { schemaVersion: 1, ...pick(i, ['pool', 'mintX', 'mintY']), openingSlot: i.slot,
      openingRawHash: i.rawHash, shares: rows.map((r) => pick(r, ['binId', 'shareRaw'])) } };
}
export function principalForShares(map, rows) {
  let x = 0n, y = 0n;
  for (const r of rows) {
    const b = map.get(r.binId), share = raw128(r.shareRaw);
    assert(b && [2, 3].includes(b.version) && noOrders(b), 'PAPER_SNAPSHOT_BIN_UNAVAILABLE');
    const supply = raw128(b.liquiditySupplyRaw);
    assert(supply > 0n && share * 10n <= supply, 'PAPER_SNAPSHOT_SHARE_LIMIT');
    x += (share * raw128(b.amountXRaw, 64)) / supply, y += (share * raw128(b.amountYRaw, 64)) / supply;
  }
  return { x, y };
}
export function fixedPaperReport({ snapshot, budget }) {
  const { identity: i, map } = snapshotRows(snapshot), dx = i.sides[0].decimals, dy = i.sides[1].decimals;
  const fams = [{ family: 'NO_LP', best: { family: 'NO_LP', action: { type: 'NO_LP' }, feasible: true } }];
  const avY = Math.max(0, Number(budget.solRaw) / 10 ** dy - budget.minSolReserve - budget.operationCostSol);
  const avX = Number(budget.memeRaw) / 10 ** dx, cap = budget.maxBinShare;
  assertProjectedShareLimit([], cap);
  for (const fam of shareModes.slice(1)) {
    const shape = ['asymmetric', 'hybrid_grid'].includes(fam) ? 'hybrid' : fam;
    const alpha = fam === 'hybrid_grid' ? 0.75 : 0.5, bins = [];
    for (const [side, amount, dec] of [['X', avX, dx], ['Y', avY, dy]]) {
      if (amount <= 0) continue;
      const own = side === 'X' ? 'amountXRaw' : 'amountYRaw', oth = side === 'X' ? 'amountYRaw' : 'amountXRaw';
      const el = [...map.values()].filter((b) => Math.abs(b.binId - i.activeId) <= 4
        && (side === 'X' ? b.binId >= i.activeId : b.binId <= i.activeId) && raw128(b[own], 64) > 0n
        && raw128(b[oth], 64) === 0n && raw128(b.liquiditySupplyRaw) > 0n && noOrders(b))
        .sort((a, b) => Math.abs(a.binId - i.activeId) - Math.abs(b.binId - i.activeId)).slice(0, 4);
      if (!el.length) continue;
      const w = weights(el.length, shape, alpha, fam === 'asymmetric' ? (side === 'X' ? 1 : -1) : 0);
      for (const [idx, b] of el.entries()) {
        const v = Math.min(amount * 0.05 * w[idx], (Number(b[own]) / 10 ** dec) * cap);
        if (L.scaledFloat(v, dec) > 0n)
          bins.push({ binId: b.binId, meme: side === 'X' ? v : 0, sol: side === 'Y' ? v : 0 });
      }
    }
    fams.push({ family: fam, best: bins.length ? { family: fam, feasible: true, action: { type: 'OPEN' },
      allocation: { lowerBinId: Math.min(...bins.map((b) => b.binId)),
        upperBinId: Math.max(...bins.map((b) => b.binId)), bins } } : null });
  }
  return { schemaVersion: 1, pool: i.pool, status: 'RESEARCH_DIAGNOSTIC_UNVERIFIED', ...RO, protocolExact: false,
    calibrated: false, market: { ...i, decimalsX: dx, decimalsY: dy },
    planPreview: { status: 'RESEARCH_PLAN_PREVIEW_UNVERIFIED', scope: 'NEW_POSITION_ONLY', ...RO, families: fams,
      selected: null, adaptiveReason: 'ADAPTIVE_RESEARCH_INPUT_REQUIRED', basis: 'FIXED_OBSERVED_BIN_CONTROL',
      allocationFraction: 0.05, width: 4 } };
}
export function mapPaperPlans({ snapshot, report, budget }) {
  const res = { schemaVersion: 1, scope: 'PAPER_SHARE_MAPPING_DIAGNOSTIC_ONLY', status: 'BLOCKED', reason: null,
    pool: snapshot?.identity?.pool ?? null, modelEligible: false, protocolExact: false, ...RO3, rows: [] };
  const out = tryBlk(res, 'PAPER_SHARE_INPUT_FAILED', () => {
    const { identity: i, map } = snapshotRows(snapshot), m = report?.market, p = report?.planPreview;
    chk(report, { schemaVersion: 1, pool: i.pool, status: 'RESEARCH_DIAGNOSTIC_UNVERIFIED', ...RO,
      protocolExact: false, calibrated: false }, 'PAPER_SHARE_REPORT_SCOPE');
    sameFields(m, i, ['slot', 'rawHash', 'mintX', 'mintY', 'activeId', 'binStep'], 'PAPER_SHARE_REPORT_SCOPE');
    assert(i.sides?.length === 2 && i.sides[0].mint === i.mintX && i.sides[1].mint === i.mintY
      && m.decimalsX === i.sides[0].decimals && m.decimalsY === i.sides[1].decimals
      && validQuoteOrientation(i.orientation, i.sides[1].decimals), 'PAPER_SHARE_REPORT_SCOPE');
    assert(p?.status === 'RESEARCH_PLAN_PREVIEW_UNVERIFIED' && p.scope === 'NEW_POSITION_ONLY'
      && !p.executionReady && !p.decisionReady && Array.isArray(p.families) && p.families.length === 7
      && new Set(p.families.map((r) => r.family)).size === 7
      && shareModes.every((k) => p.families.some((r) => r.family === k)), 'PAPER_SHARE_PLAN_SCOPE');
    assert(budget?.allowDispose === false && raw128(budget.memeRaw, 64) + raw128(budget.solRaw, 64) > 0n
      && Number.isFinite(budget.minSolReserve) && budget.minSolReserve >= 0
      && Number.isFinite(budget.operationCostSol) && budget.operationCostSol >= 0, 'PAPER_SHARE_BUDGET');
    assertProjectedShareLimit([], budget.maxBinShare ?? 0.1);
    if (report.terminalBinding?.researchBudget) {
      sameFields(budget, report.terminalBinding.researchBudget,
        ['memeRaw', 'solRaw', 'allowDispose', 'minSolReserve', 'operationCostSol', 'maxBinShare'],
        'PAPER_SHARE_REPORT_BUDGET_CHANGED');
    }
    const mapOne = (mode, row) => {
      const blkRow = (reason) => ({ mode, status: 'BLOCKED', reason, allocation: null, rows: [] });
      if (!row || row.feasible !== true) return blkRow('NO_FEASIBLE_PLAN');
      if (!shareModes.includes(row.family) || (mode !== 'adaptive' && mode !== row.family))
        return blkRow('PAPER_SHARE_FAMILY_MISMATCH');
      if (row.family === 'NO_LP' && row.action?.type === 'NO_LP')
        return { mode, status: 'NO_LP', reason: null, allocation: null, rows: [] };
      try { return mapAllocation({ mode, row, identity: i, map, budget }); }
      catch (e) { return blkRow(errorCode(e, 'PAPER_SHARE_MAPPING_FAILED')); }
    };
    res.rows = shareModes.map((mode) => mapOne(mode, p.families.find((r) => r.family === mode).best));
    res.rows.push(p.selected ? mapOne('adaptive', p.selected)
      : { ...mapOne('adaptive', null), reason: p.adaptiveReason ?? 'NO_FEASIBLE_PLAN' });
    return Object.assign(res, { status: 'PAPER_SHARE_DIAGNOSTIC_UNVERIFIED', openingSlot: i.slot,
      openingRawHash: i.rawHash, mintX: i.mintX, mintY: i.mintY, sdkCommit: K.SDK_COMMIT });
  });
  if (out.status === 'BLOCKED') out.rows = [];
  return { ...out, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}
export function mappedFeeDiagnostics({ before, after, mapping }) {
  chk(mapping, { scope: 'PAPER_SHARE_MAPPING_DIAGNOSTIC_ONLY', status: 'PAPER_SHARE_DIAGNOSTIC_UNVERIFIED',
    protocolExact: false, pnlReady: false, pool: before.identity.pool, openingSlot: before.identity.slot,
    openingRawHash: before.identity.rawHash }, 'PAPER_SHARE_MAPPING_SCOPE');
  assert(Array.isArray(mapping.rows) && mapping.rows.length === 8, 'PAPER_SHARE_MAPPING_SCOPE');
  return mapping.rows.map((r) => ({ mode: r.mode, status: r.status,
    fee: r.status === 'SHARE_PROXY_MAPPED_UNVERIFIED' ? estimateFeeGrowth({ before, after, allocation: r.allocation })
      : null, reason: r.reason, actualPnl: false }));
}
export function calibratePaperOpening({ simulation, bins, activeId, tolerance, declaredCostRaw }) {
  const out = { schemaVersion: 1, scope: 'LOCAL_UNSIGNED_PAPER_OPEN_CALIBRATION_ONLY', status: 'BLOCKED', reason: null,
    rows: [], ...RO3, protocolExact: false, calibrated: false, programBinaryVerified: false,
    feeGrowthCalibrated: false, inventoryPathCalibrated: false };
  const met = (proxy, obs) => {
    const d = proxy - obs;
    return { proxyRaw: txt(proxy), observedRaw: txt(obs), differenceRaw: txt(d),
      absoluteErrorBps: obs ? txt((absBig(d) * 10000n + obs - 1n) / obs) : d === 0n ? '0' : null };
  };
  const within = (m, t) => m.absoluteErrorBps !== null && BigInt(m.absoluteErrorBps) <= BigInt(t);
  const res = tryBlk(out, 'PAPER_CALIBRATION_INVALID', () => {
    assert(simulation?.status === 'LOCAL_SIMULATION_RECONCILED_UNVERIFIED' && !simulation.executionReady
      && !simulation.signingAvailable && Array.isArray(simulation.blockers) && !simulation.blockers.length,
    'PAPER_CALIBRATION_SIMULATION_NOT_RECONCILED');
    assert(Number.isSafeInteger(activeId) && tolerance && ['shareErrorBps', 'principalErrorBps', 'costErrorBps']
      .every((k) => intIn(tolerance[k], 0, 10000)), 'PAPER_CALIBRATION_TOLERANCE_REQUIRED');
    assert(Array.isArray(bins) && intIn(bins.length, 1, 140)
      && new Set(bins.map((b) => b.binId)).size === bins.length, 'PAPER_CALIBRATION_BIN_SCOPE');
    const simRows = new Map(simulation.rows.map((r) => [r.binId, r]));
    assert(simRows.size === bins.length && simulation.rows.length === bins.length, 'PAPER_CALIBRATION_SIM ROWS'
      .replace(' ', '_'));
    const rows = [];
    for (const b of bins) {
      const r = simRows.get(b.binId);
      assert(r, 'PAPER_CALIBRATION_SIM_ROW_MISSING');
      const x = raw128(b.beforeX), y = raw128(b.beforeY), ax = raw128(b.afterX), ay = raw128(b.afterY);
      const s = raw128(b.beforeSupply), s1 = raw128(b.supply), actualShare = raw128(b.share);
      const dx = ax - x, dy = ay - y;
      assert(ax >= x && ay >= y && s1 >= s && s1 - s === actualShare && actualShare <= s1
        && raw128(r.depositXRaw) === dx && raw128(r.depositYRaw) === dy, 'PAPER_CALIBRATION_DELTA_MISMATCH');
      if (!dx && !dy && !actualShare) continue;
      const px = s1 ? (actualShare * ax) / s1 : 0n, py = s1 ? (actualShare * ay) / s1 : 0n;
      assert(raw128(r.principalXRaw) === px && raw128(r.principalYRaw) === py, 'PAPER_CALIBRATION_PRINCIPAL_MISMATCH');
      try {
        const proxy = proportionalShare({ binId: b.binId, version: b.version, amountXRaw: b.beforeX,
          amountYRaw: b.beforeY, liquiditySupplyRaw: b.beforeSupply, priceQ64Raw: b.priceQ64Raw,
          ...pick(b, orders) }, { binId: b.binId, memeRaw: txt(dx), solRaw: txt(dy) }, activeId);
        const share = met(raw128(proxy.shareRaw), actualShare), pX = met(raw128(proxy.openingPrincipalXRaw), px);
        const pY = met(raw128(proxy.openingPrincipalYRaw), py);
        const opX = met((raw128(proxy.shareRaw) * x) / s, px), opY = met((raw128(proxy.shareRaw) * y) / s, py);
        const ok = within(share, tolerance.shareErrorBps) && [pX, pY, opX, opY]
          .every((m) => within(m, tolerance.principalErrorBps));
        rows.push({ binId: b.binId, status: ok ? 'WITHIN_DECLARED_TOLERANCE' : 'OUTSIDE_DECLARED_TOLERANCE',
          share, principalX: pX, principalY: pY, observedPathX: opX, observedPathY: opY });
      } catch (e) {
        rows.push({ binId: b.binId, status: 'PROXY_UNSUPPORTED',
          reason: errorCode(e, 'PAPER_CALIBRATION_PROXY_UNSUPPORTED') });
      }
    }
    assert(rows.length > 0, 'PAPER_CALIBRATION_NO_DEPOSITS');
    const cost = met(raw128(declaredCostRaw), raw128(simulation.feeRaw)), rent = raw128(simulation.positionRentRaw);
    assert(raw128(simulation.nativeDebitRaw) === raw128(simulation.feeRaw) + rent, 'PAPER_CALIBRATION_NATIVE_DEBIT');
    return Object.assign(out, { rows, tolerance, cost: { transactionFee: cost, positionRentRaw: txt(rent),
      nativeDebitRaw: simulation.nativeDebitRaw, rentTreatedAsExpense: false,
      withinTolerance: within(cost, tolerance.costErrorBps) },
    status: rows.every((r) => r.status === 'WITHIN_DECLARED_TOLERANCE') && within(cost, tolerance.costErrorBps)
      ? 'LOCAL_OPEN_SAMPLE_WITHIN_TOLERANCE_UNVERIFIED' : 'LOCAL_OPEN_SAMPLE_DISCREPANCIES' });
  });
  if (res.status === 'BLOCKED') res.rows = [];
  return { ...res, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}

export const PAPER_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
export function collapseSingleSwapTwin(rows, calls) {
  if (calls !== 1 || rows.length !== 2) return rows;
  const old = rows.find((r) => r.event === 'Swap'), rich = rows.find((r) => r.event === 'Swap2Evt');
  if (!old || !rich || old.source !== rich.source || old.outerIndex !== rich.outerIndex) return rows;
  const ks = ['pool', 'from', 'startBinId', 'endBinId', 'swapForY', 'direction', 'amountInRaw', 'amountOutRaw',
    'feeBpsFieldRaw', 'protocolFeeRaw', 'hostFeeRaw'];
  return ks.every((k) => old[k] === rich[k]) ? [rich] : rows;
}
export function classifySwapCandidate(row, tx) {
  const base = { ...pick(row, ['id', 'signature', 'slot', 'txIndex', 'eventIndex', 'startBinId', 'endBinId']),
    feeToken: row.feeToken ?? null, mmFeeRaw: row.mmFeeRaw ?? null, modelEligible: false, perBinStatus: 'UNAVAILABLE' };
  const blkRow = (reason) => ({ ...base, status: 'RAW_SWAP_ONLY', reason });
  if (!tx || tx.success !== true || tx.signature !== row.signature || tx.slot !== row.slot
    || tx.txIndex !== row.txIndex || tx.eventCount !== 1 || tx.swapCalls !== 1 || row.source !== 'CPI'
    || !sigOk(row.signature) || !intIn(row.slot) || !intIn(row.txIndex) || !Number.isInteger(row.outerIndex)
    || !Number.isInteger(row.innerIndex) || !Number.isInteger(row.startBinId) || !Number.isInteger(row.endBinId))
    return blkRow('TRANSACTION_OR_INSTRUCTION_SCOPE_UNVERIFIED');
  if (row.startBinId !== row.endBinId) return blkRow('CROSS_BIN_ALLOCATION_REQUIRED');
  if (row.event !== 'Swap2Evt' || !['X', 'Y'].includes(row.feeToken) || !['mmFeeRaw', 'amountInRaw', 'amountOutRaw',
    'amountLeftRaw', 'protocolFeeRaw', 'hostFeeRaw', 'limitOrderFeeRaw'].every((k) => amt64(row[k]))
    || typeof row.feeOnInput !== 'boolean' || typeof row.swapForY !== 'boolean')
    return blkRow('RICH_FEE_FIELDS_REQUIRED');
  if (row.feeToken !== (row.feeOnInput === row.swapForY ? 'X' : 'Y') || BigInt(row.amountLeftRaw) !== 0n
    || BigInt(row.limitOrderFeeRaw) !== 0n || BigInt(row.amountInRaw) === 0n
    || BigInt(row.amountOutRaw) === 0n) return blkRow('PARTIAL_LIMIT_ORDER_OR_FEE_SIDE_UNSUPPORTED');
  return { ...base, status: 'SINGLE_BIN_FEE_CANDIDATE_ONLY', bin: row.startBinId,
    side: row.swapForY ? 'LP_BUY' : 'LP_SELL',
    reason: 'PRE_SWAP_BIN_STATE_AND_PRINCIPAL_RECONCILIATION_REQUIRED' };
}
export function captureObservation({ pool, market, marketProof, history, historyProof, decoded, manifest,
  observedAt }) {
  assert(poolAddress(pool) && intIn(observedAt), 'PAPER_OBSERVATION_SCOPE');
  const gaps = [], candidates = [];
  let marketRef = null, historyRef = null;
  if (market) {
    assert(market.pool === pool && hash(market.rawHash) && intIn(market.slot) && hash(marketProof?.sha256)
      && marketProof.accountsHash === market.rawHash, 'PAPER_MARKET_SCOPE');
    marketRef = { ...pick(market, ['slot', 'rawHash', 'mintX', 'mintY', 'receivedAt']), evidence: marketProof };
  } else gaps.push('MARKET_NOT_CAPTURED');
  if (history && manifest && decoded) {
    chk(decoded, { pool, position: null }, 'PAPER_HISTORY_SCOPE');
    chk(manifest, { pool, position: null, indexAddress: pool, commitment: 'finalized' }, 'PAPER_HISTORY_SCOPE');
    assert(hash(historyProof?.sha256) && Array.isArray(decoded.events) && Array.isArray(decoded.transactions)
      && Array.isArray(decoded.gaps) && Array.isArray(manifest.signatures), 'PAPER_HISTORY_SCOPE');
    const tx = new Map(decoded.transactions.map((r) => [r.signature, r])), ids = new Set();
    assert(tx.size === decoded.transactions.length, 'PAPER_DUPLICATE_TRANSACTION');
    for (const row of decoded.events) {
      assert(row.pool === pool && typeof row.id === 'string' && !ids.has(row.id), 'PAPER_DUPLICATE_EVENT');
      ids.add(row.id), candidates.push(classifySwapCandidate(row, tx.get(row.signature)));
    }
    historyRef = { evidence: historyProof, head: manifest.before === null,
      signatures: manifest.signatures.map((s) => s.signature), status: decoded.status,
      historyStatus: history.historyStatus ?? null, repairCapture: history.repairCapture === true,
      sourceGaps: decoded.gaps.length + (manifest.gaps?.length ?? 0) };
    if (decoded.gaps.length || manifest.gaps?.length || history.historyGapObserved || history.repairCapture
      || decoded.status !== 'EVENTS_DECODED_UNVERIFIED') gaps.push('HISTORY_PARTIAL_OR_BACKFILL');
  } else gaps.push('HISTORY_NOT_CAPTURED');
  return { schemaVersion: 1, scope: 'PAPER_CAPTURE_EVIDENCE_ONLY', pool, observedAt, market: marketRef,
    history: historyRef, candidates, gaps, coverageVerified: false, modelEligible: false, ...RO3 };
}
export const historyHeadEligible = (h) => h?.head === true && h.status === 'EVENTS_DECODED_UNVERIFIED'
  && !h.repairCapture && h.sourceGaps === 0 && Array.isArray(h.signatures) && h.signatures.length <= 20000
  && h.signatures.every(sigOk) && new Set(h.signatures).size === h.signatures.length;
export function nextJournal(previous, observation, pointer, limit = 256) {
  assert(hash(pointer.sha256) && typeof pointer.path === 'string' && intIn(limit, 1, 256), 'PAPER_JOURNAL_POINTER');
  const prior = previous ?? { schemaVersion: 1, pool: observation.pool, entries: [], head: [],
    gapObserved: false, retentionTruncated: false };
  assert(prior.pool === observation.pool && Array.isArray(prior.entries) && prior.entries.length <= limit
    && Array.isArray(prior.head) && typeof prior.gapObserved === 'boolean'
    && typeof prior.retentionTruncated === 'boolean', 'PAPER_JOURNAL_SCOPE');
  const entries = [...prior.entries], last = entries.at(-1);
  if (last?.sha256 === pointer.sha256) return prior;
  assert(!last || observation.observedAt >= last.observedAt, 'PAPER_JOURNAL_TIME_REVERSED');
  const head = historyHeadEligible(observation.history) && !observation.gaps.length
    ? observation.history.signatures : null;
  const oldHead = new Set(prior.head), disjoint = head?.length && oldHead.size && !head.some((s) => oldHead.has(s));
  entries.push({ ...pointer, observedAt: observation.observedAt, marketSlot: observation.market?.slot ?? null,
    historyStatus: observation.history?.status ?? null, candidateCount: observation.candidates.length });
  const truncated = entries.length > limit;
  if (truncated) entries.shift();
  return { ...prior, entries, head: head?.length ? head : prior.head,
    gapObserved: prior.gapObserved || !!disjoint || observation.gaps.length > 0
      || !!(observation.history?.head && !head),
    retentionTruncated: prior.retentionTruncated || truncated };
}
export function reconcileInterval({ before, after, history, manifest }) {
  const pool = before?.identity?.pool, lo = before?.identity?.slot, hi = after?.identity?.slot;
  const res = { schemaVersion: 1, scope: 'PAPER_INTERVAL_DIAGNOSTIC_ONLY', pool: pool ?? null, fromSlot: lo ?? null,
    toSlot: hi ?? null, status: 'BLOCKED', reason: null, ...UNV, changedBins: [], fills: [] };
  const rInt = (v, bits = 128) => raw128(v, bits, 'PAPER_RAW_INTEGER_INVALID');
  return { ...tryBlk(res, 'PAPER_INTERVAL_INVALID', () => {
    assert(poolAddress(pool) && intIn(lo) && intIn(hi, lo + 1), 'PAPER_INTERVAL_SCOPE');
    const snOpt = { scopeErr: 'PAPER_SNAPSHOT_IDENTITY', covErr: 'PAPER_BIN_COVERAGE', verErr: 'PAPER_BIN_VERSION',
      idErr: 'PAPER_BIN_ID', strict: true };
    const { identity: a, map: A } = snapshotRows(before, snOpt), { identity: b, map: B } = snapshotRows(after, snOpt);
    sameFields(a, b, poolKeys, 'PAPER_SNAPSHOT_SCOPE_CHANGED');
    assert(a.sides?.length === 2 && b.sides?.length === 2 && a.sides.every((x, i) => x.mint === b.sides[i].mint
      && x.vault === b.sides[i].vault && x.decimals === b.sides[i].decimals), 'PAPER_SNAPSHOT_SCOPE_CHANGED');
    assert(A.size === B.size && [...A.keys()].every((id) => B.has(id)), 'PAPER_BIN_SET_CHANGED');
    for (const [id, x] of A) {
      const y = B.get(id);
      assert(x.version === y.version && x.priceQ64Raw === y.priceQ64Raw, 'PAPER_BIN_LAYOUT_CHANGED');
      if (!binFields.every((k) => x[k] === y[k])) {
        res.changedBins.push({ bin: id, deltaXRaw: txt(rInt(y.amountXRaw) - rInt(x.amountXRaw)),
          deltaYRaw: txt(rInt(y.amountYRaw) - rInt(x.amountYRaw)), supplyBeforeRaw: x.liquiditySupplyRaw,
          supplyAfterRaw: y.liquiditySupplyRaw,
          feeGrowthXDeltaRaw: txt(rInt(y.feeXPerTokenRaw) - rInt(x.feeXPerTokenRaw)),
          feeGrowthYDeltaRaw: txt(rInt(y.feeYPerTokenRaw) - rInt(x.feeYPerTokenRaw)) });
      }
    }
    chk(manifest, { pool, position: null, indexAddress: pool, commitment: 'finalized', before: null,
      status: 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' }, 'PAPER_HISTORY_UNVERIFIED');
    chk(history, { pool, position: null, status: 'EVENTS_DECODED_UNVERIFIED' }, 'PAPER_HISTORY_UNVERIFIED');
    assert(Array.isArray(manifest.gaps) && !manifest.gaps.length && history.indexEvidence?.coverageVerified === false
      && Array.isArray(history.gaps) && !history.gaps.length && Array.isArray(manifest.signatures)
      && Array.isArray(history.transactions) && Array.isArray(history.events), 'PAPER_HISTORY_UNVERIFIED');
    const txs = new Map(history.transactions.map((t) => [t.signature, t]));
    assert(txs.size === history.transactions.length && txs.size === manifest.signatures.length
      && manifest.signatures.every((s) => ((t) => t && t.slot === s.slot
        && t.success === (s.err === null))(txs.get(s.signature))), 'PAPER_HISTORY_TX_MISMATCH');
    assert(manifest.signatures.some((s) => s.slot < lo) && manifest.signatures.some((s) => s.slot > hi)
      && !manifest.signatures.some((s) => s.slot === lo || s.slot === hi), 'PAPER_HISTORY_NOT_STRICTLY_BRACKETED');
    const tx = history.transactions.filter((t) => t.slot > lo && t.slot < hi && t.success);
    assert(tx.length === 1, 'PAPER_INTERVAL_NOT_SINGLE_SUCCESSFUL_TX');
    const rows = history.events.filter((e) => e.slot > lo && e.slot < hi);
    assert(rows.length === 1 && rows[0].signature === tx[0].signature, 'PAPER_INTERVAL_NOT_SINGLE_SWAP');
    const e = rows[0], cand = classifySwapCandidate(e, tx[0]);
    assert(cand.status === 'SINGLE_BIN_FEE_CANDIDATE_ONLY' && e.feeOnInput && rInt(e.hostFeeRaw, 64) === 0n,
      'PAPER_SINGLE_BIN_INPUT_FEE_REQUIRED');
    assert(res.changedBins.length === 1 && res.changedBins[0].bin === cand.bin && a.activeId === cand.bin
      && b.activeId === cand.bin, 'PAPER_OTHER_BIN_OR_ACTIVE_CHANGE');
    const d = res.changedBins[0], x = A.get(d.bin), y = B.get(d.bin);
    assert(x.liquiditySupplyRaw === y.liquiditySupplyRaw && rInt(x.liquiditySupplyRaw) > 0n
      && rInt(x.priceQ64Raw) > 0n, 'PAPER_LIQUIDITY_SUPPLY_CHANGED');
    const dx = BigInt(d.deltaXRaw), dy = BigInt(d.deltaYRaw);
    const gx = BigInt(d.feeGrowthXDeltaRaw), gy = BigInt(d.feeGrowthYDeltaRaw);
    const gross = rInt(e.amountInRaw, 64), out = rInt(e.amountOutRaw, 64);
    const mm = rInt(e.mmFeeRaw, 64), prot = rInt(e.protocolFeeRaw, 64), net = gross - mm - prot;
    assert(net > 0n && mm > 0n && out > 0n && (e.swapForY ? dx === net && dy === -out && gx > 0n && gy === 0n
      : dy === net && dx === -out && gy > 0n && gx === 0n), 'PAPER_PRINCIPAL_OR_FEE_GROWTH_MISMATCH');
    const v = tx[0];
    for (const [idx, k] of [[0, 'vaultX'], [1, 'vaultY']]) {
      const t = v[k];
      assert(v.vaultStatus === 'DELTA_OBSERVED_NOT_RECONCILED' && t?.mint === a.sides[idx].mint
        && rInt(t.preRaw, 64) === rInt(a.sides[idx].vaultAmountRaw, 64)
        && rInt(t.postRaw, 64) === rInt(b.sides[idx].vaultAmountRaw, 64)
        && BigInt(t.deltaRaw) === rInt(t.postRaw, 64) - rInt(t.preRaw, 64), 'PAPER_VAULT_BOUNDARY_MISMATCH');
    }
    assert(e.swapForY ? BigInt(v.vaultX.deltaRaw) === gross && BigInt(v.vaultY.deltaRaw) === -out
      : BigInt(v.vaultY.deltaRaw) === gross && BigInt(v.vaultX.deltaRaw) === -out, 'PAPER_VAULT_EVENT_MISMATCH');
    res.candidate = { signature: e.signature, slot: e.slot, txIndex: e.txIndex, bin: d.bin, side: cand.side,
      basePrincipalRaw: txt(e.swapForY ? dx : -dx), mmFeeRaw: e.mmFeeRaw, feeToken: e.feeToken, preBin: x, postBin: y };
    try { res.feeCalibration = feeEventDiagnostic(res.candidate); } catch {
      res.feeCalibration = { status: 'FEE_CALIBRATION_UNAVAILABLE', protocolExact: false, modelEligible: false };
    }
    return Object.assign(res, { status: 'SINGLE_BIN_PRINCIPAL_MATCHED_UNVERIFIED',
      reason: 'FEE_GROWTH_UNITS_AND_COVERAGE_REQUIRE_INDEPENDENT_REVIEW' });
  }), limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}

export const HISTORY_SHARD_SIZE = 128, HISTORY_SHARD_BYTES = 4 * 1024 * 1024;
export function marketLog(m, reviewed = null, env = null, reason = null) {
  const e = reviewed?.latest, ref = e?.ref, price = m.bins?.find((b) => b.binId === m.activeId)?.priceQ64Raw ?? null;
  const opt = ['holderShare', 'holderOutflow', 'buyImbalance', 'flowSol', 'tokenSafe'];
  return { activeId: m.activeId, binStep: m.binStep, priceQ64Raw: price, binCount: m.bins?.length ?? null,
    regime: env?.regime ?? 'UNKNOWN', flags: env?.flags ?? [], features: env?.features ?? null, reason: reason ?? null,
    inputBasis: reviewed ? reviewed.basis ?? 'REVIEWED_MODEL' : null, observationTime: e?.t ?? null,
    asOf: reviewed?.asOf ?? null, referencePrice: ref?.price ?? null, referencePools: ref?.pools ?? [],
    referenceBasis: ref?.basis ?? null, referenceConfidence: ref?.confidence ?? null,
    optionalInputsMissing: e ? opt.filter((k) => e[k] == null) : [], referenceDivergence: ref?.divergence ?? null,
    referenceExpiresAt: ref?.expiresAt ?? null,
    ...Object.fromEntries(['flowSol', 'flowWindowSeconds', 'buyImbalance', 'holderShare', 'holderOutflow',
      'exitDepth', 'tokenSafe'].map((k) => [k, e?.[k] ?? null])) };
}
const candSummary = (r) => {
  if (!r) return null;
  const a = r.allocation, v = r.scenarioEstimates;
  return { family: r.family ?? r.action?.label ?? null, action: r.action?.type ?? null, spec: r.action?.spec ?? null,
    ...(r.action?.fraction != null ? { fraction: r.action.fraction } : {}),
    ...(r.protectiveExecution ? { protectiveExecution: true, scenarioFeasible: r.feasible === true,
      remainingViolations: r.postRisk?.violations ?? [] } : {}),
    feasible: r.feasible === true, reason: r.reason ?? null, score: r.score ?? null,
    ...(r.scoreBasis ? { scoreBasis: r.scoreBasis } : {}),
    ...(r.integerMapping ? { integerMapping: r.integerMapping } : {}),
    pnlSol: v?.pnlSol ?? null, alphaSol: v?.alphaSol ?? null, feeSol: v?.feeSol ?? null,
    cvarLossSol: v?.cvarLossSol ?? null, operationCostSol: r.estimatedOperationCostSol ?? v?.operationCostSol ?? null,
    allocation: a ? { bidSol: a.bidSol, askMeme: a.askMeme, lowerBinId: a.lowerBinId ?? null,
      upperBinId: a.upperBinId ?? null, binCount: a.bins?.length ?? 0 } : null };
};
export function decisionLog(preview, { inputHash, reason, outcome, slot, observedAt, kind, decidedAt, input }) {
  const groups = new Map();
  for (const r of preview?.candidates ?? []) {
    const k = r.family ?? r.action?.label ?? r.action?.type ?? 'UNKNOWN';
    const g = groups.get(k) ?? { family: k, total: 0, feasible: 0, best: null, rejections: {} };
    g.total++;
    if (r.feasible) {
      g.feasible++;
      if (!g.best || r.score > g.best.score) g.best = candSummary(r);
    } else {
      const rk = String(r.reason ?? 'UNKNOWN').slice(0, 180);
      g.rejections[rk] = (g.rejections[rk] ?? 0) + 1;
    }
    groups.set(k, g);
  }
  if (!preview?.candidates?.length && Array.isArray(preview?.families)) {
    for (const f of preview.families) groups.set(f.family, { family: f.family, total: f.total ?? 1,
      feasible: f.feasible ?? (f.best ? 1 : 0), best: candSummary(f.best),
      rejections: f.best ? {} : { NO_FEASIBLE_PLAN: 1 } });
  }
  return { slot, observedAt, ...(kind ? { kind } : {}), ...(decidedAt != null ? { decidedAt } : {}),
    ...(input ? { input } : {}), inputHash: inputHash ?? null, status: preview?.status ?? 'NO_MODEL_DECISION',
    reason: reason ?? preview?.reason ?? null, selected: candSummary(preview?.selected),
    candidateCount: [...groups.values()].reduce((n, g) => n + g.total, 0), groups: [...groups.values()],
    outcome: outcome ?? null, controls: preview?.controls ?? null,
    ...(preview?.currentRisk ? { currentRisk: preview.currentRisk } : {}), alerts: preview?.alerts ?? [] };
}
export function operationLog(previous, next, beforeDecision = null) {
  return next.rows.flatMap((r) => {
    const old = previous?.rows.find((x) => x.mode === r.mode);
    const before = old?.points.at(-1) ?? null, after = r.points.at(-1) ?? null;
    const same = r.mode === 'adaptive' ? beforeDecision : null;
    const action = r.status === 'BLOCKED' && old?.status !== 'BLOCKED' ? 'BLOCKED'
      : r.status === 'EXITED_PROXY' && old?.status !== 'EXITED_PROXY' ? 'EXIT'
        : r.status === 'HOLD_ONLY' && old?.status === 'OPEN_PROXY' ? 'REMOVE_AND_HOLD'
          : r.status === 'OPEN_PROXY' && old?.status !== 'OPEN_PROXY' ? ((old?.entries ?? 0) > 0 ? 'REENTRY' : 'OPEN')
            : r.status === 'OPEN_PROXY' && (r.reductions ?? 0) > (old?.reductions ?? 0) ? 'REDUCE'
              : r.status === 'OPEN_PROXY' && (r.rebalances ?? 0) > (old?.rebalances ?? 0) ? 'REPOSITION' : null;
    return action ? [{ mode: r.mode, action, beforeStatus: old?.status ?? null, afterStatus: r.status,
      reason: ['BLOCKED', 'EXIT'].includes(action) ? r.reason ?? null : r.adaptiveReason ?? r.reason ?? null,
      before: same ?? before, after: after?.slot === next.last.slot ? after : null,
      comparisonBasis: same ? 'SAME_CAPTURE_PRE_DECISION' : 'PRIOR_CAPTURE_OR_INITIAL_CAPITAL',
      mappingHash: digest(r.mapping ?? null) }] : [];
  });
}
const chkHistRows = (rows) => Array.isArray(rows) && (rows.length === 8
  || (rows.length === 2 && rows[0].mode === 'NO_LP' && rows[1].mode === 'adaptive'));
export function historyRecord(state, previousHash) {
  assert(intIn(state.snapshotCount, 1, 200000)
    && (state.snapshotCount === 1 ? previousHash === null : hash(previousHash))
    && chkHistRows(state.rows), 'PAPER_HISTORY_SCOPE');
  const rec = { schemaVersion: 1, id: state.id, pool: state.pool, sequence: state.snapshotCount, previousHash,
    slot: state.last.slot, proof: state.last.proof, feeBasis: state.feeBasis, backendHash: state.backendHash,
    gapCount: state.gapCount, window: state.window,
    ...(state.observationLog ? { observationLog: state.observationLog } : {}),
    ...(state.adaptiveInputBasis ? { adaptiveInputBasis: state.adaptiveInputBasis } : {}),
    ...(state.collectedObservations?.length ? { collectedObservation: state.collectedObservations.at(-1) } : {}),
    rows: state.rows.map((r) => ({
      mode: r.mode, status: r.status, reason: r.reason ?? null, adaptiveReason: r.adaptiveReason ?? null,
      rebalances: r.rebalances ?? 0, claimedFeeXRaw: r.claimedFeeXRaw ?? '0', claimedFeeYRaw: r.claimedFeeYRaw ?? '0',
      maxDrawdownBps: r.maxDrawdownBps ?? null, mappingHash: digest(r.mapping ?? null),
      point: r.points.at(-1)?.slot === state.last.slot ? r.points.at(-1) : null,
      pendingAdaptive: r.pendingAdaptive ?? null, ...(r.feeGrowth ? { feeGrowthHash: digest(r.feeGrowth) } : {}),
      ...(r.feeCarry ? { feeCarry: r.feeCarry } : {}), ...(r.reductions != null ? { reductions: r.reductions } : {}),
      ...(r.entries != null ? { entries: r.entries, turnoverYRaw: r.turnoverYRaw ?? '0',
        lastActionTime: r.lastActionTime ?? null } : {}) })),
    ...(state.snapshotCount === 1 ? { opening: { capital: state.capital, policy: state.policy,
      adaptiveRequest: state.adaptiveRequest ?? null, opening: state.opening,
      researchBinding: state.researchBinding ?? null } } : {}) };
  return { ...rec, recordHash: digest(rec) };
}
export function validateHistoryRecord(record, { id, pool, sequence, previousHash }) {
  const { recordHash, ...body } = record ?? {};
  assert(hash(recordHash) && digest(body) === recordHash && body.schemaVersion === 1 && body.id === id
    && body.pool === pool && body.sequence === sequence && body.previousHash === previousHash
    && chkHistRows(body.rows), 'PAPER_HISTORY_CHAIN');
  return recordHash;
}
export function appendHistoryShard(records, record) {
  assert(Array.isArray(records) && records.length <= HISTORY_SHARD_SIZE, 'PAPER_HISTORY_SHARD');
  const offset = (record.sequence - 1) % HISTORY_SHARD_SIZE;
  if (records.length === offset + 1) {
    return assert(J(records[offset]) === J(record), 'PAPER_HISTORY_ORPHAN_CONFLICT'), records;
  }
  assert(records.length === offset, 'PAPER_HISTORY_SHARD_SEQUENCE');
  if (offset) assert(records[offset - 1].recordHash === record.previousHash, 'PAPER_HISTORY_SHARD_LINK');
  return [...records, record];
}
export function createPaperSnapshotReader({ ROOT, io, idl, cacheLimit = 4 }) {
  assert(intIn(cacheLimit, 0, 4), 'PAPER_SNAPSHOT_CACHE_LIMIT');
  const cache = new Map(), read = async (p, n) => io.boundedRead(await io.safeDataPath(p), n);
  return async function snapshot(p) {
    p = await io.safeDataPath(p);
    const mp = join(p, 'manifest.json'), ap = join(p, 'accounts.json');
    const mb = await read(mp, 16e6), ab = await read(ap, 32e6), ib = await read(idl, 8e6);
    const man = PJ(mb), mHash = sha(mb), aHash = sha(ab), iHash = sha(ib);
    assert(man.commitment === 'finalized' && man.raw?.file === 'accounts.json' && man.raw.sha256 === aHash,
      'PAPER_SNAPSHOT_MANIFEST');
    const key = J([p, mHash, aHash, iHash]), hit = cache.get(key);
    if (hit) return lru(cache, key, hit, cacheLimit), structuredClone(hit);
    const args = ['--capture', p, '--idl', idl];
    const { identity, bins } = io.decodeMarket ? await io.decodeMarket(p, await io.safeDataPath(idl))
      : { identity: await io.run(args, 'inspect-pool.mjs', 3e4), bins: await io.run(args, 'inspect-bins.mjs', 3e4) };
    assert(identity.status === 'IDENTITY_CHECKED_UNVERIFIED' && bins.status === 'BITMAP_COVERAGE_CHECKED_UNVERIFIED'
      && identity.pool === man.pool && bins.pool === man.pool && identity.slot === man.contextSlot
      && bins.slot === man.contextSlot && identity.rawHash === aHash && bins.rawHash === aHash
      && sha(await read(mp, 16e6)) === mHash && sha(await read(ap, 32e6)) === aHash
      && sha(await read(idl, 8e6)) === iHash, 'PAPER_CAPTURE_CHANGED');
    const out = { identity, bins, proof: { path: relative(ROOT, p), manifestHash: mHash, accountsHash: aHash,
      requestedAt: man.requestedAt ?? null, receivedAt: man.receivedAt ?? null } };
    return cacheLimit && lru(cache, key, structuredClone(out), cacheLimit), out;
  };
}
export function snapshotCheckpoint(state) {
  const cp = { ...state, checkpointHash: digest(state) };
  return assert(Buffer.byteLength(J(cp)) <= 32 * 1024 * 1024, 'PAPER_SNAPSHOT_CHECKPOINT_SIZE'), cp;
}
export function readSnapshotCheckpoint(cp, id, pool = null) {
  const { checkpointHash, ...state } = cp ?? {};
  assert(hash(checkpointHash) && digest(state) === checkpointHash && state.id === id
    && (!pool || state.pool === pool) && state.scope === 'PAPER_SNAPSHOT_FIXED_SHARE_ONLY'
    && !state.executionReady && !state.pnlReady, 'PAPER_SNAPSHOT_CHECKPOINT_HASH');
  return state;
}
export const advancePaperCapture = async (state, { load, snapshot, backendHash, now, exit = false }) =>
  advanceSnapshotExperiment(state, { previous: await load(state.last.proof.path), snapshot, backendHash, now, exit });
export function createPaperHistoryStore({ read, atomic }) {
  const path = (d, n) => join(d, 'history-' + String(Math.floor((n - 1) / HISTORY_SHARD_SIZE)).padStart(6, '0')
    + '.json');
  const shard = (d, n) => rdOptJson(read, path(d, n), HISTORY_SHARD_BYTES, []);
  async function append(dir, state, previous) {
    const prior = previous?.historyHead ?? null;
    assert(previous ? previous.snapshotCount + 1 === state.snapshotCount && prior?.sequence === previous.snapshotCount
      : state.snapshotCount === 1, 'PAPER_HISTORY_CHECKPOINT_LINK');
    const record = historyRecord(state, prior?.recordHash ?? null), records = await shard(dir, record.sequence);
    if (prior) {
      const a = path(dir, prior.sequence) === path(dir, record.sequence) ? records : await shard(dir, prior.sequence);
      const off = (prior.sequence - 1) % HISTORY_SHARD_SIZE, tail = a[off];
      assert(Array.isArray(a) && a.length >= off + 1 && a.length <= Math.min(HISTORY_SHARD_SIZE, off + 2) && tail,
        'PAPER_HISTORY_PRIOR_MISSING');
      const link = validateHistoryRecord(tail, { id: state.id, pool: state.pool, sequence: prior.sequence,
        previousHash: tail.previousHash });
      assert(link === prior.recordHash && J(tail) === J(historyRecord(previous, tail.previousHash)),
        'PAPER_HISTORY_PRIOR_MISSING');
    }
    const next = appendHistoryShard(records, record);
    if (next !== records) {
      assert(Buffer.byteLength(J(next)) <= HISTORY_SHARD_BYTES, 'PAPER_HISTORY_SHARD_SIZE');
      await atomic(path(dir, record.sequence), next);
    }
    return { ...state, historyHead: { sequence: record.sequence, recordHash: record.recordHash } };
  }
  async function verify(dir, state, { onRecord, committedPrefix = false } = {}) {
    let previousHash = null, lastSlot = -1, lastRecord = null;
    const head = state.historyHead;
    assert(head?.sequence === state.snapshotCount, 'PAPER_HISTORY_CHECKPOINT_LINK');
    for (let n = 1; n <= head.sequence;) {
      const records = await shard(dir, n), size = Math.min(HISTORY_SHARD_SIZE, head.sequence - n + 1);
      assert(Array.isArray(records) && (records.length === size || (committedPrefix
        && n + size - 1 === head.sequence && records.length >= size && records.length <= HISTORY_SHARD_SIZE)),
      'PAPER_HISTORY_MISSING_OR_EXTRA');
      for (const r of records.slice(0, size)) {
        previousHash = validateHistoryRecord(r, { id: state.id, pool: state.pool, sequence: n, previousHash });
        assert(Number.isSafeInteger(r.slot) && r.slot > lastSlot, 'PAPER_HISTORY_SLOT');
        [lastSlot, lastRecord] = [r.slot, r];
        onRecord?.(r);
        n++;
      }
    }
    assert(previousHash === head.recordHash && lastSlot === state.last.slot
      && J(lastRecord) === J(historyRecord(state, lastRecord.previousHash)), 'PAPER_HISTORY_HEAD_MISMATCH');
    if (!committedPrefix && head.sequence % HISTORY_SHARD_SIZE === 0) {
      assert((await shard(dir, head.sequence + 1)).length === 0, 'PAPER_HISTORY_MISSING_OR_EXTRA');
    }
    return { status: 'LOCAL_HISTORY_CHAIN_VERIFIED', records: head.sequence, headHash: previousHash,
      coverageVerified: false, pnlReady: false };
  }
  return { append, verify };
}
export function createSnapshotStore({ read, atomic, withHistory = false }) {
  const history = withHistory ? createPaperHistoryStore({ read, atomic }) : null;
  async function load(dir, id, pool = null, { optional = false } = {}) {
    const raw = await rdOptJson(read, join(dir, 'checkpoint.json'), 32 * 1024 * 1024, optional ? null : undefined);
    if (optional && raw === null) return null;
    return readSnapshotCheckpoint(raw, id, pool);
  }
  async function save(dir, state, previous = null) {
    if (history) state = await history.append(dir, state, previous);
    return await atomic(join(dir, 'checkpoint.json'), snapshotCheckpoint(state)), state;
  }
  return { load, save };
}
export function freezePaperWindow(frozenAt, days, maxGapSeconds) {
  const durationMs = Math.round(days * 86400000);
  assert(Number.isSafeInteger(frozenAt) && typeof days === 'number' && Number.isFinite(days)
    && durationMs >= 300000 && durationMs <= 30 * 86400000 && Number.isSafeInteger(frozenAt + durationMs)
    && intIn(maxGapSeconds, 10, 3600), 'PAPER_WINDOW_POLICY');
  return { days, startAt: frozenAt, endAt: frozenAt + durationMs, graceMs: maxGapSeconds * 1000, status: 'OBSERVING' };
}
export function paperWindowCapture(window, proof) {
  assert(window?.status === 'OBSERVING', 'PAPER_WINDOW_NOT_ACTIVE');
  const req = Date.parse(proof?.requestedAt), rec = Date.parse(proof?.receivedAt);
  assert(Number.isFinite(req) && Number.isFinite(rec) && req <= rec, 'PAPER_WINDOW_TIME');
  return rec > window.endAt + window.graceMs ? 'MISSED_ENDPOINT' : req >= window.endAt ? 'ENDPOINT' : 'OBSERVATION';
}
export const paperWindowExpired = (w, now) => w?.status === 'OBSERVING' && now > w.endAt + w.graceMs;
export function finishPaperWindow(window, status, at) {
  assert(window?.status === 'OBSERVING' && ['ENDPOINT_OBSERVED', 'MISSED_ENDPOINT', 'PAUSED',
    'SNAPSHOT_LIMIT_REACHED'].includes(status) && Number.isSafeInteger(at), 'PAPER_WINDOW_TERMINATION');
  return { ...window, status, finishedAt: at };
}

export function adaptivePolicy(p) {
  assert(p && intIn(p.cooldownSeconds, 15, 86400) && intIn(p.maxRebalances, 0, 100)
    && Number.isFinite(p.maxTurnoverSol) && p.maxTurnoverSol > 0 && p.maxTurnoverSol <= 100000,
  'PAPER_ADAPTIVE_POLICY');
  return { cooldownSeconds: p.cooldownSeconds, maxRebalances: p.maxRebalances, maxTurnoverSol: p.maxTurnoverSol };
}
export function paperDecisionConfig(riskConfig, controls, tuning, policy, decimalsY = 9) {
  const checked = adaptivePolicy(controls), prefs = strategyTuning(tuning);
  const qDec = validQuoteDecimals(decimalsY) ? decimalsY : 9;
  const loss = Number(raw128(policy.maxLossSolRaw, 128, 'PAPER_ADAPTIVE_RAW')) / 10 ** qDec;
  assert(Number.isFinite(loss) && loss > 0, 'PAPER_ADAPTIVE_LOSS_LIMIT');
  const cfg = { ...riskConfig, ...checked, ...prefs, maxLossSol: Math.min(riskConfig.maxLossSol, loss),
    cooldownSeconds: Math.max(checked.cooldownSeconds, prefs.cooldownSeconds ?? 0) };
  return Engine.config(cfg), cfg;
}
export const paperEnvironment = ({ latest, observations, asOf, cfg }) => ({
  ...Engine.classify({ market: latest, history: observations, lastTime: asOf, marks: [], fills: [] }, cfg),
  markoutBasis: 'UNAVAILABLE_OBSERVED_SHARE_SNAPSHOTS',
});
const mapShareBins = (rows, map, xdec, ydec, chk = false) => rows.map((r) => {
  const b = map.get(r.binId);
  assert(b, 'PAPER_ADAPTIVE_BIN_MISSING');
  const s = raw128(b.liquiditySupplyRaw), v = raw128(r.shareRaw);
  if (chk) assert(s > 0n && v * 10n <= s, 'PAPER_ADAPTIVE_SHARE');
  return { id: r.binId, x: L.rawHuman(txt((v * raw128(b.amountXRaw)) / s), xdec),
    y: L.rawHuman(txt((v * raw128(b.amountYRaw)) / s), ydec) };
});
export function restoreVirtualModel({ state, row, snapshot, reviewed }) {
  const { identity: i, map } = snapshotRows(snapshot), { cfg, latest, observations, asOf } = reviewed;
  const p = row.points.at(-1), xdec = i.sides[0].decimals, ydec = i.sides[1].decimals;
  assert(row.mode === 'adaptive' && ['HOLD_ONLY', 'OPEN_PROXY'].includes(row.status) && p.slot === i.slot
    && state.pool === i.pool && latest.pool === i.pool && asOf >= latest.t, 'PAPER_ADAPTIVE_SCOPE');
  const posBins = mapShareBins(row.status === 'OPEN_PROXY' ? row.mapping?.rows ?? [] : [], map, xdec, ydec, true)
    .filter((b) => b.x > 0 || b.y > 0);
  assert(row.status !== 'OPEN_PROXY' || posBins.length > 0, 'PAPER_ADAPTIVE_EMPTY_POSITION');
  const model = Engine.newState({
    pool: i.pool, entry: posBins.length ? 'position' : p.walletXRaw === '0' ? 'sol' : 'holding',
    meme: L.rawHuman(p.walletXRaw, xdec), sol: L.rawHuman(p.walletYRaw, ydec),
    pendingFeeX: L.rawHuman(p.feeXRaw, xdec), pendingFeeY: L.rawHuman(p.feeYRaw, ydec),
    positionBins: posBins, initialPrice: latest.ref.price, goal: state.adaptiveRequest.goal, allowDispose: false,
  }, cfg);
  model.baseline = { x: L.rawHuman(state.capital.xRaw, xdec), y: L.rawHuman(state.capital.yRaw, ydec) };
  model.initialNav = L.rawHuman(row.initialNavYRaw, ydec);
  model.cost = L.rawHuman(p.costYRaw, ydec);
  model.claimed = { x: L.rawHuman(row.claimedFeeXRaw ?? '0', xdec), y: L.rawHuman(row.claimedFeeYRaw ?? '0', ydec) };
  model.feesEarned = { x: model.claimed.x + model.pendingFees.x, y: model.claimed.y + model.pendingFees.y };
  model.lastActionTime = row.lastActionTime ?? Math.floor(state.frozenAt / 1000);
  model.rebalances = row.rebalances ?? 0;
  model.rebalanceTurnover = L.rawHuman(row.turnoverYRaw ?? '0', ydec);
  const actBin = map.get(i.activeId), actX = actBin ? L.rawHuman(actBin.amountXRaw, xdec) : 0;
  const actY = actBin ? L.rawHuman(actBin.amountYRaw, ydec) : 0, actTot = actX * latest.ref.price + actY;
  const activeBinRatio = actTot > 0 && Number.isFinite(actY / actTot) ? actY / actTot : latest.activeBinRatio ?? null;
  const activeBinAllowed = !!(actBin && raw128(actBin.liquiditySupplyRaw) > 0n
    && !actBin.hasActiveOrders && actTot > 0);
  const activeBinRaw = activeBinAllowed ? { xRaw: actBin.amountXRaw, yRaw: actBin.amountYRaw,
    decimalsX: xdec, decimalsY: ydec } : null;
  const blockedBins = [...map.values()].filter((b) => b.hasActiveOrders || raw128(b.liquiditySupplyRaw) <= 0n)
    .map((b) => b.binId);
  model.lastRegime = state.observationLog?.market?.regime ?? null;
  if (latest.proxyMarkout) model.proxyMarkout = latest.proxyMarkout;
  model.history = observations.slice(0, -1);
  Engine.event(model, cfg, { ...latest, activeBinRatio, activeBinRaw, activeBinAllowed, blockedBins,
    id: 'virtual-market:' + latest.id });
  const bins = [...map.values()];
  const external = bins.flatMap((b) => {
    const x = L.rawHuman(b.amountXRaw, xdec), y = L.rawHuman(b.amountYRaw, ydec);
    return x + y > 0 ? [{ id: b.binId, externalLiquiditySol: x * Engine.price(cfg, b.binId) + y }] : [];
  });
  if (external.length) Engine.event(model, cfg, { type: 'POOL_STATE', id: 'virtual-pool:' + i.rawHash,
    t: latest.t, bins: external });
  return model.lastTime = asOf, { model, identity: i, map, bins };
}
export function reentryBlock(row, cfg, asOf, decimalsY = 9) {
  if (row.status !== 'HOLD_ONLY') return null;
  if (row.lastActionTime != null && asOf - row.lastActionTime < (cfg.cooldownSeconds ?? 0)) {
    return 'PAPER_ADAPTIVE_REENTRY_COOLDOWN';
  }
  const ydec = validQuoteDecimals(decimalsY) ? decimalsY : 9;
  if (rowEntries(row) > 0 && ((row.rebalances ?? 0) >= cfg.maxRebalances
    || raw128(row.turnoverYRaw ?? '0') >= L.scaledFloat(cfg.maxTurnoverSol, ydec))) {
    return 'PAPER_ADAPTIVE_REENTRY_BUDGET';
  }
  return null;
}
export function virtualManagement({ state, row, snapshot, reviewed }) {
  const { cfg, asOf } = reviewed;
  const { model, identity: i, map, bins } = restoreVirtualModel({ state, row, snapshot, reviewed });
  const checkAllocation = (selected) => {
    const mapped = validatedAdaptiveRemap({ row: { ...row, rebalances: row.rebalances ?? 0 },
      selected, snapshot, state, cfg });
    const modelStart = mappedScenarioStart(model, cfg, map, i, row, mapped, selected.action.type);
    return { modelStart, basis: 'OBSERVED_SHARE_PROXY', binCount: mapped.mapping?.rows.length ?? 0,
      principalXRaw: txt(mapped.principalX), principalYRaw: txt(mapped.principalY),
      walletXRaw: txt(mapped.walletX), walletYRaw: txt(mapped.walletY),
      costYRaw: txt(mapped.cost), navYRaw: txt(mapped.nav), turnoverYRaw: txt(mapped.turnover) };
  };
  if (row.status === 'HOLD_ONLY') {
    const blocked = reentryBlock(row, cfg, asOf, i.sides[1].decimals);
    return blocked ? { status: 'RESEARCH_PLAN_PREVIEW_UNVERIFIED', selected: null, reason: blocked }
      : L.previewPlans(model, cfg, { activeId: i.activeId, bins }, { asOf, checkAllocation });
  }
  const position = { position: 'VIRTUAL:' + state.id };
  const operations = { position: position.position, asOf,
    lastActionTime: row.lastActionTime ?? Math.floor(state.frozenAt / 1000),
    rebalances: row.rebalances ?? 0, rebalanceTurnoverSol: L.rawHuman(row.turnoverYRaw ?? '0', i.sides[1].decimals),
    spotTurnoverSol: 0 };
  return L.previewManagement(model, cfg, { activeId: i.activeId, bins },
    { asOf, position, operations, virtualProtection: true, checkAllocation });
}
export function adaptiveIntent({ row, preview, slot, requestedAt, now, reviewHash, delaySeconds = 10 }) {
  const flat = row.status === 'HOLD_ONLY';
  const sel = preview?.status === (flat ? 'RESEARCH_PLAN_PREVIEW_UNVERIFIED'
    : 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED') ? preview.selected : null;
  const action = (sel?.feasible || (!flat && sel?.protectiveExecution && sel?.action?.type === 'REMOVE_AND_HOLD'))
    && (flat ? ['OPEN'] : ['REDUCE', 'REPOSITION', 'REMOVE_AND_HOLD']).includes(sel.action?.type)
    && !sel.action.acquireSol ? sel.action.type : null;
  if (!action) return { pending: null, apply: null, reason: preview?.reason ?? 'PAPER_ADAPTIVE_NO_SELECTION' };
  const p = row.pendingAdaptive;
  if (p && p.action === action && now - p.createdAt <= 600000) {
    return slot > p.slot && requestedAt > p.createdAt && now >= p.createdAt + delaySeconds * 1000
      ? { pending: null, apply: sel, reason: 'PAPER_ADAPTIVE_REVALIDATED' }
      : { pending: p, apply: null, reason: 'PAPER_ADAPTIVE_INTENT_PENDING' };
  }
  return { pending: { action, spec: sel.action.spec ?? null, slot, createdAt: now, reviewHash },
    apply: null, reason: 'PAPER_ADAPTIVE_INTENT_PENDING' };
}
export function remapAdaptive({ row, selected, snapshot, state, cfg }) {
  const { identity: i, map } = snapshotRows(snapshot), ydec = i.sides[1].decimals, pt = row.points.at(-1);
  const opening = selected.action.type === 'OPEN';
  const opCostSol = opening ? cfg.operationCostSol : selected.estimatedOperationCostSol;
  assert(typeof opCostSol === 'number' && Number.isFinite(opCostSol) && opCostSol >= 0, 'PAPER_ADAPTIVE_COST_INVALID');
  const cost = L.scaledFloat(opCostSol, ydec, true), walletX = raw128(pt.walletXRaw), walletY = raw128(pt.walletYRaw);
  const principalX = raw128(pt.principalXRaw), principalY = raw128(pt.principalYRaw);
  const feeX = raw128(pt.feeXRaw), feeY = raw128(pt.feeYRaw);
  assert(cost <= walletY, 'PAPER_ADAPTIVE_COST_UNFUNDED');
  const x = walletX + principalX + feeX, y = walletY + principalY + feeY - cost;
  const oldTurn = raw128(row.turnoverYRaw ?? '0'), price = raw128(pt.priceQ64Raw);
  if (selected.action.type === 'REDUCE') {
    assert(row.status === 'OPEN_PROXY' && Number.isFinite(selected.action.fraction) && selected.action.fraction > 0
      && selected.action.fraction < 1, 'PAPER_ADAPTIVE_REDUCE_FRACTION');
    const frac = L.scaledFloat(selected.action.fraction, 9), den = 1000000000n;
    assert(frac > 0n && frac < den, 'PAPER_ADAPTIVE_REDUCE_FRACTION');
    const rows = row.mapping.rows.map((r) => ({ binId: r.binId,
      shareRaw: txt((raw128(r.shareRaw) * (den - frac)) / den) })).filter((r) => raw128(r.shareRaw) > 0n);
    assert(rows.length && rows.some((r) => raw128(r.shareRaw)
      < raw128(row.mapping.rows.find((m) => m.binId === r.binId).shareRaw)), 'PAPER_ADAPTIVE_REDUCE_DUST');
    const retained = principalForShares(map, rows), dx = principalX - retained.x, dy = principalY - retained.y;
    assert(dx >= 0n && dy >= 0n, 'PAPER_ADAPTIVE_REDUCE_PRINCIPAL');
    const mapping = { ...row.mapping, integerAllocation: null, rows,
      allocation: { ...row.mapping.allocation, shares: rows }, reductionBasis: 'RETAINED_OBSERVED_SHARES' };
    return { mapping, walletX: walletX + dx, walletY: walletY + dy - cost, principalX: retained.x,
      principalY: retained.y, cost, turnover: oldTurn + markY(dx, dy, price), status: 'OPEN_PROXY',
      retainedFees: { x: feeX, y: feeY } };
  }
  if (selected.action.type === 'REMOVE_AND_HOLD') {
    return { mapping: null, walletX: x, walletY: y, principalX: 0n, principalY: 0n, cost,
      turnover: oldTurn + markY(principalX, principalY, price), status: 'HOLD_ONLY' };
  }
  assert((opening ? row.status === 'HOLD_ONLY' : selected.action.type === 'REPOSITION'
    && row.status === 'OPEN_PROXY' && row.rebalances < cfg.maxRebalances)
    && Array.isArray(selected.allocation?.bins) && selected.allocation.bins.length > 0, 'PAPER_ADAPTIVE_REPOSITION');
  const bins = selected.allocation.bins, lo = Math.min(...bins.map((b) => b.binId));
  const hi = Math.max(...bins.map((b) => b.binId)), exitCostRaw = raw128(state.policy.exitCostSolRaw);
  const mapping = mapAllocation({ mode: 'adaptive', row: { family: 'adaptive', action: { type: 'OPEN' },
    feasible: true, allocation: { ...selected.allocation, lowerBinId: lo, upperBinId: hi } }, identity: i, map,
  budget: { allowDispose: false, memeRaw: txt(x), solRaw: txt(y),
    minSolReserve: Math.max(cfg.minSolReserve, L.rawHuman(state.policy.exitCostSolRaw, ydec)),
    operationCostSol: 0, maxBinShare: cfg.maxBinShare } });
  const d = mapping.integerAllocation, dx = raw128(d.totalMemeRaw), dy = raw128(d.totalSolRaw);
  const entries = rowEntries(row), reentry = opening && entries > 0;
  assert(!reentry || (row.rebalances ?? 0) < cfg.maxRebalances, 'PAPER_ADAPTIVE_REENTRY_BUDGET');
  const turnover = opening && !reentry ? oldTurn
    : oldTurn + markY(principalX, principalY, price) + markY(dx, dy, price);
  assert(turnover <= L.scaledFloat(cfg.maxTurnoverSol, ydec) && y - dy >= exitCostRaw,
    'PAPER_ADAPTIVE_TURNOVER_OR_RESERVE');
  const principal = principalForShares(map, mapping.rows);
  return { mapping, walletX: x - dx, walletY: y - dy, principalX: principal.x, principalY: principal.y,
    cost, turnover, status: 'OPEN_PROXY' };
}
export function validatedAdaptiveRemap(args) {
  const { row, state } = args, r = remapAdaptive(args), pt = row.points.at(-1), fees = r.retainedFees ?? zeroXY();
  const nav = markY(r.walletX + r.principalX + fees.x, r.walletY + r.principalY + fees.y, raw128(pt.priceQ64Raw));
  assert(nav <= raw128(pt.navYRaw), 'PAPER_ADAPTIVE_NAV_INCREASE_ON_ACTION');
  if (r.status === 'OPEN_PROXY') {
    const initial = raw128(row.initialNavYRaw), prev = raw128(pt.peakYRaw), peak = nav > prev ? nav : prev;
    assert(initial - nav < raw128(state.policy.maxLossSolRaw) && ddBps(nav, peak) < BigInt(state.policy.maxDrawdownBps),
      'PAPER_ADAPTIVE_POST_ACTION_RISK_LIMIT');
  }
  return { ...r, nav };
}
export function mappedScenarioStart(model, cfg, map, i, row, mapped, action) {
  const state = structuredClone(model), xdec = i.sides[0].decimals, ydec = i.sides[1].decimals;
  const h = (v, d) => L.rawHuman(txt(v), d);
  state.wallet = { x: h(mapped.walletX, xdec), y: h(mapped.walletY, ydec) };
  state.bins = mapShareBins(mapped.mapping?.rows ?? [], map, xdec, ydec)
    .map((b) => ({ ...b, liquidity: b.x * Engine.price(cfg, b.id) + b.y }));
  state.pendingFees = mapped.retainedFees ? { x: h(mapped.retainedFees.x, xdec), y: h(mapped.retainedFees.y, ydec) }
    : { x: 0, y: 0 };
  if (!mapped.retainedFees) {
    state.claimed = { x: state.claimed.x + model.pendingFees.x, y: state.claimed.y + model.pendingFees.y };
  }
  state.cost = model.cost + h(mapped.cost, ydec);
  state.rebalanceTurnover = h(mapped.turnover, ydec);
  state.rebalances = (row.rebalances ?? 0)
    + (action === 'REPOSITION' || (action === 'OPEN' && rowEntries(row) > 0) ? 1 : 0);
  state.lastActionTime = state.lastTime;
  state.status = mapped.status === 'OPEN_PROXY' ? 'OPEN' : 'FLAT';
  return state.pending = null, state;
}

export const PAPER_SNAPSHOT_LIMIT = 200000, PAPER_FEE_BASIS = INTERVAL_FEE_BASIS;
function snapFacts(snapshot) {
  const { identity: i, map } = snapshotRows(snapshot), active = map.get(i.activeId);
  assert(active && raw128(active.priceQ64Raw) > 0n && i.sides?.length === 2
    && validQuoteOrientation(i.orientation, i.sides[1].decimals), 'PAPER_SNAPSHOT_MARK_UNAVAILABLE');
  const p = snapshot.proof, req = Date.parse(p?.requestedAt), rec = Date.parse(p?.receivedAt);
  assert(typeof p?.path === 'string' && hash(p.manifestHash) && p.accountsHash === i.rawHash
    && Number.isFinite(req) && Number.isFinite(rec) && req <= rec, 'PAPER_SNAPSHOT_TIME_OR_PROOF');
  return { i, map, price: raw128(active.priceQ64Raw), proof: p, requested: req, received: rec };
}
function samplePoint({ slot, received, price, wallet, principal: p, fees, initial, hold, peak, cost, status }) {
  const nav = markY(wallet.x + p.x + fees.x, wallet.y + p.y + fees.y, price);
  const nextPeak = nav > peak ? nav : peak;
  return { slot, receivedAt: received, priceQ64Raw: txt(price), walletXRaw: txt(wallet.x), walletYRaw: txt(wallet.y),
    principalXRaw: txt(p.x), principalYRaw: txt(p.y), feeXRaw: txt(fees.x), feeYRaw: txt(fees.y), costYRaw: txt(cost),
    navYRaw: txt(nav), pnlYRaw: txt(nav - initial), excessVsHoldYRaw: txt(nav - hold),
    drawdownBps: Number(ddBps(nav, nextPeak)), peakYRaw: txt(nextPeak), status };
}
export function openSnapshotExperiment({ id, snapshot, report, budget, policy, backendHash, frozenAt,
  adaptiveOnly = false }) {
  assert(typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) && hash(backendHash)
    && Number.isSafeInteger(frozenAt), 'PAPER_SNAPSHOT_EXPERIMENT_ID');
  const a = snapFacts(snapshot);
  assert(a.received <= frozenAt, 'PAPER_SNAPSHOT_OPENING_FUTURE');
  assert(intIn(policy?.maxDrawdownBps, 1, 10000) && intIn(policy?.maxGapSeconds, 10, 3600),
    'PAPER_SNAPSHOT_RISK_POLICY');
  assert(frozenAt - a.received <= policy.maxGapSeconds * 1000, 'PAPER_SNAPSHOT_OPENING_STALE');
  const exitCost = raw128(policy.exitCostSolRaw, 64), maxLoss = raw128(policy.maxLossSolRaw, 64);
  assert(maxLoss > 0n, 'PAPER_SNAPSHOT_RISK_POLICY');
  const mapping = adaptiveOnly ? { status: 'PAPER_SHARE_DIAGNOSTIC_UNVERIFIED',
    rows: ['NO_LP', 'adaptive'].map((mode) => ({ mode, status: 'NO_LP', reason: null, rows: [] })) }
    : mapPaperPlans({ snapshot, report, budget });
  assert(mapping.status === 'PAPER_SHARE_DIAGNOSTIC_UNVERIFIED', 'PAPER_SNAPSHOT_MAPPING_BLOCKED');
  const capital = { x: raw128(budget.memeRaw, 64), y: raw128(budget.solRaw, 64) };
  const initial = markY(capital.x, capital.y, a.price);
  assert(initial > 0n, 'PAPER_SNAPSHOT_CAPITAL');
  const rows = mapping.rows.map((r) => {
    const base = { mode: r.mode, mapping: r, initialNavYRaw: txt(initial), points: [],
      status: r.status === 'BLOCKED' ? 'BLOCKED' : r.status === 'NO_LP' ? 'HOLD_ONLY' : 'OPEN_PROXY',
      reason: r.reason ?? null };
    if (base.status === 'BLOCKED') return base;
    try {
      const d = r.integerAllocation, opened = base.status === 'OPEN_PROXY';
      const cost = opened ? raw128(d.modelCostReserveRaw, 64) : 0n;
      const wallet = { x: capital.x - (opened ? raw128(d.totalMemeRaw, 64) : 0n),
        y: capital.y - (opened ? raw128(d.totalSolRaw, 64) + cost : 0n) };
      assert(wallet.x >= 0n && wallet.y >= 0n && (!opened || wallet.y >= exitCost),
        'PAPER_SNAPSHOT_WALLET_OR_EXIT_RESERVE');
      const p = opened ? principalForShares(a.map, r.rows) : zeroXY();
      const pt = samplePoint({ slot: a.i.slot, received: a.received, price: a.price, wallet, principal: p,
        fees: zeroXY(), initial, hold: initial, peak: initial, cost, status: base.status });
      if (opened) assert(initial - BigInt(pt.navYRaw) < maxLoss && pt.drawdownBps < policy.maxDrawdownBps,
        'PAPER_SNAPSHOT_OPENING_RISK_LIMIT');
      return { ...base, points: [pt], pointsDropped: 0, maxDrawdownBps: pt.drawdownBps, claimedFeeXRaw: '0',
        claimedFeeYRaw: '0', ...(r.mode === 'adaptive' ? { entries: opened ? 1 : 0 } : {}) };
    } catch (e) { return { ...base, status: 'BLOCKED', reason: errorCode(e, 'PAPER_SNAPSHOT_OPEN_FAILED') }; }
  });
  return { schemaVersion: 1, scope: 'PAPER_SNAPSHOT_FIXED_SHARE_ONLY',
    ...(adaptiveOnly ? { strategyScope: 'ADAPTIVE_ONLY' } : {}), status: 'SNAPSHOT_RESEARCH_UNVERIFIED',
    id, pool: a.i.pool, mintX: a.i.mintX, mintY: a.i.mintY, decimalsX: a.i.sides[0].decimals,
    decimalsY: a.i.sides[1].decimals, frozenAt, backendHash,
    policy: { ...policy, exitCostSolRaw: txt(exitCost), maxLossSolRaw: txt(maxLoss) },
    capital: { xRaw: txt(capital.x), yRaw: txt(capital.y) },
    opening: { slot: a.i.slot, proof: a.proof, priceQ64Raw: txt(a.price) }, last: { slot: a.i.slot, proof: a.proof },
    snapshotCount: 1, feeBasis: PAPER_FEE_BASIS, gapCount: 0, rows, ...RO3, protocolExact: false,
    coverageVerified: false, calibrated: false, limitations: LIMITATIONS.PAPER_SNAPSHOT };
}
export function advanceSnapshotExperiment(state, { previous, snapshot, backendHash, now, exit = false }) {
  assert(state?.scope === 'PAPER_SNAPSHOT_FIXED_SHARE_ONLY' && state.status === 'SNAPSHOT_RESEARCH_UNVERIFIED'
    && state.backendHash === backendHash && state.feeBasis === PAPER_FEE_BASIS && !state.executionReady
    && !state.pnlReady && intIn(state.snapshotCount, 0, PAPER_SNAPSHOT_LIMIT - 1) && Array.isArray(state.rows)
    && (state.strategyScope === 'ADAPTIVE_ONLY'
      ? state.rows.length === 2 && state.rows[0].mode === 'NO_LP' && state.rows[1].mode === 'adaptive'
      : state.rows.length === 8 && state.rows.every((r, i) => r.mode === snapModes[i])),
  'PAPER_SNAPSHOT_CHECKPOINT_SCOPE');
  const b = snapFacts(previous), c = snapFacts(snapshot);
  sameFields(b.i, c.i, poolKeys, 'PAPER_SNAPSHOT_SCOPE_CHANGED');
  assert(b.i.sides.every((v, n) => v.mint === c.i.sides[n].mint && v.decimals === c.i.sides[n].decimals),
    'PAPER_SNAPSHOT_SCOPE_CHANGED');
  assert(state.last.slot === b.i.slot && state.last.proof.manifestHash === b.proof.manifestHash
    && state.last.proof.accountsHash === b.proof.accountsHash && state.pool === c.i.pool
    && state.mintX === c.i.mintX && state.mintY === c.i.mintY && state.decimalsX === c.i.sides[0].decimals
    && state.decimalsY === c.i.sides[1].decimals, 'PAPER_SNAPSHOT_CHECKPOINT_BINDING');
  assert(c.i.slot > b.i.slot && c.requested > state.frozenAt && c.requested >= b.received && c.received <= now,
    'PAPER_SNAPSHOT_ORDER_OR_LOOKAHEAD');
  const gap = c.received - b.received > state.policy.maxGapSeconds * 1000;
  const initial = markY(raw128(state.capital.xRaw), raw128(state.capital.yRaw), raw128(state.opening.priceQ64Raw));
  const hold = markY(raw128(state.capital.xRaw), raw128(state.capital.yRaw), c.price);
  assert(initial > 0n && state.rows.every((r) => r.initialNavYRaw === txt(initial)), 'PAPER_BASELINE_CHANGED');
  const maxLoss = raw128(state.policy.maxLossSolRaw), maxDd = BigInt(state.policy.maxDrawdownBps);
  const rows = state.rows.map((r) => {
    if (r.status === 'BLOCKED') return r;
    const last = r.points.at(-1), { feeCarry: _prevCarry, ...restR } = r;
    try {
      assert(last && last.slot === b.i.slot, 'PAPER_SNAPSHOT_ROW_STALE');
      let wallet = { x: raw128(last.walletXRaw), y: raw128(last.walletYRaw) }, p = zeroXY(), fees = zeroXY();
      let cost = raw128(last.costYRaw), status = r.status, reason = r.reason;
      let claimedX = raw128(r.claimedFeeXRaw ?? '0'), claimedY = raw128(r.claimedFeeYRaw ?? '0');
      let peak = raw128(last.peakYRaw), feeGrowth = r.feeGrowth ?? [], feeCarry = r.feeCarry ?? null;
      if (status === 'OPEN_PROXY') {
        assert(!gap, 'PAPER_SNAPSHOT_GAP');
        p = principalForShares(c.map, r.mapping.rows);
        const iv = intervalFees(b.map, c.map, r.mapping.rows, feeGrowth);
        fees = { x: iv.fees.x + raw128(feeCarry?.xRaw ?? '0'), y: iv.fees.y + raw128(feeCarry?.yRaw ?? '0') };
        feeGrowth = iv.growth;
        const nav = markY(wallet.x + p.x + fees.x, wallet.y + p.y + fees.y, c.price);
        peak = nav > peak ? nav : peak;
        if (exit || initial - nav >= maxLoss || ddBps(nav, peak) >= maxDd) {
          const feeCost = raw128(state.policy.exitCostSolRaw);
          assert(wallet.y + p.y + fees.y >= feeCost, 'PAPER_SNAPSHOT_EXIT_COST_UNFUNDED');
          claimedX += fees.x;
          claimedY += fees.y;
          wallet = { x: wallet.x + p.x + fees.x, y: wallet.y + p.y + fees.y - feeCost };
          cost += feeCost;
          [p, fees, feeGrowth, feeCarry] = [zeroXY(), zeroXY(), [], null];
          [status, reason] = ['EXITED_PROXY', exit ? 'MANUAL_VIRTUAL_EXIT' : 'RISK_VIRTUAL_EXIT'];
        }
      }
      if (r.mode === 'adaptive' && state.adaptiveRequest && status === 'HOLD_ONLY') {
        const nav = markY(wallet.x, wallet.y, c.price), hi = nav > peak ? nav : peak;
        if (initial - nav >= maxLoss || ddBps(nav, hi) >= maxDd) {
          [status, reason] = ['EXITED_PROXY', 'RISK_FLAT_INVENTORY_STOP'];
        }
      }
      const pt = samplePoint({ slot: c.i.slot, received: c.received, price: c.price, wallet, principal: p, fees,
        initial, hold, peak, cost, status }), points = [...r.points, pt];
      return { ...restR, status, reason, feeGrowth, ...(feeCarry ? { feeCarry } : {}),
        ...(status === 'EXITED_PROXY' ? { pendingAdaptive: null } : {}), claimedFeeXRaw: txt(claimedX),
        claimedFeeYRaw: txt(claimedY), points: points.slice(-1000),
        pointsDropped: (r.pointsDropped ?? 0) + Math.max(0, points.length - 1000),
        maxDrawdownBps: Math.max(r.maxDrawdownBps ?? 0, pt.drawdownBps) };
    } catch (e) {
      return { ...restR, status: 'BLOCKED', reason: errorCode(e, 'PAPER_SNAPSHOT_UPDATE_FAILED'),
        blockedAtSlot: c.i.slot, pendingAdaptive: null };
    }
  });
  return { ...state, last: { slot: c.i.slot, proof: c.proof }, snapshotCount: state.snapshotCount + 1,
    gapCount: (state.gapCount ?? 0) + (gap ? 1 : 0), rows };
}
export function updateAdaptiveSnapshot(state, { snapshot, reviewed, preview, reviewHash, now }) {
  const row = state.rows.find((r) => r.mode === 'adaptive');
  if (!state.adaptiveRequest || !['HOLD_ONLY', 'OPEN_PROXY'].includes(row?.status)) return state;
  assert(intIn(now) && now >= Date.parse(snapshot.proof.receivedAt) && hash(reviewHash),
    'PAPER_ADAPTIVE_REVIEW_BINDING');
  const c = snapFacts(snapshot);
  assert(state.last.slot === c.i.slot && state.last.proof.accountsHash === c.proof.accountsHash,
    'PAPER_ADAPTIVE_POINT_SCOPE');
  const intent = adaptiveIntent({ row, preview, slot: c.i.slot, requestedAt: c.requested, now, reviewHash,
    delaySeconds: Math.max(1, reviewed.cfg.executionDelaySeconds) });
  let next = { ...row, pendingAdaptive: intent.pending, adaptiveReason: intent.reason,
    adaptiveDecisions: (row.adaptiveDecisions ?? 0)
      + (preview?.selected && (preview.selected.feasible || preview.selected.protectiveExecution) ? 1 : 0) };
  const blocked = reentryBlock(row, reviewed.cfg, reviewed.asOf ?? reviewed.latest.t, state.decimalsY ?? 9);
  if (blocked) {
    return { ...state, rows: state.rows.map((r) => (r === row ? { ...next, pendingAdaptive: null,
      adaptiveReason: blocked } : r)) };
  }
  if (intent.apply) {
    try {
      const r = validatedAdaptiveRemap({ row: { ...row, rebalances: row.rebalances ?? 0 },
        selected: intent.apply, snapshot, state, cfg: reviewed.cfg });
      const last = row.points.at(-1), initial = raw128(row.initialNavYRaw);
      const hold = markY(raw128(state.capital.xRaw), raw128(state.capital.yRaw), c.price);
      const pt = samplePoint({ slot: c.i.slot, received: c.received, price: c.price,
        wallet: { x: r.walletX, y: r.walletY }, principal: { x: r.principalX, y: r.principalY },
        fees: r.retainedFees ?? zeroXY(), initial, hold, peak: raw128(last.peakYRaw),
        cost: raw128(last.costYRaw) + r.cost, status: r.status });
      assert(BigInt(pt.navYRaw) === r.nav, 'PAPER_ADAPTIVE_PREFLIGHT_ACCOUNTING_MISMATCH');
      const action = intent.apply.action.type, entries = rowEntries(row);
      next = { ...next, mapping: r.mapping, feeGrowth: [], status: r.status, pendingAdaptive: null,
        feeCarry: r.retainedFees ? { xRaw: txt(r.retainedFees.x), yRaw: txt(r.retainedFees.y) } : null,
        ...(action === 'REDUCE' ? { reductions: (row.reductions ?? 0) + 1 } : {}),
        reason: r.status === 'HOLD_ONLY' ? 'VIRTUAL_T10_REMOVE' : null,
        segmentOpening: r.status === 'OPEN_PROXY' ? { slot: c.i.slot, proof: c.proof } : null,
        lastActionTime: Math.floor(c.received / 1000), entries: entries + (action === 'OPEN' ? 1 : 0),
        rebalances: (row.rebalances ?? 0) + (action === 'REPOSITION' || (action === 'OPEN' && entries > 0) ? 1 : 0),
        turnoverYRaw: txt(r.turnover), points: [...row.points.slice(0, -1), pt],
        claimedFeeXRaw: txt(raw128(row.claimedFeeXRaw ?? '0') + (r.retainedFees ? 0n : raw128(last.feeXRaw))),
        claimedFeeYRaw: txt(raw128(row.claimedFeeYRaw ?? '0') + (r.retainedFees ? 0n : raw128(last.feeYRaw))),
        maxDrawdownBps: Math.max(row.maxDrawdownBps ?? 0, pt.drawdownBps), adaptiveReason: 'VIRTUAL_T10_' + action };
    } catch (e) {
      next = { ...next, pendingAdaptive: null, adaptiveReason: errorCode(e, 'PAPER_ADAPTIVE_REMAP_BLOCKED') };
    }
  }
  return { ...state, rows: state.rows.map((r) => (r === row ? next : r)) };
}
export const paperEnvelope = Object.freeze({ schemaVersion: 1, scope: 'PAPER_AUTO_RESEARCH_ONLY', ...RO3,
  protocolExact: false });
export const paperStatus = (pool, status, fields = {}) =>
  ({ ...paperEnvelope, pool, status, running: false, checkpointFresh: false, rows: [], ...fields });
export function nextPaperCapture(state, market) {
  assert(state?.pool === market?.pool && state.mintX === market.mintX && state.mintY === market.mintY
    && Number.isSafeInteger(market.slot) && hash(market.rawHash), 'PAPER_AUTO_SCOPE');
  assert(market.slot >= state.last.slot, 'PAPER_AUTO_SLOT_REGRESSED');
  return market.slot === state.last.slot
    ? (assert(market.rawHash === state.last.proof.accountsHash, 'PAPER_AUTO_SAME_SLOT_CONFLICT'), false) : true;
}
const visRows = (s) => s.rows.filter((r) => s.strategyScope !== 'ADAPTIVE_ONLY' || r.mode === 'adaptive');
export function pairedObservation(state) {
  const base = state.rows.find((r) => r.mode === 'NO_LP'), b = base?.points?.at(-1), n = state.snapshotCount;
  const count = (r) => (r.pointsDropped ?? 0) + (r.points?.length ?? 0);
  const signed = (v) => typeof v === 'string' && /^-?\d{1,80}$/.test(v);
  const eligible = [INTERVAL_FEE_BASIS, 'FROZEN_FEE_FLOW_DILUTION_PROXY_V1'].includes(state.feeBasis)
    && state.gapCount === 0 && intIn(n, 2) && base?.status === 'HOLD_ONLY' && b?.slot === state.last.slot
    && count(base) === n && signed(b.navYRaw) && signed(base.initialNavYRaw) && BigInt(base.initialNavYRaw) > 0n;
  const rows = visRows(state).map((r) => {
    const p = r.points?.at(-1);
    let status = 'UNPAIRED_OBSERVATION', alpha = null;
    if (r.status === 'BLOCKED') status = 'BLOCKED_PATH';
    else if (eligible && ['HOLD_ONLY', 'OPEN_PROXY', 'EXITED_PROXY'].includes(r.status) && p?.slot === b.slot
      && p.receivedAt === b.receivedAt && p.priceQ64Raw === b.priceQ64Raw && r.initialNavYRaw === base.initialNavYRaw
      && count(r) === n && signed(p.navYRaw) && signed(p.excessVsHoldYRaw)
      && BigInt(p.navYRaw) - BigInt(b.navYRaw) === BigInt(p.excessVsHoldYRaw)) {
      [status, alpha] = ['PAIRED_OBSERVED_PREFIX_ONLY', p.excessVsHoldYRaw];
    }
    return { mode: r.mode, status, excessVsHoldYRaw: alpha, observedPoints: count(r),
      lastObservedSlot: p?.slot ?? null };
  });
  return { scope: 'SAME_EXPERIMENT_OBSERVED_PREFIX_ONLY', openingSlot: state.opening?.slot ?? null,
    endSlot: state.last.slot, gapCount: state.gapCount ?? null, totalStrategies: rows.length,
    pairedStrategies: rows.filter((r) => r.status === 'PAIRED_OBSERVED_PREFIX_ONLY').length,
    blockedStrategies: rows.filter((r) => r.status === 'BLOCKED_PATH').length,
    unpairedStrategies: rows.filter((r) => r.status === 'UNPAIRED_OBSERVATION').length,
    completeEvaluationWindow: eligible && state.window?.status === 'ENDPOINT_OBSERVED', rankingReady: false, rows };
}
export function completedPaperEvaluation(state, comparison = pairedObservation(state)) {
  if (!comparison.completeEvaluationWindow) return null;
  const rows = [], excluded = [], initial = BigInt(state.rows.find((r) => r.mode === 'NO_LP').initialNavYRaw);
  for (const row of visRows(state)) {
    const paired = comparison.rows.find((r) => r.mode === row.mode), pt = row.points?.at(-1);
    if (paired?.status !== 'PAIRED_OBSERVED_PREFIX_ONLY'
      || (row.mode === 'adaptive' && (!state.adaptiveRequest || !(row.adaptiveDecisions > 0)))) {
      excluded.push({ mode: row.mode, reason: row.mode === 'adaptive' && !(row.adaptiveDecisions > 0)
        ? 'NO_ADAPTIVE_MODEL_DECISIONS' : paired?.status ?? 'UNPAIRED' });
      continue;
    }
    try {
      const alpha = BigInt(pt.excessVsHoldYRaw), pnl = BigInt(pt.pnlYRaw), dd = row.maxDrawdownBps ?? pt.drawdownBps;
      assert(intIn(dd, 0, 10000), 'PAPER_EVALUATION_METRICS');
      const totalX = BigInt(row.claimedFeeXRaw ?? '0') + BigInt(pt.feeXRaw);
      const totalY = BigInt(row.claimedFeeYRaw ?? '0') + BigInt(pt.feeYRaw);
      const feeMark = markY(totalX, totalY, BigInt(pt.priceQ64Raw)), score = alpha * 20000n - BigInt(dd) * initial;
      rows.push({ mode: row.mode, score, alphaBps: Number((alpha * 1000000n) / initial) / 100,
        netReturnBps: Number((pnl * 1000000n) / initial) / 100, maxDrawdownBps: dd,
        feeMarkYRaw: txt(feeMark), costYRaw: pt.costYRaw });
    } catch { excluded.push({ mode: row.mode, reason: 'PAPER_EVALUATION_METRICS' }); }
  }
  rows.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : a.mode.localeCompare(b.mode)));
  return { scope: 'COMPLETED_WINDOW_PROXY_ONLY', objective: 'NET_ALPHA_BPS_MINUS_HALF_MAX_DRAWDOWN_BPS',
    rows: rows.map(({ score, ...r }) => ({ ...r, scoreBps: Number((score * 100n) / (2n * initial)) / 100 })),
    excluded, allStrategiesCompared: !excluded.length, parameterSelection: false };
}
export function paperPublic(state, job, { now, maxAgeMs }) {
  const rec = Date.parse(state.last.proof.receivedAt), lim = Math.min(maxAgeMs, state.policy.maxGapSeconds * 1000);
  const fresh = Number.isFinite(rec) && rec <= now && now - rec <= lim;
  const comparison = pairedObservation(state);
  comparison.completedEvaluation = completedPaperEvaluation(state, comparison);
  const w = state.window ? { ...state.window, status: state.window.status === 'ENDPOINT_OBSERVED'
    ? 'ENDPOINT_OBSERVED' : job.running === false ? job.status : state.window.status } : null;
  const adaptive = state.rows.find((r) => r.mode === 'adaptive'), d = state.observationLog?.decision;
  const ids = adaptive?.status === 'OPEN_PROXY'
    ? (adaptive.mapping?.rows ?? []).map((r) => r.binId).filter(Number.isInteger) : [];
  const currentDecision = d ? { slot: d.slot, observedAt: d.observedAt,
    regime: state.observationLog?.market?.regime ?? null, action: d.selected?.action ?? null,
    family: d.selected?.family ?? null, reason: d.reason ?? null, outcome: d.outcome ?? null,
    candidateCount: d.candidateCount ?? null,
    feasibleCount: Array.isArray(d.groups) ? d.groups.reduce((n, g) => n + (g.feasible ?? 0), 0) : null } : null;
  return paperStatus(state.pool, job.status, {
    id: state.id, decimalsX: state.decimalsX ?? null, decimalsY: state.decimalsY ?? 9,
    reason: job.reason ?? null, running: job.running === true, slot: state.last.slot, receivedAt: rec,
    checkpointFresh: fresh && job.status === 'UPDATED_UNVERIFIED', snapshotCount: state.snapshotCount,
    planBasis: state.researchBinding?.planBasis ?? null, adaptiveInputBasis: state.adaptiveInputBasis ?? null,
    featureCollection: job.features ? { ...job.features, observation: undefined } : null,
    optimization: state.researchBinding?.optimization ?? null, window: w,
    collectedObservationCount: state.collectedObservations?.length ?? 0, feeBasis: state.feeBasis ?? null,
    endpointObserved: w?.status === 'ENDPOINT_OBSERVED', historyHead: state.historyHead ?? null, currentDecision,
    positionRange: ids.length ? { lower: Math.min(...ids), upper: Math.max(...ids), binCount: ids.length } : null,
    comparison, strategyScope: state.strategyScope ?? 'LEGACY_COMPARISON',
    rows: visRows(state).map((r) => {
      const p = r.status === 'BLOCKED' ? null : r.points.at(-1);
      const fx = p ? BigInt(r.claimedFeeXRaw ?? '0') + BigInt(p.feeXRaw) : 0n;
      const fy = p ? BigInt(r.claimedFeeYRaw ?? '0') + BigInt(p.feeYRaw) : 0n;
      const fm = p && /^\d+$/.test(p.priceQ64Raw ?? '') ? markY(fx, fy, BigInt(p.priceQ64Raw)) : fy;
      return { mode: r.mode, status: r.status, reason: r.reason, adaptiveReason: r.adaptiveReason ?? null,
        rebalances: r.rebalances ?? 0, entries: r.entries ?? null, turnoverYRaw: r.turnoverYRaw ?? '0',
        initialNavYRaw: r.initialNavYRaw, latest: p ? { navYRaw: p.navYRaw, pnlYRaw: p.pnlYRaw,
          excessVsHoldYRaw: comparison.rows.find((v) => v.mode === r.mode)?.excessVsHoldYRaw ?? null,
          costYRaw: p.costYRaw, feeXRaw: p.feeXRaw, feeYRaw: p.feeYRaw, totalFeeXRaw: txt(fx), totalFeeYRaw: txt(fy),
          totalFeeMarkYRaw: txt(fm), drawdownBps: p.drawdownBps, maxDrawdownBps: r.maxDrawdownBps ?? p.drawdownBps,
          pointsDropped: r.pointsDropped ?? 0 } : null };
    }) });
}

export const REPORT_REGIMES = ['HEALTHY_RANGE', 'UPTREND', 'DOWNTREND',
  'DISTRIBUTION_RANGE', 'DEAD_RANGE', 'STRESS', 'UNKNOWN'];
export function createPaperReport(state, { maxChartPoints = 2000 } = {}) {
  const ms = (r) => Date.parse(r.proof?.receivedAt);
  const fee = (r) => ({ x: int80(r.claimedFeeXRaw ?? '0') + int80(r.point.feeXRaw),
    y: int80(r.claimedFeeYRaw ?? '0') + int80(r.point.feeYRaw) });
  const hold = (p) => ({ x: int80(p.walletXRaw) + int80(p.principalXRaw) + int80(p.feeXRaw),
    y: int80(p.walletYRaw) + int80(p.principalYRaw) + int80(p.feeYRaw) });
  const pair = (rec, row, base) => {
    const p = row?.point, b = base?.point;
    assert(p && b && ['HOLD_ONLY', 'OPEN_PROXY', 'EXITED_PROXY'].includes(row.status) && base.status === 'HOLD_ONLY'
      && p.slot === rec.slot && b.slot === rec.slot && p.receivedAt === b.receivedAt && p.receivedAt === ms(rec)
      && p.priceQ64Raw === b.priceQ64Raw, 'PAPER_REPORT_UNPAIRED');
    const price = int80(p.priceQ64Raw), nav = int80(p.navYRaw), h = hold(p), f = fee(row), cost = int80(p.costYRaw);
    assert(price > 0n && h.x >= 0n && h.y >= 0n && f.x >= 0n && f.y >= 0n && cost >= 0n
      && markY(h.x, h.y, price) === nav && nav - int80(b.navYRaw) === int80(p.excessVsHoldYRaw),
    'PAPER_REPORT_ACCOUNTING');
    const deployed = markY(int80(p.principalXRaw), int80(p.principalYRaw), price);
    assert(deployed >= 0n && deployed <= nav, 'PAPER_REPORT_DEPLOYED_CAPITAL');
    return { price, nav, h, f, cost, deployed, status: row.status, alpha: int80(p.excessVsHoldYRaw),
      drawdownBps: p.drawdownBps };
  };
  const adDec = (d) => !!d && d.kind !== 'INITIAL_CONTROLS' && d.reason !== 'INITIAL_FROZEN_CONTROLS'
    && (d.kind === 'ADAPTIVE_MODEL' || (!d.kind && !!d.inputHash));
  const envOf = (prev, curr) => {
    const m = prev.observationLog?.market;
    return (!REPORT_REGIMES.includes(m?.regime) || m.regime === 'UNKNOWN' || !m.inputBasis
      || !Number.isFinite(m.asOf) || !Number.isFinite(m.observationTime) || m.observationTime > m.asOf
      || m.asOf * 1000 > ms(prev) || !Number.isFinite(m.referenceExpiresAt)
      || m.referenceExpiresAt * 1000 < ms(curr)) ? 'UNKNOWN' : m.regime;
  };
  const sumKeys = ['netYRaw', 'alphaYRaw', 'feeAccrualYRaw', 'priorHoldingsRepriceYRaw', 'operationCostYRaw',
    'inventoryConversionResidualYRaw'];
  const cell = () => ({ intervals: 0, observedMs: 0, missingIntervals: 0, missingMs: 0, openMs: 0, flatMs: 0,
    exitedMs: 0, deployedLamportMs: 0n, navLamportMs: 0n, ...Object.fromEntries(sumKeys.map((k) => [k, 0n])) });
  const accum = (c, d, el, a) => {
    c.intervals++;
    c.observedMs += el;
    c[a.status === 'OPEN_PROXY' ? 'openMs' : a.status === 'EXITED_PROXY' ? 'exitedMs' : 'flatMs'] += el;
    c.deployedLamportMs += a.deployed * BigInt(el);
    c.navLamportMs += a.nav * BigInt(el);
    for (const k of sumKeys) c[k] += d[k];
  };
  const interval = (a, b) => {
    assert(b.f.x >= a.f.x && b.f.y >= a.f.y && b.cost >= a.cost, 'PAPER_REPORT_COUNTER_REGRESSED');
    const netYRaw = b.nav - a.nav, alphaYRaw = b.alpha - a.alpha, operationCostYRaw = b.cost - a.cost;
    const feeAccrualYRaw = markY(b.f.x - a.f.x, b.f.y - a.f.y, b.price);
    const priorHoldingsRepriceYRaw = markY(a.h.x, a.h.y, b.price) - a.nav;
    return { netYRaw, alphaYRaw, feeAccrualYRaw, priorHoldingsRepriceYRaw, operationCostYRaw,
      inventoryConversionResidualYRaw: netYRaw - feeAccrualYRaw - priorHoldingsRepriceYRaw + operationCostYRaw };
  };
  const enc = (v) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'bigint' ? txt(x) : x]));
  const encCell = (c, init) => {
    const { deployedLamportMs: dMs, navLamportMs: nMs, ...rest } = c;
    const rate = (amt, cap) => (cap > 0n ? Number((amt * 3600000n * 1000000n) / cap) / 100 : null);
    return { ...enc(rest), alphaBpsPerHour: rate(c.alphaYRaw, init * BigInt(c.observedMs)),
      feeBpsPerDeployedHour: rate(c.feeAccrualYRaw, dMs),
      coverageBps: c.intervals + c.missingIntervals
        ? Math.round((c.intervals * 10000) / (c.intervals + c.missingIntervals)) : null,
      meanDeployedBps: nMs > 0n ? Number((dMs * 10000n) / nMs) : null,
      openTimeBps: c.observedMs > 0 ? Math.round((c.openMs * 10000) / c.observedMs) : null };
  };
  assert(intIn(maxChartPoints, 2, 10000) && intIn(state.snapshotCount, 1), 'PAPER_REPORT_CONFIG');
  const modes = state.rows.map((r) => r.mode), base = state.rows.find((r) => r.mode === 'NO_LP');
  const initial = int80(base?.initialNavYRaw);
  assert(initial > 0n && ((modes.length === 8 && new Set(modes).size === 8)
    || (state.strategyScope === 'ADAPTIVE_ONLY' && modes.join(',') === 'NO_LP,adaptive'))
    && state.rows.every((r) => int80(r.initialNavYRaw) === initial), 'PAPER_REPORT_BASELINE');
  const dispModes = state.strategyScope === 'ADAPTIVE_ONLY' ? ['adaptive'] : modes;
  const matrix = Object.fromEntries(REPORT_REGIMES.map((r) => [r, { regime: r, intervals: 0, observedMs: 0,
    inputBases: {}, strategies: Object.fromEntries(modes.map((m) => [m, cell()])) }]));
  const totals = Object.fromEntries(modes.map((m) => [m, cell()])), opening = {}, operations = {}, decReasons = {};
  const curve = [], timeline = [], followups = new Map(), transitions = new Map();
  const horizons = [60, 300, 900].map((seconds) => ({ seconds, pending: [], groups: new Map() }));
  const stride = Math.max(1, Math.ceil((state.snapshotCount - 1) / (maxChartPoints - 1)));
  let prior = null, count = 0, gapIntervals = 0, gapMs = 0, unknownLogs = 0, firstTime = null;
  let elapsedMs = 0, decisionCount = 0, timelineCount = 0, lastIv = null;
  const opsList = ['OPEN', 'REENTRY', 'REDUCE', 'REPOSITION', 'REMOVE_AND_HOLD', 'EXIT'];
  const hGrp = (h, a) => h.groups.get(a) ?? (h.groups.set(a, { action: a, eligible: 0, paired: 0, missing: 0,
    pending: 0, positiveAlpha: 0, sumAlphaYRaw: 0n, sumNetYRaw: 0n, elapsedMs: 0 }), h.groups.get(a));
  const seg = (regime, start, end) => {
    const last = timeline.at(-1);
    if (last?.regime === regime && last.endAt === start) {
      return void ([last.endAt, last.intervals] = [end, last.intervals + 1]);
    }
    timelineCount++;
    timeline.push({ regime, startAt: start, endAt: end, intervals: 1 });
    if (timeline.length > 1000) timeline.shift();
  };
  function add(r) {
    assert(r.id === state.id && r.pool === state.pool && r.sequence === count + 1
      && r.backendHash === state.backendHash && r.feeBasis === state.feeBasis, 'PAPER_REPORT_SCOPE');
    const time = ms(r);
    assert(Number.isFinite(time), 'PAPER_REPORT_TIME');
    const baseRow = r.rows.find((x) => x.mode === 'NO_LP'), pts = {};
    for (const m of modes) {
      try {
        pts[m] = pair(r, r.rows.find((x) => x.mode === m), baseRow);
      } catch { pts[m] = null; }
    }
    if (!pts.NO_LP) for (const m of modes) pts[m] = null;
    const log = r.observationLog, d = log?.decision;
    if (!log) unknownLogs++;
    if (d) {
      decisionCount++;
      const k = d.reason ?? d.status ?? 'UNKNOWN';
      decReasons[k] = (decReasons[k] ?? 0) + 1;
    }
    for (const op of log?.operations ?? []) {
      const k = op.mode + ':' + op.action;
      operations[k] = (operations[k] ?? 0) + 1;
    }
    let gap = false, cont = true;
    if (!prior) {
      firstTime = time;
      for (const m of modes) {
        const v = pts[m];
        opening[m] = v ? enc({ netYRaw: v.nav - initial, alphaYRaw: v.alpha, operationCostYRaw: v.cost,
          inventoryConversionResidualYRaw: v.nav - initial + v.cost }) : null;
      }
    } else {
      const el = time - ms(prior.r);
      assert(el >= 0, 'PAPER_REPORT_TIME_ORDER');
      elapsedMs += el;
      gap = r.gapCount !== prior.r.gapCount || el > state.policy.maxGapSeconds * 1000;
      cont = false;
      try {
        if (prior.points.adaptive && pts.adaptive) cont = (interval(prior.points.adaptive, pts.adaptive), true);
      } catch {}
      const pLog = prior.r.observationLog, pd = pLog?.decision;
      if (pd && pd.kind !== 'INITIAL_CONTROLS' && pd.reason !== 'INITIAL_FROZEN_CONTROLS') {
        const op = pLog.operations?.find((o) => o.mode === 'adaptive' && opsList.includes(o.action));
        const sel = pd.selected?.action ?? 'NO_SELECTION';
        const act = op?.action ?? (sel === 'HOLD' || sel === 'NO_LP' ? sel : 'NO_OPERATION');
        const g = followups.get(act) ?? { action: act, decisions: 0, paired: 0, missing: 0, observedMs: 0,
          nextNetYRaw: 0n, nextAlphaYRaw: 0n, positiveAlpha: 0, immediateSamples: 0, immediateNavChangeYRaw: 0n };
        g.decisions++;
        if (op?.comparisonBasis === 'SAME_CAPTURE_PRE_DECISION' && op.before?.slot === op.after?.slot
          && op.after?.slot === prior.r.slot) {
          try {
            g.immediateNavChangeYRaw += int80(op.after.navYRaw) - int80(op.before.navYRaw);
            g.immediateSamples++;
          } catch {}
        }
        if (!gap && prior.points.adaptive && pts.adaptive) {
          try {
            const delta = interval(prior.points.adaptive, pts.adaptive);
            g.paired++;
            g.observedMs += el;
            g.nextNetYRaw += delta.netYRaw;
            g.nextAlphaYRaw += delta.alphaYRaw;
            if (delta.alphaYRaw > 0n) g.positiveAlpha++;
          } catch { g.missing++; }
        } else g.missing++;
        followups.set(act, g);
      }
      if (gap) {
        lastIv = null;
        seg('GAP', ms(prior.r), time);
        gapIntervals++;
        gapMs += el;
        for (const m of modes) [totals[m].missingIntervals, totals[m].missingMs] = [totals[m].missingIntervals + 1,
          totals[m].missingMs + el];
      } else {
        const reg = envOf(prior.r, r), bkt = matrix[reg];
        const basis = reg === 'UNKNOWN' ? 'UNKNOWN' : prior.r.observationLog.market.inputBasis;
        seg(reg, ms(prior.r), time);
        bkt.intervals++;
        bkt.observedMs += el;
        bkt.inputBases[basis] = (bkt.inputBases[basis] ?? 0) + 1;
        const deltas = {};
        for (const m of modes) {
          let delta = null;
          try { if (prior.points[m] && pts[m]) delta = interval(prior.points[m], pts[m]); } catch {}
          deltas[m] = delta;
          if (delta) {
            accum(bkt.strategies[m], delta, el, prior.points[m]);
            accum(totals[m], delta, el, prior.points[m]);
          } else {
            bkt.strategies[m].missingIntervals++;
            bkt.strategies[m].missingMs += el;
            totals[m].missingIntervals++;
            totals[m].missingMs += el;
          }
        }
        if (lastIv && lastIv.regime !== reg && lastIv.regime !== 'UNKNOWN' && reg !== 'UNKNOWN') {
          const tk = lastIv.regime + '→' + reg, g = transitions.get(tk) ?? { from: lastIv.regime, to: reg, count: 0,
            strategies: Object.fromEntries(modes.map((m) => [m, { paired: 0, missing: 0, beforeMs: 0, afterMs: 0,
              beforeAlphaYRaw: 0n, afterAlphaYRaw: 0n }])) };
          g.count++;
          for (const m of modes) {
            const a = lastIv.deltas[m], b = deltas[m], s = g.strategies[m];
            if (a && b) {
              s.paired++;
              s.beforeMs += lastIv.elapsed;
              s.afterMs += el;
              s.beforeAlphaYRaw += a.alphaYRaw;
              s.afterAlphaYRaw += b.alphaYRaw;
            } else s.missing++;
          }
          transitions.set(tk, g);
        }
        lastIv = { regime: reg, deltas, elapsed: el };
      }
    }
    const v = pts.adaptive, opH = log?.operations?.find((o) => o.mode === 'adaptive' && opsList.includes(o.action));
    for (const h of horizons) {
      if (gap || !cont) {
        for (const q of h.pending) hGrp(h, q.action).missing++;
        h.pending = [];
      } else {
        let done = 0;
        while (done < h.pending.length && h.pending[done].due <= time) {
          const q = h.pending[done++], g = hGrp(h, q.action);
          if (v && time - q.due <= state.policy.maxGapSeconds * 1000) {
            const alpha = v.alpha - q.alpha;
            g.paired++;
            g.sumAlphaYRaw += alpha;
            g.sumNetYRaw += v.nav - q.nav;
            g.elapsedMs += time - q.start;
            if (alpha > 0n) g.positiveAlpha++;
          } else g.missing++;
        }
        if (done) h.pending = h.pending.slice(done);
      }
      if (!d || (!opH && !adDec(d))) continue;
      const act = opH?.action ?? (['HOLD', 'NO_LP'].includes(d.selected?.action) ? d.selected.action : 'NO_OPERATION');
      const g = hGrp(h, act), st = Math.max(time, Number.isFinite(d.decidedAt) ? d.decidedAt : time);
      g.eligible++;
      if (v) {
        h.pending.push({ action: act, start: st, due: st + h.seconds * 1000, alpha: v.alpha, nav: v.nav });
        if (h.pending.length > 1 && h.pending.at(-2).due > h.pending.at(-1).due) {
          h.pending.sort((a, b) => a.due - b.due);
        }
      } else g.missing++;
    }
    if (count % stride === 0 || r.sequence === state.snapshotCount) {
      curve.push({ sequence: r.sequence, slot: r.slot, time, regime: log?.market?.regime ?? 'UNKNOWN',
        gapCount: r.gapCount, priceQ64Raw: pts.NO_LP ? txt(pts.NO_LP.price) : null,
        rows: dispModes.map((mode) => ({ mode, navYRaw: pts[mode] ? txt(pts[mode].nav) : null,
          alphaYRaw: pts[mode] ? txt(pts[mode].alpha) : null, drawdownBps: pts[mode]?.drawdownBps ?? null })) });
    }
    prior = { r, points: pts };
    count++;
  }
  function finish() {
    assert(count === state.snapshotCount && prior?.r.slot === state.last.slot, 'PAPER_REPORT_INCOMPLETE');
    const comparison = pairedObservation(state), adaptive = totals.adaptive;
    const knownMs = Object.values(matrix).filter((b) => b.regime !== 'UNKNOWN').reduce((n, b) => n + b.observedMs, 0);
    const adaptiveDec = state.rows.find((r) => r.mode === 'adaptive')?.adaptiveDecisions > 0;
    const findings = [
      { code: 'ENVIRONMENT_COVERAGE', knownMs, unknownMs: matrix.UNKNOWN.observedMs, gapMs,
        unobserved: REPORT_REGIMES.filter((k) => matrix[k].intervals === 0) },
      { code: 'ADAPTIVE_OBSERVED_ALPHA', status: adaptive.intervals >= 3 && adaptive.observedMs >= 60000
        && !adaptive.missingIntervals && adaptiveDec ? 'DESCRIPTIVE_ONLY' : 'INSUFFICIENT_COVERAGE',
      intervals: adaptive.intervals, observedMs: adaptive.observedMs, alphaYRaw: txt(adaptive.alphaYRaw) },
      ...Object.values(matrix).filter((b) => b.regime !== 'UNKNOWN' && b.strategies.adaptive.intervals >= 3
        && b.strategies.adaptive.observedMs >= 60000 && !b.strategies.adaptive.missingIntervals && adaptiveDec)
        .map((b) => ({ code: 'ADAPTIVE_ENVIRONMENT_ALPHA', regime: b.regime,
          alphaYRaw: txt(b.strategies.adaptive.alphaYRaw), observedMs: b.strategies.adaptive.observedMs,
          intervals: b.strategies.adaptive.intervals })),
    ];
    return { schemaVersion: 1, scope: 'PAPER_OBSERVED_RESEARCH_REPORT', id: state.id, pool: state.pool,
      decimalsX: state.decimalsX ?? null, decimalsY: state.decimalsY ?? 9, backendHash: state.backendHash,
      feeBasis: state.feeBasis, window: state.window, initialNavYRaw: txt(initial),
      experimentConfig: { capital: state.capital ?? null, policy: state.policy,
        goal: state.researchRequest?.goal ?? state.adaptiveRequest?.goal ?? null,
        requestHash: state.researchBinding?.requestHash ?? null,
        riskConfig: state.adaptiveRequest?.riskConfig ?? state.researchRequest?.riskConfig ?? null,
        adaptiveEnabled: !!state.adaptiveRequest, planBasis: state.researchBinding?.planBasis ?? null,
        configHash: digest({ capital: state.capital ?? null, policy: state.policy,
          request: state.researchRequest ?? null, adaptiveRequest: state.adaptiveRequest ?? null,
          planBasis: state.researchBinding?.planBasis ?? null }) },
      startAt: firstTime, endAt: ms(prior.r), observations: count, intervals: count - 1, elapsedMs, gapIntervals,
      gapMs, missingObservationLogs: unknownLogs, strategyScope: state.strategyScope ?? 'LEGACY_COMPARISON',
      opening: Object.fromEntries(dispModes.map((m) => [m, opening[m]])),
      strategies: dispModes.map((mode) => {
        const v = prior.points[mode], t = totals[mode], row = state.rows.find((r) => r.mode === mode);
        const paired = comparison.rows.find((r) => r.mode === mode)?.status === 'PAIRED_OBSERVED_PREFIX_ONLY';
        const evaluated = mode !== 'adaptive' || (!!state.adaptiveRequest && row.adaptiveDecisions > 0);
        const eligible = !!v && paired && evaluated;
        return { mode, status: prior.r.rows.find((r) => r.mode === mode).status,
          endpointComparison: { eligible, reason: eligible ? null : !evaluated ? 'NO_ADAPTIVE_MODEL_DECISIONS'
            : 'UNPAIRED_OBSERVATION',
          netReturnBps: eligible ? Number(((v.nav - initial) * 1000000n) / initial) / 100 : null,
          alphaBps: eligible ? Number((v.alpha * 1000000n) / initial) / 100 : null },
          maxDrawdownBps: row.maxDrawdownBps ?? null,
          adaptiveDecisions: mode === 'adaptive' ? row.adaptiveDecisions ?? 0 : null,
          latest: v ? enc({ navYRaw: v.nav, pnlYRaw: v.nav - initial, alphaYRaw: v.alpha,
            operationCostYRaw: v.cost, feeMarkYRaw: markY(v.f.x, v.f.y, v.price) }) : null,
          intervalAttribution: encCell(t, initial) };
      }),
      environments: Object.values(matrix).map((b) => ({ ...b,
        strategies: dispModes.map((mode) => ({ mode, ...encCell(b.strategies[mode], initial) })) })),
      decisionCount, decisionReasons: decReasons, operations, findings,
      transitions: [...transitions.values()].map((t) => ({ ...t,
        strategies: dispModes.map((mode) => ({ mode, ...enc(t.strategies[mode]) })) })),
      decisionHorizons: horizons.map((h) => ({ seconds: h.seconds, groups: [...h.groups.values()].map((g) => ({
        ...enc(g), pending: h.pending.filter((q) => q.action === g.action).length,
        meanAlphaYRaw: g.paired ? txt(g.sumAlphaYRaw / BigInt(g.paired)) : null,
        meanNetYRaw: g.paired ? txt(g.sumNetYRaw / BigInt(g.paired)) : null })) })),
      timeline: { totalSegments: timelineCount, omittedSegments: timelineCount - timeline.length, segments: timeline },
      decisionFollowups: { basis: 'NEXT_OBSERVED_INTERVAL_NOT_CAUSAL_ACTION_EFFECT',
        unobservedFinalDecision: !!prior.r.observationLog?.decision, groups: [...followups.values()].map(enc) },
      chart: { stride, points: curve }, comparison, completedEvaluation: completedPaperEvaluation(state, comparison),
      attributionBasis: 'PRIOR_HOLDINGS_REPRICE_PLUS_END_MARKED_NEW_FEES_MINUS_COST_PLUS_INVENT'
        + 'ORY_CONVERSION_AND_ROUNDING_RESIDUAL',
      environmentBasis: 'PRIOR_CAPTURE_CLASSIFICATION_VALID_THROUGH_INTERVAL_END', executionReady: false,
      protocolExact: false, parameterSelection: false, limitations: LIMITATIONS.PAPER_REPORT };
  }
  return { add, finish };
}
export function paperConfig(c) {
  assert(c?.schemaVersion === 1 && typeof c.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(c.id)
    && poolAddress(c.pool) && poolAddress(c.mintX) && poolAddress(c.mintY) && c.mintX !== c.mintY
    && intIn(c.start), 'PAPER_CONFIG_INVALID');
  const r = c.request;
  assert(r?.pool === c.pool && ['holding', 'sol'].includes(r.entry) && r.allowDispose === false
    && Number.isFinite(r.meme) && r.meme >= 0 && Number.isFinite(r.sol) && r.sol >= 0
    && (r.entry === 'sol' ? r.meme === 0 && r.sol > 0 : r.meme > 0) && !Object.hasOwn(r, 'initialPrice')
    && !Object.hasOwn(r, 'positionBins') && !Object.hasOwn(r, 'pendingFeeX') && !Object.hasOwn(r, 'pendingFeeY')
    && ['balanced', 'defensive', 'growth'].includes(r.goal) && intIn(r.horizonSeconds, 1), 'PAPER_CAPITAL_INVALID');
  assert(c.config && Object.keys(Engine.DEFAULTS).every((k) => Object.hasOwn(c.config, k))
    && c.config.forecastHorizonSeconds === r.horizonSeconds, 'PAPER_FROZEN_PARAMETERS_REQUIRED');
  const cfg = Engine.requestConfig(r, c.config);
  assert(cfg.maxBinShare <= 0.1, 'PAPER_SMALL_PARTICIPATION_REQUIRED');
  return { window: { id: c.id, group: c.id, split: 'test', pool: c.pool, mintX: c.mintX, mintY: c.mintY,
    start: c.start, request: r, config: cfg }, configHash: digest(c) };
}
export const paperEvidenceRefs = (sample) => collectRefs([sample.coverage?.evidence, ...sample.events.flatMap(
  (e) => [e.evidence, ...(e.references ?? []).map((x) => x.evidence)])], { maxLen: 5000,
  lenErr: 'PAPER_EVIDENCE_BUDGET', pathErr: 'PAPER_EVIDENCE_CONFLICT', dataOnly: true });
export function preparePaper(config, sample, { previous = null, backendHash,
  now = Math.floor(Date.now() / 1000) } = {}) {
  const { window, configHash } = paperConfig(config);
  assert(hash(backendHash) && intIn(sample?.end, window.start + 1, now) && Array.isArray(sample.events)
    && sample.events.length <= 5000, 'PAPER_WINDOW_INVALID');
  window.end = sample.end;
  const counts = L.validateSample(window, sample, window.config);
  for (const e of sample.events) {
    if (e.type !== 'MARKET') continue;
    assert(new Set(e.references.map((r) => r.evidence.path)).size === e.references.length
      && new Set(e.references.map((r) => r.evidence.sha256)).size === e.references.length,
    'PAPER_REFERENCE_ARTIFACT_REUSED');
    assert(intIn(e.flowWindowSeconds, 1), 'PAPER_FLOW_WINDOW_REQUIRED');
  }
  const eventHashes = sample.events.map(digest), refs = paperEvidenceRefs(sample);
  if (previous) {
    const { checkpointHash, ...body } = previous;
    assert(hash(checkpointHash) && digest(body) === checkpointHash && previous.scope === 'PAPER_RESEARCH_CHECKPOINT'
      && previous.configHash === configHash && previous.backendHash === backendHash
      && Array.isArray(previous.eventHashes) && previous.eventHashes.length <= eventHashes.length
      && previous.eventHashes.every((h, i) => h === eventHashes[i]) && previous.end <= sample.end,
    'PAPER_CHECKPOINT_PREFIX_OR_CODE_CHANGED');
    assert(previous.eventHashes.length === eventHashes.length ? previous.end === sample.end
      : previous.end < sample.end && sample.events[previous.eventHashes.length].t > previous.end,
    'PAPER_WINDOW_BOUNDARY_CHANGED');
  }
  return { window, configHash, eventHashes, refs, counts, backendHash,
    unchanged: !!previous && previous.eventHashes.length === eventHashes.length };
}
export function calculatePaper(prepared, sample, { generatedAt = Date.now() } = {}) {
  const { window, configHash, eventHashes, counts, backendHash } = prepared;
  assert(eventHashes.length === sample.events.length && eventHashes.every((h, i) => h === digest(sample.events[i])),
    'PAPER_SAMPLE_CHANGED');
  const result = L.replayWindow(window, sample, { modes: L.PAPER_MODES, paper: true });
  const baseline = result.runs.find((r) => r.mode === 'hodl');
  const rows = result.runs.map((r) => ({ ...r, excessVsHoldSol: Number.isFinite(r.pnlSol)
    && Number.isFinite(baseline.pnlSol) ? r.pnlSol - baseline.pnlSol : null, actualPnl: false }));
  const report = { schemaVersion: 1, scope: 'VIRTUAL_CAPITAL_ONLY', status: 'PAPER_REPLAY_UNVERIFIED',
    ...pick(window, ['pool', 'mintX', 'mintY', 'start', 'end']), generatedAt, counts, rows,
    modelInputReady: false, ...UNV, coverageIndependentlyVerified: false, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  const body = { schemaVersion: 1, scope: 'PAPER_RESEARCH_CHECKPOINT', id: window.id, configHash, backendHash,
    end: window.end, eventHashes, report };
  return { ...body, checkpointHash: digest(body) };
}
export function paperPoolConfig(primary, additional, reviews = {}) {
  assert(poolAddress(primary) && Array.isArray(additional) && additional.length <= 8 && additional.every(poolAddress)
    && new Set([primary, ...additional]).size === additional.length + 1, 'PAPER_POOL_CONFIG');
  assert(reviews && typeof reviews === 'object' && !Array.isArray(reviews)
    && Object.keys(reviews).every((p) => additional.includes(p))
    && Object.values(reviews).every((p) => typeof p === 'string' && p.startsWith('data/') && p.length <= 1024)
    && new Set(Object.values(reviews)).size === Object.keys(reviews).length, 'PAPER_POOL_REVIEW_CONFIG');
  return [primary, ...additional].map((pool) => ({ pool, review: pool === primary ? null : reviews[pool] ?? null }));
}
export function createPaperPoolManager({ entries, makeService, intervalMs = 15000, concurrency = 2 }) {
  assert(Array.isArray(entries) && entries.length > 0 && entries.length <= 9 && intIn(concurrency, 1, 2),
    'PAPER_POOL_MANAGER_CONFIG');
  const services = new Map(entries.map((e) => [e.pool, makeService(e)]));
  assert(services.size === entries.length, 'PAPER_POOL_DUPLICATE');
  let timer = null, flight = null, closed = false;
  const svc = (p) => (assert(services.has(p), 'PAPER_POOL_NOT_CONFIGURED'), services.get(p));
  async function list() {
    const pools = [];
    for (const [pool, s] of services) {
      try { pools.push(await s.get(pool)); }
      catch (e) { pools.push(paperStatus(pool, 'BLOCKED', { reason: errorCode(e, 'PAPER_POOL_STATUS_UNAVAILABLE'),
        running: null })); }
    }
    return { ...paperEnvelope, scope: 'PAPER_MULTI_POOL_RESEARCH_ONLY', pools };
  }
  async function tick() {
    if (closed || flight) return;
    const q = [...services.values()];
    let c = 0;
    const worker = async () => { while (!closed && c < q.length) try { await q[c++].tick(); } catch {} };
    const task = Promise.all(Array.from({ length: Math.min(concurrency, q.length) }, worker));
    flight = task;
    try { await task; } finally { if (flight === task) flight = null; }
  }
  return { diagnostics: (p) => svc(p).diagnostics(p), reportCatalog: (p) => svc(p).reportCatalog(p),
    report: (b) => svc(b?.pool).report(b), get: (p) => svc(p).get(p), context: (p) => svc(p).context(p),
    start: (b) => (assert(b?.draft?.pool, 'PAPER_POOL_REQUIRED'), svc(b.draft.pool).start(b)),
    pause: (b) => (assert(b?.pool, 'PAPER_POOL_REQUIRED'), svc(b.pool).pause(b)), list, tick,
    startScheduler: () => (!closed && !timer && (timer = setInterval(() => void tick(), intervalMs), void tick())),
    stop: async () => {
      closed = true;
      if (timer) clearInterval(timer);
      timer = null;
      await Promise.all([...services.values()].map((s) => s.stop()));
      if (flight) await flight;
    } };
}

export const perfRaw = (v, code = 'PERF_RAW_INVALID') => raw80(v, code);
export function perfDecimal(n, d) {
  const neg = n < 0n, s = (neg ? -n : n).toString().padStart(d + 1, '0'), f = s.slice(-d).replace(/0+$/, '');
  return (neg ? '-' : '') + s.slice(0, -d) + (f ? '.' + f : '');
}
export function mark(m, l, time, slot, policy) {
  assert(m?.pool === l.pool && m.mintX === l.mintX && m.mintY === l.mintY && m.slot === slot
    && m.asOf === time && hash(m.evidenceHash) && Array.isArray(m.references) && m.references.length === 2,
  'PERF_MARK_IDENTITY');
  const [a, b] = m.references;
  assert([a, b].every((r) => r?.mintX === l.mintX && r?.mintY === l.mintY
    && r.priceUnit === 'SOL_PER_HUMAN_MEME_E18'), 'PERF_REFERENCE_ASSET_OR_UNIT_MISMATCH');
  assert([a, b].every((r) => r.pool !== l.pool && typeof r.pool === 'string' && r.pool.length > 0
    && typeof r.source === 'string' && r.source && typeof r.venue === 'string' && r.venue
    && hash(r.evidenceHash) && intIn(r.observedAt) && intIn(r.availableAt, r.observedAt, time)
    && time - r.observedAt <= policy.maxAgeSeconds), 'PERF_MARK_TIME');
  assert(a.pool !== b.pool && a.source !== b.source && a.venue !== b.venue
    && a.evidenceHash !== b.evidenceHash, 'PERF_MARK_INDEPENDENCE');
  const x = perfRaw(a.priceE18), y = perfRaw(b.priceE18), lo = x < y ? x : y, hi = x > y ? x : y;
  return assert(lo > 0n && (hi - lo) * 10000n <= lo * BigInt(policy.maxSpreadBps), 'PERF_MARK_SPREAD'), (x + y) / 2n;
}
const validateLedgerHeader = (l, policy, bindings, pfx, scope, minRows, bindKeys) => {
  assert(l?.schemaVersion === 1 && l.status === 'BOUNDED_LEDGER_UNVERIFIED' && !l.historyComplete && !l.pnlReady
    && !l.decisionReady && !l.executionReady && Array.isArray(l.rows) && intIn(l.rows.length, minRows, 20000)
    && l.rows.length === l.acceptedCount && Array.isArray(l.gaps) && !l.gaps.length
    && Array.isArray(l.archiveGaps) && !l.archiveGaps.length, pfx + '_LEDGER_INCOMPLETE');
  assert(validDecX(l.decimalsX) && l.decimalsY === 9, pfx + '_DECIMALS');
  assert(policy?.scope === scope && intIn(policy.maxAgeSeconds, 1, 600) && intIn(policy.maxSpreadBps, 0, 10000),
    pfx + '_POLICY_REQUIRED');
  assert(bindings && bindKeys.every((k) => hash(bindings[k])), pfx + '_BINDINGS_REQUIRED');
};
const indexFlowMarks = (flows, maxLen, dupCode, lenCode) => {
  assert(Array.isArray(flows) && flows.length <= maxLen, lenCode);
  const map = new Map();
  for (const m of flows) assert(typeof m.signature === 'string' && !map.has(m.signature), dupCode),
  map.set(m.signature, m);
  return map;
};
const sumLedgerRow = (r, sums, pfx, rawFn) => {
  const q = Object.fromEntries(ledgerFields.map((k) => [k, rawFn(r[k])]));
  for (const k of ledgerFields) assert(q[k] <= 18446744073709551615n, pfx + '_ROW_U64_OVERFLOW'), sums[k] += q[k];
  const dx = q.depositXRaw, dy = q.depositYRaw, wx = q.withdrawXRaw, wy = q.withdrawYRaw;
  const cx = q.claimedXRaw, cy = q.claimedYRaw;
  assert((r.kind === 'ADD' ? dx + dy > 0n : dx + dy === 0n) && (r.kind === 'REMOVE' ? wx + wy > 0n : wx + wy === 0n)
    && (r.kind === 'CLAIM' ? cx + cy > 0n : cx + cy === 0n), pfx + '_FLOW_AMOUNT_KIND');
  return q;
};
const auditPerfLedger = (l, marks, policy, bindings, { pfx, scope, minRows, bindKeys, rawFn, cp,
  openTime, closeTime, minSlot, maxSlot, initBasis, checkRow, finish }) => {
  validateLedgerHeader(l, policy, bindings, pfx, scope, minRows, bindKeys);
  const scale = 18 + l.decimalsX, ys = 10n ** BigInt(scale - 9), value = (x, y, p) => x * p + y * ys;
  const sums = Object.fromEntries(ledgerFields.map((k) => [k, 0n])), seen = new Set();
  const flowMarks = indexFlowMarks(marks.flows, l.rows.length, pfx === 'PERF' ? 'PERF_FLOW_MARK_DUPLICATE'
    : 'LIFE_DUPLICATE_MARK', pfx === 'PERF' ? 'PERF_FLOW_MARKS' : 'LIFE_MARKS_REQUIRED');
  let depBasis = 0n, capSec = 0n, failedFee = 0n, locked = 0n, pSlot = minSlot - 1, pIdx = -1, pTime = openTime;
  for (const [i, r] of l.rows.entries()) {
    assert(r.status === 'TRANSACTION_DELTA_RECONCILED_UNVERIFIED' && hash(r.transactionHash)
      && typeof r.signature === 'string' && !seen.has(r.signature) && intIn(r.slot, minSlot, maxSlot)
      && intIn(r.txIndex) && (r.slot > pSlot || (r.slot === pSlot && r.txIndex > pIdx))
      && intIn(r.blockTime, pTime, closeTime), pfx === 'PERF' ? 'PERF_FLOW_ORDER_OR_BOUNDARY' : 'LIFE_FLOW_ORDER');
    checkRow(i, r), seen.add(r.signature);
    [pSlot, pIdx, pTime] = [r.slot, r.txIndex, r.blockTime];
    const q = sumLedgerRow(r, sums, pfx, rawFn);
    if (pfx === 'PERF') assert(q.rentLockedRaw === 0n && q.rentRecoveredRaw === 0n, 'PERF_RENT_CHANGE_UNSUPPORTED');
    else {
      assert(r.created ? q.rentLockedRaw > 0n : q.rentLockedRaw === 0n, 'LIFE_RENT_LOCK');
      assert(r.closed ? q.rentRecoveredRaw > 0n : q.rentRecoveredRaw === 0n, 'LIFE_RENT_RECOVERY');
      locked += q.rentLockedRaw - q.rentRecoveredRaw;
      assert(locked >= 0n, 'LIFE_RENT_NEGATIVE');
    }
    if (q.depositXRaw || q.depositYRaw) {
      const m = flowMarks.get(r.signature);
      assert(m?.transactionHash === r.transactionHash, pfx === 'PERF' ? 'PERF_FLOW_MARK_MISSING'
        : 'LIFE_DEPOSIT_MARK_MISSING');
      const v = value(q.depositXRaw, q.depositYRaw, mark(m, l, r.blockTime, r.slot, policy));
      depBasis += v, capSec += v * BigInt(closeTime - r.blockTime), flowMarks.delete(r.signature);
    }
    if (!r.success) failedFee += q.networkFeeRaw;
  }
  assert(!flowMarks.size, pfx === 'PERF' ? 'PERF_UNUSED_FLOW_MARK' : 'LIFE_MARK_OR_CAPITAL_INVALID');
  if (pfx === 'LIFE') assert(locked === 0n && sums.rentLockedRaw === sums.rentRecoveredRaw,
    'LIFE_RENT_NOT_FULLY_RECOVERED');
  for (const k of ledgerFields) {
    assert(rawFn(l.totals[k]) === sums[k], pfx === 'PERF' ? 'PERF_LEDGER_SUM_MISMATCH' : 'LIFE_TOTAL_MISMATCH');
  }
  const basis = initBasis(value, sums) + depBasis;
  assert(basis > 0n, pfx === 'PERF' ? 'PERF_ZERO_CAPITAL' : 'LIFE_MARK_OR_CAPITAL_INVALID');
  const withdrawn = value(sums.withdrawXRaw, sums.withdrawYRaw, cp), cost = sums.networkFeeRaw * ys;
  const { rawMetrics, ...extra } = finish({ sums, value, basis, depBasis, withdrawn, cost, failedFee, ys, capSec });
  const metrics = Object.fromEntries(Object.entries(rawMetrics).map(([k, v]) => [k, perfDecimal(v, scale)]));
  return { metrics, ...extra };
};
export function calculateWindow({ ledger: l, opening, closing, marks, policy, bindings }) {
  const snapSum = (p) => {
    assert(p?.status === 'POSITION_CALCULATED_UNVERIFIED' && p.pool === l.pool && p.position === l.position
      && p.owner === l.owner && hash(p.rawHash) && intIn(p.slot), 'PERF_SNAPSHOT_IDENTITY');
    const s = p.snapshot, a = p.accounting;
    assert(s?.pool === l.pool && s.position === l.position && s.slot === p.slot
      && s.tokenOrientation === 'MEME_X_SOL_Y' && s.tokenExtensions === false && s.decimalsX === l.decimalsX
      && s.decimalsY === 9 && a?.status === 'CALCULATED_UNVERIFIED' && a.protocolReplayVerified === false
      && a.pool === l.pool && a.position === l.position && a.slot === p.slot && Array.isArray(a.rows)
      && a.rows.length > 0 && a.rows.length <= 1500 && a.rows.length === p.upperBinId - p.lowerBinId + 1,
    'PERF_SNAPSHOT_ACCOUNTING');
    const ks = ['principalX', 'principalY', 'feeX', 'feeY'], sums = Object.fromEntries(ks.map((k) => [k, 0n]));
    const seen = new Set();
    for (const b of a.rows) {
      assert(intIn(b.binId, p.lowerBinId, p.upperBinId) && !seen.has(b.binId), 'PERF_BIN_ID');
      seen.add(b.binId);
      for (const k of ks) sums[k] += perfRaw(b[k]);
    }
    for (const [k, v] of Object.entries({ principalX: p.currentPrincipalRaw.x, principalY: p.currentPrincipalRaw.y,
      feeX: p.pendingFeeRaw.x, feeY: p.pendingFeeRaw.y })) {
      assert(perfRaw(v) === sums[k] && perfRaw(a.totals[k]) === sums[k], 'PERF_SNAPSHOT_SUM_MISMATCH');
    }
    return { ...sums, claimedX: perfRaw(p.claimedLifetimeRaw.x), claimedY: perfRaw(p.claimedLifetimeRaw.y) };
  };
  return tryBlk({ ...RO3 }, 'PERF_VALIDATION_FAILED', () => {
    validateLedgerHeader(l, policy, bindings, 'PERF', 'EXISTING_POSITION_WINDOW_RETAIN_DISTRIBUTIONS', 1,
      ['ledgerHash', 'openingHash', 'closingHash', 'marksHash']);
    const o = snapSum(opening), c = snapSum(closing);
    assert(opening.slot < closing.slot && marks?.opening?.snapshotRawHash === opening.rawHash
      && marks?.closing?.snapshotRawHash === closing.rawHash && Number.isSafeInteger(marks.opening.asOf)
      && Number.isSafeInteger(marks.closing.asOf) && marks.opening.asOf < marks.closing.asOf, 'PERF_WINDOW_BOUNDARY');
    const op = mark(marks.opening, l, marks.opening.asOf, opening.slot, policy);
    const cp = mark(marks.closing, l, marks.closing.asOf, closing.slot, policy);
    const out = auditPerfLedger(l, marks, policy, bindings, {
      pfx: 'PERF', scope: 'EXISTING_POSITION_WINDOW_RETAIN_DISTRIBUTIONS', minRows: 1,
      bindKeys: ['ledgerHash', 'openingHash', 'closingHash', 'marksHash'], rawFn: perfRaw, cp,
      openTime: marks.opening.asOf, closeTime: marks.closing.asOf, minSlot: opening.slot + 1, maxSlot: closing.slot,
      initBasis: (val) => val(o.principalX + o.feeX, o.principalY + o.feeY, op),
      checkRow: (_, r) => assert(!r.created && !r.closed && !r.decisionReady && !r.executionReady
        && ['ADD', 'REMOVE', 'CLAIM', 'FAILED_FEE_ONLY'].includes(r.kind)
        && r.success === (r.kind !== 'FAILED_FEE_ONLY'), 'PERF_LIFECYCLE_UNSUPPORTED'),
      finish: ({ sums, value, basis, depBasis, withdrawn, cost, failedFee, ys }) => {
        assert(c.claimedX - o.claimedX === sums.claimedXRaw && c.claimedY - o.claimedY === sums.claimedYRaw,
          'PERF_CLAIM_COUNTER_MISMATCH');
        const nav = value(c.principalX + c.feeX, c.principalY + c.feeY, cp);
        const claimed = value(sums.claimedXRaw, sums.claimedYRaw, cp);
        const earnedX = c.feeX + sums.claimedXRaw - o.feeX, earnedY = c.feeY + sums.claimedYRaw - o.feeY;
        assert(earnedX >= 0n && earnedY >= 0n, 'PERF_NEGATIVE_FEE_ACCRUAL');
        const feeContribution = value(earnedX, earnedY, cp), wealth = nav + withdrawn + claimed - cost;
        const hodl = value(o.principalX + o.feeX + sums.depositXRaw, o.principalY + o.feeY + sums.depositYRaw, cp);
        const pnl = wealth - basis, alpha = wealth - hodl, pricePnl = hodl - basis;
        const invEff = value(c.principalX + sums.withdrawXRaw - o.principalX - sums.depositXRaw,
          c.principalY + sums.withdrawYRaw - o.principalY - sums.depositYRaw, cp);
        assert(pnl === pricePnl + invEff + feeContribution - cost, 'PERF_ATTRIBUTION_MISMATCH');
        return { earnedFeeRaw: { x: txt(earnedX), y: txt(earnedY) }, rawMetrics: { openingValue: basis - depBasis,
          depositValue: depBasis, capitalBasis: basis, closingNav: nav,
          closingPrincipal: value(c.principalX, c.principalY, cp), withdrawnValue: withdrawn, claimedValue: claimed,
          feeContribution, networkCost: cost, failedNetworkCost: failedFee * ys, terminalWealth: wealth,
          hodlTerminal: hodl, netPnl: pnl, hodlPnl: pricePnl, alpha, inventoryEffect: invEff,
          attributionResidual: pnl - pricePnl - invEff - feeContribution + cost } };
      },
    });
    return { schemaVersion: 1, status: 'BOUNDED_WINDOW_ACCOUNTING_DIAGNOSTIC', ...RO3, historyComplete: false,
      ...pick(l, ['pool', 'position', 'owner', 'mintX', 'mintY']), openingSlot: opening.slot,
      closingSlot: closing.slot, openingRawHash: opening.rawHash, closingRawHash: closing.rawHash,
      openingTime: marks.opening.asOf, closingTime: marks.closing.asOf, bindings, observedCount: l.rows.length,
      ...out, attributionBasis: 'TERMINAL_MARK_PRINCIPAL_DELTA_AND_NET_FEE_ACCRUAL',
      limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  });
}
export async function loadPerformanceWindow(inputPath) {
  const root = await realpath(resolve('data'));
  const bytes = async (path, max = 32 * 1024 * 1024) => {
    const p = await realpath(resolve(path)), r = relative(root, p);
    assert(r && !r.startsWith('..') && !isAbsolute(r), 'PERF_DATA_PATH_REQUIRED');
    const b = await readFile(p);
    return assert(b.length <= max, 'PERF_FILE_TOO_LARGE'), b;
  };
  const cfgBytes = await bytes(inputPath, 32768), cfg = PJ(cfgBytes), files = {};
  assert(cfg.schemaVersion === 1 && cfg.scope === 'EXISTING_POSITION_WINDOW_RETAIN_DISTRIBUTIONS',
    'PERF_SCOPE_REQUIRED');
  for (const k of ['ledger', 'opening', 'closing', 'marks']) {
    const b = await bytes(cfg[k]);
    files[k] = { data: PJ(b), hash: sha(b) };
  }
  const marks = files.marks.data;
  assert(Array.isArray(marks.flows) && marks.flows.length <= 20000, 'PERF_FLOW_MARKS');
  for (const m of [marks.opening, marks.closing, ...marks.flows]) {
    assert(m && Array.isArray(m.references) && m.references.length === 2, 'PERF_MARK_REQUIRED');
    for (const r of [m, ...m.references]) {
      assert(sha(await bytes(r.evidencePath)) === r.evidenceHash, 'PERF_MARK_EVIDENCE_HASH_MISMATCH');
    }
  }
  return { ledger: files.ledger.data, opening: files.opening.data, closing: files.closing.data, marks, policy: cfg,
    bindings: { ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k + 'Hash', v.hash])),
      configHash: sha(cfgBytes) } };
}
export function checkPageCoverage(ledger, archives) {
  assert(Array.isArray(archives) && intIn(archives.length, 1, 20)
    && Array.isArray(ledger.sources) && ledger.sources.length === archives.length, 'LIFE_COVERAGE_INPUT');
  const expected = new Map(ledger.rows.map((r) => [r.signature, r])), seen = new Set(), sourceHashes = new Set();
  let cursor = null, priorSlot = Infinity, head = null, tail = null;
  for (let i = 0; i < archives.length; i++) {
    const { manifest: m, manifestHash, pages } = archives[i], src = ledger.sources[i];
    assert(hash(manifestHash) && src.manifestHash === manifestHash && !sourceHashes.has(manifestHash)
      && m.schemaVersion === 1 && m.pool === ledger.pool && m.position === ledger.position
      && m.indexAddress === ledger.position && m.commitment === 'finalized'
      && (m.status === 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' || (i === archives.length - 1
        && m.status === 'EMPTY_PAGE_OBSERVED_UNVERIFIED' && m.stopReason === 'EMPTY_PAGE' && !m.signatures?.length))
      && Array.isArray(m.gaps) && !m.gaps.length && m.before === cursor, 'LIFE_CAPTURE_CHAIN');
    sourceHashes.add(manifestHash);
    assert(Array.isArray(pages) && intIn(pages.length, 1, 20) && intIn(m.pageLimit, 1, 1000)
      && Array.isArray(m.signatures), 'LIFE_PAGE_SCHEMA');
    let terminal = false;
    const local = [];
    for (const [j, page] of pages.entries()) {
      assert(!terminal && page.before === cursor && page.limit === m.pageLimit && Array.isArray(page.rows)
        && page.rows.length <= page.limit, 'LIFE_PAGE_CURSOR');
      for (const row of page.rows) {
        const e = expected.get(row.signature);
        assert(e && !seen.has(row.signature) && Number.isSafeInteger(row.slot) && row.slot <= priorSlot
          && e.slot === row.slot && e.blockTime === row.blockTime && e.success === (row.err === null),
        'LIFE_PAGE_ROW_MISMATCH');
        seen.add(row.signature), local.push(sigFields(row)), priorSlot = row.slot;
        head ??= row.signature, tail = row.signature;
      }
      if (page.rows.length) cursor = page.rows.at(-1).signature;
      if (page.rows.length < page.limit) {
        terminal = true;
        assert(j === pages.length - 1, 'LIFE_AFTER_TERMINAL_PAGE');
        assert(m.stopReason === (page.rows.length ? 'SHORT_PAGE' : 'EMPTY_PAGE'), 'LIFE_TERMINATION_REASON_MISMATCH');
      }
    }
    assert(J(local) === J(m.signatures) && m.nextBefore === cursor, 'LIFE_MANIFEST_PAGE_MISMATCH');
    if (i < archives.length - 1) assert(!terminal && m.stopReason === 'PAGE_BUDGET_OR_ERROR', 'LIFE_EARLY_TERMINATION');
    else assert(terminal && ['SHORT_PAGE', 'EMPTY_PAGE'].includes(m.stopReason), 'LIFE_TAIL_NOT_OBSERVED');
  }
  assert(seen.size === expected.size && seen.size === ledger.rows.length && head === ledger.rows.at(-1)?.signature
    && tail === ledger.rows[0]?.signature, 'LIFE_COVERAGE_SET_MISMATCH');
  return { status: 'PROVIDER_PAGE_CHAIN_OBSERVED_UNVERIFIED', head, tail, count: seen.size,
    sourceHashes: [...sourceHashes], historyComplete: false };
}
export function calculateLifecycle({ ledger: l, archives, marks, policy, bindings }) {
  const rawL = (v) => perfRaw(v, 'LIFE_RAW_INVALID');
  return tryBlk({ ...RO3, historyComplete: false }, 'LIFE_VALIDATION_FAILED', () => {
    validateLedgerHeader(l, policy, bindings, 'LIFE', 'CLOSED_POSITION_RETAIN_DISTRIBUTIONS', 2,
      ['ledgerHash', 'marksHash', 'configHash']);
    const coverage = checkPageCoverage(l, archives), first = l.rows[0], last = l.rows.at(-1);
    assert(first.created && last.closed && first.success && last.success && Number.isSafeInteger(first.blockTime)
      && Number.isSafeInteger(last.blockTime) && last.blockTime >= first.blockTime, 'LIFE_BOUNDARY_REQUIRED');
    assert(marks?.closing?.signature === last.signature && marks.closing.transactionHash === last.transactionHash,
      'LIFE_MARKS_REQUIRED');
    const cp = mark(marks.closing, l, last.blockTime, last.slot, policy);
    const { metrics } = auditPerfLedger(l, marks, policy, bindings, {
      pfx: 'LIFE', scope: 'CLOSED_POSITION_RETAIN_DISTRIBUTIONS', minRows: 2,
      bindKeys: ['ledgerHash', 'marksHash', 'configHash'], rawFn: rawL, cp,
      openTime: first.blockTime, closeTime: last.blockTime, minSlot: 0, maxSlot: Number.MAX_SAFE_INTEGER,
      initBasis: () => 0n,
      checkRow: (i, r) => {
        assert(typeof r.success === 'boolean' && !r.decisionReady && !r.executionReady, 'LIFE_FLOW_ORDER');
        assert(r.created === (i === 0) && r.closed === (i === l.rows.length - 1), 'LIFE_MULTIPLE_INCARNATIONS');
        assert(['CREATE', 'ADD', 'REMOVE', 'CLAIM', 'CLOSE', 'FAILED_FEE_ONLY'].includes(r.kind)
          && r.success === (r.kind !== 'FAILED_FEE_ONLY'), 'LIFE_FLOW_KIND');
        assert((!r.created || ['CREATE', 'ADD'].includes(r.kind)) && (r.kind !== 'CREATE' || r.created),
          'LIFE_CREATE_KIND');
        assert((!r.closed || ['CLOSE', 'REMOVE'].includes(r.kind)) && (r.kind !== 'CLOSE' || r.closed),
          'LIFE_CLOSE_KIND');
      },
      finish: ({ sums, value, basis, withdrawn, cost, failedFee, ys, capSec }) => {
        const fees = value(sums.claimedXRaw, sums.claimedYRaw, cp);
        const hodl = value(sums.depositXRaw, sums.depositYRaw, cp);
        const wealth = withdrawn + fees - cost, pnl = wealth - basis, alpha = wealth - hodl;
        const price = hodl - basis, inventory = withdrawn - hodl;
        assert(pnl === price + inventory + fees - cost, 'LIFE_ATTRIBUTION_MISMATCH');
        return { rawMetrics: { depositValue: basis, withdrawnValue: withdrawn, claimedValue: fees, networkCost: cost,
          failedNetworkCost: failedFee * ys, rentLocked: sums.rentLockedRaw * ys,
          rentRecovered: sums.rentRecoveredRaw * ys, rentNetCost: 0n, closingPositionNav: 0n, terminalWealth: wealth,
          hodlTerminal: hodl, netPnl: pnl, hodlPnl: price, alpha, inventoryEffect: inventory,
          attributionResidual: pnl - price - inventory - fees + cost, contributedSolHours: capSec / 3600n,
          rentLockedSolHours: (sums.rentLockedRaw * ys * BigInt(last.blockTime - first.blockTime)) / 3600n } };
      },
    });
    return { schemaVersion: 1, status: 'CLOSED_LIFECYCLE_DIAGNOSTIC', ...RO3, historyComplete: false,
      ...pick(l, ['pool', 'position', 'owner', 'mintX', 'mintY']), creationSignature: first.signature,
      closeSignature: last.signature, openingSlot: first.slot, closingSlot: last.slot, openingTime: first.blockTime,
      closingTime: last.blockTime, observedCount: l.rows.length, coverage, bindings, metrics,
      limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  });
}
export function calculateSeries({ windows, maxIntervalSeconds, seriesHash }) {
  const SCALE = 36, UNIT = 10n ** 36n;
  const fixed = (v) => {
    assert(typeof v === 'string' && /^-?\d{1,80}(\.\d{1,36})?$/.test(v), 'SERIES_DECIMAL_INVALID');
    const [a, b = ''] = v.replace(/^-/, '').split('.');
    return (v.startsWith('-') ? -1n : 1n) * (BigInt(a) * UNIT + BigInt(b.padEnd(SCALE, '0')));
  };
  return tryBlk({ ...RO3 }, 'SERIES_VALIDATION_FAILED', () => {
    assert(Array.isArray(windows) && intIn(windows.length, 1, 100) && hash(seriesHash), 'SERIES_INPUT_REQUIRED');
    assert(intIn(maxIntervalSeconds, 1, 86400), 'SERIES_INTERVAL_REQUIRED');
    const first = windows[0], allRows = [], allMarks = [], seen = new Set(), points = [], windowBindings = [];
    let twPrin2 = 0n, twCap2 = 0n, prev = null, prior = null, base = null, peak = 0n, maxDd = 0n;
    for (const w of windows) {
      const r = calculateWindow(w);
      assert(r.status === 'BOUNDED_WINDOW_ACCOUNTING_DIAGNOSTIC', 'SERIES_WINDOW_BLOCKED_' + (r.reason ?? 'UNKNOWN'));
      const { ledger: l, opening, closing, marks, policy, bindings } = w;
      sameFields(l, first.ledger, ['pool', 'position', 'owner', 'mintX', 'mintY', 'decimalsX', 'decimalsY'],
        'SERIES_SCOPE_CHANGED');
      sameFields(policy, first.policy, ['scope', 'maxAgeSeconds', 'maxSpreadBps'], 'SERIES_SCOPE_CHANGED');
      assert(!prior || (prior.closing.slot === opening.slot && prior.bindings.closingHash === bindings.openingHash
        && J(prior.closing) === J(opening) && J(prior.marks.closing) === J(marks.opening)), 'SERIES_BOUNDARY_MISMATCH');
      const dt = r.closingTime - r.openingTime;
      assert(dt > 0 && dt <= maxIntervalSeconds, 'SERIES_INTERVAL_GAP');
      for (const row of l.rows) assert(!seen.has(row.signature), 'SERIES_DUPLICATE_SIGNATURE'),
      seen.add(row.signature), allRows.push(row);
      assert(allRows.length <= 20000, 'SERIES_TOO_MANY_TRANSACTIONS');
      allMarks.push(...marks.flows), windowBindings.push(bindings);
      const merged = { ...first.ledger, rows: allRows, acceptedCount: allRows.length, observedCount: allRows.length,
        totals: Object.fromEntries(ledgerFields.map((k) => [k,
          txt(allRows.reduce((n, row) => n + BigInt(row[k]), 0n))])) };
      const cum = calculateWindow({ ledger: merged, opening: first.opening, closing,
        marks: { opening: first.marks.opening, closing: marks.closing, flows: allMarks }, policy: first.policy,
        bindings: { ledgerHash: seriesHash, openingHash: first.bindings.openingHash,
          closingHash: bindings.closingHash, marksHash: seriesHash } });
      assert(cum.status === 'BOUNDED_WINDOW_ACCOUNTING_DIAGNOSTIC',
        'SERIES_CUMULATIVE_BLOCKED_' + (cum.reason ?? 'UNKNOWN'));
      if (!base) {
        base = fixed(cum.metrics.openingValue);
        points.push({ slot: r.openingSlot, asOf: r.openingTime, nav: r.metrics.openingValue,
          terminalWealth: r.metrics.openingValue, hodlTerminal: r.metrics.openingValue, netPnl: '0', alpha: '0',
          capitalBasis: r.metrics.openingValue });
      }
      const m = cum.metrics, fmMap = new Map(marks.flows.map((x) => [x.signature, x]));
      twPrin2 += (fixed(r.metrics.openingValue) + fixed(r.metrics.closingNav)) * BigInt(dt);
      twCap2 += (prev ? fixed(prev.metrics.capitalBasis) : base) * 2n * BigInt(dt);
      for (const row of l.rows) {
        if (BigInt(row.depositXRaw) || BigInt(row.depositYRaw)) {
          const fm = fmMap.get(row.signature);
          const p = (BigInt(fm.references[0].priceE18) + BigInt(fm.references[1].priceE18)) / 2n;
          const amt = BigInt(row.depositXRaw) * p * 10n ** BigInt(18 - l.decimalsX)
            + BigInt(row.depositYRaw) * 10n ** 27n;
          twCap2 += amt * 2n * BigInt(r.closingTime - row.blockTime);
        }
      }
      const pnl = fixed(m.netPnl);
      if (pnl > peak) peak = pnl;
      if (peak - pnl > maxDd) maxDd = peak - pnl;
      points.push({ slot: r.closingSlot, asOf: r.closingTime, nav: m.closingNav,
        ...pick(m, ['terminalWealth', 'hodlTerminal', 'netPnl', 'alpha', 'capitalBasis']) });
      [prev, prior] = [cum, w];
    }
    const sec = points.at(-1).asOf - points[0].asOf, metrics = prev.metrics, capHrs = twCap2 / 7200n;
    assert(capHrs > 0n, 'SERIES_CAPITAL_TIME_ZERO');
    return { schemaVersion: 1, status: 'BOUNDED_SERIES_DIAGNOSTIC', ...RO3, historyComplete: false,
      pool: first.ledger.pool, position: first.ledger.position, owner: first.ledger.owner, seriesHash,
      windowBindings, windowCount: windows.length, observedCount: allRows.length, durationSeconds: sec, points, metrics,
      capitalTime: { sampledNavSolHours: perfDecimal(twPrin2 / 7200n, SCALE),
        contributedSolHours: perfDecimal(capHrs, SCALE),
        sampledMeanNavSol: perfDecimal(twPrin2 / (2n * BigInt(sec)), SCALE),
        netPnlPerContributedSolHour: perfDecimal((fixed(metrics.netPnl) * UNIT) / capHrs, SCALE),
        alphaPerContributedSolHour: perfDecimal((fixed(metrics.alpha) * UNIT) / capHrs, SCALE),
        sampledPnlPeakToTroughSol: perfDecimal(maxDd, SCALE) }, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
  });
}

export function reconcilePositionTransaction(o) {
  const r64 = (v) => rawBase(v, 64, 'RAW_AMOUNT_INVALID');
  const lam = (v) => BigInt(lamBase(v, 'LAMPORT_PRECISION_UNSUPPORTED'));
  return tryBlk({ signature: o?.signature, slot: o?.slot, ...RO }, 'RECONCILIATION_FAILED', () => {
    assert(o?.source === 'FINALIZED_RPC_CAPTURE' && typeof o.signature === 'string' && Number.isSafeInteger(o.slot)
      && Number.isSafeInteger(o.txIndex) && o.scopeValidated === true && typeof o.success === 'boolean',
    'FINALIZED_SCOPE_REQUIRED');
    const fee = r64(o.feeRaw), rentBefore = lam(o.prePositionLamports), rentAfter = lam(o.postPositionLamports);
    const rent = rentAfter - rentBefore;
    assert(lam(o.preWalletLamports) - lam(o.postWalletLamports) === fee + rent, 'NATIVE_LAMPORT_DELTA_MISMATCH');
    assert(o.otherLamportsUnchanged === true && o.otherTokenBalancesUnchanged === true, 'UNRELATED_BALANCE_CHANGE');
    const x = r64(o.walletX.post) - r64(o.walletX.pre), y = r64(o.walletY.post) - r64(o.walletY.pre);
    assert(x === -(r64(o.vaultX.post) - r64(o.vaultX.pre)) && y === -(r64(o.vaultY.post) - r64(o.vaultY.pre)),
      'WALLET_VAULT_DELTA_MISMATCH');
    let kind, ax = 0n, ay = 0n;
    if (!o.success) {
      assert(x === 0n && y === 0n && rent === 0n, 'FAILED_TX_CHANGED_PRINCIPAL');
      kind = 'FAILED_FEE_ONLY';
    } else {
      assert(Array.isArray(o.events) && o.events.length > 0, 'POSITION_EVENT_MISSING');
      const econ = o.events.filter((e) => ['ADD', 'REMOVE', 'CLAIM'].includes(e.kind));
      const cr = o.events.filter((e) => e.kind === 'CREATE').length;
      const cl = o.events.filter((e) => e.kind === 'CLOSE').length;
      assert(o.events.length === econ.length + cr + cl && econ.length <= 1 && cr <= 1 && cl <= 1 && !(cr && cl),
        'COMPOSITE_OR_UNSUPPORTED_EVENT');
      assert(cr ? (!rentBefore && rentAfter > 0n) : cl ? (rentBefore > 0n && !rentAfter) : !rent,
        'POSITION_RENT_LIFECYCLE_MISMATCH');
      if (econ.length) {
        const e = econ[0], dir = e.kind === 'ADD' ? -1n : 1n;
        [kind, ax, ay] = [e.kind, r64(e.amountXRaw), r64(e.amountYRaw)];
        assert(x === dir * ax && y === dir * ay, 'EVENT_TRANSFER_AMOUNT_MISMATCH');
        assert((!cr || kind === 'ADD') && (!cl || kind === 'REMOVE'), 'LIFECYCLE_FLOW_MISMATCH');
      } else {
        assert(!x && !y && (cr || cl), 'UNCLASSIFIED_TOKEN_FLOW');
        kind = cr ? 'CREATE' : 'CLOSE';
      }
    }
    return { status: 'TRANSACTION_DELTA_RECONCILED_UNVERIFIED', ...pick(o, ['signature', 'slot', 'txIndex', 'success']),
      blockTime: o.blockTime ?? null, kind, created: o.success && o.events.some((e) => e.kind === 'CREATE'),
      closed: o.success && o.events.some((e) => e.kind === 'CLOSE'),
      depositXRaw: kind === 'ADD' ? txt(ax) : '0', depositYRaw: kind === 'ADD' ? txt(ay) : '0',
      withdrawXRaw: kind === 'REMOVE' ? txt(ax) : '0', withdrawYRaw: kind === 'REMOVE' ? txt(ay) : '0',
      claimedXRaw: kind === 'CLAIM' ? txt(ax) : '0', claimedYRaw: kind === 'CLAIM' ? txt(ay) : '0',
      networkFeeRaw: txt(fee), rentLockedRaw: rent > 0n ? txt(rent) : '0',
      rentRecoveredRaw: rent < 0n ? txt(-rent) : '0', ...RO };
  });
}
export function assembleLedger({ pool, position, owner, mintX, mintY, observations }) {
  const r64 = (v) => rawBase(v, 64, 'RAW_AMOUNT_INVALID');
  assert(Array.isArray(observations) && observations.length <= 20000, 'LEDGER_INPUT_INVALID');
  const bySig = new Map(), conflicts = new Set(), gaps = [], order = new Map();
  if (!observations.length) gaps.push({ reason: 'NO_TRANSACTION_EVIDENCE' });
  for (const x of observations) {
    if (typeof x?.signature !== 'string') { gaps.push({ reason: 'SIGNATURE_MISSING' }); continue; }
    const old = bySig.get(x.signature);
    if (old && J(old) !== J(x)) {
      conflicts.add(x.signature), gaps.push({ signature: x.signature, reason: 'DUPLICATE_EVIDENCE_CONFLICT' });
      continue;
    }
    bySig.set(x.signature, x);
  }
  const rows = [...bySig.values()].sort((a, b) => a.slot - b.slot || a.txIndex - b.txIndex);
  for (const x of rows) {
    if (x.status !== 'TRANSACTION_DELTA_RECONCILED_UNVERIFIED') {
      gaps.push({ signature: x.signature, reason: x.reason ?? 'TRANSACTION_BLOCKED' });
    }
    if (!Number.isSafeInteger(x.slot) || !Number.isSafeInteger(x.txIndex)) continue;
    const k = x.slot + ':' + x.txIndex;
    if (order.has(k) && order.get(k) !== x.signature) {
      conflicts.add(x.signature), conflicts.add(order.get(k));
      gaps.push({ signature: x.signature, reason: 'BLOCK_ORDER_CONFLICT' });
    } else order.set(k, x.signature);
  }
  const acc = rows.filter((x) => x.status === 'TRANSACTION_DELTA_RECONCILED_UNVERIFIED' && !conflicts.has(x.signature));
  return { schemaVersion: 1, status: gaps.length ? 'PARTIAL_LEDGER' : 'BOUNDED_LEDGER_UNVERIFIED',
    pool, position, owner, mintX, mintY, ...RO3, historyComplete: false, observedCount: rows.length,
    acceptedCount: acc.length, rows: rows.map((x) => (conflicts.has(x.signature) ? { signature: x.signature,
      slot: x.slot, txIndex: x.txIndex, status: 'BLOCKED', reason: 'CONFLICTING_EVIDENCE' } : x)),
    gaps, totals: Object.fromEntries(ledgerFields.map((k) => [k, txt(acc.reduce((n, x) => n + r64(x[k]), 0n))])),
    limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}
const ledgerScopeKeys = ['pool', 'owner', 'position'];
export function validateLedgerIndex(x, scope) {
  assert(x?.schemaVersion === 1 && ledgerScopeKeys.every((k) => poolAddress(scope?.[k]) && x[k] === scope[k]),
    'LEDGER_INDEX_SCOPE');
  assert(Array.isArray(x.pages) && x.pages.length <= 20 && Array.isArray(x.head) && x.head.length <= 10
    && intIn(x.turn) && (x.cursor === null || sigOk(x.cursor)) && typeof x.gapObserved === 'boolean'
    && typeof x.retentionTruncated === 'boolean' && typeof x.backfillExhausted === 'boolean', 'LEDGER_INDEX_INVALID');
  const paths = new Set();
  for (const p of x.pages) {
    assert(typeof p.capture === 'string' && /^data\/raw\/swaps-[A-Za-z0-9_-]+$/.test(p.capture)
      && !paths.has(p.capture) && hash(p.sha256) && Array.isArray(p.signatures) && intIn(p.signatures.length, 1, 10)
      && p.signatures.every(sigOk) && new Set(p.signatures).size === p.signatures.length,
    'LEDGER_INDEX_PAGE_INVALID');
    paths.add(p.capture);
  }
  assert(x.head.every((s) => x.pages.some((p) => p.signatures.includes(s)))
    && (x.cursor === null || x.pages.some((p) => p.signatures.includes(x.cursor))), 'LEDGER_INDEX_ANCHOR_INVALID');
  return x;
}
export const emptyLedgerIndex = (scope) => validateLedgerIndex({
  schemaVersion: 1, ...Object.fromEntries(ledgerScopeKeys.map((k) => [k, scope[k]])), pages: [], head: [],
  turn: 0, cursor: null, gapObserved: false, retentionTruncated: false, backfillExhausted: false,
}, scope);
export const nextLedgerPage = (x) => ((bf) => ({ before: bf ? x.cursor : null, mode: bf ? 'BACKFILL' : 'HEAD' }))(
  x.pages.length > 0 && x.pages.length < 20 && !x.backfillExhausted && x.cursor !== null && x.turn % 2 === 1);
export function appendLedgerPage(previous, scope, manifest, pointer, plan) {
  const x = validateLedgerIndex(previous, scope);
  assert(plan.before === nextLedgerPage(x).before && manifest?.pool === scope.pool
    && manifest.position === scope.position && manifest.indexAddress === scope.position
    && manifest.commitment === 'finalized' && manifest.before === plan.before && Array.isArray(manifest.signatures)
    && manifest.signatures.length <= 10, 'LEDGER_PAGE_SCOPE');
  const rows = manifest.signatures.map((r) => r.signature);
  assert(rows.every(sigOk) && new Set(rows).size === rows.length
    && manifest.signatures.every((r, i) => intIn(r.slot) && (i === 0 || r.slot <= manifest.signatures[i - 1].slot)),
  'LEDGER_PAGE_ORDER');
  const out = { ...x, turn: x.turn + 1 };
  if (manifest.status === 'EMPTY_PAGE_OBSERVED_UNVERIFIED' && !rows.length && !manifest.gaps?.length) {
    if (plan.mode === 'BACKFILL') out.backfillExhausted = true;
    return out;
  }
  if (manifest.status !== 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' || manifest.gaps?.length || !rows.length) {
    return out.gapObserved = true, out;
  }
  assert(manifest.nextBefore === rows.at(-1) && !rows.includes(plan.before), 'LEDGER_PAGE_CURSOR');
  if (plan.mode === 'HEAD' && x.head.length && !x.head.some((s) => rows.includes(s))) out.gapObserved = true;
  const pages = x.pages.filter((p) => !p.signatures.every((s) => rows.includes(s)));
  pages.push({ ...pointer, signatures: rows });
  if (pages.length > 20) [out.retentionTruncated, out.backfillExhausted] = [true, true], pages.shift();
  out.pages = pages;
  if (plan.mode === 'HEAD') out.head = rows;
  if (plan.mode === 'BACKFILL' || !x.cursor) {
    out.cursor = rows.at(-1);
    if (manifest.stopReason === 'SHORT_PAGE') out.backfillExhausted = true;
  }
  if (out.cursor && !pages.some((p) => p.signatures.includes(out.cursor))) out.cursor = null;
  return validateLedgerIndex(out, scope);
}
export function incrementalLedgerStore(data, read) {
  const dir = (s) => (assert(ledgerScopeKeys.every((k) => poolAddress(s[k])), 'LEDGER_INDEX_SCOPE'),
    join(data, 'position-ledger-index', s.pool, s.owner, s.position));
  const load = async (scope) => {
    const raw = await rdOptJson(read, join(dir(scope), 'index.json'), 256 * 1024, null);
    return raw === null ? emptyLedgerIndex(scope) : validateLedgerIndex(raw, scope);
  };
  async function save(scope, prior, next) {
    validateLedgerIndex(next, scope);
    const d = dir(scope);
    await mkdir(d, { recursive: true, mode: 0o700 });
    return withWriterLock(d, async () => {
      assert(J(await load(scope)) === J(prior), 'LEDGER_INDEX_CHANGED');
      await atomicJson(join(d, 'index.json'), next);
    });
  }
  return { load, save };
}
export function positionObservation(detail, market, receivedAt) {
  const p = detail?.snapshot, rawStr80 = (v) => typeof v === 'string' && /^\d{1,80}$/.test(v);
  assert(p && ['POSITION_CALCULATED_UNVERIFIED', 'V2_POSITION_OBSERVATION_UNVERIFIED'].includes(detail.status)
    && p.status === detail.status && p.pool === detail.pool && p.owner === detail.wallet
    && p.position === detail.position && p.slot === detail.slot && hash(p.rawHash)
    && Number.isSafeInteger(receivedAt), 'OBSERVATION_POSITION_INVALID');
  assert(p.snapshot?.pool === p.pool && p.snapshot.position === p.position && p.snapshot.slot === p.slot
    && validDecX(p.snapshot.decimalsX) && validQuoteDecimals(p.snapshot.decimalsY)
    && [p.currentPrincipalRaw?.x, p.currentPrincipalRaw?.y, p.pendingFeeRaw?.x, p.pendingFeeRaw?.y].every(rawStr80),
  'OBSERVATION_ACCOUNTING_INVALID');
  assert(market?.pool === p.pool && market.decimalsX === p.snapshot.decimalsX
    && market.decimalsY === p.snapshot.decimalsY, 'OBSERVATION_MARKET_MISMATCH');
  return { scope: 'POSITION_OBSERVATION_ONLY', ...pick(p, ['pool', 'owner', 'position', 'slot', 'rawHash']),
    mintX: market.mintX, mintY: market.mintY, decimalsX: p.snapshot.decimalsX, decimalsY: p.snapshot.decimalsY,
    receivedAt, positionStatus: p.status, principal: p.currentPrincipalRaw, pending: p.pendingFeeRaw,
    range: { lower: p.lowerBinId, upper: p.upperBinId },
    commonMarketCapture: market.slot === p.slot && market.rawHash === p.rawHash, ...RO3 };
}
export function ledgerProjection(l, identity) {
  const rawStr80 = (v) => typeof v === 'string' && /^\d{1,80}$/.test(v);
  sameFields(l, identity, ['pool', 'owner', 'position', 'mintX', 'mintY', 'decimalsX'], 'LEDGER_WORKFLOW_IDENTITY');
  assert(validQuoteDecimals(l.decimalsY) && ['BOUNDED_LEDGER_UNVERIFIED', 'PARTIAL_LEDGER'].includes(l.status)
    && !l.historyComplete && !l.pnlReady && !l.decisionReady && !l.executionReady, 'LEDGER_WORKFLOW_IDENTITY');
  assert(intIn(l.observedCount) && intIn(l.acceptedCount, 0, l.observedCount) && Array.isArray(l.rows)
    && l.rows.length === l.observedCount && Array.isArray(l.gaps) && Array.isArray(l.archiveGaps)
    && ledgerFields.every((k) => rawStr80(l.totals?.[k])), 'LEDGER_WORKFLOW_INVALID');
  return { status: l.status, observedCount: l.observedCount, acceptedCount: l.acceptedCount,
    gapCount: l.gaps.length + l.archiveGaps.length,
    totals: Object.fromEntries(ledgerFields.map((k) => [k, l.totals[k]])), historyComplete: false, pnlReady: false };
}
export function windowLedger(l, openingSlot, closingSlot, assemble) {
  assert(l.status === 'BOUNDED_LEDGER_UNVERIFIED' && !l.gaps.length && !l.archiveGaps.length
    && Number.isSafeInteger(openingSlot) && Number.isSafeInteger(closingSlot) && openingSlot < closingSlot,
  'WINDOW_LEDGER_BLOCKED');
  assert(l.rows.some((r) => r.slot <= openingSlot), 'WINDOW_OPENING_NOT_BRACKETED');
  const rows = l.rows.filter((r) => r.slot > openingSlot && r.slot <= closingSlot);
  assert(rows.length > 0, 'WINDOW_NO_RECONCILED_FLOWS');
  const out = assemble({ ...pick(l, ['pool', 'position', 'owner', 'mintX', 'mintY']), observations: rows });
  return { ...out, archiveGaps: [], ...pick(l, ['decimalsX', 'decimalsY', 'sources', 'identityCapture']),
    limitations: [...out.limitations, 'Opening slot bracket only; not proof of complete window coverage.'] };
}
export function positionIndex(m, pool, wallet, now = Date.now()) {
  const time = Date.parse(m?.receivedAt);
  assert(m?.status === 'INDEX_CAPTURED_UNVERIFIED' && m.pool === pool && m.owner === wallet && poolAddress(pool)
    && poolAddress(wallet) && hash(m.rawHash) && intIn(m.slot) && Array.isArray(m.positions)
    && m.positions.length <= 5000 && Number.isFinite(time) && time <= now && now - time < 120000,
  'POSITION_INDEX_INVALID');
  const seen = new Set();
  for (const p of m.positions) {
    assert(poolAddress(p.address) && p.owner === wallet && !seen.has(p.address), 'POSITION_INDEX_IDENTITY_MISMATCH');
    seen.add(p.address);
  }
  return { pool, wallet, status: m.status, slot: m.slot, receivedAt: time, expiresAt: time + 120000,
    total: m.positions.length, truncated: m.positions.length > 100,
    positions: m.positions.slice(0, 100).map((p) => ({ address: p.address, owner: p.owner })), ...RO };
}
export function positionDetail(r, { pool, wallet, position, slot, rawHash }) {
  assert(r?.pool === pool && r.owner === wallet && r.position === position && r.slot === slot && r.rawHash === rawHash
    && hash(rawHash) && Number.isSafeInteger(r.lowerBinId) && Number.isSafeInteger(r.upperBinId)
    && r.lowerBinId <= r.upperBinId, 'POSITION_DETAIL_IDENTITY_MISMATCH');
  const base = { pool, wallet, position, slot, lowerBinId: r.lowerBinId, upperBinId: r.upperBinId,
    status: r.status, ...RO };
  if (r.status === 'POSITION_CALCULATED_UNVERIFIED') return { ...base, snapshot: r };
  if (r.status === 'V2_POSITION_OBSERVATION_UNVERIFIED') {
    assert(r.scope === 'WALLET_DISPLAY_ONLY' && !r.decisionReady && !r.executionReady
      && Array.isArray(r.binArrayVersions) && r.binArrayVersions.includes(2)
      && r.binArrayVersions.every((v) => v === 2 || v === 3), 'V2_OBSERVATION_SCOPE_INVALID');
    return { ...base, snapshot: r };
  }
  assert(r.status === 'PARTIAL' && r.reason === 'POSITION_BIN_VERSION_UNSUPPORTED', 'POSITION_DETAIL_UNAVAILABLE');
  return { ...base, reason: r.reason, binArrayVersion: r.binArrayVersion };
}

export const observationKey = (b) => (
  assert(intIn(b.marketSlot) && intIn(b.positionSlot)
    && [b.marketRawHash, b.positionRawHash, b.reviewHash, b.policyHash].every(hash), 'MONITOR_INPUT_INVALID'),
  [b.marketSlot, b.marketRawHash, b.positionSlot, b.positionRawHash, b.reviewHash, b.policyHash].join(':'));
export function summarizeRisk(r, body, now) {
  const m = r?.managementPreview, b = r?.terminalBinding;
  const code = (v) => (typeof v === 'string' && /^[A-Z0-9_:-]{1,120}$/.test(v) ? v : 'MONITOR_VALIDATION_FAILED');
  if (r?.decisionReady !== false || r?.executionReady !== false || r.status !== 'RESEARCH_DIAGNOSTIC_UNVERIFIED'
    || m?.status !== 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED') {
    return { status: 'BLOCKED', reason: code(m?.reason ?? r?.gaps?.[0]), flags: [] };
  }
  assert(!m.decisionReady && !m.executionReady && b?.scope === 'RESEARCH_ONLY' && intIn(b.expiresAt, now + 1),
    'MONITOR_BINDING_INVALID');
  sameFields(b, body, ['position', 'marketSlot', 'positionSlot', 'marketRawHash', 'positionRawHash',
    'reviewHash', 'policyHash'], 'MONITOR_BINDING_INVALID');
  assert(Array.isArray(m.alerts) && Array.isArray(m.currentRisk?.violations), 'MONITOR_RISK_INVALID');
  const flags = [...new Set([...m.alerts, ...m.currentRisk.violations].map(code))].sort();
  const hard = m.currentRisk.violations.length > 0 || flags.includes('MANUAL_RISK_REVIEW_REQUIRED');
  const ratio = m.currentRisk.worstRatio, loss = m.currentRisk.stressLoss;
  assert(Number.isFinite(ratio) && ratio >= 0 && Number.isFinite(loss) && loss >= 0, 'MONITOR_RISK_INVALID');
  return { status: hard ? 'RISK_REVIEW_REQUIRED' : flags.length ? 'REVIEW_FLAGS' : 'NO_MODEL_FLAGS',
    reason: hard ? 'MANUAL_RISK_REVIEW_REQUIRED' : null, flags, stressLossSol: loss,
    worstInventoryRatio: ratio, expiresAt: b.expiresAt, key: observationKey(body), slot: body.positionSlot };
}
export const emptyLedger = (pool) => ({ schemaVersion: 1, pool, nextId: 1, current: {}, events: [] });
export function recoverLedger(raw, pool) {
  assert(raw?.schemaVersion === 1 && raw.pool === pool && intIn(raw.nextId, 1)
    && Array.isArray(raw.events) && raw.events.length <= 500, 'MONITOR_LEDGER_INVALID');
  let prev = 0;
  for (const e of raw.events) {
    assert(intIn(e.id, prev + 1, raw.nextId - 1) && typeof e.position === 'string' && typeof e.status === 'string'
      && Array.isArray(e.flags) && e.flags.every((x) => typeof x === 'string')
      && Number.isSafeInteger(e.at), 'MONITOR_LEDGER_INVALID');
    prev = e.id;
  }
  return { ...emptyLedger(pool), nextId: raw.nextId, events: raw.events };
}
export function record(ledger, position, obs, now) {
  const prev = ledger.current[position], curr = { ...obs, observedAt: now };
  if (obs.status === 'PENDING') return { ...ledger, current: { ...ledger.current, [position]: curr } };
  const settled = prev?.status === 'PENDING' ? ledger.events.findLast((e) => e.position === position) : prev;
  const sig = (o) => J([o?.status, o?.reason ?? null, o?.flags ?? []]);
  const ev = sig(settled) !== sig(curr) ? { id: ledger.nextId, position, at: now, status: curr.status,
    reason: curr.reason ?? null, flags: curr.flags ?? [], previousStatus: settled?.status ?? 'UNKNOWN',
    slot: curr.slot ?? null } : null;
  return { ...ledger, nextId: ledger.nextId + (ev ? 1 : 0), current: { ...ledger.current, [position]: curr },
    events: ev ? [...ledger.events, ev].slice(-500) : ledger.events };
}
export const visibleObservation = (o, now) => !o ? { status: 'UNKNOWN', flags: [] }
  : o.expiresAt != null && o.expiresAt <= now
    ? { status: 'BLOCKED', reason: 'MONITOR_OBSERVATION_EXPIRED', flags: [], observedAt: o.observedAt } : o;

const METEORA_BASE = 'https://dlmm.datapi.meteora.ag', posNum = (v) => (finite(v, 0) ? v : null);
export async function fetchIndexedJson(path, { fetcher = fetch, limit = 256 * 1024 } = {}) {
  assert(/^\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}(\/ohlcv\?[a-z0-9_=&]+)?$/.test(path)
    || /^\/pools\?page=1&page_size=100&query=[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(path), 'INDEX_PATH_INVALID');
  return fetchJsonBounded(METEORA_BASE + path, { fetcher, maxBytes: limit, pfx: 'INDEX' });
}
export function normalizePoolInfo(p, m, now = Date.now()) {
  assert(poolAddress(m.pool) && p?.address === m.pool, 'INDEX_POOL_MISMATCH');
  const tok = (t, mint, dec) => {
    assert(poolAddress(mint) && t?.address === mint && validDecX(dec) && t.decimals === dec, 'INDEX_TOKEN_MISMATCH');
    const safe = (v, n) => (typeof v === 'string' && v.trim().length > 0 && v.length <= n ? v.trim() : null);
    return { mint, decimals: dec, symbol: safe(t.symbol, 32), name: safe(t.name, 120) };
  };
  return { pool: m.pool, scope: 'INDEXED_DISPLAY_ONLY', source: 'Meteora DLMM Data API', fetchedAt: now,
    tokenX: tok(p.token_x, m.mintX, m.decimalsX), tokenY: tok(p.token_y, m.mintY, m.decimalsY),
    tvl: posNum(p.tvl), volume24h: posNum(p.volume?.['24h']), fees24h: posNum(p.fees?.['24h']),
    dynamicFeePct: posNum(p.dynamic_fee_pct) };
}
export const getPoolInfo = async (m) => normalizePoolInfo(await fetchIndexedJson('/pools/' + m.pool), m);
export function cachedLoader(loader, ttl = 30000, clock = Date.now) {
  let entry = null, pending = null;
  return async (key, arg) => {
    if (entry?.key === key && clock() - entry.at < ttl) return entry.value;
    if (pending?.key === key) return pending.promise;
    const job = { key };
    job.promise = Promise.resolve().then(() => loader(arg))
      .then((value) => (pending === job && (entry = { key, at: clock(), value }), value))
      .finally(() => pending === job && (pending = null));
    return pending = job, job.promise;
  };
}
export function samePairReferences(payload, m) {
  assert(Array.isArray(payload?.data) && payload.data.length <= 100, 'INDEX_REFERENCE_LIST_INVALID');
  const seen = new Set(), rows = [];
  for (const p of payload.data) {
    if (!poolAddress(p?.address) || p.address === m.pool || seen.has(p.address) || p.token_x?.address !== m.mintX
      || p.token_y?.address !== m.mintY || p.token_x.decimals !== m.decimalsX || p.token_y.decimals !== m.decimalsY
      || p.is_blacklisted === true || !(posNum(p.tvl) > 0)) continue;
    seen.add(p.address), rows.push({ pool: p.address, tvl: p.tvl });
  }
  return rows.sort((a, b) => b.tvl - a.tvl || a.pool.localeCompare(b.pool)).slice(0, 2).map((r) => r.pool);
}
export const getSamePairReferences = async (m, options) => (
  assert(poolAddress(m.mintX) && poolAddress(m.mintY) && poolAddress(m.pool), 'INDEX_REFERENCE_IDENTITY'),
  samePairReferences(await fetchIndexedJson('/pools?page=1&page_size=100&query=' + m.mintX,
    { limit: 4 * 1024 * 1024, ...options }), m));
export function validateCandles(payload, now = Math.floor(Date.now() / 1000)) {
  if (!payload || (payload.timeframe != null && payload.timeframe !== '1h') || !Array.isArray(payload.data)
    || payload.data.length > 200) throw Error('INVALID_HISTORY');
  let prev = -1;
  return payload.data.map(({ timestamp, open, high, low, close, volume }) => {
    if (!intIn(timestamp, prev + 1, now + 3600) || ![open, high, low, close, volume].every(Number.isFinite)
      || low <= 0 || volume < 0 || low > Math.min(open, close) || high < Math.max(open, close) || high < low) {
      throw Error('INVALID_CANDLE');
    }
    return prev = timestamp, { timestamp, open, high, low, close, volume };
  });
}
export async function getPriceHistory(pool) {
  const end = Math.floor(Date.now() / 3600000) * 3600, start = end - 47 * 3600;
  const candles = validateCandles(await fetchIndexedJson(
    '/pools/' + pool + '/ohlcv?timeframe=1h&start_time=' + start + '&end_time=' + end));
  if (candles.some((c) => c.timestamp < start || c.timestamp > end)) throw Error('HISTORY_WINDOW_MISMATCH');
  const missingIntervals = candles.slice(1).reduce((n, c, i) =>
    n + Math.max(0, Math.floor((c.timestamp - candles[i].timestamp) / 3600) - 1), 0);
  return { pool, source: 'Meteora DLMM Data API', scope: 'INDEXED_DISPLAY_ONLY',
    priceUnit: 'PROVIDER_UNIT_UNVERIFIED', timeframe: '1h', fetchedAt: Date.now(), startTime: start, endTime: end,
    missingIntervals, candles };
}
