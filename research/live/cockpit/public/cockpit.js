// AutoResearch HOLO FLEET — 60fps Holographic Canvas, Sonar Radar, Particle Fountain & Mirror Spectrum Engine
const $ = id => document.getElementById(id);
const SUBSCRIPTS = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉'];

const state = {
  view: 'overview',
  strategyFilter: 'all',
  radarFilter: 'all',
  detailPool: null,
  detailTimeframe: '5m',
  detailCandles: [],
  selectedReceiptId: null,
  data: null,
  sse: null,
  // Smooth number tweening targets & current display values
  tweens: {
    nav: {cur: 100, target: 100},
    deployed: {cur: 0, target: 0},
    fees: {cur: 0, target: 0}
  },
  // Per-strategy scoreboard card state: strategyId -> { el, canvas, strat }
  stratRegistry: new Map(),
  // Per-pod persistent animation state: botKey -> { el, canvas, barsLerp: [], particles: [] }
  podRegistry: new Map(),
  // Detail view interactive hover state
  candleHoverX: null,
  sonarHoverX: null,
  sonarBarsLerp: [],
  sonarParticles: []
};

function rawPoolOf(focusRef) {
  if (!focusRef) return null;
  return focusRef.includes(':') ? focusRef.split(':')[1] : focusRef;
}

// ============================================================================
// FORMATTING HELPERS
// ============================================================================
function fmtPrice(p) {
  if (!Number.isFinite(p) || p <= 0) return '—';
  if (p >= 100) return p.toFixed(3);
  if (p >= 1) return p.toFixed(5);
  if (p >= 0.0001) return p.toFixed(7);
  const str = p.toFixed(14);
  const m = str.match(/^0\.(0+)([1-9]\d*)/);
  if (m && m[1].length >= 4) {
    const sub = String(m[1].length)
      .split('')
      .map(d => SUBSCRIPTS[Number(d)] || d)
      .join('');
    return `0.0${sub}${m[2].slice(0, 4)}`;
  }
  return p.toFixed(8);
}

function fmtUsd(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + Math.round(n);
}

function fmtNum(n, d = 4) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', {minimumFractionDigits: 0, maximumFractionDigits: d});
}

function shortAddr(a) {
  return typeof a === 'string' && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || '—';
}

function hashFloat(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

// High-DPI Retina Canvas Sizer (zero layout thrash)
function fitCanvas(canvas) {
  if (!canvas) return null;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w <= 0 || h <= 0) return null;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return {ctx, w, h};
}

