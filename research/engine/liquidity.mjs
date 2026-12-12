import {EPS,sum,assert,finite,price,binId} from './numeric.mjs';
import {fresh} from './market.mjs';
import {bidCap} from './risk.mjs';
const weightCache=new Map();
function pay(s,cost){finite(cost,"cost");assert(s.wallet.y+EPS>=cost,"insufficient SOL for cost");s.wallet.y=Math.max(0,s.wallet.y-cost);s.cost+=cost;}
function release(s,fraction=1){
  finite(fraction,"fraction",0,1); const keep=1-fraction,next=[]; for(let i=0;i<s.bins.length;i++){
    const b=s.bins[i];s.wallet.x+=b.x*fraction;s.wallet.y+=b.y*fraction; b.x*=keep;b.y*=keep;b.liquidity*=keep;if(b.liquidity>EPS)next.push(b); }
  s.bins=next;s.status=next.length?"OPEN":"FLAT"; }
function claim(s){s.wallet.x+=s.pendingFees.x;s.wallet.y+=s.pendingFees.y;s.claimed.x+=s.pendingFees.x;s.claimed.y+=s.pendingFees.y;s.pendingFees={x:0,y:0};}
function spot(s,c,p,q,m,t){
  if(!m?.ref.valid||!Number.isFinite(m.exitDepth)||m.exitDepth<=0)return 0; let amount=Math.min(Math.abs(q),m.exitDepth/p);
  const sign=Math.sign(q),e=p*(1+sign*c.slippageBps/10000); amount=Math.min(amount,sign>0?s.wallet.y/e:s.wallet.x); if(amount<EPS)return 0;
  const d=sign*amount;s.wallet.x+=d;s.wallet.y-=d*e;s.turnover+=amount*e;
  s.fills.push({id:"spot:"+s.fills.length,t,kind:"SPOT",q:d,price:e,reference:p,feeX:0,feeY:0});return d; }
function weights(n,shape,alpha,skew=0){
  assert(["spot","curve","bid_ask","hybrid"].includes(shape),"unknown shape");finite(alpha,"hybrid alpha",0,1);assert(Number.isFinite(skew),"invalid skew");
  const ck=`${n}:${shape}:${alpha}:${skew}`,hit=weightCache.get(ck); if(hit)return hit; const edge=new Array(n),raw=new Array(n);let edgeSum=0,total=0;
  for(let i=0;i<n;i++){const u=(i+1)/n;edge[i]=.1+u*u;edgeSum+=edge[i];}
  for(let i=0;i<n;i++){
    const u=(i+1)/n,base=shape==="spot"?1/n:shape==="curve"?Math.exp(-3*u*u):shape==="bid_ask"?edge[i]/edgeSum:alpha/n+(1-alpha)*edge[i]/edgeSum;
    raw[i]=base*Math.exp(skew*u);total+=raw[i]; }
  const out=Object.freeze(raw.map(x=>x/total)); if(weightCache.size<2048)weightCache.set(ck,out); return out; }
