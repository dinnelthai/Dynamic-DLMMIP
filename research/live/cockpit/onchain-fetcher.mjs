import {readFile} from 'node:fs/promises';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,unpackMint,getTransferFeeConfig,getTransferHook,getPermanentDelegate,getNonTransferable} from '@solana/spl-token';
import {createReadRpc} from '../rpc-read.mjs';
import sdk,{binIdToBinArrayIndex,deriveBinArray,deriveBinArrayBitmapExtension,getBinArrayLowerUpperBinId} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {IntegerKernel as K} from '../../integer.mjs';
import {computeEffectiveVolatilityState,q64ToHumanPrice,rawToHuman,resolveQuoteSymbol} from './simulator-core.mjs';
const BN=anchor.BN,CLASSIC_TOKEN_STR=TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_STR=TOKEN_2022_PROGRAM_ID.toBase58();
const MAX_MULTI_ACCOUNTS=100,MAX_ARRAYS_PER_POOL=16,INTERNAL_BITMAP_MIN=-512,INTERNAL_BITMAP_MAX=511;
const toUintStr=v=>{if(v==null)return '0';const s=v.toString();return /^\d+$/.test(s)?s:'0';};
const CANONICAL_MINTS=new Map([
  ['So11111111111111111111111111111111111111112',{decimals:9,tokenProgramId:CLASSIC_TOKEN_STR,transferFeeBps:0,hasTransferHook:false,hasPermanentDelegate:false,isNonTransferable:false,hasMintAuthority:false,hasFreezeAuthority:false}],
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',{decimals:6,tokenProgramId:CLASSIC_TOKEN_STR,transferFeeBps:0,hasTransferHook:false,hasPermanentDelegate:false,isNonTransferable:false,hasMintAuthority:false,hasFreezeAuthority:false}],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',{decimals:6,tokenProgramId:CLASSIC_TOKEN_STR,transferFeeBps:0,hasTransferHook:false,hasPermanentDelegate:false,isNonTransferable:false,hasMintAuthority:false,hasFreezeAuthority:false}]
]);
function estimateCenterArrayIndex({currentPrice,binStep,decimalsX=6,decimalsY=9}){
  if(!Number.isFinite(currentPrice)||currentPrice<=0||!Number.isFinite(binStep)||binStep<=0)return null;
  const scaled=currentPrice*10**(decimalsY-decimalsX),step=1+binStep/10000;
  if(!(scaled>0)||!(step>1))return null;
  const approxActiveId=Math.round(Math.log(scaled)/Math.log(step));
  if(!Number.isSafeInteger(approxActiveId)||Math.abs(approxActiveId)>=0x7fff0)return null;
  return binIdToBinArrayIndex(new BN(approxActiveId)).toNumber();
}
export function createDirectOnChainFetcher({idlPath,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',fetcher=fetch,concurrency=3,spacingMs=150,timeoutMs=7500,onDiagnostic=()=>{},onRpcCall=null}={}){
  let coder=null,rpcLanes=null,laneCursor=0,reqId=1,totalRpcCalls=0,totalBatchCalls=0;
  const cache=new Map(),inFlight=new Map(),metaHints=new Map(),mintMetaCache=new Map(CANONICAL_MINTS),badPoolCache=new Map();
  const setBounded=(map,key,val,limit)=>{if(map.has(key))map.delete(key);map.set(key,val);while(map.size>limit)map.delete(map.keys().next().value);};
  async function ensureInit(){
    if(!coder){
      let idlObj=null;
      if(idlPath){try{idlObj=JSON.parse(await readFile(idlPath,'utf8'));}catch(e){if(e?.code!=='ENOENT')throw e;}}
      coder=new anchor.BorshAccountsCoder(idlObj||sdk.IDL);
    }
    if(!rpcLanes){
      const n=Math.max(1,Math.min(6,Math.round(Number(concurrency)||3)));
      const laneSpacing=Math.max(0,Math.min(5000,Math.round(Number(spacingMs)||150)));
      const laneTimeout=Math.max(1000,Math.min(30000,Math.round(Number(timeoutMs)||7500)));
      rpcLanes=Array.from({length:n},()=>createReadRpc(rpcUrl,{fetcher,timeoutMs:laneTimeout,totalMs:Math.min(60000,laneTimeout*2+2000),maxAttempts:2,spacingMs:laneSpacing,maxBytes:16*1024*1024,grant:null,onRpcCall}));
    }
  }
  function rpc(request){
    totalRpcCalls++;
    const lane=rpcLanes[laneCursor++%rpcLanes.length];
    return lane(request);
  }
  function decodeRec(rec){
    if(!rec||!Array.isArray(rec.data)||rec.data[1]!=='base64'||!rec.data[0])return null;
    return {data:Buffer.from(rec.data[0],'base64'),owner:new PublicKey(rec.owner),executable:Boolean(rec.executable),lamports:rec.lamports??0};
  }
  function parseLbPair(pairRec,nowSec=Math.floor(Date.now()/1000)){
    if(!pairRec||!pairRec.owner.equals(PROGRAM))throw new Error('POOL_ACCOUNT_MISSING_OR_NOT_DLMM');
    const pair=coder.decode('LbPair',pairRec.data),p=pair.parameters??{},vp=pair.v_parameters??{};
    const activeId=Number(pair.active_id),binStep=Number(pair.bin_step),poolStatus=Number(pair.status??0);
    const mintX=new PublicKey(pair.token_x_mint).toBase58(),mintY=new PublicKey(pair.token_y_mint).toBase58();
    const vaultX=new PublicKey(pair.reserve_x).toBase58(),vaultY=new PublicKey(pair.reserve_y).toBase58();
    const oracle=pair.oracle?new PublicKey(pair.oracle).toBase58():null;
    const baseFactor=Number(p.base_factor??10000),baseFeePowerFactor=Number(p.base_fee_power_factor??0);
    const variableFeeControl=Number(p.variable_fee_control??0),rawVolatilityAccumulator=Number(vp.volatility_accumulator??0),protocolShare=Number(p.protocol_share??500);
    const collectFeeMode=Number(p.collect_fee_mode??0),filterPeriod=Number(p.filter_period??0),decayPeriod=Number(p.decay_period??0),reductionFactor=Number(p.reduction_factor??0),maxVolatilityAccumulator=Number(p.max_volatility_accumulator??0);
    const {volatilityAccumulator,volatilityReference,indexReference}=computeEffectiveVolatilityState(p,vp,activeId,nowSec);
    const rate=K.feeRate({binStep:BigInt(binStep),baseFactor:BigInt(baseFactor),baseFeePowerFactor:BigInt(baseFeePowerFactor),variableFeeControl:BigInt(variableFeeControl),volatilityAccumulator:BigInt(volatilityAccumulator)});
    const totalFeeBps=Number(rate.total)/1e5,baseFeeBps=Math.min(totalFeeBps,Number(rate.base)/1e5),variableFeeBps=Math.max(0,totalFeeBps-baseFeeBps);
    const rewardInfos=Array.isArray(pair.reward_infos)?pair.reward_infos.map(r=>({mint:r?.mint?new PublicKey(r.mint).toBase58():PublicKey.default.toBase58(),rewardRate:toUintStr(r?.reward_rate),rewardDurationEnd:Number(r?.reward_duration_end?.toString?.()??0)})):[];
    return {activeId,binStep,poolStatus,mintX,mintY,vaultX,vaultY,oracle,rewardInfos,feeParams:{baseFactor,baseFeePowerFactor,variableFeeControl,volatilityAccumulator,rawVolatilityAccumulator,volatilityReference,indexReference,filterPeriod,decayPeriod,reductionFactor,maxVolatilityAccumulator,collectFeeMode,protocolShare,oracle,baseFeeBps,variableFeeBps,totalFeeBps,feeRateRaw:rate.total.toString()}};
  }
  const isValidI32=v=>Number.isSafeInteger(v)&&v>=-2147483648&&v<=2147483647;
  function extractExtraArrayIndices(item){
    if(!item||typeof item!=='object')return [];
    const idxSet=new Set();
    if(Array.isArray(item.positionRanges)){
      for(const r of item.positionRanges){
        if(!r)continue;
        const loBin=Math.trunc(Number(r.lowerBinId)),hiBin=Math.trunc(Number(r.upperBinId));
        if(!isValidI32(loBin)||!isValidI32(hiBin))continue;
        const lo=Math.min(loBin,hiBin),hi=Math.max(loBin,hiBin);
        const loIdx=binIdToBinArrayIndex(new BN(lo)).toNumber();
        const hiIdx=binIdToBinArrayIndex(new BN(hi)).toNumber();
        for(let idx=loIdx;idx<=hiIdx&&idx-loIdx<MAX_ARRAYS_PER_POOL;idx++)idxSet.add(idx);
      }
    }
    if(Array.isArray(item.extraBinIds)){
      for(const rawBin of item.extraBinIds){
        const binId=Math.trunc(Number(rawBin));
        if(!isValidI32(binId))continue;
        idxSet.add(binIdToBinArrayIndex(new BN(binId)).toNumber());
      }
    }
    return [...idxSet];
  }
  function selectArrayIndices(centerIdx,extraIndices=[]){
    const chosen=new Set();
    for(let off=-2;off<=2;off++)chosen.add(centerIdx+off);
    if(Array.isArray(extraIndices)){
      for(const rawIdx of extraIndices){
        if(chosen.size>=MAX_ARRAYS_PER_POOL)break;
        const idx=Math.trunc(Number(rawIdx));
        if(isValidI32(idx))chosen.add(idx);
      }
    }
    return [...chosen].sort((a,b)=>a-b);
  }
  function deriveNearbyArrays(poolKey,centerIdx,extraIndices=[]){
    return selectArrayIndices(centerIdx,extraIndices).map(index=>({index,address:deriveBinArray(poolKey,new BN(index),PROGRAM)[0].toBase58()}));
  }
  function cacheMintAccount(mintStr,rec,fallbackDecimals){
    const canonical=CANONICAL_MINTS.get(mintStr);
    if(canonical)return canonical;
    const hit=mintMetaCache.get(mintStr);
    if(hit)return hit;
    if(!rec)return {decimals:fallbackDecimals,tokenProgramId:CLASSIC_TOKEN_STR,transferFeeBps:0,hasTransferHook:false,hasPermanentDelegate:false,isNonTransferable:false,hasMintAuthority:false,hasFreezeAuthority:false,provisional:true};
    const is2022=rec.owner.equals(TOKEN_2022_PROGRAM_ID);
    const prog=is2022?TOKEN_2022_PROGRAM_ID:TOKEN_PROGRAM_ID;
    try{
      const unpacked=unpackMint(new PublicKey(mintStr),rec,prog);
      const hasMintAuthority=Boolean(unpacked.mintAuthority),hasFreezeAuthority=Boolean(unpacked.freezeAuthority);
      let transferFeeBps=0,hasTransferHook=false,hasPermanentDelegate=false,isNonTransferable=false;
      if(is2022){
        try{
          const tfc=getTransferFeeConfig(unpacked);
          const olderRaw=Number(tfc?.olderTransferFee?.transferFeeBasisPoints);
          const newerRaw=Number(tfc?.newerTransferFee?.transferFeeBasisPoints);
          const olderBps=Number.isFinite(olderRaw)?Math.max(0,olderRaw):0;
          const newerBps=Number.isFinite(newerRaw)?Math.max(0,newerRaw):0;
          transferFeeBps=Math.max(olderBps,newerBps);
        }catch{}
        try{hasTransferHook=Boolean(getTransferHook(unpacked)?.programId&&!getTransferHook(unpacked).programId.equals(PublicKey.default));}catch{}
        try{hasPermanentDelegate=Boolean(getPermanentDelegate(unpacked)?.delegate&&!getPermanentDelegate(unpacked).delegate.equals(PublicKey.default));}catch{}
        try{isNonTransferable=Boolean(getNonTransferable(unpacked));}catch{}
      }
      const meta={decimals:unpacked.decimals,tokenProgramId:is2022?TOKEN_2022_STR:CLASSIC_TOKEN_STR,transferFeeBps,hasTransferHook,hasPermanentDelegate,isNonTransferable,hasMintAuthority,hasFreezeAuthority};
      setBounded(mintMetaCache,mintStr,meta,512);
      return meta;
    }catch{
      return {decimals:fallbackDecimals,tokenProgramId:is2022?TOKEN_2022_STR:CLASSIC_TOKEN_STR,transferFeeBps:0,hasTransferHook:false,hasPermanentDelegate:false,isNonTransferable:false,hasMintAuthority:false,hasFreezeAuthority:false,provisional:true};
    }
  }
  function primePoolHint(pool,info={}){
    if(!pool||metaHints.has(pool))return;
    const centerIdx=estimateCenterArrayIndex({currentPrice:Number(info.currentPrice),binStep:Number(info.binStep),decimalsX:info.decimalsX??6,decimalsY:info.decimalsY??9});
    if(info.mintX&&info.mintY&&centerIdx!=null){
      setBounded(metaHints,pool,{mintX:info.mintX,mintY:info.mintY,decimalsXHint:info.decimalsX??6,decimalsYHint:info.decimalsY??9,centerIdx,provisional:true},256);
    }
  }
  async function fetchMultiAccountMap(addresses){
    const uniq=[...new Set(addresses.filter(Boolean))];
    const map=new Map(); let maxSlot=0,calls=0;
    if(!uniq.length)return {map,slot:0,calls:0};
    const chunks=[]; for(let i=0;i<uniq.length;i+=MAX_MULTI_ACCOUNTS)chunks.push(uniq.slice(i,i+MAX_MULTI_ACCOUNTS));
    const responses=await Promise.all(chunks.map(chunk=>{
      calls++; totalBatchCalls++;
      return rpc({jsonrpc:'2.0',id:reqId++,method:'getMultipleAccounts',params:[chunk,{encoding:'base64',commitment:'confirmed'}]});
    }));
    responses.forEach((res,ci)=>{
      const slot=res.payload?.result?.context?.slot??0;
      if(slot>maxSlot)maxSlot=slot;
      const vals=res.payload?.result?.value??[],chunk=chunks[ci];
      for(let i=0;i<chunk.length;i++)map.set(chunk[i],decodeRec(vals[i]));
    });
    return {map,slot:maxSlot,calls};
  }
  function buildMarketFromAccounts(pool,parsed,arraySpecs,bitmapExtAddr,accountMap,slot,now){
    const prevHit=cache.get(pool),hint=metaHints.get(pool);
    if(prevHit&&Number.isFinite(slot)&&Number.isFinite(prevHit.market?.slot)&&slot<prevHit.market.slot){
      return prevHit.market;
    }
    const metaX=cacheMintAccount(parsed.mintX,accountMap.get(parsed.mintX),hint?.decimalsXHint??6);
    const metaY=cacheMintAccount(parsed.mintY,accountMap.get(parsed.mintY),hint?.decimalsYHint??9);
    const decimalsX=metaX.decimals,decimalsY=metaY.decimals;
    const quoteSymbol=resolveQuoteSymbol(parsed.mintY,decimalsY);
    const {activeId,binStep,feeParams}=parsed,binMap=new Map(),initializedArrayIndices=[];
    let totalPoolXRaw=0n,totalPoolYRaw=0n;
    for(let i=0;i<arraySpecs.length;i++){
      const rec=accountMap.get(arraySpecs[i].address);
      if(!rec||!rec.owner.equals(PROGRAM))continue;
      let ba; try{ba=coder.decode('BinArray',rec.data);}catch{continue;}
      initializedArrayIndices.push(arraySpecs[i].index);
      const [lo]=getBinArrayLowerUpperBinId(new BN(arraySpecs[i].index)).map(x=>Number(x.toString()));
      for(let j=0;j<(ba.bins?.length??0);j++){
        const b=ba.bins[j],bid=lo+j,amountXRaw=toUintStr(b.amount_x),amountYRaw=toUintStr(b.amount_y);
        const rawP=toUintStr(b.price),priceQ64Raw=rawP!=='0'?rawP:K.qPrice(bid,BigInt(binStep)).toString();
        totalPoolXRaw+=BigInt(amountXRaw); totalPoolYRaw+=BigInt(amountYRaw);
        const price=q64ToHumanPrice(priceQ64Raw,decimalsX,decimalsY),xHuman=rawToHuman(amountXRaw,decimalsX),yHuman=rawToHuman(amountYRaw,decimalsY);
        binMap.set(bid,{binId:bid,priceQ64Raw,price,amountXRaw,amountYRaw,xHuman,yHuman,valueInQuote:yHuman+xHuman*price,liquiditySupplyRaw:toUintStr(b.liquidity_supply),feeXPerTokenRaw:toUintStr(b.fee_amount_x_per_token_stored),feeYPerTokenRaw:toUintStr(b.fee_amount_y_per_token_stored),synthetic:false});
      }
    }
    for(let off=-45;off<=45;off++){
      const bid=activeId+off;
      if(!binMap.has(bid)){
        const pq=K.qPrice(bid,BigInt(binStep)).toString();
        binMap.set(bid,{binId:bid,priceQ64Raw:pq,price:q64ToHumanPrice(pq,decimalsX,decimalsY),amountXRaw:'0',amountYRaw:'0',xHuman:0,yHuman:0,valueInQuote:0,liquiditySupplyRaw:'0',feeXPerTokenRaw:'0',feeYPerTokenRaw:'0',synthetic:true});
      }
    }
    const activeBin=binMap.get(activeId),exitDepthBins=Math.max(1,Math.round(Math.max(200,Math.min(1000,8*binStep))/Math.max(1,binStep)));
    let exitDepthQuote=0; for(let k=0;k<=exitDepthBins;k++)exitDepthQuote+=binMap.get(activeId-k)?.yHuman??0;
    const nearbyBins=[]; for(let off=-40;off<=40;off++)nearbyBins.push(binMap.get(activeId+off));
    const extRec=bitmapExtAddr?accountMap.get(bitmapExtAddr):null;
    const bitmapExtensionExists=Boolean(extRec&&extRec.owner.equals(PROGRAM));
    const fetchedArrayIndices=arraySpecs.map(a=>a.index);
    const market={
      pool,sequence:(prevHit?.market?.sequence??0)+1,slot,rawHash:`rpc-slot-${slot}`,receivedAt:now,ageSeconds:0,captureSource:'mainnet-rpc-direct',
      mintX:parsed.mintX,mintY:parsed.mintY,vaultX:parsed.vaultX,vaultY:parsed.vaultY,
      tokenProgramX:metaX.tokenProgramId,tokenProgramY:metaY.tokenProgramId,
      transferFeeBpsX:metaX.transferFeeBps||0,transferFeeBpsY:metaY.transferFeeBps||0,
      hasTransferHookX:Boolean(metaX.hasTransferHook),hasPermanentDelegateX:Boolean(metaX.hasPermanentDelegate),isNonTransferableX:Boolean(metaX.isNonTransferable),
      hasMintAuthorityX:Boolean(metaX.hasMintAuthority),hasFreezeAuthorityX:Boolean(metaX.hasFreezeAuthority),
      bitmapExtensionAddress:bitmapExtAddr,bitmapExtensionExists,fetchedArrayIndices,initializedArrayIndices,
      decimalsX,decimalsY,quoteSymbol,binStep,poolStatus:Number(parsed.poolStatus??0),activeId,activePrice:activeBin.price,activePriceQ64Raw:activeBin.priceQ64Raw,oracle:parsed.oracle,rewardInfos:parsed.rewardInfos??[],feeParams,
      totalPoolX:rawToHuman(totalPoolXRaw,decimalsX),totalPoolY:rawToHuman(totalPoolYRaw,decimalsY),exitDepthQuote,nearbyBins,binMap,recentChainTxs:[]
    };
    const centerIdx=binIdToBinArrayIndex(new BN(activeId)).toNumber();
    cache.set(pool,{fetchedAt:now,market,centerIdx,fetchedArrayIndices:new Set(fetchedArrayIndices)});
    if(cache.size>64)cache.delete(cache.keys().next().value);
    return market;
  }
  async function fetchBatchLiveSnapshots(poolSpecs,{maxAgeMs=20000}={}){
    const now0=Date.now(),out=new Map(),toFetch=[],waitJobs=[];
    const entries=Array.isArray(poolSpecs)?poolSpecs:[...poolSpecs];
    const aggregatedSpecs=new Map();
    for(const item of entries){
      const pool=typeof item==='string'?item:item?.pool;
      if(!pool)continue;
      const itemMaxAge=typeof item==='object'&&Number.isFinite(item?.maxAgeMs)?item.maxAgeMs:maxAgeMs;
      const extra=extractExtraArrayIndices(item);
      const existing=aggregatedSpecs.get(pool);
      if(!existing){
        aggregatedSpecs.set(pool,{pool,maxAgeMs:itemMaxAge,extraIndices:new Set(extra)});
      }else{
        existing.maxAgeMs=Math.min(existing.maxAgeMs,itemMaxAge);
        for(const idx of extra)existing.extraIndices.add(idx);
      }
    }
    for(const spec of aggregatedSpecs.values()){
      const pool=spec.pool,extraIndices=[...spec.extraIndices];
      const hit=cache.get(pool);
      if(hit&&now0-hit.fetchedAt<=spec.maxAgeMs){
        const hitCenter=Number.isInteger(hit.centerIdx)?hit.centerIdx:binIdToBinArrayIndex(new BN(hit.market.activeId)).toNumber();
        const neededIndices=selectArrayIndices(hitCenter,extraIndices);
        const covered=hit.fetchedArrayIndices&&neededIndices.every(idx=>hit.fetchedArrayIndices.has(idx));
        if(covered){
          hit.market.ageSeconds=Math.max(0,Math.round((now0-hit.fetchedAt)/1000));
          out.set(pool,hit.market);
          continue;
        }
      }
      const badAt=badPoolCache.get(pool);
      if(badAt&&now0-badAt<30000)continue;
      if(inFlight.has(pool)){
        waitJobs.push(inFlight.get(pool).then(m=>{if(m)out.set(pool,m);}));
        continue;
      }
      toFetch.push({pool,extraIndices});
    }
    if(!toFetch.length){
      if(waitJobs.length)await Promise.all(waitJobs);
      return out;
    }
    let resolveBatch;
    const sharedPromise=new Promise(r=>{resolveBatch=r;});
    for(const f of toFetch)inFlight.set(f.pool,sharedPromise.then(resMap=>resMap.get(f.pool)??cache.get(f.pool)?.market??null));
    const t0=Date.now(),batchResults=new Map();
    let rpcCallsUsed=0;
    try{
      await ensureInit();
      const firstPassAddrs=[],poolPlans=new Map();
      for(const {pool,extraIndices} of toFetch){
        const poolKey=new PublicKey(pool),hint=metaHints.get(pool);
        firstPassAddrs.push(pool);
        if(hint&&Number.isInteger(hint.centerIdx)){
          const arraySpecs=deriveNearbyArrays(poolKey,hint.centerIdx,extraIndices);
          const checkExt=arraySpecs.some(a=>a.index<INTERNAL_BITMAP_MIN||a.index>INTERNAL_BITMAP_MAX);
          const bitmapExtAddr=checkExt?deriveBinArrayBitmapExtension(poolKey,PROGRAM)[0].toBase58():null;
          for(const a of arraySpecs)firstPassAddrs.push(a.address);
          if(bitmapExtAddr)firstPassAddrs.push(bitmapExtAddr);
          if(hint.mintX&&!CANONICAL_MINTS.has(hint.mintX)&&!mintMetaCache.has(hint.mintX))firstPassAddrs.push(hint.mintX);
          if(hint.mintY&&!CANONICAL_MINTS.has(hint.mintY)&&!mintMetaCache.has(hint.mintY))firstPassAddrs.push(hint.mintY);
          poolPlans.set(pool,{poolKey,centerIdx:hint.centerIdx,extraIndices,arraySpecs,bitmapExtAddr,snapshotSlot:0});
        }else{
          poolPlans.set(pool,{poolKey,centerIdx:null,extraIndices,arraySpecs:null,bitmapExtAddr:null,snapshotSlot:0});
        }
      }
      const pass1=await fetchMultiAccountMap(firstPassAddrs);
      rpcCallsUsed+=pass1.calls;
      const accountMap=pass1.map;
      let latestSlot=pass1.slot;
      const secondPassAddrs=[],parsedByPool=new Map();
      for(const {pool} of toFetch){
        const plan=poolPlans.get(pool);
        plan.snapshotSlot=pass1.slot;
        let parsed;
        try{parsed=parseLbPair(accountMap.get(pool),Math.floor(Date.now()/1000));}catch(err){
          onDiagnostic({type:'RPC_SNAPSHOT_ERR',pool,durationMs:Date.now()-t0,error:err.message||'POOL_DECODE_FAILED'});
          if(err?.message==='POOL_ACCOUNT_MISSING_OR_NOT_DLMM')setBounded(badPoolCache,pool,Date.now(),256);
          const stale=cache.get(pool)?.market??null;
          if(stale){batchResults.set(pool,stale);out.set(pool,stale);}
          continue;
        }
        parsedByPool.set(pool,parsed);
        const trueCenter=binIdToBinArrayIndex(new BN(parsed.activeId)).toNumber();
        const prevHint=metaHints.get(pool);
        setBounded(metaHints,pool,{mintX:parsed.mintX,mintY:parsed.mintY,vaultX:parsed.vaultX,vaultY:parsed.vaultY,decimalsXHint:prevHint?.decimalsXHint??6,decimalsYHint:prevHint?.decimalsYHint??9,centerIdx:trueCenter},256);
        if(!CANONICAL_MINTS.has(parsed.mintX)&&!mintMetaCache.has(parsed.mintX)&&!accountMap.has(parsed.mintX))secondPassAddrs.push(parsed.mintX);
        if(!CANONICAL_MINTS.has(parsed.mintY)&&!mintMetaCache.has(parsed.mintY)&&!accountMap.has(parsed.mintY))secondPassAddrs.push(parsed.mintY);
        const fetchedIdxSet=plan.arraySpecs?new Set(plan.arraySpecs.map(a=>a.index)):null;
        const expectedWithCap=plan.centerIdx!=null?selectArrayIndices(plan.centerIdx,plan.extraIndices):[];
        const missingExtra=!fetchedIdxSet||expectedWithCap.some(idx=>!fetchedIdxSet.has(idx));
        const needReshift=!plan.arraySpecs||plan.centerIdx==null||Math.abs(trueCenter-plan.centerIdx)>1||missingExtra;
        if(needReshift){
          plan.centerIdx=trueCenter;
          plan.arraySpecs=deriveNearbyArrays(plan.poolKey,trueCenter,plan.extraIndices);
          secondPassAddrs.push(pool);
          plan.refetchPairInPass2=true;
          for(const a of plan.arraySpecs)secondPassAddrs.push(a.address);
        }
        const checkExt=plan.arraySpecs.some(a=>a.index<INTERNAL_BITMAP_MIN||a.index>INTERNAL_BITMAP_MAX);
        if(checkExt){
          if(!plan.bitmapExtAddr)plan.bitmapExtAddr=deriveBinArrayBitmapExtension(plan.poolKey,PROGRAM)[0].toBase58();
          if(needReshift||!accountMap.has(plan.bitmapExtAddr))secondPassAddrs.push(plan.bitmapExtAddr);
        }
      }
      if(secondPassAddrs.length){
        const pass2=await fetchMultiAccountMap(secondPassAddrs);
        rpcCallsUsed+=pass2.calls;
        if(pass2.slot>latestSlot)latestSlot=pass2.slot;
        for(const [k,v] of pass2.map.entries())accountMap.set(k,v);
        const pass2Sec=Math.floor(Date.now()/1000);
        for(const [pool,plan] of poolPlans.entries()){
          if(plan.refetchPairInPass2&&pass2.map.has(pool)){
            try{
              parsedByPool.set(pool,parseLbPair(pass2.map.get(pool),pass2Sec));
              if(pass2.slot>0)plan.snapshotSlot=pass2.slot;
            }catch{}
          }
        }
      }
      const nowDone=Date.now();
      for(const [pool,parsed] of parsedByPool.entries()){
        const plan=poolPlans.get(pool);
        const mkt=buildMarketFromAccounts(pool,parsed,plan.arraySpecs,plan.bitmapExtAddr,accountMap,plan.snapshotSlot||latestSlot,nowDone);
        batchResults.set(pool,mkt);
        out.set(pool,mkt);
      }
      onDiagnostic({
        type:toFetch.length>1?'RPC_BATCH_SNAPSHOT_OK':'RPC_SNAPSHOT_OK',
        pool:toFetch.length===1?toFetch[0].pool:undefined,
        poolCount:batchResults.size,
        rpcCalls:rpcCallsUsed,
        slot:latestSlot,
        durationMs:nowDone-t0
      });
    }catch(err){
      onDiagnostic({type:'RPC_SNAPSHOT_ERR',pool:toFetch[0]?.pool,poolCount:toFetch.length,durationMs:Date.now()-t0,error:err.message||'RPC_FETCH_FAILED'});
      for(const {pool} of toFetch){const hit=cache.get(pool);if(hit){batchResults.set(pool,hit.market);out.set(pool,hit.market);}}
    }finally{
      resolveBatch(batchResults);
      for(const {pool} of toFetch)inFlight.delete(pool);
    }
    if(waitJobs.length)await Promise.all(waitJobs);
    return out;
  }
  async function fetchLiveSnapshot(pool,{maxAgeMs=20000}={}){
    const map=await fetchBatchLiveSnapshots([{pool,maxAgeMs}],{maxAgeMs});
    return map.get(pool)??cache.get(pool)?.market??null;
  }
  function getCached(pool){
    const hit=cache.get(pool); if(!hit)return null;
    hit.market.ageSeconds=Math.max(0,Math.round((Date.now()-hit.fetchedAt)/1000));
    return hit.market;
  }
  function getStats(){return {totalRpcCalls,totalBatchCalls,cachedPools:cache.size,cachedMints:mintMetaCache.size};}
  return {fetchLiveSnapshot,fetchBatchLiveSnapshots,primePoolHint,getCached,getStats};
}
