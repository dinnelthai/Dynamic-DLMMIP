import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Engine } from '../engine.mjs';
import { weights } from '../engine/liquidity.mjs';
import { config as engineConfig } from '../engine/numeric.mjs';
import { IntegerKernel as K } from '../integer.mjs';
import * as C from './live-contract.mjs';

const { absBig, amt64, assert, blk, blockAnalysis, chk, chkAll, collectRefs, errorCode, fetchJsonBounded } = C;
const { finite, freshInt, GENESIS, hash, intIn, jsonIndexStore, LIMITATIONS, pick, poolAddress, pos64, r64 } = C;
const { raw: rawBase, RO, sameFields, sameSnapshot, sha, sigFields, sigOk, sumBig, validDecX } = C;
const { validQuoteDecimals, validQuoteOrientation, verifiedEvidence, withWriterLock } = C;
export { poolAddress };
const sumKey = (a, k) => a.reduce((s, b) => s + b[k], 0), evOk = (v) => typeof v?.path === 'string' && hash(v?.sha256);
const isFin = (n) => finite(n, -Infinity), ratio8 = (a, b) => (b > 0n ? Number((a * 100000000n) / b) / 100000000 : null);
const blkFull = (reason, d = {}) => blk(reason, { signingAvailable: false, ...d });
const metricUsd = (v) => (finite(v, 0) ? v : null), isStr = (v) => typeof v === 'string' && v.length > 0;
const nativePx = (v) => (typeof v === 'string' && /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v) && finite(Number(v), 0)
  && Number(v) > 0 ? Number(v) : null);
const posDec = (v, msg = 'positive raw decimal required') => (
  assert(typeof v === 'string' && /^[1-9]\d*$/.test(v), msg), BigInt(v));
const midPx = (r, dx, dy = 9) => (Number(r.numerator) / Number(r.denominator)) * 10 ** (dx - dy);
const uniqAdd = (s, k, msg) => (assert(!s.has(k), msg), s.add(k));

export const rawHuman = (v, dec) => {
  assert(typeof v === 'string' && /^\d+$/.test(v) && validDecX(dec), 'invalid raw amount or decimals');
  const n = BigInt(v);
  return assert(n <= BigInt(Number.MAX_SAFE_INTEGER), 'raw amount exceeds safe float boundary'), Number(n) / 10 ** dec;
};
export const checkTime = (obs, avail, asOf, maxAge) => assert([obs, avail, asOf, maxAge].every(Number.isSafeInteger)
  && obs >= 0 && obs <= avail && avail <= asOf && maxAge > 0 && asOf - obs <= maxAge,
'invalid/stale/future observation boundary');

export function extractMarket(state) {
  const m = state?.streams?.market, e = m?.evidence, a = e?.identity, b = e?.bins;
  assert(m?.status === 'CAPTURED_UNVERIFIED', 'market stream unavailable');
  assert(e && a && b && a.status === 'IDENTITY_CHECKED_UNVERIFIED' && b.status === 'BITMAP_COVERAGE_CHECKED_UNVERIFIED'
    && a.pool === state.pool && b.pool === state.pool && a.slot === e.slot && b.slot === e.slot
    && a.rawHash === b.rawHash && hash(a.rawHash) && a.mintX === b.mintX && a.mintY === b.mintY
    && a.activeId === b.activeId && a.binStep === b.binStep && a.sides?.length === 2 && a.sides[0].mint === a.mintX
    && a.sides[1].mint === a.mintY && validQuoteOrientation(a.orientation, a.sides[1].decimals),
  'market identity or capture mismatch');
  assert(intIn(e.slot) && Number.isInteger(a.binStep) && a.binStep > 0 && Number.isInteger(a.activeId)
    && Array.isArray(b.arrays) && b.coverage?.missing === 0 && b.coverage?.unsupported === 0
    && b.coverage?.expected === b.arrays.length && b.coverage?.decoded === b.arrays.length,
  'incomplete market coverage');
  const bins = b.arrays.flatMap((x) => {
    assert((x.version === 2 || x.version === 3) && x.bins?.length === 70, 'unsupported array');
    assert(x.version !== 2 || !x.bins.some((r) => r.openOrderAmountRaw !== null
      || r.totalProcessingOrderAmountRaw !== null || r.processedOrderRemainingAmountRaw !== null),
    'v2 order semantics unknown');
    return x.bins;
  });
  assert(new Set(bins.map((x) => x.binId)).size === bins.length && bins.every((x) => Number.isInteger(x.binId)),
    'invalid bin ids');
  return { capture: e.capture, slot: e.slot, rawHash: a.rawHash, pool: state.pool, mintX: a.mintX, mintY: a.mintY,
    decimalsX: a.sides[0].decimals, decimalsY: a.sides[1].decimals, binStep: a.binStep, activeId: a.activeId,
    bins, receivedAt: m.receivedAt };
}

export function quoteMath(bid, ask, ladder, maxDiscountBps) {
  const bi = posDec(bid.inRaw), bo = posDec(bid.outRaw), ai = posDec(ask.inRaw), ao = posDec(ask.outRaw);
  assert(bo * ao <= ai * bi && intIn(maxDiscountBps, 0, 9999),
    bo * ao <= ai * bi ? 'invalid discount limit' : 'crossed probe quotes');
  const num = bo * ao + ai * bi, den = 2n * bi * ao, samples = [];
  let prev = 0n, best = null;
  for (const q of ladder) {
    const inp = posDec(q.inRaw);
    assert(inp > prev, 'ladder must increase');
    prev = inp;
    if (q.status !== 'FULL_QUOTE') {
      samples.push({ ...q, withinBudget: false });
      continue;
    }
    const out = posDec(q.outRaw), min = posDec(q.minOutRaw);
    assert(min <= out, 'minOut exceeds output');
    const within = min * den * 10000n >= inp * num * BigInt(10000 - maxDiscountBps);
    samples.push({ ...q, withinBudget: within });
    if (within) best = { inRaw: q.inRaw, outRaw: q.outRaw, minOutRaw: q.minOutRaw };
  }
  return { midRawRatio: { numerator: num.toString(), denominator: den.toString(), unit: 'LAMPORTS_PER_MEME_RAW_UNIT' },
    samples, bestTestedExit: best };
}
export function referenceProbeSizes(m, { probeSolRaw, referenceDepthSolRaw, sellRaw } = {}) {
  const is6 = m?.decimalsY === 6;
  probeSolRaw ??= is6 ? '1000000' : '10000000';
  referenceDepthSolRaw ??= is6 ? '300000000' : '3000000000';
  assert(pos64(probeSolRaw) && pos64(referenceDepthSolRaw), 'REFERENCE_PROBE_CONFIG');
  if (Array.isArray(sellRaw) && sellRaw.length) {
    assert(sellRaw.length <= 4 && sellRaw.every((v, i) => pos64(v) && (!i || BigInt(v) > BigInt(sellRaw[i - 1]))),
      'REFERENCE_PROBE_CONFIG');
    return { buyRaw: probeSolRaw, sellRaw };
  }
  const price = m.bins?.find((b) => b.binId === m.activeId)?.priceQ64Raw;
  assert(typeof price === 'string' && /^[1-9]\d{0,80}$/.test(price), 'REFERENCE_ACTIVE_PRICE_MISSING');
  const q = 1n << 64n, p = BigInt(price), target = BigInt(referenceDepthSolRaw), small = BigInt(probeSolRaw);
  assert(target > small, 'REFERENCE_PROBE_DEPTH_TOO_SMALL');
  const ladder = [...new Set([small, (small + target) / 2n, target].map((v) => String((v * q + p - 1n) / p)))];
  return assert(ladder.every(pos64), 'REFERENCE_PROBE_AMOUNT_RANGE'), { buyRaw: probeSolRaw, sellRaw: ladder };
}

export function holderDistribution(rows, supplyRaw, { topN = 10 } = {}) {
  assert(Array.isArray(rows) && rows.length <= 50000 && amt64(supplyRaw) && intIn(topN, 1, 100),
    'HOLDER_INPUT_INVALID');
  const supply = BigInt(supplyRaw), owners = new Map(), accounts = new Set();
  let sum = 0n, frozen = 0n;
  for (const a of rows) {
    assert(poolAddress(a.account) && poolAddress(a.owner) && !accounts.has(a.account) && amt64(a.amountRaw)
      && typeof a.frozen === 'boolean', 'HOLDER_ACCOUNT_INVALID');
    accounts.add(a.account);
    const n = BigInt(a.amountRaw);
    sum += n;
    if (a.frozen) frozen += n;
    if (n > 0n) owners.set(a.owner, (owners.get(a.owner) ?? 0n) + n);
  }
  assert(sum <= (1n << 64n) - 1n, 'HOLDER_TOTAL_OVERFLOW');
  const ranked = [...owners].sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1));
  const top = ranked.slice(0, topN).reduce((n, x) => n + x[1], 0n), conserved = sum === supply && supply > 0n;
  return { scope: 'ALL_CLASSIC_TOKEN_ACCOUNT_OWNERS_INCLUDING_VAULTS', accountCount: accounts.size,
    positiveOwnerCount: owners.size, supplyRaw, sumRaw: sum.toString(), supplyConserved: conserved,
    frozenRaw: frozen.toString(), topN, topShare: conserved ? ratio8(top, supply) : null,
    largestShare: conserved ? ratio8(ranked[0]?.[1] ?? 0n, supply) : null,
    topOwners: ranked.slice(0, topN).map(([owner, n]) => ({ owner, amountRaw: n.toString() })), ownerBalances: owners };
}
export function cohortChange(prev, curr, now) {
  if (!prev || !curr || prev.mint !== curr.mint || prev.genesis !== curr.genesis || prev.slot >= curr.slot
    || !intIn(prev.receivedAt) || !intIn(curr.receivedAt) || curr.receivedAt <= prev.receivedAt || curr.receivedAt > now
    || curr.receivedAt - prev.receivedAt > 1800000 || !prev.distribution?.supplyConserved
    || !curr.distribution?.supplyConserved || prev.distribution.supplyRaw !== curr.distribution.supplyRaw) return null;
  let before = 0n, after = 0n;
  for (const a of prev.distribution.topOwners) {
    before += BigInt(a.amountRaw), after += curr.distribution.ownerBalances.get(a.owner) ?? 0n;
  }
  return !before ? null : { scope: 'PREVIOUS_TOP_OWNER_COHORT_NET_BALANCE_CHANGE_NOT_SELL_FLOW',
    previousSlot: prev.slot, slot: curr.slot, windowMs: curr.receivedAt - prev.receivedAt,
    previousRaw: before.toString(), currentRaw: after.toString(),
    netDecreaseShare: ratio8(before > after ? before - after : 0n, before) };
}
export function mintSafety({ mintAuthority, freezeAuthority, initialized, classic, decimals, supported = classic }) {
  assert(typeof initialized === 'boolean' && typeof classic === 'boolean' && typeof supported === 'boolean'
    && validDecX(decimals) && (mintAuthority === null || poolAddress(mintAuthority))
    && (freezeAuthority === null || poolAddress(freezeAuthority)), 'MINT_FACTS_INVALID');
  const flags = [...(!supported ? ['TOKEN_PROGRAM_UNSUPPORTED'] : []), ...(!initialized ? ['MINT_NOT_INITIALIZED']
    : []), ...(mintAuthority ? ['MINT_AUTHORITY_PRESENT'] : []),
  ...(freezeAuthority ? ['FREEZE_AUTHORITY_PRESENT'] : [])];
  return { scope: 'MINT_AUTHORITY_FACTS_ONLY', mintAuthorityRevoked: mintAuthority === null,
    freezeAuthorityRevoked: freezeAuthority === null, flags, tokenSafe: null, modelEligible: false };
}
export const featureProjection = (f, m, now, maxAgeMs) => (!f || !m || f.pool !== m.pool || f.mint !== m.mintX
  || f.genesis !== GENESIS || !intIn(f.slot) || f.slot < f.requestMarketSlot || !freshInt(f.receivedAt, now, maxAgeMs)
  || !hash(f.evidenceHash) || f.scope !== 'HOLDER_DIAGNOSTIC_ONLY') ? null
  : { ...pick(f, ['slot', 'receivedAt', 'distribution', 'cohort', 'safety', 'gaps', 'evidenceHash']),
    modelEligible: false };
export function appendFeature(rows, entry, limit = 128) {
  assert(Array.isArray(rows) && rows.length <= 128 && intIn(limit, 1, 128), 'FEATURE_INDEX_INVALID');
  const valid = (x) => x && poolAddress(x.pool) && poolAddress(x.mint) && ['holder', 'external'].includes(x.kind)
    && intIn(x.slot) && intIn(x.receivedAt) && typeof x.capture === 'string'
    && /^data\/raw\/(holder|external)-[A-Za-z0-9_-]+$/.test(x.capture)
    && x.capture.startsWith('data/raw/' + x.kind + '-') && hash(x.sha256);
  assert(valid(entry) && rows.every((x) => valid(x) && x.pool === entry.pool && x.mint === entry.mint
    && x.kind === entry.kind), 'FEATURE_INDEX_SCOPE');
  const last = rows.at(-1);
  if (last?.sha256 === entry.sha256) return rows;
  return assert(!last || (entry.receivedAt > last.receivedAt && entry.slot >= last.slot), 'FEATURE_INDEX_ORDER'),
  [...rows, entry].slice(-limit);
}
export function featureSeries(data) {
  const dirFn = (pool, mint, kind) => (assert(poolAddress(pool) && poolAddress(mint)
    && ['holder', 'external'].includes(kind), 'FEATURE_INDEX_SCOPE'), join(data, 'feature-series', pool, mint, kind));
  const store = jsonIndexStore({
    read: (p, n) => readFile(p, 'utf8').then((s) => (assert(s.length <= n, 'FEATURE_INDEX_SIZE'), s)),
    dirFn, maxItems: 128, lenErr: 'FEATURE_INDEX_INVALID',
    parse: (rows, pool, mint, kind) => {
      let checked = [];
      for (const row of rows) checked = appendFeature(checked, row);
      return assert(checked.every((x) => x.pool === pool && x.mint === mint && x.kind === kind),
        'FEATURE_INDEX_SCOPE'), checked;
    },
  });
  return { read: store.load, add: (entry) => store.add([entry.pool, entry.mint, entry.kind],
    (rows) => appendFeature(rows, entry)) };
}

export function discoverDirectPairs(payload, m) {
  assert(Array.isArray(payload) && payload.length <= 2000, 'PAIR_INDEX_INVALID');
  const seen = new Set(), rows = [];
  for (const p of payload) {
    if (p?.chainId !== 'solana' || !poolAddress(p.pairAddress) || p.pairAddress === m.pool
      || p.baseToken?.address !== m.mintX || p.quoteToken?.address !== m.mintY || typeof p.dexId !== 'string'
      || !/^[a-z0-9_-]{1,40}$/i.test(p.dexId) || seen.has(p.pairAddress)) continue;
    seen.add(p.pairAddress);
    rows.push({ pool: p.pairAddress, venue: p.dexId, priceSolPerMeme: nativePx(p.priceNative),
      liquidityUsd: metricUsd(p.liquidity?.usd), volume24hUsd: metricUsd(p.volume?.h24) });
  }
  return rows.sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1)).slice(0, 20);
}
const minOutOk = (minOut, out, slip, code) => assert(BigInt(minOut) <= BigInt(out)
  && BigInt(minOut) * 10000n + 10000n >= BigInt(out) * BigInt(10000 - slip), code);
export function normalizeRaydiumQuote(p, q, allowedPools) {
  const d = p?.data, route = d?.routePlan, r0 = route?.[0];
  assert(p?.success === true && d?.swapType === 'BaseIn' && d.inputMint === q.inputMint && d.outputMint === q.outputMint
    && d.inputAmount === q.amount && d.slippageBps === q.slippageBps && pos64(d.inputAmount) && pos64(d.outputAmount)
    && pos64(d.otherAmountThreshold), 'RAYDIUM_QUOTE_INVALID');
  assert(Array.isArray(route) && route.length === 1 && poolAddress(r0.poolId) && allowedPools.has(r0.poolId)
    && r0.inputMint === q.inputMint && r0.outputMint === q.outputMint, 'RAYDIUM_ROUTE_NOT_DIRECT_OR_UNMATCHED');
  minOutOk(d.otherAmountThreshold, d.outputAmount, q.slippageBps, 'RAYDIUM_MIN_OUT_INVALID');
  return { status: 'FULL_QUOTE', pool: r0.poolId, inRaw: d.inputAmount, outRaw: d.outputAmount,
    minOutRaw: d.otherAmountThreshold, priceImpactProvider: metricUsd(d.priceImpactPct) };
}
export function normalizeOrcaQuote(p, q, allowedPools) {
  const route = p?.routePlan, a = route?.[0], i = a?.swapInfo;
  assert(p?.swapMode === 'ExactIn' && p.inputMint === q.inputMint && p.outputMint === q.outputMint
    && p.inAmount === q.amount && p.slippageBps === q.slippageBps && pos64(p.inAmount) && pos64(p.outAmount)
    && pos64(p.otherAmountThreshold) && intIn(p.contextSlot, q.minSlot), 'ORCA_QUOTE_INVALID');
  assert(Array.isArray(route) && route.length === 1 && a.percent === 100 && (a.bps === undefined || a.bps === 10000)
    && i?.label === 'Whirlpool' && allowedPools.has(i.ammKey) && i.inputMint === q.inputMint
    && i.outputMint === q.outputMint && i.inAmount === p.inAmount && i.outAmount === p.outAmount,
  'ORCA_ROUTE_NOT_DIRECT_OR_UNMATCHED');
  minOutOk(p.otherAmountThreshold, p.outAmount, q.slippageBps, 'ORCA_MIN_OUT_INVALID');
  return { status: 'FULL_QUOTE', pool: i.ammKey, inRaw: p.inAmount, outRaw: p.outAmount,
    minOutRaw: p.otherAmountThreshold, contextSlot: p.contextSlot };
}
export function probeConfig(m, cfg = {}) {
  assert(validDecX(m.decimalsX), 'EXTERNAL_DECIMALS_INVALID');
  const buyRaw = cfg.probeSolRaw ?? '10000000', slippageBps = cfg.slippageBps ?? 50;
  const sellRaw = cfg.sellRaw ?? [1n, 10n, 100n].map((x) => (x * 10n ** BigInt(m.decimalsX)).toString());
  const maxDiscountBps = cfg.maxDiscountBps ?? 200;
  assert(pos64(buyRaw) && Array.isArray(sellRaw) && sellRaw.length >= 1 && sellRaw.length <= 4
    && sellRaw.every((x, i) => pos64(x) && (!i || BigInt(x) > BigInt(sellRaw[i - 1])))
    && intIn(slippageBps) && intIn(maxDiscountBps, slippageBps, 9999), 'EXTERNAL_PROBES_INVALID');
  return { buyRaw, sellRaw, slippageBps, maxDiscountBps };
}
const venueSpec = (orca, inputMint, outputMint, amount, slip) => ({
  base: orca ? 'https://api.jup.ag/swap/v1/quote' : 'https://transaction-v1.raydium.io/compute/swap-base-in',
  params: { inputMint, outputMint, amount, slippageBps: String(slip), ...(orca
    ? { swapMode: 'ExactIn', onlyDirectRoutes: 'true', dexes: 'Whirlpool', instructionVersion: 'V2' }
    : { txVersion: 'V0' }) },
});
const consistentLadder = (ladder, bidPool, bidSlot, orca) => ladder.map((q) => (
  q.status === 'FULL_QUOTE' && (q.pool !== bidPool || (orca && Math.abs(q.contextSlot - bidSlot) > 40))
    ? { status: 'QUOTE_UNAVAILABLE', inRaw: q.inRaw } : q));
