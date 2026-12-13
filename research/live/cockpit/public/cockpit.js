const $=id=>document.getElementById(id),SUBS=['₀','₁','₂','₃','₄','₅','₆','₇','₈','₉'];
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ACCENT_HEX={emerald:'#34d399',cyan:'#00ffd1',violet:'#c084fc',rose:'#ff2e93',gold:'#ffc83b'}; const state={
  view:'live',strategyFilter:'all',radarFilter:'all',detailPool:null,detailTimeframe:'5m',detailCandles:[],
  selectedReceiptId:null,data:null,sse:null,tweens:{nav:{cur:100,target:100},deployed:{cur:0,target:0},fees:{cur:0,target:0}},
  stratRegistry:new Map(),podRegistry:new Map(),candleHoverX:null,sonarHoverX:null,sonarBarsLerp:[],sonarParticles:[] };
const rawPoolOf=ref=>ref?(ref.includes(':')?ref.split(':')[1]:ref):null;
function fmtPrice(p){
  if(!Number.isFinite(p)||p<=0)return '—'; if(p>=100)return p.toFixed(3);if(p>=1)return p.toFixed(5);if(p>=0.0001)return p.toFixed(7);
  const m=p.toFixed(14).match(/^0\.(0+)([1-9]\d*)/);
  if(m&&m[1].length>=4)return `0.0${String(m[1].length).split('').map(d=>SUBS[Number(d)]||d).join('')}${m[2].slice(0,4)}`; return p.toFixed(8); }
const fmtUsd=n=>!Number.isFinite(n)||n<=0?'—':n>=1e6?'$'+(n/1e6).toFixed(2)+'M':n>=1e3?'$'+(n/1e3).toFixed(1)+'K':'$'+Math.round(n);
const fmtNum=(n,d=4)=>Number.isFinite(n)?n.toLocaleString('en-US',{minimumFractionDigits:0,maximumFractionDigits:d}):'—';
const shortAddr=a=>typeof a==='string'&&a.length>12?`${a.slice(0,4)}…${a.slice(-4)}`:a||'—';
function hashFloat(str){let h=2166136261;for(let i=0;i<str.length;i++){h^=str.charCodeAt(i);h=Math.imul(h,16777619);}return ((h>>>0)%10000)/10000;}
function fitCanvas(canvas){
  if(!canvas)return null; const dpr=Math.min(2,window.devicePixelRatio||1),w=canvas.clientWidth,h=canvas.clientHeight; if(w<=0||h<=0)return null;
  const pw=Math.round(w*dpr),ph=Math.round(h*dpr); if(canvas.width!==pw||canvas.height!==ph){canvas.width=pw;canvas.height=ph;}
  const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);return {ctx,w,h}; }