// ============================================================================
// API & SSE STREAMING
// ============================================================================
async function apiGet(url) {
  const res = await fetch(url);
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function apiPost(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function connectStream() {
  if (state.sse) state.sse.close();
  const focusParam = state.detailPool ? `?focus=${encodeURIComponent(state.detailPool)}` : '';
  const es = new EventSource(`./api/cockpit/autopilot-stream${focusParam}`);
  state.sse = es;
  es.addEventListener('warroom', ev => {
    try {
      applyWarRoomPayload(JSON.parse(ev.data));
    } catch {}
  });
}

let lastFeedTopId = null;

function applyWarRoomPayload(payload) {
  const firstLoad = !state.data;
  state.data = payload;

  const s = payload.summary;
  if (firstLoad) {
    state.tweens.nav.cur = s.totalNavSol;
    state.tweens.deployed.cur = s.deployedSol;
    state.tweens.fees.cur = s.totalFeesEarnedSol;
  }
  state.tweens.nav.target = s.totalNavSol;
  state.tweens.deployed.target = s.deployedSol;
  state.tweens.fees.target = s.totalFeesEarnedSol;

  if (!state.detailPool && (payload.activeBots?.[0]?.botKey || payload.focus?.focusKey || payload.focus?.pool)) {
    state.detailPool = payload.activeBots?.[0]?.botKey || payload.focus?.focusKey || payload.focus?.pool;
  }

  renderHeaderBar(payload);
  if (state.view === 'overview') {
    updateOverviewDom(payload);
  } else {
    updateDetailDom(payload);
  }
}

// ============================================================================
// DOM UPDATES (IN-PLACE RECONCILIATION — ZERO ANIMATION RESET!)
// ============================================================================
function renderHeaderBar(d) {
  const s = d.summary;
  $('hdrInterceptCount').textContent = String(s.interceptedTxCount || 0);

  const rawPool = rawPoolOf(state.detailPool);
  const focusBot = d.activeBots?.find(b => b.botKey === state.detailPool || b.pool === state.detailPool);
  const focusCand = d.radarPools?.find(p => p.pool === rawPool);
  const sym = focusBot?.symbolX || focusCand?.symbolX || '';
  const symY = focusBot?.symbolY || focusCand?.symbolY || 'SOL';
  const stTag = focusBot?.strategyLabel ? `${focusBot.strategyLabel}·` : '';
  $('navDetailPair').textContent = sym ? `${stTag}${sym}/${symY}` : '';
}

function updateOverviewDom(d) {
  const s = d.summary;
  const rs = d.radarStats || {};

  const useUsd = Number.isFinite(s.netPnlUsd);
  const pnlBase = useUsd ? s.netPnlUsd : s.netPnlSol;
  const sign = pnlBase >= 0 ? '+' : '';
  const badge = $('ovPnlBadge');
  badge.textContent = `${sign}${(useUsd ? s.netPnlUsdPct : s.netPnlPct).toFixed(2)}%`;
  badge.classList.toggle('neg', pnlBase < 0);
  const fmtSigned = v => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
  $('ovPnlSub').textContent = useUsd
    ? `${s.strategyVersion || ''} · USDC 本位总损益 ${fmtSigned(s.netPnlUsd)}（SOL 涨跌 ${fmtSigned(s.solPriceEffectUsd)} · 策略贡献 ${fmtSigned(s.strategyEffectUsd)}）· 领跑：${s.leaderStrategyLabel || '-'} · 巡航 ${(d.uptimeHours || 0).toFixed(2)}h`
    : `总净损益 ${sign}${s.netPnlSol.toFixed(4)} SOL · 领跑：${s.leaderStrategyLabel || '均衡自适应'} · 巡航 ${(d.uptimeHours || 0).toFixed(2)}h`;
  $('ovSlotUsage').textContent = `并行驻场 ${s.activeBotCount} / ${s.maxConcurrentBots} 仓 (${rs.distinctActivePools || 0} 独立池) · 备用金 ${s.cashSol.toFixed(2)} SOL`;
  const frictionSol = (s.totalGasSimulatedSol || 0) + (s.totalSwapSlippageSol || 0);
  $('ovRebalanceStats').textContent = `动态移仓 ${s.totalRebalances || 0} 次 · 真实滑点+Gas摩擦 ${frictionSol.toFixed(4)} SOL`;

  const probedCount = rs.rpcProbedCount || (d.radarPools || []).filter(p => p.onChainSlot != null).length;
  const scannedTotal = rs.totalScanned || d.radarPools?.length || 0;
  $('radarBlipCount').textContent = `${scannedTotal} POOLS`;
  $('fnScanned').textContent = String(scannedTotal);
  $('fnQualified').textContent = String(rs.qualifiedCount || 0);
  $('fnProbed').textContent = String(probedCount);
  $('fnActive').textContent = `${s.activeBotCount} 仓`;

  if (rs.lastScanAt) {
    const secAgo = Math.max(0, Math.round((Date.now() - rs.lastScanAt) / 1000));
    $('ovScanTimestamp').textContent = `● 100% MAINNET LIVE · 上次全网脉冲扫描 ${secAgo}s 前`;
  }

  reconcileStrategyArena(d.strategies || [], s.leaderStrategyId);
  reconcileFleetPods(d.activeBots || []);
  renderOverviewRadarTable(d.radarPools || []);

  const topId = d.decisionFeed?.[0]?.id;
  if (topId && topId !== lastFeedTopId) {
    lastFeedTopId = topId;
    renderOverviewFeed(d.decisionFeed || []);
  }
}

function setStrategyFilter(nextFilter) {
  state.strategyFilter = nextFilter;
  for (const btn of $('strategyFilterTabs').querySelectorAll('button[data-sfilter]')) {
    btn.classList.toggle('active', btn.dataset.sfilter === nextFilter);
  }
  for (const [sid, rec] of state.stratRegistry.entries()) {
    rec.el.classList.toggle('selected', nextFilter === sid);
  }
  if (state.data) reconcileFleetPods(state.data.activeBots || []);
}

function reconcileStrategyArena(strategies, leaderId) {
  const host = $('strategyArenaGrid');
  if (!strategies.length) return;

  for (const strat of strategies) {
    let rec = state.stratRegistry.get(strat.id);
    if (!rec) {
      const card = document.createElement('article');
      card.className = `strat-card accent-${strat.accent || 'cyan'}`;
      card.dataset.sid = strat.id;
      card.innerHTML = `
        <div class="strat-head">
          <div class="strat-title-wrap">
            <strong><span class="strat-badge ${strat.id}">${strat.shortLabel}</span> <span class="js-st-name"></span></strong>
            <small class="js-st-tag"></small>
            <div class="combo-sleeves-bar js-st-sleeves" hidden></div>
          </div>
          <span class="crown-pill js-st-crown" hidden>👑 实时领跑</span>
        </div>
        <div class="strat-nav-row mono">
          <strong class="strat-nav-val js-st-nav">20.0000 SOL</strong>
          <span class="pnl-pill js-st-pct">+0.00%</span>
        </div>
        <div class="strat-spark-box"><canvas></canvas></div>
        <div class="strat-metrics">
          <div><span>捕获真实手续费</span><strong class="neon-gold js-st-fee">+0.0000</strong></div>
          <div><span>换汇滑点+Gas</span><strong class="js-st-fric">0.0000</strong></div>
          <div><span>驻场仓 / 移仓</span><strong class="js-st-slots">0/3 · 0次</strong></div>
          <div><span>最大回撤 / 结转</span><strong class="js-st-dd">0.00%</strong></div>
        </div>
      `;
      card.addEventListener('click', () => {
        setStrategyFilter(state.strategyFilter === strat.id ? 'all' : strat.id);
      });
      host.append(card);
      rec = {el: card, canvas: card.querySelector('canvas'), strat};
      state.stratRegistry.set(strat.id, rec);
    }

    rec.strat = strat;
    const el = rec.el;
    el.classList.toggle('selected', state.strategyFilter === strat.id);
    el.querySelector('.js-st-name').textContent = strat.name;
    el.querySelector('.js-st-tag').textContent = strat.tagline;
    el.querySelector('.js-st-crown').hidden = strat.id !== leaderId;
    const slBar = el.querySelector('.js-st-sleeves');
    if (strat.isPortfolioCombo && strat.sleeveBreakdown) {
      const sb = strat.sleeveBreakdown;
      slBar.hidden = false;
      slBar.innerHTML = `
        <span class="sleeve-pill">蓝筹套利核 ${sb.coreArb}/2</span>
        <span class="sleeve-pill">纯SOL脉冲翼 ${sb.pulseSniper}/2</span>
        <span class="sleeve-pill">机动增强仓 ${sb.alphaBoost}/1</span>
        <span class="sleeve-pill">全市场宽度: ${sb.breadthState === 'RISK_ON' ? '🟢 积极做市' : '🛡️ 40%现金护盾'}</span>
      `;
    } else {
      slBar.hidden = true;
    }

    const stUsd = Number.isFinite(strat.netPnlUsd);
    const sign = (stUsd ? strat.netPnlUsd : strat.netPnlSol) >= 0 ? '+' : '';
    const navEl = el.querySelector('.js-st-nav');
    navEl.textContent = stUsd ? `$${strat.totalNavUsd.toFixed(2)} (${strat.totalNavSol.toFixed(3)} SOL)` : `${strat.totalNavSol.toFixed(4)} SOL`;
    navEl.style.color =
      strat.accent === 'emerald'
        ? '#34d399'
        : strat.accent === 'cyan'
          ? 'var(--cyan)'
          : strat.accent === 'violet'
            ? '#e9d5ff'
            : strat.accent === 'rose'
              ? '#ff85c0'
              : 'var(--gold)';

    const pctEl = el.querySelector('.js-st-pct');
    pctEl.textContent = stUsd
      ? `${sign}${strat.netPnlUsdPct.toFixed(2)}% (${sign}$${Math.abs(strat.netPnlUsd).toFixed(2)}) · 策略 ${strat.strategyEffectUsd >= 0 ? '+' : '-'}$${Math.abs(strat.strategyEffectUsd).toFixed(2)}`
      : `${sign}${strat.netPnlPct.toFixed(2)}% (${sign}${strat.netPnlSol.toFixed(3)})`;
    pctEl.classList.toggle('neg', (stUsd ? strat.netPnlUsd : strat.netPnlSol) < 0);

    el.querySelector('.js-st-fee').textContent = `+${strat.totalFeesEarnedSol.toFixed(5)}`;
    const fric = (strat.totalGasSimulatedSol || 0) + (strat.totalSwapSlippageSol || 0);
    el.querySelector('.js-st-fric').textContent = `${fric.toFixed(4)} SOL`;
    el.querySelector('.js-st-slots').textContent = `${strat.activeBotCount}/${strat.maxConcurrentBots} · ${strat.totalRebalances}次`;
    const rSign = strat.realizedPnlSol >= 0 ? '+' : '';
    el.querySelector('.js-st-dd').textContent = `${(strat.maxDrawdownPct || 0).toFixed(2)}% / ${rSign}${strat.realizedPnlSol.toFixed(3)}`;
  }
}

function reconcileFleetPods(allBots) {
  const grid = $('fleetMatrixGrid');
  const bots = state.strategyFilter === 'all'
    ? allBots
    : allBots.filter(b => b.strategyId === state.strategyFilter);

  if (!bots.length) {
    for (const rec of state.podRegistry.values()) rec.el.remove();
    state.podRegistry.clear();
    if (!grid.querySelector('.loading-fleet-card')) {
      grid.innerHTML = `
        <div class="loading-fleet-card">
          <div class="quantum-spinner"></div>
          <strong>三大策略正在并行直采 Solana 主网 LbPair + BinArray 评估建仓门禁…</strong>
          <span>满足真实买盘深度与 6 层 CVaR 效用门禁的池子将自动部署影子做市战舰</span>
        </div>`;
    }
    return;
  }

  const loader = grid.querySelector('.loading-fleet-card');
  if (loader) loader.remove();

  const activeKeys = new Set(bots.map(b => b.botKey || b.pool));
  for (const [bKey, rec] of state.podRegistry.entries()) {
    if (!activeKeys.has(bKey)) {
      rec.el.remove();
      state.podRegistry.delete(bKey);
    }
  }

  for (const bot of bots) {
    const bKey = bot.botKey || bot.pool;
    let rec = state.podRegistry.get(bKey);
    if (!rec) {
      const pod = document.createElement('article');
      pod.className = 'lp-pod';
      pod.dataset.botkey = bKey;
      pod.tabIndex = 0;
      pod.setAttribute('role', 'button');

      pod.innerHTML = `
        <div class="pod-top">
          <div class="pod-pair-group">
            <div class="pod-avatar"></div>
            <div class="pod-pair-title">
              <strong class="js-pair"></strong>
              <small class="mono js-sub"></small>
            </div>
          </div>
          <div class="pod-badges mono">
            <span class="pod-status js-status"></span>
            <span class="pod-score js-score"></span>
          </div>
        </div>
        <div class="pod-oscilloscope"><canvas></canvas></div>
        <div class="pod-inv-wrap mono">
          <div class="pod-inv-labels">
            <span class="js-inv-l"></span>
            <span class="js-inv-r"></span>
          </div>
          <div class="pod-inv-track"><div class="pod-inv-sol js-inv-bar"></div></div>
        </div>
        <div class="pod-metrics mono">
          <div><span>当前战舰估值</span><strong class="js-val"></strong></div>
          <div><span>浮动净损益</span><strong class="js-pnl"></strong></div>
          <div><span>捕获真实稀释费</span><strong class="neon-gold js-fee"></strong></div>
          <div><span>被动吃单 / 移仓</span><strong class="js-fills"></strong></div>
        </div>
        <div class="pod-footer">
          <span class="mono js-foot-l" style="color:var(--text-dim);font-size:10.5px"></span>
          <span class="pod-enter-cta">量子光谱深度透视 ↗</span>
        </div>
      `;

      pod.addEventListener('pointermove', ev => {
        const r = pod.getBoundingClientRect();
        const px = (ev.clientX - r.left) / r.width;
        const py = (ev.clientY - r.top) / r.height;
        const rotY = (px - 0.5) * 8;
        const rotX = (0.5 - py) * 7;
        pod.style.transform = `translateY(-3px) rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg)`;
        pod.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
        pod.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);
      });
      pod.addEventListener('pointerleave', () => {
        pod.style.transform = '';
      });
      pod.addEventListener('click', () => openPoolDetail(bKey));
      pod.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openPoolDetail(bKey);
        }
      });

      grid.append(pod);
      rec = {
        el: pod,
        canvas: pod.querySelector('canvas'),
        bot,
        barsLerp: [],
        particles: []
      };
      state.podRegistry.set(bKey, rec);
    }

    rec.bot = bot;
    const el = rec.el;
    const pnlSign = bot.pnlSol >= 0 ? '+' : '';
    const solPct = Math.max(0, Math.min(100, bot.solRatioPct ?? 50));
    const tokPct = 100 - solPct;
    const stratCls = bot.strategyId || 'balanced';
    const stratLbl = bot.strategyLabel || '均衡自适应';

    const sleeveSuffix = bot.sleeveLabel ? `·${bot.sleeveLabel}` : '';
    const symY = bot.symbolY || 'SOL';
    el.querySelector('.pod-avatar').textContent = (bot.symbolX || 'T').slice(0, 2).toUpperCase();
    el.querySelector('.js-pair').innerHTML = `<span class="strat-badge ${stratCls}">${stratLbl}${sleeveSuffix}</span> ${bot.symbolX}/${symY} <span class="step-chip">${bot.binStep}bps</span>`;
    el.querySelector('.js-sub').textContent = `${bot.regime} · Slot #${Number(bot.lastSlot || 0).toLocaleString()}`;

    const stEl = el.querySelector('.js-status');
    stEl.className = 'pod-status js-status' + (bot.inRange ? '' : ' out');
    stEl.textContent = bot.singleSidedSol
      ? bot.inRange
        ? bot.currentX > 0
          ? '● 阶梯接针中·等反抽兑SOL'
          : '● 100%纯SOL守株待插针'
        : '⚡ 偏离买盘墙·跟单确认中'
      : bot.inRange
        ? '● 区间内高频收息'
        : '⚡ 越界移仓确认中';

    el.querySelector('.js-score').textContent = `评分 ${(bot.poolScore || 0).toFixed(1)} · 费效 ${(bot.poolFeeTvl24hPct || 0).toFixed(2)}%/日`;
    if (bot.baseIsSol) {
      el.querySelector('.js-inv-l').textContent = `本位 SOL ${solPct.toFixed(0)}% (${bot.currentX.toFixed(3)})`;
      el.querySelector('.js-inv-r').textContent = `${tokPct.toFixed(0)}% ${symY} (${fmtNum(bot.currentY, 1)})`;
    } else {
      el.querySelector('.js-inv-l').textContent = `买盘 SOL ${solPct.toFixed(0)}% (${bot.currentY.toFixed(3)})`;
      el.querySelector('.js-inv-r').textContent = `${tokPct.toFixed(0)}% ${bot.symbolX} (${fmtNum(bot.currentX, 0)})`;
    }
    el.querySelector('.js-inv-bar').style.width = `${solPct.toFixed(1)}%`;

    el.querySelector('.js-val').textContent = `${bot.currentValueSol.toFixed(4)} SOL`;
    const pnlEl = el.querySelector('.js-pnl');
    pnlEl.textContent = `${pnlSign}${bot.pnlSol.toFixed(4)} (${pnlSign}${bot.pnlPct.toFixed(2)}%)`;
    pnlEl.style.color = bot.pnlSol >= 0 ? 'var(--cyan)' : 'var(--coral)';

    el.querySelector('.js-fee').textContent = `+${(bot.unclaimedFeeSol || 0).toFixed(6)} SOL`;
    el.querySelector('.js-fills').textContent = `${bot.passiveFillCount || 0} 次 / ${bot.rebalanceCount || 0} 次`;
    el.querySelector('.js-foot-l').textContent = `Pool ${shortAddr(bot.pool)} · 买盘深度 ${(bot.exitDepthSol || 0).toFixed(2)} SOL`;
  }
}

