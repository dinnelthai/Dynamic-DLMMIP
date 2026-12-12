import test from 'node:test';
import assert from 'node:assert/strict';
import {createPaperHistoryStore} from './paper-history-store.mjs';
const mk=n=>({id:'run',pool:'pool',snapshotCount:n,last:{slot:n,proof:{}},rows:Array.from({length:8},(_,i)=>({mode:String(i),status:'HOLD_ONLY',points:[{slot:n,navYRaw:'100'}]}))});
function fixture(){const files=new Map(),read=async p=>{if(!files.has(p))throw Object.assign(Error('missing'),{code:'ENOENT'});return files.get(p)},atomic=async(p,v)=>files.set(p,JSON.stringify(v));return {files,store:createPaperHistoryStore({read,atomic})}}
test('store verifies a full shard boundary and rejects orphan and damaged records',async()=>{const {files,store}=fixture();let cp=null;for(let n=1;n<=128;n++)cp=await store.append('/run',mk(n),cp);assert.equal((await store.verify('/run',cp)).records,128);const next=await store.append('/run',mk(129),cp);await assert.rejects(()=>store.verify('/run',cp),/PAPER_HISTORY_MISSING_OR_EXTRA/);assert.equal((await store.append('/run',mk(129),cp)).historyHead.recordHash,next.historyHead.recordHash);assert.equal((await store.verify('/run',next)).records,129);await assert.rejects(()=>store.append('/run',{...mk(129),gapCount:1},cp),/PAPER_HISTORY_ORPHAN_CONFLICT/);const key='/run/history-000000.json',rows=JSON.parse(files.get(key));rows[0].slot=99;files.set(key,JSON.stringify(rows));await assert.rejects(()=>store.verify('/run',next),/PAPER_HISTORY_CHAIN/)});
test('checkpoint last record must match stored accounting',async()=>{const {store}=fixture(),cp=await store.append('/run',mk(1),null);assert.equal((await store.verify('/run',cp)).records,1);await assert.rejects(()=>store.verify('/run',{...cp,gapCount:1}),/PAPER_HISTORY_HEAD_MISMATCH/)});

test('tail damage blocks append; older record damage is detected by explicit audit',async()=>{const {files,store}=fixture();const a=await store.append('/run',mk(1),null),b=await store.append('/run',mk(2),a);const key='/run/history-000000.json',records=JSON.parse(files.get(key));records[1].slot=99;files.set(key,JSON.stringify(records));await assert.rejects(()=>store.append('/run',mk(3),b),/PAPER_HISTORY_CHAIN/);records[1].slot=2;records[0].slot=99;files.set(key,JSON.stringify(records));const c=await store.append('/run',mk(3),b);await assert.rejects(()=>store.verify('/run',c),/PAPER_HISTORY_CHAIN/)});

test('report may verify a committed prefix without accepting an uncommitted crash tail',async()=>{const {store}=fixture(),a=await store.append('/run',mk(1),null);await store.append('/run',mk(2),a);const seen=[];assert.equal((await store.verify('/run',a,{committedPrefix:true,onRecord:r=>seen.push(r.sequence)})).records,1);assert.deepEqual(seen,[1]);await assert.rejects(()=>store.verify('/run',a),/PAPER_HISTORY_MISSING_OR_EXTRA/)});

test('pinned report tolerates multiple subsequent records in its final shard',async()=>{const {store}=fixture(),a=await store.append('/run',mk(1),null),b=await store.append('/run',mk(2),a);await store.append('/run',mk(3),b);const seen=[];await store.verify('/run',a,{committedPrefix:true,onRecord:r=>seen.push(r.sequence)});assert.deepEqual(seen,[1]);await assert.rejects(()=>store.verify('/run',a),/PAPER_HISTORY_MISSING_OR_EXTRA/)});

test('recoverOrphan replaces uncommitted mid-shard and shard-boundary tails while rejecting corrupted tails',async()=>{
  const files=new Map(),read=async p=>{if(!files.has(p))throw Object.assign(Error('missing'),{code:'ENOENT'});return files.get(p)},atomic=async(p,v)=>files.set(p,JSON.stringify(v));
  const strict=createPaperHistoryStore({read,atomic});
  const recovering=createPaperHistoryStore({read,atomic,recoverOrphan:true});
  const mkAt=(n,slot=n,extra={})=>({...mk(n),last:{slot,proof:{}},rows:Array.from({length:8},(_,i)=>({mode:String(i),status:'HOLD_ONLY',points:[{slot,navYRaw:'100'}]})),...extra});

  // Mid-shard orphan recovery (sequence 2)
  const a=await strict.append('/run',mkAt(1,10),null);
  await strict.append('/run',mkAt(2,20),a);
  const replacement2=mkAt(2,25,{gapCount:1});
  await assert.rejects(()=>strict.append('/run',replacement2,a),/PAPER_HISTORY_ORPHAN_CONFLICT/);
  const b=await recovering.append('/run',replacement2,a);
  assert.equal((await recovering.verify('/run',b)).records,2);

  // Shard-boundary orphan recovery (sequence 129)
  let cp=b;
  for(let n=3;n<=128;n++)cp=await recovering.append('/run',mkAt(n,100+n),cp);
  await strict.append('/run',mkAt(129,400),cp);
  const replacement129=mkAt(129,500,{gapCount:2});
  const next=await recovering.append('/run',replacement129,cp);
  assert.equal((await recovering.verify('/run',next)).records,129);

  // Corrupt orphan hash/chain must still fail even with recoverOrphan: true
  await strict.append('/run',mkAt(130,600),next);
  const shard1='/run/history-000001.json';
  const arr=JSON.parse(files.get(shard1));
  arr[1].slot=777;
  files.set(shard1,JSON.stringify(arr));
  await assert.rejects(()=>recovering.append('/run',mkAt(130,650,{gapCount:3}),next),/PAPER_HISTORY_CHAIN/);
});
