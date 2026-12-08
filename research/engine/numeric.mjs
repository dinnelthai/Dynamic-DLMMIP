const EPS=1e-9, clip=(x,l,h)=>Math.min(h,Math.max(l,x));
function sum(a){let s=0;for(let i=0;i<a.length;i++)s+=a[i];return s;}
function clone(o){return structuredClone(o);}
const DEFAULTS=Object.freeze({binStepBps:100,anchorPrice:0.0001,maxInventoryRatio:.65,maxInventoryTokens:200000,minSolReserve:1,maxLossSol:6,stressDrop:.6,maxBinShare:.1,lambda:.5,kappaSol:.2,targetRatio:.45,beta:.95,minImprovementSol:.005,uncertaintySol:.005,operationCostSol:.002,cooldownSeconds:120,executionDelaySeconds:10,maxRebalances:8,maxTurnoverSol:30,maxReferenceAge:120,maxReferenceDivergence:.05,minDepthSol:2,maxHolderShare:.55,minFlowSol:1,markoutSeconds:30,regimeLookback:12,regimeMinObservations:3,trendEfficiencyThreshold:.65,trendLogReturnThreshold:.025,stressLogReturnThreshold:.20,holderOutflowThreshold:.1,toxicMarkoutBps:100,toxicMarkoutMinSamples:3,forecastSteps:8,forecastHorizonSeconds:480,feeBps:30,protocolShare:.05,slippageBps:50,referencePrice:0.0001});
const assert=(b,m)=>{if(!b)throw Error(m);};
const finite=(v,n,min=0,max=Infinity)=>{assert(typeof v==="number"&&Number.isFinite(v)&&v>=min&&v<=max,n+" invalid");return v;};
const UNIT_KEYS=["maxInventoryRatio","stressDrop","maxBinShare","targetRatio","beta","maxReferenceDivergence","maxHolderShare","protocolShare","trendEfficiencyThreshold","holderOutflowThreshold"];
function config(overrides={}){
  for(const k of Object.keys(overrides))assert(k in DEFAULTS,"Unknown parameter "+k); const c={...DEFAULTS,...overrides};
  for(const [k,v] of Object.entries(c))finite(v,k); for(const k of UNIT_KEYS)finite(c[k],k,0,1);
  assert(Number.isInteger(c.regimeLookback)&&c.regimeLookback>=3&&c.regimeLookback<=1000&&Number.isInteger(c.regimeMinObservations)&&c.regimeMinObservations>=3&&c.regimeMinObservations<=c.regimeLookback&&Number.isInteger(c.toxicMarkoutMinSamples)&&c.toxicMarkoutMinSamples>=1,"invalid regime sample domain");
  assert(c.beta<1&&c.maxBinShare>0&&c.binStepBps>0&&c.anchorPrice>0&&c.referencePrice>0&&c.feeBps<10000&&c.slippageBps<10000&&c.forecastSteps>=2&&Number.isInteger(c.forecastSteps)&&c.forecastSteps<=100&&c.forecastHorizonSeconds>0&&Number.isInteger(c.maxRebalances),"invalid config domain");
  return c; }
const POW_SPAN=4096, powLuts=new Map(), logStepCache=new Map();
function powStep(stepBps,id){
  if(id>=-POW_SPAN&&id<=POW_SPAN){
    let lut=powLuts.get(stepBps); if(!lut){
      const base=1+stepBps/10000;lut=new Float64Array(POW_SPAN*2+1); for(let i=-POW_SPAN;i<=POW_SPAN;i++)lut[i+POW_SPAN]=Math.pow(base,i);
      if(powLuts.size>64)powLuts.clear(); powLuts.set(stepBps,lut); }
    return lut[id+POW_SPAN]; }
  return Math.pow(1+stepBps/10000,id); }
function price(c,id){
  assert(Number.isInteger(id),"bin id must be integer"); return finite(c.anchorPrice*powStep(c.binStepBps,id),"bin price",Number.MIN_VALUE); }
function binId(c,p){
  let ls=logStepCache.get(c.binStepBps); if(ls===undefined){ls=Math.log(1+c.binStepBps/10000);logStepCache.set(c.binStepBps,ls);}
  return Math.round(Math.log(finite(p,"price",Number.MIN_VALUE)/c.anchorPrice)/ls); }
function cvar(losses,beta,weights=null){
  const n=losses.length;assert(n>0,"empty loss sample");finite(beta,"beta",0,1);assert(beta<1,"invalid loss sample"); let wSum=0;const pairs=new Array(n);
  for(let i=0;i<n;i++){
    const l=losses[i],wi=weights?weights[i]:1/n; assert(Number.isFinite(l)&&l>=0,"invalid loss sample");
    assert(weights===null||(weights.length===n&&Number.isFinite(wi)&&wi>=0),"invalid cvar weights"); wSum+=wi;pairs[i]={l,w:wi}; }
  assert(wSum>EPS,"invalid cvar weights"); pairs.sort((a,b)=>b.l-a.l); const tail=1-beta;let rem=tail,acc=0;
  for(let i=0;i<n&&rem>EPS;i++){const take=Math.min(pairs[i].w/wSum,rem);acc+=pairs[i].l*take;rem-=take;}
  return acc/tail; }
function requestConfig(request,overrides={}){
  const goals={defensive:{lambda:1,kappaSol:.3,targetRatio:.25},balanced:{},growth:{lambda:.25,kappaSol:.4,targetRatio:.65}},g=request.goal??"balanced";
  assert(Object.hasOwn(goals,g),"invalid goal");
  return config({...goals[g],...(request.horizonSeconds!=null?{forecastHorizonSeconds:finite(request.horizonSeconds,"horizon",1)}:{}),...overrides}); }
const TUNING_KEYS=["lambda","kappaSol","targetRatio","minImprovementSol","uncertaintySol","cooldownSeconds"];
export function strategyTuning(overrides={}){
  assert(overrides&&typeof overrides==="object"&&!Array.isArray(overrides)&&Object.keys(overrides).every(k=>TUNING_KEYS.includes(k)),"invalid strategy tuning keys");
  for(const [k,v] of Object.entries(overrides)){finite(v,k,k==="cooldownSeconds"?15:0,k==="targetRatio"?1:k==="cooldownSeconds"?86400:100);if(k==="cooldownSeconds")assert(Number.isInteger(v),"integer cooldown required");}
  return {...overrides}; }
export {EPS,clone,sum,clip,DEFAULTS,assert,finite,config,price,binId,cvar,requestConfig};
