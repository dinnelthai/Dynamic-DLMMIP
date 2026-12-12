import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {readdir,readFile,stat} from 'node:fs/promises';
import {join,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {PublicKey} from '@solana/web3.js';
import {fetchIndexedJson,getPoolInfo} from '../market-api.mjs';
import {observeExternalMarket} from '../external-market.mjs';
import {decodeLiveMarketState,quoteSpotSwap,quoteLpDeposit,createCockpitSession} from './simulator-core.mjs';
import {createAutoHunterEngine} from './auto-hunter.mjs';
import {createDirectOnChainFetcher} from './onchain-fetcher.mjs';
import {createAutopilotLogger} from './autopilot-logger.mjs';
const COCKPIT_DIR=fileURLToPath(new URL('./',import.meta.url));
const ROOT=fileURLToPath(new URL('../../../',import.meta.url)),DATA=join(ROOT,'data'),IDL_PATH=join(DATA,'raw','dlmm-idl.json');
const WSOL_MINT='So11111111111111111111111111111111111111112';
const MIME={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};
function isValidBase58Pool(addr){
  if(typeof addr!=='string'||!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim()))return false;
  try{return new PublicKey(addr.trim()).toBase58()===addr.trim();}catch{return false;}
}
function extractFocusPoolPart(raw){
  if(typeof raw!=='string'||!raw.trim())return null;
  const s=raw.trim(),idx=s.indexOf(':');
  return idx>=0?s.slice(idx+1):s;
}
function normalizeHost(hostHeader){
  const raw=String(hostHeader||'').trim().toLowerCase();
  if(!raw)return '';
  if(raw.startsWith('[')){
    const m=raw.match(/^\[([^\]]+)\](?::\d+)?$/);
    return m?m[1]:'';
  }
  const idx=raw.lastIndexOf(':');
  if(idx>0&&raw.indexOf(':')===idx&&/^\d+$/.test(raw.slice(idx+1)))return raw.slice(0,idx);
  return raw;
}
function isLoopbackHost(hostHeader){
  const h=normalizeHost(hostHeader);
  return h==='127.0.0.1'||h==='localhost'||h==='::1';
}
function isTrustedLoopbackAddr(addr){
  const s=String(addr||'').trim().toLowerCase();
  return s==='127.0.0.1'||s==='::1'||s==='::ffff:127.0.0.1';
}
function getClientIp(req){
  const remote=String(req.socket?.remoteAddress||'').trim();
  const xff=String(req.headers?.['x-forwarded-for']||'').trim();
  if(xff&&isTrustedLoopbackAddr(remote)){
    const parts=xff.split(',').map(s=>s.trim()).filter(Boolean);
    if(parts.length)return parts[parts.length-1];
  }
  return remote||'local';
}
function safeTokenEquals(a,b){
  if(typeof a!=='string'||typeof b!=='string'||!a||!b)return false;
  const ba=Buffer.from(a,'utf8'),bb=Buffer.from(b,'utf8');
  return ba.length===bb.length&&timingSafeEqual(ba,bb);
}
export function applyCockpitServerLimits(server){
  server.headersTimeout=10000;
  server.requestTimeout=30000;
  server.keepAliveTimeout=5000;
  server.connectionsCheckingInterval=1000;
  server.maxConnections=64;
  return server;
}
export function createCockpitApp({rootDir=ROOT,dataDir=DATA,idlPath=IDL_PATH,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',enableNetworkRpc=true,authToken=process.env.COCKPIT_AUTH_TOKEN||'',allowedHosts=process.env.COCKPIT_ALLOWED_HOSTS||'',fetcher:optionsFetcher=fetch}={}){
  const sessions=new Map(),marketCache=new Map(),poolMetaCache=new Map(),candleCache=new Map(),candleInFlight=new Map(),liveSlotTicks=new Map(),externalCache=new Map(),autoSseClients=new Set(),rpcIpLimits=new Map();
  const MAX_SSE_CLIENTS=32,MAX_SSE_PER_IP=4,SEC_HEADERS={'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer'};
  const setBounded=(map,key,val,limit)=>{if(map.has(key))map.delete(key);map.set(key,val);while(map.size>limit)map.delete(map.keys().next().value);};
  function isAllowedHost(hostHeader){
    const raw=String(hostHeader||'').trim().toLowerCase(),norm=normalizeHost(raw);
    if(!norm)return false;
    const rawAllowed=allowedHosts||process.env.COCKPIT_ALLOWED_HOSTS||'';
    const allowList=String(rawAllowed).split(',').map(s=>s.trim().toLowerCase()).filter(Boolean);
    if(allowList.length>0){
      return isLoopbackHost(raw)||allowList.some(entry=>entry===raw||normalizeHost(entry)===norm);
    }
    if(!authToken)return isLoopbackHost(raw);
    return true;
  }
  function allowRpcByIp(req){
    const ip=getClientIp(req);
    const now=Date.now(),cur=rpcIpLimits.get(ip);
    if(!cur||now-cur.winStart>60000){setBounded(rpcIpLimits,ip,{winStart:now,count:1},256);return true;}
    if(cur.count>=20)return false;
    cur.count++;return true;
  }
  function isAuthorized(req){
    if(!authToken)return true;
    const authHdr=String(req.headers?.authorization||''),bearer=authHdr.startsWith('Bearer ')?authHdr.slice(7).trim():'';
    const hdrTok=String(req.headers?.['x-cockpit-token']||'').trim();
    return safeTokenEquals(bearer,authToken)||safeTokenEquals(hdrTok,authToken);
  }
  const logger=createAutopilotLogger({dataDir});
  const directFetcher=createDirectOnChainFetcher({idlPath,rpcUrl,fetcher:optionsFetcher,onDiagnostic:ev=>logger.logEvent(ev.type,ev)});
  function getSession(pool){
    const hit=sessions.get(pool);
    if(hit){sessions.delete(pool);sessions.set(pool,hit);return hit;}
    const created=createCockpitSession({initialQuoteCapital:10});
    setBounded(sessions,pool,created,24);
    return created; }
  function recordRealSlotTick(market){
    if(!market?.pool||!(market.activePrice>0))return;
    const arr=liveSlotTicks.get(market.pool)??[],last=arr[arr.length-1],sec=Math.floor((market.receivedAt||Date.now())/1000);
    if(!last||last.slot!==market.slot){arr.push({sec,slot:market.slot,price:market.activePrice});if(arr.length>720)arr.shift();}
    setBounded(liveSlotTicks,market.pool,arr,96);
  }
  async function findStateFile(pool){
    for(const sub of ['live','live-preview']){
      const p=join(dataDir,sub,pool,'state.json'); try{const st=await stat(p);if(st.isFile())return {path:p,mtimeMs:st.mtimeMs,source:sub};}catch{}
    }
    return null; }
  async function loadPoolMarket(pool,{maxAgeMs=20000,allowNetworkFetch=true}={}){
    if(enableNetworkRpc){
      const rpcCached=directFetcher.getCached(pool); if(rpcCached&&rpcCached.ageSeconds*1000<=maxAgeMs)return rpcCached; if(allowNetworkFetch){
        const live=await directFetcher.fetchLiveSnapshot(pool,{maxAgeMs}); if(live){recordRealSlotTick(live);if(sessions.has(pool))sessions.get(pool).onMarketSnapshot(live);return live;}
      }
      return rpcCached&&rpcCached.ageSeconds<=Math.max(120,Math.ceil(maxAgeMs/1000))?rpcCached:null; }
    const found=await findStateFile(pool); if(!found)return null; const cached=marketCache.get(pool);
    if(cached&&cached.mtimeMs===found.mtimeMs&&cached.path===found.path)return cached.market; try{
      const localMarket=await decodeLiveMarketState(JSON.parse(await readFile(found.path,'utf8')),{rootDir,idlPath}); if(localMarket){
        localMarket.captureSource=found.source;localMarket.ageSeconds=0;
        recordRealSlotTick(localMarket);setBounded(marketCache,pool,{mtimeMs:found.mtimeMs,path:found.path,market:localMarket},64);
        if(sessions.has(pool))sessions.get(pool).onMarketSnapshot(localMarket);return localMarket; }
    }catch{}
    return null; }
  async function loadPoolMarketsBatch(poolSpecs,{maxAgeMs=20000,allowNetworkFetch=true}={}){
    const out=new Map(),entries=Array.isArray(poolSpecs)?poolSpecs:[...poolSpecs];
    if(!entries.length)return out;
    if(!enableNetworkRpc){
      await Promise.all(entries.map(async it=>{
        const pool=typeof it==='string'?it:it?.pool; if(!pool)return;
        const m=await loadPoolMarket(pool,{maxAgeMs,allowNetworkFetch}); if(m)out.set(pool,m);
      }));
      return out;
    }
    if(!allowNetworkFetch){
      for(const it of entries){
        const pool=typeof it==='string'?it:it?.pool,ageCap=typeof it==='object'&&Number.isFinite(it?.maxAgeMs)?it.maxAgeMs:maxAgeMs;
        const c=directFetcher.getCached(pool); if(c&&c.ageSeconds*1000<=ageCap)out.set(pool,c);
      }
      return out;
    }
    const batchMap=await directFetcher.fetchBatchLiveSnapshots(entries,{maxAgeMs});
    for(const [pool,live] of batchMap.entries()){
      if(live){recordRealSlotTick(live);out.set(pool,live);}
    }
    return out;
  }
  async function fetchPoolMeta(market){
    if(!market)return null; const hit=poolMetaCache.get(market.pool);if(hit&&Date.now()-hit.at<60000)return hit.info;
    try{const info=await getPoolInfo(market);setBounded(poolMetaCache,market.pool,{at:Date.now(),info},128);return info;}
    catch{
      const fb={pool:market.pool,tokenX:{mint:market.mintX,symbol:market.mintX.slice(0,4).toUpperCase(),name:'Token X',decimals:market.decimalsX},tokenY:{mint:market.mintY,symbol:market.quoteSymbol,name:market.quoteSymbol,decimals:market.decimalsY},tvl:null,volume24h:null,fees24h:null,dynamicFeePct:market.feeParams.totalFeeBps/100};
      setBounded(poolMetaCache,market.pool,{at:Date.now(),info:fb},128);return fb; }
  }
  async function listAvailablePools(){
    if(enableNetworkRpc)return []; const seen=new Set(),out=[]; for(const sub of ['live','live-preview']){
      let entries=[];try{entries=await readdir(join(dataDir,sub),{withFileTypes:true});}catch{continue;}
      for(const e of entries){
        if(!e.isDirectory()||!isValidBase58Pool(e.name)||seen.has(e.name))continue; seen.add(e.name); try{
          const m=await loadPoolMarket(e.name,{allowNetworkFetch:false});if(!m||m.quoteSymbol!=='SOL')continue;
          out.push({pool:e.name,mintX:m.mintX,source:sub,liveStreaming:true,ageSeconds:0,slot:m.slot,activeId:m.activeId,binStep:m.binStep,activePrice:m.activePrice,symbolX:e.name.slice(0,4),symbolY:'SOL',tvlUsd:65000,volume24hUsd:220000,fees24hUsd:880,dynamicFeeBps:m.feeParams.totalFeeBps});
        }catch{}
      }
    }
    return out; }
  function buildObservedSlotCandles(pool,tf,stepSec,market){
    const bucketMap=new Map(); for(const t of liveSlotTicks.get(pool)??[]){
      const b=Math.floor(t.sec/stepSec)*stepSec,cur=bucketMap.get(b);
      if(!cur)bucketMap.set(b,{timestamp:b,open:t.price,high:t.price,low:t.price,close:t.price,volume:0});
      else{cur.high=Math.max(cur.high,t.price);cur.low=Math.min(cur.low,t.price);cur.close=t.price;}
    }
    if(market?.activePrice>0){
      const nowB=Math.floor(Date.now()/1000/stepSec)*stepSec,cur=bucketMap.get(nowB);
      if(!cur)bucketMap.set(nowB,{timestamp:nowB,open:market.activePrice,high:market.activePrice,low:market.activePrice,close:market.activePrice,volume:0});
      else{cur.high=Math.max(cur.high,market.activePrice);cur.low=Math.min(cur.low,market.activePrice);cur.close=market.activePrice;}
    }
    return {pool,timeframe:tf,source:'MAINNET_RPC_SLOT_OBSERVED',unitAligned:true,candles:[...bucketMap.values()].sort((a,b)=>a.timestamp-b.timestamp)}; }
  function stitchLiveCandle(payload,market,stepSec){
    if(!payload.candles.length)return buildObservedSlotCandles(payload.pool,payload.timeframe,stepSec,market);
    let unitScale=payload.frozenUnitScale,inverted=Boolean(payload.frozenInverted);
    const rawLast=payload.candles[payload.candles.length-1],nowSec=Math.floor(Date.now()/1000);
    if(unitScale==null&&market&&market.activePrice>0&&rawLast?.close>0){
      const ticks=liveSlotTicks.get(payload.pool)??[];
      let matchedTick=null,bestDt=Infinity;
      for(const t of ticks){
        const dt=Math.abs(t.sec-rawLast.timestamp);
        if(dt<=stepSec&&dt<bestDt&&t.price>0){bestDt=dt;matchedTick=t;}
      }
      const refPrice=matchedTick?.price??market.activePrice;
      const ratio=rawLast.close/refPrice,invProd=rawLast.close*refPrice;
      const isUsdSolBand=(ratio>=20&&ratio<=1000)||(ratio>=1/1000&&ratio<=1/20);
      if((ratio>=20||ratio<=0.05)&&Math.abs(invProd-1)<0.15){
        inverted=true;unitScale=1;
      }else{
        unitScale=isUsdSolBand?(refPrice/rawLast.close):1;
      }
      if(matchedTick||Math.abs(nowSec-rawLast.timestamp)<=Math.max(stepSec*6,3600)){
        payload.frozenUnitScale=unitScale;
        payload.frozenInverted=inverted;
      }
    }
    if(!(unitScale>0))unitScale=1;
    let candles=payload.candles.map(c=>{
      if(inverted){
        const o=1/c.open,cl=1/c.close,hi=1/c.low,lo=1/c.high;
        return {...c,open:o*unitScale,high:hi*unitScale,low:lo*unitScale,close:cl*unitScale};
      }
      return {...c,open:c.open*unitScale,high:c.high*unitScale,low:c.low*unitScale,close:c.close*unitScale};
    });
    if(market&&market.activePrice>0){
      const mergePrice=(sec,px)=>{
        if(!(px>0))return;
        const b=Math.floor(sec/stepSec)*stepSec,tail=candles[candles.length-1];
        if(!tail||b>tail.timestamp){
          const prevClose=tail?.close??px;
          candles.push({timestamp:b,open:prevClose,high:Math.max(prevClose,px),low:Math.min(prevClose,px),close:px,volume:0});
        }else if(b===tail.timestamp){
          tail.close=px;tail.high=Math.max(tail.high,px);tail.low=Math.min(tail.low,px);
        }
      };
      const tailTs=candles[candles.length-1]?.timestamp??0;
      for(const t of liveSlotTicks.get(payload.pool)??[])if(t.sec>=tailTs)mergePrice(t.sec,t.price);
      mergePrice(Math.floor((market.receivedAt||Date.now())/1000),market.activePrice);
    }
    return {...payload,unitAligned:true,unitScale,candles:candles.slice(-96)}; }
  function refreshCandleInBackground(pool,tf,stepSec){
    const key=`${pool}:${tf}`; if(candleInFlight.has(key))return candleInFlight.get(key);
    const end=Math.floor(Date.now()/1000),start=end-stepSec*96;
    const job=(async()=>{
      try{
        const raw=await fetchIndexedJson(`/pools/${pool}/ohlcv?timeframe=${tf}&start_time=${start}&end_time=${end}`,{fetcher:optionsFetcher});
        const rows=Array.isArray(raw?.data)?raw.data
          .map(c=>({...c,timestamp:c?.timestamp>1e12?Math.floor(c.timestamp/1000):c?.timestamp}))
          .filter(c=>Number.isFinite(c?.timestamp)&&c.timestamp>0&&Number.isFinite(c?.open)&&c.open>0&&Number.isFinite(c?.high)&&c.high>0&&Number.isFinite(c?.low)&&c.low>0&&Number.isFinite(c?.close)&&c.close>0)
          .sort((a,b)=>a.timestamp-b.timestamp):[];
        const payload={pool,timeframe:tf,source:'METEORA_DATAPI',candles:rows};
        setBounded(candleCache,key,{at:Date.now(),payload},128);
        return payload;
      }catch{return null;}
      finally{candleInFlight.delete(key);}
    })();
    candleInFlight.set(key,job); return job;
  }
  async function fetchCandles(pool,timeframe='5m',market=null){
    const tf=['1m','5m','15m','1h'].includes(timeframe)?timeframe:'5m',stepSec=tf==='1m'?60:tf==='5m'?300:tf==='15m'?900:3600;
    const freshTtlMs=tf==='1m'?30000:180000,staleServeMs=600000;
    const key=`${pool}:${tf}`,cached=candleCache.get(key),now=Date.now();
    if(cached&&now-cached.at<freshTtlMs)return stitchLiveCandle(cached.payload,market,stepSec);
    if(!enableNetworkRpc)return buildObservedSlotCandles(pool,tf,stepSec,market);
    if(cached&&now-cached.at<staleServeMs){
      void refreshCandleInBackground(pool,tf,stepSec);
      return stitchLiveCandle(cached.payload,market,stepSec);
    }
    const payload=await refreshCandleInBackground(pool,tf,stepSec);
    return payload?stitchLiveCandle(payload,market,stepSec):buildObservedSlotCandles(pool,tf,stepSec,market);
  }
  function serializePublicMarket(market,meta){
    if(!market)return null; return {
      pool:market.pool,sequence:market.sequence,slot:market.slot,receivedAt:market.receivedAt,
      ageSeconds:Math.max(0,Math.round((Date.now()-market.receivedAt)/1000)),captureSource:market.captureSource,
      mintX:market.mintX,mintY:market.mintY,symbolX:meta?.tokenX?.symbol||market.mintX.slice(0,4).toUpperCase(),
      symbolY:meta?.tokenY?.symbol||market.quoteSymbol,decimalsX:market.decimalsX,decimalsY:market.decimalsY,
      binStep:market.binStep,activeId:market.activeId,activePrice:market.activePrice,feeParams:market.feeParams,
      totalPoolX:market.totalPoolX,totalPoolY:market.totalPoolY,exitDepthQuote:market.exitDepthQuote,
      tvlUsd:meta?.tvl??null,volume24hUsd:meta?.volume24h??null,fees24hUsd:meta?.fees24h??null, nearbyBins:market.nearbyBins,recentChainTxs:market.recentChainTxs
    }; }
  const hunter=createAutoHunterEngine({loadPoolMarket,loadPoolMarketsBatch,primePoolHint:directFetcher.primePoolHint,listLocalPools:listAvailablePools,fetchCandles,enableNetworkRpc,enableEconomicRebalanceGate:process.env.ENABLE_ECONOMIC_REBALANCE_GATE!=='0',enableAskRecovery:process.env.ENABLE_ASK_RECOVERY==='1',logger,fetcher:optionsFetcher});
  let watcherTimer=null;
  function dropSseClient(c){
    if(c.hb){clearInterval(c.hb);c.hb=null;}
    autoSseClients.delete(c);
  }
  function broadcastAutoSse(){
    if(!autoSseClients.size)return;
    const byFocus=new Map();
    for(const c of autoSseClients){
      if(c.pending)continue;
      if(c.res.destroyed||c.res.writableEnded){dropSseClient(c);continue;}
      const fk=c.focusPool||'';
      let pPromise=byFocus.get(fk);
      if(!pPromise){
        pPromise=hunter.getDashboardPayload(c.focusPool,{allowNetworkFetch:false}).then(p=>`event: warroom\ndata: ${JSON.stringify(p)}\n\n`);
        byFocus.set(fk,pPromise);
      }
      pPromise.then(msg=>{
        if(c.res.destroyed||c.res.writableEnded){dropSseClient(c);return;}
        const ok=c.res.write(msg);
        if(ok===false&&c.res.writableLength>2*1024*1024){try{c.res.end();}catch{}dropSseClient(c);}
      }).catch(()=>{dropSseClient(c);});
    }
  }
  function startWatcher(){if(!watcherTimer){void hunter.startLoop();watcherTimer=setInterval(broadcastAutoSse,2500);}}
  function stopWatcher(){
    hunter.stopLoop(); if(watcherTimer){clearInterval(watcherTimer);watcherTimer=null;}
    for(const c of [...autoSseClients]){if(c.hb){clearInterval(c.hb);c.hb=null;}try{c.res.end();}catch{}}
    autoSseClients.clear(); }
  async function shutdown(){
    stopWatcher();
    await hunter.flushShutdown();
    await logger.flush();
  }
  async function readJsonBody(req){
    const chunks=[];let total=0; for await(const chunk of req){total+=chunk.length;if(total>256*1024){const e=new Error('PAYLOAD_TOO_LARGE');e.statusCode=413;e.code='PAYLOAD_TOO_LARGE';throw e;}chunks.push(chunk);}
    if(!chunks.length)return {};
    let parsed;
    try{parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{const e=new Error('INVALID_JSON');e.statusCode=400;e.code='INVALID_JSON';throw e;}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){const e=new Error('INVALID_JSON_OBJECT');e.statusCode=400;e.code='INVALID_JSON_OBJECT';throw e;}
    return parsed; }
  function sendJson(res,status,payload,extraHeaders={}){
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...SEC_HEADERS,...extraHeaders});
    res.end(JSON.stringify(payload)); }
  async function handler(req,res){
    try{
      if(!isAllowedHost(req.headers?.host)){sendJson(res,403,{error:'HOST_FORBIDDEN'});return;}
      const url=new URL(req.url||'/','http://127.0.0.1'),path=url.pathname.replace(/^\/dlmm(?=\/|$)/,'')||'/';
      const authorized=isAuthorized(req);
      if(req.method==='POST'){
        if(req.headers?.origin){
          try{if(new URL(req.headers.origin).host!==req.headers.host){sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}}
          catch{sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}
        }else if(!isLoopbackHost(req.headers?.host)&&!authorized){
          sendJson(res,403,{error:'ORIGIN_REQUIRED'});return;
        }
      }
      if(req.method==='GET'&&path==='/health'){
        const d=await hunter.getDashboardPayload(null,{allowNetworkFetch:false});
        sendJson(res,200,{
          ok:true,service:'autoresearch-dlmm-cockpit',mode:d.summary.mode,
          strategyVersion:d.strategyVersion,accountingStandard:d.accountingStandard,
          uptimeHours:d.uptimeHours,activeBotCount:d.summary.activeBotCount,
          totalNavSol:Number(d.summary.totalNavSol.toFixed(6)),netPnlSol:Number(d.summary.netPnlSol.toFixed(6)),
          netPnlSolPct:Number((d.summary.netPnlPct??0).toFixed(3)),
          strategies:d.strategies.map(s=>({
            id:s.id,controlGroupFrozen:Boolean(s.controlGroupFrozen),
            nav:Number(s.totalNavSol.toFixed(6)),netPnlSol:Number(s.netPnlSol.toFixed(6)),
            netPnlSolPct:Number((s.netPnlPct??0).toFixed(3)),
            feesEarnedSol:Number(s.totalFeesEarnedSol.toFixed(6)),
            frictionSol:Number((s.totalFrictionSol??0).toFixed(6)),
            maxDrawdownSolPct:Number((s.maxDrawdownPct??0).toFixed(3)),
            activeBots:s.activeBotCount
          }))
        });
        return; }
      if(req.method==='GET'&&(path==='/'||path==='/index.html')){
        const html=await readFile(join(COCKPIT_DIR,'public','index.html'));
        res.writeHead(200,{'Content-Type':MIME['.html'],'Cache-Control':'no-store',...SEC_HEADERS,'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"});res.end(html);return; }
      if(req.method==='GET'&&path.startsWith('/assets/')){
        const name=path.slice(8);if(!/^[a-zA-Z0-9._-]+$/.test(name)){sendJson(res,404,{error:'ASSET_NOT_FOUND'});return;}
        try{
          const bytes=await readFile(join(COCKPIT_DIR,'public',name));
          res.writeHead(200,{'Content-Type':MIME[extname(name)]||'application/octet-stream','Cache-Control':'no-store',...SEC_HEADERS});res.end(bytes);return;
        }catch(e){if(e?.code==='ENOENT'||e?.code==='EISDIR'){sendJson(res,404,{error:'ASSET_NOT_FOUND'});return;}throw e;}
      }
      if(req.method==='GET'&&path==='/api/cockpit/autopilot'){
        const rawFocus=url.searchParams.get('focus')||null,focusPoolPart=extractFocusPoolPart(rawFocus);
        if(rawFocus&&!isValidBase58Pool(focusPoolPart)){sendJson(res,400,{error:'INVALID_FOCUS_POOL'});return;}
        const allowRpc=authorized&&Boolean(focusPoolPart)&&allowRpcByIp(req);
        sendJson(res,200,await hunter.getDashboardPayload(rawFocus,{allowNetworkFetch:allowRpc}));return; }
      if(req.method==='GET'&&path==='/api/cockpit/autopilot-stream'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        const rawFocus=url.searchParams.get('focus')||null,focusPoolPart=extractFocusPoolPart(rawFocus);
        if(rawFocus&&!isValidBase58Pool(focusPoolPart)){sendJson(res,400,{error:'INVALID_FOCUS_POOL'});return;}
        const clientIp=getClientIp(req);
        let ipCount=0;for(const c of autoSseClients)if(c.ip===clientIp)ipCount++;
        if(ipCount>=MAX_SSE_PER_IP){sendJson(res,429,{error:'TOO_MANY_SSE_FOR_IP'});return;}
        if(autoSseClients.size>=MAX_SSE_CLIENTS){sendJson(res,503,{error:'TOO_MANY_SSE_CLIENTS'});return;}
        const client={res,ip:clientIp,focusPool:rawFocus,hb:null,pending:true};
        autoSseClients.add(client);
        let registered=false;
        try{
          const payload=await hunter.getDashboardPayload(rawFocus,{allowNetworkFetch:false});
          if(res.destroyed||res.writableEnded)return;
          req.setTimeout?.(0);res.setTimeout?.(0);
          res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform',Connection:'keep-alive','X-Accel-Buffering':'no',...SEC_HEADERS});
          client.pending=false;
          res.write(`event: warroom\ndata: ${JSON.stringify(payload)}\n\n`);
          client.hb=setInterval(()=>{if(res.destroyed||res.writableEnded){dropSseClient(client);return;}try{res.write(': heartbeat\n\n');}catch{dropSseClient(client);}},15000);
          req.on?.('close',()=>dropSseClient(client));
          res.on?.('close',()=>dropSseClient(client));
          res.on?.('error',()=>dropSseClient(client));
          registered=true;
        }finally{
          if(!registered)dropSseClient(client);
        }
        return; }
      if(req.method==='POST'&&path==='/api/cockpit/autopilot-config'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        const body=await readJsonBody(req);
        if(body.focusPool!=null){
          const fp=String(body.focusPool),part=extractFocusPoolPart(fp);
          if(!isValidBase58Pool(part)){sendJson(res,400,{error:'INVALID_FOCUS_POOL'});return;}
          hunter.setFocusPool(fp);
        }
        if(body.forceRescan){await hunter.triggerForceRescan();}
        const dash=await hunter.getDashboardPayload(body.focusPool||null,{allowNetworkFetch:Boolean(body.focusPool)});broadcastAutoSse();sendJson(res,200,dash);return; }
      if(req.method==='GET'&&path==='/api/cockpit/dump'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        const dump=await logger.buildDiagnosticDump(await hunter.getDashboardPayload(null,{allowNetworkFetch:false})),stamp=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
        sendJson(res,200,dump,{'Content-Disposition':`attachment; filename="autoresearch-dlmm-sol-dump-${stamp}.json"`});return; }
      if(req.method==='GET'&&path==='/api/cockpit/dump-jsonl'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        const raw=await logger.readRawEventsJsonl(),stamp=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store',...SEC_HEADERS,'Content-Disposition':`attachment; filename="autoresearch-events-${stamp}.jsonl"`});res.end(raw);return;
      }
      if(req.method==='GET'&&path==='/api/cockpit/pools'){const pools=await listAvailablePools();sendJson(res,200,{pools,defaultPool:pools[0]?.pool??null});return;}
      if(req.method==='GET'&&path==='/api/cockpit/state'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        if(!allowRpcByIp(req)){sendJson(res,429,{error:'RATE_LIMITED'});return;}
        const pool=url.searchParams.get('pool');if(!isValidBase58Pool(pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        const market=await loadPoolMarket(pool);if(!market){sendJson(res,404,{error:'POOL_STATE_NOT_FOUND'});return;}
        const meta=enableNetworkRpc?await fetchPoolMeta(market):null;
        let ext=null;
        if(enableNetworkRpc&&market.mintY===WSOL_MINT&&market.mintX!==WSOL_MINT){
          ext=externalCache.get(market.pool)??null;
          if(!ext||Date.now()-ext.at>45000){
            try{ext={at:Date.now(),data:await observeExternalMarket({pool:market.pool,mintX:market.mintX,mintY:market.mintY,decimalsX:market.decimalsX,slot:market.slot,rawHash:market.rawHash??null},{fetcher:optionsFetcher})};setBounded(externalCache,market.pool,ext,128);}catch{}
          }
        }
        const sess=getSession(pool);sess.onMarketSnapshot(market);
        sendJson(res,200,{market:serializePublicMarket(market,meta),external:ext?.data??null,session:sess.getPublicState(market)});return; }
      if(req.method==='GET'&&path==='/api/cockpit/candles'){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        if(!allowRpcByIp(req)){sendJson(res,429,{error:'RATE_LIMITED'});return;}
        const pool=url.searchParams.get('pool'),tf=url.searchParams.get('tf')||'5m';
        if(!isValidBase58Pool(pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        sendJson(res,200,await fetchCandles(pool,tf,await loadPoolMarket(pool)));return; }
      if(req.method==='POST'&&(path==='/api/cockpit/quote-spot'||path==='/api/cockpit/quote-lp')){
        if(!authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        const body=await readJsonBody(req);if(!isValidBase58Pool(body.pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        const market=await loadPoolMarket(body.pool);if(!market){sendJson(res,404,{error:'POOL_STATE_NOT_FOUND'});return;}
        sendJson(res,200,path.endsWith('-spot')?quoteSpotSwap(market,body):quoteLpDeposit(market,body));return; }
      sendJson(res,404,{error:'ROUTE_NOT_FOUND',path}); }catch(err){
      if(err?.statusCode&&err?.code){sendJson(res,err.statusCode,{error:err.code});return;}
      const errCode=err?.code||'INTERNAL_SERVER_ERROR';
      logger.recordError(`HTTP_${errCode}`,null,err?.message?.slice(0,120)||null);
      sendJson(res,500,{error:'INTERNAL_SERVER_ERROR'}); }
  }
  return {handler,startWatcher,stopWatcher,shutdown,stitchLiveCandle,hunter}; }
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]; if(isMain){
  const {values}=parseArgs({options:{port:{type:'string',default:process.env.COCKPIT_PORT||'8791'},host:{type:'string',default:process.env.COCKPIT_HOST||'127.0.0.1'}}});
  const port=Number(values.port),host=values.host,app=createCockpitApp(); app.startWatcher();
  const server=applyCockpitServerLimits(createServer((req,res)=>{void app.handler(req,res);}));
  server.listen(port,host,()=>console.log(`AutoResearch Pure-SOL Autonomous LP Arena: http://${host}:${port}`));
  let closing=false;
  const shutdown=async()=>{
    if(closing)return;closing=true;
    const forceTimer=setTimeout(()=>process.exit(1),8000);
    forceTimer.unref?.();
    try{await app.shutdown();}catch{}
    server.close(()=>process.exit(0));
  };
  process.on('SIGINT',()=>{void shutdown();});process.on('SIGTERM',()=>{void shutdown();}); }
