import {Engine} from '../engine.mjs';
import {checkTime} from './engine-input.mjs';
import {distinctReferenceArtifacts} from './quote-evidence.mjs';
import {assert,hash,finite,validQuoteDecimals} from './research-contract.mjs';
import {boundedSwapObservation} from './research-input-status.mjs';
import {featureProjection} from './market-features.mjs';
import {quoteMath} from './reference-math.mjs';
import {observedStream} from './state-core.mjs';
export async function reviewedObservations({m,req,review,evidence,now=Date.now()}){
  assert(req.pool===m.pool&&review.pool===m.pool&&review.marketSlot===m.slot&&review.marketRawHash===m.rawHash&&review.mintX===m.mintX&&review.mintY===m.mintY,'review/request identity mismatch');
  const asOf=review.asOf,maxAge=review.maxAgeSeconds;
  assert(Number.isSafeInteger(asOf)&&asOf<=Math.floor(now/1000)&&Number.isSafeInteger(maxAge)&&maxAge>0&&maxAge<=600,'invalid research time boundary');
  checkTime(review.marketObservedAt,review.marketAvailableAt,asOf,maxAge); const checked=new Map();
  const check=async r=>{if(checked.has(r?.path)){assert(checked.get(r.path)===r.sha256,'REVIEW_EVIDENCE_CONFLICT');return}await evidence(r?.path,r?.sha256);checked.set(r.path,r.sha256)};
  await check(review.marketTimeEvidence);
  assert(Array.isArray(review.observations)&&review.observations.length>=3&&review.observations.length<=1000,'at least three sourced market observations required');
  assert(['sol','holding','position'].includes(req.entry)&&req.capitalScope==='USER_DECLARED_ALLOCATION'&&['balanced','defensive','growth'].includes(req.goal),'invalid explicit capital request');
  assert(Number.isSafeInteger(req.horizonSeconds)&&req.horizonSeconds>0,'explicit horizon required'); const anchorPrice=10**(m.decimalsX-m.decimalsY);
  const cfg=Engine.requestConfig(req,{...req.riskConfig,binStepBps:m.binStep,anchorPrice,maxReferenceAge:maxAge,forecastHorizonSeconds:req.horizonSeconds});
  const observations=[],ids=new Set();let last=-1; for(const o of review.observations){
    assert(typeof o.id==='string'&&o.id&&!ids.has(o.id)&&Number.isSafeInteger(o.t)&&o.t>last&&o.t<=asOf,'duplicate or out-of-order market observation');
    ids.add(o.id);last=o.t; await check(o.evidence);
    assert(typeof o.tokenSafe==='boolean'&&finite(o.holderShare,0,1)&&finite(o.holderOutflow,0,1)&&finite(o.buyImbalance,-1,1)&&finite(o.flowSol,0)&&finite(o.exitDepth,0),'missing holder/flow/exit features');
    assert(Array.isArray(o.references)&&o.references.length>=2&&distinctReferenceArtifacts(o.references),'independent reference artifacts missing or reused');
    const pools=new Set(),venues=new Set(),sources=new Set(); for(const r of o.references){
      assert(typeof r.pool==='string'&&r.pool!==m.pool&&!pools.has(r.pool)&&r.mintX===m.mintX&&r.mintY===m.mintY&&typeof r.venue==='string'&&r.venue&&typeof r.source==='string'&&r.source&&finite(r.price,Number.MIN_VALUE)&&finite(r.depth,cfg.minDepthSol),'invalid reference identity/depth');
      checkTime(r.observedAt,r.availableAt,o.t,maxAge); await check(r.evidence); pools.add(r.pool);venues.add(r.venue);sources.add(r.source); }
    assert(venues.size>=2&&sources.size>=2,'same-venue or same-source reference set insufficient for this bridge');
    assert(o.flowWindowSeconds==null||(Number.isSafeInteger(o.flowWindowSeconds)&&o.flowWindowSeconds>0&&o.flowWindowSeconds<=86400),'invalid flow observation window');
    const e={type:'MARKET',id:o.id,t:o.t,pool:m.pool,references:o.references.map(r=>({pool:r.pool,price:r.price,depth:r.depth,observedAt:r.observedAt,availableAt:r.availableAt})),tokenSafe:o.tokenSafe,holderShare:o.holderShare,holderOutflow:o.holderOutflow,buyImbalance:o.buyImbalance,flowSol:o.flowSol,flowWindowSeconds:o.flowWindowSeconds??null,exitDepth:o.exitDepth};
    const ref=Engine.reference(e,cfg);assert(ref.valid,'reference quality: '+ref.reason);observations.push({...e,ref}); }
  assert(observations.length>=cfg.regimeMinObservations,'insufficient configured regime observations');
  const latest=observations.at(-1);checkTime(latest.t,latest.t,asOf,maxAge);
  assert(latest.t>=review.marketAvailableAt,'latest observation predates snapshot availability');
  assert(latest.ref.expiresAt>=asOf,'reference expired at analysis boundary'); return {asOf,cfg,observations,latest}; }