export async function observeExternalMarket(m, { config = {}, fetcher = fetch, archive = async () => {},
  jupiterKey = process.env.JUPITER_API_KEY } = {}) {
  assert(poolAddress(m.pool) && poolAddress(m.mintX) && m.mintY === 'So11111111111111111111111111111111111111112'
    && m.mintX !== m.mintY, 'EXTERNAL_MARKET_IDENTITY_INVALID');
  const probes = probeConfig(m, config), startedAt = Date.now(), evidence = [], gaps = [];
  const read = async (url, name, headers) => {
    const r = await fetchJsonBounded(url, { fetcher, headers, maxBytes: 1048576, pfx: 'EXTERNAL', rawOut: true });
    return await archive(name, r.raw), evidence.push({ file: name, sha256: r.hash, receivedAt: r.receivedAt, url }),
    r.payload;
  };
  const output = { pool: m.pool, mintX: m.mintX, mintY: m.mintY, decimalsX: m.decimalsX, marketSlot: m.slot,
    marketRawHash: m.rawHash, scope: 'EXTERNAL_DISPLAY_ONLY', ...RO, probes, candidates: [], raydium: null, orca: null,
    comparison: null, evidence, gaps, startedAt };
  try {
    output.candidates = discoverDirectPairs(
      await read('https://api.dexscreener.com/token-pairs/v1/solana/' + m.mintX, 'pairs.json'), m);
  } catch (e) {
    gaps.push({ source: 'DEX_SCREENER', reason: /^[A-Z_]+$/.test(e.message) ? e.message : 'PAIR_DISCOVERY_FAILED' });
  }
  const runVenue = async (vk, lbl, src, pfx, orca) => {
    const pools = new Set(output.candidates.filter((p) => p.venue === vk).map((p) => p.pool));
    if (!pools.size) return void gaps.push({ source: lbl, reason: 'NO_DIRECT_' + lbl + '_CANDIDATE' });
    if (orca && (typeof jupiterKey !== 'string' || !jupiterKey || jupiterKey.length > 512))
      return void gaps.push({ source: lbl, reason: 'JUPITER_API_KEY_NOT_CONFIGURED' });
    const qFn = (im, om, amt, name) => {
      const sp = venueSpec(orca, im, om, amt, probes.slippageBps);
      return read(sp.base + '?' + new URLSearchParams(sp.params), name, orca ? { 'x-api-key': jupiterKey } : {})
        .then((p) => (orca ? normalizeOrcaQuote : normalizeRaydiumQuote)(p,
          { inputMint: im, outputMint: om, amount: amt, slippageBps: probes.slippageBps, minSlot: m.slot }, pools));
    };
    const res = await Promise.allSettled([qFn(m.mintY, m.mintX, probes.buyRaw, pfx + 'ask.json'),
      ...probes.sellRaw.map((v, i) => qFn(m.mintX, m.mintY, v, pfx + 'bid-' + i + '.json'))]);
    const ask = res[0].status === 'fulfilled' ? res[0].value : null;
    const bid = res[1].status === 'fulfilled' ? res[1].value : null;
    const ladder = res.slice(1).map((r, i) =>
      (r.status === 'fulfilled' ? r.value : { status: 'QUOTE_UNAVAILABLE', inRaw: probes.sellRaw[i] }));
    if (res.some((r) => r.status === 'rejected')) gaps.push({ source: lbl, reason: 'ONE_OR_MORE_QUOTES_UNAVAILABLE' });
    const out = output[vk] = { source: src, ask, bid, ladder, midSolPerMeme: null, bestTestedExit: null,
      scope: 'QUOTES_UNVERIFIED' };
    if (ask && bid && ask.pool === bid.pool && (!orca || Math.abs(ask.contextSlot - bid.contextSlot) <= 40)) {
      try {
        const math = quoteMath(bid, ask, consistentLadder(ladder, bid.pool, bid.contextSlot, orca),
          probes.maxDiscountBps);
        const mid = midPx(math.midRawRatio, m.decimalsX);
        assert(Number.isFinite(mid) && mid > 0, 'MID_INVALID');
        Object.assign(out, { midSolPerMeme: mid, bestTestedExit: math.bestTestedExit,
          consistentSamples: math.samples, pool: bid.pool });
      } catch { gaps.push({ source: lbl, reason: 'CROSSED_OR_INVALID_PROBE_QUOTES' }); }
    } else gaps.push({ source: lbl, reason: 'NO_MATCHING_TWO_SIDED_DIRECT_POOL' });
  };
  await runVenue('raydium', 'RAYDIUM', 'RAYDIUM_TRADE_API', '', false);
  await runVenue('orca', 'ORCA', 'JUPITER_METIS_ORCA_QUOTE', 'orca-', true);
  const ray = output.raydium, orca = output.orca;
  if (ray?.midSolPerMeme > 0 && orca?.midSolPerMeme > 0 && ray.pool !== orca.pool) {
    output.comparison = { status: 'TWO_VENUES_OBSERVED_UNVERIFIED',
      relativeDivergence: Math.abs(ray.midSolPerMeme - orca.midSolPerMeme)
        / Math.min(ray.midSolPerMeme, orca.midSolPerMeme), independentReview: false };
  }
  output.fetchedAt = Date.now();
  output.expiresAt = Math.min(output.fetchedAt + 30000, ...evidence.map((x) => x.receivedAt + 30000));
  output.status = output.comparison ? 'TWO_VENUES_OBSERVED_UNVERIFIED'
    : ray?.midSolPerMeme > 0 || orca?.midSolPerMeme > 0 ? 'OBSERVED_UNVERIFIED' : 'PARTIAL';
  return output;
}
export const distinctReferenceArtifacts = (refs) => Array.isArray(refs) && refs.length >= 2
  && refs.every((r) => hash(r?.evidence?.sha256) && typeof r.evidence.path === 'string')
  && new Set(refs.map((r) => r.evidence.sha256)).size === refs.length
  && new Set(refs.map((r) => r.evidence.path)).size === refs.length;
export async function verifyQuoteEvidence(report, m, read) {
  chk(report, { pool: m.pool, mintX: m.mintX, mintY: m.mintY, marketSlot: m.slot, marketRawHash: m.rawHash,
    decimalsX: m.decimalsX, scope: 'EXTERNAL_DISPLAY_ONLY', evidence: Array.isArray,
    startedAt: (v) => intIn(v), fetchedAt: (v) => intIn(v, report.startedAt) }, 'QUOTE_EVIDENCE_SCOPE');
  assert(report.evidence.length <= 11, 'QUOTE_EVIDENCE_SCOPE');
  const probes = probeConfig(m, { probeSolRaw: report.probes?.buyRaw, sellRaw: report.probes?.sellRaw,
    slippageBps: report.probes?.slippageBps, maxDiscountBps: report.probes?.maxDiscountBps });
  const records = new Map(), digests = new Set();
  for (const e of report.evidence) {
    assert(/^(pairs|ask|bid-[0-3]|orca-ask|orca-bid-[0-3])\.json$/.test(e.file) && !records.has(e.file)
      && hash(e.sha256) && intIn(e.receivedAt, report.startedAt, report.fetchedAt), 'QUOTE_EVIDENCE_RECORD');
    const bytes = await read(e.file);
    assert(bytes.length <= 1048576 && sha(bytes) === e.sha256, 'QUOTE_EVIDENCE_HASH_MISMATCH');
    records.set(e.file, { ...e, payload: JSON.parse(bytes) });
  }
  const index = records.get('pairs.json');
  if (!index) {
    assert(!report.raydium?.midSolPerMeme && !report.orca?.midSolPerMeme, 'QUOTE_PAIR_EVIDENCE_REQUIRED');
    return { scope: 'RAW_QUOTE_RECHECK_ONLY', venues: [], independentReview: false, modelEligible: false };
  }
  assert(index.url === 'https://api.dexscreener.com/token-pairs/v1/solana/' + m.mintX, 'QUOTE_INDEX_SOURCE');
  const candidates = discoverDirectPairs(index.payload, m), venues = [];
  for (const venue of ['raydium', 'orca']) {
    const observed = report[venue];
    if (!(observed?.midSolPerMeme > 0)) continue;
    const orca = venue === 'orca', prefix = orca ? 'orca-' : '';
    const allowed = new Set(candidates.filter((p) => p.venue === venue).map((p) => p.pool));
    const parse = (name, inputMint, outputMint, amount, required) => {
      const e = records.get(prefix + name + '.json');
      if (!e) return assert(!required, 'QUOTE_RAW_REQUIRED'), { status: 'QUOTE_UNAVAILABLE', inRaw: amount };
      const url = new URL(e.url), sp = venueSpec(orca, inputMint, outputMint, amount, probes.slippageBps);
      assert(url.origin + url.pathname === sp.base && !url.username && !url.password && !url.hash,
        'QUOTE_PROVIDER_MISMATCH');
      for (const [k, val] of Object.entries(sp.params))
        assert(url.searchParams.getAll(k).length === 1 && url.searchParams.get(k) === val, 'QUOTE_REQUEST_MISMATCH');
      const req = { inputMint, outputMint, amount, slippageBps: probes.slippageBps, minSlot: m.slot };
      try {
        const row = (orca ? normalizeOrcaQuote : normalizeRaydiumQuote)(e.payload, req, allowed);
        assert(!digests.has(e.sha256), 'QUOTE_REUSED_RESPONSE');
        return digests.add(e.sha256), row;
      } catch (err) {
        if (required || err.message === 'QUOTE_REUSED_RESPONSE') throw err;
        return { status: 'QUOTE_UNAVAILABLE', inRaw: amount };
      }
    };
    const ask = parse('ask', m.mintY, m.mintX, probes.buyRaw, true);
    const bid = parse('bid-0', m.mintX, m.mintY, probes.sellRaw[0], true);
    assert(ask.pool === bid.pool && bid.pool === observed.pool
      && (!orca || Math.abs(ask.contextSlot - bid.contextSlot) <= 40), 'QUOTE_POOL_MISMATCH');
    const ladder = consistentLadder(probes.sellRaw.map((n, i) =>
      (i === 0 ? bid : parse('bid-' + i, m.mintX, m.mintY, n, false))), bid.pool, bid.contextSlot, orca);
    const math = quoteMath(bid, ask, ladder, probes.maxDiscountBps), mid = midPx(math.midRawRatio, m.decimalsX);
    assert(mid === observed.midSolPerMeme
      && JSON.stringify(math.bestTestedExit) === JSON.stringify(observed.bestTestedExit),
    'QUOTE_RECOMPUTATION_MISMATCH');
    venues.push({ venue, pool: bid.pool, midSolPerMeme: mid, bestTestedExit: math.bestTestedExit,
      chainTimeVerified: false });
  }
  assert(new Set(venues.map((x) => x.pool)).size === venues.length, 'QUOTE_DUPLICATE_POOL');
  return { scope: 'RAW_QUOTE_RECHECK_ONLY', venues, independentReview: false, modelEligible: false };
}

// --- state-core & history-index-evidence & history-repair ---
export function mergeHistory(previous, rows, limit = 2000) {
  assert(intIn(limit, 1, 20000) && Array.isArray(rows) && rows.length <= 2000, 'invalid history batch');
  const old = previous?.records ?? [];
  assert(Array.isArray(old) && old.length <= 20000, 'invalid retained history');
  const seen = new Map(), cur = new Set();
  const valid = (r) => r && typeof r.signature === 'string' && r.signature.length > 0 && r.signature.length <= 128
    && intIn(r.slot);
  for (const r of old) assert(valid(r) && !seen.has(r.signature), 'invalid retained history row'), seen.set(r.signature, r);
  let added = 0, overlap = 0;
  for (const r of rows) {
    assert(valid(r) && !cur.has(r.signature), 'invalid or duplicate history row');
    cur.add(r.signature);
    const p = seen.get(r.signature);
    if (p) assert(p.slot === r.slot, 'signature slot conflict'), overlap++;
    else seen.set(r.signature, r), added++;
  }
  const gap = Boolean(old.length) && rows.length > 0 && overlap === 0;
  const ordered = [...seen.values()].sort((a, b) => b.slot - a.slot || a.signature.localeCompare(b.signature));
  const records = ordered.slice(0, limit), dropped = ordered.length - records.length;
  const gapObserved = gap || previous?.gapObserved === true || previous?.status === 'OVERLAP_MISSING';
  return { records, status: gapObserved ? 'OVERLAP_MISSING' : !rows.length ? 'EMPTY_OR_UNAVAILABLE'
    : 'BOUNDED_HISTORY_UNVERIFIED', added, overlap, gapObserved, retentionLimit: limit,
  retentionTruncated: previous?.retentionTruncated === true || dropped > 0, droppedThisMerge: dropped,
  historyComplete: false };
}
export const streamHealth = (s, now, maxAgeMs) => (!s || s.status !== 'CAPTURED_UNVERIFIED'
  || !Number.isFinite(s.receivedAt) || s.receivedAt > now || now - s.receivedAt > maxAgeMs
  ? 'UNAVAILABLE_OR_STALE' : 'RECENT_UNVERIFIED');
export const pendingStream = (old, startedAt) => ({ status: 'PENDING', startedAt,
  previousEvidence: old?.evidence ?? old?.previousEvidence ?? null,
  previousStatus: old?.status === 'PENDING' ? old.previousStatus : old?.status ?? null,
  previousReceivedAt: old?.status === 'PENDING' ? old.previousReceivedAt : old?.receivedAt ?? null });
export const observedStream = (s) => (s?.status === 'PENDING'
  ? { status: s.previousStatus, receivedAt: s.previousReceivedAt, evidence: s.previousEvidence } : s);
export function completeEmptyEventIndex(manifest, decoded) {
  const a = manifest?.signatures, b = decoded?.transactions;
  if (decoded?.status !== 'PARTIAL' || decoded.gaps?.length || decoded.events?.length
    || decoded.positionEvents?.length || !Array.isArray(a) || !a.length || !Array.isArray(b)
    || b.length !== a.length || decoded.indexEvidence?.signatures !== a.length) return false;
  const slots = new Map(a.map((x) => [x.signature, x.slot]));
  return slots.size === a.length && new Set(b.map((x) => x.signature)).size === b.length
    && b.every((x) => slots.has(x.signature) && slots.get(x.signature) === x.slot);
}
export const historyBatch = (addresses, cursor, once = false) => {
  assert(Array.isArray(addresses) && addresses.length && intIn(cursor), 'invalid history scheduler');
  const i = cursor % addresses.length;
  return { addresses: once ? addresses.slice() : [addresses[i]], nextCursor: (i + 1) % addresses.length };
};
export function verifyIndexPages(manifest, pages) {
  assert(manifest && manifest.indexAddress === (manifest.position ?? manifest.pool)
    && intIn(manifest.pagesRequested, 1, 20) && intIn(manifest.pageLimit, 1, 1000)
    && (manifest.before === null || sigOk(manifest.before)) && Array.isArray(manifest.signatures)
    && Array.isArray(pages) && intIn(pages.length, 1, manifest.pagesRequested), 'HISTORY_INDEX_MANIFEST_INVALID');
  let cursor = manifest.before, previousSlot = Infinity;
  const observed = [], seen = new Set();
  for (let i = 0; i < pages.length; i++) {
    const { file, request, rows } = pages[i], cfg = request?.params?.[1];
    assert(file === 'signatures-' + i + '.json' && request.method === 'getSignaturesForAddress'
      && request.params.length === 2 && request.params[0] === manifest.indexAddress && cfg?.commitment === 'finalized'
      && cfg.limit === manifest.pageLimit && (cfg.before ?? null) === cursor
      && Object.keys(cfg).every((k) => ['commitment', 'limit', 'before'].includes(k)),
    'HISTORY_INDEX_REQUEST_MISMATCH');
    assert(Array.isArray(rows) && rows.length <= manifest.pageLimit
      && (i === pages.length - 1 || rows.length === manifest.pageLimit), 'HISTORY_INDEX_PAGE_INVALID');
    for (const row of rows) {
      assert(sigOk(row?.signature) && !seen.has(row.signature) && row.signature !== cursor && intIn(row.slot)
        && row.slot <= previousSlot && Object.hasOwn(row, 'err') && Object.hasOwn(row, 'blockTime'),
      'HISTORY_INDEX_ROW_INVALID');
      seen.add(row.signature), previousSlot = row.slot, observed.push(sigFields(row));
    }
    if (rows.length) cursor = rows.at(-1).signature;
  }
  assert(JSON.stringify(observed) === JSON.stringify(manifest.signatures.map(sigFields))
    && manifest.nextBefore === cursor, 'HISTORY_INDEX_ROWS_MISMATCH');
  return { pages: pages.length, signatures: observed.length, coverageVerified: false };
}
export const repairPlan = (prev, turn) => ((r) => turn % 2 === 1 && r?.status === 'PENDING' && sigOk(r.cursor)
  && intIn(r.attempts, 0, 7) ? { before: r.cursor, repair: true } : { before: null, repair: false })(prev?.repair);
export function advanceRepair(previous, rows, manifest, plan) {
  const old = previous?.headSignatures ?? previous?.records ?? [], r = previous?.repair ?? null;
  const valid = Array.isArray(rows) && rows.length > 0 && rows.every((x) => sigOk(x.signature))
    && sigOk(manifest?.nextBefore) && manifest.nextBefore === rows.at(-1)?.signature;
  const overlap = old.some((o) => rows.some((n) => n.signature === o.signature));
  if (plan.repair) {
    if (!r || r.status !== 'PENDING' || plan.before !== r.cursor) return r;
    const attempts = r.attempts + 1;
    if (rows.some((n) => n.signature === r.anchor))
      return { ...r, status: 'ANCHOR_OVERLAP_OBSERVED', attempts, cursor: null };
    if (!valid || manifest.nextBefore === plan.before || rows.some((n) => n.signature === plan.before)
      || attempts >= 8 || ['SHORT_PAGE', 'EMPTY_PAGE'].includes(manifest.stopReason))
      return { ...r, status: 'REPAIR_LIMIT_OR_NO_PROGRESS', attempts, cursor: null };
    return { ...r, cursor: manifest.nextBefore, attempts };
  }
  if (!old.length || !rows.length || overlap) return r;
  if (!valid) return r ? { ...r, additionalGapObserved: true } : null;
  if (r?.status === 'PENDING') return { ...r, additionalGapObserved: true };
  const anchor = old[0]?.signature;
  return !sigOk(anchor) ? r : { status: 'PENDING', anchor, cursor: manifest.nextBefore, attempts: 0,
    additionalGapObserved: previous?.gapObserved === true
      && !(r?.status === 'ANCHOR_OVERLAP_OBSERVED' && !r.additionalGapObserved) };
}
export function failedRepair(previous, plan, reason) {
  const r = previous?.repair ?? null;
  if (!plan.repair || r?.status !== 'PENDING' || r.cursor !== plan.before) return r;
  const attempts = r.attempts + 1;
  return { ...r, attempts, lastFailure: reason,
    ...(attempts >= 8 || reason === 'EMPTY_PAGE' ? { status: 'REPAIR_LIMIT_OR_NO_PROGRESS', cursor: null } : {}) };
}
export const historyCoverage = (merged, repair) => !merged.gapObserved ? merged.status
  : (repair?.status === 'ANCHOR_OVERLAP_OBSERVED' && !repair.additionalGapObserved && !merged.retentionTruncated)
    ? 'ANCHOR_RECOVERED_UNVERIFIED' : repair?.status === 'PENDING' ? 'BACKFILL_PENDING' : 'UNRESOLVED_GAP';

// --- preview-plans & preview-management ---
const BASE_LP = 'NO_LP', clipErr = (e) => String(e.message).slice(0, 180);
function checkAllocBins(bins, market, model, cfg, known) {
  if (!bins.length) return 'EMPTY_ALLOCATION';
  for (const b of bins) {
    if (!Number.isInteger(b.id) || !isFin(b.x) || !isFin(b.y) || !isFin(b.liquidity) || b.x < 0 || b.y < 0
      || b.liquidity <= 0) return 'INVALID_ALLOCATION';
    if ((b.id < market.activeId && b.x > 0) || (b.id > market.activeId && b.y > 0)) return 'WRONG_ACTIVE_BIN_SIDE';
    if (!known.has(b.id)) return 'BIN_NOT_OBSERVED';
    const ext = model.poolBins[b.id];
    if (!isFin(ext) || ext <= 0 || b.liquidity / (b.liquidity + ext) > cfg.maxBinShare)
      return 'OBSERVED_BIN_SHARE_LIMIT';
  }
  return null;
}
const toAlloc = (bins, cfg) => ({
  bidSol: sumKey(bins, 'y'), askMeme: sumKey(bins, 'x'),
  lowerBinId: bins.length ? Math.min(...bins.map((b) => b.id)) : null,
  upperBinId: bins.length ? Math.max(...bins.map((b) => b.id)) : null,
  bins: bins.map((b) => ({ binId: b.id, priceSolPerMeme: Engine.price(cfg, b.id), meme: b.x, sol: b.y })),
});
const toEvalOut = (v) => ({ pnlSol: v.expectedPnl, alphaSol: v.expectedAlpha, feeSol: v.expectedFee,
  operationCostSol: v.expectedOperationCost, cvarLossSol: v.cvar, terminalCvarLossSol: v.terminalCvar,
  pathRisk: v.pathRisk, cvarBasis: 'SAMPLED_PATH_MAX_LOSS_FROM_START_NAV',
  volumeDiagnostics: v.volumeDiagnostics, fillDiagnostics: v.fillDiagnostics });
const refStale = (m, cfg, asOf) => !m.market?.ref?.valid || !Number.isSafeInteger(asOf) || asOf < m.lastTime
  || asOf > m.market.ref.expiresAt || asOf - m.market.t > cfg.maxReferenceAge;
const previewHdr = (scope, extra = {}) => ({ ...blk(null), selected: null, candidates: [],
  forecastLabel: 'SYNTHETIC_EQUAL_WEIGHT_SCENARIOS_NOT_CALIBRATED',
  volumeBasis: 'EXPLICIT_FLOW_WINDOW_FROZEN_TARGET_BIN_PROXY', scope, ...extra });
