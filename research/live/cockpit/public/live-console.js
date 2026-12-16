const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortAddr = a => (typeof a === 'string' && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || '—');
const fmtSol = (n, d = 4) => (Number.isFinite(Number(n)) ? Number(n).toFixed(d) : '0.0000');
const fmtInt = n => (Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '0');
const fmtPct = (n, d = 2) => (Number.isFinite(Number(n)) ? `${Number(n).toFixed(d)}%` : '0.00%');

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  if (!bytes.length) return '';
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += B58_ALPHABET[digits[i]];
  return out;
}

const liveState = {
  isLiveView: true,
  authorized: false,
  authMethod: null,
  clientIp: '',
  ipTrusted: false,
  trustedIpCount: 0,
  authModalOpen: false,
  onboardingCollapsed: false,
  statusResp: null,
  config: null,
  ledgerResp: null,
  shadowExpResp: null,
  shadowExpFilter: 'all',
  lastRpcTestOk: false,
  pollTimer: null,
  ledgerTimer: null,
  confirmHandler: null,
  drawnDepositKey: ''
};

function hasRememberedToken() {
  try {
    return Boolean(localStorage.getItem('cockpitAuthToken'));
  } catch {
    return false;
  }
}

function scrubAndReadToken() {
  try {
    const rawHash = String(location.hash || '').replace(/^#/, '');
    const hp = new URLSearchParams(rawHash);
    const u = hp.get('token');
    if (u) {
      sessionStorage.setItem('cockpitAuthToken', u);
      if (hasRememberedToken()) {
        try { localStorage.setItem('cockpitAuthToken', u); } catch {}
      }
      hp.delete('token');
      const nh = hp.toString();
      history.replaceState(null, '', location.pathname + location.search + (nh ? '#' + nh : ''));
      return u;
    }
    return sessionStorage.getItem('cockpitAuthToken') || localStorage.getItem('cockpitAuthToken') || '';
  } catch {
    return '';
  }
}

function getToken() {
  try {
    return sessionStorage.getItem('cockpitAuthToken') || localStorage.getItem('cockpitAuthToken') || '';
  } catch {
    return '';
  }
}

function setToken(tok, { remember = false } = {}) {
  try {
    if (tok) {
      sessionStorage.setItem('cockpitAuthToken', tok);
      if (remember) localStorage.setItem('cockpitAuthToken', tok);
      else localStorage.removeItem('cockpitAuthToken');
    } else {
      sessionStorage.removeItem('cockpitAuthToken');
      localStorage.removeItem('cockpitAuthToken');
    }
  } catch {}
}

function showToast(msg, tone = 'info') {
  const host = $('liveToastHost');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `live-toast ${tone}`;
  el.textContent = msg;
  host.append(el);
  setTimeout(() => {
    el.classList.add('fade-out');
    setTimeout(() => el.remove(), 260);
  }, 3800);
}

function updateAuthButton() {
  const icon = $('authUnlockIcon');
  const txt = $('authUnlockText');
  const btn = $('btnAuthUnlock');
  if (!btn) return;
  btn.classList.toggle('unlocked', liveState.authorized);
  if (!liveState.authorized) {
    if (icon) icon.textContent = '🔒';
    if (txt) txt.textContent = '解锁控制台';
  } else if (liveState.authMethod === 'trusted_ip') {
    if (icon) icon.textContent = '🌐';
    if (txt) txt.textContent = '同IP已免登';
  } else {
    if (icon) icon.textContent = '🔑';
    if (txt) txt.textContent = '已解锁';
  }
}

function getTrustIpPref() {
  try {
    return localStorage.getItem('cockpitTrustIpPref') !== '0';
  } catch {
    return true;
  }
}

function setTrustIpPref(enabled) {
  try {
    localStorage.setItem('cockpitTrustIpPref', enabled ? '1' : '0');
  } catch {}
}

function openAuthModal(reason = '') {
  const modal = $('liveAuthModal');
  if (!modal) return;
  liveState.authModalOpen = true;
  modal.hidden = false;
  const errEl = $('authModalError');
  if (errEl) {
    errEl.hidden = !reason;
    errEl.textContent = reason || '';
  }
  const ipHint = $('authIpStatusHint');
  if (ipHint) {
    if (liveState.authorized && (liveState.clientIp || liveState.authMethod)) {
      ipHint.hidden = false;
      const modeTxt = liveState.authMethod === 'trusted_ip' ? '同公网 IP 自动免登' : '令牌已验证';
      const ipTxt = liveState.clientIp ? `当前出口 IP: ${liveState.clientIp}` : '当前网络';
      const trustTxt = liveState.ipTrusted ? `已开启同IP免登 (共 ${liveState.trustedIpCount || 1} 个 IP)` : '尚未开启同IP免登';
      ipHint.textContent = `状态: ${modeTxt} · ${ipTxt} · ${trustTxt}`;
    } else {
      ipHint.hidden = true;
    }
  }
  const curTok = getToken();
  const inp = $('authTokenInput');
  if (inp) {
    inp.value = curTok;
    setTimeout(() => inp.focus(), 30);
  }
  const remEl = $('authRememberDevice');
  if (remEl) {
    remEl.checked = curTok ? hasRememberedToken() : true;
  }
  const trustEl = $('authTrustIp');
  if (trustEl) {
    trustEl.checked = liveState.authorized ? (liveState.ipTrusted || getTrustIpPref()) : getTrustIpPref();
  }
  const clrBtn = $('btnClearAuthToken');
  if (clrBtn) {
    clrBtn.hidden = !curTok;
  }
  const revBtn = $('btnRevokeTrustedIps');
  if (revBtn) {
    revBtn.hidden = !(liveState.authorized && (liveState.ipTrusted || liveState.trustedIpCount > 0 || liveState.authMethod === 'trusted_ip'));
  }
}

function closeAuthModal() {
  const modal = $('liveAuthModal');
  if (modal) modal.hidden = true;
  liveState.authModalOpen = false;
}

async function liveReq(url, opts = {}, { silentAuth = false } = {}) {
  const hdrs = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const tok = getToken();
  if (tok) hdrs['X-Cockpit-Token'] = tok;
  const res = await fetch(url, { ...opts, headers: hdrs });
  let json = {};
  try {
    json = await res.json();
  } catch {}
  if (res.status === 401) {
    liveState.authorized = false;
    updateAuthButton();
    if (!silentAuth && !liveState.authModalOpen) {
      openAuthModal('需要有效的 X-Cockpit-Token 才能操作实盘控制台');
    }
    const err = new Error(json.error || 'UNAUTHORIZED');
    err.status = 401;
    throw err;
  }
  if (!res.ok || json?.ok === false) {
    const err = new Error(json.error || json.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

async function checkAuth({ promptOnFail = false } = {}) {
  try {
    const res = await liveReq('./api/live/auth-check?detail=1', { method: 'GET' }, { silentAuth: !promptOnFail });
    liveState.authorized = Boolean(res?.authorized || res?.ok);
    liveState.authMethod = res?.authMethod || (liveState.authorized ? 'token' : null);
    liveState.clientIp = String(res?.clientIp || '');
    liveState.ipTrusted = Boolean(res?.ipTrusted);
    liveState.trustedIpCount = Number(res?.trustedIpCount || 0);
    updateAuthButton();
    return liveState.authorized;
  } catch {
    liveState.authorized = false;
    liveState.authMethod = null;
    liveState.ipTrusted = false;
    updateAuthButton();
    return false;
  }
}

async function trustCurrentIp({ silent = false } = {}) {
  try {
    const res = await liveReq('./api/live/auth/trust-ip', {
      method: 'POST',
      body: JSON.stringify({ ttlDays: 7 })
    }, { silentAuth: true });
    liveState.ipTrusted = true;
    liveState.clientIp = String(res?.trustedIp || liveState.clientIp || '');
    liveState.trustedIpCount = Number(res?.trustedIpCount || liveState.trustedIpCount || 1);
    return res;
  } catch (err) {
    if (!silent) showToast(`开启同IP免登失败: ${err.message}`, 'warn');
    return null;
  }
}

function deriveZanWsUrl(httpUrl) {
  const raw = String(httpUrl || '').trim();
  if (!raw) return '';
  if (/^https?:\/\/[^/]*zan\.top\/node\/v1\//i.test(raw)) {
    return raw.replace(/^http/i, 'ws').replace('/node/v1/', '/node/ws/v1/');
  }
  if (/^https?:\/\//i.test(raw)) {
    return raw.replace(/^http/i, 'ws');
  }
  return '';
}

function maskUrlSecretClient(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return '';
  const maskTok = tok => (tok && tok.length >= 8 ? `••••${tok.slice(-4)}` : '••••');
  try {
    const u = new URL(raw);
    let origin = `${u.protocol}//`;
    if (u.username || u.password) origin += '••••@';
    origin += u.host;
    const trimmedPath = u.pathname.replace(/\/+$/, '');
    const segments = trimmedPath.split('/');
    const maskedSegs = segments.map((seg, idx) => {
      if (!seg) return seg;
      const prev = idx > 0 ? segments[idx - 1].toLowerCase() : '';
      const isKnownPrefix = /^(?:v\d+|rpc|solana|mainnet|devnet|testnet)$/.test(prev);
      if (isKnownPrefix && /^[A-Za-z0-9_-]{12,}$/.test(seg) && !/^(?:solana|mainnet|devnet|testnet|node|ws|rpc|v\d+)$/i.test(seg)) {
        return maskTok(seg);
      }
      if (/^[0-9a-f]{24,}$/i.test(seg)) {
        return maskTok(seg);
      }
      return seg;
    });
    const params = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (/(?:api[-_]?key|key|token|secret|auth|pass)/i.test(k) && v) {
        params.push(`${encodeURIComponent(k)}=${maskTok(v)}`);
      } else {
        params.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }
    return `${origin}${maskedSegs.join('/')}${params.length ? `?${params.join('&')}` : ''}`;
  } catch {
    return raw.replace(/\/+$/, '').replace(/\/[^/?#]{8,}(?=$|[?#])/, '/••••');
  }
}

function drawDepositCard(canvas, pubkey) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#040814';
  ctx.fillRect(0, 0, w, h);
  if (!pubkey) {
    ctx.strokeStyle = 'rgba(94,162,255,0.35)';
    ctx.strokeRect(4, 4, w - 8, h - 8);
    ctx.fillStyle = '#5a6e8f';
    ctx.font = '700 10px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('NO WALLET', w / 2, h / 2 + 3);
    return;
  }
  // Honest 0600 hot-wallet vault emblem (no decorative fake QR pattern)
  ctx.strokeStyle = '#00ffd1';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(4, 4, w - 8, h - 8);
  ctx.fillStyle = 'rgba(0,255,209,0.12)';
  ctx.fillRect(6, 6, w - 12, 18);
  ctx.fillStyle = '#00ffd1';
  ctx.font = '700 9px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('0600 HOT', w / 2, 18);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '700 11px monospace';
  ctx.fillText(pubkey.slice(0, 4), w / 2, 41);
  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 9px monospace';
  ctx.fillText('…' + pubkey.slice(-4), w / 2, 56);
}

async function copyText(text, label = '地址') {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}: ${shortAddr(text)}`, 'success');
  } catch {
    showToast(`复制失败，请手动复制: ${text}`, 'warn');
  }
}

function getModeMeta(mode, killSwitch) {
  if (killSwitch) return { text: '🚨 KILL-SWITCH 熔断', cls: 'killswitch' };
  const m = String(mode || 'PAUSED').toUpperCase();
  if (m === 'LIVE') return { text: 'LIVE 实盘', cls: 'live' };
  if (m === 'DRY_RUN') return { text: 'DRY-RUN 预演', cls: 'dryrun' };
  if (m === 'PAUSED') return { text: 'PAUSED 已暂停', cls: 'standby' };
  return { text: 'STANDBY', cls: 'standby' };
}

function renderShadowToggle(paused) {
  const dot = $('shadowToggleDot');
  const lbl = $('shadowToggleLabel');
  const zanBtn = $('btnZanShadowToggle');
  if (dot) {
    dot.classList.toggle('running', !paused);
    dot.classList.toggle('paused', Boolean(paused));
  }
  if (lbl) lbl.textContent = paused ? '影子舱: 已暂停省流' : '影子舱: 运行中';
  if (zanBtn) {
    zanBtn.textContent = paused ? '影子盘: 已自动暂停省流 (点此恢复)' : '影子盘: 运行中 (点此暂停省流)';
    zanBtn.classList.toggle('paused-tag', Boolean(paused));
  }
}

function renderOnboarding(statusResp, cfg) {
  const st = statusResp?.status || {};
  const effCfg = cfg || st.configSummary || {};
  const hasRpc = Boolean(effCfg.rpcConfigured ?? effCfg.hasRpcUrl);
  const hasWs = Boolean(effCfg.wsConfigured ?? effCfg.wsUrlMasked);
  const rpcOk = Boolean(liveState.lastRpcTestOk || (hasRpc && hasWs) || st.wsStatus?.connected);
  const walletPubkey = st.walletPubkey || effCfg.walletPubkey || '';
  const ownerPhantom = st.ownerPhantomPubkey || effCfg.ownerPhantomPubkey || '';
  const locked = Boolean(st.withdrawAddressLocked || effCfg.withdrawAddressLocked);
  const nativeSol = Number(st.navBreakdown?.nativeSol ?? 0);
  const dry = st.dryRunHealth || {};
  const uptimeH = Number(dry.continuousUptimeMs ?? 0) / 3600000;
  const dryPct = Math.max(0, Math.min(100, (uptimeH / 2) * 100));
  const mode = String(st.mode || 'PAUSED').toUpperCase();

  const setPill = (id, text, cls) => {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = `step-pill mono ${cls}`;
  };

  setPill('step1Status', rpcOk ? '✓ 已连通' : '待配置', rpcOk ? 'done' : 'pending');
  const step2Done = Boolean(walletPubkey && ownerPhantom && locked && nativeSol >= 0.19);
  setPill('step2Status', step2Done ? '✓ 已就绪' : (walletPubkey || ownerPhantom ? '进行中' : '待绑定'), step2Done ? 'done' : 'pending');

  if ($('step2PhantomInfo')) {
    $('step2PhantomInfo').textContent = ownerPhantom
      ? `Phantom: ${shortAddr(ownerPhantom)} ${locked ? '🔒已锁定' : '未锁定'}`
      : 'Phantom: 未绑定';
  }
  if ($('step2HotWalletInfo')) {
    $('step2HotWalletInfo').textContent = walletPubkey ? `热钱包: ${shortAddr(walletPubkey)}` : '热钱包: 未生成';
  }
  if ($('step2BalanceCheck')) {
    const okBal = nativeSol >= 0.19;
    $('step2BalanceCheck').textContent = walletPubkey
      ? (okBal ? `✓ Native SOL ${fmtSol(nativeSol, 4)} SOL (满足 ≥ 0.19 SOL)` : `Native SOL ${fmtSol(nativeSol, 4)} SOL · 需入金 ≥ 0.19 SOL`)
      : '请先生成 VPS 隔离热钱包';
    $('step2BalanceCheck').classList.toggle('ok', okBal);
  }
  const copyStepBtn = $('btnCopyHotWalletStep');
  if (copyStepBtn) copyStepBtn.hidden = !walletPubkey;
  if ($('btnInitHotWallet')) $('btnInitHotWallet').disabled = Boolean(walletPubkey);
  if (liveState.drawnDepositKey !== walletPubkey) {
    liveState.drawnDepositKey = walletPubkey;
    drawDepositCard($('depositQrCanvas'), walletPubkey);
  }

  const dryPass = Number(dry.simTxPassCount ?? 0);
  const dryFail = Number(dry.simTxFailCount ?? 0);
  const dryReconn = Number(dry.wsReconnects ?? 0);
  const step3Ready = Boolean(dry.qualifiedForLiveArm);
  setPill('step3Status', step3Ready ? '✓ 已达标' : `${dryPct.toFixed(0)}%`, step3Ready ? 'done' : (mode === 'DRY_RUN' ? 'active' : 'pending'));
  if ($('dryRunProgressBar')) $('dryRunProgressBar').style.width = `${dryPct.toFixed(1)}%`;
  if ($('dryRunMetrics')) {
    $('dryRunMetrics').textContent = `连续运行 ${uptimeH.toFixed(2)}h / 2.00h · 模拟 ${dryPass} 过 / ${dryFail} 败 · WS 重连 ${dryReconn}`;
  }

  setPill('step4Status', mode === 'LIVE' ? '● 实盘中' : '未武装', mode === 'LIVE' ? 'done' : 'pending');
  setPill('step5Status', ownerPhantom && locked ? '✓ 已锁定目标' : '待绑定', ownerPhantom && locked ? 'done' : 'pending');
}

function renderZoneA(statusResp, cfg) {
  const st = statusResp?.status || {};
  const nav = st.navBreakdown || {};
  const risk = st.riskStatus || {};
  const ws = st.wsStatus || {};
  const quota = st.rpcQuota || {};
  const caps = st.configSummary?.riskCaps || cfg?.riskCaps || {};

  const killSwitch = Boolean(risk.killSwitchActive ?? risk.killSwitchTriggered ?? risk.killSwitch);
  const mode = String(st.mode || 'PAUSED').toUpperCase();
  const mm = getModeMeta(mode, killSwitch);

  const topBadge = $('liveTopModeBadge');
  if (topBadge) {
    topBadge.textContent = mm.text;
    topBadge.className = `live-mode-badge mono ${mm.cls}`;
  }
  const chip = $('liveModeChip');
  if (chip) {
    chip.textContent = mm.text;
    chip.className = `live-mode-badge mono ${mm.cls}`;
  }

  const ksBanner = $('liveKillSwitchBanner');
  if (ksBanner) {
    ksBanner.hidden = !killSwitch;
    if (killSwitch && $('liveKillSwitchReason')) {
      $('liveKillSwitchReason').textContent = risk.killSwitchReason || st.lastError || '触发日内回撤或连续交易失败保护，已自动冻结新开仓。';
    }
  }

  // Card 1: NAV & Wallets
  const totalNav = Number(nav.totalNavSol ?? 0);
  if ($('liveTotalNav')) $('liveTotalNav').textContent = `${fmtSol(totalNav, 4)} SOL`;
  if ($('navNativeSol')) $('navNativeSol').textContent = fmtSol(nav.nativeSol ?? 0, 4);
  if ($('navWsol')) $('navWsol').textContent = fmtSol(nav.wsolSol ?? 0, 4);
  if ($('navLpSol')) $('navLpSol').textContent = fmtSol((Number(nav.positionsPrincipalSol ?? 0) + Number(nav.positionsUnclaimedFeeSol ?? 0)), 4);
  if ($('navRentSol')) $('navRentSol').textContent = fmtSol(nav.positionsRentSol ?? 0, 4);

  const walletPubkey = st.walletPubkey || cfg?.walletPubkey || '';
  if ($('liveHotWalletAddr')) $('liveHotWalletAddr').textContent = walletPubkey ? `热钱包: ${shortAddr(walletPubkey)}` : '热钱包: 未初始化';
  if ($('btnCopyHotWallet')) $('btnCopyHotWallet').hidden = !walletPubkey;

  const ownerPhantom = st.ownerPhantomPubkey || cfg?.ownerPhantomPubkey || '';
  const locked = Boolean(st.withdrawAddressLocked || cfg?.withdrawAddressLocked);
  const ownerBadge = $('liveOwnerPhantomBadge');
  if (ownerBadge) {
    ownerBadge.textContent = ownerPhantom
      ? `${locked ? '🔒 提现锁定至' : '👻 已连接'} ${shortAddr(ownerPhantom)}`
      : '🔓 未锁定提现地址';
    ownerBadge.classList.toggle('locked', Boolean(ownerPhantom && locked));
  }

  // Card 2: Drawdown & WS
  const ddPct = Math.max(0, Number(risk.dailyDrawdownPct ?? 0));
  const maxDdPct = Math.max(0.1, Number(risk.maxDailyDrawdownPct ?? caps.maxDailyDrawdownPct ?? risk.config?.maxDailyDrawdownPct ?? 3));
  const ddRatio = Math.min(100, (ddPct / maxDdPct) * 100);
  if ($('liveDrawdownText')) $('liveDrawdownText').textContent = `${ddPct.toFixed(2)}% / ${maxDdPct.toFixed(2)}%`;
  const ddBar = $('liveDrawdownBar');
  if (ddBar) {
    ddBar.style.width = `${ddRatio.toFixed(1)}%`;
    ddBar.className = `live-progress-fill ${ddRatio >= 80 ? 'coral' : ddRatio >= 50 ? 'gold' : 'cyan'}`;
  }
  const txFails = Number(risk.consecutiveTxFailures ?? 0);
  const maxTxFails = Number(risk.maxConsecutiveTxFailures ?? risk.config?.maxConsecutiveTxFailures ?? 3);
  if ($('liveTxFailures')) {
    $('liveTxFailures').textContent = `${txFails} / ${maxTxFails}${risk.txFailurePaused ? ' ⚠ 熔断暂停' : ''}`;
    $('liveTxFailures').style.color = risk.txFailurePaused ? 'var(--coral)' : '';
  }

  const wsConnected = Boolean(ws.connected || ws.state === 'CONNECTED');
  const wsIdleZeroPos = Boolean(statusResp?.daemonOnline) && !wsConnected && !ws.connecting && !risk.rpcDisconnectPaused && (!Array.isArray(ws.subscribedPools) || ws.subscribedPools.length === 0);
  const wsPill = $('liveWsState');
  if (wsPill) {
    wsPill.textContent = risk.rpcDisconnectPaused
      ? '⚠ RPC/WS 断连熔断'
      : (wsConnected ? 'CONNECTED · <1s 破位监听中' : (ws.connecting ? 'CONNECTING…' : (wsIdleZeroPos ? 'STANDBY · 0 持仓按需监听' : 'RECONNECTING / 离线')));
    wsPill.className = `ws-state-pill mono ${(wsConnected || wsIdleZeroPos) && !risk.rpcDisconnectPaused ? 'online' : 'offline'}`;
  }
  if ($('liveDaemonMeta')) {
    const online = Boolean(statusResp?.daemonOnline);
    const ageSec = st.updatedAtMs ? Math.max(0, Math.round((Date.now() - st.updatedAtMs) / 1000)) : null;
    $('liveDaemonMeta').textContent = online
      ? `在线 · PID ${st.daemonPid || '—'}${ageSec != null ? ` (${ageSec}s前)` : ''}`
      : '守护进程离线';
  }
  if ($('liveLastError')) {
    const breakerAlerts = [];
    if (risk.txFailurePaused) breakerAlerts.push('连续交易失败熔断暂停开仓');
    if (risk.rpcDisconnectPaused) breakerAlerts.push('RPC/WS 断连超时暂停开仓');
    $('liveLastError').textContent = st.lastError
      ? `最近异常: ${st.lastError}`
      : (breakerAlerts.length ? `⚠ ${breakerAlerts.join(' · ')}` : '系统心跳正常 · 0 阻断异常');
  }

  // Card 3: Real-Time ZAN Quota Monitor
  const callsPerMin = Number(quota.callsLast1m ?? 0);
  const creditsPerMin = Number(quota.creditsLast1m ?? 0);
  const dailyPct = Math.max(0, Math.min(100, Number(quota.dailyUsagePct ?? 0)));
  const monthlyPct = Math.max(0, Math.min(100, Number(quota.monthlyUsagePct ?? 0)));
  const p50 = quota.p50LatencyMs;
  const p95 = quota.p95LatencyMs;
  const rate429 = Number(quota.rateLimit429CountToday ?? 0);

  if ($('zanCallsPerMin')) $('zanCallsPerMin').textContent = `${fmtInt(callsPerMin)} /m`;
  if ($('zanCreditsPerMin')) $('zanCreditsPerMin').textContent = fmtInt(creditsPerMin);
  if ($('zanLatencyText')) $('zanLatencyText').textContent = `${p50 != null ? Math.round(p50) : '—'} / ${p95 != null ? Math.round(p95) : '—'} ms`;
  if ($('zan429Count')) {
    $('zan429Count').textContent = String(rate429);
    $('zan429Count').style.color = rate429 > 0 ? 'var(--coral)' : 'var(--cyan)';
  }
  const dBar = $('zanDailyBar');
  if (dBar) {
    dBar.style.width = `${dailyPct.toFixed(1)}%`;
    dBar.className = `live-progress-fill ${dailyPct >= 85 ? 'coral' : dailyPct >= 65 ? 'gold' : 'cyan'}`;
  }
  if ($('zanDailyText')) {
    const usedD = quota.creditsTodayUtc;
    const budgetD = quota.dailyCreditBudget;
    $('zanDailyText').textContent = usedD != null
      ? `${fmtInt(usedD)}${budgetD ? ` / ${fmtInt(budgetD)}` : ''} (${dailyPct.toFixed(1)}%)`
      : `${dailyPct.toFixed(1)}%`;
  }
  const mBar = $('zanMonthlyBar');
  if (mBar) {
    mBar.style.width = `${monthlyPct.toFixed(1)}%`;
    mBar.className = `live-progress-fill ${monthlyPct >= 85 ? 'coral' : monthlyPct >= 65 ? 'gold' : 'violet'}`;
  }
  if ($('zanMonthlyText')) {
    const usedM = quota.creditsMonthUtc;
    const limitM = quota.monthlyCreditLimit;
    $('zanMonthlyText').textContent = usedM != null
      ? `${fmtInt(usedM)}${limitM ? ` / ${fmtInt(limitM)}` : ''} (${monthlyPct.toFixed(1)}%)`
      : `${monthlyPct.toFixed(1)}%`;
  }

  const byMethod = quota.byMethod || {};
  const methods = [
    { key: 'getProgramAccounts', label: 'gPA', cls: 'm-gpa' },
    { key: 'getMultipleAccounts', label: 'multi', cls: 'm-multi' },
    { key: 'getTokenAccountsByOwner', label: 'token', cls: 'm-token' },
    { key: 'getAccountInfo', label: 'acct', cls: 'm-other' },
    { key: 'simulateTransaction', label: 'sim', cls: 'm-sim' },
    { key: 'sendTransaction', label: 'send', cls: 'm-send' },
    { key: 'other', label: 'other', cls: 'm-other' }
  ];
  const counts = methods.map(m => {
    const raw = byMethod[m.key] ?? 0;
    const val = typeof raw === 'object' ? Number(raw.credits ?? raw.calls ?? 0) : Number(raw || 0);
    return { ...m, val };
  });
  const sumM = counts.reduce((acc, c) => acc + c.val, 0);
  const mHost = $('zanMethodBar');
  if (mHost) {
    mHost.replaceChildren();
    if (sumM > 0) {
      for (const c of counts) {
        if (c.val <= 0) continue;
        const seg = document.createElement('div');
        seg.className = `zan-m-seg ${c.cls}`;
        seg.style.width = `${((c.val / sumM) * 100).toFixed(1)}%`;
        seg.title = `${c.label}: ${fmtInt(c.val)} (${((c.val / sumM) * 100).toFixed(1)}%)`;
        mHost.append(seg);
      }
    }
  }
  if ($('zanMethodLegend')) {
    $('zanMethodLegend').textContent = counts
      .map(c => `${c.label} ${sumM > 0 ? ((c.val / sumM) * 100).toFixed(0) : 0}%`)
      .join(' · ');
  }

  renderShadowToggle(Boolean(statusResp?.shadowArenaPaused));

  // Card 4: Controls & Withdraw Lock
  const activePosCount = (st.activePositions || []).length;
  if ($('liveRiskCapsSummary')) {
    $('liveRiskCapsSummary').textContent = `总上限 ${caps.maxTotalDeploySol ?? '—'} SOL · 单仓 ${caps.maxSolPerPosition ?? '—'} · 并发 ${caps.maxConcurrentPositions ?? '—'}`;
  }
  if ($('btnModeDryRun')) {
    $('btnModeDryRun').textContent = mode === 'LIVE' ? '⏸ 切回 DRY_RUN' : '▶️ 开启 DRY_RUN';
  }
  const canWithdraw = Boolean(ownerPhantom && locked && mode !== 'LIVE' && activePosCount === 0);
  const wBtn = $('btnWithdrawSol');
  if (wBtn) wBtn.disabled = !canWithdraw;
  if ($('btnStep5Withdraw')) $('btnStep5Withdraw').disabled = !canWithdraw;
  if ($('withdrawLockHint')) {
    $('withdrawLockHint').textContent = canWithdraw
      ? `✓ 可提现至锁定 Phantom (${shortAddr(ownerPhantom)})`
      : (!ownerPhantom || !locked
        ? '需先绑定并锁定 Phantom 主钱包'
        : (mode === 'LIVE' ? '请先切出 LIVE 模式再提现' : `当前仍有 ${activePosCount} 个活跃仓位，请先全平`));
  }
}

function renderZoneB(statusResp) {
  const positions = statusResp?.status?.activePositions || [];
  const host = $('livePositionsGrid');
  if ($('livePosCount')) $('livePosCount').textContent = `${positions.length} 活跃仓位`;
  if (!host) return;
  host.replaceChildren();
  if (!positions.length) {
    host.innerHTML = '<div class="live-empty-card mono">当前链上无活跃 PositionV2 仓位 · 等待 DRY_RUN / LIVE 引擎捕捉正 EV 池</div>';
    return;
  }
  for (const pos of positions) {
    const card = document.createElement('article');
    card.className = 'holo-panel live-pos-card';
    const lo = Number(pos.lowerBinId ?? 0);
    const hi = Number(pos.upperBinId ?? 0);
    const act = Number(pos.activeId ?? lo);
    const span = Math.max(1, hi - lo);
    const pct = Math.max(0, Math.min(100, ((act - lo) / span) * 100));
    const stopDistBins = act - lo;
    const inRange = act >= lo && act <= hi;
    const solAmt = Number(pos.amountY ?? 0);
    const tokAmt = Number(pos.amountX ?? 0);
    const feeY = Number(pos.feeY ?? 0);
    const feeX = Number(pos.feeX ?? 0);
    const rent = Number(pos.rentSol ?? 0.0574);
    const ev = pos.modelExpectedDailyEvPct != null ? Number(pos.modelExpectedDailyEvPct) : null;
    const posAddr = pos.address || pos.positionPubkey || '';
    const solscanUrl = posAddr
      ? `https://solscan.io/account/${encodeURIComponent(posAddr)}`
      : (pos.pool ? `https://solscan.io/account/${encodeURIComponent(pos.pool)}` : '#');

    card.innerHTML = `
      <div class="live-pos-head">
        <div>
          <strong>${esc(pos.pair || `${pos.symbolX || shortAddr(pos.mintX || pos.pool)}/SOL`)}</strong>
          <small class="mono">Pool ${esc(shortAddr(pos.pool))} · Pos ${esc(shortAddr(posAddr))}</small>
        </div>
        <span class="pod-status mono ${inRange ? '' : 'out'}">${inRange ? '● 区间收息中' : '⚡ 越界警戒'}</span>
      </div>
      <div class="pos-range-wrap mono">
        <div class="pos-range-labels">
          <span>止损下界 #${lo}</span>
          <span>Active #${act} (距下界 ${stopDistBins >= 0 ? '+' : ''}${stopDistBins} bin)</span>
          <span>上界 #${hi}</span>
        </div>
        <div class="pos-range-track">
          <div class="pos-range-fill" style="width:${pct.toFixed(1)}%"></div>
          <div class="pos-range-cursor" style="left:${pct.toFixed(1)}%"></div>
        </div>
      </div>
      <div class="pos-metrics-grid mono">
        <div><span>纯 SOL 库存</span><strong class="neon-cyan">${fmtSol(solAmt, 4)} SOL</strong></div>
        <div><span>Token X 库存</span><strong>${tokAmt.toFixed(2)}</strong></div>
        <div><span>未领手续费 Y/X</span><strong class="neon-gold">+${fmtSol(feeY, 5)} / ${feeX.toFixed(2)}</strong></div>
        <div><span>锁定租金 / 入口EV</span><strong>${fmtSol(rent, 4)} · ${ev != null ? `${ev.toFixed(2)}%/d` : '—'}</strong></div>
      </div>
      <div class="live-pos-foot mono">
        <span>策略: ${esc(pos.strategyLabel || pos.tier || 'Pure-SOL Bid')}</span>
        <a href="${esc(solscanUrl)}" target="_blank" rel="noopener noreferrer" class="solscan-link">Solscan 核验 ↗</a>
      </div>
    `;
    host.append(card);
  }
}

function renderZoneC(statusResp) {
  const funnel = statusResp?.status?.candidateFunnel || {};
  const stages = funnel.stages || {};
  if ($('liveFunnel1')) $('liveFunnel1').textContent = fmtInt(stages.apiScanned ?? 0);
  if ($('liveFunnel2')) $('liveFunnel2').textContent = fmtInt(stages.tierAdmitted ?? 0);
  if ($('liveFunnel3')) $('liveFunnel3').textContent = fmtInt(stages.probed ?? stages.onchainProbed ?? 0);
  if ($('liveFunnel4')) $('liveFunnel4').textContent = fmtInt(stages.seriesReady ?? 0);
  if ($('liveFunnel5')) $('liveFunnel5').textContent = fmtInt(stages.positiveEv ?? 0);

  const tbody = $('liveCandidateRows');
  if (!tbody) return;
  const rows = (funnel.topCandidates || funnel.candidates || []).slice(0, 12);
  tbody.replaceChildren();
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-dim);padding:20px">暂无候选池诊断记录（等待下一轮主网直采）</td></tr>';
    return;
  }
  for (const c of rows) {
    const tr = document.createElement('tr');
    const warmN = Number(c.samples ?? 0);
    const warmReq = Number(c.minSamples ?? 9);
    const vr4 = c.vr4 != null ? Number(c.vr4).toFixed(3) : '—';
    const pathEff = c.efficiency != null ? Number(c.efficiency).toFixed(3) : '—';
    const toxic = c.toxicMarkoutBps != null ? `${Number(c.toxicMarkoutBps).toFixed(1)} bps` : '—';
    const netEvVal = c.netEvDailyPct != null ? Number(c.netEvDailyPct) : null;
    const netEv = netEvVal != null ? `${netEvVal >= 0 ? '+' : ''}${netEvVal.toFixed(2)}%/d` : '—';
    const passed = c.status === 'OPEN_SIGNAL' || c.status === 'ACTIVE';
    const reason = c.rejectReasonZh || (passed ? '✓ 门禁全通 · 准备建仓' : '评估中');
    tr.innerHTML = `
      <td><strong>${esc(c.pair || `${shortAddr(c.pool)}/SOL`)}</strong> <span class="tier-chip">${esc(c.tier || 'STD')}</span></td>
      <td><span class="${warmN >= warmReq ? 'neon-cyan' : ''}">${warmN}/${warmReq}</span></td>
      <td>${esc(vr4)}</td>
      <td>${esc(pathEff)}</td>
      <td>${esc(toxic)}</td>
      <td style="color:${(netEvVal ?? 0) > 0 ? 'var(--cyan)' : 'var(--coral)'}"><b>${esc(netEv)}</b></td>
      <td style="color:${passed ? 'var(--cyan)' : 'var(--text-sec)'};max-width:300px;overflow:hidden;text-overflow:ellipsis" title="${esc(reason)}">${esc(reason)}</td>
    `;
    tbody.append(tr);
  }
}

function renderZoneD(ledgerResp) {
  const sum = ledgerResp?.summary || {};
  const pnl = Number(sum.realizedPnlSol ?? 0);
  if ($('ledgerTotalPnl')) {
    $('ledgerTotalPnl').textContent = `${pnl >= 0 ? '+' : ''}${fmtSol(pnl, 4)} SOL`;
    $('ledgerTotalPnl').style.color = pnl >= 0 ? 'var(--cyan)' : 'var(--coral)';
  }
  if ($('ledgerTotalRent')) $('ledgerTotalRent').textContent = `${fmtSol(sum.totalRentRecoveredSol ?? 0, 4)} SOL`;
  if ($('ledgerTotalGas')) $('ledgerTotalGas').textContent = `${fmtSol(sum.totalGasSol ?? 0, 5)} SOL`;
  if ($('ledgerTotalTrades')) $('ledgerTotalTrades').textContent = fmtInt(sum.totalTrades ?? (ledgerResp?.records?.length || 0));

  const tbody = $('liveLedgerRows');
  if (!tbody) return;
  const records = ledgerResp?.records || [];
  tbody.replaceChildren();
  if (!records.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-dim);padding:20px">暂无链上实盘成交记录</td></tr>';
    return;
  }
  for (const r of records) {
    const tr = document.createElement('tr');
    const ts = r.timestamp || r.ts || r.at;
    const timeStr = ts ? new Date(ts).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
    const hasRealizedPnl = r.realizedPnlSol != null && Number.isFinite(Number(r.realizedPnlSol));
    const rPnl = hasRealizedPnl ? Number(r.realizedPnlSol) : null;
    const pnlHtml = hasRealizedPnl
      ? `<b style="color:${rPnl >= 0 ? 'var(--cyan)' : 'var(--coral)'}">${rPnl >= 0 ? '+' : ''}${fmtSol(rPnl, 4)} SOL</b>`
      : '—';
    const expEv = r.modelExpectedDailyEvPct != null ? `${Number(r.modelExpectedDailyEvPct).toFixed(2)}%/d` : '—';
    const slip = r.slippageBps != null ? `${Number(r.slippageBps).toFixed(1)} bps` : '—';
    const gas = r.gasSol != null ? `${fmtSol(r.gasSol, 5)} SOL` : '—';
    const rent = r.rentRecoveredSol != null ? `+${fmtSol(r.rentRecoveredSol, 4)}` : '—';
    const sig = r.signature || '';
    const linkHtml = sig
      ? `<a href="https://solscan.io/tx/${encodeURIComponent(sig)}" target="_blank" rel="noopener noreferrer" class="solscan-link">${esc(shortAddr(sig))} ↗</a>`
      : '—';
    tr.innerHTML = `
      <td>${esc(timeStr)}</td>
      <td><span class="event-pill">${esc((r.event || r.type || 'TRADE') + (r.dryRun === true ? ' [DRY]' : ''))}</span></td>
      <td>${esc(r.pair || shortAddr(r.pool))}</td>
      <td>${esc(expEv)} / ${pnlHtml}</td>
      <td>${esc(slip)}</td>
      <td>${esc(gas)}</td>
      <td>${esc(rent)}</td>
      <td>${linkHtml}</td>
    `;
    tbody.append(tr);
  }
}

