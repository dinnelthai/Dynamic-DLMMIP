import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptivePolicy,adaptiveIntent} from './paper-adaptive-core.mjs';
const preview={status:'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED',selected:{feasible:true,action:{type:'REPOSITION',spec:{width:4}}}};
test('explicit bounded controls required',()=>{assert.equal(adaptivePolicy({cooldownSeconds:120,maxRebalances:8,maxTurnoverSol:30}).maxRebalances,8);assert.throws(()=>adaptivePolicy({cooldownSeconds:0,maxRebalances:8,maxTurnoverSol:30}));assert.throws(()=>adaptivePolicy({cooldownSeconds:120,maxRebalances:101,maxTurnoverSol:30}))});
test('later capture and repeated T10 selection required',()=>{const one=adaptiveIntent({row:{},preview,slot:10,requestedAt:1000,now:2000,reviewHash:'a'});assert.equal(one.apply,null);const row={pendingAdaptive:one.pending};assert.equal(adaptiveIntent({row,preview,slot:10,requestedAt:3000,now:15000,reviewHash:'b'}).apply,null);assert.equal(adaptiveIntent({row,preview,slot:11,requestedAt:1000,now:15000,reviewHash:'b'}).apply,null);assert.equal(adaptiveIntent({row,preview,slot:11,requestedAt:3000,now:15000,reviewHash:'a'}).apply,preview.selected);assert.equal(adaptiveIntent({row,preview,slot:11,requestedAt:3000,now:15000,reviewHash:'b'}).apply,preview.selected)});
test('reduce starts a new intent; latest feasible spec supersedes old spec',()=>{const row={pendingAdaptive:{action:'REPOSITION',slot:10,createdAt:2000,spec:{width:3}}};const r=adaptiveIntent({row,preview,slot:11,requestedAt:3000,now:15000,reviewHash:'b'});assert.equal(r.apply,preview.selected);assert.equal(r.pending,null);assert.equal(adaptiveIntent({row,preview:{...preview,selected:{feasible:true,action:{type:'REDUCE',fraction:.5}}},slot:11,requestedAt:3000,now:15000}).pending.action,'REDUCE')});

test('early observations do not reset the intent clock',()=>{const a=adaptiveIntent({row:{},preview,slot:10,requestedAt:1000,now:2000,reviewHash:'a'});const b=adaptiveIntent({row:{pendingAdaptive:a.pending},preview,slot:11,requestedAt:3000,now:4000,reviewHash:'b'});assert.equal(b.pending.createdAt,2000);assert.equal(adaptiveIntent({row:{pendingAdaptive:b.pending},preview,slot:12,requestedAt:13000,now:14000,reviewHash:'c'}).apply,preview.selected)});

test('explicit virtual protective withdrawal can be revalidated without claiming scenario feasibility',()=>{const p={...preview,selected:{feasible:false,protectiveExecution:true,action:{type:'REMOVE_AND_HOLD'}}};const a=adaptiveIntent({row:{status:'OPEN_PROXY'},preview:p,slot:10,requestedAt:1000,now:2000,reviewHash:'a'});assert.equal(a.pending.action,'REMOVE_AND_HOLD');assert.equal(adaptiveIntent({row:{status:'OPEN_PROXY',pendingAdaptive:a.pending},preview:p,slot:11,requestedAt:3000,now:15000}).apply,p.selected);assert.equal(adaptiveIntent({row:{status:'OPEN_PROXY'},preview:{...p,selected:{...p.selected,protectiveExecution:false}},slot:10,requestedAt:1000,now:2000}).pending,null)});

