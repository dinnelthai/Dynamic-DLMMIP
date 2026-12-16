import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {IntegerKernel as K} from '../../integer.mjs';
import {Engine} from '../../engine.mjs';
import sdk from '../sdk-runtime.mjs';
import {buildSpotSwapXray,buildLpOpenXray,buildLpCloseXray} from './tx-xray.mjs';
export const Q64=K.Q,BPS_SCALE=10000n,POSITION_RENT_SOL=0.05740608,DEFAULT_COMPUTE_UNITS=220000,DEFAULT_PRIORITY_MICRO_LAMPORTS=25000;
const Q_FLOAT=Number(K.Q),U64_MAX=(1n<<64n)-1n; const KNOWN_QUOTE_MINTS={
  So11111111111111111111111111111111111111112:'SOL', EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v:'USDC', Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB:'USDT'
};
export function resolveQuoteSymbol(mintY,decimalsY=9){
  if(mintY&&KNOWN_QUOTE_MINTS[mintY])return KNOWN_QUOTE_MINTS[mintY]; return decimalsY===6?'USDC':'SOL'; }
export function estimateNetworkFeeSol(computeUnits=DEFAULT_COMPUTE_UNITS,microLamports=DEFAULT_PRIORITY_MICRO_LAMPORTS,extraSigners=0){
  return ((1+extraSigners)*5000+Math.ceil((computeUnits*microLamports)/1e6))/1e9; }
export function q64ToHumanPrice(priceQ64Raw,decimalsX,decimalsY){return (Number(BigInt(priceQ64Raw))/Q_FLOAT)*10**(decimalsX-decimalsY);}
export function binPriceHuman(binId,binStep,decimalsX=6,decimalsY=9){return q64ToHumanPrice(K.qPrice(binId,BigInt(binStep)),decimalsX,decimalsY);}
export function humanToRaw(amount,decimals){
  if(!Number.isFinite(amount)||amount<=0)return 0n;
  if(amount>=1e20)return U64_MAX+1n;
  const [iPart,fPart='']=amount.toFixed(Math.min(18,Math.max(0,decimals))).split('.');
  return BigInt(iPart)*10n**BigInt(decimals)+BigInt(fPart.padEnd(decimals,'0').slice(0,decimals)||'0'); }
export function rawToHuman(rawVal,decimals){
  const n=typeof rawVal==='bigint'?rawVal:BigInt(rawVal||'0'),neg=n<0n,abs=neg?-n:n,base=10n**BigInt(decimals);
  return (neg?-1:1)*(Number(abs/base)+Number(abs%base)/10**decimals); }
const lbPairFeeCache=new Map();let cachedIdlCoder=null;
async function getIdlCoder(idlPath){
  if(!cachedIdlCoder){
    let idlObj=null;
    if(idlPath){try{idlObj=JSON.parse(await readFile(idlPath,'utf8'));}catch(e){if(e?.code!=='ENOENT')throw e;}}
    cachedIdlCoder=new anchor.BorshAccountsCoder(idlObj||sdk.IDL);
  }
  return cachedIdlCoder; }
export function computeEffectiveVolatilityState(parameters={},vParameters={},activeId=0,nowSec=Math.floor(Date.now()/1000)){
  const rawVolAcc=Math.max(0,Number(vParameters.volatility_accumulator??0)||0);
  const rawVolRef=Math.max(0,Number(vParameters.volatility_reference??0)||0);
  const rawIndexRef=Number(vParameters.index_reference??activeId);
  const filterPeriod=Math.max(0,Number(parameters.filter_period??0)||0);
  const decayPeriod=Math.max(0,Number(parameters.decay_period??0)||0);
  const reductionFactor=Math.max(0,Number(parameters.reduction_factor??0)||0);
  const maxVolAcc=Math.max(0,Number(parameters.max_volatility_accumulator??0)||0);
  const clampMax=v=>maxVolAcc>0?Math.min(v,maxVolAcc):v;
  const lastUpdateTs=Number(vParameters.last_update_timestamp?.toString?.()??vParameters.last_update_timestamp??0)||0;
  const fallbackIndexRef=Number.isFinite(rawIndexRef)?rawIndexRef:activeId;
  if(!(lastUpdateTs>0)||!(decayPeriod>0)){
    return {volatilityAccumulator:clampMax(rawVolAcc),volatilityReference:clampMax(rawVolRef),indexReference:fallbackIndexRef};
  }
  const elapsed=Math.max(0,Math.floor(nowSec)-lastUpdateTs);
  if(elapsed<filterPeriod){
    return {volatilityAccumulator:clampMax(rawVolAcc),volatilityReference:clampMax(rawVolRef),indexReference:fallbackIndexRef};
  }
  const volatilityReference=clampMax(elapsed<decayPeriod?Math.floor((rawVolAcc*reductionFactor)/10000):0);
  return {volatilityAccumulator:clampMax(volatilityReference),volatilityReference,indexReference:activeId};
}
export function computeEffectiveVolatilityAccumulator(parameters={},vParameters={},activeId=0,nowSec=Math.floor(Date.now()/1000)){
  return computeEffectiveVolatilityState(parameters,vParameters,activeId,nowSec).volatilityAccumulator;
}
export async function decodeLiveMarketState(stateObj,{rootDir,idlPath}={}){
  const mStream=stateObj?.streams?.market,ev=mStream?.evidence??mStream?.previousEvidence,id=ev?.identity,binsEv=ev?.bins;
  if(!ev||!id||!binsEv||!Array.isArray(binsEv.arrays))return null;
  const decimalsX=id.sides?.[0]?.decimals??6,decimalsY=id.sides?.[1]?.decimals??9,quoteSymbol=resolveQuoteSymbol(id.mintY,decimalsY);
  const tokenProgramX=id.sides?.[0]?.tokenProgram,tokenProgramY=id.sides?.[1]?.tokenProgram;
  const bitmapExtensionExists=binsEv.extension==='PRESENT',bitmapExtensionAddress=binsEv.bitmap??null;
  const binStep=Number(id.binStep),activeId=Number(id.activeId); let feeParams=lbPairFeeCache.get(id.rawHash)??null;
  if(!feeParams&&rootDir&&ev.capture){
    try{
      const accJson=JSON.parse(await readFile(join(resolve(rootDir,ev.capture),'accounts.json'),'utf8')); const firstVal=accJson?.result?.value?.[0];
      if(firstVal?.data?.[0]){
        const pair=(await getIdlCoder(idlPath)).decode('LbPair',Buffer.from(firstVal.data[0],'base64')); const p=pair.parameters??{},vp=pair.v_parameters??{};
        const baseFactor=Number(p.base_factor??10000),baseFeePowerFactor=Number(p.base_fee_power_factor??0);
        const variableFeeControl=Number(p.variable_fee_control??0),rawVolatilityAccumulator=Number(vp.volatility_accumulator??0),protocolShare=Number(p.protocol_share??500);
        const collectFeeMode=Number(p.collect_fee_mode??0),filterPeriod=Number(p.filter_period??0),decayPeriod=Number(p.decay_period??0),reductionFactor=Number(p.reduction_factor??0),maxVolatilityAccumulator=Number(p.max_volatility_accumulator??0);
        const captureSec=Math.floor((mStream.receivedAt??Date.now())/1000);
        const {volatilityAccumulator,volatilityReference,indexReference}=computeEffectiveVolatilityState(p,vp,activeId,captureSec);
        const oracle=pair.oracle?new PublicKey(pair.oracle).toBase58():null;
        const rate=K.feeRate({binStep:BigInt(binStep),baseFactor:BigInt(baseFactor),baseFeePowerFactor:BigInt(baseFeePowerFactor),variableFeeControl:BigInt(variableFeeControl),volatilityAccumulator:BigInt(volatilityAccumulator)});
        const totalFeeBps=Number(rate.total)/1e5,baseFeeBps=Math.min(totalFeeBps,Number(rate.base)/1e5),variableFeeBps=Math.max(0,totalFeeBps-baseFeeBps);
        feeParams={baseFactor,baseFeePowerFactor,variableFeeControl,volatilityAccumulator,rawVolatilityAccumulator,volatilityReference,indexReference,filterPeriod,decayPeriod,reductionFactor,maxVolatilityAccumulator,collectFeeMode,protocolShare,oracle,baseFeeBps,variableFeeBps,totalFeeBps,feeRateRaw:rate.total.toString()};
        lbPairFeeCache.set(id.rawHash,feeParams); if(lbPairFeeCache.size>64)lbPairFeeCache.delete(lbPairFeeCache.keys().next().value); }
    }catch{}
  }
  if(!feeParams){
    const fb=K.feeRate({binStep:BigInt(binStep),baseFactor:10000n,baseFeePowerFactor:0n,variableFeeControl:0n,volatilityAccumulator:0n});
    feeParams={baseFactor:10000,baseFeePowerFactor:0,variableFeeControl:0,volatilityAccumulator:0,protocolShare:500,oracle:null,baseFeeBps:Number(fb.base)/1e5,variableFeeBps:0,totalFeeBps:Number(fb.total)/1e5,feeRateRaw:fb.total.toString()};
  }
  const binMap=new Map();let totalPoolXRaw=0n,totalPoolYRaw=0n; for(const arr of binsEv.arrays){
    for(const b of arr.bins??[]){
      const priceQ64Raw=String(b.priceQ64Raw||K.qPrice(b.binId,BigInt(binStep))),amountXRaw=String(b.amountXRaw||'0'),amountYRaw=String(b.amountYRaw||'0');
      totalPoolXRaw+=BigInt(amountXRaw);totalPoolYRaw+=BigInt(amountYRaw);
      const price=q64ToHumanPrice(priceQ64Raw,decimalsX,decimalsY),xHuman=rawToHuman(amountXRaw,decimalsX),yHuman=rawToHuman(amountYRaw,decimalsY);
      binMap.set(b.binId,{binId:b.binId,priceQ64Raw,price,amountXRaw,amountYRaw,xHuman,yHuman,valueInQuote:yHuman+xHuman*price,liquiditySupplyRaw:String(b.liquiditySupplyRaw||'0'),feeXPerTokenRaw:String(b.feeXPerTokenRaw||'0'),feeYPerTokenRaw:String(b.feeYPerTokenRaw||'0')});
    }
  }
  for(let off=-45;off<=45;off++){
    const bid=activeId+off; if(!binMap.has(bid)){
      const pq=K.qPrice(bid,BigInt(binStep)).toString();
      binMap.set(bid,{binId:bid,priceQ64Raw:pq,price:q64ToHumanPrice(pq,decimalsX,decimalsY),amountXRaw:'0',amountYRaw:'0',xHuman:0,yHuman:0,valueInQuote:0,liquiditySupplyRaw:'0',feeXPerTokenRaw:'0',feeYPerTokenRaw:'0'});
    }
  }
  const activeBin=binMap.get(activeId),exitDepthBins=Math.max(1,Math.round(Math.max(200,Math.min(1000,8*binStep))/Math.max(1,binStep)));
  let exitDepthQuote=0;for(let k=0;k<=exitDepthBins;k++)exitDepthQuote+=binMap.get(activeId-k)?.yHuman??0;
  const histEv=stateObj?.streams?.[`history:${stateObj.pool}`]?.evidence;
  const recentChainTxs=[...(histEv?.headSignatures??[]),...(histEv?.signatures??[]).slice(0,12)]
  .filter((v,i,a)=>v?.signature&&a.findIndex(x=>x?.signature===v.signature)===i).slice(0,12).map(tx=>({signature:tx.signature,slot:tx.slot}));
  const nearbyBins=[];for(let off=-40;off<=40;off++)nearbyBins.push(binMap.get(activeId+off)); return {
    pool:stateObj.pool,sequence:stateObj.sequence??0,slot:ev.slot,rawHash:id.rawHash,receivedAt:mStream.receivedAt??Date.now(),
    mintX:id.mintX,mintY:id.mintY,vaultX:id.vaultX,vaultY:id.vaultY,tokenProgramX,tokenProgramY,bitmapExtensionExists,bitmapExtensionAddress,
    decimalsX,decimalsY,quoteSymbol,binStep,activeId,
    activePrice:activeBin.price,activePriceQ64Raw:activeBin.priceQ64Raw,oracle:feeParams.oracle,feeParams,
    totalPoolX:rawToHuman(totalPoolXRaw,decimalsX),totalPoolY:rawToHuman(totalPoolYRaw,decimalsY),exitDepthQuote,nearbyBins,binMap,recentChainTxs }; }