async function fetchStatus({ silentAuth = true } = {}) {
  try {
    const resp = await liveReq('./api/live/status', { method: 'GET' }, { silentAuth });
    liveState.authorized = true;
    updateAuthButton();
    liveState.statusResp = resp;
    renderOnboarding(resp, liveState.config);
    renderZoneA(resp, liveState.config);
    renderZoneB(resp);
    renderZoneC(resp);
  } catch (err) {
    if (err.status !== 401) {
      // Keep UI responsive even if daemon is not started yet
    }
  }
}

async function fetchLedger() {
  try {
    const resp = await liveReq('./api/live/ledger?limit=100', { method: 'GET' }, { silentAuth: true });
    liveState.ledgerResp = resp;
    renderZoneD(resp);
  } catch {}
}

const SHADOW_ARM_LABELS = {
  CALIBRATED_GATE: { tag: 'EXP', desc: '校准入场门禁 (30s / κ≤1.35 / W≥3%)' },
  ASYMMETRIC_EXIT: { tag: 'EXP', desc: '门禁 + 25bps滞回止盈 + 75%软早停' },
  WATERFILL_SHAPE: { tag: 'EXP', desc: '非对称退出 + 底部22%降权逆深度注水' },
  FAST_EXIT_2S_PROXY: { tag: 'EXP', desc: '非对称退出 + 2s低延迟代理 (5bps滑点)' },
  HIGH_UTIL_POSITIVE_EV: { tag: '★EXP', desc: '正EV高利用率 (动态配仓0.5-2SOL + 4格贴价重挂)' },
  TREATMENT_DD90EB3: { tag: 'BASE', desc: '原版 dd90eb3 基线对照' },
  CONTROL_PRE_DD90EB3: { tag: 'BASE', desc: '旧版预 dd90eb3 对照 (含WBTC)' }
};

