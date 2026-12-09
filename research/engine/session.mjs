import {clone,sum,assert,requestConfig} from './numeric.mjs';
import {balances,reportAt,newState,syncFast} from './accounting.mjs';
import {fresh,classify} from './market.mjs';
import {risk,liquidation} from './risk.mjs';
import {release,claim} from './liquidity.mjs';
import {event,executePending,submit} from './events.mjs';
import {forecast} from './forecast.mjs';
import {evaluate} from './evaluation.mjs';
import {decide} from './decision.mjs';
function createSession(request,overrides={},mode="adaptive",options={}){
  const c=requestConfig(request,overrides),s=newState(request,c);
  assert(["adaptive","spot","curve","bid_ask","hybrid","asymmetric","hodl","sol_hold","manual"].includes(mode),"invalid mode");
  const staticMode=!["adaptive","hodl","sol_hold","manual"].includes(mode),streaming=options?.streaming===true; let lastDecision=-Infinity,staticAttempted=false;
  const maxHist=Math.max(c.regimeLookback+16,Number(options?.maxHistory)||600),maxLog=Math.max(32,Number(options?.maxLog)||64);
  function recordBleedBucket(){
    const m=s.market;if(!m?.ref?.valid||!Number.isFinite(m.t)||!(m.ref.price>0))return;
    const min=Math.floor(m.t/60),p=m.ref.price;
    if(!s._bleedBuckets)Object.defineProperty(s,"_bleedBuckets",{value:[],enumerable:false,writable:true,configurable:true});
    const arr=s._bleedBuckets,last=arr[arr.length-1];
    if(!last||last.min!==min)arr.push({min,maxP:p});
    else if(p>last.maxP)last.maxP=p;
    while(arr.length&&min-arr[0].min>31)arr.shift();
  }
  function trimStreamingState(){
    if(!streaming)return;
    if(s.history.length>maxHist)s.history.splice(0,s.history.length-maxHist);
    if(s.curve.length>240)s.curve.splice(0,s.curve.length-240);
    if(s.decisions.length>maxLog)s.decisions.splice(0,s.decisions.length-maxLog);
    if(s.receipts.length>maxLog)s.receipts.splice(0,s.receipts.length-maxLog);
    if(s.riskLog.length>maxLog)s.riskLog.splice(0,s.riskLog.length-maxLog);
    if(s.quality.length>maxLog)s.quality.splice(0,s.quality.length-maxLog);
    const f=syncFast(s);
    if(s.seen.length>512){s.seen.splice(0,s.seen.length-256);f.seenSet=new Set(s.seen);}
    const safeFillDrop=Math.min(f.markCursor,f.fillsTracked)-64;
    if(safeFillDrop>128){
      const ev=s._evictedFills;
      if(ev){
        for(let i=0;i<safeFillDrop;i++){
          const x=s.fills[i];ev.qSum+=x.q;ev.qpSum+=x.q*x.price;
          if(x.reference!==null){ev.refQSum+=x.q;ev.refQRSum+=x.q*x.reference;ev.advSum+=x.q*(x.price-x.reference);}
          else{ev.unQSum+=x.q;ev.unQPSum+=x.q*x.price;}
          if(x.kind==="LP")ev.lpCnt++;
        }
      }
      s.fills.splice(0,safeFillDrop);f.markCursor-=safeFillDrop;f.fillsTracked-=safeFillDrop;
    }
    if(s.marks.length>256&&f.marksTracked===s.marks.length){
      const drop=s.marks.length-128;s.marks.splice(0,drop);f.marksTracked=s.marks.length;
      f.bidCnt=0;f.bidNot=0;f.bidNet=0;f.askCnt=0;f.askNot=0;f.askNet=0;
      for(const m of s.marks){if(m.side==="bid"){f.bidCnt++;f.bidNot+=m.notional;f.bidNet+=m.net;}else{f.askCnt++;f.askNot+=m.notional;f.askNet+=m.net;}}
    }
  }
  if(mode==="hodl"||mode==="sol_hold"){release(s);claim(s);}
  function push(e){
    event(s,c,e); if(streaming)recordBleedBucket(); const g=classify(s,c),rr=fresh(s,c)?risk(s,c,s.market.ref.price):null;
    const emergency=mode==="adaptive"&&(!fresh(s,c)||g.regime==="STRESS"||g.flags.includes("HOLDER_CONCENTRATION")||!!rr?.violations.length);
    if(emergency&&s.pending&&["OPEN","ADD","REPOSITION"].includes(s.pending.action.type)){const op=s.pending;s.pending=null;s.receipts.push({id:op.id,t:e.t,action:op.action.type,status:"CANCELLED",reason:"RISK_OVERRIDE"});}
    executePending(s,c,e.t);
    if(emergency&&s.bins.length&&!s.pending){const d={t:e.t,regime:g.regime,action:{type:"REMOVE_AND_HOLD"},reason:"HARD_RISK_OVERRIDE",selected:null,candidates:[]};s.decisions.push(d);lastDecision=e.t;submit(s,c,d.action,e.t);trimStreamingState();return;}
    if(e.type!=="MARKET"||s.pending||["manual","hodl","sol_hold"].includes(mode)||e.t-lastDecision<c.cooldownSeconds){trimStreamingState();return;} let d; if(staticMode){
      if(staticAttempted||!s.market.ref.valid||g.regime==="UNKNOWN"){trimStreamingState();return;} staticAttempted=true; const shape=mode==="asymmetric"?"hybrid":mode;
      const action={type:s.bins.length?"REPOSITION":"OPEN",label:mode,spec:{shape,width:4,bidFraction:.5,askFraction:.7,active:shape==="curve"?.2:shape==="spot"?.1:0,alphaBid:mode==="asymmetric"?.75:.5,alphaAsk:mode==="asymmetric"?.25:.5,skewBid:mode==="asymmetric"?-1:0,skewAsk:mode==="asymmetric"?1:0}};
      const v=evaluate(s,c,action,forecast(s,c),{preClassified:g});
      d={action:v.feasible?action:{type:"NO_LP"},reason:v.feasible?"FIXED_BENCHMARK":"FIXED_BENCHMARK_BLOCKED:"+v.reason,regime:g.regime,selected:v.feasible?v:null,candidates:[v]};
    }else d=decide(s,c,mode);
    const savedSelected=streaming&&d.selected?{action:d.selected.action,feasible:d.selected.feasible,utility:d.selected.utility??null,expectedFee:d.selected.expectedFee??null,cvar:d.selected.cvar??null}:(d.selected??null);
    s.decisions.push({t:e.t,regime:d.regime,action:d.action,reason:d.reason,selected:savedSelected,candidates:d.candidates.map(x=>({label:x.action.label||x.action.type,action:x.action,utility:x.utility??null,feasible:x.feasible,reason:x.reason??null}))});lastDecision=e.t;
    if(d.action.type!=="HOLD"&&d.action.type!=="NO_LP")submit(s,c,d.action,e.t);
    trimStreamingState(); }
  function action(a,options={}){
    assert(s.lastTime>=0,"feed market event first");
    if(s.pending){s.receipts.push({t:s.lastTime,status:"REJECTED",action:a.type,reason:"OPERATION_PENDING"});return;}
    submit(s,c,a,s.lastTime,options); }
  function analyze(){return fresh(s,c)?decide(s,c,"adaptive"):{action:{type:"NO_LP"},reason:"REFERENCE_UNAVAILABLE",candidates:[],flags:["REFERENCE_UNAVAILABLE"]};}
  function snapshot(copy=true){
    const m=s.market,valid=fresh(s,c),report=valid?reportAt(s,m.ref.price):null;
    if(report)assert(Math.abs(report.residual)<1e-6*Math.max(1,Math.abs(report.nav)),"accounting residual");
    const status=!valid?"REFERENCE_UNAVAILABLE":s.quality.some(q=>q.reason==="FROZEN_PATH_SHARE_LIMIT")?"INVALID_SHARE_ASSUMPTION":s.pending?"PENDING":"SIMULATED";
    const curve=s.curve,avgCapital=curve.length?sum(curve.map(x=>x.nav))/curve.length:null; let capitalSeconds=0,maxDD=0,maxX=balances(s).x,minY=balances(s).y;
    for(let i=0;i<curve.length;i++){
      if(i>0)capitalSeconds+=curve[i-1].nav*(curve[i].t-curve[i-1].t); if(curve[i].drawdown>maxDD)maxDD=curve[i].drawdown;
      if(curve[i].x>maxX)maxX=curve[i].x;if(curve[i].y<minY)minY=curve[i].y; }
    const duration=curve.length?curve.at(-1).t-curve[0].t:0,timeWeightedNav=duration>0?capitalSeconds/duration:null; if(!copy&&!streaming)delete s._fast;
    const res={source:"SYNTHETIC_OR_UNVERIFIED_NORMALIZED_EVENTS",calibrated:false,protocolExact:false,status,mode,entry:request.entry,report,liquidation:valid?liquidation(s,c):{status:"UNAVAILABLE",value:null},risk:valid?risk(s,c,m.ref.price):null,maxDrawdown:maxDD,avgObservedNav:avgCapital,timeWeightedNav,capitalSeconds,netPerSolHour:report&&capitalSeconds>0?report.pnl*3600/capitalSeconds:null,maxInventoryX:maxX,minObservedSol:minY,riskBreaches:s.riskLog.length,durationSeconds:duration,state:s,config:c};
    return copy?clone(res):res; }
  return {push,action,analyze,snapshot}; }