export function inferInterSlotActivity(prev,curr){
  if(!prev||!curr||prev.pool!==curr.pool||!Number.isFinite(prev.slot)||!Number.isFinite(curr.slot)||curr.slot<=prev.slot)return [];
  const events=[],protoKeep=Math.max(0.5,1-Math.min(0.5,(curr.feeParams?.protocolShare??500)/10000));
  const rateFloat=Math.max((curr.feeParams.totalFeeBps/10000)*protoKeep,0.0001),touchedBins=[]; let accruedFeeXRaw=0n,accruedFeeYRaw=0n;
  for(const [binId,cb] of curr.binMap.entries()){
    const pb=prev.binMap.get(binId);if(!pb)continue;
    const prevSupply=BigInt(pb.liquiditySupplyRaw||'0'),currSupply=BigInt(cb.liquiditySupplyRaw||'0');
    if(prevSupply<=0n||currSupply<=0n)continue;
    const supply=prevSupply<currSupply?prevSupply:currSupply;
    const dGx=BigInt(cb.feeXPerTokenRaw)-BigInt(pb.feeXPerTokenRaw),dGy=BigInt(cb.feeYPerTokenRaw)-BigInt(pb.feeYPerTokenRaw);
    if(dGx>0n){accruedFeeXRaw+=(supply*dGx)>>128n;touchedBins.push(binId);}
    if(dGy>0n){accruedFeeYRaw+=(supply*dGy)>>128n;touchedBins.push(binId);}
  }
  const feeXHuman=rawToHuman(accruedFeeXRaw,curr.decimalsX),feeYHuman=rawToHuman(accruedFeeYRaw,curr.decimalsY),deltaBins=curr.activeId-prev.activeId;
  const uniqTouched=[...new Set(touchedBins)].slice(0,6),onlyYMode=curr.feeParams?.collectFeeMode===1;
  if(onlyYMode&&feeYHuman>0&&feeXHuman<=0&&deltaBins<0){
    events.push({id:`chain-${curr.slot}-sell`,time:curr.receivedAt,slot:curr.slot,side:'SELL',price:curr.activePrice,volumeQuote:feeYHuman/rateFloat,feeQuote:feeYHuman,deltaBins,touchedBins:uniqTouched,source:'ONCHAIN_FEE_ACCUMULATOR'});
    return events;
  }
  if(onlyYMode&&feeYHuman>0&&feeXHuman<=0&&deltaBins===0){
    const prevActive=prev.binMap?.get(curr.activeId),currActive=curr.binMap?.get(curr.activeId);
    const dX=BigInt(currActive?.amountXRaw||'0')-BigInt(prevActive?.amountXRaw||'0');
    const dY=BigInt(currActive?.amountYRaw||'0')-BigInt(prevActive?.amountYRaw||'0');
    if(prevActive&&currActive&&dX>0n&&dY<0n){
      events.push({id:`chain-${curr.slot}-sell`,time:curr.receivedAt,slot:curr.slot,side:'SELL',price:curr.activePrice,volumeQuote:feeYHuman/rateFloat,feeQuote:feeYHuman,deltaBins,touchedBins:uniqTouched,source:'ONCHAIN_FEE_ACCUMULATOR'});
    }else if(prevActive&&currActive&&dX<0n&&dY>0n){
      events.push({id:`chain-${curr.slot}-buy`,time:curr.receivedAt,slot:curr.slot,side:'BUY',price:curr.activePrice,volumeQuote:feeYHuman/rateFloat,feeQuote:feeYHuman,deltaBins,touchedBins:uniqTouched,source:'ONCHAIN_FEE_ACCUMULATOR'});
    }
    return events;
  }
  if(feeYHuman>0||deltaBins>0)events.push({id:`chain-${curr.slot}-buy`,time:curr.receivedAt,slot:curr.slot,side:'BUY',price:curr.activePrice,volumeQuote:feeYHuman>0?feeYHuman/rateFloat:Math.abs(deltaBins)*0.05,feeQuote:feeYHuman,deltaBins,touchedBins:uniqTouched,source:feeYHuman>0?'ONCHAIN_FEE_ACCUMULATOR':'ACTIVE_BIN_SHIFT'});
  if(feeXHuman>0||deltaBins<0)events.push({id:`chain-${curr.slot}-sell`,time:curr.receivedAt,slot:curr.slot,side:'SELL',price:curr.activePrice,volumeQuote:feeXHuman>0?(feeXHuman*curr.activePrice)/rateFloat:Math.abs(deltaBins)*0.05,feeX:feeXHuman,deltaBins,touchedBins:uniqTouched,source:feeXHuman>0?'ONCHAIN_FEE_ACCUMULATOR':'ACTIVE_BIN_SHIFT'});
  return events; }