function evalCand(row, s, cfg, action, scenarios, checkAlloc, doMap, evaluated, v = null, forceMap = false) {
  if (doMap) {
    try {
      const mapped = checkAlloc(row);
      if (forceMap || (mapped && typeof mapped === 'object' && Object.hasOwn(mapped, 'modelStart'))) {
        const { modelStart, ...summary } = mapped ?? {};
        row.integerMapping = summary;
        v = Engine.evaluate(s, cfg, action, scenarios, { mappedStart: modelStart });
      } else if (!v) v = Engine.evaluate(s, cfg, action, scenarios);
    } catch (err) {
      row.mappingError = clipErr(err);
      throw err;
    }
  } else if (!v) v = Engine.evaluate(s, cfg, action, scenarios);
  if (!v) throw Error('MODEL_INFEASIBLE');
  if (!v.feasible) return row.reason = v.reason ?? 'MODEL_INFEASIBLE', evaluated?.set(action, v), false;
  if (![v.utility, v.expectedPnl, v.expectedAlpha, v.expectedFee, v.cvar, v.terminalCvar].every(isFin))
    throw Error('NONFINITE_MODEL_OUTPUT');
  return Object.assign(row, { feasible: true, score: v.utility, scoreBasis: v.scoreBasis ?? 'LOGICAL_ACTION_SCENARIOS',
    reason: null, scenarioEstimates: toEvalOut(v) }), evaluated?.set(action, v), v;
}
export function previewPlans(model, cfg, market, { asOf, checkAllocation = null } = {}) {
  const result = previewHdr('NEW_POSITION_ONLY', {
    allocationLabel: 'FLOATING_POINT_RESEARCH_PREVIEW_NOT_PROTOCOL_AMOUNTS' });
  const block = (reason) => ({ ...result, reason });
  if (model.bins.length || model.status !== 'FLAT') return block('EXISTING_POSITION_REQUIRES_T10');
  if (refStale(model, cfg, asOf)) return block('REFERENCE_UNAVAILABLE_OR_STALE');
  const g = Engine.classify(model, cfg), p = model.market.ref.price;
  result.currentRisk = Engine.risk(model, cfg, p), result.regime = g.regime;
  result.alerts = [...new Set([...g.flags, ...result.currentRisk.violations])];
  if (!Engine.marketAdmission(g)) return block('MARKET_ADMISSION:' + g.regime);
  assert(Number.isInteger(market.activeId) && Array.isArray(market.bins), 'market bin metadata required');
  if (Engine.binId(cfg, p) !== market.activeId) return block('REFERENCE_AND_ACTIVE_BIN_MISMATCH');
  const known = new Map(market.bins.map((b) => [b.binId, b])), scenarios = Engine.forecast(model, cfg), rows = [];
  for (const action of Engine.candidatePlans(model, cfg, 'adaptive').filter(
    (a) => a.type === BASE_LP || (a.type === 'OPEN' && !a.acquireSol))) {
    const row = { family: action.type === BASE_LP ? BASE_LP : action.label, action, feasible: false,
      reason: null, score: null, allocation: null };
    let v = null, bins;
    if (checkAllocation && action.type === 'OPEN') {
      try {
        const trial = structuredClone(model);
        Engine.applyAction(trial, cfg, action, trial.lastTime);
        bins = trial.bins;
      } catch (e) {
        row.reason = clipErr(e), rows.push(row);
        continue;
      }
    } else {
      v = Engine.evaluate(model, cfg, action, scenarios);
      if (!v.feasible) {
        row.reason = v.reason, rows.push(row);
        continue;
      }
      bins = v.allocation ?? [];
    }
    if (action.type === 'OPEN') {
      const bad = checkAllocBins(bins, market, model, cfg, known) ?? (sumKey(bins, 'x') > model.wallet.x + 1e-9
        || sumKey(bins, 'y') + cfg.minSolReserve + cfg.operationCostSol > model.wallet.y + 1e-9
        ? 'DECLARED_BUDGET_EXCEEDED' : null);
      if (bad) {
        row.reason = bad, rows.push(row);
        continue;
      }
    }
    row.feasible = true, row.allocation = toAlloc(bins, cfg);
    try {
      const ev = evalCand(row, model, cfg, action, scenarios, checkAllocation,
        checkAllocation && action.type === 'OPEN', null, v, true);
      if (ev) row.risk = ev.risk;
    } catch (e) { row.feasible = false, row.reason = clipErr(e); }
    rows.push(row);
  }
  const base = rows.find((r) => r.family === BASE_LP);
  const selected = Engine.selectByUtility(rows, base,
    { ...cfg, uncertaintySol: Engine.referenceUncertainty(model, cfg) }, { scoreKey: 'score' });
  const reason = !selected ? 'BASELINE_UNAVAILABLE_NO_DEPLOYMENT' : selected === base
    ? 'NO_LP_BASELINE_OR_UNCERTAINTY_MARGIN' : 'HIGHEST_FEASIBLE_SCENARIO_SCORE';
  const families = [BASE_LP, 'spot', 'curve', 'bid_ask', 'hybrid', 'asymmetric', 'hybrid_grid'].map((f) => ({
    family: f, total: rows.filter((r) => r.family === f).length,
    feasible: rows.filter((r) => r.family === f && r.feasible).length,
    best: rows.filter((r) => r.family === f && r.feasible).sort((a, b) => b.score - a.score)[0] ?? null }));
  return { ...result, status: 'RESEARCH_PLAN_PREVIEW_UNVERIFIED', reason, regime: g.regime, selected,
    candidates: rows, families, limitations: LIMITATIONS.UNVERIFIED_CAPTURE };
}
export function previewManagement(model, cfg, market,
  { asOf, operations = null, position = null, virtualProtection = false, checkAllocation = null } = {}) {
  const result = previewHdr('EXISTING_POSITION_ONLY', { alerts: [],
    costBasis: 'DECLARED_LOGICAL_OPERATION_AGGREGATE_ALREADY_IN_NET_NAV' });
  const block = (reason) => ({ ...result, reason }), copy = (v) => JSON.parse(JSON.stringify(v));
  if (!model.bins.some((b) => b.liquidity > 0) || model.status !== 'OPEN') return block('NO_NONEMPTY_POSITION');
  if (refStale(model, cfg, asOf)) return { ...block('REFERENCE_UNAVAILABLE_OR_STALE'),
    alerts: ['MANUAL_POSITION_REVIEW_REQUIRED'] };
  const s = copy(model);
  s.lastTime = asOf;
  const p = s.market.ref.price, g = Engine.classify(s, cfg), risk = Engine.risk(s, cfg, p);
  Object.assign(result, { regime: g.regime, currentRisk: risk, currentExitDiagnostic: Engine.liquidation(s, cfg),
    alerts: [...new Set([...g.flags, ...risk.violations]), 'WITHDRAWAL_PERMISSION_AND_LOCK_UNVERIFIED'],
    position: { address: position?.position ?? null, owner: position?.owner ?? null,
      lockReleasePointRaw: position?.lockReleasePointRaw ?? null, feeOwner: position?.feeOwner ?? null } });
  const historyOk = operations && operations.position === position?.position && operations.asOf === asOf
    && intIn(operations.lastActionTime, 0, s.lastTime) && intIn(operations.rebalances)
    && finite(operations.rebalanceTurnoverSol, 0) && finite(operations.spotTurnoverSol, 0);
  if (historyOk) Object.assign(s, { lastActionTime: operations.lastActionTime, rebalances: operations.rebalances,
    rebalanceTurnover: operations.rebalanceTurnoverSol, turnover: operations.spotTurnoverSol });
  else result.alerts.push('OPERATION_HISTORY_UNVERIFIED');
  const cooldown = historyOk ? s.lastTime - s.lastActionTime >= cfg.cooldownSeconds : false;
  const budget = historyOk && s.rebalances < cfg.maxRebalances && s.turnover + s.rebalanceTurnover < cfg.maxTurnoverSol;
  const marketOk = Engine.marketAdmission(g);
  const activeOk = Number.isInteger(market.activeId) && Engine.binId(cfg, p) === market.activeId;
  result.controls = { operationHistorySupplied: !!historyOk, cooldownElapsed: cooldown,
    rebalanceBudgetAvailable: !!budget, activeBinAligned: activeOk, marketAdmission: marketOk };
  if (!activeOk) result.alerts.push('REFERENCE_AND_ACTIVE_BIN_MISMATCH');
  const known = new Set((market.bins ?? []).map((b) => b.binId)), scenarios = Engine.forecast(s, cfg);
  const evaluated = new Map();
  for (const action of Engine.candidatePlans(s, cfg, 'adaptive').filter(
    (a) => ['HOLD', 'REDUCE', 'REMOVE_AND_HOLD', 'REPOSITION'].includes(a.type) && !a.acquireSol)) {
    const row = { action, feasible: false, score: null, reason: null, scenarioEstimates: null,
      allocation: null, postRisk: null, inventoryAfterAction: null };
    if (action.type === 'REPOSITION' && (!marketOk || risk.violations.length || !activeOk
      || !historyOk || !cooldown || !budget)) {
      row.reason = 'REPOSITION_GATE', result.candidates.push(row);
      continue;
    }
    const trial = copy(s);
    try {
      Engine.applyAction(trial, cfg, action, s.lastTime);
      row.postRisk = Engine.risk(trial, cfg, p), row.inventoryAfterAction = Engine.balances(trial);
      row.exitDiagnostic = Engine.liquidation(trial, cfg);
      if (['REDUCE', 'REMOVE_AND_HOLD'].includes(action.type)) {
        const b = risk.exitExposure, a = row.postRisk.exitExposure;
        if (b?.totalSol > 0 && !(a.totalSol < b.totalSol || a.fraction < b.fraction))
          throw Error('REDUCE_DOES_NOT_REDUCE_EXPOSURE');
      }
      if (action.type === 'REPOSITION') {
        const bad = checkAllocBins(trial.bins, market, s, cfg, known);
        if (bad) throw Error(bad);
      }
      row.allocation = toAlloc(trial.bins, cfg);
      evalCand(row, s, cfg, action, scenarios, checkAllocation, checkAllocation
        && (action.type === 'REPOSITION' || (virtualProtection && action.type === 'REMOVE_AND_HOLD')), evaluated);
    } catch (e) { row.reason = clipErr(e); }
    result.candidates.push(row);
  }
  const hold = result.candidates.find((r) => r.action.type === 'HOLD');
  const holdEv = hold ? evaluated.get(hold.action) : null;
  const effCfg = { ...cfg, uncertaintySol: Engine.referenceUncertainty(s, cfg) };
  for (const row of result.candidates) {
    if (row.feasible && row.action.type === 'REPOSITION' && hold?.feasible && holdEv) {
      row.holdComparison = Engine.compareWithHold(evaluated.get(row.action), holdEv, effCfg);
      if (!row.holdComparison.eligible) row.feasible = false, row.reason = 'REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED';
    }
  }
  if (risk.violations.length || !marketOk) {
    result.alerts.push('MANUAL_RISK_REVIEW_REQUIRED');
    const bEx = risk.exitExposure;
    result.protectiveDiagnostics = result.candidates
      .filter((r) => ['REMOVE_AND_HOLD', 'REDUCE'].includes(r.action.type))
      .map((r) => ({ action: r.action.type, feasible: r.feasible, remainingViolations: r.postRisk?.violations ?? [],
        bidExposureReductionSol: Math.max(0, (risk.bid ?? 0) - (r.postRisk?.bid ?? 0)),
        prospectiveExitHeadroomImprovementSol: (r.postRisk?.exitExposure?.prospectiveHeadroomSol ?? 0)
          - (bEx?.prospectiveHeadroomSol ?? 0), currentMemeDelta: 0, disposal: false, executionReady: false }));
    if (virtualProtection) {
      const exit = result.candidates.find((r) => r.action.type === 'REMOVE_AND_HOLD' && r.feasible)
        ?? result.candidates.find((r) => r.action.type === 'REDUCE' && r.feasible)
        ?? result.candidates.find((r) => r.action.type === 'REMOVE_AND_HOLD' && r.postRisk);
      if (exit?.mappingError) {
        result.selected = null, result.reason = exit.mappingError;
        result.alerts.push('VIRTUAL_PROTECTION_MAPPING_BLOCKED');
      } else if (exit) {
        if (!exit.feasible) exit.protectiveExecution = true;
        result.selected = exit, result.reason = 'VIRTUAL_RISK_DEFENSIVE_EXIT_ONLY';
      } else result.selected = hold?.feasible ? hold : null, result.reason = 'MANUAL_RISK_REVIEW_REQUIRED';
    } else {
      result.selected = hold?.feasible ? hold : null, result.reason = 'MANUAL_RISK_REVIEW_REQUIRED';
      for (const r of result.candidates) if (r.action.type === 'REPOSITION') {
        if (r.feasible) r.feasible = false;
        if (!r.reason) r.reason = 'RISK_OR_REGIME_HOLD';
      }
    }
  } else if (hold?.feasible) {
    result.selected = Engine.selectByUtility(result.candidates, hold, effCfg, { scoreKey: 'score' });
    result.reason = result.selected === hold ? 'HOLD_BASELINE_OR_UNCERTAINTY_MARGIN' : 'RESEARCH_SCENARIO_IMPROVEMENT';
  } else result.reason = 'HOLD_BASELINE_UNAVAILABLE';
  return result.status = 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED', result.limitations = LIMITATIONS.UNVERIFIED_CAPTURE,
  result;
}