function renderOverviewRadarTable(pools) {
  const tbody = $('overviewRadarRows');
  const filtered = pools.filter(p => {
    if (state.radarFilter === 'active') return p.botActive;
    if (state.radarFilter === 'qualified') return !p.botActive && p.stage === 'QUALIFIED';
    if (state.radarFilter === 'gated') return p.stage === 'REJECTED' || p.stage === 'GATED_OUT' || p.stage === 'WATCHLIST';
    return true;
  });

  tbody.replaceChildren();
  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#5a6e8f;padding:24px">当前筛选条件下暂无池记录</td></tr>';
    return;
  }

  for (const p of filtered.slice(0, 26)) {
    const tr = document.createElement('tr');
    const sc = p.scoresByStrategy || {};
    const mStr = sc.alpha_portfolio ? sc.alpha_portfolio.toFixed(0) : '—';
    const cStr = sc.conservative ? sc.conservative.toFixed(0) : '—';
    const bStr = sc.balanced ? sc.balanced.toFixed(0) : '—';
    const aStr = sc.aggressive ? sc.aggressive.toFixed(0) : '—';
    const sStr = sc.sol_sniper ? sc.sol_sniper.toFixed(0) : '—';
    const activeTags = (p.activeStrategies || [])
      .map(sid =>
        sid === 'alpha_portfolio' ? '★组' : sid === 'conservative' ? '稳' : sid === 'balanced' ? '均' : sid === 'aggressive' ? '激' : '针'
      )
      .join('+');
    const statusColor = p.botActive ? 'var(--cyan)' : p.stage === 'QUALIFIED' ? '#d8b4fe' : 'var(--text-dim)';
    const prefix = p.botActive ? `★ [${activeTags}] 驻场中 · ` : p.stage === 'QUALIFIED' ? '✓ 候选待命 · ' : '✕ ';
    const pulsePct = (p.pulseDailyYieldPct ?? p.feeTvl24hPct).toFixed(1);

    tr.innerHTML = `
      <td><strong>${p.symbolX}/${p.symbolY || 'SOL'}</strong> <span style="color:var(--text-dim)">${p.binStep}bps</span></td>
      <td><b style="color:#34d399">${mStr}</b>/<span style="color:var(--cyan)">${cStr}</span>/<span style="color:#e9d5ff">${bStr}</span>/<span style="color:var(--gold)">${aStr}</span>/<span style="color:#ff85c0">${sStr}</span></td>
      <td>${p.feeTvl24hPct.toFixed(1)}% / <span style="color:#ff85c0">${pulsePct}%</span></td>
      <td>${fmtUsd(p.tvl)} / ${fmtUsd(p.vol24h)}</td>
      <td>${p.exitDepthSol != null ? p.exitDepthSol.toFixed(2) + ' SOL' : '排队直采'}</td>
      <td style="color:${statusColor};max-width:250px;overflow:hidden;text-overflow:ellipsis">${prefix}${p.gateNote || p.rejectReason || '监控中'}</td>
      <td><button type="button" class="btn-row-inspect">透视</button></td>
    `;
    const firstBotKey = p.activeStrategies?.[0] ? `${p.activeStrategies[0]}:${p.pool}` : p.pool;
    tr.onclick = () => openPoolDetail(firstBotKey);
    tbody.append(tr);
  }
}

function renderOverviewFeed(feed) {
  const host = $('ovFeedList');
  host.replaceChildren();
  for (const f of feed.slice(0, 32)) {
    const item = document.createElement('div');
    item.className = `feed-item ${f.level || 'SCAN'}`;
    item.innerHTML = `
      <div class="feed-top mono">
        <span><b>[${f.tag}]</b> ${f.poolSymbol || ''}</span>
        <span>${new Date(f.timestamp).toLocaleTimeString()}</span>
      </div>
      <div>${f.message}</div>
    `;
    host.append(item);
  }
}

// ============================================================================
// VIEW 2: SINGLE-POOL DEEP-DIVE DOM UPDATES
// ============================================================================
async function openPoolDetail(poolAddr) {
  if (!poolAddr) return;
  state.detailPool = poolAddr;
  state.view = 'detail';
  state.selectedReceiptId = null;
  state.sonarBarsLerp = [];

  $('overviewScreen').hidden = true;
  const dt = $('detailScreen');
  dt.hidden = false;
  dt.classList.remove('view-enter');
  void dt.offsetWidth;
  dt.classList.add('view-enter');

  $('navOverviewBtn').classList.remove('active');
  $('navDetailBtn').classList.add('active');
  window.scrollTo({top: 0, behavior: 'smooth'});

  try {
    const payload = await apiPost('./api/cockpit/autopilot-config', {focusPool: poolAddr});
    applyWarRoomPayload(payload);
    connectStream();
    await loadDetailCandles();
  } catch {}
}

function backToOverview() {
  state.view = 'overview';
  $('detailScreen').hidden = true;
  const ov = $('overviewScreen');
  ov.hidden = false;
  ov.classList.remove('view-enter');
  void ov.offsetWidth;
  ov.classList.add('view-enter');

  $('navDetailBtn').classList.remove('active');
  $('navOverviewBtn').classList.add('active');
  if (state.data) updateOverviewDom(state.data);
}

async function loadDetailCandles() {
  const poolAddr = rawPoolOf(state.detailPool);
  if (!poolAddr) return;
  try {
    const res = await apiGet(`./api/cockpit/candles?pool=${encodeURIComponent(poolAddr)}&tf=${state.detailTimeframe}`);
    state.detailCandles = res.candles || [];
  } catch {}
}

