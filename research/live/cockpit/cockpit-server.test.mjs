import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {connect as netConnect} from 'node:net';
import {mkdtemp, readFile, rm, mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createPrivateKey, generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import bs58 from 'bs58';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {createCockpitApp, applyCockpitServerLimits} from './cockpit-server.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function makeMockReqRes(method, url, opts = {}) {
  const {body = null, headers = {}} = opts;
  const remoteAddress = 'remoteAddress' in opts ? opts.remoteAddress : '127.0.0.1';
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  req.url = url;
  req.headers = {host: '127.0.0.1:8791', ...headers};
  req.socket = {remoteAddress};
  let reqTimeoutArg = null;
  req.setTimeout = ms => { reqTimeoutArg = ms; };

  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writableLength = 0;
  let statusCode = 200;
  let resHeaders = {};
  let resTimeoutArg = null;
  const chunks = [];
  res.setTimeout = ms => { resTimeoutArg = ms; };
  res.writeHead = (code, hdrs = {}) => { statusCode = code; resHeaders = hdrs; };
  res.write = chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  res.end = chunk => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    res.writableEnded = true;
    res.emit('close');
  };
  return {
    req,
    res,
    result: () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      return {statusCode, headers: resHeaders, raw, json: () => JSON.parse(raw), reqTimeoutArg, resTimeoutArg};
    }
  };
}

test('M3 P0-8a: auth + rate limit on /state and /candles, rightmost trusted XFF, and ?token= rejection', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-srv-auth-'));
  const validPool = new PublicKey(Buffer.alloc(32, 11)).toBase58();
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: 'top-secret-token',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    // 1. ?token= query param MUST NOT authenticate any route
    for (const url of [
      `/api/cockpit/state?pool=${validPool}&token=top-secret-token`,
      `/api/cockpit/candles?pool=${validPool}&token=top-secret-token`,
      `/api/cockpit/autopilot-stream?token=top-secret-token`,
      `/api/cockpit/dump?token=top-secret-token`
    ]) {
      const {req, res, result} = makeMockReqRes('GET', url);
      await app.handler(req, res);
      assert.equal(result().statusCode, 401, `?token= must be rejected on ${url}`);
    }

    // 2. Unauthenticated /state and /candles must return 401 when authToken is configured
    {
      const s = makeMockReqRes('GET', `/api/cockpit/state?pool=${validPool}`);
      await app.handler(s.req, s.res);
      assert.equal(s.result().statusCode, 401);

      const c = makeMockReqRes('GET', `/api/cockpit/candles?pool=${validPool}`);
      await app.handler(c.req, c.res);
      assert.equal(c.result().statusCode, 401);
    }

    // 3. Rightmost X-Forwarded-For behind trusted loopback proxy defeats leftmost XFF spoofing -> 429 on 21st request
    for (let i = 0; i < 20; i++) {
      const spoofedLeft = `10.0.0.${i + 1}`;
      const r = makeMockReqRes('GET', `/api/cockpit/candles?pool=${validPool}`, {
        headers: {'x-cockpit-token': 'top-secret-token', 'x-forwarded-for': `${spoofedLeft}, 198.51.100.77`},
        remoteAddress: '::ffff:127.0.0.1'
      });
      await app.handler(r.req, r.res);
      assert.equal(r.result().statusCode, 200, `request ${i + 1} within 20/min quota must succeed`);
    }
    const r21 = makeMockReqRes('GET', `/api/cockpit/state?pool=${validPool}`, {
      headers: {authorization: 'Bearer top-secret-token', 'x-forwarded-for': '203.0.113.99, 198.51.100.77'},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(r21.req, r21.res);
    assert.equal(r21.result().statusCode, 429, '21st request sharing rightmost XFF IP behind loopback proxy must hit 429 RATE_LIMITED');

    // 4. Untrusted non-loopback remoteAddress MUST ignore X-Forwarded-For and rate-limit by socket remoteAddress
    for (let i = 0; i < 20; i++) {
      const r = makeMockReqRes('GET', `/api/cockpit/candles?pool=${validPool}`, {
        headers: {'x-cockpit-token': 'top-secret-token', 'x-forwarded-for': `192.0.2.${i + 1}`},
        remoteAddress: '203.0.113.55'
      });
      await app.handler(r.req, r.res);
      assert.equal(r.result().statusCode, 200);
    }
    const rUntrusted21 = makeMockReqRes('GET', `/api/cockpit/candles?pool=${validPool}`, {
      headers: {'x-cockpit-token': 'top-secret-token', 'x-forwarded-for': '192.0.2.250'},
      remoteAddress: '203.0.113.55'
    });
    await app.handler(rUntrusted21.req, rUntrusted21.res);
    assert.equal(rUntrusted21.result().statusCode, 429, 'non-loopback remoteAddress must ignore XFF and rate-limit by remoteAddress');
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('M3 P0-8a: SSE auth, per-IP quota (MAX_SSE_PER_IP = 4), timeout(0), Host DNS rebinding check, server limits, and cockpit.js #token=', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-srv-sse-'));
  // 1. Local mode (!authToken): Host header validation blocks DNS rebinding -> 403
  const appLocal = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: '',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    for (const okHost of ['127.0.0.1:8791', 'localhost:8791', '[::1]:8791', '::1']) {
      const r = makeMockReqRes('GET', '/health', {headers: {host: okHost}});
      await appLocal.handler(r.req, r.res);
      assert.equal(r.result().statusCode, 200, `loopback host ${okHost} must be allowed`);
    }
    for (const badHost of ['evil.rebind.invalid', 'evil.rebind.invalid:8791', '']) {
      const r = makeMockReqRes('GET', '/health', {headers: {host: badHost}});
      await appLocal.handler(r.req, r.res);
      assert.equal(r.result().statusCode, 403, `non-loopback host "${badHost}" must return 403 HOST_FORBIDDEN`);
    }

    // 2. Per-IP SSE quota (MAX_SSE_PER_IP = 4 -> 5th returns 429) + req/res.setTimeout(0)
    const openStreams = [];
    for (let i = 0; i < 4; i++) {
      const s = makeMockReqRes('GET', '/api/cockpit/autopilot-stream', {
        headers: {'x-forwarded-for': '198.51.100.10'},
        remoteAddress: '127.0.0.1'
      });
      await appLocal.handler(s.req, s.res);
      const out = s.result();
      assert.equal(out.statusCode, 200, `SSE ${i + 1}/4 for IP must succeed`);
      assert.equal(out.reqTimeoutArg, 0, 'SSE must disable req requestTimeout');
      assert.equal(out.resTimeoutArg, 0, 'SSE must disable res timeout');
      openStreams.push(s);
    }
    const s5 = makeMockReqRes('GET', '/api/cockpit/autopilot-stream', {
      headers: {'x-forwarded-for': '198.51.100.10'},
      remoteAddress: '127.0.0.1'
    });
    await appLocal.handler(s5.req, s5.res);
    assert.equal(s5.result().statusCode, 429, '5th concurrent SSE from same IP must return 429 TOO_MANY_SSE_FOR_IP');

    // Different IP still allowed
    const sOther = makeMockReqRes('GET', '/api/cockpit/autopilot-stream', {
      headers: {'x-forwarded-for': '198.51.100.11'},
      remoteAddress: '127.0.0.1'
    });
    await appLocal.handler(sOther.req, sOther.res);
    assert.equal(sOther.result().statusCode, 200, 'different IP must still be allowed SSE');

    // Closing one stream from 198.51.100.10 frees a slot
    openStreams[0].res.emit('close');
    const sReopen = makeMockReqRes('GET', '/api/cockpit/autopilot-stream', {
      headers: {'x-forwarded-for': '198.51.100.10'},
      remoteAddress: '127.0.0.1'
    });
    await appLocal.handler(sReopen.req, sReopen.res);
    assert.equal(sReopen.result().statusCode, 200, 'closing SSE client must free per-IP quota');
  } finally {
    await appLocal.shutdown();
  }

  // 3. COCKPIT_ALLOWED_HOSTS allowlist enforcement
  const appAllowed = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: '',
    allowedHosts: 'cockpit.internal:8791',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    const ok = makeMockReqRes('GET', '/health', {headers: {host: 'cockpit.internal:8791'}});
    await appAllowed.handler(ok.req, ok.res);
    assert.equal(ok.result().statusCode, 200);
    const bad = makeMockReqRes('GET', '/health', {headers: {host: 'attacker.example'}});
    await appAllowed.handler(bad.req, bad.res);
    assert.equal(bad.result().statusCode, 403);
  } finally {
    await appAllowed.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }

  // 4. applyCockpitServerLimits configures Node HTTP server timeouts & maxConnections
  const srv = applyCockpitServerLimits(createServer(() => {}));
  assert.equal(srv.headersTimeout, 10000);
  assert.equal(srv.requestTimeout, 30000);
  assert.equal(srv.keepAliveTimeout, 5000);
  assert.ok(srv.connectionsCheckingInterval <= 1000, `connectionsCheckingInterval must be <= 1000ms (got ${srv.connectionsCheckingInterval})`);
  assert.equal(srv.maxConnections, 64);
  srv.close();

  // 5. public/cockpit.js extracts #token= from URL hash fragment (never ?token=) and uses X-Cockpit-Token in SSE fetch
  const uiSrc = await readFile(join(ROOT, 'research/live/cockpit/public/cockpit.js'), 'utf8');
  const tokenLine = uiSrc.split('\n').find(l => l.startsWith('const COCKPIT_TOKEN=') || l.startsWith('const getCockpitToken='));
  assert.ok(tokenLine, 'COCKPIT_TOKEN or getCockpitToken initializer must exist in cockpit.js');
  const store = new Map();
  let replacedUrl = null;
  const evalToken = (hashStr, searchStr = '') => {
    replacedUrl = null;
    const isGetter = tokenLine.startsWith('const getCockpitToken=');
    const fn = new Function('location', 'sessionStorage', 'history', `${tokenLine}; return ${isGetter ? 'getCockpitToken()' : 'COCKPIT_TOKEN'};`);
    return fn(
      {hash: hashStr, search: searchStr, pathname: '/cockpit'},
      {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)},
      {replaceState: (_s, _t, u) => { replacedUrl = u; }}
    );
  };
  assert.equal(evalToken('', '?token=leaked-query'), '', '?token= in query string must NOT be accepted by cockpit.js');
  assert.equal(evalToken('#token=hash-secret-99&view=detail', '?foo=1'), 'hash-secret-99', '#token= in hash fragment must be extracted');
  assert.equal(replacedUrl, '/cockpit?foo=1#view=detail', '#token= must be stripped from URL hash while preserving query & other hash params');
  assert.ok(
    uiSrc.includes("fetch(`./api/cockpit/autopilot-stream${fp}`,{headers:{'X-Cockpit-Token':COCKPIT_TOKEN}") ||
    uiSrc.includes("fetch(`./api/cockpit/autopilot-stream${fp}`,{headers:{'X-Cockpit-Token':tok}"),
    'cockpit.js must authenticate SSE via fetch + X-Cockpit-Token when token is set'
  );
});