const U64_MAX=18446744073709551615n;
const POW10_BIG=Array.from({length:19},(_,i)=>10n**BigInt(i));
const _sfBuf=new ArrayBuffer(8),_sfView=new DataView(_sfBuf);
function _scaledFloatUnchecked(v,decimals,ceil=false){
  assert(typeof v==='number'&&Number.isFinite(v)&&v>=0&&typeof decimals==='number'&&Number.isInteger(decimals)&&decimals>=0&&decimals<=18,'INVALID_RESEARCH_AMOUNT');
  if(v===0)return 0n;
  _sfView.setFloat64(0,v,false);
  const bits=_sfView.getBigUint64(0,false),exp=Number((bits>>52n)&2047n),mantissa=(bits&((1n<<52n)-1n))+(exp?1n<<52n:0n),power=exp?exp-1023-52:-1074;
  const n=mantissa*POW10_BIG[decimals],den=power<0?1n<<BigInt(-power):1n,num=power>=0?n<<BigInt(power):n;
  return num/den+(ceil&&num%den!==0n?1n:0n);
}
function scaledFloatBigInt(v,decimals,ceil=false){
  const q=_scaledFloatUnchecked(v,decimals,ceil);
  assert(q<=U64_MAX,'RAW_AMOUNT_OVERFLOW');
  return q;
}
function _resolveDecimals(decimalsOrScale){
  assert(typeof decimalsOrScale==='number'&&Number.isInteger(decimalsOrScale)&&decimalsOrScale>=0&&decimalsOrScale<=18,'INVALID_DECIMALS');
  return decimalsOrScale;
}
function _bitLengthBig(n){
  let bits=0,x=n;
  while(x>=65536n){x>>=16n;bits+=16;}
  while(x>0n){x>>=1n;bits+=1;}
  return bits;
}
function _divBigIntPow10ToFloat64(r,dec){
  const D=POW10_BIG[dec];
  let e=_bitLengthBig(r)-_bitLengthBig(D);
  if(e>=0){if(r<(D<<BigInt(e)))e-=1;}
  else{if((r<<BigInt(-e))<D)e-=1;}
  const k=52-e,num=k>=0?r<<BigInt(k):r,den=k>=0?D:D<<BigInt(-k);
  let q=num/den;
  const rem=num%den,twice=rem<<1n;
  if(twice>den||(twice===den&&(q&1n)===1n))q+=1n;
  if(q===(1n<<53n)){q>>=1n;e+=1;}
  if(e>=1024)return Infinity;
  const bits=(BigInt(e+1023)<<52n)|(q&((1n<<52n)-1n));
  _sfView.setBigUint64(0,bits,false);
  return _sfView.getFloat64(0,false);
}
function exactHuman(rawInt,decimals){
  const dec=_resolveDecimals(decimals),r=typeof rawInt==='bigint'?rawInt:BigInt(rawInt);
  if(r<=0n)return 0;
  let v=_divBigIntPow10ToFloat64(r,dec);
  while(Number.isFinite(v)&&_scaledFloatUnchecked(v,dec,false)<r){
    _sfView.setFloat64(0,v,false);
    _sfView.setBigUint64(0,_sfView.getBigUint64(0,false)+1n,false);
    v=_sfView.getFloat64(0,false);
  }
  return v;
}
function snapActiveBinInteger(actX,actY,raw){
  assert(raw&&typeof raw==='object','INVALID_DECIMALS');
  const dxDec=_resolveDecimals(raw.decimalsX),dyDec=_resolveDecimals(raw.decimalsY);
  const xRaw=BigInt(raw.xRaw),yRaw=BigInt(raw.yRaw);
  if((xRaw<=0n&&yRaw<=0n)||xRaw<0n||yRaw<0n)return [0,0];
  if(xRaw===0n){
    if(typeof actY!=='number'||!Number.isFinite(actY)||actY<=0)return [0,0];
    let dy;try{dy=scaledFloatBigInt(actY,dyDec);}catch{return [0,0];}
    if(dy<=0n)return [0,0];
    const hy=exactHuman(dy,dyDec);
    try{if(scaledFloatBigInt(hy,dyDec)<=0n)return [0,0];}catch{return [0,0];}
    return [0,hy];
  }
  if(yRaw===0n){
    if(typeof actX!=='number'||!Number.isFinite(actX)||actX<=0)return [0,0];
    let dx;try{dx=scaledFloatBigInt(actX,dxDec);}catch{return [0,0];}
    if(dx<=0n)return [0,0];
    const hx=exactHuman(dx,dxDec);
    try{if(scaledFloatBigInt(hx,dxDec)<=0n)return [0,0];}catch{return [0,0];}
    return [hx,0];
  }
  if(typeof actX!=='number'||typeof actY!=='number'||!Number.isFinite(actX)||!Number.isFinite(actY)||actX<=0||actY<=0)return [0,0];
  let dxLim,dyLim;
  try{dxLim=scaledFloatBigInt(actX,dxDec);dyLim=scaledFloatBigInt(actY,dyDec);}catch{return [0,0];}
  if(dxLim<=0n||dyLim<=0n)return [0,0];
  let dx,dy;
  if(dxLim*yRaw<=dyLim*xRaw){dx=dxLim;dy=(dx*yRaw+xRaw/2n)/xRaw;if(dy>dyLim)dy=dyLim;}
  else{dy=dyLim;dx=(dy*xRaw+yRaw/2n)/yRaw;if(dx>dxLim)dx=dxLim;}
  const diff=dx*yRaw>=dy*xRaw?dx*yRaw-dy*xRaw:dy*xRaw-dx*yRaw,tol=xRaw>=yRaw?xRaw:yRaw;
  if(dx<=0n||dy<=0n||diff>tol)return [0,0];
  const hx=exactHuman(dx,dxDec),hy=exactHuman(dy,dyDec);
  let rx,ry;
  try{rx=scaledFloatBigInt(hx,dxDec);ry=scaledFloatBigInt(hy,dyDec);}catch{return [0,0];}
  const rdiff=rx*yRaw>=ry*xRaw?rx*yRaw-ry*xRaw:ry*xRaw-rx*yRaw;
  if(rx<=0n||ry<=0n||rdiff>tol)return [0,0];
  return [hx,hy];
}
function capBinsToPoolLiquidity(bins,poolBins,c,mid,activeBinRaw=null,blockedBins=null){
  if(!bins.length||!poolBins)return bins; let hasPool=false;for(const _ in poolBins){hasPool=true;break;}
  if(!hasPool)return bins; const blocked=blockedBins?new Set(blockedBins):null,maxRatio=Math.min(c.maxBinShare,.10);
  const capFactor=Math.min(maxRatio/Math.max(EPS,1-maxRatio),.10)*.90,caps=new Map();
  for(const b of bins){const ext=poolBins[b.id];caps.set(b.id,(blocked?.has(b.id))||!Number.isFinite(ext)||ext<=EPS?0:ext*capFactor);}
  let excessX=0,excessY=0;const kept=[]; for(const b of bins){
    const capVal=caps.get(b.id),nb={...b}; if(capVal<=EPS){excessX+=nb.x;excessY+=nb.y;continue;}
    if(nb.liquidity>capVal){
      const sc=capVal/nb.liquidity;let nx=nb.x*sc,ny=nb.y*sc; if(nb.id===mid&&activeBinRaw)[nx,ny]=snapActiveBinInteger(nx,ny,activeBinRaw);
      excessX+=Math.max(0,nb.x-nx);excessY+=Math.max(0,nb.y-ny); nb.x=nx;nb.y=ny;nb.liquidity=nx*price(c,nb.id)+ny; }
    if(nb.liquidity>EPS)kept.push(nb); }
  if(excessY>EPS){
    let targets=kept.filter(b=>b.id<mid&&caps.get(b.id)-b.liquidity>EPS),rem=excessY; for(let k=0;k<3&&rem>EPS&&targets.length;k++){
      const hs=targets.map(b=>Math.max(0,caps.get(b.id)-b.liquidity)),tot=sum(hs);if(tot<=EPS)break;
      let used=0;targets.forEach((b,i)=>{const addY=Math.min(hs[i],rem*(hs[i]/tot));if(addY>EPS){b.y+=addY;b.liquidity+=addY;used+=addY;}});
      rem-=used;targets=targets.filter(b=>caps.get(b.id)-b.liquidity>EPS); }
  }
  if(excessX>EPS){
    let targets=kept.filter(b=>b.id>mid&&caps.get(b.id)-b.liquidity>EPS),rem=excessX; for(let k=0;k<3&&rem>EPS&&targets.length;k++){
      const hs=targets.map(b=>Math.max(0,caps.get(b.id)-b.liquidity)/price(c,b.id)),tot=sum(hs);if(tot<=EPS)break;
      let used=0;targets.forEach((b,i)=>{const addX=Math.min(hs[i],rem*(hs[i]/tot));if(addX>EPS){b.x+=addX;b.liquidity=b.x*price(c,b.id)+b.y;used+=addX;}});
      rem-=used;targets=targets.filter(b=>caps.get(b.id)-b.liquidity>EPS); }
  }
  return kept.filter(b=>b.liquidity>EPS).sort((a,b)=>a.id-b.id); }
