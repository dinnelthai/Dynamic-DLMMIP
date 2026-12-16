import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {readdir,readFile,stat} from 'node:fs/promises';
import {join,extname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {PublicKey} from '@solana/web3.js';
import {fetchIndexedJson,getPoolInfo} from '../market-api.mjs';
import {observeExternalMarket} from '../external-market.mjs';
import {decodeLiveMarketState,quoteSpotSwap,quoteLpDeposit,createCockpitSession} from './simulator-core.mjs';
import {createAutoHunterEngine} from './auto-hunter.mjs';
import {createDirectOnChainFetcher} from './onchain-fetcher.mjs';
import {createAutopilotLogger} from './autopilot-logger.mjs';
import {
  CONTROL_SOCKET_FILENAME,
  LIVE_STATUS_FILENAME,
  addTrustedIp,
  bindAndLockPhantomOwner,
  clearTrustedIps,
  createPhantomBindChallenge,
  createPhantomWithdrawChallenge,
  createRpcQuotaTracker,
  deriveWsUrlFromRpc,
  ensureCockpitAuthToken,
  executePureSolWithdrawal,
  extractUrlPathSecrets,
  initIsolatedHotWallet,
  isIpTrusted,
  loadRuntimeConfig,
  maskRpcUrlForDisplay,
  maskRuntimeConfig,
  normalizeIpKey,
  normalizeWithdrawAmountKey,
  readTrustedIps,
  readWithdrawLock,
  saveRuntimeConfig,
  sendControlCommand,
  verifyPhantomSignature
} from '../executor/live-config.mjs';
import {createRiskGuard,redactSecrets} from '../executor/risk-guard.mjs';
import {runEmergencyFlatten} from '../executor/jupiter-liquidator.mjs';
import {loadWalletKeypair} from '../executor/tx-executor.mjs';
import {createChainReconciler} from '../executor/chain-reconciler.mjs';
import {buildReport} from '../executor/shadow-ab-report.mjs';
const DLMM_PROGRAM_ID='LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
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
  if(isTrustedLoopbackAddr(remote)){
    const cfIp=normalizeIpKey(req.headers?.['cf-connecting-ip']||'');
    if(cfIp)return cfIp;
    if(xff){
      const parts=xff.split(',').map(s=>s.trim()).filter(Boolean);
      if(parts.length)return normalizeIpKey(parts[parts.length-1])||parts[parts.length-1];
    }
  }
  return normalizeIpKey(remote)||remote||'local';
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
export function createCockpitApp({rootDir=ROOT,dataDir=DATA,liveDataDir=null,shadowAbDataDir=null,shadowExpDataDir=null,idlPath=IDL_PATH,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',enableNetworkRpc=true,authToken=process.env.COCKPIT_AUTH_TOKEN||'',allowedHosts=process.env.COCKPIT_ALLOWED_HOSTS||'',fetcher:optionsFetcher=fetch,wsFactory=null}={}){
  const resolvedLiveDataDir=resolve(liveDataDir||process.env.EXECUTOR_DATA_DIR||join(resolve(dataDir),'live-executor'));
  const resolvedShadowAbDataDir=resolve(shadowAbDataDir||process.env.SHADOW_AB_DATA_DIR||join(resolve(dataDir),'shadow-ab'));
  const resolvedShadowExpDataDir=resolve(shadowExpDataDir||process.env.SHADOW_EXP_DATA_DIR||join(resolve(dataDir),'shadow-exp'));
  const controlSocketPath=join(resolvedLiveDataDir,CONTROL_SOCKET_FILENAME);
  const liveStatusPath=join(resolvedLiveDataDir,LIVE_STATUS_FILENAME);
  const liveLedgerPath=join(resolvedLiveDataDir,'realized-ledger.jsonl');
  const sessions=new Map(),marketCache=new Map(),poolMetaCache=new Map(),candleCache=new Map(),candleInFlight=new Map(),liveSlotTicks=new Map(),externalCache=new Map(),autoSseClients=new Set(),rpcIpLimits=new Map(),pendingPhantomChallenges=new Map(),pendingWithdrawChallenges=new Map();
  const MAX_SSE_CLIENTS=32,MAX_SSE_PER_IP=4,MAX_PHANTOM_CHALLENGES=100,SEC_HEADERS={'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer'};
  const setBounded=(map,key,val,limit)=>{if(map.has(key))map.delete(key);map.set(key,val);while(map.size>limit)map.delete(map.keys().next().value);};
  let liveAuthPromise=null;
  function resolveLiveAuthInfo(){
    if(!liveAuthPromise){
      const explicitTok=String(authToken||'').trim();
      liveAuthPromise=ensureCockpitAuthToken(resolvedLiveDataDir,explicitTok||process.env.COCKPIT_AUTH_TOKEN);
    }
    return liveAuthPromise;
  }
  async function getLiveAuthToken(){
    const info=await resolveLiveAuthInfo();
    return info?.token||'';
  }
  async function resolveLiveAuth(req){
    const clientIp=normalizeIpKey(getClientIp(req));
    const expected=await getLiveAuthToken();
    if(!expected)return {authorized:false,authMethod:null,clientIp};
    const authHdr=String(req.headers?.authorization||''),bearer=authHdr.startsWith('Bearer ')?authHdr.slice(7).trim():'';
    const hdrTok=String(req.headers?.['x-cockpit-token']||'').trim();
    if(safeTokenEquals(bearer,expected)||safeTokenEquals(hdrTok,expected)){
      return {authorized:true,authMethod:'token',clientIp};
    }
    if(clientIp&&await isIpTrusted(resolvedLiveDataDir,clientIp)){
      return {authorized:true,authMethod:'trusted_ip',clientIp};
    }
    return {authorized:false,authMethod:null,clientIp};
  }
  function pruneExpiredWithdrawChallenges(nowMs=Date.now()){
    for(const [k,v] of pendingWithdrawChallenges.entries()){
      if(!v||nowMs>v.expiresAtMs)pendingWithdrawChallenges.delete(k);
    }
  }
  function collectConfigSecrets(cfg,extra={}){
    const out=[];
    for(const u of [cfg?.rpcUrl,cfg?.wsUrl,extra?.rpcUrl,extra?.wsUrl]){
      if(u)out.push(...extractUrlPathSecrets(u));
    }
    for(const s of [cfg?.telegramBotToken,cfg?.jupiterApiKey,extra?.telegramBotToken,extra?.jupiterApiKey]){
      if(typeof s==='string'&&s.trim().length>=6)out.push(s.trim());
    }
    return out;
  }
  function redactObjectDeep(val,extraSecrets){
    if(typeof val==='string')return redactSecrets(val,extraSecrets);
    if(Array.isArray(val))return val.map(v=>redactObjectDeep(v,extraSecrets));
    if(val&&typeof val==='object'){
      const out={};
      for(const [k,v] of Object.entries(val))out[k]=redactObjectDeep(v,extraSecrets);
      return out;
    }
    return val;
  }
  function isControlSocketOfflineError(err){
    const msg=String(err?.message||'');
    return err?.code==='ENOENT'||err?.code==='ECONNREFUSED'||err?.code==='ENOTSOCK'||/CONTROL_SOCKET_ERROR:.*(?:ENOENT|ECONNREFUSED|ENOTSOCK)/i.test(msg);
  }
  async function tryControlCommand(cmd,payload={},timeoutMs=10_000){
    try{
      const response=await sendControlCommand(controlSocketPath,cmd,payload,{timeoutMs});
      return {online:true,timedOut:false,response};
    }catch(err){
      if(isControlSocketOfflineError(err))return {online:false,timedOut:false,error:err};
      const msg=String(err?.message||'');
      if(msg.includes('CONTROL_SOCKET_TIMEOUT:')||msg.includes('CONTROL_SOCKET_CLOSED_WITHOUT_RESPONSE')){
        return {online:true,timedOut:true,response:{ok:false,statusCode:504,error:'DAEMON_COMMAND_IN_FLIGHT_OR_TIMEOUT',detail:msg}};
      }
      throw err;
    }
  }
  async function readLiveStatusFallback(){
    try{
      const raw=await readFile(liveStatusPath,'utf8');
      const parsed=JSON.parse(raw);
      return parsed&&typeof parsed==='object'?parsed:null;
    }catch{return null;}
  }
  function pruneExpiredPhantomChallenges(nowMs=Date.now()){
    for(const [k,v] of pendingPhantomChallenges.entries()){
      if(!v||nowMs>v.expiresAtMs)pendingPhantomChallenges.delete(k);
    }
  }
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
  let watcherTimer=null,shadowArenaPaused=false;
  function setShadowArenaPaused(paused){
    shadowArenaPaused=Boolean(paused);
    if(shadowArenaPaused){
      hunter.stopLoop?.();
    }else if(watcherTimer){
      void hunter.startLoop?.();
    }
    return shadowArenaPaused;
  }
  function syncShadowArenaForLive(cfg,mode){
    if(!cfg)return shadowArenaPaused;
    const isLiveActive=(mode==='DRY_RUN'||mode==='LIVE')&&Boolean(cfg.rpcUrl||cfg.hasRpcUrl);
    if(cfg.pauseShadowArenaWhenLiveRunning===true&&isLiveActive){
      return setShadowArenaPaused(true);
    }
    if(cfg.pauseShadowArenaWhenLiveRunning===false&&shadowArenaPaused){
      return setShadowArenaPaused(false);
    }
    return shadowArenaPaused;
  }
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
  function startWatcher(){
    if(!watcherTimer){
      watcherTimer=setInterval(broadcastAutoSse,2500);
      loadRuntimeConfig(resolvedLiveDataDir).then(cfg=>{
        const liveActive=Boolean(cfg?.rpcUrl)&&cfg.pauseShadowArenaWhenLiveRunning===true;
        if(liveActive){
          setShadowArenaPaused(true);
        }else if(!shadowArenaPaused){
          void hunter.startLoop();
        }
      }).catch(()=>{
        if(!shadowArenaPaused)void hunter.startLoop();
      });
    }
  }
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
      const isLiveRoute=path.startsWith('/api/live/');
      if(isLiveRoute){
        if(req.method==='POST'||req.method==='PUT'){
          if(req.headers?.origin){
            try{if(new URL(req.headers.origin).host!==req.headers.host){sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}}
            catch{sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}
          }else if(!isLoopbackHost(req.headers?.host)){
            sendJson(res,403,{error:'ORIGIN_REQUIRED'});return;
          }
        }
        const liveAuth=await resolveLiveAuth(req);
        if(!liveAuth.authorized){sendJson(res,401,{error:'UNAUTHORIZED'});return;}
        if(req.method==='GET'&&path==='/api/live/auth-check'){
          if(url.searchParams.get('detail')==='1'){
            const activeIps=await readTrustedIps(resolvedLiveDataDir).catch(()=>({}));
            sendJson(res,200,{
              ok:true,
              authorized:true,
              authMethod:liveAuth.authMethod,
              clientIp:liveAuth.clientIp||'',
              ipTrusted:Boolean(liveAuth.clientIp&&activeIps[liveAuth.clientIp]),
              trustedIpCount:Object.keys(activeIps).length
            });return;
          }
          sendJson(res,200,{ok:true,authorized:true});return;
        }
        if(req.method==='POST'&&path==='/api/live/auth/trust-ip'){
          if(liveAuth.authMethod!=='token'){
            sendJson(res,403,{ok:false,error:'TOKEN_REQUIRED_TO_TRUST_IP'});return;
          }
          const body=await readJsonBody(req).catch(()=>({}));
          const ttlDays=Number(body?.ttlDays);
          const ttlMs=Number.isFinite(ttlDays)&&ttlDays>0?Math.min(30,ttlDays)*24*60*60*1000:undefined;
          try{
            const rec=await addTrustedIp(resolvedLiveDataDir,liveAuth.clientIp,{ttlMs});
            sendJson(res,200,{ok:true,...rec});return;
          }catch(err){
            sendJson(res,err?.statusCode||400,{ok:false,error:err?.message||'TRUST_IP_FAILED'});return;
          }
        }
        if(req.method==='POST'&&path==='/api/live/auth/revoke-trusted-ips'){
          await clearTrustedIps(resolvedLiveDataDir);
          sendJson(res,200,{ok:true,revoked:true});return;
        }
        if(req.method==='GET'&&path==='/api/live/status'){
          const [ctrl,cfg,withdrawLock]=await Promise.all([
            tryControlCommand('GET_STATUS',{},3000),
            loadRuntimeConfig(resolvedLiveDataDir).catch(()=>null),
            readWithdrawLock(resolvedLiveDataDir).catch(()=>null)
          ]);
          const extraSecrets=collectConfigSecrets(cfg);
          const maskedCfg=maskRuntimeConfig(cfg||{},{withdrawLock});
          if(ctrl.online&&ctrl.response?.ok&&ctrl.response?.status){
            const s=ctrl.response.status;
            const status={
              ...s,
              configSummary:cfg?maskedCfg:(s.configSummary||maskedCfg),
              walletPubkey:s.walletPubkey||maskedCfg.walletPubkey||'',
              ownerPhantomPubkey:s.ownerPhantomPubkey??withdrawLock?.ownerPhantomPubkey??null,
              withdrawAddressLocked:Boolean(s.withdrawAddressLocked||(withdrawLock?.locked&&withdrawLock?.ownerPhantomPubkey)),
              lastError:s.lastError?redactSecrets(s.lastError,extraSecrets):null
            };
            syncShadowArenaForLive(status.configSummary,status.mode);
            sendJson(res,200,{ok:true,daemonOnline:true,shadowArenaPaused,status});return;
          }
          const fallback=await readLiveStatusFallback();
          const quotaTracker=createRpcQuotaTracker({
            dataDir:resolvedLiveDataDir,
            monthlyCreditLimit:cfg?.zanMonthlyCreditLimit,
            dailyCreditBudget:cfg?.zanDailyCreditBudget
          });
          await quotaTracker.load().catch(()=>{});
          const tempGuard=createRiskGuard({dataDir:resolvedLiveDataDir,config:cfg?.riskCaps||{},extraSecrets});
          await tempGuard.init().catch(()=>{});
          const effMode=cfg?.updatedAt
            ?((!cfg.rpcUrl||!cfg.walletPubkey)?'STANDBY_UNCONFIGURED':(cfg.paused?'PAUSED':(cfg.dryRun===false&&cfg.liveTradingArmed?'LIVE':'DRY_RUN')))
            :(cfg?.paused?'PAUSED':(fallback?.mode||(cfg?.rpcUrl?(cfg.dryRun===false&&cfg.liveTradingArmed?'LIVE':'DRY_RUN'):'STANDBY')));
          const effWs=cfg?.wsUrl||(cfg?.rpcUrl?(()=>{try{return deriveWsUrlFromRpc(cfg.rpcUrl);}catch{return '';}})():'');
          const liveQuotaSnap=quotaTracker.getSnapshot();
          const mergedQuota={
            ...liveQuotaSnap,
            p50LatencyMs:liveQuotaSnap.p50LatencyMs>0?liveQuotaSnap.p50LatencyMs:(fallback?.rpcQuota?.p50LatencyMs??0),
            p95LatencyMs:liveQuotaSnap.p95LatencyMs>0?liveQuotaSnap.p95LatencyMs:(fallback?.rpcQuota?.p95LatencyMs??0)
          };
          const status={
            schemaVersion:1,
            mode:effMode,
            daemonPid:null,
            updatedAtMs:fallback?.updatedAtMs??Date.now(),
            cycleCount:fallback?.cycleCount??0,
            slot:fallback?.slot??0,
            navBreakdown:fallback?.navBreakdown??{
              totalNavSol:null,nativeSol:null,wsolSol:null,spendableLiquidSol:null,
              positionsPrincipalSol:0,positionsUnclaimedFeeSol:0,positionsRentSol:0,residualTokensSol:0
            },
            activePositions:Array.isArray(fallback?.activePositions)?fallback.activePositions:[],
            candidateFunnel:fallback?.candidateFunnel??{
              updatedAtMs:0,
              stages:{apiScanned:0,tierAdmitted:0,probed:0,onchainProbed:0,seriesReady:0,positiveEv:0},
              candidates:[],
              topCandidates:[]
            },
            riskStatus:tempGuard.getStatus(),
            dryRunHealth:fallback?.dryRunHealth??{startedAtMs:null,continuousUptimeMs:0,simTxPassCount:0,simTxFailCount:0,wsReconnects:0,qualifiedForLiveArm:false},
            rpcQuota:mergedQuota,
            wsStatus:{
              connected:false,
              connecting:false,
              subscribedPools:[],
              wsUrlMasked:maskRpcUrlForDisplay(effWs)
            },
            walletPubkey:cfg?.walletPubkey||fallback?.walletPubkey||'',
            ownerPhantomPubkey:withdrawLock?.ownerPhantomPubkey||null,
            withdrawAddressLocked:Boolean(withdrawLock?.locked&&withdrawLock?.ownerPhantomPubkey),
            configSummary:maskedCfg,
            lastError:fallback?.lastError?redactSecrets(fallback.lastError,extraSecrets):null
          };
          sendJson(res,200,{ok:true,daemonOnline:false,shadowArenaPaused,status});return;
        }
        if(req.method==='GET'&&path==='/api/live/shadow-experiments'){
          const readSuite=async (id,label,suiteDir)=>{
            let meta=null;
            try{meta=JSON.parse(await readFile(join(suiteDir,'meta.json'),'utf8'));}catch{meta=null;}
            if(!meta||!Array.isArray(meta.arms)||meta.arms.length===0){
              return {id,label,available:false,startedAt:null,elapsedHours:0,heartbeatMs:null,maxProbePools:null,arms:[],pairedDailyDiff:null};
            }
            const sinceIso=meta.startedAt||new Date().toISOString();
            const rep=await buildReport({dataDir:suiteDir,liveDataDir:resolvedLiveDataDir,since:sinceIso}).catch(()=>null);
            const nowMs=Date.now();
            const startedMs=Date.parse(sinceIso);
            const elapsedHours=Number.isFinite(startedMs)?Math.max(0,(nowMs-startedMs)/3_600_000):0;
            const arms=[];
            for(const a of meta.arms){
              const name=String(a?.name||'');
              if(!name)continue;
              let st=null;
              try{st=JSON.parse(await readFile(join(suiteDir,name,'status.json'),'utf8'));}catch{st=null;}
              const capitalSol=Number(a?.risk?.capitalSol)>0?Number(a.risk.capitalSol):5;
              const navSol=Number.isFinite(Number(st?.navSol))?Number(st.navSol):capitalSol;
              const cashSol=Number.isFinite(Number(st?.cashSol))?Number(st.cashSol):capitalSol;
              const openPositions=Array.isArray(st?.openPositions)?st.openPositions:[];
              const deployedSol=Math.max(0,navSol-cashSol);
              const liveUtilPct=navSol>0?(deployedSol/navSol)*100:0;
              const totalPnlSol=navSol-capitalSol;
              const totalPnlPct=capitalSol>0?(totalPnlSol/capitalSol)*100:0;
              const summary=rep?.arms?.[name]||null;
              const updatedMs=st?.updatedAt?Date.parse(st.updatedAt):NaN;
              const staleSec=Number.isFinite(updatedMs)?Math.max(0,Math.round((nowMs-updatedMs)/1000)):null;
              const pauseUntil=Number(st?.globalBreakdownPauseUntil)||0;
              arms.push({
                suite:id,
                name,
                capitalSol,
                updatedAt:st?.updatedAt||null,
                staleSec,
                tick:Number(st?.tick)||0,
                navSol:Number(navSol.toFixed(6)),
                cashSol:Number(cashSol.toFixed(6)),
                deployedSol:Number(deployedSol.toFixed(6)),
                liveUtilPct:Number(liveUtilPct.toFixed(1)),
                totalPnlSol:Number(totalPnlSol.toFixed(6)),
                totalPnlPct:Number(totalPnlPct.toFixed(3)),
                openPositionsCount:openPositions.length,
                openPositions:openPositions.map(p=>({
                  pair:p.pair||'',
                  lowerBinId:p.lowerBinId,
                  upperBinId:p.upperBinId,
                  amountX:p.amountX,
                  amountY:p.amountY,
                  feeSol:(Number(p.feeXSol)||0)+(Number(p.feeYSol)||0),
                  openedAt:p.openedAt||null
                })),
                stats:st?.stats||{opens:0,exits:0,realizedPnlSol:0},
                globalPauseRemainingMin:pauseUntil>nowMs?Math.ceil((pauseUntil-nowMs)/60000):0,
                report:summary
              });
            }
            return {
              id,
              label,
              available:true,
              startedAt:sinceIso,
              elapsedHours:Number(elapsedHours.toFixed(2)),
              heartbeatMs:meta.heartbeatMs??null,
              maxProbePools:meta.maxProbePools??null,
              arms,
              pairedDailyDiff:rep?.pairedDailyDiff??null
            };
          };
          const [shadowExp,shadowAb]=await Promise.all([
            readSuite('shadow-exp','正 EV 高利用率 5 臂实验',resolvedShadowExpDataDir),
            readSuite('shadow-ab','原版 A/B 基线对照',resolvedShadowAbDataDir)
          ]);
          sendJson(res,200,{ok:true,updatedAtMs:Date.now(),suites:{shadowExp,shadowAb}});return;
        }
        if(req.method==='GET'&&path==='/api/live/ledger'){
          const rawLimit=Number(url.searchParams.get('limit'));
          const limit=Number.isFinite(rawLimit)?Math.max(1,Math.min(500,Math.trunc(rawLimit))):100;
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir).catch(()=>null);
          const extraSecrets=collectConfigSecrets(cfg);
          let raw='';
          try{raw=await readFile(liveLedgerPath,'utf8');}catch(err){if(err?.code!=='ENOENT')throw err;}
          const parsed=[];
          for(const line of raw.split(/\r?\n/)){
            const trimmed=line.trim();
            if(!trimmed)continue;
            try{
              const obj=JSON.parse(trimmed);
              if(obj&&typeof obj==='object')parsed.push(redactObjectDeep(obj,extraSecrets));
            }catch{}
          }
          const NON_TRADE_LEDGER_EVENTS=new Set([
            'KILLSWITCH_FLATTEN','KILLSWITCH_FLATTEN_RETRY','OPERATOR_EMERGENCY_FLATTEN',
            'WALLET_WITHDRAWAL','CIRCUIT_BREAKERS_RESET'
          ]);
          let totalTrades=0,realizedPnlSol=0,totalRentRecoveredSol=0,totalGasSol=0;
          for(const rec of parsed){
            if(rec.dryRun===true)continue;
            const isLifecycleEvent=NON_TRADE_LEDGER_EVENTS.has(String(rec.event||''));
            if(!isLifecycleEvent&&rec.realizedPnlSol!=null&&Number.isFinite(Number(rec.realizedPnlSol))){
              totalTrades++;
              realizedPnlSol+=Number(rec.realizedPnlSol);
            }
            if(rec.rentRecoveredSol!=null&&Number.isFinite(Number(rec.rentRecoveredSol))){
              totalRentRecoveredSol+=Number(rec.rentRecoveredSol);
            }
            if(rec.gasSol!=null&&Number.isFinite(Number(rec.gasSol))){
              totalGasSol+=Number(rec.gasSol);
            }
          }
          const records=parsed.slice(-limit).reverse();
          sendJson(res,200,{
            ok:true,
            records,
            summary:{
              totalTrades,
              realizedPnlSol:Number(realizedPnlSol.toFixed(8)),
              totalRentRecoveredSol:Number(totalRentRecoveredSol.toFixed(8)),
              totalGasSol:Number(totalGasSol.toFixed(8))
            }
          });return;
        }
        if(req.method==='GET'&&path==='/api/live/config'){
          const [cfg,withdrawLock]=await Promise.all([
            loadRuntimeConfig(resolvedLiveDataDir),
            readWithdrawLock(resolvedLiveDataDir)
          ]);
          sendJson(res,200,{ok:true,config:maskRuntimeConfig(cfg,{withdrawLock})});return;
        }
        if(req.method==='PUT'&&path==='/api/live/config'){
          const body=await readJsonBody(req);
          const existingConfig=await loadRuntimeConfig(resolvedLiveDataDir);
          const extraSecrets=collectConfigSecrets(existingConfig,body);
          let saved;
          try{
            saved=await saveRuntimeConfig(resolvedLiveDataDir,body,{existingConfig});
          }catch(err){
            sendJson(res,400,{ok:false,error:redactSecrets(err?.message||'INVALID_CONFIG',extraSecrets)});return;
          }
          const ctrl=await tryControlCommand('RELOAD_CONFIG',{},5000);
          const daemonReloaded=Boolean(ctrl.online&&ctrl.response?.ok);
          const effMode=daemonReloaded&&ctrl.response?.mode
            ?ctrl.response.mode
            :(saved.rpcUrl?(saved.dryRun===false&&saved.liveTradingArmed?'LIVE':'DRY_RUN'):'STANDBY');
          syncShadowArenaForLive(saved,effMode);
          const withdrawLock=await readWithdrawLock(resolvedLiveDataDir);
          sendJson(res,200,{
            ok:true,
            config:maskRuntimeConfig(saved,{withdrawLock}),
            daemonReloaded,
            shadowArenaPaused
          });return;
        }
        if(req.method==='POST'&&path==='/api/live/test-rpc'){
          const body=await readJsonBody(req);
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          const isMasked=s=>typeof s==='string'&&(s.includes('••••')||s.includes('[REDACTED]'));
          const rpcInput=typeof body.rpcUrl==='string'&&body.rpcUrl.trim()&&!isMasked(body.rpcUrl)?body.rpcUrl.trim():'';
          const wsInput=typeof body.wsUrl==='string'&&body.wsUrl.trim()&&!isMasked(body.wsUrl)?body.wsUrl.trim():'';
          const testRpcUrl=rpcInput||cfg.rpcUrl||'';
          if(!testRpcUrl){sendJson(res,400,{ok:false,error:'RPC_URL_REQUIRED'});return;}
          let testWsUrl='';
          try{
            const parsedRpc=new URL(testRpcUrl);
            if(!(parsedRpc.protocol==='https:'||(parsedRpc.protocol==='http:'&&isLoopbackHost(parsedRpc.hostname)))){
              sendJson(res,400,{ok:false,error:'INVALID_RPC_URL:SCHEME_MUST_BE_HTTPS_OR_LOCALHOST'});return;
            }
            testWsUrl=wsInput||(rpcInput?deriveWsUrlFromRpc(testRpcUrl):(cfg.wsUrl||deriveWsUrlFromRpc(testRpcUrl)));
            const parsedWs=new URL(testWsUrl);
            if(!(parsedWs.protocol==='wss:'||(parsedWs.protocol==='ws:'&&isLoopbackHost(parsedWs.hostname)))){
              sendJson(res,400,{ok:false,error:'INVALID_WS_URL:SCHEME_MUST_BE_WSS_OR_LOCALHOST'});return;
            }
          }catch{
            sendJson(res,400,{ok:false,error:'INVALID_RPC_OR_WS_URL'});return;
          }
          const secrets=[...extractUrlPathSecrets(testRpcUrl),...extractUrlPathSecrets(testWsUrl)];
          const safeErr=e=>redactSecrets(e?.message||String(e||'UNKNOWN_ERROR'),secrets);
          const errors=[];
          let httpOk=false,httpLatencyMs=null,slot=null;
          const tHttp=Date.now();
          try{
            const r=await optionsFetcher(testRpcUrl,{
              method:'POST',
              headers:{'content-type':'application/json'},
              body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getSlot',params:[{commitment:'confirmed'}]}),
              signal:AbortSignal.timeout(5000)
            });
            httpLatencyMs=Date.now()-tHttp;
            const j=await r.json();
            if(r.ok&&!j?.error&&typeof j?.result==='number'){httpOk=true;slot=j.result;}
            else errors.push(`HTTP_GET_SLOT:${safeErr(j?.error?.message||j?.message||j?.msg||`HTTP_${r.status}`)}`);
          }catch(e){
            httpLatencyMs=Date.now()-tHttp;
            errors.push(`HTTP_GET_SLOT:${safeErr(e)}`);
          }
          let gpaOk=false,gpaLatencyMs=null,gpaMode='GPA';
          const isZanHost=(()=>{try{return /(^|\.)zan\.top$/i.test(new URL(testRpcUrl).hostname);}catch{return false;}})();
          const tGpa=Date.now();
          try{
            const probeOwner=cfg.walletPubkey||'11111111111111111111111111111111';
            if(isZanHost){
              gpaMode='TRACKED_MULTIGET';
              const r=await optionsFetcher(testRpcUrl,{
                method:'POST',
                headers:{'content-type':'application/json'},
                body:JSON.stringify({
                  jsonrpc:'2.0',id:2,method:'getMultipleAccounts',
                  params:[['BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh','So11111111111111111111111111111111111111112'],{commitment:'confirmed',encoding:'base64'}]
                }),
                signal:AbortSignal.timeout(5000)
              });
              gpaLatencyMs=Date.now()-tGpa;
              const j=await r.json();
              if(r.ok&&!j?.error&&Array.isArray(j?.result?.value)){gpaOk=true;}
              else errors.push(`MULTIGET_PROBE:${safeErr(j?.error?.message||j?.message||`HTTP_${r.status}`)}`);
            }else{
              const r=await optionsFetcher(testRpcUrl,{
                method:'POST',
                headers:{'content-type':'application/json'},
                body:JSON.stringify({
                  jsonrpc:'2.0',id:2,method:'getProgramAccounts',
                  params:[DLMM_PROGRAM_ID,{
                    commitment:'confirmed',encoding:'base64',
                    dataSlice:{offset:0,length:0},
                    filters:[{dataSize:8120},{memcmp:{offset:40,bytes:probeOwner}}]
                  }]
                }),
                signal:AbortSignal.timeout(8000)
              });
              gpaLatencyMs=Date.now()-tGpa;
              const j=await r.json();
              if(r.ok&&!j?.error&&Array.isArray(j?.result)){gpaOk=true;}
              else errors.push(`GPA_PROBE:${safeErr(j?.error?.message||j?.message||`HTTP_${r.status}`)}`);
            }
          }catch(e){
            gpaLatencyMs=Date.now()-tGpa;
            errors.push(`${isZanHost?'MULTIGET_PROBE':'GPA_PROBE'}:${safeErr(e)}`);
          }
          let wsOk=false,wsLatencyMs=null;
          const tWs=Date.now();
          const WsCtor=wsFactory||globalThis.WebSocket;
          if(!WsCtor){
            errors.push('WS_UNAVAILABLE');
          }else{
            await new Promise(resolveWs=>{
              let settled=false,ws=null;
              const done=(ok,errMsg=null)=>{
                if(settled)return;
                settled=true;
                clearTimeout(timer);
                wsLatencyMs=Date.now()-tWs;
                wsOk=ok;
                if(errMsg)errors.push(`WS_SLOT_SUBSCRIBE:${safeErr(errMsg)}`);
                try{ws?.close?.();}catch{}
                resolveWs();
              };
              const timer=setTimeout(()=>done(false,'TIMEOUT_5000MS'),5000);
              timer.unref?.();
              try{
                ws=new WsCtor(testWsUrl);
                ws.onopen=()=>{
                  try{ws.send(JSON.stringify({jsonrpc:'2.0',id:1,method:'slotSubscribe',params:[]}));}
                  catch(e){done(false,e);}
                };
                ws.onmessage=ev=>{
                  try{
                    const txt=typeof ev?.data==='string'?ev.data:String(ev?.data||'');
                    const msg=JSON.parse(txt);
                    if(msg?.id===1&&(typeof msg.result==='number'||typeof msg.result==='string')){
                      done(true);
                    }else if(msg?.error){
                      done(false,msg.error.message||JSON.stringify(msg.error));
                    }
                  }catch{}
                };
                ws.onerror=ev=>done(false,ev?.message||ev?.error?.message||'WS_ERROR');
                ws.onclose=()=>done(false,'WS_CLOSED_BEFORE_SUBSCRIBE');
              }catch(e){done(false,e);}
            });
          }
          sendJson(res,200,{
            ok:httpOk&&wsOk,
            httpOk,httpLatencyMs,slot,
            gpaOk,gpaLatencyMs,gpaMode,
            wsOk,wsLatencyMs,
            rpcUrlMasked:maskRpcUrlForDisplay(testRpcUrl),
            derivedWsUrlMasked:maskRpcUrlForDisplay(testWsUrl),
            errors
          });return;
        }
        if(req.method==='POST'&&path==='/api/live/test-telegram'){
          const body=await readJsonBody(req);
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          const isMasked=s=>typeof s==='string'&&(s.includes('••••')||s.includes('[REDACTED]'));
          const botToken=(typeof body.telegramBotToken==='string'&&body.telegramBotToken.trim()&&!isMasked(body.telegramBotToken))
            ?body.telegramBotToken.trim()
            :(cfg.telegramBotToken||'');
          const chatId=(typeof body.telegramChatId==='string'&&body.telegramChatId.trim())
            ?body.telegramChatId.trim()
            :(cfg.telegramChatId||'');
          if(!botToken||!chatId){
            sendJson(res,400,{ok:false,sent:false,error:'TELEGRAM_CREDENTIALS_REQUIRED'});return;
          }
          const secrets=[botToken];
          try{
            const r=await optionsFetcher(`https://api.telegram.org/bot${botToken}/sendMessage`,{
              method:'POST',
              headers:{'content-type':'application/json'},
              body:JSON.stringify({chat_id:chatId,text:'[TEST] Dynamic-DLMMIP Live Executor 告警通道连通测试成功'}),
              signal:AbortSignal.timeout(5000)
            });
            const j=await r.json().catch(()=>({}));
            const sent=Boolean(r.ok&&j?.ok);
            const error=sent?null:redactSecrets(j?.description||`HTTP_${r.status}`,secrets);
            sendJson(res,200,{ok:sent,sent,error});return;
          }catch(e){
            sendJson(res,200,{ok:false,sent:false,error:redactSecrets(e?.message||String(e),secrets)});return;
          }
        }
        if(req.method==='POST'&&path==='/api/live/wallet/init'){
          const ctrl=await tryControlCommand('WALLET_INIT',{},10_000);
          if(ctrl.online){
            const resp=ctrl.response;
            if(!resp?.ok){
              const isExists=resp?.code==='WALLET_ALREADY_EXISTS'||resp?.error==='WALLET_ALREADY_EXISTS';
              sendJson(res,isExists?409:(resp?.statusCode||500),{ok:false,error:resp?.error||'WALLET_INIT_FAILED'});return;
            }
            sendJson(res,200,{ok:true,walletPubkey:resp.walletPubkey});return;
          }
          try{
            const initRes=await initIsolatedHotWallet(resolvedLiveDataDir);
            sendJson(res,200,{ok:true,walletPubkey:initRes.walletPubkey});return;
          }catch(err){
            if(err?.code==='WALLET_ALREADY_EXISTS'||err?.statusCode===409){
              sendJson(res,409,{ok:false,error:'WALLET_ALREADY_EXISTS'});return;
            }
            sendJson(res,err?.statusCode||500,{ok:false,error:redactSecrets(err?.message||'WALLET_INIT_FAILED')});return;
          }
        }
        if(req.method==='POST'&&path==='/api/live/wallet/phantom-challenge'){
          const body=await readJsonBody(req);
          const ownerRaw=String(body.ownerPhantomPubkey||'').trim();
          let ownerPk;
          try{ownerPk=new PublicKey(ownerRaw).toBase58();}catch{sendJson(res,400,{ok:false,error:'INVALID_OWNER_PHANTOM_PUBKEY'});return;}
          const action=String(body.action||'BIND_OWNER').trim()||'BIND_OWNER';
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          pruneExpiredPhantomChallenges();
          const challenge=createPhantomBindChallenge({walletPubkey:cfg.walletPubkey||'',ownerPhantomPubkey:ownerPk,action});
          setBounded(pendingPhantomChallenges,challenge.nonce,challenge,MAX_PHANTOM_CHALLENGES);
          sendJson(res,200,{ok:true,challenge});return;
        }
        if(req.method==='POST'&&path==='/api/live/wallet/phantom-bind'){
          const body=await readJsonBody(req);
          const nonce=String(body.nonce||'').trim();
          if(!nonce){sendJson(res,400,{ok:false,error:'CHALLENGE_NONCE_REQUIRED'});return;}
          pruneExpiredPhantomChallenges();
          const entry=pendingPhantomChallenges.get(nonce);
          if(!entry){sendJson(res,400,{ok:false,error:'CHALLENGE_NOT_FOUND_OR_EXPIRED'});return;}
          pendingPhantomChallenges.delete(nonce);
          if(Date.now()>entry.expiresAtMs){sendJson(res,400,{ok:false,error:'CHALLENGE_EXPIRED'});return;}
          let ownerPk;
          try{ownerPk=new PublicKey(String(body.ownerPhantomPubkey||'').trim()).toBase58();}
          catch{sendJson(res,400,{ok:false,error:'INVALID_OWNER_PHANTOM_PUBKEY'});return;}
          if(entry.ownerPhantomPubkey!==ownerPk||entry.message!==body.message){
            sendJson(res,400,{ok:false,error:'CHALLENGE_MISMATCH'});return;
          }
          let lockRecord;
          try{
            lockRecord=await bindAndLockPhantomOwner(resolvedLiveDataDir,{
              ownerPhantomPubkey:ownerPk,
              message:body.message,
              signature:body.signature,
              lock:true
            });
          }catch(err){
            sendJson(res,err?.statusCode||500,{ok:false,error:err?.code||err?.message||'PHANTOM_BIND_FAILED'});return;
          }
          await saveRuntimeConfig(resolvedLiveDataDir,{ownerPhantomPubkey:lockRecord.ownerPhantomPubkey}).catch(()=>{});
          await tryControlCommand('RELOAD_CONFIG',{},5000).catch(()=>{});
          sendJson(res,200,{
            ok:true,
            ownerPhantomPubkey:lockRecord.ownerPhantomPubkey,
            withdrawAddressLocked:Boolean(lockRecord.locked),
            lockedAt:lockRecord.lockedAt
          });return;
        }
        if(req.method==='POST'&&path==='/api/live/wallet/withdraw-challenge'){
          const body=await readJsonBody(req);
          const lock=await readWithdrawLock(resolvedLiveDataDir);
          if(!lock?.locked||!lock?.ownerPhantomPubkey){
            sendJson(res,409,{ok:false,error:'WITHDRAW_ADDRESS_NOT_LOCKED'});return;
          }
          const dest=String(body.destinationPubkey||lock.ownerPhantomPubkey).trim();
          if(dest!==lock.ownerPhantomPubkey){
            sendJson(res,403,{ok:false,error:'WITHDRAW_DESTINATION_MISMATCH'});return;
          }
          let challenge;
          try{
            const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
            pruneExpiredWithdrawChallenges();
            challenge=createPhantomWithdrawChallenge({
              walletPubkey:cfg.walletPubkey||'',
              ownerPhantomPubkey:lock.ownerPhantomPubkey,
              amountSol:body.amountSol??'MAX'
            });
          }catch(err){
            sendJson(res,400,{ok:false,error:err?.message||'INVALID_WITHDRAW_CHALLENGE_REQUEST'});return;
          }
          setBounded(pendingWithdrawChallenges,challenge.nonce,challenge,MAX_PHANTOM_CHALLENGES);
          sendJson(res,200,{ok:true,challenge});return;
        }
        if(req.method==='POST'&&path==='/api/live/wallet/withdraw'){
          const body=await readJsonBody(req);
          const dest=String(body.destinationPubkey||'').trim();
          const execute=Boolean(body.execute);
          if(execute){
            if(dest.length<6||body.confirmPhrase!==dest.slice(-6)){
              sendJson(res,400,{ok:false,error:'CONFIRM_PHRASE_MISMATCH'});return;
            }
            const lock=await readWithdrawLock(resolvedLiveDataDir);
            if(!lock?.locked||!lock?.ownerPhantomPubkey){
              sendJson(res,409,{ok:false,error:'WITHDRAW_ADDRESS_NOT_LOCKED'});return;
            }
            if(dest!==lock.ownerPhantomPubkey){
              sendJson(res,403,{ok:false,error:'WITHDRAW_DESTINATION_MISMATCH'});return;
            }
            const wa=body.withdrawAuth;
            if(!wa||typeof wa!=='object'||!String(wa.nonce||'').trim()||!String(wa.message||'').trim()||!wa.signature){
              sendJson(res,401,{ok:false,error:'PHANTOM_WITHDRAW_AUTH_REQUIRED'});return;
            }
            let amountKey;
            try{amountKey=normalizeWithdrawAmountKey(body.amountSol??'MAX');}
            catch{sendJson(res,400,{ok:false,error:'INVALID_WITHDRAW_AMOUNT'});return;}
            pruneExpiredWithdrawChallenges();
            const nonce=String(wa.nonce).trim();
            const entry=pendingWithdrawChallenges.get(nonce);
            if(!entry){
              sendJson(res,400,{ok:false,error:'WITHDRAW_CHALLENGE_EXPIRED'});return;
            }
            pendingWithdrawChallenges.delete(nonce);
            if(Date.now()>entry.expiresAtMs){
              sendJson(res,400,{ok:false,error:'WITHDRAW_CHALLENGE_EXPIRED'});return;
            }
            if(entry.ownerPhantomPubkey!==lock.ownerPhantomPubkey||entry.amountKey!==amountKey||entry.message!==wa.message){
              sendJson(res,400,{ok:false,error:'WITHDRAW_CHALLENGE_MISMATCH'});return;
            }
            const sigOk=verifyPhantomSignature({
              publicKeyBase58:lock.ownerPhantomPubkey,
              message:wa.message,
              signatureBase58OrBytes:wa.signature
            });
            if(!sigOk){
              sendJson(res,401,{ok:false,error:'PHANTOM_WITHDRAW_SIGNATURE_INVALID'});return;
            }
          }
          const ctrl=await tryControlCommand('WALLET_WITHDRAW',{
            destinationPubkey:dest,
            amountSol:body.amountSol??null,
            execute
          },execute?120_000:25_000);
          if(ctrl.online){
            const resp=ctrl.response;
            const result=resp?.result??resp;
            if(!resp?.ok||result?.ok===false){
              const code=resp?.statusCode||result?.statusCode||422;
              sendJson(res,code,{ok:false,error:result?.error||result?.status||resp?.error||'WITHDRAW_FAILED',result});return;
            }
            sendJson(res,200,{ok:true,result});return;
          }
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          if(cfg.dryRun===false&&cfg.liveTradingArmed){
            sendJson(res,409,{ok:false,error:'WITHDRAW_FORBIDDEN_IN_LIVE_MODE'});return;
          }
          if(!cfg.rpcUrl){
            sendJson(res,400,{ok:false,error:'RPC_URL_REQUIRED'});return;
          }
          const secrets=collectConfigSecrets(cfg);
          try{
            const result=await executePureSolWithdrawal({
              rpcUrl:cfg.rpcUrl,
              dataDir:resolvedLiveDataDir,
              keypairPath:cfg.keypairPath||null,
              destinationPubkey:dest,
              amountSol:body.amountSol??null,
              execute,
              fetcher:optionsFetcher
            });
            if(!result?.ok){
              sendJson(res,result?.statusCode||422,{ok:false,error:result?.error||result?.status||'WITHDRAW_FAILED',result});return;
            }
            if(execute){
              try{
                let postNavSol=Number.isFinite(Number(result.postWithdrawEstimatedSol))
                  ?Number(result.postWithdrawEstimatedSol)
                  :0;
                if(cfg.rpcUrl&&cfg.walletPubkey){
                  try{
                    const rec=createChainReconciler({rpcUrl:cfg.rpcUrl,idlPath,positionsDir:join(resolvedLiveDataDir,'positions'),fetcher:optionsFetcher});
                    const postSnap=await rec.reconcileWallet(cfg.walletPubkey,{minContextSlot:Number(result.slot)||0,includeV1Positions:false});
                    if(Number.isFinite(Number(postSnap?.totalNavSol))){
                      const slotFresh=Number(result.slot)>0&&Number(postSnap?.slot)>=Number(result.slot);
                      const navConsistent=Number(postSnap.totalNavSol)<=postNavSol+0.01;
                      if(slotFresh||navConsistent)postNavSol=Number(postSnap.totalNavSol);
                    }
                  }catch{}
                }
                const g=createRiskGuard({dataDir:resolvedLiveDataDir,config:cfg.riskCaps||{},extraSecrets:secrets});
                await g.init();
                await g.reanchorDailyNav(postNavSol);
              }catch{}
            }
            sendJson(res,200,{ok:true,result});return;
          }catch(err){
            sendJson(res,err?.statusCode||400,{ok:false,error:redactSecrets(err?.code||err?.message||'WITHDRAW_FAILED',secrets)});return;
          }
        }
        if(req.method==='POST'&&path==='/api/live/mode'){
          const body=await readJsonBody(req);
          const targetMode=String(body.mode||'').trim().toUpperCase();
          if(!['PAUSED','DRY_RUN','LIVE'].includes(targetMode)){
            sendJson(res,400,{ok:false,error:'INVALID_TARGET_MODE'});return;
          }
          if(targetMode==='LIVE'&&body.confirmPhrase!=='ARM LIVE SOL'){
            sendJson(res,400,{ok:false,error:'CONFIRM_PHRASE_REQUIRED'});return;
          }
          const ctrl=await tryControlCommand('SET_MODE',{mode:targetMode,confirmPhrase:body.confirmPhrase},10_000);
          if(ctrl.online){
            const resp=ctrl.response;
            if(!resp?.ok){
              sendJson(res,resp?.statusCode||400,{ok:false,error:resp?.error||'SET_MODE_FAILED',nativeSol:resp?.nativeSol,requiredNativeSol:resp?.requiredNativeSol});return;
            }
            const cfg=await loadRuntimeConfig(resolvedLiveDataDir).catch(()=>null);
            const effMode=resp.mode||targetMode;
            syncShadowArenaForLive(cfg,effMode);
            sendJson(res,200,{ok:true,mode:effMode,result:resp,shadowArenaPaused});return;
          }
          if(targetMode==='LIVE'){
            sendJson(res,503,{ok:false,error:'DAEMON_OFFLINE_CANNOT_ARM_LIVE'});return;
          }
          // P0 (mode safety): offline PAUSED only halts opens and keeps the persisted armed flags, so a restarted
          // daemon resumes PAUSED with LIVE protective exits instead of silently simulating stop-losses.
          const saved=await saveRuntimeConfig(resolvedLiveDataDir,targetMode==='PAUSED'?{paused:true}:{paused:false,dryRun:true,liveTradingArmed:false});
          syncShadowArenaForLive(saved,targetMode);
          sendJson(res,200,{ok:true,mode:targetMode,result:{ok:true,mode:targetMode,daemonOnline:false},shadowArenaPaused});return;
        }
        if(req.method==='POST'&&path==='/api/live/emergency-flatten'){
          const body=await readJsonBody(req);
          const execute=Boolean(body.execute);
          if(execute&&body.confirmPhrase!=='FLATTEN ALL'){
            sendJson(res,400,{ok:false,error:'CONFIRM_PHRASE_REQUIRED'});return;
          }
          const reason=String(body.reason||(execute?'OPERATOR_EMERGENCY_FLATTEN':'OPERATOR_FLATTEN_PREVIEW'));
          const ctrl=await tryControlCommand('EMERGENCY_FLATTEN',{execute,reason},execute?180_000:35_000);
          if(ctrl.online){
            const resp=ctrl.response;
            const result=resp?.result??resp;
            if(!resp?.ok){sendJson(res,resp?.statusCode||500,{ok:false,error:resp?.error||'EMERGENCY_FLATTEN_FAILED',result});return;}
            if(execute&&result?.allFlattenedOk===false){
              sendJson(res,422,{ok:false,error:'EMERGENCY_FLATTEN_INCOMPLETE',result});return;
            }
            sendJson(res,200,{ok:true,result});return;
          }
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          const secrets=collectConfigSecrets(cfg);
          if(!cfg.rpcUrl||!cfg.walletPubkey){
            sendJson(res,400,{ok:false,error:'EXECUTOR_NOT_CONFIGURED_FOR_FLATTEN'});return;
          }
          try{
            let walletKeypair=null;
            if(execute||cfg.keypairPath){
              walletKeypair=await loadWalletKeypair({keypairPath:cfg.keypairPath||join(resolvedLiveDataDir,'wallet-keypair.json')});
            }
            if(execute){
              await saveRuntimeConfig(resolvedLiveDataDir,{paused:true,dryRun:true,liveTradingArmed:false}).catch(()=>{});
            }
            const result=await runEmergencyFlatten({
              walletPubkey:cfg.walletPubkey,
              walletKeypair,
              rpcUrl:cfg.rpcUrl,
              idlPath,
              dryRun:!execute,
              liveTradingArmed:execute,
              jupiterApiBase:cfg.jupiterApiBase,
              jupiterApiKey:cfg.jupiterApiKey,
              fetcher:optionsFetcher
            });
            if(execute&&result?.allFlattenedOk===false){
              sendJson(res,422,{ok:false,error:'EMERGENCY_FLATTEN_INCOMPLETE',result});return;
            }
            sendJson(res,200,{ok:true,result});return;
          }catch(err){
            sendJson(res,err?.statusCode||500,{ok:false,error:redactSecrets(err?.message||'EMERGENCY_FLATTEN_FAILED',secrets)});return;
          }
        }
        if(req.method==='POST'&&path==='/api/live/reset-breakers'){
          const body=await readJsonBody(req);
          const clearKillSwitch=Boolean(body.clearKillSwitch);
          const clearTxFailures=Boolean(body.clearTxFailures);
          const clearRpcDisconnect=Boolean(body.clearRpcDisconnect);
          const operatorReason=String(body.operatorReason||'OPERATOR_RESET');
          if(clearKillSwitch&&body.confirmPhrase!=='RESET KILLSWITCH'){
            sendJson(res,400,{ok:false,error:'CONFIRM_PHRASE_REQUIRED'});return;
          }
          const ctrl=await tryControlCommand('RESET_BREAKERS',{
            clearKillSwitch,clearTxFailures,clearRpcDisconnect,operatorReason
          },10_000);
          if(ctrl.online){
            const resp=ctrl.response;
            if(!resp?.ok){sendJson(res,resp?.statusCode||400,{ok:false,error:resp?.error||'RESET_BREAKERS_FAILED',activePositionsCount:resp?.activePositionsCount});return;}
            sendJson(res,200,{ok:true,result:resp.result??resp});return;
          }
          const cfg=await loadRuntimeConfig(resolvedLiveDataDir);
          const secrets=collectConfigSecrets(cfg);
          let reanchorDailyNavSol=null;
          if(clearKillSwitch&&cfg.rpcUrl&&cfg.walletPubkey){
            try{
              const reconciler=createChainReconciler({rpcUrl:cfg.rpcUrl,idlPath,positionsDir:join(resolvedLiveDataDir,'positions'),fetcher:optionsFetcher});
              const snap=await reconciler.reconcileWallet(cfg.walletPubkey,{includeV1Positions:true});
              if(Array.isArray(snap?.positions)&&snap.positions.length>0){
                sendJson(res,409,{ok:false,error:'RESET_KILLSWITCH_REQUIRES_ZERO_POSITIONS',activePositionsCount:snap.positions.length});return;
              }
              if(Number(snap?.totalNavSol)>0)reanchorDailyNavSol=Number(snap.totalNavSol);
            }catch(err){
              sendJson(res,502,{ok:false,error:`ONCHAIN_VERIFY_FAILED:${redactSecrets(err?.message||err,secrets)}`});return;
            }
          }
          const guard=createRiskGuard({dataDir:resolvedLiveDataDir,config:cfg.riskCaps||{},extraSecrets:secrets});
          await guard.init();
          const result=await guard.resetCircuitBreakers({
            clearKillSwitch,
            reanchorDailyNavSol,
            clearTxFailures,
            clearRpcDisconnect,
            operatorReason
          });
          sendJson(res,200,{ok:true,result});return;
        }
        if(req.method==='POST'&&path==='/api/live/shadow-arena'){
          const body=await readJsonBody(req);
          if(typeof body.paused!=='boolean'){
            sendJson(res,400,{ok:false,error:'INVALID_PAUSED_FLAG'});return;
          }
          setShadowArenaPaused(body.paused);
          await saveRuntimeConfig(resolvedLiveDataDir,{pauseShadowArenaWhenLiveRunning:body.paused}).catch(()=>{});
          await tryControlCommand('RELOAD_CONFIG',{},5000).catch(()=>{});
          sendJson(res,200,{ok:true,shadowArenaPaused});return;
        }
        sendJson(res,404,{error:'ROUTE_NOT_FOUND',path});return;
      }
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
  return {handler,startWatcher,stopWatcher,shutdown,stitchLiveCandle,hunter,liveDataDir:resolvedLiveDataDir,getLiveAuthToken,setShadowArenaPaused,getShadowArenaPaused:()=>shadowArenaPaused}; }
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]; if(isMain){
  const {values}=parseArgs({options:{port:{type:'string',default:process.env.COCKPIT_PORT||'8791'},host:{type:'string',default:process.env.COCKPIT_HOST||'127.0.0.1'}}});
  const port=Number(values.port),host=values.host,app=createCockpitApp();
  await app.getLiveAuthToken();
  app.setShadowArenaPaused(true);
  app.startWatcher();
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