const getCockpitToken=(()=>{try{const rawHash=String(location.hash||'').replace(/^#/,''),hp=new URLSearchParams(rawHash),u=hp.get('token');if(u){sessionStorage.setItem('cockpitAuthToken',u);hp.delete('token');const nh=hp.toString();history.replaceState(null,'',location.pathname+location.search+(nh?'#'+nh:''));}}catch{}return ()=>{try{return sessionStorage.getItem('cockpitAuthToken')||localStorage.getItem('cockpitAuthToken')||'';}catch{return '';}};})();
async function apiReq(url,opts={}){
  const hdrs={...(opts.headers||{})},tok=getCockpitToken();
  if(tok)hdrs['X-Cockpit-Token']=tok;
  const res=await fetch(url,{...opts,headers:hdrs}),json=await res.json();
  if(!res.ok)throw new Error(json.error||`HTTP ${res.status}`);
  return json;
}
const apiGet=url=>apiReq(url),apiPost=(url,body)=>apiReq(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function connectStream(){
  if(state.sse)state.sse.close(); const fp=state.detailPool?`?focus=${encodeURIComponent(state.detailPool)}`:'',tok=getCockpitToken();
  if(!tok){
    const es=new EventSource(`./api/cockpit/autopilot-stream${fp}`);state.sse=es;
    es.addEventListener('warroom',ev=>{try{applyWarRoomPayload(JSON.parse(ev.data));}catch{}});
    return;
  }
  const ac=new AbortController();let closed=false;
  state.sse={close(){closed=true;ac.abort();}};
  (async()=>{
    try{
      const res=await fetch(`./api/cockpit/autopilot-stream${fp}`,{headers:{'X-Cockpit-Token':tok},signal:ac.signal});
      if(!res.ok||!res.body)return;
      const reader=res.body.getReader(),dec=new TextDecoder();let buf='';
      while(!closed){
        const {done,value}=await reader.read();if(done)break;
        buf+=dec.decode(value,{stream:true});
        let idx;
        while((idx=buf.indexOf('\n\n'))>=0){
          const chunk=buf.slice(0,idx);buf=buf.slice(idx+2);
          let evName='message',dataLines=[];
          for(const line of chunk.split(/\r?\n/)){
            if(line.startsWith('event:'))evName=line.slice(6).trim();
            else if(line.startsWith('data:'))dataLines.push(line.slice(5).trimStart());
          }
          if(evName==='warroom'&&dataLines.length){try{applyWarRoomPayload(JSON.parse(dataLines.join('\n')));}catch{}}
        }
      }
    }catch{}
    if(!closed&&state.sse?.close)setTimeout(()=>{if(!closed)connectStream();},3000);
  })();
}
let lastFeedTopId=null;
function applyWarRoomPayload(payload){
  const first=!state.data;state.data=payload;const s=payload.summary;
  if(first){state.tweens.nav.cur=s.totalNavSol;state.tweens.deployed.cur=s.deployedSol;state.tweens.fees.cur=s.totalFeesEarnedSol;}
  state.tweens.nav.target=s.totalNavSol;state.tweens.deployed.target=s.deployedSol;state.tweens.fees.target=s.totalFeesEarnedSol;
  if(!state.detailPool)state.detailPool=payload.activeBots?.[0]?.botKey||payload.focus?.focusKey||payload.focus?.pool||null; renderHeaderBar(payload);
  if(state.view==='overview')updateOverviewDom(payload);else updateDetailDom(payload); }
function renderHeaderBar(d){
  $('hdrInterceptCount').textContent=String(d.summary.interceptedTxCount||0); const rawPool=rawPoolOf(state.detailPool);
  const focusBot=d.activeBots?.find(b=>b.botKey===state.detailPool||b.pool===state.detailPool); const focusCand=d.radarPools?.find(p=>p.pool===rawPool);
  const sym=focusBot?.symbolX||focusCand?.symbolX||'';
  $('navDetailPair').textContent=sym?`${focusBot?.strategyLabel?focusBot.strategyLabel+'·':''}${sym}/SOL`:''; }
function updateOverviewDom(d){
  const s=d.summary,rs=d.radarStats||{};
  const pnlSol=Number(s.netPnlSol)||0,sign=pnlSol>=0?'+':'';
  const badge=$('ovPnlBadge');badge.textContent=`${sign}${(Number(s.netPnlPct)||0).toFixed(2)}%`;badge.classList.toggle('neg',pnlSol<0);
  const netFeeSol=(Number(s.totalFeesEarnedSol)||0)-(Number(s.totalGasSimulatedSol)||0)-(Number(s.totalSwapSlippageSol)||0);
  const feeSign=netFeeSol>=0?'+':'';
  $('ovPnlSub').textContent=`${s.strategyVersion||'v4.0-positive-ev'} · 0合约纯SOL本位净损益 ${sign}${pnlSol.toFixed(4)} SOL（扣摩擦净费效 ${feeSign}${netFeeSol.toFixed(4)} SOL）· 领跑：${s.leaderStrategyLabel||'★正EV组合'} · 巡航 ${(d.uptimeHours||0).toFixed(2)}h`;
  $('ovSlotUsage').textContent=`并行驻场 ${s.activeBotCount} / ${s.maxConcurrentBots} 仓 (${rs.distinctActivePools||0} 独立池) · 备用金 ${s.cashSol.toFixed(2)} SOL`;
  $('ovRebalanceStats').textContent=`动态移仓 ${s.totalRebalances||0} 次 · 真实滑点+Gas摩擦 ${((s.totalGasSimulatedSol||0)+(s.totalSwapSlippageSol||0)).toFixed(4)} SOL`;
  const probedCount=rs.rpcProbedCount||(d.radarPools||[]).filter(p=>p.onChainSlot!=null).length,scannedTotal=rs.totalScanned||d.radarPools?.length||0;
  $('radarBlipCount').textContent=`${scannedTotal} POOLS`;$('fnScanned').textContent=String(scannedTotal);
  $('fnQualified').textContent=String(rs.qualifiedCount||0);$('fnProbed').textContent=String(probedCount);$('fnActive').textContent=`${s.activeBotCount} 仓`;
  if(rs.lastScanAt)$('ovScanTimestamp').textContent=`● 100% PURE SOL STANDARD · 上次全网脉冲扫描 ${Math.max(0,Math.round((Date.now()-rs.lastScanAt)/1000))}s 前`;
  reconcileStrategyArena(d.strategies||[],s.leaderStrategyId);reconcileFleetPods(d.activeBots||[]);renderOverviewRadarTable(d.radarPools||[]);
  const topId=d.decisionFeed?.[0]?.id;if(topId&&topId!==lastFeedTopId){lastFeedTopId=topId;renderOverviewFeed(d.decisionFeed||[]);}
}
function setStrategyFilter(nextFilter){
  state.strategyFilter=nextFilter;
  for(const btn of $('strategyFilterTabs').querySelectorAll('button[data-sfilter]'))btn.classList.toggle('active',btn.dataset.sfilter===nextFilter);
  for(const [sid,rec] of state.stratRegistry.entries())rec.el.classList.toggle('selected',nextFilter===sid);
  if(state.data)reconcileFleetPods(state.data.activeBots||[]); }
function reconcileStrategyArena(strategies,leaderId){
  const host=$('strategyArenaGrid');if(!strategies.length)return; for(const strat of strategies){
    let rec=state.stratRegistry.get(strat.id); if(!rec){
      const card=document.createElement('article');card.className=`strat-card accent-${esc(strat.accent||'cyan')}`;card.dataset.sid=strat.id;
      card.innerHTML=`<div class="strat-head"><div class="strat-title-wrap"><strong><span class="strat-badge ${esc(strat.id)}">${esc(strat.shortLabel)}</span> <span class="js-st-name"></span></strong><small class="js-st-tag"></small><div class="combo-sleeves-bar js-st-sleeves" hidden></div></div><span class="crown-pill js-st-crown" hidden>👑 实时领跑</span></div><div class="strat-nav-row mono"><strong class="strat-nav-val js-st-nav">20.0000 SOL</strong><span class="pnl-pill js-st-pct">+0.00%</span></div><div class="strat-spark-box"><canvas></canvas></div><div class="strat-metrics"><div><span>捕获真实手续费</span><strong class="neon-gold js-st-fee">+0.0000</strong></div><div><span>换汇滑点+Gas</span><strong class="js-st-fric">0.0000</strong></div><div><span>驻场仓 / 移仓</span><strong class="js-st-slots">0/3 · 0次</strong></div><div><span>SOL回撤 / 已实现</span><strong class="js-st-dd">0.00%</strong></div></div>`;
      card.addEventListener('click',()=>setStrategyFilter(state.strategyFilter===strat.id?'all':strat.id));
      host.append(card);rec={el:card,canvas:card.querySelector('canvas'),strat};state.stratRegistry.set(strat.id,rec); }
    rec.strat=strat;const el=rec.el; el.classList.toggle('selected',state.strategyFilter===strat.id);
    el.querySelector('.js-st-name').textContent=strat.name;el.querySelector('.js-st-tag').textContent=strat.tagline;
    el.querySelector('.js-st-crown').hidden=strat.id!==leaderId; const slBar=el.querySelector('.js-st-sleeves');
    if(strat.isPortfolioCombo&&strat.sleeveBreakdown){
      const sb=strat.sleeveBreakdown;slBar.hidden=false;
      slBar.innerHTML=`<span class="sleeve-pill">盘整正EV核 ${Number(sb.coreArb)||0}/2</span><span class="sleeve-pill">新狗波峰翼 ${Number(sb.pulseSniper)||0}/2</span><span class="sleeve-pill">纯SOL波动/协整翼 ${Number(sb.alphaBoost)||0}/1</span><span class="sleeve-pill">全市场宽度: ${sb.breadthState==='RISK_ON'?'🟢 积极做市':'🛡️ 50% SOL护盾'}</span>`;
    }else slBar.hidden=true;
    const pnlSol=Number(strat.netPnlSol)||0,sign=pnlSol>=0?'+':'';
    const navEl=el.querySelector('.js-st-nav');
    navEl.textContent=`${strat.totalNavSol.toFixed(4)} SOL`;
    navEl.style.color=strat.accent==='violet'?'#e9d5ff':strat.accent==='rose'?'#ff85c0':(ACCENT_HEX[strat.accent]||'var(--gold)');
    const pctEl=el.querySelector('.js-st-pct');
    pctEl.textContent=`${sign}${(Number(strat.netPnlPct)||0).toFixed(2)}% (${sign}${pnlSol.toFixed(4)} SOL)`;
    pctEl.classList.toggle('neg',pnlSol<0); el.querySelector('.js-st-fee').textContent=`+${strat.totalFeesEarnedSol.toFixed(5)} SOL`;
    el.querySelector('.js-st-fric').textContent=`${((strat.totalGasSimulatedSol||0)+(strat.totalSwapSlippageSol||0)).toFixed(4)} SOL`;
    el.querySelector('.js-st-slots').textContent=`${strat.activeBotCount}/${strat.maxConcurrentBots} · ${strat.totalRebalances}次`;
    el.querySelector('.js-st-dd').textContent=`${(strat.maxDrawdownPct||0).toFixed(2)}% / ${strat.realizedPnlSol>=0?'+':''}${strat.realizedPnlSol.toFixed(3)}`;
  }
}
function podStatusText(bot){
  if(bot.askRecoveryMode)return '● 零滑点Ask卖墙反抽回血中';
  if(bot.volumeDecayExit&&bot.singleSidedSol)return bot.inRange?(bot.currentX>0?'● 新狗接针中·监控缩量即撤':'● 纯SOL追波峰待插针'):'⚡ 波峰偏移/缩量检测中';
  if(bot.dynamicFeeHarvest)return bot.inRange?'● 收割Meteora动态波动费窗口':'⚡ 动态费率与区间检测中';
  if(bot.zeroSwapSkew&&!bot.singleSidedSol)return bot.inRange?'● 老狗双边收息·零滑点偏斜待命':'⚡ 出界确认·准备零滑点Ask/Bid切换';
  return bot.singleSidedSol?(bot.inRange?(bot.currentX>0?'● 阶梯接针中·等反抽兑SOL':'● 100%纯SOL守株待插针'):'⚡ 偏离买盘墙·跟单确认中'):(bot.inRange?'● 区间内高频收息':'⚡ 越界移仓确认中');
}
function reconcileFleetPods(allBots){
  const grid=$('fleetMatrixGrid'),bots=state.strategyFilter==='all'?allBots:allBots.filter(b=>b.strategyId===state.strategyFilter); if(!bots.length){
    for(const rec of state.podRegistry.values())rec.el.remove(); state.podRegistry.clear();
    if(!grid.querySelector('.loading-fleet-card'))grid.innerHTML='<div class="loading-fleet-card"><div class="quantum-spinner"></div><strong>五大纯 Meme (*/SOL) 策略正在并行直采 Solana 主网 LbPair + BinArray…</strong><span>满足真实 SOL 买盘深度与 6 层因果毒流门禁的纯 Meme 池将自动部署影子做市战舰</span></div>';
    return; }
  grid.querySelector('.loading-fleet-card')?.remove(); const activeKeys=new Set(bots.map(b=>b.botKey||b.pool));
  for(const [k,rec] of state.podRegistry.entries())if(!activeKeys.has(k)){rec.el.remove();state.podRegistry.delete(k);}
  for(const bot of bots){
    const bKey=bot.botKey||bot.pool;let rec=state.podRegistry.get(bKey); if(!rec){
      const pod=document.createElement('article');pod.className='lp-pod';pod.dataset.botkey=bKey;pod.tabIndex=0;pod.setAttribute('role','button');
      pod.innerHTML='<div class="pod-top"><div class="pod-pair-group"><div class="pod-avatar"></div><div class="pod-pair-title"><strong class="js-pair"></strong><small class="mono js-sub"></small></div></div><div class="pod-badges mono"><span class="pod-status js-status"></span><span class="pod-score js-score"></span></div></div><div class="pod-oscilloscope"><canvas></canvas></div><div class="pod-inv-wrap mono"><div class="pod-inv-labels"><span class="js-inv-l"></span><span class="js-inv-r"></span></div><div class="pod-inv-track"><div class="pod-inv-sol js-inv-bar"></div></div></div><div class="pod-metrics mono"><div><span>当前战舰估值</span><strong class="js-val"></strong></div><div><span>浮动净损益</span><strong class="js-pnl"></strong></div><div><span>捕获真实稀释费</span><strong class="neon-gold js-fee"></strong></div><div><span>被动吃单 / 移仓</span><strong class="js-fills"></strong></div></div><div class="pod-footer"><span class="mono js-foot-l" style="color:var(--text-dim);font-size:10.5px"></span><span class="pod-enter-cta">量子光谱深度透视 ↗</span></div>';
      pod.addEventListener('pointermove',ev=>{const r=pod.getBoundingClientRect(),px=(ev.clientX-r.left)/r.width,py=(ev.clientY-r.top)/r.height;pod.style.transform=`translateY(-3px) rotateX(${((0.5-py)*7).toFixed(2)}deg) rotateY(${((px-0.5)*8).toFixed(2)}deg)`;pod.style.setProperty('--mx',`${(px*100).toFixed(1)}%`);pod.style.setProperty('--my',`${(py*100).toFixed(1)}%`);});
      pod.addEventListener('pointerleave',()=>{pod.style.transform='';}); pod.addEventListener('click',()=>openPoolDetail(bKey));
      pod.addEventListener('keydown',ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();openPoolDetail(bKey);}});
      grid.append(pod);rec={el:pod,canvas:pod.querySelector('canvas'),bot,barsLerp:[],particles:[]};state.podRegistry.set(bKey,rec); }
    rec.bot=bot;const el=rec.el,pnlSign=bot.pnlSol>=0?'+':'',solPct=Math.max(0,Math.min(100,bot.solRatioPct??50));
    el.querySelector('.pod-avatar').textContent=String(bot.symbolX||'T').slice(0,2).toUpperCase();
    el.querySelector('.js-pair').innerHTML=`<span class="strat-badge ${esc(bot.strategyId||'balanced')}">${esc(bot.strategyLabel||'老狗零滑点偏斜')}${bot.sleeveLabel?'·'+esc(bot.sleeveLabel):''}</span> ${esc(bot.symbolX)}/SOL <span class="step-chip">${Number(bot.binStep)||0}bps</span>`;
    el.querySelector('.js-sub').textContent=`${bot.regime} · Slot #${Number(bot.lastSlot||0).toLocaleString()}`;
    const stEl=el.querySelector('.js-status');stEl.className='pod-status js-status'+(bot.inRange?'':' out');
    stEl.textContent=podStatusText(bot);
    el.querySelector('.js-score').textContent=`评分 ${(bot.poolScore||0).toFixed(1)} · 费效 ${(bot.poolFeeTvl24hPct||0).toFixed(2)}%/日`;
    el.querySelector('.js-inv-l').textContent=`买盘 SOL ${solPct.toFixed(0)}% (${bot.currentY.toFixed(3)})`;
    el.querySelector('.js-inv-r').textContent=`卖盘 ${bot.symbolX} ${(100-solPct).toFixed(0)}% (${fmtNum(bot.currentX,0)})`;
    el.querySelector('.js-inv-bar').style.width=`${solPct.toFixed(1)}%`; el.querySelector('.js-val').textContent=`${bot.currentValueSol.toFixed(4)} SOL`;
    const pnlEl=el.querySelector('.js-pnl');pnlEl.textContent=`${pnlSign}${bot.pnlSol.toFixed(4)} (${pnlSign}${bot.pnlPct.toFixed(2)}%)`;pnlEl.style.color=bot.pnlSol>=0?'var(--cyan)':'var(--coral)';
    el.querySelector('.js-fee').textContent=`+${(bot.unclaimedFeeSol||0).toFixed(6)} SOL`;
    el.querySelector('.js-fills').textContent=`${bot.passiveFillCount||0} 次 / ${bot.rebalanceCount||0} 次`;
    el.querySelector('.js-foot-l').textContent=`Pool ${shortAddr(bot.pool)} · 买盘深度 ${(bot.exitDepthSol||0).toFixed(2)} SOL`; }
}
function renderOverviewRadarTable(pools){
  const tbody=$('overviewRadarRows');
  const filtered=pools.filter(p=>state.radarFilter==='active'?p.botActive:state.radarFilter==='qualified'?!p.botActive&&p.stage==='QUALIFIED':state.radarFilter==='gated'?['REJECTED','GATED_OUT','WATCHLIST'].includes(p.stage):true);
  tbody.replaceChildren();
  if(!filtered.length){tbody.innerHTML='<tr><td colspan="7" style="text-align:center;color:#5a6e8f;padding:24px">当前筛选条件下暂无 */SOL 池记录</td></tr>';return;}
  const tagMap={alpha_portfolio:'★组',conservative:'对',balanced:'偏',aggressive:'新',sol_sniper:'波'}; for(const p of filtered.slice(0,26)){
    const tr=document.createElement('tr'),sc=p.scoresByStrategy||{},f=k=>sc[k]?sc[k].toFixed(0):'—';
    const activeTags=(p.activeStrategies||[]).map(sid=>tagMap[sid]||'波').join('+');
    const statusColor=p.botActive?'var(--cyan)':p.stage==='QUALIFIED'?'#d8b4fe':'var(--text-dim)';
    const prefix=p.botActive?`★ [${activeTags}] 驻场中 · `:p.stage==='QUALIFIED'?'✓ 候选待命 · ':'✕ ';
    tr.innerHTML=`<td><strong>${esc(p.symbolX)}/SOL</strong> <span style="color:var(--text-dim)">${Number(p.binStep)||0}bps</span></td><td><b style="color:#34d399">${f('alpha_portfolio')}</b>/<span style="color:var(--cyan)">${f('conservative')}</span>/<span style="color:#e9d5ff">${f('balanced')}</span>/<span style="color:var(--gold)">${f('aggressive')}</span>/<span style="color:#ff85c0">${f('sol_sniper')}</span></td><td>${p.feeTvl24hPct.toFixed(1)}% / <span style="color:#ff85c0">${(p.pulseDailyYieldPct??p.feeTvl24hPct).toFixed(1)}%</span></td><td>${fmtUsd(p.tvl)} / ${fmtUsd(p.vol24h)}</td><td>${p.exitDepthSol!=null?p.exitDepthSol.toFixed(2)+' SOL':'排队直采'}</td><td style="color:${statusColor};max-width:250px;overflow:hidden;text-overflow:ellipsis">${esc(prefix+(p.gateNote||p.rejectReason||'监控中'))}</td><td><button type="button" class="btn-row-inspect">透视</button></td>`;
    const firstBotKey=p.activeStrategies?.[0]?`${p.activeStrategies[0]}:${p.pool}`:p.pool; tr.onclick=()=>openPoolDetail(firstBotKey);tbody.append(tr); }
}
function renderOverviewFeed(feed){
  const host=$('ovFeedList');host.replaceChildren(); for(const f of feed.slice(0,32)){
    const item=document.createElement('div');item.className=`feed-item ${esc(f.level||'SCAN')}`;
    item.innerHTML=`<div class="feed-top mono"><span><b>[${esc(f.tag)}]</b> ${esc(f.poolSymbol||'')}</span><span>${new Date(f.timestamp).toLocaleTimeString()}</span></div><div>${esc(f.message)}</div>`;
    host.append(item); }
}
function setPaperControlsVisible(show){
  for(const el of document.querySelectorAll('.paper-only-ctrl'))el.hidden=!show;
}
async function openPoolDetail(poolAddr){
  if(!poolAddr)return; state.detailPool=poolAddr;state.view='detail';state.selectedReceiptId=null;state.sonarBarsLerp=[];state.detailCandles=[];
  setPaperControlsVisible(true);
  const ls=$('liveScreen');if(ls)ls.hidden=true;
  $('overviewScreen').hidden=true;const dt=$('detailScreen');dt.hidden=false;dt.classList.remove('view-enter');void dt.offsetWidth;dt.classList.add('view-enter');
  $('navLiveBtn')?.classList.remove('active');$('navOverviewBtn').classList.remove('active');$('navDetailBtn').classList.add('active');window.scrollTo({top:0,behavior:'smooth'});
  try{
    let payload;
    try{payload=await apiPost('./api/cockpit/autopilot-config',{focusPool:poolAddr});}
    catch{payload=await apiGet(`./api/cockpit/autopilot?focus=${encodeURIComponent(poolAddr)}`);}
    if(state.detailPool!==poolAddr)return;
    applyWarRoomPayload(payload);connectStream();await loadDetailCandles();
  }catch{}
}
function backToOverview(){
  state.view='overview';setPaperControlsVisible(true);const ls=$('liveScreen');if(ls)ls.hidden=true;$('detailScreen').hidden=true;const ov=$('overviewScreen');ov.hidden=false;ov.classList.remove('view-enter');void ov.offsetWidth;ov.classList.add('view-enter');
  $('navLiveBtn')?.classList.remove('active');$('navDetailBtn').classList.remove('active');$('navOverviewBtn').classList.add('active');if(state.data)updateOverviewDom(state.data); }
async function loadDetailCandles(){
  const poolAddr=rawPoolOf(state.detailPool);if(!poolAddr)return;
  try{
    const res=await apiGet(`./api/cockpit/candles?pool=${encodeURIComponent(poolAddr)}&tf=${state.detailTimeframe}`);
    if(rawPoolOf(state.detailPool)===poolAddr)state.detailCandles=res.candles||[];
  }catch{}
}
function updateDetailDom(d){
  const focus=d.focus||{},m=focus.market,bot=focus.bot,cand=focus.candidate,tabsHost=$('detailFleetTabs'); tabsHost.replaceChildren();
  for(const b of d.activeBots||[]){
    const bKey=b.botKey||b.pool,pill=document.createElement('button');pill.type='button';
    pill.className='dt-pool-pill mono'+(bKey===state.detailPool?' active':'');
    pill.textContent=`[${b.strategyLabel||'均衡'}] ${b.symbolX}/SOL (${b.pnlSol>=0?'+':''}${b.pnlPct.toFixed(2)}%)`;
    pill.onclick=()=>openPoolDetail(bKey);tabsHost.append(pill); }
  const quoteLabel='SOL';
  $('dtPairName').textContent=`${bot?.strategyName?`[${bot.strategyName}] `:''}${m?.symbolX||bot?.symbolX||cand?.symbolX||shortAddr(rawPoolOf(state.detailPool))} / ${quoteLabel}`;
  $('dtPriceTag').textContent=m?`${fmtPrice(m.activePrice)} ${quoteLabel} (Bin #${m.activeId} · ${m.binStep}bps)`:'正在拉取主网深度…';
  $('dtSlotTag').textContent=m?`Slot #${Number(m.slot).toLocaleString()}`:'Slot —'; const ly=bot?.layers||cand?.layers||{};
  $('ly1').textContent=ly.l1Depth||(m?`Active #${m.activeId} · 深度 ${m.exitDepthQuote.toFixed(2)} ${quoteLabel}`:'探测中');
  $('ly2').textContent=ly.l2Regime||bot?.regime||cand?.regime||'评估中';
  $('ly3').textContent=ly.l3Budget||`槽位预算 ${(d.summary.initialVaultSol/d.summary.maxConcurrentBots).toFixed(2)} SOL`;
  $('ly4').textContent=ly.l4Forecast||(cand?`24h 费效 ${cand.feeTvl24hPct.toFixed(2)}%`:'—');
  $('ly5').textContent=ly.l5Utility||(bot?`${bot.shape.toUpperCase()} [${bot.lowerBinId}~${bot.upperBinId}]`:'—');
  $('ly6').textContent=ly.l6Ledger||'纯 SOL 本位 128-bit Q64 精确份额账本';
  renderDetailAttribution(bot,cand);renderDetailXray(focus.poolReceipts||[],d.interceptedReceipts||[]); }
function renderDetailAttribution(bot,cand){
  const host=$('dtPositionBody'); if(!bot){
    $('dtBotStatusBadge').textContent=cand?.gateNote||'雷达监控态（未分配做市槽位）';
    host.innerHTML=`<div class="attr-box" style="grid-column:1/-1"><span>未建仓原因 / 门禁评估</span><strong>${esc(cand?.gateNote||cand?.rejectReason||'等待空闲槽位或链上深度核验')}</strong></div>`;
    return; }
  $('dtBotStatusBadge').textContent=bot.inRange?'● AI 自动驻场高频收息中':'⚡ 价格越界，监控移仓门禁中'; const sign=bot.pnlSol>=0?'+':''; const items=[
  ['所属托管策略',bot.strategyName||bot.strategyLabel||'均衡六层自适应'],
  ['初始划拨(含租金)',`${bot.allocatedSol.toFixed(4)} SOL (含 ${Number(bot.lockedRentSol||0.0574).toFixed(4)} 租金)`],
  ['当前实时估值',`${bot.currentValueSol.toFixed(4)} SOL`], ['纯SOL浮动损益',`${sign}${bot.pnlSol.toFixed(4)} SOL (${sign}${bot.pnlPct.toFixed(2)}%)`],
  ['真实稀释手续费',`+${(bot.unclaimedFeeSol||0).toFixed(6)} SOL`], ['池内买盘 SOL',`${bot.currentY.toFixed(4)} SOL (${(bot.solRatioPct||0).toFixed(0)}%)`],
  ['池内卖盘代币',`${fmtNum(bot.currentX,1)} ${bot.symbolX}`], ['被动吃单 / 移仓',`${bot.passiveFillCount||0} 次 / ${bot.rebalanceCount||0} 次`]
]; host.replaceChildren();
  for(const [k,v] of items){const d=document.createElement('div');d.className='attr-box';d.innerHTML=`<span>${esc(k)}</span><strong>${esc(v)}</strong>`;host.append(d);}
}
function renderDetailXray(poolReceipts,allReceipts){
  const list=poolReceipts.length?poolReceipts:allReceipts,tabs=$('dtReceiptTabs'),body=$('dtXrayBody');
  if(!list.length){tabs.innerHTML='';body.innerHTML='<div style="padding:18px;text-align:center;color:var(--text-dim)">暂无拦截报文记录</div>';return;}
  if(!state.selectedReceiptId||!list.some(r=>r.id===state.selectedReceiptId))state.selectedReceiptId=list[0].id; tabs.replaceChildren();
  for(const r of list.slice(0,12)){
    const b=document.createElement('button');b.type='button';b.className='rx-tab-btn'+(r.id===state.selectedReceiptId?' active':'');
    b.textContent=`${r.pair} · ${r.type.replace('AUTO_','')}`;
    b.onclick=()=>{state.selectedReceiptId=r.id;renderDetailXray(poolReceipts,allReceipts);};tabs.append(b); }
  const rx=list.find(r=>r.id===state.selectedReceiptId)||list[0],xr=rx.xray;if(!xr)return;
  body.innerHTML=`<div class="xray-seal"><span>🛡️ SIGN GATE INTERCEPTED · 0 链上广播</span><span>${Number(xr.packetBytes)||0} / ${Number(xr.packetLimit)||1232} Bytes</span></div><div style="color:var(--text-sec)">${esc(rx.summary)}</div><div style="color:var(--text-dim)">SHA-256: ${esc(xr.messageHash)}</div><div style="color:var(--text-dim)">签名槽校验: ${xr.allSignaturesZeroed?'64B 全零 (未签名安全态)':'未签名'} · 预算 ${Number(xr.computeUnits||0).toLocaleString()} CU</div>`;
  for(const ix of xr.instructions||[]){
    const card=document.createElement('div');card.className='xray-ix-card';
    card.innerHTML=`<div class="xray-ix-head"><span>#${Number(ix.index)||0} ${esc(ix.programLabel)} :: ${esc(ix.name)}</span><span>0x${esc(ix.discriminatorHex)} (${Number(ix.dataLength)||0}B)</span></div><div style="color:var(--text-sec)">args: ${esc(JSON.stringify(ix.decodedArgs))}</div>`;
    body.append(card); }
  const wire=document.createElement('div');wire.className='xray-wire';wire.textContent=`Unsigned VersionedTransaction (Base64): ${xr.wireBase64}`;body.append(wire);
}
const bgPhotons=Array.from({length:52},(_,i)=>({x:hashFloat('px'+i),y:hashFloat('py'+i),speed:0.00025+hashFloat('ps'+i)*0.0006,size:1+hashFloat('pr'+i)*2.1,hue:i%3===0?'#00ffd1':i%3===1?'#a855f7':'#ff2e93',phase:hashFloat('pp'+i)*Math.PI*2}));
function drawBackgroundHolo(now){
  const f=fitCanvas($('bgHoloCanvas'));if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);const t=now*0.00035; for(const b of [
  {x:w*(0.24+Math.sin(t)*0.08),y:h*(0.18+Math.cos(t*0.8)*0.06),r:Math.max(w,h)*0.38,col:'rgba(0,255,209,0.065)'},
  {x:w*(0.78+Math.cos(t*0.7)*0.08),y:h*(0.24+Math.sin(t*0.9)*0.07),r:Math.max(w,h)*0.42,col:'rgba(168,85,247,0.075)'},
  {x:w*(0.52+Math.sin(t*1.1)*0.1),y:h*0.82,r:Math.max(w,h)*0.36,col:'rgba(255,46,147,0.045)'}
]){const g=ctx.createRadialGradient(b.x,b.y,0,b.x,b.y,b.r);g.addColorStop(0,b.col);g.addColorStop(1,'transparent');ctx.fillStyle=g;ctx.fillRect(0,0,w,h);}
  const horizonY=h*0.48,vanishX=w*0.5; ctx.save();ctx.strokeStyle='rgba(0,255,209,0.11)';ctx.lineWidth=1;
  for(let i=-14;i<=14;i++){ctx.beginPath();ctx.moveTo(vanishX+i*38,horizonY);ctx.lineTo(vanishX+i*205,h);ctx.stroke();}
  const scroll=(now*0.042)%1;
  for(let k=0;k<11;k++){const p=(k+scroll)/11,yy=horizonY+p*p*(h-horizonY);ctx.strokeStyle=`rgba(0,255,209,${(p*0.16).toFixed(3)})`;ctx.beginPath();ctx.moveTo(0,yy);ctx.lineTo(w,yy);ctx.stroke();}
  for(let s=0;s<6;s++){
    const lane=((s*5)%17)-8,prog=(now*(0.00038+s*0.00009)+s*0.21)%1,p0=prog*prog,p1=Math.min(1,(prog+0.12)*(prog+0.12));
    const x0=vanishX+lane*(38+167*p0),y0=horizonY+p0*(h-horizonY),x1=vanishX+lane*(38+167*p1),y1=horizonY+p1*(h-horizonY);
    const lg=ctx.createLinearGradient(x0,y0,x1,y1);lg.addColorStop(0,'transparent');lg.addColorStop(1,s%2===0?'rgba(0,255,209,0.7)':'rgba(255,46,147,0.65)');
    ctx.strokeStyle=lg;ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(x0,y0);ctx.lineTo(x1,y1);ctx.stroke(); }
  ctx.restore(); for(const pt of bgPhotons){
    pt.y-=pt.speed;if(pt.y<-0.02)pt.y=1.02; ctx.globalAlpha=Math.max(0.08,0.25+0.45*Math.sin(now*0.003+pt.phase));ctx.fillStyle=pt.hue;
    ctx.beginPath();ctx.arc(pt.x*w+Math.sin(now*0.0012+pt.phase)*18,pt.y*h,pt.size,0,Math.PI*2);ctx.fill(); }
  ctx.globalAlpha=1; }
function drawRadarDish(now){
  const f=fitCanvas($('radarSweepCanvas'));if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);const cx=w*0.5,cy=h*0.47,R=Math.min(w,h)*0.41;
  ctx.strokeStyle='rgba(0,255,209,0.18)';ctx.lineWidth=1; for(const frac of [0.35,0.68,1]){ctx.beginPath();ctx.arc(cx,cy,R*frac,0,Math.PI*2);ctx.stroke();}
  ctx.strokeStyle='rgba(0,255,209,0.12)';ctx.beginPath();ctx.moveTo(cx-R,cy);ctx.lineTo(cx+R,cy);ctx.moveTo(cx,cy-R);ctx.lineTo(cx,cy+R);ctx.stroke();
  const sweepAngle=(now*0.0024)%(Math.PI*2); ctx.save();ctx.translate(cx,cy);ctx.rotate(sweepAngle);
  for(let i=0;i<18;i++){ctx.beginPath();ctx.moveTo(0,0);ctx.arc(0,0,R,(-(i+1)/18)*0.85,(-i/18)*0.85);ctx.closePath();ctx.fillStyle=`rgba(0,255,209,${(0.22*(1-i/18)).toFixed(3)})`;ctx.fill();}
  ctx.strokeStyle='#00ffd1';ctx.lineWidth=1.6;ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(R,0);ctx.stroke();ctx.restore();
  for(const p of (state.data?.radarPools||[]).slice(0,32)){
    const ang=hashFloat(p.pool)*Math.PI*2,dist=(0.2+(1-Math.min(99,p.score||30)/100)*0.74)*R,bx=cx+Math.cos(ang)*dist,by=cy+Math.sin(ang)*dist;
    let dA=(sweepAngle-ang)%(Math.PI*2);if(dA<0)dA+=Math.PI*2;const ping=dA<0.9?1-dA/0.9:0;
    ctx.fillStyle=p.botActive?'#ffc83b':p.stage==='QUALIFIED'?`rgba(0,255,209,${(0.45+ping*0.55).toFixed(2)})`:`rgba(255,77,121,${(0.28+ping*0.4).toFixed(2)})`;
    ctx.beginPath();ctx.arc(bx,by,p.botActive?3.2:p.stage==='QUALIFIED'?2.2:1.6,0,Math.PI*2);ctx.fill();
    if(p.botActive&&ping>0.05){ctx.strokeStyle=`rgba(255,200,59,${ping.toFixed(2)})`;ctx.lineWidth=1.2;ctx.beginPath();ctx.arc(bx,by,3.5+(1-ping)*9,0,Math.PI*2);ctx.stroke();}
  }
}
function stepParticles(ctx,arr,spawnOk,maxLen,x,baseLineY,spread,r){
  if(spawnOk&&arr.length<maxLen)arr.push({x:x+(Math.random()-0.5)*spread,y:baseLineY-Math.random()*20,vx:(Math.random()-0.5)*0.7,vy:-(0.6+Math.random()),life:1,col:Math.random()>0.42?'#ffc83b':'#00ffd1'});
  for(let i=arr.length-1;i>=0;i--){
    const p=arr[i];p.x+=p.vx;p.y+=p.vy;p.life-=0.023; if(p.life<=0){arr.splice(i,1);continue;}
    ctx.globalAlpha=p.life;ctx.fillStyle=p.col;ctx.beginPath();ctx.arc(p.x,p.y,r,0,Math.PI*2);ctx.fill(); }
  ctx.globalAlpha=1; }
function drawPodSpectrum(rec,now){
  const f=fitCanvas(rec.canvas);if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h); const bot=rec.bot,bins=bot?.miniSpectrum||[];if(!bins.length)return;
  const padX=10,topH=16,baseLineY=h*0.74,maxBarH=baseLineY-topH,mirrorMaxH=h-baseLineY-4,colW=(w-padX*2)/bins.length;
  const maxVal=Math.max(1e-6,...bins.map(b=>b.bidSol+b.askSol+b.botSol));
  if(rec.barsLerp.length!==bins.length)rec.barsLerp=bins.map(()=>({bid:0,ask:0,bot:0})); const inIdx=bins.map((b,i)=>b.inBotRange?i:-1).filter(i=>i>=0);
  if(inIdx.length){
    const x0=padX+inIdx[0]*colW,rw=(inIdx[inIdx.length-1]-inIdx[0]+1)*colW,g=ctx.createLinearGradient(0,topH,0,baseLineY);
    g.addColorStop(0,'rgba(168,85,247,0.04)');g.addColorStop(1,'rgba(0,255,209,0.16)');ctx.fillStyle=g;ctx.fillRect(x0,topH,rw,maxBarH);
    ctx.strokeStyle='rgba(0,255,209,0.4)';ctx.lineWidth=1;ctx.strokeRect(x0,topH,rw,maxBarH); }
  let activeX=w*0.5; bins.forEach((b,i)=>{
    const wave=1+Math.sin(now*0.0042+i*0.38)*0.045,lp=rec.barsLerp[i];
    lp.bid+=(((b.bidSol/maxVal)*maxBarH)*wave-lp.bid)*0.16;lp.ask+=(((b.askSol/maxVal)*maxBarH)*wave-lp.ask)*0.16;
    lp.bot+=((b.inBotRange?Math.max(3,((b.botSol/maxVal)*maxBarH)*wave):0)-lp.bot)*0.16;
    const x=padX+i*colW,bw=Math.max(2,colW*0.72),bx=x+(colW-bw)/2;let yCur=baseLineY;
    if(lp.bid>0.4){yCur-=lp.bid;const g=ctx.createLinearGradient(0,yCur,0,baseLineY);g.addColorStop(0,'#00ffd1');g.addColorStop(1,'rgba(0,255,209,0.25)');ctx.fillStyle=g;ctx.fillRect(bx,yCur,bw,lp.bid);}
    if(lp.ask>0.4){yCur-=lp.ask;const g=ctx.createLinearGradient(0,yCur,0,yCur+lp.ask);g.addColorStop(0,'#c084fc');g.addColorStop(1,'rgba(168,85,247,0.3)');ctx.fillStyle=g;ctx.fillRect(bx,yCur,bw,lp.ask);}
    if(lp.bot>0.4){yCur-=lp.bot;ctx.fillStyle='rgba(255,255,255,0.92)';ctx.fillRect(bx,Math.max(topH,yCur),bw,lp.bot);}
    const totalH=lp.bid+lp.ask+lp.bot;
    if(totalH>1){const refH=Math.min(mirrorMaxH,totalH*0.34),rg=ctx.createLinearGradient(0,baseLineY,0,baseLineY+refH);rg.addColorStop(0,b.bidSol>=b.askSol?'rgba(0,255,209,0.26)':'rgba(168,85,247,0.26)');rg.addColorStop(1,'transparent');ctx.fillStyle=rg;ctx.fillRect(bx,baseLineY+1,bw,refH);}
    if(b.isActive)activeX=x+colW*0.5; });
  ctx.strokeStyle='rgba(0,255,209,0.32)';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(padX,baseLineY);ctx.lineTo(w-padX,baseLineY);ctx.stroke();
  const bg=ctx.createLinearGradient(activeX-10,0,activeX+10,0);bg.addColorStop(0,'transparent');bg.addColorStop(0.5,'rgba(255,200,59,0.28)');bg.addColorStop(1,'transparent');
  ctx.fillStyle=bg;ctx.fillRect(activeX-10,topH-4,20,baseLineY-topH+8);
  ctx.strokeStyle='#ffc83b';ctx.lineWidth=1.6;ctx.beginPath();ctx.moveTo(activeX,topH-4);ctx.lineTo(activeX,baseLineY+4);ctx.stroke();
  stepParticles(ctx,rec.particles,bot.inRange&&Math.random()<0.28,22,activeX,baseLineY,8,1.7);
  ctx.font='600 9.5px "JetBrains Mono", monospace';ctx.fillStyle='#94a9c9';ctx.textAlign='left';ctx.fillText(`${bot.shape.toUpperCase()} [${bot.lowerBinId}~${bot.upperBinId}]`,padX+4,11.5);
  ctx.fillStyle='#ffc83b';ctx.textAlign='right';ctx.fillText(`Active #${bot.activeId} · ${fmtPrice(bot.currentPrice)}`,w-padX-4,11.5); }