export function quoteSpotSwap(market,{side='BUY',amountIn=0,slippageBps=50,walletAddress=null}){
  const buy=side==='BUY',swapForY=!buy,inDec=buy?market.decimalsY:market.decimalsX,outDec=buy?market.decimalsX:market.decimalsY;
  const rawInTotal=humanToRaw(Number(amountIn),inDec); if(rawInTotal<=0n||rawInTotal>U64_MAX)return {feasible:false,reason:'请输入有效的交易数量',sweptBins:[]};
  const baseVa=Math.max(0,Number(market.feeParams.volatilityAccumulator??0)||0);
  const volRef=Math.max(0,Number(market.feeParams.volatilityReference??baseVa)||0);
  const indexRef=Number(market.feeParams.indexReference??market.activeId);
  const maxVolAcc=Math.max(0,Number(market.feeParams.maxVolatilityAccumulator??0)||0);
  const onlyYOutFee=swapForY&&Number(market.feeParams?.collectFeeMode??0)===1;
  const txFeeBpsX=Math.max(0,Math.min(10000,Math.round(Number(market.transferFeeBpsX)||0)));
  const poolInTarget=(!buy&&txFeeBpsX>0)?(rawInTotal*BigInt(10000-txFeeBpsX))/10000n:rawInTotal;
  if(poolInTarget<=0n)return {feasible:false,reason:'扣除 Token-2022 转账税后有效输入为零',sweptBins:[]};
  const baseParams={binStep:BigInt(market.binStep),baseFactor:BigInt(market.feeParams.baseFactor),baseFeePowerFactor:BigInt(market.feeParams.baseFeePowerFactor),variableFeeControl:BigInt(market.feeParams.variableFeeControl),protocolShare:BigInt(market.feeParams.protocolShare)};
  const sortedIds=[...market.binMap.keys()].filter(id=>buy?id>=market.activeId:id<=market.activeId).sort((a,b)=>buy?a-b:b-a);
  let remaining=poolInTarget,totalPoolInUsed=0n,totalPoolOut=0n,totalFeeIn=0n,totalFeeOutY=0n,lastFeeBps=market.feeParams.totalFeeBps;
  const sweptBins=[]; for(const binId of sortedIds){
    if(remaining<=0n)break; const b=market.binMap.get(binId),capRaw=BigInt(buy?b.amountXRaw:b.amountYRaw); if(capRaw<=0n)continue;
    let stepVa=binId===market.activeId?baseVa:Math.max(baseVa,volRef+Math.abs(indexRef-binId)*10000);
    if(maxVolAcc>0)stepVa=Math.min(stepVa,maxVolAcc);
    const stepParams={...baseParams,volatilityAccumulator:BigInt(Math.min(0xffffffff,Math.round(stepVa)))};
    lastFeeBps=Number(K.feeRate(stepParams).total)/1e5;
    if(onlyYOutFee){
      const pQ64=BigInt(b.priceQ64Raw),rate=K.feeRate(stepParams).total;
      let outGross=(remaining*pQ64)>>64n,inUsed=remaining;
      if(outGross>=capRaw){
        outGross=capRaw;
        inUsed=K.mulDiv(capRaw,K.Q,pQ64,true);
        if(inUsed>remaining){inUsed=remaining;outGross=(inUsed*pQ64)>>64n;}
      }
      if(outGross>0n&&inUsed>0n){
        const {net:netOut,fee:feeY}=K.exclude(outGross,rate);
        if(netOut>0n){
          totalPoolInUsed+=inUsed;totalPoolOut+=netOut;totalFeeOutY+=feeY;remaining-=inUsed;
          sweptBins.push({binId,price:b.price,inHuman:rawToHuman(inUsed,inDec),outHuman:rawToHuman(netOut,outDec),feeHuman:rawToHuman(feeY,outDec),fillRatio:Math.min(1,Number(outGross)/Math.max(1,Number(capRaw)))});
        }else break;
      }else break;
    }else{
      const q=K.quoteMMExactIn({priceQ64:b.priceQ64Raw,amountX:b.amountXRaw,amountY:b.amountYRaw,supportLimitOrder:false,feeOnInput:true,tokenExtensions:false},remaining,swapForY,stepParams);
      if(q.amountOut>0n&&q.amountIn>0n){
        totalPoolInUsed+=q.amountIn;totalPoolOut+=q.amountOut;totalFeeIn+=q.fee;remaining=q.remaining;
        sweptBins.push({binId,price:b.price,inHuman:rawToHuman(q.amountIn,inDec),outHuman:rawToHuman(q.amountOut,outDec),feeHuman:rawToHuman(q.fee,inDec),fillRatio:Math.min(1,Number(q.amountOut)/Math.max(1,Number(capRaw)))});
      }else break;
    }
  }
  if(totalPoolOut<=0n||totalPoolInUsed<=0n)return {feasible:false,reason:buy?'当前池子上方卖盘(Ask)流动性不足':'当前池子下方买盘(Bid)流动性不足',sweptBins:[]};
  let walletInUsed=totalPoolInUsed,txFeeXRaw=0n,netOutRaw=totalPoolOut;
  if(!buy&&txFeeBpsX>0){
    walletInUsed=remaining===0n?rawInTotal:K.mulDiv(totalPoolInUsed,10000n,BigInt(10000-txFeeBpsX),true);
    if(walletInUsed>rawInTotal)walletInUsed=rawInTotal;
    txFeeXRaw=walletInUsed>totalPoolInUsed?walletInUsed-totalPoolInUsed:0n;
  }else if(buy&&txFeeBpsX>0){
    txFeeXRaw=(totalPoolOut*BigInt(txFeeBpsX))/10000n;
    netOutRaw=totalPoolOut-txFeeXRaw;
    if(netOutRaw<=0n)return {feasible:false,reason:'扣除 Token-2022 转账税后输出为零',sweptBins:[]};
  }
  const unfilledRaw=rawInTotal>walletInUsed?rawInTotal-walletInUsed:0n;
  const inUsedHuman=rawToHuman(walletInUsed,inDec),outHuman=rawToHuman(netOutRaw,outDec),grossOutHuman=rawToHuman(totalPoolOut,outDec),unfilledHuman=rawToHuman(unfilledRaw,inDec);
  const feeInHuman=rawToHuman(totalFeeIn,inDec),feeOutYHuman=rawToHuman(totalFeeOutY,outDec),txFeeXHuman=rawToHuman(txFeeXRaw,market.decimalsX);
  const feeInQuote=(buy?feeInHuman:feeInHuman*market.activePrice)+feeOutYHuman+txFeeXHuman*market.activePrice,spotPrice=market.activePrice;
  const execPrice=buy?inUsedHuman/outHuman:outHuman/inUsedHuman;
  const pureInHuman=Math.max(1e-12,rawToHuman(totalPoolInUsed,inDec)-feeInHuman),pureOutHuman=Math.max(1e-12,buy?grossOutHuman:(grossOutHuman+feeOutYHuman));
  const pureExecPrice=buy?pureInHuman/pureOutHuman:pureOutHuman/pureInHuman;
  const priceImpactBps=Math.max(0,(buy?(pureExecPrice-spotPrice)/spotPrice:(spotPrice-pureExecPrice)/spotPrice)*10000);
  const totalExecutionCostBps=Math.max(0,(buy?(execPrice-spotPrice)/spotPrice:(spotPrice-execPrice)/spotPrice)*10000);
  const safeSlippage=Math.max(1,Math.min(5000,Math.round(Number(slippageBps)||50))),minOutRaw=(netOutRaw*BigInt(10000-safeSlippage))/10000n;
  const xray=buildSpotSwapXray({market,walletAddress,side,amountInRaw:walletInUsed.toString(),minAmountOutRaw:minOutRaw.toString(),sweptBins,slippageBps:safeSlippage});
  return {
    feasible:true,partialFill:unfilledRaw>0n,side,requestedIn:Number(amountIn),amountInUsed:inUsedHuman,unfilledIn:unfilledHuman,
    amountOut:outHuman,minAmountOut:rawToHuman(minOutRaw,outDec),amountInRaw:walletInUsed.toString(),amountOutRaw:netOutRaw.toString(),minAmountOutRaw:minOutRaw.toString(),
    spotPrice,executionPrice:execPrice,priceImpactBps,totalExecutionCostBps,feeInHuman:feeInHuman+(buy?0:txFeeXHuman),feeInQuote,dynamicFeeBps:lastFeeBps,
    binsCrossed:sweptBins.length,endBinId:sweptBins[sweptBins.length-1]?.binId??market.activeId,sweptBins,xray }; }
