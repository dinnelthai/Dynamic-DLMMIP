import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { strategyTuning } from '../engine/numeric.mjs';
import * as C from './live-contract.mjs';
import * as R from './live-research.mjs';
import * as P from './live-paper.mjs';

const { assert, atomicJson, blk, classifyErrorReason, diagnosticLog, errorCode, hash, intIn } = C;
const { lru, poolAddress, rdOptJson, RO, sanitizeDiagnosticDetail, sha, tryP, verifiedEvidence } = C;
const { acquireWriterLock, createReadRpc, withWriterLock, writePrivate } = C;
const b58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function isValidSolanaPubkey(s) {
  if (!poolAddress(s)) return false;
  let n = 0n, lead = 0, len = 0;
  for (const ch of s) {
    const d = b58.indexOf(ch);
    if (d < 0) return false;
    n = n * 58n + BigInt(d);
  }
  while (lead < s.length && s[lead] === '1') lead++;
  while (n > 0n) [len, n] = [len + 1, n >> 8n];
  return lead + len === 32;
}
const T = () => Date.now(), J = JSON.stringify, PJ = JSON.parse;
const mkDir = async (b, p) => (await mkdir(b, { recursive: true, mode: 0o700 }), mkdtemp(join(b, p)));
const rdSafe = (io) => (p, n) => io.safeDataPath(p).then((x) => io.boundedRead(x, n));
const chkHash = (rd, p, n, exp, code) => verifiedEvidence((q) => rd(q, n), p, exp, code);
const rdJson = async (rd, p, n, rErr, pErr) => {
  const b = await rd(p, n).catch((e) => { throw rErr ? Error(rErr) : e; });
  try { return { bytes: b, hash: sha(b), data: PJ(b) }; } catch (e) { throw pErr ? Error(pErr) : e; }
};
const readPolicy = async (cfg, addr, rd) => {
  const m = cfg.managementPolicies, e = m && Object.hasOwn(m, addr) ? m[addr] : null;
  assert(typeof e?.policy === 'string', 'MANAGEMENT_POLICY_NOT_CONFIGURED');
  return { ...(await rdJson(rd, e.policy, 32768, 'MANAGEMENT_POLICY_UNAVAILABLE', 'MANAGEMENT_POLICY_INVALID')),
    entry: e };
};
const writeMan = async (dir, obj) => {
  const bytes = J(obj, null, 2) + '\n';
  return await writePrivate(join(dir, 'manifest.json'), bytes), { bytes, hash: sha(bytes) };
};
const curMkt = async (loadState, s, maxAgeMs) => R.currentMarket(await loadState(s), s, T(), maxAgeMs);
const revMap = (streams, history) => Object.fromEntries(Object.entries(streams ?? {}).map(([k, v]) => {
  const ev = v.evidence, hf = k.startsWith('history:') ? {
    historyStatus: ev?.historyStatus ?? null, repairCapture: ev?.repairCapture === true, historyComplete: false,
    repairStatus: ev?.repair?.status ?? history?.[k.slice(8)]?.repair?.status ?? null,
    gapCount: ev?.gapCount ?? ev?.decoded?.gaps?.length ?? null,
    gapReasons: ev?.gapReasons ?? [...new Set((ev?.decoded?.gaps ?? []).map((g) => g.reason))].slice(0, 20),
    signatureCount: ev?.signatureCount ?? ev?.decoded?.transactions?.length ?? null,
  } : {};
  return [k, { status: v.status, reason: v.reason ?? null, detail: v.detail ?? null,
    failedScript: v.failedScript ?? null, receivedAt: v.receivedAt ?? null, ...hf }];
}));

export function createScopeService({ ROOT, DATA, pool, configuredPools, previewCfg, maxAgeMs, safeDataPath,
  boundedRead, isStopping, primaryOverview }) {
  const rd = rdSafe({ safeDataPath, boundedRead }), attempts = new Map();
  let job = null, child = null;
  const loadState = async (s = pool) => PJ(
    await rd(join(DATA, configuredPools.has(s) ? 'live' : 'live-preview', s, 'state.json'), 64e6));
  const validateScope = (s) => (assert(isValidSolanaPubkey(s), 'INVALID_POOL_ADDRESS'), s);
  function startPreview(scope) {
    if (isStopping() || configuredPools.has(scope) || previewCfg.enabled === false) return 'DISABLED';
    if (job) return job.pool === scope ? 'COLLECTING' : 'COLLECTOR_BUSY';
    const n = T(), last = attempts.get(scope);
    if (last !== undefined && n - last < 30000) return 'RETRY_COOLDOWN';
    lru(attempts, scope, n, 8);
    const cur = (job = { pool: scope });
    cur.done = (async () => {
      const dir = await mkDir(join(DATA, 'terminal'), 'preview-'), cp = join(dir, 'config.json');
      try {
        await writeFile(cp, J({ pool: scope, positions: [], references: [], pollSeconds: 60, maxAgeSeconds: 180,
          provider: previewCfg.provider ?? 'solana-rpc', idl: previewCfg.idl ?? 'data/raw/dlmm-idl.json',
          historyPages: 1, historyLimit: 1 }), { mode: 0o600 });
        if (!isStopping()) await new Promise((ok, fail) => {
          const c = (child = spawn(process.execPath, [join(ROOT, 'research/live/state-service.mjs'),
            '--config', cp, '--once', '--market-only'], { cwd: ROOT, env: process.env, stdio: 'ignore' }));
          let hard = null;
          const t = setTimeout(() => [c.kill('SIGTERM'), hard = setTimeout(() => c.kill('SIGKILL'), 1e4)], 18e4);
          const end = () => (clearTimeout(t), hard && clearTimeout(hard), child === c && (child = null));
          c.once('error', (e) => (end(), fail(e))), c.once('close', () => (end(), ok()));
        });
      } finally { await rm(dir, { recursive: true, force: true }); }
    })().catch(() => {}).finally(() => job === cur && (job = null));
    return 'COLLECTING';
  }
  const marketSummary = (m) => ({ ...C.pick(m, ['slot', 'rawHash', 'activeId', 'binStep', 'mintX', 'mintY',
    'decimalsX', 'decimalsY', 'receivedAt']), binCount: m.bins.length, expiresAt: m.receivedAt + maxAgeMs,
  display: R.marketDisplay(m) });
  async function scopedOverview(scope) {
    if (scope === pool) return primaryOverview();
    validateScope(scope);
    let market = null, sequence = null, reason = 'POOL_CAPTURE_PENDING', collection = 'IDLE';
    try {
      const s = await loadState(scope), n = T(), m = R.currentMarket(s, scope, n, maxAgeMs);
      [sequence, market] = [s.sequence, marketSummary(m)];
      if (!configuredPools.has(scope) && n - m.receivedAt >= Math.min(60000, maxAgeMs / 2)) {
        collection = startPreview(scope);
      }
    } catch {
      collection = startPreview(scope);
      reason = configuredPools.has(scope) ? 'RESEARCH_COLLECTOR_UNAVAILABLE'
        : { DISABLED: 'DYNAMIC_CAPTURE_DISABLED', COLLECTOR_BUSY: 'POOL_COLLECTOR_BUSY',
          RETRY_COOLDOWN: 'POOL_CAPTURE_RETRY_COOLDOWN' }[collection] ?? 'POOL_CAPTURE_PENDING';
    }
    return { pool: scope, sequence, status: market ? 'CAPTURED_UNVERIFIED' : 'BLOCKED',
      reason: market ? null : reason, market, collection, reviewGate: blk('POOL_RESEARCH_NOT_CONFIGURED'),
      positions: [], monitoring: [], streams: {}, ...RO, freshnessBasis: 'LOCAL_RECEIPT_ONLY',
      scope: configuredPools.has(scope) ? 'SCOPED_RESEARCH_ONLY' : 'MARKET_PREVIEW_ONLY' };
  }
  return { loadState, validateScope, marketSummary, scopedOverview,
    stop: async () => (child?.kill('SIGTERM'), job?.done) };
}

