import {createHash} from 'node:crypto';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {ComputeBudgetProgram,Keypair,PublicKey,SystemProgram,SYSVAR_RENT_PUBKEY,TransactionInstruction,TransactionMessage,VersionedTransaction} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,getAssociatedTokenAddressSync} from '@solana/spl-token';
import {binIdToBinArrayIndex,deriveBinArray,deriveBinArrayBitmapExtension,deriveEventAuthority,toWeightDistribution} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
const BN=anchor.BN,COMPUTE_PROGRAM_ID=ComputeBudgetProgram.programId.toBase58();
const MEMO_PROGRAM_ID=new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const MAX_BINS_PER_WEIGHT_IX=24,INTERNAL_BITMAP_MIN=-512,INTERNAL_BITMAP_MAX=511;
export const DLMM_PROGRAM_ID=PROGRAM.toBase58();
const ixDisc=name=>createHash('sha256').update(`global:${name}`).digest().subarray(0,8); const DISC=Object.freeze({
  swap:ixDisc('swap'),swap2:ixDisc('swap2'),initialize_position:ixDisc('initialize_position'),
  add_liquidity_by_weight:ixDisc('add_liquidity_by_weight'),add_liquidity_by_weight2:ixDisc('add_liquidity_by_weight2'),add_liquidity_one_side:ixDisc('add_liquidity_one_side'),
  remove_liquidity_by_range:ixDisc('remove_liquidity_by_range'),remove_liquidity_by_range2:ixDisc('remove_liquidity_by_range2'),claim_fee:ixDisc('claim_fee'),claim_fee2:ixDisc('claim_fee2'),close_position:ixDisc('close_position'),close_position2:ixDisc('close_position2') });
const sha256Hex=b=>createHash('sha256').update(b).digest('hex');
const curvePubkey=s=>Keypair.fromSeed(createHash('sha256').update(s).digest().subarray(0,32)).publicKey;
const DEFAULT_DRY_RUN_WALLET=curvePubkey('shadow-cockpit:dry-run-trader:v1');
export const SIM_WALLET_PUBKEY=DEFAULT_DRY_RUN_WALLET.toBase58();
export function resolveTraderPubkey(walletAddress){
  if(typeof walletAddress==='string'&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress.trim())){
    try{const pk=new PublicKey(walletAddress.trim());if(PublicKey.isOnCurve(pk.toBytes()))return {pubkey:pk,source:'READONLY_WALLET_PUBKEY'};}catch{}
  }
  return {pubkey:DEFAULT_DRY_RUN_WALLET,source:'SHADOW_EPHEMERAL_PUBKEY'}; }
const slotBlockhash=(pool,slot)=>bs58.encode(createHash('sha256').update(`blockhash:${pool}:${slot??0}`).digest());
const deriveOraclePda=poolKey=>PublicKey.findProgramAddressSync([Buffer.from('oracle'),poolKey.toBuffer()],PROGRAM)[0];
const u64Buf=val=>{const b=Buffer.alloc(8),n=BigInt(val);b.writeBigUInt64LE(n<0n?0n:n>18446744073709551615n?18446744073709551615n:n,0);return b;};
const i32Buf=val=>{const b=Buffer.alloc(4);b.writeInt32LE(Math.trunc(Number(val)||0),0);return b;};
const u16Buf=val=>{const b=Buffer.alloc(2);b.writeUInt16LE(Math.max(0,Math.min(65535,Math.round(Number(val)||0))),0);return b;};
const u32Buf=val=>{const b=Buffer.alloc(4);b.writeUInt32LE(Math.max(0,Math.trunc(Number(val)||0)),0);return b;};
const metaOf=keys=>keys.map(k=>({role:k.role,pubkey:k.pubkey.toBase58(),signer:k.isSigner,writable:k.isWritable}));
const toIx=(keys,data)=>new TransactionInstruction({programId:PROGRAM,keys:keys.map(({pubkey,isSigner,isWritable})=>({pubkey,isSigner,isWritable})),data});
function resolveTokenProg(progHint){
  if(progHint instanceof PublicKey)return progHint.equals(TOKEN_2022_PROGRAM_ID)?TOKEN_2022_PROGRAM_ID:TOKEN_PROGRAM_ID;
  return progHint===TOKEN_2022_PROGRAM_ID.toBase58()?TOKEN_2022_PROGRAM_ID:TOKEN_PROGRAM_ID;
}
export function needsBitmapExtension(arrayIndexes=[],market=null){
  if(market?.bitmapExtensionExists===true)return true;
  return arrayIndexes.some(idx=>idx<INTERNAL_BITMAP_MIN||idx>INTERNAL_BITMAP_MAX);
}
function bitmapExtensionMeta(poolKey,arrayIndexes,market){
  if(!needsBitmapExtension(arrayIndexes,market))return {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'bin_array_bitmap_extension (None)'};
  const extPk=market?.bitmapExtensionAddress?new PublicKey(market.bitmapExtensionAddress):deriveBinArrayBitmapExtension(poolKey,PROGRAM)[0];
  return {pubkey:extPk,isSigner:false,isWritable:true,role:'bin_array_bitmap_extension'};
}
function deriveSpanBinArrays(poolKey,loBin,hiBin){
  const loIdx=binIdToBinArrayIndex(new BN(loBin)).toNumber(),hiIdx=binIdToBinArrayIndex(new BN(hiBin)).toNumber(),out=[];
  for(let idx=loIdx;idx<=hiIdx;idx++)out.push({index:idx,pubkey:deriveBinArray(poolKey,new BN(idx),PROGRAM)[0]}); return out; }