function planBins(c,p,bid,ask,spec,activeBinRatio=null,activeBinRaw=null,activeBinAllowed=true){
  const mid=binId(c,p),n=spec.width,pMid=price(c,mid);
  const wb=weights(n,spec.shape,spec.alphaBid??.5,spec.skewBid??0),wa=weights(n,spec.shape,spec.alphaAsk??.5,spec.skewAsk??0); const active=spec.active??0;
  let actX=ask*active,actY=bid*active; if(!activeBinAllowed||active<=0){actX=0;actY=0;}
  else if(Number.isFinite(activeBinRatio)&&activeBinRatio>=0&&activeBinRatio<=1){
    const targetVal=active*(ask*pMid+bid); if(activeBinRatio<=EPS){actY=0;actX=Math.min(ask,targetVal/pMid);}
    else if(activeBinRatio>=1-EPS){actX=0;actY=Math.min(bid,targetVal);}
    else{const maxVal=Math.min(targetVal,bid/activeBinRatio,(ask*pMid)/(1-activeBinRatio));actY=maxVal*activeBinRatio;actX=(maxVal*(1-activeBinRatio))/pMid;}
  }
  if(active>0&&activeBinAllowed&&activeBinRaw&&(actX>0||actY>0))[actX,actY]=snapActiveBinInteger(actX,actY,activeBinRaw);
  const remBid=Math.max(0,bid-actY),remAsk=Math.max(0,ask-actX),out=[]; for(let i=n-1;i>=0;i--){
    const id=mid-1-i,y=remBid*wb[i]; if(y>EPS)out.push({id,x:0,y,liquidity:y}); }
  const actLiq=actX*pMid+actY; if(actLiq>EPS)out.push({id:mid,x:actX,y:actY,liquidity:actLiq}); if(remAsk>EPS){
    const ax=new Array(n),pxs=new Array(n);let axs=0; for(let i=0;i<n;i++){pxs[i]=price(c,mid+1+i);ax[i]=wa[i]/pxs[i];axs+=ax[i];}
    for(let i=0;i<n;i++){
      const x=remAsk*ax[i]/axs,liq=x*pxs[i]; if(liq>EPS)out.push({id:mid+1+i,x,y:0,liquidity:liq}); }
  }
  return out; }
