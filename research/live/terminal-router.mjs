import {randomUUID} from 'node:crypto';
import {scopedTerminalRequest,currentMarket} from './terminal-core.mjs';
import {diagnosticLog,diagnosticRecent} from './diagnostic-log.mjs';
import {errorCode} from './research-contract.mjs';
const blocked=reason=>({status:'BLOCKED',reason,decisionReady:false,executionReady:false});
export function createTerminalHandler({paperService,pool,port,origin,html,assets,startup,isStopping,validateScope,locks,jsonBody,send,archives,researchInputs,publicMonitor,loadState,maxAgeMs,indexedPool,indexedHistory,scopedOverview,positionAccounting,readPositionDetail,readPositionIndex,buildResearchCandidate,loadResearchRun,replayResearchSnapshot,saveResearchSnapshot,holderObservation,externalObservation,observeWallet,inspectWalletEvidence,inspectReview,rememberReport,preview}){
  const walletObs={lock:'walletEvidence',reason:'WALLET_OBSERVATION_BUSY',handle:observeWallet};
  const posIdx={lock:'positionRead',reason:'POSITION_OBSERVATION_BUSY',handle:readPositionIndex};
  const posDet={lock:'positionRead',reason:'POSITION_OBSERVATION_BUSY',handle:readPositionDetail};
  const resLoad={lock:'replay',reason:'RESEARCH_ARCHIVE_BUSY',handle:loadResearchRun};
  const resBuild={lock:'builder',reason:'RESEARCH_CANDIDATE_BUSY',handle:buildResearchCandidate}; const postRoutes=new Map([
  ['/api/terminal/plans',{lock:'analysis',reason:'RESEARCH_PREVIEW_BUSY',handle:async b=>rememberReport(await preview(b,'plans'),'plans')}],
  ['/api/terminal/management',{lock:'analysis',reason:'RESEARCH_PREVIEW_BUSY',handle:async b=>rememberReport(await preview(b,'management'),'management')}],
  ['/api/terminal/review',{lock:'review',reason:'REVIEW_INSPECTION_BUSY',handle:inspectReview}],
  ['/api/terminal/wallet-evidence',{lock:'walletEvidence',reason:'WALLET_EVIDENCE_BUSY',handle:inspectWalletEvidence}],
  ['/api/terminal/wallet-observation',walletObs],['/api/terminal/wallet-balance',walletObs],
  ['/api/terminal/wallet-positions',posIdx],['/api/terminal/positions',posIdx],
  ['/api/terminal/wallet-position-detail',posDet],['/api/terminal/position-detail',posDet],
  ['/api/terminal/position-accounting',{lock:'positionAccounting',reason:'POSITION_ACCOUNTING_BUSY',handle:positionAccounting}],
  ['/api/terminal/external-market',{lock:'external',reason:'EXTERNAL_OBSERVATION_BUSY',handle:externalObservation}],
  ['/api/terminal/holder-features',{lock:'holder',reason:'HOLDER_CAPTURE_BUSY',errorBody:r=>({status:'BLOCKED',reason:r,gaps:[r],decisionReady:false,executionReady:false,modelEligible:false}),handle:holderObservation}],
  ['/api/terminal/research-snapshot',{lock:'snapshot',reason:'RESEARCH_ARCHIVE_BUSY',handle:saveResearchSnapshot}],
  ['/api/terminal/research-replay',{lock:'replay',reason:'RESEARCH_REPLAY_BUSY',handle:replayResearchSnapshot}],
  ['/api/terminal/research-load',resLoad],['/api/terminal/research-run',resLoad],
  ['/api/terminal/research-build',resBuild],['/api/terminal/research-candidate',resBuild],
  ['/api/terminal/paper-start',{lock:'paper',reason:'PAPER_AUTO_BUSY',handle:b=>paperService.start(b)}],
  ['/api/terminal/paper-pause',{lock:'paper',reason:'PAPER_AUTO_BUSY',handle:b=>paperService.pause(b)}],
  ['/api/terminal/paper-report',{lock:null,reason:'PAPER_REPORT_BUSY',handle:b=>paperService.report(b)}] ]); return async(req,res)=>{
    const id=randomUUID(),began=Date.now(); res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if(isStopping()){send(res,503,blocked('SERVER_STOPPING'));return;}
    if(req.headers.host!=='127.0.0.1:'+port){send(res,403,blocked('LOCAL_HOST_REQUIRED'));return;}
    res.once('finish',()=>{if(res.statusCode>=400)diagnosticLog({component:'TERMINAL',event:'HTTP_ERROR',status:'BLOCKED',reason:'HTTP_'+res.statusCode,durationMs:Date.now()-began,requestId:id});});
    try{
      if(req.method==='GET'&&req.url?.startsWith('/assets/')){
        const a=assets?.get(req.url)??assets?.get(req.url.slice(8)); if(!a){send(res,404,blocked('ASSET_NOT_FOUND'));return;}
        res.writeHead(200,{'Content-Type':a.type});res.end(a.bytes);return; }
      const scoped=req.method==='GET'?scopedTerminalRequest(req.url,pool):{path:req.url,pool}; const scope=validateScope(scoped.pool); if(req.method==='GET'){
        if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
        if(req.url==='/health'){send(res,200,{status:'RUNNING',pool,...startup,decisionReady:false,executionReady:false});return;}
        if(scoped.path==='/api/terminal/research-catalog'){send(res,200,{pool:scope,scope:'HISTORICAL_ARCHIVE_INDEX_ONLY',entries:await archives.list(scope),decisionReady:false,executionReady:false});return;}
        if(req.url==='/api/terminal/paper-pools'){send(res,200,await paperService.list());return;}
        if(scoped.path==='/api/terminal/paper-context'){send(res,200,await paperService.context(scope));return;}
        if(scoped.path==='/api/terminal/paper-reports'){send(res,200,await paperService.reportCatalog(scope));return;}
        if(scoped.path==='/api/terminal/diagnostics'){
          const bundle={schemaVersion:1,exportedAt:new Date().toISOString(),pool:scope,terminalEvents:diagnosticRecent(),collector:null,paper:null,errors:[]}; try{
            const s=await loadState(scope);
            bundle.collector={pool:scope,sequence:s.sequence,streams:Object.fromEntries(Object.entries(s.streams??{}).map(([k,v])=>[k,{status:v.status,reason:v.reason??null,detail:v.detail??null,failedScript:v.failedScript??null,startedAt:v.startedAt,receivedAt:v.receivedAt,completedAt:v.completedAt,slot:v.evidence?.slot,historyStatus:v.evidence?.historyStatus}]))};
          }catch(e){bundle.errors.push({stage:'COLLECTOR',reason:errorCode(e)});}
          try{bundle.paper=await paperService.diagnostics(scope);}catch(e){bundle.errors.push({stage:'PAPER',reason:errorCode(e)});}
          send(res,200,bundle);return; }
        if(scoped.path==='/api/terminal/paper-status'){send(res,200,await paperService.get(scope));return;}
        if(scoped.path==='/api/terminal/input-status'){send(res,200,await researchInputs(scope));return;}
        if(scoped.path==='/api/terminal/monitor'){send(res,200,scope===pool?publicMonitor():{pool:scope,enabled:false,current:{},events:[],decisionReady:false,executionReady:false});return;}
        if(scoped.path==='/api/terminal/pool-info'){
          try{const m=currentMarket(await loadState(scope),scope,Date.now(),maxAgeMs);send(res,200,await indexedPool([m.pool,m.mintX,m.mintY,m.decimalsX,m.decimalsY].join(':'),m));}
          catch(e){send(res,503,{pool:scope,status:'UNAVAILABLE',reason:/^INDEX_[A-Z_]+$/.test(e.message)?e.message:'POOL_INFO_UNAVAILABLE'});}
          return; }
        if(scoped.path==='/api/terminal/price-history'){
          try{send(res,200,await indexedHistory(scope,scope));}
          catch(e){send(res,503,{pool:scope,status:'UNAVAILABLE',reason:/^(INDEX|HISTORY|INVALID)_[A-Z_]+$/.test(e.message)?e.message:'HISTORY_UNAVAILABLE'});}
          return; }
        if(scoped.path==='/api/terminal/state'){
          const release=locks.acquire('overview'); if(!release){send(res,409,{...blocked('STATE_READ_BUSY'),pool:scope});return;}
          try{send(res,200,await scopedOverview(scope));}
          catch{send(res,200,{...blocked('STATE_UNAVAILABLE'),pool:scope,market:null,reviewGate:{status:'BLOCKED',reason:'STATE_UNAVAILABLE'},positions:[],monitoring:[],streams:{}});}
          finally{release();}
          return; }
      }
      if(req.method==='POST'){
        const route=postRoutes.get(req.url); if(route){
          if(req.headers.origin!==origin){send(res,403,blocked('LOCAL_ORIGIN_REQUIRED'));return;}
          const release=route.lock?locks.acquire(route.lock):()=>{};
          if(!release){send(res,409,route.errorBody?route.errorBody(route.reason):blocked(route.reason));return;}
          try{send(res,200,await route.handle(await jsonBody(req)));}finally{release();}
          return; }
      }
      send(res,404,blocked('NOT_FOUND')); }catch(e){
      const reason=errorCode(e,'INPUT_OR_EVIDENCE_VALIDATION_FAILED'),route=req.method==='POST'?postRoutes.get(req.url):null;
      send(res,400,route?.errorBody?route.errorBody(reason):blocked(reason)); }
  }; }
