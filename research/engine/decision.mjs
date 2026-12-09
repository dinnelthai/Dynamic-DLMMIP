import {EPS,clip,DEFAULTS} from './numeric.mjs';
import {balances} from './accounting.mjs';
import {fresh,classify,marketAdmission,referenceUncertainty} from './market.mjs';
import {risk} from './risk.mjs';
import {forecast} from './forecast.mjs';
import {evaluate,compareWithHold} from './evaluation.mjs';
function candidatePlans(s,c,mode="adaptive",preClassified=null){
  const g=preClassified??classify(s,c),open=s.bins.length>0,plans=[{type:open?"HOLD":"NO_LP"}];
  if(open)plans.push({type:"REDUCE",fraction:.5},{type:"REMOVE_AND_HOLD"}); if(s.allowDispose&&balances(s).x>EPS)plans.push({type:"REMOVE_AND_DISPOSE"});
  const shapes=mode==="adaptive"?["spot","curve","bid_ask","hybrid","asymmetric"]:[mode==="asymmetric"?"asymmetric":mode];
  const noBid=g.regime==="DOWNTREND"||g.flags.includes("TOXIC_BID"),noAsk=g.flags.includes("TOXIC_ASK");
  for(const shape of shapes)for(const width of (mode==="adaptive"?[2,4,8]:[4]))for(const size of (mode==="adaptive"?[.5,.9]:[1])){
    const isAsym=shape==="asymmetric";
    const spec={shape:isAsym?"hybrid":shape,width,bidFraction:noBid?0:size,askFraction:noAsk?0:isAsym&&g.regime==="UPTREND"?.25*size:.7*size,active:shape==="curve"?.2:shape==="spot"?.1:0,alphaBid:isAsym?.75:.5,alphaAsk:isAsym?.25:.5,skewBid:isAsym?-1:0,skewAsk:isAsym?1:0};
    const action={type:open?"REPOSITION":"OPEN",label:shape,spec};plans.push(action);
    if(!open&&balances(s).x<EPS&&s.wallet.y>c.minSolReserve)plans.push({...action,acquireSol:(s.wallet.y-c.minSolReserve)*.25,label:shape+"+initial_inventory"});
  }
  if(mode==="adaptive")for(const a of [0,.25,.5,.75,1])for(const b of [0,.25,.5,.75,1])plans.push({type:open?"REPOSITION":"OPEN",label:"hybrid_grid",spec:{shape:"hybrid",width:4,bidFraction:noBid?0:.5,askFraction:noAsk?0:.5,alphaBid:a,alphaAsk:b,active:0}});
  return plans; }
function canonicalActionKey(s,a){
  const sp=a.spec;if(!sp)return null; const hasX=balances(s).x>EPS||(a.acquireSol??0)>0; const effBid=sp.bidFraction===0,effAsk=sp.askFraction===0||!hasX;
  return `${a.type}|${a.acquireSol??0}|${sp.shape}|${sp.width}|${sp.bidFraction}|${effAsk?0:sp.askFraction}|${sp.active??0}|${effBid?0:(sp.alphaBid??.5)}|${effAsk?0:(sp.alphaAsk??.5)}|${effBid?0:(sp.skewBid??0)}|${effAsk?0:(sp.skewAsk??0)}`;
}
function selectByUtility(rows,base,c,{scoreKey="utility",requireBaseline=true}={}){
  const valid=r=>r?.feasible===true&&Number.isFinite(r[scoreKey]); const baseline=valid(base)?base:null; if(requireBaseline&&!baseline)return null;
  const ranked=rows.filter(r=>r!==base&&valid(r)).sort((a,b)=>b[scoreKey]-a[scoreKey]); const best=ranked[0]; if(!baseline)return best??null;
  return best&&best[scoreKey]-baseline[scoreKey]>c.minImprovementSol+c.uncertaintySol?best:baseline; }
