import {clone,sum,assert,requestConfig} from './numeric.mjs';
import {balances,reportAt,newState} from './accounting.mjs';
import {fresh,classify} from './market.mjs';
import {risk,liquidation} from './risk.mjs';
import {release,claim} from './liquidity.mjs';
import {event,executePending,submit} from './events.mjs';
import {forecast} from './forecast.mjs';
import {evaluate} from './evaluation.mjs';
import {decide} from './decision.mjs';
function createSession(request,overrides={},mode="adaptive"){
  const c=requestConfig(request,overrides),s=newState(request,c);
  assert(["adaptive","spot","curve","bid_ask","hybrid","asymmetric","hodl","sol_hold","manual"].includes(mode),"invalid mode");
  const staticMode=!["adaptive","hodl","sol_hold","manual"].includes(mode); let lastDecision=-Infinity,staticAttempted=false;
  if(mode==="hodl"||mode==="sol_hold"){release(s);claim(s);}
  function push(e){
    event(s,c,e); const g=classify(s,c),rr=fresh(s,c)?risk(s,c,s.market.ref.price):null;
    const emergency=mode==="adaptive"&&(!fresh(s,c)||g.regime==="STRESS"||g.flags.includes("HOLDER_CONCENTRATION")||!!rr?.violations.length);
    if(emergency&&s.pending&&["OPEN","ADD","REPOSITION"].includes(s.pending.action.type)){const op=s.pending;s.pending=null;s.receipts.push({id:op.id,t:e.t,action:op.action.type,status:"CANCELLED",reason:"RISK_OVERRIDE"});}
    executePending(s,c,e.t);
    if(emergency&&s.bins.length&&!s.pending){const d={t:e.t,regime:g.regime,action:{type:"REMOVE_AND_HOLD"},reason:"HARD_RISK_OVERRIDE",selected:null,candidates:[]};s.decisions.push(d);lastDecision=e.t;submit(s,c,d.action,e.t);return;}
    if(e.type!=="MARKET"||s.pending||["manual","hodl","sol_hold"].includes(mode)||e.t-lastDecision<c.cooldownSeconds)return; let d; if(staticMode){
      if(staticAttempted||!s.market.ref.valid||g.regime==="UNKNOWN")return; staticAttempted=true; const shape=mode==="asymmetric"?"hybrid":mode;
      const action={type:s.bins.length?"REPOSITION":"OPEN",label:mode,spec:{shape,width:4,bidFraction:.5,askFraction:.7,active:shape==="curve"?.2:shape==="spot"?.1:0,alphaBid:mode==="asymmetric"?.75:.5,alphaAsk:mode==="asymmetric"?.25:.5,skewBid:mode==="asymmetric"?-1:0,skewAsk:mode==="asymmetric"?1:0}};
      const v=evaluate(s,c,action,forecast(s,c),{preClassified:g});
      d={action:v.feasible?action:{type:"NO_LP"},reason:v.feasible?"FIXED_BENCHMARK":"FIXED_BENCHMARK_BLOCKED:"+v.reason,regime:g.regime,selected:v.feasible?v:null,candidates:[v]};
    }else d=decide(s,c,mode);
    s.decisions.push({t:e.t,regime:d.regime,action:d.action,reason:d.reason,selected:d.selected??null,candidates:d.candidates.map(x=>({label:x.action.label||x.action.type,action:x.action,utility:x.utility??null,feasible:x.feasible,reason:x.reason??null}))});lastDecision=e.t;
    if(d.action.type!=="HOLD"&&d.action.type!=="NO_LP")submit(s,c,d.action,e.t); }
  function action(a,options={}){
    assert(s.lastTime>=0,"feed market event first");
    if(s.pending){s.receipts.push({t:s.lastTime,status:"REJECTED",action:a.type,reason:"OPERATION_PENDING"});return;}
    submit(s,c,a,s.lastTime,options); }
  function analyze(){return fresh(s,c)?decide(s,c,"adaptive"):{action:{type:"NO_LP"},reason:"REFERENCE_UNAVAILABLE",candidates:[]};}
  function snapshot(copy=true){
    const m=s.market,valid=fresh(s,c),report=valid?reportAt(s,m.ref.price):null;
    if(report)assert(Math.abs(report.residual)<1e-6*Math.max(1,Math.abs(report.nav)),"accounting residual");
    const status=!valid?"REFERENCE_UNAVAILABLE":s.quality.some(q=>q.reason==="FROZEN_PATH_SHARE_LIMIT")?"INVALID_SHARE_ASSUMPTION":s.pending?"PENDING":"SIMULATED";
    const curve=s.curve,avgCapital=curve.length?sum(curve.map(x=>x.nav))/curve.length:null; let capitalSeconds=0,maxDD=0,maxX=balances(s).x,minY=balances(s).y;
    for(let i=0;i<curve.length;i++){
      if(i>0)capitalSeconds+=curve[i-1].nav*(curve[i].t-curve[i-1].t); if(curve[i].drawdown>maxDD)maxDD=curve[i].drawdown;
      if(curve[i].x>maxX)maxX=curve[i].x;if(curve[i].y<minY)minY=curve[i].y; }
    const duration=curve.length?curve.at(-1).t-curve[0].t:0,timeWeightedNav=duration>0?capitalSeconds/duration:null; if(!copy)delete s._fast;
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