export function createMarketObservationService({ ROOT, DATA, cfg, maxAgeMs, validateScope, loadState,
  safeDataPath, boundedRead }) {
  const rd = rdSafe({ safeDataPath, boundedRead }), series = R.featureSeries(DATA), rawBase = join(DATA, 'raw');
  const extCache = new Map(), extAtt = new Map(), holdCache = new Map(), holdAtt = new Map();
  const cool = (map, k, ms, err) => (assert(T() - (map.get(k) ?? -Infinity) >= ms, err), map.set(k, T()));
  const archivedBaseline = (m) => tryP(async () => {
    const row = (await series.read(m.pool, m.mintX, 'holder')).at(-1);
    if (!row || T() - row.receivedAt > 1800000) return null;
    const dir = await safeDataPath(row.capture);
    const x = PJ(await chkHash(rd, join(dir, 'manifest.json'), 256e3, row.sha256, 'HOLDER_BASELINE_HASH'));
    assert(x.pool === m.pool && x.mint === m.mintX && x.slot === row.slot && x.receivedAt === row.receivedAt
      && x.scope === 'HOLDER_DIAGNOSTIC_ONLY' && x.distribution?.supplyConserved === true
      && x.distribution.topOwners?.length <= 100 && x.files?.length === 4, 'HOLDER_BASELINE_SCOPE');
    const names = new Set(['genesis.json', 'mint-before.json', 'holder-index.json', 'mint-after.json']);
    for (const e of x.files) assert(names.delete(e.file), 'HOLDER_BASELINE_MISSING'),
    await chkHash(rd, join(dir, e.file), 16e6, e.sha256, 'HOLDER_BASELINE_RAW_HASH');
    return assert(names.size === 0, 'HOLDER_BASELINE_MISSING'), x;
  });
  async function holderObservation(body, pinned = null) {
    const scope = validateScope(body?.pool), n = T();
    const m = pinned ?? await curMkt(loadState, scope, maxAgeMs), key = scope + ':' + m.mintX;
    const old = holdCache.get(key);
    assert(m.pool === scope && m.mintX !== 'So11111111111111111111111111111111111111112',
      m.pool === scope ? 'HOLDER_NATIVE_MINT_NOT_APPLICABLE' : 'HOLDER_PINNED_SCOPE');
    if (old && n - old.public.receivedAt < 60000) return old.public;
    cool(holdAtt, key, 60000, 'HOLDER_RETRY_COOLDOWN');
    const dir = await mkDir(rawBase, 'holder-');
    const { captureHolderFeatures } = await import('./capture-holder-features.mjs');
    const x = await captureHolderFeatures(m, { archive: (f, r) => writePrivate(join(dir, f), r) });
    const cohort = R.cohortChange(old?.internal ?? await archivedBaseline(m), x, T());
    const { ownerBalances: _ob, topOwners, ...dist } = x.distribution, { files: _f, ...summary } = x;
    const { hash: evidenceHash } = await writeMan(dir, { ...x, distribution: { ...dist, topOwners }, cohort });
    const p = { ...summary, distribution: dist, cohort, evidenceHash, capture: relative(ROOT, dir) };
    await series.add({ kind: 'holder', pool: scope, mint: m.mintX, slot: x.slot,
      receivedAt: x.receivedAt, capture: p.capture, sha256: evidenceHash });
    return lru(holdCache, key, { public: p, internal: x }, 4), p;
  }
  async function externalObservation(body, pinned = null) {
    const scope = validateScope(body?.pool), n = T(), m = pinned ?? await curMkt(loadState, scope, maxAgeMs);
    assert(m.pool === scope, 'EXTERNAL_PINNED_SCOPE');
    const cached = extCache.get(scope);
    if (cached?.marketRawHash === m.rawHash && cached.expiresAt > n) return cached;
    cool(extAtt, scope, 10000, 'EXTERNAL_RETRY_COOLDOWN');
    const dir = await mkDir(rawBase, 'external-');
    const res = await R.observeExternalMarket(m, { config: cfg.externalMarket ?? {},
      archive: (f, r) => writePrivate(join(dir, f), r) });
    const ver = await R.verifyQuoteEvidence(res, m, (f) => rd(join(dir, f), 1048576));
    const { hash: evidenceHash } = await writeMan(dir, { ...res, rawEvidenceCheck: ver });
    const capture = relative(ROOT, dir), obs = { ...res, rawEvidenceCheck: ver, capture, evidenceHash };
    await series.add({ kind: 'external', pool: scope, mint: m.mintX, slot: m.slot,
      receivedAt: res.fetchedAt, capture, sha256: evidenceHash });
    return extCache.set(scope, obs), obs;
  }
  async function captureMarketTime(m) {
    const ep = process.env.SOLANA_RPC_URL;
    assert(ep, 'CHAIN_TIME_RPC_REQUIRED');
    const rpc = createReadRpc(ep, { maxBytes: 128e3, timeoutMs: 4000, totalMs: 8000, maxAttempts: 2 });
    const dir = await mkDir(rawBase, 'market-time-'), files = [], replies = [];
    const reqs = [['genesis.json', 'getGenesisHash', []], ['slot.json', 'getSlot', [{ commitment: 'finalized' }]],
      ['block-time.json', 'getBlockTime', [m.slot]]];
    for (const [i, [name, method, params]] of reqs.entries()) {
      const request = { jsonrpc: '2.0', id: i + 1, method, params }, x = await rpc(request);
      await writePrivate(join(dir, name), x.raw);
      files.push({ file: name, request, sha256: sha(x.raw) }), replies.push(x.payload);
    }
    const fact = R.chainTimeFact({ market: m, genesisReply: replies[0], slotReply: replies[1],
      timeReply: replies[2], receivedAt: T(), maxAgeSeconds: maxAgeMs / 1000 });
    return { ...fact, capture: relative(ROOT, dir), evidenceHash: (await writeMan(dir, { ...fact, files })).hash };
  }
  async function refreshPaperFeatures(m) {
    const out = { slot: m.slot, observedAt: T(), sources: {} };
    const unavail = (e) => ({ status: 'UNAVAILABLE', reason: errorCode(e, 'FEATURE_COLLECTION_FAILED') });
    let state, reference = null, external = null, holder = null;
    const hTask = holderObservation({ pool: m.pool }, m).then(
      (v) => ([holder, out.sources.holder] = [v, { status: v.status ?? 'OBSERVED', capture: v.capture,
        evidenceHash: v.evidenceHash, gaps: v.gaps ?? [], cohortReady: !!v.cohort }]),
      (e) => (out.sources.holder = unavail(e)));
    await tryP(async () => {
      state = await loadState(m.pool);
      const stream = R.observedStream(state.streams?.references), e = stream?.evidence;
      assert(stream?.status === 'CAPTURED_UNVERIFIED' && typeof e?.capture === 'string',
        stream?.reason ?? 'METEORA_REFERENCE_STREAM_UNAVAILABLE');
      const mb = await chkHash(rd, join(ROOT, e.capture, 'manifest.json'), 16e6, e.manifestHash,
        'METEORA_REFERENCE_MANIFEST_CHANGED');
      const cand = { capture: e.capture, manifestHash: e.manifestHash, report: PJ(mb) };
      R.meteoraReferenceInputs({ m, reference: cand, now: T() }), reference = cand;
      out.sources.reference = { status: 'OBSERVED', source: 'METEORA_DLMM_SDK',
        capture: e.capture, evidenceHash: e.manifestHash };
    }, (e) => (out.sources.reference = unavail(e)));
    if (!reference && cfg.externalMarket?.fallback === true) await tryP(async () => {
      external = await externalObservation({ pool: m.pool }, m);
      out.sources.external = { status: 'OBSERVED', capture: external.capture, evidenceHash: external.evidenceHash };
    }, (e) => (out.sources.external = unavail(e)));
    await hTask;
    out.observedAt = T();
    state = (await tryP(() => loadState(m.pool))) ?? state;
    const fs = R.observedStream(state?.streams?.['history:' + m.pool]);
    out.sources.history = { status: fs?.status ?? 'UNAVAILABLE',
      reason: fs?.reason ?? fs?.evidence?.historyStatus ?? null, capture: fs?.evidence?.capture ?? null };
    try {
      out.observation = R.collectedPaperObservation({ m, reference, external, holder,
        history: state?.streams?.['history:' + m.pool], now: out.observedAt, maxAgeMs: 120000 });
      out.sources.reference = { ...out.sources.reference, status: 'OBSERVED', ...out.observation.evidence.reference };
      out.modelInputStatus = 'OBSERVED_PROXY';
    } catch (e) { [out.modelInputStatus, out.modelInputReason] = ['WAITING', errorCode(e, 'FEATURE_COLLECTION_FAILED')]; }
    return out;
  }
  return { holderObservation, externalObservation, captureMarketTime, refreshPaperFeatures,
    external: (s) => (s ? extCache.get(s) ?? null : [...extCache.values()].at(-1) ?? null),
    holder: (s, m) => holdCache.get(s + ':' + m)?.public ?? null };
}

