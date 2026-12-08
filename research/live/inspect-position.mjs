import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import anchor from '@coral-xyz/anchor';
import {Connection,PublicKey} from '@solana/web3.js';
import {createProgram,wrapPosition,getBinArrayIndexesCoverage,deriveBinArray,getBinArrayLowerUpperBinId,POSITION_MAX_LENGTH} from './sdk-runtime.mjs';
import {TOKEN_PROGRAM_ID,unpackMint,getExtensionTypes} from '@solana/spl-token';
import {quoteInfo} from './research-contract.mjs';
import {readCapture,PROGRAM,SDK_COMMIT,IDL_BLOB,blob} from './inspect-pool.mjs';
import {IntegerKernel as K} from '../integer.mjs';
import {positionBinFields} from './position-bin-fields.mjs';
const assert=(v,m)=>{if(!v)throw Error(m);}; const key=v=>new PublicKey(v).toBase58();
const raw=v=>{const s=v.toString();assert(/^\d+$/.test(s),'invalid unsigned integer');return s;};
let cachedIdlPath=null,cachedIdl=null,cachedCoder=null,cachedProgram=null;
async function getPositionRuntime(idlPath){
  if(cachedIdlPath!==idlPath||!cachedIdl){
    const bytes=await readFile(idlPath);assert(blob(bytes)===IDL_BLOB,'pinned IDL mismatch');
    const idl=JSON.parse(bytes);assert(idl.address===PROGRAM.toBase58(),'IDL program mismatch');
    cachedIdlPath=idlPath;cachedIdl=idl;cachedCoder=new anchor.BorshAccountsCoder(idl);
    cachedProgram=createProgram(new Connection('http://127.0.0.1:8899','finalized'),{programId:PROGRAM});
  }
  return {idl:cachedIdl,coder:cachedCoder,program:cachedProgram};
}
export async function inspectPositionCapture({capture,idl:idlPath,position:rawPosition,owner:rawOwner=null,observeV2:allowV2=false}){
  assert(capture&&idlPath&&rawPosition,'capture, IDL and position required');
  assert(!allowV2||rawOwner,'V2 observation requires owner');
  const position=key(rawPosition),{idl,coder,program}=await getPositionRuntime(idlPath);
  const {m,accounts}=await readCapture(capture);
  function programAccount(a){const v=accounts.get(a);assert(v&&!v.executable&&v.owner.equals(PROGRAM),'missing or wrong program account: '+a);return v;}
  const pair=coder.decode('LbPair',programAccount(m.pool).data); const miX=key(pair.token_x_mint),miY=key(pair.token_y_mint);
  const report={schemaVersion:1,sdkCommit:SDK_COMMIT,idlBlob:IDL_BLOB,pool:m.pool,position,slot:m.contextSlot,rawHash:m.raw.sha256,status:'PARTIAL',requiredAccounts:[miX,miY,position],limitations:['No historical cash flow, market valuation, reward entitlement or net PnL.','Calculated from supplied capture; no independent live verification.']};
  if(!accounts.get(position)){report.missing=[position];return report;}
  const actual=programAccount(position);
  const disc=idl.accounts.find(a=>a.name==='PositionV2')?.discriminator;
  assert(disc&&actual.data.subarray(0,8).equals(Buffer.from(disc)),'unsupported position account'); const base=coder.decode('PositionV2',actual.data);
  assert(Number.isInteger(base.lower_bin_id)&&Number.isInteger(base.upper_bin_id)&&base.upper_bin_id>=base.lower_bin_id&&base.upper_bin_id-base.lower_bin_id+1<=POSITION_MAX_LENGTH.toNumber(),'invalid position width');
  const pos=wrapPosition(program,new PublicKey(position),actual); assert(pos.lbPair().toBase58()===m.pool,'position pool mismatch');
  const owner=pos.owner().toBase58();if(rawOwner)assert(owner===key(rawOwner),'position owner mismatch');
  const lo=pos.lowerBinId().toNumber(),hi=pos.upperBinId().toNumber(),width=hi-lo+1;
  assert(lo===base.lower_bin_id&&hi===base.upper_bin_id,'SDK/pinned IDL range mismatch');
  report.owner=owner;report.lowerBinId=lo;report.upperBinId=hi;report.operator=pos.operator().toBase58();report.feeOwner=pos.feeOwner().toBase58();report.lockReleasePointRaw=raw(pos.lockReleasePoint());
  report.claimedLifetimeRaw={x:raw(pos.totalClaimedFeeXAmount()),y:raw(pos.totalClaimedFeeYAmount())};
  report.claimedRewardsRaw=pos.totalClaimedRewards().map(raw);
  const arrayEntries=getBinArrayIndexesCoverage(pos.lowerBinId(),pos.upperBinId()).map(index=>({index:index.toNumber(),address:deriveBinArray(new PublicKey(m.pool),index,PROGRAM)[0].toBase58()}));
  report.requiredAccounts.push(...arrayEntries.map(a=>a.address));report.missing=report.requiredAccounts.filter(a=>!accounts.get(a));
  if(report.missing.length)return report;
  function mint(a){const info=accounts.get(a);assert(info&&!info.executable&&info.owner.equals(TOKEN_PROGRAM_ID),'unsupported token program');const v=unpackMint(new PublicKey(a),info,TOKEN_PROGRAM_ID);assert(v.isInitialized&&!getExtensionTypes(v.tlvData).length,'unsupported mint');return v;}
  const x=mint(miX),y=mint(miY),qInfo=quoteInfo(miY);assert(qInfo&&miX!==miY&&y.decimals===qInfo.decimals,'unsupported quote token orientation');
  const shares=pos.liquidityShares(),fees=pos.feeInfos(); assert(shares.length>=width&&fees.length>=width,'position bin data incomplete');
  const bins=new Map(),versions=new Set(); for(const e of arrayEntries){
    const arr=coder.decode('BinArray',programAccount(e.address).data);
    assert(key(arr.lb_pair)===m.pool&&Number(arr.index.toString())===e.index&&arr.bins.length===70,'unsupported/mismatched BinArray');
    if(arr.version!==3&&!(arr.version===2&&allowV2)){report.reason='POSITION_BIN_VERSION_UNSUPPORTED';report.binArrayVersion=arr.version;return report;}
    const [start,end]=getBinArrayLowerUpperBinId(new anchor.BN(e.index)).map(n=>n.toNumber());assert(end-start===69,'invalid array bounds');
    versions.add(arr.version);for(let i=0;i<70;i++)bins.set(start+i,{bin:arr.bins[i],version:arr.version}); }
  const snapshot={sdkCommit:SDK_COMMIT,pool:m.pool,position,slot:m.contextSlot,tokenOrientation:qInfo.orientation,tokenExtensions:false,decimalsX:x.decimals,decimalsY:y.decimals,binStep:raw(pair.bin_step),bins:[]};
  for(let i=0;i<width;i++){
    const id=lo+i,b=bins.get(id),f=fees[i];assert(b&&f,'missing position bin or checkpoint');
    snapshot.bins.push(positionBinFields(b.bin,b.version,id,shares[i],f,{allowV2})); }
  const calc=JSON.parse(K.stringify(K.reconcile(snapshot)));
  report.snapshot=snapshot;report.accounting=calc;report.currentPrincipalRaw={x:calc.totals.principalX,y:calc.totals.principalY};report.pendingFeeRaw={x:calc.totals.feeX,y:calc.totals.feeY};
  report.binArrayVersions=[...versions].sort(); report.status=versions.has(2)?'V2_POSITION_OBSERVATION_UNVERIFIED':'POSITION_CALCULATED_UNVERIFIED';
  if(versions.has(2)){report.scope='WALLET_DISPLAY_ONLY';report.decisionReady=false;report.executionReady=false;report.limitations.push('V2 common fields only; no reward/order semantics, management input, or independent SDK/accounting acceptance.');}
  report.limitations.push('Claimed lifetime fees are historical counters, NOT current wallet balances or additional current NAV.','No replay asOf is assigned from local receipt time; a validated chain-time boundary is required before strategy replay.','SDK wrapper, fee formula, range and version must be cross-checked with actual SDK position data.');
  return report;
}
async function main(){
  const {values}=parseArgs({options:{capture:{type:'string'},idl:{type:'string'},position:{type:'string'},owner:{type:'string'},'observe-v2':{type:'boolean'},help:{type:'boolean'}}});
  if(values.help){console.log('node research/live/inspect-position.mjs --capture DIR --idl FILE --position ADDRESS [--owner WALLET] [--observe-v2]');return;}
  const report=await inspectPositionCapture({capture:values.capture,idl:values.idl,position:values.position,owner:values.owner??null,observeV2:values['observe-v2']===true});
  console.log(JSON.stringify(report,null,2));
  if(!['POSITION_CALCULATED_UNVERIFIED','V2_POSITION_OBSERVATION_UNVERIFIED'].includes(report.status))process.exitCode=1; }
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(e=>{console.error('T05 blocked: '+e.message);process.exitCode=1;});
}