function updateDetailDom(d) {
  const focus = d.focus || {};
  const m = focus.market;
  const bot = focus.bot;
  const cand = focus.candidate;

  const tabsHost = $('detailFleetTabs');
  tabsHost.replaceChildren();
  for (const b of d.activeBots || []) {
    const bKey = b.botKey || b.pool;
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'dt-pool-pill mono' + (bKey === state.detailPool ? ' active' : '');
    const sign = b.pnlSol >= 0 ? '+' : '';
    pill.textContent = `[${b.strategyLabel || '均衡'}] ${b.symbolX}/${b.symbolY || 'SOL'} (${sign}${b.pnlPct.toFixed(2)}%)`;
    pill.onclick = () => openPoolDetail(bKey);
    tabsHost.append(pill);
  }

  const stPrefix = bot?.strategyName ? `[${bot.strategyName}] ` : '';
  const quoteLabel = m?.symbolY || bot?.symbolY || cand?.symbolY || 'SOL';
  const pairName = `${stPrefix}${m?.symbolX || bot?.symbolX || cand?.symbolX || shortAddr(rawPoolOf(state.detailPool))} / ${quoteLabel}`;
  $('dtPairName').textContent = pairName;
  $('dtPriceTag').textContent = m ? `${fmtPrice(m.activePrice)} SOL (Bin #${m.activeId} · ${m.binStep}bps)` : '正在拉取主网深度…';
  $('dtSlotTag').textContent = m ? `Slot #${Number(m.slot).toLocaleString()}` : 'Slot —';

  const ly = bot?.layers || cand?.layers || {};
  $('ly1').textContent = ly.l1Depth || (m ? `Active #${m.activeId} · 深度 ${m.exitDepthQuote.toFixed(2)} SOL` : '探测中');
  $('ly2').textContent = ly.l2Regime || bot?.regime || cand?.regime || '评估中';
  $('ly3').textContent = ly.l3Budget || `槽位预算 ${(d.summary.initialVaultSol / d.summary.maxConcurrentBots).toFixed(2)} SOL`;
  $('ly4').textContent = ly.l4Forecast || (cand ? `24h 费效 ${cand.feeTvl24hPct.toFixed(2)}%` : '—');
  $('ly5').textContent = ly.l5Utility || (bot ? `${bot.shape.toUpperCase()} [${bot.lowerBinId}~${bot.upperBinId}]` : '—');
  $('ly6').textContent = ly.l6Ledger || '128-bit Q64 精确份额账本';

  renderDetailAttribution(m, bot, cand);
  renderDetailXray(focus.poolReceipts || [], d.interceptedReceipts || []);
}

function renderDetailAttribution(m, bot, cand) {
  const host = $('dtPositionBody');
  if (!bot) {
    $('dtBotStatusBadge').textContent = cand?.gateNote || '雷达监控态（未分配做市槽位）';
    host.innerHTML = `
      <div class="attr-box" style="grid-column:1/-1">
        <span>未建仓原因 / 门禁评估</span>
        <strong>${cand?.gateNote || cand?.rejectReason || '等待空闲槽位或链上深度核验'}</strong>
      </div>`;
    return;
  }

  $('dtBotStatusBadge').textContent = bot.inRange ? '● AI 自动驻场高频收息中' : '⚡ 价格越界，监控移仓门禁中';
  const sign = bot.pnlSol >= 0 ? '+' : '';
  const items = [
    ['所属托管策略', `${bot.strategyName || bot.strategyLabel || '均衡六层自适应'}`],
    ['初始划拨(含租金)', `${bot.allocatedSol.toFixed(4)} SOL (含 ${Number(bot.lockedRentSol || 0.0574).toFixed(4)} 租金)`],
    ['当前实时估值', `${bot.currentValueSol.toFixed(4)} SOL`],
    ['浮动净损益', `${sign}${bot.pnlSol.toFixed(4)} SOL (${sign}${bot.pnlPct.toFixed(2)}%)`],
    ['真实稀释手续费', `+${(bot.unclaimedFeeSol || 0).toFixed(6)} SOL`],
    ['池内买盘 SOL', `${bot.currentY.toFixed(4)} SOL (${(bot.solRatioPct || 0).toFixed(0)}%)`],
    ['池内卖盘代币', `${fmtNum(bot.currentX, 1)} ${bot.symbolX}`],
    ['被动吃单 / 移仓', `${bot.passiveFillCount || 0} 次 / ${bot.rebalanceCount || 0} 次`]
  ];

  host.replaceChildren();
  for (const [k, v] of items) {
    const d = document.createElement('div');
    d.className = 'attr-box';
    d.innerHTML = `<span>${k}</span><strong>${v}</strong>`;
    host.append(d);
  }
}

function renderDetailXray(poolReceipts, allReceipts) {
  const list = poolReceipts.length ? poolReceipts : allReceipts;
  const tabs = $('dtReceiptTabs');
  const body = $('dtXrayBody');

  if (!list.length) {
    tabs.innerHTML = '';
    body.innerHTML = '<div style="padding:18px;text-align:center;color:var(--text-dim)">暂无拦截报文记录</div>';
    return;
  }

  if (!state.selectedReceiptId || !list.some(r => r.id === state.selectedReceiptId)) {
    state.selectedReceiptId = list[0].id;
  }

  tabs.replaceChildren();
  for (const r of list.slice(0, 12)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rx-tab-btn' + (r.id === state.selectedReceiptId ? ' active' : '');
    b.textContent = `${r.pair} · ${r.type.replace('AUTO_', '')}`;
    b.onclick = () => {
      state.selectedReceiptId = r.id;
      renderDetailXray(poolReceipts, allReceipts);
    };
    tabs.append(b);
  }

  const rx = list.find(r => r.id === state.selectedReceiptId) || list[0];
  const xr = rx.xray;
  if (!xr) return;

  body.innerHTML = `
    <div class="xray-seal">
      <span>🛡️ SIGN GATE INTERCEPTED · 0 链上广播</span>
      <span>${xr.packetBytes} / ${xr.packetLimit} Bytes</span>
    </div>
    <div style="color:var(--text-sec)">${rx.summary}</div>
    <div style="color:var(--text-dim)">SHA-256: ${xr.messageHash}</div>
    <div style="color:var(--text-dim)">签名槽校验: ${xr.allSignaturesZeroed ? '64B 全零 (未签名安全态)' : '未签名'} · 预算 ${xr.computeUnits.toLocaleString()} CU</div>
  `;

  for (const ix of xr.instructions || []) {
    const card = document.createElement('div');
    card.className = 'xray-ix-card';
    card.innerHTML = `
      <div class="xray-ix-head">
        <span>#${ix.index} ${ix.programLabel} :: ${ix.name}</span>
        <span>0x${ix.discriminatorHex} (${ix.dataLength}B)</span>
      </div>
      <div style="color:var(--text-sec)">args: ${JSON.stringify(ix.decodedArgs)}</div>
    `;
    body.append(card);
  }

  const wire = document.createElement('div');
  wire.className = 'xray-wire';
  wire.textContent = `Unsigned VersionedTransaction (Base64): ${xr.wireBase64}`;
  body.append(wire);
}

// ============================================================================
// 60-FPS MASTER HOLOGRAPHIC CANVAS ANIMATION ENGINE
// ============================================================================
const bgPhotons = Array.from({length: 52}, (_, i) => ({
  x: hashFloat('px' + i),
  y: hashFloat('py' + i),
  speed: 0.00025 + hashFloat('ps' + i) * 0.0006,
  size: 1 + hashFloat('pr' + i) * 2.1,
  hue: i % 3 === 0 ? '#00ffd1' : i % 3 === 1 ? '#a855f7' : '#ff2e93',
  phase: hashFloat('pp' + i) * Math.PI * 2
}));

