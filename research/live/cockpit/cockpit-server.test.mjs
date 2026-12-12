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
  const tokenLine = uiSrc.split('\n').find(l => l.startsWith('const COCKPIT_TOKEN='));
  assert.ok(tokenLine, 'COCKPIT_TOKEN initializer must exist in cockpit.js');
  const store = new Map();
  let replacedUrl = null;
  const evalToken = (hashStr, searchStr = '') => {
    replacedUrl = null;
    const fn = new Function('location', 'sessionStorage', 'history', `${tokenLine}; return COCKPIT_TOKEN;`);
    return fn(
      {hash: hashStr, search: searchStr, pathname: '/cockpit'},
      {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)},
      {replaceState: (_s, _t, u) => { replacedUrl = u; }}
    );
  };
  assert.equal(evalToken('', '?token=leaked-query'), '', '?token= in query string must NOT be accepted by cockpit.js');
  assert.equal(evalToken('#token=hash-secret-99&view=detail', '?foo=1'), 'hash-secret-99', '#token= in hash fragment must be extracted');
  assert.equal(replacedUrl, '/cockpit?foo=1#view=detail', '#token= must be stripped from URL hash while preserving query & other hash params');
  assert.ok(uiSrc.includes("fetch(`./api/cockpit/autopilot-stream${fp}`,{headers:{'X-Cockpit-Token':COCKPIT_TOKEN}"), 'cockpit.js must authenticate SSE via fetch + X-Cockpit-Token when token is set');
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

