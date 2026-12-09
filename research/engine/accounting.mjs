import {EPS,assert,finite,price} from './numeric.mjs';
function attachFast(s,init=null,nonEnum=true){
  const ev=s._evictedFills;
  const f=init??{
    seenSet:new Set(s.seen),peakAdj:s.initialNav,markCursor:0,evalFast:false,sharedPoolBins:false,
    qSum:ev?.qSum||0,qpSum:ev?.qpSum||0,refQSum:ev?.refQSum||0,refQRSum:ev?.refQRSum||0,advSum:ev?.advSum||0,
    unQSum:ev?.unQSum||0,unQPSum:ev?.unQPSum||0,fillsTracked:0,
    bidCnt:0,bidNot:0,bidNet:0,askCnt:0,askNot:0,askNet:0,lpCnt:ev?.lpCnt||0,marksTracked:0 };
  if(nonEnum)Object.defineProperty(s,"_fast",{value:f,enumerable:false,writable:true,configurable:true}); else s._fast=f; return f; }
function syncFast(s){
  let f=s._fast;if(!f)f=attachFast(s); if(s.fills.length<f.fillsTracked||s.marks.length<f.marksTracked)f=attachFast(s,null,!f.evalFast);
  while(f.fillsTracked<s.fills.length){
    const x=s.fills[f.fillsTracked++]; f.qSum+=x.q;f.qpSum+=x.q*x.price;
    if(x.reference!==null){f.refQSum+=x.q;f.refQRSum+=x.q*x.reference;f.advSum+=x.q*(x.price-x.reference);}
    else{f.unQSum+=x.q;f.unQPSum+=x.q*x.price;}
    if(x.kind==="LP")f.lpCnt++; }
  while(f.marksTracked<s.marks.length){
    const m=s.marks[f.marksTracked++]; if(m.side==="bid"){f.bidCnt++;f.bidNot+=m.notional;f.bidNet+=m.net;}
    else{f.askCnt++;f.askNot+=m.notional;f.askNet+=m.net;}
  }
  return f; }
function cloneForSim(s,{evalFast=false}={}){
  const sf=syncFast(s),mc=sf.markCursor; const tailFills=evalFast?s.fills.slice(mc).map(x=>({...x})):s.fills.map((x,i)=>i>=mc?{...x}:x); const out={
    wallet:{x:s.wallet.x,y:s.wallet.y}, bins:s.bins.map(b=>({id:b.id,x:b.x,y:b.y,liquidity:b.liquidity})), pendingFees:{x:s.pendingFees.x,y:s.pendingFees.y},
    feesEarned:{x:s.feesEarned.x,y:s.feesEarned.y}, rewardsEarned:{x:s.rewardsEarned.x,y:s.rewardsEarned.y}, poolBins:evalFast?s.poolBins:{...s.poolBins},
    claimed:{x:s.claimed.x,y:s.claimed.y}, fills:tailFills, marks:evalFast?[]:s.marks.slice(), market:s.market, history:evalFast?s.history:s.history.slice(),
    baseline:{x:s.baseline.x,y:s.baseline.y}, initialNav:s.initialNav,externalFlows:s.externalFlows,cost:s.cost,turnover:s.turnover,rebalances:s.rebalances,
    receipts:evalFast?[]:s.receipts.slice(),
    pending:s.pending?{...s.pending,action:{...s.pending.action,...(s.pending.action?.spec?{spec:{...s.pending.action.spec}}:{})},options:{...s.pending.options}}:null,
    lastActionTime:s.lastActionTime, curve:evalFast?[]:s.curve.slice(), seen:evalFast?[]:s.seen.slice(), lastTime:s.lastTime,
    quality:evalFast?[]:s.quality.slice(), status:s.status, decisions:evalFast?[]:s.decisions.slice(), allowDispose:s.allowDispose,pool:s.pool,goal:s.goal,
    riskLog:evalFast?[]:s.riskLog.slice(), rebalanceTurnover:s.rebalanceTurnover }; if(s.lastRegime!==undefined)out.lastRegime=s.lastRegime;
  if(s.proxyMarkout!==undefined)out.proxyMarkout=s.proxyMarkout;
  if(s._bleedBuckets)Object.defineProperty(out,"_bleedBuckets",{value:s._bleedBuckets,enumerable:false,writable:true,configurable:true});
  let qS=sf.qSum,qpS=sf.qpSum,rqS=sf.refQSum,rqrS=sf.refQRSum,advS=sf.advSum,uqS=sf.unQSum,uqpS=sf.unQPSum,lpC=sf.lpCnt; if(evalFast){
    for(let i=0;i<tailFills.length;i++){
      const x=tailFills[i];qS-=x.q;qpS-=x.q*x.price; if(x.reference!==null){rqS-=x.q;rqrS-=x.q*x.reference;advS-=x.q*(x.price-x.reference);}
      else{uqS-=x.q;uqpS-=x.q*x.price;}
      if(x.kind==="LP")lpC--; }
  }
  attachFast(out,{
    seenSet:evalFast?null:new Set(s.seen),peakAdj:sf.peakAdj,markCursor:evalFast?0:mc,evalFast,sharedPoolBins:evalFast,
    qSum:evalFast?qS:sf.qSum,qpSum:evalFast?qpS:sf.qpSum,refQSum:evalFast?rqS:sf.refQSum,refQRSum:evalFast?rqrS:sf.refQRSum,
    advSum:evalFast?advS:sf.advSum,unQSum:evalFast?uqS:sf.unQSum,unQPSum:evalFast?uqpS:sf.unQPSum, fillsTracked:evalFast?0:s.fills.length,
    bidCnt:sf.bidCnt,bidNot:sf.bidNot,bidNet:sf.bidNet,askCnt:sf.askCnt,askNot:sf.askNot,askNet:sf.askNet,
    lpCnt:evalFast?lpC:sf.lpCnt,marksTracked:evalFast?0:s.marks.length
  },!evalFast); return out; }
