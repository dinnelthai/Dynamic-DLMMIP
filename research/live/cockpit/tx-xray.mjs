import {createHash} from 'node:crypto';
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import {ComputeBudgetProgram,Keypair,PublicKey,SystemProgram,SYSVAR_RENT_PUBKEY,TransactionInstruction,TransactionMessage,VersionedTransaction} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync} from '@solana/spl-token';
import {binIdToBinArrayIndex,deriveBinArray,deriveEventAuthority,toWeightDistribution} from '../sdk-runtime.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
const BN=anchor.BN,COMPUTE_PROGRAM_ID=ComputeBudgetProgram.programId.toBase58();
export const DLMM_PROGRAM_ID=PROGRAM.toBase58();
const ixDisc=name=>createHash('sha256').update(`global:${name}`).digest().subarray(0,8); const DISC=Object.freeze({
  swap:ixDisc('swap'),initialize_position:ixDisc('initialize_position'),
  add_liquidity_by_weight:ixDisc('add_liquidity_by_weight'),add_liquidity_one_side:ixDisc('add_liquidity_one_side'),
  remove_liquidity_by_range:ixDisc('remove_liquidity_by_range'),claim_fee:ixDisc('claim_fee'),close_position:ixDisc('close_position') });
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
function deriveSpanBinArrays(poolKey,loBin,hiBin){
  const loIdx=binIdToBinArrayIndex(new BN(loBin)).toNumber(); const hiIdx=Math.max(loIdx+1,binIdToBinArrayIndex(new BN(hiBin)).toNumber()); const out=[];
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
  const userAtaX=getAssociatedTokenAddressSync(mintX,user,false,TOKEN_PROGRAM_ID),userAtaY=getAssociatedTokenAddressSync(mintY,user,false,TOKEN_PROGRAM_ID);
  return {user,walletSource,poolKey,mintX,mintY,vaultX,vaultY,eventAuthority,userAtaX,userAtaY}; }