// 1. Full-Screen 3D Perspective Cyber-Grid + Aurora + Rising Photons
function drawBackgroundHolo(now) {
  const f = fitCanvas($('bgHoloCanvas'));
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  // Drifting bioluminescent aurora blobs
  const t = now * 0.00035;
  const blobs = [
    {x: w * (0.24 + Math.sin(t) * 0.08), y: h * (0.18 + Math.cos(t * 0.8) * 0.06), r: Math.max(w, h) * 0.38, col: 'rgba(0, 255, 209, 0.065)'},
    {x: w * (0.78 + Math.cos(t * 0.7) * 0.08), y: h * (0.24 + Math.sin(t * 0.9) * 0.07), r: Math.max(w, h) * 0.42, col: 'rgba(168, 85, 247, 0.075)'},
    {x: w * (0.52 + Math.sin(t * 1.1) * 0.1), y: h * 0.82, r: Math.max(w, h) * 0.36, col: 'rgba(255, 46, 147, 0.045)'}
  ];
  for (const b of blobs) {
    const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
    g.addColorStop(0, b.col);
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }

  // 3D Perspective Horizon Cyber-Grid in lower 52% of viewport + Hyper-Speed Laser Streaks
  const horizonY = h * 0.48;
  ctx.save();
  ctx.strokeStyle = 'rgba(0, 255, 209, 0.11)';
  ctx.lineWidth = 1;
  const vanishX = w * 0.5;
  for (let i = -14; i <= 14; i++) {
    ctx.beginPath();
    ctx.moveTo(vanishX + i * 38, horizonY);
    ctx.lineTo(vanishX + i * 205, h);
    ctx.stroke();
  }
  const scroll = (now * 0.042) % 1;
  for (let k = 0; k < 11; k++) {
    const p = (k + scroll) / 11;
    const yy = horizonY + p * p * (h - horizonY);
    ctx.strokeStyle = `rgba(0, 255, 209, ${(p * 0.16).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(w, yy);
    ctx.stroke();
  }
  // Shooting laser data-packets racing along perspective lanes
  for (let s = 0; s < 6; s++) {
    const lane = ((s * 5) % 17) - 8;
    const prog = ((now * (0.00038 + s * 0.00009) + s * 0.21) % 1);
    const p0 = prog * prog;
    const p1 = Math.min(1, (prog + 0.12) * (prog + 0.12));
    const x0 = vanishX + lane * (38 + (205 - 38) * p0);
    const y0 = horizonY + p0 * (h - horizonY);
    const x1 = vanishX + lane * (38 + (205 - 38) * p1);
    const y1 = horizonY + p1 * (h - horizonY);
    const lg = ctx.createLinearGradient(x0, y0, x1, y1);
    lg.addColorStop(0, 'transparent');
    lg.addColorStop(1, s % 2 === 0 ? 'rgba(0, 255, 209, 0.7)' : 'rgba(255, 46, 147, 0.65)');
    ctx.strokeStyle = lg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }
  ctx.restore();

  // Rising glowing photons
  for (const pt of bgPhotons) {
    pt.y -= pt.speed;
    if (pt.y < -0.02) pt.y = 1.02;
    const xx = pt.x * w + Math.sin(now * 0.0012 + pt.phase) * 18;
    const yy = pt.y * h;
    const alpha = 0.25 + 0.45 * Math.sin(now * 0.003 + pt.phase);
    ctx.globalAlpha = Math.max(0.08, alpha);
    ctx.fillStyle = pt.hue;
    ctx.beginPath();
    ctx.arc(xx, yy, pt.size, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

// 2. 60fps 360° Rotating Pool Hunter Sonar Dish
function drawRadarDish(now) {
  const f = fitCanvas($('radarSweepCanvas'));
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const cx = w * 0.5;
  const cy = h * 0.47;
  const R = Math.min(w, h) * 0.41;

  // Concentric range rings & crosshairs
  ctx.strokeStyle = 'rgba(0, 255, 209, 0.18)';
  ctx.lineWidth = 1;
  for (const frac of [0.35, 0.68, 1]) {
    ctx.beginPath();
    ctx.arc(cx, cy, R * frac, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(0, 255, 209, 0.12)';
  ctx.beginPath();
  ctx.moveTo(cx - R, cy);
  ctx.lineTo(cx + R, cy);
  ctx.moveTo(cx, cy - R);
  ctx.lineTo(cx, cy + R);
  ctx.stroke();

  // Conical rotating radar sweep
  const sweepAngle = (now * 0.0024) % (Math.PI * 2);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(sweepAngle);
  const trailSteps = 18;
  for (let i = 0; i < trailSteps; i++) {
    const a0 = (-i / trailSteps) * 0.85;
    const a1 = (-(i + 1) / trailSteps) * 0.85;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R, a1, a0);
    ctx.closePath();
    ctx.fillStyle = `rgba(0, 255, 209, ${(0.22 * (1 - i / trailSteps)).toFixed(3)})`;
    ctx.fill();
  }
  ctx.strokeStyle = '#00ffd1';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(R, 0);
  ctx.stroke();
  ctx.restore();

  // Pool Blips with Shockwave Ping when swept!
  const pools = state.data?.radarPools || [];
  pools.slice(0, 32).forEach(p => {
    const ang = hashFloat(p.pool) * Math.PI * 2;
    const dist = (0.2 + (1 - Math.min(99, p.score || 30) / 100) * 0.74) * R;
    const bx = cx + Math.cos(ang) * dist;
    const by = cy + Math.sin(ang) * dist;

    let deltaAng = (sweepAngle - ang) % (Math.PI * 2);
    if (deltaAng < 0) deltaAng += Math.PI * 2;
    const pingIntensity = deltaAng < 0.9 ? 1 - deltaAng / 0.9 : 0;

    if (p.botActive) {
      ctx.fillStyle = '#ffc83b';
      ctx.beginPath();
      ctx.arc(bx, by, 3.2, 0, Math.PI * 2);
      ctx.fill();
      if (pingIntensity > 0.05) {
        ctx.strokeStyle = `rgba(255, 200, 59, ${pingIntensity.toFixed(2)})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(bx, by, 3.5 + (1 - pingIntensity) * 9, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (p.stage === 'QUALIFIED') {
      ctx.fillStyle = `rgba(0, 255, 209, ${(0.45 + pingIntensity * 0.55).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(bx, by, 2.2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = `rgba(255, 77, 121, ${(0.28 + pingIntensity * 0.4).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(bx, by, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
  });
}

// 3. 60fps Pod Liquid Mirror Spectrum + Fee Spark Fountain!
function drawPodSpectrum(rec, now) {
  const f = fitCanvas(rec.canvas);
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const bot = rec.bot;
  const bins = bot?.miniSpectrum || [];
  if (!bins.length) return;

  const padX = 10;
  const topH = 16;
  const baseLineY = h * 0.74;
  const maxBarH = baseLineY - topH;
  const mirrorMaxH = h - baseLineY - 4;
  const plotW = w - padX * 2;
  const colW = plotW / bins.length;
  const maxVal = Math.max(1e-6, ...bins.map(b => b.bidSol + b.askSol + b.botSol));

  if (rec.barsLerp.length !== bins.length) {
    rec.barsLerp = bins.map(() => ({bid: 0, ask: 0, bot: 0}));
  }

  // Glowing force-field curtain behind AI Bot range
  const inIdx = bins.map((b, i) => (b.inBotRange ? i : -1)).filter(i => i >= 0);
  if (inIdx.length) {
    const x0 = padX + inIdx[0] * colW;
    const rw = (inIdx[inIdx.length - 1] - inIdx[0] + 1) * colW;
    const g = ctx.createLinearGradient(0, topH, 0, baseLineY);
    g.addColorStop(0, 'rgba(168, 85, 247, 0.04)');
    g.addColorStop(1, 'rgba(0, 255, 209, 0.16)');
    ctx.fillStyle = g;
    ctx.fillRect(x0, topH, rw, maxBarH);
    ctx.strokeStyle = 'rgba(0, 255, 209, 0.4)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, topH, rw, maxBarH);
  }

  let activeX = w * 0.5;

  bins.forEach((b, i) => {
    // Harmonic micro-breathing wave so liquidity feels alive like plasma
    const wave = 1 + Math.sin(now * 0.0042 + i * 0.38) * 0.045;
    const tBid = ((b.bidSol / maxVal) * maxBarH) * wave;
    const tAsk = ((b.askSol / maxVal) * maxBarH) * wave;
    const tBot = b.inBotRange ? Math.max(3, ((b.botSol / maxVal) * maxBarH) * wave) : 0;

    const lp = rec.barsLerp[i];
    lp.bid += (tBid - lp.bid) * 0.16;
    lp.ask += (tAsk - lp.ask) * 0.16;
    lp.bot += (tBot - lp.bot) * 0.16;

    const x = padX + i * colW;
    const bw = Math.max(2, colW * 0.72);
    const bx = x + (colW - bw) / 2;
    let yCur = baseLineY;

    if (lp.bid > 0.4) {
      yCur -= lp.bid;
      const g = ctx.createLinearGradient(0, yCur, 0, baseLineY);
      g.addColorStop(0, '#00ffd1');
      g.addColorStop(1, 'rgba(0, 255, 209, 0.25)');
      ctx.fillStyle = g;
      ctx.fillRect(bx, yCur, bw, lp.bid);
    }
    if (lp.ask > 0.4) {
      yCur -= lp.ask;
      const g = ctx.createLinearGradient(0, yCur, 0, yCur + lp.ask);
      g.addColorStop(0, '#c084fc');
      g.addColorStop(1, 'rgba(168, 85, 247, 0.3)');
      ctx.fillStyle = g;
      ctx.fillRect(bx, yCur, bw, lp.ask);
    }
    if (lp.bot > 0.4) {
      yCur -= lp.bot;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.fillRect(bx, Math.max(topH, yCur), bw, lp.bot);
    }

    // Water-Mirror Reflection below baseline!
    const totalH = lp.bid + lp.ask + lp.bot;
    if (totalH > 1) {
      const refH = Math.min(mirrorMaxH, totalH * 0.34);
      const rg = ctx.createLinearGradient(0, baseLineY, 0, baseLineY + refH);
      rg.addColorStop(0, b.bidSol >= b.askSol ? 'rgba(0, 255, 209, 0.26)' : 'rgba(168, 85, 247, 0.26)');
      rg.addColorStop(1, 'transparent');
      ctx.fillStyle = rg;
      ctx.fillRect(bx, baseLineY + 1, bw, refH);
    }

    if (b.isActive) {
      activeX = x + colW * 0.5;
    }
  });

  // Horizon baseline laser rule
  ctx.strokeStyle = 'rgba(0, 255, 209, 0.32)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padX, baseLineY);
  ctx.lineTo(w - padX, baseLineY);
  ctx.stroke();

  // Pulsing Active Bin Plasma Pillar
  const beamGlow = ctx.createLinearGradient(activeX - 10, 0, activeX + 10, 0);
  beamGlow.addColorStop(0, 'transparent');
  beamGlow.addColorStop(0.5, 'rgba(255, 200, 59, 0.28)');
  beamGlow.addColorStop(1, 'transparent');
  ctx.fillStyle = beamGlow;
  ctx.fillRect(activeX - 10, topH - 4, 20, baseLineY - topH + 8);

  ctx.strokeStyle = '#ffc83b';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(activeX, topH - 4);
  ctx.lineTo(activeX, baseLineY + 4);
  ctx.stroke();

  // Fee-Harvesting Rising Spark Fountain from Active Bin!
  if (bot.inRange && Math.random() < 0.28 && rec.particles.length < 22) {
    rec.particles.push({
      x: activeX + (Math.random() - 0.5) * 8,
      y: baseLineY - Math.random() * 18,
      vx: (Math.random() - 0.5) * 0.65,
      vy: -(0.55 + Math.random() * 0.9),
      life: 1,
      col: Math.random() > 0.4 ? '#ffc83b' : '#00ffd1'
    });
  }
  for (let i = rec.particles.length - 1; i >= 0; i--) {
    const p = rec.particles[i];
    p.x += p.vx;
    p.y += p.vy;
    p.life -= 0.024;
    if (p.life <= 0) {
      rec.particles.splice(i, 1);
      continue;
    }
    ctx.globalAlpha = p.life;
    ctx.fillStyle = p.col;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.7, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Crisp HUD labels inside oscilloscope
  ctx.font = '600 9.5px "JetBrains Mono", monospace';
  ctx.fillStyle = '#94a9c9';
  ctx.textAlign = 'left';
  ctx.fillText(`${bot.shape.toUpperCase()} [${bot.lowerBinId}~${bot.upperBinId}]`, padX + 4, 11.5);
  ctx.fillStyle = '#ffc83b';
  ctx.textAlign = 'right';
  ctx.fillText(`Active #${bot.activeId} · ${fmtPrice(bot.currentPrice)}`, w - padX - 4, 11.5);
}

// 3b. 60fps Strategy Card Mini-Sparkline
function drawStrategySparkline(rec, now) {
  const f = fitCanvas(rec.canvas);
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const pts = rec.strat?.sparkline || [];
  const base = rec.strat?.initialVaultSol || 20;
  const col =
    rec.strat?.accent === 'emerald'
      ? '#34d399'
      : rec.strat?.accent === 'cyan'
        ? '#00ffd1'
        : rec.strat?.accent === 'violet'
          ? '#c084fc'
          : rec.strat?.accent === 'rose'
            ? '#ff2e93'
            : '#ffc83b';

  const vals = pts.map(p => p.nav).concat([base]);
  let lo = Math.min(...vals, base * 0.998);
  let hi = Math.max(...vals, base * 1.002);
  const span = hi - lo || 0.02;
  lo -= span * 0.18;
  hi += span * 0.18;

  const xOf = i => 6 + (i / Math.max(1, pts.length - 1)) * (w - 14);
  const yOf = v => 5 + ((hi - v) / (hi - lo)) * (h - 10);

  // Baseline
  ctx.strokeStyle = 'rgba(148, 169, 201, 0.2)';
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(6, yOf(base));
  ctx.lineTo(w - 8, yOf(base));
  ctx.stroke();
  ctx.setLineDash([]);

  if (pts.length > 1) {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const xx = xOf(i);
      const yy = yOf(p.nav);
      if (i === 0) ctx.moveTo(xx, yy);
      else ctx.lineTo(xx, yy);
    });
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    const lx = xOf(pts.length - 1);
    const ly = yOf(pts[pts.length - 1].nav);
    const pr = 2.5 + ((now * 0.008) % 6);
    ctx.strokeStyle = col;
    ctx.globalAlpha = Math.max(0, 1 - (pr - 2.5) / 6);
    ctx.beginPath();
    ctx.arc(lx, ly, pr, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
}

// 4. Animated 3-Strategy Multi-Line NAV Race Chart (20 SOL Baseline)
function drawOverviewEquity(now) {
  const f = fitCanvas($('ovEquityCanvas'));
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const curve = state.data?.portfolioCurve || [];
  const baseline = 20;
  if (!curve.length) return;

  const padL = 14;
  const padR = 76;
  const padT = 16;
  const padB = 18;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const series = [
    {key: 'conservative', col: '#00ffd1', width: 1.7},
    {key: 'balanced', col: '#c084fc', width: 1.7},
    {key: 'aggressive', col: '#ffc83b', width: 1.7},
    {key: 'sol_sniper', col: '#ff2e93', width: 1.8},
    {key: 'alpha_portfolio', col: '#34d399', width: 3.0}
  ];

  const vals = curve.flatMap(p => [
    p.alpha_portfolio ?? 20,
    p.conservative ?? 20,
    p.balanced ?? 20,
    p.aggressive ?? 20,
    p.sol_sniper ?? 20,
    baseline
  ]);
  let lo = Math.min(...vals, baseline * 0.997);
  let hi = Math.max(...vals, baseline * 1.003);
  const span = hi - lo || 0.02;
  lo -= span * 0.18;
  hi += span * 0.18;

  const xOf = i => padL + (i / Math.max(1, curve.length - 1)) * plotW;
  const yOf = v => padT + ((hi - v) / (hi - lo)) * plotH;

  // Baseline 20.00 SOL dashed line
  const yBase = yOf(baseline);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(148, 169, 201, 0.3)';
  ctx.beginPath();
  ctx.moveTo(padL, yBase);
  ctx.lineTo(w - padR, yBase);
  ctx.stroke();
  ctx.restore();

  series.forEach((sr, sIdx) => {
    if (curve.length > 1) {
      ctx.beginPath();
      curve.forEach((p, i) => {
        const xx = xOf(i);
        const yy = yOf(p[sr.key] ?? baseline);
        if (i === 0) ctx.moveTo(xx, yy);
        else ctx.lineTo(xx, yy);
      });
      ctx.save();
      ctx.shadowColor = sr.col;
      ctx.shadowBlur = sr.width > 2.2 ? 14 : 8;
      ctx.strokeStyle = sr.col;
      ctx.lineWidth = sr.width || 2;
      ctx.stroke();
      ctx.restore();

      const prog = (((now * 0.00052 + sIdx * 0.33) % 1)) * (curve.length - 1);
      const i0 = Math.floor(prog);
      const frac = prog - i0;
      const i1 = Math.min(curve.length - 1, i0 + 1);
      const v0 = curve[i0][sr.key] ?? baseline;
      const v1 = curve[i1][sr.key] ?? baseline;
      const sx = xOf(i0) + (xOf(i1) - xOf(i0)) * frac;
      const sy = yOf(v0) + (yOf(v1) - yOf(v0)) * frac;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }

    const lastVal = curve[curve.length - 1][sr.key] ?? baseline;
    const lx = curve.length > 1 ? xOf(curve.length - 1) : w * 0.5;
    const ly = yOf(lastVal);
    ctx.fillStyle = sr.col;
    ctx.beginPath();
    ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '700 9.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillText(lastVal.toFixed(3), w - padR + 6, ly + 3 + (sIdx - 1) * 2);
  });
}

// 5. Detail View: Animated Candlestick Canvas with Glowing LP Force-Field Band
function drawDetailCandles(now) {
  const f = fitCanvas($('dtCandleCanvas'));
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const m = state.data?.focus?.market;
  const bot = state.data?.focus?.bot;
  const candles = state.detailCandles;
  if (!m || !candles.length) return;

  const padL = 16;
  const padR = 94;
  const padT = 18;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const prices = candles.flatMap(c => [c.low, c.high]).concat([m.activePrice]);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  const span = hi - lo || hi * 0.02 || 1e-6;
  lo = Math.max(0, lo - span * 0.16);
  hi += span * 0.16;

  const xOf = i => padL + ((i + 0.5) / candles.length) * plotW;
  const yOf = p => padT + ((hi - p) / (hi - lo)) * plotH;

  // Grid lines
  ctx.font = '500 10px "JetBrains Mono", monospace';
  for (let i = 0; i <= 4; i++) {
    const val = lo + ((hi - lo) * i) / 4;
    const yy = yOf(val);
    ctx.strokeStyle = 'rgba(94, 162, 255, 0.09)';
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(w - padR, yy);
    ctx.stroke();
    ctx.fillStyle = '#8d9fb8';
    ctx.textAlign = 'left';
    ctx.fillText(fmtPrice(val), w - padR + 7, yy + 3.5);
  }

  // Animated Shimmering AI Active LP Force-Field Band
  if (bot) {
    const pLo = m.activePrice * (1 + m.binStep / 10000) ** (bot.lowerBinId - m.activeId);
    const pHi = m.activePrice * (1 + m.binStep / 10000) ** (bot.upperBinId - m.activeId);
    const yTop = Math.max(padT, Math.min(h - padB, yOf(pHi)));
    const yBot = Math.max(padT, Math.min(h - padB, yOf(pLo)));
    if (yBot > yTop) {
      const shimmerX = ((now * 0.18) % (plotW + 240)) - 120;
      const g = ctx.createLinearGradient(padL + shimmerX - 90, 0, padL + shimmerX + 90, 0);
      g.addColorStop(0, 'rgba(0, 255, 209, 0.06)');
      g.addColorStop(0.5, 'rgba(0, 255, 209, 0.18)');
      g.addColorStop(1, 'rgba(168, 85, 247, 0.07)');
      ctx.fillStyle = g;
      ctx.fillRect(padL, yTop, plotW, Math.max(3, yBot - yTop));

      ctx.strokeStyle = 'rgba(0, 255, 209, 0.5)';
      ctx.strokeRect(padL, yTop, plotW, Math.max(3, yBot - yTop));
      ctx.fillStyle = '#00ffd1';
      ctx.fillText(`AI 做市能量带 ${bot.shape.toUpperCase()} [${bot.lowerBinId} ~ ${bot.upperBinId}]`, padL + 8, yTop + 13);
    }
  }

  // Candlesticks + Volume
  const maxVol = Math.max(1e-9, ...candles.map(c => c.volume || 0));
  const bw = Math.max(2.5, Math.min(13, (plotW / candles.length) * 0.64));

  candles.forEach((c, idx) => {
    const xx = xOf(idx);
    const up = c.close >= c.open;
    const col = up ? '#00ffd1' : '#ff4d79';
    if (c.volume > 0) {
      const vh = (c.volume / maxVol) * 38;
      ctx.fillStyle = up ? 'rgba(0, 255, 209, 0.14)' : 'rgba(255, 77, 121, 0.14)';
      ctx.fillRect(xx - bw / 2, h - padB - vh, bw, vh);
    }
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(xx, yOf(c.high));
    ctx.lineTo(xx, yOf(c.low));
    ctx.stroke();

    const top = Math.min(yOf(c.open), yOf(c.close));
    const bh = Math.max(1.6, Math.abs(yOf(c.open) - yOf(c.close)));
    ctx.fillStyle = col;
    ctx.fillRect(xx - bw / 2, top, bw, bh);
  });

  // Live Active Price Laser + Pulsing Head Beacon
  const yCur = yOf(m.activePrice);
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = '#ffc83b';
  ctx.beginPath();
  ctx.moveTo(padL, yCur);
  ctx.lineTo(w - padR, yCur);
  ctx.stroke();
  ctx.restore();

  const lastX = xOf(candles.length - 1);
  const pulse = 3.5 + ((now * 0.01) % 9);
  ctx.strokeStyle = `rgba(255, 200, 59, ${(1 - (pulse - 3.5) / 9).toFixed(2)})`;
  ctx.beginPath();
  ctx.arc(lastX, yCur, pulse, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#ffc83b';
  ctx.fillRect(w - padR + 2, yCur - 9, 88, 18);
  ctx.fillStyle = '#171002';
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillText(fmtPrice(m.activePrice), w - padR + 6, yCur + 3.5);

  // Interactive Hover Crosshair
  let targetCandle = candles[candles.length - 1];
  if (state.candleHoverX != null) {
    const idx = Math.max(0, Math.min(candles.length - 1, Math.floor(((state.candleHoverX - padL) / plotW) * candles.length)));
    targetCandle = candles[idx];
    const hx = xOf(idx);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.beginPath();
    ctx.moveTo(hx, padT);
    ctx.lineTo(hx, h - padB);
    ctx.stroke();
  }
  if (targetCandle) {
    const chg = ((targetCandle.close - targetCandle.open) / targetCandle.open) * 100;
    $('dtCandleTime').textContent = new Date(targetCandle.timestamp * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    $('dtO').textContent = fmtPrice(targetCandle.open);
    $('dtH').textContent = fmtPrice(targetCandle.high);
    $('dtL').textContent = fmtPrice(targetCandle.low);
    $('dtC').textContent = fmtPrice(targetCandle.close);
    $('dtDelta').textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
    $('dtDelta').style.color = chg >= 0 ? 'var(--cyan)' : 'var(--coral)';
  }
}

// 6. Detail View: 60fps Mirror-Reflection ±40 Bin Quantum Sonar!
function drawDetailQuantumSonar(now) {
  const f = fitCanvas($('dtBinSonarCanvas'));
  if (!f) return;
  const {ctx, w, h} = f;
  ctx.clearRect(0, 0, w, h);

  const m = state.data?.focus?.market;
  const bot = state.data?.focus?.bot;
  const bins = m?.nearbyBins || [];
  if (!m || !bins.length) return;

  const botMap = new Map((bot?.bins || []).map(b => [b.binId, b]));
  const padL = 24;
  const padR = 24;
  const padT = 26;
  const baseLineY = h * 0.72;
  const maxBarH = baseLineY - padT;
  const mirrorMaxH = h - baseLineY - 18;
  const plotW = w - padL - padR;
  const colW = plotW / bins.length;

  const maxVal = Math.max(
    1e-6,
    ...bins.map(b => {
      const bb = botMap.get(b.binId);
      const bv = bb ? (bb.currentY || 0) + (bb.currentX || 0) * m.activePrice : 0;
      return b.valueInQuote + bv;
    })
  );

  if (state.sonarBarsLerp.length !== bins.length) {
    state.sonarBarsLerp = bins.map(() => ({bid: 0, ask: 0, bot: 0}));
  }

  // Force-field curtain for AI Bot range
  if (bot) {
    const i0 = Math.max(0, bins.findIndex(b => b.binId >= bot.lowerBinId));
    let i1 = bins.findIndex(b => b.binId > bot.upperBinId);
    if (i1 === -1) i1 = bins.length;
    if (i1 > i0) {
      const rx = padL + i0 * colW;
      const rw = (i1 - i0) * colW;
      const g = ctx.createLinearGradient(0, padT, 0, baseLineY);
      g.addColorStop(0, 'rgba(168, 85, 247, 0.05)');
      g.addColorStop(1, 'rgba(0, 255, 209, 0.15)');
      ctx.fillStyle = g;
      ctx.fillRect(rx, padT, rw, maxBarH);
      ctx.strokeStyle = 'rgba(0, 255, 209, 0.5)';
      ctx.strokeRect(rx, padT, rw, maxBarH);
      ctx.font = '700 10.5px "JetBrains Mono", monospace';
      ctx.fillStyle = '#00ffd1';
      ctx.textAlign = 'left';
      ctx.fillText(`AI 量子持仓区间 [${bot.lowerBinId} ~ ${bot.upperBinId}] (${bot.binCount}格)`, rx + 8, padT + 14);
    }
  }

  let activeX = w * 0.5;
  let hoveredIdx = -1;
  if (state.sonarHoverX != null) {
    hoveredIdx = Math.max(0, Math.min(bins.length - 1, Math.floor(((state.sonarHoverX - padL) / plotW) * bins.length)));
  }

  bins.forEach((b, idx) => {
    const wave = 1 + Math.sin(now * 0.0038 + idx * 0.26) * 0.038;
    const bb = botMap.get(b.binId);
    const botVal = bb ? (bb.currentY || 0) + (bb.currentX || 0) * m.activePrice : 0;

    const tBid = ((b.yHuman / maxVal) * maxBarH) * wave;
    const tAsk = (((b.xHuman * b.price) / maxVal) * maxBarH) * wave;
    const tBot = bb ? Math.max(3.5, ((botVal / maxVal) * maxBarH) * wave) : 0;

    const lp = state.sonarBarsLerp[idx];
    lp.bid += (tBid - lp.bid) * 0.16;
    lp.ask += (tAsk - lp.ask) * 0.16;
    lp.bot += (tBot - lp.bot) * 0.16;

    const x = padL + idx * colW;
    const bw = Math.max(2, colW * 0.76);
    const bx = x + (colW - bw) / 2;
    let yCur = baseLineY;

    if (idx === hoveredIdx) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.fillRect(x, padT, colW, maxBarH + mirrorMaxH);
    }

    if (lp.bid > 0.4) {
      yCur -= lp.bid;
      const g = ctx.createLinearGradient(0, yCur, 0, baseLineY);
      g.addColorStop(0, '#00ffd1');
      g.addColorStop(1, 'rgba(0, 255, 209, 0.25)');
      ctx.fillStyle = g;
      ctx.fillRect(bx, yCur, bw, lp.bid);
      ctx.fillStyle = '#a7f3d0';
      ctx.fillRect(bx, yCur, bw, 1.5);
    }
    if (lp.ask > 0.4) {
      yCur -= lp.ask;
      const g = ctx.createLinearGradient(0, yCur, 0, yCur + lp.ask);
      g.addColorStop(0, '#c084fc');
      g.addColorStop(1, 'rgba(168, 85, 247, 0.28)');
      ctx.fillStyle = g;
      ctx.fillRect(bx, yCur, bw, lp.ask);
      ctx.fillStyle = '#f3e8ff';
      ctx.fillRect(bx, yCur, bw, 1.5);
    }
    if (lp.bot > 0.4) {
      yCur -= lp.bot;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(bx, Math.max(padT, yCur), bw, lp.bot);
    }

    // Inverted Water-Mirror Reflection!
    const totalH = lp.bid + lp.ask + lp.bot;
    if (totalH > 1) {
      const refH = Math.min(mirrorMaxH, totalH * 0.36);
      const rg = ctx.createLinearGradient(0, baseLineY, 0, baseLineY + refH);
      rg.addColorStop(0, b.yHuman >= b.xHuman * b.price ? 'rgba(0, 255, 209, 0.28)' : 'rgba(168, 85, 247, 0.28)');
      rg.addColorStop(1, 'transparent');
      ctx.fillStyle = rg;
      ctx.fillRect(bx, baseLineY + 1.5, bw, refH);
    }

    if (b.binId === m.activeId) activeX = x + colW * 0.5;
  });

  // Horizon mirror divider
  ctx.strokeStyle = 'rgba(0, 255, 209, 0.4)';
  ctx.beginPath();
  ctx.moveTo(padL, baseLineY);
  ctx.lineTo(w - padR, baseLineY);
  ctx.stroke();

  // Blazing Active Bin Laser Pillar + Rising Embers
  const lg = ctx.createLinearGradient(activeX - 16, 0, activeX + 16, 0);
  lg.addColorStop(0, 'transparent');
  lg.addColorStop(0.5, 'rgba(255, 200, 59, 0.32)');
  lg.addColorStop(1, 'transparent');
  ctx.fillStyle = lg;
  ctx.fillRect(activeX - 16, padT - 6, 32, maxBarH + 12);

  ctx.strokeStyle = '#ffc83b';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(activeX, padT - 8);
  ctx.lineTo(activeX, baseLineY + 8);
  ctx.stroke();

  ctx.fillStyle = 'rgba(255, 200, 59, 0.22)';
  ctx.fillRect(activeX - 44, 4, 88, 17);
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = '#ffc83b';
  ctx.textAlign = 'center';
  ctx.fillText(`Active #${m.activeId}`, activeX, 15.5);

  if (Math.random() < 0.35 && state.sonarParticles.length < 28) {
    state.sonarParticles.push({
      x: activeX + (Math.random() - 0.5) * 12,
      y: baseLineY - Math.random() * 24,
      vx: (Math.random() - 0.5) * 0.8,
      vy: -(0.7 + Math.random() * 1.1),
      life: 1,
      col: Math.random() > 0.45 ? '#ffc83b' : '#00ffd1'
    });
  }
  for (let i = state.sonarParticles.length - 1; i >= 0; i--) {
    const p = state.sonarParticles[i];
    p.x += p.vx;
    p.y += p.vy;
    p.life -= 0.022;
    if (p.life <= 0) {
      state.sonarParticles.splice(i, 1);
      continue;
    }
    ctx.globalAlpha = p.life;
    ctx.fillStyle = p.col;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.9, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Axis bounds
  ctx.font = '500 10px "JetBrains Mono", monospace';
  ctx.fillStyle = '#5a6e8f';
  ctx.textAlign = 'left';
  ctx.fillText(`Bin ${bins[0].binId} (${fmtPrice(bins[0].price)})`, padL, h - 5);
  ctx.textAlign = 'right';
  ctx.fillText(`Bin ${bins[bins.length - 1].binId} (${fmtPrice(bins[bins.length - 1].price)})`, w - padR, h - 5);
}

// Master 60fps Render Loop!
function masterLoop(now) {
  drawBackgroundHolo(now);

  // Smoothly tween top KPI numbers
  const tw = state.tweens;
  tw.nav.cur += (tw.nav.target - tw.nav.cur) * 0.12;
  tw.deployed.cur += (tw.deployed.target - tw.deployed.cur) * 0.12;
  tw.fees.cur += (tw.fees.target - tw.fees.cur) * 0.12;

  if (state.view === 'overview') {
    const s = state.data?.summary;
    $('ovTotalNav').textContent = `${tw.nav.cur.toFixed(4)} SOL`;
    $('ovDeployed').textContent = `${tw.deployed.cur.toFixed(4)} SOL (${(s?.utilizationPct || 0).toFixed(0)}%)`;
    $('ovFeesEarned').textContent = `+${tw.fees.cur.toFixed(6)} SOL`;

    drawRadarDish(now);
    drawOverviewEquity(now);
    for (const rec of state.stratRegistry.values()) {
      drawStrategySparkline(rec, now);
    }
    for (const rec of state.podRegistry.values()) {
      drawPodSpectrum(rec, now);
    }
  } else {
    drawDetailCandles(now);
    drawDetailQuantumSonar(now);
  }

  requestAnimationFrame(masterLoop);
}

// ============================================================================
// INTERACTIVE POINTER & BUTTON WIRING
// ============================================================================
$('dtCandleCanvas').addEventListener('pointermove', ev => {
  const r = ev.currentTarget.getBoundingClientRect();
  state.candleHoverX = ev.clientX - r.left;
});
$('dtCandleCanvas').addEventListener('pointerleave', () => {
  state.candleHoverX = null;
});

$('dtBinSonarCanvas').addEventListener('pointermove', ev => {
  const r = ev.currentTarget.getBoundingClientRect();
  const x = ev.clientX - r.left;
  state.sonarHoverX = x;

  const m = state.data?.focus?.market;
  const bot = state.data?.focus?.bot;
  const bins = m?.nearbyBins || [];
  if (!m || !bins.length) return;
  const plotW = r.width - 48;
  const idx = Math.max(0, Math.min(bins.length - 1, Math.floor(((x - 24) / plotW) * bins.length)));
  const b = bins[idx];
  const bb = (bot?.bins || []).find(q => q.binId === b.binId);
  const botTxt = bb
    ? ` · ★ AI 虚拟晶柱: ${(bb.currentY || 0).toFixed(3)} SOL + ${fmtNum(bb.currentX || 0, 0)} ${m.symbolX} (占池份额 ${(bb.poolSharePct || 0).toFixed(2)}%)`
    : '';
  $('dtBinHoverReadout').textContent = `Bin #${b.binId} · Q64 精确价 ${fmtPrice(b.price)} SOL · 链上池储备: ${b.yHuman.toFixed(3)} SOL + ${fmtNum(b.xHuman, 0)} ${m.symbolX}${botTxt}`;
});
$('dtBinSonarCanvas').addEventListener('pointerleave', () => {
  state.sonarHoverX = null;
});

$('navOverviewBtn').addEventListener('click', backToOverview);
$('navDetailBtn').addEventListener('click', () => {
  const target = state.detailPool || state.data?.activeBots?.[0]?.botKey || state.data?.radarPools?.[0]?.pool;
  if (target) openPoolDetail(target);
});
$('btnBackOverview').addEventListener('click', backToOverview);

$('strategyFilterTabs').addEventListener('click', ev => {
  const btn = ev.target.closest('button[data-sfilter]');
  if (!btn) return;
  setStrategyFilter(btn.dataset.sfilter);
});

$('radarFilterTabs').addEventListener('click', ev => {
  const btn = ev.target.closest('button[data-rfilter]');
  if (!btn) return;
  state.radarFilter = btn.dataset.rfilter;
  for (const x of $('radarFilterTabs').querySelectorAll('button')) x.classList.toggle('active', x === btn);
  if (state.data) renderOverviewRadarTable(state.data.radarPools || []);
});

$('dtTfGroup').addEventListener('click', ev => {
  const btn = ev.target.closest('button[data-tf]');
  if (!btn) return;
  state.detailTimeframe = btn.dataset.tf;
  for (const x of $('dtTfGroup').querySelectorAll('button')) x.classList.toggle('active', x === btn);
  loadDetailCandles();
});

// Start 60fps Engine & Live SSE!
requestAnimationFrame(masterLoop);
apiGet('./api/cockpit/autopilot')
  .then(payload => {
    applyWarRoomPayload(payload);
    connectStream();
  })
  .catch(() => connectStream());