function drawStrategySparkline(rec,now){
  const f=fitCanvas(rec.canvas);if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);
  const pts=rec.strat?.sparkline||[],base=rec.strat?.initialVaultSol||20,col=ACCENT_HEX[rec.strat?.accent]||'#ffc83b';
  const vals=pts.map(p=>p.nav).concat([base]);let lo=Math.min(...vals,base*0.998),hi=Math.max(...vals,base*1.002);
  const span=hi-lo||0.02;lo-=span*0.18;hi+=span*0.18; const xOf=i=>6+(i/Math.max(1,pts.length-1))*(w-14),yOf=v=>5+((hi-v)/(hi-lo))*(h-10);
  ctx.strokeStyle='rgba(148,169,201,0.2)';ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(6,yOf(base));ctx.lineTo(w-8,yOf(base));ctx.stroke();ctx.setLineDash([]);
  if(pts.length>1){
    ctx.beginPath();pts.forEach((p,i)=>i===0?ctx.moveTo(xOf(i),yOf(p.nav)):ctx.lineTo(xOf(i),yOf(p.nav))); ctx.strokeStyle=col;ctx.lineWidth=1.8;ctx.stroke();
    const lx=xOf(pts.length-1),ly=yOf(pts[pts.length-1].nav),pr=2.5+((now*0.008)%6);
    ctx.strokeStyle=col;ctx.globalAlpha=Math.max(0,1-(pr-2.5)/6);ctx.beginPath();ctx.arc(lx,ly,pr,0,Math.PI*2);ctx.stroke();
    ctx.globalAlpha=1;ctx.fillStyle=col;ctx.beginPath();ctx.arc(lx,ly,2.6,0,Math.PI*2);ctx.fill(); }
}
function drawOverviewEquity(now){
  const f=fitCanvas($('ovEquityCanvas'));if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);
  const curve=state.data?.portfolioCurve||[],baseline=20;if(!curve.length)return; const padL=14,padR=76,padT=16,padB=18,plotW=w-padL-padR,plotH=h-padT-padB;
  const series=[{key:'conservative',col:'#00ffd1',width:1.7},{key:'balanced',col:'#c084fc',width:1.7},{key:'aggressive',col:'#ffc83b',width:1.7},{key:'sol_sniper',col:'#ff2e93',width:1.8},{key:'alpha_portfolio',col:'#34d399',width:3.0}];
  const vals=curve.flatMap(p=>series.map(s=>p[s.key]??20).concat([baseline]));
  let lo=Math.min(...vals,baseline*0.997),hi=Math.max(...vals,baseline*1.003);const span=hi-lo||0.02;lo-=span*0.18;hi+=span*0.18;
  const xOf=i=>padL+(i/Math.max(1,curve.length-1))*plotW,yOf=v=>padT+((hi-v)/(hi-lo))*plotH;
  ctx.save();ctx.setLineDash([4,4]);ctx.strokeStyle='rgba(148,169,201,0.3)';ctx.beginPath();ctx.moveTo(padL,yOf(baseline));ctx.lineTo(w-padR,yOf(baseline));ctx.stroke();ctx.restore();
  series.forEach((sr,sIdx)=>{
    if(curve.length>1){
      ctx.beginPath();curve.forEach((p,i)=>i===0?ctx.moveTo(xOf(i),yOf(p[sr.key]??baseline)):ctx.lineTo(xOf(i),yOf(p[sr.key]??baseline)));
      ctx.save();ctx.shadowColor=sr.col;ctx.shadowBlur=sr.width>2.2?14:8;ctx.strokeStyle=sr.col;ctx.lineWidth=sr.width;ctx.stroke();ctx.restore();
      const prog=((now*0.00052+sIdx*0.33)%1)*(curve.length-1),i0=Math.floor(prog),frac=prog-i0,i1=Math.min(curve.length-1,i0+1);
      const sx=xOf(i0)+(xOf(i1)-xOf(i0))*frac,sy=yOf(curve[i0][sr.key]??baseline)+(yOf(curve[i1][sr.key]??baseline)-yOf(curve[i0][sr.key]??baseline))*frac;
      ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(sx,sy,2.2,0,Math.PI*2);ctx.fill(); }
    const lastVal=curve[curve.length-1][sr.key]??baseline,lx=curve.length>1?xOf(curve.length-1):w*0.5,ly=yOf(lastVal);
    ctx.fillStyle=sr.col;ctx.beginPath();ctx.arc(lx,ly,3.2,0,Math.PI*2);ctx.fill();
    ctx.font='700 9.5px "JetBrains Mono", monospace';ctx.textAlign='left';ctx.fillText(lastVal.toFixed(3),w-padR+6,ly+3+(sIdx-1)*2); }); }
