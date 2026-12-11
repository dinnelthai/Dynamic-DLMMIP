// Holographic cockpit UI controller (overview + detail streams & canvases)
const $ = id => document.getElementById(id)
const SUBS = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉']
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c])
const ACCENT = { emerald: '#34d399', cyan: '#00ffd1', violet: '#c084fc', rose: '#ff2e93', gold: '#ffc83b' }
const ST = {
  view: 'overview', stratF: 'all', radarF: 'all', detailPool: null, tf: '5m', candles: [], rxId: null, data: null,
  sse: null, tw: { nav: { c: 100, t: 100 }, dep: { c: 0, t: 0 }, fee: { c: 0, t: 0 } },
  strats: new Map(), pods: new Map(),
}
const rawPool = r => (r ? (r.includes(':') ? r.split(':')[1] : r) : null)
const shortAddr = a => (typeof a === 'string' && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || '—')
const fmtP = p => {
  if (!Number.isFinite(p) || p <= 0) return '—'
  if (p >= 0.0001) return p.toFixed(p >= 100 ? 3 : p >= 1 ? 5 : 7)
  const m = p.toFixed(14).match(/^0\.(0+)([1-9]\d*)/)
  return m && m[1].length >= 4
    ? `0.0${m[1].length.toString().replace(/\d/g, d => SUBS[+d])}${m[2].slice(0, 4)}` : p.toFixed(8)
}
const fmtUsd = n => (!Number.isFinite(n) || n <= 0 ? '—'
  : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`)
const [dims, dirty] = [new WeakMap(), new WeakMap()]
const ro = typeof ResizeObserver === 'function'
  ? new ResizeObserver(es => es.forEach(e => dims.set(e.target, e.contentRect))) : null
function fitCanvas(cv) {
  if (!cv) return null
  let d = dims.get(cv)
  if (!d) { d = { width: cv.clientWidth, height: cv.clientHeight }; dims.set(cv, d); ro?.observe(cv) }
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  if (d.width <= 0 || d.height <= 0) return null
  const [pw, ph] = [Math.round(d.width * dpr), Math.round(d.height * dpr)]
  if (cv.width !== pw || cv.height !== ph) Object.assign(cv, { width: pw, height: ph })
  const ctx = cv.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  return { ctx, w: d.width, h: d.height }
}
const put = (el, v, html = false) => {
  const s = String(v ?? '')
  if (el && dirty.get(el) !== s) { dirty.set(el, s); el[html ? 'innerHTML' : 'textContent'] = s }
}
const putMap = pairs => pairs.forEach(([el, v, h]) => put(typeof el === 'string' ? $(el) : el, v, h))
const mkCard = (tag, cls, html, keys, onclick) => {
  const el = Object.assign(document.createElement(tag), { className: cls, innerHTML: html, onclick })
  const rec = { el, canvas: el.querySelector('canvas') }
  keys.forEach(k => { rec[k] = el.querySelector(`.js-${k}`) })
  return rec
}
const COCKPIT_TOKEN = (() => {
  try {
    const sp = new URLSearchParams(location.search)
    const u = sp.get('token')
    if (u) {
      sessionStorage.setItem('cockpitAuthToken', u)
      sp.delete('token')
      history.replaceState(null, '', location.pathname + (sp.toString() ? `?${sp}` : '') + location.hash)
      return u
    }
    return sessionStorage.getItem('cockpitAuthToken') || ''
  } catch { return '' }
})()
async function apiReq(url, opts = {}) {
  const headers = { ...(opts.headers || {}), ...(COCKPIT_TOKEN ? { 'X-Cockpit-Token': COCKPIT_TOKEN } : {}) }
  const res = await fetch(url, { ...opts, headers })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
  return json
}
const apiPost = (u, b) => apiReq(u, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
})
let [lastFeedId, lastRadarSig, lastDetSig] = [null, '', '']

function connectStream() {
  ST.sse?.close()
  const q = ST.detailPool ? `?focus=${encodeURIComponent(ST.detailPool)}` : ''
  ST.sse = new EventSource(`./api/cockpit/autopilot-stream${q}`)
  ST.sse.addEventListener('warroom', ev => { try { applyPayload(JSON.parse(ev.data)) } catch {} })
}
function applyPayload(d) {
  const s = d.summary
  if (!ST.data) {
    ST.tw = { nav: { c: s.totalNavSol, t: s.totalNavSol }, dep: { c: s.deployedSol, t: s.deployedSol },
      fee: { c: s.totalFeesEarnedSol, t: s.totalFeesEarnedSol } }
  } else [ST.tw.nav.t, ST.tw.dep.t, ST.tw.fee.t] = [s.totalNavSol, s.deployedSol, s.totalFeesEarnedSol]
  ST.data = d
  if (!ST.detailPool) ST.detailPool = d.activeBots?.[0]?.botKey || d.focus?.focusKey || d.focus?.pool || null
  const fb = d.activeBots?.find(b => b.botKey === ST.detailPool || b.pool === ST.detailPool)
  const sym = fb?.symbolX || d.radarPools?.find(p => p.pool === rawPool(ST.detailPool))?.symbolX || ''
  putMap([['hdrInterceptCount', s.interceptedTxCount || 0],
    ['navDetailPair', sym ? `${fb?.strategyLabel ? `${fb.strategyLabel}·` : ''}${sym}/SOL` : '']])
  if (ST.view === 'overview') updateOverview(d)
  else updateDetail(d)
}

function updateOverview(d) {
  const [s, rs] = [d.summary, d.radarStats || {}]
  const [pnl, tot] = [Number(s.netPnlSol) || 0, rs.totalScanned || d.radarPools?.length || 0]
  const [sg, fric] = [pnl >= 0 ? '+' : '', (s.totalGasSimulatedSol || 0) + (s.totalSwapSlippageSol || 0)]
  const netF = (s.totalFeesEarnedSol || 0) - fric
  $('ovPnlBadge').classList.toggle('neg', pnl < 0)
  putMap([
    ['ovPnlBadge', `${sg}${(Number(s.netPnlPct) || 0).toFixed(2)}%`],
    ['ovPnlSub', `${s.strategyVersion || 'v3.0-meme'} · 净损益 ${sg}${pnl.toFixed(4)} SOL ` +
      `(净费效 ${netF >= 0 ? '+' : ''}${netF.toFixed(4)})`],
    ['ovSlotUsage', `驻场 ${s.activeBotCount}/${s.maxConcurrentBots} (${rs.distinctActivePools || 0}池) · ` +
      `现金 ${s.cashSol.toFixed(2)} SOL`],
    ['ovRebalanceStats', `移仓 ${s.totalRebalances || 0} 次 · 摩擦 ${fric.toFixed(4)} SOL`],
    ['radarBlipCount', `${tot} POOLS`], ['fnScanned', tot], ['fnQualified', rs.qualifiedCount || 0],
    ['fnProbed', rs.rpcProbedCount || 0], ['fnActive', `${s.activeBotCount} 仓`],
    ...(rs.lastScanAt ? [['ovScanTimestamp',
      `● PURE SOL · ${Math.max(0, Math.round((Date.now() - rs.lastScanAt) / 1000))}s 前`]] : []),
  ])
  renderStrats(d.strategies || [], s.leaderStrategyId)
  renderPods(d.activeBots || [])
  renderRadar(d.radarPools || [])
  if (d.decisionFeed?.[0]?.id && d.decisionFeed[0].id !== lastFeedId) {
    lastFeedId = d.decisionFeed[0].id
    put($('ovFeedList'), (d.decisionFeed || []).slice(0, 32).map(f =>
      `<div class="feed-item ${esc(f.level)}"><div class="feed-top mono"><b>[${esc(f.tag)}] ${esc(f.poolSymbol)}</b>` +
      `<span>${new Date(f.timestamp).toLocaleTimeString()}</span></div><div>${esc(f.message)}</div></div>`).join(''),
    true)
  }
}

function setStratFilter(f) {
  ST.stratF = f
  $('strategyFilterTabs').querySelectorAll('button[data-sfilter]')
    .forEach(b => b.classList.toggle('active', b.dataset.sfilter === f))
  ST.strats.forEach((r, k) => r.el.classList.toggle('selected', k === f))
  if (ST.data) renderPods(ST.data.activeBots || [])
}

function renderStrats(strats, leaderId) {
  const host = $('strategyArenaGrid')
  for (const s of strats) {
    let r = ST.strats.get(s.id)
    if (!r) {
      r = mkCard('article', `strat-card accent-${esc(s.accent || 'cyan')}`,
        `<div class="strat-head"><div><strong><span class="strat-badge ${esc(s.id)}">${esc(s.shortLabel)}` +
        '</span> <span class="js-n"></span></strong><small class="js-t"></small><div class="js-sl" hidden></div>' +
        '</div><span class="js-cr" hidden>👑</span></div><div class="strat-nav-row mono"><strong class="js-v">' +
        '</strong><span class="pnl-pill js-p"></span></div><div class="strat-spark-box"><canvas></canvas></div>' +
        '<div class="strat-metrics"><div><span>费</span><strong class="neon-gold js-f"></strong></div>' +
        '<div><span>摩擦</span><strong class="js-fr"></strong></div><div><span>仓/移</span><strong class="js-s">' +
        '</strong></div><div><span>回撤</span><strong class="js-d"></strong></div></div>',
        ['n', 't', 'sl', 'cr', 'v', 'p', 'f', 'fr', 's', 'd'],
        () => setStratFilter(ST.stratF === s.id ? 'all' : s.id))
      host.append(r.el); ST.strats.set(s.id, r)
    }
    r.strat = s
    r.el.classList.toggle('selected', ST.stratF === s.id)
    r.cr.hidden = s.id !== leaderId
    r.sl.hidden = !(s.isPortfolioCombo && s.sleeveBreakdown)
    if (!r.sl.hidden) {
      const sb = s.sleeveBreakdown
      put(r.sl, `<span>核${sb.coreArb}/2 翼${sb.pulseSniper}/2 动${sb.alphaBoost}/1 · ${esc(sb.breadthState)}</span>`, true)
    }
    const [pnl, sg] = [Number(s.netPnlSol) || 0, (Number(s.netPnlSol) || 0) >= 0 ? '+' : '']
    r.p.classList.toggle('neg', pnl < 0)
    putMap([
      [r.n, s.name], [r.t, s.tagline], [r.v, `${s.totalNavSol.toFixed(4)} SOL`],
      [r.p, `${sg}${(s.netPnlPct || 0).toFixed(2)}%`], [r.f, `+${s.totalFeesEarnedSol.toFixed(4)}`],
      [r.fr, `${((s.totalGasSimulatedSol || 0) + (s.totalSwapSlippageSol || 0)).toFixed(4)}`],
      [r.s, `${s.activeBotCount}/${s.maxConcurrentBots}·${s.totalRebalances}`],
      [r.d, `${(s.maxDrawdownPct || 0).toFixed(2)}%`],
    ])
  }
}

function renderPods(all) {
  const [grid, bots] = [$('fleetMatrixGrid'), ST.stratF === 'all' ? all : all.filter(b => b.strategyId === ST.stratF)]
  const keys = new Set(bots.map(b => b.botKey || b.pool))
  for (const [k, r] of ST.pods) {
    if (!keys.has(k)) { ro?.unobserve(r.canvas); r.el.remove(); ST.pods.delete(k) }
  }
  if (!bots.length) {
    return put(grid, '<div class="loading-fleet-card"><strong>等待满足主网深度与毒流门禁的纯 Meme 池…</strong></div>', true)
  }
  grid.querySelector('.loading-fleet-card')?.remove()
  for (const b of bots) {
    const k = b.botKey || b.pool
    let r = ST.pods.get(k)
    if (!r) {
      r = mkCard('article', 'lp-pod',
        '<div class="pod-top"><div class="pod-pair-group"><div class="pod-avatar"></div>' +
        '<div><strong class="js-p"></strong><small class="mono js-s"></small></div></div>' +
        '<span class="js-st"></span></div><div class="pod-oscilloscope"><canvas></canvas></div>' +
        '<div class="pod-inv-track"><div class="pod-inv-sol js-b"></div></div><div class="pod-metrics mono">' +
        '<div><span>估值</span><strong class="js-v"></strong></div><div><span>损益</span><strong class="js-pn">' +
        '</strong></div><div><span>费</span><strong class="neon-gold js-f"></strong></div><div><span>吃/移</span>' +
        '<strong class="js-fl"></strong></div></div><div class="pod-footer"><span class="mono js-ft"></span>' +
        '<span>详情 ↗</span></div>',
        ['p', 's', 'st', 'b', 'v', 'pn', 'f', 'fl', 'ft'], () => openDetail(k))
      r.el.tabIndex = 0; r.av = r.el.querySelector('.pod-avatar')
      grid.append(r.el); ST.pods.set(k, r)
    }
    r.bot = b
    const sg = b.pnlSol >= 0 ? '+' : ''
    r.b.style.width = `${Math.max(0, Math.min(100, b.solRatioPct ?? 50)).toFixed(1)}%`
    putMap([
      [r.p, `<span class="strat-badge">${esc(b.strategyLabel)}</span> ${esc(b.symbolX)}/SOL`, true],
      [r.av, String(b.symbolX || 'T').slice(0, 2).toUpperCase()], [r.s, `${b.regime} · #${b.lastSlot}`],
      [r.st, b.inRange ? '● 做市中' : '⚡ 越界'], [r.v, `${b.currentValueSol.toFixed(4)} SOL`],
      [r.pn, `${sg}${b.pnlSol.toFixed(4)} (${sg}${b.pnlPct.toFixed(2)}%)`],
      [r.f, `+${(b.unclaimedFeeSol || 0).toFixed(5)}`], [r.fl, `${b.passiveFillCount || 0}/${b.rebalanceCount || 0}`],
      [r.ft, `${shortAddr(b.pool)} · 深度 ${(b.exitDepthSol || 0).toFixed(2)}`],
    ])
  }
}

