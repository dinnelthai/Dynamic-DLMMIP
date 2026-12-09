import {EPS} from './numeric.mjs';
import {markoutSummary} from './accounting.mjs';
const REF_STEP_SECONDS=60;
function reference(e,c){
  if(!Array.isArray(e.references))return {valid:false,reason:"MISSING_REFERENCES"}; const rs=[]; for(let i=0;i<e.references.length;i++){
    const r=e.references[i],obs=r.observedAt??r.availableAt;
    if(r.pool!==e.pool&&typeof r.pool==="string"&&typeof r.price==="number"&&r.price>0&&Number.isFinite(r.price)&&typeof r.depth==="number"&&Number.isFinite(r.depth)&&r.depth>=c.minDepthSol&&Number.isFinite(r.availableAt)&&r.availableAt<=e.t&&r.availableAt>=e.t-c.maxReferenceAge&&Number.isFinite(obs)&&obs<=r.availableAt&&obs>=e.t-c.maxReferenceAge)rs.push(r);
  }
  rs.sort((a,b)=>a.availableAt-b.availableAt); const byPool=new Map();for(let i=0;i<rs.length;i++)byPool.set(rs[i].pool,rs[i]);
  const uniq=[...byPool.values()]; if(e.paperTargetMode===true){
    const r=e.targetReference;
    if(!r||r.pool!==e.pool||r.basis!=="TARGET_BIN_SNAPSHOT"||!Number.isFinite(r.price)||r.price<=0||!Number.isFinite(r.depth)||r.depth<0||!Number.isFinite(r.observedAt)||!Number.isFinite(r.availableAt)||r.observedAt>r.availableAt||r.availableAt>e.t||r.observedAt<e.t-c.maxReferenceAge)return {valid:false,reason:"REFERENCE_UNAVAILABLE"};
    if(uniq.length){
      let indepDepth=0,pMin=Infinity,pMax=-Infinity;
      for(let i=0;i<uniq.length;i++){indepDepth+=uniq[i].depth;if(uniq[i].price<pMin)pMin=uniq[i].price;if(uniq[i].price>pMax)pMax=uniq[i].price;}
      if(Number.isFinite(indepDepth)&&indepDepth>0){
        let indepPrice=0,minExp=r.observedAt+c.maxReferenceAge;
        for(let i=0;i<uniq.length;i++){indepPrice+=uniq[i].price*(uniq[i].depth/indepDepth);const exp=(uniq[i].observedAt??uniq[i].availableAt)+c.maxReferenceAge;if(exp<minExp)minExp=exp;}
        if(Number.isFinite(indepPrice)&&indepPrice>0){
          const internalSpread=(pMax-pMin)/indepPrice,targetDiv=Math.abs(r.price-indepPrice)/indepPrice;
          if(internalSpread<=c.maxReferenceDivergence&&targetDiv<=c.maxReferenceDivergence){
            return {valid:true,price:r.price,referencePrice:indepPrice,depth:r.depth,referenceDepth:indepDepth,pools:[e.pool,...uniq.map(u=>u.pool)],basis:uniq.length>1?"TARGET_CORROBORATED_MULTI":"TARGET_CORROBORATED_SINGLE",confidence:uniq.length>1?"HIGHER":"MEDIUM",divergence:targetDiv,referenceDivergent:false,expiresAt:minExp};
          }
          return {valid:true,price:r.price,referencePrice:indepPrice,depth:r.depth,pools:[e.pool],basis:"TARGET_POOL",confidence:"LOW",divergence:targetDiv,referenceDivergent:true,expiresAt:r.observedAt+c.maxReferenceAge};
        }
      }
    }
    return {valid:true,price:r.price,depth:r.depth,pools:[e.pool],basis:"TARGET_POOL",confidence:"LOW",divergence:null,referenceDivergent:false,expiresAt:r.observedAt+c.maxReferenceAge};
  }
  if(!uniq.length){
    const r=e.targetReference;
    if(!r||r.pool!==e.pool||r.basis!=="TARGET_BIN_SNAPSHOT"||!Number.isFinite(r.price)||r.price<=0||!Number.isFinite(r.depth)||r.depth<c.minDepthSol||!Number.isFinite(r.observedAt)||!Number.isFinite(r.availableAt)||r.observedAt>r.availableAt||r.availableAt>e.t||r.observedAt<e.t-c.maxReferenceAge)return {valid:false,reason:"REFERENCE_UNAVAILABLE"};
    return {valid:true,price:r.price,depth:r.depth,pools:[e.pool],basis:"TARGET_POOL",confidence:"LOW",divergence:null,expiresAt:r.observedAt+c.maxReferenceAge};
  }
  let depth=0,pMin=Infinity,pMax=-Infinity,minExp=Infinity;
  for(let i=0;i<uniq.length;i++){const u=uniq[i];depth+=u.depth;if(u.price<pMin)pMin=u.price;if(u.price>pMax)pMax=u.price;const exp=(u.observedAt??u.availableAt)+c.maxReferenceAge;if(exp<minExp)minExp=exp;}
  if(!Number.isFinite(depth)||depth<=0)return {valid:false,reason:"REFERENCE_NUMERIC_DOMAIN"};
  let p=0;for(let i=0;i<uniq.length;i++)p+=uniq[i].price*(uniq[i].depth/depth);
  if(!Number.isFinite(p)||p<=0)return {valid:false,reason:"REFERENCE_NUMERIC_DOMAIN"}; const div=(pMax-pMin)/p;
  if(div>c.maxReferenceDivergence)return {valid:false,reason:"REFERENCE_DIVERGENCE"};
  return {valid:true,price:p,depth,pools:uniq.map(r=>r.pool),basis:uniq.length>1?"MULTI_POOL":"SINGLE_POOL",confidence:uniq.length>1?"HIGHER":"MEDIUM",divergence:uniq.length>1?div:null,expiresAt:minExp};
}
function fresh(s,c,t=s.lastTime){return !!s.market?.ref.valid&&t>=s.market.t&&t<=s.market.ref.expiresAt&&t-s.market.t<=c.maxReferenceAge;}
function classify(s,c){
  const m=s.market;if(!m||!fresh(s,c))return {regime:"UNKNOWN",flags:["REFERENCE_UNAVAILABLE"],features:{}}; const flags=[],paper=m.paperTargetMode===true;
  let fTokenRisk=false,fHolderUnk=false,fHolderConc=false,fExitLow=false,fFlowLow=false,fFlowUnk=false;
  if(m.tokenSafe===false||(!paper&&m.tokenSafe!==true)){flags.push("TOKEN_RISK");fTokenRisk=true;}
  else if(m.tokenSafe!==true)flags.push("TOKEN_SAFETY_UNKNOWN"); if(!Number.isFinite(m.holderShare)){flags.push("HOLDER_UNKNOWN");fHolderUnk=true;}
  else if(m.holderShare>c.maxHolderShare){flags.push("HOLDER_CONCENTRATION");fHolderConc=true;}
  if(!Number.isFinite(m.exitDepth)||m.exitDepth<c.minDepthSol){flags.push("EXIT_DEPTH_LOW");fExitLow=true;}
  if((Number.isFinite(m.flowSol)&&m.flowSol<c.minFlowSol)||(!paper&&!Number.isFinite(m.flowSol))){flags.push("FLOW_LOW");fFlowLow=true;}
  if(!Number.isFinite(m.holderOutflow)||!Number.isFinite(m.buyImbalance)){flags.push("FLOW_UNKNOWN");fFlowUnk=true;}
  void fHolderConc; const fullH=s.history,hlen=fullH.length,startIdx=Math.max(0,hlen-c.regimeLookback),nObs=hlen-startIdx;
  let totalSpanSec=0,trend=0,sqSum=0,path=0,stepStress=false; const retCount=Math.max(0,nObs-1); for(let i=startIdx+1;i<hlen;i++){
    const h0=fullH[i-1],h1=fullH[i],r=Math.log(h1.ref.price/h0.ref.price);
    const dt=Number.isFinite(h0?.t)&&Number.isFinite(h1?.t)&&h1.t>h0.t?h1.t-h0.t:REF_STEP_SECONDS; totalSpanSec+=dt;trend+=r;sqSum+=r*r;path+=Math.abs(r);
    if(!stepStress&&r < -c.stressLogReturnThreshold*Math.sqrt(Math.max(1,dt)/REF_STEP_SECONDS))stepStress=true; }
  const rawVolatility=Math.sqrt(sqSum),expectedSpanSec=retCount*REF_STEP_SECONDS;
  const timeScale=totalSpanSec>0?Math.min(2.5,Math.max(0.25,Math.sqrt(expectedSpanSec/totalSpanSec))):1.0;
  const volatility=rawVolatility*timeScale,efficiency=path>EPS?Math.abs(trend)/path:0; let cumStress=false; if(nObs>=2&&Number.isFinite(fullH[hlen-1]?.t)){
    const tEnd=fullH[hlen-1].t;let acc=0; for(let i=hlen-1;i>startIdx;i--){
      if(Number.isFinite(fullH[i-1]?.t)&&tEnd-fullH[i-1].t>180)break; acc+=Math.log(fullH[i].ref.price/fullH[i-1].ref.price);
      if(acc < -1.5*c.stressLogReturnThreshold){cumStress=true;break;}
    }
  }
  let bleedStress=false; if(paper&&hlen>=4){
    const tNowH=fullH[hlen-1]?.t,pNowH=fullH[hlen-1]?.ref?.price; if(Number.isFinite(tNowH)&&Number.isFinite(pNowH)&&pNowH>0){
      let peakP=pNowH; for(let k=hlen-2;k>=0;k--){
        const tk=fullH[k]?.t;if(Number.isFinite(tk)&&tNowH-tk>1800)break; const pk=fullH[k]?.ref?.price;if(Number.isFinite(pk)&&pk>peakP)peakP=pk; }
      if(Array.isArray(s._bleedBuckets)){for(const b of s._bleedBuckets)if(tNowH-b.min*60<=1800&&b.maxP>peakP)peakP=b.maxP;}
      const bleedTh=Math.max(0.065,Math.min(0.14,Math.max(2.6*c.trendLogReturnThreshold,8.0*(c.binStepBps/10000))));
      if(peakP>pNowH&&Math.log(pNowH/peakP) < -bleedTh){bleedStress=true;flags.push("SLOW_BLEED_STRESS");}
    }
  }
  const mature=markoutSummary(s),proxy=m.proxyMarkout??s.proxyMarkout??null;
  const bidCount=mature.bid.count>0?mature.bid.count:(proxy?.bid?.count??0),bidBps=mature.bid.count>0?mature.bid.bps:(proxy?.bid?.bps??null);
  const askCount=mature.ask.count>0?mature.ask.count:(proxy?.ask?.count??0),askBps=mature.ask.count>0?mature.ask.bps:(proxy?.ask?.bps??null);
  if(bidCount>=c.toxicMarkoutMinSamples&&Number.isFinite(bidBps)&&bidBps<-c.toxicMarkoutBps)flags.push("TOXIC_BID");
  if(askCount>=c.toxicMarkoutMinSamples&&Number.isFinite(askBps)&&askBps<-c.toxicMarkoutBps)flags.push("TOXIC_ASK"); const prevRegime=s.lastRegime??null;
  const upEffTh=prevRegime==="UPTREND"?c.trendEfficiencyThreshold*0.8:c.trendEfficiencyThreshold;
  const downEffTh=prevRegime==="DOWNTREND"?c.trendEfficiencyThreshold*0.8:c.trendEfficiencyThreshold; let regime="HEALTHY_RANGE";
  if(fTokenRisk||fExitLow||stepStress||cumStress||bleedStress)regime="STRESS";
  else if(!paper&&(fHolderUnk||fFlowUnk||nObs<c.regimeMinObservations))regime="UNKNOWN";
  else if(m.holderOutflow>c.holderOutflowThreshold&&m.buyImbalance<0)regime="DISTRIBUTION_RANGE"; else if(fFlowLow)regime="DEAD_RANGE";
  else if(efficiency>upEffTh&&trend>c.trendLogReturnThreshold)regime="UPTREND";
  else if(efficiency>downEffTh&&trend < -c.trendLogReturnThreshold)regime="DOWNTREND";
  if(paper&&nObs<c.regimeMinObservations)flags.push("REGIME_WARMUP_PROVISIONAL");
  return {regime,flags,features:{trend,volatility,rawVolatility,efficiency,buyImbalance:m.buyImbalance,holderOutflow:m.holderOutflow,markout:mature,spanSeconds:totalSpanSec},calibration:"UNCALIBRATED_RULES"};
}
function referenceUncertainty(s,c){
  const ref=s.market?.ref,confidence=ref?.confidence,divergent=ref?.referenceDivergent===true;
  const m=s.market,missing=m?.paperTargetMode===true&&(!Number.isFinite(m.holderShare)||!Number.isFinite(m.holderOutflow)||!Number.isFinite(m.flowSol)||m.tokenSafe==null||(s.history?.length??0)<c.regimeMinObservations);
  const confMult=confidence==="LOW"?1.5:confidence==="MEDIUM"?1.25:1.0; return c.uncertaintySol*Math.min(2.0,confMult+(missing?0.35:0)+(divergent?0.5:0)); }
function marketAdmission(g){
  return (g.regime==="HEALTHY_RANGE"||g.regime==="UPTREND"||g.regime==="DOWNTREND")&&!g.flags.includes("HOLDER_CONCENTRATION"); }
export {reference,fresh,classify,marketAdmission,referenceUncertainty};