function drawDetailCandles(now){
  const f=fitCanvas($('dtCandleCanvas'));if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);
  const m=state.data?.focus?.market,bot=state.data?.focus?.bot,candles=state.detailCandles;if(!m||!candles.length)return;
  const padL=16,padR=94,padT=18,padB=26,plotW=w-padL-padR,plotH=h-padT-padB; const prices=candles.flatMap(c=>[c.low,c.high]).concat([m.activePrice]);
  let lo=Math.min(...prices),hi=Math.max(...prices);const span=hi-lo||hi*0.02||1e-6;lo=Math.max(0,lo-span*0.16);hi+=span*0.16;
  const xOf=i=>padL+((i+0.5)/candles.length)*plotW,yOf=p=>padT+((hi-p)/(hi-lo))*plotH; ctx.font='500 10px "JetBrains Mono", monospace';
  for(let i=0;i<=4;i++){const val=lo+((hi-lo)*i)/4,yy=yOf(val);ctx.strokeStyle='rgba(94,162,255,0.09)';ctx.beginPath();ctx.moveTo(padL,yy);ctx.lineTo(w-padR,yy);ctx.stroke();ctx.fillStyle='#8d9fb8';ctx.textAlign='left';ctx.fillText(fmtPrice(val),w-padR+7,yy+3.5);}
  if(bot){
    const pLo=m.activePrice*(1+m.binStep/10000)**(bot.lowerBinId-m.activeId),pHi=m.activePrice*(1+m.binStep/10000)**(bot.upperBinId-m.activeId);
    const yTop=Math.max(padT,Math.min(h-padB,yOf(pHi))),yBot=Math.max(padT,Math.min(h-padB,yOf(pLo))); if(yBot>yTop){
      const sx=((now*0.18)%(plotW+240))-120,g=ctx.createLinearGradient(padL+sx-90,0,padL+sx+90,0);
      g.addColorStop(0,'rgba(0,255,209,0.06)');g.addColorStop(0.5,'rgba(0,255,209,0.18)');g.addColorStop(1,'rgba(168,85,247,0.07)');
      ctx.fillStyle=g;ctx.fillRect(padL,yTop,plotW,Math.max(3,yBot-yTop));ctx.strokeStyle='rgba(0,255,209,0.5)';ctx.strokeRect(padL,yTop,plotW,Math.max(3,yBot-yTop));
      ctx.fillStyle='#00ffd1';ctx.fillText(`AI 做市能量带 ${bot.shape.toUpperCase()} [${bot.lowerBinId} ~ ${bot.upperBinId}]`,padL+8,yTop+13); }
  }
  const maxVol=Math.max(1e-9,...candles.map(c=>c.volume||0)),bw=Math.max(2.5,Math.min(13,(plotW/candles.length)*0.64)); candles.forEach((c,idx)=>{
    const xx=xOf(idx),up=c.close>=c.open,col=up?'#00ffd1':'#ff4d79';
    if(c.volume>0){const vh=(c.volume/maxVol)*38;ctx.fillStyle=up?'rgba(0,255,209,0.14)':'rgba(255,77,121,0.14)';ctx.fillRect(xx-bw/2,h-padB-vh,bw,vh);}
    ctx.strokeStyle=col;ctx.lineWidth=1.2;ctx.beginPath();ctx.moveTo(xx,yOf(c.high));ctx.lineTo(xx,yOf(c.low));ctx.stroke();
    ctx.fillStyle=col;ctx.fillRect(xx-bw/2,Math.min(yOf(c.open),yOf(c.close)),bw,Math.max(1.6,Math.abs(yOf(c.open)-yOf(c.close)))); });
  const yCur=yOf(m.activePrice),lastX=xOf(candles.length-1),pulse=3.5+((now*0.01)%9);
  ctx.save();ctx.setLineDash([4,3]);ctx.strokeStyle='#ffc83b';ctx.beginPath();ctx.moveTo(padL,yCur);ctx.lineTo(w-padR,yCur);ctx.stroke();ctx.restore();
  ctx.strokeStyle=`rgba(255,200,59,${(1-(pulse-3.5)/9).toFixed(2)})`;ctx.beginPath();ctx.arc(lastX,yCur,pulse,0,Math.PI*2);ctx.stroke();
  ctx.fillStyle='#ffc83b';ctx.fillRect(w-padR+2,yCur-9,88,18);ctx.fillStyle='#171002';ctx.font='700 10px "JetBrains Mono", monospace';ctx.fillText(fmtPrice(m.activePrice),w-padR+6,yCur+3.5);
  let tc=candles[candles.length-1]; if(state.candleHoverX!=null){
    const idx=Math.max(0,Math.min(candles.length-1,Math.floor(((state.candleHoverX-padL)/plotW)*candles.length)));tc=candles[idx];
    const hx=xOf(idx);ctx.strokeStyle='rgba(255,255,255,0.28)';ctx.beginPath();ctx.moveTo(hx,padT);ctx.lineTo(hx,h-padB);ctx.stroke(); }
  if(tc){
    const chg=((tc.close-tc.open)/tc.open)*100;
    $('dtCandleTime').textContent=new Date(tc.timestamp*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
    $('dtO').textContent=fmtPrice(tc.open);$('dtH').textContent=fmtPrice(tc.high);$('dtL').textContent=fmtPrice(tc.low);$('dtC').textContent=fmtPrice(tc.close);
    $('dtDelta').textContent=`${chg>=0?'+':''}${chg.toFixed(2)}%`;$('dtDelta').style.color=chg>=0?'var(--cyan)':'var(--coral)'; }
}
function drawDetailQuantumSonar(now){
  const f=fitCanvas($('dtBinSonarCanvas'));if(!f)return; const {ctx,w,h}=f;ctx.clearRect(0,0,w,h);
  const m=state.data?.focus?.market,bot=state.data?.focus?.bot,bins=m?.nearbyBins||[];if(!m||!bins.length)return;
  const botMap=new Map((bot?.bins||[]).map(b=>[b.binId,b]));
  const padL=24,padR=24,padT=26,baseLineY=h*0.72,maxBarH=baseLineY-padT,mirrorMaxH=h-baseLineY-18,plotW=w-padL-padR,colW=plotW/bins.length;
  const maxVal=Math.max(1e-6,...bins.map(b=>{const bb=botMap.get(b.binId);return b.valueInQuote+(bb?(bb.currentY||0)+(bb.currentX||0)*m.activePrice:0);}));
  if(state.sonarBarsLerp.length!==bins.length)state.sonarBarsLerp=bins.map(()=>({bid:0,ask:0,bot:0})); if(bot){
    const i0=Math.max(0,bins.findIndex(b=>b.binId>=bot.lowerBinId));let i1=bins.findIndex(b=>b.binId>bot.upperBinId);if(i1===-1)i1=bins.length; if(i1>i0){
      const rx=padL+i0*colW,rw=(i1-i0)*colW,g=ctx.createLinearGradient(0,padT,0,baseLineY);
      g.addColorStop(0,'rgba(168,85,247,0.05)');g.addColorStop(1,'rgba(0,255,209,0.15)');ctx.fillStyle=g;ctx.fillRect(rx,padT,rw,maxBarH);
      ctx.strokeStyle='rgba(0,255,209,0.5)';ctx.strokeRect(rx,padT,rw,maxBarH);
      ctx.font='700 10.5px "JetBrains Mono", monospace';ctx.fillStyle='#00ffd1';ctx.textAlign='left';ctx.fillText(`AI 量子持仓区间 [${bot.lowerBinId} ~ ${bot.upperBinId}] (${bot.binCount}格)`,rx+8,padT+14);
    }
  }
  let activeX=w*0.5,hoveredIdx=state.sonarHoverX!=null?Math.max(0,Math.min(bins.length-1,Math.floor(((state.sonarHoverX-padL)/plotW)*bins.length))):-1;
  bins.forEach((b,idx)=>{
    const wave=1+Math.sin(now*0.0038+idx*0.26)*0.038,bb=botMap.get(b.binId),botVal=bb?(bb.currentY||0)+(bb.currentX||0)*m.activePrice:0,lp=state.sonarBarsLerp[idx];
    lp.bid+=(((b.yHuman/maxVal)*maxBarH)*wave-lp.bid)*0.16;lp.ask+=((((b.xHuman*b.price)/maxVal)*maxBarH)*wave-lp.ask)*0.16;
    lp.bot+=((bb?Math.max(3.5,((botVal/maxVal)*maxBarH)*wave):0)-lp.bot)*0.16;
    const x=padL+idx*colW,bw=Math.max(2,colW*0.76),bx=x+(colW-bw)/2;let yCur=baseLineY;
    if(idx===hoveredIdx){ctx.fillStyle='rgba(255,255,255,0.07)';ctx.fillRect(x,padT,colW,maxBarH+mirrorMaxH);}
    if(lp.bid>0.4){yCur-=lp.bid;const g=ctx.createLinearGradient(0,yCur,0,baseLineY);g.addColorStop(0,'#00ffd1');g.addColorStop(1,'rgba(0,255,209,0.25)');ctx.fillStyle=g;ctx.fillRect(bx,yCur,bw,lp.bid);ctx.fillStyle='#a7f3d0';ctx.fillRect(bx,yCur,bw,1.5);}
    if(lp.ask>0.4){yCur-=lp.ask;const g=ctx.createLinearGradient(0,yCur,0,yCur+lp.ask);g.addColorStop(0,'#c084fc');g.addColorStop(1,'rgba(168,85,247,0.28)');ctx.fillStyle=g;ctx.fillRect(bx,yCur,bw,lp.ask);ctx.fillStyle='#f3e8ff';ctx.fillRect(bx,yCur,bw,1.5);}
    if(lp.bot>0.4){yCur-=lp.bot;ctx.fillStyle='#fff';ctx.fillRect(bx,Math.max(padT,yCur),bw,lp.bot);}
    const totalH=lp.bid+lp.ask+lp.bot;
    if(totalH>1){const refH=Math.min(mirrorMaxH,totalH*0.36),rg=ctx.createLinearGradient(0,baseLineY,0,baseLineY+refH);rg.addColorStop(0,b.yHuman>=b.xHuman*b.price?'rgba(0,255,209,0.28)':'rgba(168,85,247,0.28)');rg.addColorStop(1,'transparent');ctx.fillStyle=rg;ctx.fillRect(bx,baseLineY+1.5,bw,refH);}
    if(b.binId===m.activeId)activeX=x+colW*0.5; }); if(hoveredIdx>=0){
    const hb=bins[hoveredIdx],hbb=botMap.get(hb.binId);
    $('dtBinHoverReadout').textContent=`Bin #${hb.binId}${hb.binId===m.activeId?' [ACTIVE]':''} · Q64价 ${fmtPrice(hb.price)} SOL · 链上买盘 ${hb.yHuman.toFixed(4)} SOL / 卖盘 ${fmtNum(hb.xHuman,1)} ${m.symbolX}${hbb?` · 战舰份额 ${(hbb.poolSharePct||0).toFixed(2)}%`:''}`;
  }
  ctx.strokeStyle='rgba(0,255,209,0.4)';ctx.beginPath();ctx.moveTo(padL,baseLineY);ctx.lineTo(w-padR,baseLineY);ctx.stroke();
  const lg=ctx.createLinearGradient(activeX-16,0,activeX+16,0);lg.addColorStop(0,'transparent');lg.addColorStop(0.5,'rgba(255,200,59,0.32)');lg.addColorStop(1,'transparent');
  ctx.fillStyle=lg;ctx.fillRect(activeX-16,padT-6,32,maxBarH+12);
  ctx.strokeStyle='#ffc83b';ctx.lineWidth=1.8;ctx.beginPath();ctx.moveTo(activeX,padT-8);ctx.lineTo(activeX,baseLineY+8);ctx.stroke();
  ctx.fillStyle='rgba(255,200,59,0.22)';ctx.fillRect(activeX-44,4,88,17);ctx.font='700 10px "JetBrains Mono", monospace';ctx.fillStyle='#ffc83b';ctx.textAlign='center';ctx.fillText(`Active #${m.activeId}`,activeX,15.5);
  stepParticles(ctx,state.sonarParticles,Math.random()<0.35,28,activeX,baseLineY,12,1.9);
  ctx.font='500 10px "JetBrains Mono", monospace';ctx.fillStyle='#5a6e8f';ctx.textAlign='left';ctx.fillText(`Bin ${bins[0].binId} (${fmtPrice(bins[0].price)})`,padL,h-5);
  ctx.textAlign='right';ctx.fillText(`Bin ${bins[bins.length-1].binId} (${fmtPrice(bins[bins.length-1].price)})`,w-padR,h-5); }