export const PAPER_OBSERVATION_BASIS='COLLECTED_MARKET_FEATURE_PROXY_V1';
export function meteoraReferenceInputs({m,reference,now,maxAgeMs=120000}){
  const r=reference?.report,completed=Date.parse(r?.completedAt);
  assert(reference&&hash(reference.manifestHash)&&typeof reference.capture==='string'&&r?.pool===m.pool&&r.mint===m.mintX&&r.decimals===m.decimalsX&&r.commitment==='finalized'&&r.status==='REFERENCE_EVIDENCE_UNVERIFIED'&&Number.isFinite(completed)&&completed<=now&&now-completed<=maxAgeMs&&Array.isArray(r.references),'METEORA_REFERENCE_UNAVAILABLE');
  const refs=r.references.map(v=>{
    const observed=Date.parse(v.before?.receivedAt),available=Date.parse(v.after?.receivedAt);
    assert(v.venue==='METEORA_DLMM'&&v.pool!==m.pool&&typeof v.pool==='string'&&v.status==='QUOTES_CAPTURED_UNVERIFIED'&&Number.isFinite(observed)&&Number.isFinite(available)&&observed<=available&&available<=completed&&now-observed<=maxAgeMs&&Number.isSafeInteger(v.before?.slot)&&Number.isSafeInteger(v.after?.slot)&&v.before.slot<=v.after.slot,'METEORA_REFERENCE_STALE_OR_INVALID');
    const math=quoteMath(v.bid,v.ask,v.samples,r.maxDiscountBps);
    assert(JSON.stringify(math.midRawRatio)===JSON.stringify(v.midRawRatio)&&JSON.stringify(math.bestTestedExit)===JSON.stringify(v.bestTestedExit),'METEORA_REFERENCE_QUOTE_MISMATCH');
    const ydec=validQuoteDecimals(m.decimalsY)?m.decimalsY:9,scaleY=10**ydec;
    const price=Number(math.midRawRatio.numerator)/Number(math.midRawRatio.denominator)*10**(m.decimalsX-ydec),depth=Number(math.bestTestedExit?.minOutRaw)/scaleY;
    assert(finite(price,Number.MIN_VALUE)&&finite(depth,Number.MIN_VALUE),'METEORA_REFERENCE_DEPTH_UNAVAILABLE');
    return {pool:v.pool,price,depth,observedAt:Math.floor(observed/1000),availableAt:Math.floor(available/1000)}; });
  assert(refs.length>=1&&new Set(refs.map(v=>v.pool)).size===refs.length,'METEORA_REFERENCE_POOLS_UNAVAILABLE'); return refs; }
