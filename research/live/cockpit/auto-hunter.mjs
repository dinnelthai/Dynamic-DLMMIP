import {randomUUID} from 'node:crypto';
import {IntegerKernel as K} from '../../integer.mjs';
import {Engine} from '../../engine.mjs';
import {quoteSpotSwap,quoteLpDeposit,inferInterSlotActivity,rawToHuman} from './simulator-core.mjs';
import {buildLpCloseXray} from './tx-xray.mjs';

const WSOL_MINT='So11111111111111111111111111111111111111112';
const METEORA_SOL_REF_USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TIER1_ANCHOR_SYMBOLS=new Set(['CBBTC','WBTC','BTC','ETH','WETH','WSTETH','JLP','JITOSOL','MSOL','BSOL','INF']);
const TIER2_MAJOR_SYMBOLS=new Set(['HYPE','JUP','RAY','MET','PYTH','DOGE','ZEC','BONK','WIF','LINK','SUI']);
const METEORA_API_BASE='https://dlmm.datapi.meteora.ag';
const POSITION_RENT_SOL=0.0574,EST_CLOSE_GAS_SOL=0.0000115,EST_SWAP_GAS_SOL=0.0000105;

export const STRATEGY_VERSION='v2.5-sol';
export const ACCOUNTING_STANDARD='SOL';
const ARENA_SCHEMA_VERSION=3;

const MAX_SNAPSHOT_AGE_MS=15000,MAX_POOL_DEPTH_SHARE=0.05,MAX_BIN_SHARE_PCT=25,MAX_VAULTS_PER_ASSET=2;
const MARKOUT_HORIZON_MS=30000,MARKOUT_RETENTION_MS=240000,TOXIC_MARKOUT_MIN_SAMPLES=3,TOXIC_MARKOUT_BPS=35;
const snapshotIsFresh=m=>Number.isFinite(m?.receivedAt)&&Date.now()-m.receivedAt<=MAX_SNAPSHOT_AGE_MS;

export function classifyAssetTier({symbolX,tvl=0,binStep=100,holders=0,marketCap=0}){
  const sym=String(symbolX||'').toUpperCase();
  if(TIER1_ANCHOR_SYMBOLS.has(sym)&&tvl>=45000&&binStep<=20)return 'TIER_1_ANCHOR';
  if(tvl>=75000&&binStep<=55&&(TIER2_MAJOR_SYMBOLS.has(sym)||(marketCap>=25000000&&holders>=8000)||tvl>=250000))return 'TIER_2_LARGE_CAP';
  return 'TIER_3_SATELLITE';
}

export function canonicalAssetKey(item){
  if(!item)return '';
  const sym=String(item.symbolX||'').toUpperCase();
  if(sym==='CBBTC'||sym==='WBTC'||sym==='BTC')return 'BTC_GROUP';
  if(sym==='ETH'||sym==='WETH'||sym==='WSTETH')return 'ETH_GROUP';
  return sym;
}

function marketExitDepthSol(market){
  if(!market||market.mintY!==WSOL_MINT)return 0;
  return Number(market.exitDepthQuote)||0;
}

export function computeTieredSlotBudget(spec,deployableSol,freeSlots,assetTier='TIER_2_LARGE_CAP'){
  const baseEqual=deployableSol/Math.max(1,freeSlots);
  if(assetTier==='TIER_1_ANCHOR')return Math.min(deployableSol,spec.initialVaultSol*(spec.id==='conservative'||spec.id==='balanced'?0.42:0.38),baseEqual*1.3);
  if(assetTier==='TIER_2_LARGE_CAP')return Math.min(deployableSol,spec.initialVaultSol*0.34,baseEqual);
  const satCapRatio=spec.id==='conservative'?0.12:spec.id==='balanced'?0.16:spec.id==='sol_sniper'?0.18:0.22;
  return Math.min(deployableSol,spec.initialVaultSol*satCapRatio,baseEqual);
}

export const STRATEGY_SPECS=[
  {id:'alpha_portfolio',name:'全天候核心·卫星组合',shortLabel:'★核心卫星组合',tagline:'对SOL蓝筹窄幅核 + 30m脉冲纯SOL翼 + 市场宽度SOL盾 + 棘轮锁利',accent:'emerald',isPortfolioCombo:true,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:5,minTvlUsd:20000,minExitSol:4.0,maxEntryImpactBps:55,widthScale:0.72,rebalanceOutMs:120000,stopLossPct:-3.2,allowDowntrend:false},
  {id:'conservative',name:'稳健深水护城河',shortLabel:'稳健深水',tagline:'TVL≥$45K对SOL主权蓝筹池 · 宽幅防守区间 · 严控无常与滑点',accent:'cyan',controlGroupFrozen:true,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:40000,minExitSol:2.0,maxEntryImpactBps:95,widthScale:1.22,rebalanceOutMs:480000,stopLossPct:-5.0,allowDowntrend:false},
  {id:'balanced',name:'均衡六层自适应',shortLabel:'均衡自适应',tagline:'纯SOL本位六层动态Regime切换 · 费效与深度最优夏普',accent:'violet',controlGroupFrozen:true,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:12000,minExitSol:0.45,maxEntryImpactBps:165,widthScale:1.0,rebalanceOutMs:180000,stopLossPct:-7.5,allowDowntrend:false},
  {id:'aggressive',name:'激进高频捕费猎手',shortLabel:'激进高频',tagline:'窄幅聚拢高周转 · 贴身追单极致捕获链上SOL手续费',accent:'gold',controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:5000,minExitSol:0.12,maxEntryImpactBps:220,widthScale:0.62,rebalanceOutMs:22000,stopLossPct:-10.0,allowDowntrend:true},
  {id:'sol_sniper',name:'单边纯SOL脉冲接针',shortLabel:'纯SOL接针',tagline:'0买币0开门税 · 30m实时脉冲选池 · 100%纯SOL倒金字塔接针吃反抽',accent:'rose',singleSidedSol:true,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:15000,minExitSol:1.0,maxEntryImpactBps:80,widthScale:1.15,rebalanceOutMs:28000,stopLossPct:-4.5,allowDowntrend:false}
];
const STRATEGY_MAP=new Map(STRATEGY_SPECS.map(s=>[s.id,s]));

export function scorePoolCandidate(rawPool,strategyProfile='balanced'){
  const addr=rawPool?.address,tx=rawPool?.token_x,ty=rawPool?.token_y;
  if(!addr||!tx?.address||!ty?.address)return null;
  // 纯 SOL 本位硬门禁：仅准入 Token X / WSOL (Y) 正向池，彻底剔除一切 USDC / USDT 池与反向池
  if(ty.address!==WSOL_MINT||tx.address===WSOL_MINT)return null;
  const spec=STRATEGY_MAP.get(strategyProfile)||STRATEGY_MAP.get('balanced');
  const symbolX=String(tx.symbol||addr.slice(0,4)).trim().slice(0,18),symbolY='SOL';
  const rawVol24h=rawPool.volume?.['24h']??rawPool.trade_volume_24h,rawFees24h=rawPool.fees?.['24h']??rawPool.fees_24h;
  const hasCompleteFlowData=rawVol24h!=null&&rawFees24h!=null&&Number.isFinite(Number(rawVol24h))&&Number.isFinite(Number(rawFees24h));
  const rawVol30m=rawPool.volume?.['30m'],rawFees30m=rawPool.fees?.['30m'];
  const vol30m=Number(rawVol30m)||0,fees30m=Number(rawFees30m)||0;
  const tvl=Number(rawPool.tvl)||0,vol24h=Number(rawVol24h)||0,fees24h=Number(rawFees24h)||0;
  const isNewPulseEligible=(strategyProfile==='aggressive'||strategyProfile==='sol_sniper')&&fees30m>=6&&vol30m>=250;
  const effVolDaily=vol24h>0?vol24h:(isNewPulseEligible?vol30m*48:0);
  const effFeesDaily=fees24h>0?fees24h:(isNewPulseEligible?fees30m*48:0);
  const binStep=Number(rawPool.pool_config?.bin_step??rawPool.bin_step)||0,dynFeePct=Number(rawPool.dynamic_fee_pct??rawPool.pool_config?.base_fee_pct)||0,currentPrice=Number(rawPool.current_price)||0;
  if(rawPool.is_blacklisted===true)return {pool:addr,symbolX,symbolY,mintX:tx.address,mintY:WSOL_MINT,tvl,vol24h,fees24h,binStep,dynFeePct,currentPrice,feeTvl24hPct:0,turnover24h:0,score:0,stage:'REJECTED',rejectReason:'黑名单池已过滤'};
  const holders=Number(tx.holders)||0,marketCap=Number(tx.market_cap)||0;
  const assetTier=classifyAssetTier({symbolX,tvl,binStep,holders,marketCap});
  const feeTvl24hPct=tvl>0?(effFeesDaily/tvl)*100:0,turnover24h=tvl>0?effVolDaily/tvl:0;
  const reject=(score,rejectReason,zeroMetrics=false)=>({pool:addr,symbolX,symbolY,assetTier,mintX:tx.address,mintY:WSOL_MINT,tvl,vol24h,fees24h,binStep,dynFeePct,currentPrice,feeTvl24hPct:zeroMetrics?0:feeTvl24hPct,turnover24h:zeroMetrics?0:turnover24h,score,stage:'REJECTED',rejectReason});
  if(tvl<spec.minTvlUsd)return reject(Math.round(Math.min(25,(tvl/spec.minTvlUsd)*20)*10)/10,`TVL 低于安全线 ($${Math.round(tvl).toLocaleString()} < $${(spec.minTvlUsd/1000).toFixed(0)}K)`);
  if((!hasCompleteFlowData&&!isNewPulseEligible)||effVolDaily<=0||effFeesDaily<=0||feeTvl24hPct<0.01)return reject(12,'外部 24h 费率或成交量缺失/近零 (DATA_INCOMPLETE)',true);
  if(effVolDaily<2500||effFeesDaily<15)return reject(28,'24h 换手与费产出不足 (DEAD_FLOW)');
  if(tx.freeze_authority_disabled===false&&strategyProfile!=='aggressive')return reject(0,'代币未放弃冻结权限 (FREEZE_RISK)',true);
  if(!spec.controlGroupFrozen&&dynFeePct>0){
    const slPct=Math.abs(Number(spec.stopLossPct)||5);
    const maxAllowedFeePct=(spec.singleSidedSol||spec.isPortfolioCombo)?slPct*0.45:(slPct*0.50)/1.5;
    if(dynFeePct>maxAllowedFeePct)return reject(16,`池换汇费率过高 (${dynFeePct.toFixed(2)}% > ${maxAllowedFeePct.toFixed(2)}% 止损预算上限)`);
  }
  const checkCap=(minH,minMc,hScore,mScore)=>{
    if(typeof tx.holders==='number'&&tx.holders>0&&tx.holders<minH)return reject(hScore,`持币人数不足 (${tx.holders} < ${minH})`);
    if(typeof tx.market_cap==='number'&&tx.market_cap>0&&tx.market_cap<minMc)return reject(mScore,`市值低于 $${minMc>=1e6?(minMc/1e6).toFixed(0)+'M':(minMc/1e3).toFixed(0)+'K'} 安全线`);
    return null;
  };
  if(strategyProfile==='conservative'){
    if(binStep<4||binStep>50)return reject(20,binStep<4?`稳健组禁做<4bps超窄HFT池 (${binStep}bps)`:`稳健组禁入高步长池 (${binStep}bps > 50bps)`);
    if(assetTier!=='TIER_1_ANCHOR')return reject(21,'稳健组只做对SOL主权蓝筹池（BTC/SOL、ETH/SOL、JLP/SOL、LST/SOL）');
    const c=checkCap(2000,5000000,22,24);if(c)return c;
  }else if(strategyProfile==='balanced'){
    if(assetTier==='TIER_1_ANCHOR')return reject(25,'主权蓝筹池归属稳健组，均衡组专攻生态中大盘高费差 */SOL 池');
    if(binStep<6||binStep>55)return reject(20,`均衡组聚焦 6~55bps 生态费差带 (当前 ${binStep}bps)`);
    const c=checkCap(1200,2000000,22,24);if(c)return c;
  }else if(strategyProfile==='aggressive'){
    if(assetTier==='TIER_1_ANCHOR'||binStep<8)return reject(20,'激进组禁入<8bps或主权慢池，专捕高换手动态溢价 */SOL 池');
    const c=checkCap(300,50000,18,19);if(c)return c;
  }else if(strategyProfile==='alpha_portfolio'){
    if(binStep<4||binStep>55)return reject(20,binStep<4?`组合禁做<4bps高频磨损池 (${binStep}bps)`:`组合严禁高税率土狗池 (${binStep}bps > 55bps)`);
    const c=checkCap(1500,2000000,22,24);if(c)return c;
    const has30m=rawPool.fees?.['30m']!=null,f30=Number(rawPool.fees?.['30m'])||0,liveDailyPct=((f30*48)/tvl)*100;
    const minLiveDailyPct=assetTier==='TIER_1_ANCHOR'?0.12:0.25,minF30Usd=assetTier==='TIER_1_ANCHOR'?2.5:3.5;
    if(has30m&&(f30<minF30Usd||liveDailyPct<minLiveDailyPct))return reject(29,`30m 实时套利流休眠 (${liveDailyPct.toFixed(2)}%/日 < ${minLiveDailyPct}%/日)`);
  }else if(strategyProfile==='sol_sniper'){
    if(assetTier==='TIER_1_ANCHOR'||binStep<8)return reject(20,'纯SOL接针组禁入低波大币/超窄慢池，专打≥8bps高弹性脉冲');
    const c=checkCap(400,50000,15,18);if(c)return c;
    const has30m=rawPool.fees?.['30m']!=null,f30=Number(rawPool.fees?.['30m'])||0,impliedDaily=has30m?f30*48:effFeesDaily;
    const liveDailyPct=(impliedDaily/tvl)*100,pulseAccel=has30m&&fees24h>0?impliedDaily/fees24h:1.0;
    const pulseCoolingDead=has30m&&pulseAccel<0.38&&liveDailyPct<1.5;
    if((has30m&&(f30<6||pulseCoolingDead))||liveDailyPct<0.35)return reject(30,liveDailyPct<0.35?`实时费率过低 (${liveDailyPct.toFixed(2)}%/日 < 0.35%/日)`:`30m 实时热度退潮 (脉冲比 ${pulseAccel.toFixed(2)}x)`);
  }
  const feeTvlRatio=effFeesDaily/tvl,turnover=effVolDaily/tvl;
  const concBoost=assetTier==='TIER_1_ANCHOR'?(binStep<=5?3.8:binStep<=10?3.0:2.1):(binStep<=10?2.2:binStep<=25?1.55:1.0);
  const effYield=Math.min(0.18,feeTvlRatio*concBoost);
  const feeScore=Math.min(44,Math.sqrt(effYield/0.08)*38+(effYield>0.008?4:0));
  const depthScore=Math.min(26,Math.max(0,Math.log10(Math.max(1000,tvl))-4)*11.5+4);
  const turnScore=turnover>50?9:Math.min(18,Math.log1p(turnover)*6.2);
  const gridScore=binStep>=4&&binStep<=30?16:binStep<=100?14:binStep<=200?9:6;
  let totalScore=feeScore+depthScore+turnScore+gridScore;
  if(strategyProfile==='conservative'){
    totalScore=depthScore*1.5+feeScore*0.8+turnScore*0.72+gridScore*1.05+(assetTier==='TIER_1_ANCHOR'?29:4);
  }else if(strategyProfile==='balanced'){
    totalScore=feeScore*1.05+depthScore*1.05+turnScore*0.95+gridScore+(assetTier==='TIER_2_LARGE_CAP'?14:0)+(binStep>=10&&binStep<=30?6:0);
  }else if(strategyProfile==='aggressive'){
    const dynBonus=dynFeePct*100>binStep*1.08?Math.min(12,((dynFeePct*100)/Math.max(8,binStep)-1)*18):0;
    totalScore=feeScore*1.32+turnScore*1.25+depthScore*0.5+gridScore*0.85+dynBonus;
  }else if(strategyProfile==='sol_sniper'){
    const f30=Number(rawPool.fees?.['30m'])||(effFeesDaily/48),liveDailyYield=Math.min(0.25,((f30*48)/tvl)*concBoost);
    const pulseFeeScore=Math.min(48,Math.sqrt(liveDailyYield/0.08)*40),pulseAccel=fees24h>0?Math.min(2.2,(f30*48)/fees24h):1.0;
    totalScore=pulseFeeScore*1.12+depthScore*0.8+gridScore*0.95+(pulseAccel>=1.05?Math.min(14,(pulseAccel-0.9)*12):0)+(binStep>=10&&binStep<=80?6:0);
  }else if(strategyProfile==='alpha_portfolio'){
    const f30=Number(rawPool.fees?.['30m'])||(fees24h/48),liveDailyRatio=Math.min(0.12,(f30*48)/tvl);
    const blended=Math.max(feeTvlRatio*0.55+liveDailyRatio*0.45,liveDailyRatio),cm=binStep<=5?3.2:binStep<=10?2.5:binStep<=25?1.85:1.15;
    const netEvScore=Math.min(52,Math.sqrt(Math.min(0.18,blended*cm)/0.04)*38)-(binStep/10000)*160;
    const holderBonus=holders>1000?Math.min(12,Math.log10(holders)*2.4):6;
    totalScore=netEvScore+depthScore*0.9+holderBonus+(binStep>=4&&binStep<=25?16:8)+(assetTier==='TIER_1_ANCHOR'?8:assetTier==='TIER_2_LARGE_CAP'?9:-2);
  }
  const finalScore=Math.round(Math.max(1,Math.min(99,totalScore))*10)/10;
  return {pool:addr,symbolX,symbolY,assetTier,mintX:tx.address,mintY:WSOL_MINT,decimalsX:tx.decimals??6,decimalsY:9,tvl,vol24h,fees24h,binStep,dynFeePct,currentPrice,feeTvl24hPct,turnover24h,score:finalScore,stage:finalScore>=46?'QUALIFIED':'WATCHLIST',rejectReason:finalScore>=46?null:'综合费效评分未进前排'};
}

