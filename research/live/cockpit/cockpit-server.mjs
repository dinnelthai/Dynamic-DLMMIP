// Localhost HTTP/SSE Cockpit API server with auth, origin/host guards & candle stitching
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { PublicKey } from '@solana/web3.js'
import { fetchIndexedJson, getPoolInfo } from '../market-api.mjs'
import { observeExternalMarket } from '../external-market.mjs'
import * as simCore from './simulator-core.mjs'
import { createAutoHunterEngine } from './auto-hunter.mjs'
import { createDirectOnChainFetcher } from './onchain-fetcher.mjs'
import { createAutopilotLogger } from './autopilot-logger.mjs'

const { decodeLiveMarketState, quoteSpotSwap, quoteLpDeposit, createCockpitSession } = simCore
const COCKPIT_DIR = fileURLToPath(new URL('./', import.meta.url))
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const [DATA, IDL_PATH] = [join(ROOT, 'data'), join(ROOT, 'data', 'raw', 'dlmm-idl.json')]
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
}
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'])
const isPool = a => typeof a === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.trim()) && (() => {
  try { return new PublicKey(a.trim()).toBase58() === a.trim() } catch { return false }
})()
const focusPart = r => (typeof r === 'string' && r.trim()
  ? (r.includes(':') ? r.trim().slice(r.trim().indexOf(':') + 1) : r.trim()) : null)
const normH = h => String(h || '').trim().toLowerCase().replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/:\d+$/, '')
const validHost = h => typeof h === 'string' && h.length > 0 && h.length <= 253 &&
  !/[\s@/\\]/.test(h) && /^(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(:\d{1,5})?$/.test(h)
const eqTok = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const [ba, bb] = [Buffer.from(a), Buffer.from(b)]
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function validateCockpitListen({ port = '8791', host = '127.0.0.1' } = {}) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new RangeError(`INVALID_PORT: ${port}`)
  return { port: p, host: String(host || '127.0.0.1').trim() || '127.0.0.1' }
}

