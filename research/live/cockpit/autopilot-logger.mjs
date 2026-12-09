import {mkdir,readFile,writeFile,appendFile,rename,stat,open} from 'node:fs/promises';
import {join} from 'node:path';
const MAX_LOG_BYTES=20*1024*1024,TAIL_READ_BYTES=512*1024;
export function createAutopilotLogger({dataDir}){
  const baseDir=join(dataDir,'autopilot'); const eventsPath=join(baseDir,'events.jsonl'),eventsPrevPath=join(baseDir,'events.prev.jsonl');
  const tradesPath=join(baseDir,'trades.jsonl'),tradesPrevPath=join(baseDir,'trades.prev.jsonl'); const checkpointPath=join(baseDir,'checkpoint.json');
  const errorStats=new Map(),writeCounts=new Map(); let initialized=false,writeChain=Promise.resolve();
  async function ensureDir(){if(!initialized){await mkdir(baseDir,{recursive:true,mode:0o700});initialized=true;}}
  async function rotateIfNeeded(path,prevPath){
    try{if((await stat(path)).size>MAX_LOG_BYTES)await rename(path,prevPath);}catch{}
  }
  function recordError(code,samplePool=null,detail=null){
    const key=String(code||'UNKNOWN_ERROR').slice(0,120),cur=errorStats.get(key),now=new Date().toISOString();
    if(!cur){
      if(errorStats.size>=128)errorStats.delete(errorStats.keys().next().value);
      errorStats.set(key,{count:1,firstAt:now,lastAt:now,samplePool,detail});
    }else{cur.count++;cur.lastAt=now;if(samplePool)cur.samplePool=samplePool;if(detail)cur.detail=detail;}
  }
  function enqueueAppend(targetPath,prevPath,obj){
    const line=JSON.stringify({ts:new Date().toISOString(),epochMs:Date.now(),...obj})+'\n'; writeChain=writeChain.then(async()=>{
      await ensureDir(); const cnt=(writeCounts.get(targetPath)||0)+1; writeCounts.set(targetPath,cnt);
      if(cnt>=150){writeCounts.set(targetPath,0);await rotateIfNeeded(targetPath,prevPath);}
      await appendFile(targetPath,line,{mode:0o600}); }).catch(()=>{}); }
  function logEvent(type,payload={}){
    if(type.endsWith('_ERR')||type==='ERROR'||payload.error)recordError(payload.error||type,payload.pool||null,payload.detail||null);
    enqueueAppend(eventsPath,eventsPrevPath,{type,...payload}); }
  function logTrade(tradeRecord){enqueueAppend(tradesPath,tradesPrevPath,tradeRecord);}
  async function saveCheckpoint(stateSnapshot){
    await ensureDir(); const tmp=`${checkpointPath}.tmp-${process.pid}`;
    await writeFile(tmp,JSON.stringify({schemaVersion:3,savedAt:new Date().toISOString(),savedEpochMs:Date.now(),errorBreakdown:Object.fromEntries(errorStats.entries()),...stateSnapshot},null,2),{mode:0o600});
    await rename(tmp,checkpointPath); }
  async function loadCheckpoint(){
    try{
      const parsed=JSON.parse(await readFile(checkpointPath,'utf8')); if(parsed?.schemaVersion===3&&parsed?.accountingStandard==='SOL'){
        for(const [k,v] of Object.entries(parsed.errorBreakdown??{}))errorStats.set(k,v); return parsed; }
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
    const closed=livePayload.closedBotHistory??[],wins=closed.filter(c=>(c.realizedSol??0)>0).length;
    const frozenList=(livePayload.strategies??[]).filter(s=>s.controlGroupFrozen);
    const frozenMeanPct=frozenList.length?frozenList.reduce((acc,s)=>acc+(s.netPnlPct||0),0)/frozenList.length:0;
    return {
      dumpSchema:'autoresearch-autopilot-dump-v2',accountingStandard:'SOL',strategyVersion:livePayload.strategyVersion??'v2.5-sol',
      exportedAt:new Date().toISOString(),startedAt:livePayload.startedAtIso??null,uptimeHours:livePayload.uptimeHours??0,
      fidelityAudit:livePayload.fidelityMetrics??{},
      executiveSummary:{
        ...livePayload.summary,closedRoundTrips:closed.length,winCount:wins,lossCount:closed.length-wins,
        winRatePct:closed.length>0?Number(((wins/closed.length)*100).toFixed(2)):null,
        distinctErrorTypes:errorStats.size,totalErrorOccurrences:[...errorStats.values()].reduce((s,e)=>s+e.count,0)
      },
      threeStrategyComparison:(livePayload.strategies??[]).map(s=>{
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
      activeBots:livePayload.activeBots,closedBotHistory:closed,radarPools:livePayload.radarPools,
      portfolioCurve:livePayload.portfolioCurve,tradeLedger:tradesTail,eventJournal:eventsTail
    };
  }
  async function readRawEventsJsonl(){
    await writeChain; const tail=await tailJsonl(eventsPath,5000); return tail.records.map(r=>JSON.stringify(r)).join('\n')+(tail.records.length?'\n':''); }
  async function flush(){await writeChain;}
  return {logEvent,logTrade,recordError,saveCheckpoint,loadCheckpoint,buildDiagnosticDump,readRawEventsJsonl,flush};
}