function buildMiniSpectrum(market,bot){
  if(!market?.nearbyBins?.length)return [];
  const botBinMap=new Map((bot?.bins??[]).map(b=>[b.binId,b]));
  return market.nearbyBins.filter(b=>Math.abs(b.binId-market.activeId)<=16).map(b=>{
    const bb=botBinMap.get(b.binId),botVal=bb?(bb.currentY||0)+(bb.currentX||0)*market.activePrice:0;
    return {binId:b.binId,bidSol:Number(b.yHuman.toFixed(4)),askSol:Number((b.xHuman*b.price).toFixed(4)),botSol:Number(botVal.toFixed(4)),isActive:b.binId===market.activeId,inBotRange:bot?b.binId>=bot.lowerBinId&&b.binId<=bot.upperBinId:false};
  });
}

function createFreshVaultState(spec){
  return {
    id:spec.id,name:spec.name,shortLabel:spec.shortLabel,tagline:spec.tagline,accent:spec.accent,
    controlGroupFrozen:Boolean(spec.controlGroupFrozen),
    maxConcurrentBots:spec.maxConcurrentBots,initialVaultSol:spec.initialVaultSol,cashSol:spec.initialVaultSol,
    realizedPnlSol:0,totalFeesEarnedSol:0,archivedClosedFeesSol:0,totalGasSimulatedSol:0,totalSwapSlippageSol:0,
    totalRebalances:0,interceptedTxCount:0,peakNavSol:spec.initialVaultSol,maxDrawdownPct:0,
    cooldownPools:new Map(),activeBots:new Map(),closedBotHistory:[],sparkline:[]
  };
}

async function mapWithConcurrency(items,limit,fn){
  const list=[...items],results=new Array(list.length),workers=Math.max(1,Math.min(limit,list.length));
  let idx=0;
  await Promise.all(Array.from({length:workers},async()=>{
    while(idx<list.length){const i=idx++;results[i]=await fn(list[i],i);}
  }));
  return results;
}