export function quoteLpDeposit(market,{lowerBinId,upperBinId,shape='curve',solAmount=0,tokenAmount=0,autoBalance=true,slippageBps=100,walletAddress=null,maxBinSharePct=null,binWeights=null}){
  const lo=Math.trunc(Number(lowerBinId)),hi=Math.trunc(Number(upperBinId));
  if(!Number.isInteger(lo)||!Number.isInteger(hi)||hi<lo||hi-lo>69)return {feasible:false,reason:'单个 DLMM 仓位区间宽度需在 1–70 个 Bin 以内',bins:[]};
  let budgetY=Number(solAmount)||0,budgetX=Math.max(0,Number(tokenAmount)||0);
  if(budgetY<=0&&budgetX<=0)return {feasible:false,reason:'请输入拟投入的虚拟本金数量',bins:[]};
  const strictBidIds=[],strictAskIds=[];
  for(let id=lo;id<=hi;id++){if(id<market.activeId)strictBidIds.push(id);else if(id>market.activeId)strictAskIds.push(id);}
  const hasActive=lo<=market.activeId&&market.activeId<=hi;
  const actBin=hasActive?market.binMap.get(market.activeId):null;
  const actExtY=actBin?.yHuman??0,actExtXVal=(actBin?.xHuman??0)*(actBin?.price??market.activePrice),actExtTot=actExtY+actExtXVal;
  const activeYFrac=actExtTot>1e-12?Math.max(0,Math.min(1,actExtY/actExtTot)):0.5;
  const capShareFrac=Number.isFinite(maxBinSharePct)&&maxBinSharePct>0&&maxBinSharePct<100?Math.min(0.95,(maxBinSharePct*0.98)/100):null;
  const capRatio=capShareFrac!=null?capShareFrac/(1-capShareFrac):null;
  const binCapSol=id=>{
    if(capRatio==null)return Infinity;
    const pb=market.binMap.get(id);
    if(!pb||BigInt(pb.liquiditySupplyRaw||'0')<=0n||!(pb.valueInQuote>0))return 0;
    return Math.max(0,(pb.valueInQuote||0)*capRatio);
  };
  const activeCap=hasActive?binCapSol(market.activeId):0;
  let autoSwapQuote=null; if(autoBalance&&market.activePrice>0){
    const totalNotionalSol=budgetY+budgetX*market.activePrice; if(totalNotionalSol<=0)return {feasible:false,reason:'可用净本金不足以配平建仓',bins:[]};
    const bidLenEff=strictBidIds.length+(hasActive?activeYFrac:0),askLenEff=strictAskIds.length+(hasActive?(1-activeYFrac):0);
    const targetAskRatio=askLenEff<=0?0:bidLenEff<=0?1:askLenEff/(bidLenEff+askLenEff);
    const askCapTotal=capRatio!=null?(strictAskIds.reduce((s,id)=>s+binCapSol(id),0)+(hasActive?activeCap*(1-activeYFrac):0)):Infinity;
    const bidCapTotal=capRatio!=null?(strictBidIds.reduce((s,id)=>s+binCapSol(id),0)+(hasActive?activeCap*activeYFrac:0)):Infinity;
    if(capRatio!=null&&askCapTotal<=1e-9&&bidCapTotal<=1e-9)return {feasible:false,reason:'目标区间缺乏外部流动性支撑',bins:[]};
    const deployCapSol=capRatio!=null?Math.min(totalNotionalSol,bidCapTotal+askCapTotal):totalNotionalSol;
    const desiredAskSol=Math.min(deployCapSol*targetAskRatio,askCapTotal);
    const deltaTokenValSol=desiredAskSol-budgetX*market.activePrice; if(deltaTokenValSol>0.015&&budgetY>0.01&&askLenEff>0){
      const sq=quoteSpotSwap(market,{side:'BUY',amountIn:Math.min(budgetY*0.96,deltaTokenValSol),slippageBps});
      if(sq.feasible&&sq.amountOut>0){autoSwapQuote=sq;budgetY=Math.max(0,budgetY-sq.amountInUsed);budgetX+=sq.amountOut;}
    }else if(deltaTokenValSol < -0.015&&budgetX>0){
      const sellValSol=Math.max(-deltaTokenValSol,budgetY<0?-budgetY+0.005:0);
      const sq=quoteSpotSwap(market,{side:'SELL',amountIn:Math.min(budgetX,sellValSol/market.activePrice),slippageBps});
      if(sq.feasible&&sq.amountOut>0){autoSwapQuote=sq;budgetX=Math.max(0,budgetX-sq.amountInUsed);budgetY+=sq.amountOut;}
    }
  }
  budgetY=Math.max(0,budgetY);
  const fallbackShapeKey=['spot','curve','bid_ask','hybrid'].includes(shape)?shape:'curve';
  const shapeKey=binWeights?(shape==='waterfill'?'waterfill':(['spot','curve','bid_ask','hybrid'].includes(shape)?shape:'custom')):fallbackShapeKey;
  const bidIds=hasActive?[market.activeId,...strictBidIds]:strictBidIds,askIds=hasActive?[market.activeId,...strictAskIds]:strictAskIds;
  const bidOrdered=[...bidIds].sort((a,b)=>b-a),askOrdered=[...askIds].sort((a,b)=>a-b);
  const resolveSideWeights=ids=>{
    if(!ids.length)return [];
    if(binWeights){
      let custom=null;
      if(binWeights instanceof Map){
        custom=ids.map(id=>Math.max(0,Number(binWeights.get(id)??binWeights.get(String(id)))||0));
      }else if(Array.isArray(binWeights)){
        custom=ids.map(id=>Math.max(0,Number(binWeights[id-lo])||0));
      }else if(typeof binWeights==='object'){
        custom=ids.map(id=>Math.max(0,Number(binWeights[id]??binWeights[String(id)])||0));
      }
      if(custom){
        const sumC=custom.reduce((a,b)=>a+b,0);
        if(sumC>1e-12)return custom.map(w=>w/sumC);
      }
    }
    return Engine.weights(ids.length,fallbackShapeKey,0.5,0);
  };
  const rawBidW=resolveSideWeights(bidOrdered),rawAskW=resolveSideWeights(askOrdered);
  const normWeights=(ids,ws)=>{
    if(capRatio==null||!ids.length)return ws;
    const masked=ids.map((id,i)=>binCapSol(id)>1e-12?ws[i]:0),sumM=masked.reduce((a,b)=>a+b,0);
    return sumM>1e-12?masked.map(w=>w/sumM):ws;
  };
  const bidWeights=normWeights(bidOrdered,rawBidW),askWeights=normWeights(askOrdered,rawAskW);
  const allocMap=new Map();for(let id=lo;id<=hi;id++)allocMap.set(id,{binId:id,xHuman:0,yHuman:0});
  bidOrdered.forEach((id,idx)=>{allocMap.get(id).yHuman+=budgetY*bidWeights[idx];});
  askOrdered.forEach((id,idx)=>{allocMap.get(id).xHuman+=budgetX*askWeights[idx];});
  if(hasActive&&budgetY>0&&budgetX>0&&activeYFrac>0&&activeYFrac<1){
    const actItem=allocMap.get(market.activeId),actPx=actBin?.price||market.activePrice;
    const curActVal=actItem.yHuman+actItem.xHuman*actPx;
    if(curActVal>1e-12&&actPx>0){
      const kMax=Math.min(curActVal,budgetY/activeYFrac,(budgetX*actPx)/(1-activeYFrac),capRatio!=null?activeCap:Infinity);
      const targetY=kMax*activeYFrac,targetX=(kMax*(1-activeYFrac))/actPx;
      const dY=actItem.yHuman-targetY,dX=actItem.xHuman-targetX;
      actItem.yHuman=targetY;actItem.xHuman=targetX;
      if(Math.abs(dY)>1e-12&&strictBidIds.length){
        const remCands=strictBidIds.filter(id=>capRatio==null||binCapSol(id)>1e-12);
        if(remCands.length){const add=dY/remCands.length;for(const id of remCands)allocMap.get(id).yHuman=Math.max(0,allocMap.get(id).yHuman+add);}
      }
      if(Math.abs(dX)>1e-12&&strictAskIds.length){
        const remCands=strictAskIds.filter(id=>capRatio==null||binCapSol(id)>1e-12);
        if(remCands.length){const add=dX/remCands.length;for(const id of remCands)allocMap.get(id).xHuman=Math.max(0,allocMap.get(id).xHuman+add);}
      }
    }
  }
  if(capRatio!=null){
    let excessY=0,excessX=0;
    const capByBin=new Map(),pxByBin=new Map();
    for(let id=lo;id<=hi;id++){
      const item=allocMap.get(id),pb=market.binMap.get(id),px=pb?.price??q64ToHumanPrice(K.qPrice(id,BigInt(market.binStep)).toString(),market.decimalsX,market.decimalsY);
      const cap=binCapSol(id); capByBin.set(id,cap); pxByBin.set(id,px);
      const curVal=item.yHuman+item.xHuman*px;
      if(Number.isFinite(cap)&&curVal>cap+1e-12){
        const sc=cap/curVal,ny=item.yHuman*sc,nx=item.xHuman*sc;
        excessY+=Math.max(0,item.yHuman-ny); excessX+=Math.max(0,item.xHuman-nx);
        item.yHuman=ny; item.xHuman=nx;
      }
    }
    const headroomOf=id=>{
      const cap=capByBin.get(id),item=allocMap.get(id),px=pxByBin.get(id);
      if(!Number.isFinite(cap)||cap<=0)return 0;
      return Math.max(0,cap-(item.yHuman+item.xHuman*px));
    };
    if(excessY>1e-9&&bidOrdered.length){
      for(let pass=0;pass<4&&excessY>1e-9;pass++){
        const cands=bidOrdered.filter(id=>headroomOf(id)>1e-9); if(!cands.length)break;
        const capSum=cands.reduce((s,id)=>s+headroomOf(id),0); if(!(capSum>1e-9))break;
        let used=0;
        for(const id of cands){
          const h=headroomOf(id),add=Math.min(h,excessY*(h/capSum));
          if(add>1e-12){allocMap.get(id).yHuman+=add;used+=add;}
        }
        if(used<=1e-12)break;
        excessY=Math.max(0,excessY-used);
      }
    }
    if(excessX>1e-9&&askOrdered.length){
      for(let pass=0;pass<4&&excessX>1e-9;pass++){
        const cands=askOrdered.filter(id=>pxByBin.get(id)>0&&headroomOf(id)>1e-9); if(!cands.length)break;
        const capXSum=cands.reduce((s,id)=>s+headroomOf(id)/pxByBin.get(id),0); if(!(capXSum>1e-12))break;
        let used=0;
        for(const id of cands){
          const hX=headroomOf(id)/pxByBin.get(id),addX=Math.min(hX,excessX*(hX/capXSum));
          if(addX>1e-12){allocMap.get(id).xHuman+=addX;used+=addX;}
        }
        if(used<=1e-12)break;
        excessX=Math.max(0,excessX-used);
      }
    }
  }
  const rows=[];let totalXRaw=0n,totalYRaw=0n; for(let id=lo;id<=hi;id++){
    const item=allocMap.get(id),dxRaw=humanToRaw(item.xHuman,market.decimalsX),dyRaw=humanToRaw(item.yHuman,market.decimalsY);
    if(dxRaw<=0n&&dyRaw<=0n)continue; totalXRaw+=dxRaw;totalYRaw+=dyRaw; const pqStr=K.qPrice(id,BigInt(market.binStep)).toString();
    const poolBin=market.binMap.get(id)??{binId:id,priceQ64Raw:pqStr,price:q64ToHumanPrice(pqStr,market.decimalsX,market.decimalsY),amountXRaw:'0',amountYRaw:'0',liquiditySupplyRaw:'0',feeXPerTokenRaw:'0',feeYPerTokenRaw:'0',valueInQuote:0};
    const extSupply=BigInt(poolBin.liquiditySupplyRaw||'0'),extX=BigInt(poolBin.amountXRaw||'0'),extY=BigInt(poolBin.amountYRaw||'0'),priceQ64=BigInt(poolBin.priceQ64Raw);
    const depositValQ64=dyRaw*K.Q+dxRaw*priceQ64,extValQ64=extY*K.Q+extX*priceQ64; let shareRaw=0n,poolSharePct=100;
    if(extSupply>0n&&extValQ64>0n){shareRaw=(extSupply*depositValQ64)/extValQ64;poolSharePct=(Number(shareRaw)/Number(extSupply+shareRaw))*100;}
    const xH=rawToHuman(dxRaw,market.decimalsX),yH=rawToHuman(dyRaw,market.decimalsY);
    rows.push({binId:id,price:poolBin.price,priceQ64Raw:poolBin.priceQ64Raw,amountXRaw:dxRaw.toString(),amountYRaw:dyRaw.toString(),xHuman:xH,yHuman:yH,valueInQuote:yH+xH*poolBin.price,shareRaw:shareRaw.toString(),lastExtSupplyRaw:extSupply.toString(),virtualLiquidityQ64:depositValQ64.toString(),checkpointFeeXRaw:poolBin.feeXPerTokenRaw,checkpointFeeYRaw:poolBin.feeYPerTokenRaw,lastActiveSide:id<market.activeId?'BID':id>market.activeId?'ASK':'ACTIVE',poolSharePct:Math.min(100,poolSharePct)});
  }
  if(!rows.length)return {feasible:false,reason:'所选方向与区间无法分配有效流动性',bins:[]};
  const deployedX=rawToHuman(totalXRaw,market.decimalsX),deployedY=rawToHuman(totalYRaw,market.decimalsY),deployedValueQuote=deployedY+deployedX*market.activePrice;
  const xray=buildLpOpenXray({market,walletAddress,lowerBinId:rows[0].binId,upperBinId:rows[rows.length-1].binId,amountXRaw:totalXRaw.toString(),amountYRaw:totalYRaw.toString(),binRows:rows,slippageBps});
  return {
    feasible:true,shape:shapeKey,lowerBinId:rows[0].binId,upperBinId:rows[rows.length-1].binId,binCount:rows.length,
    deployedX,deployedY,deployedValueQuote,amountXRaw:totalXRaw.toString(),amountYRaw:totalYRaw.toString(),
    autoSwapQuote:autoSwapQuote?{side:autoSwapQuote.side,swappedSol:autoSwapQuote.side==='BUY'?autoSwapQuote.amountInUsed:0,swappedToken:autoSwapQuote.side==='SELL'?autoSwapQuote.amountInUsed:0,receivedToken:autoSwapQuote.side==='BUY'?autoSwapQuote.amountOut:0,receivedSol:autoSwapQuote.side==='SELL'?autoSwapQuote.amountOut:0,feeInQuote:autoSwapQuote.feeInQuote,priceImpactBps:autoSwapQuote.priceImpactBps,totalExecutionCostBps:autoSwapQuote.totalExecutionCostBps,xray:autoSwapQuote.xray}:null,
    bins:rows,xray }; }
