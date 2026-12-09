import {EPS,price} from './numeric.mjs';
import {balances,nav} from './accounting.mjs';
import {fresh} from './market.mjs';
function buildExit(bx,by,prospectiveX,depth,p){
  if(!(Number.isFinite(p)&&p>0&&Number.isFinite(depth)&&depth>=0&&bx>=0&&by>=0&&prospectiveX>=0&&Number.isFinite(bx*p)&&Number.isFinite(prospectiveX*p))){
    return {status:"UNAVAILABLE",basis:"DECLARED_SELL_DEPTH_MARK_NOTIONAL_PROXY",capacitySol:null,currentHeadroomSol:null,prospectiveHeadroomSol:null}; }
  const currentNotional=bx*p,prospectiveNotional=prospectiveX*p,capX=depth/p;
  return {status:"PROXY_ONLY",basis:"DECLARED_SELL_DEPTH_MARK_NOTIONAL_PROXY",capacitySol:depth,currentInventoryMeme:bx,prospectiveInventoryMeme:prospectiveX,currentNotionalSol:currentNotional,prospectiveNotionalSol:prospectiveNotional,currentHeadroomSol:depth-currentNotional,prospectiveHeadroomSol:depth-prospectiveNotional,currentUncoveredMeme:Math.max(0,bx-capX),prospectiveUncoveredMeme:Math.max(0,prospectiveX-capX),calibrated:false,executionReady:false};
}
function exitExposure(s,c,p){
  let bx=s.wallet.x+s.pendingFees.x,by=s.wallet.y+s.pendingFees.y,addX=0;
  for(let i=0;i<s.bins.length;i++){const bi=s.bins[i];bx+=bi.x;by+=bi.y;addX+=bi.y/price(c,bi.id);}
  return buildExit(bx,by,bx+addX,s.market?.exitDepth,p); }
function risk(s,c,p){
  const stressP=p*(1-c.stressDrop); let bx=s.wallet.x+s.pendingFees.x,by=s.wallet.y+s.pendingFees.y,bid=0,addX=0,stressLossBins=0;
  for(let i=0;i<s.bins.length;i++){
    const bi=s.bins[i],bp=price(c,bi.id); bx+=bi.x;by+=bi.y;bid+=bi.y;addX+=bi.y/bp; if(stressP<bp)stressLossBins+=bi.y*(1-stressP/bp); }
  const v=bx*p+by,postX=bx+addX,postY=by-bid,stressedValue=bx*stressP+by-stressLossBins;
  const loss=Math.max(0,v-stressedValue,s.initialNav+s.externalFlows-stressedValue); const totPost=postX*p+postY,worstRatio=totPost>EPS?postX*p/totPost:0;
  const exit=buildExit(bx,by,postX,s.market?.exitDepth,p),violations=[];
  if(s.market?.ref.valid&&(exit.status!=="PROXY_ONLY"||exit.prospectiveHeadroomSol < -EPS))violations.push("EXIT_CAPACITY");
  if(s.wallet.y<c.minSolReserve-EPS)violations.push("SOL_RESERVE"); if(postX>c.maxInventoryTokens+EPS)violations.push("INVENTORY_QUANTITY");
  if(worstRatio>c.maxInventoryRatio+EPS)violations.push("INVENTORY_RATIO"); if(loss>c.maxLossSol+EPS)violations.push("STRESS_LOSS");
  return {bid,postX,postY,worstRatio,stressLoss:loss,stressedValue,exitExposure:exit,violations}; }
function bidCap(s,c,p,unitBins=null){
  const r=risk(s,c,p),v=nav(s,p); if(r.violations.length||!(v>EPS))return 0; const stressP=p*(1-c.stressDrop),units=unitBins??[{id:null,y:1}];
  let quantity=0,stress=0; for(let i=0;i<units.length;i++){
    const u=units[i],up=u.id===null?p:price(c,u.id); quantity+=u.y/up;if(stressP<up)stress+=u.y*(1-stressP/up); }
  if(!(quantity>0))return Math.max(0,s.wallet.y-c.minSolReserve);
  const ratioSlope=(1-c.maxInventoryRatio)*quantity*p+c.maxInventoryRatio;
  let cap=Math.min(s.wallet.y-c.minSolReserve,(c.maxInventoryTokens-r.postX)/quantity,(c.maxInventoryRatio*(r.postX*p+r.postY)-r.postX*p)/ratioSlope);
  if(r.exitExposure.status==="PROXY_ONLY")cap=Math.min(cap,r.exitExposure.prospectiveHeadroomSol/(quantity*p)); else if(s.market?.ref.valid)return 0;
  if(stress>0)cap=Math.min(cap,(c.maxLossSol-r.stressLoss)/stress); return Math.max(0,cap); }
function liquidation(s,c){
  if(!fresh(s,c))return {status:"UNAVAILABLE",value:null,netLiquidationValue:null}; const p=s.market.ref.price,b=balances(s),exit=exitExposure(s,c,p);
  if(exit.status!=="PROXY_ONLY")return {status:"UNAVAILABLE",value:null,netLiquidationValue:null};
  const sell=Math.min(b.x,exit.capacitySol/p),remaining=Math.max(0,b.x-sell),saleProceeds=sell*p*(1-c.slippageBps/10000),gross=b.y+saleProceeds,mark=b.x*p+b.y;
  let posY=0,posX=0;for(let i=0;i<s.bins.length;i++){posY+=s.bins[i].y;posX+=s.bins[i].x;}
  const withdrawalOrClaimCostProxy=(s.bins.length>0||s.pendingFees.x>EPS||s.pendingFees.y>EPS)?c.operationCostSol:0;
  return {status:remaining>EPS?"PARTIAL":"ESTIMATE",basis:"HYPOTHETICAL_WITHDRAW_AND_SELL_PROXY_BEFORE_EXIT_COSTS",value:remaining>EPS?null:gross,solProceeds:gross,markNavSol:mark,walletSol:s.wallet.y,walletMeme:s.wallet.x,positionSol:posY,positionMeme:posX,pendingFeesSol:s.pendingFees.y,pendingFeesMeme:s.pendingFees.x,heldSolAfterWithdrawalBeforeCost:b.y,heldMemeAfterWithdrawal:b.x,modeledSellMeme:sell,modeledSaleProceedsSol:saleProceeds,modeledSlippageCostSol:sell*p-saleProceeds,grossSolAfterHypotheticalSale:gross,unsoldMeme:remaining,unsoldMarkValueSol:remaining*p,withdrawalOrClaimCostProxy,upfrontWithdrawalCostCoveredByWallet:s.wallet.y+EPS>=withdrawalOrClaimCostProxy,walletReserveHeadroomSol:s.wallet.y-withdrawalOrClaimCostProxy-c.minSolReserve,netLiquidationValue:null,disposalAllowed:s.allowDispose===true,executionReady:false,calibrated:false};
}
export {exitExposure,risk,bidCap,liquidation};