// --- shadow-contract, shadow-policy, shadow-summary & observation validators ---
const obsFeatureGaps = (o) => [
  ...(typeof o.tokenSafe !== 'boolean' ? ['TOKEN_SAFETY_EVIDENCE_REQUIRED'] : []),
  ...(!finite(o.holderShare, 0, 1) || !finite(o.holderOutflow, 0, 1) ? ['HOLDER_EVIDENCE_REQUIRED'] : []),
  ...(!finite(o.buyImbalance, -1, 1) || !finite(o.flowSol, 0) ? ['FLOW_EVIDENCE_REQUIRED'] : []),
  ...(!finite(o.exitDepth, 0) ? ['EXIT_DEPTH_EVIDENCE_REQUIRED'] : []),
];
const refSetOk = (refs, { pool, mintX, mintY, minDepth, maxLen = Infinity, addrChk = isStr, timeOk }) => {
  if (!Array.isArray(refs) || refs.length < 2 || refs.length > maxLen) return false;
  const pools = new Set(), venues = new Set(), sources = new Set();
  for (const r of refs) {
    if (!r || !addrChk(r.pool) || r.pool === pool || pools.has(r.pool) || r.mintX !== mintX || r.mintY !== mintY
      || !isStr(r.venue) || !isStr(r.source) || !finite(r.price, Number.MIN_VALUE) || !finite(r.depth, minDepth)
      || !evOk(r.evidence) || !timeOk(r)) return false;
    pools.add(r.pool), venues.add(r.venue), sources.add(r.source);
  }
  return venues.size >= 2 && sources.size >= 2;
};
const uniqBind = (m, k, v, msg) => (assert(!m.has(k) || m.get(k) === v, msg), m.set(k, v));
export function validateFreeze(f) {
  chk(f, { schemaVersion: 1, policy: 'T09_T10_RESEARCH_PREVIEW_V1', frozenAt: (v) => intIn(v) },
    'invalid frozen policy');
  assert(['engine', 'plans', 'management', 'contract', 'policy', 'runner', 'summary']
    .every((k) => hash(f.codeHashes?.[k])), 'invalid frozen policy');
  assert(Array.isArray(f.windows) && f.windows.length && f.windows.length <= 100, 'invalid windows');
  const ids = new Set(), groups = new Map(), mintSplits = new Map(), mintGroups = new Map(), poolId = new Map();
  for (const w of f.windows) {
    assert(isStr(w.id) && !ids.has(w.id) && isStr(w.group), 'duplicate/missing window id');
    ids.add(w.id);
    assert(['train', 'validation', 'test'].includes(w.split) && poolAddress(w.pool) && poolAddress(w.mintX)
      && poolAddress(w.mintY) && w.mintX !== w.mintY, 'invalid window identity');
    uniqBind(poolId, w.pool, JSON.stringify([w.mintX, w.mintY, w.group, w.split]), 'pool identity or split changed');
    assert(intIn(w.start, f.frozenAt) && intIn(w.end, w.start + 1), 'window precedes declared freeze');
    uniqBind(groups, w.group, w.split, 'group crosses splits');
    uniqBind(mintSplits, w.mintX, w.split, 'mint crosses splits');
    uniqBind(mintGroups, w.mintX, w.group, 'same mint must remain in same group');
    chk(w.request, { pool: w.pool, entry: (v) => ['sol', 'holding'].includes(v), allowDispose: false,
      meme: (v) => finite(v, 0), sol: (v) => finite(v, 0), goal: (v) => ['balanced', 'defensive', 'growth'].includes(v),
      horizonSeconds: (v) => intIn(v, 1) }, 'invalid equal-capital request');
    assert(!Object.hasOwn(w.request, 'initialPrice') && (w.request.meme > 0 || w.request.sol > 0)
      && (w.request.entry !== 'sol' || w.request.meme === 0), 'invalid equal-capital request');
    assert(!w.request.positionBins && !w.request.pendingFeeX && !w.request.pendingFeeY,
      'initial LP unsupported in this cohort');
    assert(w.config && Object.getPrototypeOf(w.config) === Object.prototype
      && w.config.forecastHorizonSeconds === w.request.horizonSeconds,
    'explicit frozen config and matching horizon required');
  }
  const rank = { train: 0, validation: 1, test: 2 };
  for (let i = 0; i < f.windows.length; i++) for (let j = 0; j < f.windows.length; j++) {
    const a = f.windows[i], b = f.windows[j];
    if (rank[a.split] < rank[b.split]) assert(a.end < b.start, 'chronological split separation required');
    if (j > i && (a.mintX === b.mintX || a.pool === b.pool))
      assert(a.end < b.start || b.end < a.start, 'overlapping correlated windows');
  }
  return f;
}
export function validateSample(w, s, cfg) {
  sameFields(w, s, ['id', 'pool', 'mintX', 'mintY', 'start', 'end'], 'sample identity mismatch');
  assert(s.source === 'REVIEWED_CHAIN_EVIDENCE' && s.coverage?.status === 'DECLARED_RECONCILED_COMPLETE'
    && evOk(s.coverage.evidence) && Array.isArray(s.coverage.gaps) && !s.coverage.gaps.length,
  'coverage evidence required');
  assert(Array.isArray(s.events) && intIn(s.events.length, 4, 5000), 'event count outside bounded replay');
  const ids = new Set();
  let last = -1, chainOrder = null, marketCount = 0, swapCount = 0, lastMarket = null, lastPoolState = null;
  for (const e of s.events) {
    assert(isStr(e.id) && !ids.has(e.id) && e.pool === w.pool && evOk(e.evidence), 'event identity/provenance missing');
    ids.add(e.id);
    assert(intIn(e.t, Math.max(last, w.start), w.end) && intIn(e.observedAt) && intIn(e.availableAt, e.observedAt)
      && e.availableAt === e.t && e.t - e.observedAt <= cfg.maxReferenceAge, 'event time/order invalid');
    last = e.t;
    if (e.type === 'MARKET') {
      marketCount++, lastMarket = e;
      assert(Number.isInteger(e.activeId) && !obsFeatureGaps(e).length, 'market features unavailable');
      assert(e.flowWindowSeconds == null || intIn(e.flowWindowSeconds, 1, 86400), 'invalid flow observation window');
      assert(Array.isArray(e.references) && e.references.length >= 2, 'reference evidence missing');
      assert(refSetOk(e.references, { pool: w.pool, mintX: w.mintX, mintY: w.mintY, minDepth: cfg.minDepthSol,
        addrChk: poolAddress, timeOk: (r) => intIn(r.observedAt) && intIn(r.availableAt, r.observedAt, e.t)
          && e.t - r.observedAt <= cfg.maxReferenceAge }), 'invalid or non-independent reference');
    } else if (e.type === 'SWAP') {
      swapCount++;
      assert(e.granularity === 'PER_BIN_RECONCILED' && ['LP_BUY', 'LP_SELL'].includes(e.side)
        && Number.isInteger(e.bin) && finite(e.baseQty, Number.MIN_VALUE)
        && finite(e.externalLiquiditySol, Number.MIN_VALUE) && finite(e.mmFeeX, 0) && finite(e.mmFeeY, 0),
      'aggregate or unsupported swap');
      assert(intIn(e.slot) && intIn(e.txIndex) && intIn(e.instructionIndex) && intIn(e.fillIndex)
        && isStr(e.signature), 'missing chain order');
      const order = [e.slot, e.txIndex, e.instructionIndex, e.fillIndex];
      if (chainOrder) {
        let i = 0;
        while (i < 4 && order[i] === chainOrder[i]) i++;
        assert(i < 4 && order[i] > chainOrder[i], 'duplicate or reversed chain fill order');
      }
      chainOrder = order;
      assert(lastMarket && e.t - lastMarket.t <= cfg.maxReferenceAge && lastPoolState !== null
        && e.t - lastPoolState <= cfg.maxReferenceAge, 'swap reference or pool state unavailable');
    } else if (e.type === 'POOL_STATE') {
      lastPoolState = e.t;
      assert(Array.isArray(e.bins) && e.bins.length && new Set(e.bins.map((b) => b.id)).size === e.bins.length
        && e.bins.every((b) => Number.isInteger(b.id) && finite(b.externalLiquiditySol, Number.MIN_VALUE)),
      'invalid pool state');
    } else if (e.type === 'LIQUIDITY_UPDATE') {
      assert(lastPoolState !== null && e.t - lastPoolState <= cfg.maxReferenceAge && Number.isInteger(e.bin)
        && finite(e.externalLiquiditySol, Number.MIN_VALUE), 'invalid liquidity update');
    } else throw Error('unsupported event type');
  }
  assert(s.events[0].type === 'MARKET' && s.events[0].t === w.start && lastMarket?.t === w.end
    && s.events.at(-1).type === 'MARKET' && marketCount >= 3 && swapCount >= 1,
  'missing start/end observations or fills');
  return { marketCount, swapCount };
}
const MODES = ['hodl', 'spot', 'curve', 'bid_ask', 'hybrid', 'adaptive'];
export const PAPER_MODES = [...MODES, 'asymmetric', 'hybrid_grid'];
export function replayWindow(window, sample, { modes = MODES, paper = false } = {}) {
  assert(Array.isArray(modes) && modes.length > 0 && new Set(modes).size === modes.length
    && modes.every((m) => PAPER_MODES.includes(m)), 'invalid replay modes');
  const cfg = Engine.requestConfig(window.request, window.config), first = Engine.reference(sample.events[0], cfg);
  assert(first.valid, 'invalid opening reference');
  const req = { ...window.request, initialPrice: first.price, allowDispose: false }, runs = [];
  for (const mode of modes) {
    const s = Engine.newState(req, cfg), policyLog = [];
    let poolAt = null, lastReview = -Infinity, attempted = false, decisions = 0, missing = 0, gateCount = 0;
    for (const e of sample.events) {
      if (e.type === 'MARKET') assert(Engine.reference(e, cfg).valid, 'reference invalid during replay');
      Engine.event(s, cfg, e);
      if (e.type === 'POOL_STATE') poolAt = e.t;
      if (e.type !== 'MARKET') continue;
      const stateFresh = poolAt !== null && e.t - poolAt <= cfg.maxReferenceAge;
      if (s.pending && stateFresh) {
        const a = s.pending.action;
        if (['OPEN', 'ADD', 'REPOSITION'].includes(a.type)) {
          const trial = JSON.parse(JSON.stringify(s));
          let ok = true;
          try {
            Engine.applyAction(trial, cfg, a, e.t);
            ok = Engine.binId(cfg, s.market.ref.price) === e.activeId && trial.bins.length > 0
              && trial.bins.every((b) => isFin(s.poolBins[b.id]) && s.poolBins[b.id] > 0
                && b.liquidity / (b.liquidity + s.poolBins[b.id]) <= cfg.maxBinShare
                && !(b.id < e.activeId && b.x > 0) && !(b.id > e.activeId && b.y > 0));
          } catch { ok = false; }
          if (!ok) policyLog.push({ t: e.t, action: a.type, status: 'VIRTUAL_PREVIEW_INVALIDATED' }), s.pending = null,
            gateCount++;
        }
        if (s.pending) Engine.executePending(s, cfg, e.t);
      }
      if (mode === 'hodl' || s.pending || (!paper && e.t === window.end)) continue;
      if (!stateFresh) { missing++; continue; }
      if (e.t - lastReview < cfg.cooldownSeconds || (mode !== 'adaptive' && attempted)) continue;
      const market = { activeId: e.activeId, bins: Object.keys(s.poolBins).map((id) => ({ binId: Number(id) })) };
      let row = null, reason;
      if (!s.bins.length) {
        const preview = previewPlans(s, cfg, market, { asOf: e.t });
        reason = preview.reason;
        if (mode === 'adaptive') row = preview.selected;
        else if (preview.status === 'RESEARCH_PLAN_PREVIEW_UNVERIFIED') {
          const want = paper && mode === 'hybrid_grid' ? { alphaBid: 0.5, alphaAsk: 0.5, askFraction: 0.5 }
            : { bidFraction: preview.regime === 'DOWNTREND' ? 0 : 1,
              askFraction: mode === 'asymmetric' && preview.regime === 'UPTREND' ? 0.25 : 0.7 };
          row = preview.candidates.find((r) => r.family === mode && r.action.spec?.width === 4
            && Object.entries(want).every(([k, val]) => r.action.spec?.[k] === val)) ?? null;
          attempted = true;
        }
      } else if (mode === 'adaptive') {
        const position = { position: 'VIRTUAL:' + window.id };
        const operations = { position: position.position, asOf: e.t, lastActionTime: s.lastActionTime,
          rebalances: s.rebalances, rebalanceTurnoverSol: s.rebalanceTurnover, spotTurnoverSol: s.turnover };
        const preview = previewManagement(s, cfg, market, { asOf: e.t, position, operations });
        reason = preview.reason, row = preview.selected;
        if (preview.alerts?.includes('MANUAL_RISK_REVIEW_REQUIRED')) gateCount++;
      }
      lastReview = e.t, decisions++;
      if (!row?.feasible || ['HOLD', 'NO_LP'].includes(row.action.type)) {
        policyLog.push({ t: e.t, action: row?.action.type ?? 'NO_SELECTION', status: 'VIRTUAL_NO_ACTION',
          reason: reason ?? row?.reason ?? null });
        continue;
      }
      assert(!row.action.acquireSol && !row.action.type.includes('DISPOSE'), 'spot conversion not allowed');
      Engine.submit(s, { ...cfg, executionDelaySeconds: Math.max(1, cfg.executionDelaySeconds) }, row.action, e.t);
      policyLog.push({ t: e.t, action: row.action.type, status: 'VIRTUAL_INTENT_ONLY' });
    }
    const r = Engine.reportAt(s, s.market.ref.price);
    const invalid = s.quality.length > 0 || (!paper && !!s.pending)
      || s.receipts.some((x) => ['FAILED', 'REJECTED', 'EXPIRED', 'PARTIAL'].includes(x.status))
      || !Number.isFinite(r.residual) || Math.abs(r.residual) > 1e-6 * Math.max(1, Math.abs(r.nav));
    const capSec = s.curve.slice(1).reduce((v, b, i) => v + s.curve[i].nav * (b.t - s.curve[i].t), 0);
    const nulled = Object.fromEntries(['pnl', 'alpha', 'fee', 'cost', 'inventory', 'unattributed', 'markout']
      .map((k, i) => [['pnlSol', 'alphaSol', 'feesSol', 'costSol', 'inventoryContributionSol', 'unattributedSol',
        'markout'][i], invalid ? null : r[k]]));
    runs.push({
      mode, status: invalid ? 'INCONCLUSIVE_MODEL_PATH' : paper && s.pending ? 'VIRTUAL_INTENT_PENDING'
        : 'HYPOTHETICAL_REPLAY',
      ...(paper ? { virtualNavSol: invalid ? null : r.nav, virtualWallet: invalid ? null : s.wallet,
        virtualBins: invalid ? null : s.bins, unclaimed: invalid ? null : r.unclaimed,
        claimed: invalid ? null : r.claimed,
        navSeries: invalid ? [] : s.curve.map((v) => ({ t: v.t, nav: v.nav, drawdown: v.drawdown })),
        liquidation: invalid ? null : Engine.liquidation(s, cfg) } : {}),
      ...nulled, maxDrawdown: Math.max(0, ...s.curve.map((b) => b.drawdown)),
      netPerSolHour: !invalid && capSec > 0 ? (r.pnl * 3600) / capSec : null, riskBreaches: s.riskLog.length,
      quality: s.quality, pending: !!s.pending, decisions, missingStateReviews: missing,
      manualReviewOrInvalidationCount: gateCount, policyLog,
      modeledOperations: s.receipts.map((x) => ({ t: x.t, action: x.action, modeledStatus: x.status,
        reason: x.reason ?? null })),
      initialNavSol: s.initialNav, endInventory: invalid ? null : Engine.balances(s),
    });
  }
  return { id: window.id, group: window.group, split: window.split, runs,
    source: 'HYPOTHETICAL_FROZEN_PATH_NOT_CHAIN_PNL' };
}
export function summarize(rows, split, baseline) {
  const all = rows.filter((r) => r.split === split), groups = new Map();
  for (const row of all) {
    const g = groups.get(row.group) ?? { planned: 0, pairs: [] };
    g.planned++, groups.set(row.group, g);
    const a = row.runs?.find((r) => r.mode === 'adaptive'), b = row.runs?.find((r) => r.mode === baseline);
    if (a?.status !== 'HYPOTHETICAL_REPLAY' || b?.status !== 'HYPOTHETICAL_REPLAY'
      || ![a.pnlSol, b.pnlSol, a.initialNavSol, b.initialNavSol].every(Number.isFinite)
      || a.initialNavSol <= 0 || a.initialNavSol !== b.initialNavSol) continue;
    const delta = a.pnlSol - b.pnlSol, normalized = delta / a.initialNavSol;
    if (Number.isFinite(delta) && Number.isFinite(normalized)) g.pairs.push({ delta, normalized });
  }
  const values = [...groups.values()], valid = values.reduce((n, g) => n + g.pairs.length, 0);
  const complete = values.filter((g) => g.pairs.length === g.planned), n = complete.length;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const deltas = complete.map((g) => mean(g.pairs.map((p) => p.delta))).sort((a, b) => a - b);
  const normalized = complete.map((g) => mean(g.pairs.map((p) => p.normalized))).sort((a, b) => a - b);
  return {
    baseline, plannedWindows: all.length, validPairs: valid, invalidOrMissing: all.length - valid,
    declaredGroups: groups.size, completeGroups: n, incompleteGroups: groups.size - n,
    meanGroupDeltaSol: n ? mean(deltas) : null,
    medianGroupDeltaSol: n ? (deltas[Math.floor((n - 1) / 2)] + deltas[Math.floor(n / 2)]) / 2 : null,
    worstGroupDeltaSol: n ? deltas[0] : null, positiveGroupFraction: n ? deltas.filter((v) => v > 0).length / n : null,
    meanGroupReturnDelta: n ? mean(normalized) : null, worstGroupReturnDelta: n ? normalized[0] : null,
    statisticScope: 'COMPLETE_GROUPS_ONLY_DESCRIPTIVE_NO_INFERENCE', conclusion: 'INCONCLUSIVE_UNVERIFIED_FROZEN_PATH',
  };
}

// --- research-input-status, research-snapshot, research-catalog, research-replay, evidence-builder ---
function validSwapStream(stream, pool, now, maxAgeMs, recentOnly = false) {
  stream = observedStream(stream);
  if (recentOnly && stream?.evidence?.repairCapture === true) stream = stream.evidence.recentHead ?? null;
  const d = stream?.evidence?.decoded;
  const headOnly = recentOnly && stream?.status === 'PARTIAL'
    && ['OVERLAP_MISSING', 'BACKFILL_PENDING', 'UNRESOLVED_GAP'].includes(stream.evidence?.historyStatus)
    && stream.evidence?.repairCapture !== true;
  if ((stream?.status !== 'CAPTURED_UNVERIFIED' && !headOnly) || !freshInt(stream.receivedAt, now, maxAgeMs)
    || d?.pool !== pool || d.position != null || d.status !== 'EVENTS_DECODED_UNVERIFIED' || !Array.isArray(d.gaps)
    || d.gaps.length || !Array.isArray(d.events) || !d.events.length || d.events.length > 20000
    || !Array.isArray(d.transactions) || d.transactions.length > 20000) return null;
  if (d.transactions.some((t) => typeof t?.signature !== 'string' || !intIn(t.slot))) return null;
  const txs = new Map(d.transactions.map((t) => [t.signature, t]));
  if (txs.size !== d.transactions.length) return null;
  const ids = new Set(), tNow = Math.floor(now / 1000);
  for (const e of d.events) {
    const t = txs.get(e.signature);
    if (e.pool !== pool || typeof e.id !== 'string' || ids.has(e.id) || !t || t.success !== true
      || t.slot !== e.slot || t.blockTime !== e.blockTime || !intIn(e.blockTime, 1, tNow)
      || !amt64(e.amountInRaw) || !amt64(e.amountOutRaw)) return null;
    ids.add(e.id);
    if (!((e.direction === 'Y_TO_X' && e.swapForY === false) || (e.direction === 'X_TO_Y' && e.swapForY === true)))
      return null;
  }
  return { stream, d, txs, ids, tNow };
}
export function boundedSwapObservation(stream, pool, now, maxAgeMs, { recentOnly = false } = {}) {
  const vs = validSwapStream(stream, pool, now, maxAgeMs, recentOnly);
  if (!vs) return null;
  let buy = 0n, sell = 0n, buyCount = 0, sellCount = 0, minTime = Infinity, maxTime = -Infinity, used = 0;
  for (const e of vs.d.events) {
    if (recentOnly && e.blockTime < Math.ceil((now - maxAgeMs) / 1000)) continue;
    used++, minTime = Math.min(minTime, e.blockTime), maxTime = Math.max(maxTime, e.blockTime);
    if (e.direction === 'Y_TO_X') buy += BigInt(e.amountInRaw), buyCount++;
    else sell += BigInt(e.amountOutRaw), sellCount++;
  }
  if (!used) return null;
  const sampleKind = vs.stream.evidence.repairCapture === true ? 'HISTORICAL_BACKFILL'
    : minTime >= Math.floor((now - maxAgeMs) / 1000) ? 'RECENT_EVENT_SAMPLE' : 'OLDER_EVENT_SAMPLE';
  return { scope: 'BOUNDED_SAMPLE_ONLY', sampleKind, collectionReceivedAt: vs.stream.receivedAt,
    eventAgeSeconds: vs.tNow - maxTime, buyLamports: buy.toString(), sellLamports: sell.toString(),
    grossLamports: (buy + sell).toString(), buyCount, sellCount, firstEventTime: minTime, lastEventTime: maxTime,
    eventCount: used, sourceEventCount: vs.ids.size, windowSeconds: Math.ceil(maxAgeMs / 1000),
    historyCoverage: vs.stream.evidence.historyStatus ?? null, capture: vs.stream.evidence.capture ?? null,
    coverageVerified: false, modelFlowEligible: false };
}
export function reviewShape(review, m, now) {
  if (!review || !m) return { status: 'MISSING', observations: 0, missing: ['REVIEW_ARTIFACT_REQUIRED'] };
  const gaps = [], obs = review.observations, t = Math.floor(now / 1000), age = review.maxAgeSeconds;
  if (review.pool !== m.pool || review.marketSlot !== m.slot || review.marketRawHash !== m.rawHash
    || review.mintX !== m.mintX || review.mintY !== m.mintY) gaps.push('REVIEW_SNAPSHOT_MISMATCH');
  const timed = (a, b, asOf) => [a, b, asOf, age].every(Number.isSafeInteger)
    && age > 0 && age <= 600 && a >= 0 && a <= b && b <= asOf && asOf - a <= age;
  if (!timed(review.marketObservedAt, review.marketAvailableAt, review.asOf) || !freshInt(review.asOf, t, age)
    || !evOk(review.marketTimeEvidence)) gaps.push('MARKET_TIME_EVIDENCE_REQUIRED');
  if (!Array.isArray(obs) || obs.length < 3 || obs.length > 1000) gaps.push('THREE_MARKET_OBSERVATIONS_REQUIRED');
  else {
    let last = -1;
    const ids = new Set();
    for (const o of obs) {
      if (!isStr(o?.id) || ids.has(o.id) || !Number.isSafeInteger(o.t) || o.t <= last
        || o.t > review.asOf || !evOk(o.evidence)) gaps.push('OBSERVATION_ID_TIME_OR_EVIDENCE_INVALID');
      if (!o) continue;
      ids.add(o.id), last = o.t;
      gaps.push(...obsFeatureGaps(o));
      if (!refSetOk(o.references, { pool: m.pool, mintX: m.mintX, mintY: m.mintY, minDepth: Number.MIN_VALUE,
        maxLen: 16, timeOk: (r) => timed(r.observedAt, r.availableAt, o.t) })
        || !distinctReferenceArtifacts(o.references)) gaps.push('TWO_INDEPENDENT_REFERENCES_REQUIRED');
    }
    if (!Number.isSafeInteger(obs.at(-1)?.t) || obs.at(-1).t < review.marketAvailableAt
      || !freshInt(obs.at(-1).t, t, age)) gaps.push('LATEST_OBSERVATION_NOT_FRESH');
  }
  return { status: gaps.length ? 'STRUCTURE_INCOMPLETE' : 'STRUCTURE_PRESENT_UNVERIFIED',
    observations: Array.isArray(obs) ? obs.length : 0, missing: [...new Set(gaps)] };
}
export function inputStatus({ pool, market = null, history = null, external = null, holder = null, review = null,
  reviewReason = null, now = Date.now(), maxAgeMs = 180000 }) {
  const m = market?.pool === pool && freshInt(market.receivedAt, now, maxAgeMs) ? market : null;
  const sample = m ? boundedSwapObservation(history, pool, now, maxAgeMs) : null;
  const quote = m && external?.pool === pool && external.mintX === m.mintX && external.mintY === m.mintY
    && external.marketRawHash === m.rawHash && external.marketSlot === m.slot
    && external.scope === 'EXTERNAL_DISPLAY_ONLY' && external.expiresAt > now && freshInt(external.fetchedAt, now, 30000)
    && (finite(external.raydium?.midSolPerMeme, Number.MIN_VALUE)
      || finite(external.orca?.midSolPerMeme, Number.MIN_VALUE))
    ? (external.raydium?.midSolPerMeme > 0 ? external.raydium : external.orca) : null;
  const shape = reviewShape(review, m, now), f = featureProjection(holder, m, now, Math.min(maxAgeMs, 180000));
  const tasks = [
    { id: 'market', state: m ? 'OBSERVED' : 'MISSING',
      reason: m ? 'MARKET_CAPTURE_UNVERIFIED' : 'MARKET_CAPTURE_REQUIRED' },
    { id: 'history', state: sample?.sampleKind === 'RECENT_EVENT_SAMPLE' ? 'OBSERVED'
      : sample ? 'HISTORICAL_ONLY' : 'MISSING',
    reason: sample?.sampleKind === 'HISTORICAL_BACKFILL' ? 'HISTORY_BACKFILL_NOT_CURRENT_FLOW'
      : sample?.sampleKind === 'OLDER_EVENT_SAMPLE' ? 'EVENT_TIME_OUTSIDE_RECENT_WINDOW'
        : sample ? 'BOUNDED_SAMPLE_NOT_WINDOW_COVERAGE' : 'COMPLETE_DECODED_SAMPLE_REQUIRED' },
    { id: 'external', state: quote ? 'OBSERVED' : 'MISSING',
      reason: quote ? (external.comparison?.status === 'TWO_VENUES_OBSERVED_UNVERIFIED'
        ? 'TWO_VENUES_OBSERVED_NOT_INDEPENDENTLY_REVIEWED' : 'ONE_DIRECT_QUOTE_SOURCE_ONLY')
        : 'DIRECT_TWO_SIDED_QUOTE_REQUIRED' },
    { id: 'holder', state: f?.distribution?.supplyConserved ? 'OBSERVED' : 'REVIEW_REQUIRED',
      reason: f?.distribution?.supplyConserved ? 'OWNER_DISTRIBUTION_INCLUDES_VAULTS_NOT_REVIEWED_OUTFLOW'
        : f?.gaps?.[0] ?? 'HOLDER_CONCENTRATION_AND_OUTFLOW_EVIDENCE_REQUIRED' },
    { id: 'flow', state: 'REVIEW_REQUIRED', reason: 'TIME_WINDOW_AND_COVERAGE_EVIDENCE_REQUIRED' },
    { id: 'token', state: f?.safety ? 'OBSERVED' : 'REVIEW_REQUIRED',
      reason: f?.safety ? 'MINT_AUTHORITY_FACTS_NOT_TOKEN_SAFETY' : 'TOKEN_SAFETY_EVIDENCE_REQUIRED' },
    { id: 'review', state: shape.status === 'STRUCTURE_PRESENT_UNVERIFIED' ? 'PREFLIGHT' : 'MISSING',
      reason: reviewReason ?? shape.missing[0] ?? 'ENGINE_EVIDENCE_HASH_CHECK_REQUIRED' },
  ];
  return { pool, marketSlot: m?.slot ?? null, marketRawHash: m?.rawHash ?? null, asOf: now,
    status: 'DIAGNOSTIC_ONLY', ...RO, modelInputReady: false, tasks, review: shape, swapSample: sample,
    holderFeatures: f, externalQuote: quote ? { source: quote.source, pool: quote.pool,
      midSolPerMeme: quote.midSolPerMeme, bestTestedExit: quote.bestTestedExit ?? null } : null };
}
const allowedSnap = new Set(['state.json', 'diagnostic.json', 'review.json',
  'external.json', 'holder.json', 'capture-manifest.json']);