function renderRadar(pools) {
  const f = pools.filter(p => (ST.radarF === 'active' ? p.botActive
    : ST.radarF === 'qualified' ? !p.botActive && p.stage === 'QUALIFIED'
    : ST.radarF === 'gated' ? p.stage === 'REJECTED' : true))
  const sig = `${ST.radarF}:${f.slice(0, 24).map(p => `${p.pool}:${p.onChainSlot || 0}:${p.botActive}:${p.stage}`).join('|')}`
  if (sig === lastRadarSig) return
  lastRadarSig = sig
  const tb = $('overviewRadarRows')
  tb.replaceChildren()
  for (const p of f.slice(0, 24)) {
    const [tr, sc] = [document.createElement('tr'), p.scoresByStrategy || {}]
    const scores = ['alpha_portfolio', 'conservative', 'balanced', 'aggressive', 'sol_sniper']
      .map(k => (sc[k] ? sc[k].toFixed(0) : '—')).join('/')
    tr.innerHTML = `<td><b>${esc(p.symbolX)}/SOL</b> ${p.binStep}bps</td><td>${scores}</td>` +
      `<td>${p.feeTvl24hPct.toFixed(1)}%</td><td>${fmtUsd(p.tvl)}/${fmtUsd(p.vol24h)}</td>` +
      `<td>${p.exitDepthSol != null ? `${p.exitDepthSol.toFixed(2)} SOL` : '直采'}</td>` +
      `<td>${esc(p.gateNote || p.rejectReason || p.stage)}</td>` +
      '<td><button type="button" class="btn-row-inspect">透视</button></td>'
    tr.onclick = () => openDetail(p.activeStrategies?.[0] ? `${p.activeStrategies[0]}:${p.pool}` : p.pool)
    tb.append(tr)
  }
}