export function createReviewService({ cfg, pool, maxAgeMs, loadState, safeDataPath, boundedRead, run,
  validateScope, marketSummary }) {
  const rd = rdSafe({ safeDataPath, boundedRead }), reports = new Map();
  const analyzeState = (o) => R.analyzeState({ readData: (p) => rd(p, 32e6), ...o });
  async function loadReview(m, n, path = cfg.review) {
    assert(path, 'REVIEW_NOT_CONFIGURED');
    const { bytes, hash, data: review } = await rdJson(rd, path, 8e6, 'REVIEW_FILE_UNAVAILABLE', 'REVIEW_JSON_INVALID');
    R.reviewMatches(review, m, n);
    const lat = review.observations.at(-1);
    assert(Array.isArray(lat.references) && lat.references.length >= 2 && lat.references.every(
      (r) => intIn(r.observedAt, 0, lat.t) && n / 1000 - r.observedAt < review.maxAgeSeconds),
    'REVIEW_REFERENCE_STALE_OR_MISSING');
    const exp = (Math.min(review.asOf, review.marketObservedAt, lat.t, ...lat.references.map((r) => r.observedAt))
      + review.maxAgeSeconds) * 1000;
    return { review, reviewBytes: bytes, reviewHash: hash, expiresAt: exp };
  }
  async function mgmtCtx(s, m, addr, n) {
    const p = R.positionCapture(s, m, addr, n, maxAgeMs);
    assert(p.commonMarketCapture, 'POSITION_MARKET_CAPTURE_MISMATCH');
    const { hash: policyHash, data: pol, entry } = await readPolicy(cfg, addr, rd);
    const request = R.managementRequest(pol, m, p.report), r = await loadReview(m, n, entry.review ?? cfg.review);
    assert(!r.review.operations || r.review.operations.position === addr, 'MANAGEMENT_HISTORY_POSITION_MISMATCH');
    return { p, request, policyHash, ...r, expiresAt: Math.min(p.expiresAt, m.receivedAt + maxAgeMs, r.expiresAt) };
  }
  async function overview() {
    const s = await loadState(), n = T();
    assert(s.pool === pool && s.schemaVersion === 1 && !s.decisionReady && Number.isSafeInteger(s.sequence),
      'STATE_IDENTITY_MISMATCH');
    const streams = revMap(s.streams, s.history);
    for (const v of Object.values(streams)) v.locallyFresh = intIn(v.receivedAt, 0, n) && n - v.receivedAt <= maxAgeMs;
    const positions = Object.entries(s.streams ?? {}).filter(([k, v]) => k.startsWith('position:')
      && v.status === 'CAPTURED_UNVERIFIED' && streams[k].locallyFresh && v.evidence?.report?.pool === pool
      && v.evidence.report.position === k.slice(9) && v.evidence.report.status === 'POSITION_CALCULATED_UNVERIFIED')
      .map(([, v]) => v.evidence.report);
    let market = null, mm = null, reason = null, reviewGate = blk('MARKET_UNAVAILABLE');
    await tryP(async () => {
      mm = R.currentMarket(s, pool, n, maxAgeMs), market = marketSummary(mm);
      await tryP(async () => {
        const r = await loadReview(mm, n);
        reviewGate = { status: 'PREFLIGHT_MATCHED_UNVERIFIED', reviewHash: r.reviewHash, expiresAt: r.expiresAt };
      }, (e) => (reviewGate = blk(errorCode(e, 'REVIEW_VALIDATION_FAILED'))));
    }, (e) => (reason = errorCode(e, 'MARKET_UNAVAILABLE')));
    const posKeys = Object.keys(s.streams ?? {}).filter((k) => k.startsWith('position:')).map((k) => k.slice(9));
    const monitoring = [];
    for (const addr of new Set([...posKeys, ...Object.keys(cfg.managementPolicies ?? {})])) {
      if (!poolAddress(addr)) continue;
      const item = { position: addr, status: 'BLOCKED', rangeState: 'UNKNOWN', reason: 'POSITION_CAPTURE_UNAVAILABLE',
        managementGate: blk('POSITION_CAPTURE_UNAVAILABLE') };
      try {
        const p = R.positionCapture(s, mm, addr, n, maxAgeMs);
        Object.assign(item, { status: 'CAPTURED_UNVERIFIED', rangeState: p.rangeState, slot: p.report.slot,
          rawHash: p.report.rawHash, expiresAt: p.expiresAt, commonMarketCapture: p.commonMarketCapture, reason: null });
        await tryP(async () => {
          assert(mm, 'MARKET_UNAVAILABLE');
          const v = await mgmtCtx(s, mm, addr, n);
          item.managementGate = { status: 'PREFLIGHT_MATCHED_UNVERIFIED', policyHash: v.policyHash,
            reviewHash: v.reviewHash, expiresAt: v.expiresAt, request: v.request };
        }, (e) => (item.managementGate = blk(errorCode(e, 'MANAGEMENT_VALIDATION_FAILED'))));
      } catch { item.reason = item.managementGate.reason = 'POSITION_CAPTURE_UNAVAILABLE'; }
      monitoring.push(item);
    }
    return { pool, sequence: s.sequence ?? null, monitoring, status: market ? 'CAPTURED_UNVERIFIED' : 'BLOCKED',
      reason, market, reviewGate, positions, streams, ...RO, freshnessBasis: 'LOCAL_RECEIPT_ONLY' };
  }
  async function preview(body, mode = 'plans') {
    const n = T(), s = await loadState(), m = R.currentMarket(s, pool, n, maxAgeMs);
    assert(body?.marketSlot === m.slot && body.marketRawHash === m.rawHash, 'MARKET_CHANGED_REFRESH_REQUIRED');
    const ctx = mode === 'management' ? await mgmtCtx(s, m, body.position, n) : null;
    if (ctx) assert(body.positionSlot === ctx.p.report.slot && body.positionRawHash === ctx.p.report.rawHash
      && body.policyHash === ctx.policyHash, 'POSITION_OR_POLICY_CHANGED_REFRESH_REQUIRED');
    const { request, review, reviewHash, expiresAt } = ctx ?? { request: R.requestFromDraft(body.draft, m),
      ...(await loadReview(m, n)) };
    assert(body.reviewHash === reviewHash, 'REVIEW_CHANGED_REFRESH_REQUIRED');
    const requestHash = sha(J(request));
    const r = await analyzeState({ state: s, req: request, review, plans: mode === 'plans',
      management: mode === 'management' });
    assert(r.pool === pool && !r.decisionReady && !r.executionReady && (!r.market || C.sameSnapshot(r.market, m)),
      'ANALYSIS_CONTRACT_MISMATCH');
    let latest = m, after = { reviewHash, expiresAt };
    if (ctx) {
      const ls = await loadState();
      latest = R.currentMarket(ls, pool, T(), maxAgeMs);
      assert(C.sameSnapshot(latest, m), 'MARKET_CHANGED_DURING_ANALYSIS');
      after = await mgmtCtx(ls, latest, body.position, T());
      assert(after.reviewHash === reviewHash && after.policyHash === ctx.policyHash
        && after.p.report.rawHash === ctx.p.report.rawHash && after.p.report.slot === ctx.p.report.slot
        && after.p.report.owner === ctx.p.report.owner, 'POSITION_OR_POLICY_CHANGED_DURING_ANALYSIS');
      if (r.managementPreview?.status === 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED') {
        assert(r.managementPreview.position?.address === body.position
          && r.managementPreview.position?.owner === ctx.p.report.owner, 'MANAGEMENT_REPORT_IDENTITY_MISMATCH');
      }
    }
    const exp = Math.min(expiresAt, after.expiresAt, m.receivedAt + maxAgeMs, latest.receivedAt + maxAgeMs);
    assert(exp > T(), 'RESEARCH_BINDING_EXPIRED_OR_CHANGED');
    return { ...r, terminalBinding: { requestHash, reviewHash,
      ...(mode === 'plans' ? { researchBudget: { solRaw: request.solRaw, memeRaw: request.memeRaw,
        allowDispose: false, minSolReserve: request.riskConfig.minSolReserve,
        operationCostSol: request.riskConfig.operationCostSol, maxBinShare: request.riskConfig.maxBinShare } } : {}),
      ...(ctx ? { position: body.position, policyHash: ctx.policyHash, positionSlot: ctx.p.report.slot,
        positionRawHash: ctx.p.report.rawHash } : {}),
      expiresAt: exp, marketSlot: m.slot, marketRawHash: m.rawHash, sequence: s.sequence,
      generatedAt: T(), scope: 'RESEARCH_ONLY' } };
  }
  function rememberReport(r, mode) {
    const n = T();
    for (const [id, v] of reports) if (v.report.terminalBinding.expiresAt <= n) reports.delete(id);
    if (r.status !== 'RESEARCH_DIAGNOSTIC_UNVERIFIED' || !r.terminalBinding || r.terminalBinding.expiresAt <= n) {
      return r;
    }
    const id = randomUUID();
    return lru(reports, id, { report: r, mode }, 16), { ...r, reviewId: id };
  }
  async function reviewCtx(body) {
    const saved = reports.get(body?.reviewId);
    assert(saved && saved.mode === body.mode, 'RESEARCH_REPORT_UNAVAILABLE');
    const r = saved.report, b = r.terminalBinding, n = T(), s = await loadState();
    const m = R.currentMarket(s, pool, n, maxAgeMs);
    const ctx = saved.mode === 'management' ? await mgmtCtx(s, m, b.position, n) : null;
    const rev = ctx ?? await loadReview(m, n);
    assert(b.expiresAt > n && m.receivedAt + maxAgeMs > n, 'RESEARCH_BINDING_EXPIRED_OR_CHANGED');
    const res = R.buildReview({ report: r, mode: saved.mode, rowIndex: body.rowIndex, wallet: body.wallet,
      market: m, position: ctx?.p.report, reviewHash: rev.reviewHash, policyHash: ctx?.policyHash, now: T() });
    res.expiresAt = Math.min(res.expiresAt, rev.expiresAt, m.receivedAt + maxAgeMs, ctx?.expiresAt ?? Infinity);
    return assert(res.expiresAt > T(), 'RESEARCH_BINDING_EXPIRED_OR_CHANGED'), { saved, r, b, m, result: res };
  }
  async function inspectReview(body) {
    const { saved, r, b, m, result } = await reviewCtx(body);
    const integerAllocation = saved.mode === 'plans'
      ? R.allocationDiagnostic({ row: r.planPreview.families[body.rowIndex].best, market: m, budget: b.researchBudget })
      : { ...blk('MANAGEMENT_INTEGER_MAPPING_PENDING'), signingAvailable: false };
    const capDir = cfg.weightDiagnostic?.inverseEnabled === true && typeof m.capture === 'string'
      ? await tryP(() => safeDataPath(m.capture)) : null;
    const { sdkWeightDiagnostic } = await import('./sdk-weight-diagnostic.mjs');
    const weightDiagnostic = await sdkWeightDiagnostic(integerAllocation, m, cfg.weightDiagnostic, capDir);
    const latest = await reviewCtx(body);
    assert(latest.saved === saved, 'RESEARCH_REPORT_UNAVAILABLE');
    return { ...result, expiresAt: R.assertSameReview(result, latest.result, T()),
      reviewId: body.reviewId, integerAllocation, weightDiagnostic };
  }
  async function capWallet(wallet, m, genesis) {
    const e = await run(['--wallet', wallet, '--mint-x', m.mintX, '--mint-y', m.mintY,
      '--decimals-x', String(m.decimalsX), '--min-slot', String(m.slot), '--genesis', genesis], 'capture-wallet.mjs');
    if (e.status === 'BLOCKED') throw Error(e.reason ?? 'WALLET_CAPTURE_FAILED');
    const val = (n = T()) => R.validateWalletEvidence(e, { wallet, mintX: m.mintX, mintY: m.mintY,
      decimalsX: m.decimalsX, marketSlot: m.slot, genesis, now: n });
    val();
    await chkHash(rd, join(e.directory, 'rpc.json'), 8e6, e.rawHash, 'WALLET_EVIDENCE_HASH_MISMATCH');
    return val(), { e, validate: val };
  }
  async function inspectWalletEvidence(body) {
    assert(cfg.walletEvidence?.enabled === true, 'WALLET_EVIDENCE_DISABLED');
    const gen = cfg.walletEvidence.expectedGenesisHash;
    assert(typeof gen === 'string' && /^[1-9A-HJ-NP-Za-km-z]{20,64}$/.test(gen), 'WALLET_EXPECTED_GENESIS_REQUIRED');
    const { result: before, m } = await reviewCtx(body), { e, validate } = await capWallet(before.wallet, m, gen);
    const { result: after } = await reviewCtx(body), n = T(), expiry = R.assertSameReview(before, after, n);
    validate(n);
    return { ...R.walletReview(e, { ...after, expiresAt: expiry }), reviewId: body.reviewId,
      ...C.pick(after, ['mode', 'rowIndex', 'pool', 'position', 'marketSlot', 'marketRawHash', 'reviewHash',
        'policyHash', 'positionSlot', 'positionRawHash']) };
  }
  async function observeWallet(body) {
    assert(poolAddress(body?.pool) && poolAddress(body.wallet), 'WALLET_CAPTURE_ARGUMENTS_INVALID');
    const scope = validateScope(body.pool), m = await curMkt(loadState, scope, maxAgeMs);
    const { e } = await capWallet(body.wallet, m, C.GENESIS);
    return { pool: scope, mintX: m.mintX, mintY: m.mintY, ...R.walletReview(e, { expiresAt: e.receivedAt + 30000 }) };
  }
  return { loadReview, overview, preview, rememberReport, inspectReview, inspectWalletEvidence, observeWallet };
}