export function snapshotFileList(m) {
  assert(Array.isArray(m?.files) && intIn(m.files.length, 3, 6), 'SNAPSHOT_FILE_LIST_INVALID');
  const seen = new Set();
  let total = 0;
  for (const f of m.files) {
    assert(allowedSnap.has(f?.name) && !seen.has(f.name) && hash(f.sha256)
      && intIn(f.bytes, 1, 64 * 1024 * 1024), 'SNAPSHOT_FILE_INVALID');
    seen.add(f.name), total += f.bytes;
  }
  assert(total <= 80 * 1024 * 1024 && ['state.json', 'diagnostic.json',
    'capture-manifest.json'].every((x) => seen.has(x)), 'SNAPSHOT_FILE_BUDGET');
  assert((m.reviewStatus === 'MATCHED_HASHES_UNVERIFIED') === seen.has('review.json'),
    'SNAPSHOT_REVIEW_BINDING_INVALID');
  return m.files;
}
export function snapshotManifest({ pool, market, createdAt, files, reviewStatus, diagnostic }) {
  assert(market?.pool === pool && intIn(market.slot) && hash(market.rawHash) && Number.isSafeInteger(createdAt),
    'SNAPSHOT_IDENTITY_INVALID');
  chk(diagnostic, { pool, marketSlot: market.slot, marketRawHash: market.rawHash, modelInputReady: false },
    'SNAPSHOT_DIAGNOSTIC_MISMATCH');
  snapshotFileList({ files, reviewStatus });
  const manifest = { schemaVersion: 1, scope: 'IMMUTABLE_RESEARCH_DIAGNOSTIC', pool, mintX: market.mintX,
    mintY: market.mintY, marketSlot: market.slot, marketRawHash: market.rawHash, marketCapture: market.capture,
    createdAt, reviewStatus, files: files.slice().sort((a, b) => a.name.localeCompare(b.name)),
    modelInputReady: false, ...RO };
  return { ...manifest, snapshotId: sha(JSON.stringify(manifest)) };
}
export function verifySnapshotManifest(m, files) {
  const { snapshotId, ...body } = m ?? {};
  assert(hash(snapshotId) && sha(JSON.stringify(body)) === snapshotId && m.scope === 'IMMUTABLE_RESEARCH_DIAGNOSTIC'
    && !m.modelInputReady && !m.decisionReady && !m.executionReady && Array.isArray(m.files),
  'SNAPSHOT_MANIFEST_HASH_MISMATCH');
  snapshotFileList(m);
  return assert(files instanceof Map && files.size === m.files.length && m.files.every((f) => {
    const b = files.get(f.name);
    return b && b.length === f.bytes && sha(b) === f.sha256;
  }), 'SNAPSHOT_FILE_HASH_MISMATCH'), true;
}
export function reviewEvidenceRefs(review) {
  assert(Array.isArray(review?.observations) && intIn(review.observations.length, 3, 100), 'SNAPSHOT_REVIEW_BUDGET');
  const refs = [review.marketTimeEvidence, ...(review.operations ? [review.operations.evidence] : [])];
  for (const o of review.observations) {
    assert(Array.isArray(o.references) && intIn(o.references.length, 2, 16), 'SNAPSHOT_REFERENCE_BUDGET');
    refs.push(o.evidence, ...o.references.map((r) => r.evidence));
  }
  return collectRefs(refs, { maxLen: 256, lenErr: 'SNAPSHOT_REVIEW_BUDGET',
    pathErr: 'SNAPSHOT_REVIEW_EVIDENCE_INVALID', conflictErr: 'SNAPSHOT_EVIDENCE_CONFLICT' });
}
export function catalogEntry(x, pool) {
  assert(poolAddress(pool) && x?.pool === pool && ['snapshot', 'candidate', 'run'].includes(x.kind) && hash(x.id)
    && hash(x.snapshotId) && intIn(x.marketSlot) && hash(x.marketRawHash) && intIn(x.createdAt)
    && typeof x.status === 'string' && /^[A-Z0-9_]{1,100}$/.test(x.status), 'RESEARCH_CATALOG_ENTRY_INVALID');
  assert(x.kind !== 'snapshot' || x.id === x.snapshotId, 'RESEARCH_CATALOG_SNAPSHOT_INVALID');
  assert(x.kind === 'run' ? ['plans', 'management'].includes(x.mode) : x.mode == null, 'RESEARCH_CATALOG_MODE_INVALID');
  assert(x.mode === 'management' ? poolAddress(x.position) : x.position == null, 'RESEARCH_CATALOG_POSITION_INVALID');
  return { pool, ...pick(x, ['kind', 'id', 'snapshotId', 'marketSlot', 'marketRawHash', 'createdAt', 'status']),
    mode: x.mode ?? null, position: x.position ?? null };
}
export function addCatalog(rows, entry, limit = 64) {
  assert(Array.isArray(rows) && rows.length <= 64 && intIn(limit, 1, 64), 'RESEARCH_CATALOG_LIMIT');
  const e = catalogEntry(entry, entry.pool), valid = rows.map((x) => catalogEntry(x, e.pool));
  const same = valid.find((x) => x.kind === e.kind && x.id === e.id);
  if (same) return assert(JSON.stringify(same) === JSON.stringify(e), 'RESEARCH_CATALOG_CONFLICT'), valid;
  return [...valid, e].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, limit);
}
export function visibleCatalog(rows) {
  const snapshots = new Set(rows.filter((x) => x.kind === 'snapshot').map((x) => x.snapshotId)), seen = new Set();
  return rows.filter((x) => x.kind === 'run'
    || (!(x.kind === 'candidate' && snapshots.has(x.snapshotId)) && !seen.has(x.snapshotId) && seen.add(x.snapshotId)));
}
export function researchCatalog(data, readBounded) {
  const dirFn = (p) => (assert(poolAddress(p), 'RESEARCH_CATALOG_SCOPE'), join(data, 'research-catalog', p));
  const store = jsonIndexStore({ read: readBounded, dirFn, maxItems: 64, lenErr: 'RESEARCH_CATALOG_LIMIT',
    parse: (rows, pool) => rows.map((x) => catalogEntry(x, pool)) });
  return { list: async (pool) => visibleCatalog(await store.load(pool)),
    add: (entry) => store.add([entry.pool], (rows) => addCatalog(visibleCatalog(rows), entry)) };
}
export function chainTimeFact({ market, genesisReply, slotReply, timeReply, receivedAt, maxAgeSeconds }) {
  assert(genesisReply?.jsonrpc === '2.0' && genesisReply.id === 1 && genesisReply.result === GENESIS
    && slotReply?.jsonrpc === '2.0' && slotReply.id === 2 && intIn(slotReply.result, market.slot),
  'CHAIN_TIME_SCOPE_INVALID');
  const t = timeReply?.result, now = Math.floor(receivedAt / 1000);
  assert(timeReply?.jsonrpc === '2.0' && timeReply.id === 3 && !timeReply.error && intIn(t, 1, now)
    && intIn(now) && now - t <= maxAgeSeconds, 'CHAIN_TIME_MISSING_OR_STALE');
  return { scope: 'RPC_BLOCK_TIME_OBSERVATION_ONLY', genesis: GENESIS, marketSlot: market.slot,
    marketRawHash: market.rawHash, finalizedSlot: slotReply.result, blockTime: t,
    receivedAt, independentlyReviewed: false };
}
export function assembleCandidate({ market, snapshot, diagnostic, clock = null, sourceErrors = [], createdAt }) {
  assert(market?.pool === snapshot?.pool && market.slot === snapshot.marketSlot
    && market.rawHash === snapshot.marketRawHash && hash(snapshot.snapshotId) && diagnostic?.pool === market.pool
    && diagnostic.marketSlot === market.slot && diagnostic.marketRawHash === market.rawHash
    && !diagnostic.modelInputReady && !snapshot.decisionReady && !snapshot.executionReady, 'CANDIDATE_SCOPE_INVALID');
  assert(Number.isSafeInteger(createdAt) && Array.isArray(sourceErrors) && sourceErrors.length <= 8,
    'CANDIDATE_INPUT_INVALID');
  if (clock) chk(clock, { marketSlot: market.slot, marketRawHash: market.rawHash,
    scope: 'RPC_BLOCK_TIME_OBSERVATION_ONLY', evidenceHash: hash, independentlyReviewed: false },
  'CANDIDATE_CLOCK_SCOPE');
  const gaps = [
    ...(!clock ? ['RPC_BLOCK_TIME_REQUIRED'] : []),
    ...(diagnostic.swapSample?.sampleKind !== 'RECENT_EVENT_SAMPLE' ? ['RECENT_SWAP_SAMPLE_REQUIRED'] : []),
    ...(!diagnostic.externalQuote ? ['DIRECT_QUOTE_REQUIRED'] : []),
    ...(!diagnostic.holderFeatures?.distribution?.supplyConserved ? ['HOLDER_DISTRIBUTION_REQUIRED'] : []),
    'INDEPENDENT_REFERENCE_CHAIN_TIME_AND_DEPTH_REVIEW_REQUIRED', 'COMPLETE_FLOW_WINDOW_REVIEW_REQUIRED',
    'HOLDER_OUTFLOW_ATTRIBUTION_REVIEW_REQUIRED', 'TOKEN_SAFETY_REVIEW_REQUIRED',
  ];
  const replayEligible = snapshot.reviewStatus === 'MATCHED_HASHES_UNVERIFIED'
    && diagnostic.review?.status === 'STRUCTURE_PRESENT_UNVERIFIED';
  if (!replayEligible) gaps.push('MATCHED_REVIEWED_OBSERVATIONS_REQUIRED');
  const body = { schemaVersion: 1, scope: 'RESEARCH_CANDIDATE_ONLY', pool: market.pool, mintX: market.mintX,
    mintY: market.mintY, marketSlot: market.slot, marketRawHash: market.rawHash, snapshotId: snapshot.snapshotId,
    createdAt, clock, sourceErrors, gaps,
    observed: { swapSample: diagnostic.swapSample ?? null, holder: diagnostic.holderFeatures ?? null,
      reference: diagnostic.externalQuote ?? null },
    reviewStatus: snapshot.reviewStatus, replayEligible, modelInputReady: false, ...RO };
  return { ...body, candidateId: sha(JSON.stringify(body)) };
}
export const reviewStructureRequired = (review, market, now) => {
  const r = reviewShape(review, market, now);
  return assert(r.status === 'STRUCTURE_PRESENT_UNVERIFIED', 'REVIEW_STRUCTURE_INCOMPLETE'), r;
};

// --- review-observations, analyze-state, terminal-core, research-replay ---
export const PAPER_OBSERVATION_BASIS = 'COLLECTED_MARKET_FEATURE_PROXY_V1';
export async function reviewedObservations({ m, req, review, evidence, now = Date.now() }) {
  assert(req.pool === m.pool && review.pool === m.pool && review.marketSlot === m.slot
    && review.marketRawHash === m.rawHash && review.mintX === m.mintX && review.mintY === m.mintY,
  'review/request identity mismatch');
  assert(validDecX(m.decimalsX) && validQuoteDecimals(m.decimalsY), 'invalid mint decimals');
  const asOf = review.asOf, maxAge = review.maxAgeSeconds;
  assert(intIn(asOf, 0, Math.floor(now / 1000)) && intIn(maxAge, 1, 600), 'invalid research time boundary');
  checkTime(review.marketObservedAt, review.marketAvailableAt, asOf, maxAge);
  const checked = new Map();
  const checkEv = async (r) => {
    if (checked.has(r?.path)) return void assert(checked.get(r.path) === r.sha256, 'REVIEW_EVIDENCE_CONFLICT');
    await evidence(r?.path, r?.sha256);
    checked.set(r.path, r.sha256);
  };
  await checkEv(review.marketTimeEvidence);
  assert(Array.isArray(review.observations) && intIn(review.observations.length, 3, 1000),
    'at least three sourced market observations required');
  assert(['sol', 'holding', 'position'].includes(req.entry) && req.capitalScope === 'USER_DECLARED_ALLOCATION'
    && ['balanced', 'defensive', 'growth'].includes(req.goal) && intIn(req.horizonSeconds, 1),
  'invalid explicit capital request');
  const cfg = Engine.requestConfig(req, { ...req.riskConfig, binStepBps: m.binStep,
    anchorPrice: 10 ** (m.decimalsX - m.decimalsY), maxReferenceAge: maxAge,
    forecastHorizonSeconds: req.horizonSeconds });
  const observations = [], ids = new Set();
  let last = -1;
  for (const o of review.observations) {
    assert(isStr(o.id) && !ids.has(o.id) && Number.isSafeInteger(o.t) && o.t > last && o.t <= asOf,
      'duplicate or out-of-order market observation');
    ids.add(o.id), last = o.t;
    await checkEv(o.evidence);
    assert(!obsFeatureGaps(o).length, 'missing holder/flow/exit features');
    assert(Array.isArray(o.references) && o.references.length >= 2 && distinctReferenceArtifacts(o.references),
      'independent reference artifacts missing or reused');
    assert(refSetOk(o.references, { pool: m.pool, mintX: m.mintX, mintY: m.mintY, minDepth: cfg.minDepthSol,
      addrChk: (v) => typeof v === 'string', timeOk: (r) => (checkTime(r.observedAt, r.availableAt, o.t, maxAge),
      true) }), 'invalid reference identity/depth or diversity');
    for (const r of o.references) await checkEv(r.evidence);
    assert(o.flowWindowSeconds == null || intIn(o.flowWindowSeconds, 1, 86400), 'invalid flow observation window');
    const e = { type: 'MARKET', id: o.id, t: o.t, pool: m.pool,
      references: o.references.map((r) => pick(r, ['pool', 'price', 'depth', 'observedAt', 'availableAt'])),
      ...pick(o, ['tokenSafe', 'holderShare', 'holderOutflow', 'buyImbalance', 'flowSol', 'exitDepth']),
      flowWindowSeconds: o.flowWindowSeconds ?? null };
    const ref = Engine.reference(e, cfg);
    assert(ref.valid, 'reference quality: ' + ref.reason);
    observations.push({ ...e, ref });
  }
  assert(observations.length >= cfg.regimeMinObservations, 'insufficient configured regime observations');
  const latest = observations.at(-1);
  checkTime(latest.t, latest.t, asOf, maxAge);
  assert(latest.t >= review.marketAvailableAt, 'latest observation predates snapshot availability');
  assert(latest.ref.expiresAt >= asOf, 'reference expired at analysis boundary');
  return { asOf, cfg, observations, latest };
}
export function meteoraReferenceInputs({ m, reference, now, maxAgeMs = 120000 }) {
  const r = reference?.report, completed = Date.parse(r?.completedAt);
  assert(reference && hash(reference.manifestHash) && typeof reference.capture === 'string' && r?.pool === m.pool
    && r.mint === m.mintX && r.decimals === m.decimalsX && validDecX(m.decimalsX) && r.commitment === 'finalized'
    && r.status === 'REFERENCE_EVIDENCE_UNVERIFIED' && Number.isFinite(completed) && completed <= now
    && now - completed <= maxAgeMs && Array.isArray(r.references), 'METEORA_REFERENCE_UNAVAILABLE');
  const ydec = validQuoteDecimals(m.decimalsY) ? m.decimalsY : 9, scaleY = 10 ** ydec;
  const refs = r.references.map((v) => {
    const observed = Date.parse(v.before?.receivedAt), available = Date.parse(v.after?.receivedAt);
    assert(v.venue === 'METEORA_DLMM' && v.pool !== m.pool && typeof v.pool === 'string'
      && v.status === 'QUOTES_CAPTURED_UNVERIFIED' && Number.isFinite(observed) && Number.isFinite(available)
      && observed <= available && available <= completed && now - observed <= maxAgeMs
      && intIn(v.before?.slot) && intIn(v.after?.slot, v.before.slot), 'METEORA_REFERENCE_STALE_OR_INVALID');
    const math = quoteMath(v.bid, v.ask, v.samples, r.maxDiscountBps);
    assert(JSON.stringify(math.midRawRatio) === JSON.stringify(v.midRawRatio)
      && JSON.stringify(math.bestTestedExit) === JSON.stringify(v.bestTestedExit), 'METEORA_REFERENCE_QUOTE_MISMATCH');
    const price = midPx(math.midRawRatio, m.decimalsX, ydec), depth = Number(math.bestTestedExit?.minOutRaw) / scaleY;
    assert(finite(price, Number.MIN_VALUE) && finite(depth, Number.MIN_VALUE), 'METEORA_REFERENCE_DEPTH_UNAVAILABLE');
    return { pool: v.pool, price, depth, observedAt: Math.floor(observed / 1000),
      availableAt: Math.floor(available / 1000) };
  });
  return assert(refs.length >= 1 && new Set(refs.map((v) => v.pool)).size === refs.length,
    'METEORA_REFERENCE_POOLS_UNAVAILABLE'), refs;
}
export function targetPoolReference(m, now, maxAgeMs = 120000) {
  assert(freshInt(m.receivedAt, now, maxAgeMs) && Number.isInteger(m.activeId)
    && validQuoteDecimals(m.decimalsY) && validDecX(m.decimalsX) && Array.isArray(m.bins) && hash(m.rawHash),
  'PAPER_TARGET_CAPTURE_INVALID');
  const map = new Map(m.bins.map((b) => [b.binId, b])), active = map.get(m.activeId), scaleY = 10 ** m.decimalsY;
  const pos = (v) => typeof v === 'string' && /^[1-9]\d{0,38}$/.test(v);
  assert(pos(active?.priceQ64Raw), 'PAPER_TARGET_PRICE_UNAVAILABLE');
  const q = BigInt(active.priceQ64Raw), price = (Number(q) / 2 ** 64) * 10 ** (m.decimalsX - m.decimalsY);
  const hasStep = Number.isInteger(m.binStep) && m.binStep > 0;
  const bandBps = hasStep ? Math.max(200, Math.min(1000, 8 * m.binStep)) : 200, minNum = BigInt(10000 - bandBps);
  let depth = 0n;
  const addDepth = (b) => (assert(amt64(b.amountYRaw), 'PAPER_TARGET_DEPTH_INVALID'), depth += BigInt(b.amountYRaw));
  if (hasStep) {
    for (const b of m.bins) if (Number.isInteger(b.binId) && b.binId <= m.activeId && pos(b.priceQ64Raw)
      && BigInt(b.priceQ64Raw) * 10000n >= q * minNum) addDepth(b);
  } else {
    for (let id = m.activeId; map.has(id); id--) {
      const b = map.get(id);
      if (!pos(b.priceQ64Raw) || BigInt(b.priceQ64Raw) * 10000n < q * 9800n) break;
      addDepth(b);
    }
  }
  assert(finite(price, Number.MIN_VALUE) && finite(Number(depth) / scaleY, 0), 'PAPER_TARGET_NUMERIC_DOMAIN');
  const actX = amt64(active?.amountXRaw) ? Number(active.amountXRaw) / 10 ** m.decimalsX : 0;
  const actY = amt64(active?.amountYRaw) ? Number(active.amountYRaw) / scaleY : 0, actTot = actX * price + actY;
  return { pool: m.pool, price, depth: Number(depth) / scaleY,
    activeBinRatio: actTot > 0 && Number.isFinite(actY / actTot) ? actY / actTot : null,
    basis: 'TARGET_BIN_SNAPSHOT', depthBasis: 'OBSERVED_CONTIGUOUS_SOL_WITHIN_200_BPS_GROSS',
    observedAt: Math.floor(m.receivedAt / 1000), availableAt: Math.floor(m.receivedAt / 1000) };
}
export function causalSwapProxyMarkout(history, m, currentPrice, now, maxAgeMs = 120000,
  { markoutSeconds = 30, rollingSeconds = 240 } = {}) {
  const vs = validSwapStream(history, m.pool, now, maxAgeMs, true);
  if (!vs || !intIn(m.slot) || !validDecX(m.decimalsX) || !finite(currentPrice, Number.MIN_VALUE)) return null;
  const bidMarks = [], askMarks = [], scaleX = 10 ** m.decimalsX;
  const scaleY = 10 ** (validQuoteDecimals(m.decimalsY) ? m.decimalsY : 9);
  for (const e of vs.d.events) {
    if (e.slot >= m.slot || e.blockTime < vs.tNow - rollingSeconds || vs.tNow - e.blockTime < markoutSeconds) continue;
    const x = Number(e.direction === 'Y_TO_X' ? e.amountOutRaw : e.amountInRaw) / scaleX;
    const y = Number(e.direction === 'Y_TO_X' ? e.amountInRaw : e.amountOutRaw) / scaleY;
    const px = x > 0 && y > 0 ? y / x : 0;
    if (px > 0 && Number.isFinite(px))
      (e.direction === 'Y_TO_X' ? askMarks : bidMarks).push(((currentPrice - px) / px) * 10000);
  }
  const avg = (a) => (a.length ? { count: a.length, bps: a.reduce((s, v) => s + v, 0) / a.length } : null);
  return !bidMarks.length && !askMarks.length ? null : { basis: 'CAUSAL_SWAP_PROXY_MARKOUT', markoutSeconds,
    rollingSeconds, bid: avg(bidMarks), ask: avg(askMarks), sampleCount: bidMarks.length + askMarks.length };
}
export function collectedPaperObservation({ m, history = null, holder = null, external = null, reference = null,
  now = Date.now(), maxAgeMs = 120000 }) {
  const target = targetPoolReference(m, now, maxAgeMs);
  const targetReference = pick(target, ['pool', 'price', 'depth', 'basis', 'observedAt', 'availableAt']);
  let refs = [], refBasis = 'TARGET_POOL_BIN_MID_FALLBACK', externalError = null;
  let refEvidence = { source: 'TARGET_POOL_SNAPSHOT', sha256: m.rawHash };
  if (reference) {
    refs = meteoraReferenceInputs({ m, reference, now, maxAgeMs });
    refBasis = 'METEORA_REFERENCE_QUOTES', refEvidence = { source: 'METEORA_DLMM_SDK', sha256: reference.manifestHash };
  } else if (external?.pool === m.pool && external.mintX === m.mintX && external.mintY === m.mintY
    && freshInt(external.fetchedAt, now, maxAgeMs)) {
    const list = external.rawEvidenceCheck?.scope === 'RAW_QUOTE_RECHECK_ONLY'
      && Array.isArray(external.rawEvidenceCheck.venues)
      ? external.rawEvidenceCheck.venues : [external.raydium, external.orca];
    const ext = [];
    for (const v of list) {
      if (poolAddress(v?.pool) && finite(v.midSolPerMeme, Number.MIN_VALUE)) {
        const minOut = v.bestTestedExit?.minOutRaw, depth = typeof minOut === 'string' && /^\d+$/.test(minOut)
          ? Number(minOut) / 10 ** m.decimalsY : target.depth;
        if (finite(depth, Number.MIN_VALUE)) ext.push({ pool: v.pool, price: v.midSolPerMeme, depth,
          observedAt: Math.floor(external.fetchedAt / 1000), availableAt: Math.floor(external.fetchedAt / 1000) });
      }
    }
    if (ext.length) refs = ext, refBasis = 'EXTERNAL_DIRECT_QUOTES',
      refEvidence = { source: 'EXTERNAL_DIRECT_QUOTES', sha256: external.evidenceHash ?? m.rawHash };
  }
  if (!refs.length) refs = [targetReference];
  const swap = boundedSwapObservation(history, m.pool, now, maxAgeMs, { recentOnly: true });
  const scaleY = 10 ** (validQuoteDecimals(m.decimalsY) ? m.decimalsY : 9);
  const grossSol = swap ? Number(BigInt(swap.grossLamports)) / scaleY : null;
  const flowSol = swap && finite(grossSol, 0) ? grossSol : null;
  const buyImbalance = flowSol && flowSol > 0 ? Math.max(-1, Math.min(1,
    Number(BigInt(swap.buyLamports) - BigInt(swap.sellLamports)) / Number(BigInt(swap.grossLamports)))) : null;
  const feat = featureProjection(holder, m, now, maxAgeMs);
  const holderShare = feat?.distribution?.topShare ?? null, holderOutflow = feat?.cohort?.netDecreaseShare ?? null;
  const tokenSafe = feat?.safety ? feat.safety.mintAuthorityRevoked && feat.safety.freezeAuthorityRevoked : null;
  const proxyMarkout = causalSwapProxyMarkout(history, m, target.price, now, maxAgeMs);
  const flowWindowSeconds = swap ? Math.max(1, Math.floor(now / 1000) - swap.firstEventTime + 1) : null;
  const event = {
    type: 'MARKET', id: `paper:${m.pool}:${m.slot}:${target.observedAt}`, t: target.observedAt, pool: m.pool,
    paperTargetMode: true, observedAt: target.observedAt, availableAt: target.availableAt, targetReference,
    references: refs, tokenSafe, holderShare, holderOutflow, buyImbalance, flowSol, flowWindowSeconds,
    exitDepth: Math.max(target.depth, ...refs.map((r) => r.depth)), proxyMarkout, activeBinRatio: target.activeBinRatio,
  };
  return { basis: PAPER_OBSERVATION_BASIS, slot: m.slot, rawHash: m.rawHash, refBasis, externalError,
    evidence: { reference: refEvidence }, event };
}
export function paperTickObservation(m, now = Date.now(), priorObservation = null, maxAgeMs = 120000) {
  if (!priorObservation?.event) return collectedPaperObservation({ m, now, maxAgeMs });
  const t = Math.floor(now / 1000), prev = priorObservation.event;
  const upd = (r) => ({ ...r, observedAt: Math.min(r.observedAt ?? t, t), availableAt: t });
  return { ...priorObservation, slot: m.slot ?? priorObservation.slot, rawHash: m.rawHash ?? priorObservation.rawHash,
    event: { ...prev, id: `paper:${m.pool}:${m.slot}:${t}`, t, observedAt: t, availableAt: t,
      ...(prev.targetReference ? { targetReference: upd(prev.targetReference) } : {}),
      references: (prev.references ?? []).map(upd) } };
}
export function collectedPaperInputs({ m, req, samples = [], asOf }) {
  assert(m && isStr(m.pool) && validDecX(m.decimalsX) && validQuoteDecimals(m.decimalsY)
    && Number.isInteger(m.binStep) && m.binStep > 0 && Array.isArray(samples) && samples.length >= 1
    && Number.isSafeInteger(asOf), 'PAPER_COLLECTED_MODEL_WARMUP');
  const maxAge = req?.riskConfig?.maxReferenceAge ?? 120;
  let cfg;
  try {
    cfg = Engine.requestConfig({ pool: m.pool, entry: req.entry ?? 'sol', goal: req.goal ?? 'balanced',
      horizonSeconds: req.horizonSeconds ?? 600 }, { ...req.riskConfig, binStepBps: m.binStep,
      anchorPrice: 10 ** (m.decimalsX - m.decimalsY), maxReferenceAge: maxAge,
      minDepthSol: req?.riskConfig?.minDepthSol ?? 0.001 });
  } catch { throw Error('PAPER_COLLECTED_MODEL_WARMUP'); }
  const seenHashes = new Set(), observations = [];
  let lastT = -Infinity;
  for (const s of samples) {
    const e = s?.event;
    assert(e?.type === 'MARKET' && e.pool === m.pool && Number.isSafeInteger(e.t) && e.t > lastT && e.t <= asOf,
      'PAPER_COLLECTED_MODEL_WARMUP');
    lastT = e.t;
    const refMeta = s.evidence?.reference, h = refMeta?.sha256;
    if (refMeta?.source === 'METEORA_DLMM_SDK' && h) uniqAdd(seenHashes, h, 'PAPER_COLLECTED_MODEL_WARMUP');
    const ref = Engine.reference(e, cfg);
    assert(ref.valid, 'PAPER_COLLECTED_MODEL_WARMUP');
    observations.push({ ...e, ref });
  }
  const latest = observations.at(-1);
  assert(latest && asOf - latest.t <= maxAge && latest.ref.expiresAt >= asOf, 'PAPER_COLLECTED_MODEL_WARMUP');
  return { asOf, cfg, observations, latest };
}
export async function analyzeState({ state, readData, req = null, review = null, plans = true, management = true,
  evidence = async (p, d) => verifiedEvidence(readData, p, d) }) {
  const report = { schemaVersion: 1, pool: state?.pool ?? null, status: 'BLOCKED', ...RO, calibrated: false,
    protocolExact: false, modelInputReady: false, limitations: [...LIMITATIONS.UNVERIFIED_CAPTURE], gaps: [] };
  try {
    const m = extractMarket(state), dir = m.capture, manifest = JSON.parse(await readData(join(dir, 'manifest.json')));
    assert(manifest.pool === m.pool && manifest.contextSlot === m.slot && manifest.commitment === 'finalized'
      && manifest.raw?.sha256 === m.rawHash && manifest.raw.file === 'accounts.json', 'capture manifest mismatch');
    const b = await readData(join(dir, 'accounts.json'));
    assert(sha(b) === m.rawHash, 'capture raw hash mismatch');
    const rpc = JSON.parse(b);
    assert(rpc.jsonrpc === '2.0' && rpc.id === 1 && !rpc.error && rpc.result?.context?.slot === m.slot,
      'capture context mismatch');
    report.market = { ...pick(m, ['slot', 'rawHash', 'activeId', 'binStep', 'mintX', 'mintY', 'decimalsX',
      'decimalsY']), binCount: m.bins.length, status: 'ARCHIVE_INTEGRITY_CHECKED_UNVERIFIED',
    activeBinPriceQ64Raw: m.bins.find((x) => x.binId === m.activeId)?.priceQ64Raw ?? null };
    if (!req || !review) return report.gaps.push('REVIEWED_MARKET_EVIDENCE_AND_EXPLICIT_CAPITAL_REQUEST_REQUIRED'),
      report;
    const { asOf, cfg, observations, latest } = await reviewedObservations({ m, req, review, evidence });
    const request = { pool: m.pool, entry: req.entry, meme: rawHuman(req.memeRaw, m.decimalsX),
      sol: rawHuman(req.solRaw, m.decimalsY), initialPrice: latest.ref.price, goal: req.goal,
      horizonSeconds: req.horizonSeconds, allowDispose: false };
    const own = new Map();
    let positionReport = null;
    if (req.entry === 'position') {
      const stream = state.streams['position:' + req.position], p = stream?.evidence?.report, snap = p?.snapshot;
      assert(stream?.status === 'CAPTURED_UNVERIFIED' && p?.status === 'POSITION_CALCULATED_UNVERIFIED'
        && p.position === req.position && p.pool === m.pool && p.slot === m.slot && p.rawHash === m.rawHash,
      'position and market must be same raw capture/slot');
      assert(snap?.pool === m.pool && snap.position === req.position && snap.slot === m.slot
        && snap.decimalsX === m.decimalsX && snap.decimalsY === m.decimalsY && snap.binStep === String(m.binStep)
        && ['MEME_X_SOL_Y', 'BASE_X_USDC_Y', 'BASE_X_USDT_Y'].includes(snap.tokenOrientation)
        && snap.tokenExtensions === false, 'position snapshot mismatch');
      positionReport = p;
      const calc = JSON.parse(K.stringify(K.reconcile(snap)));
      for (const r of calc.rows) own.set(r.binId, r);
      request.positionBins = calc.rows.map((r) => ({ id: r.binId,
        x: rawHuman(r.principalX, m.decimalsX), y: rawHuman(r.principalY, m.decimalsY) }));
      request.pendingFeeX = rawHuman(calc.totals.feeX, m.decimalsX);
      request.pendingFeeY = rawHuman(calc.totals.feeY, m.decimalsY);
    }
    const model = Engine.newState(request, cfg), external = [];
    for (const bin of m.bins) {
      const r = own.get(bin.binId);
      const x = BigInt(bin.amountXRaw) - BigInt(r?.principalX ?? '0');
      const y = BigInt(bin.amountYRaw) - BigInt(r?.principalY ?? '0');
      assert(x >= 0n && y >= 0n, 'own position exceeds observed pool principal');
      if (x === 0n && y === 0n) continue;
      const liq = rawHuman(x.toString(), m.decimalsX) * Engine.price(cfg, bin.binId)
        + rawHuman(y.toString(), m.decimalsY);
      assert(finite(liq, Number.MIN_VALUE), 'invalid bin liquidity');
      external.push({ id: bin.binId, externalLiquiditySol: liq });
    }
    assert([...own.keys()].every((id) => m.bins.some((x) => x.binId === id)), 'position bin absent from market coverage');
    model.history = observations.slice(0, -1);
    Engine.event(model, cfg, { ...latest, id: 'market:' + latest.id });
    if (external.length) Engine.event(model, cfg, { type: 'POOL_STATE', id: 'pool:' + m.rawHash, t: latest.t,
      bins: external });
    Object.assign(report, { status: 'RESEARCH_DIAGNOSTIC_UNVERIFIED', asOf, observedAt: latest.t,
      capitalScope: req.capitalScope, referencePriceSolPerMeme: latest.ref.price,
      model: { regime: Engine.classify(model, cfg), risk: Engine.risk(model, cfg, latest.ref.price),
        inventory: Engine.balances(model), navEstimateSol: Engine.nav(model, latest.ref.price),
        externalBins: external.length } });
    const baseKeys = ['maxInventoryRatio', 'maxInventoryTokens', 'minSolReserve', 'maxLossSol', 'stressDrop',
      'maxBinShare', 'operationCostSol', 'feeBps', 'protocolShare', 'slippageBps'];
    const missKeys = (ks) => ks.filter((k) => !Object.hasOwn(req.riskConfig ?? {}, k));
    if (plans) {
      const missing = missKeys(baseKeys);
      report.planPreview = missing.length ? blkFull('EXPLICIT_RISK_AND_COST_PARAMETERS_REQUIRED', { missing })
        : previewPlans(model, cfg, m, { asOf });
    }
    if (management) {
      const missing = missKeys([...baseKeys, 'cooldownSeconds', 'maxRebalances', 'maxTurnoverSol']);
      if (req.entry !== 'position' || !positionReport)
        report.managementPreview = blkFull('EXISTING_POSITION_REQUIRED');
      else if (missing.length)
        report.managementPreview = blkFull('EXPLICIT_RISK_AND_COST_PARAMETERS_REQUIRED', { missing });
      else {
        let operations = null;
        if (review.operations) {
          const o = review.operations;
          assert(o.position === req.position && o.pool === m.pool && o.asOf === asOf,
            'operation evidence identity mismatch');
          await evidence(o.evidence?.path, o.evidence?.sha256);
          operations = o;
        }
        report.managementPreview = previewManagement(model, cfg, m, { asOf, operations, position: positionReport });
      }
    }
  } catch (e) { blockAnalysis(report, errorCode(e, 'RESEARCH_INPUT_OR_CALCULATION_FAILED')); }
  return report;
}