test('reentry guard shares cooldown and turnover constraints between preview and commit',async()=>{
 const {reentryBlock}=await import('./paper-adaptive-core.mjs');
 const cfg={cooldownSeconds:15,maxRebalances:2,maxTurnoverSol:3};
 const row={status:'HOLD_ONLY',entries:1,lastActionTime:10,rebalances:0,turnoverYRaw:'0'};
 assert.equal(reentryBlock(row,cfg,24),'PAPER_ADAPTIVE_REENTRY_COOLDOWN');
 assert.equal(reentryBlock(row,cfg,25),null);
 assert.equal(reentryBlock({...row,rebalances:2},cfg,25),'PAPER_ADAPTIVE_REENTRY_BUDGET');
 assert.equal(reentryBlock({...row,turnoverYRaw:'3000000000'},cfg,25),'PAPER_ADAPTIVE_REENTRY_BUDGET');
 assert.equal(reentryBlock({...row,status:'OPEN_PROXY'},cfg,25),null);
});

test('LIVE-2: restoreVirtualModel guards 0-liquidity truncated bins and empty OPEN_PROXY bins',async()=>{
 const {restoreVirtualModel}=await import('./paper-adaptive-core.mjs'),{Engine:E}=await import('../engine.mjs');
 const Q=1n<<64n,pool='A'.repeat(32),mintX='B'.repeat(32),mintY='So11111111111111111111111111111111111111112',rawHash='a'.repeat(64);
 const identity={pool,mintX,mintY,slot:2,rawHash,sdkCommit:'1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1',idlBlob:'idl',activeId:0,binStep:100,orientation:'MEME_X_SOL_Y',status:'IDENTITY_CHECKED_UNVERIFIED',sides:[{mint:mintX,decimals:6},{mint:mintY,decimals:9}]};
 const bin0={binId:0,version:3,amountXRaw:'1',amountYRaw:'0',liquiditySupplyRaw:String(100n*Q),priceQ64Raw:String(Q),feeXPerTokenRaw:'0',feeYPerTokenRaw:'0',openOrderAmountRaw:'0',totalProcessingOrderAmountRaw:'0',processedOrderRemainingAmountRaw:'0'};
 const bins70=Array.from({length:70},(_,binId)=>binId===1?{...bin0,binId:1,amountXRaw:'1000000'}:{...bin0,binId});
 const snapshot={identity,bins:{...identity,status:'BITMAP_COVERAGE_CHECKED_UNVERIFIED',coverage:{expected:1,decoded:1,missing:0,unsupported:0},arrays:[{version:3,bins:bins70}]},proof:{path:'data/raw/2',manifestHash:rawHash,accountsHash:rawHash,requestedAt:new Date(20000).toISOString(),receivedAt:new Date(21000).toISOString()}};
 const cfg=E.config({anchorPrice:1,binStepBps:100,minSolReserve:0,maxLossSol:10,maxInventoryTokens:1000000,maxInventoryRatio:1,maxBinShare:.1});
 const obs=[1,6,11].map(t=>{const e={type:'MARKET',id:'m'+t,t,pool,references:[{pool:'r1',price:1,depth:10,availableAt:t},{pool:'r2',price:1,depth:10,availableAt:t}],exitDepth:10,tokenSafe:true,holderShare:.1,holderOutflow:0,buyImbalance:0,flowSol:10,flowWindowSeconds:60};return {...e,ref:E.reference(e,cfg)}});
 const reviewed={cfg,latest:obs.at(-1),observations:obs,asOf:12};
 const baseState={pool,frozenAt:1000,capital:{xRaw:'1000000',yRaw:'1000000000'},adaptiveRequest:{goal:'balanced'}};
 const pt={slot:2,walletXRaw:'1000000',walletYRaw:'1000000000',feeXRaw:'0',feeYRaw:'0',costYRaw:'0',priceQ64Raw:String(Q),peakYRaw:'2000000000',navYRaw:'2000000000'};
 const rowEmpty={mode:'adaptive',status:'OPEN_PROXY',initialNavYRaw:'2000000000',points:[pt],mapping:{rows:[]}};
 assert.throws(()=>restoreVirtualModel({state:baseState,row:rowEmpty,snapshot,reviewed}),/PAPER_ADAPTIVE_EMPTY_POSITION/);
 const rowZeroOnly={...rowEmpty,mapping:{rows:[{binId:0,shareRaw:String(Q)}]}};
 assert.throws(()=>restoreVirtualModel({state:baseState,row:rowZeroOnly,snapshot,reviewed}),/PAPER_ADAPTIVE_EMPTY_POSITION/);
 const rowMixed={...rowEmpty,mapping:{rows:[{binId:0,shareRaw:String(Q)},{binId:1,shareRaw:String(Q)}]}};
 const {model}=restoreVirtualModel({state:baseState,row:rowMixed,snapshot,reviewed});
 assert.equal(model.status,'OPEN');
 assert.equal(model.bins.length,1);
 assert.equal(model.bins[0].id,1);
});

