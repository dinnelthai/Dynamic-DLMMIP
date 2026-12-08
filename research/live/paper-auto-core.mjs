import {assert,hash} from './research-contract.mjs';
import {INTERVAL_FEE_BASIS} from './paper-fee-core.mjs';
export const paperEnvelope=Object.freeze({schemaVersion:1,scope:'PAPER_AUTO_RESEARCH_ONLY',executionReady:false,decisionReady:false,pnlReady:false,protocolExact:false});
export function paperStatus(pool,status,fields={}){
  return {...paperEnvelope,pool,status,running:false,checkpointFresh:false,rows:[],...fields}; }
export function nextPaperCapture(state,market){
  assert(state?.pool===market?.pool&&state.mintX===market.mintX&&state.mintY===market.mintY&&Number.isSafeInteger(market.slot)&&hash(market.rawHash),'PAPER_AUTO_SCOPE');
  assert(market.slot>=state.last.slot,'PAPER_AUTO_SLOT_REGRESSED');
  if(market.slot===state.last.slot){assert(market.rawHash===state.last.proof.accountsHash,'PAPER_AUTO_SAME_SLOT_CONFLICT');return false}
  return true; }
export function pairedObservation(state){
  const base=state.rows.find(r=>r.mode==='NO_LP'),b=base?.points?.at(-1),n=state.snapshotCount; const count=r=>(r.pointsDropped??0)+(r.points?.length??0);
  const signed=v=>typeof v==='string'&&/^-?\d{1,80}$/.test(v);
  const eligible=[INTERVAL_FEE_BASIS,'FROZEN_FEE_FLOW_DILUTION_PROXY_V1'].includes(state.feeBasis)&&state.gapCount===0&&Number.isSafeInteger(n)&&n>=2&&base?.status==='HOLD_ONLY'&&b?.slot===state.last.slot&&count(base)===n&&signed(b.navYRaw)&&signed(base.initialNavYRaw)&&BigInt(base.initialNavYRaw)>0n;
  const rows=state.rows.filter(r=>state.strategyScope!=='ADAPTIVE_ONLY'||r.mode==='adaptive').map(r=>{
    const p=r.points?.at(-1);let status='UNPAIRED_OBSERVATION',alpha=null; if(r.status==='BLOCKED')status='BLOCKED_PATH';
    else if(eligible&&['HOLD_ONLY','OPEN_PROXY','EXITED_PROXY'].includes(r.status)&&p?.slot===b.slot&&p.receivedAt===b.receivedAt&&p.priceQ64Raw===b.priceQ64Raw&&r.initialNavYRaw===base.initialNavYRaw&&count(r)===n&&signed(p.navYRaw)&&signed(p.excessVsHoldYRaw)&&BigInt(p.navYRaw)-BigInt(b.navYRaw)===BigInt(p.excessVsHoldYRaw)){status='PAIRED_OBSERVED_PREFIX_ONLY';alpha=p.excessVsHoldYRaw}
    return {mode:r.mode,status,excessVsHoldYRaw:alpha,observedPoints:count(r),lastObservedSlot:p?.slot??null}; });
  return {scope:'SAME_EXPERIMENT_OBSERVED_PREFIX_ONLY',openingSlot:state.opening?.slot??null,endSlot:state.last.slot,gapCount:state.gapCount??null,totalStrategies:rows.length,pairedStrategies:rows.filter(r=>r.status==='PAIRED_OBSERVED_PREFIX_ONLY').length,blockedStrategies:rows.filter(r=>r.status==='BLOCKED_PATH').length,unpairedStrategies:rows.filter(r=>r.status==='UNPAIRED_OBSERVATION').length,completeEvaluationWindow:eligible&&state.window?.status==='ENDPOINT_OBSERVED',rankingReady:false,rows};
}
export function completedPaperEvaluation(state,comparison=pairedObservation(state)){
  if(!comparison.completeEvaluationWindow)return null; const rows=[],excluded=[],initial=BigInt(state.rows.find(r=>r.mode==='NO_LP').initialNavYRaw);
  for(const row of state.rows.filter(r=>state.strategyScope!=='ADAPTIVE_ONLY'||r.mode==='adaptive')){
    const paired=comparison.rows.find(r=>r.mode===row.mode),pt=row.points?.at(-1);
    if(paired?.status!=='PAIRED_OBSERVED_PREFIX_ONLY'||(row.mode==='adaptive'&&(!state.adaptiveRequest||!(row.adaptiveDecisions>0)))){
      excluded.push({mode:row.mode,reason:row.mode==='adaptive'&&!(row.adaptiveDecisions>0)?'NO_ADAPTIVE_MODEL_DECISIONS':paired?.status??'UNPAIRED'});continue;
    }
    try{
      const alpha=BigInt(pt.excessVsHoldYRaw),pnl=BigInt(pt.pnlYRaw),dd=row.maxDrawdownBps??pt.drawdownBps;
      assert(Number.isSafeInteger(dd)&&dd>=0&&dd<=10000,'PAPER_EVALUATION_METRICS');
      const totalX=BigInt(row.claimedFeeXRaw??'0')+BigInt(pt.feeXRaw),totalY=BigInt(row.claimedFeeYRaw??'0')+BigInt(pt.feeYRaw);
      const feeMark=totalY+totalX*BigInt(pt.priceQ64Raw)/(1n<<64n); const score=alpha*20000n-BigInt(dd)*initial;
      rows.push({mode:row.mode,score,alphaBps:Number(alpha*1000000n/initial)/100,netReturnBps:Number(pnl*1000000n/initial)/100,maxDrawdownBps:dd,feeMarkYRaw:String(feeMark),costYRaw:pt.costYRaw});
    }catch{excluded.push({mode:row.mode,reason:'PAPER_EVALUATION_METRICS'})}
  }
  rows.sort((a,b)=>a.score>b.score?-1:a.score<b.score?1:a.mode.localeCompare(b.mode));
  return {scope:'COMPLETED_WINDOW_PROXY_ONLY',objective:'NET_ALPHA_BPS_MINUS_HALF_MAX_DRAWDOWN_BPS',rows:rows.map(({score,...r})=>({...r,scoreBps:Number(score*100n/(2n*initial))/100})),excluded,allStrategiesCompared:excluded.length===0,parameterSelection:false};
}
export function paperPublic(state,job,{now,maxAgeMs}){
  const received=Date.parse(state.last.proof.receivedAt),fresh=Number.isFinite(received)&&received<=now&&now-received<=Math.min(maxAgeMs,state.policy.maxGapSeconds*1000);
  const comparison=pairedObservation(state);comparison.completedEvaluation=completedPaperEvaluation(state,comparison);
  const window=state.window?{...state.window,status:state.window.status==='ENDPOINT_OBSERVED'?'ENDPOINT_OBSERVED':job.running===false?job.status:state.window.status}:null;
  const endpointObserved=window?.status==='ENDPOINT_OBSERVED';
  const adaptive=state.rows.find(r=>r.mode==='adaptive'),d=state.observationLog?.decision,market=state.observationLog?.market,ids=adaptive?.status==='OPEN_PROXY'?(adaptive.mapping?.rows??[]).map(r=>r.binId).filter(Number.isInteger):[];
  const currentDecision=d?{slot:d.slot,observedAt:d.observedAt,regime:market?.regime??null,action:d.selected?.action??null,family:d.selected?.family??null,reason:d.reason??null,outcome:d.outcome??null,candidateCount:d.candidateCount??null,feasibleCount:Array.isArray(d.groups)?d.groups.reduce((n,g)=>n+(g.feasible??0),0):null}:null;
  const positionRange=ids.length?{lower:Math.min(...ids),upper:Math.max(...ids),binCount:ids.length}:null;
  return paperStatus(state.pool,job.status,{id:state.id,decimalsX:state.decimalsX??null,decimalsY:state.decimalsY??9,reason:job.reason??null,running:job.running===true,checkpointFresh:fresh&&job.status==='UPDATED_UNVERIFIED',slot:state.last.slot,receivedAt:received,snapshotCount:state.snapshotCount,planBasis:state.researchBinding?.planBasis??null,featureCollection:job.features?{...job.features,observation:undefined}:null,adaptiveInputBasis:state.adaptiveInputBasis??null,optimization:state.researchBinding?.optimization??null,collectedObservationCount:state.collectedObservations?.length??0,feeBasis:state.feeBasis??null,window,endpointObserved,historyHead:state.historyHead??null,currentDecision,positionRange,comparison,strategyScope:state.strategyScope??'LEGACY_COMPARISON',rows:state.rows.filter(r=>state.strategyScope!=='ADAPTIVE_ONLY'||r.mode==='adaptive').map(r=>{const p=r.status==='BLOCKED'?null:r.points.at(-1);const totalFeeX=p?BigInt(r.claimedFeeXRaw??'0')+BigInt(p.feeXRaw):0n,totalFeeY=p?BigInt(r.claimedFeeYRaw??'0')+BigInt(p.feeYRaw):0n,totalFeeMarkY=p&&typeof p.priceQ64Raw==='string'&&/^\d+$/.test(p.priceQ64Raw)?totalFeeY+totalFeeX*BigInt(p.priceQ64Raw)/(1n<<64n):totalFeeY;return {mode:r.mode,status:r.status,reason:r.reason,adaptiveReason:r.adaptiveReason??null,rebalances:r.rebalances??0,entries:r.entries??null,turnoverYRaw:r.turnoverYRaw??'0',initialNavYRaw:r.initialNavYRaw,latest:p?{navYRaw:p.navYRaw,pnlYRaw:p.pnlYRaw,excessVsHoldYRaw:comparison.rows.find(v=>v.mode===r.mode)?.excessVsHoldYRaw??null,costYRaw:p.costYRaw,feeXRaw:p.feeXRaw,feeYRaw:p.feeYRaw,totalFeeXRaw:totalFeeX.toString(),totalFeeYRaw:totalFeeY.toString(),totalFeeMarkYRaw:totalFeeMarkY.toString(),drawdownBps:p.drawdownBps,maxDrawdownBps:r.maxDrawdownBps??p.drawdownBps,pointsDropped:r.pointsDropped??0}:null}})});
}