export function quoteLpWithdraw(market,pos,fraction=1){
  const frac=Math.max(0,Math.min(1,Number(fraction)||0));
  return {withdrawX:(pos?.currentX||0)*frac+(pos?.unclaimedFeeX||0),withdrawY:(pos?.currentY||0)*frac+(pos?.unclaimedFeeY||0)}; }
function gasInQuote(market,gasSol){
  if(!Number.isFinite(gasSol)||gasSol<=0)return 0; if(!market||market.quoteSymbol==='SOL')return gasSol;
  const solQuote=market.mintX==='So11111111111111111111111111111111111111112'&&market.activePrice>0?market.activePrice:(market.solUsdPrice||180);
  return gasSol*solQuote; }
export function createCockpitSession({initialQuoteCapital=10,walletAddress=null}={}){
  let pool=null,openingPrice=null,initialCapital=initialQuoteCapital,prevMarket=null,aiSession=null,aiTickSeq=0,lastAiTimeSec=-1;
  let wallet={quote:initialQuoteCapital,base:0,avgEntryPrice:0,realizedPnlQuote:0,totalFeesPaidQuote:0};
  let lpPositions=[],receipts=[],passiveFills=[],liveTape=[],equityCurve=[];
  let aiLatest={regime:'WARMING_UP',action:'WAIT',reason:'正在收集连续链上快照以激活 6 层因果状态识别…',feasibleCount:0,totalCandidates:0,recommendedRange:null,navQuote:initialQuoteCapital,alphaVsHodl:0,positionOpen:false};
  function reset(market,nextCapital=initialQuoteCapital){
    initialCapital=Math.max(0.1,Number(nextCapital)||10);pool=market?.pool??null;openingPrice=market?.activePrice??null;
    wallet={quote:initialCapital,base:0,avgEntryPrice:0,realizedPnlQuote:0,totalFeesPaidQuote:0};
    lpPositions=[];receipts=[];passiveFills=[];equityCurve=[];prevMarket=null;aiSession=null;aiTickSeq=0;lastAiTimeSec=-1;
    aiLatest={regime:'WARMING_UP',action:'WAIT',reason:'等待首个链上价格步进激活 6 层模型…',feasibleCount:0,totalCandidates:0,recommendedRange:null,navQuote:initialCapital,alphaVsHodl:0,positionOpen:false};
    if(market)onMarketSnapshot(market); }
  function stepAiEngine(market,interSlotEvents){
    try{
      const anchorPrice=10**(market.decimalsX-market.decimalsY); if(!aiSession){
        const req={entry:'sol',pool:market.pool,meme:0,sol:initialCapital,initialPrice:openingPrice||market.activePrice,goal:'balanced',horizonSeconds:3600,allowDispose:false};
        const riskCfg={binStepBps:market.binStep,anchorPrice,referencePrice:market.activePrice,feeBps:Math.max(1,Math.min(9999,Math.round(market.feeParams.totalFeeBps))),maxLossSol:initialCapital*0.25,minSolReserve:Math.min(0.05,initialCapital*0.02),maxInventoryRatio:0.75,maxInventoryTokens:Math.max(100,(initialCapital/Math.max(1e-12,market.activePrice))*4),minDepthSol:Math.min(2,Math.max(0.1,market.exitDepthQuote*0.5)),executionDelaySeconds:0};
        aiSession=Engine.createSession(req,riskCfg,'adaptive',{streaming:true}); }
      const rawSec=Math.floor((market.receivedAt||Date.now())/1000),tSec=rawSec>lastAiTimeSec?rawSec:lastAiTimeSec+1; lastAiTimeSec=tSec;aiTickSeq++;
      const poolBinsRows=[]; for(const b of market.nearbyBins)if(b.valueInQuote>1e-8)poolBinsRows.push({id:b.binId,externalLiquiditySol:b.valueInQuote});
      if(poolBinsRows.length)aiSession.push({type:'POOL_STATE',id:`cp-ps-${market.slot}-${aiTickSeq}`,t:tSec,bins:poolBinsRows});
      const recentQuoteVol=interSlotEvents.reduce((s,e)=>s+(e.volumeQuote||0),0); aiSession.push({
        type:'MARKET',id:`cp-m-${market.slot}-${aiTickSeq}`,t:tSec,pool:market.pool,references:[],
        targetReference:{pool:market.pool,price:market.activePrice,depth:Math.max(0.5,market.exitDepthQuote),basis:'TARGET_BIN_SNAPSHOT',observedAt:tSec,availableAt:tSec},
        paperTargetMode:true,exitDepth:Math.max(0.5,market.exitDepthQuote),tokenSafe:true,holderShare:0.2,holderOutflow:0,buyImbalance:0,
        flowSol:Math.max(1.5,recentQuoteVol),flowWindowSeconds:60 }); interSlotEvents.forEach((sw,idx)=>{
        const px=Math.max(1e-12,market.activePrice),baseQty=Math.max(1e-8,(sw.volumeQuote||0.01)/px),isBuy=sw.side==='BUY';
        const mmFee=(baseQty*(market.feeParams.totalFeeBps/10000))*(1-(market.feeParams.protocolShare||500)/10000);
        const activeExt=Math.max(0.01,market.binMap.get(market.activeId)?.valueInQuote||1);
        aiSession.push({type:'SWAP',id:`cp-sw-${market.slot}-${aiTickSeq}-${idx}`,t:tSec,bin:market.activeId,side:isBuy?'LP_SELL':'LP_BUY',baseQty,externalLiquiditySol:activeExt,mmFeeX:isBuy?0:mmFee,mmFeeY:isBuy?mmFee*px:0});
      }); const analysis=aiSession.analyze(),snap=aiSession.snapshot(false);
      const aiNav=Number.isFinite(snap?.report?.nav)?snap.report.nav:initialCapital,sel=analysis?.selected;
      const ids=sel?.allocation?.length?sel.allocation.map(b=>b.id):null;
      const recRange=ids?{lowerBinId:Math.min(...ids),upperBinId:Math.max(...ids),shape:sel.action?.spec?.shape??'curve'}:{lowerBinId:market.activeId-6,upperBinId:market.activeId+6,shape:'curve'};
      aiLatest={
        regime:analysis?.regime??'HEALTHY_RANGE',action:analysis?.action?.type??'HOLD',actionLabel:analysis?.action?.label??analysis?.action?.type??'HOLD',
        reason:analysis?.reason??'常态监控中',feasibleCount:(analysis?.candidates??[]).filter(c=>c.feasible).length,totalCandidates:(analysis?.candidates??[]).length,
        recommendedRange:recRange,navQuote:aiNav,alphaVsHodl:aiNav-initialCapital,positionOpen:(snap?.state?.bins?.length??0)>0,
        topCandidates:(analysis?.candidates??[]).filter(c=>c.feasible).sort((a,b)=>(b.utility??-Infinity)-(a.utility??-Infinity)).slice(0,5).map(c=>({label:c.action?.label||c.action?.type,utility:c.utility,expectedFee:c.expectedFee,cvar:c.cvar}))
      }; }catch{
      aiLatest={...aiLatest,recommendedRange:{lowerBinId:market.activeId-6,upperBinId:market.activeId+6,shape:'curve'}}; }
  }
  function settleLpPositions(market){
    for(const pos of lpPositions){
      if(pos.status!=='OPEN')continue; let curX=0,curY=0; for(const b of pos.bins){
        const mb=market.binMap.get(b.binId),priceQ64=BigInt(b.priceQ64Raw||mb?.priceQ64Raw||K.Q);
        const liqQ64=BigInt(b.virtualLiquidityQ64||'0'),extSupply=mb?BigInt(mb.liquiditySupplyRaw||'0'):0n;
        const extValQ64=mb?BigInt(mb.amountYRaw||'0')*K.Q+BigInt(mb.amountXRaw||'0')*priceQ64:0n;
        let share=BigInt(b.shareRaw||'0');
        if(share===0n&&liqQ64>0n&&extSupply>0n&&extValQ64>0n){share=(extSupply*liqQ64)/extValQ64;b.shareRaw=share.toString();}
        if(liqQ64>0n&&priceQ64>0n){
          if(b.binId<market.activeId){b.currentX=0;b.currentY=rawToHuman(liqQ64/K.Q,market.decimalsY);}
          else if(b.binId>market.activeId){b.currentY=0;b.currentX=rawToHuman(liqQ64/priceQ64,market.decimalsX);}
          else{
            const yValQ64=extValQ64>0n?(liqQ64*(BigInt(mb.amountYRaw||'0')*K.Q))/extValQ64:liqQ64/2n;
            b.currentY=rawToHuman(yValQ64/K.Q,market.decimalsY);b.currentX=rawToHuman((liqQ64-yValQ64)/priceQ64,market.decimalsX); }
        }
        if(mb&&extSupply===0n){
          b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
          b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
          b.lastExtSupplyRaw='0';
        }else if(share>0n&&mb&&extSupply>0n){
          const prevExtSupply=BigInt(b.lastExtSupplyRaw||'0');
          if(prevExtSupply===0n&&b.lastExtSupplyRaw==='0'){
            b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
            b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
            b.lastExtSupplyRaw=extSupply.toString();
          }else{
            const effExtSupply=prevExtSupply>0n&&prevExtSupply<extSupply?prevExtSupply:extSupply;
            const totalSupply=effExtSupply+share;
            const binValQuote=(b.currentY||0)+(b.currentX||0)*market.activePrice;
            const maxTickFeeQuote=Math.max(0.05*Math.max(0.01,binValQuote),0.005);
            const dGx=BigInt(mb.feeXPerTokenRaw)-BigInt(b.checkpointFeeXRaw),dGy=BigInt(mb.feeYPerTokenRaw)-BigInt(b.checkpointFeeYRaw);
            if(dGx>0n){const rawFx=(effExtSupply*dGx*share)/(totalSupply<<128n),addFx=rawToHuman(rawFx,market.decimalsX);if(rawFx>0n&&addFx>0){const rawFeeQuote=addFx*market.activePrice,addFeeQuote=Math.min(rawFeeQuote,maxTickFeeQuote),cappedFx=rawFeeQuote>0?addFx*(addFeeQuote/rawFeeQuote):0;pos.unclaimedFeeX+=cappedFx;b.checkpointFeeXRaw=mb.feeXPerTokenRaw;}}
            if(dGy>0n){const rawFy=(effExtSupply*dGy*share)/(totalSupply<<128n),addFy=rawToHuman(rawFy,market.decimalsY);if(rawFy>0n&&addFy>0){const addFeeQuote=Math.min(addFy,maxTickFeeQuote);pos.unclaimedFeeY+=addFeeQuote;b.checkpointFeeYRaw=mb.feeYPerTokenRaw;}}
            b.lastExtSupplyRaw=extSupply.toString();
          }
        }
        const nowSide=b.binId<market.activeId?'BID':b.binId>market.activeId?'ASK':'ACTIVE'; if(b.lastActiveSide&&b.lastActiveSide!==nowSide){
          const binNotional=b.currentY+b.currentX*market.activePrice;
          passiveFills.unshift({id:`fill-${market.slot}-${pos.id.slice(0,6)}-${b.binId}`,time:market.receivedAt,slot:market.slot,positionId:pos.id,binId:b.binId,direction:nowSide==='ASK'?'BID_FILLED_TO_TOKEN':'ASK_FILLED_TO_SOL',price:b.price,notionalQuote:binNotional});
          if(passiveFills.length>40)passiveFills.length=40; }
        b.lastActiveSide=nowSide;curX+=b.currentX;curY+=b.currentY; }
      pos.currentX=curX;pos.currentY=curY;pos.inRange=market.activeId>=pos.lowerBinId&&market.activeId<=pos.upperBinId;
      pos.currentValueQuote=curY+curX*market.activePrice+pos.unclaimedFeeY+pos.unclaimedFeeX*market.activePrice;
      pos.pnlQuote=pos.currentValueQuote+pos.claimedFeeQuote-pos.initialValueQuote; }
  }
  function portfolioSummary(market){
    const p=market?.activePrice??0,spotBaseValue=wallet.base*p,openLps=lpPositions.filter(x=>x.status==='OPEN');
    const lpValueQuote=openLps.reduce((s,x)=>s+(x.currentValueQuote||0),0),lpUnclaimedFeeQuote=openLps.reduce((s,x)=>s+x.unclaimedFeeY+x.unclaimedFeeX*p,0);
    const lockedRentQuote=openLps.reduce((s,x)=>s+(x.lockedRentQuote||0),0);
    const humanNav=wallet.quote+spotBaseValue+lpValueQuote+lockedRentQuote; return {
      initialCapital,quoteSymbol:market?.quoteSymbol??'SOL',walletQuote:wallet.quote,walletBase:wallet.base,avgEntryPrice:wallet.avgEntryPrice,
      spotValueQuote:spotBaseValue,unrealizedSpotPnlQuote:wallet.base>0&&wallet.avgEntryPrice>0?wallet.base*(p-wallet.avgEntryPrice):0,
      realizedPnlQuote:wallet.realizedPnlQuote,totalFeesPaidQuote:wallet.totalFeesPaidQuote,openLpCount:openLps.length,lpValueQuote,lpUnclaimedFeeQuote,lockedRentQuote,
      humanNav,humanPnlQuote:humanNav-initialCapital,humanPnlPct:((humanNav-initialCapital)/initialCapital)*100,
      aiNav:aiLatest.navQuote,aiPnlQuote:aiLatest.navQuote-initialCapital,hodlNav:initialCapital,humanVsAiQuote:humanNav-aiLatest.navQuote }; }
  function recordEquityTick(market){
    if(!market)return; const s=portfolioSummary(market);
    equityCurve.push({time:Date.now(),slot:market.slot,price:market.activePrice,humanNav:s.humanNav,aiNav:s.aiNav,hodlNav:s.hodlNav});
    if(equityCurve.length>240)equityCurve.shift(); }
  function onMarketSnapshot(market){
    if(!market)return null; if(pool&&pool!==market.pool){reset(market,initialCapital);return getPublicState(market);}
    if(!pool){pool=market.pool;openingPrice=market.activePrice;}
    if(prevMarket&&(!Number.isFinite(market.slot)||(Number.isFinite(prevMarket.slot)&&market.slot<prevMarket.slot))){
      return getPublicState(prevMarket);
    }
    const isNewSlot=!prevMarket||(Number.isFinite(market.slot)&&(!Number.isFinite(prevMarket.slot)||market.slot>prevMarket.slot)),interSlot=isNewSlot?inferInterSlotActivity(prevMarket,market):[];
    if(interSlot.length)liveTape=[...interSlot,...liveTape].slice(0,50); settleLpPositions(market); if(isNewSlot||!aiSession){
      stepAiEngine(market,interSlot); const s=portfolioSummary(market),lastPt=equityCurve[equityCurve.length-1]; if(!lastPt||lastPt.slot!==market.slot){
        equityCurve.push({time:market.receivedAt,slot:market.slot,price:market.activePrice,humanNav:s.humanNav,aiNav:s.aiNav,hodlNav:s.hodlNav});
        if(equityCurve.length>240)equityCurve.shift(); }
    }
    prevMarket=market; return getPublicState(market); }
  function executeSpot(market,{side,amountIn,slippageBps=50,traderWallet=walletAddress}){
    const q=quoteSpotSwap(market,{side,amountIn,slippageBps,walletAddress:traderWallet}); if(!q.feasible)throw new Error(q.reason||'模拟报价不可行');
    const netFeeQuote=gasInQuote(market,q.xray.estimatedNetworkFeeSol); if(side==='BUY'){
      if(q.amountInUsed+netFeeQuote>wallet.quote+1e-9)throw new Error(`虚拟 ${market.quoteSymbol} 余额不足（当前可用 ${wallet.quote.toFixed(4)}）`);
      const newCost=wallet.base*wallet.avgEntryPrice+q.amountInUsed; wallet.quote=Math.max(0,wallet.quote-q.amountInUsed-netFeeQuote);wallet.base+=q.amountOut;
      wallet.avgEntryPrice=wallet.base>0?newCost/wallet.base:0; }else{
      if(q.amountInUsed>wallet.base+1e-9)throw new Error(`虚拟代币持仓不足（当前可用 ${wallet.base.toFixed(4)}）`);
      if(wallet.quote+q.amountOut<netFeeQuote-1e-9)throw new Error(`虚拟网络费不足（需 ${netFeeQuote.toFixed(5)} ${market.quoteSymbol}）`);
      wallet.realizedPnlQuote+=q.amountOut-q.amountInUsed*wallet.avgEntryPrice;
      wallet.base=Math.max(0,wallet.base-q.amountInUsed);wallet.quote=Math.max(0,wallet.quote+q.amountOut-netFeeQuote);
      if(wallet.base<=1e-9){wallet.base=0;wallet.avgEntryPrice=0;}
    }
    wallet.totalFeesPaidQuote+=q.feeInQuote+netFeeQuote; const receipt={
      id:`rx-${randomUUID().slice(0,8)}`,timestamp:Date.now(),slot:market.slot,type:side==='BUY'?'SPOT_BUY':'SPOT_SELL',
      summary:side==='BUY'?`模拟买入 ${q.amountOut.toLocaleString('en-US',{maximumFractionDigits:2})} 枚 · 耗资 ${q.amountInUsed.toFixed(4)} ${market.quoteSymbol}`:`模拟卖出 ${q.amountInUsed.toLocaleString('en-US',{maximumFractionDigits:2})} 枚 · 收回 ${q.amountOut.toFixed(4)} ${market.quoteSymbol}`,
      executionPrice:q.executionPrice,priceImpactBps:q.priceImpactBps,feeInQuote:q.feeInQuote+netFeeQuote,binsCrossed:q.binsCrossed,sweptBins:q.sweptBins,xray:q.xray
    }; receipts.unshift(receipt);if(receipts.length>60)receipts.length=60; recordEquityTick(market);return {receipt,state:getPublicState(market)}; }
  function executeLpOpen(market,params){
    const q=quoteLpDeposit(market,{...params,walletAddress:params.traderWallet??walletAddress}); if(!q.feasible)throw new Error(q.reason||'LP 区间挂单不可行');
    const netFeeQuote=gasInQuote(market,q.xray.estimatedNetworkFeeSol),rentQuote=gasInQuote(market,POSITION_RENT_SOL),swap=q.autoSwapQuote;
    const swapInSol=swap?.swappedSol??0,swapOutSol=swap?.receivedSol??0,swapInToken=swap?.swappedToken??0,swapOutToken=swap?.receivedToken??0;
    const rawQuoteDelta=q.deployedY+swapInSol+netFeeQuote-swapOutSol;
    const totalQuoteNeeded=Math.max(0,rawQuoteDelta),leftoverSwapQuote=Math.max(0,-rawQuoteDelta);
    const rawTokenDelta=q.deployedX+swapInToken-swapOutToken;
    const directTokenNeeded=Math.max(0,rawTokenDelta),leftoverSwapToken=Math.max(0,-rawTokenDelta);
    if(totalQuoteNeeded+rentQuote>wallet.quote+1e-9)throw new Error(`虚拟 ${market.quoteSymbol} 余额不足（需 ${(totalQuoteNeeded+rentQuote).toFixed(4)}，可用 ${wallet.quote.toFixed(4)}）`);
    if(directTokenNeeded>wallet.base+1e-6)throw new Error(`虚拟代币余额不足（需 ${directTokenNeeded.toFixed(2)}，可用 ${wallet.base.toFixed(2)}）`);
    if(swap?.side==='SELL'&&swapInToken>0){
      wallet.realizedPnlQuote+=swapOutSol-swapInToken*wallet.avgEntryPrice;
    }
    wallet.quote=Math.max(0,wallet.quote-totalQuoteNeeded-rentQuote+leftoverSwapQuote);
    wallet.base=Math.max(0,wallet.base-directTokenNeeded+leftoverSwapToken);
    if(wallet.base<=1e-9){wallet.base=0;wallet.avgEntryPrice=0;}
    wallet.totalFeesPaidQuote+=netFeeQuote+(swap?.feeInQuote??0); const posId=`lp-${randomUUID().slice(0,8)}`;
    const xray=buildLpOpenXray({market,walletAddress:params.traderWallet??walletAddress,positionId:posId,lowerBinId:q.lowerBinId,upperBinId:q.upperBinId,amountXRaw:q.amountXRaw,amountYRaw:q.amountYRaw,binRows:q.bins,slippageBps:params.slippageBps??100});
    const pos={
      id:posId,positionPubkey:xray.positionPubkey,openedAt:Date.now(),openedSlot:market.slot,status:'OPEN',shape:q.shape,
      lowerBinId:q.lowerBinId,upperBinId:q.upperBinId,binCount:q.binCount,initialX:q.deployedX,initialY:q.deployedY,
      initialValueQuote:q.deployedValueQuote+(q.autoSwapQuote?.feeInQuote??0),currentX:q.deployedX,currentY:q.deployedY,currentValueQuote:q.deployedValueQuote,
      lockedRentQuote:rentQuote,unclaimedFeeX:0,unclaimedFeeY:0,claimedFeeQuote:0,pnlQuote:-(q.autoSwapQuote?.feeInQuote??0),
      inRange:market.activeId>=q.lowerBinId&&market.activeId<=q.upperBinId,bins:q.bins.map(b=>({...b,currentX:b.xHuman,currentY:b.yHuman})) };
    lpPositions.unshift(pos);
    const receipt={id:`rx-${randomUUID().slice(0,8)}`,timestamp:Date.now(),slot:market.slot,type:'LP_OPEN',summary:`模拟建仓 LP [${q.lowerBinId} ~ ${q.upperBinId}] (${q.shape.toUpperCase()}) · 估值 ${q.deployedValueQuote.toFixed(4)} ${market.quoteSymbol}`,executionPrice:market.activePrice,priceImpactBps:q.autoSwapQuote?.priceImpactBps??0,feeInQuote:netFeeQuote+(q.autoSwapQuote?.feeInQuote??0),binsCrossed:q.binCount,xray};
    receipts.unshift(receipt);settleLpPositions(market);recordEquityTick(market); return {receipt,position:pos,state:getPublicState(market)}; }
  function executeLpClose(market,{positionId,fraction=1,autoSellToken=false,traderWallet=walletAddress}){
    const pos=lpPositions.find(p=>p.id===positionId&&p.status==='OPEN'); if(!pos)throw new Error('未找到对应的活跃模拟 LP 仓位'); settleLpPositions(market);
    const frac=Math.max(0.1,Math.min(1,Number(fraction)||1)),bps=Math.round(frac*10000);
    const withdrawX=pos.currentX*frac+pos.unclaimedFeeX,withdrawY=pos.currentY*frac+pos.unclaimedFeeY;
    const claimedFeeNowQuote=pos.unclaimedFeeY+pos.unclaimedFeeX*market.activePrice;
    const xray=buildLpCloseXray({market,walletAddress:traderWallet,positionId:pos.id,lowerBinId:pos.lowerBinId,upperBinId:pos.upperBinId,bpsToRemove:bps});
    const netFeeQuote=gasInQuote(market,xray.estimatedNetworkFeeSol); pos.claimedFeeQuote+=claimedFeeNowQuote;pos.unclaimedFeeX=0;pos.unclaimedFeeY=0;
    let autoSoldQuote=0,swapFeeQuote=0,swapGasQuote=0; if(withdrawX>0){
      if(autoSellToken){
        const sq=quoteSpotSwap(market,{side:'SELL',amountIn:withdrawX,slippageBps:100,walletAddress:traderWallet});
        if(sq.feasible){autoSoldQuote=sq.amountOut;swapGasQuote=gasInQuote(market,sq.xray.estimatedNetworkFeeSol);swapFeeQuote=sq.feeInQuote+swapGasQuote;if(sq.unfilledIn>0)wallet.base+=sq.unfilledIn;}
        else wallet.base+=withdrawX; }else{
        const prevCost=wallet.base*wallet.avgEntryPrice;wallet.base+=withdrawX;
        wallet.avgEntryPrice=wallet.base>0?(prevCost+withdrawX*market.activePrice)/wallet.base:0; }
    }
    const rentRefundQuote=bps>=10000?(pos.lockedRentQuote||0):0;
    wallet.quote=Math.max(0,wallet.quote+withdrawY+autoSoldQuote+rentRefundQuote-netFeeQuote-swapGasQuote);
    wallet.totalFeesPaidQuote+=netFeeQuote+swapFeeQuote;
    if(bps>=10000){pos.status='CLOSED';pos.closedAt=Date.now();pos.currentX=0;pos.currentY=0;pos.currentValueQuote=0;pos.lockedRentQuote=0;}
    else{
      const keep=1-frac;pos.initialValueQuote*=keep;pos.initialX*=keep;pos.initialY*=keep; for(const b of pos.bins){
        b.shareRaw=((BigInt(b.shareRaw||'0')*BigInt(10000-bps))/10000n).toString();
        b.virtualLiquidityQ64=((BigInt(b.virtualLiquidityQ64||'0')*BigInt(10000-bps))/10000n).toString();
        b.xHuman*=keep;b.yHuman*=keep;b.currentX*=keep;b.currentY*=keep; }
      settleLpPositions(market); }
    const receipt={id:`rx-${randomUUID().slice(0,8)}`,timestamp:Date.now(),slot:market.slot,type:bps>=10000?'LP_CLOSE':'LP_REDUCE',summary:bps>=10000?`模拟撤池平仓 [${pos.lowerBinId} ~ ${pos.upperBinId}] · 收回 ${(withdrawY+autoSoldQuote).toFixed(4)} ${market.quoteSymbol}`+(!autoSellToken&&withdrawX>0?` + ${withdrawX.toFixed(2)} 枚代币`:''):`模拟减仓 ${Math.round(frac*100)}% [${pos.lowerBinId} ~ ${pos.upperBinId}]`,executionPrice:market.activePrice,priceImpactBps:0,feeInQuote:netFeeQuote,binsCrossed:pos.binCount,xray};
    receipts.unshift(receipt);recordEquityTick(market); return {receipt,state:getPublicState(market)}; }
  function executeLpClaim(market,{positionId,traderWallet=walletAddress}){
    const pos=lpPositions.find(p=>p.id===positionId&&p.status==='OPEN'); if(!pos)throw new Error('未找到对应的活跃模拟 LP 仓位'); settleLpPositions(market);
    const feeX=pos.unclaimedFeeX,feeY=pos.unclaimedFeeY,feeVal=feeY+feeX*market.activePrice; if(feeVal<=0)throw new Error('当前仓位暂无待领取的累积手续费');
    const xray=buildLpCloseXray({market,walletAddress:traderWallet,positionId:pos.id,lowerBinId:pos.lowerBinId,upperBinId:pos.upperBinId,bpsToRemove:0});
    const netFeeQuote=gasInQuote(market,xray.estimatedNetworkFeeSol); wallet.quote=Math.max(0,wallet.quote+feeY-netFeeQuote);
    wallet.totalFeesPaidQuote+=netFeeQuote;
    if(feeX>0){const prevCost=wallet.base*wallet.avgEntryPrice;wallet.base+=feeX;wallet.avgEntryPrice=wallet.base>0?(prevCost+feeX*market.activePrice)/wallet.base:0;}
    pos.claimedFeeQuote+=feeVal;pos.unclaimedFeeX=0;pos.unclaimedFeeY=0;
    const receipt={id:`rx-${randomUUID().slice(0,8)}`,timestamp:Date.now(),slot:market.slot,type:'LP_CLAIM',summary:`模拟领取手续费 · +${feeVal.toFixed(6)} ${market.quoteSymbol} 等值`,executionPrice:market.activePrice,priceImpactBps:0,feeInQuote:netFeeQuote,binsCrossed:0,xray};
    receipts.unshift(receipt);recordEquityTick(market); return {receipt,state:getPublicState(market)}; }
  function getPublicState(market){
    return {pool:market?.pool??pool,portfolio:portfolioSummary(market),openPositions:lpPositions.filter(p=>p.status==='OPEN'),closedPositions:lpPositions.filter(p=>p.status==='CLOSED').slice(0,15),receipts:receipts.slice(0,30),passiveFills:passiveFills.slice(0,20),liveTape:liveTape.slice(0,30),aiCopilot:aiLatest,equityCurve};
  }
  return {reset,onMarketSnapshot,executeSpot,executeLpOpen,executeLpClose,executeLpClaim,getPublicState,getSnapshot:getPublicState}; }
