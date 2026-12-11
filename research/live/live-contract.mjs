import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const J = JSON.stringify, PJ = JSON.parse;
export const sha = (b) => createHash('sha256').update(b).digest('hex');
export const blob = (b) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
export const assert = (v, m) => { if (!v) throw Error(m); };
const re = (p) => (v) => typeof v === 'string' && p.test(v), codeRe = /^[A-Z][A-Z0-9_]{0,95}$/, fz = Object.freeze;
export const poolAddress = re(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/), hash = re(/^[0-9a-f]{64}$/);
export const sigOk = re(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/), GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const isId = (v, m = 64) => typeof v === 'string' && new RegExp(`^[A-Za-z0-9_-]{1,${m}}$`).test(v);
export const finite = (v, lo, hi = Infinity) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
export const intIn = (v, lo = 0, hi = Infinity) => Number.isSafeInteger(v) && v >= lo && v <= hi;
export const validDecX = (d) => Number.isInteger(d) && d >= 0 && d <= 18;
export const freshInt = (v, now, max) => Number.isSafeInteger(v) && v <= now && now - v <= max;
export const sameFields = (a, b, keys, msg) => assert(!!a && !!b && keys.every((k) => a[k] === b[k]), msg);
export const pick = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k]]));
export const chk = (o, spec, code) => (assert(o && typeof o === 'object'
  && Object.entries(spec).every(([k, v]) => (typeof v === 'function' ? v(o[k]) : o[k] === v)), code), o);
export const chkAll = (a, spec, code) => (assert(Array.isArray(a), code), a.forEach((x) => chk(x, spec, code)), a);
export const rowEntries = (r) => r?.entries ?? (r?.status === 'OPEN_PROXY' ? 1 : 0);
export const validQuoteDecimals = (d) => d === 9 || d === 6;
export const QUOTE_MINTS = fz({
  So11111111111111111111111111111111111111112: fz({ symbol: 'SOL', decimals: 9, orientation: 'MEME_X_SOL_Y' }),
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: fz({ symbol: 'USDC', decimals: 6, orientation: 'BASE_X_USDC_Y' }),
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: fz({ symbol: 'USDT', decimals: 6, orientation: 'BASE_X_USDT_Y' }),
});
export const quoteInfo = (y) => QUOTE_MINTS[y] ?? null;
export const validQuoteOrientation = (o, d) => Object.values(QUOTE_MINTS).some((q) => q.orientation === o && q.decimals === d);
export const RO = fz({ decisionReady: false, executionReady: false }), RO3 = fz({ ...RO, pnlReady: false });
export const UNV = fz({ ...RO3, protocolExact: false, coverageVerified: false, modelEligible: false });
export const blk = (reason, d = {}) => ({ status: 'BLOCKED', reason, ...RO, ...d });
export const envObj = (extra = {}) => ({ schemaVersion: 1, ...RO, ...extra });
export const LIMITATIONS = fz({
  UNVERIFIED_CAPTURE: fz(['Derived from local capture evidence only; not independently verified.', 'No execution, signing, or realized PnL claim.']),
  PAPER_SNAPSHOT: fz([
    'Observed-share principal and diluted interval fees; not an added-liquidity counterfactual or realized PnL.',
    'Active Bin Q64 mark in raw Y units; virtual exits/repositions use same-snapshot marks and declared costs.',
    'Latest 1000 points retained per strategy; lifetime peak, drawdown, and claimed fees retained.',
  ]),
  PAPER_REPORT: fz([
    'Observed-share proxy, not realized PnL; missing intervals excluded without extrapolation.',
    'Interval contributions are additive in raw Y units; regime/horizon summaries are descriptive only.',
  ]),
});
export const isLocalHost = (h) => ['localhost', '127.0.0.1', '[::1]'].includes(h);
export const ensureDir = (d) => mkdir(d, { recursive: true, mode: 0o700 });
export const mkTmpDir = async (b, p) => (await ensureDir(b), mkdtemp(join(b, p)));
export const writePrivate = (p, content) => writeFile(p, content, { mode: 0o600, flag: 'wx' });
export const writeManifest = async (dir, obj) => {
  const bytes = J(obj, null, 2) + '\n';
  return await writePrivate(join(dir, 'manifest.json'), bytes), { bytes, hash: sha(bytes) };
};
export const rdSafe = (io) => (p, n) => io.safeDataPath(p).then((x) => io.boundedRead(x, n));
export const verifiedEvidence = async (read, path, digest, reason = 'EVIDENCE_HASH_MISMATCH') => (
  assert(hash(digest), reason), ((b) => (assert(sha(b) === digest, reason), b))(await read(path)));