// --- review-core, allocation-diagnostic, weight-shape, inverse, wallet-evidence ---
export function buildReview({ report, mode, rowIndex, wallet, market, position = null, reviewHash,
  policyHash = null, now }) {
  assert(['plans', 'management'].includes(mode) && poolAddress(wallet), 'REVIEW_WALLET_REQUIRED');
  chk(report, { status: 'RESEARCH_DIAGNOSTIC_UNVERIFIED', ...RO }, 'RESEARCH_REPORT_UNAVAILABLE');
  const b = chk(report.terminalBinding, { scope: 'RESEARCH_ONLY', requestHash: hash, reviewHash,
    expiresAt: (v) => intIn(v, now + 1) }, 'RESEARCH_BINDING_EXPIRED_OR_CHANGED');
  assert(market?.pool === report.pool && b.marketSlot === market.slot && b.marketRawHash === market.rawHash,
    'RESEARCH_MARKET_CHANGED');
  const p = mode === 'plans' ? report.planPreview : report.managementPreview;
  chk(p, { status: mode === 'plans' ? 'RESEARCH_PLAN_PREVIEW_UNVERIFIED' : 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED',
    ...RO }, 'RESEARCH_PREVIEW_UNAVAILABLE');
  const rows = mode === 'plans' ? p.families?.map((x) => x.best) : p.candidates;
  assert(Array.isArray(rows) && intIn(rowIndex, 0, rows.length - 1), 'RESEARCH_CANDIDATE_INVALID');
  const row = rows[rowIndex];
  assert(row?.feasible === true, 'RESEARCH_CANDIDATE_INFEASIBLE');
  if (mode === 'management') {
    assert(position?.position === b.position && position?.owner === wallet && p.position?.owner === wallet
      && p.position?.address === position.position, 'WALLET_POSITION_OWNER_MISMATCH');
    assert(position.slot === b.positionSlot && position.rawHash === b.positionRawHash && hash(policyHash)
      && policyHash === b.policyHash, 'RESEARCH_POSITION_OR_POLICY_CHANGED');
  }
  const action = mode === 'plans' ? (row.family === 'NO_LP' ? 'NO_LP' : 'OPEN') : row.action?.type;
  assert(['OPEN', 'NO_LP', 'HOLD', 'REDUCE', 'REPOSITION', 'REMOVE_AND_HOLD'].includes(action)
    && !row.action?.acquireSol, 'RESEARCH_ACTION_UNSUPPORTED');
  const a = row.allocation;
  assert(a && finite(a.bidSol, 0) && finite(a.askMeme, 0) && Array.isArray(a.bins) && a.bins.length <= 1500
    && a.bins.every((x) => Number.isSafeInteger(x.binId) && finite(x.sol, 0) && finite(x.meme, 0))
    && new Set(a.bins.map((x) => x.binId)).size === a.bins.length, 'RESEARCH_ALLOCATION_INVALID');
  const close = (x, y) => Math.abs(x - y) <= 1e-8 * Math.max(1, Math.abs(x), Math.abs(y));
  assert(close(sumKey(a.bins, 'sol'), a.bidSol) && close(sumKey(a.bins, 'meme'), a.askMeme),
    'RESEARCH_ALLOCATION_TOTAL_MISMATCH');
  if (action === 'NO_LP')
    assert(a.bins.length === 0 && a.bidSol === 0 && a.askMeme === 0, 'RESEARCH_ALLOCATION_INVALID');
  return { schemaVersion: 1, status: 'RESEARCH_REVIEW_ONLY', ...RO, signingAvailable: false, mode,
    pool: report.pool, wallet, position: position?.position ?? null, action,
    strategy: row.family ?? row.action?.label ?? null,
    modelSelected: JSON.stringify(row) === JSON.stringify(p.selected), marketSlot: b.marketSlot,
    marketRawHash: b.marketRawHash, reviewHash: b.reviewHash, policyHash: mode === 'management' ? b.policyHash : null,
    positionSlot: mode === 'management' ? b.positionSlot : null,
    positionRawHash: mode === 'management' ? b.positionRawHash : null, rowIndex, requestHash: b.requestHash,
    expiresAt: b.expiresAt, modelAllocation: { sol: a.bidSol, meme: a.askMeme,
      lowerBinId: a.bins.length ? Math.min(...a.bins.map((x) => x.binId)) : null,
      upperBinId: a.bins.length ? Math.max(...a.bins.map((x) => x.binId)) : null },
    scenarioEstimates: row.scenarioEstimates ?? null,
    blockers: ['UPSTREAM_LIVE_ACCEPTANCE_REQUIRED', 'SDK_TRANSACTION_QUOTE_UNAVAILABLE',
      'WALLET_BALANCE_AND_FEE_CHECK_UNAVAILABLE', 'TRANSACTION_SIMULATION_UNAVAILABLE',
      'NO_SIGNING_OR_SUBMISSION_ENDPOINT'] };
}
export function assertSameReview(before, after, now) {
  chk(before, { status: 'RESEARCH_REVIEW_ONLY', executionReady: false, signingAvailable: false },
    'RESEARCH_CONTEXT_INVALID');
  chk(after, { status: 'RESEARCH_REVIEW_ONLY', executionReady: false, signingAvailable: false },
    'RESEARCH_CONTEXT_INVALID');
  sameFields(before, after, ['mode', 'pool', 'wallet', 'position', 'action', 'rowIndex', 'requestHash', 'marketSlot',
    'marketRawHash', 'reviewHash', 'policyHash', 'positionSlot', 'positionRawHash'], 'RESEARCH_CONTEXT_CHANGED');
  assert(Number.isSafeInteger(now) && Number.isSafeInteger(before.expiresAt)
    && Number.isSafeInteger(after.expiresAt) && Math.min(before.expiresAt, after.expiresAt) > now,
  'RESEARCH_BINDING_EXPIRED_OR_CHANGED');
  return Math.min(before.expiresAt, after.expiresAt);
}
export function scaledFloat(v, decimals, ceil = false) {
  assert(typeof v === 'number' && Number.isFinite(v) && v >= 0 && validDecX(decimals), 'INVALID_RESEARCH_AMOUNT');
  if (v === 0) return 0n;
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, v, false);
  const bits = bytes.getBigUint64(0, false), exp = Number((bits >> 52n) & 2047n);
  const mant = (bits & ((1n << 52n) - 1n)) + (exp ? 1n << 52n : 0n), power = exp ? exp - 1023 - 52 : -1074;
  const n = mant * 10n ** BigInt(decimals), den = power < 0 ? 1n << BigInt(-power) : 1n;
  const num = power >= 0 ? n << BigInt(power) : n, q = num / den + (ceil && num % den !== 0n ? 1n : 0n);
  return assert(q <= 18446744073709551615n, 'RAW_AMOUNT_OVERFLOW'), q;
}
export function allocationDiagnostic({ row, market, budget }) {
  if (row?.family === 'NO_LP') return { status: 'NO_OPERATION', reason: 'NO_LP_BASELINE',
    executionReady: false, signingAvailable: false };
  if (row?.action?.type !== 'OPEN' || row.feasible !== true || row.action.acquireSol)
    return blkFull('OPEN_RESEARCH_ONLY');
  try {
    assert(budget?.allowDispose === false && amt64(budget.solRaw) && amt64(budget.memeRaw), 'RESEARCH_BUDGET_INVALID');
    assert(validQuoteDecimals(market?.decimalsY) && validDecX(market.decimalsX) && Number.isInteger(market.activeId)
      && Array.isArray(market.bins), 'MARKET_GRID_INVALID');
    const a = row.allocation;
    assert(Array.isArray(a?.bins) && a.bins.length > 0 && a.bins.length <= 1500, 'RESEARCH_ALLOCATION_INVALID');
    const known = new Set(market.bins.map((x) => x.binId)), seen = new Set();
    const rows = a.bins.map((b) => {
      assert(Number.isSafeInteger(b.binId) && known.has(b.binId) && !seen.has(b.binId),
        'BIN_NOT_OBSERVED_OR_DUPLICATE');
      seen.add(b.binId);
      const x = scaledFloat(b.meme, market.decimalsX), y = scaledFloat(b.sol, market.decimalsY);
      assert(!(b.binId < market.activeId && b.meme > 0) && !(b.binId > market.activeId && b.sol > 0),
        'WRONG_ACTIVE_BIN_SIDE');
      return { binId: b.binId, memeRaw: x.toString(), solRaw: y.toString() };
    }).sort((c, d) => c.binId - d.binId);
    const lo = rows[0].binId, hi = rows.at(-1).binId;
    assert(a.lowerBinId === lo && a.upperBinId === hi, 'RESEARCH_RANGE_MISMATCH');
    const x = sumBig(rows.map((b) => BigInt(b.memeRaw))), y = sumBig(rows.map((b) => BigInt(b.solRaw)));
    const reserve = scaledFloat(budget.minSolReserve, market.decimalsY, true);
    const cost = scaledFloat(budget.operationCostSol, market.decimalsY, true);
    const maxX = BigInt(budget.memeRaw), maxY = BigInt(budget.solRaw);
    assert(x <= maxX && y + reserve + cost <= maxY, 'EXACT_BUDGET_EXCEEDED');
    assert(x + y > 0n, 'ALLOCATION_ROUNDS_TO_ZERO');
    return { status: 'INTEGER_DIAGNOSTIC_ONLY', ...RO, signingAvailable: false,
      lowerBinId: lo, upperBinId: hi, binCount: rows.length, rangeWidth: hi - lo + 1,
      discontinuous: hi - lo + 1 !== rows.length,
      zeroRows: rows.filter((b) => b.memeRaw === '0' && b.solRaw === '0').length,
      totalMemeRaw: x.toString(), totalSolRaw: y.toString(), reservedSolRaw: reserve.toString(),
      modelCostReserveRaw: cost.toString(), remainingMemeRaw: (maxX - x).toString(),
      remainingSolAfterReservesRaw: (maxY - y - reserve - cost).toString(), decimalsX: market.decimalsX,
      decimalsY: market.decimalsY, rows, rounding: 'PER_BIN_EXACT_BINARY_FLOAT_FLOOR_RESERVES_CEIL',
      blockers: ['SDK_WEIGHT_MAPPING_UNVERIFIED', 'SDK_POSITION_AND_ACCOUNT_COST_UNVERIFIED',
        'EXACT_MESSAGE_FEE_AND_SIMULATION_REQUIRED'] };
  } catch (e) { return blkFull(errorCode(e, 'INTEGER_DIAGNOSTIC_FAILED')); }
}
export function shapeDeviation(target, actual) {
  assert(Array.isArray(target) && Array.isArray(actual) && target.length > 0 && target.length <= 1500
    && [...target, ...actual].every((v) => typeof v === 'bigint' && v >= 0n), 'INVALID_WEIGHT_SHAPE');
  const t = sumBig(target), a = sumBig(actual);
  assert(t > 0n && a > 0n && target.length === actual.length, 'EMPTY_WEIGHT_SHAPE');
  const diffs = target.map((v, i) => absBig(v * a - actual[i] * t)), ceil = (n, d) => Number((n + d - 1n) / d);
  return { totalVariationBps: ceil(sumBig(diffs) * 10000n, 2n * t * a),
    maxBinShareDeltaBps: ceil(diffs.reduce((m, v) => (v > m ? v : m), 0n) * 10000n, t * a) };
}
export function inspectWeightShape(d, market, { maxDeviationBps, positionLimit, singleMessageExclusiveLimit,
  convert }) {
  if (d?.status === 'NO_OPERATION') return { ...blkFull('NO_LP_BASELINE'), status: 'NO_OPERATION' };
  try {
    chk(d, { status: 'INTEGER_DIAGNOSTIC_ONLY', executionReady: false, signingAvailable: false },
      'INTEGER_DIAGNOSTIC_UNAVAILABLE');
    assert(intIn(maxDeviationBps, 0, 10000), 'WEIGHT_TOLERANCE_REQUIRED');
    assert(intIn(positionLimit, 1) && intIn(singleMessageExclusiveLimit, 2), 'SDK_LIMITS_UNAVAILABLE');
    assert(Number.isInteger(market.activeId) && Number.isInteger(market.binStep) && market.binStep > 0
      && Array.isArray(market.bins), 'MARKET_GRID_INVALID');
    assert(Array.isArray(d.rows) && intIn(d.rows.length, 1, 1500), 'INVALID_INTEGER_ROWS');
    assert(!d.discontinuous && d.rangeWidth === d.rows.length && d.rangeWidth <= positionLimit
      && d.rows.length < singleMessageExclusiveLimit, 'SDK_RANGE_OR_MULTIPLE_MESSAGES_UNSUPPORTED');
    const known = new Map(market.bins.map((b) => [b.binId, b])), seen = new Set();
    assert(known.size === market.bins.length && Number.isSafeInteger(d.lowerBinId)
      && Number.isSafeInteger(d.upperBinId) && d.upperBinId === d.lowerBinId + d.rows.length - 1,
    'MARKET_OR_RANGE_IDENTITY_INVALID');
    const rows = d.rows.map((b, i) => {
      assert(Number.isSafeInteger(b.binId) && b.binId === d.lowerBinId + i && !seen.has(b.binId) && known.has(b.binId),
        'BIN_NOT_OBSERVED_OR_DUPLICATE');
      seen.add(b.binId);
      const x = r64(b.memeRaw, 'INVALID_RAW_INTEGER'), y = r64(b.solRaw, 'INVALID_RAW_INTEGER');
      const price = rawBase(known.get(b.binId).priceQ64Raw, 128, 'INVALID_RAW_INTEGER');
      assert(price > 0n && x + y > 0n, 'ZERO_BIN_OR_PRICE');
      assert(!(b.binId < market.activeId && x > 0n) && !(b.binId > market.activeId && y > 0n), 'WRONG_ACTIVE_BIN_SIDE');
      return { binId: b.binId, x, y, quote: x * price + (y << 64n) };
    });
    const x = sumBig(rows.map((b) => b.x)), y = sumBig(rows.map((b) => b.y));
    assert(x === r64(d.totalMemeRaw) && y === r64(d.totalSolRaw) && x + y > 0n, 'INTEGER_TOTAL_MISMATCH');
    const bps = rows.map((b) => ({ binId: b.binId, xBps: x ? Number((b.x * 10000n) / x) : 0,
      yBps: y ? Number((b.y * 10000n) / y) : 0 }));
    const xResidualBps = x ? 10000 - bps.reduce((n, b) => n + b.xBps, 0) : 0;
    const yResidualBps = y ? 10000 - bps.reduce((n, b) => n + b.yBps, 0) : 0;
    const converted = convert(x.toString(), y.toString(), bps, market.binStep);
    assert(Array.isArray(converted) && converted.length <= rows.length, 'SDK_WEIGHT_INVALID');
    const wMap = new Map();
    for (const b of converted) {
      assert(seen.has(b.binId) && !wMap.has(b.binId) && intIn(b.weight, 1, 65535), 'SDK_WEIGHT_INVALID');
      wMap.set(b.binId, b.weight);
    }
    const actual = rows.map((b) => BigInt(wMap.get(b.binId) ?? 0)), target = rows.map((b) => b.quote);
    const droppedBins = rows.filter((b) => !wMap.has(b.binId)).map((b) => b.binId);
    assert(sumBig(actual) <= 65535n, 'SDK_WEIGHT_INVALID');
    const detail = {
      distributionBps: bps, sdkWeights: rows.filter((b) => wMap.has(b.binId)).map((b) => ({
        binId: b.binId, weight: wMap.get(b.binId) })), xResidualBps, yResidualBps, droppedBins,
      binCount: rows.length, weightSum: Number(sumBig(actual)), maxDeviationBps,
      comparison: 'NORMALIZED_CAPTURED_Q64_QUOTE_VALUE_VS_SDK_WEIGHT',
      rows: rows.map((b, i) => ({ binId: b.binId, modelQuoteShareBps: Number((target[i] * 10000n) / sumBig(target)),
        sdkWeightShareBps: sumBig(actual) > 0n ? Number((actual[i] * 10000n) / sumBig(actual)) : null })),
    };
    if (!sumBig(actual)) return blkFull('SDK_EMPTY_WEIGHT_SHAPE', detail);
    const metrics = shapeDeviation(target, actual), output = { ...detail, ...metrics };
    if (droppedBins.length) return blkFull('SDK_DROPPED_BINS', output);
    if (metrics.totalVariationBps > maxDeviationBps || metrics.maxBinShareDeltaBps > maxDeviationBps)
      return blkFull('SDK_SHAPE_DEVIATION_EXCEEDED', output);
    return { status: 'SDK_WEIGHT_SHAPE_DIAGNOSTIC_ONLY', ...RO, signingAvailable: false, ...output,
      limitations: ['Shape comparison only; no inverse allocation or protocol transfer verified.'] };
  } catch (e) { return blkFull(errorCode(e, 'SDK_WEIGHT_DIAGNOSTIC_FAILED')); }
}
export function compareInverse(d, market, estimate, maxAmountErrorBps) {
  const ir = (v) => r64(v, 'INVERSE_RAW_INVALID');
  const met = (tArr, aArr) => {
    const t = sumBig(tArr), a = sumBig(aArr), l1 = sumBig(tArr.map((v, i) => absBig(v - aArr[i])));
    return assert(a <= t, 'INVERSE_BUDGET_EXCEEDED'), { targetRaw: t.toString(), estimatedRaw: a.toString(),
      unusedRaw: (t - a).toString(), absoluteErrorRaw: l1.toString(),
      absoluteErrorBps: t ? Number((l1 * 10000n + t - 1n) / t) : 0 };
  };
  try {
    assert(d?.status === 'INTEGER_DIAGNOSTIC_ONLY' && d.executionReady === false && Array.isArray(d.rows)
      && intIn(d.rows.length, 1, 1500), 'INTEGER_DIAGNOSTIC_UNAVAILABLE');
    assert(intIn(maxAmountErrorBps, 0, 10000), 'INVERSE_TOLERANCE_REQUIRED');
    assert(Number.isSafeInteger(market.activeId) && Array.isArray(estimate)
      && estimate.length === d.rows.length, 'INVERSE_ROWS_INVALID');
    const map = new Map(estimate.map((b) => [b.binId, b]));
    assert(map.size === estimate.length, 'INVERSE_ROWS_INVALID');
    const rows = d.rows.map((b) => {
      const s = map.get(b.binId);
      assert(s && Number.isSafeInteger(b.binId), 'INVERSE_ROWS_INVALID');
      const tx = ir(b.memeRaw), ty = ir(b.solRaw), x = ir(s.memeRaw), y = ir(s.solRaw);
      assert(!(b.binId < market.activeId && x > 0n) && !(b.binId > market.activeId && y > 0n), 'INVERSE_WRONG_SIDE');
      return { binId: b.binId, targetMemeRaw: tx.toString(), targetSolRaw: ty.toString(),
        estimatedMemeRaw: x.toString(), estimatedSolRaw: y.toString(),
        deltaMemeRaw: (x - tx).toString(), deltaSolRaw: (y - ty).toString() };
    });
    assert(new Set(rows.map((b) => b.binId)).size === rows.length, 'INVERSE_ROWS_INVALID');
    const meme = met(rows.map((b) => ir(b.targetMemeRaw)), rows.map((b) => ir(b.estimatedMemeRaw)));
    const sol = met(rows.map((b) => ir(b.targetSolRaw)), rows.map((b) => ir(b.estimatedSolRaw)));
    assert(meme.targetRaw === d.totalMemeRaw && sol.targetRaw === d.totalSolRaw, 'INTEGER_TOTAL_MISMATCH');
    const active = rows.find((b) => b.binId === market.activeId) ?? null;
    const droppedBins = rows.filter((b) => ir(b.targetMemeRaw) + ir(b.targetSolRaw) > 0n
      && ir(b.estimatedMemeRaw) + ir(b.estimatedSolRaw) === 0n).map((b) => b.binId);
    const detail = { meme, sol, active, droppedBins, maxAmountErrorBps, rows,
      comparison: 'SDK_HELPER_ESTIMATE_VS_INTEGER_RESEARCH_TARGET', decimalsX: d.decimalsX,
      decimalsY: d.decimalsY ?? 9 };
    if (droppedBins.length) return blkFull('INVERSE_DROPPED_BINS', detail);
    if (Math.max(meme.absoluteErrorBps, sol.absoluteErrorBps) > maxAmountErrorBps)
      return blkFull('INVERSE_AMOUNT_ERROR_EXCEEDED', detail);
    return { status: 'SDK_INVERSE_ESTIMATE_ONLY', ...RO, signingAvailable: false,
      ...detail, limitations: ['SDK helper estimate is not an on-chain result.'] };
  } catch (e) { return blkFull(errorCode(e, 'INVERSE_DIAGNOSTIC_FAILED')); }
}
export const lamportsRaw = (v) => (assert(intIn(v), 'WALLET_LAMPORTS_PRECISION_UNSUPPORTED'), String(v));
export const tokenObservation = (a) => !a ? { status: 'MISSING', amountRaw: '0', frozen: false, delegated: false }
  : (assert(a.isInitialized === true && amt64(a.amount.toString()), 'TOKEN_ACCOUNT_INVALID'), {
    status: a.isFrozen ? 'FROZEN' : 'PRESENT', amountRaw: a.amount.toString(), frozen: !!a.isFrozen,
    delegated: !!a.delegate });