export function createMonitorService({ DATA, cfg, pool, locks, isStopping, overview, preview }) {
  let timer = null, job = null, lock = null, lockPath = null, file = null, cursor = 0, err = null, lastCycle = null;
  const enabled = cfg.monitoring?.enabled === true, sec = cfg.monitoring?.intervalSeconds ?? 30;
  assert(intIn(sec, 15, 600), 'INVALID_MONITOR_INTERVAL');
  let ledger = P.emptyLedger(pool);
  const recBlk = (a, reason) => (ledger = P.record(ledger, a, { status: 'BLOCKED', reason, flags: [] }, T()));
  const persist = () => atomicJson(file, ledger);
  const closeLk = async () => lock && (await lock.close(), await unlink(lockPath).catch(() => {}), lock = null);
  async function cycle() {
    if (isStopping() || err) return;
    const rel = locks.acquire('analysis');
    if (!rel) return;
    try {
      const addrs = Object.keys(cfg.managementPolicies ?? {}).filter(poolAddress).sort(), ready = [];
      let state;
      try { state = await overview(); } catch {
        return addrs.forEach((a) => recBlk(a, 'STATE_UNAVAILABLE')), await persist(), void (lastCycle = T());
      }
      for (const a of addrs) {
        const x = state.monitoring.find((v) => v.position === a), g = x?.managementGate, m = state.market, n = T();
        if (!m || !x || x.status !== 'CAPTURED_UNVERIFIED' || g?.status !== 'PREFLIGHT_MATCHED_UNVERIFIED'
          || g.expiresAt <= n) {
          recBlk(a, g?.reason ?? x?.reason ?? 'MONITOR_EVIDENCE_UNAVAILABLE');
          continue;
        }
        const body = { position: a, positionSlot: x.slot, positionRawHash: x.rawHash, marketSlot: m.slot,
          marketRawHash: m.rawHash, reviewHash: g.reviewHash, policyHash: g.policyHash };
        const key = P.observationKey(body), prev = ledger.current[a];
        if (prev?.key === key && prev.expiresAt > n) continue;
        if (prev?.status !== 'PENDING') ledger = P.record(ledger, a, { status: 'PENDING',
          reason: 'NEW_EVIDENCE_AWAITING_EVALUATION', flags: [] }, n);
        ready.push(body);
      }
      if (ready.length && !isStopping()) {
        const addr = addrs.find((_, i) => i >= cursor && ready.some((b) => b.position === addrs[i]))
          ?? addrs.find((a) => ready.some((b) => b.position === a));
        cursor = (addrs.indexOf(addr) + 1) % addrs.length;
        const body = ready.find((b) => b.position === addr);
        await tryP(async () => (ledger = P.record(ledger, addr, P.summarizeRisk(await preview(body, 'management'),
          body, T()), T())), (e) => recBlk(addr, errorCode(e, 'MONITOR_VALIDATION_FAILED')));
      }
      await persist(), lastCycle = T();
    } catch { [err, ledger] = ['MONITOR_STORAGE_OR_CYCLE_FAILED', { ...ledger, current: {} }]; }
    finally { rel(); }
  }
  async function start() {
    try {
      if (!enabled) return;
      const dir = join(DATA, 'terminal', 'monitor', pool);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      [file, lockPath] = [join(dir, 'ledger.json'), join(dir, 'writer.lock')];
      lock = await acquireWriterLock(lockPath);
      try {
        await lock.writeFile(String(process.pid));
        try { ledger = P.recoverLedger(PJ(await readFile(file, 'utf8')), pool); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        await persist();
      } catch (e) { await closeLk(); throw e; }
      const tick = () => (!isStopping() && !job ? (job = cycle().finally(() => (job = null))) : null);
      timer = setInterval(tick, sec * 1000), tick();
    } catch { err = 'MONITOR_RECOVERY_OR_LOCK_FAILED'; }
  }
  return { start, stop: async () => (clearInterval(timer), await job, closeLk()), publicMonitor: () => {
    const n = T();
    return { pool, enabled, intervalSeconds: sec, lastCycleAt: lastCycle, storageError: err, ...RO, historyLimit: 500,
      events: ledger.events.slice(-100),
      current: Object.fromEntries(Object.entries(ledger.current).map(([k, v]) => [k, P.visibleObservation(v, n)])) };
  } };
}

export function createPositionService({ ROOT, DATA, cfg, previewCfg, maxAgeMs, validateScope, loadState,
  safeDataPath, boundedRead, run }) {
  const rd = rdSafe({ safeDataPath, boundedRead }), ledgerStore = P.incrementalLedgerStore(DATA, rd);
  let lastAcc = 0;
  const indexes = new Map(), obsMap = new Map();
  async function readPositionIndex(body) {
    const scope = validateScope(body?.pool), wallet = validateScope(body?.wallet), key = scope + ':' + wallet;
    const old = indexes.get(key);
    if (old && old.expiresAt > T() && T() - old.receivedAt < 30000) return old;
    const r = await run(['--pool', scope, '--owner', wallet, '--provider', previewCfg.provider ?? 'solana-rpc'],
      'discover-positions.mjs', 40000);
    assert(r.status === 'INDEX_CAPTURED_UNVERIFIED', 'POSITION_INDEX_RPC_FAILED');
    const path = await safeDataPath(r.directory), m = PJ(await rd(join(path, 'manifest.json'), 4e6));
    await chkHash(rd, join(path, 'accounts.json'), 4e6, m.rawHash, 'POSITION_INDEX_HASH_MISMATCH');
    assert(r.slot === m.slot && r.count === m.positions?.length, 'POSITION_INDEX_HASH_MISMATCH');
    const x = P.positionIndex(m, scope, wallet);
    return lru(indexes, key, x, 8), x;
  }
  async function readPositionDetail(body) {
    const scope = validateScope(body?.pool), wallet = validateScope(body?.wallet);
    const pos = validateScope(body?.position), idx = indexes.get(scope + ':' + wallet);
    assert(idx && idx.expiresAt > T() && idx.positions.some((p) => p.address === pos),
      'POSITION_INDEX_REFRESH_REQUIRED');
    let addrs = [pos];
    for (let i = 0; i < 3; i++) {
      const r = await run(['--pool', scope, '--provider', previewCfg.provider ?? 'solana-rpc',
        ...addrs.flatMap((a) => ['--account', a])], '../capture-accounts.mjs', 40000);
      const path = await safeDataPath(r.directory), m = PJ(await rd(join(path, 'manifest.json'), 16e6));
      assert(m.pool === scope && m.commitment === 'finalized' && intIn(m.contextSlot, idx.slot)
        && m.contextSlot === r.contextSlot && typeof m.raw?.sha256 === 'string', 'POSITION_CAPTURE_CONTEXT_INVALID');
      const report = await run(['--capture', path, '--idl', previewCfg.idl ?? 'data/raw/dlmm-idl.json',
        '--position', pos, '--owner', wallet, '--observe-v2'], 'inspect-position.mjs', 15000);
      assert(report.pool === scope && report.position === pos && report.slot === m.contextSlot
        && report.rawHash === m.raw.sha256, 'POSITION_CAPTURE_MISMATCH');
      if (['POSITION_CALCULATED_UNVERIFIED', 'V2_POSITION_OBSERVATION_UNVERIFIED'].includes(report.status)
        || report.reason === 'POSITION_BIN_VERSION_UNSUPPORTED') {
        const detail = P.positionDetail(report, { pool: scope, wallet, position: pos, slot: m.contextSlot,
          rawHash: m.raw.sha256 });
        if (!detail.snapshot) return detail;
        const mkt = await curMkt(loadState, scope, maxAgeMs), recAt = Date.parse(m.receivedAt);
        assert(intIn(recAt, 0, T()) && T() - recAt < 180000, 'POSITION_CAPTURE_RECEIPT_INVALID');
        await chkHash(rd, join(path, 'accounts.json'), 32e6, m.raw.sha256, 'POSITION_RAW_HASH_MISMATCH');
        const obs = P.positionObservation(detail, mkt, recAt), bytes = J(report);
        const dir = await mkDir(join(DATA, 'position-observations', scope, pos), 'obs-');
        await writePrivate(join(dir, 'position.json'), bytes);
        const saved = { ...obs, reportHash: sha(bytes), capture: relative(ROOT, path),
          reportPath: relative(ROOT, join(dir, 'position.json')) };
        await writeMan(dir, saved);
        return lru(obsMap, scope + ':' + wallet + ':' + pos, saved, 16), { ...detail, observation: saved };
      }
      assert(Array.isArray(report.requiredAccounts), 'POSITION_DETAIL_UNAVAILABLE');
      const next = [...new Set([...addrs, ...report.requiredAccounts.map(validateScope)])].filter((a) => a !== scope);
      assert(next.length > addrs.length && next.length <= 99, 'POSITION_DETAIL_INCOMPLETE');
      addrs = next;
    }
    throw Error('POSITION_CAPTURE_INCOMPLETE');
  }
  async function positionAccounting(body) {
    const scope = validateScope(body?.pool), wallet = validateScope(body?.wallet);
    const pos = validateScope(body?.position), obs = obsMap.get(scope + ':' + wallet + ':' + pos);
    assert(obs && obs.slot === body.slot && obs.rawHash === body.rawHash && T() - obs.receivedAt <= 180000,
      'POSITION_OBSERVATION_REFRESH_REQUIRED');
    assert(T() - lastAcc >= 60000, 'POSITION_ACCOUNTING_COOLDOWN');
    lastAcc = T();
    const mkt = await curMkt(loadState, scope, maxAgeMs);
    assert(obs.mintX === mkt.mintX && obs.mintY === mkt.mintY && obs.decimalsX === mkt.decimalsX,
      'ACCOUNTING_MARKET_MISMATCH');
    const bytes = await chkHash(rd, obs.reportPath, 8e6, obs.reportHash, 'POSITION_REPORT_OR_RAW_CHANGED');
    await chkHash(rd, join(obs.capture, 'accounts.json'), 32e6, obs.rawHash, 'POSITION_REPORT_OR_RAW_CHANGED');
    const closing = PJ(bytes), prior = await ledgerStore.load(obs), plan = P.nextLedgerPage(prior);
    const raw = await run(['--pool', scope, '--position', pos, '--provider', previewCfg.provider ?? 'solana-rpc',
      '--pages', '1', '--limit', '10', ...(plan.before ? ['--before', plan.before] : [])], 'capture-swaps.mjs', 12e4);
    const cap = await safeDataPath(raw.directory), mb = await rd(join(cap, 'manifest.json'), 8e6), cm = PJ(mb);
    assert(cm.pool === scope && cm.position === pos && cm.indexAddress === pos && cm.commitment === 'finalized'
      && cm.before === plan.before && cm.signatures?.length <= 10, 'POSITION_HISTORY_SCOPE_INVALID');
    const ptr = { capture: relative(ROOT, cap), sha256: sha(mb) };
    const next = P.appendLedgerPage(prior, obs, cm, ptr, plan);
    const srcs = new Map([...prior.pages, ...next.pages, ptr].map((p) => [p.capture, p.sha256])), args = [];
    for (const [path, h] of srcs) {
      const p = await safeDataPath(path);
      await chkHash(rd, join(p, 'manifest.json'), 8e6, h, 'LEDGER_SOURCE_MANIFEST_CHANGED');
      args.push('--capture', p);
    }
    const ledger = await run([...args, '--pool-capture', await safeDataPath(mkt.capture), '--idl',
      previewCfg.idl ?? 'data/raw/dlmm-idl.json', '--owner', wallet, '--position', pos],
    'reconcile-position.mjs', 12e4);
    assert(!ledger.gaps?.some((g) => ['DUPLICATE_EVIDENCE_CONFLICT', 'BLOCK_ORDER_CONFLICT'].includes(g.reason)),
      'LEDGER_SOURCE_CONFLICT_INDEX_NOT_ADVANCED');
    const cov = { mode: plan.mode, pages: next.pages.length, gapObserved: next.gapObserved,
      retentionTruncated: next.retentionTruncated, backfillExhausted: next.backfillExhausted, historyComplete: false };
    if (next.gapObserved || next.retentionTruncated) {
      assert(Array.isArray(ledger.archiveGaps), 'LEDGER_ARCHIVE_GAPS_REQUIRED');
      ledger.archiveGaps.push({ reason: next.gapObserved ? 'INCREMENTAL_HISTORY_GAP_OBSERVED'
        : 'INCREMENTAL_RETENTION_TRUNCATED' });
      ledger.status = 'PARTIAL_LEDGER';
    }
    ledger.incrementalCoverage = cov;
    const summary = { ...P.ledgerProjection(ledger, obs), incrementalCoverage: cov };
    const dir = await mkDir(join(DATA, 'position-accounting', scope, pos), 'run-'), lBytes = J(ledger);
    await writePrivate(join(dir, 'ledger.json'), lBytes);
    await writePrivate(join(dir, 'closing.json'), bytes);
    let perf = blk('WINDOW_OPENING_AND_REVIEWED_MARKS_REQUIRED', { pnlReady: false });
    const pm = cfg.performanceWindows, pol = pm && Object.hasOwn(pm, pos) ? pm[pos] : null;
    if (pol && typeof pol === 'object') await tryP(async () => {
      assert(pol.pool === scope && pol.owner === wallet && pol.position === pos
        && obs.positionStatus === 'POSITION_CALCULATED_UNVERIFIED', 'WINDOW_POLICY_SCOPE_OR_VERSION');
      const ob = await chkHash(rd, pol.opening, 8e6, pol.openingHash, 'WINDOW_CONFIG_EVIDENCE_CHANGED');
      const mkb = await chkHash(rd, pol.marks, 8e6, pol.marksHash, 'WINDOW_CONFIG_EVIDENCE_CHANGED');
      const op = PJ(ob), oc = await safeDataPath(pol.openingCapture);
      await chkHash(rd, join(oc, 'accounts.json'), 32e6, op.rawHash, 'WINDOW_OPENING_RAW_HASH_MISMATCH');
      const om = PJ(await rd(join(oc, 'manifest.json'), 16e6));
      assert(om.pool === scope && om.contextSlot === op.slot && om.raw?.sha256 === op.rawHash,
        'WINDOW_OPENING_CAPTURE_MISMATCH');
      const wl = P.windowLedger(ledger, op.slot, closing.slot, P.assembleLedger);
      const lp = join(dir, 'window-ledger.json'), opP = join(dir, 'opening.json'), mp = join(dir, 'marks.json');
      const cp = join(dir, 'window.json');
      await writePrivate(lp, J(wl)), await writePrivate(opP, ob), await writePrivate(mp, mkb);
      await writePrivate(cp, J({ schemaVersion: 1, scope: 'EXISTING_POSITION_WINDOW_RETAIN_DISTRIBUTIONS',
        ledger: lp, opening: opP, closing: join(dir, 'closing.json'), marks: mp,
        maxAgeSeconds: pol.maxAgeSeconds, maxSpreadBps: pol.maxSpreadBps }));
      perf = await run(['--input', cp], 'calculate-performance.mjs', 30000);
      assert(!perf.pnlReady && !perf.executionReady && !perf.decisionReady
        && ['BLOCKED', 'BOUNDED_WINDOW_ACCOUNTING_DIAGNOSTIC'].includes(perf.status), 'WINDOW_RESULT_INVALID');
      if (perf.status !== 'BLOCKED') C.chk(perf, { pool: scope, owner: wallet, position: pos,
        closingRawHash: obs.rawHash, historyComplete: false }, 'WINDOW_RESULT_SCOPE');
    }, (e) => (perf = blk(errorCode(e, 'WINDOW_EVIDENCE_OR_CALCULATION_FAILED'), { pnlReady: false })));
    const perfBytes = J(perf);
    await writePrivate(join(dir, 'performance.json'), perfBytes);
    const out = { scope: 'POSITION_ACCOUNTING_DIAGNOSTIC_ONLY', pool: scope, owner: wallet, position: pos,
      observation: obs, historyCapture: relative(ROOT, cap), historyManifestHash: sha(mb),
      ledgerHash: sha(lBytes), performanceHash: sha(perfBytes), ledger: summary, performance: perf,
      createdAt: T(), historyComplete: false, pnlReady: false, ...RO };
    await writeMan(dir, out);
    return await ledgerStore.save(obs, prior, next), { ...out, capture: relative(ROOT, dir) };
  }
  return { readPositionIndex, readPositionDetail, positionAccounting };
}

export function createResearchArchiveService({ ROOT, DATA, cfg, pool, maxAgeMs, validateScope, loadState, loadReview,
  safeDataPath, boundedRead, archives, marketObservations, sourceHashes }) {
  const rd = rdSafe({ safeDataPath, boundedRead });
  const revPath = (s) => (cfg.researchReviews && typeof cfg.researchReviews === 'object'
    && !Array.isArray(cfg.researchReviews) && Object.hasOwn(cfg.researchReviews, s)
    && typeof cfg.researchReviews[s] === 'string' ? cfg.researchReviews[s] : s === pool ? cfg.review : null);
  async function revBytes(refs, reason) {
    let budget = 64e6;
    const files = new Map();
    for (const r of refs) {
      const b = await verifiedEvidence((p) => rd(p, Math.min(budget, 8e6)), r.path, r.sha256, reason);
      budget -= b.length, files.set(r.path, b);
    }
    return files;
  }
  async function researchInputs(scope) {
    const n = T();
    let state = null, m = null, review = null, reason = null;
    await tryP(async () => {
      state = await loadState(scope), m = R.currentMarket(state, scope, n, maxAgeMs);
    }, () => (reason = 'MARKET_CAPTURE_UNAVAILABLE'));
    if (m && revPath(scope)) await tryP(async () => (review = (await loadReview(m, n, revPath(scope))).review),
      (e) => (reason = errorCode(e, 'REVIEW_VALIDATION_FAILED')));
    else if (m) reason = 'POOL_RESEARCH_NOT_CONFIGURED';
    return R.inputStatus({ pool: scope, market: m, history: state?.streams?.['history:' + scope],
      external: marketObservations.external(scope), holder: m ? marketObservations.holder(scope, m.mintX) : null,
      review, reviewReason: reason, now: n, maxAgeMs });
  }
  async function capSnapshot(body, pinned = null) {
    const scope = validateScope(body?.pool), n = pinned?.at ?? T();
    const state = pinned?.state ?? await loadState(scope), m = R.currentMarket(state, scope, n, maxAgeMs);
    assert(body.marketSlot === m.slot && body.marketRawHash === m.rawHash, 'MARKET_CHANGED_REFRESH_REQUIRED');
    const src = await safeDataPath(m.capture), mb = await rd(join(src, 'manifest.json'), 16e6), man = PJ(mb);
    assert(man.pool === scope && man.contextSlot === m.slot && man.commitment === 'finalized'
      && man.raw?.file === 'accounts.json' && man.raw.sha256 === m.rawHash, 'SNAPSHOT_RAW_IDENTITY_MISMATCH');
    await chkHash(rd, join(src, 'accounts.json'), 32e6, m.rawHash, 'SNAPSHOT_RAW_HASH_MISMATCH');
    let rev = null, rStatus = 'NOT_AVAILABLE';
    const rp = revPath(scope);
    if (rp) await tryP(async () => {
      const cand = await loadReview(m, n, rp);
      R.reviewStructureRequired(cand.review, m, n);
      await revBytes(R.reviewEvidenceRefs(cand.review), 'SNAPSHOT_REVIEW_HASH_MISMATCH');
      [rev, rStatus] = [cand, 'MATCHED_HASHES_UNVERIFIED'];
    }, () => (rStatus = 'REVIEW_MISSING_STALE_OR_UNVERIFIED'));
    const ext0 = marketObservations.external(scope), holder = marketObservations.holder(scope, m.mintX);
    const ext = ext0?.pool === scope && ext0.marketSlot === m.slot && ext0.marketRawHash === m.rawHash
      && ext0.expiresAt > n ? ext0 : null;
    const diag = R.inputStatus({ pool: scope, market: m, history: state.streams?.['history:' + scope],
      external: ext, holder, review: rev?.review, reviewReason: rStatus, now: n, maxAgeMs });
    if (pinned?.collection) diag.collection = pinned.collection;
    const frozen = { ...state, streams: { market: state.streams.market }, history: {} };
    for (const [k, x] of Object.entries(state.streams ?? {})) {
      if (k.startsWith('position:') && x.status === 'CAPTURED_UNVERIFIED' && x.evidence?.slot === m.slot
        && x.evidence?.report?.rawHash === m.rawHash) frozen.streams[k] = x;
    }
    const files = new Map([['state.json', Buffer.from(J(frozen))],
      ['diagnostic.json', Buffer.from(J(diag))], ['capture-manifest.json', mb]]);
    if (rev) files.set('review.json', rev.reviewBytes);
    if (ext) files.set('external.json', Buffer.from(J(ext)));
    if (diag.holderFeatures && holder) files.set('holder.json', Buffer.from(J(holder)));
    const out = R.snapshotManifest({ pool: scope, market: m, createdAt: n, reviewStatus: rStatus, diagnostic: diag,
      files: [...files].map(([name, b]) => ({ name, sha256: sha(b), bytes: b.length })) });
    const dir = await C.saveArchiveDir(join(DATA, 'research-snapshots'), out.snapshotId, out, files);
    await archives.add({ kind: 'snapshot', pool: scope, id: out.snapshotId, snapshotId: out.snapshotId,
      marketSlot: m.slot, marketRawHash: m.rawHash, createdAt: n, status: out.reviewStatus });
    return { snapshot: { ...out, capture: relative(ROOT, dir) }, diagnostic: diag };
  }
  async function replayResearchSnapshot(body) {
    const scope = validateScope(body?.pool), id = body?.snapshotId;
    assert(hash(id), 'INVALID_SNAPSHOT_ID');
    const dir = await safeDataPath(join(DATA, 'research-snapshots', id));
    const man = PJ(await rd(join(dir, 'manifest.json'), 128e3));
    assert(man.snapshotId === id && man.pool === scope, 'REPLAY_SCOPE_INVALID');
    const files = new Map();
    for (const f of R.snapshotFileList(man)) files.set(f.name, await rd(join(dir, f.name), f.bytes));
    const mode = body.mode ?? 'plans';
    assert(['plans', 'management'].includes(mode), 'REPLAY_MODE_INVALID');
    const pol = mode === 'management' ? await readPolicy(cfg, validateScope(body.position), rd) : null;
    const x = R.replayRequest(man, files, { pool: scope, snapshotId: id, draft: body.draft, mode,
      position: pol ? validateScope(body.position) : null, policy: pol?.data ?? null });
    const mp = join(x.market.capture, 'manifest.json'), ap = join(x.market.capture, 'accounts.json');
    const mb = await chkHash(rd, mp, 16e6, sha(files.get('capture-manifest.json')), 'REPLAY_CAPTURE_HASH_MISMATCH');
    const ab = await chkHash(rd, ap, 32e6, x.market.rawHash, 'REPLAY_CAPTURE_HASH_MISMATCH');
    const ev = await revBytes(x.evidence, 'REPLAY_EVIDENCE_CHANGED');
    ev.set(mp, mb), ev.set(ap, ab);
    const report = await R.analyzeState({ state: PJ(files.get('state.json')), req: x.request, review: x.review,
      plans: mode === 'plans', management: mode === 'management',
      readData: async (p) => (assert(ev.has(p), 'REPLAY_EVIDENCE_UNAVAILABLE'), ev.get(p)) });
    const out = R.replayResult({ manifest: man, request: x.request, report, sourceHashes, generatedAt: T(),
      policyHash: pol?.hash ?? null, owner: x.owner });
    const arts = [['request.json', J(x.request)], ['report.json', J(report)]];
    if (pol) arts.push(['policy.json', pol.bytes]);
    const rDir = await C.saveArchiveDir(join(DATA, 'research-runs', scope), out.runId, out, arts);
    await archives.add({ kind: 'run', pool: scope, id: out.runId, snapshotId: id, marketSlot: out.marketSlot,
      marketRawHash: out.marketRawHash, createdAt: out.generatedAt, status: out.status, mode,
      position: out.position ?? null });
    return { ...out, report, capture: relative(ROOT, rDir) };
  }
  async function buildResearchCandidate(body) {
    const scope = validateScope(body?.pool), state = await loadState(scope);
    const m = R.currentMarket(state, scope, T(), maxAgeMs);
    assert(body.marketSlot === m.slot && body.marketRawHash === m.rawHash, 'MARKET_CHANGED_REFRESH_REQUIRED');
    if (body.draft) R.requestFromDraft(body.draft, m);
    const sourceErrors = [];
    let clock = null;
    const err = (s, e) => sourceErrors.push({ source: s, reason: errorCode(e, 'SOURCE_CAPTURE_FAILED') });
    await Promise.all([
      marketObservations.captureMarketTime(m).then((x) => (clock = x), (e) => err('CHAIN_TIME', e)),
      marketObservations.externalObservation({ pool: scope }, m).catch((e) => err('EXTERNAL', e)),
      marketObservations.holderObservation({ pool: scope }, m).catch((e) => err('HOLDER', e)),
    ]);
    const at = T();
    R.currentMarket(state, scope, at, maxAgeMs);
    const { snapshot, diagnostic } = await capSnapshot({ pool: scope, marketSlot: m.slot, marketRawHash: m.rawHash },
      { state, at, collection: { clock, sourceErrors } });
    const cand = R.assembleCandidate({ market: m, snapshot, diagnostic, clock, sourceErrors, createdAt: at });
    let replay = null, replayReason = body.draft ? 'MATCHED_REVIEW_REQUIRED' : 'EXPLICIT_RESEARCH_BUDGET_REQUIRED';
    if (body.draft && cand.replayEligible) await tryP(async () => {
      replay = await replayResearchSnapshot({ pool: scope, snapshotId: snapshot.snapshotId, draft: body.draft });
      replayReason = null;
    }, (e) => (replayReason = errorCode(e, 'REPLAY_VALIDATION_FAILED')));
    return { ...cand, capture: snapshot.capture, replay, replayReason };
  }
  async function loadResearchRun(body) {
    const scope = validateScope(body.pool), id = body.runId;
    assert(hash(id), 'INVALID_RUN_ID');
    const dir = await safeDataPath(join(DATA, 'research-runs', scope, id));
    const m = PJ(await rd(join(dir, 'manifest.json'), 128e3)), { runId, ...rest } = m;
    assert(runId === id && sha(J(rest)) === id && m.pool === scope && m.scope === 'HISTORICAL_RESEARCH_ONLY'
      && !m.executionReady && !m.decisionReady && !m.pnlReady, 'RUN_MANIFEST_INVALID');
    const bytes = await chkHash(rd, join(dir, 'report.json'), 8e6, m.reportHash, 'RUN_ARTIFACT_HASH_MISMATCH');
    await chkHash(rd, join(dir, 'request.json'), 32768, m.requestHash, 'RUN_ARTIFACT_HASH_MISMATCH');
    if (m.mode === 'management') await chkHash(rd, join(dir, 'policy.json'), 32768, m.policyHash,
      'RUN_POLICY_HASH_MISMATCH');
    const report = PJ(bytes);
    return assert(report.pool === scope && !report.terminalBinding && !report.reviewId && !report.decisionReady
      && !report.executionReady, 'RUN_REPORT_SCOPE'), { ...m, report };
  }
  return { researchInputs, saveResearchSnapshot: async (b) => (await capSnapshot(b)).snapshot,
    replayResearchSnapshot, buildResearchCandidate, loadResearchRun };
}

export function createTerminalPaperService({ ROOT, DATA, pool, maxAgeMs, backendHash, io, loadState, loadReview,
  refreshFeatures, isStopping, idlPath = 'data/raw/dlmm-idl.json' }) {
  const dir = join(DATA, 'paper-auto', pool), ptr = join(dir, 'active.json'), rd = rdSafe(io);
  let job = null, flight = null, closed = false, sReader = null, lastFeat = -Infinity, featFlight = null;
  let features = null, lastFeatErr = null, reporting = false;
  const store = P.createSnapshotStore({ read: rd, atomic: atomicJson, withHistory: true });
  const chkPool = (s) => assert(s === pool, 'PAPER_AUTO_POOL_SCOPE');
  const reader = async () => sReader ?? (sReader = P.createPaperSnapshotReader({ ROOT, io, idl: idlPath }));
  async function active() {
    const x = await rdOptJson(rd, ptr, 16384, null);
    return !x ? null : (assert(x.pool === pool && typeof x.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(x.id)
      && typeof x.running === 'boolean', 'PAPER_AUTO_POINTER'), x);
  }
  async function checkpoint(a) {
    try { return await store.load(join(dir, a.id), a.id, pool); }
    catch (e) { throw e.message === 'PAPER_SNAPSHOT_CHECKPOINT_HASH' ? Error('PAPER_AUTO_CHECKPOINT_HASH') : e; }
  }
  const save = async (st, prev = null) => {
    const dst = join(dir, st.id);
    await mkdir(dst, { recursive: true, mode: 0o700 });
    return await io.safeDataPath(dst), store.save(dst, st, prev);
  };
  async function exclusive(fn) {
    assert(!closed && !isStopping() && !flight, 'PAPER_AUTO_BUSY');
    const task = (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return await io.safeDataPath(dir), withWriterLock(dir, fn);
    })();
    flight = task;
    try { return await task; } finally { if (flight === task) flight = null; }
  }
  async function get(scope = pool) {
    chkPool(scope);
    const a = await active();
    if (!a) return P.paperStatus(pool, 'NO_EXPERIMENT');
    const state = await checkpoint(a);
    const cur = !a.running ? { status: a.finalStatus ?? 'PAUSED', running: false }
      : state.backendHash !== backendHash ? { status: 'BLOCKED', reason: 'PAPER_AUTO_CODE_CHANGED', running: true }
        : job?.id === a.id ? job : { status: 'WAITING_FOR_OBSERVATION', running: true };
    return P.paperPublic(state, { ...cur, features }, { now: T(), maxAgeMs });
  }
  async function reportCatalog(scope = pool) {
    chkPool(scope);
    const a = await active();
    let ids = [];
    try {
      ids = (await readdir(await io.safeDataPath(dir), { withFileTypes: true }))
        .filter((x) => x.isDirectory() && /^auto-[a-zA-Z0-9_-]{1,59}$/.test(x.name)).map((x) => x.name).sort();
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return { scope: 'PAPER_REPORT_CATALOG', pool, activeId: a?.id ?? null, activeRunning: a?.running ?? false,
      total: ids.length, ids: [...(a ? [a.id] : []), ...ids.filter((id) => id !== a?.id).slice(0, 99)] };
  }
  async function report(body) {
    chkPool(body?.pool);
    assert(!reporting, 'PAPER_REPORT_BUSY');
    reporting = true;
    try {
      const a = await active(), id = body.id ?? a?.id;
      assert(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id), 'PAPER_REPORT_ID');
      const state = await checkpoint({ id }), from = body.from ?? Math.max(1, state.snapshotCount - 29);
      assert(intIn(from, 1, state.snapshotCount), 'PAPER_REPORT_PAGE');
      const agg = P.createPaperReport(state), records = [];
      const audit = await P.createPaperHistoryStore({ read: rd }).verify(join(dir, id), state, {
        committedPrefix: true,
        onRecord: (r) => {
          agg.add(r);
          if (r.sequence >= from && r.sequence < from + 30) records.push({
            sequence: r.sequence, slot: r.slot, time: Date.parse(r.proof.receivedAt), log: r.observationLog ?? null });
        },
      });
      const cur = await active();
      const experimentStatus = state.window?.status === 'ENDPOINT_OBSERVED' ? 'ENDPOINT_OBSERVED'
        : cur?.id === id ? (cur.running ? (state.backendHash !== backendHash ? 'BLOCKED_MODEL_CHANGED'
          : job?.id === id ? job.status : 'RUNNING') : cur.finalStatus ?? 'PAUSED') : 'HISTORICAL';
      return { ...agg.finish(), historyVerification: audit, experimentStatus,
        logPage: { from, limit: 30, total: state.snapshotCount, records } };
    } finally { reporting = false; }
  }
  async function diagnostics(scope = pool) {
    chkPool(scope);
    const out = { pool, job: job ?? null, features: features ?? null, lastFeatureError: lastFeatErr,
      backendHash, experiment: null, history: [], errors: [] };
    await tryP(async () => {
      const a = (out.active = await active());
      if (a) {
        const s = await checkpoint(a), end = s.snapshotCount, start = Math.max(1, end - 127);
        out.experiment = { ...C.pick(s, ['id', 'backendHash', 'capital', 'policy', 'adaptiveRequest', 'last',
          'historyHead']), snapshotCount: end, gapCount: s.gapCount ?? 0, decimalsX: s.decimalsX ?? null,
        decimalsY: s.decimalsY ?? 9, window: s.window ?? null,
        rows: s.rows.map((r) => ({ ...C.pick(r, ['mode', 'status', 'reason', 'adaptiveReason', 'pendingAdaptive',
          'mapping']), latest: r.points?.at(-1) })) };
        for (let k = Math.floor((start - 1) / 128); k <= Math.floor((end - 1) / 128); k++) {
          await tryP(async () => {
            const p = join(dir, a.id, 'history-' + String(k).padStart(6, '0') + '.json'), rows = PJ(await rd(p, 4e6));
            out.history.push(...rows.filter((r) => r.sequence >= start && r.sequence <= end
              && r.pool === pool && r.id === a.id));
          }, (e) => out.errors.push({ stage: 'HISTORY_READ', reason: errorCode(e) }));
        }
        out.historyScope = { from: start, to: end, complete: out.history.length === end - start + 1,
          chainVerified: false };
      }
    }, (e) => out.errors.push({ stage: 'CHECKPOINT_READ', reason: errorCode(e) }));
    return out;
  }
  async function context(scope = pool) {
    chkPool(scope);
    const m = await curMkt(loadState, pool, maxAgeMs), r = await tryP(() => loadReview(m, T()));
    const valid = r?.expiresAt > T();
    return { schemaVersion: 1, scope: 'PAPER_OPEN_CONTEXT_RESEARCH_ONLY', pool, marketSlot: m.slot,
      marketRawHash: m.rawHash, reviewHash: valid ? r.reviewHash : null,
      expiresAt: Math.min(valid ? r.expiresAt : Infinity, m.receivedAt + maxAgeMs), ...RO, pnlReady: false };
  }
  const start = (body) => exclusive(async () => {
    const a = await active();
    assert(!a?.running, 'PAPER_AUTO_ALREADY_RUNNING');
    assert(body?.draft?.pool === pool && body.policy && body.draft?.riskConfig?.maxBinShare <= 0.1,
      'PAPER_AUTO_POOL_OR_SHARE_LIMIT');
    const m = await curMkt(loadState, pool, maxAgeMs);
    const request = R.requestFromDraft(body.draft, m), opt = body.policy.optimization ?? null;
    const cap = await (await reader())(await io.safeDataPath(m.capture));
    assert(cap.identity.slot === m.slot && cap.identity.rawHash === m.rawHash, 'PAPER_AUTO_OPENING_CHANGED');
    if (opt) {
      assert(body.policy.adaptive && body.policy.tuning == null && opt.status === 'PROPOSED_FOR_NEW_PAPER_WINDOW'
        && opt.source === 'UNVERIFIED_NORMALIZED_EVENT_OPTIMIZATION' && hash(opt.datasetSha256)
        && opt.validationPools?.includes(pool) && intIn(opt.nextWindowAfter), 'PAPER_OPTIMIZATION_PROPOSAL_INVALID');
      assert(Date.parse(cap.proof.requestedAt) > opt.nextWindowAfter * 1000, 'PAPER_OPTIMIZATION_REQUIRES_LATER_WINDOW');
      if (a) {
        const prev = await checkpoint(a);
        assert(m.slot > prev.last.slot && Date.parse(cap.proof.requestedAt) > Date.parse(prev.last.proof.receivedAt),
          'PAPER_OPTIMIZATION_REQUIRES_NEW_CAPTURE');
      }
    }
    const { solRaw, memeRaw, riskConfig } = request;
    const budget = { solRaw, memeRaw, allowDispose: false,
      ...C.pick(riskConfig, ['minSolReserve', 'operationCostSol', 'maxBinShare']) };
    const ctrls = P.adaptivePolicy(body.policy.adaptive
      ?? { cooldownSeconds: 120, maxRebalances: 8, maxTurnoverSol: 30 });
    const tuning = strategyTuning(opt?.tuning ?? body.policy.tuning ?? {}), id = 'auto-' + randomUUID();
    const state = P.openSnapshotExperiment({ id, snapshot: cap, budget, policy: body.policy, backendHash,
      frozenAt: T(), adaptiveOnly: true });
    state.researchRequest = request;
    state.adaptiveRequest = { ...request, riskConfig: P.paperDecisionConfig(riskConfig, ctrls, tuning,
      state.policy, state.decimalsY) };
    const row = state.rows.find((r) => r.mode === 'adaptive');
    [row.adaptiveReason, row.mapping] = ['ADAPTIVE_RESEARCH_INPUT_REQUIRED', null];
    state.window = P.freezePaperWindow(state.frozenAt, body.policy.evaluationDays, body.policy.maxGapSeconds);
    state.researchBinding = { requestHash: sha(J(request)), reviewHash: null,
      reportHash: sha(J(state.adaptiveRequest)), marketSlot: m.slot, marketRawHash: m.rawHash,
      planBasis: 'ADAPTIVE_ONLY', ...(opt ? { optimization: { datasetSha256: opt.datasetSha256,
        nextWindowAfter: opt.nextWindowAfter, tuning: strategyTuning(opt.tuning),
        proposalHash: sha(J(opt)) } } : {}) };
    assert(state.rows[0].status === 'HOLD_ONLY' && row.status === 'HOLD_ONLY', 'PAPER_AUTO_BASELINE_UNAVAILABLE');
    state.observationLog = { market: P.marketLog(m, null, null, 'INITIAL_OBSERVATION'),
      decision: P.decisionLog(null, { slot: m.slot, observedAt: state.frozenAt, reason: 'INITIAL_ADAPTIVE_WARMUP',
        kind: 'INITIAL_CONTROLS', decidedAt: state.frozenAt, inputHash: state.researchBinding.reportHash }),
      operations: P.operationLog(null, state) };
    await save(state), await atomicJson(ptr, { pool, id, running: true });
    [job, features, lastFeatErr, lastFeat] = [{ id, status: 'WAITING_FOR_OBSERVATION', running: true },
      null, null, -Infinity];
    return get();
  });
  async function finish(a, status, reason = null) {
    await atomicJson(ptr, { ...a, running: false, finalStatus: status, finishedAt: T(),
      ...(reason ? { finalReason: reason } : {}) });
    job = { id: a.id, status, running: false, ...(reason ? { reason } : {}) };
    diagnosticLog({ component: 'PAPER', pool, event: 'EXPERIMENT_FINISHED', status, reason });
  }
  const pause = (body) => exclusive(async () => {
    const a = await active();
    assert(a?.running && body?.pool === pool && body?.id === a.id, 'PAPER_AUTO_EXPERIMENT_CHANGED');
    return await finish(a, 'PAUSED'), get();
  });
  async function tick() {
    if (closed || isStopping() || flight) return;
    try {
      await exclusive(async () => {
        const a = await active();
        if (!a?.running) return;
        try {
          const state = await checkpoint(a);
          assert(state.backendHash === backendHash, 'PAPER_AUTO_CODE_CHANGED');
          if (state.window?.status === 'ENDPOINT_OBSERVED') return finish(a, 'ENDPOINT_OBSERVED');
          if (state.snapshotCount >= P.PAPER_SNAPSHOT_LIMIT) return finish(a, 'SNAPSHOT_LIMIT_REACHED');
          const m = await curMkt(loadState, pool, maxAgeMs);
          if (!P.nextPaperCapture(state, m)) {
            if (P.paperWindowExpired(state.window, T())) return finish(a, 'MISSED_ENDPOINT');
            if (job?.id !== a.id || job.status !== 'UPDATED_UNVERIFIED') {
              job = { id: a.id, status: 'WAITING_FOR_OBSERVATION', running: true };
            }
            return;
          }
          const load = await reader(), snap = await load(await io.safeDataPath(m.capture));
          assert(snap.identity.slot === m.slot && snap.identity.rawHash === m.rawHash, 'PAPER_AUTO_CAPTURE_CHANGED');
          if (Date.parse(snap.proof.requestedAt) <= state.frozenAt) {
            if (P.paperWindowExpired(state.window, T())) return finish(a, 'MISSED_ENDPOINT');
            return void (job = { id: a.id, status: 'WAITING_FOR_POST_FREEZE_CAPTURE', running: true });
          }
          const wc = P.paperWindowCapture(state.window, snap.proof);
          if (wc === 'MISSED_ENDPOINT') return finish(a, 'MISSED_ENDPOINT');
          let next = await P.advancePaperCapture(state, { load, snapshot: snap, backendHash, now: T(),
            exit: wc === 'ENDPOINT' });
          const prior = state.collectedObservations ?? [], capAt = Date.parse(snap.proof.receivedAt);
          const sample = R.paperTickObservation(m, capAt, features?.observation, maxAgeMs);
          if (sample.event.t > (prior.at(-1)?.event.t ?? -1)) {
            const lb = state.adaptiveRequest?.riskConfig?.regimeLookback ?? 12;
            next.collectedObservations = [...prior, sample].slice(-lb);
          }
          const row = next.rows.find((r) => r.mode === 'adaptive'), beforeDec = row?.points.at(-1);
          const req = next.adaptiveRequest ?? next.researchRequest;
          let logM = P.marketLog(m, null, null, 'MODEL_INPUT_UNAVAILABLE'), collected = null, colErr = null;
          let logD = P.decisionLog(null, { slot: m.slot, observedAt: capAt, kind: 'NO_MODEL_DECISION',
            reason: wc === 'ENDPOINT' ? 'WINDOW_ENDPOINT' : next.adaptiveRequest ? 'NO_ELIGIBLE_ADAPTIVE_PATH'
              : 'ADAPTIVE_DISABLED' });
          if (req && next.collectedObservations?.length) await tryP(async () => {
            collected = R.collectedPaperInputs({ m, req, samples: next.collectedObservations,
              asOf: Math.floor(capAt / 1000) });
            logM = P.marketLog(m, collected, P.paperEnvironment(collected));
          }, (e) => {
            colErr = e;
            logM = P.marketLog(m, null, null, errorCode(e, 'PAPER_MARKET_ENVIRONMENT_UNAVAILABLE'));
          });
          if (wc !== 'ENDPOINT' && next.adaptiveRequest && ['HOLD_ONLY', 'OPEN_PROXY'].includes(row?.status)) {
            try {
              let rev = collected, rHash = collected ? sha(J(next.collectedObservations)) : null;
              if (!rev) {
                try {
                  const rv = await loadReview(m, T());
                  rev = await R.reviewedObservations({ m, req: next.adaptiveRequest, review: rv.review,
                    evidence: (p, d) => verifiedEvidence((q) => rd(q, 8e6), p, d, 'PAPER_ADAPTIVE_EVIDENCE_CHANGED') });
                  assert(rv.expiresAt > T() && m.receivedAt + maxAgeMs > T(), 'PAPER_ADAPTIVE_REVIEW_EXPIRED');
                  rHash = rv.reviewHash;
                } catch (e) { throw colErr ?? e; }
              }
              logM = P.marketLog(m, rev, P.paperEnvironment(rev));
              const mgmt = P.virtualManagement({ state: next, row, snapshot: snap, reviewed: rev });
              next = P.updateAdaptiveSnapshot(next, { snapshot: snap, reviewed: rev, preview: mgmt,
                reviewHash: rHash, now: T() });
              next.adaptiveInputBasis = rev.basis ?? 'REVIEWED_MODEL';
              const decided = next.rows.find((r) => r.mode === 'adaptive');
              logD = P.decisionLog(mgmt, { slot: m.slot, observedAt: capAt, kind: 'ADAPTIVE_MODEL', decidedAt: T(),
                inputHash: rHash, input: { basis: rev.basis ?? 'REVIEWED_MODEL', asOf: rev.asOf, latest: rev.latest,
                  observationCount: rev.observations.length, observationsHash: sha(J(rev.observations)),
                  configHash: sha(J(rev.cfg)) }, outcome: decided.adaptiveReason });
            } catch (e) {
              const reason = errorCode(e, 'PAPER_ADAPTIVE_REVIEW_UNAVAILABLE');
              next = { ...next, rows: next.rows.map((r) => (r.mode === 'adaptive'
                ? { ...r, pendingAdaptive: null, adaptiveReason: reason } : r)) };
              logD = P.decisionLog(null, { slot: m.slot, observedAt: capAt, reason, kind: 'NO_MODEL_DECISION',
                decidedAt: T(), outcome: 'NO_ACTION' });
            }
          }
          if (wc === 'ENDPOINT') {
            next = { ...next, window: P.finishPaperWindow(state.window, 'ENDPOINT_OBSERVED', capAt) };
          }
          next.observationLog = { market: logM, decision: logD, featureCollection: features ? { slot: features.slot,
            observedAt: features.observedAt, sources: features.sources,
            modelInputStatus: features.modelInputStatus ?? null,
            modelInputReason: features.modelInputReason ?? null } : null,
          operations: P.operationLog(state, next, logD.selected ? beforeDec : null) };
          next = await save(next, state);
          diagnosticLog({ component: 'PAPER', pool, slot: m.slot, event: 'MODEL_TICK',
            status: logD.selected ? 'SELECTED' : 'NO_ACTION', reason: logD.reason ?? logD.outcome });
          if (wc === 'ENDPOINT') return finish(a, 'ENDPOINT_OBSERVED');
          if (next.snapshotCount >= P.PAPER_SNAPSHOT_LIMIT) return finish(a, 'SNAPSHOT_LIMIT_REACHED');
          job = { id: a.id, status: 'UPDATED_UNVERIFIED', running: true };
          if (req && refreshFeatures && !featFlight && T() - lastFeat >= 60000) {
            lastFeat = T();
            const task = Promise.resolve().then(() => refreshFeatures(m))
              .then((res) => job?.id === a.id && job.running && ([features, lastFeatErr] = [res, null]))
              .catch((e) => {
                const reason = classifyErrorReason(e, 'FEATURE_COLLECTION_FAILED');
                const detail = sanitizeDiagnosticDetail(e?.message);
                lastFeatErr = { at: T(), slot: m.slot, reason, detail };
                diagnosticLog({ component: 'PAPER', pool, slot: m.slot, event: 'FEATURE_REFRESH',
                  status: 'BLOCKED', reason, detail });
              }).finally(() => featFlight === task && (featFlight = null));
            featFlight = task;
          }
        } catch (e) {
          const reason = errorCode(e, 'PAPER_AUTO_UPDATE_FAILED'), detail = sanitizeDiagnosticDetail(e?.message);
          job = { id: a.id, status: 'BLOCKED', reason, detail, running: true };
          diagnosticLog({ component: 'PAPER', pool, event: 'UPDATE', status: 'BLOCKED', reason, detail });
          await tryP(async () => P.paperWindowExpired((await checkpoint(a)).window, T())
            && finish(a, 'MISSED_ENDPOINT', reason));
        }
      });
    } catch (e) {
      job = { id: job?.id, status: 'BLOCKED', reason: errorCode(e, 'PAPER_AUTO_SCHEDULER_BUSY'), running: true };
    }
  }
  return { get, context, start, pause, tick, reportCatalog, report, diagnostics,
    stop: async () => (closed = true, flight && await flight.catch(() => {}),
      featFlight && await featFlight, sReader = null) };
}