export function buildSpotSwapXray({market,walletAddress,side,amountInRaw,minAmountOutRaw,sweptBins=[],slippageBps=50}){
  const ctx=poolCtx(market,walletAddress),buy=side==='BUY',oracle=market.oracle?new PublicKey(market.oracle):deriveOraclePda(ctx.poolKey);
  const touched=new Set((sweptBins.length?sweptBins.map(b=>b.binId):[market.activeId]).map(id=>binIdToBinArrayIndex(new BN(id)).toNumber()));
  const binArrays=[...touched].slice(0,6).map(index=>({index,pubkey:deriveBinArray(ctx.poolKey,new BN(index),PROGRAM)[0]}));
  const computeUnits=180000+binArrays.length*25000; const swapKeys=[ {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
  {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'bin_array_bitmap_extension (None)'},
  {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'}, {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
  {pubkey:buy?ctx.userAtaY:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_in'},
  {pubkey:buy?ctx.userAtaX:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_out'},
  {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'}, {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
  {pubkey:oracle,isSigner:false,isWritable:true,role:'oracle'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'host_fee_in (None)'},
  {pubkey:ctx.user,isSigner:true,isWritable:true,role:'user (signer)'}, {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false,role:'token_x_program'},
  {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false,role:'token_y_program'},
  {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
  ...binArrays.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array[${a.index}]`}))
]; const swapIx=toIx(swapKeys,Buffer.concat([DISC.swap,u64Buf(amountInRaw),u64Buf(minAmountOutRaw)])); const env=compileUnsignedEnvelope({
    payer:ctx.user,blockhash:slotBlockhash(market.pool,market.slot),slot:market.slot,computeUnits,
    instructions:[...cuBudgetEntries(computeUnits),{ix:swapIx,programLabel:'Meteora DLMM',name:'swap',discriminatorHex:DISC.swap.toString('hex'),decodedArgs:{direction:buy?'Quote(Y) -> Base(X) [BUY]':'Base(X) -> Quote(Y) [SELL]',amount_in:String(amountInRaw),min_amount_out:String(minAmountOutRaw),slippage_bps:slippageBps,bin_arrays_traversed:binArrays.map(a=>a.index)},accountsMeta:metaOf(swapKeys)}]
  });
  return {...env,kind:'SPOT_SWAP',traderPubkey:ctx.user.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID,computeProgramId:COMPUTE_PROGRAM_ID};
}
function lpCommonKeys(ctx,positionKey,spanArrays){
  const lower=spanArrays[0],upper=spanArrays[spanArrays.length-1],extra=spanArrays.slice(1,-1); return [
  {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'}, {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
  {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'bin_array_bitmap_extension (None)'},
  {pubkey:ctx.userAtaX,isSigner:false,isWritable:true,role:'user_token_x'}, {pubkey:ctx.userAtaY,isSigner:false,isWritable:true,role:'user_token_y'},
  {pubkey:ctx.vaultX,isSigner:false,isWritable:true,role:'reserve_x'}, {pubkey:ctx.vaultY,isSigner:false,isWritable:true,role:'reserve_y'},
  {pubkey:ctx.mintX,isSigner:false,isWritable:false,role:'token_x_mint'}, {pubkey:ctx.mintY,isSigner:false,isWritable:false,role:'token_y_mint'},
  {pubkey:lower.pubkey,isSigner:false,isWritable:true,role:`bin_array_lower[${lower.index}]`},
  {pubkey:upper.pubkey,isSigner:false,isWritable:true,role:`bin_array_upper[${upper.index}]`},
  {pubkey:ctx.user,isSigner:true,isWritable:false,role:'sender (signer)'}, {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false,role:'token_x_program'},
  {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false,role:'token_y_program'},
  {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'},
  ...extra.map(a=>({pubkey:a.pubkey,isSigner:false,isWritable:true,role:`bin_array_mid[${a.index}]`}))
]; }
export function buildLpOpenXray({market,walletAddress,positionId,lowerBinId,upperBinId,amountXRaw,amountYRaw,binRows=[],slippageBps=100}){
  const ctx=poolCtx(market,walletAddress),positionKey=curvePubkey(`shadow-cockpit:position:${positionId??Date.now()}`);
  const clipped=binRows.slice(0,24),effLo=clipped.length?clipped[0].binId:lowerBinId,effHi=clipped.length?clipped[clipped.length-1].binId:upperBinId;
  const width=Math.max(1,effHi-effLo+1),spanArrays=deriveSpanBinArrays(ctx.poolKey,effLo,effHi); const initKeys=[
  {pubkey:ctx.user,isSigner:true,isWritable:true,role:'payer'}, {pubkey:positionKey,isSigner:true,isWritable:true,role:'position (ephemeral keypair)'},
  {pubkey:ctx.poolKey,isSigner:false,isWritable:false,role:'lb_pair'}, {pubkey:ctx.user,isSigner:true,isWritable:false,role:'owner'},
  {pubkey:SystemProgram.programId,isSigner:false,isWritable:false,role:'system_program'},
  {pubkey:SYSVAR_RENT_PUBKEY,isSigner:false,isWritable:false,role:'rent'},
  {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'}, {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'}
]; const initIx=toIx(initKeys,Buffer.concat([DISC.initialize_position,i32Buf(effLo),i32Buf(width)]));
  const totalX=BigInt(amountXRaw||'0'),totalY=BigInt(amountYRaw||'0'); const distBps=clipped.map(r=>({
    binId:r.binId, xAmountBpsOfTotal:new BN(totalX>0n?Math.max(0,Math.min(10000,Math.round(Number(BigInt(r.amountXRaw||'0')*10000n/totalX)))):0),
    yAmountBpsOfTotal:new BN(totalY>0n?Math.max(0,Math.min(10000,Math.round(Number(BigInt(r.amountYRaw||'0')*10000n/totalY)))):0)
  })); if(totalX>0n&&distBps.length&&distBps.every(d=>d.xAmountBpsOfTotal.isZero()))distBps[distBps.length-1].xAmountBpsOfTotal=new BN(10000);
  if(totalY>0n&&distBps.length&&distBps.every(d=>d.yAmountBpsOfTotal.isZero()))distBps[0].yAmountBpsOfTotal=new BN(10000); let sdkWeights=[];
  try{if(distBps.length)sdkWeights=toWeightDistribution(new BN(totalX.toString()),new BN(totalY.toString()),distBps,market.binStep).map(w=>({binId:w.binId,weight:Math.max(1,Math.min(65535,Number(w.weight)||1))}));}catch{}
  if(!sdkWeights.length)sdkWeights=(clipped.length?clipped:[{binId:effLo}]).map(r=>({binId:r.binId,weight:1000}));
  const maxBinSlippage=Math.max(1,Math.ceil(slippageBps/Math.max(1,market.binStep))); const addKeys=lpCommonKeys(ctx,positionKey,spanArrays);
  const addData=Buffer.concat([DISC.add_liquidity_by_weight,u64Buf(totalX),u64Buf(totalY),i32Buf(market.activeId),i32Buf(maxBinSlippage),u32Buf(sdkWeights.length),...sdkWeights.map(w=>Buffer.concat([i32Buf(w.binId),u16Buf(w.weight)]))]);
  const addIx=toIx(addKeys,addData),computeUnits=380000; const env=compileUnsignedEnvelope({
    payer:ctx.user,blockhash:slotBlockhash(market.pool,market.slot),slot:market.slot,extraSigners:1,positionRentSol:0.05740608,computeUnits, instructions:[
    ...cuBudgetEntries(computeUnits),
    {ix:initIx,programLabel:'Meteora DLMM',name:'initialize_position',discriminatorHex:DISC.initialize_position.toString('hex'),decodedArgs:{lower_bin_id:effLo,width,total_requested_bins:binRows.length||width},accountsMeta:metaOf(initKeys)},
    {ix:addIx,programLabel:'Meteora DLMM',name:'add_liquidity_by_weight',discriminatorHex:DISC.add_liquidity_by_weight.toString('hex'),decodedArgs:{amount_x:totalX.toString(),amount_y:totalY.toString(),active_id:market.activeId,max_active_bin_slippage:maxBinSlippage,bin_arrays:spanArrays.map(a=>a.index),weights_preview:sdkWeights.slice(0,8),batched_tx_count:Math.max(1,Math.ceil((binRows.length||1)/24))},accountsMeta:metaOf(addKeys)}
  ] });
  return {...env,kind:'LP_OPEN',traderPubkey:ctx.user.toBase58(),positionPubkey:positionKey.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID};
}
export function buildLpCloseXray({market,walletAddress,positionId,lowerBinId,upperBinId,bpsToRemove=10000}){
  const ctx=poolCtx(market,walletAddress),positionKey=curvePubkey(`shadow-cockpit:position:${positionId}`);
  const spanArrays=deriveSpanBinArrays(ctx.poolKey,lowerBinId,upperBinId),commonKeys=lpCommonKeys(ctx,positionKey,spanArrays);
  const ixs=[...cuBudgetEntries(260000)]; if(bpsToRemove>0){
    const remIx=toIx(commonKeys,Buffer.concat([DISC.remove_liquidity_by_range,i32Buf(lowerBinId),i32Buf(upperBinId),u16Buf(bpsToRemove)]));
    ixs.push({ix:remIx,programLabel:'Meteora DLMM',name:'remove_liquidity_by_range',discriminatorHex:DISC.remove_liquidity_by_range.toString('hex'),decodedArgs:{from_bin_id:lowerBinId,to_bin_id:upperBinId,bps_to_remove:bpsToRemove,bin_arrays:spanArrays.map(a=>a.index)},accountsMeta:metaOf(commonKeys)});
  }
  const claimKeys=[commonKeys[0],commonKeys[1],commonKeys[9],commonKeys[10],commonKeys[5],commonKeys[6],commonKeys[3],commonKeys[4],commonKeys[11],commonKeys[12],commonKeys[14],commonKeys[15],...commonKeys.slice(16)];
  ixs.push({ix:toIx(claimKeys,DISC.claim_fee),programLabel:'Meteora DLMM',name:'claim_fee',discriminatorHex:DISC.claim_fee.toString('hex'),decodedArgs:{position:positionKey.toBase58()},accountsMeta:metaOf(claimKeys)});
  if(bpsToRemove>=10000){
    const closeKeys=[ {pubkey:positionKey,isSigner:false,isWritable:true,role:'position'}, {pubkey:ctx.poolKey,isSigner:false,isWritable:true,role:'lb_pair'},
    {pubkey:ctx.user,isSigner:true,isWritable:true,role:'sender'}, {pubkey:commonKeys[9].pubkey,isSigner:false,isWritable:true,role:commonKeys[9].role},
    {pubkey:commonKeys[10].pubkey,isSigner:false,isWritable:true,role:commonKeys[10].role},
    {pubkey:ctx.user,isSigner:false,isWritable:true,role:'rent_receiver'}, {pubkey:ctx.eventAuthority,isSigner:false,isWritable:false,role:'event_authority'},
    {pubkey:PROGRAM,isSigner:false,isWritable:false,role:'program'}, ...commonKeys.slice(16)
  ];
    ixs.push({ix:toIx(closeKeys,DISC.close_position),programLabel:'Meteora DLMM',name:'close_position',discriminatorHex:DISC.close_position.toString('hex'),decodedArgs:{position:positionKey.toBase58(),rent_refund_sol:0.05740608},accountsMeta:metaOf(closeKeys)});
  }
  const env=compileUnsignedEnvelope({payer:ctx.user,blockhash:slotBlockhash(market.pool,market.slot),slot:market.slot,positionRentSol:bpsToRemove>=10000?-0.05740608:0,computeUnits:260000,instructions:ixs});
  return {...env,kind:bpsToRemove===0?'LP_CLAIM':'LP_CLOSE',traderPubkey:ctx.user.toBase58(),positionPubkey:positionKey.toBase58(),walletSource:ctx.walletSource,programId:DLMM_PROGRAM_ID};
}
