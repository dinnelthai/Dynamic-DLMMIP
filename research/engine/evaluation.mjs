import {EPS,sum,assert,price,cvar} from './numeric.mjs';
import {balances,nav,reportAt,cloneForSim} from './accounting.mjs';
import {fresh,classify,marketAdmission} from './market.mjs';
import {risk} from './risk.mjs';
import {applyAction} from './liquidity.mjs';
import {event,executePending,submit} from './events.mjs';
function runCompiledScenario(s,start,c,base,holdBalances,scenario,weight){
  const steps=scenario._fastPlan.steps,sb=start.bins,nb=sb.length;
  const binIds=new Int32Array(nb),binX=new Float64Array(nb),binY=new Float64Array(nb),binLiq=new Float64Array(nb),binP=new Float64Array(nb);
  let minId=Infinity,maxId=-Infinity; for(let i=0;i<nb;i++){
    const b=sb[i];binIds[i]=b.id;binX[i]=b.x;binY[i]=b.y;binLiq[i]=b.liquidity;binP[i]=price(c,b.id); if(b.id<minId)minId=b.id;if(b.id>maxId)maxId=b.id; }
  const wx=start.wallet.x,wy=start.wallet.y; let pfx=start.pendingFees.x,pfy=start.pendingFees.y,efx=start.feesEarned.x,efy=start.feesEarned.y;
  let minNav=base,peakNav=base,maxDrawdownSol=0,maxAlphaShortfall=0,maxInventoryRatio=0,maxInventoryTokens=0,minWalletSol=Infinity,maxStressLossSol=0,minExitHeadroomSol=Infinity,observations=0;
  let vExit=false,vSol=false,vQty=false,vRat=false,vStr=false,shareLimitHit=false;
  let swapCount=0,eligibleCount=0,filledCount=0,inventoryLimitedCount=0,requestedNotionalSol=0,filledNotionalSol=0;
  const initFlows=start.initialNav+start.externalFlows; const observeAt=(px,depth)=>{
    const stressP=px*(1-c.stressDrop); let bx=wx+pfx,by=wy+pfy,bid=0,addX=0,stressLossBins=0; for(let i=0;i<nb;i++){
      const y=binY[i],bp=binP[i]; bx+=binX[i];by+=y;bid+=y;addX+=y/bp; if(stressP<bp)stressLossBins+=y*(1-stressP/bp); }
    const v=bx*px+by,staticNav=holdBalances.x*px+holdBalances.y,postX=bx+addX,postY=by-bid;
    const stressedValue=bx*stressP+by-stressLossBins,stressLoss=Math.max(0,v-stressedValue,initFlows-stressedValue);
    const totPost=postX*px+postY,worstRatio=totPost>EPS?postX*px/totPost:0;
    const exitValid=Number.isFinite(px)&&px>0&&Number.isFinite(depth)&&depth>=0&&bx>=0&&by>=0&&postX>=0&&Number.isFinite(bx*px)&&Number.isFinite(postX*px);
    const headroom=exitValid?depth-postX*px:NaN;
    assert(Number.isFinite(v)&&Number.isFinite(staticNav)&&Number.isFinite(worstRatio)&&Number.isFinite(postX)&&Number.isFinite(wy)&&Number.isFinite(stressLoss)&&Number.isFinite(headroom),"SCENARIO_PATH_NONFINITE");
    if(v<minNav)minNav=v;if(v>peakNav)peakNav=v;
    if(peakNav-v>maxDrawdownSol)maxDrawdownSol=peakNav-v;if(staticNav-v>maxAlphaShortfall)maxAlphaShortfall=staticNav-v;
    if(worstRatio>maxInventoryRatio)maxInventoryRatio=worstRatio;if(postX>maxInventoryTokens)maxInventoryTokens=postX;
    if(wy<minWalletSol)minWalletSol=wy;if(stressLoss>maxStressLossSol)maxStressLossSol=stressLoss; if(headroom<minExitHeadroomSol)minExitHeadroomSol=headroom;
    if(!exitValid||headroom < -EPS)vExit=true; if(wy<c.minSolReserve-EPS)vSol=true; if(postX>c.maxInventoryTokens+EPS)vQty=true;
    if(worstRatio>c.maxInventoryRatio+EPS)vRat=true; if(stressLoss>c.maxLossSol+EPS)vStr=true; };
  observeAt(s.market.ref.price,s.market.exitDepth);observations++; let endPx=s.market.ref.price; for(let si=0;si<steps.length;si++){
    const st=steps[si];endPx=st.px; observeAt(endPx,st.exitDepth);observations+=2; const swaps=st.swaps; for(let wi=0;wi<swaps.length;wi++){
      const sw=swaps[wi];swapCount++; let idx=-1; if(nb>0&&sw.bin>=minId&&sw.bin<=maxId){
        for(let k=0;k<nb;k++)if(binIds[k]===sw.bin){idx=k;break;}
      }
      if(idx===-1||binLiq[idx]<EPS||sw.q===0){observations+=2;continue;}
      const share=binLiq[idx]/(sw.ext+binLiq[idx]); if(share>c.maxBinShare+EPS){shareLimitHit=true;observations+=2;continue;}
      const requested=sw.q*share; if(requested>0){
        eligibleCount++;requestedNotionalSol+=requested*sw.p; const cap=sw.isBuy?binY[idx]/sw.p:binX[idx],amount=requested<cap?requested:cap;
        if(amount<EPS){inventoryLimitedCount++;observations+=2;continue;}
        filledNotionalSol+=amount*sw.p;filledCount++; if(amount+EPS<requested)inventoryLimitedCount++;
        const d=sw.isBuy?amount:-amount,ratio=sw.churn&&requested>amount?requested/sw.q:amount/sw.q; const feeX=sw.fx*ratio,feeY=sw.fy*ratio;
        binX[idx]=Math.max(0,binX[idx]+d);binY[idx]=Math.max(0,binY[idx]-d*sw.p); pfx+=feeX;pfy+=feeY;efx+=feeX;efy+=feeY;
        observeAt(endPx,st.exitDepth);observations+=2; }else observations+=2; }
  }
  if(shareLimitHit)throw Error("FROZEN_PATH_SHARE_LIMIT"); let bx=wx+pfx,by=wy+pfy;for(let i=0;i<nb;i++){bx+=binX[i];by+=binY[i];}
  const endNav=bx*endPx+by,hodlEnd=s.baseline.x*endPx+s.baseline.y,endAlpha=endNav-hodlEnd;
  const beforeNav=holdBalances.x*endPx+holdBalances.y,beforeAlpha=beforeNav-hodlEnd;
  const endFee=efx*endPx+efy,beforeFee=s.feesEarned.x*endPx+s.feesEarned.y; const endRatio=endNav>EPS?(bx*endPx)/endNav:0;
  assert([endNav,endAlpha,endRatio,endFee,start.cost,beforeAlpha,beforeFee,s.cost].every(Number.isFinite),"SCENARIO_NONFINITE_OUTPUT");
  const violations=[];if(vExit)violations.push("EXIT_CAPACITY");if(vSol)violations.push("SOL_RESERVE");if(vQty)violations.push("INVENTORY_QUANTITY");if(vRat)violations.push("INVENTORY_RATIO");if(vStr)violations.push("STRESS_LOSS");
  return {
    name:scenario.name,weight,incrementalAlpha:endAlpha-beforeAlpha,pnl:endNav-base,
    loss:Math.max(0,base-minNav),alphaLoss:Math.max(0,maxAlphaShortfall),terminalLoss:Math.max(0,base-endNav),
    ratio:endRatio,fee:endFee-beforeFee,cost:start.cost-s.cost,
    fillDiagnostics:{swapCount,eligibleCount,filledCount,inventoryLimitedCount,requestedNotionalSol,filledNotionalSol,filledNotionalFraction:requestedNotionalSol>0?filledNotionalSol/requestedNotionalSol:null,basis:"SYNTHETIC_PARTICIPATION_NOT_PROBABILITY"},
    pathRisk:{minNav,maxDrawdownSol,maxInventoryRatio,maxInventoryTokens,minWalletSol,maxStressLossSol,minExitHeadroomSol,observations,violations}
  }; }