export function createTerminalHandler(ctx) {
  const { paperService, pool, port, origin, html, assets, startup, isStopping, validateScope, locks, jsonBody,
    send, archives, researchInputs, publicMonitor, loadState, maxAgeMs, indexedPool, indexedHistory, scopedOverview,
    positionAccounting, readPositionDetail, readPositionIndex, buildResearchCandidate, loadResearchRun,
    replayResearchSnapshot, saveResearchSnapshot, holderObservation, externalObservation, observeWallet,
    inspectWalletEvidence, inspectReview, rememberReport, preview } = ctx;
  const API = '/api/terminal/', pDef = (lock, reason, handle, errorBody = null) => ({ lock, reason, handle, errorBody });
  const postRoutes = new Map([
    ['plans', pDef('analysis', 'RESEARCH_PREVIEW_BUSY',
      async (b) => rememberReport(await preview(b, 'plans'), 'plans'))],
    ['management', pDef('analysis', 'RESEARCH_PREVIEW_BUSY',
      async (b) => rememberReport(await preview(b, 'management'), 'management'))],
    ['review', pDef('review', 'REVIEW_INSPECTION_BUSY', inspectReview)],
    ['wallet-evidence', pDef('walletEvidence', 'WALLET_EVIDENCE_BUSY', inspectWalletEvidence)],
    ['wallet-observation', pDef('walletEvidence', 'WALLET_OBSERVATION_BUSY', observeWallet)],
    ['wallet-balance', pDef('walletEvidence', 'WALLET_OBSERVATION_BUSY', observeWallet)],
    ['wallet-positions', pDef('positionRead', 'POSITION_OBSERVATION_BUSY', readPositionIndex)],
    ['positions', pDef('positionRead', 'POSITION_OBSERVATION_BUSY', readPositionIndex)],
    ['wallet-position-detail', pDef('positionRead', 'POSITION_OBSERVATION_BUSY', readPositionDetail)],
    ['position-detail', pDef('positionRead', 'POSITION_OBSERVATION_BUSY', readPositionDetail)],
    ['position-accounting', pDef('positionAccounting', 'POSITION_ACCOUNTING_BUSY', positionAccounting)],
    ['external-market', pDef('external', 'EXTERNAL_OBSERVATION_BUSY', externalObservation)],
    ['holder-features', pDef('holder', 'HOLDER_CAPTURE_BUSY', holderObservation,
      (r) => ({ ...blk(r), gaps: [r], modelEligible: false }))],
    ['research-snapshot', pDef('snapshot', 'RESEARCH_ARCHIVE_BUSY', saveResearchSnapshot)],
    ['research-replay', pDef('replay', 'RESEARCH_REPLAY_BUSY', replayResearchSnapshot)],
    ['research-load', pDef('replay', 'RESEARCH_ARCHIVE_BUSY', loadResearchRun)],
    ['research-run', pDef('replay', 'RESEARCH_ARCHIVE_BUSY', loadResearchRun)],
    ['research-build', pDef('builder', 'RESEARCH_CANDIDATE_BUSY', buildResearchCandidate)],
    ['research-candidate', pDef('builder', 'RESEARCH_CANDIDATE_BUSY', buildResearchCandidate)],
    ['paper-start', pDef('paper', 'PAPER_AUTO_BUSY', (b) => paperService.start(b))],
    ['paper-pause', pDef('paper', 'PAPER_AUTO_BUSY', (b) => paperService.pause(b))],
    ['paper-report', pDef(null, 'PAPER_REPORT_BUSY', (b) => paperService.report(b))],
  ].map(([k, v]) => [API + k, v]));
  const getRoutes = new Map([
    ['research-catalog', async (s) => [200, { pool: s, scope: 'HISTORICAL_ARCHIVE_INDEX_ONLY',
      entries: await archives.list(s), ...RO }]],
    ['paper-context', async (s) => [200, await paperService.context(s)]],
    ['paper-reports', async (s) => [200, await paperService.reportCatalog(s)]],
    ['paper-status', async (s) => [200, await paperService.get(s)]],
    ['input-status', async (s) => [200, await researchInputs(s)]],
    ['monitor', async (s) => [200, s === pool ? publicMonitor() : { pool: s, enabled: false,
      current: {}, events: [], ...RO }]],
    ['diagnostics', async (s) => {
      const b = { schemaVersion: 1, exportedAt: new Date().toISOString(), pool: s,
        terminalEvents: C.diagnosticRecent(), collector: null, paper: null, errors: [] };
      await tryP(async () => {
        const st = await loadState(s);
        b.collector = { pool: s, sequence: st.sequence, streams: revMap(st.streams, st.history) };
      }, (e) => b.errors.push({ stage: 'COLLECTOR', reason: errorCode(e) }));
      await tryP(async () => (b.paper = await paperService.diagnostics(s)),
        (e) => b.errors.push({ stage: 'PAPER', reason: errorCode(e) }));
      return [200, b];
    }],
    ['pool-info', async (s) => tryP(async () => {
      const m = await curMkt(loadState, s, maxAgeMs);
      return [200, await indexedPool([m.pool, m.mintX, m.mintY, m.decimalsX, m.decimalsY].join(':'), m)];
    }, (e) => [503, { pool: s, status: 'UNAVAILABLE',
      reason: /^INDEX_[A-Z_]+$/.test(e.message) ? e.message : 'POOL_INFO_UNAVAILABLE' }])],
    ['price-history', async (s) => tryP(async () => [200, await indexedHistory(s, s)],
      (e) => [503, { pool: s, status: 'UNAVAILABLE',
        reason: /^(INDEX|HISTORY|INVALID)_[A-Z_]+$/.test(e.message) ? e.message : 'HISTORY_UNAVAILABLE' }])],
    ['state', async (s) => {
      const rel = locks.acquire('overview');
      if (!rel) return [409, { ...blk('STATE_READ_BUSY'), pool: s }];
      try { return [200, await scopedOverview(s)]; }
      catch { return [200, { ...blk('STATE_UNAVAILABLE'), pool: s, market: null,
        reviewGate: blk('STATE_UNAVAILABLE'), positions: [], monitoring: [], streams: {} }]; }
      finally { rel(); }
    }],
  ].map(([k, v]) => [API + k, v]));
  const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    + "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return async (req, res) => {
    const id = randomUUID(), began = T();
    res.setHeader('Cache-Control', 'no-store'), res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'), res.setHeader('Content-Security-Policy', csp);
    if (isStopping()) return send(res, 503, blk('SERVER_STOPPING'));
    if (req.headers.host !== '127.0.0.1:' + port) return send(res, 403, blk('LOCAL_HOST_REQUIRED'));
    res.once('finish', () => res.statusCode >= 400 && diagnosticLog({ component: 'TERMINAL', event: 'HTTP_ERROR',
      status: 'BLOCKED', reason: 'HTTP_' + res.statusCode, durationMs: T() - began, requestId: id }));
    try {
      if (req.method === 'GET' && req.url?.startsWith('/assets/')) {
        const a = assets?.get(req.url) ?? assets?.get(req.url.slice(8));
        return a ? res.writeHead(200, { 'Content-Type': a.type }).end(a.bytes) : send(res, 404, blk('ASSET_NOT_FOUND'));
      }
      const scoped = req.method === 'GET' ? R.scopedTerminalRequest(req.url, pool) : { path: req.url, pool };
      const scope = validateScope(scoped.pool);
      if (req.method === 'GET') {
        if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
        if (req.url === '/health') return send(res, 200, { status: 'RUNNING', pool, ...startup, ...RO });
        if (req.url === API + 'paper-pools') return send(res, 200, await paperService.list());
        const gr = getRoutes.get(scoped.path);
        if (gr) {
          const [st, body] = await gr(scope);
          return send(res, st, body);
        }
      }
      if (req.method === 'POST') {
        const route = postRoutes.get(req.url);
        if (route) {
          if (req.headers.origin !== origin) return send(res, 403, blk('LOCAL_ORIGIN_REQUIRED'));
          const rel = route.lock ? locks.acquire(route.lock) : () => {};
          if (!rel) return send(res, 409, route.errorBody ? route.errorBody(route.reason) : blk(route.reason));
          try { return send(res, 200, await route.handle(await jsonBody(req))); } finally { rel(); }
        }
      }
      return send(res, 404, blk('NOT_FOUND'));
    } catch (e) {
      const reason = errorCode(e, 'INPUT_OR_EVIDENCE_VALIDATION_FAILED');
      const route = req.method === 'POST' ? postRoutes.get(req.url) : null;
      return send(res, 400, route?.errorBody ? route.errorBody(reason) : blk(reason));
    }
  };
}