test('LIVE-3: remapAdaptive validates estimatedOperationCostSol and reserves exitCostSol before mapAllocation',async()=>{
 const {remapAdaptive}=await import('./paper-adaptive-core.mjs');
 const Q=1n<<64n,pool='A'.repeat(32),mintX='B'.repeat(32),mintY='So11111111111111111111111111111111111111112',rawHash='a'.repeat(64);
 const identity={pool,mintX,mintY,slot:2,rawHash,sdkCommit:'1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1',idlBlob:'idl',activeId:0,binStep:100,orientation:'MEME_X_SOL_Y',status:'IDENTITY_CHECKED_UNVERIFIED',sides:[{mint:mintX,decimals:6},{mint:mintY,decimals:9}]};
 const baseBin={version:3,amountXRaw:'0',amountYRaw:'10000000000',liquiditySupplyRaw:String(1000n*Q),priceQ64Raw:String(Q),feeXPerTokenRaw:'0',feeYPerTokenRaw:'0',openOrderAmountRaw:'0',totalProcessingOrderAmountRaw:'0',processedOrderRemainingAmountRaw:'0'};
 const bins=Array.from({length:70},(_,i)=>i===0?{...baseBin,binId:-1}:i===1?{...baseBin,binId:0,amountXRaw:'10000000'}:{...baseBin,binId:i});
 const snapshot={identity,bins:{...identity,status:'BITMAP_COVERAGE_CHECKED_UNVERIFIED',coverage:{expected:1,decoded:1,missing:0,unsupported:0},arrays:[{version:3,bins}]},proof:{path:'data/raw/2',manifestHash:rawHash,accountsHash:rawHash,requestedAt:new Date(20000).toISOString(),receivedAt:new Date(21000).toISOString()}};
 const row={mode:'adaptive',status:'OPEN_PROXY',rebalances:0,entries:1,initialNavYRaw:'1000000000',points:[{slot:2,walletXRaw:'0',walletYRaw:'100000000',principalXRaw:'0',principalYRaw:'900000000',feeXRaw:'0',feeYRaw:'0',costYRaw:'0',priceQ64Raw:String(Q),peakYRaw:'1000000000',navYRaw:'1000000000'}]};
 const state={policy:{exitCostSolRaw:'200000000',maxLossSolRaw:'500000000',maxDrawdownBps:5000}};
 const cfg={operationCostSol:0,minSolReserve:0.01,maxRebalances:8,maxTurnoverSol:30,maxBinShare:.1};
 const badCost={action:{type:'REPOSITION'},allocation:{bins:[{binId:-1,meme:0,sol:.5}]}};
 assert.throws(()=>remapAdaptive({row,selected:badCost,snapshot,state,cfg}),/PAPER_ADAPTIVE_COST_INVALID/);
 assert.throws(()=>remapAdaptive({row,selected:{...badCost,estimatedOperationCostSol:-0.01},snapshot,state,cfg}),/PAPER_ADAPTIVE_COST_INVALID/);
 const res=remapAdaptive({row,selected:{...badCost,estimatedOperationCostSol:0},snapshot,state,cfg});
 assert.equal(res.status,'OPEN_PROXY');
 assert.ok(res.walletY>=200000000n);
});