export const chkHash = (rd, p, n, exp, code) => verifiedEvidence((q) => rd(q, n), p, exp, code);
export const rdJson = async (rd, p, n, rErr, pErr) => {
  const bytes = await rd(p, n).catch((e) => { throw rErr ? Error(rErr) : e; });
  try { return { bytes, hash: sha(bytes), data: PJ(bytes) }; } catch (e) { throw pErr ? Error(pErr) : e; }
};
export const raw = (v, bits = 128, c = 'RAW_INTEGER_INVALID') => (
  assert(typeof v === 'string' && /^\d{1,39}$/.test(v) && BigInt(v) < (1n << BigInt(bits)), c), BigInt(v));
export const r64 = (v, c = 'RAW_INVALID') => raw(v, 64, c);
export const amt64 = (v) => typeof v === 'string' && /^\d{1,20}$/.test(v) && BigInt(v) < 1n << 64n;
export const pos64 = (v) => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v) && BigInt(v) < 1n << 64n;
export const sumBig = (a) => a.reduce((s, v) => s + v, 0n), absBig = (v) => (v < 0n ? -v : v);
export const rawStr = (v, bits = 64, c = 'TOKEN_AMOUNT_INVALID') => (raw(v, bits, c), v);
export const lam = (v, c = 'LAMPORT_PRECISION_UNSUPPORTED') => (assert(intIn(v), c), v);
export const uStr = (v, bits = 64, msg = 'invalid unsigned integer') => (
  (n) => (assert(n >= 0n && n < (1n << BigInt(bits)), msg), n.toString()))(BigInt(v.toString()));
export const errorCode = (err, fb = 'INPUT_OR_EVIDENCE_VALIDATION_FAILED') => (
  (m) => (typeof m === 'string' && codeRe.test(m) ? m : fb))(typeof err === 'string' ? err : err?.message);
export const tryP = (fn, onErr = null) => Promise.resolve().then(fn).catch((e) => (onErr ? onErr(e) : null));
export const tryBlk = (base, fb, fn) => {
  try { return fn(); } catch (e) { return { ...base, status: 'BLOCKED', reason: errorCode(e, fb) }; }
};
export const lru = (m, k, v, max) => (
  m.delete(k), m.set(k, v), [...m.keys()].slice(0, Math.max(0, m.size - max)).forEach((x) => m.delete(x)));
export const sameSnapshot = (a, b) => !!a && !!b && intIn(a.slot) && hash(a.rawHash) && a.slot === b.slot && a.rawHash === b.rawHash;
export const blockedResponse = (pool, reason) => ({ ...envObj({ pool, status: 'BLOCKED' }), gaps: [reason] });
export const blockAnalysis = (rep, reason) => (Object.assign(rep, { status: 'BLOCKED', ...RO, calibrated: false, protocolExact: false }),
  delete rep.planPreview, delete rep.managementPreview, rep.gaps.push(reason), rep);