function renderShadowExperiments(resp) {
  const tbody = $('shadowExpRows');
  const metaEl = $('shadowExpMeta');
  const sumBar = $('shadowExpSummaryBar');
  if (!tbody) return;
  const exp = resp?.suites?.shadowExp;
  const ab = resp?.suites?.shadowAb;
  const allArms = [
    ...(exp?.available ? exp.arms : []),
    ...(ab?.available ? ab.arms : [])
  ];
  const filter = liveState.shadowExpFilter || 'all';
  const rows = filter === 'all' ? allArms : allArms.filter(a => a.suite === filter);

  if (metaEl) {
    const parts = [];
    if (exp?.available) parts.push(`正EV 5臂: 已运行 ${Number(exp.elapsedHours || 0).toFixed(1)}h (tick #${exp.arms?.[0]?.tick ?? 0})`);
    if (ab?.available) parts.push(`原版 A/B: 已运行 ${Number(ab.elapsedHours || 0).toFixed(1)}h (tick #${ab.arms?.[0]?.tick ?? 0})`);
    metaEl.textContent = parts.length
      ? `${parts.join(' · ')} · 纯现货只读零交易`
      : '尚未检测到后台影子实验数据（data/shadow-exp 或 data/shadow-ab）';
  }

  if (sumBar) {
    const pills = [];
    if (exp?.available) {
      const bestExp = [...exp.arms].sort((a, b) => (b.totalPnlSol ?? 0) - (a.totalPnlSol ?? 0))[0];
      if (bestExp) {
        const cls = bestExp.totalPnlSol >= 0 ? 'neon-cyan' : 'neon-coral';
        pills.push(`<span>5臂领跑 <b class="${cls}">${esc(bestExp.name)}</b> (${bestExp.totalPnlSol >= 0 ? '+' : ''}${fmtSol(bestExp.totalPnlSol, 5)} SOL · 实时部署 ${fmtPct(bestExp.liveUtilPct, 1)})</span>`);
      }
    }
    if (ab?.available && ab.pairedDailyDiff?.days > 0) {
      const pd = ab.pairedDailyDiff;
      const ci = pd.ci95DiffSol ? `[${pd.ci95DiffSol[0].toFixed(4)}, ${pd.ci95DiffSol[1].toFixed(4)}]` : '需≥2天';
      pills.push(`<span>A/B 配对日差 (${pd.days}d): <b>${pd.meanDiffSol >= 0 ? '+' : ''}${fmtSol(pd.meanDiffSol, 5)} SOL/d</b> CI ${ci}</span>`);
    }
    sumBar.innerHTML = pills.join('');
    sumBar.hidden = pills.length === 0;
  }

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-dim);padding:20px">暂无匹配的影子实验臂数据</td></tr>';
    return;
  }

  tbody.innerHTML = rows.map(arm => {
    const info = SHADOW_ARM_LABELS[arm.name] || { tag: arm.suite === 'shadow-exp' ? 'EXP' : 'BASE', desc: arm.suite };
    const r = arm.report || {};
    const n = Number(r.n) || 0;
    const navCls = arm.totalPnlSol > 1e-6 ? 'neon-cyan' : (arm.totalPnlSol < -1e-6 ? 'neon-coral' : '');
    const realPnl = Number(r.pnlSol) || 0;
    const realCls = n > 0 ? (realPnl > 0 ? 'neon-cyan' : (realPnl < 0 ? 'neon-coral' : '')) : '';
    const openPairs = (arm.openPositions || []).map(p => esc(String(p.pair || '').replace('/SOL', ''))).filter(Boolean).join(', ');
    const pauseBadge = arm.globalPauseRemainingMin > 0
      ? ` <span class="se-chip warn">冷却 ${arm.globalPauseRemainingMin}m</span>`
      : '';
    const staleBadge = arm.staleSec != null && arm.staleSec > 120
      ? ` <span class="se-chip warn">延迟 ${arm.staleSec}s</span>`
      : '';
    const tagCls = info.tag.includes('★') ? 'se-chip star' : (info.tag === 'EXP' ? 'se-chip exp' : 'se-chip base');
    const tripsPerDayStr = r.tripsPerDay != null ? `${Number(r.tripsPerDay).toFixed(1)}/d` : '—';
    const ratioStr = n > 0 ? `收${r.harvestCount ?? 0}/损${r.stopLossCount ?? 0}` : '预热中';
    const pctDayStr = r.pctPerDay != null ? `${r.pctPerDay >= 0 ? '+' : ''}${Number(r.pctPerDay).toFixed(2)}%/d` : '—';
    const meanStr = r.meanBps != null ? `${r.meanBps >= 0 ? '+' : ''}${Number(r.meanBps).toFixed(1)} bps` : '—';
    const ciStr = Array.isArray(r.ci95Bps) ? `[${r.ci95Bps[0].toFixed(0)}, ${r.ci95Bps[1].toFixed(0)}]` : (n > 0 ? 'n=1' : '—');
    const histUtil = r.utilizationPct != null ? `${Number(r.utilizationPct).toFixed(1)}%` : '—';
    const inRangeStr = r.inRangeShare != null ? `${(Number(r.inRangeShare) * 100).toFixed(1)}%` : '—';
    const feeStr = n > 0 ? `+${fmtSol(r.feeSol, 5)}` : '0.00000';
    const swapStr = n > 0 ? fmtSol(r.swapCostSol, 5) : '0.00000';
    return `<tr>
      <td>
        <div class="se-arm-head"><span class="${tagCls}">${esc(info.tag)}</span><strong>${esc(arm.name)}</strong>${staleBadge}</div>
        <small class="se-arm-desc">${esc(info.desc)}</small>
      </td>
      <td>
        <strong class="${navCls}">${fmtSol(arm.navSol, 4)} SOL</strong>
        <div><small class="${navCls}">${arm.totalPnlSol >= 0 ? '+' : ''}${fmtSol(arm.totalPnlSol, 5)} (${arm.totalPnlPct >= 0 ? '+' : ''}${fmtPct(arm.totalPnlPct, 2)})</small></div>
      </td>
      <td>
        <strong>${arm.openPositionsCount} 仓 · ${fmtSol(arm.deployedSol, 2)} SOL (${fmtPct(arm.liveUtilPct, 0)})</strong>${pauseBadge}
        <div><small>${openPairs || '空仓观察中'}</small></div>
      </td>
      <td>
        <strong>${n} 笔</strong> <small>(${tripsPerDayStr})</small>
        <div><small>${ratioStr} · 开${arm.stats?.opens ?? 0}</small></div>
      </td>
      <td>
        <strong class="${realCls}">${n > 0 ? `${realPnl >= 0 ? '+' : ''}${fmtSol(realPnl, 5)} SOL` : '—'}</strong>
        <div><small class="${realCls}">${pctDayStr}</small></div>
      </td>
      <td>
        <strong class="${realCls}">${meanStr}</strong>
        <div><small>CI ${ciStr}</small></div>
      </td>
      <td>
        <strong>${histUtil}</strong>
        <div><small>在位 ${inRangeStr}</small></div>
      </td>
      <td>
        <span class="neon-gold">${feeStr}</span>
        <div><small>滑点 ${swapStr}</small></div>
      </td>
    </tr>`;
  }).join('');
}

