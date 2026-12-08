import {EPS,assert,finite,price} from './numeric.mjs';
import {balances,mature,syncFast,cloneForSim} from './accounting.mjs';
import {reference,fresh,classify,marketAdmission} from './market.mjs';
import {risk} from './risk.mjs';
import {applyAction} from './liquidity.mjs';
function cloneAction(a){return a?{...a,...(a.spec?{spec:{...a.spec}}:{})}:a;}
function swap(s,c,e){
  const p=price(c,e.bin),q=finite(e.baseQty,"swap baseQty"),ext=finite(e.externalLiquiditySol??s.poolBins[e.bin],"external liquidity",EPS),fx=finite(e.mmFeeX,"MM fee X"),fy=finite(e.mmFeeY,"MM fee Y");
  assert(e.side==="LP_BUY"||e.side==="LP_SELL","invalid swap direction");
  let b=null;for(let i=0;i<s.bins.length;i++)if(s.bins[i].id===e.bin){b=s.bins[i];break;}
  if(!b||b.liquidity<EPS||q===0)return {status:"NO_ACTIVE_EXPOSURE",requestedBaseQty:0,filledBaseQty:0}; const share=b.liquidity/(ext+b.liquidity);
  if(share>c.maxBinShare+EPS){s.quality.push({id:e.id,reason:"FROZEN_PATH_SHARE_LIMIT",share});return {status:"SHARE_LIMIT",requestedBaseQty:0,filledBaseQty:0,share};}
  const requested=q*share,amount=Math.min(requested,e.side==="LP_BUY"?b.y/p:b.x);
  if(amount<EPS)return {status:"INVENTORY_UNAVAILABLE",requestedBaseQty:requested,filledBaseQty:0,share};
  const d=e.side==="LP_BUY"?amount:-amount,ratio=e.intraStepChurn===true&&requested>amount?requested/q:amount/q,feeX=fx*ratio,feeY=fy*ratio;
  b.x=Math.max(0,b.x+d);b.y=Math.max(0,b.y-d*p);s.pendingFees.x+=feeX;s.pendingFees.y+=feeY;s.feesEarned.x+=feeX;s.feesEarned.y+=feeY;
  const ref=fresh(s,c,e.t)?s.market.ref.price:null;
  s.fills.push({id:e.id,t:e.t,kind:"LP",bin:e.bin,q:d,price:p,reference:ref,feeX,feeY,share,requestedBaseQty:requested,filledBaseQty:amount,inventoryLimited:amount+EPS<requested});
  return {status:amount+EPS<requested?"INVENTORY_LIMITED":"FILLED_PROXY",requestedBaseQty:requested,filledBaseQty:amount,share}; }
function record(s,p,t){
  const f=syncFast(s),b=balances(s),v=b.x*p+b.y,adjusted=v-s.externalFlows; if(s.curve.length===0)f.peakAdj=s.initialNav;
  if(adjusted>f.peakAdj)f.peakAdj=adjusted; s.curve.push({t,nav:v,adjusted,drawdown:f.peakAdj>EPS?(f.peakAdj-adjusted)/f.peakAdj:0,x:b.x,y:b.y}); }