export function createCockpitApp({
  rootDir = ROOT, dataDir = DATA, idlPath = IDL_PATH,
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  enableNetworkRpc = true, authToken = process.env.COCKPIT_AUTH_TOKEN || '',
  allowedHosts = (process.env.COCKPIT_ALLOWED_HOSTS || '').split(',').map(normH).filter(Boolean),
  trustedProxies = (process.env.TRUSTED_PROXY_IPS || '127.0.0.1,::1').split(',').map(normH).filter(Boolean),
  fetcher: optFetch = fetch,
} = {}) {
  const [sessions, mCache, metaCache, cCache, cFlight, ticks, extCache, ipLim] =
    Array.from({ length: 8 }, () => new Map())
  const sse = new Set()
  const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }
  const [allowedSet, trustedSet] = [new Set(allowedHosts), new Set([...trustedProxies, '::ffff:127.0.0.1'])]
  const setB = (m, k, v, lim) => {
    if (m.has(k)) m.delete(k)
    m.set(k, v)
    while (m.size > lim) m.delete(m.keys().next().value)
  }
  const maskErr = s => String(s || 'ERROR').replaceAll(rootDir, '<root>').replaceAll(dataDir, '<data>')
    .replace(/([?&](?:token|api[_-]?key|secret)=)[^&\s]+/gi, '$1<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>').slice(0, 120)

  function allowRpcByIp(req) {
    const rem = normH(req.socket?.remoteAddress || '127.0.0.1') || 'local'
    let ip = rem
    if (trustedSet.has(rem) && req.headers?.['x-forwarded-for']) {
      const ps = String(req.headers['x-forwarded-for']).split(',').map(s => normH(s)).filter(Boolean)
      const hop = [...ps].reverse().find(x => !trustedSet.has(x))
      if (hop) ip = hop
    }
    const [now, c] = [Date.now(), ipLim.get(ip)]
    if (!c || now - c.w > 60000) return (setB(ipLim, ip, { w: now, n: 1 }, 256), true)
    return c.n >= 20 ? false : (c.n++, true)
  }
  const isAuth = req => !authToken ||
    eqTok(String(req.headers?.authorization || '').replace(/^Bearer\s+/, '').trim(), authToken) ||
    eqTok(String(req.headers?.['x-cockpit-token'] || '').trim(), authToken)
  const logger = createAutopilotLogger({ dataDir })
  const direct = createDirectOnChainFetcher({
    idlPath, rpcUrl, fetcher: optFetch, onDiagnostic: ev => logger.logEvent(ev.type, ev),
  })
  const getSess = p => (sessions.has(p) ? sessions.get(p)
    : (setB(sessions, p, createCockpitSession({ initialQuoteCapital: 10 }), 24), sessions.get(p)))
  const recTick = m => {
    if (!m?.pool || !(m.activePrice > 0)) return
    const arr = ticks.get(m.pool) ?? []
    const last = arr[arr.length - 1]
    if (!last || last.slot !== m.slot) {
      arr.push({ sec: Math.floor((m.receivedAt || Date.now()) / 1000), slot: m.slot, price: m.activePrice })
      if (arr.length > 720) arr.shift()
    }
    setB(ticks, m.pool, arr, 96)
  }

  async function loadPoolMarket(pool, { maxAgeMs = 20000, allowNetworkFetch = true } = {}) {
    if (enableNetworkRpc) {
      const c = direct.getCached(pool)
      if (c && c.ageSeconds * 1000 <= maxAgeMs) return c
      const l = allowNetworkFetch ? await direct.fetchLiveSnapshot(pool, { maxAgeMs }) : null
      if (l) {
        recTick(l)
        sessions.get(pool)?.onMarketSnapshot(l)
        return l
      }
      return c && c.ageSeconds <= Math.max(120, Math.ceil(maxAgeMs / 1000)) ? c : null
    }
    for (const sub of ['live', 'live-preview']) {
      const p = join(dataDir, sub, pool, 'state.json')
      try {
        const st = await stat(p)
        if (!st.isFile()) continue
        const c = mCache.get(pool)
        if (c && c.mtimeMs === st.mtimeMs && c.path === p) return c.market
        const mkt = await decodeLiveMarketState(JSON.parse(await readFile(p, 'utf8')), { rootDir, idlPath })
        if (mkt) {
          Object.assign(mkt, { captureSource: sub, ageSeconds: 0 })
          recTick(mkt)
          setB(mCache, pool, { mtimeMs: st.mtimeMs, path: p, market: mkt }, 64)
          sessions.get(pool)?.onMarketSnapshot(mkt)
          return mkt
        }
      } catch {}
    }
    return null
  }

  async function loadPoolMarketsBatch(specs, { maxAgeMs = 20000, allowNetworkFetch = true } = {}) {
    const [out, list] = [new Map(), Array.isArray(specs) ? specs : [...specs]]
    if (!list.length) return out
    if (!enableNetworkRpc || !allowNetworkFetch) {
      await Promise.all(list.map(async it => {
        const p = typeof it === 'string' ? it : it?.pool
        if (!p) return
        const cap = typeof it === 'object' && Number.isFinite(it?.maxAgeMs) ? it.maxAgeMs : maxAgeMs
        const m = !enableNetworkRpc ? await loadPoolMarket(p, { maxAgeMs, allowNetworkFetch }) : direct.getCached(p)
        if (m && (enableNetworkRpc ? m.ageSeconds * 1000 <= cap : true)) out.set(p, m)
      }))
      return out
    }
    for (const [p, m] of await direct.fetchBatchLiveSnapshots(list, { maxAgeMs })) {
      if (m) {
        recTick(m)
        out.set(p, m)
      }
    }
    return out
  }

  async function listAvailablePools() {
    if (enableNetworkRpc) return []
    const [seen, out] = [new Set(), []]
    for (const sub of ['live', 'live-preview']) {
      let ents = []
      try { ents = await readdir(join(dataDir, sub), { withFileTypes: true }) } catch { continue }
      for (const e of ents) {
        if (!e.isDirectory() || !isPool(e.name) || seen.has(e.name)) continue
        seen.add(e.name)
        const m = await loadPoolMarket(e.name, { allowNetworkFetch: false }).catch(() => null)
        if (m?.quoteSymbol === 'SOL') {
          out.push({
            pool: e.name, mintX: m.mintX, source: sub, liveStreaming: true, ageSeconds: 0, slot: m.slot,
            activeId: m.activeId, binStep: m.binStep, activePrice: m.activePrice, symbolX: e.name.slice(0, 4),
            symbolY: 'SOL', tvlUsd: 65000, volume24hUsd: 220000, fees24hUsd: 880, dynamicFeeBps: m.feeParams.totalFeeBps,
          })
        }
      }
    }
    return out
  }

  const mergeTick = (arr, s, px, step) => {
    if (!(px > 0) || !Number.isFinite(s)) return
    const [b, t] = [Math.floor(s / step) * step, arr[arr.length - 1]]
    if (!t || b > t.timestamp) {
      arr.push({
        timestamp: b, open: t?.close ?? px, high: Math.max(t?.close ?? px, px),
        low: Math.min(t?.close ?? px, px), close: px, volume: 0,
      })
    } else if (b === t.timestamp) {
      Object.assign(t, { close: px, high: Math.max(t.high, px), low: Math.min(t.low, px) })
    }
  }
  const sortedTicks = pool => [...(ticks.get(pool) ?? [])].sort((a, b) => a.sec - b.sec)
  const obsCandles = (pool, tf, step, m) => {
    const candles = []
    sortedTicks(pool).forEach(t => mergeTick(candles, t.sec, t.price, step))
    if (m?.activePrice > 0) mergeTick(candles, Date.now() / 1000, m.activePrice, step)
    return { pool, timeframe: tf, source: 'MAINNET_RPC_SLOT_OBSERVED', unitAligned: true, candles }
  }

  function stitchLiveCandle(pay, m, step) {
    const ord = [...(pay.candles || [])]
      .filter(c => Number.isFinite(c?.timestamp) && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0)
      .sort((a, b) => a.timestamp - b.timestamp)
    if (!ord.length) return obsCandles(pay.pool, pay.timeframe, step, m)
    let [sc, inv] = [pay.frozenUnitScale, Boolean(pay.frozenInverted)]
    const [rawLast, nowSec] = [ord[ord.length - 1], Math.floor(Date.now() / 1000)]
    if (sc == null && m?.activePrice > 0 && rawLast?.close > 0) {
      let [mt, bDt] = [null, Infinity]
      for (const t of ticks.get(pay.pool) ?? []) {
        const dt = Math.abs(t.sec - rawLast.timestamp)
        if (dt <= step && dt < bDt && t.price > 0) [bDt, mt] = [dt, t]
      }
      const ref = mt?.price ?? m.activePrice
      const rat = rawLast.close / ref
      if ((rat > 5 || rat < 0.2) && Math.abs(rawLast.close * ref - 1) < 0.25) [inv, sc] = [true, 1]
      else sc = rat > 5 || rat < 0.2 ? ref / rawLast.close : 1
      if (mt || Math.abs(nowSec - rawLast.timestamp) <= Math.max(step * 6, 3600)) {
        pay.frozenUnitScale = sc
        pay.frozenInverted = inv
      }
    }
    if (!(sc > 0)) sc = 1
    const candles = []
    let pTs = -Infinity
    for (const c of ord) {
      const r = inv
        ? { ...c, open: sc / c.open, high: sc / c.low, low: sc / c.high, close: sc / c.close }
        : { ...c, open: c.open * sc, high: c.high * sc, low: c.low * sc, close: c.close * sc }
      if (r.timestamp > pTs) {
        candles.push(r)
        pTs = r.timestamp
      } else if (r.timestamp === pTs) {
        const t = candles[candles.length - 1]
        Object.assign(t, { high: Math.max(t.high, r.high), low: Math.min(t.low, r.low), close: r.close })
      }
    }
    if (m?.activePrice > 0) {
      const [tailTs, liveTs] = [candles[candles.length - 1]?.timestamp ?? 0, Math.floor((m.receivedAt || Date.now()) / 1000)]
      let lM = -Infinity
      sortedTicks(pay.pool).forEach(t => {
        if (t.sec >= tailTs && t.sec >= lM) {
          lM = t.sec
          mergeTick(candles, t.sec, t.price, step)
        }
      })
      if (liveTs >= lM) mergeTick(candles, liveTs, m.activePrice, step)
    }
    return { ...pay, unitAligned: true, unitScale: sc, candles: candles.slice(-96) }
  }

  async function fetchCandles(pool, tfIn = '5m', m = null) {
    const tf = ['1m', '5m', '15m', '1h'].includes(tfIn) ? tfIn : '5m'
    const step = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 }[tf]
    const [key, hit, now] = [`${pool}:${tf}`, cCache.get(`${pool}:${tf}`), Date.now()]
    if (hit && now - hit.at < (tf === '1m' ? 30000 : 180000)) return stitchLiveCandle(hit.payload, m, step)
    if (!enableNetworkRpc) return obsCandles(pool, tf, step, m)
    const refresh = () => cFlight.get(key) || cFlight.set(key, (async () => {
      try {
        const end = Math.floor(Date.now() / 1000)
        const raw = await fetchIndexedJson(`/pools/${pool}/ohlcv?timeframe=${tf}&start_time=${end - step * 96}&end_time=${end}`,
          { fetcher: optFetch })
        const rows = (Array.isArray(raw?.data) ? raw.data : [])
          .map(c => ({ ...c, timestamp: c?.timestamp > 1e12 ? Math.floor(c.timestamp / 1000) : c?.timestamp }))
          .filter(c => Number.isFinite(c?.timestamp) && c.timestamp > 0 && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0)
          .sort((a, b) => a.timestamp - b.timestamp)
        const payload = { pool, timeframe: tf, source: 'METEORA_DATAPI', candles: rows }
        setB(cCache, key, { at: Date.now(), payload }, 128)
        return payload
      } catch { return null } finally { cFlight.delete(key) }
    })()).get(key)
    if (hit && now - hit.at < 600000) {
      void refresh()
      return stitchLiveCandle(hit.payload, m, step)
    }
    const pay = await refresh()
    return pay ? stitchLiveCandle(pay, m, step) : obsCandles(pool, tf, step, m)
  }

  const hunter = createAutoHunterEngine({
    loadPoolMarket, loadPoolMarketsBatch, primePoolHint: direct.primePoolHint, listLocalPools: listAvailablePools,
    fetchCandles, enableNetworkRpc, enableEconomicRebalanceGate: process.env.ENABLE_ECONOMIC_REBALANCE_GATE !== '0',
    enableAskRecovery: process.env.ENABLE_ASK_RECOVERY === '1', logger, fetcher: optFetch,
  })
  let timer = null
  const dropSse = c => {
    if (c.hb) clearInterval(c.hb)
    c.hb = null
    sse.delete(c)
  }
  const broadcast = () => {
    if (!sse.size) return
    const byF = new Map()
    for (const c of sse) {
      if (c.res.destroyed || c.res.writableEnded) {
        dropSse(c)
        continue
      }
      const fk = c.focusPool || ''
      if (!byF.has(fk)) {
        byF.set(fk, hunter.getDashboardPayload(c.focusPool, { allowNetworkFetch: false })
          .then(d => `event: warroom\ndata: ${JSON.stringify(d)}\n\n`))
      }
      byF.get(fk).then(msg => {
        if (c.res.destroyed || c.res.writableEnded) dropSse(c)
        else if (c.res.write(msg) === false && c.res.writableLength > 2 << 20) {
          try { c.res.end() } catch {}
          dropSse(c)
        }
      }).catch(() => dropSse(c))
    }
  }
  const startWatcher = () => {
    if (!timer) {
      void hunter.startLoop()
      timer = setInterval(broadcast, 2500)
    }
  }
  const stopWatcher = () => {
    hunter.stopLoop()
    if (timer) clearInterval(timer)
    timer = null
    sse.forEach(c => {
      if (c.hb) clearInterval(c.hb)
      try { c.res.end() } catch {}
    })
    sse.clear()
  }
  const shutdown = async () => {
    stopWatcher()
    await hunter.flushShutdown()
    await logger.flush()
  }

  async function readBody(req) {
    const chunks = []
    let tot = 0
    for await (const ch of req) {
      tot += ch.length
      if (tot > 256 * 1024) {
        req.pause?.()
        throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', closeConn: true })
      }
      chunks.push(ch)
    }
    if (!chunks.length) return {}
    let p
    try { p = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw Object.assign(new Error('INVALID_JSON'), { statusCode: 400, code: 'INVALID_JSON' }) }
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      throw Object.assign(new Error('INVALID_JSON_OBJECT'), { statusCode: 400, code: 'INVALID_JSON_OBJECT' })
    }
    return p
  }
  const send = (res, st, pay, hdrs = {}) => {
    res.writeHead(st, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...hdrs })
    res.end(JSON.stringify(pay))
  }
  const serveHtml = async (_req, res) => {
    res.writeHead(200, {
      'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', ...SEC,
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    })
    return res.end(await readFile(join(COCKPIT_DIR, 'public', 'index.html')))
  }
  const ROUTES = {
    'GET /': serveHtml,
    'GET /index.html': serveHtml,
    'GET /health': async (_req, res) => {
      const d = await hunter.getDashboardPayload(null, { allowNetworkFetch: false })
      return send(res, 200, {
        ok: true, service: 'autoresearch-dlmm-cockpit', mode: d.summary.mode, strategyVersion: d.strategyVersion,
        accountingStandard: d.accountingStandard, uptimeHours: d.uptimeHours, activeBotCount: d.summary.activeBotCount,
        totalNavSol: +d.summary.totalNavSol.toFixed(6), netPnlSol: +d.summary.netPnlSol.toFixed(6),
        netPnlSolPct: +(d.summary.netPnlPct ?? 0).toFixed(3),
        strategies: d.strategies.map(s => ({
          id: s.id, controlGroupFrozen: Boolean(s.controlGroupFrozen), nav: +s.totalNavSol.toFixed(6),
          netPnlSol: +s.netPnlSol.toFixed(6), netPnlSolPct: +(s.netPnlPct ?? 0).toFixed(3),
          feesEarnedSol: +s.totalFeesEarnedSol.toFixed(6), frictionSol: +(s.totalFrictionSol ?? 0).toFixed(6),
          maxDrawdownSolPct: +(s.maxDrawdownPct ?? 0).toFixed(3), activeBots: s.activeBotCount,
        })),
      })
    },
    'GET /api/cockpit/autopilot': async (req, res, url) => {
      const [rf, fp] = [url.searchParams.get('focus') || null, focusPart(url.searchParams.get('focus'))]
      if (rf && !isPool(fp)) return send(res, 400, { error: 'INVALID_FOCUS_POOL' })
      return send(res, 200, await hunter.getDashboardPayload(rf, { allowNetworkFetch: Boolean(fp) && allowRpcByIp(req) }))
    },
    'GET /api/cockpit/autopilot-stream': async (req, res, url) => {
      if (sse.size >= 32) return send(res, 503, { error: 'TOO_MANY_SSE_CLIENTS' })
      const [rf, fp] = [url.searchParams.get('focus') || null, focusPart(url.searchParams.get('focus'))]
      if (rf && !isPool(fp)) return send(res, 400, { error: 'INVALID_FOCUS_POOL' })
      const pay = await hunter.getDashboardPayload(rf, { allowNetworkFetch: false })
      if (res.destroyed || res.writableEnded) return
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SEC,
      })
      const c = { res, focusPool: rf, hb: null }
      sse.add(c)
      res.write(`event: warroom\ndata: ${JSON.stringify(pay)}\n\n`)
      c.hb = setInterval(() => {
        if (res.destroyed || res.writableEnded) return dropSse(c)
        try { res.write(': heartbeat\n\n') } catch { dropSse(c) }
      }, 15000)
      req.on?.('close', () => dropSse(c))
      res.on?.('close', () => dropSse(c))
      res.on?.('error', () => dropSse(c))
    },
    'GET /api/cockpit/pools': async (_req, res) => {
      const ps = await listAvailablePools()
      return send(res, 200, { pools: ps, defaultPool: ps[0]?.pool ?? null })
    },
    'POST /api/cockpit/autopilot-config': async (req, res) => {
      const b = await readBody(req)
      if (b.focusPool != null) {
        const fp = String(b.focusPool)
        if (!isPool(focusPart(fp))) return send(res, 400, { error: 'INVALID_FOCUS_POOL' })
        hunter.setFocusPool(fp)
      }
      if (b.forceRescan) {
        await hunter.scanGlobalPools(true)
        await hunter.autonomousTick()
      }
      const d = await hunter.getDashboardPayload(b.focusPool || null, { allowNetworkFetch: Boolean(b.focusPool) })
      broadcast()
      return send(res, 200, d)
    },
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const path = url.pathname.replace(/^\/dlmm(?=\/|$)/, '') || '/'
      const host = String(req.headers?.host || '').trim()
      if (host && !validHost(host)) return send(res, 403, { error: 'INVALID_HOST' })
      if (!authToken && path !== '/health' && host && !LOOPBACK.has(normH(host)) && !allowedSet.has(normH(host))) {
        return send(res, 403, { error: 'DNS_REBINDING_BLOCKED' })
      }
      if (req.headers?.origin && (req.method === 'POST' || path.startsWith('/api/'))) {
        try {
          const u = new URL(req.headers.origin)
          if (!['http:', 'https:'].includes(u.protocol) || u.host !== host) return send(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' })
        } catch { return send(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' }) }
      }
      const auth = isAuth(req)
      if (req.method === 'POST' && !req.headers?.origin && !LOOPBACK.has(normH(host)) && !auth) {
        return send(res, 403, { error: 'ORIGIN_REQUIRED' })
      }
      const rKey = `${req.method} ${path}`
      if (rKey.startsWith('POST ') && !auth && rKey in ROUTES) return send(res, 401, { error: 'UNAUTHORIZED' })
      if (ROUTES[rKey]) return await ROUTES[rKey](req, res, url)
      if (req.method === 'GET' && path.startsWith('/assets/')) {
        const n = path.slice(8)
        if (n === '.' || n === '..' || !/^[a-zA-Z0-9._-]+$/.test(n)) return send(res, 404, { error: 'ASSET_NOT_FOUND' })
        try {
          const b = await readFile(join(COCKPIT_DIR, 'public', n))
          res.writeHead(200, { 'Content-Type': MIME[extname(n)] || 'application/octet-stream', 'Cache-Control': 'no-store', ...SEC })
          return res.end(b)
        } catch (e) {
          if (e?.code === 'ENOENT' || e?.code === 'EISDIR') return send(res, 404, { error: 'ASSET_NOT_FOUND' })
          throw e
        }
      }
      if (req.method === 'GET' && (path === '/api/cockpit/dump' || path === '/api/cockpit/dump-jsonl')) {
        if (!auth) return send(res, 401, { error: 'UNAUTHORIZED' })
        const st = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        if (path.endsWith('-jsonl')) {
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
            ...SEC, 'Content-Disposition': `attachment; filename="autoresearch-events-${st}.jsonl"`,
          })
          return res.end(await logger.readRawEventsJsonl())
        }
        const dash = await hunter.getDashboardPayload(null, { allowNetworkFetch: false })
        return send(res, 200, await logger.buildDiagnosticDump(dash), {
          'Content-Disposition': `attachment; filename="autoresearch-dlmm-sol-dump-${st}.json"`,
        })
      }
      if (req.method === 'GET' && (path === '/api/cockpit/state' || path === '/api/cockpit/candles')) {
        if (!auth) return send(res, 401, { error: 'UNAUTHORIZED' })
        if (!allowRpcByIp(req)) return send(res, 429, { error: 'RATE_LIMITED' })
        const pool = url.searchParams.get('pool')
        if (!isPool(pool)) return send(res, 400, { error: 'INVALID_POOL_ADDRESS' })
        if (path.endsWith('/candles')) return send(res, 200, await fetchCandles(pool, url.searchParams.get('tf') || '5m', await loadPoolMarket(pool)))
        const m = await loadPoolMarket(pool)
        if (!m) return send(res, 404, { error: 'POOL_STATE_NOT_FOUND' })
        const meta = enableNetworkRpc
          ? await (metaCache.get(m.pool)?.at > Date.now() - 60000 ? metaCache.get(m.pool).info
            : getPoolInfo(m).then(i => (setB(metaCache, m.pool, { at: Date.now(), info: i }, 128), i)).catch(() => null))
          : null
        let ext = extCache.get(m.mintX)
        if (enableNetworkRpc && (!ext || Date.now() - ext.at > 45000)) {
          try {
            ext = { at: Date.now(), data: await observeExternalMarket({ pool: m.pool, mint: m.mintX }, { fetcher: optFetch }) }
            setB(extCache, m.mintX, ext, 128)
          } catch {}
        }
        const sess = getSess(pool)
        sess.onMarketSnapshot(m)
        return send(res, 200, {
          market: {
            pool: m.pool, sequence: m.sequence, slot: m.slot, receivedAt: m.receivedAt,
            ageSeconds: Math.max(0, Math.round((Date.now() - m.receivedAt) / 1000)), captureSource: m.captureSource,
            mintX: m.mintX, mintY: m.mintY, symbolX: meta?.tokenX?.symbol || m.mintX.slice(0, 4).toUpperCase(),
            symbolY: meta?.tokenY?.symbol || m.quoteSymbol, decimalsX: m.decimalsX, decimalsY: m.decimalsY,
            binStep: m.binStep, activeId: m.activeId, activePrice: m.activePrice, feeParams: m.feeParams,
            totalPoolX: m.totalPoolX, totalPoolY: m.totalPoolY, exitDepthQuote: m.exitDepthQuote,
            tvlUsd: meta?.tvl ?? null, volume24hUsd: meta?.volume24h ?? null, fees24hUsd: meta?.fees24h ?? null,
            nearbyBins: m.nearbyBins, recentChainTxs: m.recentChainTxs,
          },
          external: ext?.data ?? null, session: sess.getPublicState(m),
        })
      }
      if (req.method === 'POST' && (path === '/api/cockpit/quote-spot' || path === '/api/cockpit/quote-lp')) {
        if (!auth) return send(res, 401, { error: 'UNAUTHORIZED' })
        const b = await readBody(req)
        if (!isPool(b.pool)) return send(res, 400, { error: 'INVALID_POOL_ADDRESS' })
        const m = await loadPoolMarket(b.pool)
        if (!m) return send(res, 404, { error: 'POOL_STATE_NOT_FOUND' })
        return send(res, 200, path.endsWith('-spot') ? quoteSpotSwap(m, b) : quoteLpDeposit(m, b))
      }
      send(res, 404, { error: 'ROUTE_NOT_FOUND' })
    } catch (e) {
      if (e?.statusCode && e?.code) {
        if (e.closeConn) {
          if (typeof res.on === 'function') res.on('finish', () => req.destroy?.())
          else req.destroy?.()
          return send(res, e.statusCode, { error: e.code }, { Connection: 'close' })
        }
        return send(res, e.statusCode, { error: e.code })
      }
      logger.recordError(`HTTP_${e?.code || 'INTERNAL_SERVER_ERROR'}`, null, maskErr(e?.message))
      send(res, 500, { error: 'INTERNAL_SERVER_ERROR' })
    }
  }
  return { handler, startWatcher, stopWatcher, shutdown, stitchLiveCandle }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: process.env.COCKPIT_PORT || '8791' },
      host: { type: 'string', default: process.env.COCKPIT_HOST || '127.0.0.1' },
    },
  })
  const { port, host } = validateCockpitListen(values)
  const app = createCockpitApp()
  app.startWatcher()
  const srv = createServer((req, res) => { void app.handler(req, res) })
    .listen(port, host, () => console.log(`Cockpit: http://${host}:${port}`))
  let closing = false
  const down = async () => {
    if (closing) return
    closing = true
    setTimeout(() => process.exit(1), 8000).unref?.()
    try { await app.shutdown() } catch {}
    srv.close(() => process.exit(0))
  }
  process.on('SIGINT', () => { void down() })
  process.on('SIGTERM', () => { void down() })
}
