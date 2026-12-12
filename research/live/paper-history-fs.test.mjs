import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rename,rm,stat,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperHistoryStore,createSnapshotStore} from './paper-history-store.mjs';
import {acquireWriterLock} from './terminal-runtime.mjs';
const state=n=>({id:'fixture',pool:'pool',snapshotCount:n,last:{slot:n,proof:{}},rows:Array.from({length:8},(_,i)=>({mode:String(i),status:'HOLD_ONLY',points:[{slot:n,navYRaw:'100'}]}))});
const read=async(p,max)=>{assert.ok((await stat(p)).size<=max);return readFile(p)};
const atomic=async(p,v)=>{await writeFile(p+'.tmp',JSON.stringify(v),{flag:'wx'});await rename(p+'.tmp',p)};
test('real filesystem shard boundary and interrupted checkpoint retry after reopening',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'paper-history-fs-'));
 try{
  let store=createPaperHistoryStore({read,atomic}),cp=null;
  for(let n=1;n<=128;n++)cp=await store.append(dir,state(n),cp);
  await atomic(join(dir,'checkpoint.json'),cp);
  const orphan=await store.append(dir,state(129),cp);
  // Simulate interruption after archive replacement, before checkpoint replacement.
  store=createPaperHistoryStore({read,atomic});
  const restored=JSON.parse(await readFile(join(dir,'checkpoint.json')));
  await assert.rejects(()=>store.verify(dir,restored),/PAPER_HISTORY_MISSING_OR_EXTRA/);
  await assert.rejects(()=>store.append(dir,{...state(129),gapCount:1},restored),/PAPER_HISTORY_ORPHAN_CONFLICT/);
  const retried=await store.append(dir,state(129),restored);
  assert.equal(retried.historyHead.recordHash,orphan.historyHead.recordHash);
  await atomic(join(dir,'checkpoint.json'),retried);
  assert.equal((await store.verify(dir,retried)).records,129);
 }finally{await rm(dir,{recursive:true,force:true})}
});
test('real filesystem read failure or corrupt shard does not replace existing archive',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'paper-history-fs-'));
 try{
  const store=createPaperHistoryStore({read,atomic}),a=await store.append(dir,state(1),null);
  const shard=join(dir,'history-000000.json');await writeFile(shard,'invalid json');
  await assert.rejects(()=>store.append(dir,state(2),a),SyntaxError);
  assert.equal(await readFile(shard,'utf8'),'invalid json');
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('createSnapshotStore withHistory recovers uncommitted orphan tails across mid-shard and shard boundary on restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'paper-snapshot-recover-'));
 const snapState=(n,slot=n,extra={})=>({...state(n),scope:'PAPER_SNAPSHOT_FIXED_SHARE_ONLY',executionReady:false,pnlReady:false,last:{slot,proof:{}},rows:Array.from({length:8},(_,i)=>({mode:String(i),status:'HOLD_ONLY',points:[{slot,navYRaw:'100'}]})),...extra});
 try{
  const snapStore=createSnapshotStore({read,atomic,withHistory:true});
  const historyReader=createPaperHistoryStore({read});
  let cp=null;
  cp=await snapStore.save(dir,snapState(1,10),null);

  // Crash simulation mid-shard (after shard append of seq 2, before checkpoint update)
  await createPaperHistoryStore({read,atomic}).append(dir,snapState(2,20),cp);
  const reloaded1=await snapStore.load(dir,'fixture','pool');
  cp=await snapStore.save(dir,snapState(2,25,{gapCount:1}),reloaded1);
  assert.equal((await historyReader.verify(dir,cp)).records,2);

  // Advance to shard boundary 128 and simulate crash on seq 129
  for(let n=3;n<=128;n++)cp=await snapStore.save(dir,snapState(n,100+n),cp);
  await createPaperHistoryStore({read,atomic}).append(dir,snapState(129,250),cp);
  const reloaded128=await snapStore.load(dir,'fixture','pool');
  cp=await snapStore.save(dir,snapState(129,300,{gapCount:2}),reloaded128);
  assert.equal((await historyReader.verify(dir,cp)).records,129);
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('acquireWriterLock protects fresh empty lock, cleans stale empty and dead-PID locks, and rejects live-PID lock',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'writer-lock-'));
 const lockPath=join(dir,'writer.lock');
 try{
  // 1. Fresh empty lock must NOT be unlinked prematurely
  await writeFile(lockPath,'');
  await assert.rejects(()=>acquireWriterLock(lockPath,{staleEmptyMs:1500,maxAttempts:2,retryDelayMs:10}),{code:'EEXIST'});
  assert.equal(await readFile(lockPath,'utf8'),'');

  // 2. Stale empty lock past staleEmptyMs IS unlinked and acquired
  const oldSec=(Date.now()-5000)/1000;
  await utimes(lockPath,oldSec,oldSec);
  const h1=await acquireWriterLock(lockPath,{staleEmptyMs:100,maxAttempts:2,retryDelayMs:10});
  await h1.writeFile(String(process.pid));
  await h1.close();

  // 3. Live PID lock is rejected immediately
  await assert.rejects(()=>acquireWriterLock(lockPath,{staleEmptyMs:100,maxAttempts:3,retryDelayMs:10}),{code:'EEXIST'});

  // 4. Dead PID lock is unlinked and acquired
  await writeFile(lockPath,'999999999');
  const h2=await acquireWriterLock(lockPath,{staleEmptyMs:100,maxAttempts:2,retryDelayMs:10});
  await h2.close();
 }finally{await rm(dir,{recursive:true,force:true})}
});