function run(request,events,overrides={},mode="adaptive",manual=[]){
  assert(Array.isArray(events)&&events.length,"events required");
  const session=createSession(request,overrides,mode),sorted=manual.slice().sort((a,b)=>a.t-b.t);let mi=0;
  for(const e of events){session.push(e);while(mi<sorted.length&&sorted[mi].t<=e.t){const op=sorted[mi++];session.action(op.action,op.options||{});}}
  return session.snapshot(false); }
function analyzeRequest(request,events,overrides={}){
  const s=createSession(request,overrides,"manual");for(const e of events)s.push(e); return {analysis:s.analyze(),snapshot:s.snapshot(false)}; }
function compare(request,events,overrides={}){
  const runs=["hodl","spot","curve","bid_ask","hybrid","asymmetric","adaptive"].map(m=>run(request,events,overrides,m));
  return {source:runs[0].source,results:runs.map(r=>({mode:r.mode,status:r.status,report:r.report,maxDrawdown:r.maxDrawdown,risk:r.risk,liquidation:r.liquidation})),runs,solHold:{mode:"sol_hold",note:"Frictionless initial NAV held in SOL, separate opportunity baseline; no conversion modeled",pnl:0,nav:runs[0].state.initialNav}};
}
export {createSession,run,analyzeRequest,compare};