async function fetchShadowExperiments() {
  try {
    const resp = await liveReq('./api/live/shadow-experiments', { method: 'GET' }, { silentAuth: true });
    liveState.shadowExpResp = resp;
    renderShadowExperiments(resp);
  } catch {}
}

async function fetchConfig({ populateDrawer = false, silentAuth = false } = {}) {
  const resp = await liveReq('./api/live/config', { method: 'GET' }, { silentAuth });
  liveState.config = resp.config || resp;
  if (populateDrawer) populateConfigDrawer(liveState.config);
  if (liveState.statusResp) {
    renderOnboarding(liveState.statusResp, liveState.config);
    renderZoneA(liveState.statusResp, liveState.config);
  }
  return liveState.config;
}

function populateConfigDrawer(cfg) {
  if (!cfg) return;
  if ($('cfgRpcStatus')) {
    const hasRpc = Boolean(cfg.rpcConfigured ?? cfg.hasRpcUrl);
    const hasWs = Boolean(cfg.wsConfigured ?? cfg.wsUrlMasked);
    $('cfgRpcStatus').textContent = hasRpc
      ? `✓ 已配置 RPC: ${cfg.rpcUrlMasked || cfg.rpcHost || '***'} · WS: ${hasWs ? (cfg.wsUrlMasked || '已配置') : '自动推导'}`
      : '尚未配置 ZAN RPC 节点';
  }
  if ($('cfgRpcUrl')) {
    $('cfgRpcUrl').value = '';
    $('cfgRpcUrl').placeholder = cfg.rpcUrlMasked ? `已保存: ${cfg.rpcUrlMasked}（留空保留）` : 'https://api.zan.top/node/v1/solana/mainnet/<KEY>';
  }
  if ($('cfgWsUrl')) {
    $('cfgWsUrl').value = '';
    $('cfgWsUrl').placeholder = cfg.wsUrlMasked ? `已保存: ${cfg.wsUrlMasked}（留空保留）` : '留空自动按 HTTP 推导 /node/ws/v1/';
  }
  if ($('cfgWsDerivedHint')) $('cfgWsDerivedHint').textContent = '';
  const zq = cfg.zanQuotaConfig || {};
  if ($('cfgMonthlyCreditLimit')) $('cfgMonthlyCreditLimit').value = zq.monthlyCreditLimit ?? 50000000;
  if ($('cfgDailyCreditBudget')) $('cfgDailyCreditBudget').value = zq.dailyCreditBudget ?? 1600000;
  if ($('cfgPauseShadowWhenLive')) $('cfgPauseShadowWhenLive').checked = cfg.pauseShadowArenaWhenLiveRunning !== false;
  if ($('cfgMaxCandidatesIdle')) $('cfgMaxCandidatesIdle').value = cfg.maxCandidatesWhenIdle ?? 6;
  const rc = cfg.riskCaps || {};
  if ($('cfgMaxTotalDeploy')) $('cfgMaxTotalDeploy').value = rc.maxTotalDeploySol ?? 1.0;
  if ($('cfgMaxSolPerPos')) $('cfgMaxSolPerPos').value = rc.maxSolPerPosition ?? 0.5;
  if ($('cfgMaxConcurrentPos')) $('cfgMaxConcurrentPos').value = rc.maxConcurrentPositions ?? 2;
  if ($('cfgMaxDailyDrawdown')) $('cfgMaxDailyDrawdown').value = rc.maxDailyDrawdownPct ?? 3.0;
  if ($('cfgJupiterBase')) $('cfgJupiterBase').value = cfg.jupiterApiBase || 'https://lite-api.jup.ag/swap/v1';
  if ($('cfgJupiterKey')) {
    $('cfgJupiterKey').value = '';
    $('cfgJupiterKey').placeholder = cfg.hasJupiterApiKey ? '已保存（留空保留）' : '可选输入 Jupiter API Key';
  }
  if ($('cfgTgToken')) {
    $('cfgTgToken').value = '';
    $('cfgTgToken').placeholder = cfg.hasTelegramBotToken ? '已保存（留空保留）' : '输入 Telegram Bot Token';
  }
  if ($('cfgTgChatId')) $('cfgTgChatId').value = cfg.telegramChatId || '';
}

