// Time-normalized regime detection, hysteresis, proxy toxic-flow markout, and corroborated reference confidence.
import {EPS,sum} from './numeric.mjs';
import {markoutSummary} from './accounting.mjs';
const REF_STEP_SECONDS=60;
function reference(e,c){
  if(!Array.isArray(e.references))return {valid:false,reason:"MISSING_REFERENCES"};
  const rs=e.references.filter(r=>r.pool!==e.pool&&typeof r.pool==="string"&&typeof r.price==="number"&&r.price>0&&Number.isFinite(r.price)&&typeof r.depth==="number"&&Number.isFinite(r.depth)&&r.depth>=c.minDepthSol&&Number.isFinite(r.availableAt)&&r.availableAt<=e.t&&r.availableAt>=e.t-c.maxReferenceAge&&Number.isFinite(r.observedAt??r.availableAt)&&(r.observedAt??r.availableAt)<=r.availableAt&&(r.observedAt??r.availableAt)>=e.t-c.maxReferenceAge);
  const uniq=[...new Map(rs.slice().sort((a,b)=>a.availableAt-b.availableAt).map(r=>[r.pool,r])).values()];
  if(e.paperTargetMode===true){
    const r=e.targetReference;
    if(!r||r.pool!==e.pool||r.basis!=='TARGET_BIN_SNAPSHOT'||!Number.isFinite(r.price)||r.price<=0||!Number.isFinite(r.depth)||r.depth<0||!Number.isFinite(r.observedAt)||!Number.isFinite(r.availableAt)||r.observedAt>r.availableAt||r.availableAt>e.t||r.observedAt<e.t-c.maxReferenceAge)return {valid:false,reason:"REFERENCE_UNAVAILABLE"};
    if(uniq.length){
      const ps=uniq.map(u=>u.price),indepDepth=sum(uniq.map(u=>u.depth));
      if(Number.isFinite(indepDepth)&&indepDepth>0){
        const indepPrice=sum(uniq.map(u=>u.price*(u.depth/indepDepth)));
        if(Number.isFinite(indepPrice)&&indepPrice>0){
          const internalSpread=(Math.max(...ps)-Math.min(...ps))/indepPrice;
          const targetDiv=Math.abs(r.price-indepPrice)/indepPrice;
          if(internalSpread<=c.maxReferenceDivergence&&targetDiv<=c.maxReferenceDivergence){
            return {valid:true,price:r.price,referencePrice:indepPrice,depth:r.depth,referenceDepth:indepDepth,pools:[e.pool,...uniq.map(u=>u.pool)],basis:uniq.length>1?'TARGET_CORROBORATED_MULTI':'TARGET_CORROBORATED_SINGLE',confidence:uniq.length>1?'HIGHER':'MEDIUM',divergence:targetDiv,referenceDivergent:false,expiresAt:Math.min(r.observedAt+c.maxReferenceAge,...uniq.map(u=>(u.observedAt??u.availableAt)+c.maxReferenceAge))};
          }
          return {valid:true,price:r.price,referencePrice:indepPrice,depth:r.depth,pools:[e.pool],basis:'TARGET_POOL',confidence:'LOW',divergence:targetDiv,referenceDivergent:true,expiresAt:r.observedAt+c.maxReferenceAge};
        }
      }
    }
    return {valid:true,price:r.price,depth:r.depth,pools:[e.pool],basis:'TARGET_POOL',confidence:'LOW',divergence:null,referenceDivergent:false,expiresAt:r.observedAt+c.maxReferenceAge};
  }
  if(!uniq.length){
    const r=e.targetReference;
    if(!r||r.pool!==e.pool||r.basis!=='TARGET_BIN_SNAPSHOT'||!Number.isFinite(r.price)||r.price<=0||!Number.isFinite(r.depth)||r.depth<c.minDepthSol||!Number.isFinite(r.observedAt)||!Number.isFinite(r.availableAt)||r.observedAt>r.availableAt||r.availableAt>e.t||r.observedAt<e.t-c.maxReferenceAge)return {valid:false,reason:"REFERENCE_UNAVAILABLE"};
    return {valid:true,price:r.price,depth:r.depth,pools:[e.pool],basis:'TARGET_POOL',confidence:'LOW',divergence:null,expiresAt:r.observedAt+c.maxReferenceAge};
  }
  const ps=uniq.map(r=>r.price),depth=sum(uniq.map(r=>r.depth));
  if(!Number.isFinite(depth)||depth<=0)return {valid:false,reason:'REFERENCE_NUMERIC_DOMAIN'};
  const p=sum(uniq.map(r=>r.price*(r.depth/depth)));
  if(!Number.isFinite(p)||p<=0)return {valid:false,reason:'REFERENCE_NUMERIC_DOMAIN'};
  if((Math.max(...ps)-Math.min(...ps))/p>c.maxReferenceDivergence)return {valid:false,reason:"REFERENCE_DIVERGENCE"};
  return {valid:true,price:p,depth,pools:uniq.map(r=>r.pool),basis:uniq.length>1?'MULTI_POOL':'SINGLE_POOL',confidence:uniq.length>1?'HIGHER':'MEDIUM',divergence:uniq.length>1?(Math.max(...ps)-Math.min(...ps))/p:null,expiresAt:Math.min(...uniq.map(r=>(r.observedAt??r.availableAt)+c.maxReferenceAge))};
}
function fresh(s,c,t=s.lastTime){return !!s.market?.ref.valid&&t>=s.market.t&&t<=s.market.ref.expiresAt&&t-s.market.t<=c.maxReferenceAge;}
function classify(s,c){
  const m=s.market;if(!m||!fresh(s,c))return {regime:"UNKNOWN",flags:["REFERENCE_UNAVAILABLE"],features:{}};
  const flags=[];
  const paper=m.paperTargetMode===true;
  if(m.tokenSafe===false||!paper&&m.tokenSafe!==true)flags.push("TOKEN_RISK");
  else if(m.tokenSafe!==true)flags.push("TOKEN_SAFETY_UNKNOWN");
  if(!Number.isFinite(m.holderShare))flags.push("HOLDER_UNKNOWN");else if(m.holderShare>c.maxHolderShare)flags.push("HOLDER_CONCENTRATION");
  if(!Number.isFinite(m.exitDepth)||m.exitDepth<c.minDepthSol)flags.push("EXIT_DEPTH_LOW");
  if(Number.isFinite(m.flowSol)&&m.flowSol<c.minFlowSol||!paper&&!Number.isFinite(m.flowSol))flags.push("FLOW_LOW");
  if(!Number.isFinite(m.holderOutflow)||!Number.isFinite(m.buyImbalance))flags.push("FLOW_UNKNOWN");

  const hist=s.history.slice(-c.regimeLookback);
  const ps=hist.map(x=>x.ref.price);
  const returns=ps.slice(1).map((p,i)=>Math.log(p/ps[i]));
  const dts=hist.slice(1).map((x,i)=>{
    const t0=hist[i]?.t,t1=x?.t;
    return Number.isFinite(t0)&&Number.isFinite(t1)&&t1>t0?t1-t0:REF_STEP_SECONDS;
  });
  const totalSpanSec=dts.length?sum(dts):0;
  const expectedSpanSec=returns.length*REF_STEP_SECONDS;
  const trend=returns.length?sum(returns):0;
  const rawVolatility=Math.sqrt(sum(returns.map(r=>r*r)));
  const timeScale=totalSpanSec>0?Math.min(2.5,Math.max(0.25,Math.sqrt(expectedSpanSec/totalSpanSec))):1.0;
  const volatility=rawVolatility*timeScale;
  const path=sum(returns.map(Math.abs));
  const efficiency=path>EPS?Math.abs(trend)/path:0;
  // Time-scaled stress check: a longer sampling gap scales the allowed step move by sqrt(dt / 60s).
  const stepStress=returns.some((r,i)=>r < -c.stressLogReturnThreshold*Math.sqrt(Math.max(1,dts[i])/REF_STEP_SECONDS));
  let cumStress=false;
  if(hist.length>=2&&Number.isFinite(hist.at(-1)?.t)){
    const tEnd=hist.at(-1).t;
    let acc=0;
    for(let i=returns.length-1;i>=0;i--){
      if(Number.isFinite(hist[i]?.t)&&tEnd-hist[i].t>180)break;
      acc+=returns[i];
      if(acc < -1.5*c.stressLogReturnThreshold){cumStress=true;break;}
    }
  }
  let bleedStress=false;
  if(paper&&s.history.length>=4){
    const fullH=s.history,tNowH=fullH.at(-1)?.t,pNowH=fullH.at(-1)?.ref?.price;
    if(Number.isFinite(tNowH)&&Number.isFinite(pNowH)&&pNowH>0){
      let peakP=pNowH;
      for(let k=fullH.length-2;k>=0;k--){
        const tk=fullH[k]?.t;
        if(Number.isFinite(tk)&&tNowH-tk>1800)break;
        const pk=fullH[k]?.ref?.price;
        if(Number.isFinite(pk)&&pk>peakP)peakP=pk;
      }
      const bleedTh=Math.max(0.065,Math.min(0.14,Math.max(2.6*c.trendLogReturnThreshold,8.0*(c.binStepBps/10000))));
      if(peakP>pNowH&&Math.log(pNowH/peakP) < -bleedTh){bleedStress=true;flags.push("SLOW_BLEED_STRESS");}
    }
  }

  const mature=markoutSummary(s);
  const proxy=m.proxyMarkout??s.proxyMarkout??null;
  const bidCount=mature.bid.count>0?mature.bid.count:(proxy?.bid?.count??0);
  const bidBps=mature.bid.count>0?mature.bid.bps:(proxy?.bid?.bps??null);
  const askCount=mature.ask.count>0?mature.ask.count:(proxy?.ask?.count??0);
  const askBps=mature.ask.count>0?mature.ask.bps:(proxy?.ask?.bps??null);
  if(bidCount>=c.toxicMarkoutMinSamples&&Number.isFinite(bidBps)&&bidBps<-c.toxicMarkoutBps)flags.push("TOXIC_BID");
  if(askCount>=c.toxicMarkoutMinSamples&&Number.isFinite(askBps)&&askBps<-c.toxicMarkoutBps)flags.push("TOXIC_ASK");

  // Trend hysteresis: exiting an active trend requires efficiency to drop below 0.8 * threshold.
  const prevRegime=s.lastRegime??null;
  const upEffThreshold=prevRegime==="UPTREND"?c.trendEfficiencyThreshold*0.8:c.trendEfficiencyThreshold;
  const downEffThreshold=prevRegime==="DOWNTREND"?c.trendEfficiencyThreshold*0.8:c.trendEfficiencyThreshold;

  let regime="HEALTHY_RANGE";
  if(flags.includes("TOKEN_RISK")||flags.includes("EXIT_DEPTH_LOW")||stepStress||cumStress||bleedStress)regime="STRESS";
  else if(!paper&&(flags.includes("HOLDER_UNKNOWN")||flags.includes("FLOW_UNKNOWN")||ps.length<c.regimeMinObservations))regime="UNKNOWN";
  else if(m.holderOutflow>c.holderOutflowThreshold&&m.buyImbalance<0)regime="DISTRIBUTION_RANGE";
  else if(flags.includes("FLOW_LOW"))regime="DEAD_RANGE";
  else if(efficiency>upEffThreshold&&trend>c.trendLogReturnThreshold)regime="UPTREND";
  else if(efficiency>downEffThreshold&&trend < -c.trendLogReturnThreshold)regime="DOWNTREND";
  if(paper&&ps.length<c.regimeMinObservations)flags.push("REGIME_WARMUP_PROVISIONAL");
  return {regime,flags,features:{trend,volatility,rawVolatility,efficiency,buyImbalance:m.buyImbalance,holderOutflow:m.holderOutflow,markout:mature,spanSeconds:totalSpanSec},calibration:"UNCALIBRATED_RULES"};
}
// Additive capped uncertainty multiplier (max 2.0x) with independent reference corroboration and divergence penalty.
function referenceUncertainty(s,c){
  const ref=s.market?.ref,confidence=ref?.confidence,divergent=ref?.referenceDivergent===true;
  const m=s.market,missing=m?.paperTargetMode===true&&(!Number.isFinite(m.holderShare)||!Number.isFinite(m.holderOutflow)||!Number.isFinite(m.flowSol)||m.tokenSafe==null||(s.history?.length??0)<c.regimeMinObservations);
  const confMult=confidence==='LOW'?1.5:confidence==='MEDIUM'?1.25:1.0;
  const missAdd=missing?0.35:0.0;
  const divAdd=divergent?0.5:0.0;
  return c.uncertaintySol*Math.min(2.0,confMult+missAdd+divAdd);
}
// Shared admission rule for all research and paper decision adapters.
function marketAdmission(g){
  return ['HEALTHY_RANGE','UPTREND','DOWNTREND'].includes(g.regime)&&!g.flags.includes('HOLDER_CONCENTRATION');
}
export {reference,fresh,classify,marketAdmission,referenceUncertainty};