function switchView(view) {
  ST.view = view
  $('overviewScreen').hidden = view !== 'overview'
  $('detailScreen').hidden = view !== 'detail'
  $('navOverviewBtn').classList.toggle('active', view === 'overview')
  $('navDetailBtn').classList.toggle('active', view === 'detail')
}
async function openDetail(addr) {
  if (!addr) return
  ;[ST.detailPool, ST.rxId, ST.candles, lastDetSig] = [addr, null, [], '']
  switchView('detail')
  try {
    const d = await apiPost('./api/cockpit/autopilot-config', { focusPool: addr })
      .catch(() => apiReq(`./api/cockpit/autopilot?focus=${encodeURIComponent(addr)}`))
    if (ST.detailPool === addr) { applyPayload(d); connectStream(); await loadCandles() }
  } catch {}
}
const backOverview = () => { switchView('overview'); if (ST.data) updateOverview(ST.data) }
async function loadCandles() {
  const p = rawPool(ST.detailPool)
  if (!p) return
  try {
    const r = await apiReq(`./api/cockpit/candles?pool=${encodeURIComponent(p)}&tf=${ST.tf}`)
    if (rawPool(ST.detailPool) === p) ST.candles = r.candles || []
  } catch {}
}

function updateDetail(d) {
  const foc = d.focus || {}
  const [m, b, c] = [foc.market, foc.bot, foc.candidate]
  const ly = b?.layers || c?.layers || {}
  const sig = (d.activeBots || []).map(x => `${x.botKey}:${x.pnlPct.toFixed(2)}:${x.botKey === ST.detailPool}`).join('|')
  if (sig !== lastDetSig) {
    lastDetSig = sig
    const tabs = $('detailFleetTabs')
    tabs.replaceChildren()
    for (const x of d.activeBots || []) {
      tabs.append(Object.assign(document.createElement('button'), {
        type: 'button', className: `dt-pool-pill mono${x.botKey === ST.detailPool ? ' active' : ''}`,
        textContent: `[${x.strategyLabel}] ${x.symbolX}/SOL`, onclick: () => openDetail(x.botKey),
      }))
    }
  }
  putMap([
    ['dtPairName', `${b?.symbolX || m?.symbolX || shortAddr(rawPool(ST.detailPool))} / SOL`],
    ['dtPriceTag', m ? `${fmtP(m.activePrice)} SOL (#${m.activeId})` : '加载中…'],
    ['dtSlotTag', m ? `Slot #${m.slot}` : 'Slot —'],
    ['dtBotStatusBadge', b ? (b.inRange ? '● 做市中' : '⚡ 越界') : (c?.gateNote || '雷达监控')],
    ...[ly.l1Depth, ly.l2Regime, ly.l3Budget, ly.l4Forecast, ly.l5Utility, ly.l6Ledger || '纯SOL Q64账本']
      .map((v, i) => [`ly${i + 1}`, v || '—']),
    ['dtPositionBody', b
      ? [['估值', `${b.currentValueSol.toFixed(4)} SOL`], ['损益', `${b.pnlSol.toFixed(4)} SOL`],
        ['费', `+${(b.unclaimedFeeSol || 0).toFixed(5)}`], ['区间', `${b.shape} [${b.lowerBinId}~${b.upperBinId}]`]]
        .map(([k, v]) => `<div class="attr-box"><span>${k}</span><strong>${esc(v)}</strong></div>`).join('')
      : '<div class="attr-box"><span>未持仓</span></div>', true],
  ])
  const list = foc.poolReceipts?.length ? foc.poolReceipts : (d.interceptedReceipts || [])
  if (!list.length) return put($('dtXrayBody'), '暂无拦截报文', true)
  if (!ST.rxId || !list.some(r => r.id === ST.rxId)) ST.rxId = list[0].id
  const rx = list.find(r => r.id === ST.rxId) || list[0]
  if (rx?.xray) {
    put($('dtXrayBody'), `<div class="xray-seal"><span>🛡️ SIGN GATE INTERCEPTED</span>` +
      `<span>${rx.xray.packetBytes}/1232B</span></div><div>${esc(rx.summary)}</div>` +
      `<div class="xray-wire">${esc(rx.xray.wireBase64)}</div>`, true)
  }
}