function cuBudgetEntries(computeUnits,microLamports=25000){
  return [
  {ix:ComputeBudgetProgram.setComputeUnitLimit({units:computeUnits}),programLabel:'ComputeBudget',name:'set_compute_unit_limit',discriminatorHex:'02',decodedArgs:{units:computeUnits},accountsMeta:[]},
  {ix:ComputeBudgetProgram.setComputeUnitPrice({microLamports}),programLabel:'ComputeBudget',name:'set_compute_unit_price',discriminatorHex:'03',decodedArgs:{microLamports},accountsMeta:[]}
]; }
function compileUnsignedEnvelope({payer,blockhash,instructions,slot,extraSigners=0,positionRentSol=0,computeUnits=220000,microLamports=25000}){
  const msgV0=new TransactionMessage({payerKey:payer,recentBlockhash:blockhash,instructions:instructions.map(x=>x.ix)}).compileToV0Message();
  const unsignedTx=new VersionedTransaction(msgV0),msgBytes=Buffer.from(msgV0.serialize()),txBytes=Buffer.from(unsignedTx.serialize());
  const totalFeeLamports=(1+extraSigners)*5000+Math.ceil((computeUnits*microLamports)/1e6); return {
    status:'INTERCEPTED_AT_SIGN_GATE',broadcasted:false,signatureVerified:false, allSignaturesZeroed:unsignedTx.signatures.every(s=>s.every(b=>b===0)),
    slotContext:slot??null,recentBlockhash:blockhash,messageHash:sha256Hex(msgBytes),wireHash:sha256Hex(txBytes),
    packetBytes:txBytes.length,packetLimit:1232,withinPacketLimit:txBytes.length<=1232,wireBase64:txBytes.toString('base64'),
    computeUnits,priorityMicroLamports:microLamports,estimatedNetworkFeeLamports:totalFeeLamports,estimatedNetworkFeeSol:totalFeeLamports/1e9,
    positionRentDepositSol:positionRentSol,
    accountTable:msgV0.staticAccountKeys.map((k,idx)=>({index:idx,pubkey:k.toBase58(),signer:msgV0.isAccountSigner(idx),writable:msgV0.isAccountWritable(idx)})),
    instructions:instructions.map((e,idx)=>({index:idx+1,programId:e.ix.programId.toBase58(),programLabel:e.programLabel,name:e.name,discriminatorHex:e.discriminatorHex,dataLength:e.ix.data.length,dataHex:Buffer.from(e.ix.data).toString('hex'),decodedArgs:e.decodedArgs,accounts:e.accountsMeta}))
  }; }
