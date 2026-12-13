import {mkdir,readFile,writeFile,appendFile,rename,stat,open} from 'node:fs/promises';
import {join} from 'node:path';
const MAX_LOG_BYTES=20*1024*1024,TAIL_READ_BYTES=512*1024;
function redactString(str){
  return String(str)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'`,;)}\]<>\\]+):([^@\s/"'`,;)}\]<>\\]+)@/gi,'$1[REDACTED]:[REDACTED]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/"'`,;)}\]<>\\]+)@/gi,'$1[REDACTED]@')
    .replace(/([?&](?:api[-_]?key|token|key|secret|auth)=)([^&#\s"'`,;)}\]<>\\]+)/gi,'$1[REDACTED]')
    .replace(/(\/node\/(?:ws\/)?v\d+\/[^/\s"'`,;)}\]<>\\]+\/[^/\s"'`,;)}\]<>\\]+\/)([^/?#\s"'`,;)}\]<>\\]{10,})/gi,'$1[REDACTED]')
    .replace(/(\/(?:ws\/)?v\d+\/[^/\s"'`,;)}\]<>\\]+\/mainnet\/)([^/?#\s"'`,;)}\]<>\\]{10,})/gi,'$1[REDACTED]')
    .replace(/(\/v[23]\/)([^/?#\s"'`,;)}\]<>\\]+)/gi,'$1[REDACTED]')
    .replace(/(\/)([0-9a-f]{24,})(?=[/?#\s"'`,;)}\]<>\\]|$)/gi,'$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi,'$1 [REDACTED]');
}
export function redactSecrets(val,seen=new WeakSet()){
  if(val==null)return val;
  if(typeof val==='string')return redactString(val);
  if(typeof val==='number'||typeof val==='boolean')return val;
  if(typeof val==='bigint')return val.toString();
  if(val instanceof Date)return val;
  if(val instanceof Error){
    if(seen.has(val))return '[Circular]';
    seen.add(val);
    try{
      const out={name:val.name||'Error',message:redactString(val.message||'')};
      if(val.code!==undefined)out.code=redactSecrets(val.code,seen);
      if(val.stack)out.stack=redactString(val.stack);
      if(val.cause!==undefined)out.cause=redactSecrets(val.cause,seen);
      return out;
    }finally{seen.delete(val);}
  }
  if(typeof val==='object'){
    if(seen.has(val))return '[Circular]';
    seen.add(val);
    try{
      if(Array.isArray(val))return val.map(v=>redactSecrets(v,seen));
      const out={};
      for(const [k,v] of Object.entries(val))out[k]=redactSecrets(v,seen);
      return out;
    }finally{seen.delete(val);}
  }
  return val;
}
export function createAutopilotLogger({dataDir}){
  const baseDir=join(dataDir,'autopilot'); const eventsPath=join(baseDir,'events.jsonl'),eventsPrevPath=join(baseDir,'events.prev.jsonl');
  const tradesPath=join(baseDir,'trades.jsonl'),tradesPrevPath=join(baseDir,'trades.prev.jsonl'); const checkpointPath=join(baseDir,'checkpoint.json');
  const errorStats=new Map(),writeCounts=new Map(); let initialized=false,writeChain=Promise.resolve();
  async function ensureDir(){if(!initialized){await mkdir(baseDir,{recursive:true,mode:0o700});initialized=true;}}
  async function rotateIfNeeded(path,prevPath){
    try{if((await stat(path)).size>MAX_LOG_BYTES)await rename(path,prevPath);}catch{}
  }
  function recordError(code,samplePool=null,detail=null){
    const rawCode=code instanceof Error?(code.message||String(code)):(code&&typeof code==='object'&&typeof code.message==='string'?code.message:String(code||'UNKNOWN_ERROR'));
    const key=redactString(rawCode).slice(0,120),cur=errorStats.get(key),now=new Date().toISOString();
    const safePool=samplePool==null?null:redactSecrets(samplePool);
    const safeDetail=detail==null?null:redactSecrets(detail);
    if(!cur){
      if(errorStats.size>=128)errorStats.delete(errorStats.keys().next().value);
      errorStats.set(key,{count:1,firstAt:now,lastAt:now,samplePool:safePool,detail:safeDetail});
    }else{cur.count++;cur.lastAt=now;if(safePool)cur.samplePool=safePool;if(safeDetail)cur.detail=safeDetail;}
  }
  function enqueueAppend(targetPath,prevPath,obj){
    const line=JSON.stringify({ts:new Date().toISOString(),epochMs:Date.now(),...obj})+'\n'; writeChain=writeChain.then(async()=>{
      await ensureDir(); const cnt=(writeCounts.get(targetPath)||0)+1; writeCounts.set(targetPath,cnt);
      if(cnt>=150){writeCounts.set(targetPath,0);await rotateIfNeeded(targetPath,prevPath);}
      await appendFile(targetPath,line,{mode:0o600}); }).catch(()=>{}); }
  function logEvent(type,payload={}){
    const safePayload=payload&&typeof payload==='object'&&!Array.isArray(payload)?redactSecrets(payload):redactSecrets({value:payload});
    if(type.endsWith('_ERR')||type==='ERROR'||safePayload.error)recordError(safePayload.error||type,safePayload.pool||null,safePayload.detail||null);
    enqueueAppend(eventsPath,eventsPrevPath,{type,...safePayload}); }
  function logTrade(tradeRecord){
    const safeRecord=tradeRecord&&typeof tradeRecord==='object'&&!Array.isArray(tradeRecord)?redactSecrets(tradeRecord):redactSecrets({value:tradeRecord});
    enqueueAppend(tradesPath,tradesPrevPath,safeRecord);
  }
  async function saveCheckpoint(stateSnapshot){
    await ensureDir(); const tmp=`${checkpointPath}.tmp-${process.pid}`;
    const safeSnapshot=stateSnapshot&&typeof stateSnapshot==='object'&&!Array.isArray(stateSnapshot)?redactSecrets(stateSnapshot):{};
    const payload={schemaVersion:3,savedAt:new Date().toISOString(),savedEpochMs:Date.now(),errorBreakdown:redactSecrets(Object.fromEntries(errorStats.entries())),...safeSnapshot};
    await writeFile(tmp,JSON.stringify(payload,null,2),{mode:0o600});
    await rename(tmp,checkpointPath); }
  async function loadCheckpoint(){
    try{
      const parsed=JSON.parse(await readFile(checkpointPath,'utf8')); if(parsed?.schemaVersion===3&&parsed?.accountingStandard==='SOL'){
        const safeBreakdown={};
        for(const [k,v] of Object.entries(parsed.errorBreakdown??{})){
          if(!v||typeof v!=='object'||Array.isArray(v))continue;
          const safeKey=redactString(k).slice(0,120),safeVal=redactSecrets(v);
          const parsedCount=Number(v.count);
          safeVal.count=Number.isFinite(parsedCount)&&parsedCount>=0?parsedCount:0;
          safeBreakdown[safeKey]=safeVal;
          const prev=errorStats.get(safeKey);
          if(prev&&typeof prev==='object'){
            prev.count=(prev.count||0)+safeVal.count;
            if(safeVal.lastAt&&(!prev.lastAt||safeVal.lastAt>prev.lastAt))prev.lastAt=safeVal.lastAt;
            if(safeVal.samplePool)prev.samplePool=safeVal.samplePool;
            if(safeVal.detail)prev.detail=safeVal.detail;
          }else{errorStats.set(safeKey,safeVal);}
        }
        parsed.errorBreakdown=safeBreakdown;
        return redactSecrets(parsed); }
    }catch{}
    return null; }
  async function tailJsonl(filePath,maxLines=800){
    let fh=null; try{
      fh=await open(filePath,'r'); const {size}=await fh.stat();if(size<=0)return {totalLinesInFile:0,returnedLines:0,records:[]};
      const offset=Math.max(0,size-TAIL_READ_BYTES),len=size-offset,buf=Buffer.allocUnsafe(len); const {bytesRead}=await fh.read(buf,0,len,offset);
      let text=buf.subarray(0,bytesRead).toString('utf8'); if(offset>0){const nl=text.indexOf('\n');text=nl>=0?text.slice(nl+1):'';}
      const lines=text.trim().split('\n').filter(Boolean),out=[]; for(const l of lines.slice(-maxLines)){try{out.push(JSON.parse(l));}catch{}}
      return {totalLinesInFile:lines.length,returnedLines:out.length,truncatedWindow:offset>0,records:out};
    }catch{return {totalLinesInFile:0,returnedLines:0,records:[]};}
    finally{await fh?.close().catch(()=>{});}
  }
  async function buildDiagnosticDump(livePayload){
    await writeChain; const [eventsTail,tradesTail]=await Promise.all([tailJsonl(eventsPath,1000),tailJsonl(tradesPath,500)]);
    const safeLive=redactSecrets(livePayload&&typeof livePayload==='object'?livePayload:{});
    const closed=Array.isArray(safeLive.closedBotHistory)?safeLive.closedBotHistory:[],wins=closed.filter(c=>(c?.realizedSol??0)>0).length;
    const strategies=Array.isArray(safeLive.strategies)?safeLive.strategies:[];
    const frozenList=strategies.filter(s=>s?.controlGroupFrozen);
    const frozenMeanPct=frozenList.length?frozenList.reduce((acc,s)=>acc+(s.netPnlPct||0),0)/frozenList.length:0;
    return redactSecrets({
      dumpSchema:'autoresearch-autopilot-dump-v2',accountingStandard:'SOL',strategyVersion:safeLive.strategyVersion??'v2.5-sol',
      exportedAt:new Date().toISOString(),startedAt:safeLive.startedAtIso??null,uptimeHours:safeLive.uptimeHours??0,
      fidelityAudit:safeLive.fidelityMetrics??{},
      executiveSummary:{
        ...safeLive.summary,closedRoundTrips:closed.length,winCount:wins,lossCount:closed.length-wins,
        winRatePct:closed.length>0?Number(((wins/closed.length)*100).toFixed(2)):null,
        distinctErrorTypes:errorStats.size,totalErrorOccurrences:[...errorStats.values()].reduce((s,e)=>s+(Number.isFinite(Number(e?.count))?Number(e.count):0),0)
      },
      threeStrategyComparison:strategies.map(s=>{
        const frictionSol=(s.totalSwapSlippageSol||0)+(s.totalGasSimulatedSol||0);
        return {
          id:s.id,name:s.name,controlGroupFrozen:Boolean(s.controlGroupFrozen),initialVaultSol:s.initialVaultSol,
          totalNavSol:Number(s.totalNavSol.toFixed(6)),netPnlSol:Number(s.netPnlSol.toFixed(6)),netPnlPct:Number(s.netPnlPct.toFixed(3)),
          alphaVsFrozenMeanPct:Number(((s.netPnlPct||0)-frozenMeanPct).toFixed(3)),
          totalFeesEarnedSol:Number(s.totalFeesEarnedSol.toFixed(6)),totalSwapSlippageSol:Number((s.totalSwapSlippageSol||0).toFixed(6)),
          totalGasSimulatedSol:Number(s.totalGasSimulatedSol.toFixed(6)),netFeeAfterFrictionSol:Number((s.totalFeesEarnedSol-frictionSol).toFixed(6)),
          feeCoverageRatio:frictionSol>1e-9?Number((s.totalFeesEarnedSol/frictionSol).toFixed(3)):null,
          maxDrawdownPct:Number((s.maxDrawdownPct||0).toFixed(3)),
          activeBotCount:s.activeBotCount,totalRebalances:s.totalRebalances,closedCount:s.closedCount,
          winRatePct:s.winRatePct!=null?Number(s.winRatePct.toFixed(2)):null
        };
      }),
      errorBreakdown:Object.fromEntries(errorStats.entries()),
      activeBots:safeLive.activeBots,closedBotHistory:closed,radarPools:safeLive.radarPools,
      portfolioCurve:safeLive.portfolioCurve,tradeLedger:tradesTail,eventJournal:eventsTail
    });
  }
  async function readRawEventsJsonl(){
    await writeChain; const tail=await tailJsonl(eventsPath,5000); return tail.records.map(r=>JSON.stringify(r)).join('\n')+(tail.records.length?'\n':''); }
  async function flush(){await writeChain;}
  return {logEvent,logTrade,recordError,saveCheckpoint,loadCheckpoint,buildDiagnosticDump,readRawEventsJsonl,flush};
}
