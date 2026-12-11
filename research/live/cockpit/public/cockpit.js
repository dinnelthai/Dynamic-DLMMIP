// Holographic cockpit UI controller (overview + detail streams & canvases)
const $ = id => document.getElementById(id)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const ACCENT = { emerald: '#34d399', cyan: '#00ffd1', violet: '#c084fc', rose: '#ff2e93', gold: '#ffc83b' }
const ST = { view: 'overview', stratF: 'all', radarF: 'all', detailPool: null, tf: '5m', candles: [], data: null, sse: null }
const rawPool = r => (r ? (r.includes(':') ? r.split(':')[1] : r) : null)
const shortAddr = a => (typeof a === 'string' && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || '—')
const fmtP = p => (!Number.isFinite(p) || p <= 0 ? '—' : p >= 100 ? p.toFixed(3) : p >= 1 ? p.toFixed(5) : p.toFixed(8))
const fmtUsd = n => (!Number.isFinite(n) || n <= 0 ? '—' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`)
const put = (id, v, html = false) => { const el = $(id); if (el) el[html ? 'innerHTML' : 'textContent'] = String(v ?? '') }
const fitCanvas = cv => {
  if (!cv || cv.clientWidth <= 0 || cv.clientHeight <= 0) return null
  const [dpr, w, h] = [Math.min(2, window.devicePixelRatio || 1), cv.clientWidth, cv.clientHeight]
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) Object.assign(cv, { width: Math.round(w * dpr), height: Math.round(h * dpr) })
  const ctx = cv.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  return { ctx, w, h }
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
const authHdrs = () => (COCKPIT_TOKEN ? { 'X-Cockpit-Token': COCKPIT_TOKEN } : {})
async function apiReq(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...authHdrs() } })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
  return json
}
const connectStream = () => {
  ST.sse?.close()
  ST.sse = new EventSource(`./api/cockpit/autopilot-stream${ST.detailPool ? `?focus=${encodeURIComponent(ST.detailPool)}` : ''}`)
  ST.sse.addEventListener('warroom', ev => { try { applyPayload(JSON.parse(ev.data)) } catch {} })
}
function applyPayload(d) {
  ST.data = d
  const [s, rs] = [d.summary, d.radarStats || {}]
  if (!ST.detailPool) ST.detailPool = d.activeBots?.[0]?.botKey || d.focus?.focusKey || d.focus?.pool || null
  const fb = d.activeBots?.find(b => b.botKey === ST.detailPool || b.pool === ST.detailPool)
  const sym = fb?.symbolX || d.radarPools?.find(p => p.pool === rawPool(ST.detailPool))?.symbolX || ''
  put('hdrInterceptCount', s.interceptedTxCount || 0)
  put('navDetailPair', sym ? `${fb?.strategyLabel ? `${fb.strategyLabel}·` : ''}${sym}/SOL` : '')
  if (ST.view === 'overview') {
    const [pnl, tot, fric] = [Number(s.netPnlSol) || 0, rs.totalScanned || d.radarPools?.length || 0, (s.totalGasSimulatedSol || 0) + (s.totalSwapSlippageSol || 0)]
    $('ovPnlBadge').classList.toggle('neg', pnl < 0)
    Object.entries({
      ovTotalNav: `${s.totalNavSol.toFixed(4)} SOL`, ovDeployed: `${s.deployedSol.toFixed(4)} SOL`, ovFeesEarned: `+${s.totalFeesEarnedSol.toFixed(6)} SOL`,
      ovPnlBadge: `${pnl >= 0 ? '+' : ''}${(Number(s.netPnlPct) || 0).toFixed(2)}%`, ovPnlSub: `${s.strategyVersion || 'v3.0-meme'} · 净损益 ${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL`,
      ovSlotUsage: `驻场 ${s.activeBotCount}/${s.maxConcurrentBots} (${rs.distinctActivePools || 0}池) · 现金 ${s.cashSol.toFixed(2)} SOL`,
      ovRebalanceStats: `移仓 ${s.totalRebalances || 0} 次 · 摩擦 ${fric.toFixed(4)} SOL`, radarBlipCount: `${tot} POOLS`,
      fnScanned: tot, fnQualified: rs.qualifiedCount || 0, fnProbed: rs.rpcProbedCount || 0, fnActive: `${s.activeBotCount} 仓`,
      ...(rs.lastScanAt ? { ovScanTimestamp: `● PURE SOL · ${Math.max(0, Math.round((Date.now() - rs.lastScanAt) / 1000))}s 前` } : {}),
    }).forEach(([k, v]) => put(k, v))
    put('strategyArenaGrid', (d.strategies || []).map(x => `<article class="strat-card accent-${esc(x.accent || 'cyan')}${ST.stratF === x.id ? ' selected' : ''}" data-sid="${esc(x.id)}"><div class="strat-head"><div><strong>${esc(x.shortLabel)} ${esc(x.name)}</strong><small>${esc(x.tagline)}</small></div><span>${x.id === s.leaderStrategyId ? '👑' : ''}</span></div><div class="strat-nav-row mono"><strong>${x.totalNavSol.toFixed(4)} SOL</strong><span class="pnl-pill${(x.netPnlSol || 0) < 0 ? ' neg' : ''}">${(x.netPnlSol || 0) >= 0 ? '+' : ''}${(x.netPnlPct || 0).toFixed(2)}%</span></div><div class="strat-metrics"><div><span>费</span><strong class="neon-gold">+${x.totalFeesEarnedSol.toFixed(4)}</strong></div><div><span>摩擦</span><strong>${((x.totalGasSimulatedSol || 0) + (x.totalSwapSlippageSol || 0)).toFixed(4)}</strong></div><div><span>仓/移</span><strong>${x.activeBotCount}/${x.maxConcurrentBots}·${x.totalRebalances}</strong></div><div><span>回撤</span><strong>${(x.maxDrawdownPct || 0).toFixed(2)}%</strong></div></div></article>`).join(''), true)
    const bots = ST.stratF === 'all' ? (d.activeBots || []) : (d.activeBots || []).filter(b => b.strategyId === ST.stratF)
    put('fleetMatrixGrid', bots.length ? bots.map(b => `<article class="lp-pod" data-pod="${esc(b.botKey || b.pool)}"><div class="pod-top"><strong>[${esc(b.strategyLabel)}] ${esc(b.symbolX)}/SOL</strong><span>${b.inRange ? '● 做市中' : '⚡ 越界'}</span></div><div class="pod-inv-track"><div class="pod-inv-sol" style="width:${Math.max(0, Math.min(100, b.solRatioPct ?? 50)).toFixed(1)}%"></div></div><div class="pod-metrics mono"><div><span>估值</span><strong>${b.currentValueSol.toFixed(4)}</strong></div><div><span>损益</span><strong>${b.pnlSol >= 0 ? '+' : ''}${b.pnlSol.toFixed(4)} (${b.pnlPct.toFixed(2)}%)</strong></div><div><span>费</span><strong class="neon-gold">+${(b.unclaimedFeeSol || 0).toFixed(5)}</strong></div><div><span>吃/移</span><strong>${b.passiveFillCount || 0}/${b.rebalanceCount || 0}</strong></div></div><div class="pod-footer mono"><span>${shortAddr(b.pool)} · 深度 ${(b.exitDepthSol || 0).toFixed(2)}</span><span>详情 ↗</span></div></article>`).join('') : '<div class="loading-fleet-card"><strong>等待满足主网深度与毒流门禁的纯 Meme 池…</strong></div>', true)
    const pools = (d.radarPools || []).filter(p => (ST.radarF === 'active' ? p.botActive : ST.radarF === 'qualified' ? !p.botActive && p.stage === 'QUALIFIED' : ST.radarF === 'gated' ? p.stage === 'REJECTED' : true))
    put('overviewRadarRows', pools.slice(0, 24).map(p => `<tr data-pod="${esc(p.activeStrategies?.[0] ? `${p.activeStrategies[0]}:${p.pool}` : p.pool)}"><td><b>${esc(p.symbolX)}/SOL</b> ${p.binStep}bps</td><td>${['alpha_portfolio', 'conservative', 'balanced', 'aggressive', 'sol_sniper'].map(k => (p.scoresByStrategy?.[k] ? p.scoresByStrategy[k].toFixed(0) : '—')).join('/')}</td><td>${p.feeTvl24hPct.toFixed(1)}%</td><td>${fmtUsd(p.tvl)}/${fmtUsd(p.vol24h)}</td><td>${p.exitDepthSol != null ? `${p.exitDepthSol.toFixed(2)} SOL` : '直采'}</td><td>${esc(p.gateNote || p.rejectReason || p.stage)}</td><td><button type="button" class="btn-row-inspect">透视</button></td></tr>`).join(''), true)
    put('ovFeedList', (d.decisionFeed || []).slice(0, 32).map(f => `<div class="feed-item ${esc(f.level)}"><div class="feed-top mono"><b>[${esc(f.tag)}] ${esc(f.poolSymbol)}</b><span>${new Date(f.timestamp).toLocaleTimeString()}</span></div><div>${esc(f.message)}</div></div>`).join(''), true)
  } else {
    const { market: m, bot: b, candidate: c, poolReceipts } = d.focus || {}
    const ly = b?.layers || c?.layers || {}
    put('detailFleetTabs', (d.activeBots || []).map(x => `<button type="button" data-pod="${esc(x.botKey)}" class="dt-pool-pill mono${x.botKey === ST.detailPool ? ' active' : ''}">[${esc(x.strategyLabel)}] ${esc(x.symbolX)}/SOL</button>`).join(''), true)
    Object.entries({ dtPairName: `${b?.symbolX || m?.symbolX || shortAddr(rawPool(ST.detailPool))} / SOL`, dtPriceTag: m ? `${fmtP(m.activePrice)} SOL (#${m.activeId})` : '加载中…', dtSlotTag: m ? `Slot #${m.slot}` : 'Slot —', dtBotStatusBadge: b ? (b.inRange ? '● 做市中' : '⚡ 越界') : (c?.gateNote || '雷达监控'), ly1: ly.l1Depth || '—', ly2: ly.l2Regime || '—', ly3: ly.l3Budget || '—', ly4: ly.l4Forecast || '—', ly5: ly.l5Utility || '—', ly6: ly.l6Ledger || '纯SOL Q64账本' }).forEach(([k, v]) => put(k, v))
    put('dtPositionBody', b ? [['估值', `${b.currentValueSol.toFixed(4)} SOL`], ['损益', `${b.pnlSol.toFixed(4)} SOL`], ['费', `+${(b.unclaimedFeeSol || 0).toFixed(5)}`], ['区间', `${b.shape} [${b.lowerBinId}~${b.upperBinId}]`]].map(([k, v]) => `<div class="attr-box"><span>${k}</span><strong>${esc(v)}</strong></div>`).join('') : '<div class="attr-box"><span>未持仓</span></div>', true)
    const rx = (poolReceipts?.length ? poolReceipts : (d.interceptedReceipts || []))[0]
    put('dtXrayBody', rx?.xray ? `<div class="xray-seal"><span>🛡️ SIGN GATE INTERCEPTED</span><span>${rx.xray.packetBytes}/1232B</span></div><div>${esc(rx.summary)}</div><div class="xray-wire">${esc(rx.xray.wireBase64)}</div>` : '暂无拦截报文', true)
  }
}
const switchView = view => {
  ST.view = view
  $('overviewScreen').hidden = view !== 'overview'
  $('detailScreen').hidden = view !== 'detail'
  $('navOverviewBtn').classList.toggle('active', view === 'overview')
  $('navDetailBtn').classList.toggle('active', view === 'detail')
}
async function loadCandles() {
  const p = rawPool(ST.detailPool)
  if (!p) return
  try {
    const r = await apiReq(`./api/cockpit/candles?pool=${encodeURIComponent(p)}&tf=${ST.tf}`)
    if (rawPool(ST.detailPool) === p) ST.candles = r.candles || []
  } catch {}
}
async function openDetail(addr) {
  if (!addr) return
  ;[ST.detailPool, ST.candles] = [addr, []]
  switchView('detail')
  try {
    const d = await apiReq('./api/cockpit/autopilot-config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ focusPool: addr }) }).catch(() => apiReq(`./api/cockpit/autopilot?focus=${encodeURIComponent(addr)}`))
    if (ST.detailPool === addr) {
      applyPayload(d)
      connectStream()
      await loadCandles()
    }
  } catch {}
}
function drawLines(cv, ptsList, base) {
  const f = fitCanvas(cv)
  if (!f || !ptsList.length) return
  const { ctx, w, h } = f
  const vals = ptsList.flatMap(s => s.vals).concat([base])
  const [rawLo, rawHi] = [Math.min(...vals, base * 0.998), Math.max(...vals, base * 1.002)]
  const [lo, hi] = [rawLo - (rawHi - rawLo || 0.02) * 0.15, rawHi + (rawHi - rawLo || 0.02) * 0.15]
  ctx.clearRect(0, 0, w, h)
  for (const s of ptsList) {
    if (s.vals.length < 2) continue
    ctx.beginPath()
    s.vals.forEach((v, i) => ctx[i ? 'lineTo' : 'moveTo'](8 + (i / (s.vals.length - 1)) * (w - 16), 8 + ((hi - v) / (hi - lo)) * (h - 16)))
    ctx.strokeStyle = s.col
    ctx.lineWidth = 1.8
    ctx.stroke()
  }
}
function drawBars(cv, bins, activeId) {
  const f = fitCanvas(cv)
  if (!f || !bins.length) return
  const { ctx, w, h } = f
  const [maxV, cw] = [Math.max(1e-6, ...bins.map(b => (b.bidSol || b.yHuman || 0) + (b.askSol || (b.xHuman * b.price) || 0))), (w - 20) / bins.length]
  ctx.clearRect(0, 0, w, h)
  bins.forEach((b, i) => {
    const [x, bw, bh, ah] = [10 + i * cw, Math.max(2, cw * 0.72), ((b.bidSol || b.yHuman || 0) / maxV) * (h - 24), ((b.askSol || (b.xHuman * b.price) || 0) / maxV) * (h - 24)]
    ctx.fillStyle = '#00ffd1'
    ctx.fillRect(x, h - 12 - bh, bw, bh)
    ctx.fillStyle = '#c084fc'
    ctx.fillRect(x, h - 12 - bh - ah, bw, ah)
    if (b.isActive || b.binId === activeId) {
      ctx.fillStyle = '#ffc83b'
      ctx.fillRect(x + bw / 2 - 1, 6, 2, h - 14)
    }
  })
}
function loop(now) {
  if (ST.view === 'overview') {
    const rf = fitCanvas($('radarSweepCanvas'))
    if (rf) {
      const { ctx, w, h } = rf
      const [cx, cy, R, ang] = [w * 0.5, h * 0.48, Math.min(w, h) * 0.4, (now * 0.0024) % (Math.PI * 2)]
      ctx.clearRect(0, 0, w, h)
      ctx.strokeStyle = 'rgba(0,255,209,0.25)'
      ctx.beginPath()
      ctx.arc(cx, cy, R, 0, Math.PI * 2)
      ctx.moveTo(cx, cy)
      ctx.lineTo(cx + Math.cos(ang) * R, cy + Math.sin(ang) * R)
      ctx.stroke()
    }
    const cv = ST.data?.portfolioCurve || []
    drawLines($('ovEquityCanvas'), Object.entries(ACCENT).map(([k, col]) => ({ vals: cv.map(p => p[k] ?? 20), col })), 20)
  } else {
    const m = ST.data?.focus?.market
    drawLines($('dtCandleCanvas'), [{ vals: ST.candles.map(c => c.close), col: '#00ffd1' }], m?.activePrice || 1)
    drawBars($('dtBinSonarCanvas'), m?.nearbyBins || [], m?.activeId)
  }
  requestAnimationFrame(loop)
}
const backOverview = () => { switchView('overview'); if (ST.data) applyPayload(ST.data) }
$('navOverviewBtn').onclick = $('btnBackOverview').onclick = backOverview
$('navDetailBtn').onclick = () => openDetail(ST.detailPool || ST.data?.activeBots?.[0]?.botKey || ST.data?.radarPools?.[0]?.pool)
document.addEventListener('click', ev => {
  const [sf, rf, tf, pod] = ['[data-sfilter],[data-sid]', '[data-rfilter]', '[data-tf]', '[data-pod]'].map(sel => ev.target.closest(sel))
  if (sf) {
    ST.stratF = sf.dataset.sfilter || (ST.stratF === sf.dataset.sid ? 'all' : sf.dataset.sid)
    $('strategyFilterTabs').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.sfilter === ST.stratF))
    if (ST.data) applyPayload(ST.data)
  }
  if (rf) {
    ST.radarF = rf.dataset.rfilter
    $('radarFilterTabs')?.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.rfilter === ST.radarF))
    if (ST.data) applyPayload(ST.data)
  }
  if (tf) {
    ST.tf = tf.dataset.tf
    $('dtTfGroup')?.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.tf === ST.tf))
    void loadCandles()
  }
  if (pod) void openDetail(pod.dataset.pod)
})
$('btnDumpJson')?.addEventListener('click', async ev => {
  if (!COCKPIT_TOKEN) return
  ev.preventDefault()
  try {
    const res = await fetch('./api/cockpit/dump', { headers: authHdrs() })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const url = URL.createObjectURL(await res.blob())
    const a = Object.assign(document.createElement('a'), { href: url, download: `dlmm-cockpit-dump-${Date.now()}.json` })
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (err) { console.error('dump failed', err) }
})
void (async () => {
  try { applyPayload(await apiReq('./api/cockpit/autopilot')) } catch {}
  connectStream()
  requestAnimationFrame(loop)
  setInterval(() => { if (ST.view === 'detail') void loadCandles() }, 15000)
})()
