import {readFile} from 'node:fs/promises';
import anchor from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,unpackMint} from '@solana/spl-token';
import {createReadRpc} from '../rpc-read.mjs';
import {binIdToBinArrayIndex,deriveBinArray,getBinArrayLowerUpperBinId} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {IntegerKernel as K} from '../../integer.mjs';
import {q64ToHumanPrice,rawToHuman,resolveQuoteSymbol} from './simulator-core.mjs';
const BN=anchor.BN; const toUintStr=v=>{if(v==null)return '0';const s=v.toString();return /^\d+$/.test(s)?s:'0';};
export function createDirectOnChainFetcher({idlPath,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',fetcher=fetch,concurrency=3,spacingMs=150,timeoutMs=7500,onDiagnostic=()=>{}}={}){
  let coder=null,rpcLanes=null,laneCursor=0; const cache=new Map(),inFlight=new Map(),metaHints=new Map();
  async function ensureInit(){
    if(!coder)coder=new anchor.BorshAccountsCoder(JSON.parse(await readFile(idlPath,'utf8')));
    if(!rpcLanes){
      const n=Math.max(1,Math.min(6,Math.round(Number(concurrency)||3)));
      const laneSpacing=Math.max(0,Math.min(5000,Math.round(Number(spacingMs)||150)));
      const laneTimeout=Math.max(1000,Math.min(30000,Math.round(Number(timeoutMs)||7500)));
      rpcLanes=Array.from({length:n},()=>createReadRpc(rpcUrl,{fetcher,timeoutMs:laneTimeout,totalMs:Math.min(60000,laneTimeout*2+2000),maxAttempts:2,spacingMs:laneSpacing,maxBytes:12*1024*1024,grant:null}));
    }
  }
  function rpc(request){
    const lane=rpcLanes[laneCursor++%rpcLanes.length];
    return lane(request);
  }
  function decodeRec(rec){
    if(!rec||!Array.isArray(rec.data)||rec.data[1]!=='base64'||!rec.data[0])return null;
    return {data:Buffer.from(rec.data[0],'base64'),owner:new PublicKey(rec.owner),executable:Boolean(rec.executable),lamports:rec.lamports??0}; }
  function parseLbPair(pairRec){
    if(!pairRec||!pairRec.owner.equals(PROGRAM))throw new Error('POOL_ACCOUNT_MISSING_OR_NOT_DLMM');
    const pair=coder.decode('LbPair',pairRec.data),p=pair.parameters??{},vp=pair.v_parameters??{};
    const activeId=Number(pair.active_id),binStep=Number(pair.bin_step);
    const mintX=new PublicKey(pair.token_x_mint).toBase58(),mintY=new PublicKey(pair.token_y_mint).toBase58();
    const vaultX=new PublicKey(pair.reserve_x).toBase58(),vaultY=new PublicKey(pair.reserve_y).toBase58();
    const oracle=pair.oracle?new PublicKey(pair.oracle).toBase58():null;
    const baseFactor=Number(p.base_factor??10000),baseFeePowerFactor=Number(p.base_fee_power_factor??0);
    const variableFeeControl=Number(p.variable_fee_control??0),volatilityAccumulator=Number(vp.volatility_accumulator??0),protocolShare=Number(p.protocol_share??500);
    const rate=K.feeRate({binStep:BigInt(binStep),baseFactor:BigInt(baseFactor),baseFeePowerFactor:BigInt(baseFeePowerFactor),variableFeeControl:BigInt(variableFeeControl),volatilityAccumulator:BigInt(volatilityAccumulator)});
    return {activeId,binStep,mintX,mintY,vaultX,vaultY,oracle,feeParams:{baseFactor,baseFeePowerFactor,variableFeeControl,volatilityAccumulator,protocolShare,oracle,baseFeeBps:Number(rate.base)/1e5,variableFeeBps:Number(rate.variable)/1e5,totalFeeBps:Number(rate.total)/1e5,feeRateRaw:rate.total.toString()}};
  }
  function deriveNearbyArrays(poolKey,centerIdx){
    const out=[]; for(let off=-2;off<=2;off++)out.push({index:centerIdx+off,address:deriveBinArray(poolKey,new BN(centerIdx+off),PROGRAM)[0].toBase58()});
    return out; }
  async function fetchLiveSnapshot(pool,{maxAgeMs=20000}={}){
    const hit=cache.get(pool); if(hit&&Date.now()-hit.fetchedAt<=maxAgeMs)return hit.market; if(inFlight.has(pool))return inFlight.get(pool);
    const job=(async()=>{
      const t0=Date.now(); try{
        await ensureInit(); const poolKey=new PublicKey(pool); let hint=metaHints.get(pool); if(!hint){
          const res1=await rpc({jsonrpc:'2.0',id:1,method:'getMultipleAccounts',params:[[pool],{encoding:'base64',commitment:'confirmed'}]});
          const p1=parseLbPair(decodeRec(res1.payload?.result?.value?.[0]));
          hint={mintX:p1.mintX,mintY:p1.mintY,vaultX:p1.vaultX,vaultY:p1.vaultY,centerIdx:binIdToBinArrayIndex(new BN(p1.activeId)).toNumber()};
          metaHints.set(pool,hint); }
        let arraySpecs=deriveNearbyArrays(poolKey,hint.centerIdx),res2,vals,parsed; for(let attempt=0;attempt<2;attempt++){
          const batch=[pool,hint.mintX,hint.mintY,hint.vaultX,hint.vaultY,...arraySpecs.map(a=>a.address)];
          res2=await rpc({jsonrpc:'2.0',id:2+attempt,method:'getMultipleAccounts',params:[batch,{encoding:'base64',commitment:'confirmed'}]});
          vals=(res2.payload?.result?.value??[]).map(decodeRec); parsed=parseLbPair(vals[0]);
          const trueCenter=binIdToBinArrayIndex(new BN(parsed.activeId)).toNumber();
          hint={mintX:parsed.mintX,mintY:parsed.mintY,vaultX:parsed.vaultX,vaultY:parsed.vaultY,centerIdx:trueCenter}; metaHints.set(pool,hint);
          if(Math.abs(trueCenter-arraySpecs[2].index)<=1)break; arraySpecs=deriveNearbyArrays(poolKey,trueCenter); }
        const slot=res2.payload?.result?.context?.slot??0; const unpackDec=(pkStr,rec,fb)=>{
          if(!rec)return fb;
          try{return unpackMint(new PublicKey(pkStr),rec,rec.owner.equals(TOKEN_2022_PROGRAM_ID)?TOKEN_2022_PROGRAM_ID:TOKEN_PROGRAM_ID).decimals;}
          catch{return fb;}
        }; const decimalsX=unpackDec(parsed.mintX,vals[1],6),decimalsY=unpackDec(parsed.mintY,vals[2],9);
        const quoteSymbol=resolveQuoteSymbol(parsed.mintY,decimalsY); const {activeId,binStep,feeParams}=parsed,binMap=new Map();
        let totalPoolXRaw=0n,totalPoolYRaw=0n; for(let i=0;i<arraySpecs.length;i++){
          const rec=vals[5+i];if(!rec||!rec.owner.equals(PROGRAM))continue; let ba;try{ba=coder.decode('BinArray',rec.data);}catch{continue;}
          const [lo]=getBinArrayLowerUpperBinId(new BN(arraySpecs[i].index)).map(x=>Number(x.toString())); for(let j=0;j<(ba.bins?.length??0);j++){
            const b=ba.bins[j],bid=lo+j,amountXRaw=toUintStr(b.amount_x),amountYRaw=toUintStr(b.amount_y);
            const rawP=toUintStr(b.price),priceQ64Raw=rawP!=='0'?rawP:K.qPrice(bid,BigInt(binStep)).toString();
            totalPoolXRaw+=BigInt(amountXRaw);totalPoolYRaw+=BigInt(amountYRaw);
            const price=q64ToHumanPrice(priceQ64Raw,decimalsX,decimalsY),xHuman=rawToHuman(amountXRaw,decimalsX),yHuman=rawToHuman(amountYRaw,decimalsY);
            binMap.set(bid,{binId:bid,priceQ64Raw,price,amountXRaw,amountYRaw,xHuman,yHuman,valueInQuote:yHuman+xHuman*price,liquiditySupplyRaw:toUintStr(b.liquidity_supply),feeXPerTokenRaw:toUintStr(b.fee_amount_x_per_token_stored),feeYPerTokenRaw:toUintStr(b.fee_amount_y_per_token_stored)});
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
        const nearbyBins=[];for(let off=-40;off<=40;off++)nearbyBins.push(binMap.get(activeId+off)); const now=Date.now(); const market={
          pool,sequence:(hit?.market?.sequence??0)+1,slot,rawHash:`rpc-slot-${slot}`,receivedAt:now,ageSeconds:0,captureSource:'mainnet-rpc-direct',
          mintX:parsed.mintX,mintY:parsed.mintY,vaultX:parsed.vaultX,vaultY:parsed.vaultY,decimalsX,decimalsY,quoteSymbol,
          binStep,activeId,activePrice:activeBin.price,activePriceQ64Raw:activeBin.priceQ64Raw,oracle:parsed.oracle,feeParams,
          totalPoolX:rawToHuman(totalPoolXRaw,decimalsX),totalPoolY:rawToHuman(totalPoolYRaw,decimalsY),exitDepthQuote,nearbyBins,binMap,recentChainTxs:[] };
        cache.set(pool,{fetchedAt:now,market}); if(cache.size>40)cache.delete(cache.keys().next().value);
        onDiagnostic({type:'RPC_SNAPSHOT_OK',pool,slot,durationMs:Date.now()-t0,activeId,exitDepthSol:Number(exitDepthQuote.toFixed(4))}); return market;
      }catch(err){
        onDiagnostic({type:'RPC_SNAPSHOT_ERR',pool,durationMs:Date.now()-t0,error:err.message||'RPC_FETCH_FAILED'}); return hit?.market??null;
      }finally{inFlight.delete(pool);}
    })(); inFlight.set(pool,job); return job; }
  function getCached(pool){
    const hit=cache.get(pool);if(!hit)return null; hit.market.ageSeconds=Math.max(0,Math.round((Date.now()-hit.fetchedAt)/1000)); return hit.market; }
  return {fetchLiveSnapshot,getCached}; }