function drawLines(cv, ptsList, base) {
  const f = fitCanvas(cv)
  if (!f || !ptsList.length) return
  const { ctx, w, h } = f
  const vals = ptsList.flatMap(s => s.vals).concat([base])
  let [lo, hi] = [Math.min(...vals, base * 0.998), Math.max(...vals, base * 1.002)]
  const sp = hi - lo || 0.02
  lo -= sp * 0.15; hi += sp * 0.15
  ctx.clearRect(0, 0, w, h)
  for (const s of ptsList) {
    if (s.vals.length < 2) continue
    ctx.beginPath()
    s.vals.forEach((v, i) => ctx[i === 0 ? 'moveTo' : 'lineTo'](
      8 + (i / (s.vals.length - 1)) * (w - 16), 8 + ((hi - v) / (hi - lo)) * (h - 16),
    ))
    ctx.strokeStyle = s.col; ctx.lineWidth = s.w || 1.8; ctx.stroke()
  }
}

function drawBars(cv, bins, activeId) {
  const f = fitCanvas(cv)
  if (!f || !bins.length) return
  const { ctx, w, h } = f
  const maxV = Math.max(1e-6, ...bins.map(b =>
    (b.bidSol || b.yHuman || 0) + (b.askSol || (b.xHuman * b.price) || 0) + (b.botSol || 0)))
  const cw = (w - 20) / bins.length
  ctx.clearRect(0, 0, w, h)
  bins.forEach((b, i) => {
    const [x, bw] = [10 + i * cw, Math.max(2, cw * 0.72)]
    const [bh, ah] = [((b.bidSol || b.yHuman || 0) / maxV) * (h - 24),
      ((b.askSol || (b.xHuman * b.price) || 0) / maxV) * (h - 24)]
    ctx.fillStyle = '#00ffd1'; ctx.fillRect(x, h - 12 - bh, bw, bh)
    ctx.fillStyle = '#c084fc'; ctx.fillRect(x, h - 12 - bh - ah, bw, ah)
    if (b.isActive || b.binId === activeId) { ctx.fillStyle = '#ffc83b'; ctx.fillRect(x + bw / 2 - 1, 6, 2, h - 14) }
  })
}

