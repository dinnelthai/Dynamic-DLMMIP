import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine as E} from '../engine.mjs';
import {targetPoolReference} from './review-observations.mjs';
const cfg=E.config(),q=1n<<64n,now=100000;
const m={pool:'target',receivedAt:now,rawHash:'a'.repeat(64),activeId:0,decimalsX:9,decimalsY:9,bins:[
 {binId:0,priceQ64Raw:String(q),amountYRaw:'1000000000'},
 {binId:-1,priceQ64Raw:String(q*99n/100n),amountYRaw:'3000000000'},
 {binId:-2,priceQ64Raw:String(q*97n/100n),amountYRaw:'9000000000'},
 {binId:1,priceQ64Raw:String(q*101n/100n),amountYRaw:'9000000000'}]};
test('target fallback marks active price and contiguous observed SOL depth',()=>{
 const targetReference=targetPoolReference(m,now);
 assert.equal(targetReference.price,1);assert.equal(targetReference.depth,4);
 const e={pool:m.pool,t:100,references:[],targetReference};
 const r=E.reference(e,cfg);
 assert.equal(r.valid,true);assert.equal(r.basis,'TARGET_POOL');assert.equal(r.divergence,null);
 assert.equal(E.reference({...e,t:221},cfg).valid,false);
 assert.equal(E.reference({...e,targetReference:{...targetReference,depth:0}},cfg).valid,false);
 assert.equal(E.reference({...e,targetReference:{...targetReference,pool:'wrong'}},cfg).valid,false);
});
test('single and multi reference preference, divergence and confidence margins',()=>{
 const a={pool:'a',price:1,depth:10,availableAt:100},b={...a,pool:'b',price:1.01};
 const e={pool:m.pool,t:100,targetReference:targetPoolReference(m,now)};
 const single=E.reference({...e,references:[a]},cfg),multi=E.reference({...e,references:[a,b]},cfg);
 assert.equal(single.basis,'SINGLE_POOL');assert.equal(multi.basis,'MULTI_POOL');
 assert.equal(E.reference({...e,references:[a,{...b,price:2}]},cfg).reason,'REFERENCE_DIVERGENCE');
 assert.equal(E.referenceUncertainty({market:{ref:single}},cfg),cfg.uncertaintySol*1.25);
 assert.equal(E.referenceUncertainty({market:{ref:multi}},cfg),cfg.uncertaintySol);
 assert.equal(E.referenceUncertainty({market:{ref:{confidence:'LOW'}}},cfg),cfg.uncertaintySol*1.5);
 assert.equal(E.referenceUncertainty({market:{ref:{confidence:'LOW'},paperTargetMode:true}},cfg),cfg.uncertaintySol*1.85);
});

test('paperTargetMode corroborates matching independent references and caps divergent reference uncertainty',()=>{
 const targetReference=targetPoolReference(m,now);
 const a={pool:'a',price:1.005,depth:10,availableAt:100,observedAt:99};
 const b={pool:'b',price:0.998,depth:10,availableAt:100,observedAt:99};
 const baseEvt={pool:m.pool,t:100,paperTargetMode:true,targetReference,tokenSafe:true,holderShare:0.2,holderOutflow:0.01,flowSol:20};
 const single=E.reference({...baseEvt,references:[a]},cfg);
 assert.equal(single.valid,true);assert.equal(single.basis,'TARGET_CORROBORATED_SINGLE');assert.equal(single.confidence,'MEDIUM');assert.equal(single.referenceDivergent,false);
 const multi=E.reference({...baseEvt,references:[a,b]},cfg);
 assert.equal(multi.valid,true);assert.equal(multi.basis,'TARGET_CORROBORATED_MULTI');assert.equal(multi.confidence,'HIGHER');assert.equal(multi.pools.length,3);
 assert.equal(E.referenceUncertainty({market:{...baseEvt,ref:multi},history:[1,2,3]},cfg),cfg.uncertaintySol);
 const div=E.reference({...baseEvt,references:[{...a,price:1.25}]},cfg);
 assert.equal(div.valid,true);assert.equal(div.basis,'TARGET_POOL');assert.equal(div.confidence,'LOW');assert.equal(div.referenceDivergent,true);
 assert.equal(E.referenceUncertainty({market:{...baseEvt,ref:div},history:[1,2,3]},cfg),cfg.uncertaintySol*2);
});

test('LIVE-6: targetPoolReference bounds decimalsX 0..18 and causalSwapProxyMarkout guards underflow',async()=>{
 const {causalSwapProxyMarkout}=await import('./review-observations.mjs');
 assert.throws(()=>targetPoolReference({...m,decimalsX:19},now),/PAPER_TARGET_CAPTURE_INVALID/);
 assert.throws(()=>targetPoolReference({...m,decimalsX:-1},now),/PAPER_TARGET_CAPTURE_INVALID/);
 const hist={status:'CAPTURED_UNVERIFIED',receivedAt:now,evidence:{decoded:{
  pool:'target',position:null,status:'EVENTS_DECODED_UNVERIFIED',gaps:[],
  transactions:[{signature:'s1',slot:1,success:true,blockTime:65},{signature:'s2',slot:2,success:true,blockTime:65}],
  events:[
   {id:'e1',signature:'s1',pool:'target',slot:1,blockTime:65,direction:'X_TO_Y',swapForY:true,amountInRaw:'1000000000000000000',amountOutRaw:'1'},
   {id:'e2',signature:'s2',pool:'target',slot:2,blockTime:65,direction:'X_TO_Y',swapForY:true,amountInRaw:'1000000000',amountOutRaw:'1000000000'}
  ]
 }}};
 assert.equal(causalSwapProxyMarkout(hist,{...m,slot:10,decimalsX:19},1,now),null);
 const mk=causalSwapProxyMarkout(hist,{...m,slot:10,decimalsX:18},1,now);
 assert.ok(mk&&Number.isFinite(mk.bid.bps));
});