export function validateWalletEvidence(e, { wallet, mintX, mintY, decimalsX, marketSlot, genesis, now,
  maxAgeMs = 30000 }) {
  chk(e, { schemaVersion: 1, status: 'WALLET_CAPTURED_UNVERIFIED', ...RO, wallet, mintX, mintY, decimalsX,
    decimalsY: 9, genesisHash: genesis, commitment: 'finalized' }, 'WALLET_CAPTURE_IDENTITY_MISMATCH');
  assert(intIn(e.slot, marketSlot) && freshInt(e.receivedAt, now, maxAgeMs - 1), 'WALLET_CAPTURE_STALE');
  assert(amt64(e.nativeSolRaw) && amt64(e.classicTokenAccountRentRaw) && e.walletAccountStatus !== 'UNSUPPORTED'
    && ['SYSTEM_ACCOUNT', 'MISSING'].includes(e.walletAccountStatus), 'WALLET_ACCOUNT_UNSUPPORTED');
  for (const a of [e.memeAta, e.wsolAta]) {
    assert(a && typeof a.address === 'string' && ['MISSING', 'PRESENT', 'FROZEN'].includes(a.status)
      && amt64(a.amountRaw) && typeof a.frozen === 'boolean' && typeof a.delegated === 'boolean'
      && (a.status === 'FROZEN' ? a.frozen : !a.frozen) && (a.status !== 'MISSING' || (a.amountRaw === '0'
      && !a.delegated)), 'WALLET_TOKEN_CAPTURE_INVALID');
  }
  return assert(hash(e.rawHash) && typeof e.directory === 'string', 'WALLET_EVIDENCE_HASH_MISSING'), e;
}
export const walletReview = (e, review) => ({
  status: 'OBSERVED_NOT_SPENDABILITY_CHECK', ...pick(e, ['wallet', 'slot', 'receivedAt', 'genesisHash',
    'nativeSolRaw', 'memeAta', 'wsolAta', 'decimalsX', 'classicTokenAccountRentRaw', 'rawHash']),
  requestHash: review.requestHash, expiresAt: Math.min(e.receivedAt + 30000, review.expiresAt),
  ...RO, signingAvailable: false, limitations: LIMITATIONS.UNVERIFIED_CAPTURE,
});