function loop(now) {
  const bf = fitCanvas($('bgHoloCanvas'))
  if (bf) bf.ctx.clearRect(0, 0, bf.w, bf.h)
  Object.values(ST.tw).forEach(t => { t.c += (t.t - t.c) * 0.12 })
  if (ST.view === 'overview') {
    putMap([['ovTotalNav', `${ST.tw.nav.c.toFixed(4)} SOL`],
      ['ovDeployed', `${ST.tw.dep.c.toFixed(4)} SOL`], ['ovFeesEarned', `+${ST.tw.fee.c.toFixed(6)} SOL`]])
    const rf = fitCanvas($('radarSweepCanvas'))
    if (rf) {
      const { ctx, w, h } = rf
      const [cx, cy, R, ang] = [w * 0.5, h * 0.48, Math.min(w, h) * 0.4, (now * 0.0024) % (Math.PI * 2)]
      ctx.clearRect(0, 0, w, h); ctx.strokeStyle = 'rgba(0,255,209,0.25)'
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(ang) * R, cy + Math.sin(ang) * R); ctx.stroke()
    }
    const cv = ST.data?.portfolioCurve || []
    drawLines($('ovEquityCanvas'),
      Object.entries(ACCENT).map(([k, col]) => ({ vals: cv.map(p => p[k] ?? 20), col })), 20)
    ST.strats.forEach(r => drawLines(r.canvas, [
      { vals: (r.strat?.sparkline || []).map(p => p.nav), col: ACCENT[r.strat?.accent] || '#ffc83b' },
    ], 20))
    ST.pods.forEach(r => drawBars(r.canvas, r.bot?.miniSpectrum || [], r.bot?.activeId))
  } else {
    const m = ST.data?.focus?.market
    drawLines($('dtCandleCanvas'), [{ vals: ST.candles.map(c => c.close), col: '#00ffd1' }], m?.activePrice || 1)
    drawBars($('dtBinSonarCanvas'), m?.nearbyBins || [], m?.activeId)
  }
  requestAnimationFrame(loop)
}