async function openConfigDrawer() {
  const drawer = $('liveConfigDrawer');
  if (!drawer) return;
  drawer.hidden = false;
  if ($('cfgRpcTestResult')) $('cfgRpcTestResult').textContent = '';
  if ($('cfgTgTestResult')) $('cfgTgTestResult').textContent = '';
  try {
    await fetchConfig({ populateDrawer: true, silentAuth: false });
  } catch (err) {
    if (err.status !== 401) showToast(`读取配置失败: ${err.message}`, 'error');
  }
}

function closeConfigDrawer() {
  const drawer = $('liveConfigDrawer');
  if (drawer) drawer.hidden = true;
}

async function saveConfigFromDrawer() {
  const btn = $('btnSaveConfig');
  if (btn) btn.disabled = true;
  try {
    const body = {
      pauseShadowArenaWhenLiveRunning: Boolean($('cfgPauseShadowWhenLive')?.checked),
      maxCandidatesWhenIdle: Number($('cfgMaxCandidatesIdle')?.value || 6),
      riskCaps: {
        maxTotalDeploySol: Number($('cfgMaxTotalDeploy')?.value || 1),
        maxSolPerPosition: Number($('cfgMaxSolPerPos')?.value || 0.5),
        maxConcurrentPositions: Number($('cfgMaxConcurrentPos')?.value || 2),
        maxDailyDrawdownPct: Number($('cfgMaxDailyDrawdown')?.value || 3)
      },
      zanQuotaConfig: {
        monthlyCreditLimit: Number($('cfgMonthlyCreditLimit')?.value || 50000000),
        dailyCreditBudget: Number($('cfgDailyCreditBudget')?.value || 1600000)
      },
      jupiterApiBase: String($('cfgJupiterBase')?.value || '').trim(),
      telegramChatId: String($('cfgTgChatId')?.value || '').trim()
    };
    const rpcUrl = String($('cfgRpcUrl')?.value || '').trim();
    const wsUrl = String($('cfgWsUrl')?.value || '').trim();
    const jupKey = String($('cfgJupiterKey')?.value || '').trim();
    const tgTok = String($('cfgTgToken')?.value || '').trim();
    if (rpcUrl) body.rpcUrl = rpcUrl;
    if (wsUrl) body.wsUrl = wsUrl;
    if (jupKey) body.jupiterApiKey = jupKey;
    if (tgTok) body.telegramBotToken = tgTok;

    const res = await liveReq('./api/live/config', { method: 'PUT', body: JSON.stringify(body) });
    liveState.config = res.config || liveState.config;
    populateConfigDrawer(liveState.config);
    renderShadowToggle(Boolean(res.shadowArenaPaused));
    showToast(`配置已保存${res.daemonReloaded ? '并热重载守护进程' : ''}`, 'success');
    await fetchStatus({ silentAuth: true });
    closeConfigDrawer();
  } catch (err) {
    if (err.status !== 401) showToast(`保存配置失败: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testZanRpc() {
  const out = $('cfgRpcTestResult');
  const btn = $('btnTestRpc');
  if (btn) btn.disabled = true;
  if (out) out.textContent = '正在实测 HTTP / gPA / WS 三项延迟…';
  try {
    const body = {};
    const rpcUrl = String($('cfgRpcUrl')?.value || '').trim();
    const wsUrl = String($('cfgWsUrl')?.value || '').trim();
    if (rpcUrl) body.rpcUrl = rpcUrl;
    if (wsUrl) body.wsUrl = wsUrl;
    const res = await liveReq('./api/live/test-rpc', { method: 'POST', body: JSON.stringify(body) });
    const allOk = Boolean(res.httpOk && res.gpaOk && res.wsOk);
    liveState.lastRpcTestOk = allOk;
    const probeLabel = res.gpaMode === 'TRACKED_MULTIGET' ? '链上直读' : 'gPA';
    if (out) {
      out.className = `cfg-test-result mono ${allOk ? 'ok' : 'fail'}`;
      out.textContent = `HTTP ${res.httpOk ? '✓' : '✕'} ${res.httpLatencyMs ?? '—'}ms (Slot ${res.slot ?? '—'}) · ${probeLabel} ${res.gpaOk ? '✓' : '✕'} ${res.gpaLatencyMs ?? '—'}ms · WS ${res.wsOk ? '✓' : '✕'} ${res.wsLatencyMs ?? '—'}ms${res.errors?.length ? ' · ' + res.errors.join('; ') : ''}`;
    }
    showToast(allOk ? 'ZAN HTTP + gPA + WS 三项实测全部通过' : 'ZAN RPC 实测存在异常，请查看详情', allOk ? 'success' : 'warn');
  } catch (err) {
    const res = err.payload || null;
    liveState.lastRpcTestOk = false;
    if (out) {
      out.className = 'cfg-test-result mono fail';
      if (res && ('httpOk' in res || 'wsOk' in res)) {
        out.textContent = `HTTP ${res.httpOk ? '✓' : '✕'} ${res.httpLatencyMs ?? '—'}ms (Slot ${res.slot ?? '—'}) · gPA ${res.gpaOk ? '✓' : '✕'} ${res.gpaLatencyMs ?? '—'}ms · WS ${res.wsOk ? '✓' : '✕'} ${res.wsLatencyMs ?? '—'}ms${res.errors?.length ? ' · ' + res.errors.join('; ') : ''}`;
      } else {
        out.textContent = `实测失败: ${err.message}`;
      }
    }
    showToast('ZAN RPC 实测失败，请查看详情', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testTelegramAlert() {
  const out = $('cfgTgTestResult');
  const btn = $('btnTestTelegram');
  if (btn) btn.disabled = true;
  if (out) out.textContent = '正在发送测试告警…';
  try {
    const body = {};
    const tok = String($('cfgTgToken')?.value || '').trim();
    const cid = String($('cfgTgChatId')?.value || '').trim();
    if (tok) body.telegramBotToken = tok;
    if (cid) body.telegramChatId = cid;
    const res = await liveReq('./api/live/test-telegram', { method: 'POST', body: JSON.stringify(body) });
    if (out) {
      out.className = `cfg-test-result mono ${res.sent ? 'ok' : 'fail'}`;
      out.textContent = res.sent ? '✓ 测试告警已发送至 Telegram' : `✕ 发送失败: ${res.error || '未知错误'}`;
    }
    showToast(res.sent ? 'Telegram 测试告警发送成功' : `Telegram 测试失败: ${res.error || ''}`, res.sent ? 'success' : 'error');
  } catch (err) {
    const errMsg = err.payload?.error || err.message;
    if (out) {
      out.className = 'cfg-test-result mono fail';
      out.textContent = `✕ 发送失败: ${errMsg}`;
    }
    showToast(`Telegram 测试失败: ${errMsg}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function initHotWallet() {
  const btn = $('btnInitHotWallet');
  if (btn) btn.disabled = true;
  try {
    const res = await liveReq('./api/live/wallet/init', { method: 'POST', body: JSON.stringify({}) });
    showToast(`VPS 隔离热钱包已生成: ${shortAddr(res.walletPubkey)}`, 'success');
    await Promise.all([fetchStatus({ silentAuth: true }), fetchConfig({ silentAuth: true }).catch(() => {})]);
  } catch (err) {
    if (err.status === 409) {
      showToast('VPS 托管热钱包已存在（无需重复生成）', 'info');
      await fetchStatus({ silentAuth: true });
    } else if (err.status !== 401) {
      showToast(`生成热钱包失败: ${err.message}`, 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function bindPhantomOwner() {
  const provider = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
  if (!provider) {
    showToast('未检测到 Phantom 钱包插件，请安装 Phantom 浏览器扩展后重试', 'warn');
    return;
  }
  const btn = $('btnPhantomBind');
  if (btn) btn.disabled = true;
  try {
    const conn = await provider.connect();
    const ownerPhantomPubkey = conn?.publicKey?.toString?.() || provider.publicKey?.toString?.();
    if (!ownerPhantomPubkey) throw new Error('未能获取 Phantom 公钥');
    const chRes = await liveReq('./api/live/wallet/phantom-challenge', {
      method: 'POST',
      body: JSON.stringify({ ownerPhantomPubkey, action: 'BIND_OWNER' })
    });
    const ch = chRes.challenge;
    if (!ch?.message || !ch?.nonce) throw new Error('服务端未返回有效签名挑战');
    const encoded = new TextEncoder().encode(ch.message);
    const signed = await provider.signMessage(encoded, 'utf8');
    const sigBytes = signed?.signature || signed;
    const signature = encodeBase58(sigBytes);
    const bindRes = await liveReq('./api/live/wallet/phantom-bind', {
      method: 'POST',
      body: JSON.stringify({
        ownerPhantomPubkey,
        nonce: ch.nonce,
        message: ch.message,
        signature,
        lock: true
      })
    });
    showToast(`Phantom 主钱包已绑定并锁定唯一提现地址: ${shortAddr(bindRes.ownerPhantomPubkey || ownerPhantomPubkey)}`, 'success');
    await Promise.all([fetchStatus({ silentAuth: true }), fetchConfig({ silentAuth: true }).catch(() => {})]);
  } catch (err) {
    if (err.status !== 401) showToast(`Phantom 绑定失败: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openConfirmModal({ title, submitText = '确认执行', submitTone = 'gold', bodyHtml, onSubmit }) {
  const modal = $('liveConfirmModal');
  if (!modal) return;
  $('confirmModalTitle').textContent = title;
  $('confirmModalBody').innerHTML = bodyHtml;
  const errEl = $('confirmModalError');
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = '';
  }
  const btn = $('btnSubmitConfirmModal');
  if (btn) {
    btn.textContent = submitText;
    btn.className = `btn-live-action ${submitTone}`;
    btn.disabled = false;
  }
  liveState.confirmHandler = onSubmit;
  modal.hidden = false;
}

function closeConfirmModal() {
  const modal = $('liveConfirmModal');
  if (modal) modal.hidden = true;
  liveState.confirmHandler = null;
}

async function setExecutorMode(mode) {
  if (mode === 'LIVE') {
    const caps = liveState.statusResp?.status?.configSummary?.riskCaps || liveState.config?.riskCaps || {};
    openConfirmModal({
      title: '🚀 二次确认：武装开启 LIVE 实盘广播',
      submitText: '武装开启 LIVE 实盘',
      submitTone: 'gold',
      bodyHtml: `
        <p class="modal-desc">即将切换到 <b>LIVE 实盘模式</b>（真实签名并广播 Solana 主网交易）。请核对当前风控硬上限：</p>
        <div class="modal-preview-box mono">
          <div>总投入上限: <b>${esc(caps.maxTotalDeploySol ?? '—')} SOL</b></div>
          <div>单仓上限: <b>${esc(caps.maxSolPerPosition ?? '—')} SOL</b></div>
          <div>最大并发仓位: <b>${esc(caps.maxConcurrentPositions ?? '—')}</b></div>
          <div>日内回撤熔断: <b>${esc(caps.maxDailyDrawdownPct ?? '—')}%</b></div>
        </div>
        <label class="cfg-field">
          <span>请输入 <code>ARM LIVE SOL</code> 以确认开启实盘</span>
          <input type="text" id="cmPhraseInput" autocomplete="off" placeholder="ARM LIVE SOL">
        </label>
      `,
      onSubmit: async () => {
        const phrase = String($('cmPhraseInput')?.value || '').trim();
        if (phrase !== 'ARM LIVE SOL') throw new Error('请输入精确确认口令：ARM LIVE SOL');
        const res = await liveReq('./api/live/mode', {
          method: 'POST',
          body: JSON.stringify({ mode: 'LIVE', confirmPhrase: phrase })
        });
        renderShadowToggle(Boolean(res.shadowArenaPaused));
        showToast('LIVE 实盘模式已武装开启', 'success');
        await fetchStatus({ silentAuth: true });
      }
    });
    return;
  }
  try {
    const res = await liveReq('./api/live/mode', {
      method: 'POST',
      body: JSON.stringify({ mode })
    });
    renderShadowToggle(Boolean(res.shadowArenaPaused));
    showToast(`模式已切换为 ${res.mode || mode}`, 'success');
    await fetchStatus({ silentAuth: true });
  } catch (err) {
    if (err.status !== 401) showToast(`切换模式失败: ${err.message}`, 'error');
  }
}

async function openEmergencyFlattenModal() {
  openConfirmModal({
    title: '🚨 一键紧急全平 (Emergency Flatten)',
    submitText: '确认执行全平 (FLATTEN ALL)',
    submitTone: 'coral',
    bodyHtml: '<div id="flattenPreviewBox" class="modal-preview-box mono">正在执行 execute:false 链上预演，计算待平仓位与 Jupiter 换回 SOL 路由…</div><label class="cfg-field"><span>输入 <code>FLATTEN ALL</code> 执行真实全平</span><input type="text" id="cmPhraseInput" autocomplete="off" placeholder="FLATTEN ALL"></label><label class="cfg-field"><span>原因备注（可选）</span><input type="text" id="cmReasonInput" autocomplete="off" placeholder="例如：市场剧烈波动主动清仓"></label>',
    onSubmit: async () => {
      const phrase = String($('cmPhraseInput')?.value || '').trim();
      const reason = String($('cmReasonInput')?.value || '').trim();
      if (phrase !== 'FLATTEN ALL') throw new Error('请输入精确确认口令：FLATTEN ALL');
      try {
        const res = await liveReq('./api/live/emergency-flatten', {
          method: 'POST',
          body: JSON.stringify({ execute: true, confirmPhrase: phrase, reason: reason || 'operator_ui_flatten' })
        });
        if (res.result?.allFlattenedOk === false) {
          const box = $('flattenPreviewBox');
          if (box) {
            const s = res.result.summary || {};
            box.innerHTML = `<div style="color:var(--coral)"><b>✕ 紧急全平部分失败 (allFlattenedOk: false)</b></div><div>仓位: ${s.positionsSucceeded ?? 0}/${s.positionsDiscovered ?? 0} · 代币清仓: ${s.tokensLiquidated ?? 0}/${s.tokensDiscoveredToLiquidate ?? 0}</div>`;
          }
          showToast('紧急全平部分失败，请核查链上持仓与回执', 'error');
          await Promise.all([fetchStatus({ silentAuth: true }), fetchLedger()]);
          throw new Error('EMERGENCY_FLATTEN_INCOMPLETE');
        }
        showToast('紧急全平指令已全部执行完成', 'success');
        await Promise.all([fetchStatus({ silentAuth: true }), fetchLedger()]);
      } catch (err) {
        const partial = err.payload?.result;
        if (partial) {
          const box = $('flattenPreviewBox');
          if (box) {
            const s = partial.summary || {};
            box.innerHTML = `<div style="color:var(--coral)"><b>✕ 紧急全平未完全成功 (${esc(err.message)})</b></div><div>仓位: ${s.positionsSucceeded ?? 0}/${s.positionsDiscovered ?? 0} · 代币清仓: ${s.tokensLiquidated ?? 0}/${s.tokensDiscoveredToLiquidate ?? 0}</div>`;
          }
          showToast(`紧急全平未完全成功: ${err.message}`, 'error');
          await Promise.all([fetchStatus({ silentAuth: true }), fetchLedger()]);
        }
        throw err;
      }
    }
  });
  try {
    const pre = await liveReq('./api/live/emergency-flatten', {
      method: 'POST',
      body: JSON.stringify({ execute: false })
    });
    const r = pre.result || pre;
    const box = $('flattenPreviewBox');
    if (box) {
      const posCount = r.summary?.positionsDiscovered ?? 0;
      const tokCount = r.summary?.tokensDiscoveredToLiquidate ?? 0;
      const estSol = r.finalNavSol ?? r.initialNavSol ?? 0;
      const skippedCount = Array.isArray(r.summary?.skippedUnroutableTokens) ? r.summary.skippedUnroutableTokens.length : 0;
      box.innerHTML = `
        <div><b>预演结果 (execute: false)</b></div>
        <div>待平 PositionV2 仓位: <b>${posCount} 个</b></div>
        <div>待清 Token X 资产: <b>${tokCount} 项</b>${skippedCount > 0 ? ` (跳过不可路由尘埃 ${skippedCount} 项)` : ''}</div>
        <div>预计回收纯 SOL 净值: <b class="neon-cyan">${fmtSol(estSol, 4)} SOL</b></div>
      `;
    }
  } catch (err) {
    const box = $('flattenPreviewBox');
    if (box) box.textContent = `预演失败: ${err.message}`;
  }
}

async function openWithdrawModal() {
  const st = liveState.statusResp?.status || {};
  const dest = st.ownerPhantomPubkey || liveState.config?.ownerPhantomPubkey || '';
  if (!dest) {
    showToast('请先绑定并锁定 Phantom 主钱包', 'warn');
    return;
  }
  const suffix6 = dest.slice(-6);
  const nav = st.navBreakdown || {};
  const liquidTotal = Number(nav.spendableLiquidSol ?? ((Number(nav.nativeSol || 0) + Number(nav.wsolSol || 0))));
  const availSol = Math.max(0, liquidTotal - 0.0015);

  openConfirmModal({
    title: '💸 提现纯 SOL 回锁定 Phantom 主钱包',
    submitText: '👻 Phantom 签字并执行提现',
    submitTone: 'cyan',
    bodyHtml: `
      <div class="modal-preview-box mono">
        <div>锁定目标地址 (只读): <b class="neon-cyan">${esc(dest)}</b></div>
        <div>热钱包可提余额 (Native+WSOL 扣除 0.0015 SOL 租金缓冲): <b>${fmtSol(availSol, 4)} SOL</b></div>
        <div style="color:var(--gold)">🛡️ 安全校验：点击确认后必须通过绑定 Phantom 主钱包弹窗签字 (Ed25519) 方可执行链上转出</div>
      </div>
      <div class="cfg-action-row">
        <label class="cfg-field" style="flex:1">
          <span>提现金额 (SOL，留空或点 MAX 全额提现)</span>
          <input type="text" id="cmWithdrawAmt" autocomplete="off" value="MAX" placeholder="MAX">
        </label>
        <button type="button" id="btnWithdrawMax" class="btn-live-sm" style="align-self:flex-end;height:34px">MAX</button>
        <button type="button" id="btnPreviewWithdraw" class="btn-live-sm accent-cyan" style="align-self:flex-end;height:34px">预演校验</button>
      </div>
      <div id="withdrawPreviewBox" class="modal-preview-box mono">点击「预演校验」确认链上可提现额度与手续费</div>
      <label class="cfg-field">
        <span>输入锁定地址后 6 位 <code>${esc(suffix6)}</code> 确认执行</span>
        <input type="text" id="cmPhraseInput" autocomplete="off" placeholder="${esc(suffix6)}">
      </label>
    `,
    onSubmit: async () => {
      const rawAmt = String($('cmWithdrawAmt')?.value || '').trim().toUpperCase();
      const amountSol = (!rawAmt || rawAmt === 'MAX') ? 'MAX' : Number(rawAmt);
      const phrase = String($('cmPhraseInput')?.value || '').trim();
      if (amountSol !== 'MAX' && !(Number.isFinite(amountSol) && amountSol > 0)) {
        throw new Error('请输入大于 0 的提现金额或 MAX');
      }
      if (phrase !== suffix6) throw new Error(`请输入锁定 Phantom 地址后 6 位: ${suffix6}`);
      const provider = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
      if (!provider) {
        throw new Error('当前浏览器未检测到 Phantom 钱包插件，请在装有已锁定主钱包的浏览器中授权提现');
      }
      const conn = await provider.connect();
      const connectedPk = conn?.publicKey?.toString?.() || provider.publicKey?.toString?.() || '';
      if (connectedPk !== dest) {
        throw new Error(`当前 Phantom 账户 (${shortAddr(connectedPk)}) 与锁定收款钱包 (${shortAddr(dest)}) 不一致，请先在 Phantom 中切换账户`);
      }
      const chRes = await liveReq('./api/live/wallet/withdraw-challenge', {
        method: 'POST',
        body: JSON.stringify({ destinationPubkey: dest, amountSol })
      });
      const ch = chRes?.challenge;
      if (!ch?.nonce || !ch?.message) {
        throw new Error('服务端未返回有效提现签名挑战');
      }
      const encoded = new TextEncoder().encode(ch.message);
      const signed = await provider.signMessage(encoded, 'utf8');
      const sigBytes = signed?.signature || signed;
      const signature = encodeBase58(sigBytes);
      const res = await liveReq('./api/live/wallet/withdraw', {
        method: 'POST',
        body: JSON.stringify({
          destinationPubkey: dest,
          amountSol,
          execute: true,
          confirmPhrase: phrase,
          withdrawAuth: { nonce: ch.nonce, message: ch.message, signature }
        })
      });
      const r = res.result || res;
      showToast(`Phantom 签字通过，已提现 ${fmtSol(r.transferSol ?? (amountSol === 'MAX' ? availSol : amountSol), 4)} SOL 至 ${shortAddr(dest)}`, 'success');
      await Promise.all([fetchStatus({ silentAuth: true }), fetchLedger()]);
    }
  });

  const runPreview = async () => {
    const box = $('withdrawPreviewBox');
    const rawAmt = String($('cmWithdrawAmt')?.value || '').trim().toUpperCase();
    const amountSol = (!rawAmt || rawAmt === 'MAX') ? 'MAX' : Number(rawAmt);
    if (!box) return;
    box.textContent = '正在执行 execute:false 提现预演…';
    try {
      const pre = await liveReq('./api/live/wallet/withdraw', {
        method: 'POST',
        body: JSON.stringify({ destinationPubkey: dest, amountSol, execute: false })
      });
      const r = pre.result || pre;
      box.innerHTML = `✓ 预演通过 · 提现 <b>${fmtSol(r.transferSol ?? (amountSol === 'MAX' ? r.availableSol : amountSol), 4)} SOL</b> → <b>${esc(shortAddr(dest))}</b>${Number(r.unwrapWsolSol) > 0 ? ` (含自动解包 ${fmtSol(r.unwrapWsolSol, 4)} WSOL)` : ''} · 缓冲 ${fmtSol(r.estimatedFeeSol ?? 0.0015, 4)} SOL`;
    } catch (err) {
      box.textContent = `✕ 预演拒绝: ${err.message}`;
    }
  };
  $('btnWithdrawMax')?.addEventListener('click', () => {
    if ($('cmWithdrawAmt')) $('cmWithdrawAmt').value = 'MAX';
    void runPreview();
  });
  $('btnPreviewWithdraw')?.addEventListener('click', runPreview);
  void runPreview();
}

function openResetBreakersModal() {
  openConfirmModal({
    title: '🛡️ 核查完毕 · 重锚净值并解除熔断',
    submitText: '执行解除 / 重置',
    submitTone: 'gold',
    bodyHtml: `
      <p class="modal-desc">请确认已完成链上持仓与余额核查后再选择重置项。若勾选解除 Kill-Switch，必须手动输入 <code>RESET KILLSWITCH</code>。</p>
      <div class="modal-checks">
        <label class="cfg-checkbox"><input type="checkbox" id="cmClrKs" checked><span>解除 Kill-Switch 并重锚日内净值基准 (clearKillSwitch)</span></label>
        <label class="cfg-checkbox"><input type="checkbox" id="cmClrTx" checked><span>清零连续交易失败计数 (clearTxFailures)</span></label>
        <label class="cfg-checkbox"><input type="checkbox" id="cmClrRpc" checked><span>清除 RPC 断连告警标记 (clearRpcDisconnect)</span></label>
      </div>
      <label class="cfg-field">
        <span>操作员核查说明</span>
        <input type="text" id="cmReasonInput" autocomplete="off" placeholder="例如：已核对 Solscan 余额正常">
      </label>
      <label class="cfg-field">
        <span>解除 Kill-Switch 确认口令 (<code>RESET KILLSWITCH</code>)</span>
        <input type="text" id="cmPhraseInput" autocomplete="off" placeholder="RESET KILLSWITCH">
      </label>
    `,
    onSubmit: async () => {
      const clearKillSwitch = Boolean($('cmClrKs')?.checked);
      const clearTxFailures = Boolean($('cmClrTx')?.checked);
      const clearRpcDisconnect = Boolean($('cmClrRpc')?.checked);
      const operatorReason = String($('cmReasonInput')?.value || '').trim();
      const confirmPhrase = String($('cmPhraseInput')?.value || '').trim();
      if (clearKillSwitch && confirmPhrase !== 'RESET KILLSWITCH') {
        throw new Error('勾选解除 Kill-Switch 时必须输入: RESET KILLSWITCH');
      }
      await liveReq('./api/live/reset-breakers', {
        method: 'POST',
        body: JSON.stringify({
          clearKillSwitch,
          clearTxFailures,
          clearRpcDisconnect,
          confirmPhrase: clearKillSwitch ? confirmPhrase : undefined,
          operatorReason: operatorReason || 'operator_verified'
        })
      });
      showToast('风控熔断器已重置', 'success');
      await fetchStatus({ silentAuth: true });
    }
  });
}

async function toggleShadowArena() {
  const nextPaused = !Boolean(liveState.statusResp?.shadowArenaPaused);
  try {
    const res = await liveReq('./api/live/shadow-arena', {
      method: 'POST',
      body: JSON.stringify({ paused: nextPaused })
    });
    if (liveState.statusResp) liveState.statusResp.shadowArenaPaused = Boolean(res.shadowArenaPaused);
    renderShadowToggle(Boolean(res.shadowArenaPaused));
    showToast(res.shadowArenaPaused ? '五策略影子研究舱已暂停（节省 ZAN RPC 额度）' : '五策略影子研究舱已恢复运行', 'info');
  } catch (err) {
    if (err.status !== 401) showToast(`切换影子舱失败: ${err.message}`, 'error');
  }
}

function enterLiveView() {
  liveState.isLiveView = true;
  window.dispatchEvent(new CustomEvent('cockpit:view-live'));
  void fetchStatus({ silentAuth: false });
  void fetchConfig({ silentAuth: true }).catch(() => {});
  void fetchLedger();
  void fetchShadowExperiments();
}

function bindEvents() {
  $('navLiveBtn')?.addEventListener('click', enterLiveView);
  $('navOverviewBtn')?.addEventListener('click', () => { liveState.isLiveView = false; });
  $('navDetailBtn')?.addEventListener('click', () => { liveState.isLiveView = false; });

  $('btnShadowToggle')?.addEventListener('click', () => { void toggleShadowArena(); });
  $('btnZanShadowToggle')?.addEventListener('click', () => { void toggleShadowArena(); });
  $('btnAuthUnlock')?.addEventListener('click', () => openAuthModal());
  $('btnOpenLiveConfig')?.addEventListener('click', () => { void openConfigDrawer(); });
  $('btnStep1Config')?.addEventListener('click', () => { void openConfigDrawer(); });

  $('btnToggleOnboarding')?.addEventListener('click', () => {
    liveState.onboardingCollapsed = !liveState.onboardingCollapsed;
    const body = $('liveOnboardingBody');
    if (body) body.hidden = liveState.onboardingCollapsed;
    if ($('btnToggleOnboarding')) $('btnToggleOnboarding').textContent = liveState.onboardingCollapsed ? '展开 5 步引导' : '收起引导';
  });

  $('btnPhantomBind')?.addEventListener('click', () => { void bindPhantomOwner(); });
  $('btnInitHotWallet')?.addEventListener('click', () => { void initHotWallet(); });
  const copyHot = () => {
    const pk = liveState.statusResp?.status?.walletPubkey || liveState.config?.walletPubkey || '';
    void copyText(pk, '托管热钱包地址');
  };
  $('btnCopyHotWallet')?.addEventListener('click', copyHot);
  $('btnCopyHotWalletStep')?.addEventListener('click', copyHot);

  $('btnModeDryRun')?.addEventListener('click', () => { void setExecutorMode('DRY_RUN'); });
  $('btnModePause')?.addEventListener('click', () => { void setExecutorMode('PAUSED'); });
  $('btnModeArmLive')?.addEventListener('click', () => { void setExecutorMode('LIVE'); });
  $('btnStep4ArmLive')?.addEventListener('click', () => { void setExecutorMode('LIVE'); });
  $('btnEmergencyFlatten')?.addEventListener('click', () => { void openEmergencyFlattenModal(); });
  $('btnStep5Flatten')?.addEventListener('click', () => { void openEmergencyFlattenModal(); });
  $('btnWithdrawSol')?.addEventListener('click', () => { void openWithdrawModal(); });
  $('btnStep5Withdraw')?.addEventListener('click', () => { void openWithdrawModal(); });
  $('btnOpenResetBreakers')?.addEventListener('click', openResetBreakersModal);
  $('btnCardResetBreakers')?.addEventListener('click', openResetBreakersModal);
  $('btnRefreshLedger')?.addEventListener('click', () => { void fetchLedger(); });
  $('btnRefreshShadowExp')?.addEventListener('click', () => { void fetchShadowExperiments(); });
  $('shadowExpFilterTabs')?.addEventListener('click', ev => {
    const btn = ev.target?.closest?.('button[data-sefilter]');
    if (!btn) return;
    liveState.shadowExpFilter = btn.dataset.sefilter || 'all';
    $('shadowExpFilterTabs').querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
    if (liveState.shadowExpResp) renderShadowExperiments(liveState.shadowExpResp);
  });

  // Config Drawer
  $('btnCloseConfigTop')?.addEventListener('click', closeConfigDrawer);
  $('btnCloseConfigFooter')?.addEventListener('click', closeConfigDrawer);
  $('liveConfigDrawer')?.addEventListener('click', ev => { if (ev.target === $('liveConfigDrawer')) closeConfigDrawer(); });
  $('btnSaveConfig')?.addEventListener('click', () => { void saveConfigFromDrawer(); });
  $('btnTestRpc')?.addEventListener('click', () => { void testZanRpc(); });
  $('btnTestTelegram')?.addEventListener('click', () => { void testTelegramAlert(); });
  $('cfgRpcUrl')?.addEventListener('input', ev => {
    const derived = deriveZanWsUrl(ev.target.value);
    const hint = $('cfgWsDerivedHint');
    if (hint) hint.textContent = derived ? `自动推导 WS: ${maskUrlSecretClient(derived)}` : '';
  });

  // Auth Modal
  $('btnCloseAuthModal')?.addEventListener('click', closeAuthModal);
  $('btnCancelAuthModal')?.addEventListener('click', closeAuthModal);
  $('btnRevokeTrustedIps')?.addEventListener('click', async () => {
    try {
      await liveReq('./api/live/auth/revoke-trusted-ips', { method: 'POST', body: JSON.stringify({}) });
      setTrustIpPref(false);
      liveState.ipTrusted = false;
      liveState.trustedIpCount = 0;
      if ($('authTrustIp')) $('authTrustIp').checked = false;
      if ($('btnRevokeTrustedIps')) $('btnRevokeTrustedIps').hidden = true;
      if (liveState.authMethod === 'trusted_ip' && !getToken()) {
        liveState.authorized = false;
        liveState.authMethod = null;
        updateAuthButton();
      }
      showToast('已吊销所有同 IP 免登录白名单', 'info');
    } catch (err) {
      showToast(`吊销失败: ${err.message}`, 'error');
    }
  });
  $('btnClearAuthToken')?.addEventListener('click', () => {
    setToken('');
    liveState.authorized = false;
    liveState.authMethod = null;
    updateAuthButton();
    if ($('authTokenInput')) $('authTokenInput').value = '';
    if ($('btnClearAuthToken')) $('btnClearAuthToken').hidden = true;
    showToast('已清除本机保存的控制台令牌', 'info');
  });
  $('btnSubmitAuthToken')?.addEventListener('click', async () => {
    const val = String($('authTokenInput')?.value || '').trim();
    const remember = Boolean($('authRememberDevice')?.checked);
    const trustIp = Boolean($('authTrustIp')?.checked);
    const errEl = $('authModalError');
    if (!val) {
      if (errEl) { errEl.hidden = false; errEl.textContent = '请输入 Token'; }
      return;
    }
    const prevTok = getToken();
    const prevRemember = hasRememberedToken();
    const wasAuthorized = liveState.authorized;
    try { sessionStorage.setItem('cockpitAuthToken', val); } catch {}
    const ok = await checkAuth({ promptOnFail: false });
    if (ok && liveState.authMethod === 'token') {
      setToken(val, { remember });
      setTrustIpPref(trustIp);
      let ipMsg = '';
      if (trustIp) {
        const tRes = await trustCurrentIp({ silent: true });
        if (tRes?.trustedIp) ipMsg = ` · 已信任当前 IP (${tRes.trustedIp}) 7 天免登`;
      }
      closeAuthModal();
      showToast(`${remember ? '控制台已解锁（本机已记住）' : '控制台已解锁（仅当前标签页）'}${ipMsg}`, 'success');
      window.dispatchEvent(new CustomEvent('cockpit:auth-updated'));
      await Promise.all([fetchStatus({ silentAuth: true }), fetchConfig({ silentAuth: true }).catch(() => {}), fetchLedger(), fetchShadowExperiments()]);
    } else {
      setToken(prevTok, { remember: prevRemember });
      if (wasAuthorized && prevTok) {
        liveState.authorized = true;
        updateAuthButton();
      }
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = 'Token 验证失败 (401)，请核对 COCKPIT_AUTH_TOKEN';
      }
    }
  });
  $('authTokenInput')?.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') $('btnSubmitAuthToken')?.click();
  });

  // Confirm Modal
  $('btnCloseConfirmModal')?.addEventListener('click', closeConfirmModal);
  $('btnCancelConfirmModal')?.addEventListener('click', closeConfirmModal);
  $('btnSubmitConfirmModal')?.addEventListener('click', async () => {
    if (!liveState.confirmHandler) return;
    const btn = $('btnSubmitConfirmModal');
    const errEl = $('confirmModalError');
    if (btn) btn.disabled = true;
    if (errEl) errEl.hidden = true;
    try {
      await liveState.confirmHandler();
      closeConfirmModal();
    } catch (err) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = err.message || '执行失败';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  window.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      closeAuthModal();
      closeConfirmModal();
      closeConfigDrawer();
    }
  });
}

async function bootLiveConsole() {
  scrubAndReadToken();
  bindEvents();
  drawDepositCard($('depositQrCanvas'), '');
  const authed = await checkAuth({ promptOnFail: true });
  if (authed) {
    if (liveState.authMethod === 'token' && !liveState.ipTrusted && getTrustIpPref()) {
      void trustCurrentIp({ silent: true });
    }
    await Promise.all([
      fetchStatus({ silentAuth: true }),
      fetchConfig({ silentAuth: true }).catch(() => {}),
      fetchLedger(),
      fetchShadowExperiments()
    ]);
  }
  liveState.pollTimer = setInterval(() => {
    if (liveState.isLiveView || liveState.authorized) {
      void fetchStatus({ silentAuth: true });
    }
  }, 3000);
  liveState.ledgerTimer = setInterval(() => {
    if (liveState.isLiveView && liveState.authorized) {
      void fetchLedger();
      void fetchShadowExperiments();
    }
  }, 12000);
}

void bootLiveConsole();