function event(s,c,e){
  const f=syncFast(s); if(!f.seenSet)f.seenSet=new Set(s.seen); else if(!f.evalFast&&f.seenSet.size!==s.seen.length)f.seenSet=new Set(s.seen);
  assert(typeof e.id==="string"&&e.id.length,"event id required");finite(e.t,"event time");
  assert(e.t>=s.lastTime,"out of order event");assert(!f.seenSet.has(e.id),"duplicate event"); let fillResult; if(e.type==="MARKET"){
    assert(typeof e.pool==="string"&&e.pool.length>0,"market pool required");assert(!s.pool||s.pool===e.pool,"market pool mismatch");
    const ref=e._preRef?.cfg===c?e._preRef.ref:reference(e,c); f.seenSet.add(e.id);if(!f.evalFast)s.seen.push(e.id);s.lastTime=e.t;
    if(!s.pool)s.pool=e.pool;s.market={...e,ref};
    if(ref.valid){if(f.evalFast&&!f.historyCloned){s.history=s.history.slice();f.historyCloned=true;}s.history.push(s.market);mature(s,c,s.market);}else s.quality.push({id:e.id,reason:ref.reason});
  }else if(e.type==="SWAP"){
    assert(!e.pool||e.pool===s.pool,"swap pool mismatch"); const savedTime=s.lastTime;s.lastTime=e.t;
    try{fillResult=swap(s,c,e);}catch(err){s.lastTime=savedTime;throw err;}
    f.seenSet.add(e.id);if(!f.evalFast)s.seen.push(e.id); }else if(e.type==="POOL_STATE"){
    assert(Array.isArray(e.bins),"pool snapshot bins required"); const next={};
    for(const b of e.bins){assert(Number.isInteger(b.id)&&!(b.id in next),"invalid snapshot bin");next[b.id]=finite(b.externalLiquiditySol,"external liquidity",EPS);}
    f.seenSet.add(e.id);if(!f.evalFast)s.seen.push(e.id);s.lastTime=e.t; s.poolBins=next;f.sharedPoolBins=false; }else if(e.type==="LIQUIDITY_UPDATE"){
    assert(Number.isInteger(e.bin),"invalid update bin"); const val=finite(e.externalLiquiditySol,"external liquidity",EPS);
    f.seenSet.add(e.id);if(!f.evalFast)s.seen.push(e.id);s.lastTime=e.t; if(f.sharedPoolBins){s.poolBins={...s.poolBins};f.sharedPoolBins=false;}
    s.poolBins[e.bin]=val; }else if(e.type==="REWARD"){
    const x=finite(e.x??0,"reward x"),y=finite(e.y??0,"reward y"); f.seenSet.add(e.id);if(!f.evalFast)s.seen.push(e.id);s.lastTime=e.t;
    if(s.bins.length){s.pendingFees.x+=x;s.pendingFees.y+=y;s.rewardsEarned.x+=x;s.rewardsEarned.y+=y;}
  }else assert(false,"unknown event type"); syncFast(s); if(!f.evalFast&&fresh(s,c,e.t)){
    record(s,s.market.ref.price,e.t); const r=risk(s,c,s.market.ref.price);if(r.violations.length)s.riskLog.push({t:e.t,event:e.id,...r}); }
  return fillResult; }
function executePending(s,c,t){
  if(!s.pending)return;
  if(s.pending.expires!==null&&t>s.pending.expires){const op=s.pending;s.pending=null;s.receipts.push({id:op.id,t,action:op.action.type,status:"EXPIRED"});return;}
  if(t<s.pending.due)return; const op=s.pending,isEval=!!s._fast?.evalFast,trial=cloneForSim(s,{evalFast:isEval});trial.pending=null; try{
    const result=applyAction(trial,c,op.action,t,op.options);
    const modeledCostSol=trial.cost-s.cost,modeledTurnoverSol=trial.turnover+trial.rebalanceTurnover-s.turnover-s.rebalanceTurnover;
    assert(Number.isFinite(modeledCostSol)&&modeledCostSol>=-EPS&&Number.isFinite(modeledTurnoverSol)&&modeledTurnoverSol>=-EPS,"OPERATION_ACCOUNTING_INVALID");
    if(["OPEN","ADD","REPOSITION"].includes(op.action.type)&&result.status!=="FAILED"&&result.reason!=="REMOVED_NOT_REDEPLOYED"){
      assert(trial.market?.ref.valid,"invalid execution reference"); const r=risk(trial,c,trial.market.ref.price),g=classify(trial,c);
      assert(fresh(trial,c,t),"stale execution reference");
      assert(trial.rebalances<=c.maxRebalances&&trial.rebalanceTurnover+trial.turnover<=c.maxTurnoverSol,"turnover budget exceeded");
      assert(!g.flags.includes("TOXIC_BID")||!trial.bins.some(b=>b.y>EPS),"toxic bid blocked");
      assert(!g.flags.includes("TOXIC_ASK")||!trial.bins.some(b=>b.x>EPS),"toxic ask blocked");
      assert(!r.violations.length,"execution risk: "+r.violations.join(",")); assert(marketAdmission(g),"market admission changed"); }
    const tf=trial._fast;delete trial._fast; Object.assign(s,trial);
    if(isEval)s._fast=tf;else Object.defineProperty(s,"_fast",{value:tf,enumerable:false,writable:true,configurable:true});
    s.lastActionTime=t;s.receipts.push({id:op.id,t,action:op.action.type,...result,modeledCostSol,modeledTurnoverSol,costBasis:"DECLARED_LOGICAL_OPERATION_AGGREGATE"});
    if(!isEval&&fresh(s,c,t))record(s,s.market.ref.price,t);
  }catch(err){s.pending=null;s.receipts.push({id:op.id,t,action:op.action.type,status:"REJECTED",reason:String(err.message)});}
}
function submit(s,c,action,t,options={}){
  assert(!s.pending,"operation already pending");const id="operation:"+s.receipts.length;
  const expires=options.expiresAfterSeconds==null?null:t+finite(options.expiresAfterSeconds,"expiry");
  s.pending={id,action:cloneAction(action),due:t+c.executionDelaySeconds,expires,options:{...options}};
  s.receipts.push({id,t,action:action.type,status:"SUBMITTED"}); if(c.executionDelaySeconds===0)executePending(s,c,t); }
export {swap,record,event,executePending,submit};