function deploy(s,c,p,spec){
  const mkt=s.market??{},ratio=Number.isFinite(mkt.activeBinRatio)?mkt.activeBinRatio:null;
  const activeRaw=mkt.activeBinRaw??null,activeAllowed=mkt.activeBinAllowed!==false;
  const cap=bidCap(s,c,p,planBins(c,p,1,0,spec,ratio,activeRaw,activeAllowed));
  const bid=Math.min(spec.bidFraction*cap,Math.max(0,s.wallet.y-c.minSolReserve)),ask=s.wallet.x*spec.askFraction;
  let bins=planBins(c,p,bid,ask,spec,ratio,activeRaw,activeAllowed);
  if(mkt.paperTargetMode===true&&s.poolBins)bins=capBinsToPoolLiquidity(bins,s.poolBins,c,binId(c,p),activeRaw,mkt.blockedBins); let totY=0,totX=0;
  for(let i=0;i<bins.length;i++){
    const b=bins[i];totY+=b.y;totX+=b.x; const old=s.bins.find(a=>a.id===b.id); if(old){old.x+=b.x;old.y+=b.y;old.liquidity+=b.liquidity;}else s.bins.push(b);
  }
  s.wallet.y-=totY;s.wallet.x-=totX;s.status=s.bins.length?"OPEN":"FLAT"; return {bid:totY,ask:totX}; }
