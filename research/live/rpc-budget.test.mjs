import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm,utimes,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {sharedRpcBudget,nextGrant} from './rpc-budget.mjs';
test('shared reservation spacing and malformed state',()=>{assert.equal(nextGrant(1300,1000,250),1300);assert.equal(nextGrant(900,1000,250),1000);assert.throws(()=>nextGrant(999999,1000,250))});
test('separate instances use same persistent grant state and fail closed at deadline',async()=>{const dir=await mkdtemp(join(tmpdir(),'rpc-budget-'));try{let t=1000;const opts={directory:dir,clock:()=>t,sleep:async n=>{t+=n}};const a=sharedRpcBudget(opts),b=sharedRpcBudget(opts);await a(2000);await b(2000);assert.equal(t,1250);await assert.rejects(a(1300),/RPC_SHARED_BUDGET_TIMEOUT/);await writeFile(join(dir,'grant.lock'),'abandoned');await assert.rejects(b(1400),/RPC_SHARED_BUDGET_TIMEOUT/)}finally{await rm(dir,{recursive:true,force:true})}});
test('recovers dead-PID lock immediately and stale unparseable lock after staleMs, while respecting fresh live-PID lock',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'rpc-budget-stale-'));
  try{
    let t=1000;
    const lockPath=join(dir,'grant.lock');
    // 1. Dead PID lock recovers immediately
    const deadPid=999999999;
    await writeFile(lockPath,`${deadPid}:${Date.now()}`);
    const budget=sharedRpcBudget({directory:dir,staleMs:5000,clock:()=>t,sleep:async n=>{t+=n}});
    await budget(2000);
    assert.equal(t,1000);

    // 2. Fresh live PID lock is NOT broken before staleMs
    await writeFile(lockPath,`${process.pid}:${Date.now()}`);
    await assert.rejects(budget(1500),/RPC_SHARED_BUDGET_TIMEOUT/);

    // 3. Stale live PID lock past staleMs IS recovered
    await writeFile(lockPath,`${process.pid}:${Date.now()-10000}`);
    t=2000;
    await budget(3000);
    assert.equal(t,2000);

    // 4. Stale unparseable lock past staleMs (backdated mtime) IS recovered
    await writeFile(lockPath,'abandoned');
    const oldSec=(Date.now()-10000)/1000;
    await utimes(lockPath,oldSec,oldSec);
    t=3000;
    await budget(4000);
    assert.equal(t,3000);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});