function evaluate(s,c,action,scenarios,{mappedStart=null,preClassified=null}={}){
  try{
    assert(fresh(s,c),"REFERENCE_UNAVAILABLE_OR_STALE");
    assert(Array.isArray(scenarios)&&scenarios.length>0&&scenarios.every(v=>Array.isArray(v.events)&&v.events.length>0),"SCENARIO_SAMPLE_EMPTY");
    const p=s.market.ref.price,base=nav(s,p),holdBalances=balances(s),out=[]; assert(Number.isFinite(base)&&base>0,"SCENARIO_BASE_INVALID");
    const start=cloneForSim(mappedStart??s,{evalFast:true});start.pending=null; let startRes=null;
    if(mappedStart){assert(start.pool===s.pool&&start.lastTime===s.lastTime&&start.initialNav===s.initialNav&&start.baseline.x===s.baseline.x&&start.baseline.y===s.baseline.y&&nav(start,p)<=base+EPS&&start.cost>=s.cost,"MAPPED_SCENARIO_STATE_INVALID");}
    else startRes=applyAction(start,c,action,s.lastTime); const g=(!mappedStart&&preClassified)?preClassified:classify(start,c),rr=risk(start,c,p);
    if(["OPEN","ADD","REPOSITION"].includes(action.type)){
      if(!start.bins.length)throw Error("EMPTY_DEPLOYMENT");
      if(!s.market.paperTargetMode&&scenarios.some(v=>v.volumeDiagnostic&&(!v.volumeDiagnostic.flowWindowSeconds||v.volumeDiagnostic.modeledVolumeSol<=0)))throw Error("FORECAST_VOLUME_EVIDENCE_UNAVAILABLE");
      if(!s.market.paperTargetMode&&scenarios.some(v=>v.volumeDiagnostic&&(v.volumeDiagnostic.missingLiquiditySteps>0||v.volumeDiagnostic.missingCrossedBins>0)))throw Error("FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE");
      if(start.turnover+start.rebalanceTurnover>c.maxTurnoverSol||start.rebalances>c.maxRebalances)throw Error("REBALANCE_BUDGET");
      if(!marketAdmission(g))throw Error("MARKET_ADMISSION"); if(g.flags.includes("TOXIC_BID")&&start.bins.some(b=>b.y>EPS))throw Error("TOXIC_BID");
      if(g.flags.includes("TOXIC_ASK")&&start.bins.some(b=>b.x>EPS))throw Error("TOXIC_ASK"); }
    if(rr.violations.length)throw Error(rr.violations.join(",")); const isNoop=action.type==="HOLD"||action.type==="NO_LP";
    const zeroDelayReady=!mappedStart&&!isNoop&&c.executionDelaySeconds===0; if(zeroDelayReady){
      const dCost=start.cost-s.cost,dTurn=start.turnover+start.rebalanceTurnover-s.turnover-s.rebalanceTurnover;
      if(!(Number.isFinite(dCost)&&dCost>=-EPS&&Number.isFinite(dTurn)&&dTurn>=-EPS)||["REJECTED","FAILED","EXPIRED","PARTIAL"].includes(startRes?.status))throw Error("SCENARIO_EXECUTION_UNAVAILABLE");
      start.lastActionTime=s.lastTime; }
    const canFast=!!(mappedStart||isNoop||zeroDelayReady); const seedState=(mappedStart||zeroDelayReady)?start:s;
    const rawWeights=scenarios.map(sc=>Number.isFinite(sc.weight)&&sc.weight>0?sc.weight:1/scenarios.length),wSum=sum(rawWeights),weights=rawWeights.map(w=>w/wSum);
    for(let scIdx=0;scIdx<scenarios.length;scIdx++){
      const scenario=scenarios[scIdx]; if(canFast&&scenario._fastPlan?.cfg===c){
        out.push(runCompiledScenario(s,start,c,base,holdBalances,scenario,weights[scIdx])); continue; }
      const sim=cloneForSim(seedState,{evalFast:true}); sim.pending=null;sim.lastTime=s.lastTime;
      if(!mappedStart&&!isNoop&&!zeroDelayReady)submit(sim,c,action,s.lastTime);
      let minNav=base,peakNav=base,maxDrawdownSol=0,maxAlphaShortfall=0,maxInventoryRatio=0,maxInventoryTokens=0,minWalletSol=Infinity,maxStressLossSol=0,minExitHeadroomSol=Infinity,observations=0,unobserved=0;
      const pathViolations=new Set(),fillStats={swapCount:0,eligibleCount:0,filledCount:0,inventoryLimitedCount:0,requestedNotionalSol:0,filledNotionalSol:0};
      const observe=()=>{
        if(!fresh(sim,c)){unobserved++;return;}
        const px=sim.market.ref.price,v=nav(sim,px),staticNav=holdBalances.x*px+holdBalances.y,r=risk(sim,c,px),headroom=r.exitExposure.prospectiveHeadroomSol;
        assert(Number.isFinite(v)&&Number.isFinite(staticNav)&&Number.isFinite(r.worstRatio)&&Number.isFinite(r.postX)&&Number.isFinite(sim.wallet.y)&&Number.isFinite(r.stressLoss)&&Number.isFinite(headroom),"SCENARIO_PATH_NONFINITE");
        if(v<minNav)minNav=v;if(v>peakNav)peakNav=v;
        if(peakNav-v>maxDrawdownSol)maxDrawdownSol=peakNav-v;if(staticNav-v>maxAlphaShortfall)maxAlphaShortfall=staticNav-v;
        if(r.worstRatio>maxInventoryRatio)maxInventoryRatio=r.worstRatio;if(r.postX>maxInventoryTokens)maxInventoryTokens=r.postX;
        if(sim.wallet.y<minWalletSol)minWalletSol=sim.wallet.y;if(r.stressLoss>maxStressLossSol)maxStressLossSol=r.stressLoss;
        if(headroom<minExitHeadroomSol)minExitHeadroomSol=headroom;observations++; for(let i=0;i<r.violations.length;i++)pathViolations.add(r.violations[i]); };
      observe(); for(let ei=0;ei<scenario.events.length;ei++){
        const e=scenario.events[ei],fill=event(sim,c,e); if(e.type==="SWAP"&&fill){
          fillStats.swapCount++; if(fill.requestedBaseQty>0){
            fillStats.eligibleCount++;const px=price(c,e.bin);
            fillStats.requestedNotionalSol+=fill.requestedBaseQty*px;fillStats.filledNotionalSol+=fill.filledBaseQty*px;
            if(fill.filledBaseQty>0)fillStats.filledCount++;
            if(fill.status==="INVENTORY_LIMITED"||fill.status==="INVENTORY_UNAVAILABLE")fillStats.inventoryLimitedCount++; }
        }
        observe(); if(sim.pending){executePending(sim,c,e.t);observe();}
        else if(!fresh(sim,c))unobserved++;else observations++; }
      if(sim.pending||sim.receipts.some(r=>["REJECTED","FAILED","EXPIRED","PARTIAL"].includes(r.status)))throw Error("SCENARIO_EXECUTION_UNAVAILABLE");
      assert(fresh(sim,c),"SCENARIO_END_REFERENCE_UNAVAILABLE");assert(!unobserved,"SCENARIO_PATH_REFERENCE_UNAVAILABLE");
      const end=reportAt(sim,sim.market.ref.price),before=reportAt(s,sim.market.ref.price);
      assert([end.nav,end.alpha,end.ratio,end.fee,end.cost,before.alpha,before.fee,before.cost].every(Number.isFinite),"SCENARIO_NONFINITE_OUTPUT");
      if(sim.quality.some(q=>q.reason==="FROZEN_PATH_SHARE_LIMIT"))throw Error("FROZEN_PATH_SHARE_LIMIT");
      out.push({name:scenario.name,weight:weights[scIdx],incrementalAlpha:end.alpha-before.alpha,pnl:end.nav-base,loss:Math.max(0,base-minNav),alphaLoss:Math.max(0,maxAlphaShortfall),terminalLoss:Math.max(0,base-end.nav),ratio:end.ratio,fee:end.fee-before.fee,cost:end.cost-before.cost,fillDiagnostics:{...fillStats,filledNotionalFraction:fillStats.requestedNotionalSol>0?fillStats.filledNotionalSol/fillStats.requestedNotionalSol:null,basis:"SYNTHETIC_PARTICIPATION_NOT_PROBABILITY"},pathRisk:{minNav,maxDrawdownSol,maxInventoryRatio,maxInventoryTokens,minWalletSol,maxStressLossSol,minExitHeadroomSol,observations,violations:[...pathViolations]}});
    }
    const mean=fn=>{let m=0;for(let i=0;i<out.length;i++)m+=fn(out[i])*weights[i];return m;};
    const tail=cvar(out.map(a=>a.loss),c.beta,weights),alphaCvar=cvar(out.map(a=>a.alphaLoss),c.beta,weights),terminalCvar=cvar(out.map(a=>a.terminalLoss),c.beta,weights);
    const utility=mean(a=>a.incrementalAlpha)-c.lambda*alphaCvar-c.kappaSol*mean(a=>(a.ratio-c.targetRatio)**2);
    assert(Number.isFinite(utility)&&Number.isFinite(tail)&&Number.isFinite(alphaCvar),"SCENARIO_NONFINITE_SCORE");
    return {action,feasible:true,...(mappedStart?{scoreBasis:"MAPPED_IMMEDIATE_ACTION_SCENARIOS"}:{}),utility,expectedPnl:mean(a=>a.pnl),expectedAlpha:mean(a=>a.incrementalAlpha),expectedFee:mean(a=>a.fee),expectedOperationCost:mean(a=>a.cost),cvar:tail,alphaCvar,terminalCvar,pathRisk:{lossBasis:"MAX_LOSS_FROM_INITIAL_NAV_ALONG_SAMPLED_PATH",breachScenarioCount:out.filter(a=>a.pathRisk.violations.length).length,scenarioCount:out.length,maxDrawdownSol:Math.max(...out.map(a=>a.pathRisk.maxDrawdownSol)),maxInventoryRatio:Math.max(...out.map(a=>a.pathRisk.maxInventoryRatio)),maxInventoryTokens:Math.max(...out.map(a=>a.pathRisk.maxInventoryTokens)),minWalletSol:Math.min(...out.map(a=>a.pathRisk.minWalletSol)),maxStressLossSol:Math.max(...out.map(a=>a.pathRisk.maxStressLossSol)),minExitHeadroomSol:Math.min(...out.map(a=>a.pathRisk.minExitHeadroomSol)),violations:[...new Set(out.flatMap(a=>a.pathRisk.violations))]},volumeDiagnostics:scenarios.map(v=>v.volumeDiagnostic??null),fillDiagnostics:out.map(v=>({name:v.name,...v.fillDiagnostics})),scenarios:out,allocation:start.bins.map(b=>({...b})),allocationLabel:"IMMEDIATE_PLAN_PREVIEW_NOT_EXECUTION",risk:rr};
  }catch(err){return {action,feasible:false,reason:err.message};}
}
function compareWithHold(candidate,hold,c){
  if(!candidate?.feasible||!hold?.feasible||!Array.isArray(candidate.scenarios)||!Array.isArray(hold.scenarios)||!candidate.scenarios.length||candidate.scenarios.length!==hold.scenarios.length)return {status:"HOLD_COMPARISON_UNAVAILABLE",eligible:false};
  const rows=candidate.scenarios.map((x,i)=>{const h=hold.scenarios[i];if(x.name!==h.name||![x.pnl,h.pnl,x.cost,h.cost,x.fee,h.fee].every(Number.isFinite))return null;const net=x.pnl-h.pnl,cost=x.cost-h.cost,w=Number.isFinite(x.weight)&&x.weight>0?x.weight:1/candidate.scenarios.length;return {name:x.name,weight:w,netPnlDeltaSol:net,grossBeforeOperationCostDeltaSol:net+cost,operationCostDeltaSol:cost,feeDeltaSol:x.fee-h.fee};});
  if(rows.some(x=>!x)||!Number.isFinite(candidate.utility)||!Number.isFinite(hold.utility))return {status:"HOLD_COMPARISON_UNAVAILABLE",eligible:false};
  const wSum=sum(rows.map(r=>r.weight)),mean=k=>sum(rows.map(x=>x[k]*x.weight))/wSum;
  const net=mean("netPnlDeltaSol"),cost=mean("operationCostDeltaSol"),gross=mean("grossBeforeOperationCostDeltaSol"),utilityDelta=candidate.utility-hold.utility,margin=c.minImprovementSol+c.uncertaintySol;
  return {status:"MATCHED_SYNTHETIC_HOLD_COMPARISON",eligible:net>EPS&&utilityDelta>margin,netPnlDeltaSol:net,grossBeforeOperationCostDeltaSol:gross,operationCostDeltaSol:cost,feeDeltaSol:mean("feeDeltaSol"),utilityDelta,requiredUtilityMarginSol:margin,positiveNetScenarioCount:rows.filter(x=>x.netPnlDeltaSol>EPS).length,scenarioCount:rows.length,rows,costBasis:"DECLARED_LOGICAL_OPERATION_AGGREGATE_ALREADY_IN_NET_NAV"};
}
export {evaluate,compareWithHold};
