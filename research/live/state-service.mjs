import {mkdir,readdir,readFile,writeFile,rename,unlink,stat,realpath} from 'node:fs/promises';
import {resolve,join,relative,isAbsolute,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {parseArgs} from 'node:util';
import {PublicKey} from '@solana/web3.js';
import {captureAccounts} from '../capture-accounts.mjs';
import {captureSwaps} from './capture-swaps.mjs';
import {decodeMarketCapture} from './inspect-bins.mjs';
import {inspectPositionCapture} from './inspect-position.mjs';
import {inspectSwapsCapture} from './inspect-swaps.mjs';
import {createReadRpc} from './rpc-read.mjs';
import {mergeHistory,streamHealth,pendingStream,historyBatch,completeEmptyEventIndex,observedStream} from './state-core.mjs';
import {runCollectorLanes,serializedWriter} from './collector-scheduler.mjs';
import {repairPlan,advanceRepair,failedRepair,historyCoverage} from './history-repair.mjs';
import {dependencyPlan,sameAccounts} from './account-dependency-plan.mjs';
import {diagnosticLog,sanitizeDiagnosticDetail,classifyErrorReason} from './diagnostic-log.mjs';
import {extractMarket} from './engine-input.mjs';
import {getSamePairReferences} from './market-api.mjs';
import {referenceProbeSizes} from './reference-math.mjs';
import {sha} from './evidence-digest.mjs';
import {acquireWriterLock} from './terminal-runtime.mjs';
import {collectReferencedCaptures,pruneRawCaptures} from './raw-gc.mjs';
const ROOT=fileURLToPath(new URL('../../',import.meta.url)),RAW=resolve(ROOT,'data/raw');
const assert=(v,m)=>{if(!v)throw Error(m);},key=v=>new PublicKey(v).toBase58();
const wrapScriptErr=(scriptName,fn)=>fn().catch(e=>{if(e&&typeof e==='object'&&!e.script)e.script=scriptName;throw e;});
const {values}=parseArgs({options:{config:{type:'string'},once:{type:'boolean'},'market-only':{type:'boolean'},port:{type:'string',default:'8788'},help:{type:'boolean'}}});
if(values.help){console.log('node research/live/state-service.mjs --config data/live-config.json [--once [--market-only] | --port 8788]');process.exit(0);}
assert(values.config,'config required'); const marketOnly=values['market-only']===true;
assert(!marketOnly||values.once===true,'market-only requires --once'); assert((await stat(values.config)).size<=32768,'config too large');
const cfg=JSON.parse(await readFile(values.config,'utf8')),pool=key(cfg.pool);
const positions=(cfg.positions??[]).map(key),references=(cfg.references??[]).map(key);
assert(positions.length<=10&&new Set(positions).size===positions.length&&!positions.includes(pool),'invalid positions');
assert(references.length<=8&&new Set(references).size===references.length&&!references.includes(pool),'invalid references');
const provider=cfg.provider??'solana-rpc'; assert(/^[a-zA-Z0-9_-]{1,48}$/.test(provider),'invalid provider label');
const interval=cfg.pollSeconds??60,maxAge=cfg.maxAgeSeconds??180,historyPages=cfg.historyPages??2,historyLimit=cfg.historyLimit??20;
assert(Number.isInteger(interval)&&interval>=15&&interval<=3600&&Number.isInteger(maxAge)&&maxAge>=interval&&maxAge<=86400,'invalid intervals');
assert(Number.isInteger(historyPages)&&historyPages>=1&&historyPages<=20&&Number.isInteger(historyLimit)&&historyLimit>=1&&historyLimit<=100,'invalid history bounds');
const historyRetention=cfg.historyRetention??2000,historyTimeoutSeconds=cfg.historyTimeoutSeconds??120;
assert(Number.isSafeInteger(historyRetention)&&historyRetention>=historyPages*historyLimit&&historyRetention<=20000,'invalid history retention');
assert(Number.isSafeInteger(historyTimeoutSeconds)&&historyTimeoutSeconds>=30&&historyTimeoutSeconds<=900,'invalid history timeout');
const positionSeconds=cfg.positionPollSeconds??interval,referenceSeconds=cfg.referencePollSeconds??Math.max(interval,60),historySeconds=cfg.historyPollSeconds??interval;
assert([positionSeconds,referenceSeconds,historySeconds].every(v=>Number.isInteger(v)&&v>=15&&v<=3600),'invalid stream intervals');
const rawRetentionSeconds=cfg.rawRetentionSeconds??86400;
assert(Number.isInteger(rawRetentionSeconds)&&rawRetentionSeconds>=60&&rawRetentionSeconds<=30*86400,'invalid rawRetentionSeconds');
const rawMaxDirs=cfg.rawMaxDirs??null;
assert(rawMaxDirs===null||(Number.isInteger(rawMaxDirs)&&rawMaxDirs>=1&&rawMaxDirs<=100000),'invalid rawMaxDirs');
const idl=resolve(ROOT,cfg.idl??'data/raw/dlmm-idl.json'),dir=join(ROOT,'data',marketOnly?'live-preview':'live',pool);
const rpcEndpoint=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com';
const sharedAccountRpc=createReadRpc(rpcEndpoint,{maxBytes:32*1024*1024});
const sharedHistoryRpc=createReadRpc(rpcEndpoint,{maxBytes:16*1024*1024});
const finalizedTxCache=new Map(),finalizedBlockCache=new Map();
await mkdir(dir,{recursive:true,mode:0o700});
const stateFile=join(dir,'state.json'),lockPath=join(dir,'writer.lock'),lock=await acquireWriterLock(lockPath);
let state={schemaVersion:1,pool,sequence:0,streams:{},history:{},decisionReady:false,limitations:[
  'Unverified chain observations only; upstream live acceptance not completed.', 'Separate stream slots are not a common market snapshot.',
  'Polling is not a websocket subscription or proof of continuous history.'
]}; let stopping=false,server=null,historyCursor=0,marketHints=[],referenceDiscovery=null;
const positionHints=new Map(),children=new Set(),controller=new AbortController(); try{
  await lock.writeFile(String(process.pid)); try{
    assert((await stat(stateFile)).size<=64*1024*1024,'persisted state exceeds size cap'); const old=JSON.parse(await readFile(stateFile,'utf8'));
    assert(old.pool===pool&&old.schemaVersion===1&&Number.isSafeInteger(old.sequence)&&old.streams&&old.history,'invalid persisted state');
    state={...old,decisionReady:false}; historyCursor=Number.isSafeInteger(old.historyCursor)&&old.historyCursor>=0?old.historyCursor:0;
    for(const [k,v] of Object.entries(state.streams))state.streams[k]=pendingStream(v,Date.now()); }catch(e){if(e.code!=='ENOENT')throw e;}
  async function capturePath(value){
    assert(typeof value==='string','missing capture directory'); const p=await realpath(resolve(ROOT,value)),rel=relative(await realpath(RAW),p);
    assert(rel&&!rel.startsWith('..')&&!isAbsolute(rel)&&!rel.includes('/')&&!rel.includes('\\'),'invalid capture directory'); return p; }
  async function run(script,args,timeout=180000){
    assert(!stopping,'service stopping'); const scriptName=basename(script); const res=await new Promise((ok,fail)=>{
      const ch=spawn(process.execPath,[join(ROOT,script),...args],{cwd:ROOT,env:process.env,stdio:['ignore','pipe','pipe']}); children.add(ch);
      let chunks=[],errChunks=[],size=0,errSize=0,timed=false,overflow=false; const kill=setTimeout(()=>{timed=true;ch.kill('SIGKILL');},timeout);
      ch.stdout.on('data',b=>{size+=b.length;if(size>32*1024*1024){overflow=true;ch.kill('SIGKILL');}else chunks.push(b);});
      ch.stderr.on('data',b=>{if(errSize<2048){errChunks.push(b.subarray(0,2048-errSize));errSize+=b.length;}});
      ch.once('error',e=>{children.delete(ch);clearTimeout(kill);fail(e);});
      ch.once('close',code=>{children.delete(ch);clearTimeout(kill);ok({code,timed,overflow,stdout:Buffer.concat(chunks).toString('utf8'),stderrHint:sanitizeDiagnosticDetail(Buffer.concat(errChunks).toString('utf8'))});});
    }); const fail=msg=>{const e=new Error(msg);e.script=scriptName;e.stderrHint=res.stderrHint;throw e;};
    if(res.timed||res.overflow)fail('child timeout or output cap');
    let report;try{report=JSON.parse(res.stdout);}catch{fail('child did not return a JSON report (exit '+String(res.code)+')');}
    return {code:res.code,report,script:scriptName,stderrHint:res.stderrHint}; }
  async function readManifest(p){
    const file=join(p,'manifest.json');assert((await stat(file)).size<=16*1024*1024,'manifest too large'); return JSON.parse(await readFile(file,'utf8')); }
  async function accounts(addresses){
    assert(!stopping,'service stopping');
    const unique=[...new Set(addresses)].filter(a=>a!==pool); assert(unique.length<=99,'snapshot exceeds one RPC request; no cross-slot stitching');
    const out=await wrapScriptErr('capture-accounts.mjs',()=>captureAccounts({pool,accounts:unique,provider,rootDir:ROOT,rpc:sharedAccountRpc,rpcUrl:rpcEndpoint}));
    const p=await capturePath(out.directory),m=await readManifest(p);
    assert(m.pool===pool&&m.raw&&Number.isSafeInteger(m.contextSlot),'raw snapshot unavailable'); return {p,m}; }
  async function market(){
    const clock='SysvarC1ock11111111111111111111111111111111';
    const plan=()=>dependencyPlan({pool,market:marketHints,positions,positionHints,clock:cfg.includeClock===true?clock:null});
    let required=plan().accounts,fallback=null; for(let attempt=0;attempt<5;attempt++){
      const {p,m}=await accounts(required),{identity,bins}=await decodeMarketCapture(p,idl);
      assert(identity.slot===m.contextSlot&&bins.slot===m.contextSlot&&identity.rawHash===m.raw.sha256&&bins.rawHash===m.raw.sha256,'snapshot evidence mismatch');
      if(identity.status==='UNSUPPORTED_ENGINE_INPUT')throw Error('unsupported market identity');
      const base=[...new Set([...(identity.requiredAccounts??[]),bins.bitmap,...(bins.expected??[]).map(x=>x.address)].filter(Boolean))].filter(a=>a!==pool);
      const marketReady=identity.status==='IDENTITY_CHECKED_UNVERIFIED'&&bins.status==='BITMAP_COVERAGE_CHECKED_UNVERIFIED'; if(base.length<=99)marketHints=base;
      const positionReports={}; if(marketReady){
        for(const address of positions){
          try{
            const report=await wrapScriptErr('inspect-position.mjs',()=>inspectPositionCapture({capture:p,idl,position:address}));
            assert(report.slot===m.contextSlot&&report.rawHash===m.raw.sha256&&report.position===address,'position evidence mismatch');
            if(Array.isArray(report.requiredAccounts))positionHints.set(address,report.requiredAccounts);
            if(report.status==='POSITION_CALCULATED_UNVERIFIED')positionReports[address]=report; }catch{}
        }
        fallback={capture:relative(ROOT,p),slot:m.contextSlot,identity,bins,positionReports,dependencyPlan:{requested:required.length,marketAccounts:marketHints.length,deferred:plan().deferred,positionsMatched:Object.keys(positionReports).length}};
        if(Object.keys(positionReports).length===positions.length||!values.once)return fallback; }
      if(base.length>99)throw Error('market snapshot exceeds one RPC request ('+String(base.length)+' accounts)'); const next=plan().accounts;
      if(sameAccounts(next,required)){if(marketReady)return fallback;throw Error('snapshot remains partial or unsupported');}
      if(marketReady&&attempt===4)return fallback; required=next; }
    if(fallback)return fallback; throw Error('snapshot discovery did not converge'); }
  async function position(address){
    const cs=state.streams.market,common=streamHealth(cs,Date.now(),maxAge*1000)==='RECENT_UNVERIFIED'?cs.evidence:null,shared=common?.positionReports?.[address];
    if(shared?.status==='POSITION_CALCULATED_UNVERIFIED')return {capture:common.capture,slot:common.slot,report:shared,commonMarketCapture:true,commonReceivedAt:cs.receivedAt};
    let required=[...new Set([address,...(positionHints.get(address)??[])])].filter(a=>a!==pool); if(required.length>99)required=[address];
    for(let attempt=0;attempt<3;attempt++){
      const {p,m}=await accounts(required),report=await wrapScriptErr('inspect-position.mjs',()=>inspectPositionCapture({capture:p,idl,position:address}));
      assert(report.slot===m.contextSlot&&report.rawHash===m.raw.sha256&&report.position===address,'position evidence mismatch');
      if(Array.isArray(report.requiredAccounts))positionHints.set(address,report.requiredAccounts);
      if(report.status==='POSITION_CALCULATED_UNVERIFIED')return {capture:relative(ROOT,p),slot:m.contextSlot,report,commonMarketCapture:false};
      const next=[...new Set([...required,...(report.requiredAccounts??[])])];
      assert(next.length>required.length,'position missing or unsupported');required=next; }
    throw Error('position discovery did not converge'); }
  async function history(address){
    assert(!stopping,'service stopping');
    const oldHead=observedStream(state.streams['history:'+address]),head=oldHead?.evidence?.repairCapture===true?oldHead.evidence.recentHead:oldHead;
    const previous=state.history[address],turn=(previous?.repairTurn??0)+1,plan=values.once?{repair:false,before:null}:repairPlan(previous,turn);
    if(previous)state.history[address]={...previous,repairTurn:turn};
    const failRepair=reason=>{if(plan.repair&&previous)state.history[address]={...state.history[address],repair:failedRepair(previous,plan,reason),repairTurn:turn};};
    const knownSignatures=!plan.repair&&previous?.headSignatures?.length?new Set(previous.headSignatures.map(s=>s.signature)):null;
    let out,p,m;
    try{
      out=await wrapScriptErr('capture-swaps.mjs',()=>captureSwaps({pool,position:address===pool?null:address,pages:historyPages,limit:historyLimit,before:plan.before,provider,rootDir:ROOT,rpc:sharedHistoryRpc,rpcUrl:rpcEndpoint,knownSignatures,finalizedTxCache,finalizedBlockCache}));
      p=await capturePath(out.directory);m=await readManifest(p);
    }catch(e){failRepair('CAPTURE_FAILED');throw e;}
    assert(m.pool===pool&&m.indexAddress===address&&m.position===(address===pool?null:address)&&m.commitment==='finalized'&&Array.isArray(m.signatures)&&m.before===plan.before,'history identity mismatch');
    if(m.status==='EMPTY_PAGE_OBSERVED_UNVERIFIED'&&m.signatures.length===0&&!m.gaps?.length){
      failRepair('EMPTY_PAGE');return {capture:relative(ROOT,p),historyStatus:'EMPTY_OR_UNAVAILABLE',repairCapture:plan.repair,repair:state.history[address]?.repair??null,added:0,overlap:0};
    }
    if(m.status!=='BOUNDED_SAMPLE_CAPTURED_UNVERIFIED'||m.gaps?.length){
      failRepair('CAPTURE_PARTIAL');
      return {capture:relative(ROOT,p),historyStatus:'CAPTURE_PARTIAL',repairCapture:plan.repair,repair:state.history[address]?.repair??null,signatureCount:m.signatures.length,gapCount:m.gaps?.length??0,gapReasons:[...new Set((m.gaps??[]).map(g=>g.reason))].slice(0,20),added:0,overlap:0};
    }
    let decoded;try{decoded=await wrapScriptErr('inspect-swaps.mjs',()=>inspectSwapsCapture({capture:p,idl}));}catch(e){failRepair('DECODE_FAILED');throw e;}
    assert(decoded.pool===pool&&decoded.position===(address===pool?null:address)&&Array.isArray(decoded.transactions)&&Array.isArray(decoded.gaps),'history report mismatch');
    const emptyIndex=completeEmptyEventIndex(m,decoded); if((decoded.status!=='EVENTS_DECODED_UNVERIFIED'&&!emptyIndex)||decoded.gaps.length){
      failRepair('DECODE_PARTIAL');return {capture:relative(ROOT,p),historyStatus:'DECODE_PARTIAL',repairCapture:plan.repair,repair:state.history[address]?.repair??null,added:0,overlap:0,decoded};
    }
    const merged=mergeHistory(state.history[address],m.signatures.map(s=>({signature:s.signature,slot:s.slot,capture:relative(ROOT,p)})),historyRetention);
    const repair=advanceRepair(previous,m.signatures,m,plan);
    const headSignatures=plan.repair?previous?.headSignatures??null:m.signatures.map(x=>({signature:x.signature,slot:x.slot}));
    if(!plan.repair&&previous?.headSignatures?.length&&!previous.headSignatures.some(o=>m.signatures.some(n=>n.signature===o.signature))){merged.gapObserved=true;merged.status='OVERLAP_MISSING';}
    const coverage=historyCoverage(merged,repair); state.history[address]={...merged,repair,repairTurn:turn,headSignatures,coverage}; return {
      capture:relative(ROOT,p),
      ...(plan.repair&&head?.evidence?.decoded?.status==='EVENTS_DECODED_UNVERIFIED'?{recentHead:{status:head.status,receivedAt:head.receivedAt,evidence:{capture:head.evidence.capture,historyStatus:head.evidence.historyStatus,repairCapture:false,decoded:head.evidence.decoded}}}:{}),
      historyStatus:emptyIndex?'DECODE_PARTIAL':coverage,historyGapObserved:merged.gapObserved,historyComplete:false,added:merged.added,overlap:merged.overlap,repair,repairCapture:plan.repair,decoded
    }; }
  async function reference(){
    assert(cfg.autoReferenceDiscovery!==false||references.length>=1,'REFERENCES_NOT_CONFIGURED');
    let ms;try{ms=extractMarket(state);}catch{throw Error('REFERENCE_WAITING_FOR_MARKET');}
    assert(Date.now()-ms.receivedAt<=maxAge*1000,'REFERENCE_TARGET_MARKET_STALE'); let refs=references; if(!refs.length){
      if(!referenceDiscovery||referenceDiscovery.mint!==ms.mintX||Date.now()-referenceDiscovery.at>=300000)referenceDiscovery={mint:ms.mintX,at:Date.now(),pools:await getSamePairReferences(ms)};
      refs=referenceDiscovery.pools; }
    assert(refs.length>=1,'OPTIONAL_REFERENCE_POOLS_UNAVAILABLE'); const probes=referenceProbeSizes(ms,cfg);
    const r=await run('research/live/capture-references.mjs',['--pool',pool,'--provider',provider,...refs.flatMap(a=>['--reference',a]),'--probe-sol-raw',probes.buyRaw,...probes.sellRaw.flatMap(a=>['--sell-raw',a])]);
    const p=await capturePath(r.report.directory),m=await readManifest(p);
    assert(m.pool===pool&&m.mint===ms.mintX&&m.decimals===ms.decimalsX,'METEORA_REFERENCE_IDENTITY'); const bytes=await readFile(join(p,'manifest.json'));
    assert(m.status==='REFERENCE_EVIDENCE_UNVERIFIED','METEORA_REFERENCE_QUOTES_PARTIAL'); return {capture:relative(ROOT,p),report:m,manifestHash:sha(bytes)};
  }
  const writeState=serializedWriter(async data=>{const tmp=stateFile+'.tmp';await writeFile(tmp,data,{mode:0o600});await rename(tmp,stateFile);});
  const persist=async()=>{const data=JSON.stringify(state)+'\n';assert(Buffer.byteLength(data)<=64*1024*1024,'state exceeds size cap');await writeState(data);};
  async function collect(name,fn){
    const startedAt=Date.now(),before=state.streams[name];
    const superseded=()=>name.startsWith('position:')&&state.streams[name]!==before&&state.streams[name]?.status==='CAPTURED_UNVERIFIED'&&state.streams[name].evidence?.commonMarketCapture===true;
    try{
      const evidence=await fn();if(superseded())return;
      const partial=['OVERLAP_MISSING','BACKFILL_PENDING','UNRESOLVED_GAP','DECODE_PARTIAL','EMPTY_OR_UNAVAILABLE','CAPTURE_PARTIAL'].includes(evidence.historyStatus)||(evidence.decoded&&evidence.decoded.status!=='EVENTS_DECODED_UNVERIFIED');
      state.streams[name]={status:partial?'PARTIAL':'CAPTURED_UNVERIFIED',startedAt,receivedAt:evidence.commonMarketCapture===true?Math.min(startedAt,evidence.commonReceivedAt):startedAt,completedAt:Date.now(),evidence};
    }catch(e){
      if(superseded())return;
      const reason=classifyErrorReason(e,'CAPTURE_OR_VALIDATION_FAILED'),detail=sanitizeDiagnosticDetail([e?.message,e?.stderrHint].filter(Boolean).join(' | ')),failedScript=typeof e?.script==='string'?e.script:null;
      state.streams[name]={status:'BLOCKED',startedAt,receivedAt:Date.now(),reason,detail,failedScript,previousEvidence:state.streams[name]?.evidence??state.streams[name]?.previousEvidence??null};
      diagnosticLog({component:'COLLECTOR',pool,event:'STREAM_CAPTURE',status:'BLOCKED',reason,stream:name,script:failedScript,durationMs:Date.now()-startedAt,detail});
    }
    if(name==='market'&&state.streams.market.status==='CAPTURED_UNVERIFIED'){
      const m=state.streams.market; for(const [address,report] of Object.entries(m.evidence.positionReports??{})){
        if(report.status!=='POSITION_CALCULATED_UNVERIFIED')continue;
        state.streams['position:'+address]={status:'CAPTURED_UNVERIFIED',startedAt,receivedAt:m.receivedAt,completedAt:Date.now(),evidence:{capture:m.evidence.capture,slot:m.evidence.slot,report,commonMarketCapture:true,commonReceivedAt:m.receivedAt}};
      }
    }
    const cur=state.streams[name];
    console.log(JSON.stringify({pool,sequence:state.sequence,stream:name,status:cur.status,...(cur.status==='BLOCKED'?{reason:cur.reason,failedScript:cur.failedScript,detail:cur.detail}:{}),at:new Date().toISOString()}));
    await persist(); }
  const pruneStreams=()=>{
    const wanted=new Set(['market',...positions.map(a=>'position:'+a),'history:'+pool,...positions.map(a=>'history:'+a),'references']);
    for(const k of Object.keys(state.streams))if(!wanted.has(k))delete state.streams[k];
    for(const a of Object.keys(state.history))if(![pool,...positions].includes(a))delete state.history[a]; };
  let lastRawGcAt=0;
  async function collectAllProtectedCaptures(){
    const protectedNames=collectReferencedCaptures(state);
    for(const sub of ['live','live-preview']){
      const base=join(ROOT,'data',sub);
      let entries=[];try{entries=await readdir(base,{withFileTypes:true})}catch(e){if(e?.code==='ENOENT')continue;return null}
      for(const ent of entries){
        if(!ent.isDirectory())continue;
        const p=join(base,ent.name,'state.json');
        let raw;try{raw=await readFile(p,'utf8')}catch(e){if(e?.code==='ENOENT')continue;return null}
        let parsed;try{parsed=JSON.parse(raw)}catch{return null}
        for(const name of collectReferencedCaptures(parsed))protectedNames.add(name);
      }
    }
    return protectedNames;
  }
  async function maybePruneRaw(){
    const now=Date.now();
    if(lastRawGcAt&&now-lastRawGcAt<60000)return;
    lastRawGcAt=now;
    try{
      const protectedNames=await collectAllProtectedCaptures();
      if(!protectedNames)return;
      await pruneRawCaptures({rawDir:RAW,protectedNames,retentionMs:rawRetentionSeconds*1000,maxDirs:rawMaxDirs,nowMs:now});
    }catch{}
  }
  async function cycle(){
    state.sequence++;state.cycleStartedAt=Date.now();state.cycleCompletedAt=null;
    if(marketOnly){state.streams={market:pendingStream(state.streams.market,Date.now())};state.history={};await persist();await collect('market',market);state.cycleCompletedAt=Date.now();await persist();await maybePruneRaw();return;}
    pruneStreams(); const batch=historyBatch([pool,...positions],historyCursor,values.once===true);
    historyCursor=batch.nextCursor;state.historyCursor=historyCursor;
    for(const name of ['market',...positions.map(a=>'position:'+a),'references',...batch.addresses.map(a=>'history:'+a)])state.streams[name]=pendingStream(state.streams[name],Date.now());
    await persist();await collect('market',market); for(const a of positions){if(stopping)break;await collect('position:'+a,()=>position(a));}
    if(!stopping)await collect('references',reference); for(const a of batch.addresses){if(stopping)break;await collect('history:'+a,()=>history(a));}
    state.cycleCompletedAt=Date.now();await persist();await maybePruneRaw(); }
  async function refreshLane(name,fn){
    if(stopping)return; const old=state.streams[name];
    state.streams[name]=name==='market'&&streamHealth(old,Date.now(),maxAge*1000)==='RECENT_UNVERIFIED'?{...old,refreshing:true,refreshStartedAt:Date.now()}:pendingStream(old,Date.now());
    await persist();if(!stopping)await collect(name,fn); }
  async function marketTick(){state.sequence++;state.cycleStartedAt=Date.now();state.cycleCompletedAt=null;await refreshLane('market',market);state.cycleCompletedAt=Date.now();await persist();await maybePruneRaw();}
  async function positionTick(){
    for(const a of positions){
      if(stopping)break; const m=state.streams.market,p=state.streams['position:'+a];
      if(streamHealth(m,Date.now(),maxAge*1000)==='RECENT_UNVERIFIED'&&streamHealth(p,Date.now(),maxAge*1000)==='RECENT_UNVERIFIED'&&p.evidence?.commonMarketCapture===true&&p.evidence.slot===m.evidence.slot&&p.evidence.report.rawHash===m.evidence.identity.rawHash)continue;
      await refreshLane('position:'+a,()=>position(a)); }
  }
  async function historyTick(){const batch=historyBatch([pool,...positions],historyCursor);historyCursor=batch.nextCursor;state.historyCursor=historyCursor;await refreshLane('history:'+batch.addresses[0],()=>history(batch.addresses[0]));}
  function publicState(){
    const now=Date.now(),streamHealthMap=Object.fromEntries(Object.entries(state.streams).map(([k,v])=>[k,streamHealth(v,now,maxAge*1000)]));
    const streamDiagnostics=Object.fromEntries(Object.entries(state.streams).filter(([,v])=>v?.status==='BLOCKED'||v?.status==='PARTIAL').map(([k,v])=>[k,{status:v.status,reason:v.reason??v.evidence?.historyStatus??null,failedScript:v.failedScript??null,detail:v.detail??null,receivedAt:v.receivedAt??null}]));
    return {...state,decisionReady:false,streamHealth:streamHealthMap,streamDiagnostics,freshnessBasis:'CONSERVATIVE_LOCAL_COLLECTION_START; CHAIN FRESHNESS UNVERIFIED'};
  }
  await persist(); if(!values.once){
    const port=Number(values.port);assert(Number.isInteger(port)&&port>=1024&&port<=65535,'invalid port'); server=createServer((req,res)=>{
      if(req.headers.host!=='127.0.0.1:'+port||req.headers.origin){res.writeHead(403);res.end('{}');return;}
      res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');res.setHeader('X-Content-Type-Options','nosniff');
      if(req.method!=='GET'||!['/health','/api/state'].includes(req.url)){res.writeHead(404);res.end('{}');return;}
      const p=publicState();
      res.end(JSON.stringify(req.url==='/health'?{pool,sequence:p.sequence,decisionReady:false,streamHealth:p.streamHealth,streamDiagnostics:p.streamDiagnostics}:p));
    }); server.requestTimeout=10000;server.headersTimeout=5000;server.keepAliveTimeout=2000;server.maxConnections=16;
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok);}); console.log('Read-only state API: http://127.0.0.1:'+port);
  }
  const stop=()=>{stopping=true;controller.abort();for(const ch of children)ch.kill('SIGKILL');server?.close();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop); if(values.once){if(!stopping)await cycle();}
  else{
    pruneStreams(); await maybePruneRaw(); const lanes=[{name:'market',intervalMs:interval*1000,run:marketTick},{name:'history',intervalMs:historySeconds*1000,run:historyTick}];
    if(positions.length)lanes.push({name:'positions',intervalMs:positionSeconds*1000,run:positionTick});
    if(references.length>=1||cfg.autoReferenceDiscovery!==false)lanes.push({name:'references',intervalMs:referenceSeconds*1000,run:()=>refreshLane('references',reference)});
    else state.streams.references={status:'BLOCKED',reason:'REFERENCES_NOT_CONFIGURED'};
    await persist();await runCollectorLanes(lanes,controller,{onFatal:stop}); }
  if(stopping&&!values.once){
    for(const [k,v] of Object.entries(state.streams))state.streams[k]={status:'BLOCKED',reason:'SERVICE_STOPPED',previousEvidence:v.evidence??v.previousEvidence??null};
    await persist(); }
  if(values.once&&Object.values(state.streams).some(s=>s.status!=='CAPTURED_UNVERIFIED'))process.exitCode=1; }finally{
  if(server){server.closeAllConnections();await new Promise(r=>server.close(()=>r()));}
  await lock.close();try{await unlink(lockPath);}catch(e){if(e.code!=='ENOENT')throw e;}
}