export function targetPoolReference(m,now,maxAgeMs=120000){
  assert(Number.isSafeInteger(m.receivedAt)&&m.receivedAt<=now&&now-m.receivedAt<=maxAgeMs&&Number.isInteger(m.activeId)&&validQuoteDecimals(m.decimalsY)&&Number.isInteger(m.decimalsX)&&Array.isArray(m.bins)&&hash(m.rawHash),'PAPER_TARGET_CAPTURE_INVALID');
  const map=new Map(m.bins.map(b=>[b.binId,b])),active=map.get(m.activeId),scaleY=10**m.decimalsY;
  const positive=v=>typeof v==='string'&&/^[1-9]\d{0,38}$/.test(v); assert(positive(active?.priceQ64Raw),'PAPER_TARGET_PRICE_UNAVAILABLE');
  const q=BigInt(active.priceQ64Raw),price=Number(q)/2**64*10**(m.decimalsX-m.decimalsY); const hasStep=Number.isInteger(m.binStep)&&m.binStep>0;
  const bandBps=hasStep?Math.max(200,Math.min(1000,8*m.binStep)):200; const minNum=BigInt(10000-bandBps); let depth=0n; if(hasStep){
    for(const b of m.bins){
      if(!Number.isInteger(b.binId)||b.binId>m.activeId)continue; if(!positive(b.priceQ64Raw)||BigInt(b.priceQ64Raw)*10000n<q*minNum)continue;
      assert(typeof b.amountYRaw==='string'&&/^\d{1,20}$/.test(b.amountYRaw),'PAPER_TARGET_DEPTH_INVALID'); depth+=BigInt(b.amountYRaw); }
  }else{
    for(let id=m.activeId;map.has(id);id--){
      const b=map.get(id); if(!positive(b.priceQ64Raw)||BigInt(b.priceQ64Raw)*10000n<q*9800n)break;
      assert(typeof b.amountYRaw==='string'&&/^\d{1,20}$/.test(b.amountYRaw),'PAPER_TARGET_DEPTH_INVALID'); depth+=BigInt(b.amountYRaw); }
  }
  assert(finite(price,Number.MIN_VALUE)&&finite(Number(depth)/scaleY,0),'PAPER_TARGET_NUMERIC_DOMAIN');
  const actX=/^\d{1,20}$/.test(active?.amountXRaw??'')?Number(active.amountXRaw)/10**m.decimalsX:0,actY=/^\d{1,20}$/.test(active?.amountYRaw??'')?Number(active.amountYRaw)/scaleY:0,actTot=actX*price+actY;
  const activeBinRatio=actTot>0&&Number.isFinite(actY/actTot)?actY/actTot:null;
  return {pool:m.pool,price,depth:Number(depth)/scaleY,activeBinRatio,basis:'TARGET_BIN_SNAPSHOT',depthBasis:'OBSERVED_CONTIGUOUS_SOL_WITHIN_200_BPS_GROSS',observedAt:Math.floor(m.receivedAt/1000),availableAt:Math.floor(m.receivedAt/1000)};
}
export function causalSwapProxyMarkout(history,m,currentPrice,now,maxAgeMs=120000,{markoutSeconds=30,rollingSeconds=240}={}){
  let stream=observedStream(history); if(stream?.evidence?.repairCapture===true)stream=stream.evidence.recentHead??null;
  const d=stream?.evidence?.decoded,headOnly=stream?.status==='PARTIAL'&&['OVERLAP_MISSING','BACKFILL_PENDING','UNRESOLVED_GAP'].includes(stream.evidence?.historyStatus)&&stream.evidence?.repairCapture!==true;
  if((stream?.status!=='CAPTURED_UNVERIFIED'&&!headOnly)||!Number.isSafeInteger(stream?.receivedAt)||stream.receivedAt>now||now-stream.receivedAt>maxAgeMs||d?.pool!==m.pool||d.position!=null||d.status!=='EVENTS_DECODED_UNVERIFIED'||!Array.isArray(d.gaps)||d.gaps.length||!Array.isArray(d.events)||!d.events.length||d.events.length>20000||!Array.isArray(d.transactions)||d.transactions.length>20000||!Number.isSafeInteger(m.slot)||!finite(currentPrice,Number.MIN_VALUE))return null;
  if(d.transactions.some(t=>typeof t?.signature!=='string'||!Number.isSafeInteger(t.slot)||t.slot<0))return null;
  const txs=new Map(d.transactions.map(t=>[t.signature,t]));if(txs.size!==d.transactions.length)return null;
  const positiveAmt=v=>typeof v==='string'&&/^[1-9]\d{0,19}$/.test(v)&&BigInt(v)<(1n<<64n);
  const ids=new Set(),bidMarks=[],askMarks=[],tNow=Math.floor(now/1000),maxMarkAge=Math.ceil(maxAgeMs/1000),scaleX=10**m.decimalsX,scaleY=10**(validQuoteDecimals(m.decimalsY)?m.decimalsY:9);
  for(const e of d.events){
    const tx=txs.get(e.signature);
    if(e.pool!==m.pool||typeof e.id!=='string'||ids.has(e.id)||!tx||tx.success!==true||tx.slot!==e.slot||tx.blockTime!==e.blockTime||!Number.isSafeInteger(e.blockTime)||e.blockTime<=0||e.blockTime>tNow||typeof e.amountInRaw!=='string'||!/^\d{1,20}$/.test(e.amountInRaw)||typeof e.amountOutRaw!=='string'||!/^\d{1,20}$/.test(e.amountOutRaw))return null;
    ids.add(e.id); if(!((e.direction==='Y_TO_X'&&e.swapForY===false)||(e.direction==='X_TO_Y'&&e.swapForY===true)))return null;
    if(!positiveAmt(e.amountInRaw)||!positiveAmt(e.amountOutRaw)||e.slot>=m.slot)continue; const due=e.blockTime+markoutSeconds;
    if(due>tNow||tNow-due>maxMarkAge||e.blockTime<tNow-rollingSeconds)continue; if(e.direction==='X_TO_Y'){
      const xAmt=Number(e.amountInRaw)/scaleX,yAmt=Number(e.amountOutRaw)/scaleY;
      if(xAmt>0&&yAmt>0&&Number.isFinite(yAmt/xAmt))bidMarks.push((currentPrice-yAmt/xAmt)/(yAmt/xAmt)*10000); }else{
      const yAmt=Number(e.amountInRaw)/scaleY,xAmt=Number(e.amountOutRaw)/scaleX;
      if(xAmt>0&&yAmt>0&&Number.isFinite(yAmt/xAmt))askMarks.push((yAmt/xAmt-currentPrice)/(yAmt/xAmt)*10000); }
  }
  if(!bidMarks.length&&!askMarks.length)return null;
  return {bid:{count:bidMarks.length,bps:bidMarks.length?bidMarks.reduce((a,b)=>a+b,0)/bidMarks.length:null},ask:{count:askMarks.length,bps:askMarks.length?askMarks.reduce((a,b)=>a+b,0)/askMarks.length:null}};
}
export function collectedPaperObservation({m,reference,external,holder,history,now=Date.now(),maxAgeMs=120000}){
  const h=featureProjection(holder,m,now,maxAgeMs),flow=boundedSwapObservation(history,m.pool,now,maxAgeMs,{recentOnly:true});
  let refs=[],referenceEvidence=null; const targetReference=targetPoolReference(m,now,maxAgeMs);
  if(reference){try{refs=meteoraReferenceInputs({m,reference,now,maxAgeMs});referenceEvidence={source:'METEORA_DLMM_SDK',capture:reference.capture,sha256:reference.manifestHash}}catch{}}
  if(!refs.length&&external){try{
      assert(external?.marketSlot===m.slot&&external.marketRawHash===m.rawHash&&external.pool===m.pool&&external.mintX===m.mintX&&external.mintY===m.mintY&&external.expiresAt>=now&&hash(external.evidenceHash)&&external.rawEvidenceCheck?.scope==='RAW_QUOTE_RECHECK_ONLY','PAPER_REFERENCE_QUOTES_UNAVAILABLE');
      refs=external.rawEvidenceCheck.venues.map(v=>{
        const q=external[v.venue],records=external.evidence.filter(e=>e.file===(v.venue==='orca'?'orca-':'')+'ask.json'||e.file===(v.venue==='orca'?'orca-':'')+'bid-0.json');
        const depth=Number(v.bestTestedExit?.minOutRaw)/(10**m.decimalsY),observedAt=Math.floor(Math.min(...records.map(r=>r.receivedAt))/1000);
        assert(q?.pool===v.pool&&records.length===2&&records.every(r=>hash(r.sha256))&&finite(v.midSolPerMeme,Number.MIN_VALUE)&&finite(depth,Number.MIN_VALUE)&&Number.isSafeInteger(observedAt),'PAPER_REFERENCE_DEPTH_UNAVAILABLE');
        return {pool:v.pool,price:v.midSolPerMeme,depth,observedAt,availableAt:Math.floor(external.fetchedAt/1000)}; });
      assert(refs.length>=1&&new Set(refs.map(r=>r.pool)).size===refs.length&&refs.every(r=>r.pool!==m.pool),'PAPER_REFERENCE_QUOTES_INVALID');
      referenceEvidence={source:'EXTERNAL_QUOTE_FALLBACK',sha256:external.evidenceHash};}catch{refs=[];}}
  if(!referenceEvidence)referenceEvidence={source:'TARGET_BIN_SNAPSHOT',capture:m.capture,sha256:m.rawHash};
  const buy=BigInt(flow?.buyLamports??'0'),sell=BigInt(flow?.sellLamports??'0'),gross=buy+sell;
  const t=Math.floor(now/1000),maxWinSec=Math.ceil(maxAgeMs/1000);
  const boundedSpanSec=flow&&flow.eventCount===flow.sourceEventCount&&flow.sourceEventCount>=2&&flow.historyCoverage!=='COMPLETE_OBSERVED_WINDOW'?Math.max(15,Math.min(maxWinSec,Math.max(t,flow.lastEventTime)-flow.firstEventTime+1)):maxWinSec;
  const proxyMarkout=causalSwapProxyMarkout(history,m,targetReference.price,now,maxAgeMs);
  return {basis:PAPER_OBSERVATION_BASIS,slot:m.slot,marketRawHash:m.rawHash,receivedAt:now,evidence:{reference:referenceEvidence,holder:h?.evidenceHash??null,history:flow?.capture??null,flowSample:flow?{...flow,coverageVerified:false}:null},event:{type:'MARKET',id:'collected:'+m.rawHash,t,pool:m.pool,references:refs,targetReference,paperTargetMode:true,tokenSafe:Array.isArray(h?.safety?.flags)?h.safety.flags.length===0&&h.safety.mintAuthorityRevoked===true&&h.safety.freezeAuthorityRevoked===true:null,holderShare:h?.distribution?.supplyConserved?h.distribution.topShare:null,holderOutflow:h?.cohort?.netDecreaseShare??null,buyImbalance:gross>0n?Number((buy-sell)*1000000n/gross)/1000000:null,flowSol:gross>0n?Number(gross)/(10**m.decimalsY):null,flowWindowSeconds:gross>0n?boundedSpanSec:null,proxyMarkout,exitDepth:targetReference.depth,activeBinRatio:targetReference.activeBinRatio??null}};
}
export function paperTickObservation(m,asOfMs,enrichment,maxAgeMs=120000){
  const current=collectedPaperObservation({m,now:asOfMs,maxAgeMs});
  if(enrichment?.basis!==PAPER_OBSERVATION_BASIS||enrichment.event?.pool!==m.pool||enrichment.receivedAt>asOfMs||asOfMs-enrichment.receivedAt>maxAgeMs||enrichment.slot>m.slot)return current;
  const e=enrichment.event;
  for(const k of ['tokenSafe','holderShare','holderOutflow','buyImbalance','flowSol','flowWindowSeconds','proxyMarkout'])current.event[k]=e[k]??null;
  current.event.references=e.references??[]; current.evidence.enrichment={slot:enrichment.slot,receivedAt:enrichment.receivedAt,...enrichment.evidence};
  return current; }