$('navOverviewBtn').onclick = backOverview
$('btnBackOverview').onclick = backOverview
$('navDetailBtn').onclick = () =>
  openDetail(ST.detailPool || ST.data?.activeBots?.[0]?.botKey || ST.data?.radarPools?.[0]?.pool)
$('strategyFilterTabs').onclick = ev => {
  const b = ev.target.closest('button[data-sfilter]')
  if (b) setStratFilter(b.dataset.sfilter)
}
$('radarFilterTabs').onclick = ev => {
  const b = ev.target.closest('button[data-rfilter]')
  if (b) { ST.radarF = b.dataset.rfilter; lastRadarSig = ''; if (ST.data) renderRadar(ST.data.radarPools || []) }
}
$('dtTfGroup').onclick = ev => {
  const b = ev.target.closest('button[data-tf]')
  if (b) { ST.tf = b.dataset.tf; void loadCandles() }
}
$('btnDumpJson')?.addEventListener('click', async ev => {
  if (!COCKPIT_TOKEN) return
  ev.preventDefault()
  try {
    const res = await fetch('./api/cockpit/dump', { headers: { 'X-Cockpit-Token': COCKPIT_TOKEN } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const url = URL.createObjectURL(await res.blob())
    const a = Object.assign(document.createElement('a'), { href: url, download: `dlmm-cockpit-dump-${Date.now()}.json` })
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (err) { console.error('dump failed', err) }
})
void (async () => {
  try { applyPayload(await apiReq('./api/cockpit/autopilot')) } catch {}
  connectStream(); requestAnimationFrame(loop)
  setInterval(() => { if (ST.view === 'detail') void loadCandles() }, 15000)
})()
