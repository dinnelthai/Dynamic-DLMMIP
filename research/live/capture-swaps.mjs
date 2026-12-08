import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {PublicKey} from '@solana/web3.js';
import {MAX_READ_TRANSACTION_VERSION,resolveReadMessage} from './transaction-version.mjs';
import {createReadRpc} from './rpc-read.mjs';
const sha=s=>createHash('sha256').update(s).digest('hex'); const assert=(v,m)=>{if(!v)throw Error(m);};
export async function captureSwaps({pool:rawPool,position:rawPosition=null,pages=1,limit=50,before=null,provider='solana-rpc',rootDir='',rpc=null,rpcUrl=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',knownSignatures=null,finalizedTxCache=null,finalizedBlockCache=null}){
  const pool=new PublicKey(rawPool).toBase58();assert(pool===rawPool,'invalid pool');
  const position=rawPosition?new PublicKey(rawPosition).toBase58():null;assert(!position||position!==pool,'position must differ from pool');const indexAddress=position??pool;
  assert(Number.isInteger(pages)&&pages>=1&&pages<=20&&Number.isInteger(limit)&&limit>=1&&limit<=1000,'invalid capture bounds');
  assert(/^[a-zA-Z0-9_-]{1,48}$/.test(provider),'provider must be a non-secret label');
  const endpoint=new URL(rpcUrl);
  assert(endpoint.protocol==='https:'||(endpoint.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)),'RPC requires HTTPS or local HTTP');
  const rawRoot=rootDir?join(rootDir,'data','raw'):join('data','raw');
  await mkdir(rawRoot,{recursive:true,mode:0o700});
  const dir=await mkdtemp(join(rawRoot,'swaps-'));
  const relDir=rootDir?dir.slice(rootDir.endsWith('/')?rootDir.length:rootDir.length+1):dir;
  const manifest={schemaVersion:1,pool,position,indexAddress,provider,commitment:'finalized',requestedAt:new Date().toISOString(),pagesRequested:pages,pageLimit:limit,before:before??null,files:[],gaps:[],signatures:[],blocks:[],status:'PARTIAL',limitations:['Address-indexed bounded sample only; no historical completeness claim.','Block signature lists supply transaction order, not per-bin state.']};
  let id=0; const transport=rpc||createReadRpc(endpoint,{maxBytes:16*1024*1024});
  async function execRpc(method,params,file,cacheMap=null,cacheKey=null){
    const requestedAt=new Date().toISOString(),rid=++id;
    if(cacheMap&&cacheKey&&cacheMap.has(cacheKey)){
      const cachedResult=cacheMap.get(cacheKey),receivedAt=new Date().toISOString();
      const raw=JSON.stringify({jsonrpc:'2.0',id:rid,result:cachedResult});
      await writeFile(join(dir,file),raw,{mode:0o600,flag:'wx'});
      manifest.files.push({file,method,params,requestId:rid,requestedAt,receivedAt,attempts:0,sha256:sha(raw)});
      return cachedResult;
    }
    try{
      const r=await transport({jsonrpc:'2.0',id:rid,method,params}); const raw=r.raw,p=r.payload,receivedAt=new Date().toISOString();
      await writeFile(join(dir,file),raw,{mode:0o600,flag:'wx'});
      manifest.files.push({file,method,params,requestId:rid,requestedAt,receivedAt,attempts:r.attempts,sha256:sha(raw)});
      if(p.result===null)manifest.gaps.push({method,file,reason:'NULL_RESULT'});
      else if(cacheMap&&cacheKey){if(cacheMap.size>=4000)cacheMap.delete(cacheMap.keys().next().value);cacheMap.set(cacheKey,p.result);}
      return p.result;
    }catch(e){manifest.gaps.push({method,file,reason:/^RPC_[A-Z0-9_]+$/.test(e.message)?e.message:'NETWORK_OR_STORAGE_FAILURE',...(Number.isSafeInteger(e.rpcCode)?{rpcCode:e.rpcCode}:{}),...(Number.isSafeInteger(e.attempts)?{attempts:e.attempts}:{})});return null;}
  }
  let cursor=before??undefined;manifest.nextBefore=cursor??null;const seen=new Set(),slots=new Set();
  for(let i=0;i<pages;i++){
    const cfg={commitment:'finalized',limit,...(cursor?{before:cursor}:{})};
    const rows=await execRpc('getSignaturesForAddress',[indexAddress,cfg],'signatures-'+i+'.json');
    if(!Array.isArray(rows)){manifest.gaps.push({reason:'SIGNATURE_PAGE_UNAVAILABLE',page:i});break;}
    if(rows.length>limit){manifest.gaps.push({reason:'SIGNATURE_PAGE_LIMIT_EXCEEDED',page:i});break;}
    if(rows.length===0){manifest.stopReason='EMPTY_PAGE';break;}
    let hitKnownOverlap=false;
    for(const row of rows){
      if(typeof row.signature!=='string'||!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(row.signature)||!Number.isSafeInteger(row.slot)||row.slot<0||seen.has(row.signature)){manifest.gaps.push({reason:'INVALID_OR_DUPLICATE_SIGNATURE',page:i});continue;}
      seen.add(row.signature);slots.add(row.slot);manifest.signatures.push({signature:row.signature,slot:row.slot,err:row.err,blockTime:row.blockTime});
      if(knownSignatures?.has(row.signature))hitKnownOverlap=true;
      const tx=await execRpc('getTransaction',[row.signature,{commitment:'finalized',encoding:'json',maxSupportedTransactionVersion:MAX_READ_TRANSACTION_VERSION}],'tx-'+row.signature+'.json',finalizedTxCache,row.signature);
      if(!tx||tx.slot!==row.slot||tx.transaction?.signatures?.[0]!==row.signature)manifest.gaps.push({signature:row.signature,reason:'TRANSACTION_IDENTITY_OR_AVAILABILITY'});
      else try{resolveReadMessage(tx)}catch(e){manifest.gaps.push({signature:row.signature,reason:'TRANSACTION_MESSAGE_UNSUPPORTED',detail:e.message})}
    }
    const next=rows.at(-1)?.signature;if(!next||next===cursor){manifest.gaps.push({reason:'CURSOR_DID_NOT_ADVANCE',page:i});break;}
    cursor=next;manifest.nextBefore=cursor;
    if(rows.length<limit){manifest.stopReason='SHORT_PAGE';break;}
    if(!before&&hitKnownOverlap){manifest.stopReason='HEAD_OVERLAP_REACHED';break;}
  }
  for(const slot of [...slots].sort((a,b)=>a-b)){
    const b=await execRpc('getBlock',[slot,{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:MAX_READ_TRANSACTION_VERSION}],'block-'+slot+'.json',finalizedBlockCache,slot);
    if(!Array.isArray(b?.signatures)||new Set(b.signatures).size!==b.signatures.length){manifest.gaps.push({slot,reason:'BLOCK_ORDER_UNAVAILABLE'});continue;}
    manifest.blocks.push({slot,file:'block-'+slot+'.json'});
    for(const s of manifest.signatures.filter(s=>s.slot===slot))if(!b.signatures.includes(s.signature))manifest.gaps.push({signature:s.signature,slot,reason:'SIGNATURE_NOT_IN_BLOCK'});
  }
  manifest.stopReason??='PAGE_BUDGET_OR_ERROR';
  manifest.status=!manifest.gaps.length?(manifest.signatures.length?'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED':manifest.stopReason==='EMPTY_PAGE'?'EMPTY_PAGE_OBSERVED_UNVERIFIED':'PARTIAL'):'PARTIAL';
  manifest.completedAt=new Date().toISOString(); await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
  return {directory:relDir,absDirectory:dir,status:manifest.status,signatures:manifest.signatures.length,gaps:manifest.gaps.length,nextBefore:manifest.nextBefore};
}
async function main(){
  const {values}=parseArgs({options:{pool:{type:'string'},position:{type:'string'},pages:{type:'string',default:'1'},limit:{type:'string',default:'50'},before:{type:'string'},provider:{type:'string',default:'solana-rpc'},help:{type:'boolean'}}});
  if(values.help){console.log('SOLANA_RPC_URL=... node research/live/capture-swaps.mjs --pool ADDRESS [--position ADDRESS --pages 1 --limit 50 --before SIGNATURE]');return;}
  const out=await captureSwaps({pool:values.pool,position:values.position,pages:Number(values.pages),limit:Number(values.limit),before:values.before??null,provider:values.provider});
  console.log(JSON.stringify({directory:out.directory,status:out.status,signatures:out.signatures,gaps:out.gaps,nextBefore:out.nextBefore}));
  if(!['BOUNDED_SAMPLE_CAPTURED_UNVERIFIED','EMPTY_PAGE_OBSERVED_UNVERIFIED'].includes(out.status))process.exitCode=1; }
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{console.error('T04 capture blocked: check configuration or local storage.');process.exitCode=1;});
}