function poolCtx(market,walletAddress){
  const {pubkey:user,source:walletSource}=resolveTraderPubkey(walletAddress);
  const poolKey=new PublicKey(market.pool),mintX=new PublicKey(market.mintX),mintY=new PublicKey(market.mintY);
  const vaultX=new PublicKey(market.vaultX),vaultY=new PublicKey(market.vaultY),eventAuthority=deriveEventAuthority(PROGRAM)[0];
  const tokenProgramX=resolveTokenProg(market.tokenProgramX),tokenProgramY=resolveTokenProg(market.tokenProgramY);
  const usesToken2022=tokenProgramX.equals(TOKEN_2022_PROGRAM_ID)||tokenProgramY.equals(TOKEN_2022_PROGRAM_ID);
  const userAtaX=getAssociatedTokenAddressSync(mintX,user,false,tokenProgramX),userAtaY=getAssociatedTokenAddressSync(mintY,user,false,tokenProgramY);
  return {user,walletSource,poolKey,mintX,mintY,vaultX,vaultY,eventAuthority,tokenProgramX,tokenProgramY,usesToken2022,userAtaX,userAtaY}; }
export function buildSpotSwapXray({market,walletAddress,side,amountInRaw,minAmountOutRaw,sweptBins=[],slippageBps=50}){
  const ctx=poolCtx(market,walletAddress),buy=side==='BUY',oracle=market.oracle?new PublicKey(market.oracle):deriveOraclePda(ctx.poolKey);
  const touched=new Set((sweptBins.length?sweptBins.map(b=>b.binId):[market.activeId]).map(id=>binIdToBinArrayIndex(new BN(id)).toNumber()));
  const binArrays=[...touched].slice(0,6).map(index=>({index,pubkey:deriveBinArray(ctx.poolKey,new BN(index),PROGRAM)[0]}));
  const arrayIndexes=binArrays.map(a=>a.index),bitmapMeta=bitmapExtensionMeta(ctx.poolKey,arrayIndexes,market);
  const computeUnits=180000+binArrays.length*25000,useV2=ctx.usesToken2022;
  const swapKeys=[ {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
    bitmapMeta,
    {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'}, {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
    {pubkey:buy?ctx.userAtaY:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_in'},
    {pubkey:buy?ctx.userAtaX:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_out'},
    {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'}, {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
    {pubkey:oracle,isSigner:false,isWritable:true,role:'oracle'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'host_fee_in (None)'},
    {pubkey:ctx.user,isSigner:true,isWritable:true,role:'user (signer)'}, {pubkey:ctx.tokenProgramX,isSigner:false,isWritable:false,role:'token_x_program'},
    {pubkey:ctx.tokenProgramY,isSigner:false,isWritable:false,role:'token_y_program'},
    ...(useV2?[{pubkey:MEMO_PROGRAM_ID,isSigner:false,isWritable:false,role:'memo_program'}]:[]),
    {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
    ...binArrays.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array[${a.index}]`}))
  ];
  const ixName=useV2?'swap2':'swap',disc=useV2?DISC.swap2:DISC.swap;
  const swapData=useV2?Buffer.concat([disc,u64Buf(amountInRaw),u64Buf(minAmountOutRaw),u32Buf(0)]):Buffer.concat([disc,u64Buf(amountInRaw),u64Buf(minAmountOutRaw)]);
  const swapIx=toIx(swapKeys,swapData); const env=compileUnsignedEnvelope({
    payer:ctx.user,blockhash:slotBlockhash(market.pool,market.slot),slot:market.slot,computeUnits,
    instructions:[...cuBudgetEntries(computeUnits),{ix:swapIx,programLabel:'Meteora DLMM',name:ixName,discriminatorHex:disc.toString('hex'),decodedArgs:{direction:buy?'Quote(Y) -> Base(X) [BUY]':'Base(X) -> Quote(Y) [SELL]',amount_in:String(amountInRaw),min_amount_out:String(minAmountOutRaw),slippage_bps:slippageBps,bin_arrays_traversed:arrayIndexes,bitmap_extension_active:bitmapMeta.isWritable,token_2022:useV2},accountsMeta:metaOf(swapKeys)}]
  });
  return {...env,kind:'SPOT_SWAP',traderPubkey:ctx.user.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID,computeProgramId:COMPUTE_PROGRAM_ID};
}
function lpCommonKeys(ctx,positionKey,spanArrays,market){
  const lower=spanArrays[0];
  const upper=spanArrays.length===1?{index:lower.index+1,pubkey:deriveBinArray(ctx.poolKey,new BN(lower.index+1),PROGRAM)[0]}:spanArrays[spanArrays.length-1];
  const extra=spanArrays.slice(1,-1);
  const bitmapMeta=bitmapExtensionMeta(ctx.poolKey,spanArrays.length===1?[lower.index,upper.index]:spanArrays.map(a=>a.index),market); return [
  {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'}, {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
  bitmapMeta,
  {pubkey:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_x'}, {pubkey:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_y'},
  {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'}, {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
  {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'}, {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
  {pubkey:lower.pubkey,isSigner:false,isWritable:true,role:`bin_array_lower[${lower.index}]`},
  {pubkey:upper.pubkey,isSigner:false,isWritable:true,role:`bin_array_upper[${upper.index}]`},
  {pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender (signer)'}, {pubkey:ctx.tokenProgramX,isSigner:false,isWritable:false,role:'token_x_program'},
  {pubkey:ctx.tokenProgramY,isSigner:false,isWritable:false,role:'token_y_program'},
  {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
  ...extra.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array_mid[${a.index}]`}))
]; }
function lpV2BaseKeys(ctx,positionKey,spanArrays,market,{withMemo=false}={}){
  const bitmapMeta=bitmapExtensionMeta(ctx.poolKey,spanArrays.map(a=>a.index),market);
  return [
    {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'}, {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
    bitmapMeta,
    {pubkey:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_x'}, {pubkey:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_y'},
    {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'}, {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
    {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'}, {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
    {pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender (signer)'}, {pubkey:ctx.tokenProgramX,isSigner:false,isWritable:false,role:'token_x_program'},
    {pubkey:ctx.tokenProgramY,isSigner:false,isWritable:false,role:'token_y_program'},
    ...(withMemo?[{pubkey:MEMO_PROGRAM_ID,isSigner:false,isWritable:false,role:'memo_program'}]:[]),
    {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
    ...spanArrays.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array[${a.index}]`}))
  ];
}
function buildChunkAddInstruction({ctx,market,positionKey,chunkRows,chunkXRaw,chunkYRaw,maxBinSlippage,chunkIndex,totalChunks}){
  const cLo=chunkRows[0].binId,cHi=chunkRows[chunkRows.length-1].binId,spanArrays=deriveSpanBinArrays(ctx.poolKey,cLo,cHi);
  const distBps=chunkRows.map(r=>({
    binId:r.binId,
    xAmountBpsOfTotal:new BN(chunkXRaw>0n?Math.max(0,Math.min(10000,Math.round(Number(BigInt(r.amountXRaw||'0')*10000n/chunkXRaw)))):0),
    yAmountBpsOfTotal:new BN(chunkYRaw>0n?Math.max(0,Math.min(10000,Math.round(Number(BigInt(r.amountYRaw||'0')*10000n/chunkYRaw)))):0)
  }));
  if(chunkXRaw>0n&&distBps.length&&distBps.every(d=>d.xAmountBpsOfTotal.isZero()))distBps[distBps.length-1].xAmountBpsOfTotal=new BN(10000);
  if(chunkYRaw>0n&&distBps.length&&distBps.every(d=>d.yAmountBpsOfTotal.isZero()))distBps[0].yAmountBpsOfTotal=new BN(10000);
  let sdkWeights=[];
  try{if(distBps.length)sdkWeights=toWeightDistribution(new BN(chunkXRaw.toString()),new BN(chunkYRaw.toString()),distBps,market.binStep).map(w=>({binId:w.binId,weight:Math.max(1,Math.min(65535,Number(w.weight)||1))}));}catch{}
  if(!sdkWeights.length)sdkWeights=chunkRows.map(r=>({binId:r.binId,weight:1000}));
  const useV2=ctx.usesToken2022,ixName=useV2?'add_liquidity_by_weight2':'add_liquidity_by_weight',disc=useV2?DISC.add_liquidity_by_weight2:DISC.add_liquidity_by_weight;
  const addKeys=useV2?lpV2BaseKeys(ctx,positionKey,spanArrays,market):lpCommonKeys(ctx,positionKey,spanArrays,market);
  const baseData=Buffer.concat([disc,u64Buf(chunkXRaw),u64Buf(chunkYRaw),i32Buf(market.activeId),i32Buf(maxBinSlippage),u32Buf(sdkWeights.length),...sdkWeights.map(w=>Buffer.concat([i32Buf(w.binId),u16Buf(w.weight)]))]);
  const addData=useV2?Buffer.concat([baseData,u32Buf(0)]):baseData;
  return {
    ix:toIx(addKeys,addData),programLabel:'Meteora DLMM',name:ixName,discriminatorHex:disc.toString('hex'),
    decodedArgs:{chunk_index:chunkIndex+1,chunk_total:totalChunks,lower_bin_id:cLo,upper_bin_id:cHi,bin_count:chunkRows.length,amount_x:chunkXRaw.toString(),amount_y:chunkYRaw.toString(),active_id:market.activeId,max_active_bin_slippage:maxBinSlippage,bin_arrays:spanArrays.map(a=>a.index),weights_preview:sdkWeights.slice(0,8),batched_tx_count:totalChunks,token_2022:useV2},
    accountsMeta:metaOf(addKeys)
  };
}
function tryCompileEnvelope(opts,allowSplit){
  try{return compileUnsignedEnvelope(opts);}
  catch(err){
    if(allowSplit&&err instanceof RangeError&&/overruns/i.test(err.message))return {withinPacketLimit:false};
    throw err;
  }
}
export function buildLpOpenXray({market,walletAddress,positionId,lowerBinId,upperBinId,amountXRaw,amountYRaw,binRows=[],slippageBps=100}){
  const ctx=poolCtx(market,walletAddress),positionKey=curvePubkey(`shadow-cockpit:position:${positionId??Date.now()}`);
  const sortedRows=binRows.length?[...binRows].sort((a,b)=>a.binId-b.binId).slice(0,70):[{binId:lowerBinId,amountXRaw:String(amountXRaw||'0'),amountYRaw:String(amountYRaw||'0')}];
  const effLo=binRows.length?sortedRows[0].binId:lowerBinId,effHi=binRows.length?sortedRows[sortedRows.length-1].binId:upperBinId;
  const width=Math.max(1,Math.min(70,effHi-effLo+1)); const initKeys=[
  {pubkey:ctx.user,isSigner:true,isWritable:true,role:'payer'}, {pubkey:positionKey,isSigner:true,isWritable:true,role:'position (ephemeral keypair)'},
  {pubkey:ctx.poolKey,isSigner:false,isWritable:false,role:'lb_pair'}, {pubkey:ctx.user,isSigner:true,isWritable:false,role:'owner'},
  {pubkey:SystemProgram.programId,isSigner:false,isWritable:false,role:'system_program'},
  {pubkey:SYSVAR_RENT_PUBKEY,isSigner:false,isWritable:false,role:'rent'},
  {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'}
]; const initIx=toIx(initKeys,Buffer.concat([DISC.initialize_position,i32Buf(effLo),i32Buf(width)]));
  const initEntry={ix:initIx,programLabel:'Meteora DLMM',name:'initialize_position',discriminatorHex:DISC.initialize_position.toString('hex'),decodedArgs:{lower_bin_id:effLo,width,total_requested_bins:sortedRows.length},accountsMeta:metaOf(initKeys)};
  const totalX=BigInt(amountXRaw||'0'),totalY=BigInt(amountYRaw||'0');
  const sumRowX=sortedRows.reduce((s,r)=>s+BigInt(r.amountXRaw||'0'),0n),sumRowY=sortedRows.reduce((s,r)=>s+BigInt(r.amountYRaw||'0'),0n);
  const chunks=[]; for(let i=0;i<sortedRows.length;i+=MAX_BINS_PER_WEIGHT_IX)chunks.push(sortedRows.slice(i,i+MAX_BINS_PER_WEIGHT_IX));
  const maxBinSlippage=Math.max(1,Math.ceil(slippageBps/Math.max(1,market.binStep)));
  let remX=totalX,remY=totalY; const addIxs=chunks.map((chunkRows,idx)=>{
    const isLast=idx===chunks.length-1;
    const rawSumX=chunkRows.reduce((s,r)=>s+BigInt(r.amountXRaw||'0'),0n),rawSumY=chunkRows.reduce((s,r)=>s+BigInt(r.amountYRaw||'0'),0n);
    const chunkX=isLast?remX:(sumRowX>0n?(totalX*rawSumX)/sumRowX:0n),chunkY=isLast?remY:(sumRowY>0n?(totalY*rawSumY)/sumRowY:0n);
    remX=remX>chunkX?remX-chunkX:0n; remY=remY>chunkY?remY-chunkY:0n;
    return buildChunkAddInstruction({ctx,market,positionKey,chunkRows,chunkXRaw:chunkX,chunkYRaw:chunkY,maxBinSlippage,chunkIndex:idx,totalChunks:chunks.length});
  });
  const bh=slotBlockhash(market.pool,market.slot),computeUnits=Math.min(1200000,260000+chunks.length*120000);
  let primaryAdds=[...addIxs],overflowAdds=[];
  let env=tryCompileEnvelope({payer:ctx.user,blockhash:bh,slot:market.slot,extraSigners:1,positionRentSol:0.05740608,computeUnits,instructions:[...cuBudgetEntries(computeUnits),initEntry,...primaryAdds]},primaryAdds.length>1);
  while(!env.withinPacketLimit&&primaryAdds.length>1){
    overflowAdds.unshift(primaryAdds.pop());
    const pCu=Math.min(1200000,260000+primaryAdds.length*120000);
    env=tryCompileEnvelope({payer:ctx.user,blockhash:bh,slot:market.slot,extraSigners:1,positionRentSol:0.05740608,computeUnits:pCu,instructions:[...cuBudgetEntries(pCu),initEntry,...primaryAdds]},primaryAdds.length>1);
  }
  const batchedTransactions=[env],followUpAdds=[];
  let idxOverflow=0;
  while(idxOverflow<overflowAdds.length){
    const batch=[overflowAdds[idxOverflow++]];
    while(idxOverflow<overflowAdds.length){
      const cand=[...batch,overflowAdds[idxOverflow]],cCu=Math.min(1200000,180000+cand.length*120000);
      const testEnv=tryCompileEnvelope({payer:ctx.user,blockhash:bh,slot:market.slot,extraSigners:0,positionRentSol:0,computeUnits:cCu,instructions:[...cuBudgetEntries(cCu),...cand]},cand.length>1);
      if(testEnv.withinPacketLimit){batch.push(overflowAdds[idxOverflow++]);}else break;
    }
    const fCu=Math.min(1200000,180000+batch.length*120000);
    batchedTransactions.push(compileUnsignedEnvelope({payer:ctx.user,blockhash:bh,slot:market.slot,extraSigners:0,positionRentSol:0,computeUnits:fCu,instructions:[...cuBudgetEntries(fCu),...batch]}));
    followUpAdds.push(...batch);
  }
  const totalFeeSol=batchedTransactions.reduce((s,tx)=>s+(tx.estimatedNetworkFeeSol||0),0);
  return {...env,estimatedNetworkFeeSol:totalFeeSol,batchedTransactions,batchedTxCount:batchedTransactions.length,withinPacketLimit:batchedTransactions.every(tx=>tx.withinPacketLimit),kind:'LP_OPEN',traderPubkey:ctx.user.toBase58(),positionPubkey:positionKey.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID};
}
export function buildLpCloseXray({market,walletAddress,positionId,lowerBinId,upperBinId,bpsToRemove=10000}){
  const ctx=poolCtx(market,walletAddress),positionKey=curvePubkey(`shadow-cockpit:position:${positionId}`);
  const spanArrays=deriveSpanBinArrays(ctx.poolKey,lowerBinId,upperBinId),commonKeys=lpCommonKeys(ctx,positionKey,spanArrays,market);
  const lowerArr=commonKeys[9],upperArr=commonKeys[10],extraArrays=commonKeys.slice(16);
  const binRemaining=spanArrays.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array[${a.index}]`}));
  const ixs=[...cuBudgetEntries(260000)]; if(bpsToRemove>0){
    const useV2=ctx.usesToken2022,remName=useV2?'remove_liquidity_by_range2':'remove_liquidity_by_range',remDisc=useV2?DISC.remove_liquidity_by_range2:DISC.remove_liquidity_by_range;
    const remKeys=useV2?lpV2BaseKeys(ctx,positionKey,spanArrays,market,{withMemo:true}):commonKeys;
    const remData=useV2?Buffer.concat([remDisc,i32Buf(lowerBinId),i32Buf(upperBinId),u16Buf(bpsToRemove),u32Buf(0)]):Buffer.concat([remDisc,i32Buf(lowerBinId),i32Buf(upperBinId),u16Buf(bpsToRemove)]);
    ixs.push({ix:toIx(remKeys,remData),programLabel:'Meteora DLMM',name:remName,discriminatorHex:remDisc.toString('hex'),decodedArgs:{from_bin_id:lowerBinId,to_bin_id:upperBinId,bps_to_remove:bpsToRemove,bin_arrays:spanArrays.map(a=>a.index),token_2022:useV2},accountsMeta:metaOf(remKeys)});
  }
  if(ctx.usesToken2022){
    const claim2Keys=[
      {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},{pubkey:positionKey,isSigner:false,isWritable:true,role:'position'},
      {pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender (signer)'},{pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'},
      {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},{pubkey:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_x'},
      {pubkey:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_y'},{pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'},
      {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},{pubkey:ctx.tokenProgramX,isSigner:false,isWritable:false,role:'token_program_x'},
      {pubkey:ctx.tokenProgramY,isSigner:false,isWritable:false,role:'token_program_y'},{pubkey:MEMO_PROGRAM_ID,isSigner:false,isWritable:false,role:'memo_program'},
      {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'},{pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
      ...binRemaining
    ];
    ixs.push({ix:toIx(claim2Keys,Buffer.concat([DISC.claim_fee2,i32Buf(lowerBinId),i32Buf(upperBinId),u32Buf(0)])),programLabel:'Meteora DLMM',name:'claim_fee2',discriminatorHex:DISC.claim_fee2.toString('hex'),decodedArgs:{position:positionKey.toBase58(),min_bin_id:lowerBinId,max_bin_id:upperBinId,token_2022:true},accountsMeta:metaOf(claim2Keys)});
  }else{
    const claimKeys=[
      {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},{pubkey:positionKey,isSigner:false,isWritable:true,role:'position'},
      lowerArr,upperArr,{pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender (signer)'},
      {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'},{pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
      {pubkey:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_x'},{pubkey:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_y'},
      {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'},{pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
      {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false,role:'token_program'},
      {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'},{pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
      ...extraArrays
    ];
    ixs.push({ix:toIx(claimKeys,DISC.claim_fee),programLabel:'Meteora DLMM',name:'claim_fee',discriminatorHex:DISC.claim_fee.toString('hex'),decodedArgs:{position:positionKey.toBase58()},accountsMeta:metaOf(claimKeys)});
  }
  if(bpsToRemove>=10000){
    if(ctx.usesToken2022){
      const close2Keys=[
        {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'},
        {pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender'},
        {pubkey:ctx.user,isSigner:false,isWritable:true,role:'rent_receiver'},
        {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'},
        {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'}
      ];
      ixs.push({ix:toIx(close2Keys,DISC.close_position2),programLabel:'Meteora DLMM',name:'close_position2',discriminatorHex:DISC.close_position2.toString('hex'),decodedArgs:{position:positionKey.toBase58(),rent_refund_sol:0.05740608,token_2022:true},accountsMeta:metaOf(close2Keys)});
    }else{
      const closeKeys=[
        {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'}, {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
        lowerArr,upperArr,{pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender'},
        {pubkey:ctx.user,isSigner:false,isWritable:true,role:'rent_receiver'}, {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'},
        {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'}, ...extraArrays
      ];
      ixs.push({ix:toIx(closeKeys,DISC.close_position),programLabel:'Meteora DLMM',name:'close_position',discriminatorHex:DISC.close_position.toString('hex'),decodedArgs:{position:positionKey.toBase58(),rent_refund_sol:0.05740608},accountsMeta:metaOf(closeKeys)});
    }
  }
  const env=compileUnsignedEnvelope({payer:ctx.user,blockhash:slotBlockhash(market.pool,market.slot),slot:market.slot,positionRentSol:bpsToRemove>=10000?-0.05740608:0,computeUnits:260000,instructions:ixs});
  return {...env,kind:bpsToRemove===0?'LP_CLAIM':'LP_CLOSE',traderPubkey:ctx.user.toBase58(),positionPubkey:positionKey.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID};
}