function masterLoop(now){
  drawBackgroundHolo(now);
  const tw=state.tweens;tw.nav.cur+=(tw.nav.target-tw.nav.cur)*0.12;tw.deployed.cur+=(tw.deployed.target-tw.deployed.cur)*0.12;tw.fees.cur+=(tw.fees.target-tw.fees.cur)*0.12;
  if(state.view==='overview'){
    $('ovTotalNav').textContent=`${tw.nav.cur.toFixed(4)} SOL`;
    $('ovDeployed').textContent=`${tw.deployed.cur.toFixed(4)} SOL (${(state.data?.summary?.utilizationPct||0).toFixed(0)}%)`;
    $('ovFeesEarned').textContent=`+${tw.fees.cur.toFixed(6)} SOL`; drawRadarDish(now);drawOverviewEquity(now);
    for(const rec of state.stratRegistry.values())drawStrategySparkline(rec,now); for(const rec of state.podRegistry.values())drawPodSpectrum(rec,now);
  }else if(state.view==='detail'){drawDetailCandles(now);drawDetailQuantumSonar(now);}
  requestAnimationFrame(masterLoop); }
$('dtCandleCanvas').addEventListener('pointermove',ev=>{state.candleHoverX=ev.clientX-ev.currentTarget.getBoundingClientRect().left;});
$('dtCandleCanvas').addEventListener('pointerleave',()=>{state.candleHoverX=null;});
$('dtBinSonarCanvas').addEventListener('pointermove',ev=>{state.sonarHoverX=ev.clientX-ev.currentTarget.getBoundingClientRect().left;});
$('dtBinSonarCanvas').addEventListener('pointerleave',()=>{state.sonarHoverX=null;$('dtBinHoverReadout').textContent='移动鼠标掠过量子光谱柱，实时透视单 Bin 精确 Q64 定点价格、链上 SOL 买盘储备与真实稀释份额占比';});
$('navOverviewBtn').addEventListener('click',backToOverview); $('btnBackOverview').addEventListener('click',backToOverview);
$('navDetailBtn').addEventListener('click',()=>{const p=state.detailPool||state.data?.activeBots?.[0]?.botKey||state.data?.radarPools?.[0]?.pool;if(p)openPoolDetail(p);});
$('strategyFilterTabs').addEventListener('click',ev=>{const b=ev.target.closest('button[data-sfilter]');if(b)setStrategyFilter(b.dataset.sfilter);});
$('radarFilterTabs').addEventListener('click',ev=>{
  const b=ev.target.closest('button[data-rfilter]');if(!b)return; state.radarFilter=b.dataset.rfilter;
  for(const btn of $('radarFilterTabs').querySelectorAll('button[data-rfilter]'))btn.classList.toggle('active',btn===b);
  if(state.data)renderOverviewRadarTable(state.data.radarPools||[]); }); $('dtTfGroup').addEventListener('click',ev=>{
  const b=ev.target.closest('button[data-tf]');if(!b)return; state.detailTimeframe=b.dataset.tf;
  for(const btn of $('dtTfGroup').querySelectorAll('button[data-tf]'))btn.classList.toggle('active',btn===b); void loadDetailCandles(); });