export function createAutoHunterEngine({loadPoolMarket,loadPoolMarketsBatch=null,primePoolHint=null,listLocalPools,fetchCandles,enableNetworkRpc=true,stopLossCooldownMs=3600000,exitCooldownMs=300000,impactWindowSize=3,shallowPoolDepthSol=20,requireFullImpactWindow=false,rpcConcurrency=3,enableEconomicRebalanceGate=false,enableAskRecovery=false,toxicMarkoutBps=TOXIC_MARKOUT_BPS,toxicMarkoutMinSamples=TOXIC_MARKOUT_MIN_SAMPLES,logger=null,fetcher=fetch}){
  let startedAt=Date.now(),selectedFocusKey=null,probeCursor=0,allocRotation=0,apiSolUsdHint=180;
  let scanInFlight=false,stepInFlight=false,loopTimer=null,lastGlobalScanAt=0,lastCheckpointAt=0,rawPoolCache=[],radarPools=[];
  const strategyVaults=new Map(STRATEGY_SPECS.map(s=>[s.id,createFreshVaultState(s)]));
  const impactHistory=new Map(),poolMicroState=new Map(),tickCandleMemo=new Map(),rejectLogLastAt=new Map();
  function logThrottledReject(type,key,payload,intervalMs=60000){
    const now=Date.now(),prev=rejectLogLastAt.get(key)||0;
    if(now-prev<intervalMs)return;
    if(rejectLogLastAt.has(key))rejectLogLastAt.delete(key);
    rejectLogLastAt.set(key,now);
    while(rejectLogLastAt.size>256)rejectLogLastAt.delete(rejectLogLastAt.keys().next().value);
    logger?.logEvent(type,payload);
  }
  let radarStats={lastScanAt:0,totalScanned:0,solOrientedCount:0,qualifiedCount:0,rpcProbedCount:0,activeBotCount:0,distinctActivePools:0};
  const fidelityMetrics={
    liveNetworkMode:Boolean(enableNetworkRpc),accountingStandard:ACCOUNTING_STANDARD,
    meteoraScanCycles:0,mainnetRpcEvaluations:0,rpcBatchCoalescedCalls:0,
    causalEngineConnected:true,accumulatorMarkoutActive:true,toxicFlowInterceptions:0,
    staleArchiveFallbackUsed:false,syntheticLiquidityBailoutUsed:false,dilutedFeeConservationActive:true,
    constantSumBinConversionActive:true,positionRentLamportsModeled:true,netDeltaRebalanceActive:true,
    stopLossCooldownActive:true,onchainBroadcastCount:0
  };
  const decisionFeed=[],interceptedReceipts=[],portfolioCurve=[],priceTrails=new Map();
  const isFreshForTrading=m=>!enableNetworkRpc||snapshotIsFresh(m);

  function recordAndCheckImpactStability(spec,pool,slot,impactBps,exitSolDepth){
    const winN=Math.max(1,Math.round(Number(impactWindowSize)||3));
    const key=`${spec.id}:${pool}`,arr=impactHistory.get(key)??[];
    const last=arr[arr.length-1];
    if(!last||last.slot!==slot||last.impactBps!==impactBps){
      arr.push({slot,impactBps,at:Date.now()});
      while(arr.length>winN)arr.shift();
      if(impactHistory.has(key))impactHistory.delete(key);
      impactHistory.set(key,arr);
      while(impactHistory.size>256)impactHistory.delete(impactHistory.keys().next().value);
    }
    const worstImpactBps=Math.max(...arr.map(x=>x.impactBps));
    const isShallow=exitSolDepth<Math.max((spec.minExitSol||0)*4,shallowPoolDepthSol);
    const needed=requireFullImpactWindow||isShallow?winN:1;
    if(worstImpactBps>spec.maxEntryImpactBps)return {ok:false,reason:'WORST_IMPACT_EXCEEDED',worstImpactBps,samples:arr.length,needed};
    if(arr.length<needed)return {ok:false,reason:'IMPACT_STABILITY_WARMING',worstImpactBps,samples:arr.length,needed};
    return {ok:true,worstImpactBps,samples:arr.length,needed};
  }

  function updatePoolCausalEngine(cand,market){
    if(!market?.pool||!(market.activePrice>0))return null;
    const now=Number.isFinite(market.receivedAt)?market.receivedAt:Date.now();
    let st=poolMicroState.get(market.pool);
    if(!st){
      st={prevMarket:null,lastSlot:-1,lastEvalSlot:-1,aiSession:null,lastAiTimeSec:-1,aiSeq:0,interSlotCount:0,flowEvents:[],pendingMarkouts:[],bidMarkouts:[],askMarkouts:[],latest:null};
      poolMicroState.set(market.pool,st);
      if(poolMicroState.size>80)poolMicroState.delete(poolMicroState.keys().next().value);
    }
    if(st.lastEvalSlot===market.slot&&st.latest)return st.latest;
    const isNewSlot=!st.prevMarket||market.slot>st.prevMarket.slot;
    const interSlot=isNewSlot&&st.prevMarket?inferInterSlotActivity(st.prevMarket,market):[];
    if(interSlot.length){
      st.interSlotCount+=interSlot.length;
      for(const ev of interSlot){
        st.flowEvents.push({at:now,volumeQuote:ev.volumeQuote||0,side:ev.side});
        if(ev.source==='ONCHAIN_FEE_ACCUMULATOR'&&market.activePrice>0){
          st.pendingMarkouts.push({dueAt:now+MARKOUT_HORIZON_MS,slot:market.slot,side:ev.side,execPrice:market.activePrice});
        }
      }
    }
    const stillPending=[];
    for(const pm of st.pendingMarkouts){
      if(now>=pm.dueAt&&market.slot>pm.slot){
        if(now-pm.dueAt<=MARKOUT_RETENTION_MS&&pm.execPrice>0){
          const bps=pm.side==='SELL'?((market.activePrice-pm.execPrice)/pm.execPrice)*10000:((pm.execPrice-market.activePrice)/pm.execPrice)*10000;
          if(pm.side==='SELL')st.bidMarkouts.push({at:now,bps}); else st.askMarkouts.push({at:now,bps});
        }
      }else stillPending.push(pm);
    }
    st.pendingMarkouts=stillPending.slice(-64);
    const flowCut=now-120000,mkCut=now-MARKOUT_RETENTION_MS;
    st.flowEvents=st.flowEvents.filter(e=>e.at>=flowCut);
    st.bidMarkouts=st.bidMarkouts.filter(m=>m.at>=mkCut);
    st.askMarkouts=st.askMarkouts.filter(m=>m.at>=mkCut);
    const meanBps=arr=>arr.length?arr.reduce((s,x)=>s+x.bps,0)/arr.length:null;
    const bidBps=meanBps(st.bidMarkouts),askBps=meanBps(st.askMarkouts);
    const proxyMarkout={bid:{count:st.bidMarkouts.length,bps:bidBps},ask:{count:st.askMarkouts.length,bps:askBps}};
    const toxicBid=st.bidMarkouts.length>=toxicMarkoutMinSamples&&Number.isFinite(bidBps)&&bidBps<-toxicMarkoutBps;
    const toxicAsk=st.askMarkouts.length>=toxicMarkoutMinSamples&&Number.isFinite(askBps)&&askBps<-toxicMarkoutBps;
    let engineAnalysis=st.latest?.engineAnalysis??null;
    if(isNewSlot||!st.aiSession){
      try{
        const anchorPrice=10**(market.decimalsX-market.decimalsY),initCap=6.0;
        if(!st.aiSession){
          const req={entry:'sol',pool:market.pool,meme:0,sol:initCap,initialPrice:market.activePrice,goal:'balanced',horizonSeconds:3600,allowDispose:false};
          const riskCfg={binStepBps:market.binStep,anchorPrice,referencePrice:market.activePrice,feeBps:Math.max(1,Math.min(9999,Math.round(market.feeParams.totalFeeBps))),maxLossSol:initCap*0.25,minSolReserve:0.08,maxInventoryRatio:0.78,maxInventoryTokens:Math.max(100,(initCap/Math.max(1e-12,market.activePrice))*4),minDepthSol:Math.min(1.5,Math.max(0.08,(market.exitDepthQuote||0.5)*0.4)),toxicMarkoutBps,toxicMarkoutMinSamples,executionDelaySeconds:0};
          st.aiSession=Engine.createSession(req,riskCfg,'manual',{streaming:true});
        }
        const rawSec=Math.floor(now/1000),tSec=rawSec>st.lastAiTimeSec?rawSec:st.lastAiTimeSec+1;
        st.lastAiTimeSec=tSec; st.aiSeq++;
        const poolBinsRows=[]; for(const b of market.nearbyBins)if(b.valueInQuote>1e-8)poolBinsRows.push({id:b.binId,externalLiquiditySol:b.valueInQuote});
        if(poolBinsRows.length)st.aiSession.push({type:'POOL_STATE',id:`ah-ps-${market.slot}-${st.aiSeq}`,t:tSec,bins:poolBinsRows});
        const flowWindowSec=st.flowEvents.length>=2?Math.max(15,Math.round((now-st.flowEvents[0].at)/1000)):60;
        const obsFlowSol=st.flowEvents.reduce((s,e)=>s+(e.volumeQuote||0),0);
        const fallbackFlowSol=((cand?.vol24h||0)>0&&(cand?.tvl||0)>0)?Math.max(0.5,((cand.vol24h/1440)*(flowWindowSec/60))/Math.max(1,apiSolUsdHint)):1.5;
        const buyVol=st.flowEvents.filter(e=>e.side==='BUY').reduce((s,e)=>s+(e.volumeQuote||0),0);
        const buyImbalance=obsFlowSol>1e-6?(2*buyVol-obsFlowSol)/obsFlowSol:0;
        st.aiSession.push({
          type:'MARKET',id:`ah-m-${market.slot}-${st.aiSeq}`,t:tSec,pool:market.pool,references:[],
          targetReference:{pool:market.pool,price:market.activePrice,depth:Math.max(0.25,market.exitDepthQuote||0.5),basis:'TARGET_BIN_SNAPSHOT',observedAt:tSec,availableAt:tSec},
          paperTargetMode:true,exitDepth:Math.max(0.25,market.exitDepthQuote||0.5),tokenSafe:true,holderShare:0.2,holderOutflow:0,buyImbalance,
          flowSol:obsFlowSol>0?obsFlowSol:fallbackFlowSol,flowWindowSeconds:flowWindowSec,proxyMarkout
        });
        interSlot.forEach((sw,idx)=>{
          const px=Math.max(1e-12,market.activePrice),baseQty=Math.max(1e-8,(sw.volumeQuote||0.01)/px),isBuy=sw.side==='BUY';
          const mmFee=(baseQty*(market.feeParams.totalFeeBps/10000))*(1-(market.feeParams.protocolShare||500)/10000);
          const activeExt=Math.max(0.01,market.binMap.get(market.activeId)?.valueInQuote||1);
          st.aiSession.push({type:'SWAP',id:`ah-sw-${market.slot}-${st.aiSeq}-${idx}`,t:tSec,bin:market.activeId,side:isBuy?'LP_SELL':'LP_BUY',baseQty,externalLiquiditySol:activeExt,mmFeeX:isBuy?0:mmFee,mmFeeY:isBuy?mmFee*px:0});
        });
        engineAnalysis=st.aiSession.analyze();
      }catch{}
      st.prevMarket=market; st.lastSlot=market.slot;
    }
    st.lastEvalSlot=market.slot;
    st.latest={toxicBid,toxicAsk,proxyMarkout,interSlotCount:st.interSlotCount,engineAnalysis};
    return st.latest;
  }

  function applyExitCooldown(vault,spec,pool,pairLabel,cooldownMs,reason){
    if(!(cooldownMs>0))return;
    const untilMs=Date.now()+cooldownMs,prev=vault.cooldownPools.get(pool);
    if(!prev||untilMs>prev.untilMs){
      vault.cooldownPools.set(pool,{untilMs,reason});
      logger?.logEvent('POOL_COOLDOWN_LOCKED',{strategyId:spec.id,pool,pair:pairLabel,cooldownMinutes:Number((cooldownMs/60000).toFixed(2)),reason});
    }
  }

  function pushThought(level,tag,poolSymbol,message,extra={}){
    const entry={id:`log-${randomUUID().slice(0,8)}`,timestamp:Date.now(),level,tag,poolSymbol,message,...extra};
    decisionFeed.unshift(entry);if(decisionFeed.length>160)decisionFeed.length=160;
    logger?.logEvent(`THOUGHT_${level}`,{tag,poolSymbol,message,...extra});
    return entry;
  }

  function recordReceipt(vault,rx){
    vault.interceptedTxCount++;interceptedReceipts.unshift(rx);if(interceptedReceipts.length>100)interceptedReceipts.length=100;
    logger?.logTrade({
      receiptId:rx.id,strategyId:vault.id,strategyLabel:vault.shortLabel,slot:rx.slot,pool:rx.pool,pair:rx.pair,
      tradeType:rx.type,summary:rx.summary,packetBytes:rx.xray?.packetBytes,messageHash:rx.xray?.messageHash,
      computeUnits:rx.xray?.computeUnits,feeSol:rx.xray?.estimatedNetworkFeeSol,
      instructions:(rx.xray?.instructions??[]).map(i=>`${i.programLabel}::${i.name}`),
      strategyCashSolAfter:Number(vault.cashSol.toFixed(6))
    });
  }

  function pushClosedHistory(vault,spec,bot,recoveredSol,realizedSol,exitReason,strandedTokenX=0,exitSlippageSol=0){
    const earnedFeeSol=Number.isFinite(bot.earnedFeesSol)?bot.earnedFeesSol:(bot.unclaimedFeeSol||0);
    const holdMinutes=Number(((Date.now()-bot.openedAt)/60000).toFixed(1));
    const row={
      id:bot.id,strategyId:spec.id,strategyLabel:spec.shortLabel,pool:bot.pool,symbolX:bot.symbolX,symbolY:'SOL',
      assetTier:bot.assetTier||null,sleeveRole:bot.sleeveRole||null,regime:bot.regime||null,shape:bot.shape,
      lowerBinId:bot.lowerBinId,upperBinId:bot.upperBinId,openedAt:bot.openedAt,closedAt:Date.now(),
      holdMinutes,allocatedSol:bot.allocatedSol,recoveredSol,realizedSol,
      feesEarnedSol:earnedFeeSol,exitSlippageSol:Number(exitSlippageSol.toFixed(6)),strandedTokenX,
      rebalanceCount:bot.rebalanceCount||0,passiveFillCount:bot.passiveFillCount||0,exitReason
    };
    vault.closedBotHistory.unshift(row);
    logger?.logEvent('BOT_CLOSED_SUMMARY',row);
    while(vault.closedBotHistory.length>50){
      const dropped=vault.closedBotHistory.pop();
      vault.archivedClosedFeesSol=(vault.archivedClosedFeesSol||0)+(dropped?.feesEarnedSol||0);
    }
  }

  function computeVaultSummary(vault){
    let deployedSol=0,openUnrealizedPnlSol=0,unclaimedFeesSol=0,lockedRentSol=0,coreArb=0,pulseSniper=0,alphaBoost=0;
    for(const bot of vault.activeBots.values()){
      deployedSol+=bot.currentValueSol;openUnrealizedPnlSol+=bot.pnlSol;unclaimedFeesSol+=bot.unclaimedFeeSol;lockedRentSol+=bot.lockedRentSol||0;
      if(bot.sleeveRole==='CORE_ARB')coreArb++;else if(bot.sleeveRole==='PULSE_SNIPER')pulseSniper++;else if(bot.sleeveRole==='ALPHA_BOOST')alphaBoost++;
    }
    const totalNavSol=vault.cashSol+deployedSol;
    if(totalNavSol>vault.peakNavSol)vault.peakNavSol=totalNavSol;
    const ddPct=vault.peakNavSol>0?((totalNavSol-vault.peakNavSol)/vault.peakNavSol)*100:0;
    if(ddPct<vault.maxDrawdownPct)vault.maxDrawdownPct=ddPct;
    const netPnlSol=totalNavSol-vault.initialVaultSol,netPnlPct=vault.initialVaultSol>0?(netPnlSol/vault.initialVaultSol)*100:0;
    const totalFrictionSol=(vault.totalGasSimulatedSol||0)+(vault.totalSwapSlippageSol||0);
    const netFeeAfterFrictionSol=vault.totalFeesEarnedSol-totalFrictionSol;
    const feeCoverageRatio=totalFrictionSol>1e-9?Number((vault.totalFeesEarnedSol/totalFrictionSol).toFixed(3)):null;
    const closed=vault.closedBotHistory,wins=closed.filter(c=>c.realizedSol>0).length;
    const alphaVsSolHodlSol=netPnlSol,alphaVsSolHodlPct=netPnlPct;
    return {
      id:vault.id,name:vault.name,shortLabel:vault.shortLabel,tagline:vault.tagline,accent:vault.accent,
      accountingStandard:ACCOUNTING_STANDARD,
      isPortfolioCombo:Boolean(STRATEGY_MAP.get(vault.id)?.isPortfolioCombo),
      controlGroupFrozen:Boolean(STRATEGY_MAP.get(vault.id)?.controlGroupFrozen),
      sleeveBreakdown:{coreArb,pulseSniper,alphaBoost,breadthState:vault.lastBreadthState||'RISK_ON'},
      maxConcurrentBots:vault.maxConcurrentBots,activeBotCount:vault.activeBots.size,initialVaultSol:vault.initialVaultSol,
      cashSol:vault.cashSol,deployedSol,lockedRentSol,lockedRentIncludedInDeployed:true,rentModel:'DEDUCTED_FROM_CASH_IN_ALLOCATED',
      utilizationPct:totalNavSol>0?(deployedSol/totalNavSol)*100:0,
      totalNavSol,netPnlSol,netPnlPct,
      alphaVsSolHodlSol,alphaVsSolHodlPct,
      realizedPnlSol:vault.realizedPnlSol,openUnrealizedPnlSol,totalFeesEarnedSol:vault.totalFeesEarnedSol,
      archivedClosedFeesSol:vault.archivedClosedFeesSol||0,unclaimedFeesSol,
      totalGasSimulatedSol:vault.totalGasSimulatedSol,totalSwapSlippageSol:vault.totalSwapSlippageSol,
      totalFrictionSol,netFeeAfterFrictionSol,feeCoverageRatio,
      totalRebalances:vault.totalRebalances,interceptedTxCount:vault.interceptedTxCount,maxDrawdownPct:vault.maxDrawdownPct,
      closedCount:closed.length,winRatePct:closed.length>0?(wins/closed.length)*100:null,sparkline:vault.sparkline,
      benchmarks:{
        sol:{navSol:totalNavSol,netPnlSol,netPnlPct,maxDrawdownPct:vault.maxDrawdownPct},
        alphaVsHodl:{vsSolSol:alphaVsSolHodlSol,vsSolPct:alphaVsSolHodlPct}
      }
    };
  }

  function getAggregateSummary(list){
    const sumK=k=>list.reduce((s,v)=>s+(v[k]||0),0);
    const initialVaultSol=sumK('initialVaultSol'),totalNavSol=sumK('totalNavSol'),deployedSol=sumK('deployedSol'),netPnlSol=totalNavSol-initialVaultSol;
    const totalFeesEarnedSol=sumK('totalFeesEarnedSol'),totalGasSimulatedSol=sumK('totalGasSimulatedSol'),totalSwapSlippageSol=sumK('totalSwapSlippageSol');
    const totalFrictionSol=totalGasSimulatedSol+totalSwapSlippageSol,netFeeAfterFrictionSol=totalFeesEarnedSol-totalFrictionSol;
    const leader=[...list].sort((a,b)=>b.netPnlPct-a.netPnlPct)[0];
    return {
      running:true,mode:'THREE_STRATEGY_AUTONOMOUS_ARENA',strategyVersion:STRATEGY_VERSION,accountingStandard:ACCOUNTING_STANDARD,
      leaderStrategyId:leader?.id??'balanced',leaderStrategyLabel:leader?.shortLabel??'均衡自适应',
      initialVaultSol,cashSol:sumK('cashSol'),deployedSol,utilizationPct:totalNavSol>0?(deployedSol/totalNavSol)*100:0,
      totalNavSol,netPnlSol,netPnlPct:initialVaultSol>0?(netPnlSol/initialVaultSol)*100:0,
      alphaVsSolHodlSol:netPnlSol,alphaVsSolHodlPct:initialVaultSol>0?(netPnlSol/initialVaultSol)*100:0,
      realizedPnlSol:sumK('realizedPnlSol'),openUnrealizedPnlSol:sumK('openUnrealizedPnlSol'),
      totalFeesEarnedSol,unclaimedFeesSol:sumK('unclaimedFeesSol'),
      totalGasSimulatedSol,totalSwapSlippageSol,totalFrictionSol,netFeeAfterFrictionSol,
      totalRebalances:sumK('totalRebalances'),interceptedTxCount:sumK('interceptedTxCount'),
      activeBotCount:sumK('activeBotCount'),maxConcurrentBots:sumK('maxConcurrentBots')
    };
  }

  async function persistCheckpointIfDue(force=false){
    if(!logger||(!force&&Date.now()-lastCheckpointAt<25000))return;
    lastCheckpointAt=Date.now();
    try{
      const vaults={},strategyBenchmarks={};
      for(const [id,v] of strategyVaults.entries()){
        const savedClosed=v.closedBotHistory.slice(0,50);
        const prunedFees=v.closedBotHistory.slice(50).reduce((s,c)=>s+(c?.feesEarnedSol||0),0);
        const summary=computeVaultSummary(v);
        strategyBenchmarks[id]={controlGroupFrozen:summary.controlGroupFrozen,benchmarks:summary.benchmarks};
        vaults[id]={
          cashSol:v.cashSol,realizedPnlSol:v.realizedPnlSol,totalFeesEarnedSol:v.totalFeesEarnedSol,
          archivedClosedFeesSol:(v.archivedClosedFeesSol||0)+prunedFees,
          totalGasSimulatedSol:v.totalGasSimulatedSol,totalSwapSlippageSol:v.totalSwapSlippageSol,
          totalRebalances:v.totalRebalances,interceptedTxCount:v.interceptedTxCount,
          peakNavSol:v.peakNavSol,maxDrawdownPct:v.maxDrawdownPct,
          cooldownPools:Object.fromEntries(v.cooldownPools.entries()),activeBots:[...v.activeBots.values()],
          closedBotHistory:savedClosed,sparkline:v.sparkline.slice(-120)
        };
      }
      await logger.saveCheckpoint({
        arenaSchemaVersion:ARENA_SCHEMA_VERSION,strategyVersion:STRATEGY_VERSION,accountingStandard:ACCOUNTING_STANDARD,
        startedAt,fidelityMetrics,strategyBenchmarks,vaults,
        portfolioCurve:portfolioCurve.slice(-240),decisionFeed:decisionFeed.slice(0,80),interceptedReceipts:interceptedReceipts.slice(0,60)
      });
    }catch{}
  }

  async function restoreCheckpoint(){
    if(!logger)return false;
    const cp=await logger.loadCheckpoint();
    if(!cp||cp.arenaSchemaVersion!==ARENA_SCHEMA_VERSION||cp.accountingStandard!==ACCOUNTING_STANDARD||!cp.vaults||cp.strategyVersion!==STRATEGY_VERSION)return false;
    startedAt=cp.startedAt||Date.now();
    if(cp.fidelityMetrics&&typeof cp.fidelityMetrics==='object'){
      for(const k of ['meteoraScanCycles','mainnetRpcEvaluations','rpcBatchCoalescedCalls','toxicFlowInterceptions','onchainBroadcastCount','emptyBinCrossingsIgnored']){
        if(Number.isFinite(cp.fidelityMetrics[k]))fidelityMetrics[k]=cp.fidelityMetrics[k];
      }
      for(const k of ['staleArchiveFallbackUsed','syntheticLiquidityBailoutUsed']){
        if(typeof cp.fidelityMetrics[k]==='boolean')fidelityMetrics[k]=cp.fidelityMetrics[k];
      }
    }
    let restoredBots=0;
    for(const spec of STRATEGY_SPECS){
      const sv=cp.vaults[spec.id],v=strategyVaults.get(spec.id);if(!sv||!v)continue;
      Object.assign(v,{
        cashSol:sv.cashSol??spec.initialVaultSol,realizedPnlSol:sv.realizedPnlSol||0,
        totalFeesEarnedSol:sv.totalFeesEarnedSol||0,archivedClosedFeesSol:sv.archivedClosedFeesSol||0,
        totalGasSimulatedSol:sv.totalGasSimulatedSol||0,totalSwapSlippageSol:sv.totalSwapSlippageSol||0,
        totalRebalances:sv.totalRebalances||0,interceptedTxCount:sv.interceptedTxCount||0,
        peakNavSol:sv.peakNavSol||spec.initialVaultSol,maxDrawdownPct:sv.maxDrawdownPct||0
      });
      v.cooldownPools.clear();
      for(const [p,cd] of Object.entries(sv.cooldownPools??{}))if(cd?.untilMs>Date.now())v.cooldownPools.set(p,cd);
      v.activeBots.clear();
      for(const b of sv.activeBots??[])if(b?.pool&&b?.mintY!==METEORA_SOL_REF_USDC){
        if(!Number.isFinite(b.earnedFeesSol))b.earnedFeesSol=Number.isFinite(b.unclaimedFeeSol)?b.unclaimedFeeSol:0;
        if(!Number.isFinite(b.carryoverX))b.carryoverX=0;
        if(!Number.isFinite(b.carryoverY))b.carryoverY=0;
        v.activeBots.set(b.pool,b);restoredBots++;
      }
      v.closedBotHistory.splice(0,v.closedBotHistory.length,...(sv.closedBotHistory??[]));
      v.sparkline.splice(0,v.sparkline.length,...(sv.sparkline??[]));
    }
    portfolioCurve.splice(0,portfolioCurve.length,...(cp.portfolioCurve??[]));
    decisionFeed.splice(0,decisionFeed.length,...(cp.decisionFeed??[]));
    interceptedReceipts.splice(0,interceptedReceipts.length,...(cp.interceptedReceipts??[]));
    pushThought('BRAIN','纯SOL本位断点恢复','SYSTEM',`已从磁盘恢复五大策略纯 SOL 金库及 ${restoredBots} 个在途 */SOL 影子 LP 仓位`);
    return true;
  }

  async function getMemoizedTrendFeatures(pool,market){
    const memoKey=`${pool}:${market.slot}`,hit=tickCandleMemo.get(memoKey);
    if(hit)return hit;
    const trail=priceTrails.get(pool)??[];
    if(!trail.length||trail[trail.length-1].slot!==market.slot){
      trail.push({t:market.receivedAt,price:market.activePrice,slot:market.slot});
      if(trail.length>40)trail.shift();
      if(priceTrails.has(pool))priceTrails.delete(pool);
      priceTrails.set(pool,trail);
      while(priceTrails.size>96)priceTrails.delete(priceTrails.keys().next().value);
    }
    let returns=[],fromCandles=false;
    try{
      const candles=(await fetchCandles(pool,'5m',market))?.candles??[];
      for(let i=1;i<candles.length;i++)if(candles[i-1].close>0&&candles[i].close>0)returns.push(Math.log(candles[i].close/candles[i-1].close));
      if(returns.length>=3)fromCandles=true;
    }catch{}
    let volScale=1;
    if(!fromCandles&&trail.length>=2){
      returns=[];let dtSum=0,dtCnt=0;
      for(let i=1;i<trail.length;i++){
        if(trail[i-1].price>0&&trail[i].price>0)returns.push(Math.log(trail[i].price/trail[i-1].price));
        const dt=((trail[i].t||0)-(trail[i-1].t||0))/1000;
        if(dt>=2){dtSum+=dt;dtCnt++;}
      }
      if(dtCnt>0)volScale=Math.min(4,Math.max(0.5,Math.sqrt(300/(dtSum/dtCnt))));
    }
    const recentRets=returns.slice(-12),netTrend=recentRets.reduce((s,r)=>s+r,0),absSum=recentRets.reduce((s,r)=>s+Math.abs(r),0);
    const efficiency=absSum>1e-9?Math.abs(netTrend)/absSum:0,stepDrop=recentRets.length?Math.min(...recentRets):0;
    const volatilityPct=recentRets.length?Math.sqrt(recentRets.reduce((s,r)=>s+r*r,0)/recentRets.length)*volScale*100:0.8;
    const out={netTrend,absSum,efficiency,stepDrop,volatilityPct};
    tickCandleMemo.set(memoKey,out);
    return out;
  }

  async function evaluate6LayerAdmission(spec,cand,market,sleeveOverride=null){
    if(market.mintY!==WSOL_MINT||market.mintX===WSOL_MINT){
      return {admitted:false,regime:'NON_SOL_QUOTE_BLOCKED',volatilityPct:0,efficiency:0,netTrendPct:0,reason:'非纯 */SOL 计价池，已按纯 SOL 本位规则硬拦截'};
    }
    const {netTrend,absSum,efficiency,stepDrop,volatilityPct}=await getMemoizedTrendFeatures(cand.pool,market);
    const micro=updatePoolCausalEngine(cand,market);
    const exitSolDepth=marketExitDepthSol(market),totalPoolSolSide=market.totalPoolY||0;
    if(exitSolDepth<spec.minExitSol&&totalPoolSolSide<spec.minExitSol){
      return {admitted:false,regime:'SHALLOW_EXIT',volatilityPct,efficiency,netTrendPct:netTrend*100,reason:`[${spec.shortLabel}] SOL 退出深度 ${exitSolDepth.toFixed(3)} SOL < ${spec.minExitSol} SOL`};
    }
    if(stepDrop < -0.18||(netTrend < -0.25&&efficiency>0.68)){
      return {admitted:false,regime:'STRESS_DUMP',volatilityPct,efficiency,netTrendPct:netTrend*100,reason:`M02 暴跌毒流门禁拦截 (累计 ${(netTrend*100).toFixed(1)}%, 效率 ${efficiency.toFixed(2)})`};
    }
    const engFlags=micro?.engineAnalysis?.flags??[];
    const hasToxicBid=!spec.controlGroupFrozen&&(micro?.toxicBid||engFlags.includes('TOXIC_BID'));
    const hasSlowBleed=!spec.controlGroupFrozen&&engFlags.includes('SLOW_BLEED_STRESS');
    if(hasToxicBid){
      fidelityMetrics.toxicFlowInterceptions++;
      const mkBps=micro?.proxyMarkout?.bid?.bps;
      return {admitted:false,regime:'TOXIC_BID_DEFENSE',volatilityPct,efficiency,netTrendPct:netTrend*100,reason:`[${spec.shortLabel}] M02 30s 链上累加器毒流门禁拦截 (Markout ${Number.isFinite(mkBps)?mkBps.toFixed(1):'-35'}bps)`};
    }
    if(hasSlowBleed&&!spec.allowDowntrend){
      return {admitted:false,regime:'SLOW_BLEED_DEFENSE',volatilityPct,efficiency,netTrendPct:netTrend*100,reason:`[${spec.shortLabel}] 六层因果引擎识别 30m 慢性阴跌失血 (SLOW_BLEED_STRESS)`};
    }
    let regime='HEALTHY_RANGE',baseHalf=market.binStep<=2?30:market.binStep<=5?22:market.binStep<=10?14:Math.max(4,Math.min(30,Math.round(900/Math.max(25,market.binStep))));
    let halfWidth=Math.max(3,Math.min(33,Math.round(baseHalf*spec.widthScale))),shape='curve';
    if(efficiency>0.58&&netTrend>0.04){regime='UPTREND';shape=spec.id==='aggressive'?'spot':'bid_ask';halfWidth=Math.min(26,halfWidth+2);}
    else if((efficiency>0.52&&netTrend < -0.025)||netTrend < -0.045){regime='DOWNTREND_DEFENSIVE';shape='bid_ask';halfWidth=Math.min(28,halfWidth+3);}
    else if(absSum<0.015){regime='TIGHT_RANGE';shape=spec.id==='aggressive'?'spot':'curve';halfWidth=Math.max(3,Math.round(halfWidth*0.8));}
    else shape=spec.id==='conservative'?'curve':spec.id==='aggressive'?'spot':cand.turnover24h>6?'spot':'curve';

    const engSel=!spec.controlGroupFrozen&&micro?.interSlotCount>=2&&micro?.engineAnalysis?.selected?.feasible?micro.engineAnalysis.selected:null;
    const engShape=engSel?.action?.spec?.shape;
    if(engShape&&['spot','curve','bid_ask','hybrid'].includes(engShape)&&regime!=='DOWNTREND_DEFENSIVE')shape=engShape;

    const liveYieldPct=cand.pulseDailyYieldPct||cand.feeTvl24hPct;
    if(spec.isPortfolioCombo){
      const role=sleeveOverride||'CORE_ARB',useSingleSol=role==='PULSE_SNIPER'||(role==='ALPHA_BOOST'&&(market.binStep>20||volatilityPct>0.95));
      if(useSingleSol){
        const ladderBins=market.binStep<=2?32:market.binStep<=5?24:Math.max(5,Math.min(16,Math.round(480/Math.max(8,market.binStep))));
        const loBin=market.activeId-ladderBins,hiBin=market.activeId-1,admitted=regime!=='DOWNTREND_DEFENSIVE';
        const singleSolShape=enableAskRecovery?'bid_ask':'spot';
        return {
          admitted,regime,shape:singleSolShape,singleSidedSol:true,sleeveRole:role,sleeveLabel:role==='PULSE_SNIPER'?'纯SOL脉冲翼':'机动增强翼',
          lowerBinId:loBin,upperBinId:hiBin,volatilityPct,efficiency,netTrendPct:netTrend*100,
          expectedFee4hSol:((liveYieldPct/100)/6)*3.8*1.4,cvar95Sol:Math.max(0.003,(volatilityPct/100)*0.7*3.8),utilitySol:engSel?.utility??0.02,
          layers:{l1Depth:`[组合·${role==='PULSE_SNIPER'?'纯SOL翼':'机动翼'}] #${market.activeId} (${market.binStep}bps) · 买盘深度 ${exitSolDepth.toFixed(1)} SOL`,l2Regime:`${regime} · 30m脉冲 ${liveYieldPct.toFixed(2)}%/日 · ${cand.assetTier||'TIER_2'}`,l3Budget:'卫星仓 100%纯SOL (0开门税/0山寨敞口) · 分级风控限额',l4Forecast:`波动 ${volatilityPct.toFixed(2)}% · 30s因果毒流监控在线 · ${ladderBins} 格`,l5Utility:`${singleSolShape.toUpperCase()} [${loBin}~${hiBin}] · 浮盈棘轮锁利 + SOL止损 ${spec.stopLossPct}%`,l6Ledger:'纯SOL本位三层协同 + 全市场宽度SOL护盾'},
          reason:!admitted?'[组合卫星] 趋势转弱防守空仓':`[组合·纯SOL脉冲翼] 0税阶梯 [${loBin}~${hiBin}]`
        };
      }
      const coreHalf=market.binStep<=2?28:market.binStep<=5?20:Math.max(4,Math.min(14,Math.round(180/Math.max(6,market.binStep))));
      const coreShape=engShape&&['spot','curve','bid_ask','hybrid'].includes(engShape)?engShape:(role==='CORE_ARB'?'curve':'spot');
      const admitted=regime!=='DOWNTREND_DEFENSIVE'&&netTrend > -0.04,lbl=cand.assetTier==='TIER_1_ANCHOR'?'对SOL蓝筹核':role==='CORE_ARB'?'蓝筹套利核':'机动增强仓';
      return {
        admitted,regime,shape:coreShape,singleSidedSol:false,sleeveRole:role,sleeveLabel:lbl,
        lowerBinId:market.activeId-coreHalf,upperBinId:market.activeId+coreHalf,volatilityPct,efficiency,netTrendPct:netTrend*100,
        expectedFee4hSol:((liveYieldPct/100)/6)*5.0*2.4,cvar95Sol:Math.max(0.004,(volatilityPct/100)*0.9*5.0),utilitySol:engSel?.utility??0.03,
        layers:{l1Depth:`[组合·${lbl}] #${market.activeId} (${market.binStep}bps) · 买盘深度 ${exitSolDepth.toFixed(1)} SOL`,l2Regime:`${regime} · 跨币套利流 ${liveYieldPct.toFixed(2)}%/日 · 趋势 ${(netTrend*100).toFixed(2)}%`,l3Budget:`分级超配核心仓 (${cand.assetTier||'TIER_1'}) · 超低门票 (${market.binStep}bps)`,l4Forecast:`窄幅聚拢 ±${coreHalf} 格 · 30s累加器因果CVaR在线`,l5Utility:`${coreShape.toUpperCase()} [±${coreHalf}格] · 浮盈棘轮锁利 + SOL止损 ${spec.stopLossPct}%`,l6Ledger:'纯SOL本位净额移仓 + 僵尸仓45m自动换马 + 宽度护盾'},
        reason:!admitted?'[组合核心] 趋势偏弱观望':`[组合·${lbl}] ${coreShape.toUpperCase()} [±${coreHalf}格]`
      };
    }
    if(spec.singleSidedSol){
      const ladderBins=market.binStep<=2?32:market.binStep<=5?24:Math.max(4,Math.min(16,Math.round(480/Math.max(10,market.binStep))));
      const loBin=market.activeId-ladderBins,hiBin=market.activeId-1;
      const singleSolShape=enableAskRecovery?'bid_ask':'spot';
      const slotCapital=spec.initialVaultSol/spec.maxConcurrentBots,expectedFee4h=((liveYieldPct/100)/24)*4*slotCapital*1.35,cvar95Loss=Math.max(0.004,(volatilityPct/100)*0.85*slotCapital);
      const admitted=regime!=='DOWNTREND_DEFENSIVE';
      return {
        admitted,regime,shape:singleSolShape,singleSidedSol:true,lowerBinId:loBin,upperBinId:hiBin,volatilityPct,efficiency,netTrendPct:netTrend*100,
        expectedFee4hSol:expectedFee4h,cvar95Sol:cvar95Loss,utilitySol:engSel?.utility??(expectedFee4h-0.3*cvar95Loss),
        layers:{l1Depth:`[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,l2Regime:`${regime} · 30m实时费效 ${liveYieldPct.toFixed(2)}%/日 · 趋势 ${(netTrend*100).toFixed(2)}%`,l3Budget:`100%纯SOL单边挂单 · 0 山寨买币敞口 · 0 进场换汇税 (${cand.assetTier||'TIER_2'})`,l4Forecast:`波动振幅 ${volatilityPct.toFixed(2)}% · 30s毒流门禁在线 · ${ladderBins} 格`,l5Utility:`${singleSolShape==='spot'?'均匀阶梯 SPOT':'倒金字塔 BID_ASK'} [${loBin}~${hiBin}] · 纯SOL止损 ${spec.stopLossPct}%`,l6Ledger:'单边纯SOL挂单 + 零滑点撤池保护 + 128-bit 稀释计费'},
        reason:!admitted?`[${spec.shortLabel}] 趋势单边走弱 (${(netTrend*100).toFixed(1)}%)，观望不接飞刀`:`[${spec.shortLabel}] 100%纯SOL阶梯挂单 [${loBin}~${hiBin}] (0开门税)`
      };
    }
    const slotCapital=spec.initialVaultSol/spec.maxConcurrentBots,cb=spec.id==='aggressive'?1.28:spec.id==='conservative'?0.78:1.0;
    const expectedFee4h=((cand.feeTvl24hPct/100)/24)*4*slotCapital*cb,cvar95Loss=Math.max(0.005,(volatilityPct/100)*1.4*slotCapital);
    const admitted=regime!=='DOWNTREND_DEFENSIVE'||spec.allowDowntrend;
    return {
      admitted,regime,shape,lowerBinId:market.activeId-halfWidth,upperBinId:market.activeId+halfWidth,volatilityPct,efficiency,netTrendPct:netTrend*100,
      expectedFee4hSol:expectedFee4h,cvar95Sol:cvar95Loss,utilitySol:engSel?.utility??(expectedFee4h-0.35*cvar95Loss),
      layers:{l1Depth:`[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,l2Regime:`${regime} · 趋势 ${(netTrend*100).toFixed(2)}% · 效率 ${efficiency.toFixed(2)}`,l3Budget:`分级配额 (${cand.assetTier||'TIER_2'}) · 冲击阈值 ≤${spec.maxEntryImpactBps}bps`,l4Forecast:`波动振幅 ${volatilityPct.toFixed(2)}% · 24h费效 ${cand.feeTvl24hPct.toFixed(2)}%`,l5Utility:`胜出形态 ${shape.toUpperCase()} [±${halfWidth}格] · 纯SOL止损 ${spec.stopLossPct}%`,l6Ledger:'纯SOL本位 Q64 恒定和分仓 + 真实池深稀释计费 + 0.0574 SOL 租金闭环'},
      reason:!admitted?`[${spec.shortLabel}] 单边阴跌 (${(netTrend*100).toFixed(1)}%)，M02 门禁防御空仓`:`[${spec.shortLabel}] 准入通过 [${regime}] · ${shape.toUpperCase()} [±${halfWidth}格]`
    };
  }

  async function scanGlobalPools(force=false){
    if(scanInFlight||(!force&&Date.now()-lastGlobalScanAt<40000&&radarPools.length>0))return;
    scanInFlight=true;const t0=Date.now();
    try{
      let rawItems=[];
      if(enableNetworkRpc){
        const urls=[
          `${METEORA_API_BASE}/pools?page=1&page_size=80&sort_by=fee_24h:desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=80&query=${WSOL_MINT}&sort_by=volume_24h:desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=80&query=${WSOL_MINT}&sort_by=fee_30m:desc&filter_by=tvl%3E%3D5000`,
          `${METEORA_API_BASE}/pools?page=1&page_size=80&query=${WSOL_MINT}&sort_by=fee_tvl_ratio_30m:desc&filter_by=tvl%3E%3D5000`
        ];
        let fetchErr=null;
        for(const u of urls){
          try{
            const res=await fetcher(u,{signal:AbortSignal.timeout(8500),redirect:'error'});
            if(res.ok){
              const p=await res.json(),list=Array.isArray(p?.data)?p.data:Array.isArray(p?.pairs)?p.pairs:[];
              if(list.length){rawItems.push(...list);fetchErr=null;}
            }else if(!rawItems.length)fetchErr=`METEORA_HTTP_${res.status}`;
          }catch(e){if(!rawItems.length)fetchErr=e.message||'METEORA_FETCH_ERR';}
        }
        if(fetchErr&&!rawItems.length)logger?.logEvent('SCAN_API_ERR',{error:fetchErr,durationMs:Date.now()-t0});
        if(rawItems.length){rawPoolCache=rawItems;fidelityMetrics.meteoraScanCycles++;}else if(rawPoolCache.length)rawItems=rawPoolCache;
      }else{
        rawItems=(await listLocalPools()).filter(lp=>!lp.symbolY||lp.symbolY==='SOL').map(lp=>({address:lp.pool,token_x:{address:lp.mintX||'11111111111111111111111111111111',symbol:lp.symbolX||lp.pool.slice(0,4),decimals:6},token_y:{address:WSOL_MINT,symbol:'SOL',decimals:9},tvl:lp.tvlUsd||55000,volume:{'24h':lp.volume24hUsd||180000},fees:{'24h':lp.fees24hUsd||620},bin_step:lp.binStep||50,dynamic_fee_pct:(lp.dynamicFeeBps||50)/100,current_price:lp.activePrice||0.001}));
      }
      // 仅用于把外部 API 美元成交量折算为 Engine 冷启动 SOL 流量（不进账本、不涉任何 USDC 交易）
      const solRef=rawItems.filter(it=>it?.token_x?.address===WSOL_MINT&&it?.token_y?.address===METEORA_SOL_REF_USDC&&Number(it.current_price)>0).sort((a,b)=>(Number(b.tvl)||0)-(Number(a.tvl)||0))[0];
      if(solRef&&Number(solRef.current_price)>0)apiSolUsdHint=Number(solRef.current_price);

      const seen=new Set(),masterScored=[];
      for(const item of rawItems){
        if(!item?.address||seen.has(item.address))continue;
        seen.add(item.address);
        const bal=scorePoolCandidate(item,'balanced');if(!bal)continue;
        const alp=scorePoolCandidate(item,'alpha_portfolio'),con=scorePoolCandidate(item,'conservative'),agg=scorePoolCandidate(item,'aggressive'),snp=scorePoolCandidate(item,'sol_sniper');
        const fees30m=Number(item.fees?.['30m'])||0,pulseDailyYieldPct=bal.tvl>0&&fees30m>0?((fees30m*48)/bal.tvl)*100:bal.feeTvl24hPct;
        const scoresByStrategy={alpha_portfolio:alp?.stage==='QUALIFIED'?alp.score:0,conservative:con?.stage==='QUALIFIED'?con.score:0,balanced:bal.stage==='QUALIFIED'?bal.score:0,aggressive:agg?.stage==='QUALIFIED'?agg.score:0,sol_sniper:snp?.stage==='QUALIFIED'?snp.score:0};
        const qualRow=[bal,alp,con,agg,snp].find(x=>x?.stage==='QUALIFIED')||bal;
        const anyQual=qualRow.stage==='QUALIFIED';
        masterScored.push({...qualRow,score:Math.max(qualRow.score||0,...Object.values(scoresByStrategy)),holders:item.token_x?.holders??null,marketCap:item.token_x?.market_cap??null,pulseDailyYieldPct,scoresByStrategy,stage:anyQual?'QUALIFIED':bal.stage});
      }
      masterScored.sort((a,b)=>b.score-a.score);
      const prevMap=new Map(radarPools.map(p=>[p.pool,p]));
      radarPools=masterScored.slice(0,45).map(p=>{
        primePoolHint?.(p.pool,p);
        const old=prevMap.get(p.pool),activeStrategies=STRATEGY_SPECS.filter(s=>strategyVaults.get(s.id).activeBots.has(p.pool)).map(s=>s.id);
        return {...p,onChainSlot:old?.onChainSlot??null,exitDepthSol:old?.exitDepthSol??null,regime:old?.regime??null,layers:old?.layers??null,gateNote:old?.gateNote??p.rejectReason,activeStrategies,botActive:activeStrategies.length>0};
      });
      lastGlobalScanAt=Date.now();
      const qualified=radarPools.filter(p=>p.stage==='QUALIFIED'),distinctPools=new Set();
      let activeBotCount=0;
      for(const s of STRATEGY_SPECS)for(const k of strategyVaults.get(s.id).activeBots.keys()){activeBotCount++;distinctPools.add(k);}
      radarStats={lastScanAt:lastGlobalScanAt,totalScanned:seen.size,solOrientedCount:masterScored.length,qualifiedCount:qualified.length,rpcProbedCount:radarPools.filter(p=>p.onChainSlot).length,activeBotCount,distinctActivePools:distinctPools.size};
      logger?.logEvent('SCAN_CYCLE_OK',{durationMs:Date.now()-t0,totalScanned:radarStats.totalScanned,solOriented:masterScored.length,qualified:qualified.length});
      const topNames=qualified.slice(0,3).map(p=>`${p.symbolX}/SOL(${p.score})`).join(' · ');
      pushThought('SCAN','纯SOL猎池脉冲扫描','GLOBAL',`Meteora 全网去重扫描 ${radarStats.totalScanned} 池（纯 */SOL 池 ${masterScored.length} 个）→ 筛出 ${qualified.length} 个候选池${topNames?'：'+topNames:''}`);
    }finally{scanInFlight=false;}
  }

  function markBotToMarket(vault,bot,market){
    const prevActiveId=bot.activeId??market.activeId;
    let curX=0,curY=0;
    for(const b of bot.bins){
      const mb=market.binMap.get(b.binId),priceQ64=BigInt(b.priceQ64Raw||mb?.priceQ64Raw||K.Q),botLiqQ64=BigInt(b.virtualLiquidityQ64||'0');
      const extSupply=mb?BigInt(mb.liquiditySupplyRaw||'0'):0n;
      const extX=mb?BigInt(mb.amountXRaw||'0'):0n,extY=mb?BigInt(mb.amountYRaw||'0'):0n,extValQ64=extY*K.Q+extX*priceQ64;
      let botShare=BigInt(b.shareRaw||'0');
      if(botShare===0n&&botLiqQ64>0n&&extSupply>0n&&extValQ64>0n){botShare=(extSupply*botLiqQ64)/extValQ64;b.shareRaw=botShare.toString();}
      if(botLiqQ64>0n&&priceQ64>0n){
        if(b.binId<market.activeId){b.currentX=0;b.currentY=rawToHuman(botLiqQ64/K.Q,market.decimalsY);}
        else if(b.binId>market.activeId){b.currentY=0;b.currentX=rawToHuman(botLiqQ64/priceQ64,market.decimalsX);}
        else{
          const yValQ64=extValQ64>0n?(botLiqQ64*(extY*K.Q))/extValQ64:botLiqQ64/2n;
          b.currentY=rawToHuman(yValQ64/K.Q,market.decimalsY);
          b.currentX=rawToHuman((botLiqQ64-yValQ64)/priceQ64,market.decimalsX);
        }
      }
      if(mb&&extSupply>0n&&botLiqQ64>0n){
        const dGx=BigInt(mb.feeXPerTokenRaw)-BigInt(b.checkpointFeeXRaw||mb.feeXPerTokenRaw);
        const dGy=BigInt(mb.feeYPerTokenRaw)-BigInt(b.checkpointFeeYRaw||mb.feeYPerTokenRaw);
        const num=botShare>0n?botShare:botLiqQ64,den=botShare>0n?(extSupply+botShare):(extValQ64>0n?extValQ64+botLiqQ64:0n);
        if(dGx>0n&&den>0n){
          const rawFx=(extSupply*dGx*num)/(den<<128n),addFx=rawToHuman(rawFx,market.decimalsX);
          if(addFx>0){const addFeeSol=addFx*market.activePrice;bot.accruedFeeX+=addFx;bot.earnedFeesSol=(bot.earnedFeesSol||0)+addFeeSol;vault.totalFeesEarnedSol+=addFeeSol;}
          b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
        }else if(dGx<0n)b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
        if(dGy>0n&&den>0n){
          const rawFy=(extSupply*dGy*num)/(den<<128n),addFy=rawToHuman(rawFy,market.decimalsY);
          if(addFy>0){bot.accruedFeeY+=addFy;bot.earnedFeesSol=(bot.earnedFeesSol||0)+addFy;vault.totalFeesEarnedSol+=addFy;}
          b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
        }else if(dGy<0n)b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
      }
      const nowSide=b.binId<market.activeId?'BID':b.binId>market.activeId?'ASK':'ACTIVE';
      if(b.lastActiveSide&&b.lastActiveSide!==nowSide){
        const crossed=(prevActiveId<b.binId&&market.activeId>b.binId)||(prevActiveId>b.binId&&market.activeId<b.binId);
        if(extSupply===0n&&crossed&&botLiqQ64>0n)fidelityMetrics.emptyBinCrossingsIgnored=(fidelityMetrics.emptyBinCrossingsIgnored||0)+1;
        bot.passiveFillCount++;
      }
      b.lastActiveSide=nowSide;curX+=b.currentX;curY+=b.currentY;
    }
    const isAskLadder=Boolean(bot.singleSidedSol&&bot.askRecoveryMode);
    const nowInRange=bot.singleSidedSol?(isAskLadder?market.activeId>=bot.lowerBinId-3&&market.activeId<=bot.upperBinId:market.activeId>=bot.lowerBinId&&market.activeId<=bot.upperBinId+3):(market.activeId>=bot.lowerBinId&&market.activeId<=bot.upperBinId);
    if(nowInRange){bot.outOfRangeSince=null;bot.economicHoldCount=0;}else if(!bot.outOfRangeSince)bot.outOfRangeSince=Date.now();
    Object.assign(bot,{currentX:curX,currentY:curY,inRange:nowInRange,lastSlot:market.slot,currentPrice:market.activePrice,activeId:market.activeId,exitDepthSol:marketExitDepthSol(market),dynamicFeeBps:market.feeParams.totalFeeBps});

    const feeValSol=bot.accruedFeeX*market.activePrice+bot.accruedFeeY;
    const carryValSol=(bot.carryoverX||0)*market.activePrice+(bot.carryoverY||0);
    const liqOnlyValSol=curX*market.activePrice+curY;
    bot.unclaimedFeeMarkToMarketSol=feeValSol;
    bot.unclaimedFeeSol=Number.isFinite(bot.earnedFeesSol)?bot.earnedFeesSol:0;

    let estExitCostSol=EST_CLOSE_GAS_SOL;
    const totalTokenX=curX+bot.accruedFeeX+(bot.carryoverX||0);
    if(totalTokenX>0&&market.activePrice>0){
      const idealSol=totalTokenX*market.activePrice,sq=quoteSpotSwap(market,{side:'SELL',amountIn:totalTokenX,slippageBps:200});
      estExitCostSol+=(sq.feasible&&sq.amountOut>0?Math.max(0,idealSol-sq.amountOut):idealSol)+EST_SWAP_GAS_SOL;
    }
    bot.estExitCostSol=estExitCostSol;
    bot.currentValueSol=Math.max(0,liqOnlyValSol+feeValSol+carryValSol+(bot.lockedRentSol||0)-estExitCostSol);
    bot.solRatioPct=(curY/Math.max(1e-9,liqOnlyValSol))*100;
    bot.pnlSol=bot.currentValueSol-bot.allocatedSol;
    bot.pnlPct=(bot.pnlSol/bot.allocatedSol)*100;
    bot.peakPnlPct=Math.max(bot.peakPnlPct??bot.pnlPct,bot.pnlPct);
    const cb=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
    bot.riskPnlPct=cb>0?(((bot.cumulativeRealizedSol||0)+bot.pnlSol)/cb)*100:bot.pnlPct;

    bot.miniSpectrum=buildMiniSpectrum(market,bot);
    bot.sparkline=bot.sparkline??[];
    const lastSp=bot.sparkline[bot.sparkline.length-1];
    if(!lastSp||lastSp.slot!==market.slot){bot.sparkline.push({slot:market.slot,nav:Number(bot.currentValueSol.toFixed(5))});if(bot.sparkline.length>36)bot.sparkline.shift();}
  }

  function autonomousCloseBot(spec,vault,bot,market,reasonLabel,isRebalance=false){
    markBotToMarket(vault,bot,market);
    const pairLabel=`${bot.symbolX}/SOL`;
    const closeXray=buildLpCloseXray({market,positionId:bot.id,lowerBinId:bot.lowerBinId,upperBinId:bot.upperBinId,bpsToRemove:10000});
    vault.totalGasSimulatedSol+=closeXray.estimatedNetworkFeeSol;
    let recoveredSol=(bot.lockedRentSol||0)-closeXray.estimatedNetworkFeeSol+bot.currentY+bot.accruedFeeY+(bot.carryoverY||0);
    let strandedTokenX=0,exitSlippageSol=0;
    const totalToken=bot.currentX+bot.accruedFeeX+(bot.carryoverX||0);
    if(totalToken>0){
      const sq=quoteSpotSwap(market,{side:'SELL',amountIn:totalToken,slippageBps:200});
      if(sq.feasible&&sq.amountOut>0){
        exitSlippageSol=Math.max(0,sq.amountInUsed*market.activePrice-sq.amountOut);
        vault.totalSwapSlippageSol+=exitSlippageSol;
        recoveredSol+=sq.amountOut-sq.xray.estimatedNetworkFeeSol;
        vault.totalGasSimulatedSol+=sq.xray.estimatedNetworkFeeSol;
        strandedTokenX=Math.max(0,sq.unfilledIn||0);
        recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:'AUTO_SELL_SWEEP',summary:`[${spec.shortLabel}·平仓换回SOL] ${pairLabel} · 真实扫Bid盘收回 ${sq.amountOut.toFixed(4)} SOL (冲击 ${sq.priceImpactBps.toFixed(0)}bps)`,xray:sq.xray});
      }else strandedTokenX=totalToken;
      if(strandedTokenX>0)logger?.logEvent('EXIT_LIQUIDITY_CRUNCH',{strategyId:spec.id,pool:bot.pool,pair:pairLabel,strandedTokenX});
    }
    const netCashDelta=Math.max(-vault.cashSol,recoveredSol),realized=netCashDelta-bot.allocatedSol;
    vault.cashSol+=netCashDelta;vault.realizedPnlSol+=realized;vault.activeBots.delete(bot.pool);
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:isRebalance?'AUTO_REBALANCE_EXIT':'AUTO_LP_EXIT',summary:`[${spec.shortLabel}·${isRebalance?'移仓撤单':'平仓结算'}] ${pairLabel} · 收回 ${Math.max(0,netCashDelta).toFixed(4)} SOL (${realized>=0?'+':''}${realized.toFixed(4)} SOL)`,xray:closeXray});
    pushClosedHistory(vault,spec,bot,Math.max(0,netCashDelta),realized,reasonLabel,strandedTokenX,exitSlippageSol);
    pushThought(isRebalance?'EXEC':'RISK',`${spec.shortLabel}·${isRebalance?'动态移仓':'自动撤池'}`,pairLabel,`${reasonLabel} → 结转 ${Math.max(0,netCashDelta).toFixed(4)} SOL (${realized>=0?'+':''}${realized.toFixed(4)} SOL)`);
    return Math.max(0,netCashDelta);
  }

  function autonomousRebalanceBot(spec,vault,bot,cand,market,admission,reasonLabel){
    if(!isFreshForTrading(market))return false;
    markBotToMarket(vault,bot,market);
    const pairLabel=`${cand.symbolX}/SOL`;
    const closeXray=buildLpCloseXray({market,positionId:bot.id,lowerBinId:bot.lowerBinId,upperBinId:bot.upperBinId,bpsToRemove:10000});
    const closeGas=closeXray.estimatedNetworkFeeSol,reserveForRentAndOpenGas=POSITION_RENT_SOL+0.00025;
    let availSolY=bot.currentY+bot.accruedFeeY+(bot.carryoverY||0)+(bot.lockedRentSol||0)-closeGas;
    let availTokenX=bot.currentX+bot.accruedFeeX+(bot.carryoverX||0);
    let preSellGas=0,preSellSlip=0;
    if(availSolY<reserveForRentAndOpenGas+0.00004&&availTokenX>0&&market.activePrice>0){
      const deficitSol=reserveForRentAndOpenGas-availSolY+0.0006;
      const preQ=quoteSpotSwap(market,{side:'SELL',amountIn:Math.min(availTokenX*0.5,(deficitSol/market.activePrice)*1.05),slippageBps:150});
      if(preQ.feasible&&preQ.amountOut>0){
        availTokenX=Math.max(0,availTokenX-preQ.amountInUsed);
        preSellGas=preQ.xray.estimatedNetworkFeeSol;
        availSolY+=preQ.amountOut-preSellGas;
        preSellSlip=Math.max(0,preQ.amountInUsed*market.activePrice-preQ.amountOut);
      }
    }
    const lpQ=quoteLpDeposit(market,{lowerBinId:admission.lowerBinId,upperBinId:admission.upperBinId,shape:admission.shape,solAmount:Math.max(0,availSolY-reserveForRentAndOpenGas-0.00004),tokenAmount:availTokenX,autoBalance:true,slippageBps:150});
    const netImpact=lpQ.autoSwapQuote?.priceImpactBps??0;
    if(!lpQ.feasible||netImpact>spec.maxEntryImpactBps*1.35){
      autonomousCloseBot(spec,vault,bot,market,`${reasonLabel}（净额重配深度受限，退回 SOL 轮动新池）`,false);
      applyExitCooldown(vault,spec,bot.pool,pairLabel,exitCooldownMs,'净额重配深度受限撤池冷却');
      return false;
    }
    const swapQ=lpQ.autoSwapQuote,autoSwapGas=swapQ?.xray?.estimatedNetworkFeeSol||0,swapGas=autoSwapGas+preSellGas,openGas=lpQ.xray.estimatedNetworkFeeSol;
    const postSwapY=availSolY+(swapQ?.receivedSol||0)-(swapQ?.swappedSol||0)-autoSwapGas;
    const postSwapX=availTokenX+(swapQ?.receivedToken||0)-(swapQ?.swappedToken||0);
    const carryoverFeeX=Math.max(0,postSwapX-lpQ.deployedX);
    const netCashDelta=postSwapY-lpQ.deployedY-POSITION_RENT_SOL-openGas;
    if(netCashDelta < -1e-9){
      autonomousCloseBot(spec,vault,bot,market,`${reasonLabel}（自融资 SOL 不足覆盖租金，平仓回笼）`,false);
      applyExitCooldown(vault,spec,bot.pool,pairLabel,exitCooldownMs,'自融资租金不足撤池冷却');
      return false;
    }
    let swapSlippageSol=preSellSlip;
    if(swapQ)swapSlippageSol+=swapQ.side==='BUY'?Math.max(0,swapQ.swappedSol-swapQ.receivedToken*market.activePrice):Math.max(0,swapQ.swappedToken*market.activePrice-swapQ.receivedSol);
    const newAllocatedSol=lpQ.deployedValueQuote+carryoverFeeX*market.activePrice+POSITION_RENT_SOL;

    if(enableEconomicRebalanceGate&&!spec.controlGroupFrozen){
      const rebCostSol=swapSlippageSol+closeGas+swapGas+openGas;
      const f24=cand.feeTvl24hPct||0,fPulse=cand.pulseDailyYieldPct||f24,liveDailyYield=Math.max(0.0001,Math.max(f24*0.85,f24*0.5+fPulse*0.5)/100);
      const concMult=Math.min(4.0,Math.max(1.2,((cand.tvl||0)>=250000?48:28)/Math.max(4,lpQ.binCount||12)));
      // First-passage Brownian dwell time E[tau] = (W / sigma_5m)^2 * (5/60)h, bounded in [0.25h, 4h]
      const halfWidthFrac=Math.max(1,(lpQ.binCount||12)/2)*(Math.max(1,market.binStep||10)/10000);
      const sigma5m=Math.max(0.0025,(Number(admission.volatilityPct)||0)/100);
      const physDwellHours=Math.max(0.25,Math.min(4,((halfWidthFrac/sigma5m)**2)*(5/60)));
      const obsHours=Math.max(0.15,(Date.now()-(bot.openedAt||Date.now()))/3600000);
      const expHorizonHours=(bot.rebalanceCount||0)>=1?Math.min(physDwellHours,Math.max(0.25,0.5*physDwellHours+0.5*obsHours)):physDwellHours;
      const expGain4hSol=liveDailyYield*(expHorizonHours/24)*newAllocatedSol*concMult;
      if(expGain4hSol<rebCostSol*1.5){
        bot.economicHoldCount=(bot.economicHoldCount||0)+1;
        bot.lastRebalanceAt=Date.now();
        const effRebMs=bot.binStep<=10?Math.max(spec.rebalanceOutMs,180000):Math.max(spec.rebalanceOutMs,120000);
        const outDurationMs=bot.outOfRangeSince?Date.now()-bot.outOfRangeSince:0;
        logger?.logEvent('REBALANCE_ECONOMIC_GATE_HOLD',{strategyId:spec.id,pool:bot.pool,pair:pairLabel,holdCount:bot.economicHoldCount,expHorizonHours:Number(expHorizonHours.toFixed(3)),expGain4hSol:Number(expGain4hSol.toFixed(6)),rebCostSol:Number(rebCostSol.toFixed(6))});
        if(bot.economicHoldCount>=2||outDurationMs>=effRebMs*3){
          autonomousCloseBot(spec,vault,bot,market,`${reasonLabel}（经济门禁连续拦截 ${bot.economicHoldCount} 次，主动撤池轮动）`,false);
          applyExitCooldown(vault,spec,bot.pool,pairLabel,exitCooldownMs,'经济门禁连续拦截撤池冷却');
        }
        return false;
      }
    }
    const effectiveRecoveredSol=netCashDelta+newAllocatedSol,realized=effectiveRecoveredSol-bot.allocatedSol,nextReb=(bot.rebalanceCount||0)+1;
    vault.cashSol+=netCashDelta;vault.realizedPnlSol+=realized;vault.totalRebalances++;
    vault.totalGasSimulatedSol+=closeGas+swapGas+openGas;vault.totalSwapSlippageSol+=swapSlippageSol;
    vault.activeBots.delete(bot.pool);
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:'AUTO_REBALANCE_EXIT',summary:`[${spec.shortLabel}·移仓撤旧仓] ${pairLabel} · 原币留存结转估值 ${effectiveRecoveredSol.toFixed(4)} SOL (${realized>=0?'+':''}${realized.toFixed(4)} SOL)`,xray:closeXray});
    if(swapQ?.xray){
      const desc=swapQ.side==='SELL'?`仅卖出差额 ${swapQ.swappedToken.toFixed(3)} ${bot.symbolX} → ${swapQ.receivedSol.toFixed(4)} SOL`:`仅换入差额 ${swapQ.swappedSol.toFixed(4)} SOL → ${swapQ.receivedToken.toFixed(3)} ${bot.symbolX}`;
      recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:'AUTO_NET_SWAP',summary:`[${spec.shortLabel}·移仓净额换汇] ${pairLabel} · ${desc} (纯冲击 ${netImpact.toFixed(0)}bps)`,xray:swapQ.xray});
    }
    pushClosedHistory(vault,spec,bot,effectiveRecoveredSol,realized,`${reasonLabel}（净额换汇自融资移仓）`,0,swapSlippageSol);
    const liqOnlyValSol=lpQ.deployedValueQuote;
    const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
    const newBot={
      id:`bot-${spec.id.slice(0,3)}-${randomUUID().slice(0,6)}`,botKey:`${spec.id}:${cand.pool}`,
      strategyId:spec.id,strategyName:spec.name,strategyLabel:spec.shortLabel,strategyAccent:spec.accent,
      pool:cand.pool,symbolX:cand.symbolX,symbolY:'SOL',assetTier:cand.assetTier||bot.assetTier||'TIER_2_LARGE_CAP',
      binStep:market.binStep,openedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),outOfRangeSince:null,
      rebalanceCount:nextReb,passiveFillCount:0,shape:lpQ.shape,regime:admission.regime,layers:admission.layers,
      lowerBinId:lpQ.lowerBinId,upperBinId:lpQ.upperBinId,binCount:lpQ.binCount,allocatedSol:newAllocatedSol,
      costBasisSol:origCostBasis,cumulativeRealizedSol:(bot.cumulativeRealizedSol||0)+realized,
      lockedRentSol:POSITION_RENT_SOL,singleSidedSol:Boolean(bot.singleSidedSol),sleeveRole:bot.sleeveRole||null,sleeveLabel:bot.sleeveLabel||null,
      peakPnlPct:0,entryImpactBps:netImpact,initialEntryPrice:market.activePrice,
      currentX:lpQ.deployedX,currentY:lpQ.deployedY,currentValueSol:newAllocatedSol,
      solRatioPct:liqOnlyValSol>0?(lpQ.deployedY/liqOnlyValSol)*100:50,
      carryoverX:carryoverFeeX,carryoverY:0,accruedFeeX:0,accruedFeeY:0,earnedFeesSol:0,unclaimedFeeSol:0,unclaimedFeeMarkToMarketSol:0,
      pnlSol:0,pnlPct:0,inRange:true,activeId:market.activeId,currentPrice:market.activePrice,
      exitDepthSol:marketExitDepthSol(market),dynamicFeeBps:market.feeParams.totalFeeBps,
      poolScore:cand.scoresByStrategy?.[spec.id]||cand.score,poolTvlUsd:cand.tvl,poolVol24hUsd:cand.vol24h,poolFeeTvl24hPct:cand.feeTvl24hPct,
      bins:lpQ.bins.map(b=>({...b,currentX:b.xHuman,currentY:b.yHuman})),miniSpectrum:[],sparkline:[{slot:market.slot,nav:Number(newAllocatedSol.toFixed(5))}]
    };
    newBot.miniSpectrum=buildMiniSpectrum(market,newBot);
    vault.activeBots.set(cand.pool,newBot);
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:cand.pool,pair:pairLabel,type:'AUTO_REBALANCE_OPEN',summary:`[${spec.shortLabel}·净额自融资重挂] ${pairLabel} · ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] · ${newAllocatedSol.toFixed(3)} SOL`,xray:lpQ.xray});
    pushThought('EXEC',`${spec.shortLabel}·净额移仓完成`,pairLabel,`${reasonLabel} → 原币留存净额重挂 ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] (${newAllocatedSol.toFixed(3)} SOL)`);
    return true;
  }

  function autonomousAskRecoveryRebalance(spec,vault,bot,cand,market,reasonLabel){
    if(!isFreshForTrading(market))return false;
    markBotToMarket(vault,bot,market);
    const closeXray=buildLpCloseXray({market,positionId:bot.id,lowerBinId:bot.lowerBinId,upperBinId:bot.upperBinId,bpsToRemove:10000});
    const closeGas=closeXray.estimatedNetworkFeeSol,availY=bot.currentY+bot.accruedFeeY+(bot.carryoverY||0)+(bot.lockedRentSol||0)-closeGas,availX=bot.currentX+bot.accruedFeeX+(bot.carryoverX||0);
    if(availX<=1e-9)return false;
    const ladderBins=Math.max(5,Math.min(14,Math.round(520/Math.max(8,market.binStep)))),loBin=market.activeId+1,hiBin=market.activeId+ladderBins;
    const lpQ=quoteLpDeposit(market,{lowerBinId:loBin,upperBinId:hiBin,shape:'spot',solAmount:0,tokenAmount:availX,autoBalance:false,slippageBps:100});
    if(!lpQ.feasible)return false;
    const openGas=lpQ.xray.estimatedNetworkFeeSol,netCashDelta=availY-POSITION_RENT_SOL-openGas;
    if(vault.cashSol+netCashDelta<0.02)return false;
    const dustX=Math.max(0,availX-lpQ.deployedX),newAllocatedSol=lpQ.deployedValueQuote+dustX*market.activePrice+POSITION_RENT_SOL;
    const effectiveRecoveredSol=netCashDelta+newAllocatedSol,realized=effectiveRecoveredSol-bot.allocatedSol,nextReb=(bot.rebalanceCount||0)+1;
    vault.cashSol+=netCashDelta;vault.realizedPnlSol+=realized;vault.totalRebalances++;vault.totalGasSimulatedSol+=closeGas+openGas;vault.activeBots.delete(bot.pool);
    pushClosedHistory(vault,spec,bot,effectiveRecoveredSol,realized,`${reasonLabel}（转挂零滑点Ask反抽卖墙）`);
    const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol,nextCumRealized=(bot.cumulativeRealizedSol||0)+realized;
    const newBot={
      ...bot,id:`bot-${spec.id.slice(0,3)}-${randomUUID().slice(0,6)}`,openedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),
      outOfRangeSince:null,rebalanceCount:nextReb,consecutiveUpTrails:0,passiveFillCount:0,shape:'spot',askRecoveryMode:true,
      lowerBinId:lpQ.lowerBinId,upperBinId:lpQ.upperBinId,binCount:lpQ.binCount,allocatedSol:newAllocatedSol,costBasisSol:origCostBasis,cumulativeRealizedSol:nextCumRealized,
      lockedRentSol:POSITION_RENT_SOL,peakPnlPct:0,entryImpactBps:0,initialEntryPrice:market.activePrice,currentX:lpQ.deployedX,currentY:0,
      currentValueSol:newAllocatedSol,solRatioPct:0,carryoverX:dustX,carryoverY:0,accruedFeeX:0,accruedFeeY:0,earnedFeesSol:0,unclaimedFeeSol:0,unclaimedFeeMarkToMarketSol:0,pnlSol:0,pnlPct:0,
      riskPnlPct:origCostBasis>0?(nextCumRealized/origCostBasis)*100:0,inRange:true,activeId:market.activeId,currentPrice:market.activePrice,
      bins:lpQ.bins.map(b=>({...b,currentX:b.xHuman,currentY:b.yHuman})),sparkline:[{slot:market.slot,nav:Number(newAllocatedSol.toFixed(5))}]
    };
    newBot.miniSpectrum=buildMiniSpectrum(market,newBot);
    vault.activeBots.set(cand.pool,newBot);
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:cand.pool,pair:`${cand.symbolX}/SOL`,type:'AUTO_ASK_RECOVERY',summary:`[${spec.shortLabel}·零滑点Ask反抽卖墙] ${cand.symbolX}/SOL · SPOT [${loBin}~${hiBin}] · 0bps换汇挂单回血`,xray:lpQ.xray});
    pushThought('EXEC',`${spec.shortLabel}·零滑点反抽回血`,`${cand.symbolX}/SOL`,`${reasonLabel} → 拒绝插针底割肉，100% 原币零滑点转挂 Ask 卖墙 [${loBin}~${hiBin}]`);
    return true;
  }

  function autonomousOpenBot(spec,vault,cand,market,admission,allocationSol,prevRebalanceCount=0,{consecutiveUpTrails=0,trailBufferBins=0}={}){
    if(!isFreshForTrading(market)||market.mintY!==WSOL_MINT||market.mintX===WSOL_MINT)return false;
    const isSingleSidedSol=Boolean(spec.singleSidedSol||admission.singleSidedSol),pairLabel=`${cand.symbolX}/SOL`;
    const poolDepthSol=Math.max(0.5,market.totalPoolY+market.totalPoolX*market.activePrice);
    const impactBins=Math.max(1,Math.ceil(spec.maxEntryImpactBps/Math.max(4,market.binStep)));
    let nearSideSol=0;
    for(let k=0;k<=impactBins;k++){const b=market.binMap.get(market.activeId+k);if(b)nearSideSol+=b.xHuman*b.price;}
    const maxByImpactSol=!isSingleSidedSol&&nearSideSol>0?Math.max(0.22,nearSideSol*1.45+POSITION_RENT_SOL):allocationSol;
    const totalBudgetSol=Math.min(allocationSol,Math.max(0.25,poolDepthSol*MAX_POOL_DEPTH_SHARE),maxByImpactSol),netDepositSol=totalBudgetSol-POSITION_RENT_SOL;
    if(totalBudgetSol>vault.cashSol-0.04||netDepositSol<0.15)return false;
    const shift=isSingleSidedSol?Math.max(0,Math.min(2,trailBufferBins)):0;
    const lpQ=quoteLpDeposit(market,{lowerBinId:admission.lowerBinId-shift,upperBinId:admission.upperBinId-shift,shape:admission.shape,solAmount:netDepositSol,tokenAmount:0,autoBalance:!isSingleSidedSol,slippageBps:100,maxBinSharePct:MAX_BIN_SHARE_PCT});
    if(!lpQ.feasible||lpQ.deployedValueQuote<0.15)return false;
    const exitSolDepthNow=marketExitDepthSol(market),stopLossBps=Math.abs(Number(spec.stopLossPct)||5)*100;
    const poolFeeBpsNow=Number(market.feeParams?.totalFeeBps)||0;
    if(isSingleSidedSol&&market.activePrice>0){
      const exitProbe=quoteSpotSwap(market,{side:'SELL',amountIn:netDepositSol/market.activePrice,slippageBps:200});
      const probeImpact=exitProbe.feasible?exitProbe.priceImpactBps:9999;
      const probeTotalCostBps=exitProbe.feasible?(Number(exitProbe.totalExecutionCostBps)||poolFeeBpsNow+probeImpact):9999;
      const maxExitTotalBps=stopLossBps*0.45;
      if(!spec.controlGroupFrozen&&exitProbe.feasible&&probeTotalCostBps>maxExitTotalBps){
        logThrottledReject('POOL_FEE_EXCEEDS_STOP_BUDGET',`fee:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,totalExitCostBps:Number(probeTotalCostBps.toFixed(1)),poolFeeBps:Number(poolFeeBpsNow.toFixed(1)),exitImpactBps:Number(probeImpact.toFixed(1)),limitBps:Number(maxExitTotalBps.toFixed(1))});
        return false;
      }
      const stab=recordAndCheckImpactStability(spec,cand.pool,market.slot,probeImpact,exitSolDepthNow);
      if(!exitProbe.feasible||!stab.ok){
        logThrottledReject('POOL_EXIT_IMPACT_REJECTED',`eximp:${spec.id}:${cand.pool}:${stab.reason}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,exitImpactBps:probeImpact,worstImpactBps:stab.worstImpactBps,samples:stab.samples,needed:stab.needed,reason:stab.reason,limitBps:spec.maxEntryImpactBps});
        return false;
      }
    }
    const maxBinSharePct=Math.max(0,...lpQ.bins.filter(b=>b.shareRaw&&b.shareRaw!=='0').map(b=>b.poolSharePct||0));
    if(maxBinSharePct>MAX_BIN_SHARE_PCT){
      logThrottledReject('POOL_BIN_SHARE_TOO_HIGH',`bsh:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,maxBinSharePct});
      return false;
    }
    const entryImpact=lpQ.autoSwapQuote?.priceImpactBps??0;
    if(!isSingleSidedSol){
      const roundTripCostBps=1.5*poolFeeBpsNow+0.5*entryImpact,maxRoundTripBps=stopLossBps*0.50;
      if(!spec.controlGroupFrozen&&roundTripCostBps>maxRoundTripBps){
        logThrottledReject('POOL_FEE_EXCEEDS_STOP_BUDGET',`fee:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,roundTripCostBps:Number(roundTripCostBps.toFixed(1)),poolFeeBps:Number(poolFeeBpsNow.toFixed(1)),entryImpactBps:Number(entryImpact.toFixed(1)),limitBps:Number(maxRoundTripBps.toFixed(1))});
        return false;
      }
      const stab=recordAndCheckImpactStability(spec,cand.pool,market.slot,entryImpact,exitSolDepthNow);
      if(!stab.ok){
        logThrottledReject('POOL_IMPACT_REJECTED',`imp:${spec.id}:${cand.pool}:${stab.reason}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,impactBps:entryImpact,worstImpactBps:stab.worstImpactBps,samples:stab.samples,needed:stab.needed,reason:stab.reason,limitBps:spec.maxEntryImpactBps});
        return false;
      }
    }else if(entryImpact>spec.maxEntryImpactBps){
      logThrottledReject('POOL_IMPACT_REJECTED',`imp:${spec.id}:${cand.pool}:SINGLE_ENTRY`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,impactBps:entryImpact,limitBps:spec.maxEntryImpactBps});
      return false;
    }
    const swapQ=lpQ.autoSwapQuote,swapGas=swapQ?.xray?.estimatedNetworkFeeSol||0,gasSol=lpQ.xray.estimatedNetworkFeeSol+swapGas;
    const swapSlippageSol=swapQ?Math.max(0,swapQ.swappedSol-swapQ.receivedToken*market.activePrice):0;
    if(!isSingleSidedSol&&swapSlippageSol>0){
      const f24=cand.feeTvl24hPct||0,fPulse=cand.pulseDailyYieldPct||f24,liveDailyYield=Math.max(0.0001,Math.max(f24*0.85,f24*0.5+fPulse*0.5)/100);
      const paybackHours=spec.id==='aggressive'?12:24,concMult=Math.min(4.5,Math.max(1.3,((cand.tvl||0)>=250000?48:28)/Math.max(4,lpQ.binCount||12)));
      if(liveDailyYield*(paybackHours/24)*totalBudgetSol*concMult<swapSlippageSol*2*1.15){
        logger?.logEvent('POOL_NEGATIVE_EV_SWAP_DRAG',{strategyId:spec.id,pool:cand.pool,pair:pairLabel,paybackHours,swapSlippageSol:Number(swapSlippageSol.toFixed(6))});
        return false;
      }
    }
    const leftoverBaseX=Math.max(0,(swapQ?.receivedToken??0)-lpQ.deployedX);
    const spentSol=lpQ.deployedY+(swapQ?.swappedSol??0)+POSITION_RENT_SOL+gasSol;
    if(spentSol>vault.cashSol)return false;
    vault.cashSol=Math.max(0,vault.cashSol-spentSol);
    vault.totalGasSimulatedSol+=gasSol;
    vault.totalSwapSlippageSol+=swapSlippageSol;
    const botKey=`${spec.id}:${cand.pool}`;
    const liqValSol=lpQ.deployedValueQuote+leftoverBaseX*market.activePrice;
    const initialValSol=liqValSol+POSITION_RENT_SOL;
    const bot={
      id:`bot-${spec.id.slice(0,3)}-${randomUUID().slice(0,6)}`,botKey,strategyId:spec.id,strategyName:spec.name,strategyLabel:spec.shortLabel,strategyAccent:spec.accent,
      pool:cand.pool,symbolX:cand.symbolX,symbolY:'SOL',assetTier:cand.assetTier||'TIER_2_LARGE_CAP',binStep:market.binStep,
      openedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),outOfRangeSince:null,
      rebalanceCount:prevRebalanceCount,consecutiveUpTrails,passiveFillCount:0,shape:lpQ.shape,regime:admission.regime,layers:admission.layers,
      lowerBinId:lpQ.lowerBinId,upperBinId:lpQ.upperBinId,binCount:lpQ.binCount,allocatedSol:spentSol,costBasisSol:spentSol,cumulativeRealizedSol:0,
      lockedRentSol:POSITION_RENT_SOL,singleSidedSol:isSingleSidedSol,sleeveRole:admission.sleeveRole||null,sleeveLabel:admission.sleeveLabel||null,
      peakPnlPct:0,entryImpactBps:entryImpact,initialEntryPrice:market.activePrice,
      currentX:lpQ.deployedX,currentY:lpQ.deployedY,currentValueSol:initialValSol,solRatioPct:liqValSol>0?(lpQ.deployedY/liqValSol)*100:100,
      carryoverX:leftoverBaseX,carryoverY:0,accruedFeeX:0,accruedFeeY:0,earnedFeesSol:0,unclaimedFeeSol:0,unclaimedFeeMarkToMarketSol:0,
      pnlSol:initialValSol-spentSol,pnlPct:((initialValSol-spentSol)/spentSol)*100,
      inRange:isSingleSidedSol?(market.activeId>=lpQ.lowerBinId&&market.activeId<=lpQ.upperBinId+1):true,
      activeId:market.activeId,currentPrice:market.activePrice,exitDepthSol:exitSolDepthNow,dynamicFeeBps:market.feeParams.totalFeeBps,
      poolScore:cand.scoresByStrategy?.[spec.id]||cand.score,poolTvlUsd:cand.tvl,poolVol24hUsd:cand.vol24h,poolFeeTvl24hPct:cand.feeTvl24hPct,
      bins:lpQ.bins.map(b=>({...b,currentX:b.xHuman,currentY:b.yHuman})),miniSpectrum:[],sparkline:[{slot:market.slot,nav:Number(initialValSol.toFixed(5))}]
    };
    bot.miniSpectrum=buildMiniSpectrum(market,bot);
    vault.activeBots.set(cand.pool,bot);
    if(!selectedFocusKey)selectedFocusKey=botKey;
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:cand.pool,pair:pairLabel,type:prevRebalanceCount>0?'AUTO_REBALANCE_OPEN':'AUTO_LP_OPEN',summary:`[${spec.shortLabel}·${prevRebalanceCount>0?'移仓重挂':'自动建仓'}] ${pairLabel} · ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] · ${spentSol.toFixed(3)} SOL`,xray:lpQ.xray});
    pushThought('EXEC',`${spec.shortLabel}·${prevRebalanceCount>0?'移仓完成':'自动入场'}`,pairLabel,`评分 ${bot.poolScore} (${cand.assetTier||'TIER_2'} · ${cand.feeTvl24hPct.toFixed(2)}%/日) → 部署 ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] (${spentSol.toFixed(2)} SOL，冲击 ${entryImpact.toFixed(0)}bps)`);
    return true;
  }

  const getAllActiveBots=()=>{const out=[];for(const s of STRATEGY_SPECS)for(const b of strategyVaults.get(s.id).activeBots.values())out.push(b);return out;};
  const getAllClosedBots=()=>{const out=[];for(const s of STRATEGY_SPECS)out.push(...strategyVaults.get(s.id).closedBotHistory);return out.sort((a,b)=>(b.closedAt||0)-(a.closedAt||0)).slice(0,60);};
  function findBotByFocus(fk){
    if(!fk)return null;
    if(fk.includes(':')){const [sid,pool]=fk.split(':');return strategyVaults.get(sid)?.activeBots.get(pool)??null;}
    for(const s of STRATEGY_SPECS){const b=strategyVaults.get(s.id).activeBots.get(fk);if(b)return b;}
    return null;
  }

  async function autonomousTick(){
    if(stepInFlight)return;
    stepInFlight=true;allocRotation++;tickCandleMemo.clear();
    try{
      await scanGlobalPools(false);
      const activePoolSet=new Set(),exitedThisTick=new Set();
      for(const s of STRATEGY_SPECS)for(const p of strategyVaults.get(s.id).activeBots.keys())activePoolSet.add(p);
      const allQualified=radarPools.filter(p=>p.stage==='QUALIFIED');
      const byStratLists=STRATEGY_SPECS.map(s=>allQualified.filter(p=>(p.scoresByStrategy?.[s.id]??0)>=46).sort((a,b)=>(b.scoresByStrategy?.[s.id]??0)-(a.scoresByStrategy?.[s.id]??0)));
      const unionSet=new Map();
      for(let r=0;r<15&&unionSet.size<24;r++)for(const list of byStratLists)if(r<list.length&&unionSet.size<24)unionSet.set(list[r].pool,list[r]);
      for(const p of allQualified){if(unionSet.size>=24)break;if(!unionSet.has(p.pool))unionSet.set(p.pool,p);}
      const qualifiedRadar=[...unionSet.values()],probeAllowSet=new Set();
      for(const c of qualifiedRadar){if(probeAllowSet.size>=3)break;if(c.onChainSlot==null&&!activePoolSet.has(c.pool))probeAllowSet.add(c.pool);}
      if(qualifiedRadar.length>0&&probeAllowSet.size<3){
        for(let st=0;st<qualifiedRadar.length&&probeAllowSet.size<3;st++){
          const c=qualifiedRadar[(probeCursor+st)%qualifiedRadar.length];
          if(!activePoolSet.has(c.pool))probeAllowSet.add(c.pool);
        }
        probeCursor=(probeCursor+3)%qualifiedRadar.length;
      }
      const tickMarkets=new Map();
      if(typeof loadPoolMarketsBatch==='function'){
        const batchSpecs=[
          ...[...activePoolSet].map(pool=>({pool,maxAgeMs:14000})),
          ...[...probeAllowSet].filter(p=>!activePoolSet.has(p)).map(pool=>({pool,maxAgeMs:25000}))
        ];
        if(batchSpecs.length){
          const batchRes=await loadPoolMarketsBatch(batchSpecs,{maxAgeMs:14000,allowNetworkFetch:true});
          fidelityMetrics.rpcBatchCoalescedCalls++;
          for(const [pool,m] of batchRes.entries())if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        }
      }else{
        await mapWithConcurrency(activePoolSet,rpcConcurrency,async pool=>{
          const m=await loadPoolMarket(pool,{maxAgeMs:14000,allowNetworkFetch:true});
          if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        });
      }

      for(const spec of STRATEGY_SPECS){
        const vault=strategyVaults.get(spec.id);
        for(const [pool,bot] of [...vault.activeBots.entries()]){
          const market=tickMarkets.get(pool);if(!market)continue;
          markBotToMarket(vault,bot,market);
          const cand=radarPools.find(p=>p.pool===pool)||{pool,symbolX:bot.symbolX,symbolY:'SOL',assetTier:bot.assetTier,tvl:bot.poolTvlUsd??0,vol24h:bot.poolVol24hUsd??0,feeTvl24hPct:bot.poolFeeTvl24hPct??0,turnover24h:0,score:bot.poolScore,scoresByStrategy:{[spec.id]:bot.poolScore},_fallback:true};
          const adm=await evaluate6LayerAdmission(spec,cand,market,bot.sleeveRole);
          bot.regime=adm.regime;bot.layers=adm.layers;
          const pairLabel=`${bot.symbolX}/SOL`;
          const riskPnlPct=Number.isFinite(bot.riskPnlPct)?bot.riskPnlPct:bot.pnlPct;
          if(riskPnlPct<=spec.stopLossPct||adm.regime==='STRESS_DUMP'){
            const slReason=adm.regime==='STRESS_DUMP'?'M02 暴跌毒流门禁紧急撤池':`触发策略 ${spec.stopLossPct}% 硬止损线（纯 SOL 本位，含退出滑点与 Gas）`;
            autonomousCloseBot(spec,vault,bot,market,slReason,false);
            exitedThisTick.add(`${spec.id}:${pool}`);
            if(stopLossCooldownMs>0){
              applyExitCooldown(vault,spec,pool,pairLabel,stopLossCooldownMs,slReason);
              pushThought('RISK',`${spec.shortLabel}·止损冷却锁定`,pairLabel,`锁定 ${Math.round(stopLossCooldownMs/60000)} 分钟禁入冷却`);
            }
            await persistCheckpointIfDue(true);continue;
          }
          const outDurationMs=bot.outOfRangeSince?Date.now()-bot.outOfRangeSince:0;
          if(spec.isPortfolioCombo){
            const heldMin=(Date.now()-bot.openedAt)/60000,hourlyFeePct=heldMin>10?((bot.unclaimedFeeSol/bot.allocatedSol)/(heldMin/60))*100:0.1;
            const minFloor=Math.max(0.15,(bot.peakPnlPct||0)*0.25);
            const ratchet=(bot.peakPnlPct||0)>=0.55&&bot.pnlPct>=minFloor&&((!bot.inRange&&bot.pnlPct<=bot.peakPnlPct*0.58)||(bot.singleSidedSol&&bot.currentX<=1e-6&&bot.pnlPct>=0.32));
            const deadRotate=heldMin>=45&&hourlyFeePct<0.025&&((bot.singleSidedSol&&bot.currentX<=1e-6)||bot.pnlPct>=0.15);
            if(ratchet){
              autonomousCloseBot(spec,vault,bot,market,`组合浮盈棘轮锁利 (峰值 +${bot.peakPnlPct.toFixed(2)}% → 锁定 ${bot.pnlPct>=0?'+':''}${bot.pnlPct.toFixed(2)}%)`,false);
              exitedThisTick.add(`${spec.id}:${pool}`);
              applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'棘轮止盈冷却');
              await persistCheckpointIfDue(true);continue;
            }
            if(deadRotate){
              autonomousCloseBot(spec,vault,bot,market,`45m 实测收息偏慢 (${(hourlyFeePct*24).toFixed(2)}%/日)，组合主动换马`,false);
              exitedThisTick.add(`${spec.id}:${pool}`);
              applyExitCooldown(vault,spec,pool,pairLabel,Math.max(7200000,exitCooldownMs),'低费率换马冷却');
              await persistCheckpointIfDue(true);continue;
            }
          }
          if(bot.singleSidedSol){
            const binsAbove=market.activeId-bot.upperBinId,pureSol=bot.currentX<=1e-6;
            if(!spec.isPortfolioCombo&&!spec.controlGroupFrozen&&pureSol&&!bot.askRecoveryMode){
              const heldMin=(Date.now()-bot.openedAt)/60000;
              const hourlyFeePct=heldMin>10?((bot.unclaimedFeeSol/bot.allocatedSol)/(heldMin/60))*100:0.1;
              const liveStratScore=cand._fallback?(bot.poolScore||0):(cand.scoresByStrategy?.[spec.id]??0);
              const betterWaiting=allQualified.some(q=>q.pool!==pool&&!vault.activeBots.has(q.pool)&&(q.scoresByStrategy?.[spec.id]??0)>=60);
              const zombieDead=heldMin>=45&&hourlyFeePct<0.025;
              const scoreDecayed=heldMin>=20&&liveStratScore<46&&betterWaiting;
              if(zombieDead||scoreDecayed){
                const zReason=scoreDecayed?`池评分跌出合格线 (${liveStratScore.toFixed(1)} < 46)，100%纯SOL零滑点腾槽轮动`:`45m 实测收息偏慢 (${(hourlyFeePct*24).toFixed(2)}%/日)，100%纯SOL零滑点换马`;
                autonomousCloseBot(spec,vault,bot,market,zReason,false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,Math.max(3600000,exitCooldownMs),'纯SOL僵尸仓换马冷却');
                await persistCheckpointIfDue(true);continue;
              }
            }
            const bounceHarvest=pureSol&&((bot.askRecoveryMode&&binsAbove>=1)||(bot.passiveFillCount>=2&&binsAbove>=1&&bot.pnlSol>0.005));
            const prevUp=bot.consecutiveUpTrails||0,upTrail=!bot.askRecoveryMode&&pureSol&&binsAbove>=6&&outDurationMs>=(prevUp>=3?300000:Math.max(spec.rebalanceOutMs,120000));
            const flipAsk=!bot.askRecoveryMode&&bot.currentX>1e-6&&market.activeId<bot.lowerBinId&&outDurationMs>=180000;
            if(bounceHarvest||upTrail){
              const emptyChaseBlocked=enableEconomicRebalanceGate&&!spec.controlGroupFrozen&&upTrail&&!bounceHarvest&&(bot.passiveFillCount||0)===0&&prevUp>=2&&(cand.pulseDailyYieldPct||cand.feeTvl24hPct||0)<0.8;
              if(emptyChaseBlocked){
                autonomousCloseBot(spec,vault,bot,market,`连续 ${prevUp} 次零成交空移且流量偏弱，主动换池停止追高`,false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'零成交空移换池冷却');
                await persistCheckpointIfDue(true);continue;
              }
              const nextUp=bounceHarvest?0:prevUp+1,buf=nextUp>=2?2:0;
              const lbl=bot.askRecoveryMode?`Ask 反抽卖墙成交，零滑点兑回 100% 纯 SOL (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`:bounceHarvest?`插针反抽兑回 100% 纯 SOL 止盈 (+${bot.pnlSol.toFixed(4)} SOL)`:`现价上行偏离买盘墙 ${binsAbove} 格，零滑点上移跟单`;
              const recSol=autonomousCloseBot(spec,vault,bot,market,lbl,true);
              vault.totalRebalances++;
              if(adm.admitted&&recSol>=0.35)autonomousOpenBot(spec,vault,cand,market,adm,recSol,(bot.rebalanceCount||0)+1,{consecutiveUpTrails:nextUp,trailBufferBins:buf});
              else{exitedThisTick.add(`${spec.id}:${pool}`);applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'单边撤池后冷却');}
              await persistCheckpointIfDue(true);
            }else if(flipAsk){
              if(enableAskRecovery){
                autonomousAskRecoveryRebalance(spec,vault,bot,cand,market,`跌穿纯SOL接针底线 (#${bot.lowerBinId}) 满 180s`);
              }else{
                autonomousCloseBot(spec,vault,bot,market,'跌穿纯SOL接针底线满 180s，按消融结论直接撤池止损（已停用Ask反抽）',false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'跌穿买墙直接撤池冷却');
              }
              await persistCheckpointIfDue(true);
            }
          }else{
            const effRebMs=bot.binStep<=10?Math.max(spec.rebalanceOutMs,180000):Math.max(spec.rebalanceOutMs,120000);
            if(!bot.inRange&&outDurationMs>=effRebMs&&Date.now()-bot.lastRebalanceAt>effRebMs){
              if(adm.admitted&&!cand._fallback){
                const ok=autonomousRebalanceBot(spec,vault,bot,cand,market,adm,`游标 (#${market.activeId}) 脱离区间满 ${(effRebMs/1000).toFixed(0)}s`);
                if(!ok&&!vault.activeBots.has(pool))exitedThisTick.add(`${spec.id}:${pool}`);
              }else{
                autonomousCloseBot(spec,vault,bot,market,`脱离区间且转弱 (${adm.regime})，轮动新池`,false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,`脱离区间转弱 (${adm.regime}) 冷却`);
              }
              await persistCheckpointIfDue(true);
            }
          }
        }
      }

      const probedWithRegime=radarPools.filter(p=>p.regime!=null);
      const breadthRatio=probedWithRegime.length>=4?probedWithRegime.filter(p=>p.regime!=='DOWNTREND_DEFENSIVE'&&p.regime!=='STRESS_DUMP'&&p.regime!=='TOXIC_BID_DEFENSE').length/probedWithRegime.length:0.65;
      const breadthState=breadthRatio>=0.38?'RISK_ON':'DEFENSIVE_SHIELD';
      const comboVault=strategyVaults.get('alpha_portfolio');if(comboVault)comboVault.lastBreadthState=breadthState;

      if(typeof loadPoolMarketsBatch!=='function'){
        await mapWithConcurrency([...probeAllowSet],rpcConcurrency,async pool=>{
          if(tickMarkets.has(pool))return;
          const m=await loadPoolMarket(pool,{maxAgeMs:25000,allowNetworkFetch:true});
          if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        });
      }

      const openSpecs=STRATEGY_SPECS.filter(s=>{
        const v=strategyVaults.get(s.id),cap=s.isPortfolioCombo&&breadthState==='DEFENSIVE_SHIELD'?3:s.maxConcurrentBots;
        return v.activeBots.size<cap;
      });
      if(enableNetworkRpc&&openSpecs.length>0){
        const urgentRefresh=[];
        for(const cand of qualifiedRadar){
          if(urgentRefresh.length>=3)break;
          let m=tickMarkets.get(cand.pool)??null;
          if(!m){m=await loadPoolMarket(cand.pool,{maxAgeMs:120000,allowNetworkFetch:false});if(m)tickMarkets.set(cand.pool,m);}
          if(m&&isFreshForTrading(m))continue;
          const candKey=canonicalAssetKey(cand);
          const neededByAny=openSpecs.some(spec=>{
            const vault=strategyVaults.get(spec.id);
            if(vault.activeBots.has(cand.pool)||exitedThisTick.has(`${spec.id}:${cand.pool}`))return false;
            const cd=vault.cooldownPools.get(cand.pool);if(cd&&Date.now()<cd.untilMs)return false;
            if((cand.scoresByStrategy?.[spec.id]??0)<46||cand.tvl<spec.minTvlUsd)return false;
            if([...vault.activeBots.values()].some(b=>canonicalAssetKey(b)===candKey))return false;
            const holders=STRATEGY_SPECS.filter(s=>s.id!==spec.id&&[...strategyVaults.get(s.id).activeBots.values()].some(b=>canonicalAssetKey(b)===candKey)).length;
            return holders<MAX_VAULTS_PER_ASSET;
          });
          if(neededByAny)urgentRefresh.push(cand.pool);
        }
        if(urgentRefresh.length){
          if(typeof loadPoolMarketsBatch==='function'){
            const freshMap=await loadPoolMarketsBatch(urgentRefresh.map(pool=>({pool,maxAgeMs:14000})),{maxAgeMs:14000,allowNetworkFetch:true});
            fidelityMetrics.rpcBatchCoalescedCalls++;
            for(const [pool,m] of freshMap.entries())if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
          }else{
            await mapWithConcurrency(urgentRefresh,rpcConcurrency,async pool=>{
              const m=await loadPoolMarket(pool,{maxAgeMs:14000,allowNetworkFetch:true});
              if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
            });
          }
        }
      }

      for(const cand of qualifiedRadar){
        let market=tickMarkets.get(cand.pool)??null;
        if(!market){
          market=await loadPoolMarket(cand.pool,{maxAgeMs:120000,allowNetworkFetch:false});
          if(market)tickMarkets.set(cand.pool,market);
        }
        if(!market){cand.gateNote='⛓️ 正在轮询直采 Solana 主网 LbPair + BinArray…';continue;}
        cand.onChainSlot=market.slot;cand.exitDepthSol=marketExitDepthSol(market);
        const refAdm=await evaluate6LayerAdmission(STRATEGY_MAP.get('balanced'),cand,market);
        Object.assign(cand,{regime:refAdm.regime,layers:refAdm.layers,gateNote:refAdm.reason});
        if(!isFreshForTrading(market)){cand.gateNote=`快照已过旧 (${Math.round((Date.now()-(market.receivedAt||0))/1000)}s > 15s)，暂不开仓`;continue;}
        const rot=allocRotation%STRATEGY_SPECS.length,specOrder=[...STRATEGY_SPECS.slice(rot),...STRATEGY_SPECS.slice(0,rot)];
        for(const spec of specOrder){
          const vault=strategyVaults.get(spec.id);
          if(vault.activeBots.has(cand.pool)||vault.activeBots.size>=spec.maxConcurrentBots||exitedThisTick.has(`${spec.id}:${cand.pool}`))continue;
          const cd=vault.cooldownPools.get(cand.pool);
          if(cd){if(Date.now()<cd.untilMs)continue;vault.cooldownPools.delete(cand.pool);}
          if((cand.scoresByStrategy?.[spec.id]??0)<46||cand.tvl<spec.minTvlUsd)continue;
          const openList=[...vault.activeBots.values()],candKey=canonicalAssetKey(cand);
          if(openList.some(b=>canonicalAssetKey(b)===candKey))continue;
          const holdersOfAsset=STRATEGY_SPECS.filter(s=>s.id!==spec.id&&[...strategyVaults.get(s.id).activeBots.values()].some(b=>canonicalAssetKey(b)===candKey)).length;
          if(holdersOfAsset>=MAX_VAULTS_PER_ASSET)continue;
          if(spec.isPortfolioCombo){
            if(openList.length>=(breadthState==='DEFENSIVE_SHIELD'?3:spec.maxConcurrentBots))continue;
            const hasNonAnchor=qualifiedRadar.some(p=>p.assetTier!=='TIER_1_ANCHOR'&&(p.scoresByStrategy?.alpha_portfolio??0)>=46);
            const coreCnt=openList.filter(b=>b.sleeveRole==='CORE_ARB').length,anchorCnt=openList.filter(b=>b.assetTier==='TIER_1_ANCHOR').length,sniperCnt=openList.filter(b=>b.sleeveRole==='PULSE_SNIPER').length;
            if(cand.assetTier==='TIER_1_ANCHOR'&&hasNonAnchor&&anchorCnt>=1)continue;
            let nextRole='PULSE_SNIPER';
            if(breadthState==='RISK_ON'&&cand.binStep<=25&&coreCnt<2&&cand.assetTier!=='TIER_3_SATELLITE')nextRole='CORE_ARB';
            else if(sniperCnt<2||breadthState==='DEFENSIVE_SHIELD'){if(cand.assetTier==='TIER_1_ANCHOR'&&hasNonAnchor)continue;nextRole='PULSE_SNIPER';}
            else{if(cand.assetTier==='TIER_1_ANCHOR'&&hasNonAnchor)continue;nextRole='ALPHA_BOOST';}
            if(nextRole!=='CORE_ARB'&&cand.binStep<8)continue;
            const comboAdm=await evaluate6LayerAdmission(spec,cand,market,nextRole);
            if(!comboAdm.admitted)continue;
            const deployable=Math.max(0,vault.cashSol-spec.initialVaultSol*(breadthState==='DEFENSIVE_SHIELD'?0.36:0.07));
            const roleTarget=nextRole==='CORE_ARB'?(cand.assetTier==='TIER_1_ANCHOR'?5.0:4.4):nextRole==='PULSE_SNIPER'?(cand.assetTier==='TIER_3_SATELLITE'?2.15:3.15):(cand.assetTier==='TIER_3_SATELLITE'?1.55:2.1);
            const comboBudget=Math.min(deployable,roleTarget);
            if(comboBudget>=0.5&&autonomousOpenBot(spec,vault,cand,market,comboAdm,comboBudget,0))await persistCheckpointIfDue(true);
            continue;
          }
          const adm=spec.id==='balanced'?refAdm:await evaluate6LayerAdmission(spec,cand,market);
          if(!adm.admitted)continue;
          const slotBudget=computeTieredSlotBudget(spec,Math.max(0,vault.cashSol-spec.initialVaultSol*0.06),spec.maxConcurrentBots-vault.activeBots.size,cand.assetTier);
          if(slotBudget>=0.35&&autonomousOpenBot(spec,vault,cand,market,adm,slotBudget,0))await persistCheckpointIfDue(true);
        }
        cand.activeStrategies=STRATEGY_SPECS.filter(s=>strategyVaults.get(s.id).activeBots.has(cand.pool)).map(s=>s.id);
        cand.botActive=cand.activeStrategies.length>0;
      }

      const allActiveBots=getAllActiveBots();
      radarStats.activeBotCount=allActiveBots.length;
      radarStats.distinctActivePools=new Set(allActiveBots.map(b=>b.pool)).size;
      radarStats.rpcProbedCount=radarPools.filter(p=>p.onChainSlot).length;
      if(!selectedFocusKey||!findBotByFocus(selectedFocusKey))selectedFocusKey=allActiveBots[0]?.botKey??radarPools.find(p=>p.onChainSlot)?.pool??selectedFocusKey;
      const stratSummaries=STRATEGY_SPECS.map(s=>{
        const v=strategyVaults.get(s.id),sum=computeVaultSummary(v),prevSp=v.sparkline[v.sparkline.length-1];
        if(!prevSp||Date.now()-prevSp.t>=4000){v.sparkline.push({t:Date.now(),nav:Number(sum.totalNavSol.toFixed(5))});if(v.sparkline.length>180)v.sparkline.shift();}
        return sum;
      });
      const agg=getAggregateSummary(stratSummaries),prevPt=portfolioCurve[portfolioCurve.length-1];
      if(!prevPt||Date.now()-prevPt.time>=4000){
        const byId=Object.fromEntries(stratSummaries.map(s=>[s.id,Number(s.totalNavSol.toFixed(5))]));
        portfolioCurve.push({time:Date.now(),alpha_portfolio:byId.alpha_portfolio??20,conservative:byId.conservative??20,balanced:byId.balanced??20,aggressive:byId.aggressive??20,sol_sniper:byId.sol_sniper??20,baselinePerStrategySol:20,totalNavSol:Number(agg.totalNavSol.toFixed(5)),baselineSol:agg.initialVaultSol,activeBots:agg.activeBotCount});
        if(portfolioCurve.length>360)portfolioCurve.shift();
      }
      await persistCheckpointIfDue(false);
    }finally{stepInFlight=false;tickCandleMemo.clear();}
  }

  async function startLoop(){
    if(loopTimer)return;
    if(!(await restoreCheckpoint()))pushThought('BRAIN','纯SOL本位全自动点火','SYSTEM','五大策略纯 SOL 金库已并行挂载 Solana 主网 */SOL 实时流，签名广播物理硬拦截已锁定');
    void autonomousTick();
    loopTimer=setInterval(()=>{void autonomousTick();},4000);
  }

  function stopLoop(){if(loopTimer){clearInterval(loopTimer);loopTimer=null;}}

  async function getDashboardPayload(focusOverride=null,{allowNetworkFetch=false}={}){
    const strategies=STRATEGY_SPECS.map(s=>computeVaultSummary(strategyVaults.get(s.id))),summary=getAggregateSummary(strategies);
    const activeBots=getAllActiveBots(),closedBotHistory=getAllClosedBots();
    const focusRef=focusOverride||selectedFocusKey||activeBots[0]?.botKey||radarPools[0]?.pool||null;
    if(focusOverride)selectedFocusKey=focusOverride;
    const focusBot=findBotByFocus(focusRef),focusPool=focusBot?.pool||(focusRef?.includes(':')?focusRef.split(':')[1]:focusRef)||null;
    const focusMarket=focusPool?await loadPoolMarket(focusPool,{maxAgeMs:25000,allowNetworkFetch}):null;
    const focusCand=focusPool?radarPools.find(p=>p.pool===focusPool)??null:null;
    return {
      startedAtIso:new Date(startedAt).toISOString(),strategyVersion:STRATEGY_VERSION,accountingStandard:ACCOUNTING_STANDARD,
      uptimeHours:Number(((Date.now()-startedAt)/3600000).toFixed(3)),running:true,fidelityMetrics,summary,strategies,radarStats,radarPools,
      activeBots,closedBotHistory,decisionFeed:decisionFeed.slice(0,80),interceptedReceipts:interceptedReceipts.slice(0,50),portfolioCurve,
      focus:{
        focusKey:focusBot?.botKey||focusPool,pool:focusPool,candidate:focusCand,bot:focusBot,
        poolReceipts:focusPool?interceptedReceipts.filter(r=>r.pool===focusPool&&(!focusBot||r.strategyId===focusBot.strategyId)).slice(0,20):[],
        market:focusMarket?{
          pool:focusMarket.pool,slot:focusMarket.slot,ageSeconds:Math.max(0,Math.round((Date.now()-focusMarket.receivedAt)/1000)),
          captureSource:focusMarket.captureSource,symbolX:focusCand?.symbolX||focusBot?.symbolX||focusMarket.mintX.slice(0,4),
          symbolY:'SOL',binStep:focusMarket.binStep,
          activeId:focusMarket.activeId,activePrice:focusMarket.activePrice,totalFeeBps:focusMarket.feeParams.totalFeeBps,
          baseFeeBps:focusMarket.feeParams.baseFeeBps,protocolShareBps:focusMarket.feeParams.protocolShare,
          totalPoolX:focusMarket.totalPoolX,totalPoolY:focusMarket.totalPoolY,exitDepthQuote:focusMarket.exitDepthQuote,nearbyBins:focusMarket.nearbyBins
        }:null
      }
    };
  }

  return {startLoop,stopLoop,scanGlobalPools,autonomousTick,configure:({forceRescan=false}={})=>{if(forceRescan)lastGlobalScanAt=0;},getDashboardPayload,setFocusPool:p=>{selectedFocusKey=p;}};
}
