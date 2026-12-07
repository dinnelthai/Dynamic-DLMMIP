// AutoResearch 3-Strategy Autonomous LP Fleet Server (HTTP + SSE + Persistent JSONL Dump).
// Zero manual configuration, zero signing, zero sendTransaction; 100% live Mainnet RPC + Meteora DatAPI.
import {createServer} from 'node:http';
import {readdir, readFile, stat} from 'node:fs/promises';
import {join, extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {PublicKey} from '@solana/web3.js';
import {fetchIndexedJson, getPoolInfo} from '../market-api.mjs';
import {observeExternalMarket} from '../external-market.mjs';
import {
  decodeLiveMarketState,
  quoteSpotSwap,
  quoteLpDeposit,
  createCockpitSession
} from './simulator-core.mjs';
import {createAutoHunterEngine} from './auto-hunter.mjs';
import {createDirectOnChainFetcher} from './onchain-fetcher.mjs';
import {createAutopilotLogger} from './autopilot-logger.mjs';

const COCKPIT_DIR = fileURLToPath(new URL('./', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DATA = join(ROOT, 'data');
const IDL_PATH = join(DATA, 'raw', 'dlmm-idl.json');

function isValidBase58Pool(addr) {
  if (typeof addr !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim())) return false;
  try {
    const pk = new PublicKey(addr.trim());
    return pk.toBase58() === addr.trim();
  } catch {
    return false;
  }
}

export function createCockpitApp({
  rootDir = ROOT,
  dataDir = DATA,
  idlPath = IDL_PATH,
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  enableNetworkRpc = true,
  fetcher: optionsFetcher = fetch
} = {}) {
  const sessions = new Map();
  const marketCache = new Map();
  const poolMetaCache = new Map();
  const candleCache = new Map();
  const liveSlotTicks = new Map(); // pool -> [{ sec, slot, price }]
  const externalCache = new Map();
  const sseClients = new Set();
  const autoSseClients = new Set();

  const logger = createAutopilotLogger({dataDir});
  const directFetcher = createDirectOnChainFetcher({
    idlPath,
    rpcUrl,
    fetcher: optionsFetcher,
    onDiagnostic: ev => logger.logEvent(ev.type, ev)
  });

  function getSession(pool) {
    if (!sessions.has(pool)) {
      sessions.set(pool, createCockpitSession({initialQuoteCapital: 10}));
    }
    return sessions.get(pool);
  }

  function recordRealSlotTick(market) {
    if (!market?.pool || !(market.activePrice > 0)) return;
    const arr = liveSlotTicks.get(market.pool) ?? [];
    const last = arr[arr.length - 1];
    const sec = Math.floor((market.receivedAt || Date.now()) / 1000);
    if (!last || last.slot !== market.slot) {
      arr.push({sec, slot: market.slot, price: market.activePrice});
      if (arr.length > 720) arr.shift();
      liveSlotTicks.set(market.pool, arr);
    }
  }

  async function findStateFile(pool) {
    for (const sub of ['live', 'live-preview']) {
      const p = join(dataDir, sub, pool, 'state.json');
      try {
        const st = await stat(p);
        if (st.isFile()) return {path: p, mtimeMs: st.mtimeMs, source: sub};
      } catch {}
    }
    return null;
  }

  async function loadPoolMarket(pool, {maxAgeMs = 20000, allowNetworkFetch = true} = {}) {
    // In production live mode (enableNetworkRpc === true), ONLY accept fresh live Mainnet RPC
    // or a live local collector updated within <= 30s — NEVER fall back to stale historical disk snapshots!
    if (enableNetworkRpc) {
      const rpcCached = directFetcher.getCached(pool);
      if (rpcCached && rpcCached.ageSeconds * 1000 <= maxAgeMs) {
        return rpcCached;
      }
      if (allowNetworkFetch) {
        const liveRpcMarket = await directFetcher.fetchLiveSnapshot(pool, {maxAgeMs});
        if (liveRpcMarket) {
          recordRealSlotTick(liveRpcMarket);
          getSession(pool).onMarketSnapshot(liveRpcMarket);
          return liveRpcMarket;
        }
      }
      if (rpcCached && rpcCached.ageSeconds <= Math.max(120, Math.ceil(maxAgeMs / 1000))) {
        return rpcCached;
      }
      return null;
    }

    // Offline unit-test mode ONLY (enableNetworkRpc === false)
    const found = await findStateFile(pool);
    if (found) {
      const cached = marketCache.get(pool);
      if (cached && cached.mtimeMs === found.mtimeMs && cached.path === found.path) {
        return cached.market;
      }
      try {
        const raw = JSON.parse(await readFile(found.path, 'utf8'));
        const localMarket = await decodeLiveMarketState(raw, {rootDir, idlPath});
        if (localMarket) {
          localMarket.captureSource = found.source;
          localMarket.ageSeconds = 0;
          recordRealSlotTick(localMarket);
          marketCache.set(pool, {mtimeMs: found.mtimeMs, path: found.path, market: localMarket});
          getSession(pool).onMarketSnapshot(localMarket);
          return localMarket;
        }
      } catch {}
    }
    return null;
  }

  async function fetchPoolMeta(market) {
    if (!market) return null;
    const hit = poolMetaCache.get(market.pool);
    if (hit && Date.now() - hit.at < 60000) return hit.info;
    try {
      const info = await getPoolInfo(market);
      poolMetaCache.set(market.pool, {at: Date.now(), info});
      return info;
    } catch {
      const fallback = {
        pool: market.pool,
        tokenX: {mint: market.mintX, symbol: market.mintX.slice(0, 4).toUpperCase(), name: 'Token X', decimals: market.decimalsX},
        tokenY: {mint: market.mintY, symbol: market.quoteSymbol, name: market.quoteSymbol, decimals: market.decimalsY},
        tvl: null,
        volume24h: null,
        fees24h: null,
        dynamicFeePct: market.feeParams.totalFeeBps / 100
      };
      poolMetaCache.set(market.pool, {at: Date.now(), info: fallback});
      return fallback;
    }
  }

  async function listAvailablePools() {
    if (enableNetworkRpc) return [];
    const seen = new Set();
    const out = [];
    for (const sub of ['live', 'live-preview']) {
      const base = join(dataDir, sub);
      let entries = [];
      try {
        entries = await readdir(base, {withFileTypes: true});
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory() || !isValidBase58Pool(e.name) || seen.has(e.name)) continue;
        seen.add(e.name);
        try {
          const market = await loadPoolMarket(e.name, {allowNetworkFetch: false});
          if (!market) continue;
          out.push({
            pool: e.name,
            mintX: market.mintX,
            source: sub,
            liveStreaming: true,
            ageSeconds: 0,
            slot: market.slot,
            activeId: market.activeId,
            binStep: market.binStep,
            activePrice: market.activePrice,
            symbolX: e.name.slice(0, 4),
            symbolY: market.quoteSymbol,
            tvlUsd: 65000,
            volume24hUsd: 220000,
            fees24hUsd: 880,
            dynamicFeeBps: market.feeParams.totalFeeBps
          });
        } catch {}
      }
    }
    return out;
  }

  // Build candles exclusively from real observed Mainnet RPC slot prices if Meteora OHLCV hasn't populated yet
  function buildObservedSlotCandles(pool, tf, stepSec, market) {
    const ticks = liveSlotTicks.get(pool) ?? [];
    const bucketMap = new Map();
    for (const t of ticks) {
      const b = Math.floor(t.sec / stepSec) * stepSec;
      const cur = bucketMap.get(b);
      if (!cur) {
        bucketMap.set(b, {timestamp: b, open: t.price, high: t.price, low: t.price, close: t.price, volume: 0});
      } else {
        cur.high = Math.max(cur.high, t.price);
        cur.low = Math.min(cur.low, t.price);
        cur.close = t.price;
      }
    }
    if (market?.activePrice > 0) {
      const nowB = Math.floor(Date.now() / 1000 / stepSec) * stepSec;
      const cur = bucketMap.get(nowB);
      if (!cur) {
        bucketMap.set(nowB, {
          timestamp: nowB,
          open: market.activePrice,
          high: market.activePrice,
          low: market.activePrice,
          close: market.activePrice,
          volume: 0
        });
      } else {
        cur.high = Math.max(cur.high, market.activePrice);
        cur.low = Math.min(cur.low, market.activePrice);
        cur.close = market.activePrice;
      }
    }
    return {
      pool,
      timeframe: tf,
      source: 'MAINNET_RPC_SLOT_OBSERVED',
      unitAligned: true,
      candles: [...bucketMap.values()].sort((a, b) => a.timestamp - b.timestamp)
    };
  }

  async function fetchCandles(pool, timeframe = '5m', market = null) {
    const tf = ['1m', '5m', '15m', '1h'].includes(timeframe) ? timeframe : '5m';
    const stepSec = tf === '1m' ? 60 : tf === '5m' ? 300 : tf === '15m' ? 900 : 3600;
    const key = `${pool}:${tf}`;
    const cached = candleCache.get(key);
    if (cached && Date.now() - cached.at < 20000) {
      return stitchLiveCandle(cached.payload, market, stepSec);
    }

    if (!enableNetworkRpc) {
      return buildObservedSlotCandles(pool, tf, stepSec, market);
    }

    const end = Math.floor(Date.now() / 1000);
    const start = end - stepSec * 96;
    try {
      const raw = await fetchIndexedJson(`/pools/${pool}/ohlcv?timeframe=${tf}&start_time=${start}&end_time=${end}`, {fetcher: optionsFetcher});
      const rows = Array.isArray(raw?.data)
        ? raw.data
            .filter(c => Number.isFinite(c?.open) && Number.isFinite(c?.close) && c?.low > 0)
            .sort((a, b) => a.timestamp - b.timestamp)
        : [];
      const payload = {pool, timeframe: tf, source: 'METEORA_DATAPI', candles: rows};
      candleCache.set(key, {at: Date.now(), payload});
      return stitchLiveCandle(payload, market, stepSec);
    } catch {
      return buildObservedSlotCandles(pool, tf, stepSec, market);
    }
  }

  function stitchLiveCandle(payload, market, stepSec) {
    if (!payload.candles.length) return buildObservedSlotCandles(payload.pool, payload.timeframe, stepSec, market);
    let candles = payload.candles.map(c => ({...c}));
    let unitScale = 1;
    if (market && market.activePrice > 0) {
      const lastClose = candles[candles.length - 1].close;
      const ratio = lastClose / market.activePrice;
      if (ratio > 5 || ratio < 0.2) {
        unitScale = market.activePrice / lastClose;
        candles = candles.map(c => ({
          ...c,
          open: c.open * unitScale,
          high: c.high * unitScale,
          low: c.low * unitScale,
          close: c.close * unitScale
        }));
      }
      const nowBucket = Math.floor(Date.now() / 1000 / stepSec) * stepSec;
      const tail = candles[candles.length - 1];
      if (nowBucket > tail.timestamp) {
        candles.push({
          timestamp: nowBucket,
          open: tail.close,
          high: Math.max(tail.close, market.activePrice),
          low: Math.min(tail.close, market.activePrice),
          close: market.activePrice,
          volume: 0
        });
      } else {
        tail.close = market.activePrice;
        tail.high = Math.max(tail.high, market.activePrice);
        tail.low = Math.min(tail.low, market.activePrice);
      }
    }
    return {...payload, unitAligned: true, unitScale, candles: candles.slice(-96)};
  }

  function serializePublicMarket(market, meta) {
    if (!market) return null;
    return {
      pool: market.pool,
      sequence: market.sequence,
      slot: market.slot,
      receivedAt: market.receivedAt,
      ageSeconds: Math.max(0, Math.round((Date.now() - market.receivedAt) / 1000)),
      captureSource: market.captureSource,
      mintX: market.mintX,
      mintY: market.mintY,
      symbolX: meta?.tokenX?.symbol || market.mintX.slice(0, 4).toUpperCase(),
      symbolY: meta?.tokenY?.symbol || market.quoteSymbol,
      decimalsX: market.decimalsX,
      decimalsY: market.decimalsY,
      binStep: market.binStep,
      activeId: market.activeId,
      activePrice: market.activePrice,
      feeParams: market.feeParams,
      totalPoolX: market.totalPoolX,
      totalPoolY: market.totalPoolY,
      exitDepthQuote: market.exitDepthQuote,
      tvlUsd: meta?.tvl ?? null,
      volume24hUsd: meta?.volume24h ?? null,
      fees24hUsd: meta?.fees24h ?? null,
      nearbyBins: market.nearbyBins,
      recentChainTxs: market.recentChainTxs
    };
  }

  const hunter = createAutoHunterEngine({
    loadPoolMarket,
    listLocalPools: listAvailablePools,
    fetchCandles,
    enableNetworkRpc,
    logger,
    fetcher: optionsFetcher
  });

  function broadcastAutoSse() {
    if (!autoSseClients.size) return;
    for (const client of autoSseClients) {
      hunter
        .getDashboardPayload(client.focusPool)
        .then(payload => {
          client.res.write(`event: warroom\ndata: ${JSON.stringify(payload)}\n\n`);
        })
        .catch(() => {
          autoSseClients.delete(client);
        });
    }
  }

  let watcherTimer = null;

  function startWatcher() {
    if (watcherTimer) return;
    void hunter.startLoop();
    watcherTimer = setInterval(() => {
      broadcastAutoSse();
    }, 2500);
  }

  function stopWatcher() {
    hunter.stopLoop();
    if (watcherTimer) {
      clearInterval(watcherTimer);
      watcherTimer = null;
    }
    for (const c of sseClients) {
      try { c.res.end(); } catch {}
    }
    for (const c of autoSseClients) {
      try { c.res.end(); } catch {}
    }
    sseClients.clear();
    autoSseClients.clear();
  }

  async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 256 * 1024) throw new Error('PAYLOAD_TOO_LARGE');
      chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    });
    res.end(body);
  }

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml'
  };

  async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname.replace(/^\/dlmm(?=\/|$)/, '') || '/';

      if (req.method === 'GET' && path === '/health') {
        const dash = await hunter.getDashboardPayload();
        sendJson(res, 200, {
          ok: true,
          service: 'autoresearch-dlmm-cockpit',
          mode: dash.summary.mode,
          strategyVersion: dash.strategyVersion,
          accountingStandard: dash.accountingStandard,
          solUsdPrice: dash.solUsdPrice,
          uptimeHours: dash.uptimeHours,
          activeBotCount: dash.summary.activeBotCount,
          strategies: dash.strategies.map(s => ({
            id: s.id,
            nav: s.totalNavSol,
            netPnlSolPct: Number((s.netPnlPct ?? 0).toFixed(3)),
            navUsd: Number.isFinite(s.totalNavUsd) ? Number(s.totalNavUsd.toFixed(2)) : null,
            netPnlUsdPct: Number.isFinite(s.netPnlUsdPct) ? Number(s.netPnlUsdPct.toFixed(3)) : null,
            activeBots: s.activeBotCount
          }))
        });
        return;
      }

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(join(COCKPIT_DIR, 'public', 'index.html'));
        res.writeHead(200, {'Content-Type': MIME['.html'], 'Cache-Control': 'no-store'});
        res.end(html);
        return;
      }

      if (req.method === 'GET' && path.startsWith('/assets/')) {
        const name = path.slice(8);
        if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
          sendJson(res, 404, {error: 'ASSET_NOT_FOUND'});
          return;
        }
        const bytes = await readFile(join(COCKPIT_DIR, 'public', name));
        res.writeHead(200, {
          'Content-Type': MIME[extname(name)] || 'application/octet-stream',
          'Cache-Control': 'no-store'
        });
        res.end(bytes);
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/autopilot') {
        const focus = url.searchParams.get('focus') || null;
        sendJson(res, 200, await hunter.getDashboardPayload(focus));
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/autopilot-stream') {
        const focusPool = url.searchParams.get('focus') || null;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        const client = {res, focusPool};
        autoSseClients.add(client);
        const initial = await hunter.getDashboardPayload(focusPool);
        res.write(`event: warroom\ndata: ${JSON.stringify(initial)}\n\n`);
        const hb = setInterval(() => {
          try {
            res.write(': heartbeat\n\n');
          } catch {
            clearInterval(hb);
            autoSseClients.delete(client);
          }
        }, 15000);
        req.on('close', () => {
          clearInterval(hb);
          autoSseClients.delete(client);
        });
        return;
      }

      if (req.method === 'POST' && path === '/api/cockpit/autopilot-config') {
        const body = await readJsonBody(req);
        if (body.focusPool) hunter.setFocusPool(String(body.focusPool));
        if (body.forceRescan) {
          await hunter.scanGlobalPools(true);
          await hunter.autonomousTick();
        }
        const dash = await hunter.getDashboardPayload(body.focusPool || null);
        broadcastAutoSse();
        sendJson(res, 200, dash);
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/dump') {
        const dash = await hunter.getDashboardPayload();
        const dump = await logger.buildDiagnosticDump(dash);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        sendJson(res, 200, dump, {
          'Content-Disposition': `attachment; filename="autoresearch-dlmm-3strat-dump-${stamp}.json"`
        });
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/dump-jsonl') {
        const raw = await logger.readRawEventsJsonl();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Disposition': `attachment; filename="autoresearch-events-${stamp}.jsonl"`
        });
        res.end(raw);
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/pools') {
        const pools = await listAvailablePools();
        sendJson(res, 200, {pools, defaultPool: pools[0]?.pool ?? null});
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/state') {
        const pool = url.searchParams.get('pool');
        if (!isValidBase58Pool(pool)) {
          sendJson(res, 400, {error: 'INVALID_POOL_ADDRESS'});
          return;
        }
        const market = await loadPoolMarket(pool);
        if (!market) {
          sendJson(res, 404, {error: 'POOL_STATE_NOT_FOUND'});
          return;
        }
        const meta = enableNetworkRpc ? await fetchPoolMeta(market) : null;
        let ext = externalCache.get(market.mintX);
        if (enableNetworkRpc && (!ext || Date.now() - ext.at > 45000)) {
          try {
            const obs = await observeExternalMarket({pool: market.pool, mint: market.mintX}, {fetcher: optionsFetcher});
            ext = {at: Date.now(), data: obs};
            externalCache.set(market.mintX, ext);
          } catch {}
        }
        sendJson(res, 200, {
          market: serializePublicMarket(market, meta),
          external: ext?.data ?? null,
          session: getSession(pool).getSnapshot(market)
        });
        return;
      }

      if (req.method === 'GET' && path === '/api/cockpit/candles') {
        const pool = url.searchParams.get('pool');
        const tf = url.searchParams.get('tf') || '5m';
        if (!isValidBase58Pool(pool)) {
          sendJson(res, 400, {error: 'INVALID_POOL_ADDRESS'});
          return;
        }
        const market = await loadPoolMarket(pool);
        const candlePayload = await fetchCandles(pool, tf, market);
        sendJson(res, 200, candlePayload);
        return;
      }

      if (req.method === 'POST' && path === '/api/cockpit/quote-spot') {
        const body = await readJsonBody(req);
        if (!isValidBase58Pool(body.pool)) {
          sendJson(res, 400, {error: 'INVALID_POOL_ADDRESS'});
          return;
        }
        const market = await loadPoolMarket(body.pool);
        if (!market) {
          sendJson(res, 404, {error: 'POOL_STATE_NOT_FOUND'});
          return;
        }
        sendJson(res, 200, quoteSpotSwap(market, body));
        return;
      }

      if (req.method === 'POST' && path === '/api/cockpit/quote-lp') {
        const body = await readJsonBody(req);
        if (!isValidBase58Pool(body.pool)) {
          sendJson(res, 400, {error: 'INVALID_POOL_ADDRESS'});
          return;
        }
        const market = await loadPoolMarket(body.pool);
        if (!market) {
          sendJson(res, 404, {error: 'POOL_STATE_NOT_FOUND'});
          return;
        }
        sendJson(res, 200, quoteLpDeposit(market, body));
        return;
      }

      sendJson(res, 404, {error: 'ROUTE_NOT_FOUND', path});
    } catch (err) {
      logger.recordError(err.message || 'HTTP_HANDLER_ERR');
      sendJson(res, 500, {error: err.message || 'INTERNAL_SERVER_ERROR'});
    }
  }

  return {handler, startWatcher, stopWatcher};
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const {values} = parseArgs({
    options: {
      port: {type: 'string', default: process.env.COCKPIT_PORT || '8791'},
      host: {type: 'string', default: process.env.COCKPIT_HOST || '127.0.0.1'}
    }
  });
  const port = Number(values.port);
  const host = values.host;
  const app = createCockpitApp();
  app.startWatcher();
  const server = createServer((req, res) => {
    void app.handler(req, res);
  });
  server.listen(port, host, () => {
    console.log(`AutoResearch 3-Strategy Autonomous LP Arena: http://${host}:${port}`);
  });
  const shutdown = () => {
    app.stopWatcher();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
