import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine as E} from './engine.mjs';
import {scaledFloatBigInt,exactHuman,snapActiveBinInteger} from './engine/liquidity.mjs';
import {scaledFloat} from './live/allocation-diagnostic.mjs';
const cfg=E.config({executionDelaySeconds:0}),req={entry:'holding',meme:50000,sol:5,initialPrice:.0001,pool:'P'};
function sample(){const s=E.newState(req,cfg);for(const e of E.demo('range',cfg).filter(e=>e.type==='MARKET').slice(0,3)){const {syntheticFixture,...m}=e;E.event(s,cfg,{...m,pool:'P'})}E.event(s,cfg,{id:'pool',type:'POOL_STATE',t:s.lastTime,bins:Array.from({length:201},(_,i)=>({id:i-100,externalLiquiditySol:80}))});return s}
test('missing crossed bin blocks deployment even when endpoints are present',()=>{
 const s=sample(),full=E.forecast(s,cfg)[0];
 const marketBins=full.events.filter(e=>e.type==='MARKET').map(e=>E.binId(cfg,e.references[0].price));
 const endpoints=new Set(marketBins);
 const candidates=[];let prev=E.binId(cfg,s.market.ref.price);
 for(const b of marketBins){for(let i=Math.min(prev,b)+1;i<Math.max(prev,b);i++)if(!endpoints.has(i))candidates.push(i);prev=b}
 assert.ok(candidates.length>0);const missing=candidates[0];delete s.poolBins[missing];
 const sc=E.forecast(s,cfg)[0];assert.equal(sc.volumeDiagnostic.missingLiquiditySteps,0);assert.ok(sc.volumeDiagnostic.missingCrossedBins>0);assert.ok(sc.volumeDiagnostic.missingBinIds.includes(missing));assert.equal(sc.volumeDiagnostic.modeledVolumeSol,sc.volumeDiagnostic.projectedVolumeSol);
 const action=E.candidatePlans(s,cfg).find(a=>a.type==='OPEN'&&!a.acquireSol);
 assert.equal(E.evaluate(s,cfg,action,[sc]).reason,'FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE');assert.equal(E.evaluate(s,cfg,{type:'NO_LP'},[sc]).feasible,true);
});
test('missing endpoint does not synthesize volume or score deployment',()=>{
 const s=sample(),full=E.forecast(s,cfg)[0],firstMarket=full.events.find(e=>e.type==='MARKET'),epBin=E.binId(cfg,firstMarket.references[0].price);delete s.poolBins[epBin];const sc=E.forecast(s,cfg)[0];assert.ok(sc.volumeDiagnostic.missingLiquiditySteps>0);assert.ok(sc.volumeDiagnostic.modeledVolumeSol<sc.volumeDiagnostic.projectedVolumeSol);assert.ok(sc.events.every(e=>e.type!=='SWAP'||e.bin!==epBin));const a=E.candidatePlans(s,cfg).find(a=>a.type==='OPEN'&&!a.acquireSol);assert.equal(E.evaluate(s,cfg,a,[sc]).reason,'FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE');
});
test('inventory exhaustion is not a second fill or second fee',()=>{
 const s=sample(),p=E.price(cfg,0);s.bins=[{id:0,x:1,y:0,liquidity:p}];
 const e={id:'fill',type:'SWAP',t:s.lastTime,bin:0,side:'LP_SELL',baseQty:1e8,externalLiquiditySol:80,mmFeeX:0,mmFeeY:100};
 const first=E.event(s,cfg,e),before=s.feesEarned.y,second=E.event(s,cfg,{...e,id:'exhausted'});assert.equal(first.status,'INVENTORY_LIMITED');assert.equal(first.filledBaseQty,1);assert.ok(first.requestedBaseQty>1);assert.equal(second.status,'INVENTORY_UNAVAILABLE');assert.equal(second.filledBaseQty,0);assert.equal(s.feesEarned.y,before);assert.equal(s.fills.length,1);assert.equal(s.fills[0].inventoryLimited,true);
});
test('scenario exposes modeled fill diagnostic, not probability',()=>{
 const s=sample();const p=E.price(cfg,0);s.wallet.x-=1;s.bins=[{id:0,x:1,y:0,liquidity:p}];s.status='OPEN';
 const e={id:'s1',type:'SWAP',t:s.lastTime,bin:0,side:'LP_SELL',baseQty:1e8,externalLiquiditySol:80,mmFeeX:0,mmFeeY:100};const r=E.evaluate(s,cfg,{type:'HOLD'},[{name:'cap',events:[e,{...e,id:'s2'}]}]);assert.equal(r.feasible,true);const d=r.fillDiagnostics[0];assert.equal(d.eligibleCount,2);assert.equal(d.filledCount,1);assert.equal(d.inventoryLimitedCount,2);assert.ok(d.filledNotionalFraction>0&&d.filledNotionalFraction<1);assert.equal(d.basis,'SYNTHETIC_PARTICIPATION_NOT_PROBABILITY');
});
test('P0-6a: scaledFloatBigInt matches IEEE-754 binary rational and exactHuman bumps 0.3*1e6 ULP',()=>{
 assert.equal(scaledFloatBigInt(0.3,6),299999n);
 for(const [v,d,ceil] of [[0,6,false],[0.3,6,false],[0.3,6,true],[0.123456789,9,false],[1e-18,18,false],[5e-324,18,false],[18.44674407370955,18,false]]){
  assert.equal(scaledFloatBigInt(v,d,ceil),scaledFloat(v,d,ceil));
 }
 assert.throws(()=>scaledFloatBigInt(20.0,18),/RAW_AMOUNT_OVERFLOW/);
 assert.throws(()=>scaledFloatBigInt(Number.NaN,6),/INVALID_RESEARCH_AMOUNT/);
 assert.throws(()=>scaledFloatBigInt(1.0,19),/INVALID_RESEARCH_AMOUNT/);
 const h03=exactHuman(300000n,6);
 assert.ok(h03>0.3);
 assert.equal(scaledFloatBigInt(h03,6),300000n);
});
test('P0-6a: snapActiveBinInteger validates decimals, guards >U64_MAX, and enforces >2^53 round-trip proportion',()=>{
 assert.throws(()=>snapActiveBinInteger(1,1,{xRaw:'100',yRaw:'100',decimalsX:19,decimalsY:6}),/INVALID_DECIMALS/);
 assert.throws(()=>snapActiveBinInteger(1,1,{xRaw:'100',yRaw:'100',decimalsX:6,decimalsY:-1}),/INVALID_DECIMALS/);
 assert.deepEqual(snapActiveBinInteger(25.0,1.0,{xRaw:'1000000000000000000',yRaw:'1000000',decimalsX:18,decimalsY:6}),[0,0]);
 assert.deepEqual(snapActiveBinInteger(Number.POSITIVE_INFINITY,1.0,{xRaw:'100',yRaw:'100',decimalsX:6,decimalsY:6}),[0,0]);
 const xRaw=9007199254740993n,yRaw=12345678901234567n;
 assert.deepEqual(snapActiveBinInteger(1.0,1.0,{xRaw:String(xRaw),yRaw:String(yRaw),decimalsX:18,decimalsY:18}),[0,0]);
 const [hx,hy]=snapActiveBinInteger(0.005,0.005,{xRaw:String(xRaw),yRaw:String(yRaw),decimalsX:18,decimalsY:18});
 assert.ok(hx>0&&hy>0);
 const rx=scaledFloatBigInt(hx,18),ry=scaledFloatBigInt(hy,18),tol=xRaw>=yRaw?xRaw:yRaw;
 const rdiff=rx*yRaw>=ry*xRaw?rx*yRaw-ry*xRaw:ry*xRaw-rx*yRaw;
 assert.ok(rdiff<=tol);
 const [hx03,hy03]=snapActiveBinInteger(1.0,1.0,{xRaw:'1000000',yRaw:'300000',decimalsX:6,decimalsY:6});
 assert.equal(scaledFloatBigInt(hx03,6),1000000n);
 assert.equal(scaledFloatBigInt(hy03,6),300000n);
});
test('P0-6a: exactHuman eliminates >2^53 double-rounding deficit and snapActiveBinInteger rejects string decimals',()=>{
 const probes=[
  [90071992547409911n,1,9007199254740992],
  [14073748835532797n,2,140737488355327.98],
  [28147497671065594n,2,281474976710655.97],
  [10995116277759993n,4,1099511627775.9994],
  [87960930222079991n,4,8796093022208.0],
  [85899345919999991n,7,8589934592.0],
  [83886079999999991n,10,8388608.0],
  [11258999068426231n,1,1125899906842623.1],
 ];
 for(const [r,dec,expected] of probes){
  const v=exactHuman(r,dec);
  assert.equal(v,expected);
  assert.ok(scaledFloatBigInt(v,dec)>=r);
 }
 assert.equal(exactHuman(18446744073709551615n,0),18446744073709551616);
 assert.deepEqual(snapActiveBinInteger(9007199254740992.0,9007199254740992.0,{xRaw:'90071992547409911',yRaw:'90071992547409920',decimalsX:1,decimalsY:1}),[0,0]);
 for(const bad of ['','   ','0','6',null,undefined,true,1.5]){
  assert.throws(()=>snapActiveBinInteger(1,1,{xRaw:'100',yRaw:'100',decimalsX:bad,decimalsY:6}),/INVALID_DECIMALS/);
  assert.throws(()=>snapActiveBinInteger(1,1,{xRaw:'100',yRaw:'100',decimalsX:6,decimalsY:bad}),/INVALID_DECIMALS/);
 }
});