function balances(s){
  let bx=s.wallet.x+s.pendingFees.x,by=s.wallet.y+s.pendingFees.y; for(let i=0;i<s.bins.length;i++){bx+=s.bins[i].x;by+=s.bins[i].y;}
  return {x:bx,y:by}; }
function nav(s,p){const b=balances(s);return b.x*p+b.y;}
function hodl(s,p){return s.baseline.x*p+s.baseline.y;}
function markoutSummary(s){
  const f=syncFast(s); const bid={count:f.bidCnt,bps:f.bidNot>EPS?10000*f.bidNet/f.bidNot:null,net:f.bidNet};
  const ask={count:f.askCnt,bps:f.askNot>EPS?10000*f.askNet/f.askNot:null,net:f.askNet};
  return {bid,ask,eligible:f.lpCnt,coverage:f.lpCnt?(bid.count+ask.count)/f.lpCnt:null}; }
function reportAt(s,p){
  const f=syncFast(s),b=balances(s),v=b.x*p+b.y,h=hodl(s,p); const grossFee=s.feesEarned.x*p+s.feesEarned.y,reward=s.rewardsEarned.x*p+s.rewardsEarned.y;
  const inventory=f.qSum*p-f.qpSum,fair=f.refQSum*p-f.refQRSum,adverse=f.advSum,unattributed=f.unQSum*p-f.unQPSum;
  const alpha=v-h,pnl=v-s.initialNav-s.externalFlows;
  return {nav:v,pnl,alpha,hodl:h,solBenchmark:s.initialNav+s.externalFlows,alphaSol:pnl,fee:grossFee,reward,feeX:s.feesEarned.x,feeY:s.feesEarned.y,inventory,fair,adverse,unattributed,cost:s.cost,externalFlows:s.externalFlows,reference:p,inventoryX:b.x,inventoryY:b.y,ratio:v>EPS?b.x*p/v:0,residual:alpha-(inventory+grossFee+reward-s.cost),unclaimed:{x:s.pendingFees.x,y:s.pendingFees.y},claimed:{x:s.claimed.x,y:s.claimed.y},markout:markoutSummary(s),turnover:s.turnover,rebalanceTurnover:s.rebalanceTurnover,rebalances:s.rebalances};
}
function newState(request,c){
  assert(["holding","sol","position"].includes(request.entry),"invalid entry");
  const x=finite(request.meme,"meme"),y=finite(request.sol,"sol"),p=finite(request.initialPrice,"initialPrice",Number.MIN_VALUE);
  assert(request.entry!=="sol"||x===0,"SOL entry must have no MEME");
  assert(request.entry!=="position"||(Array.isArray(request.positionBins)&&request.positionBins.length>0),"position entry requires normalized position bins");
  const bins=(request.positionBins||[]).map(b=>{const bx=finite(b.x,"bin x"),by=finite(b.y,"bin y");return {id:b.id,x:bx,y:by,liquidity:bx*price(c,b.id)+by};});
  assert(request.entry==="position"||bins.length===0,"unexpected position bins");
  assert(new Set(bins.map(b=>b.id)).size===bins.length,"duplicate initial bin");
  const pendingFees={x:finite(request.pendingFeeX??0,"pendingFeeX"),y:finite(request.pendingFeeY??0,"pendingFeeY")};
  assert(request.entry==="position"||pendingFees.x+pendingFees.y===0,"pending fees require position");
  const s={wallet:{x,y},bins,pendingFees,feesEarned:{x:0,y:0},rewardsEarned:{x:0,y:0},poolBins:{},claimed:{x:0,y:0},fills:[],marks:[],market:null,history:[],baseline:{x:0,y:0},initialNav:0,externalFlows:0,cost:0,turnover:0,rebalances:0,receipts:[],pending:null,lastActionTime:-1e12,curve:[],seen:[],lastTime:-1,quality:[],status:bins.length?"OPEN":"FLAT",decisions:[],allowDispose:request.allowDispose===true,pool:request.pool??null,goal:request.goal??"balanced",riskLog:[],rebalanceTurnover:0};
  s.baseline=balances(s);s.initialNav=nav(s,p);assert(s.initialNav>0,"initial capital must be positive");
  Object.defineProperty(s,"_evictedFills",{value:{qSum:0,qpSum:0,refQSum:0,refQRSum:0,advSum:0,unQSum:0,unQPSum:0,lpCnt:0},enumerable:false,writable:true,configurable:true});
  attachFast(s);return s; }
function mature(s,c,m){
  if(!m.ref.valid)return; const f=syncFast(s); while(f.markCursor<s.fills.length){
    const x=s.fills[f.markCursor]; if(x.kind==="LP"&&!x.marked&&x.reference!==null)break; f.markCursor++; }
  for(let i=f.markCursor;i<s.fills.length;i++){
    const x=s.fills[i]; if(x.kind!=="LP"||x.marked||x.reference===null)continue; if(m.t<x.t+c.markoutSeconds)break; x.marked=true;
    if(m.t-x.t-c.markoutSeconds<=c.maxReferenceAge){
      s.marks.push({t:m.t,fillId:x.id,side:x.q>0?"bid":"ask",notional:Math.abs(x.q)*x.price,net:x.q*(m.ref.price-x.price)+x.feeX*m.ref.price+x.feeY}); }
  }
  syncFast(s); }
export {balances,nav,hodl,reportAt,newState,markoutSummary,mature,syncFast,cloneForSim};
