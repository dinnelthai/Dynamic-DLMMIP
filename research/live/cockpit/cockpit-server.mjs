import {createServer} from 'node:http';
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
const MIME={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};
function isValidBase58Pool(addr){
  if(typeof addr!=='string'||!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim()))return false;
  try{return new PublicKey(addr.trim()).toBase58()===addr.trim();}catch{return false;}
}
export function createCockpitApp({rootDir=ROOT,dataDir=DATA,idlPath=IDL_PATH,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',enableNetworkRpc=true,fetcher:optionsFetcher=fetch}={}){
  const sessions=new Map(),marketCache=new Map(),poolMetaCache=new Map(),candleCache=new Map(),candleInFlight=new Map(),liveSlotTicks=new Map(),externalCache=new Map(),autoSseClients=new Set();
  const setBounded=(map,key,val,limit)=>{if(map.has(key))map.delete(key);map.set(key,val);while(map.size>limit)map.delete(map.keys().next().value);};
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
    let unitScale=payload.frozenUnitScale;
    const rawLast=payload.candles[payload.candles.length-1];
    if(unitScale==null&&market&&market.activePrice>0&&rawLast?.close>0){
      const ticks=liveSlotTicks.get(payload.pool)??[];
      let matchedTick=null,bestDt=Infinity;
      for(const t of ticks){
        const dt=Math.abs(t.sec-rawLast.timestamp);
        if(dt<=stepSec&&dt<bestDt&&t.price>0){bestDt=dt;matchedTick=t;}
      }
      const refPrice=matchedTick?.price??market.activePrice;
      const ratio=rawLast.close/refPrice;
      unitScale=(ratio>5||ratio<0.2)?(refPrice/rawLast.close):1;
      payload.frozenUnitScale=unitScale;
    }
    if(!(unitScale>0))unitScale=1;
    let candles=payload.candles.map(c=>({...c,open:c.open*unitScale,high:c.high*unitScale,low:c.low*unitScale,close:c.close*unitScale}));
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
        const rows=Array.isArray(raw?.data)?raw.data.filter(c=>Number.isFinite(c?.open)&&Number.isFinite(c?.close)&&c?.low>0).sort((a,b)=>a.timestamp-b.timestamp):[];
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
  function broadcastAutoSse(){
    if(!autoSseClients.size)return;
    for(const c of autoSseClients){
      hunter.getDashboardPayload(c.focusPool,{allowNetworkFetch:false}).then(p=>c.res.write(`event: warroom\ndata: ${JSON.stringify(p)}\n\n`)).catch(()=>autoSseClients.delete(c)); }
  }
  function startWatcher(){if(!watcherTimer){void hunter.startLoop();watcherTimer=setInterval(broadcastAutoSse,2500);}}
  function stopWatcher(){
    hunter.stopLoop(); if(watcherTimer){clearInterval(watcherTimer);watcherTimer=null;}
    for(const c of autoSseClients){try{c.res.end();}catch{}}
    autoSseClients.clear(); }
  async function readJsonBody(req){
    const chunks=[];let total=0; for await(const chunk of req){total+=chunk.length;if(total>256*1024)throw new Error('PAYLOAD_TOO_LARGE');chunks.push(chunk);}
    return chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{}; }
  function sendJson(res,status,payload,extraHeaders={}){
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extraHeaders});
    res.end(JSON.stringify(payload)); }
  async function handler(req,res){
    try{
      if(req.method==='POST'&&req.headers?.origin){
        try{if(new URL(req.headers.origin).host!==req.headers.host){sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}}
        catch{sendJson(res,403,{error:'CROSS_ORIGIN_FORBIDDEN'});return;}
      }
      const url=new URL(req.url||'/','http://127.0.0.1'),path=url.pathname.replace(/^\/dlmm(?=\/|$)/,'')||'/'; if(req.method==='GET'&&path==='/health'){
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
        res.writeHead(200,{'Content-Type':MIME['.html'],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(html);return; }
      if(req.method==='GET'&&path.startsWith('/assets/')){
        const name=path.slice(8);if(!/^[a-zA-Z0-9._-]+$/.test(name)){sendJson(res,404,{error:'ASSET_NOT_FOUND'});return;}
        const bytes=await readFile(join(COCKPIT_DIR,'public',name));
        res.writeHead(200,{'Content-Type':MIME[extname(name)]||'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(bytes);return;
      }
      if(req.method==='GET'&&path==='/api/cockpit/autopilot'){
        const focusArg=url.searchParams.get('focus')||null;
        sendJson(res,200,await hunter.getDashboardPayload(focusArg,{allowNetworkFetch:Boolean(focusArg)}));return; }
      if(req.method==='GET'&&path==='/api/cockpit/autopilot-stream'){
        const focusPool=url.searchParams.get('focus')||null;
        res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform',Connection:'keep-alive','X-Accel-Buffering':'no'});
        const client={res,focusPool};autoSseClients.add(client);
        res.write(`event: warroom\ndata: ${JSON.stringify(await hunter.getDashboardPayload(focusPool,{allowNetworkFetch:false}))}\n\n`);
        const hb=setInterval(()=>{try{res.write(': heartbeat\n\n');}catch{clearInterval(hb);autoSseClients.delete(client);}},15000);
        req.on?.('close',()=>{clearInterval(hb);autoSseClients.delete(client);}); return; }
      if(req.method==='POST'&&path==='/api/cockpit/autopilot-config'){
        const body=await readJsonBody(req); if(body.focusPool)hunter.setFocusPool(String(body.focusPool));
        if(body.forceRescan){await hunter.scanGlobalPools(true);await hunter.autonomousTick();}
        const dash=await hunter.getDashboardPayload(body.focusPool||null,{allowNetworkFetch:Boolean(body.focusPool)});broadcastAutoSse();sendJson(res,200,dash);return; }
      if(req.method==='GET'&&path==='/api/cockpit/dump'){
        const dump=await logger.buildDiagnosticDump(await hunter.getDashboardPayload(null,{allowNetworkFetch:false})),stamp=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
        sendJson(res,200,dump,{'Content-Disposition':`attachment; filename="autoresearch-dlmm-sol-dump-${stamp}.json"`});return; }
      if(req.method==='GET'&&path==='/api/cockpit/dump-jsonl'){
        const raw=await logger.readRawEventsJsonl(),stamp=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store','Content-Disposition':`attachment; filename="autoresearch-events-${stamp}.jsonl"`});res.end(raw);return;
      }
      if(req.method==='GET'&&path==='/api/cockpit/pools'){const pools=await listAvailablePools();sendJson(res,200,{pools,defaultPool:pools[0]?.pool??null});return;}
      if(req.method==='GET'&&path==='/api/cockpit/state'){
        const pool=url.searchParams.get('pool');if(!isValidBase58Pool(pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        const market=await loadPoolMarket(pool);if(!market){sendJson(res,404,{error:'POOL_STATE_NOT_FOUND'});return;}
        const meta=enableNetworkRpc?await fetchPoolMeta(market):null; let ext=externalCache.get(market.mintX);
        if(enableNetworkRpc&&(!ext||Date.now()-ext.at>45000)){
          try{ext={at:Date.now(),data:await observeExternalMarket({pool:market.pool,mint:market.mintX},{fetcher:optionsFetcher})};setBounded(externalCache,market.mintX,ext,128);}catch{}
        }
        const sess=getSession(pool);sess.onMarketSnapshot(market);
        sendJson(res,200,{market:serializePublicMarket(market,meta),external:ext?.data??null,session:sess.getPublicState(market)});return; }
      if(req.method==='GET'&&path==='/api/cockpit/candles'){
        const pool=url.searchParams.get('pool'),tf=url.searchParams.get('tf')||'5m';
        if(!isValidBase58Pool(pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        sendJson(res,200,await fetchCandles(pool,tf,await loadPoolMarket(pool)));return; }
      if(req.method==='POST'&&(path==='/api/cockpit/quote-spot'||path==='/api/cockpit/quote-lp')){
        const body=await readJsonBody(req);if(!isValidBase58Pool(body.pool)){sendJson(res,400,{error:'INVALID_POOL_ADDRESS'});return;}
        const market=await loadPoolMarket(body.pool);if(!market){sendJson(res,404,{error:'POOL_STATE_NOT_FOUND'});return;}
        sendJson(res,200,path.endsWith('-spot')?quoteSpotSwap(market,body):quoteLpDeposit(market,body));return; }
      sendJson(res,404,{error:'ROUTE_NOT_FOUND',path}); }catch(err){
      logger.recordError(err.message||'HTTP_HANDLER_ERR'); sendJson(res,500,{error:err.message||'INTERNAL_SERVER_ERROR'}); }
  }
  return {handler,startWatcher,stopWatcher,stitchLiveCandle}; }
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]; if(isMain){
  const {values}=parseArgs({options:{port:{type:'string',default:process.env.COCKPIT_PORT||'8791'},host:{type:'string',default:process.env.COCKPIT_HOST||'127.0.0.1'}}});
  const port=Number(values.port),host=values.host,app=createCockpitApp(); app.startWatcher();
  const server=createServer((req,res)=>{void app.handler(req,res);});
  server.listen(port,host,()=>console.log(`AutoResearch Pure-SOL Autonomous LP Arena: http://${host}:${port}`));
  const shutdown=()=>{app.stopWatcher();server.close(()=>process.exit(0));}; process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown); }