const code = (v) => (typeof v === 'string' && codeRe.test(v) ? v : 'UNCLASSIFIED');
export const sanitizeDiagnosticDetail = (v) => (typeof v !== 'string' ? null : ((s) => (s ? s.slice(0, 180) : null))(
  v.replace(/(?:https?|wss?):\/\/\S+/gi, '[REDACTED_URL]')
    .replace(/(?:api[-_]?key|token|secret|password|authorization|bearer)(\s*[=:]\s*)[^\s,;'"&]+/gi, '$1[REDACTED_SECRET]')
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[REDACTED_PATH]').replace(/[A-Za-z]:\\[^\s'"]+/g, '[REDACTED_PATH]')
    .replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()));
const reasonMap = [
  [['timeout', 'output cap'], 'CHILD_TIMEOUT_OR_OUTPUT_CAP'], [['did not return a json report'], 'CHILD_NON_JSON_EXIT'],
  [['exceeds one rpc request'], 'SINGLE_RPC_ACCOUNT_LIMIT_EXCEEDED'], [['unsupported market identity'], 'UNSUPPORTED_MARKET_IDENTITY'],
  [['evidence mismatch'], 'SNAPSHOT_EVIDENCE_MISMATCH'], [['did not converge'], 'ACCOUNT_DISCOVERY_DID_NOT_CONVERGE'],
  [['raw snapshot unavailable'], 'RAW_SNAPSHOT_UNAVAILABLE'], [['429', 'rate limit'], 'RPC_RATE_LIMITED'],
  [['403', '401', 'forbidden', 'unauthorized'], 'RPC_FORBIDDEN_OR_UNAUTHORIZED'],
  [['two-sided probe unavailable'], 'REFERENCE_TWO_SIDED_QUOTE_UNAVAILABLE'], [['missing or unsupported'], 'POSITION_MISSING_OR_UNSUPPORTED'],
];
export const classifyErrorReason = (err, fb = 'CAPTURE_OR_VALIDATION_FAILED') => ((msg) => (codeRe.test(msg) ? msg
  : reasonMap.find(([ns]) => ns.some((n) => msg.toLowerCase().includes(n)))?.[1] ?? code(fb)))(
  typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '');
export const diagnosticEvent = (x) => ((safe) => ({
  schemaVersion: 1, at: new Date().toISOString(), component: code(x.component), event: code(x.event), status: code(x.status),
  reason: x.reason == null ? null : code(x.reason), durationMs: intIn(x.durationMs) ? x.durationMs : null,
  requestId: safe(x.requestId, /^[a-f0-9-]{36}$/),
  stream: safe(x.stream, /^(market|references|(?:position|history):[1-9A-HJ-NP-Za-km-z]{32,44})$/),
  script: safe(x.script, /^[a-z0-9-]{1,60}\.mjs$/), pool: safe(x.pool, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
  slot: intIn(x.slot) ? x.slot : null, detail: sanitizeDiagnosticDetail(x.detail),
}))((v, r) => (typeof v === 'string' && r.test(v) ? v : null));
const recentDiag = [];
export const diagnosticRecent = () => recentDiag.slice();
export const diagnosticLog = (x) => ((e) => (recentDiag.push(e), recentDiag.length > 500 && recentDiag.shift(),
  console.log(J(e))))(diagnosticEvent(x));

const tryUnlink = (p) => unlink(p).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
export const rdOptJson = (read, p, lim, fb) => read(p, lim).then(PJ, (e) => (e.code === 'ENOENT' ? fb : Promise.reject(e)));
export async function atomicJson(path, value) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try { await writePrivate(tmp, J(value)); await rename(tmp, path); } finally { await tryUnlink(tmp); }
}
export async function saveArchiveDir(base, id, manifest, files = []) {
  const tmp = await mkTmpDir(base, '.pending-'), dir = join(base, id);
  try {
    for (const [n, b] of files) await writePrivate(join(tmp, n), b);
    await writeManifest(tmp, manifest);
    return await rename(tmp, dir), dir;
  } catch (e) { return await rm(tmp, { recursive: true, force: true }), Promise.reject(e); }
}
export function collectRefs(refs, { maxLen, lenErr, pathErr, conflictErr = pathErr, dataOnly = false }) {
  const res = new Map();
  for (const r of refs) {
    assert(typeof r?.path === 'string' && (!dataOnly || r.path.startsWith('data/')) && r.path.length <= 1024 && hash(r.sha256), pathErr);
    assert(!res.has(r.path) || res.get(r.path) === r.sha256, conflictErr);
    res.set(r.path, r.sha256);
  }
  return assert(res.size <= maxLen, lenErr), [...res].map(([path, sha256]) => ({ path, sha256 }));
}
export const sigFields = (x) => ({ signature: x.signature, slot: x.slot, err: x.err, blockTime: x.blockTime });
const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { return process.kill(pid, 0), true; } catch (e) { return e.code === 'EPERM'; }
};
export async function acquireWriterLock(path) {
  try { return await open(path, 'wx', 0o600); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const text = await readFile(path, 'utf8').then((s) => s.trim(), () => '');
    if (isPidAlive(/^\d{1,10}$/.test(text) ? Number(text) : NaN)) throw e;
    return await tryUnlink(path), open(path, 'wx', 0o600);
  }
}
export async function withWriterLock(dir, fn) {
  const path = join(dir, 'writer.lock'), h = await acquireWriterLock(path);
  try { return await h.writeFile(String(process.pid)), await fn(); }
  finally { try { await h.close(); } finally { await tryUnlink(path); } }
}
export async function watchLocked(dir, { watch = false, interval = 30, step, onError }) {
  const stop = new AbortController(), cancel = () => stop.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await withWriterLock(dir, async () => {
      do {
        try { await step(); } catch (e) { await onError(e); if (!watch) return void (process.exitCode = 1); }
        if (watch && !stop.signal.aborted) {
          await sleep(interval * 1000, undefined, { signal: stop.signal }).catch((e) => (e.name === 'AbortError' ? null : Promise.reject(e)));
        }
      } while (watch && !stop.signal.aborted);
    });
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}
export function createTerminalRuntime({ ROOT, DATA }) {
  const safeDataPath = async (path) => ((root, p) => (
    assert(((r) => r && !r.startsWith('..') && !isAbsolute(r))(relative(root, p)), 'INVALID_DATA_PATH'), p))(
    await realpath(DATA), await realpath(resolve(ROOT, path)));
  async function boundedRead(path, limit) {
    const h = await open(path, 'r');
    try {
      const st = await h.stat();
      assert(st.isFile() && st.size <= limit, 'EVIDENCE_SIZE_EXCEEDED');
      const bytes = Buffer.alloc(st.size + 1);
      let n = 0;
      for (let r; n < bytes.length && (r = await h.read(bytes, n, bytes.length - n, n)).bytesRead; n += r.bytesRead);
      return assert(n === st.size, 'EVIDENCE_SIZE_CHANGED'), bytes.subarray(0, n);
    } finally { await h.close(); }
  }
  async function jsonBody(req) {
    assert(req.headers['content-type']?.split(';')[0] === 'application/json', 'JSON_REQUIRED');
    let size = 0;
    const parts = [];
    for await (const b of req) { assert((size += b.length) <= 32768, 'BODY_TOO_LARGE'); parts.push(b); }
    return PJ(Buffer.concat(parts).toString('utf8'));
  }
  const run = (args, script = 'analyze-state.mjs', timeout = 30000, opts = {}) => new Promise((ok, fail) => {
    const { maxOut = 8388608, maxErr = 4096, children = null, fullPath = false, rawResult = false } = opts;
    const p = spawn(process.execPath, [join(ROOT, fullPath ? '' : 'research/live', script), ...args],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    children?.add(p);
    let size = 0, errSize = 0, failed = false;
    const parts = [], errParts = [];
    const timer = setTimeout(() => (failed = true, p.kill('SIGKILL')), timeout);
    p.stdout.on('data', (b) => ((size += b.length) > maxOut ? (failed = true, p.kill('SIGKILL')) : parts.push(b)));
    p.stderr.on('data', (b) => errSize < maxErr && (errParts.push(b.subarray(0, maxErr - errSize)), errSize += b.length));
    p.once('error', (e) => (children?.delete(p), clearTimeout(timer), fail(e)));
    p.once('close', (c) => {
      children?.delete(p);
      clearTimeout(timer);
      const errTxt = Buffer.concat(errParts).toString('utf8'), out = Buffer.concat(parts).toString('utf8');
      try {
        assert(!failed, rawResult ? 'child timeout or output cap' : 'ANALYSIS_TIMEOUT_OR_SIZE');
        if (!rawResult && c !== 0 && !out.trim()) {
          const err = errTxt.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]').trim();
          throw Error('ANALYSIS_CHILD_FAILED_' + c + (err ? ': ' + err.slice(0, 160) : ''));
        }
        let report;
        try { report = PJ(out); } catch (e) {
          if (!rawResult) throw e;
          throw Error('child did not return a JSON report (exit ' + String(c) + ')');
        }
        ok(rawResult ? { code: c, report, stderrHint: sanitizeDiagnosticDetail(errTxt) } : report);
      } catch (e) { return rawResult && (e.stderrHint = sanitizeDiagnosticDetail(errTxt)), fail(e); }
    });
  });
  const send = (res, s, v) => (res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8' }), res.end(J(v)));
  return { safeDataPath, boundedRead, jsonBody, run, send };
}
const lockResources = fz({
  overview: ['overview'], positionRead: ['positionRead'], positionAccounting: ['positionAccounting'], analysis: ['analysis'],
  replay: ['analysis', 'replay'], snapshot: ['snapshot'], holder: ['holder'], external: ['external'],
  walletEvidence: ['walletReview'], review: ['walletReview'], paper: ['paper'],
  builder: ['analysis', 'replay', 'snapshot', 'holder', 'external', 'builder'],
});
export function createTerminalLocks() {
  const active = new Set();
  return {
    acquire(name) {
      assert(Object.hasOwn(lockResources, name), 'UNKNOWN_TERMINAL_LOCK');
      const keys = lockResources[name];
      if (keys.some((k) => active.has(k))) return null;
      keys.forEach((k) => active.add(k));
      let rel = false;
      return () => !rel && (rel = true, keys.forEach((k) => active.delete(k)));
    },
  };
}
export const waitInterval = (ms, sig) => (sig.aborted ? Promise.resolve() : new Promise((resolve) => {
  const done = () => (clearTimeout(timer), sig.removeEventListener('abort', done), resolve());
  const timer = setTimeout(done, ms);
  sig.addEventListener('abort', done, { once: true });
}));
export async function runCollectorLanes(lanes, controller, { wait = waitInterval, onFatal = () => {} } = {}) {
  assert(Array.isArray(lanes) && lanes.length && lanes.length <= 4 && new Set(lanes.map((l) => l.name)).size === lanes.length
    && lanes.every((l) => typeof l.run === 'function' && intIn(l.intervalMs, 15000, 3600000)), 'INVALID_COLLECTOR_LANES');
  let fatal = null;
  await Promise.allSettled(lanes.map(async (lane) => {
    try {
      while (!controller.signal.aborted) {
        const began = Date.now();
        await lane.run();
        if (!controller.signal.aborted) await wait(Math.max(1000, lane.intervalMs - (Date.now() - began)), controller.signal);
      }
    } catch (e) { if (!fatal) { fatal = e; controller.abort(); onFatal(); } }
  }));
  if (fatal) throw fatal;
}
export const serializedWriter = (write, tail = Promise.resolve()) => (v) => (tail = tail.then(() => write(v)));
export function jsonIndexStore({ read, dirFn, maxItems, lenErr, parse }) {
  const load = async (...args) => {
    const rows = await rdOptJson(read, join(dirFn(...args), 'index.json'), 131072, []);
    return assert(Array.isArray(rows) && rows.length <= maxItems, lenErr), parse(rows, ...args);
  };
  const add = async (args, update) => {
    const d = dirFn(...args);
    await ensureDir(d);
    return withWriterLock(d, async () => {
      const next = update(await load(...args));
      return await atomicJson(join(d, 'index.json'), next), next.length;
    });
  };
  return { load, add };
}
const budgetRoot = fileURLToPath(new URL('../../data/rpc-budget/', import.meta.url));
export const nextGrant = (prev, now, sp) => (assert(intIn(now) && intIn(sp, 250, 5000)
  && intIn(prev, 0, now + 60000), 'RPC_SHARED_BUDGET_STATE_INVALID'), Math.max(now, prev));
export function sharedRpcBudget({ directory = budgetRoot, spacingMs = 250, clock = Date.now, sleep: pause = sleep } = {}) {
  return async (deadline) => {
    await ensureDir(directory);
    const lock = join(directory, 'grant.lock'), file = join(directory, 'next.json'), tmp = join(directory, 'next.tmp');
    while (clock() < deadline) {
      let h;
      try { h = await open(lock, 'wx', 0o600); } catch (e) {
        if (e.code !== 'EEXIST') throw Error('RPC_SHARED_BUDGET_IO');
        await pause(Math.min(25, Math.max(0, deadline - clock())));
        continue;
      }
      let delay = 0;
      try {
        const prev = await readFile(file, 'utf8').then((t) => (
          assert(t.length <= 128, 'RPC_SHARED_BUDGET_STATE_INVALID'), PJ(t).nextAt),
        (e) => (e.code === 'ENOENT' ? 0 : Promise.reject(e)));
        const now = clock(), grant = nextGrant(prev, now, spacingMs);
        assert(grant < deadline, 'RPC_SHARED_BUDGET_TIMEOUT');
        if (grant <= now) {
          await writeFile(tmp, J({ nextAt: now + spacingMs }), { mode: 0o600 });
          return rename(tmp, file);
        }
        delay = grant - now;
      } finally { try { await h.close(); } finally { await unlink(lock); } }
      await pause(Math.min(delay, Math.max(0, deadline - clock())));
    }
    throw Error('RPC_SHARED_BUDGET_TIMEOUT');
  };
}
const allowedRpc = new Set(['getMultipleAccounts', 'getProgramAccounts', 'getGenesisHash', 'getMinimumBalanceForRentExemption',
  'getSignaturesForAddress', 'getTransaction', 'getBlock', 'getAccountInfo', 'getSlot', 'getBlockTime', 'getEpochInfo']);
const retryHttp = new Set([408, 429, 500, 502, 503, 504]), retryRpc = new Set([-32005, -32016]);
const failRpc = (c, attempts, httpStatus = null, rpcCode = null) => Object.assign(new Error(c), { attempts, httpStatus, rpcCode });
async function readBoundedStream(res, maxBytes, tooLargeCode, emptyCode = 'EMPTY_BODY') {
  const reader = res.body?.getReader();
  if (!reader) throw Error(emptyCode);
  let size = 0;
  const parts = [];
  try {
    for (let r; !(r = await reader.read()).done; parts.push(Buffer.from(r.value))) {
      if ((size += r.value.byteLength) > maxBytes) throw Error(tooLargeCode);
    }
  } catch (e) { return await reader.cancel().catch(() => {}), Promise.reject(e); } finally { reader.releaseLock(); }
  return Buffer.concat(parts);
}
export async function fetchJsonBounded(url, { fetcher = fetch, headers = {}, timeoutMs = 8000, maxBytes = 1048576, pfx = 'HTTP', rawOut = false } = {}) {
  const res = await fetcher(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!res.ok) throw Error(res.status === 429 ? pfx + '_RATE_LIMITED' : res.status === 404 && pfx === 'INDEX' ? 'INDEX_NOT_FOUND' : pfx + '_HTTP_ERROR');
  const rawBytes = await readBoundedStream(res, maxBytes, pfx + '_RESPONSE_TOO_LARGE', pfx + '_EMPTY_BODY');
  let payload;
  try { payload = PJ(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)); } catch { throw Error(pfx + '_INVALID_JSON'); }
  return rawOut ? { payload, raw: rawBytes, hash: sha(rawBytes), receivedAt: Date.now() } : payload;
}
export function createReadRpc(endpoint, { fetcher = fetch, sleep: pause = sleep, timeoutMs = 8000, totalMs = 18000,
  maxAttempts = 3, spacingMs = 250, maxBytes = 8388608, clock = Date.now,
  grant = fetcher === fetch && clock === Date.now ? sharedRpcBudget() : null } = {}) {
  const url = new URL(endpoint), useKA = fetcher === fetch;
  assert(url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url.hostname)), 'RPC_SCHEME_INVALID');
  assert(intIn(maxAttempts, 1, 3) && intIn(timeoutMs, 1) && intIn(totalMs, timeoutMs, 60000)
    && intIn(spacingMs, 0, 5000) && intIn(maxBytes, 1, 67108864), 'RPC_CONFIG_INVALID');
  let tail = Promise.resolve(), nextAt = 0, queued = 0;
  async function execute(request, start) {
    assert(request?.jsonrpc === '2.0' && allowedRpc.has(request.method) && Array.isArray(request.params)
      && Number.isSafeInteger(request.id), 'RPC_READ_METHOD_REQUIRED');
    const body = J(request);
    let last = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const waitMs = Math.max(0, nextAt - clock());
      if (clock() - start + waitMs >= totalMs) break;
      if (waitMs) await pause(waitMs);
      if (grant) try { await grant(start + totalMs); } catch (e) {
        throw failRpc(/^RPC_SHARED_BUDGET_[A-Z_]+$/.test(e.message) ? e.message : 'RPC_SHARED_BUDGET_IO', attempt);
      }
      const rem = totalMs - (clock() - start);
      if (rem <= 0) break;
      nextAt = clock() + spacingMs;
      let res, text, p;
      try {
        res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'keep-alive' },
          body, ...(useKA ? { keepalive: true } : {}), signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, rem))), redirect: 'error' });
      } catch { last = failRpc('RPC_NETWORK_OR_TIMEOUT', attempt); }
      if (res) {
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          last = failRpc('RPC_HTTP_' + res.status, attempt, res.status);
          if (!retryHttp.has(res.status)) throw last;
        } else {
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedStream(res, maxBytes, 'RPC_RESPONSE_TOO_LARGE', 'RPC_EMPTY_BODY'));
          } catch (e) {
            throw failRpc(['RPC_EMPTY_BODY', 'RPC_RESPONSE_TOO_LARGE'].includes(e.message) ? e.message : 'RPC_BODY_READ_FAILED', attempt, res.status);
          }
          try { p = PJ(text); } catch { throw failRpc('RPC_INVALID_JSON', attempt, res.status); }
          if (p?.jsonrpc !== '2.0' || p.id !== request.id || (!p.error && !Object.hasOwn(p, 'result'))) throw failRpc('RPC_BAD_ENVELOPE', attempt, res.status);
          if (!p.error) return { raw: text, payload: p, httpStatus: res.status, attempts: attempt };
          const c = Number.isSafeInteger(p.error.code) ? p.error.code : null;
          last = failRpc(c === -32015 ? 'RPC_TRANSACTION_VERSION_UNSUPPORTED' : 'RPC_REMOTE_ERROR', attempt, res.status, c);
          if (!retryRpc.has(c)) throw last;
        }
      }
      if (attempt === maxAttempts) break;
      const rh = res?.headers.get('retry-after'), sec = rh && /^\d+$/.test(rh) ? Number(rh) : 0;
      const d = Math.max(250 * 2 ** (attempt - 1), sec * 1000);
      if (!Number.isFinite(d) || clock() - start + d >= totalMs) break;
      nextAt = Math.max(nextAt, clock() + d);
    }
    throw last ?? failRpc('RPC_RETRY_BUDGET_EXHAUSTED', 0);
  }
  return (request) => {
    if (queued >= 32) return Promise.reject(failRpc('RPC_QUEUE_LIMIT', 0));
    const start = clock();
    queued++;
    const job = tail.then(() => execute(request, start)).finally(() => queued--);
    return tail = job.catch(() => {}), job;
  };
}
const transportCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
export async function localHttpProbe(port, path, { timeoutMs = 12000, maxBytes = 8388608 } = {}) {
  assert(intIn(port, 1024, 65535) && /^\/(?!\/)[a-zA-Z0-9/_-]*$/.test(path), 'INVALID_LOCAL_PROBE_TARGET');
  const start = Date.now(), done = (v) => ({ port, path, ...v, elapsedMs: Date.now() - start });
  let res;
  try {
    res = await fetch('http://127.0.0.1:' + port + path, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    if (!res.ok) return await res.body?.cancel().catch(() => {}), done({ ok: false, httpStatus: res.status,
      reason: res.status >= 300 && res.status < 400 ? 'LOCAL_REDIRECT_REJECTED' : 'LOCAL_HTTP_ERROR' });
    let buf;
    try { buf = await readBoundedStream(res, maxBytes, 'LOCAL_RESPONSE_TOO_LARGE', 'LOCAL_EMPTY_BODY'); }
    catch (e) { return done({ ok: false, httpStatus: res.status, reason: e.message }); }
    try { return done({ ok: true, httpStatus: res.status, data: PJ(buf.toString('utf8')) }); }
    catch { return done({ ok: false, httpStatus: res.status, reason: buf.length ? 'LOCAL_INVALID_JSON' : 'LOCAL_EMPTY_BODY' }); }
  } catch (e) {
    const c = e?.cause?.code ?? e?.code;
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(c)
      ? 'LOCAL_TIMEOUT' : c === 'ECONNREFUSED' ? 'LOCAL_CONNECTION_REFUSED'
        : transportCodes.has(c) ? 'LOCAL_TRANSPORT_ERROR' : 'LOCAL_FETCH_FAILED';
    return done({ ok: false, httpStatus: res?.status ?? null, reason, ...(transportCodes.has(c) ? { errorCode: c } : {}) });
  }
}
export function classifyLocal({ health, state, collector, input, pool, htmlHash, serverHash, assetHash, backendHash, now = Date.now() }) {
  const known = typeof pool === 'string' && pool.length >= 32, m = state?.market;
  const valid = known && state?.status === 'CAPTURED_UNVERIFIED' && state.pool === pool && !state.decisionReady
    && !state.executionReady && intIn(m?.slot) && hash(m.rawHash) && intIn(m?.expiresAt, now + 1);
  const checks = [
    ['terminal-version', known && health?.status === 'RUNNING' && health.apiVersion === 'flow-data-v12'
      && health.pool === pool && health.htmlHash === htmlHash && health.serverHash === serverHash && hash(assetHash)
      && health.assetHash === assetHash && hash(backendHash) && health.backendHash === backendHash
      && health.decisionReady === false && health.executionReady === false, 'TERMINAL_UNAVAILABLE_OR_STALE'],
    ['collector', known && collector?.pool === pool && collector?.decisionReady === false, 'COLLECTOR_UNAVAILABLE_OR_WRONG_POOL'],
    ['market-snapshot', valid, 'MARKET_UNAVAILABLE_OR_STALE'],
    ['input-diagnostic', known && input?.pool === pool && input?.status === 'DIAGNOSTIC_ONLY' && input.modelInputReady === false
      && input.decisionReady === false && input.executionReady === false && Array.isArray(input.tasks)
      && input.marketSlot === m?.slot && input.marketRawHash === m?.rawHash && valid, 'MODEL_INPUT_DIAGNOSTIC_UNAVAILABLE'],
  ].map(([id, ok, reason]) => ({ id, status: ok ? 'PASS' : 'BLOCKED', reason: ok ? null : reason }));
  return { status: checks.every((c) => c.status === 'PASS') ? 'LOCAL_READ_CHECKS_PASSED' : 'LOCAL_READ_CHECKS_BLOCKED',
    checks, modelInputReady: false, ...RO, reviewGate: state?.reviewGate?.status ?? null, marketSlot: valid ? m.slot : null };
}
const mapU = (src, spec, msg) => Object.fromEntries(spec.map(([k, f, bits]) => [k, uStr(src[f], bits, msg)]));
const mktBinSpec = [['amountXRaw', 'amount_x', 64], ['amountYRaw', 'amount_y', 64], ['priceQ64Raw', 'price', 128],
  ['liquiditySupplyRaw', 'liquidity_supply', 128], ['feeXPerTokenRaw', 'fee_amount_x_per_token_stored', 128],
  ['feeYPerTokenRaw', 'fee_amount_y_per_token_stored', 128]];
const ordBinSpec = [['openOrderAmountRaw', 'open_order_amount', 64], ['totalProcessingOrderAmountRaw', 'total_processing_order_amount', 64],
  ['processedOrderRemainingAmountRaw', 'processed_order_remaining_amount', 64]];
export function decodeMarketBin(b, binId, version) {
  if (version !== 2 && version !== 3) throw Error('unsupported BinArray version');
  const msg = 'invalid unsigned raw integer', row = { binId, ...mapU(b, mktBinSpec, msg) };
  return Object.assign(row, version === 3 ? mapU(b, ordBinSpec, msg) : Object.fromEntries(ordBinSpec.map(([k]) => [k, null])));
}
export function bitmapIndexes(internal, positive, negative) {
  const scan = (words, n, map) => {
    assert(Array.isArray(words) && words.length === n, 'bitmap layout mismatch');
    const out = [];
    for (let i = 0; i < n; i++) {
      const w = BigInt(uStr(words[i], 64, 'bitmap word out of u64 range'));
      for (let b = 0; b < 64; b++) if ((w >> BigInt(b)) & 1n) out.push(map(i * 64 + b));
    }
    return out;
  };
  const out = scan(internal, 16, (b) => b - 512);
  assert((positive == null) === (negative == null), 'incomplete extension bitmap');
  if (positive != null) {
    assert(Array.isArray(positive) && Array.isArray(negative) && positive.length === 12 && negative.length === 12, 'extension bitmap layout mismatch');
    for (let i = 0; i < 12; i++) out.push(...scan(positive[i], 8, (b) => 512 + i * 512 + b), ...scan(negative[i], 8, (b) => -513 - i * 512 - b));
  }
  return out.sort((a, b) => a - b);
}
export const MAX_READ_TRANSACTION_VERSION = 1;
const idxOk = (v, n) => Number.isInteger(v) && v >= 0 && v < n && v <= 255;
const byteIndexes = (v) => Array.isArray(v) && v.every((x) => idxOk(x, 256)) && new Set(v).size === v.length;
export function resolveReadMessage(tx) {
  const msg = tx?.transaction?.message, meta = tx?.meta, version = tx?.version ?? 'legacy';
  assert(msg && meta && Array.isArray(msg.accountKeys) && msg.accountKeys.length > 0 && Array.isArray(msg.instructions), 'INVALID_TRANSACTION_MESSAGE');
  assert(['legacy', 0, 1].includes(version), 'UNSUPPORTED_TRANSACTION_VERSION');
  const loaded = meta.loadedAddresses;
  assert(loaded == null || (Array.isArray(loaded.writable) && Array.isArray(loaded.readonly)), 'INVALID_LOADED_ADDRESSES');
  const writable = loaded?.writable ?? [], readonly = loaded?.readonly ?? [];
  if (version === 0) {
    assert(msg.transactionConfig === undefined && Array.isArray(msg.addressTableLookups), 'INVALID_V0_MESSAGE');
    let w = 0, r = 0;
    for (const l of msg.addressTableLookups) {
      assert(poolAddress(l.accountKey) && byteIndexes(l.writableIndexes) && byteIndexes(l.readonlyIndexes)
        && l.writableIndexes.every((i) => !l.readonlyIndexes.includes(i)), 'INVALID_V0_LOOKUP');
      w += l.writableIndexes.length;
      r += l.readonlyIndexes.length;
    }
    assert(w === writable.length && r === readonly.length, 'LOADED_ADDRESS_COUNT_MISMATCH');
  } else {
    assert(msg.addressTableLookups === undefined && !writable.length && !readonly.length, 'UNEXPECTED_LOADED_ADDRESSES');
    assert(version === 1 ? msg.transactionConfig !== null && typeof msg.transactionConfig === 'object' && !Array.isArray(msg.transactionConfig)
      : msg.transactionConfig === undefined, version === 1 ? 'V1_CONFIG_MISSING' : 'UNEXPECTED_TRANSACTION_CONFIG');
  }
  const keys = [...msg.accountKeys, ...writable, ...readonly];
  assert(keys.length <= 256 && keys.every(poolAddress) && new Set(keys).size === keys.length, 'INVALID_ACCOUNT_KEYS');
  const instruction = (ix) => assert(ix && idxOk(ix.programIdIndex, keys.length) && Array.isArray(ix.accounts)
    && ix.accounts.every((i) => idxOk(i, keys.length)) && typeof ix.data === 'string' && /^[1-9A-HJ-NP-Za-km-z]*$/.test(ix.data), 'INVALID_COMPILED_INSTRUCTION');
  msg.instructions.forEach(instruction);
  const groups = meta.innerInstructions, seen = new Set();
  assert(groups == null || Array.isArray(groups), 'INVALID_INNER_INSTRUCTIONS');
  for (const g of groups ?? []) {
    assert(idxOk(g.index, msg.instructions.length) && !seen.has(g.index) && Array.isArray(g.instructions), 'INVALID_INNER_GROUP');
    seen.add(g.index);
    g.instructions.forEach(instruction);
  }
  return { version, keys, msg, meta };
}
const posBinSpec = [['supply', 'liquidity_supply', 128], ['amountX', 'amount_x', 64], ['amountY', 'amount_y', 64],
  ['feeGrowthX', 'fee_amount_x_per_token_stored', 128], ['feeGrowthY', 'fee_amount_y_per_token_stored', 128]];
const posFeeSpec = [['checkpointX', 'feeXPerTokenComplete', 128], ['checkpointY', 'feeYPerTokenComplete', 128],
  ['pendingX', 'feeXPending', 64], ['pendingY', 'feeYPending', 64]];
export const positionBinFields = (b, version, binId, share, fee, { allowV2 = false } = {}) => {
  assert(version === 3 || (version === 2 && allowV2), 'POSITION_BIN_VERSION_UNSUPPORTED');
  assert(Number.isSafeInteger(binId) && b && fee, 'POSITION_BIN_INVALID');
  const msg = 'POSITION_FIELD_OUT_OF_RANGE';
  return { binId, share: uStr(share, 128, msg), ...mapU(b, posBinSpec, msg), ...mapU(fee, posFeeSpec, msg) };
};
export function dependencyPlan({ pool, market = [], positions = [], positionHints = new Map(), clock = null, limit = 99 }) {
  assert(poolAddress(pool) && Array.isArray(market) && Array.isArray(positions) && positions.length <= 10
    && positionHints instanceof Map && intIn(limit, 1, 99), 'DEPENDENCY_PLAN_INVALID');
  const clean = (xs) => (assert(Array.isArray(xs) && xs.length <= 256 && xs.every(poolAddress), 'DEPENDENCY_ADDRESS_INVALID'),
    [...new Set(xs.filter((a) => a !== pool))]);
  const mandatory = clean([...market, ...(clock ? [clock] : [])]);
  assert(mandatory.length <= limit, 'MARKET_ACCOUNT_BUDGET_EXCEEDED');
  const selected = new Set(mandatory), deferred = [];
  for (const p of clean(positions)) {
    const group = clean([p, ...(positionHints.get(p) ?? [])]), next = new Set([...selected, ...group]);
    if (next.size > limit) deferred.push(p);
    else group.forEach((a) => selected.add(a));
  }
  return { accounts: [...selected], deferred, marketAccounts: mandatory };
}
export const sameAccounts = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