function decide(s,c,mode="adaptive"){
  if(!fresh(s,c))return {action:{type:s.bins.length?"REMOVE_AND_HOLD":"NO_LP"},reason:"UNKNOWN_REFERENCE",candidates:[],regime:"UNKNOWN",flags:["REFERENCE_UNAVAILABLE"]};
  const g=classify(s,c),p=s.market.ref.price,r=risk(s,c,p),prevRegime=s.lastRegime??null; s.lastRegime=g.regime;
  if(g.regime==="UNKNOWN"&&!r.violations.length&&!g.flags.includes("HOLDER_CONCENTRATION"))return {action:{type:s.bins.length?"HOLD":"NO_LP"},reason:"WARMUP_OR_INSUFFICIENT_FEATURES",regime:g.regime,flags:g.flags,risk:r,candidates:[]};
  if(g.regime==="DEAD_RANGE"&&!r.violations.length&&!g.flags.includes("HOLDER_CONCENTRATION"))return {action:{type:s.bins.length?"HOLD":"NO_LP"},reason:"DEAD_RANGE_HOLD_OR_WAIT",regime:g.regime,flags:g.flags,risk:r,candidates:[]};
  if(!marketAdmission(g))return {action:{type:s.bins.length?"REMOVE_AND_HOLD":"NO_LP"},reason:"MARKET_GATE",regime:g.regime,flags:g.flags,risk:r,candidates:[]};
  const isPaper=s.market?.paperTargetMode===true,stepScale=isPaper&&c.binStepBps<=50?clip(c.binStepBps/100,0.12,1.0):1.0;
  const healthyOpen=isPaper&&!s.bins.length&&g.regime==="HEALTHY_RANGE"&&!g.flags.includes("TOXIC_BID")&&!g.flags.includes("TOXIC_ASK");
  const effHor=isPaper&&c.binStepBps<=50&&c.forecastHorizonSeconds===DEFAULTS.forecastHorizonSeconds?Math.round(480*Math.min(15.0,Math.pow(100/Math.max(10,c.binStepBps),1.65))):c.forecastHorizonSeconds;
  const evalCfg=isPaper&&c.binStepBps<=50?{...c,forecastHorizonSeconds:effHor,lambda:healthyOpen?c.lambda*stepScale:c.lambda}:c;
  const rawUnc=referenceUncertainty(s,c),openHurdleScale=healthyOpen?Math.max(0.25,stepScale):Math.max(0.60,stepScale);
  const effCooldown=isPaper&&c.binStepBps<=30&&c.cooldownSeconds===DEFAULTS.cooldownSeconds?Math.max(c.cooldownSeconds,300):c.cooldownSeconds;
  const effectiveCfg={...evalCfg,minImprovementSol:c.minImprovementSol*openHurdleScale,uncertaintySol:rawUnc*openHurdleScale};
  const evalG=evalCfg===c?g:classify(s,evalCfg); const sc=forecast(s,evalCfg),plans=candidatePlans(s,evalCfg,mode,evalG),evalCache=new Map();
  const results=plans.map(a=>{
    const ck=canonicalActionKey(s,a); if(ck&&evalCache.has(ck)){const hit=evalCache.get(ck);return {...hit,action:a};}
    const res=evaluate(s,evalCfg,a,sc,{preClassified:evalG}); if(ck)evalCache.set(ck,res); return res; }); const base=results[0];
  for(const row of results)if(row.action.type==="REPOSITION"&&row.feasible){row.holdComparison=compareWithHold(row,base,effectiveCfg);if(!row.holdComparison.eligible){row.feasible=false;row.reason="REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED";}}
  const feasible=results.filter(a=>a.feasible).sort((a,b)=>b.utility-a.utility);
  if(!s.bins.length&&!base?.feasible)return {action:{type:"NO_LP"},reason:"BASELINE_UNAVAILABLE_NO_DEPLOYMENT",regime:g.regime,flags:g.flags,risk:r,candidates:results};
  if(!feasible.length)return {action:{type:s.bins.length?"REMOVE_AND_HOLD":"NO_LP"},reason:"RISK_BLOCKED",regime:g.regime,flags:g.flags,risk:r,candidates:results};
  let best=selectByUtility(results,base,effectiveCfg,{requireBaseline:!s.bins.length});
  if(best.action.type==="REPOSITION"&&(s.market.t-s.lastActionTime<effCooldown||s.rebalances>=c.maxRebalances||s.turnover+s.rebalanceTurnover>=c.maxTurnoverSol)){best=base.feasible?base:(feasible.find(v=>v.action.type!=="REPOSITION")||{action:{type:"REMOVE_AND_HOLD"},feasible:false,reason:"REBALANCE_BUDGET"});}
  const confirmedDowntrend=(g.regime==="DOWNTREND"&&prevRegime==="DOWNTREND")||g.flags.includes("TOXIC_BID");
  if(isPaper&&s.bins.length&&best.action.type==="HOLD"&&confirmedDowntrend){
    let bidExpY=0,totLiqY=0;for(const b of s.bins){bidExpY+=b.y;totLiqY+=b.liquidity;}
    if(totLiqY>EPS&&bidExpY/totLiqY>0.15){
      const remCand=feasible.find(v=>v.action.type==="REMOVE_AND_HOLD");
      if(remCand)return {action:remCand.action,reason:"DOWNTREND_BID_PROTECTION",regime:g.regime,flags:g.flags,risk:r,selected:remCand,candidates:results,forecastLabel:"SYNTHETIC_WEIGHTED_SCENARIOS_NOT_CALIBRATED"};
    }
  }
  return {action:best.action,reason:best===base?"BASELINE_WINS_OR_MARGIN":"MAX_FEASIBLE_UTILITY",regime:g.regime,flags:g.flags,risk:r,selected:best,candidates:results,forecastLabel:"SYNTHETIC_WEIGHTED_SCENARIOS_NOT_CALIBRATED"};
}
export {candidatePlans,decide,selectByUtility};
