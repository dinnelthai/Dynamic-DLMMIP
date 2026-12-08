function makeIntegerKernel(){
  const Q=1n<<64n,U128=(1n<<128n)-1n,U64=(1n<<64n)-1n,F=1000000000n,MAX_FEE=100000000n,BPS=10000n;
  const SDK_COMMIT="1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1",qCache=new Map();
  function uint(v,name,max=U128){if(typeof v!=="bigint"&&(typeof v!=="string"||!/^\d+$/.test(v)))throw Error(name+" must be a decimal integer string or bigint");const n=BigInt(v);if(n<0n||n>max)throw Error(name+" out of range");return n;}
  function id(v){if(!Number.isInteger(v)||Math.abs(v)>=0x80000)throw Error("bin id outside supported Q64 subset");return v;}
  function ceil(n,d){if(d<=0n)throw Error("invalid denominator");return (n+d-1n)/d;}
  function mulDiv(x,y,d,up=false){if(d<=0n)throw Error("invalid denominator");return up?ceil(x*y,d):x*y/d;}
  function qPrice(binId,step){
    id(binId);const bps=uint(step,"binStep",65535n);if(bps===0n)throw Error("zero bin step");if(binId===0)return Q;
    const ck=`${bps}:${binId}`,hit=qCache.get(ck);if(hit!==undefined)return hit; let n=Math.abs(binId),base=U128/(Q+((bps<<64n)/BPS)),res=Q;
    while(n){if(n&1)res=(res*base)>>64n;n>>>=1;if(n)base=(base*base)>>64n;}
    if(res===0n)throw Error("Q64 underflow"); const out=binId>0?U128/res:res; if(qCache.size<16384)qCache.set(ck,out); return out; }
  function feeRate(p){
    const step=uint(p.binStep,"binStep",65535n),base=uint(p.baseFactor,"baseFactor",65535n),power=uint(p.baseFeePowerFactor,"baseFeePowerFactor",18n),vc=uint(p.variableFeeControl,"variableFeeControl",(1n<<32n)-1n),va=uint(p.volatilityAccumulator,"volatilityAccumulator",(1n<<32n)-1n);
    if(!step)throw Error("zero bin step"); const b=base*step*10n*10n**power,vs=va*step,v=ceil(vc*vs*vs,100000000000n),tot=b+v;
    return {base:b,variable:v,total:tot>MAX_FEE?MAX_FEE:tot}; }
  function exclude(gross,rate){gross=uint(gross,"gross",U64);rate=uint(rate,"fee rate",MAX_FEE);const fee=ceil(gross*rate,F);return {net:gross-fee,fee};}
  function include(net,rate){net=uint(net,"net",U64);rate=uint(rate,"fee rate",MAX_FEE);const gross=ceil(net*F,F-rate);if(gross>U64)throw Error("gross overflow");return {gross,fee:gross-net};}
  function quoteMMExactIn(b,amount,swapForY,parameters){
    if(b.supportLimitOrder!==false||b.feeOnInput!==true||b.tokenExtensions!==false)throw Error("requires explicit ordinary MM, input fee, no token extensions");
    if(typeof swapForY!=="boolean")throw Error("swap direction required");
    const price=uint(b.priceQ64,"priceQ64"),x=uint(b.amountX,"amountX",U64),y=uint(b.amountY,"amountY",U64),rate=feeRate(parameters).total,protocol=uint(parameters.protocolShare,"protocolShare",BPS);
    if(!price)throw Error("zero price"); const origIn=uint(amount,"amountIn",U64);let gross=origIn,{net,fee}=exclude(gross,rate);
    const cap=swapForY?y:x,desired=swapForY?(net*price)>>64n:(net<<64n)/price; let out=desired;
    if(desired>=cap){out=cap;net=swapForY?ceil(cap<<64n,price):ceil(cap*price,Q);({gross,fee}=include(net,rate));}
    if(out===0n)return {amountIn:0n,amountOut:0n,fee:0n,protocolFee:0n,mmFee:0n,remaining:origIn,status:"NO_OUTPUT"}; const protocolFee=fee*protocol/BPS;
    return {amountIn:gross,amountOut:out,fee,protocolFee,mmFee:fee-protocolFee,remaining:origIn-gross,status:"ORDINARY_MM_QUOTE"}; }
  function positionBin(b){
    id(b.binId); const supply=uint(b.supply,"supply"),share=uint(b.share,"share"),x=uint(b.amountX,"amountX",U64),y=uint(b.amountY,"amountY",U64);
    if(share>supply)throw Error("position share exceeds supply");
    const gx=uint(b.feeGrowthX,"feeGrowthX"),gy=uint(b.feeGrowthY,"feeGrowthY"),cx=uint(b.checkpointX,"checkpointX"),cy=uint(b.checkpointY,"checkpointY");
    if(share&&(gx<cx||gy<cy))throw Error("fee checkpoint exceeds current growth");
    const px=uint(b.pendingX,"pendingX",U64)+(share?((share>>64n)*(gx-cx)>>64n):0n),py=uint(b.pendingY,"pendingY",U64)+(share?((share>>64n)*(gy-cy)>>64n):0n);
    return {binId:b.binId,principalX:supply?share*x/supply:0n,principalY:supply?share*y/supply:0n,feeX:px,feeY:py}; }
  function reconcile(snapshot){
    if(snapshot.sdkCommit!==SDK_COMMIT)throw Error("SDK commit mismatch");
    if(!Array.isArray(snapshot.bins)||!snapshot.bins.length)throw Error("snapshot bins required");
    if(typeof snapshot.pool!=="string"||!snapshot.pool||typeof snapshot.position!=="string"||!snapshot.position||!Number.isSafeInteger(snapshot.slot)||snapshot.slot<0)throw Error("snapshot identity/slot required");
    const seen=new Set(),totals={principalX:0n,principalY:0n,feeX:0n,feeY:0n},rows=[];
    for(const b of snapshot.bins){if(seen.has(b.binId))throw Error("duplicate bin");seen.add(b.binId);const r=positionBin(b);totals.principalX+=r.principalX;totals.principalY+=r.principalY;totals.feeX+=r.feeX;totals.feeY+=r.feeY;rows.push(r);}
    let discrepancies=null;
    if(snapshot.expected){discrepancies={};for(const k of Object.keys(totals))discrepancies[k]=totals[k]-uint(snapshot.expected[k],"expected "+k);}
    return {sdkCommit:SDK_COMMIT,pool:snapshot.pool,position:snapshot.position,slot:snapshot.slot,rows,totals,discrepancies,status:discrepancies===null?"CALCULATED_UNVERIFIED":Object.values(discrepancies).every(n=>n===0n)?"MATCHES_SUPPLIED_EXPECTED":"MISMATCH",protocolReplayVerified:false,tokenTransferExtensionsApplied:false};
  }
  function stringify(value){return JSON.stringify(value,(_,v)=>typeof v==="bigint"?v.toString():v,2);}
  return {SDK_COMMIT,Q,F,qPrice,feeRate,exclude,include,quoteMMExactIn,positionBin,reconcile,stringify,mulDiv}; }
export const IntegerKernel=makeIntegerKernel();