export function collectedPaperInputs({m,req,samples,asOf}){
  const cfg=Engine.requestConfig(req,{...req.riskConfig,binStepBps:m.binStep,anchorPrice:10**(m.decimalsX-m.decimalsY),maxReferenceAge:120,forecastHorizonSeconds:req.horizonSeconds});
  const seen=new Set(),eligible=samples.filter(s=>s.basis===PAPER_OBSERVATION_BASIS&&s.event.pool===m.pool&&s.slot<=m.slot&&s.event.t<=asOf).filter(s=>{const e=s.evidence?.reference;if(e?.source!=='METEORA_DLMM_SDK')return true;if(seen.has(e.sha256))return false;seen.add(e.sha256);return true});
  const evaluated=eligible.map(s=>({...s.event,ref:Engine.reference(s.event,cfg)})),last=evaluated.at(-1);
  if(last&&!last.ref.valid)throw Error('PAPER_REFERENCE_'+last.ref.reason); const observations=evaluated.filter(e=>e.ref.valid);
  const latest=observations.at(-1); const requireWarmup=latest&&latest.paperTargetMode!==true;
  assert(latest&&(!requireWarmup||observations.length>=cfg.regimeMinObservations)&&latest.ref.expiresAt>=asOf&&asOf-latest.t<=cfg.maxReferenceAge,'PAPER_COLLECTED_MODEL_WARMUP');
  return {asOf,cfg,observations,latest,basis:PAPER_OBSERVATION_BASIS}; }