function applyAction(s,c,action,t,opts={}){
  const p=fresh(s,c,t)?s.market.ref.price:null,k=action.type;
  if(k==="REPOSITION"){assert(s.bins.length>0,"REPOSITION_REQUIRES_POSITION");assert(t-s.lastActionTime>=c.cooldownSeconds,"REPOSITION_COOLDOWN");assert(s.rebalances<c.maxRebalances&&s.rebalanceTurnover+s.turnover<c.maxTurnoverSol,"REBALANCE_BUDGET");}
  assert(!["DISPOSE","REMOVE_AND_DISPOSE"].includes(k)||s.allowDispose===true,"DISPOSAL_NOT_ALLOWED");
  if(k==="HOLD"||k==="NO_LP")return {status:"NO_ACTION"}; if(k==="FUND"||k==="WITHDRAW"){
    assert(p!==null,"reference required for external flows"); const x=finite(action.x??0,"flow x"),y=finite(action.y??0,"flow y"),sign=k==="FUND"?1:-1;
    if(sign<0)assert(x<=Math.min(s.wallet.x,s.baseline.x)+EPS&&y<=Math.min(s.wallet.y,s.baseline.y)+EPS,"withdraw exceeds wallet or matched HODL inventory");
    s.wallet.x+=sign*x;s.wallet.y+=sign*y;s.baseline.x+=sign*x;s.baseline.y+=sign*y;s.externalFlows+=sign*(x*p+y); return {status:"CONFIRMED"}; }
  assert(p!==null||["CLAIM","REMOVE","REMOVE_AND_HOLD","REDUCE"].includes(k),"reference required for "+k); pay(s,c.operationCostSol);
  if(opts.fail)return {status:"FAILED",reason:"SYNTHETIC_FAILURE"}; if(k==="CLAIM"){claim(s);return {status:"CONFIRMED"};}
  if(k==="DISPOSE"){const wanted=Math.min(finite(action.quantity??s.wallet.x,"dispose quantity"),s.wallet.x),sold=-spot(s,c,p,-wanted,s.market,t);return {status:sold+EPS<wanted?"PARTIAL":"CONFIRMED",sold,remainingInventory:s.wallet.x};}
  if(k==="REDUCE"||k==="REMOVE"||k==="REMOVE_AND_HOLD"||k==="REMOVE_AND_DISPOSE"){
    const fraction=k==="REDUCE"?finite(action.fraction??.5,"reduce fraction",0,1):1;
    release(s,fraction*(opts.partial?.5:1));if(k.startsWith("REMOVE"))claim(s); let remaining=s.wallet.x,sold=0;
    if(k==="REMOVE_AND_DISPOSE"&&!opts.partial){sold=-spot(s,c,p,-s.wallet.x,s.market,t);remaining=s.wallet.x;}
    return {status:opts.partial||(k==="REMOVE_AND_DISPOSE"&&remaining>EPS)?"PARTIAL":"CONFIRMED",remainingInventory:remaining,sold,phases:k==="REMOVE_AND_DISPOSE"?["REMOVE",opts.partial?"DISPOSE_NOT_ATTEMPTED":"DISPOSE"]:["REMOVE"]};
  }
  assert(k==="OPEN"||k==="ADD"||k==="REPOSITION","unsupported action "+k); if(k==="OPEN")assert(s.bins.length===0,"OPEN requires flat position");
  if(k==="REPOSITION"){let tv=0;for(let i=0;i<s.bins.length;i++)tv+=s.bins[i].x*p+s.bins[i].y;s.rebalanceTurnover+=tv;release(s);claim(s);s.rebalances++;if(opts.partial)return {status:"PARTIAL",reason:"REMOVED_NOT_REDEPLOYED"};}
  if(action.acquireSol){const budget=Math.min(finite(action.acquireSol,"acquireSol"),Math.max(0,s.wallet.y-c.minSolReserve));spot(s,c,p,budget/(p*(1+c.slippageBps/10000)),s.market,t);}
  const spec=action.spec?{...action.spec}:null;assert(spec&&Number.isInteger(spec.width)&&spec.width>0&&spec.width<=50,"invalid plan");
  finite(spec.bidFraction,"bidFraction",0,1);finite(spec.askFraction,"askFraction",0,1);
  for(const key of ["active","alphaBid","alphaAsk"])if(spec[key]!=null)finite(spec[key],key,0,1);
  if(opts.partial){spec.bidFraction*=.5;spec.askFraction*=.5;}
  const d=deploy(s,c,p,spec);if(k==="REPOSITION")s.rebalanceTurnover+=d.bid+d.ask*p; return {status:opts.partial?"PARTIAL":"CONFIRMED",...d}; }
export {pay,release,claim,spot,weights,scaledFloatBigInt,exactHuman,snapActiveBinInteger,capBinsToPoolLiquidity,planBins,deploy,applyAction};
