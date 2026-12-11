// Engine determinism, accounting conservation, and facade parity tests across synthetic fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine,createResearchEngine} from './engine.mjs';
import {engineSourcePaths} from './engine-source-paths.mjs';
import {readFile,readdir} from 'node:fs/promises';
const requests=[{"entry":"holding","meme":50000,"sol":5,"initialPrice":0.0001},{"entry":"sol","meme":0,"sol":10,"initialPrice":0.0001},{"entry":"position","meme":1000,"sol":5,"initialPrice":0.0001,"positionBins":[{"id":-1,"x":0,"y":1},{"id":1,"x":5000,"y":0}],"pendingFeeX":1,"pendingFeeY":0.001}];
const kinds=['range','up','down','crash'];
for(const kind of kinds){
 for(const req of requests){
  test('engine determinism and accounting conservation '+kind+' '+req.entry,()=>{
   const cfg={executionDelaySeconds:0,forecastSteps:4};
   const first=Engine.compare(structuredClone(req),Engine.demo(kind),cfg);
   const second=Engine.compare(structuredClone(req),Engine.demo(kind),cfg);
   assert.deepStrictEqual(first,second);
   assert.equal(JSON.stringify(first),JSON.stringify(second));
   assert.equal(first.results.length,7);
   for(const run of first.runs){
    assert.ok(Number.isFinite(run.report.nav)&&run.report.nav>=0);
    assert.ok(Math.abs(run.report.residual)<1e-8,'accounting residual must vanish: '+run.report.residual);
   }
  });
 }
}
test('facade shape and source inventory',async()=>{const a=createResearchEngine(),b=createResearchEngine();assert.notEqual(a,b);assert.deepEqual(Object.keys(a),["DEFAULTS","config","requestConfig","candidatePlans","selectByUtility","compareWithHold","price","binId","cvar","newState","balances","nav","hodl","reportAt","reference","classify","marketAdmission","referenceUncertainty","risk","exitExposure","bidCap","weights","planBins","applyAction","swap","event","submit","executePending","forecast","evaluate","decide","liquidation","run","compare","demo","opportunities","createSession","analyzeRequest","evaluateSamples","scenarioSuite","optimizeSamples"]);assert.ok(Object.isFrozen(a.DEFAULTS));const files=(await readdir(new URL('./engine/',import.meta.url))).filter(x=>x.endsWith('.mjs')).sort();assert.deepEqual(engineSourcePaths.filter(x=>x.startsWith('research/engine/')).map(x=>x.split('/').at(-1)).sort(),files);for(const p of engineSourcePaths)assert.ok((await readFile(new URL('../'+p,import.meta.url))).length)});
test('paperTargetMode decide matches between consecutive calls and preserves invariants (JS-8/JS-10)',()=>{
 const c=Engine.config({executionDelaySeconds:10}),req={entry:'holding',meme:50000,sol:5,initialPrice:1e-4,pool:'DEMO_POOL'};
 const ev=Engine.demo('range',c).map(e=>e.type==='MARKET'?{...e,paperTargetMode:true,targetReference:{pool:'DEMO_POOL',price:e.references[0].price,depth:e.exitDepth,basis:'TARGET_BIN_SNAPSHOT',observedAt:e.t,availableAt:e.t}}:e);
 const s=Engine.newState(req,c);for(const e of ev.slice(0,12))Engine.event(s,c,e);
 Engine.event(s,c,{id:'pool',type:'POOL_STATE',t:s.lastTime,bins:Array.from({length:41},(_,i)=>({id:i-20,externalLiquiditySol:80}))});
 const d1=Engine.decide(s,c),d2=Engine.decide(s,c);
 assert.equal(d1.action.type,d2.action.type);assert.equal(d1.reason,d2.reason);assert.equal(s.lastRegime,d1.regime);
 assert.ok(d1.candidates.length>0&&d1.candidates.every(x=>x.feasible===false||Number.isFinite(x.utility)));
});

