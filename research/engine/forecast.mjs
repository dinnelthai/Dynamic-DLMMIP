// Symmetric probability-weighted scenario forecast with step-invariant scaling and crossed-bin volume distribution.
import {clip,assert,finite,price,binId} from './numeric.mjs';
import {classify} from './market.mjs';
function forecast(s,c){
  const m=s.market,p=m.ref.price,mid=binId(c,p),step=1+c.binStepBps/10000;
  const isPaper=m.paperTargetMode===true;
  const flowWindow=Number.isFinite(m.flowWindowSeconds)&&m.flowWindowSeconds>0?m.flowWindowSeconds:null;
  const stepSeconds=c.forecastHorizonSeconds/c.forecastSteps;
  const realizationScale=isPaper?(c.binStepBps<=30?0.80:0.62):1;
  const decayExp=c.binStepBps<=30?0.08:0.30;
  const horizonScale=isPaper&&flowWindow?Math.pow(2*flowWindow/Math.max(2*flowWindow,c.forecastHorizonSeconds),decayExp)*realizationScale:1;
  const stepVolume=flowWindow&&Number.isFinite(m.flowSol)?finite(m.flowSol,"forecast observed flow")*stepSeconds/flowWindow*horizonScale:0;
  assert(Number.isFinite(stepVolume),"FORECAST_VOLUME_NONFINITE");
  const g=classify(s,c),r=g.features,amp=clip(Math.round((r.volatility||.02)/Math.log(step)),2,8);
  const drift=g.regime==="UPTREND"?1:g.regime==="DOWNTREND"?-1:0;
  const halfStep=Math.max(1,Math.round(amp/2));
  const halfN=Math.max(1,c.forecastSteps/2);
  const remN=Math.max(1,c.forecastSteps-halfN);
  const stressEnd=Math.max(2,Math.round(amp*1.5));
  const driftOff=i=>drift*Math.round(i*halfStep/c.forecastSteps);
  const empPaths=m.empiricalBinPaths;
  const useEmp=isPaper&&Array.isArray(empPaths)&&empPaths.length===5&&empPaths.every(row=>Array.isArray(row)&&row.length>=1);
  const empWeights=[0.15,0.225,0.25,0.225,0.15];
  const patterns=useEmp?empPaths.map((row,idx)=>({
    name:"emp_q"+idx,
    weight:empWeights[idx],
    f:i=>Math.trunc(row[Math.min(i-1,row.length-1)])
  })):[
    {name:"range",weight:0.30,f:i=>Math.round(amp*Math.sin(i*Math.PI/2))},
    {name:"up",weight:0.20,f:i=>Math.round(i*halfStep/halfN)},
    {name:"down",weight:0.20,f:i=>-Math.round(i*halfStep/halfN)},
    {name:"whipsaw",weight:0.20,f:i=>i<=halfN?Math.round(i*halfStep/halfN):Math.round((c.forecastSteps-i)*halfStep/remN)},
    {name:"stress",weight:0.10,f:i=>-Math.round(i*stressEnd/c.forecastSteps)}
  ];
  return patterns.map((pat,j)=>{
    const events=[];let modeledVolumeSol=0,missingLiquiditySteps=0,crossedBins=0,missingCrossedBins=0;const missingIds=new Set();
    for(let i=1;i<=c.forecastSteps;i++){
      const addDrift=!useEmp&&(j===0||j===3);
      const prevOff=i===1?0:pat.f(i-1)+(addDrift?driftOff(i-1):0);
      const currOff=pat.f(i)+(addDrift?driftOff(i):0);
      const previous=mid+prevOff,id=mid+currOff,px=price(c,id),t=s.lastTime+c.forecastHorizonSeconds*i/c.forecastSteps;
      events.push({type:"MARKET",id:"f"+j+"m"+i,t,pool:m.pool,references:[{pool:"scenario-a",price:px,depth:Math.max(10,m.ref.depth/2),availableAt:t},{pool:"scenario-b",price:px,depth:Math.max(10,m.ref.depth/2),availableAt:t}],exitDepth:m.exitDepth,tokenSafe:m.tokenSafe,holderShare:m.holderShare,holderOutflow:m.holderOutflow,buyImbalance:m.buyImbalance,flowSol:m.flowSol,flowWindowSeconds:flowWindow,paperTargetMode:isPaper,targetReference:{pool:m.pool,price:px,depth:m.exitDepth,basis:'TARGET_BIN_SNAPSHOT',observedAt:t,availableAt:t}});
      const targetLiquidity=k=>s.poolBins[k]??(m.pool==="DEMO_POOL"&&m.syntheticFixture===true?80:null);
      const ext=targetLiquidity(id);
      const crossedEligible=[];
      for(let k=Math.min(previous,id)+1;k<Math.max(previous,id);k++){
        crossedBins++;
        const l=targetLiquidity(k);
        if(!Number.isFinite(l)||l<=0){missingCrossedBins++;missingIds.add(k);}
        else crossedEligible.push({bin:k,ext:l});
      }
      if(!(stepVolume>0))continue;
      if(!Number.isFinite(ext)||ext<=0){missingLiquiditySteps++;missingIds.add(id);continue;}
      const fillBins=[...crossedEligible,{bin:id,ext}];
      const baseSide=currOff>=prevOff?"LP_SELL":"LP_BUY";
      let weightedBins;
      if(isPaper&&fillBins.length===1){
        const rawBand=[{bin:id,ext,w:0.50,side:baseSide}];
        const lExt=targetLiquidity(id-1),rExt=targetLiquidity(id+1);
        if(Number.isFinite(lExt)&&lExt>0)rawBand.push({bin:id-1,ext:lExt,w:0.25,side:(id-1)<mid?"LP_BUY":baseSide});
        if(Number.isFinite(rExt)&&rExt>0)rawBand.push({bin:id+1,ext:rExt,w:0.25,side:(id+1)>mid?"LP_SELL":baseSide});
        const wTot=rawBand.reduce((acc,x)=>acc+x.w,0);
        weightedBins=rawBand.map(x=>({bin:x.bin,ext:x.ext,vol:stepVolume*(x.w/wTot),side:x.side}));
      }else{
        const vEach=stepVolume/fillBins.length;
        weightedBins=fillBins.map(x=>({bin:x.bin,ext:x.ext,vol:vEach,side:baseSide}));
      }
      for(let bIdx=0;bIdx<weightedBins.length;bIdx++){
        const fb=weightedBins[bIdx],side=fb.side,bPx=price(c,fb.bin),qty=fb.vol/bPx,fee=qty*c.feeBps/10000*(1-c.protocolShare);
        const ev={type:"SWAP",id:"f"+j+"s"+i+"_"+bIdx,t,bin:fb.bin,side,baseQty:qty,externalLiquiditySol:fb.ext,mmFeeX:side==="LP_BUY"?fee:0,mmFeeY:side==="LP_SELL"?fee*bPx:0};
        if(isPaper&&(fb.vol>0.5*fb.ext||stepSeconds>=180))ev.intraStepChurn=true;
        events.push(ev);
      }
      modeledVolumeSol+=stepVolume;
    }
    return {name:pat.name,weight:pat.weight,events,volumeDiagnostic:{flowWindowSeconds:flowWindow,projectedVolumeSol:stepVolume*c.forecastSteps,modeledVolumeSol,missingLiquiditySteps,crossedBins,missingCrossedBins,missingBinIds:[...missingIds].sort((a,b)=>a-b),fillBasis:'CROSSED_BIN_UNIFORM_PROXY',liquidityBasis:"FROZEN_TARGET_BIN_VALUE_PROXY",calibrated:false}};
  });
}
export {forecast};