// --- message-audit-core, open-message-core, simulation-core ---
export const DLMM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
export const COMPUTE = 'ComputeBudget111111111111111111111111111111';
export function inspectStructure(message, { wallet, position, pool }) {
  assert([wallet, position, pool].every(poolAddress) && new Set([wallet, position, pool]).size === 3,
    'MESSAGE_IDENTITY_INVALID');
  const { keys, requiredSigners, writable, instructions } = message;
  assert(Array.isArray(keys) && keys.length <= 64 && keys.every(poolAddress)
    && new Set(keys).size === keys.length && keys[0] === wallet, 'MESSAGE_ACCOUNT_KEYS_INVALID');
  assert(Array.isArray(requiredSigners) && requiredSigners.length === 2 && requiredSigners[0] === wallet
    && requiredSigners[1] === position, 'MESSAGE_SIGNER_SCOPE_MISMATCH');
  assert(Array.isArray(writable) && writable.length === keys.length && writable.every((v) => typeof v === 'boolean')
    && writable[0] && writable[1], 'MESSAGE_WRITABLE_INVALID');
  assert(Array.isArray(instructions) && intIn(instructions.length, 1, 12), 'MESSAGE_INSTRUCTION_COUNT_INVALID');
  const blockers = [], names = [];
  for (const ix of instructions) {
    assert(keys.includes(ix.program) && Array.isArray(ix.accounts) && ix.accounts.every((a) => keys.includes(a))
      && typeof ix.name === 'string', 'MESSAGE_INSTRUCTION_INVALID');
    names.push(ix.name);
    if (ix.program === DLMM) {
      if (!['initialize_position', 'add_liquidity_by_weight', 'add_liquidity_one_side'].includes(ix.name))
        blockers.push('UNSUPPORTED_DLMM_INSTRUCTION');
      if (!ix.accounts.includes(pool) || !ix.accounts.includes(position) || !ix.accounts.includes(wallet))
        blockers.push('EXPECTED_ACCOUNTS_MISSING');
    } else if (ix.program === COMPUTE) {
      if (!['set_compute_unit_limit', 'set_compute_unit_price'].includes(ix.name) || ix.accounts.length)
        blockers.push('UNSUPPORTED_COMPUTE_INSTRUCTION');
    } else blockers.push('UNSUPPORTED_PROGRAM');
  }
  const liq = names.filter((n) => n === 'add_liquidity_by_weight' || n === 'add_liquidity_one_side');
  if (names.filter((n) => n === 'initialize_position').length !== 1 || liq.length !== 1
    || names.indexOf('initialize_position') > names.indexOf(liq[0])) blockers.push('OPEN_SEQUENCE_UNSUPPORTED');
  return { status: blockers.length ? 'STRUCTURAL_BLOCKED' : 'STRUCTURE_OBSERVED_UNVERIFIED', ...RO,
    signingAvailable: false, blockers: [...new Set(blockers)],
    accounts: keys.map((address, i) => ({ address, signer: requiredSigners.includes(address), writable: writable[i] })),
    instructions, limitations: ['Only outer instruction identity and account scope observed.'] };
}
export function feeEvidence({ feeLamports, slot, valid, feeCapRaw, nativeSolRaw, minReserveRaw }) {
  assert(intIn(slot) && typeof valid === 'boolean', 'FEE_CONTEXT_INVALID');
  assert(intIn(feeLamports), 'MESSAGE_FEE_UNAVAILABLE');
  const fee = BigInt(feeLamports), cap = r64(feeCapRaw, 'INVALID_RAW_AMOUNT');
  const balance = r64(nativeSolRaw, 'INVALID_RAW_AMOUNT'), reserve = r64(minReserveRaw, 'INVALID_RAW_AMOUNT');
  return {
    status: !valid ? 'BLOCKHASH_INVALID' : fee > cap ? 'FEE_CAP_EXCEEDED'
      : fee + reserve > balance ? 'FEE_AND_RESERVE_EXCEED_BALANCE' : 'FEE_OBSERVED_ONLY',
    feeLamportsRaw: fee.toString(), feeCapRaw: cap.toString(), nativeSolRaw: balance.toString(),
    minReserveRaw: reserve.toString(),
    remainingAfterFeeAndReserveRaw: balance >= fee + reserve ? (balance - fee - reserve).toString() : null,
    slot, blockhashValid: valid, ...RO, signingAvailable: false,
    limitations: ['Fee for exact message only; not a sufficiency check.'],
  };
}
export function checkOpenInstructions(message, expected) {
  const structural = inspectStructure(message, expected), sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  assert(structural.status === 'STRUCTURE_OBSERVED_UNVERIFIED', 'STRUCTURE_BLOCKED');
  const list = message.instructions, init = list.find((i) => i.name === 'initialize_position');
  const add = list.find((i) => i.name === 'add_liquidity_by_weight' || i.name === 'add_liquidity_one_side');
  const compute = list.filter((i) => i.program === COMPUTE);
  assert(compute.length <= 2 && new Set(compute.map((i) => i.name)).size === compute.length
    && list.slice(0, compute.length).every((i) => i.program === COMPUTE), 'COMPUTE_SEQUENCE_INVALID');
  assert(sameJson(init.accounts, expected.initAccounts) && sameJson(add.accounts, expected.depositAccounts),
    'ACCOUNT_ROLE_MISMATCH');
  assert(init.program === DLMM && add.program === DLMM && init.args?.lowerBinId === expected.lowerBinId
    && init.args?.width === expected.width, 'POSITION_RANGE_MISMATCH');
  assert(add.name === expected.depositName && add.args?.activeId === expected.activeId
    && add.args?.maxActiveBinSlippage === expected.maxActiveBinSlippage, 'DEPOSIT_GRID_MISMATCH');
  assert(add.args.amountXRaw === expected.amountXRaw, 'DEPOSIT_X_MISMATCH');
  assert(add.args.amountYRaw === expected.amountYRaw, 'DEPOSIT_Y_MISMATCH');
  assert(sameJson(add.args.weights, expected.weights), 'DEPOSIT_WEIGHT_MISMATCH');
  const allowed = new Set([...expected.initAccounts, ...expected.depositAccounts, DLMM, COMPUTE]);
  assert(message.keys.every((k) => allowed.has(k)), 'UNEXPECTED_ACCOUNT');
  const mustWrite = new Set(expected.writableAccounts);
  assert(message.keys.every((k, i) => message.writable[i] === mustWrite.has(k))
    && [...mustWrite].every((k) => message.keys.includes(k)), 'WRITABLE_ROLE_MISMATCH');
  return { status: 'OUTER_ROLES_AND_ARGS_CHECKED_UNVERIFIED', ...RO, signingAvailable: false, structural,
    limitations: ['No CPI or program binary semantics verified.'] };
}
export function checkFunding({ nativeSolRaw, memeAtaRaw, wsolAtaRaw, amountXRaw, amountYRaw, feeLamports, feeCapRaw,
  minReserveRaw, rentReferenceRaw, rentCapRaw, slot, valid }) {
  const fee = feeEvidence({ feeLamports, slot, valid, feeCapRaw, nativeSolRaw, minReserveRaw });
  const n = r64(nativeSolRaw, 'RAW_INVALID'), x = r64(memeAtaRaw, 'RAW_INVALID'), y = r64(wsolAtaRaw, 'RAW_INVALID');
  const dx = r64(amountXRaw, 'RAW_INVALID'), dy = r64(amountYRaw, 'RAW_INVALID');
  const rent = r64(rentReferenceRaw, 'RAW_INVALID'), cap = r64(rentCapRaw, 'RAW_INVALID');
  const reserve = r64(minReserveRaw, 'RAW_INVALID'), f = r64(fee.feeLamportsRaw, 'RAW_INVALID');
  const blockers = [...(fee.status !== 'FEE_OBSERVED_ONLY' ? [fee.status] : []),
    ...(rent > cap ? ['RENT_REFERENCE_EXCEEDS_CAP'] : []),
    ...(n < f + cap + reserve ? ['NATIVE_SOL_CAP_BUDGET_INSUFFICIENT'] : []),
    ...(x < dx ? ['MEME_ATA_INSUFFICIENT'] : []), ...(y < dy ? ['WSOL_ATA_INSUFFICIENT'] : [])];
  return { status: blockers.length ? 'BLOCKED' : 'CAP_BUDGET_DIAGNOSTIC_ONLY', ...RO, signingAvailable: false,
    blockers, fee, rentReferenceRaw: rent.toString(), rentCapRaw: cap.toString(),
    nativeRequiredWithCapRaw: (f + cap + reserve).toString(), memeRequiredRaw: dx.toString(),
    wsolRequiredRaw: dy.toString(), limitations: ['Rent reference is based on locally declared account size.'] };
}
export function decodeOpenArgs(name, bytes, side) {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (name === 'initialize_position') {
    return assert(bytes.length === 16, 'INIT_DATA_LENGTH'),
    { lowerBinId: d.getInt32(8, true), width: d.getInt32(12, true) };
  }
  const one = name === 'add_liquidity_one_side';
  assert(one || name === 'add_liquidity_by_weight', 'DEPOSIT_TYPE_INVALID');
  const start = one ? 16 : 24;
  assert(bytes.length >= start + 12, 'DEPOSIT_DATA_LENGTH');
  const first = d.getBigUint64(8, true), second = one ? 0n : d.getBigUint64(16, true);
  assert(!one || ['X', 'Y'].includes(side), 'DEPOSIT_SIDE_INVALID');
  const count = d.getUint32(start + 8, true);
  assert(count > 0 && count < 26 && bytes.length === start + 12 + count * 6, 'DEPOSIT_DATA_LENGTH');
  const weights = Array.from({ length: count }, (_, i) => ({
    binId: d.getInt32(start + 12 + i * 6, true), weight: d.getUint16(start + 16 + i * 6, true) }));
  assert(weights.every((b, i) => b.weight > 0 && (!i || b.binId > weights[i - 1].binId))
    && weights.reduce((n, b) => n + b.weight, 0) <= 65535, 'DEPOSIT_WEIGHT_INVALID');
  return { amountXRaw: (one && side === 'Y' ? 0n : first).toString(),
    amountYRaw: (one && side === 'Y' ? first : second).toString(),
    activeId: d.getInt32(start, true), maxActiveBinSlippage: d.getInt32(start + 4, true), weights };
}
export function reconcileOpenSimulation({ before, after, bins, expected, feeRaw, rentCapRaw, reserveRaw,
  maxAmountErrorBps }) {
  const r = (v) => r64(v, 'SIM_RAW_INVALID'), blockers = [], block = (c) => blockers.push(c);
  assert(intIn(maxAmountErrorBps, 0, 10000), 'SIM_TOLERANCE_REQUIRED');
  const x = r(before.memeRaw) - r(after.memeRaw), y = r(before.wsolRaw) - r(after.wsolRaw);
  const sol = r(before.nativeRaw) - r(after.nativeRaw), rent = r(after.positionRentRaw), fee = r(feeRaw);
  assert(x >= 0n && y >= 0n && sol >= 0n, 'SIM_UNEXPECTED_WALLET_CREDIT');
  if (x > r(expected.amountXRaw) || y > r(expected.amountYRaw)) block('SIM_DEPOSIT_CAP_EXCEEDED');
  if (r(after.vaultXRaw) - r(before.vaultXRaw) !== x || r(after.vaultYRaw) - r(before.vaultYRaw) !== y)
    block('SIM_VAULT_DELTA_MISMATCH');
  if (sol !== rent + fee) block('SIM_NATIVE_DEBIT_MISMATCH');
  if (rent > r(rentCapRaw) || r(after.nativeRaw) < r(reserveRaw)) block('SIM_RENT_OR_RESERVE_CAP');
  assert(Array.isArray(bins) && bins.length > 0 && Array.isArray(expected.rows) && expected.rows.length > 0,
    'SIM_BINS_MISSING');
  const targets = new Map(expected.rows.map((b) => [b.binId, b]));
  assert(targets.size === expected.rows.length && new Set(bins.map((b) => b.binId)).size === bins.length,
    'SIM_BINS_DUPLICATE');
  const rows = bins.map((b) => {
    const dx = r(b.afterX) - r(b.beforeX), dy = r(b.afterY) - r(b.beforeY), s = r(b.supply);
    const share = r(b.share), beforeSupply = r(b.beforeSupply);
    assert(dx >= 0n && dy >= 0n && share <= s && s >= beforeSupply, 'SIM_BIN_DELTA_INVALID');
    if (share !== s - beforeSupply) block('SIM_SHARE_DELTA_MISMATCH');
    const t = targets.get(b.binId);
    if (!t && (dx || dy || share)) block('SIM_OUTSIDE_RANGE_CHANGE');
    if (t && !share) block('SIM_TARGET_BIN_NO_SHARE');
    const principalX = s ? (share * r(b.afterX)) / s : 0n, principalY = s ? (share * r(b.afterY)) / s : 0n;
    return { binId: b.binId, depositXRaw: dx.toString(), depositYRaw: dy.toString(),
      principalXRaw: principalX.toString(), principalYRaw: principalY.toString(),
      targetXRaw: t?.memeRaw ?? '0', targetYRaw: t?.solRaw ?? '0' };
  });
  assert([...targets.keys()].every((id) => rows.some((b) => b.binId === id)), 'SIM_TARGET_BIN_MISSING');
  if (sumBig(rows.map((b) => r(b.depositXRaw))) !== x || sumBig(rows.map((b) => r(b.depositYRaw))) !== y)
    block('SIM_BIN_VAULT_MISMATCH');
  const metric = (side) => {
    const target = sumBig(rows.map((b) => r(b['target' + side + 'Raw'])));
    const actual = sumBig(rows.map((b) => r(b['deposit' + side + 'Raw'])));
    const err = sumBig(rows.map((b) => absBig(r(b['target' + side + 'Raw']) - r(b['deposit' + side + 'Raw']))));
    const bps = target ? (err * 10000n + target - 1n) / target : err ? 10001n : 0n;
    return { targetRaw: target.toString(), depositRaw: actual.toString(), absoluteErrorRaw: err.toString(),
      errorBps: bps.toString() };
  };
  const meme = metric('X'), wsol = metric('Y');
  if (BigInt(meme.errorBps) > BigInt(maxAmountErrorBps) || BigInt(wsol.errorBps) > BigInt(maxAmountErrorBps))
    block('SIM_BIN_AMOUNT_ERROR_EXCEEDED');
  return { status: blockers.length ? 'SIMULATION_RECONCILIATION_BLOCKED' : 'LOCAL_SIMULATION_RECONCILED_UNVERIFIED',
    ...RO, signingAvailable: false, blockers: [...new Set(blockers)], nativeDebitRaw: sol.toString(),
    feeRaw: fee.toString(), positionRentRaw: rent.toString(), meme, wsol,
    principalXRaw: sumBig(rows.map((b) => r(b.principalXRaw))).toString(),
    principalYRaw: sumBig(rows.map((b) => r(b.principalYRaw))).toString(), rows,
    limitations: ['Simulated account deltas only; principal is floor share/supply estimate.'] };
}

// --- terminal-core & research-replay ---
const allocBounds = Object.freeze({ maxInventoryRatio: [0, 1], maxInventoryTokens: [0], minSolReserve: [0],
  maxLossSol: [0], stressDrop: [0, 1], maxBinShare: [Number.MIN_VALUE, 1], operationCostSol: [0],
  feeBps: [0, 9999], protocolShare: [0, 1], slippageBps: [0, 9999] });
const regimeKeys = ['regimeLookback', 'regimeMinObservations', 'trendEfficiencyThreshold', 'trendLogReturnThreshold',
  'stressLogReturnThreshold', 'holderOutflowThreshold', 'toxicMarkoutBps', 'toxicMarkoutMinSamples'];
const parseRiskConfig = (input, bounds) => Object.fromEntries(Object.entries(bounds).map(([k, [lo, hi]]) => (
  assert(finite(input?.[k], lo, hi), 'INVALID_RISK_' + k), [k, input[k]])));
export function marketModelOverrides(input = {}) {
  assert(input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every((k) => regimeKeys.includes(k)), 'INVALID_MARKET_MODEL_KEY');
  const checked = engineConfig(input);
  return Object.fromEntries(Object.keys(input).map((k) => [k, checked[k]]));
}
export function toRaw(value, decimals) {
  assert(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) && value.length <= 40 && validDecX(decimals),
    'INVALID_AMOUNT');
  const [whole, frac = ''] = value.split('.');
  assert(frac.length <= decimals, 'AMOUNT_PRECISION_EXCEEDED');
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
  return assert(raw <= BigInt(Number.MAX_SAFE_INTEGER), 'AMOUNT_EXCEEDS_MODEL_PRECISION'), raw.toString();
}
export function currentMarket(state, pool, now, maxAgeMs) {
  assert(poolAddress(pool) && state?.pool === pool && state.schemaVersion === 1 && !state.decisionReady
    && Number.isSafeInteger(state.sequence), 'STATE_IDENTITY_MISMATCH');
  const m = extractMarket(state);
  assert(freshInt(m.receivedAt, now, maxAgeMs), 'MARKET_LOCAL_RECEIPT_STALE');
  return assert(validDecX(m.decimalsX), 'MINT_PRECISION_UNSUPPORTED'), m;
}
export function requestFromDraft(d, m) {
  chk(d, { kind: 'UX_DRAFT_NOT_ENGINE_REQUEST', schemaVersion: 1, pool: m.pool,
    capitalScope: 'USER_DECLARED_ALLOCATION', allowDispose: false }, 'DRAFT_IDENTITY_MISMATCH');
  assert(['sol', 'holding'].includes(d.entry) && ['balanced', 'defensive', 'growth'].includes(d.goal)
    && intIn(d.horizonSeconds, 1, 30 * 86400), 'INVALID_REQUEST');
  const solRaw = toRaw(d.solHuman, m.decimalsY), memeRaw = toRaw(d.memeHuman, m.decimalsX);
  assert(d.entry === 'sol' ? BigInt(solRaw) > 0n && BigInt(memeRaw) === 0n : BigInt(memeRaw) > 0n,
    'INVALID_ENTRY_ASSETS');
  const riskConfig = { ...parseRiskConfig(d.riskConfig, allocBounds), ...marketModelOverrides(d.marketModel) };
  assert(riskConfig.minSolReserve + riskConfig.operationCostSol <= Number(solRaw) / 10 ** m.decimalsY,
    'SOL_RESERVE_AND_COST_EXCEED_BUDGET');
  return { pool: m.pool, entry: d.entry, goal: d.goal, horizonSeconds: d.horizonSeconds,
    capitalScope: 'USER_DECLARED_ALLOCATION', allowDispose: false, solRaw, memeRaw, riskConfig };
}
export function reviewMatches(review, m, now) {
  const t = Math.floor(now / 1000);
  assert(review?.pool === m.pool && sameSnapshot({ slot: review.marketSlot, rawHash: review.marketRawHash }, m)
    && review.mintX === m.mintX && review.mintY === m.mintY, 'REVIEW_SNAPSHOT_MISMATCH');
  assert(intIn(review.asOf, 0, t) && intIn(review.maxAgeSeconds, 1, 600) && t - review.asOf <= review.maxAgeSeconds,
    'REVIEW_STALE_OR_INVALID');
  const latest = review.observations?.at(-1);
  assert(intIn(review.marketObservedAt, 0, t) && t - review.marketObservedAt <= review.maxAgeSeconds
    && intIn(latest?.t, 0, t) && t - latest.t <= review.maxAgeSeconds, 'REVIEW_OBSERVATION_STALE');
}
export function positionCapture(state, m, address, now, maxAgeMs) {
  assert(poolAddress(address), 'INVALID_POSITION_ADDRESS');
  const stream = state?.streams?.['position:' + address], p = stream?.evidence?.report, snap = p?.snapshot;
  assert(stream?.status === 'CAPTURED_UNVERIFIED' && p?.status === 'POSITION_CALCULATED_UNVERIFIED'
    && p.position === address && p.pool === state.pool, 'POSITION_CAPTURE_UNAVAILABLE');
  assert(freshInt(stream.receivedAt, now, maxAgeMs - 1), 'POSITION_CAPTURE_STALE');
  assert(poolAddress(p.owner) && intIn(p.slot) && hash(p.rawHash) && snap?.position === address
    && snap.pool === state.pool && snap.slot === p.slot && validQuoteOrientation(snap.tokenOrientation, snap.decimalsY)
    && snap.tokenExtensions === false && validDecX(snap.decimalsX), 'POSITION_IDENTITY_MISMATCH');
  assert(Number.isSafeInteger(p.lowerBinId) && Number.isSafeInteger(p.upperBinId) && p.lowerBinId <= p.upperBinId,
    'POSITION_RANGE_INVALID');
  const common = sameSnapshot(p, m) && snap.decimalsX === m.decimalsX && snap.decimalsY === m.decimalsY
    && snap.binStep === String(m.binStep) && stream.evidence.commonMarketCapture === true;
  return { report: p, commonMarketCapture: common,
    rangeState: common ? (m.activeId < p.lowerBinId ? 'BELOW_RANGE'
      : m.activeId > p.upperBinId ? 'ABOVE_RANGE' : 'IN_RANGE') : 'UNKNOWN',
    expiresAt: stream.receivedAt + maxAgeMs };
}
export function managementRequest(policy, m, p) {
  chk(policy, { schemaVersion: 1, pool: m.pool, position: p.position, owner: p.owner,
    capitalScope: 'USER_DECLARED_ALLOCATION', allowDispose: false }, 'MANAGEMENT_POLICY_IDENTITY_MISMATCH');
  assert(['balanced', 'defensive', 'growth'].includes(policy.goal) && intIn(policy.horizonSeconds, 1, 30 * 86400),
    'INVALID_MANAGEMENT_HORIZON');
  const solRaw = toRaw(policy.extraSolHuman, m.decimalsY), memeRaw = toRaw(policy.extraMemeHuman, m.decimalsX);
  const riskConfig = parseRiskConfig(policy.riskConfig,
    { ...allocBounds, cooldownSeconds: [0], maxRebalances: [0], maxTurnoverSol: [0] });
  assert(Number.isSafeInteger(riskConfig.cooldownSeconds) && Number.isSafeInteger(riskConfig.maxRebalances),
    'INVALID_MANAGEMENT_COUNTER_LIMIT');
  return { pool: m.pool, position: p.position, entry: 'position', goal: policy.goal,
    horizonSeconds: policy.horizonSeconds, capitalScope: 'USER_DECLARED_ALLOCATION',
    allowDispose: false, solRaw, memeRaw, riskConfig };
}
export function marketDisplay(m, limit = 1500) {
  assert(validDecX(m?.decimalsX) && validQuoteDecimals(m?.decimalsY) && Array.isArray(m?.bins)
    && Number.isInteger(m?.activeId), 'INVALID_MARKET_DISPLAY');
  let totalX = 0n, totalY = 0n;
  const rows = m.bins.map((b) => {
    assert(Number.isInteger(b?.binId) && amt64(b.amountXRaw) && amt64(b.amountYRaw)
      && typeof b.priceQ64Raw === 'string' && /^[1-9]\d{0,38}$/.test(b.priceQ64Raw), 'INVALID_MARKET_BIN');
    totalX += BigInt(b.amountXRaw), totalY += BigInt(b.amountYRaw);
    const px = (Number(BigInt(b.priceQ64Raw)) / 2 ** 64) * 10 ** (m.decimalsX - m.decimalsY);
    return { binId: b.binId, priceSolPerMeme: px, amountXRaw: b.amountXRaw, amountYRaw: b.amountYRaw };
  }).sort((a, b) => a.binId - b.binId);
  const activeIndex = rows.findIndex((b) => b.binId === m.activeId);
  assert(activeIndex >= 0, 'ACTIVE_BIN_MISSING');
  const end = Math.min(rows.length, Math.max(0, activeIndex - Math.floor(limit / 2)) + limit);
  return { kind: 'POOL_OBSERVATION_ONLY', pool: m.pool ?? null, slot: m.slot ?? null, rawHash: m.rawHash ?? null,
    activeId: m.activeId, activeBinPriceSolPerMeme: rows[activeIndex].priceSolPerMeme,
    totalBins: rows.length, totalXRaw: totalX.toString(), totalYRaw: totalY.toString(),
    truncated: rows.length > limit, rows: rows.slice(Math.max(0, end - limit), end) };
}
const scopedPaths = new Set(['research-catalog', 'paper-context', 'paper-reports', 'paper-status',
  'input-status', 'monitor', 'diagnostics', 'pool-info', 'price-history', 'state'].map((k) => '/api/terminal/' + k));
export function scopedTerminalRequest(urlStr, defaultPool) {
  assert(typeof urlStr === 'string' && urlStr.startsWith('/') && !urlStr.startsWith('//'), 'INVALID_TERMINAL_PATH');
  const u = new URL('http://local' + urlStr), pools = u.searchParams.getAll('pool');
  for (const k of u.searchParams.keys()) assert(k === 'pool', 'UNKNOWN_QUERY_PARAM');
  assert(pools.length <= 1, 'DUPLICATE_POOL_PARAM');
  if (pools.length === 1) {
    assert(scopedPaths.has(u.pathname) && poolAddress(pools[0]), 'POOL_SCOPE_UNSUPPORTED');
    return { path: u.pathname, pool: pools[0] };
  }
  return { path: u.pathname, pool: defaultPool };
}
export function replayRequest(manifest, files, { pool, snapshotId, draft = null, mode = 'plans',
  position = null, policy = null }) {
  assert(poolAddress(pool) && hash(snapshotId) && manifest?.pool === pool && manifest.snapshotId === snapshotId
    && files instanceof Map, 'REPLAY_SCOPE_INVALID');
  snapshotFileList(manifest);
  const state = JSON.parse(files.get('state.json').toString('utf8')), m = extractMarket(state);
  assert(m.pool === pool && m.slot === manifest.marketSlot && m.rawHash === manifest.marketRawHash,
    'REPLAY_MARKET_MISMATCH');
  const revRaw = files.get('review.json'), review = revRaw ? JSON.parse(revRaw.toString('utf8')) : null;
  let req = null, owner = null;
  if (mode === 'management') {
    assert(poolAddress(position) && policy, 'REPLAY_MANAGEMENT_POLICY_REQUIRED');
    const p = positionCapture(state, m, position, m.receivedAt + 1, 600000).report;
    owner = p.owner, req = managementRequest(policy, m, p);
  } else if (draft) req = requestFromDraft(draft, m);
  return { market: m, request: req, review, evidence: review ? reviewEvidenceRefs(review) : [], owner };
}
export function replayResult({ manifest, request, report, sourceHashes, generatedAt,
  policyHash = null, owner = null }) {
  chk(manifest, { pool: poolAddress, snapshotId: hash, marketSlot: (v) => intIn(v), marketRawHash: hash },
    'REPLAY_MANIFEST_INVALID');
  chk(report, { pool: manifest.pool, reviewId: (v) => v == null, status: 'RESEARCH_DIAGNOSTIC_UNVERIFIED', ...RO },
    'REPLAY_REPORT_MISMATCH');
  assert(request?.pool === manifest.pool && report.market?.slot === manifest.marketSlot
    && report.market?.rawHash === manifest.marketRawHash, 'REPLAY_REPORT_MISMATCH');
  assert(Array.isArray(sourceHashes) && sourceHashes.length > 0
    && sourceHashes.every((x) => typeof x?.path === 'string' && hash(x?.sha256)), 'REPLAY_SOURCE_HASHES_REQUIRED');
  assert(intIn(generatedAt), 'REPLAY_TIMESTAMP_INVALID');
  const mode = request.entry === 'position' ? 'management' : 'plans';
  if (mode === 'management') {
    assert(hash(policyHash) && poolAddress(owner) && poolAddress(request.position)
      && report.managementPreview?.status === 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED'
      && report.managementPreview.position?.address === request.position
      && report.managementPreview.position?.owner === owner, 'REPLAY_MANAGEMENT_MISMATCH');
  } else assert(report.planPreview?.status === 'RESEARCH_PLAN_PREVIEW_UNVERIFIED', 'REPLAY_PLAN_MISMATCH');
  const body = { schemaVersion: 1, status: 'REPLAY_RESEARCH_UNVERIFIED', scope: 'HISTORICAL_RESEARCH_ONLY',
    mode, ...pick(manifest, ['pool', 'snapshotId', 'marketSlot', 'marketRawHash']),
    position: request.position ?? null, generatedAt, policyHash: mode === 'management' ? policyHash : null,
    owner: mode === 'management' ? owner : null, sourceHashes, executionReady: false, pnlReady: false };
  return { ...body, runId: sha(JSON.stringify(body)) };
}