$('btnDumpJson')?.addEventListener('click',async ev=>{
  const tok=getCockpitToken();if(!tok)return;
  ev.preventDefault();
  try{
    const res=await fetch('./api/cockpit/dump',{headers:{'X-Cockpit-Token':tok}});
    if(!res.ok)throw new Error(`HTTP ${res.status}`);
    const blob=await res.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=`dlmm-cockpit-dump-${Date.now()}.json`;document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(err){console.error('dump failed',err);}
});
window.addEventListener('cockpit:view-live',()=>{
  state.view='live';setPaperControlsVisible(false);$('overviewScreen').hidden=true;$('detailScreen').hidden=true;
  const ls=$('liveScreen');if(ls){ls.hidden=false;ls.classList.remove('view-enter');void ls.offsetWidth;ls.classList.add('view-enter');}
  $('navOverviewBtn')?.classList.remove('active');$('navDetailBtn')?.classList.remove('active');$('navLiveBtn')?.classList.add('active');
});
window.addEventListener('cockpit:auth-updated',()=>{if(state.view!=='live')connectStream();});
async function boot(){
  if(state.view!=='live'){
    try{applyWarRoomPayload(await apiGet('./api/cockpit/autopilot'));}catch{}
    connectStream();
  }
  requestAnimationFrame(masterLoop); setInterval(()=>{if(state.view==='detail')void loadDetailCandles();},15000); }
void boot();