test('M3 P1-2, P2-1, P2-2: stitchLiveCandle flash crash preservation, observeExternalMarket WSOL wiring, and serialized forceRescan', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-srv-p12-'));
  const poolAddr = new PublicKey(Buffer.alloc(32, 33)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 34)).toBase58();

  // 1. P1-2: stitchLiveCandle must NOT flatten an -85% flash crash (ratio = 6.67) to 0%
  const appOffline = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const solCrashPayload = {
      pool: poolAddr,
      timeframe: '5m',
      source: 'METEORA_DATAPI',
      candles: [
        {timestamp: nowSec - 600, open: 0.01, high: 0.0105, low: 0.0098, close: 0.01, volume: 50},
        {timestamp: nowSec - 300, open: 0.01, high: 0.0102, low: 0.0099, close: 0.01, volume: 50}
      ]
    };
    const mktCrash85 = {pool: poolAddr, activePrice: 0.0015, receivedAt: nowSec * 1000};
    const stitched = appOffline.stitchLiveCandle(solCrashPayload, mktCrash85, 300);
    assert.equal(stitched.unitScale, 1, '-85% flash crash (ratio 6.67) must keep unitScale === 1');
    const last = stitched.candles[stitched.candles.length - 1];
    const prev = stitched.candles[stitched.candles.length - 2];
    assert.ok(Math.abs(last.close / prev.close - 0.15) < 1e-6, `expected -85% crash preserved (ratio ~0.15), got ${last.close / prev.close}`);
  } finally {
    await appOffline.shutdown();
  }

  // 2. P2-1: /api/cockpit/state calls observeExternalMarket with full {pool, mintX, mintY, decimalsX, slot, rawHash} when mintY === WSOL_MINT
  // Use local state file + enableNetworkRpc=false? Wait: observeExternalMarket only runs when enableNetworkRpc=true!
  // Let's seed a local cache or mock fetcher for RPC + Meteora API + DexScreener!
  const fetchUrls = [];
  const appNet = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: true,
    fetcher: async url => {
      const u = String(url);
      fetchUrls.push(u);
      if (u.includes('api.dexscreener.com')) {
        return new Response(JSON.stringify([{
          chainId: 'solana',
          pairAddress: new PublicKey(Buffer.alloc(32, 44)).toBase58(),
          dexId: 'raydium',
          baseToken: {address: mintX},
          quoteToken: {address: WSOL_MINT},
          priceNative: '0.001',
          liquidity: {usd: 50000},
          volume: {h24: 120000}
        }]), {status: 200});
      }
      if (u.includes('datapi.meteora.ag')) {
        // Slow down meteora fetch slightly to test concurrent forceRescan serialization
        await new Promise(r => setTimeout(r, 25));
        return new Response(JSON.stringify({data: []}), {status: 200});
      }
      return new Response(JSON.stringify({}), {status: 404});
    }
  });
  try {
    // Seed a valid market into state route via local state file test? Wait: when enableNetworkRpc=true, loadPoolMarket calls directFetcher.
    // Let's verify P2-2 concurrent POST /api/cockpit/autopilot-config forceRescan serialization:
    const req1 = makeMockReqRes('POST', '/api/cockpit/autopilot-config', {body: {forceRescan: true}});
    const req2 = makeMockReqRes('POST', '/api/cockpit/autopilot-config', {body: {forceRescan: true}});
    await Promise.all([appNet.handler(req1.req, req1.res), appNet.handler(req2.req, req2.res)]);
    assert.equal(req1.result().statusCode, 200);
    assert.equal(req2.result().statusCode, 200);
    // Each forceRescan executes 4 Meteora API URLs sequentially; serialized 2 forceRescans => >= 8 Meteora calls (no skipped/dropped rescan)
    const meteoraCalls = fetchUrls.filter(u => u.includes('dlmm.datapi.meteora.ag')).length;
    assert.equal(meteoraCalls, 8, `expected 2 serialized forceRescans * 4 URLs = 8 Meteora calls, got ${meteoraCalls}`);

    // Verify P2-1 observeExternalMarket wiring by inspecting and exercising a real WSOL market via prime + direct mock RPC or state
    // Note: let's load local state fixture via enableNetworkRpc=true with mocked RPC getMultipleAccounts!
  } finally {
    await appNet.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('M3 P2-1: /api/cockpit/state invokes observeExternalMarket with {pool, mintX, mintY, decimalsX, slot, rawHash} for WSOL pools only', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-srv-p21-'));
  // Read EXWUU fixture from data/live or build a valid LbPair + BinArray RPC mock response
  // Actually let's check if data/live/EXWUU.../state.json or build encoded LbPair using sdk/anchor!
  const {default: anchor} = await import('@coral-xyz/anchor');
  const {MintLayout, TOKEN_PROGRAM_ID} = await import('@solana/spl-token');
  const {PROGRAM} = await import('../inspect-pool.mjs');

  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const lbDisc = Buffer.from(idl.accounts.find(a => a.name === 'LbPair').discriminator);
  const poolWsol = new PublicKey(Buffer.alloc(32, 61)).toBase58();
  const poolUsdc = new PublicKey(Buffer.alloc(32, 62)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 63)).toBase58();
  const vaultX = new PublicKey(Buffer.alloc(32, 64)).toBase58();
  const vaultY = new PublicKey(Buffer.alloc(32, 65)).toBase58();

  const makePairRec = quoteMint => {
    const raw = Buffer.alloc(2048, 0);
    lbDisc.copy(raw, 0);
    const base = coder.decode('LbPair', raw);
    base.parameters.base_factor = 5000;
    base.parameters.protocol_share = 500;
    base.active_id = -500;
    base.bin_step = 20;
    base.token_x_mint = new PublicKey(mintX);
    base.token_y_mint = new PublicKey(quoteMint);
    base.reserve_x = new PublicKey(vaultX);
    base.reserve_y = new PublicKey(vaultY);
    const out = Buffer.alloc(2048, 0);
    lbDisc.copy(out, 0);
    const len = coder.accountLayouts.get('LbPair').layout.encode(base, out, 8);
    return {data: [out.subarray(0, 8 + len).toString('base64'), 'base64'], owner: PROGRAM.toBase58(), executable: false, lamports: 10000000};
  };

  const mintBuf = Buffer.alloc(MintLayout.span);
  MintLayout.encode({mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default}, mintBuf);

  const pairWsolRec = makePairRec(WSOL_MINT);
  const pairUsdcRec = makePairRec(USDC_MINT);
  const mintRec = {data: [mintBuf.toString('base64'), 'base64'], owner: TOKEN_PROGRAM_ID.toBase58(), executable: false, lamports: 1461600};

  const dexScreenerCalls = [];
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: true,
    fetcher: async (url, init) => {
      const u = String(url);
      if (u.includes('api.dexscreener.com')) {
        dexScreenerCalls.push(u);
        return new Response(JSON.stringify([{
          chainId: 'solana',
          pairAddress: new PublicKey(Buffer.alloc(32, 77)).toBase58(),
          dexId: 'orca',
          baseToken: {address: mintX},
          quoteToken: {address: WSOL_MINT},
          priceNative: '0.001',
          liquidity: {usd: 45000},
          volume: {h24: 90000}
        }]), {status: 200});
      }
      if (u.includes('datapi.meteora.ag') || u.includes('dlmm-api.meteora.ag')) {
        return new Response(JSON.stringify({}), {status: 404});
      }
      const rpcBody = JSON.parse(init.body);
      const addrs = rpcBody.params[0];
      const value = addrs.map(addr => {
        if (addr === poolWsol) return pairWsolRec;
        if (addr === poolUsdc) return pairUsdcRec;
        if (addr === mintX) return mintRec;
        return null;
      });
      return new Response(JSON.stringify({jsonrpc: '2.0', id: rpcBody.id, result: {context: {slot: 42000}, value}}), {status: 200});
    }
  });

  try {
    // 1. WSOL pool calls observeExternalMarket cleanly without EXTERNAL_MARKET_IDENTITY_INVALID
    const rWsol = makeMockReqRes('GET', `/api/cockpit/state?pool=${poolWsol}`);
    await app.handler(rWsol.req, rWsol.res);
    const outWsol = rWsol.result();
    assert.equal(outWsol.statusCode, 200);
    const jsonWsol = outWsol.json();
    assert.equal(dexScreenerCalls.length, 1, 'WSOL pool must invoke observeExternalMarket -> DexScreener');
    assert.ok(jsonWsol.external && jsonWsol.external.pool === poolWsol && jsonWsol.external.mintX === mintX && jsonWsol.external.mintY === WSOL_MINT);
    assert.equal(jsonWsol.external.decimalsX, 6);
    assert.equal(jsonWsol.external.marketSlot, 42000);
    assert.equal(jsonWsol.external.candidates.length, 1);

    // 2. Non-WSOL pool (USDC quote) must NOT invoke observeExternalMarket
    const rUsdc = makeMockReqRes('GET', `/api/cockpit/state?pool=${poolUsdc}`);
    await app.handler(rUsdc.req, rUsdc.res);
    assert.equal(rUsdc.result().statusCode, 200);
    assert.equal(dexScreenerCalls.length, 1, 'non-WSOL pool must skip observeExternalMarket');
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('M3 Iter2 P0-8a & P2-1: concurrent SSE burst quota, undefined remoteAddress XFF bypass, unauth ?focus= RPC gate, externalCache pool isolation, and Slowloris drop', {timeout: 25000}, async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-srv-iter2-'));
  const poolA = new PublicKey(Buffer.alloc(32, 81)).toBase58();
  const poolB = new PublicKey(Buffer.alloc(32, 82)).toBase58();
  const poolUsdc = new PublicKey(Buffer.alloc(32, 83)).toBase58();
  const mintX = new PublicKey(Buffer.alloc(32, 84)).toBase58();
  const vaultX = new PublicKey(Buffer.alloc(32, 85)).toBase58();
  const vaultY = new PublicKey(Buffer.alloc(32, 86)).toBase58();

  const {default: anchor} = await import('@coral-xyz/anchor');
  const {MintLayout, TOKEN_PROGRAM_ID} = await import('@solana/spl-token');
  const {PROGRAM} = await import('../inspect-pool.mjs');
  const idl = JSON.parse(await readFile(IDL_PATH, 'utf8'));
  const coder = new anchor.BorshAccountsCoder(idl);
  const lbDisc = Buffer.from(idl.accounts.find(a => a.name === 'LbPair').discriminator);
  const makePairRec = quoteMint => {
    const raw = Buffer.alloc(2048, 0);
    lbDisc.copy(raw, 0);
    const base = coder.decode('LbPair', raw);
    base.parameters.base_factor = 5000;
    base.parameters.protocol_share = 500;
    base.active_id = -500;
    base.bin_step = 20;
    base.token_x_mint = new PublicKey(mintX);
    base.token_y_mint = new PublicKey(quoteMint);
    base.reserve_x = new PublicKey(vaultX);
    base.reserve_y = new PublicKey(vaultY);
    const out = Buffer.alloc(2048, 0);
    lbDisc.copy(out, 0);
    const len = coder.accountLayouts.get('LbPair').layout.encode(base, out, 8);
    return {data: [out.subarray(0, 8 + len).toString('base64'), 'base64'], owner: PROGRAM.toBase58(), executable: false, lamports: 10000000};
  };
  const mintBuf = Buffer.alloc(MintLayout.span);
  MintLayout.encode({mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default}, mintBuf);
  const pairWsolRec = makePairRec(WSOL_MINT);
  const pairUsdcRec = makePairRec(USDC_MINT);
  const mintRec = {data: [mintBuf.toString('base64'), 'base64'], owner: TOKEN_PROGRAM_ID.toBase58(), executable: false, lamports: 1461600};

  let rpcCalls = 0;
  let dexCalls = 0;
  const appNet = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: true,
    authToken: 'iter2-secret',
    fetcher: async (url, init) => {
      const u = String(url);
      if (u.includes('api.dexscreener.com')) {
        dexCalls++;
        return new Response(JSON.stringify([{
          chainId: 'solana',
          pairAddress: new PublicKey(Buffer.alloc(32, 87)).toBase58(),
          dexId: 'raydium',
          baseToken: {address: mintX},
          quoteToken: {address: WSOL_MINT},
          priceNative: '0.001',
          liquidity: {usd: 50000},
          volume: {h24: 100000}
        }]), {status: 200});
      }
      if (u.includes('datapi.meteora.ag') || u.includes('dlmm-api.meteora.ag')) {
        return new Response(JSON.stringify({data: []}), {status: 200});
      }
      rpcCalls++;
      const rpcBody = JSON.parse(init.body);
      const addrs = rpcBody.params[0];
      const value = addrs.map(addr => {
        if (addr === poolA || addr === poolB) return pairWsolRec;
        if (addr === poolUsdc) return pairUsdcRec;
        if (addr === mintX) return mintRec;
        return null;
      });
      return new Response(JSON.stringify({jsonrpc: '2.0', id: rpcBody.id, result: {context: {slot: 55000}, value}}), {status: 200});
    }
  });

  try {
    // 1. Concurrent SSE burst (10 parallel requests with ?focus=): max 4 HTTP 200, 6 HTTP 429
    const burstReqs = Array.from({length: 10}, () => makeMockReqRes('GET', `/api/cockpit/autopilot-stream?focus=${poolA}`, {
      headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': '198.51.100.222'},
      remoteAddress: '127.0.0.1'
    }));
    await Promise.all(burstReqs.map(r => appNet.handler(r.req, r.res)));
    const statuses = burstReqs.map(r => r.result().statusCode);
    assert.equal(statuses.filter(s => s === 200).length, 4, `concurrent SSE burst must allow strictly 4 HTTP 200 (got ${JSON.stringify(statuses)})`);
    assert.equal(statuses.filter(s => s === 429).length, 6, `concurrent SSE burst must reject excess 6 with 429 (got ${JSON.stringify(statuses)})`);

    // 2. Unauthenticated GET /api/cockpit/autopilot?focus=<pool> must NOT trigger outbound RPC (allowNetworkFetch: false)
    const rpcBeforeUnauth = rpcCalls;
    const unauthFocus = makeMockReqRes('GET', `/api/cockpit/autopilot?focus=${poolA}`);
    await appNet.handler(unauthFocus.req, unauthFocus.res);
    assert.equal(unauthFocus.result().statusCode, 200);
    assert.equal(rpcCalls, rpcBeforeUnauth, 'unauthenticated /api/cockpit/autopilot?focus= must keep allowNetworkFetch: false');

    // Authenticated GET /api/cockpit/autopilot?focus=<pool> triggers RPC
    const authFocus = makeMockReqRes('GET', `/api/cockpit/autopilot?focus=${poolA}`, {
      headers: {'x-cockpit-token': 'iter2-secret'}
    });
    await appNet.handler(authFocus.req, authFocus.res);
    assert.equal(authFocus.result().statusCode, 200);
    assert.ok(rpcCalls > rpcBeforeUnauth, 'authenticated /api/cockpit/autopilot?focus= must permit RPC fetch');

    // 3. getClientIp with remoteAddress: undefined must ignore X-Forwarded-For and rate-limit as 'local'
    for (let i = 0; i < 20; i++) {
      const r = makeMockReqRes('GET', `/api/cockpit/candles?pool=${poolA}`, {
        headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': `203.0.113.${i + 1}`},
        remoteAddress: undefined
      });
      await appNet.handler(r.req, r.res);
      assert.equal(r.result().statusCode, 200);
    }
    const rUndef21 = makeMockReqRes('GET', `/api/cockpit/candles?pool=${poolA}`, {
      headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': '203.0.113.250'},
      remoteAddress: undefined
    });
    await appNet.handler(rUndef21.req, rUndef21.res);
    assert.equal(rUndef21.result().statusCode, 429, 'undefined remoteAddress must ignore spoofed XFF and rate-limit by local');

    // 4. externalCache isolation: poolA (WSOL) -> poolUsdc (USDC) must NOT bleed -> poolB (WSOL sharing mintX) must observe poolB
    const rA = makeMockReqRes('GET', `/api/cockpit/state?pool=${poolA}`, {
      headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': '198.51.100.201'},
      remoteAddress: '127.0.0.1'
    });
    await appNet.handler(rA.req, rA.res);
    assert.equal(rA.result().statusCode, 200);
    assert.equal(rA.result().json().external?.pool, poolA);
    const dexAfterA = dexCalls;

    const rUsdc = makeMockReqRes('GET', `/api/cockpit/state?pool=${poolUsdc}`, {
      headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': '198.51.100.201'},
      remoteAddress: '127.0.0.1'
    });
    await appNet.handler(rUsdc.req, rUsdc.res);
    assert.equal(rUsdc.result().statusCode, 200);
    assert.equal(rUsdc.result().json().external, null, 'non-WSOL pool sharing mintX must NOT inherit cached WSOL external observation');
    assert.equal(dexCalls, dexAfterA);

    const rB = makeMockReqRes('GET', `/api/cockpit/state?pool=${poolB}`, {
      headers: {'x-cockpit-token': 'iter2-secret', 'x-forwarded-for': '198.51.100.201'},
      remoteAddress: '127.0.0.1'
    });
    await appNet.handler(rB.req, rB.res);
    assert.equal(rB.result().statusCode, 200);
    assert.equal(rB.result().json().external?.pool, poolB, 'distinct WSOL pool sharing mintX must return its own external.pool, not poolA');
    assert.equal(dexCalls, dexAfterA + 1);
  } finally {
    await appNet.shutdown();
  }

  // 5. Real Slowloris incomplete-header TCP socket must be closed by headersTimeout (~10s) within <= 11.5s
  const appLocal = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: '',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  const srv = applyCockpitServerLimits(createServer((req, res) => { void appLocal.handler(req, res); }));
  try {
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const elapsedMs = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      let connected = false;
      const sock = netConnect(port, '127.0.0.1', () => {
        connected = true;
        sock.resume();
        sock.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Slow: `);
      });
      const guard = setTimeout(() => { sock.destroy(); resolve(Infinity); }, 11500);
      sock.on('close', () => { clearTimeout(guard); resolve(Date.now() - t0); });
      sock.on('error', err => { clearTimeout(guard); if (!connected) reject(err); else resolve(Date.now() - t0); });
    });
    assert.ok(elapsedMs >= 9000 && elapsedMs <= 11500, `Slowloris incomplete-header socket must drop around 10s headersTimeout (got ${elapsedMs}ms)`);
  } finally {
    await new Promise(resolve => srv.close(resolve));
    await appLocal.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

function createEd25519Signer() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const spki = publicKey.export({format: 'der', type: 'spki'});
  const rawPub = spki.subarray(spki.length - 32);
  const pubkeyBase58 = new PublicKey(rawPub).toBase58();
  const signMessage = msg => bs58.encode(cryptoSign(null, Buffer.from(String(msg), 'utf8'), privateKey));
  return {pubkeyBase58, signMessage};
}

test('Live Control-Plane: /api/live/* mandatory auth (even when cockpit authToken is empty) & strict CSRF Origin guards', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-live-auth-'));
  const liveDir = join(tmpDir, 'live-executor');
  const appAuto = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: '',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    // 1. Even with authToken: '', /api/live/* MUST reject unauthenticated & ?token= requests with 401
    const autoTok = await appAuto.getLiveAuthToken();
    assert.ok(autoTok.length >= 32, 'auto-generated cockpit-auth.json token must be non-empty');

    const rNoAuth = makeMockReqRes('GET', '/api/live/auth-check');
    await appAuto.handler(rNoAuth.req, rNoAuth.res);
    assert.equal(rNoAuth.result().statusCode, 401);

    const rQueryTok = makeMockReqRes('GET', `/api/live/auth-check?token=${autoTok}`);
    await appAuto.handler(rQueryTok.req, rQueryTok.res);
    assert.equal(rQueryTok.result().statusCode, 401, '?token= must never authenticate /api/live/*');

    const rHdr = makeMockReqRes('GET', '/api/live/auth-check', {
      headers: {'x-cockpit-token': autoTok}
    });
    await appAuto.handler(rHdr.req, rHdr.res);
    assert.equal(rHdr.result().statusCode, 200);
    assert.deepEqual(rHdr.result().json(), {ok: true, authorized: true});

    const rBearer = makeMockReqRes('GET', '/api/live/auth-check', {
      headers: {authorization: `Bearer ${autoTok}`}
    });
    await appAuto.handler(rBearer.req, rBearer.res);
    assert.equal(rBearer.result().statusCode, 200);

    // 2. CSRF Origin mismatch on PUT and POST -> 403 CROSS_ORIGIN_FORBIDDEN
    const rBadOriginPut = makeMockReqRes('PUT', '/api/live/config', {
      headers: {
        host: '127.0.0.1:8791',
        origin: 'https://evil.attacker.example',
        'x-cockpit-token': autoTok
      },
      body: {maxCandidatesWhenIdle: 4}
    });
    await appAuto.handler(rBadOriginPut.req, rBadOriginPut.res);
    assert.equal(rBadOriginPut.result().statusCode, 403);
    assert.equal(rBadOriginPut.result().json().error, 'CROSS_ORIGIN_FORBIDDEN');

    const rBadOriginPost = makeMockReqRes('POST', '/api/live/shadow-arena', {
      headers: {
        host: '127.0.0.1:8791',
        origin: 'http://127.0.0.1:9999',
        'x-cockpit-token': autoTok
      },
      body: {paused: true}
    });
    await appAuto.handler(rBadOriginPost.req, rBadOriginPost.res);
    assert.equal(rBadOriginPost.result().statusCode, 403);
    assert.equal(rBadOriginPost.result().json().error, 'CROSS_ORIGIN_FORBIDDEN');
  } finally {
    await appAuto.shutdown();
  }

  // 3. Non-loopback Host requires Origin header on POST/PUT even when authorized
  const appRemote = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: 'prod-cockpit-secret-99',
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    const rMissingOrigin = makeMockReqRes('POST', '/api/live/shadow-arena', {
      headers: {
        host: 'dlmm.flowgateai.com',
        'x-cockpit-token': 'prod-cockpit-secret-99'
      },
      body: {paused: true}
    });
    await appRemote.handler(rMissingOrigin.req, rMissingOrigin.res);
    assert.equal(rMissingOrigin.result().statusCode, 403);
    assert.equal(rMissingOrigin.result().json().error, 'ORIGIN_REQUIRED');

    const rValidOrigin = makeMockReqRes('POST', '/api/live/shadow-arena', {
      headers: {
        host: 'dlmm.flowgateai.com',
        origin: 'https://dlmm.flowgateai.com',
        'x-cockpit-token': 'prod-cockpit-secret-99'
      },
      body: {paused: true}
    });
    await appRemote.handler(rValidOrigin.req, rValidOrigin.res);
    assert.equal(rValidOrigin.result().statusCode, 200);
    assert.equal(rValidOrigin.result().json().shadowArenaPaused, true);
  } finally {
    await appRemote.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Live Control-Plane: GET/PUT /api/live/config secret masking, write-only preservation, ZAN WS derivation, status & ledger', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-live-cfg-'));
  const liveDir = join(tmpDir, 'live-executor');
  const tok = 'live-cfg-secret-token';
  const zanKey = 'a1b2c3d4e5f67890abcdef1234567890';
  const zanRpc = `https://api.zan.top/node/v1/solana/mainnet/${zanKey}`;
  const tgToken = '123456789:AAFakeSecretTelegramTokenXYZ12345';

  class MockWebSocket {
    constructor(url) {
      this.url = url;
      setImmediate(() => {
        this.onopen?.();
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'slotSubscribe') {
        setImmediate(() => {
          this.onmessage?.({data: JSON.stringify({jsonrpc: '2.0', id: msg.id, result: 42})});
        });
      }
    }
    close() {}
  }

  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: tok,
    wsFactory: MockWebSocket,
    fetcher: async (url, init) => {
      const u = String(url);
      if (u.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ok: true, result: {message_id: 1}}), {status: 200});
      }
      const body = JSON.parse(init.body);
      if (body.method === 'getSlot') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: 333444555}), {status: 200});
      }
      if (body.method === 'getProgramAccounts') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: []}), {status: 200});
      }
      if (body.method === 'getMultipleAccounts') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: {context: {slot: 333444555}, value: [null, null]}}), {status: 200});
      }
      return new Response(JSON.stringify({}), {status: 404});
    }
  });
  try {
    // 1. PUT config with ZAN RPC + Telegram token -> auto-derives /node/ws/v1/ and masks all secrets
    const rPut = makeMockReqRes('PUT', '/api/live/config', {
      headers: {'x-cockpit-token': tok},
      body: {
        rpcUrl: zanRpc,
        telegramBotToken: tgToken,
        telegramChatId: '-100123456',
        riskCaps: {maxTotalDeploySol: 2.5, maxSolPerPosition: 0.8}
      }
    });
    await app.handler(rPut.req, rPut.res);
    assert.equal(rPut.result().statusCode, 200);
    const putJson = rPut.result().json();
    assert.equal(putJson.ok, true);
    assert.equal(putJson.config.hasRpcUrl, true);
    assert.ok(!rPut.result().raw.includes(zanKey), 'raw ZAN API key must never appear in response');
    assert.ok(!rPut.result().raw.includes(tgToken), 'raw Telegram token must never appear in response');
    assert.ok(putJson.config.rpcUrlMasked.includes('api.zan.top/node/v1/solana/mainnet/••••7890'));
    assert.ok(putJson.config.wsUrlMasked.includes('wss://api.zan.top/node/ws/v1/solana/mainnet/••••7890'));

    // 2. Subsequent PUT with masked/blank secrets preserves original secrets on disk
    const rPut2 = makeMockReqRes('PUT', '/api/live/config', {
      headers: {'x-cockpit-token': tok},
      body: {
        rpcUrl: putJson.config.rpcUrlMasked,
        telegramBotToken: '',
        maxCandidatesWhenIdle: 5
      }
    });
    await app.handler(rPut2.req, rPut2.res);
    assert.equal(rPut2.result().statusCode, 200);
    const rawDisk = JSON.parse(await readFile(join(liveDir, 'runtime-config.json'), 'utf8'));
    assert.equal(rawDisk.rpcUrl, zanRpc, 'masked RPC placeholder must preserve existing rpcUrl');
    assert.equal(rawDisk.wsUrl, `wss://api.zan.top/node/ws/v1/solana/mainnet/${zanKey}`);
    assert.equal(rawDisk.telegramBotToken, tgToken, 'blank telegramBotToken must preserve existing secret');
    assert.equal(rawDisk.maxCandidatesWhenIdle, 5);

    // 3. GET /api/live/config & GET /api/live/status never leak secrets and return all required status keys
    const rGetCfg = makeMockReqRes('GET', '/api/live/config', {headers: {'x-cockpit-token': tok}});
    await app.handler(rGetCfg.req, rGetCfg.res);
    assert.equal(rGetCfg.result().statusCode, 200);
    assert.ok(!rGetCfg.result().raw.includes(zanKey));

    const rStatus = makeMockReqRes('GET', '/api/live/status', {headers: {'x-cockpit-token': tok}});
    await app.handler(rStatus.req, rStatus.res);
    assert.equal(rStatus.result().statusCode, 200);
    const st = rStatus.result().json();
    assert.equal(st.ok, true);
    assert.equal(st.daemonOnline, false);
    assert.ok(!rStatus.result().raw.includes(zanKey));
    for (const k of ['configSummary', 'rpcQuota', 'walletPubkey', 'ownerPhantomPubkey', 'withdrawAddressLocked', 'mode', 'navBreakdown', 'activePositions', 'candidateFunnel', 'riskStatus', 'dryRunHealth', 'wsStatus', 'lastError']) {
      assert.ok(k in st.status, `status must include ${k}`);
    }

    // 4. POST /api/live/test-rpc & /api/live/test-telegram
    const rTestRpc = makeMockReqRes('POST', '/api/live/test-rpc', {headers: {'x-cockpit-token': tok}, body: {}});
    await app.handler(rTestRpc.req, rTestRpc.res);
    assert.equal(rTestRpc.result().statusCode, 200);
    const rpcRes = rTestRpc.result().json();
    assert.equal(rpcRes.ok, true);
    assert.equal(rpcRes.httpOk, true);
    assert.equal(rpcRes.gpaOk, true);
    assert.equal(rpcRes.wsOk, true);
    assert.equal(rpcRes.slot, 333444555);
    assert.ok(!rTestRpc.result().raw.includes(zanKey));

    const rTestTg = makeMockReqRes('POST', '/api/live/test-telegram', {headers: {'x-cockpit-token': tok}, body: {}});
    await app.handler(rTestTg.req, rTestTg.res);
    assert.equal(rTestTg.result().statusCode, 200);
    assert.equal(rTestTg.result().json().sent, true);

    // 5. GET /api/live/ledger parses JSONL, redacts secrets, returns newest first & summary
    await writeFile(join(liveDir, 'realized-ledger.jsonl'), [
      JSON.stringify({event: 'EXIT_TO_SOL', realizedPnlSol: 0.015, rentRecoveredSol: 0.057, gasSol: 0.0001, note: zanRpc}),
      'malformed-json-line',
      JSON.stringify({event: 'EXIT_TO_SOL', realizedPnlSol: -0.005, rentRecoveredSol: 0.057, gasSol: 0.0002})
    ].join('\n') + '\n');
    const rLedger = makeMockReqRes('GET', '/api/live/ledger?limit=10', {headers: {'x-cockpit-token': tok}});
    await app.handler(rLedger.req, rLedger.res);
    assert.equal(rLedger.result().statusCode, 200);
    const lJson = rLedger.result().json();
    assert.equal(lJson.records.length, 2);
    assert.equal(lJson.records[0].realizedPnlSol, -0.005, 'ledger must be returned newest first');
    assert.ok(!rLedger.result().raw.includes(zanKey), 'ledger must redact secrets');
    assert.equal(lJson.summary.totalTrades, 2);
    assert.equal(lJson.summary.realizedPnlSol, 0.01);
    assert.equal(lJson.summary.totalRentRecoveredSol, 0.114);
    assert.equal(lJson.summary.totalGasSol, 0.0003);
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Live Control-Plane: wallet/init (200 -> 409) and Phantom challenge/bind Ed25519 lock, bad sig 401, replay 400, rebind 409', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-live-wallet-'));
  const liveDir = join(tmpDir, 'live-executor');
  const tok = 'live-wallet-secret-token';
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: tok,
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    // 1. wallet/init -> 200 first time, 409 second time
    const rInit1 = makeMockReqRes('POST', '/api/live/wallet/init', {headers: {'x-cockpit-token': tok}, body: {}});
    await app.handler(rInit1.req, rInit1.res);
    assert.equal(rInit1.result().statusCode, 200);
    const walletPubkey = rInit1.result().json().walletPubkey;
    assert.ok(new PublicKey(walletPubkey).toBase58() === walletPubkey);

    const rInit2 = makeMockReqRes('POST', '/api/live/wallet/init', {headers: {'x-cockpit-token': tok}, body: {}});
    await app.handler(rInit2.req, rInit2.res);
    assert.equal(rInit2.result().statusCode, 409);
    assert.equal(rInit2.result().json().error, 'WALLET_ALREADY_EXISTS');

    // 2. Phantom challenge + bad signature -> 401
    const ownerA = createEd25519Signer();
    const ownerB = createEd25519Signer();

    const rChBad = makeMockReqRes('POST', '/api/live/wallet/phantom-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {ownerPhantomPubkey: ownerA.pubkeyBase58}
    });
    await app.handler(rChBad.req, rChBad.res);
    assert.equal(rChBad.result().statusCode, 200);
    const chBad = rChBad.result().json().challenge;

    const rBindBadSig = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: ownerA.pubkeyBase58,
        nonce: chBad.nonce,
        message: chBad.message,
        signature: ownerB.signMessage(chBad.message),
        lock: true
      }
    });
    await app.handler(rBindBadSig.req, rBindBadSig.res);
    assert.equal(rBindBadSig.result().statusCode, 401);
    assert.equal(rBindBadSig.result().json().error, 'INVALID_PHANTOM_SIGNATURE');

    // 3. Valid Phantom challenge + valid Ed25519 signature -> 200 & locked
    const rChOk = makeMockReqRes('POST', '/api/live/wallet/phantom-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {ownerPhantomPubkey: ownerA.pubkeyBase58}
    });
    await app.handler(rChOk.req, rChOk.res);
    const chOk = rChOk.result().json().challenge;

    const rBindOk = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: ownerA.pubkeyBase58,
        nonce: chOk.nonce,
        message: chOk.message,
        signature: ownerA.signMessage(chOk.message),
        lock: true
      }
    });
    await app.handler(rBindOk.req, rBindOk.res);
    assert.equal(rBindOk.result().statusCode, 200);
    const bindJson = rBindOk.result().json();
    assert.equal(bindJson.ownerPhantomPubkey, ownerA.pubkeyBase58);
    assert.equal(bindJson.withdrawAddressLocked, true);

    // 4. Replay of used nonce -> 400
    const rReplay = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: ownerA.pubkeyBase58,
        nonce: chOk.nonce,
        message: chOk.message,
        signature: ownerA.signMessage(chOk.message),
        lock: true
      }
    });
    await app.handler(rReplay.req, rReplay.res);
    assert.equal(rReplay.result().statusCode, 400);

    // 5. Re-binding a DIFFERENT Phantom pubkey -> 409 WITHDRAW_ADDRESS_LOCKED
    const rChB = makeMockReqRes('POST', '/api/live/wallet/phantom-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {ownerPhantomPubkey: ownerB.pubkeyBase58}
    });
    await app.handler(rChB.req, rChB.res);
    const chB = rChB.result().json().challenge;

    const rBindB = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: ownerB.pubkeyBase58,
        nonce: chB.nonce,
        message: chB.message,
        signature: ownerB.signMessage(chB.message),
        lock: true
      }
    });
    await app.handler(rBindB.req, rBindB.res);
    assert.equal(rBindB.result().statusCode, 409);
    assert.equal(rBindB.result().json().error, 'WITHDRAW_ADDRESS_LOCKED');
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Live Control-Plane: mode, emergency-flatten, reset-breakers, withdraw confirmation guards & shadow-arena toggle', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-live-guards-'));
  const liveDir = join(tmpDir, 'live-executor');
  const tok = 'live-guards-secret-token';
  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: tok,
    fetcher: async () => new Response(JSON.stringify({data: []}), {status: 200})
  });
  try {
    // 1. POST /api/live/mode LIVE requires confirmPhrase 'ARM LIVE SOL', and refuses when daemon offline (503)
    const rModeNoPhrase = makeMockReqRes('POST', '/api/live/mode', {
      headers: {'x-cockpit-token': tok},
      body: {mode: 'LIVE', confirmPhrase: 'WRONG'}
    });
    await app.handler(rModeNoPhrase.req, rModeNoPhrase.res);
    assert.equal(rModeNoPhrase.result().statusCode, 400);

    const rModeOffline = makeMockReqRes('POST', '/api/live/mode', {
      headers: {'x-cockpit-token': tok},
      body: {mode: 'LIVE', confirmPhrase: 'ARM LIVE SOL'}
    });
    await app.handler(rModeOffline.req, rModeOffline.res);
    assert.equal(rModeOffline.result().statusCode, 503);

    const rModeDry = makeMockReqRes('POST', '/api/live/mode', {
      headers: {'x-cockpit-token': tok},
      body: {mode: 'DRY_RUN'}
    });
    await app.handler(rModeDry.req, rModeDry.res);
    assert.equal(rModeDry.result().statusCode, 200);
    assert.equal(rModeDry.result().json().mode, 'DRY_RUN');

    // 2. POST /api/live/emergency-flatten execute=true requires 'FLATTEN ALL'
    const rFlatBad = makeMockReqRes('POST', '/api/live/emergency-flatten', {
      headers: {'x-cockpit-token': tok},
      body: {execute: true, confirmPhrase: 'NOPE'}
    });
    await app.handler(rFlatBad.req, rFlatBad.res);
    assert.equal(rFlatBad.result().statusCode, 400);

    // 3. POST /api/live/reset-breakers clearKillSwitch=true requires 'RESET KILLSWITCH'
    const rResetBad = makeMockReqRes('POST', '/api/live/reset-breakers', {
      headers: {'x-cockpit-token': tok},
      body: {clearKillSwitch: true, confirmPhrase: 'WRONG'}
    });
    await app.handler(rResetBad.req, rResetBad.res);
    assert.equal(rResetBad.result().statusCode, 400);

    await mkdir(liveDir, {recursive: true});
    await writeFile(join(liveDir, '.killswitch'), JSON.stringify({reason: 'TEST_KS'}) + '\n');
    const rResetOk = makeMockReqRes('POST', '/api/live/reset-breakers', {
      headers: {'x-cockpit-token': tok},
      body: {clearKillSwitch: true, confirmPhrase: 'RESET KILLSWITCH', operatorReason: 'UNIT_TEST'}
    });
    await app.handler(rResetOk.req, rResetOk.res);
    assert.equal(rResetOk.result().statusCode, 200);
    assert.equal(rResetOk.result().json().result.clearedKillSwitch, true);

    // 4. POST /api/live/wallet/withdraw execute=true requires last 6 chars of destinationPubkey
    const destPk = new PublicKey(Buffer.alloc(32, 9)).toBase58();
    const rWithdrawBad = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: destPk, amountSol: 0.1, execute: true, confirmPhrase: '000000'}
    });
    await app.handler(rWithdrawBad.req, rWithdrawBad.res);
    assert.equal(rWithdrawBad.result().statusCode, 400);
    assert.equal(rWithdrawBad.result().json().error, 'CONFIRM_PHRASE_MISMATCH');

    // 5. POST /api/live/shadow-arena toggles shadowArenaPaused & persists flag
    const rPause = makeMockReqRes('POST', '/api/live/shadow-arena', {
      headers: {'x-cockpit-token': tok},
      body: {paused: true}
    });
    await app.handler(rPause.req, rPause.res);
    assert.equal(rPause.result().statusCode, 200);
    assert.equal(rPause.result().json().shadowArenaPaused, true);
    assert.equal(app.getShadowArenaPaused(), true);

    const rResume = makeMockReqRes('POST', '/api/live/shadow-arena', {
      headers: {'x-cockpit-token': tok},
      body: {paused: false}
    });
    await app.handler(rResume.req, rResume.res);
    assert.equal(rResume.result().statusCode, 200);
    assert.equal(rResume.result().json().shadowArenaPaused, false);
    assert.equal(app.getShadowArenaPaused(), false);
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Audit Regression & UI<->Backend Contract: status/config/ledger/flatten/withdraw fields, 422 on failed withdraw/flatten, paused persistence, and client WS key masking', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-live-contract-'));
  const liveDir = join(tmpDir, 'live-executor');
  const tok = 'contract-test-secret-token';
  const owner = createEd25519Signer();
  let mockGpaPositions = [];
  let mockSimErr = null;

  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: tok,
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getProgramAccounts') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: mockGpaPositions}), {status: 200});
      }
      if (body.method === 'getMultipleAccounts') {
        const reqKeys = Array.isArray(body.params?.[0]) ? body.params[0] : [];
        if (mockGpaPositions.length > 0 && reqKeys.some(k => mockGpaPositions.some(p => p.pubkey === k))) {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              context: {slot: 400_000_000},
              value: reqKeys.map(k => mockGpaPositions.some(p => p.pubkey === k)
                ? {lamports: 21_238_600, data: ['', 'base64'], owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', executable: false}
                : null)
            }
          }), {status: 200});
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            context: {slot: 400_000_000},
            value: [
              {lamports: 2_000_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111'},
              null
            ]
          }
        }), {status: 200});
      }
      if (body.method === 'getRecentPrioritizationFees') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: [{prioritizationFee: 5000}]}), {status: 200});
      }
      if (body.method === 'getLatestBlockhash') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {context: {slot: 400_000_000}, value: {blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 400_000_100}}
        }), {status: 200});
      }
      if (body.method === 'simulateTransaction') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {context: {slot: 400_000_000}, value: {err: mockSimErr, unitsConsumed: 35000, logs: []}}
        }), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: null}), {status: 200});
    }
  });
  try {
    // 1. Init wallet, bind Phantom (even with lock:false must stay locked=true), save nested zanQuotaConfig
    const rInit = makeMockReqRes('POST', '/api/live/wallet/init', {headers: {'x-cockpit-token': tok}, body: {}});
    await app.handler(rInit.req, rInit.res);
    assert.equal(rInit.result().statusCode, 200);

    const rCh = makeMockReqRes('POST', '/api/live/wallet/phantom-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {ownerPhantomPubkey: owner.pubkeyBase58}
    });
    await app.handler(rCh.req, rCh.res);
    const ch = rCh.result().json().challenge;
    const rBind = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: owner.pubkeyBase58,
        nonce: ch.nonce,
        message: ch.message,
        signature: owner.signMessage(ch.message),
        lock: false
      }
    });
    await app.handler(rBind.req, rBind.res);
    assert.equal(rBind.result().statusCode, 200);
    assert.equal(rBind.result().json().withdrawAddressLocked, true, 'P2-1: server must always lock Phantom bind');

    const rCfgPut = makeMockReqRes('PUT', '/api/live/config', {
      headers: {'x-cockpit-token': tok},
      body: {
        rpcUrl: 'https://api.zan.top/node/v1/solana/mainnet/abcdef0123456789abcdef0123456789',
        zanQuotaConfig: {monthlyCreditLimit: 75_000_000, dailyCreditBudget: 2_200_000}
      }
    });
    await app.handler(rCfgPut.req, rCfgPut.res);
    assert.equal(rCfgPut.result().statusCode, 200);
    const cfgOut = rCfgPut.result().json().config;
    assert.equal(cfgOut.rpcConfigured, true);
    assert.equal(cfgOut.wsConfigured, true);
    assert.equal(cfgOut.zanQuotaConfig.monthlyCreditLimit, 75_000_000);
    assert.equal(cfgOut.zanQuotaConfig.dailyCreditBudget, 2_200_000);

    // 2. P1-4: PAUSED mode persists to runtime-config.json and reflects in offline /api/live/status
    const rPause = makeMockReqRes('POST', '/api/live/mode', {
      headers: {'x-cockpit-token': tok},
      body: {mode: 'PAUSED'}
    });
    await app.handler(rPause.req, rPause.res);
    assert.equal(rPause.result().statusCode, 200);

    // 3. UI <-> Backend Contract Check on GET /api/live/status
    const rSt = makeMockReqRes('GET', '/api/live/status', {headers: {'x-cockpit-token': tok}});
    await app.handler(rSt.req, rSt.res);
    assert.equal(rSt.result().statusCode, 200);
    const st = rSt.result().json().status;
    assert.equal(st.mode, 'PAUSED', 'P1-4: offline status must restore persisted PAUSED mode');
    // riskStatus contract (P0-3)
    for (const k of ['killSwitchActive', 'dailyDrawdownPct', 'maxDailyDrawdownPct', 'maxConsecutiveTxFailures', 'consecutiveTxFailures', 'txFailurePaused', 'rpcDisconnectPaused']) {
      assert.ok(k in st.riskStatus, `riskStatus missing ${k}`);
    }
    // navBreakdown contract (P1-1 #4)
    for (const k of ['totalNavSol', 'nativeSol', 'wsolSol', 'spendableLiquidSol', 'positionsPrincipalSol', 'positionsUnclaimedFeeSol', 'positionsRentSol']) {
      assert.ok(k in st.navBreakdown, `navBreakdown missing ${k}`);
    }
    // rpcQuota contract (P1-1 #5)
    for (const k of ['callsLast1m', 'creditsLast1m', 'rateLimit429CountToday', 'creditsTodayUtc', 'creditsMonthUtc', 'dailyCreditBudget', 'monthlyCreditLimit', 'dailyUsagePct', 'monthlyUsagePct', 'p50LatencyMs', 'p95LatencyMs', 'byMethod']) {
      assert.ok(k in st.rpcQuota, `rpcQuota missing ${k}`);
    }
    for (const m of ['getProgramAccounts', 'getMultipleAccounts', 'getTokenAccountsByOwner', 'getAccountInfo', 'simulateTransaction', 'sendTransaction', 'other']) {
      assert.ok(m in st.rpcQuota.byMethod, `rpcQuota.byMethod missing ${m}`);
    }
    // candidateFunnel contract (P1-1 #7)
    for (const s of ['apiScanned', 'tierAdmitted', 'probed', 'seriesReady', 'positiveEv']) {
      assert.ok(s in st.candidateFunnel.stages, `candidateFunnel.stages missing ${s}`);
    }
    assert.ok(Array.isArray(st.candidateFunnel.topCandidates));
    // dryRunHealth contract (P1-1 #3)
    for (const k of ['continuousUptimeMs', 'simTxPassCount', 'simTxFailCount', 'wsReconnects', 'qualifiedForLiveArm']) {
      assert.ok(k in st.dryRunHealth, `dryRunHealth missing ${k}`);
    }

    // 4. P0-1 & P0-2: /api/live/wallet/withdraw returns 409 when on-chain position exists & 422 when simulation fails (NEVER HTTP 200!)
    const trackedPosPk = new PublicKey(Buffer.alloc(32, 7)).toBase58();
    await mkdir(join(liveDir, 'positions'), {recursive: true});
    await writeFile(join(liveDir, 'positions', `${trackedPosPk}.json`), '[]', {mode: 0o600});
    mockGpaPositions = [{pubkey: trackedPosPk, account: {data: ['', 'base64']}}];
    const rWOpenPos = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 'MAX', execute: false}
    });
    await app.handler(rWOpenPos.req, rWOpenPos.res);
    assert.equal(rWOpenPos.result().statusCode, 409, 'P0-1: open on-chain position must return 409');
    assert.equal(rWOpenPos.result().json().ok, false);
    assert.equal(rWOpenPos.result().json().error, 'POSITIONS_STILL_OPEN');

    mockGpaPositions = [];
    mockSimErr = {InstructionError: [0, 'Custom']};
    const rWSimFail = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 0.5, execute: false}
    });
    await app.handler(rWSimFail.req, rWSimFail.res);
    assert.equal(rWSimFail.result().statusCode, 422, 'P0-2: failed withdrawal simulation must return 422 (NOT 200)');
    assert.equal(rWSimFail.result().json().ok, false);

    mockSimErr = null;
    const rWOk = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 'MAX', execute: false}
    });
    await app.handler(rWOk.req, rWOk.res);
    assert.equal(rWOk.result().statusCode, 200);
    assert.equal(rWOk.result().json().ok, true);
    assert.equal(rWOk.result().json().result.transferSol, 1.9985);

    // 5. P2-2: Verify live-console.js maskUrlSecretClient strips trailing slash and masks ZAN key & query api-key
    const consoleSrc = await readFile(join(ROOT, 'research/live/cockpit/public/live-console.js'), 'utf8');
    const fnMatch = consoleSrc.match(/function maskUrlSecretClient\(urlStr\) \{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'maskUrlSecretClient helper must exist in live-console.js');
    const maskFn = new Function(`${fnMatch[0]}; return maskUrlSecretClient;`)();
    const secretKey = 'a1b2c3d4e5f67890abcdef1234567890';
    const maskedTrailing = maskFn(`wss://api.zan.top/node/ws/v1/solana/mainnet/${secretKey}/`);
    assert.ok(!maskedTrailing.includes(secretKey), `P2-2: trailing slash URL leaked secret: ${maskedTrailing}`);
    assert.ok(maskedTrailing.includes('••••7890'));
    const maskedQuery = maskFn(`wss://mainnet.helius-rpc.com/?api-key=${secretKey}`);
    assert.ok(!maskedQuery.includes(secretKey), `P2-2: query api-key leaked secret: ${maskedQuery}`);
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('Same-IP Trust Auto-Login (CF-Connecting-IP & anti-spoof) + Mandatory Phantom Ed25519 Signature on Withdrawal', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cp-ip-'));
  const liveDir = join(tmpDir, 'live-executor');
  const tok = 'ip-trust-secret-token';
  const owner = createEd25519Signer();
  const attacker = createEd25519Signer();

  const app = createCockpitApp({
    rootDir: ROOT,
    dataDir: tmpDir,
    liveDataDir: liveDir,
    idlPath: IDL_PATH,
    enableNetworkRpc: false,
    authToken: tok,
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getMultipleAccounts') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            context: {slot: 400_000_000},
            value: [
              {lamports: 2_000_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111'},
              null
            ]
          }
        }), {status: 200});
      }
      if (body.method === 'getRecentPrioritizationFees') {
        return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: [{prioritizationFee: 5000}]}), {status: 200});
      }
      if (body.method === 'getLatestBlockhash') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {context: {slot: 400_000_000}, value: {blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 400_000_100}}
        }), {status: 200});
      }
      if (body.method === 'simulateTransaction') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {context: {slot: 400_000_000}, value: {err: null, unitsConsumed: 35000, logs: []}}
        }), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: null}), {status: 200});
    }
  });

  try {
    const homeIp = '203.0.113.42';
    const otherIp = '198.51.100.77';

    // 1. Before trusting homeIp, second Mac without token gets 401
    const rUnauthHome = makeMockReqRes('GET', '/api/live/status', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(rUnauthHome.req, rUnauthHome.res);
    assert.equal(rUnauthHome.result().statusCode, 401);

    // 2. First Mac authenticates with token & trusts homeIp (via Cloudflare CF-Connecting-IP behind loopback Caddy)
    const rTrust = makeMockReqRes('POST', '/api/live/auth/trust-ip', {
      headers: {
        host: 'dlmm.flowgateai.com',
        origin: 'https://dlmm.flowgateai.com',
        'x-cockpit-token': tok,
        'cf-connecting-ip': homeIp,
        'x-forwarded-for': `${homeIp}, 172.70.1.9`
      },
      remoteAddress: '127.0.0.1',
      body: {ttlDays: 7}
    });
    await app.handler(rTrust.req, rTrust.res);
    assert.equal(rTrust.result().statusCode, 200);
    assert.equal(rTrust.result().json().trustedIp, homeIp);

    // 3. Second Mac on same homeIp accesses /api/live/auth-check?detail=1 & /api/live/status WITHOUT token -> 200
    const rSecondMacCheck = makeMockReqRes('GET', '/api/live/auth-check?detail=1', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': homeIp, 'x-forwarded-for': `${homeIp}, 172.70.2.8`},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(rSecondMacCheck.req, rSecondMacCheck.res);
    assert.equal(rSecondMacCheck.result().statusCode, 200);
    assert.equal(rSecondMacCheck.result().json().authMethod, 'trusted_ip');
    assert.equal(rSecondMacCheck.result().json().ipTrusted, true);

    const rSecondMacStatus = makeMockReqRes('GET', '/api/live/status', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(rSecondMacStatus.req, rSecondMacStatus.res);
    assert.equal(rSecondMacStatus.result().statusCode, 200);

    // 4. Different IP (or direct non-loopback client spoofing CF-Connecting-IP) is rejected with 401
    const rOtherIp = makeMockReqRes('GET', '/api/live/status', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': otherIp},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(rOtherIp.req, rOtherIp.res);
    assert.equal(rOtherIp.result().statusCode, 401);

    const rSpoofDirect = makeMockReqRes('GET', '/api/live/status', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: otherIp
    });
    await app.handler(rSpoofDirect.req, rSpoofDirect.res);
    assert.equal(rSpoofDirect.result().statusCode, 401, 'must never trust CF-Connecting-IP from non-loopback socket');

    // 5. trusted_ip session cannot re-extend IP trust (403 TOKEN_REQUIRED_TO_TRUST_IP)
    const rExtend = makeMockReqRes('POST', '/api/live/auth/trust-ip', {
      headers: {host: 'dlmm.flowgateai.com', origin: 'https://dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: '127.0.0.1',
      body: {ttlDays: 30}
    });
    await app.handler(rExtend.req, rExtend.res);
    assert.equal(rExtend.result().statusCode, 403);
    assert.equal(rExtend.result().json().error, 'TOKEN_REQUIRED_TO_TRUST_IP');

    // 6. Mandatory Phantom Ed25519 signature on real withdrawal (execute: true)
    await app.handler(...Object.values(makeMockReqRes('POST', '/api/live/wallet/init', {
      headers: {'x-cockpit-token': tok}, body: {}
    })).slice(0, 2));
    const rCh = makeMockReqRes('POST', '/api/live/wallet/phantom-challenge', {
      headers: {'x-cockpit-token': tok}, body: {ownerPhantomPubkey: owner.pubkeyBase58}
    });
    await app.handler(rCh.req, rCh.res);
    const bindCh = rCh.result().json().challenge;
    const rBind = makeMockReqRes('POST', '/api/live/wallet/phantom-bind', {
      headers: {'x-cockpit-token': tok},
      body: {
        ownerPhantomPubkey: owner.pubkeyBase58,
        nonce: bindCh.nonce,
        message: bindCh.message,
        signature: owner.signMessage(bindCh.message),
        lock: true
      }
    });
    await app.handler(rBind.req, rBind.res);
    assert.equal(rBind.result().statusCode, 200);

    // 6a. Execute withdraw WITHOUT Phantom signature -> 401 PHANTOM_WITHDRAW_AUTH_REQUIRED
    const rNoSig = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {
        destinationPubkey: owner.pubkeyBase58,
        amountSol: 0.5,
        execute: true,
        confirmPhrase: owner.pubkeyBase58.slice(-6)
      }
    });
    await app.handler(rNoSig.req, rNoSig.res);
    assert.equal(rNoSig.result().statusCode, 401);
    assert.equal(rNoSig.result().json().error, 'PHANTOM_WITHDRAW_AUTH_REQUIRED');

    // 6b. Request withdraw challenge & test attacker wrong signature -> 401 PHANTOM_WITHDRAW_SIGNATURE_INVALID
    const rWCh1 = makeMockReqRes('POST', '/api/live/wallet/withdraw-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 0.5}
    });
    await app.handler(rWCh1.req, rWCh1.res);
    assert.equal(rWCh1.result().statusCode, 200);
    const wCh1 = rWCh1.result().json().challenge;

    const rBadSig = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {
        destinationPubkey: owner.pubkeyBase58,
        amountSol: 0.5,
        execute: true,
        confirmPhrase: owner.pubkeyBase58.slice(-6),
        withdrawAuth: {nonce: wCh1.nonce, message: wCh1.message, signature: attacker.signMessage(wCh1.message)}
      }
    });
    await app.handler(rBadSig.req, rBadSig.res);
    assert.equal(rBadSig.result().statusCode, 401);
    assert.equal(rBadSig.result().json().error, 'PHANTOM_WITHDRAW_SIGNATURE_INVALID');

    // 6c. Tampering amount after signing -> 400 WITHDRAW_CHALLENGE_MISMATCH
    const rWCh2 = makeMockReqRes('POST', '/api/live/wallet/withdraw-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 0.5}
    });
    await app.handler(rWCh2.req, rWCh2.res);
    const wCh2 = rWCh2.result().json().challenge;
    const rTamperAmt = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {
        destinationPubkey: owner.pubkeyBase58,
        amountSol: 'MAX',
        execute: true,
        confirmPhrase: owner.pubkeyBase58.slice(-6),
        withdrawAuth: {nonce: wCh2.nonce, message: wCh2.message, signature: owner.signMessage(wCh2.message)}
      }
    });
    await app.handler(rTamperAmt.req, rTamperAmt.res);
    assert.equal(rTamperAmt.result().statusCode, 400);
    assert.equal(rTamperAmt.result().json().error, 'WITHDRAW_CHALLENGE_MISMATCH');

    // 6d. Valid owner signature passes auth guard (reaches RPC_URL_REQUIRED since no RPC configured) & nonce cannot be replayed
    const rWCh3 = makeMockReqRes('POST', '/api/live/wallet/withdraw-challenge', {
      headers: {'x-cockpit-token': tok},
      body: {destinationPubkey: owner.pubkeyBase58, amountSol: 0.5}
    });
    await app.handler(rWCh3.req, rWCh3.res);
    const wCh3 = rWCh3.result().json().challenge;
    const validAuth = {nonce: wCh3.nonce, message: wCh3.message, signature: owner.signMessage(wCh3.message)};

    const rGoodSig = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {
        destinationPubkey: owner.pubkeyBase58,
        amountSol: 0.5,
        execute: true,
        confirmPhrase: owner.pubkeyBase58.slice(-6),
        withdrawAuth: validAuth
      }
    });
    await app.handler(rGoodSig.req, rGoodSig.res);
    assert.equal(rGoodSig.result().statusCode, 400);
    assert.equal(rGoodSig.result().json().error, 'RPC_URL_REQUIRED', 'valid Phantom signature must pass auth & reach withdrawal execution');

    const rReplay = makeMockReqRes('POST', '/api/live/wallet/withdraw', {
      headers: {'x-cockpit-token': tok},
      body: {
        destinationPubkey: owner.pubkeyBase58,
        amountSol: 0.5,
        execute: true,
        confirmPhrase: owner.pubkeyBase58.slice(-6),
        withdrawAuth: validAuth
      }
    });
    await app.handler(rReplay.req, rReplay.res);
    assert.equal(rReplay.result().statusCode, 400);
    assert.equal(rReplay.result().json().error, 'WITHDRAW_CHALLENGE_EXPIRED', 'used withdraw nonce must not replay');

    // 7. Revoke trusted IPs immediately drops second Mac back to 401
    const rRevoke = makeMockReqRes('POST', '/api/live/auth/revoke-trusted-ips', {
      headers: {host: 'dlmm.flowgateai.com', origin: 'https://dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: '127.0.0.1',
      body: {}
    });
    await app.handler(rRevoke.req, rRevoke.res);
    assert.equal(rRevoke.result().statusCode, 200);

    const rAfterRevoke = makeMockReqRes('GET', '/api/live/status', {
      headers: {host: 'dlmm.flowgateai.com', 'cf-connecting-ip': homeIp},
      remoteAddress: '127.0.0.1'
    });
    await app.handler(rAfterRevoke.req, rAfterRevoke.res);
    assert.equal(rAfterRevoke.result().statusCode, 401);
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

test('GET /api/live/shadow-experiments requires auth and serves both shadow-exp and shadow-ab arm telemetry', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cockpit-shadow-exp-ui-'));
  const liveDir = join(tmpDir, 'live-executor');
  const expDir = join(tmpDir, 'shadow-exp');
  const abDir = join(tmpDir, 'shadow-ab');
  const tok = 'shadow-exp-ui-token-123456';
  const app = createCockpitApp({
    dataDir: tmpDir,
    liveDataDir: liveDir,
    shadowExpDataDir: expDir,
    shadowAbDataDir: abDir,
    enableNetworkRpc: false,
    authToken: tok
  });
  try {
    // Unauthenticated request rejected with 401
    const rUnauth = makeMockReqRes('GET', '/api/live/shadow-experiments');
    await app.handler(rUnauth.req, rUnauth.res);
    assert.equal(rUnauth.result().statusCode, 401);

    // Seed shadow-exp suite with 1 arm status + 1 closed trip
    const startedAt = new Date(Date.now() - 6 * 3_600_000).toISOString();
    await mkdir(join(expDir, 'HIGH_UTIL_POSITIVE_EV'), {recursive: true});
    await writeFile(join(expDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      startedAt,
      heartbeatMs: 15000,
      maxProbePools: 12,
      arms: [{name: 'HIGH_UTIL_POSITIVE_EV', risk: {capitalSol: 5}}]
    }));
    await writeFile(join(expDir, 'HIGH_UTIL_POSITIVE_EV', 'status.json'), JSON.stringify({
      arm: 'HIGH_UTIL_POSITIVE_EV',
      updatedAt: new Date().toISOString(),
      tick: 42,
      cashSol: 1.5,
      navSol: 5.012,
      openPositions: [{pair: 'ORE/SOL', lowerBinId: -2160, upperBinId: -2149, amountX: 0, amountY: 3.5, feeXSol: 0.005, feeYSol: 0.007}],
      stats: {opens: 3, exits: 1, realizedPnlSol: 0.008},
      globalBreakdownPauseUntil: null
    }));
    await writeFile(join(expDir, 'HIGH_UTIL_POSITIVE_EV', 'ledger.jsonl'), `${JSON.stringify({
      ts: new Date(Date.now() - 3_600_000).toISOString(),
      event: 'HARVEST_BOUNCE_PURE_SOL',
      trigger: 'BOUNCE_PURE_SOL_LOCK',
      pool: 'pool1',
      pair: 'ORE/SOL',
      allocatedSol: 1.5,
      realizedPnlSol: 0.008,
      feeXSol: 0.004,
      feeYSol: 0.004,
      swapCostSol: 0,
      holdDurationMs: 3_600_000,
      inRangeSec: 2700,
      inRangeTrackedSec: 3600
    })}\n`);

    const rAuth = makeMockReqRes('GET', '/api/live/shadow-experiments', {
      headers: {'x-cockpit-token': tok}
    });
    await app.handler(rAuth.req, rAuth.res);
    assert.equal(rAuth.result().statusCode, 200);
    const body = rAuth.result().json();
    assert.equal(body.ok, true);
    assert.equal(body.suites.shadowExp.available, true);
    assert.equal(body.suites.shadowAb.available, false);
    assert.equal(body.suites.shadowExp.arms.length, 1);
    const arm = body.suites.shadowExp.arms[0];
    assert.equal(arm.name, 'HIGH_UTIL_POSITIVE_EV');
    assert.equal(arm.openPositionsCount, 1);
    assert.ok(Math.abs(arm.deployedSol - 3.512) < 1e-5);
    assert.ok(arm.liveUtilPct > 69 && arm.liveUtilPct < 71);
    assert.equal(arm.report.n, 1);
    assert.ok(arm.report.utilizationPct > 0);
    assert.ok(arm.report.tripsPerDay > 0);
  } finally {
    await app.shutdown();
    await rm(tmpDir, {recursive: true, force: true});
  }
});

