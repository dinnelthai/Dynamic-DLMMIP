import {randomUUID} from 'node:crypto';
import {IntegerKernel as K} from '../../integer.mjs';
import {Engine} from '../../engine.mjs';
import {quoteSpotSwap,quoteLpDeposit,inferInterSlotActivity,rawToHuman} from './simulator-core.mjs';
import {buildLpCloseXray} from './tx-xray.mjs';

const WSOL_MINT='So11111111111111111111111111111111111111112';
const METEORA_SOL_REF_USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const STABLE_OR_EXCLUDED_SYMBOLS=new Set(['SOL','WSOL','USDC','USDT','USDS','PYUSD','FDUSD','EURC','USDG','USD1','USDE','SUSDE','DAI']);
export const STABLE_OR_EXCLUDED_MINTS=new Set([
  WSOL_MINT,METEORA_SOL_REF_USDC,'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
]);
export const COINTEGRATED_MAJOR_SYMBOLS=new Set(['CBBTC','WBTC','BTC','ZBTC','TBTC','ETH','WETH','WSTETH','ZEC','PSOL','JLP','RAY','JUP','ORCA','HYPE','JITOSOL','MSOL','BSOL','INF','JUPSOL','DSOL','STSOL','HSOL','VSOL','BNSOL','BONKSOL']);
export const COINTEGRATED_MAJOR_MINTS=new Set([
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh','cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs','A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS',
  '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4','J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So','bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN','4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
  'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE'
]);
export const NON_MEME_SYMBOLS=new Set([...STABLE_OR_EXCLUDED_SYMBOLS,...COINTEGRATED_MAJOR_SYMBOLS]);
export const NON_MEME_MINTS=new Set([...STABLE_OR_EXCLUDED_MINTS,...COINTEGRATED_MAJOR_MINTS]);
const METEORA_API_BASE='https://dlmm.datapi.meteora.ag';
const POSITION_RENT_SOL=0.05740608,EST_CLOSE_GAS_SOL=0.0000115,EST_SWAP_GAS_SOL=0.0000105;

export const STRATEGY_VERSION='v4.0-positive-ev';
export const ACCOUNTING_STANDARD='SOL';
const ARENA_SCHEMA_VERSION=3;

const MAX_SNAPSHOT_AGE_MS=15000,MAX_POOL_DEPTH_SHARE=0.05,MAX_BIN_SHARE_PCT=25,MAX_VAULTS_PER_ASSET=2;
const MARKOUT_HORIZON_MS=30000,MARKOUT_RETENTION_MS=240000,TOXIC_MARKOUT_MIN_SAMPLES=3,TOXIC_MARKOUT_BPS=35;
const snapshotIsFresh=m=>Number.isFinite(m?.receivedAt)&&Date.now()-m.receivedAt<=MAX_SNAPSHOT_AGE_MS;

export function classifyAssetTier({symbolX,mintX='',tvl=0,binStep=100,holders=0,marketCap=0}){
  const sym=String(symbolX||'').toUpperCase(),mint=String(mintX||'');
  const nTvl=Number(tvl)||0,nBs=Number(binStep??100)||0,nH=Number(holders)||0,nMc=Number(marketCap)||0;
  if(STABLE_OR_EXCLUDED_SYMBOLS.has(sym)||(mint&&STABLE_OR_EXCLUDED_MINTS.has(mint)))return 'NON_MEME';
  const isCanonicalMajorMint=Boolean(mint&&COINTEGRATED_MAJOR_MINTS.has(mint));
  const isVerifiedMajorCap=COINTEGRATED_MAJOR_SYMBOLS.has(sym)&&nTvl>=150000&&(nMc>=100000000||nTvl>=500000)&&nH>=2000;
  if((isCanonicalMajorMint||isVerifiedMajorCap)&&nBs>=4&&nBs<=80)return 'COINTEGRATED_MAJOR';
  if(COINTEGRATED_MAJOR_SYMBOLS.has(sym)&&(isCanonicalMajorMint||nMc>=100000000))return 'NON_MEME';
  const holderOk=nH>=5000;
  if(nTvl>=75000&&(nMc>=5000000||nTvl>=300000)&&holderOk&&nBs>=15&&nBs<=80)return 'MEME_VETERAN';
  return 'MEME_FRESH';
}

export function canonicalAssetKey(item){
  if(!item)return '';
  const sym=String(item.symbolX||'').toUpperCase();
  if(sym==='CBBTC'||sym==='WBTC'||sym==='BTC'||sym==='ZBTC'||sym==='TBTC')return 'BTC_GROUP';
  if(sym==='ETH'||sym==='WETH'||sym==='WSTETH')return 'ETH_GROUP';
  return item.mintX?String(item.mintX):sym;
}

function isSameAsset(a,b){
  const ka=canonicalAssetKey(a),kb=canonicalAssetKey(b);
  if(ka&&kb&&ka===kb)return true;
  if(!a?.mintX||!b?.mintX){
    const sa=String(a?.symbolX||'').trim().toUpperCase(),sb=String(b?.symbolX||'').trim().toUpperCase();
    if(sa&&sb&&sa===sb)return true;
  }
  return false;
}

function marketExitDepthSol(market){
  if(!market||market.mintY!==WSOL_MINT)return 0;
  return Number(market.exitDepthQuote)||0;
}

export function computeTieredSlotBudget(spec,deployableSol,freeSlots,assetTier='MEME_FRESH'){
  if(assetTier==='NON_MEME')return 0;
  if(spec?.controlGroupFrozen&&assetTier!=='MEME_VETERAN')return 0;
  const baseEqual=deployableSol/Math.max(1,freeSlots);
  if(assetTier==='MEME_VETERAN'||assetTier==='COINTEGRATED_MAJOR')return Math.min(deployableSol,spec.initialVaultSol*0.36,baseEqual*1.25);
  const freshRatio=spec.id==='sol_sniper'?0.24:0.20;
  return Math.min(deployableSol,spec.initialVaultSol*freshRatio,baseEqual);
}

export const STRATEGY_SPECS=[
  {id:'alpha_portfolio',name:'正EV盘整全天候组合',shortLabel:'★正EV组合',tagline:'0合约纯现货 · 协整主流/老狗盘整正EV核 + 新狗波峰纯SOL翼 + 动态费率翼 + SOL现金盾',accent:'emerald',isPortfolioCombo:true,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:5,minTvlUsd:20000,minExitSol:1.5,maxEntryImpactBps:80,widthScale:1.0,rebalanceOutMs:120000,stopLossPct:-4.5,allowDowntrend:false},
  {id:'conservative',name:'老狗宽幅被动对照',shortLabel:'老狗对照',tagline:'冻结对照组 · 纯老狗(TVL≥$75K/MC≥$5M)宽幅被动双边LP基准线',accent:'cyan',controlGroupFrozen:true,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:75000,minExitSol:2.0,maxEntryImpactBps:95,widthScale:1.25,rebalanceOutMs:480000,stopLossPct:-6.0,allowDowntrend:false},
  {id:'balanced',name:'盘整正EV零滑点偏斜',shortLabel:'正EV偏斜',tagline:'0合约纯现货 · 协整主流+老狗盘整VR(4)筛选 + Feynman-Kac正EV门禁 + 零Swap偏斜',accent:'violet',zeroSwapSkew:true,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:75000,minExitSol:2.0,maxEntryImpactBps:95,widthScale:1.0,rebalanceOutMs:180000,stopLossPct:-6.5,allowDowntrend:false},
  {id:'aggressive',name:'新狗波峰缩量即撤',shortLabel:'新狗波峰',tagline:'0合约纯SOL单边 · 0开门税纯SOL阶梯 + Feynman-Kac最优宽W* + 5m缩量即撤 + 60m硬TTL',accent:'gold',singleSidedSol:true,volumeDecayExit:true,maxTtlMs:3600000,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:20000,minExitSol:1.5,maxEntryImpactBps:90,widthScale:1.0,rebalanceOutMs:90000,stopLossPct:-4.5,allowDowntrend:false},
  {id:'sol_sniper',name:'纯SOL协整与波动费狙击',shortLabel:'纯SOL狙击',tagline:'0合约纯SOL单边 · 协整主流盘整0税Maker收息 + Meteora临时动态波动费飙升窗口收割',accent:'rose',singleSidedSol:true,dynamicFeeHarvest:true,controlGroupFrozen:false,initialVaultSol:20,maxConcurrentBots:3,minTvlUsd:40000,minExitSol:2.0,maxEntryImpactBps:80,widthScale:1.1,rebalanceOutMs:120000,stopLossPct:-4.5,allowDowntrend:false}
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
  const isNewPulseEligible=(strategyProfile==='aggressive'||strategyProfile==='sol_sniper'||strategyProfile==='alpha_portfolio')&&fees30m>=12&&vol30m>=1500;
  const effVolDaily=vol24h>0?vol24h:(isNewPulseEligible?vol30m*48:0);
  const effFeesDaily=fees24h>0?fees24h:(isNewPulseEligible?fees30m*48:0);
  const binStep=Number(rawPool.pool_config?.bin_step??rawPool.bin_step)||0;
  const baseFeePct=Number(rawPool.pool_config?.base_fee_pct??rawPool.base_fee_pct)||0,varFeePct=Number(rawPool.dynamic_fee_pct)||0;
  const dynFeePct=Math.min(100,baseFeePct+varFeePct),currentPrice=Number(rawPool.current_price)||0;
  const holders=Number(tx.holders)||0,marketCap=Number(tx.market_cap)||0;
  const assetTier=classifyAssetTier({symbolX,mintX:tx.address,tvl,binStep,holders,marketCap});
  const feeTvl24hPct=tvl>0?(effFeesDaily/tvl)*100:0,turnover24h=tvl>0?effVolDaily/tvl:0;
  const has30m=rawPool.fees?.['30m']!=null,impliedDaily=has30m?fees30m*48:effFeesDaily;
  const liveDailyPct=tvl>0?(impliedDaily/tvl)*100:0;
  const pulseAccel=fees24h>0?impliedDaily/fees24h:1.0;
  const reject=(score,rejectReason,zeroMetrics=false)=>({pool:addr,symbolX,symbolY,assetTier,mintX:tx.address,mintY:WSOL_MINT,tvl,vol24h,fees24h,binStep,baseFeePct,varFeePct,dynFeePct,fees30m,vol30m,pulseAccel,currentPrice,feeTvl24hPct:zeroMetrics?0:feeTvl24hPct,turnover24h:zeroMetrics?0:turnover24h,score,stage:'REJECTED',rejectReason});
  if(rawPool.is_blacklisted===true)return reject(0,'黑名单池已过滤',true);
  if(STABLE_OR_EXCLUDED_SYMBOLS.has(symbolX.toUpperCase())||STABLE_OR_EXCLUDED_MINTS.has(tx.address)||assetTier==='NON_MEME')return reject(0,'稳定币/反向或不合规步长非目标资产已硬拦截',true);
  if(spec.controlGroupFrozen&&assetTier==='COINTEGRATED_MAJOR')return reject(0,'冻结对照组仅准入 MEME_VETERAN 老狗基准池',true);
  if(strategyProfile==='aggressive'&&assetTier==='COINTEGRATED_MAJOR')return reject(20,'新狗波峰翼聚焦高脉冲资产，不部署低波主流协整池',true);
  if(tvl<spec.minTvlUsd)return reject(Math.round(Math.min(25,(tvl/spec.minTvlUsd)*20)*10)/10,`TVL 低于安全线 ($${Math.round(tvl).toLocaleString()} < $${(spec.minTvlUsd/1000).toFixed(0)}K)`);
  if((!hasCompleteFlowData&&!isNewPulseEligible)||effVolDaily<=0||effFeesDaily<=0||feeTvl24hPct<0.01)return reject(12,'外部 24h 费率或成交量缺失/近零 (DATA_INCOMPLETE)',true);
  if(effVolDaily<2500||effFeesDaily<15)return reject(28,'24h 换手与费产出不足 (DEAD_FLOW)');
  if(tx.freeze_authority_disabled===false)return reject(0,'代币未放弃冻结权限 (FREEZE_RISK)',true);
  if(!spec.controlGroupFrozen){
    const slPct=Math.abs(Number(spec.stopLossPct)||5);
    const alphaSpikeOk=spec.isPortfolioCombo&&baseFeePct<=1.2&&varFeePct>=0.35&&dynFeePct<=3.8;
    const alphaFreshOk=spec.isPortfolioCombo&&assetTier==='MEME_FRESH'&&dynFeePct<=slPct*0.45;
    if(spec.dynamicFeeHarvest){
      if(baseFeePct>slPct*0.45)return reject(16,`池静态基础费率过高 (${baseFeePct.toFixed(2)}% > ${(slPct*0.45).toFixed(2)}% 止损预算上限)`);
    }else if(!alphaSpikeOk&&!alphaFreshOk){
      const maxAllowedFeePct=(spec.id==='balanced'||spec.isPortfolioCombo)?(slPct*0.50)/1.5:slPct*0.45;
      if(dynFeePct>maxAllowedFeePct)return reject(16,`池换汇费率过高 (${dynFeePct.toFixed(2)}% > ${maxAllowedFeePct.toFixed(2)}% 止损预算上限)`);
    }
  }
  const checkCap=(minH,minMc,hScore,mScore)=>{
    const hVal=Number(tx.holders),mcVal=Number(tx.market_cap);
    if(!Number.isFinite(hVal)||hVal<minH)return reject(hScore,`持币人数缺失或不足 (${Number.isFinite(hVal)?hVal:0} < ${minH})`);
    if(!Number.isFinite(mcVal)||mcVal<minMc)return reject(mScore,`市值缺失或低于 $${minMc>=1e6?(minMc/1e6).toFixed(0)+'M':(minMc/1e3).toFixed(0)+'K'} 安全线`);
    return null;
  };
  const isCoreTier=assetTier==='MEME_VETERAN'||assetTier==='COINTEGRATED_MAJOR';
  if(strategyProfile==='conservative'){
    if(binStep<15||binStep>80)return reject(20,`老狗对照聚焦 15~80bps 区间 (当前 ${binStep}bps)`);
    const c=checkCap(5000,5000000,22,24);if(c)return c;
    if(assetTier!=='MEME_VETERAN')return reject(21,'仅准入 MEME_VETERAN 老狗资产 (TVL≥$75K 且 MC≥$5M 或 TVL≥$300K)');
  }else if(strategyProfile==='balanced'){
    const minBs=assetTier==='COINTEGRATED_MAJOR'?4:15;
    if(binStep<minBs||binStep>80)return reject(20,`盘整正EV策略聚焦 ${minBs}~80bps 区间 (当前 ${binStep}bps)`);
    if(assetTier!=='COINTEGRATED_MAJOR'){const c=checkCap(5000,5000000,22,24);if(c)return c;}
    if(!isCoreTier)return reject(21,'仅准入 COINTEGRATED_MAJOR 协整主流或 MEME_VETERAN 老狗资产');
  }else if(strategyProfile==='aggressive'){
    if(binStep<20||binStep>200)return reject(20,`新狗波峰聚焦 20~200bps 区间 (当前 ${binStep}bps)`);
    const c=checkCap(400,100000,18,19);if(c)return c;
    if(dynFeePct>2.2)return reject(16,`新狗费率过高 (${dynFeePct.toFixed(2)}% > 2.20%)`);
    const burstOk=has30m?(fees30m>=12&&vol30m>=1500&&liveDailyPct>=15&&pulseAccel>=1.0):(feeTvl24hPct>=15);
    if(!burstOk)return reject(30,has30m?`30m 加速波峰未达标 (费$${fees30m.toFixed(1)}, 日化${liveDailyPct.toFixed(1)}%, 加速${pulseAccel.toFixed(2)}x)`:`24h 费率爆发力不足 (${feeTvl24hPct.toFixed(1)}% < 15%)`);
  }else if(strategyProfile==='sol_sniper'){
    const minBs=assetTier==='COINTEGRATED_MAJOR'?4:15;
    if(binStep<minBs||binStep>150)return reject(20,`纯SOL狙击聚焦 ${minBs}~150bps (当前 ${binStep}bps)`);
    if(assetTier!=='COINTEGRATED_MAJOR'){const c=checkCap(600,200000,18,19);if(c)return c;}
    if(baseFeePct>1.2)return reject(16,`严拒高静态税池 (baseFee ${baseFeePct.toFixed(2)}% > 1.20%)`);
    if(dynFeePct>3.8)return reject(16,`总动态费率封顶拦截 (${dynFeePct.toFixed(2)}% > 3.80%)`);
  }else if(strategyProfile==='alpha_portfolio'){
    if(isCoreTier){
      const minBs=assetTier==='COINTEGRATED_MAJOR'?4:15;
      if(binStep<minBs||binStep>80)return reject(20,`组合盘整核聚焦 ${minBs}~80bps (当前 ${binStep}bps)`);
      if(assetTier!=='COINTEGRATED_MAJOR'){const c=checkCap(5000,5000000,22,24);if(c)return c;}
    }else{
      if(binStep<20||binStep>150)return reject(20,`组合新狗翼聚焦 20~150bps (当前 ${binStep}bps)`);
      const c=checkCap(400,100000,18,19);if(c)return c;
      if(baseFeePct>1.2&&dynFeePct>2.2)return reject(16,`组合新狗费率过高 (${dynFeePct.toFixed(2)}% > 2.20%)`);
      if(has30m&&(fees30m<10||liveDailyPct<1.0))return reject(29,`30m 实时套利流休眠 (${liveDailyPct.toFixed(2)}%/日 < 1.0%/日)`);
    }
  }
  const feeTvlRatio=effFeesDaily/tvl,turnover=effVolDaily/tvl;
  const concBoost=assetTier==='COINTEGRATED_MAJOR'?(binStep<=10?3.2:binStep<=25?2.5:1.6):assetTier==='MEME_VETERAN'?(binStep<=20?2.4:binStep<=50?1.7:1.2):(binStep<=25?1.8:binStep<=80?1.3:1.0);
  const effYield=Math.min(0.25,feeTvlRatio*concBoost);
  const feeScore=Math.min(44,Math.sqrt(effYield/0.08)*38+(effYield>0.008?4:0));
  const depthScore=Math.min(26,Math.max(0,Math.log10(Math.max(1000,tvl))-4)*11.5+4);
  const turnScore=turnover>50?9:Math.min(18,Math.log1p(turnover)*6.2);
  const gridScore=binStep>=4&&binStep<=50?16:binStep<=100?13:binStep<=150?9:6;
  let totalScore=feeScore+depthScore+turnScore+gridScore;
  if(strategyProfile==='conservative'){
    totalScore=depthScore*1.4+feeScore*0.85+turnScore*0.75+gridScore*1.05+(assetTier==='MEME_VETERAN'?16:0);
  }else if(strategyProfile==='balanced'){
    totalScore=feeScore*1.1+depthScore*1.05+turnScore*0.95+gridScore+(isCoreTier?14:0)+(binStep>=4&&binStep<=50?6:0);
  }else if(strategyProfile==='aggressive'){
    const f30=has30m?fees30m:(effFeesDaily/48),liveDailyYield=Math.min(0.40,((f30*48)/tvl)*concBoost);
    const pulseFeeScore=Math.min(48,Math.sqrt(liveDailyYield/0.08)*40),accelBonus=pulseAccel>=1.05?Math.min(16,(pulseAccel-0.9)*12):0;
    totalScore=pulseFeeScore*1.1+turnScore*0.9+depthScore*0.65+gridScore*0.8+accelBonus;
  }else if(strategyProfile==='sol_sniper'){
    const f30=has30m?fees30m:(effFeesDaily/48),liveDailyYield=Math.min(0.30,((f30*48)/tvl)*concBoost);
    const majorActiveBonus=(assetTier==='COINTEGRATED_MAJOR'&&feeTvl24hPct>=0.12)?10:0;
    const pulseFeeScore=Math.min(44,Math.sqrt(liveDailyYield/0.08)*38),varBonus=varFeePct>=0.35?Math.min(26,12+varFeePct*10):(varFeePct>=0.15?6:majorActiveBonus);
    totalScore=pulseFeeScore*0.95+depthScore*0.85+gridScore*0.9+varBonus+(baseFeePct<=0.5?6:0);
  }else if(strategyProfile==='alpha_portfolio'){
    const f30=has30m?fees30m:(fees24h/48),liveDailyRatio=Math.min(0.20,(f30*48)/tvl);
    const blended=Math.max(feeTvlRatio*0.55+liveDailyRatio*0.45,liveDailyRatio),cm=binStep<=10?2.8:binStep<=25?2.1:binStep<=50?1.55:1.15;
    const netEvScore=Math.min(52,Math.sqrt(Math.min(0.22,blended*cm)/0.04)*38)-(binStep/10000)*140;
    const holderBonus=holders>1000?Math.min(12,Math.log10(holders)*2.4):(assetTier==='COINTEGRATED_MAJOR'?10:4);
    totalScore=netEvScore+depthScore*0.9+holderBonus+(binStep>=4&&binStep<=50?14:8)+(isCoreTier?10:4)+(varFeePct>=0.25?6:0);
  }
  const finalScore=Math.round(Math.max(1,Math.min(99,totalScore))*10)/10;
  return {pool:addr,symbolX,symbolY,assetTier,mintX:tx.address,mintY:WSOL_MINT,decimalsX:tx.decimals??6,decimalsY:9,tvl,vol24h,fees24h,binStep,baseFeePct,varFeePct,dynFeePct,fees30m,vol30m,pulseAccel,currentPrice,feeTvl24hPct,turnover24h,score:finalScore,stage:finalScore>=46?'QUALIFIED':'WATCHLIST',rejectReason:finalScore>=46?null:'综合费效评分未进前排'};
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
    cooldownPools:new Map(),activeBots:new Map(),strandedInventory:new Map(),closedBotHistory:[],sparkline:[]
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
  let scanInFlight=false,stepInFlight=false,activeTickPromise=null,activeScanPromise=null,pendingForceRescan=false,forceRescanGeneration=0,completedForceGeneration=0,loopTimer=null,lastGlobalScanAt=0,lastCheckpointAt=0,rawPoolCache=[],radarPools=[];
  const strategyVaults=new Map(STRATEGY_SPECS.map(s=>[s.id,createFreshVaultState(s)]));
  const impactHistory=new Map(),poolMicroState=new Map(),tickCandleMemo=new Map(),rejectLogLastAt=new Map(),toxicLoggedSlots=new Set();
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

  function isProtectedMicroPool(pool){
    for(const s of STRATEGY_SPECS){
      const v=strategyVaults.get(s.id);
      if(v?.activeBots.has(pool)||v?.strandedInventory?.has(pool))return true;
    }
    return false;
  }

  function updatePoolCausalEngine(cand,market){
    if(!market?.pool||!(market.activePrice>0))return null;
    const now=Number.isFinite(market.receivedAt)?market.receivedAt:Date.now();
    let st=poolMicroState.get(market.pool);
    if(!st){
      st={prevMarket:null,lastSlot:-1,lastEvalSlot:-1,aiSession:null,sessionFeeBps:0,sessionBaseFeeBps:0,engineObsCount:0,createdAt:now,flowReady:false,lastAiTimeSec:-1,aiSeq:0,interSlotCount:0,flowEvents:[],pendingMarkouts:[],bidMarkouts:[],askMarkouts:[],latest:null};
      poolMicroState.set(market.pool,st);
      if(poolMicroState.size>80){
        for(const k of poolMicroState.keys()){
          if(poolMicroState.size<=80)break;
          if(k!==market.pool&&!isProtectedMicroPool(k))poolMicroState.delete(k);
        }
      }
    }else{
      poolMicroState.delete(market.pool);
      poolMicroState.set(market.pool,st);
    }
    if(st.prevMarket&&(!Number.isFinite(market.slot)||(Number.isFinite(st.lastSlot)&&market.slot<st.lastSlot))){
      return st.latest??{toxicBid:false,toxicAsk:false,proxyMarkout:{bid:{count:0,bps:null},ask:{count:0,bps:null}},interSlotCount:st.interSlotCount,engineObsCount:st.engineObsCount,obsFlowSol:0,engineAnalysis:null};
    }
    if(st.lastEvalSlot===market.slot&&st.latest)return st.latest;
    const isNewSlot=!st.prevMarket||market.slot>st.prevMarket.slot;
    const interSlot=isNewSlot&&st.prevMarket?inferInterSlotActivity(st.prevMarket,market):[];
    if(interSlot.length){
      st.interSlotCount+=interSlot.length;
      const execPx=st.prevMarket?.activePrice>0?(st.prevMarket.activePrice+market.activePrice)/2:market.activePrice;
      for(const ev of interSlot){
        st.flowEvents.push({at:now,volumeQuote:ev.volumeQuote||0,side:ev.side});
        if(ev.source==='ONCHAIN_FEE_ACCUMULATOR'&&execPx>0){
          st.pendingMarkouts.push({dueAt:now+MARKOUT_HORIZON_MS,slot:market.slot,side:ev.side,execPrice:execPx});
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
        const curBaseFeeBps=Math.max(1,Math.min(9999,Math.round(Number(market.feeParams?.baseFeeBps)||Number(market.feeParams?.totalFeeBps)||1)));
        const curFeeBps=Math.max(1,Math.min(9999,Math.round(Number(market.feeParams?.totalFeeBps)||curBaseFeeBps)));
        if(!st.aiSession||st.sessionBaseFeeBps!==curBaseFeeBps){
          const req={entry:'sol',pool:market.pool,meme:0,sol:initCap,initialPrice:market.activePrice,goal:'balanced',horizonSeconds:3600,allowDispose:false};
          const riskCfg={binStepBps:market.binStep,anchorPrice,referencePrice:market.activePrice,feeBps:curBaseFeeBps,maxLossSol:initCap*0.25,minSolReserve:0.08,maxInventoryRatio:0.78,maxInventoryTokens:Math.max(100,(initCap/Math.max(1e-12,market.activePrice))*4),minDepthSol:Math.min(1.5,Math.max(0.08,(market.exitDepthQuote||0.5)*0.4)),toxicMarkoutBps,toxicMarkoutMinSamples,executionDelaySeconds:0};
          st.aiSession=Engine.createSession(req,riskCfg,'manual',{streaming:true});
          st.sessionFeeBps=curFeeBps;
          st.sessionBaseFeeBps=curBaseFeeBps;
          st.engineObsCount=0;
        }
        const rawSec=Math.floor(now/1000),tSec=rawSec>st.lastAiTimeSec?rawSec:st.lastAiTimeSec+1;
        st.lastAiTimeSec=tSec; st.aiSeq++;
        const poolBinsRows=[]; for(const b of market.nearbyBins)if(b.valueInQuote>1e-8)poolBinsRows.push({id:b.binId,externalLiquiditySol:b.valueInQuote});
        if(poolBinsRows.length)st.aiSession.push({type:'POOL_STATE',id:`ah-ps-${market.slot}-${st.aiSeq}`,t:tSec,bins:poolBinsRows});
        const flowWindowSec=st.flowEvents.length>=2?Math.max(15,Math.round((now-st.flowEvents[0].at)/1000)):60;
        const obsFlowSol=st.flowEvents.reduce((s,e)=>s+(e.volumeQuote||0),0);
        const scaledObsFlowSol=obsFlowSol*(240/Math.max(15,flowWindowSec));
        const fallbackFlowSol=((cand?.vol24h||0)>0&&(cand?.tvl||0)>0)?Math.max(1.2,((cand.vol24h/1440)*4)/Math.max(1,apiSolUsdHint)):2.0;
        const buyVol=st.flowEvents.filter(e=>e.side==='BUY').reduce((s,e)=>s+(e.volumeQuote||0),0);
        const buyImbalance=obsFlowSol>1e-6?(2*buyVol-obsFlowSol)/obsFlowSol:0;
        st.aiSession.push({
          type:'MARKET',id:`ah-m-${market.slot}-${st.aiSeq}`,t:tSec,pool:market.pool,references:[],
          targetReference:{pool:market.pool,price:market.activePrice,depth:Math.max(0.25,market.exitDepthQuote||0.5),basis:'TARGET_BIN_SNAPSHOT',observedAt:tSec,availableAt:tSec},
          paperTargetMode:true,exitDepth:Math.max(0.25,market.exitDepthQuote||0.5),tokenSafe:true,holderShare:0.2,holderOutflow:0,buyImbalance,
          flowSol:(flowWindowSec>=45||obsFlowSol>=0.25)?scaledObsFlowSol:fallbackFlowSol,flowWindowSeconds:240,proxyMarkout
        });
        st.engineObsCount=(st.engineObsCount||0)+1;
        interSlot.forEach((sw,idx)=>{
          const px=Math.max(1e-12,market.activePrice),baseQty=Math.max(1e-8,(sw.volumeQuote||0.01)/px),isBuy=sw.side==='BUY';
          const mmFee=(baseQty*(market.feeParams.totalFeeBps/10000))*(1-(market.feeParams.protocolShare||500)/10000);
          const activeExt=Math.max(0.01,market.binMap.get(market.activeId)?.valueInQuote||1);
          st.aiSession.push({type:'SWAP',id:`ah-sw-${market.slot}-${st.aiSeq}-${idx}`,t:tSec,bin:market.activeId,side:isBuy?'LP_SELL':'LP_BUY',baseQty,externalLiquiditySol:activeExt,mmFeeX:isBuy?0:mmFee,mmFeeY:isBuy?mmFee*px:0});
        });
        engineAnalysis=st.aiSession.analyze();
      }catch(err){logger?.recordError('ENGINE_SESSION_ERR',market.pool,err?.message?.slice(0,120)||'ENGINE_ERR');}
      st.prevMarket=market; st.lastSlot=market.slot;
    }
    st.lastEvalSlot=market.slot;
    if(!st.createdAt)st.createdAt=now;
    if(st.engineObsCount>=3||(now-st.createdAt)>=90000)st.flowReady=true;
    const obsFlowSol=st.flowEvents.reduce((s,e)=>s+(e.volumeQuote||0),0);
    st.latest={toxicBid,toxicAsk,proxyMarkout,interSlotCount:st.interSlotCount,engineObsCount:st.engineObsCount,flowReady:Boolean(st.flowReady),obsFlowSol,engineAnalysis};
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
    let deployedSol=0,openUnrealizedPnlSol=0,unclaimedFeesSol=0,lockedRentSol=0,strandedValueSol=0,coreArb=0,pulseSniper=0,alphaBoost=0;
    for(const bot of vault.activeBots.values()){
      deployedSol+=bot.currentValueSol;openUnrealizedPnlSol+=bot.pnlSol;unclaimedFeesSol+=bot.unclaimedFeeSol;lockedRentSol+=bot.lockedRentSol||0;
      if(bot.sleeveRole==='CORE_ARB')coreArb++;else if(bot.sleeveRole==='PULSE_SNIPER')pulseSniper++;else if(bot.sleeveRole==='ALPHA_BOOST')alphaBoost++;
    }
    const strandedList=[];
    if(vault.strandedInventory){
      for(const item of vault.strandedInventory.values()){
        if(!item||!(item.amountX>1e-12))continue;
        const valSol=Number.isFinite(item.currentValueSol)?item.currentValueSol:item.amountX*(item.lastPrice||0);
        strandedValueSol+=valSol;
        deployedSol+=valSol;
        openUnrealizedPnlSol+=valSol-(item.costBasisSol||0);
        strandedList.push({...item});
      }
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
      cashSol:vault.cashSol,deployedSol,strandedValueSol,strandedInventory:strandedList,lockedRentSol,lockedRentIncludedInDeployed:true,rentModel:'DEDUCTED_FROM_CASH_IN_ALLOCATED',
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
      leaderStrategyId:leader?.id??'balanced',leaderStrategyLabel:leader?.shortLabel??'老狗偏斜',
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
          strandedInventory:[...(v.strandedInventory?.values()??[])],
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
    const restoreNow=Date.now(),radarByPool=new Map(radarPools.map(p=>[p.pool,p]));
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
        if(!b.mintX){
          const rp=radarByPool.get(b.pool);
          if(rp?.mintX)b.mintX=rp.mintX;
        }
        if(!b.mintY)b.mintY=WSOL_MINT;
        b.restoredAt=restoreNow;
        v.activeBots.set(b.pool,b);restoredBots++;
      }
      v.strandedInventory.clear();
      const rawStranded=Array.isArray(sv.strandedInventory)?sv.strandedInventory:Object.values(sv.strandedInventory??{});
      for(const item of rawStranded){
        if(!item?.pool||!(Number(item.amountX)>1e-12))continue;
        v.strandedInventory.set(item.pool,{
          pool:item.pool,mintX:item.mintX||radarByPool.get(item.pool)?.mintX||'',mintY:item.mintY||WSOL_MINT,
          symbolX:item.symbolX||item.pool.slice(0,4),decimalsX:Number.isFinite(item.decimalsX)?item.decimalsX:6,
          amountX:Number(item.amountX),costBasisSol:Number(item.costBasisSol)||0,
          lastPrice:Number(item.lastPrice)||0,lastSlot:item.lastSlot??null,
          currentValueSol:Number.isFinite(item.currentValueSol)?item.currentValueSol:(Number(item.amountX)*(Number(item.lastPrice)||0))
        });
      }
      v.closedBotHistory.splice(0,v.closedBotHistory.length,...(sv.closedBotHistory??[]));
      v.sparkline.splice(0,v.sparkline.length,...(sv.sparkline??[]));
    }
    portfolioCurve.splice(0,portfolioCurve.length,...(cp.portfolioCurve??[]));
    decisionFeed.splice(0,decisionFeed.length,...(cp.decisionFeed??[]));
    interceptedReceipts.splice(0,interceptedReceipts.length,...(cp.interceptedReceipts??[]));
    pushThought('BRAIN','纯SOL本位断点恢复','SYSTEM',`已从磁盘恢复五大纯 Meme (*/SOL) 策略金库及 ${restoredBots} 个在途影子 LP 仓位`);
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
    let returns=[],closeSeries=[],fromCandles=false;
    try{
      const candles=(await fetchCandles(pool,'5m',market))?.candles??[];
      for(const c of candles)if(c?.close>0)closeSeries.push(Number(c.close));
      for(let i=1;i<closeSeries.length;i++)returns.push(Math.log(closeSeries[i]/closeSeries[i-1]));
      if(returns.length>=3)fromCandles=true;
    }catch{}
    let volScale=1;
    if(!fromCandles&&trail.length>=2){
      returns=[];closeSeries=[];let dtSum=0,dtCnt=0;
      for(const pt of trail)if(pt.price>0)closeSeries.push(pt.price);
      for(let i=1;i<trail.length;i++){
        if(trail[i-1].price>0&&trail[i].price>0)returns.push(Math.log(trail[i].price/trail[i-1].price));
        const dt=((trail[i].t||0)-(trail[i-1].t||0))/1000;
        if(dt>=2){dtSum+=dt;dtCnt++;}
      }
      if(dtCnt>0)volScale=Math.min(12,Math.max(0.5,Math.sqrt(300/(dtSum/dtCnt))));
    }
    const recentRets=returns.slice(-12),netTrend=recentRets.reduce((s,r)=>s+r,0),absSum=recentRets.reduce((s,r)=>s+Math.abs(r),0);
    const efficiency=absSum>1e-9?Math.abs(netTrend)/absSum:0,stepDrop=recentRets.length?Math.min(...recentRets):0;
    const volatilityPct=recentRets.length?Math.sqrt(recentRets.reduce((s,r)=>s+r*r,0)/recentRets.length)*volScale*100:0.8;
    const winRets=returns.slice(-36),winCloses=closeSeries.slice(-37);
    let rho1=0,vr4=0.82;
    if(winRets.length>=3){
      const m1=winRets.reduce((s,r)=>s+r,0)/winRets.length;
      const v1=winRets.reduce((s,r)=>s+(r-m1)*(r-m1),0)/Math.max(1,winRets.length-1);
      if(v1>1e-13){
        let num=0,d0=0,d1=0;
        for(let i=1;i<winRets.length;i++){const a=winRets[i-1]-m1,b=winRets[i]-m1;num+=a*b;d0+=a*a;d1+=b*b;}
        if(d0>1e-14&&d1>1e-14)rho1=Math.max(-0.95,Math.min(0.95,num/Math.sqrt(d0*d1)));
        if(winCloses.length>=9){
          const r4=[];
          for(let i=4;i<winCloses.length;i++)r4.push(Math.log(winCloses[i]/winCloses[i-4]));
          const m4=r4.reduce((s,r)=>s+r,0)/r4.length;
          const v4=r4.reduce((s,r)=>s+(r-m4)*(r-m4),0)/Math.max(1,r4.length-1);
          vr4=Math.max(0.20,Math.min(2.50,v4/(4*v1)));
        }else{
          vr4=Math.max(0.25,Math.min(2.0,1+1.5*rho1));
        }
      }
    }
    const kappa1h=vr4<0.96?Math.max(0,Math.min(8.0,Math.max((1-vr4)*4.8,rho1<0?-rho1*8.0:0))):0;
    const isConsolidating=vr4<=0.95&&efficiency<=0.48&&stepDrop>-0.10;
    const out={netTrend,absSum,efficiency,stepDrop,volatilityPct,vr4,rho1,kappa1h,isConsolidating,fromCandles};
    tickCandleMemo.set(memoKey,out);
    return out;
  }

  function solveKilledOuStoppingBvp({W,sigma1h,kappa1h,lamBreak1h}){
    const w=Math.max(0.002,W),sig=Math.max(0.0015,sigma1h),kap=Math.max(0,Math.min(10,kappa1h)),lam=Math.max(0.02,lamBreak1h);
    const nGrid=65,m=nGrid-2,h=(2*w)/(nGrid-1),diffC=(0.5*sig*sig)/(h*h),midIdx=m>>1;
    // Unconditionally monotone M-matrix upwind discretization (strictly diagonally dominant for ALL Peclet numbers)
    const lower=new Float64Array(m),upper=new Float64Array(m),cp=new Float64Array(m),invDen=new Float64Array(m);
    for(let i=0;i<m;i++){
      const xi=-w+(i+1)*h,drift=-kap*xi;
      const lVal=diffC+(drift<0?-drift/h:0);
      const uVal=diffC+(drift>0?drift/h:0);
      const dVal=-(lVal+uVal+lam);
      lower[i]=lVal;upper[i]=uVal;
      const den=i===0?dVal:(dVal-lVal*cp[i-1]);
      invDen[i]=1/den;cp[i]=i<m-1?uVal*invDen[i]:0;
    }
    const dp=new Float64Array(m);
    const solveMid=(bcl,bcr,mode)=>{
      for(let i=0;i<m;i++){
        let r=mode===0?-1:(mode===1?(i<=midIdx?-1:0):0);
        if(i===0)r-=lower[0]*bcl;
        if(i===m-1)r-=upper[m-1]*bcr;
        dp[i]=(i===0?r:r-lower[i]*dp[i-1])*invDen[i];
      }
      let u=dp[m-1];
      for(let i=m-2;i>=midIdx;i--)u=dp[i]-cp[i]*u;
      return u;
    };
    const eTau=Math.max(0.02,solveMid(0,0,0));
    const eTauInBid=Math.max(0.01,Math.min(eTau,solveMid(0,0,1)));
    const pUp=Math.max(0,Math.min(1,solveMid(0,1,2)));
    const pDn=Math.max(0,Math.min(1,solveMid(1,0,2)));
    const pReg=Math.max(0,1-pUp-pDn);
    return {eTau,eTauInBid,pUp,pDn,pReg};
  }

  function measureRangeExternalLiquiditySol(market,halfWidthBins,isSingleSidedSol){
    const nBins=isSingleSidedSol?Math.max(1,halfWidthBins):Math.max(2,halfWidthBins*2+1);
    const loOff=isSingleSidedSol?-Math.max(1,halfWidthBins):-Math.max(1,halfWidthBins);
    const hiOff=isSingleSidedSol?-1:Math.max(1,halfWidthBins);
    let sumSol=0,obsBins=0;
    if(market?.binMap?.size){
      for(let off=loOff;off<=hiOff;off++){
        const b=market.binMap.get(market.activeId+off);
        if(b){
          obsBins++;
          const v=Number.isFinite(b.valueInQuote)?b.valueInQuote:((b.yHuman||0)+(b.xHuman||0)*(b.price||market.activePrice||0));
          sumSol+=Math.max(0,v);
        }
      }
    }
    if(obsBins>0&&sumSol>0)return sumSol*(nBins/obsBins);
    const totPoolSol=Math.max(1,(market?.totalPoolY||0)+(market?.totalPoolX||0)*(market?.activePrice||0));
    return Math.max(0.5,totPoolSol*Math.min(0.65,nBins/60));
  }

  function computeExpectedNetEvDaily({cand,market,halfWidthBins,volatilityPct,vr4=0.82,kappa1h=0.8,allocSol=4.0,isSingleSidedSol,askRecovery=false,dynamicFeeHarvest=false}){
    const s=Math.max(1,Number(market.binStep)||20)/10000;
    const nBins=Math.max(1,Math.round(halfWidthBins));
    const W=nBins*s;
    const sigma5m=Math.max(0.0005,(Number(volatilityPct)||0)/100);
    const sigma1h=Math.min(1.2,sigma5m*Math.sqrt(12));
    const tier=cand.assetTier||'MEME_FRESH';
    const pDownOnBreak=tier==='COINTEGRATED_MAJOR'?0.51:tier==='MEME_VETERAN'?0.54:0.57;
    const effKap=vr4<=0.96?Math.max(0,Number(kappa1h)||0):0;
    // True diffusive / O-U stopping horizon before boundary traversal (bounded at ~50h via minimal 0.02/h clock)
    const stop=solveKilledOuStoppingBvp({W,sigma1h,kappa1h:effKap,lamBreak1h:0.02});

    const protoKeep=1-Math.min(0.5,(market.feeParams?.protocolShare??500)/10000);
    const baseFeeBps=Number(market.feeParams?.baseFeeBps)||Number(market.binStep)||10;
    const totalFeeBps=Number(market.feeParams?.totalFeeBps)||baseFeeBps;
    const varFeeBps=Math.max(0,totalFeeBps-baseFeeBps);
    const decayH=0.167;
    const avgVarBps=varFeeBps>0?(varFeeBps*(decayH/stop.eTau)*(1-Math.exp(-stop.eTau/decayH))):0;
    const fEnd=((dynamicFeeHarvest?baseFeeBps:(baseFeeBps+0.25*avgVarBps))/10000);

    const solUsd=Math.max(20,apiSolUsdHint||180);
    const poolTotOnchainSol=Math.max(1,(market.totalPoolY||0)+(market.totalPoolX||0)*(market.activePrice||0));
    const poolTvlSol=cand.tvl>0?Math.max(1,cand.tvl/solUsd):poolTotOnchainSol;
    const liveDailyRatio=Math.max(0,(cand.pulseDailyYieldPct||cand.feeTvl24hPct||0)/100);
    const dailyFeesUsd=(cand.fees30m>0&&(cand.fees24h||0)>0)?(0.55*cand.fees30m*48+0.45*cand.fees24h):(cand.fees24h>0?cand.fees24h:liveDailyRatio*(cand.tvl||poolTvlSol*solUsd));
    const poolLpFeeSolPerH=((dailyFeesUsd/solUsd)/24)*protoKeep*(dynamicFeeHarvest&&varFeeBps>10?Math.min(1.8,(baseFeeBps+avgVarBps)/Math.max(1,baseFeeBps)):1);

    const rawRangeOnchainSol=Math.max(0.5,measureRangeExternalLiquiditySol(market,nBins,isSingleSidedSol));
    const decodedSpanBins=Math.max(nBins,market?.nearbyBins?.length||60);
    const estFullActiveSpanBins=Math.max(decodedSpanBins,(cand.tvl||0)>=250000?72:48);
    const rangeLiqShare=Math.min(1.0,Math.max(0.015,(rawRangeOnchainSol/poolTotOnchainSol)*(decodedSpanBins/estFullActiveSpanBins)));
    const LextRange=Math.max(0.5,poolTvlSol*rangeLiqShare);
    const C=Math.max(0.5,Number(allocSol)||3.5);
    const visitedSpanBins=Math.max(12,Math.round((2.4*Math.max(0.01,sigma1h))/s));
    const spanUtilization=isSingleSidedSol?Math.min(1.0,visitedSpanBins/Math.max(1,nBins)):1.0;
    const activeCaptureFrac=(isSingleSidedSol?Math.min(0.85,0.55+0.10*Math.min(3,nBins/6)):Math.min(0.92,0.62+0.10*Math.min(3,nBins/6)))*spanUtilization;
    const occRatio=isSingleSidedSol?(stop.eTauInBid/stop.eTau):1.0;
    const feeHourlyFrac=(poolLpFeeSolPerH*activeCaptureFrac/(LextRange+C))*occRatio;
    const feeDaily=feeHourlyFrac*24;

    // Exact boundary IL (at +-W on pUp/pDn) + interior volatility-scaled breakdown hazard (0 phantom loss as sigma -> 0)
    const boundaryLoss=isSingleSidedSol?(stop.pDn*0.50*W):Math.max(0,stop.pDn*0.75*W-stop.pUp*0.25*W);
    const hazardRate=tier==='COINTEGRATED_MAJOR'?0.05:tier==='MEME_VETERAN'?0.09:0.16;
    const vrPenalty=vr4>1.0?Math.min(1.8,1+0.6*(vr4-1.0)):1.0;
    const interiorBreakDaily=hazardRate*sigma1h*(0.5+pDownOnBreak)*24*vrPenalty;
    const lvrDaily=(boundaryLoss/stop.eTau)*24+interiorBreakDaily;

    const lamExt=LextRange/Math.max(1e-4,isSingleSidedSol?W:(2*W));
    let exitImpactFrac=C/(2*Math.max(2,lamExt));
    if(market.activePrice>0&&market.binMap?.size){
      const sellX=(isSingleSidedSol?C:(0.85*C))/market.activePrice;
      const sq=quoteSpotSwap(market,{side:'SELL',amountIn:sellX,slippageBps:250});
      if(sq?.feasible&&sq.amountOut>0)exitImpactFrac=Math.max(0,Math.min(0.05,(sq.priceImpactBps||0)/10000));
    }
    const entryAmortHours=Math.max(24,stop.eTau);
    const entryDaily=isSingleSidedSol?0:((0.5*((totalFeeBps/10000)+0.5*exitImpactFrac))/entryAmortHours)*24;
    const exitDaily=((stop.pDn*(fEnd+exitImpactFrac)*(askRecovery&&isSingleSidedSol?0.40:1.0)+(2*EST_CLOSE_GAS_SOL+stop.pDn*EST_SWAP_GAS_SOL)/C)/stop.eTau)*24;
    const rebCostDaily=entryDaily+exitDaily;

    const minEvMarginDaily=tier==='COINTEGRATED_MAJOR'?0.0012:tier==='MEME_VETERAN'?0.0018:0.0030;
    const netEvDaily=feeDaily-lvrDaily-rebCostDaily;
    return {
      feeDailyPct:feeDaily*100,lvrDailyPct:lvrDaily*100,rebCostDailyPct:rebCostDaily*100,
      netEvDailyPct:netEvDaily*100,eTauHours:stop.eTau,qMinus:stop.pDn,LextRangeSol:LextRange,
      positiveEv:netEvDaily>=minEvMarginDaily
    };
  }

  function optimizeFeynmanKacWidth({cand,market,volatilityPct,vr4,kappa1h,allocSol,isSingleSidedSol,askRecovery=false,dynamicFeeHarvest=false,minBins=4,maxBins=16,fallbackBins=10}){
    let maxDecoded=maxBins;
    if(market?.binMap?.size){
      let k=0;
      while(k<maxBins&&market.binMap.has(market.activeId-(k+1))&&(isSingleSidedSol||market.binMap.has(market.activeId+(k+1))))k++;
      if(k>=minBins)maxDecoded=k;
    }
    const effFallback=Math.max(minBins,Math.min(maxDecoded,fallbackBins));
    const grid=[4,6,8,10,12,14,16,20,24].filter(n=>n>=minBins&&n<=maxDecoded);
    if(!grid.includes(effFallback))grid.push(effFallback);
    let bestEv=null,bestBins=effFallback;
    for(const nb of grid){
      const ev=computeExpectedNetEvDaily({cand,market,halfWidthBins:nb,volatilityPct,vr4,kappa1h,allocSol,isSingleSidedSol,askRecovery,dynamicFeeHarvest});
      if(!bestEv||ev.netEvDailyPct>bestEv.netEvDailyPct){bestEv=ev;bestBins=nb;}
    }
    return {bestBins,ev:bestEv||computeExpectedNetEvDaily({cand,market,halfWidthBins:effFallback,volatilityPct,vr4,kappa1h,allocSol,isSingleSidedSol,askRecovery,dynamicFeeHarvest})};
  }

  async function evaluate6LayerAdmission(spec,cand,market,sleeveOverride=null){
    const isDynHarvest=Boolean(spec.dynamicFeeHarvest||sleeveOverride==='ALPHA_BOOST');
    const baseFlags={zeroSwapSkew:Boolean(spec.zeroSwapSkew||sleeveOverride==='CORE_ARB'),volumeDecayExit:Boolean(spec.volumeDecayExit||sleeveOverride==='PULSE_SNIPER'),dynamicFeeHarvest:isDynHarvest,maxTtlMs:sleeveOverride==='PULSE_SNIPER'?3600000:(Number(spec.maxTtlMs)||0)};
    if(market.mintY!==WSOL_MINT||market.mintX===WSOL_MINT){
      return {admitted:false,regime:'NON_SOL_QUOTE_BLOCKED',volatilityPct:0,efficiency:0,netTrendPct:0,...baseFlags,reason:'非纯 */SOL 计价池，已按纯 SOL 本位规则硬拦截'};
    }
    const assetTier=cand.assetTier||classifyAssetTier({symbolX:cand.symbolX,mintX:market.mintX,tvl:cand.tvl,binStep:market.binStep,holders:cand.holders,marketCap:cand.marketCap});
    const isCoreTier=assetTier==='MEME_VETERAN'||assetTier==='COINTEGRATED_MAJOR';
    if(assetTier==='NON_MEME'||STABLE_OR_EXCLUDED_SYMBOLS.has(String(cand.symbolX||'').toUpperCase())||STABLE_OR_EXCLUDED_MINTS.has(market.mintX)||(spec.controlGroupFrozen&&assetTier!=='MEME_VETERAN')){
      return {admitted:false,regime:'NON_MEME_BLOCKED',volatilityPct:0,efficiency:0,netTrendPct:0,...baseFlags,reason:spec.controlGroupFrozen?'冻结对照组仅准入 MEME_VETERAN 老狗基准池':'稳定币或不合规非目标资产已硬拦截'};
    }
    const {netTrend,absSum,efficiency,stepDrop,volatilityPct,vr4,kappa1h,isConsolidating,fromCandles}=await getMemoizedTrendFeatures(cand.pool,market);
    const micro=updatePoolCausalEngine(cand,market);
    const exitSolDepth=marketExitDepthSol(market),totalPoolSolSide=market.totalPoolY||0;
    if(exitSolDepth<spec.minExitSol&&totalPoolSolSide<spec.minExitSol){
      return {admitted:false,regime:'SHALLOW_EXIT',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`[${spec.shortLabel}] SOL 退出深度 ${exitSolDepth.toFixed(3)} SOL < ${spec.minExitSol} SOL`};
    }
    if(stepDrop < -0.18||(netTrend < -0.25&&efficiency>0.68)){
      return {admitted:false,regime:'STRESS_DUMP',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`M02 暴跌毒流门禁拦截 (累计 ${(netTrend*100).toFixed(1)}%, 效率 ${efficiency.toFixed(2)})`};
    }
    const engFlags=micro?.engineAnalysis?.flags??[];
    const hasToxicBid=!spec.controlGroupFrozen&&(micro?.toxicBid||engFlags.includes('TOXIC_BID'));
    const hasSlowBleed=!spec.controlGroupFrozen&&engFlags.includes('SLOW_BLEED_STRESS');
    if(hasToxicBid){
      const toxKey=`${cand.pool}:${market.slot}`;
      if(!toxicLoggedSlots.has(toxKey)){
        toxicLoggedSlots.add(toxKey);
        if(toxicLoggedSlots.size>256)toxicLoggedSlots.delete(toxicLoggedSlots.values().next().value);
        fidelityMetrics.toxicFlowInterceptions++;
      }
      const mkBps=micro?.proxyMarkout?.bid?.bps;
      return {admitted:false,regime:'TOXIC_BID_DEFENSE',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`[${spec.shortLabel}] M02 30s 链上累加器毒流门禁拦截 (Markout ${Number.isFinite(mkBps)?mkBps.toFixed(1):'-35'}bps)`};
    }
    if(hasSlowBleed&&!spec.allowDowntrend){
      return {admitted:false,regime:'SLOW_BLEED_DEFENSE',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`[${spec.shortLabel}] 六层因果引擎识别 30m 慢性阴跌失血 (SLOW_BLEED_STRESS)`};
    }
    const engAction=micro?.engineAnalysis?.action?.type,engReason=micro?.engineAnalysis?.reason;
    const isWarmupOnly=engFlags.includes('REGIME_WARMUP_PROVISIONAL')||['WARMUP_OR_INSUFFICIENT_FEATURES','DEAD_RANGE_HOLD_OR_WAIT','REFERENCE_UNAVAILABLE'].includes(engReason);
    const isGenericMarginOnly=(engReason==='BASELINE_WINS_OR_MARGIN'||engReason==='BASELINE_UNAVAILABLE_NO_DEPLOYMENT')&&engFlags.length===0&&micro?.engineAnalysis?.regime!=='STRESS';
    if(!spec.controlGroupFrozen&&(micro?.engineObsCount??0)>=3&&engAction==='NO_LP'&&!isWarmupOnly&&!isGenericMarginOnly){
      return {admitted:false,regime:'ENGINE_NO_LP_VETO',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`[${spec.shortLabel}] 六层因果引擎否决入场 (${engReason||'NO_LP'})`};
    }
    const baseFeeBps=Number(market.feeParams?.baseFeeBps)||0,varFeeBps=Number(market.feeParams?.variableFeeBps)||0,totalFeeBps=Number(market.feeParams?.totalFeeBps)||(baseFeeBps+varFeeBps);
    const hasDynFeeWindow=baseFeeBps<=120&&varFeeBps>=Math.max(35,baseFeeBps*0.5)&&totalFeeBps<=380;
    const allowMajorConsMaker=isDynHarvest&&!hasDynFeeWindow&&assetTier==='COINTEGRATED_MAJOR'&&isConsolidating&&baseFeeBps<=120&&totalFeeBps<=200;
    if(isDynHarvest&&!hasDynFeeWindow&&!allowMajorConsMaker){
      return {admitted:false,regime:'NO_DYNAMIC_FEE_WINDOW',volatilityPct,efficiency,netTrendPct:netTrend*100,...baseFlags,reason:`[${spec.shortLabel}] 无 Meteora 动态波动费窗口 (base=${baseFeeBps.toFixed(1)}bps, var=${varFeeBps.toFixed(1)}bps, total=${totalFeeBps.toFixed(1)}bps)`};
    }
    const effDynHarvest=isDynHarvest&&hasDynFeeWindow;
    const sigma5m=Math.max(0.0005,volatilityPct/100);
    const minWTarget=assetTier==='COINTEGRATED_MAJOR'?Math.max(0.005,8*(Math.max(1,market.binStep)/10000)):0.025;
    const W_target=Math.max(minWTarget,Math.min(0.12,sigma5m*Math.sqrt(36)));
    const volBaseHalf=Math.max(4,Math.min(30,Math.round(W_target/(Math.max(1,market.binStep)/10000))));
    const passiveBaseHalf=Math.max(4,Math.min(30,Math.round(450/Math.max(1,market.binStep))));
    const isVolTargeted=Boolean(spec.zeroSwapSkew||sleeveOverride==='CORE_ARB');
    let regime='HEALTHY_RANGE',baseHalf=isVolTargeted?volBaseHalf:passiveBaseHalf;
    let halfWidth=Math.max(3,Math.min(33,Math.round(baseHalf*spec.widthScale))),shape='curve';
    if(efficiency>0.58&&netTrend>0.04){regime='UPTREND';shape=spec.id==='aggressive'?'spot':'bid_ask';halfWidth=Math.min(isVolTargeted?30:26,halfWidth+2);}
    else if((efficiency>0.52&&netTrend < -0.025)||netTrend < -0.045){regime='DOWNTREND_DEFENSIVE';shape='bid_ask';halfWidth=Math.min(isVolTargeted?30:28,halfWidth+3);}
    else if(fromCandles&&absSum<0.015){regime='TIGHT_RANGE';shape=spec.id==='aggressive'?'spot':'curve';halfWidth=Math.max(isVolTargeted?4:3,Math.round(halfWidth*0.8));}
    else shape=spec.id==='conservative'?'curve':spec.id==='aggressive'?'spot':cand.turnover24h>6?'spot':'curve';

    const engSel=!spec.controlGroupFrozen&&micro?.interSlotCount>=2&&micro?.engineAnalysis?.selected?.feasible?micro.engineAnalysis.selected:null;
    const engShape=engSel?.action?.spec?.shape;
    if(engShape&&['spot','curve','bid_ask','hybrid'].includes(engShape)&&regime!=='DOWNTREND_DEFENSIVE')shape=engShape;

    const liveYieldPct=cand.pulseDailyYieldPct||cand.feeTvl24hPct;
    if(spec.isPortfolioCombo){
      const role=sleeveOverride||'CORE_ARB';
      if(role==='PULSE_SNIPER'||role==='ALPHA_BOOST'){
        const isPulse=role==='PULSE_SNIPER';
        if(isPulse&&!(liveYieldPct>=15&&(cand.pulseAccel??1)>=1.0&&(cand.baseFeePct??0)<=2.2)){
          return {
            admitted:false,regime:'NO_PULSE_BURST',shape:'spot',singleSidedSol:true,sleeveRole:role,sleeveLabel:'新狗波峰翼',
            zeroSwapSkew:false,volumeDecayExit:true,dynamicFeeHarvest:false,maxTtlMs:3600000,
            volatilityPct,efficiency,netTrendPct:netTrend*100,
            reason:`[组合·新狗波峰翼] 脉冲条件未达标 (日化${liveYieldPct.toFixed(1)}%, 加速${(cand.pulseAccel??1).toFixed(2)}x, baseFee ${(cand.baseFeePct??0).toFixed(2)}%)`
          };
        }
        const fallbackLadder=Math.max(4,Math.min(16,Math.round(480/Math.max(10,market.binStep))));
        const optSingle=optimizeFeynmanKacWidth({cand,market,volatilityPct,vr4,kappa1h,allocSol:isPulse?3.2:2.6,isSingleSidedSol:true,askRecovery:enableAskRecovery,dynamicFeeHarvest:!isPulse&&hasDynFeeWindow,minBins:4,maxBins:market.binStep<=10?28:18,fallbackBins:fallbackLadder});
        const ladderBins=optSingle.bestBins,ev=optSingle.ev;
        const loBin=market.activeId-ladderBins,hiBin=market.activeId-1;
        const singleSolShape=enableAskRecovery?'bid_ask':'spot';
        const trendAdmitted=regime!=='DOWNTREND_DEFENSIVE',admitted=trendAdmitted&&ev.positiveEv;
        const outRegime=!trendAdmitted?regime:(!ev.positiveEv?'NO_LP_NEGATIVE_EV':regime);
        const sleeveLabel=isPulse?'新狗波峰翼':(hasDynFeeWindow?'动态波动费翼':'协整纯SOL翼');
        return {
          admitted,regime:outRegime,shape:singleSolShape,singleSidedSol:true,sleeveRole:role,sleeveLabel,
          zeroSwapSkew:false,volumeDecayExit:isPulse,dynamicFeeHarvest:!isPulse&&hasDynFeeWindow,maxTtlMs:isPulse?3600000:0,
          lowerBinId:loBin,upperBinId:hiBin,volatilityPct,vr4,kappa1h,efficiency,netTrendPct:netTrend*100,evMetrics:ev,
          expectedFee4hSol:((liveYieldPct/100)/6)*3.2*1.4,cvar95Sol:Math.max(0.003,(volatilityPct/100)*0.7*3.2),utilitySol:engSel?.utility??0.02,
          layers:{l1Depth:`[组合·${sleeveLabel}] #${market.activeId} (${market.binStep}bps) · 买盘深度 ${exitSolDepth.toFixed(1)} SOL`,l2Regime:`${outRegime} · VR(4)=${vr4.toFixed(2)} · ${isPulse?`30m脉冲 ${liveYieldPct.toFixed(2)}%/日`:`波动费 +${varFeeBps.toFixed(1)}bps`} · ${assetTier}`,l3Budget:`${sleeveLabel} 100%纯SOL (0开门税/0合约对冲)`,l4Forecast:`Feynman-Kac NetEV ${ev.netEvDailyPct>=0?'+':''}${ev.netEvDailyPct.toFixed(2)}%/d (Fee ${ev.feeDailyPct.toFixed(2)} vs LVR+Fric ${(ev.lvrDailyPct+ev.rebCostDailyPct).toFixed(2)})`,l5Utility:`${singleSolShape.toUpperCase()} [${loBin}~${hiBin}] (W*=${ladderBins}格) · ${isPulse?'5m缩量即撤+60mTTL':hasDynFeeWindow?'波动费衰减即撤':'纯SOL零滑点收息'}`,l6Ledger:'纯SOL本位三翼协同 + 0合约纯现货 + SOL现金盾'},
          reason:!trendAdmitted?`[组合·${sleeveLabel}] 趋势转弱防守空仓`:(!ev.positiveEv?`[${spec.shortLabel}] Feynman-Kac 期望未达正EV门禁 (NetEV ${ev.netEvDailyPct.toFixed(2)}%/d, Fee ${ev.feeDailyPct.toFixed(2)}%/d <= LVR ${ev.lvrDailyPct.toFixed(2)}%/d + 摩擦 ${ev.rebCostDailyPct.toFixed(2)}%/d)，默认 NO_LP 持有纯 SOL`:`[组合·${sleeveLabel}] 0税纯SOL [${loBin}~${hiBin}] (NetEV +${ev.netEvDailyPct.toFixed(2)}%/d)`)
        };
      }
      if(!isCoreTier){
        return {
          admitted:false,regime:'NON_VETERAN_FOR_CORE',shape:'curve',singleSidedSol:false,sleeveRole:'CORE_ARB',sleeveLabel:'盘整正EV核',
          zeroSwapSkew:true,volumeDecayExit:false,dynamicFeeHarvest:false,maxTtlMs:0,
          volatilityPct,vr4,kappa1h,efficiency,netTrendPct:netTrend*100,
          reason:`[组合·盘整正EV核] 仅准入 COINTEGRATED_MAJOR 或 MEME_VETERAN 资产 (当前 ${assetTier})`
        };
      }
      const coreHalf=volBaseHalf;
      const ev=computeExpectedNetEvDaily({cand,market,halfWidthBins:coreHalf,volatilityPct,vr4,kappa1h,allocSol:4.8,isSingleSidedSol:false});
      const coreShape=engShape&&['spot','curve','bid_ask','hybrid'].includes(engShape)?engShape:'curve';
      const trendAdmitted=regime!=='DOWNTREND_DEFENSIVE'&&netTrend > -0.04&&(vr4<=1.12||efficiency<=0.48),admitted=trendAdmitted&&ev.positiveEv;
      const outRegime=!trendAdmitted?regime:(!ev.positiveEv?'NO_LP_NEGATIVE_EV':regime);
      return {
        admitted,regime:outRegime,shape:coreShape,singleSidedSol:false,sleeveRole:'CORE_ARB',sleeveLabel:'盘整正EV核',
        zeroSwapSkew:true,volumeDecayExit:false,dynamicFeeHarvest:false,maxTtlMs:0,
        lowerBinId:market.activeId-coreHalf,upperBinId:market.activeId+coreHalf,volatilityPct,vr4,kappa1h,efficiency,netTrendPct:netTrend*100,evMetrics:ev,
        expectedFee4hSol:((liveYieldPct/100)/6)*4.8*2.1,cvar95Sol:Math.max(0.004,(volatilityPct/100)*0.9*4.8),utilitySol:engSel?.utility??0.03,
        layers:{l1Depth:`[组合·盘整正EV核] #${market.activeId} (${market.binStep}bps) · 买盘深度 ${exitSolDepth.toFixed(1)} SOL`,l2Regime:`${outRegime} · VR(4)=${vr4.toFixed(2)} κ=${kappa1h.toFixed(2)} · 趋势 ${(netTrend*100).toFixed(2)}%`,l3Budget:`盘整正EV核 (${assetTier}) · 0合约纯现货零Swap偏斜`,l4Forecast:`聚拢 ±${coreHalf}格 · NetEV ${ev.netEvDailyPct>=0?'+':''}${ev.netEvDailyPct.toFixed(2)}%/d (Fee ${ev.feeDailyPct.toFixed(2)} vs LVR+Fric ${(ev.lvrDailyPct+ev.rebCostDailyPct).toFixed(2)})`,l5Utility:`${coreShape.toUpperCase()} [±${coreHalf}格] · 零滑点Ask/Bid切换 + SOL止损 ${spec.stopLossPct}%`,l6Ledger:'纯SOL本位零滑点偏斜 + 严禁低费强平磨损 + SOL现金盾'},
        reason:!trendAdmitted?'[组合·盘整正EV核] 非盘整或趋势偏弱观望':(!ev.positiveEv?`[${spec.shortLabel}] Feynman-Kac 期望未达正EV门禁 (NetEV ${ev.netEvDailyPct.toFixed(2)}%/d, Fee ${ev.feeDailyPct.toFixed(2)}%/d <= LVR ${ev.lvrDailyPct.toFixed(2)}%/d + 摩擦 ${ev.rebCostDailyPct.toFixed(2)}%/d)，默认 NO_LP 持有纯 SOL`:`[组合·盘整正EV核] ${coreShape.toUpperCase()} [±${coreHalf}格] (NetEV +${ev.netEvDailyPct.toFixed(2)}%/d)`)
      };
    }
    if(spec.singleSidedSol){
      const fallbackLadder=Math.max(4,Math.min(16,Math.round(480/Math.max(10,market.binStep))));
      const slotCapital=spec.initialVaultSol/spec.maxConcurrentBots;
      const optSingle=optimizeFeynmanKacWidth({cand,market,volatilityPct,vr4,kappa1h,allocSol:slotCapital,isSingleSidedSol:true,askRecovery:enableAskRecovery,dynamicFeeHarvest:effDynHarvest,minBins:4,maxBins:market.binStep<=10?28:18,fallbackBins:fallbackLadder});
      const ladderBins=optSingle.bestBins,ev=optSingle.ev;
      const loBin=market.activeId-ladderBins,hiBin=market.activeId-1;
      const singleSolShape=enableAskRecovery?'bid_ask':'spot';
      const expectedFee4h=((liveYieldPct/100)/24)*4*slotCapital*1.35,cvar95Loss=Math.max(0.004,(volatilityPct/100)*0.85*slotCapital);
      const trendAdmitted=regime!=='DOWNTREND_DEFENSIVE',admitted=trendAdmitted&&(!spec.controlGroupFrozen?ev.positiveEv:true);
      const outRegime=!trendAdmitted?regime:(!admitted?'NO_LP_NEGATIVE_EV':regime);
      return {
        admitted,regime:outRegime,shape:singleSolShape,singleSidedSol:true,
        zeroSwapSkew:Boolean(spec.zeroSwapSkew),volumeDecayExit:Boolean(spec.volumeDecayExit),dynamicFeeHarvest:effDynHarvest,maxTtlMs:Number(spec.maxTtlMs)||0,
        lowerBinId:loBin,upperBinId:hiBin,volatilityPct,vr4,kappa1h,efficiency,netTrendPct:netTrend*100,evMetrics:ev,
        expectedFee4hSol:expectedFee4h,cvar95Sol:cvar95Loss,utilitySol:engSel?.utility??(expectedFee4h-0.3*cvar95Loss),
        layers:{l1Depth:`[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,l2Regime:`${outRegime} · VR(4)=${vr4.toFixed(2)} · ${effDynHarvest?`波动费 +${varFeeBps.toFixed(1)}bps`:`日化 ${liveYieldPct.toFixed(2)}%/日`} · 趋势 ${(netTrend*100).toFixed(2)}%`,l3Budget:`100%纯SOL单边挂单 · 0山寨买币敞口 · 0进场换汇税 · 0合约对冲 (${assetTier})`,l4Forecast:`Feynman-Kac NetEV ${ev.netEvDailyPct>=0?'+':''}${ev.netEvDailyPct.toFixed(2)}%/d · Fee ${ev.feeDailyPct.toFixed(2)}%/d vs LVR+Fric ${(ev.lvrDailyPct+ev.rebCostDailyPct).toFixed(2)}%/d · ${ladderBins}格`,l5Utility:`${singleSolShape==='spot'?'均匀阶梯 SPOT':'倒金字塔 BID_ASK'} [${loBin}~${hiBin}] · 纯SOL止损 ${spec.stopLossPct}%`,l6Ledger:effDynHarvest?'纯SOL单边捕动态波动费窗口 + 费率回落即撤':(assetTier==='COINTEGRATED_MAJOR'?'纯SOL单边协整盘整Maker收息':'纯SOL波峰接针 + 缩量即撤 + 60m硬TTL')},
        reason:!trendAdmitted?`[${spec.shortLabel}] 趋势单边走弱 (${(netTrend*100).toFixed(1)}%)，观望不接飞刀`:(!admitted?`[${spec.shortLabel}] Feynman-Kac 数学期望为负 (NetEV ${ev.netEvDailyPct.toFixed(2)}%/d, Fee ${ev.feeDailyPct.toFixed(2)}%/d <= LVR ${ev.lvrDailyPct.toFixed(2)}%/d + 摩擦 ${ev.rebCostDailyPct.toFixed(2)}%/d)，默认 NO_LP 持有纯 SOL`:`[${spec.shortLabel}] 100%纯SOL阶梯挂单 [${loBin}~${hiBin}] (0开门税 · NetEV +${ev.netEvDailyPct.toFixed(2)}%/d)`)
      };
    }
    const slotCapital=spec.initialVaultSol/spec.maxConcurrentBots,cb=spec.id==='conservative'?0.85:1.0;
    const ev=computeExpectedNetEvDaily({cand,market,halfWidthBins:halfWidth,volatilityPct,vr4,kappa1h,allocSol:slotCapital,isSingleSidedSol:false});
    const expectedFee4h=((cand.feeTvl24hPct/100)/24)*4*slotCapital*cb,cvar95Loss=Math.max(0.005,(volatilityPct/100)*1.4*slotCapital);
    const trendAdmitted=(regime!=='DOWNTREND_DEFENSIVE'||spec.allowDowntrend)&&(spec.controlGroupFrozen||vr4<=1.12||efficiency<=0.48),admitted=trendAdmitted&&(spec.controlGroupFrozen||ev.positiveEv);
    const outRegime=!trendAdmitted?regime:(!admitted?'NO_LP_NEGATIVE_EV':regime);
    return {
      admitted,regime:outRegime,shape,
      zeroSwapSkew:Boolean(spec.zeroSwapSkew),volumeDecayExit:Boolean(spec.volumeDecayExit),dynamicFeeHarvest:Boolean(spec.dynamicFeeHarvest),maxTtlMs:Number(spec.maxTtlMs)||0,
      lowerBinId:market.activeId-halfWidth,upperBinId:market.activeId+halfWidth,volatilityPct,vr4,kappa1h,efficiency,netTrendPct:netTrend*100,evMetrics:ev,
      expectedFee4hSol:expectedFee4h,cvar95Sol:cvar95Loss,utilitySol:engSel?.utility??(expectedFee4h-0.35*cvar95Loss),
      layers:{l1Depth:`[${spec.shortLabel}] Active #${market.activeId} (${market.binStep}bps) · 退出深度 ${exitSolDepth.toFixed(2)} SOL`,l2Regime:`${outRegime} · VR(4)=${vr4.toFixed(2)} · ${isVolTargeted?`最优定宽 W*=${(halfWidth*(market.binStep/100)).toFixed(2)}%`:'宽幅被动对照'} · 趋势 ${(netTrend*100).toFixed(2)}%`,l3Budget:`分级配额 (${assetTier}) · 0合约纯现货 · 冲击阈值 ≤${spec.maxEntryImpactBps}bps`,l4Forecast:`Feynman-Kac NetEV ${ev.netEvDailyPct>=0?'+':''}${ev.netEvDailyPct.toFixed(2)}%/d · Fee ${ev.feeDailyPct.toFixed(2)}%/d vs LVR+Fric ${(ev.lvrDailyPct+ev.rebCostDailyPct).toFixed(2)}%/d`,l5Utility:`胜出形态 ${shape.toUpperCase()} [±${halfWidth}格] · ${spec.zeroSwapSkew?'零滑点库存偏斜':'被动对照'} · 止损 ${spec.stopLossPct}%`,l6Ledger:'纯SOL本位 Q64 恒定和分仓 + 主网BinArray真实稀释计费 + 0.0574 SOL 租金闭环'},
      reason:!trendAdmitted?`[${spec.shortLabel}] 单边趋势或非盘整 (${(netTrend*100).toFixed(1)}%, VR4=${vr4.toFixed(2)})，M02 门禁防御空仓`:(!admitted?`[${spec.shortLabel}] Feynman-Kac 数学期望为负 (NetEV ${ev.netEvDailyPct.toFixed(2)}%/d, Fee ${ev.feeDailyPct.toFixed(2)}%/d <= LVR ${ev.lvrDailyPct.toFixed(2)}%/d + 摩擦 ${ev.rebCostDailyPct.toFixed(2)}%/d)，默认 NO_LP 持有纯 SOL`:`[${spec.shortLabel}] 准入通过 [${outRegime}] · ${shape.toUpperCase()} [±${halfWidth}格] (NetEV +${ev.netEvDailyPct.toFixed(2)}%/d)`)
    };
  }

  async function scanGlobalPools(force=false){
    while(scanInFlight){
      if(force&&activeScanPromise){
        try{await activeScanPromise;}catch{}
      }else{
        return activeScanPromise;
      }
    }
    if(!force&&!pendingForceRescan&&Date.now()-lastGlobalScanAt<40000&&radarPools.length>0)return;
    scanInFlight=true;const t0=Date.now();
    const runScan=(async()=>{
    try{
      let rawItems=[];
      if(enableNetworkRpc){
        const urls=[
          `${METEORA_API_BASE}/pools?page=1&page_size=100&sort_by=fee_24h:desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=100&query=${WSOL_MINT}&sort_by=volume_24h:desc`,
          `${METEORA_API_BASE}/pools?page=1&page_size=100&query=${WSOL_MINT}&sort_by=fee_30m:desc&filter_by=tvl%3E%3D5000`,
          `${METEORA_API_BASE}/pools?page=1&page_size=100&query=${WSOL_MINT}&sort_by=fee_tvl_ratio_30m:desc&filter_by=tvl%3E%3D5000`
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
        rawItems=(await listLocalPools()).filter(lp=>!lp.symbolY||lp.symbolY==='SOL').map(lp=>({address:lp.pool,token_x:{address:lp.mintX||'11111111111111111111111111111111',symbol:lp.symbolX||lp.pool.slice(0,4),decimals:6,holders:lp.holders??6000,market_cap:lp.marketCap??6000000},token_y:{address:WSOL_MINT,symbol:'SOL',decimals:9},tvl:lp.tvlUsd||55000,volume:{'24h':lp.volume24hUsd||180000},fees:{'24h':lp.fees24hUsd||620},bin_step:lp.binStep||50,dynamic_fee_pct:(lp.dynamicFeeBps||50)/100,current_price:lp.activePrice||0.001}));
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
        const pulseAccel=qualRow.pulseAccel??(bal.fees24h>0&&fees30m>0?(fees30m*48)/bal.fees24h:1.0);
        masterScored.push({...qualRow,score:Math.max(qualRow.score||0,...Object.values(scoresByStrategy)),holders:item.token_x?.holders??null,marketCap:item.token_x?.market_cap??null,pulseDailyYieldPct,pulseAccel,fees30m:qualRow.fees30m??fees30m,baseFeePct:qualRow.baseFeePct??0,varFeePct:qualRow.varFeePct??0,scoresByStrategy,stage:anyQual?'QUALIFIED':bal.stage});
      }
      masterScored.sort((a,b)=>b.score-a.score);
      const scoredByPool=new Map(masterScored.map(p=>[p.pool,p]));
      for(const s of STRATEGY_SPECS){
        for(const b of strategyVaults.get(s.id).activeBots.values()){
          if(!b.mintX){const sp=scoredByPool.get(b.pool);if(sp?.mintX)b.mintX=sp.mintX;}
          if(!b.mintY)b.mintY=WSOL_MINT;
        }
      }
      const prevMap=new Map(radarPools.map(p=>[p.pool,p]));
      const activePoolsSet=new Set();
      for(const s of STRATEGY_SPECS)for(const p of strategyVaults.get(s.id).activeBots.keys())activePoolsSet.add(p);
      const picked=new Map();
      for(const p of masterScored)if(activePoolsSet.has(p.pool)&&picked.size<45)picked.set(p.pool,p);
      let majAdded=0;for(const p of masterScored)if(p.assetTier==='COINTEGRATED_MAJOR'&&p.stage==='QUALIFIED'&&!picked.has(p.pool)&&majAdded<10&&picked.size<45){picked.set(p.pool,p);majAdded++;}
      let vetAdded=0;for(const p of masterScored)if(p.assetTier==='MEME_VETERAN'&&p.stage==='QUALIFIED'&&!picked.has(p.pool)&&vetAdded<12&&picked.size<45){picked.set(p.pool,p);vetAdded++;}
      let freshAdded=0;for(const p of masterScored)if(p.assetTier==='MEME_FRESH'&&p.stage==='QUALIFIED'&&!picked.has(p.pool)&&freshAdded<12&&picked.size<45){picked.set(p.pool,p);freshAdded++;}
      for(const p of masterScored){if(picked.size>=45)break;if(!picked.has(p.pool))picked.set(p.pool,p);}
      radarPools=[...picked.values()].sort((a,b)=>b.score-a.score).map(p=>{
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
    }finally{scanInFlight=false;activeScanPromise=null;}
    })();
    activeScanPromise=runScan;
    return runScan;
  }

  function markBotToMarket(vault,bot,market){
    if(!market)return;
    if(bot.lastSlot!=null&&Number.isFinite(bot.lastSlot)&&(!Number.isFinite(market.slot)||market.slot<bot.lastSlot))return;
    if(!bot.mintX&&market.mintX)bot.mintX=market.mintX;
    if(!bot.mintY&&market.mintY)bot.mintY=market.mintY;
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
      if(mb&&extSupply===0n&&botLiqQ64>0n){
        b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
        b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
        b.lastExtSupplyRaw='0';
      }else if(mb&&extSupply>0n&&botLiqQ64>0n){
        const prevExtSupply=BigInt(b.lastExtSupplyRaw||'0');
        if(prevExtSupply===0n&&b.lastExtSupplyRaw==='0'){
          b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
          b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
          b.lastExtSupplyRaw=extSupply.toString();
        }else{
          const effExtSupply=prevExtSupply>0n&&prevExtSupply<extSupply?prevExtSupply:extSupply;
          const dGx=BigInt(mb.feeXPerTokenRaw)-BigInt(b.checkpointFeeXRaw||mb.feeXPerTokenRaw);
          const dGy=BigInt(mb.feeYPerTokenRaw)-BigInt(b.checkpointFeeYRaw||mb.feeYPerTokenRaw);
          const num=botShare>0n?botShare:botLiqQ64,den=botShare>0n?(effExtSupply+botShare):(extValQ64>0n?extValQ64+botLiqQ64:0n);
          const binValSol=(b.currentY||0)+(b.currentX||0)*market.activePrice;
          const maxTickFeeSol=Math.max(0.05*Math.max(0.01,binValSol),0.005);
          if(dGx>0n&&den>0n){
            const rawFx=(effExtSupply*dGx*num)/(den<<128n),addFx=rawToHuman(rawFx,market.decimalsX);
            if(rawFx>0n&&addFx>0){
              const rawFeeSol=addFx*market.activePrice,addFeeSol=Math.min(rawFeeSol,maxTickFeeSol);
              const cappedFx=rawFeeSol>0?addFx*(addFeeSol/rawFeeSol):0;
              bot.accruedFeeX+=cappedFx;bot.earnedFeesSol=(bot.earnedFeesSol||0)+addFeeSol;vault.totalFeesEarnedSol+=addFeeSol;
              b.checkpointFeeXRaw=mb.feeXPerTokenRaw;
            }
          }
          if(dGy>0n&&den>0n){
            const rawFy=(effExtSupply*dGy*num)/(den<<128n),addFy=rawToHuman(rawFy,market.decimalsY);
            if(rawFy>0n&&addFy>0){
              const addFeeSol=Math.min(addFy,maxTickFeeSol);
              bot.accruedFeeY+=addFeeSol;bot.earnedFeesSol=(bot.earnedFeesSol||0)+addFeeSol;vault.totalFeesEarnedSol+=addFeeSol;
              b.checkpointFeeYRaw=mb.feeYPerTokenRaw;
            }
          }
          b.lastExtSupplyRaw=extSupply.toString();
        }
      }
      const nowSide=b.binId<market.activeId?'BID':b.binId>market.activeId?'ASK':'ACTIVE';
      if(b.lastActiveSide&&b.lastActiveSide!==nowSide){
        const crossed=(prevActiveId<b.binId&&market.activeId>b.binId)||(prevActiveId>b.binId&&market.activeId<b.binId);
        if(extSupply===0n&&crossed&&botLiqQ64>0n)fidelityMetrics.emptyBinCrossingsIgnored=(fidelityMetrics.emptyBinCrossingsIgnored||0)+1;
        bot.passiveFillCount++;
      }
      b.lastActiveSide=nowSide;curX+=b.currentX;curY+=b.currentY;
    }
    const prevSlot=bot.lastSlot;
    const isAskLadder=Boolean(bot.singleSidedSol&&bot.askRecoveryMode);
    const nowInRange=bot.singleSidedSol?(isAskLadder?market.activeId>=bot.lowerBinId-3&&market.activeId<=bot.upperBinId:market.activeId>=bot.lowerBinId&&market.activeId<=bot.upperBinId+3):(market.activeId>=bot.lowerBinId&&market.activeId<=bot.upperBinId);
    if(nowInRange){bot.outOfRangeSince=null;bot.economicHoldCount=0;}else if(!bot.outOfRangeSince)bot.outOfRangeSince=Date.now();
    Object.assign(bot,{currentX:curX,currentY:curY,inRange:nowInRange,lastSlot:market.slot,currentPrice:market.activePrice,activeId:market.activeId,exitDepthSol:marketExitDepthSol(market),dynamicFeeBps:market.feeParams.totalFeeBps});

    const feeValSol=bot.accruedFeeX*market.activePrice+bot.accruedFeeY;
    const carryValSol=(bot.carryoverX||0)*market.activePrice+(bot.carryoverY||0);
    const liqOnlyValSol=curX*market.activePrice+curY;
    bot.unclaimedFeeMarkToMarketSol=feeValSol;
    bot.unclaimedFeeSol=Number.isFinite(bot.earnedFeesSol)?bot.earnedFeesSol:0;

    let estExitCostSol=EST_CLOSE_GAS_SOL,baseExitCostSol=EST_CLOSE_GAS_SOL;
    const totalTokenX=curX+bot.accruedFeeX+(bot.carryoverX||0);
    if(totalTokenX>0&&market.activePrice>0){
      const idealSol=totalTokenX*market.activePrice,sq=quoteSpotSwap(market,{side:'SELL',amountIn:totalTokenX,slippageBps:200});
      const severePartialFill=Boolean(sq.feasible&&sq.partialFill&&(Number(sq.unfilledIn)||0)>totalTokenX*0.10);
      if(sq.feasible&&sq.amountOut>0&&!severePartialFill){
        bot.infeasibleExitTicks=0;
        const swapExitCostSol=Math.max(0,idealSol-sq.amountOut);
        estExitCostSol+=swapExitCostSol+EST_SWAP_GAS_SOL;
        const transientVarFeeSol=Math.max(0,((Number(market.feeParams?.variableFeeBps)||0)/10000)*sq.amountInUsed*market.activePrice);
        baseExitCostSol+=Math.max(0,swapExitCostSol-transientVarFeeSol)+EST_SWAP_GAS_SOL;
      }else{
        if(market.slot!==prevSlot)bot.infeasibleExitTicks=(bot.infeasibleExitTicks||0)+1;
        if(bot.infeasibleExitTicks<3){
          const baseHaircut=Math.min(idealSol*0.25,idealSol*((Number(market.feeParams?.baseFeeBps)||market.binStep||50)+500)/10000);
          const estHaircut=bot.infeasibleExitTicks<=1?baseHaircut:Math.min(idealSol*0.60,Math.max(idealSol*0.40,baseHaircut*2));
          estExitCostSol+=estHaircut+EST_SWAP_GAS_SOL;
          baseExitCostSol+=idealSol*((Number(market.feeParams?.baseFeeBps)||0)/10000)+EST_SWAP_GAS_SOL;
        }else{
          estExitCostSol+=idealSol+EST_SWAP_GAS_SOL;
          baseExitCostSol=estExitCostSol;
        }
      }
    }else bot.infeasibleExitTicks=0;
    bot.estExitCostSol=estExitCostSol;
    bot.currentValueSol=Math.max(0,liqOnlyValSol+feeValSol+carryValSol+(bot.lockedRentSol||0)-estExitCostSol);
    bot.solRatioPct=(curY/Math.max(1e-9,liqOnlyValSol))*100;
    bot.pnlSol=bot.currentValueSol-bot.allocatedSol;
    bot.pnlPct=(bot.pnlSol/bot.allocatedSol)*100;
    bot.peakPnlPct=Math.max(bot.peakPnlPct??bot.pnlPct,bot.pnlPct);
    const cb=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
    const slValueSol=Math.max(0,liqOnlyValSol+feeValSol+carryValSol+(bot.lockedRentSol||0)-baseExitCostSol);
    const slPnlSol=slValueSol-bot.allocatedSol;
    bot.riskPnlPct=cb>0?(((bot.cumulativeRealizedSol||0)+slPnlSol)/cb)*100:(slPnlSol/bot.allocatedSol)*100;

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
    let sq=null;
    if(totalToken>0){
      sq=quoteSpotSwap(market,{side:'SELL',amountIn:totalToken,slippageBps:200});
      if(sq.feasible&&sq.amountOut>sq.xray.estimatedNetworkFeeSol){
        exitSlippageSol=Math.max(0,sq.amountInUsed*market.activePrice-sq.amountOut);
        vault.totalSwapSlippageSol+=exitSlippageSol;
        recoveredSol+=sq.amountOut-sq.xray.estimatedNetworkFeeSol;
        vault.totalGasSimulatedSol+=sq.xray.estimatedNetworkFeeSol;
        strandedTokenX=Math.max(0,sq.unfilledIn||0);
        recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:'AUTO_SELL_SWEEP',summary:`[${spec.shortLabel}·平仓换回SOL] ${pairLabel} · 真实扫Bid盘收回 ${sq.amountOut.toFixed(4)} SOL (冲击 ${sq.priceImpactBps.toFixed(0)}bps)`,xray:sq.xray});
      }else strandedTokenX=totalToken;
    }
    const markPx=market.activePrice>0?market.activePrice:(bot.currentPrice||0);
    const strandedValueSol=strandedTokenX*markPx;
    const isSubGasNonCrunch=Boolean(sq?.feasible&&!sq.partialFill&&sq.amountOut<=Math.max(EST_SWAP_GAS_SOL,sq.xray?.estimatedNetworkFeeSol||0));
    if(strandedTokenX>0&&markPx>0&&(strandedValueSol<=1e-5||(isSubGasNonCrunch&&strandedValueSol<=EST_SWAP_GAS_SOL*1.1)))strandedTokenX=0;
    if(strandedTokenX>0)logger?.logEvent('EXIT_LIQUIDITY_CRUNCH',{strategyId:spec.id,pool:bot.pool,pair:pairLabel,strandedTokenX});
    let strandedMarkSol=0;
    if(strandedTokenX>1e-12&&markPx>0){
      strandedMarkSol=strandedTokenX*markPx;
      const prevEntry=vault.strandedInventory.get(bot.pool);
      const nextAmt=(prevEntry?.amountX||0)+strandedTokenX;
      const nextCost=(prevEntry?.costBasisSol||0)+strandedMarkSol;
      vault.strandedInventory.set(bot.pool,{
        pool:bot.pool,mintX:bot.mintX||market.mintX||prevEntry?.mintX||'',mintY:bot.mintY||market.mintY||WSOL_MINT,
        symbolX:bot.symbolX||prevEntry?.symbolX||bot.pool.slice(0,4),decimalsX:Number.isFinite(market.decimalsX)?market.decimalsX:(prevEntry?.decimalsX??6),
        amountX:nextAmt,costBasisSol:nextCost,lastPrice:markPx,lastSlot:market.slot,currentValueSol:nextAmt*markPx
      });
    }
    const netCashDelta=Math.max(-vault.cashSol,recoveredSol),realized=netCashDelta+strandedMarkSol-bot.allocatedSol;
    vault.cashSol+=netCashDelta;vault.realizedPnlSol+=realized;vault.activeBots.delete(bot.pool);
    recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool:bot.pool,pair:pairLabel,type:isRebalance?'AUTO_REBALANCE_EXIT':'AUTO_LP_EXIT',summary:`[${spec.shortLabel}·${isRebalance?'移仓撤单':'平仓结算'}] ${pairLabel} · 收回 ${Math.max(0,netCashDelta).toFixed(4)} SOL (${realized>=0?'+':''}${realized.toFixed(4)} SOL)`,xray:closeXray});
    pushClosedHistory(vault,spec,bot,Math.max(0,netCashDelta),realized,reasonLabel,strandedTokenX,exitSlippageSol);
    pushThought(isRebalance?'EXEC':'RISK',`${spec.shortLabel}·${isRebalance?'动态移仓':'自动撤池'}`,pairLabel,`${reasonLabel} → 结转 ${Math.max(0,netCashDelta).toFixed(4)} SOL (${realized>=0?'+':''}${realized.toFixed(4)} SOL)${strandedTokenX>1e-12?` · 暂留滞留代币 ${strandedTokenX.toFixed(2)} ${bot.symbolX}`:''}`);
    return Math.max(0,netCashDelta);
  }

  function autonomousRebalanceBot(spec,vault,bot,cand,market,admission,reasonLabel,consecutiveUpTrails=0){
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
    const lpQ=quoteLpDeposit(market,{lowerBinId:admission.lowerBinId,upperBinId:admission.upperBinId,shape:admission.shape,solAmount:Math.max(0,availSolY-reserveForRentAndOpenGas-0.00004),tokenAmount:availTokenX,autoBalance:true,slippageBps:150,maxBinSharePct:MAX_BIN_SHARE_PCT});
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

    if(enableEconomicRebalanceGate&&!spec.controlGroupFrozen&&!bot.askRecoveryMode){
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
      pool:cand.pool,mintX:market.mintX||cand.mintX||bot.mintX,mintY:market.mintY||WSOL_MINT,symbolX:cand.symbolX,symbolY:'SOL',assetTier:cand.assetTier||bot.assetTier||'MEME_FRESH',
      binStep:market.binStep,openedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),outOfRangeSince:null,
      rebalanceCount:nextReb,consecutiveUpTrails,passiveFillCount:0,shape:lpQ.shape,regime:admission.regime,layers:admission.layers,
      lowerBinId:lpQ.lowerBinId,upperBinId:lpQ.upperBinId,binCount:lpQ.binCount,allocatedSol:newAllocatedSol,
      costBasisSol:origCostBasis,cumulativeRealizedSol:(bot.cumulativeRealizedSol||0)+realized,
      lockedRentSol:POSITION_RENT_SOL,singleSidedSol:Boolean(admission.singleSidedSol??spec.singleSidedSol),
      zeroSwapSkew:Boolean(bot.zeroSwapSkew??spec.zeroSwapSkew),volumeDecayExit:Boolean(bot.volumeDecayExit),dynamicFeeHarvest:Boolean(bot.dynamicFeeHarvest),maxTtlMs:Number(bot.maxTtlMs)||0,
      entryFlow30mUsd:bot.entryFlow30mUsd||0,peakFlow30mUsd:bot.peakFlow30mUsd||0,peakObsFlowSol:bot.peakObsFlowSol||0,
      sleeveRole:bot.sleeveRole||null,sleeveLabel:bot.sleeveLabel||null,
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
    const lpQ=quoteLpDeposit(market,{lowerBinId:loBin,upperBinId:hiBin,shape:'spot',solAmount:0,tokenAmount:availX,autoBalance:false,slippageBps:100,maxBinSharePct:MAX_BIN_SHARE_PCT});
    if(!lpQ.feasible)return false;
    const dustX=Math.max(0,availX-lpQ.deployedX);
    if(dustX>availX*0.35)return false;
    const openGas=lpQ.xray.estimatedNetworkFeeSol,netCashDelta=availY-POSITION_RENT_SOL-openGas;
    if(vault.cashSol+netCashDelta<0.02)return false;
    const newAllocatedSol=lpQ.deployedValueQuote+dustX*market.activePrice+POSITION_RENT_SOL;
    const effectiveRecoveredSol=netCashDelta+newAllocatedSol,realized=effectiveRecoveredSol-bot.allocatedSol,nextReb=(bot.rebalanceCount||0)+1;
    vault.cashSol+=netCashDelta;vault.realizedPnlSol+=realized;vault.totalRebalances++;vault.totalGasSimulatedSol+=closeGas+openGas;vault.activeBots.delete(bot.pool);
    pushClosedHistory(vault,spec,bot,effectiveRecoveredSol,realized,`${reasonLabel}（转挂零滑点Ask反抽卖墙）`);
    const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol,nextCumRealized=(bot.cumulativeRealizedSol||0)+realized;
    const newBot={
      ...bot,id:`bot-${spec.id.slice(0,3)}-${randomUUID().slice(0,6)}`,mintX:market.mintX||cand.mintX||bot.mintX,mintY:market.mintY||WSOL_MINT,openedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),
      outOfRangeSince:null,rebalanceCount:nextReb,consecutiveUpTrails:0,passiveFillCount:0,shape:'spot',askRecoveryMode:true,singleSidedSol:true,
      zeroSwapSkew:Boolean(bot.zeroSwapSkew??spec.zeroSwapSkew),volumeDecayExit:Boolean(bot.volumeDecayExit),dynamicFeeHarvest:Boolean(bot.dynamicFeeHarvest),maxTtlMs:Number(bot.maxTtlMs)||0,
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

  function autonomousOpenBot(spec,vault,cand,market,admission,allocationSol,prevRebalanceCount=0,{consecutiveUpTrails=0,prevCostBasisSol=null,prevCumulativeRealizedSol=0,prevOpenedAt=null,prevPeakFlow30mUsd=0,prevPeakObsFlowSol=0}={}){
    if(!isFreshForTrading(market)||market.mintY!==WSOL_MINT||market.mintX===WSOL_MINT)return false;
    if(market.hasTransferHookX||market.isNonTransferableX||market.hasPermanentDelegateX||market.hasFreezeAuthorityX||(Number(market.transferFeeBpsX)||0)>100){
      logThrottledReject('TOKEN_2022_EXTENSION_BLOCKED',`t22:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,transferFeeBpsX:market.transferFeeBpsX||0,hasTransferHookX:Boolean(market.hasTransferHookX),hasPermanentDelegateX:Boolean(market.hasPermanentDelegateX),hasFreezeAuthorityX:Boolean(market.hasFreezeAuthorityX)});
      return false;
    }
    const isSingleSidedSol=Boolean(spec.singleSidedSol||admission.singleSidedSol),pairLabel=`${cand.symbolX}/SOL`;
    const isDynHarvest=Boolean(spec.dynamicFeeHarvest||admission.dynamicFeeHarvest);
    const baseFeeBpsNow=Number(market.feeParams?.baseFeeBps)||0;
    if(isDynHarvest&&baseFeeBpsNow>120){
      logThrottledReject('POOL_BASE_FEE_TOO_HIGH',`bfee:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,baseFeeBps:baseFeeBpsNow,limitBps:120});
      return false;
    }
    const poolDepthSol=Math.max(0.5,market.totalPoolY+market.totalPoolX*market.activePrice);
    const impactBins=Math.max(1,Math.ceil(spec.maxEntryImpactBps/Math.max(4,market.binStep)));
    let nearSideSol=0;
    for(let k=0;k<=impactBins;k++){const b=market.binMap.get(market.activeId+k);if(b)nearSideSol+=b.xHuman*b.price;}
    const maxByImpactSol=!isSingleSidedSol&&nearSideSol>0?Math.max(0.22,nearSideSol*1.45+POSITION_RENT_SOL):allocationSol;
    const totalBudgetSol=Math.min(allocationSol,Math.max(0.25,poolDepthSol*MAX_POOL_DEPTH_SHARE),maxByImpactSol),netDepositSol=totalBudgetSol-POSITION_RENT_SOL;
    if(totalBudgetSol>vault.cashSol-0.04||netDepositSol<0.15)return false;
    const lpQ=quoteLpDeposit(market,{lowerBinId:admission.lowerBinId,upperBinId:admission.upperBinId,shape:admission.shape,solAmount:netDepositSol,tokenAmount:0,autoBalance:!isSingleSidedSol,slippageBps:100,maxBinSharePct:MAX_BIN_SHARE_PCT});
    if(!lpQ.feasible||lpQ.deployedValueQuote<0.15)return false;
    const exitSolDepthNow=marketExitDepthSol(market),stopLossBps=Math.abs(Number(spec.stopLossPct)||5)*100;
    const poolFeeBpsNow=Number(market.feeParams?.totalFeeBps)||0;
    if(isSingleSidedSol&&market.activePrice>0){
      const exitProbe=quoteSpotSwap(market,{side:'SELL',amountIn:lpQ.deployedValueQuote/market.activePrice,slippageBps:200});
      const probeOk=exitProbe.feasible&&!exitProbe.partialFill&&!((exitProbe.unfilledIn||0)>1e-6);
      const probeImpact=probeOk?exitProbe.priceImpactBps:9999;
      const probeTotalCostBps=probeOk?(isDynHarvest?(baseFeeBpsNow+probeImpact):(Number(exitProbe.totalExecutionCostBps)||poolFeeBpsNow+probeImpact)):9999;
      const maxExitTotalBps=stopLossBps*0.45;
      if(!spec.controlGroupFrozen&&probeOk&&(probeTotalCostBps>maxExitTotalBps||(isDynHarvest&&poolFeeBpsNow+probeImpact>stopLossBps*0.90))){
        logThrottledReject('POOL_FEE_EXCEEDS_STOP_BUDGET',`fee:${spec.id}:${cand.pool}`,{strategyId:spec.id,pool:cand.pool,pair:pairLabel,totalExitCostBps:Number(probeTotalCostBps.toFixed(1)),poolFeeBps:Number((isDynHarvest?baseFeeBpsNow:poolFeeBpsNow).toFixed(1)),exitImpactBps:Number(probeImpact.toFixed(1)),limitBps:Number(maxExitTotalBps.toFixed(1))});
        return false;
      }
      const stab=recordAndCheckImpactStability(spec,cand.pool,market.slot,probeImpact,exitSolDepthNow);
      if(!probeOk||!stab.ok){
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
      const paybackHours=24,concMult=Math.min(4.5,Math.max(1.3,((cand.tvl||0)>=250000?48:28)/Math.max(4,lpQ.binCount||12)));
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
    const entryFlow30mUsd=Number(cand.fees30m)||0;
    const initObsFlowSol=Number(poolMicroState.get(cand.pool)?.latest?.obsFlowSol)||0;
    const effCostBasis=Number.isFinite(prevCostBasisSol)&&prevCostBasisSol>0?prevCostBasisSol:spentSol;
    const bot={
      id:`bot-${spec.id.slice(0,3)}-${randomUUID().slice(0,6)}`,botKey,strategyId:spec.id,strategyName:spec.name,strategyLabel:spec.shortLabel,strategyAccent:spec.accent,
      pool:cand.pool,mintX:market.mintX||cand.mintX,mintY:market.mintY||WSOL_MINT,symbolX:cand.symbolX,symbolY:'SOL',assetTier:cand.assetTier||'MEME_FRESH',binStep:market.binStep,
      openedAt:Number.isFinite(prevOpenedAt)&&prevOpenedAt>0?prevOpenedAt:Date.now(),openedSlot:market.slot,lastSlot:market.slot,lastRebalanceAt:Date.now(),outOfRangeSince:null,
      rebalanceCount:prevRebalanceCount,consecutiveUpTrails,passiveFillCount:0,shape:lpQ.shape,regime:admission.regime,layers:admission.layers,
      lowerBinId:lpQ.lowerBinId,upperBinId:lpQ.upperBinId,binCount:lpQ.binCount,allocatedSol:spentSol,costBasisSol:effCostBasis,cumulativeRealizedSol:Number(prevCumulativeRealizedSol)||0,
      lockedRentSol:POSITION_RENT_SOL,singleSidedSol:isSingleSidedSol,
      zeroSwapSkew:Boolean(admission.zeroSwapSkew??spec.zeroSwapSkew),
      volumeDecayExit:Boolean(admission.volumeDecayExit??spec.volumeDecayExit),
      dynamicFeeHarvest:isDynHarvest,
      maxTtlMs:Number(admission.maxTtlMs??spec.maxTtlMs)||0,
      entryFlow30mUsd,peakFlow30mUsd:Math.max(entryFlow30mUsd,Number(prevPeakFlow30mUsd)||0),peakObsFlowSol:Math.max(initObsFlowSol,Number(prevPeakObsFlowSol)||0),
      sleeveRole:admission.sleeveRole||null,sleeveLabel:admission.sleeveLabel||null,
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
    pushThought('EXEC',`${spec.shortLabel}·${prevRebalanceCount>0?'移仓完成':'自动入场'}`,pairLabel,`评分 ${bot.poolScore} (${cand.assetTier||'MEME_FRESH'} · ${cand.feeTvl24hPct.toFixed(2)}%/日) → 部署 ${lpQ.shape.toUpperCase()} [${lpQ.lowerBinId}~${lpQ.upperBinId}] (${spentSol.toFixed(2)} SOL，冲击 ${entryImpact.toFixed(0)}bps)`);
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
    if(stepInFlight)return activeTickPromise;
    stepInFlight=true;allocRotation++;tickCandleMemo.clear();
    const runTick=(async()=>{
    const doForce=pendingForceRescan,forceGen=forceRescanGeneration;
    pendingForceRescan=false;
    try{
      const sweepNow=Date.now();
      for(const v of strategyVaults.values())for(const [p,cd] of v.cooldownPools.entries())if(!cd||sweepNow>=cd.untilMs)v.cooldownPools.delete(p);
      if(doForce)lastGlobalScanAt=0;
      await scanGlobalPools(doForce);
      const activePoolSet=new Set(),strandedPoolSet=new Set(),activeRangesByPool=new Map(),exitedThisTick=new Set();
      for(const s of STRATEGY_SPECS){
        const v=strategyVaults.get(s.id);
        for(const [p,b] of v.activeBots.entries()){
          activePoolSet.add(p);
          if(Number.isInteger(b.lowerBinId)&&Number.isInteger(b.upperBinId)){
            const arr=activeRangesByPool.get(p)??[];
            arr.push({lowerBinId:b.lowerBinId,upperBinId:b.upperBinId});
            activeRangesByPool.set(p,arr);
          }
        }
        if(v.strandedInventory)for(const p of v.strandedInventory.keys())strandedPoolSet.add(p);
      }
      const allQualified=radarPools.filter(p=>p.stage==='QUALIFIED');
      const byStratLists=STRATEGY_SPECS.map(s=>allQualified.filter(p=>(p.scoresByStrategy?.[s.id]??0)>=46).sort((a,b)=>{
        if(s.id==='sol_sniper'){
          const va=(a.varFeePct||0)>=0.25?1:0,vb=(b.varFeePct||0)>=0.25?1:0;
          if(va!==vb)return vb-va;
        }
        return (b.scoresByStrategy?.[s.id]??0)-(a.scoresByStrategy?.[s.id]??0);
      }));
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
      const fetchActivePools=new Set([...activePoolSet,...strandedPoolSet]);
      const tickMarkets=new Map();
      if(typeof loadPoolMarketsBatch==='function'){
        const batchSpecs=[
          ...[...fetchActivePools].map(pool=>{
            const ranges=activeRangesByPool.get(pool);
            return ranges?.length?{pool,maxAgeMs:14000,positionRanges:ranges}:{pool,maxAgeMs:14000};
          }),
          ...[...probeAllowSet].filter(p=>!fetchActivePools.has(p)).map(pool=>({pool,maxAgeMs:25000}))
        ];
        if(batchSpecs.length){
          const batchRes=await loadPoolMarketsBatch(batchSpecs,{maxAgeMs:14000,allowNetworkFetch:true});
          fidelityMetrics.rpcBatchCoalescedCalls++;
          for(const [pool,m] of batchRes.entries())if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        }
      }else{
        await mapWithConcurrency(fetchActivePools,rpcConcurrency,async pool=>{
          const m=await loadPoolMarket(pool,{maxAgeMs:14000,allowNetworkFetch:true});
          if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        });
      }

      for(const spec of STRATEGY_SPECS){
        const vault=strategyVaults.get(spec.id);
        for(const [pool,bot] of [...vault.activeBots.entries()]){
          const market=tickMarkets.get(pool);if(!market)continue;
          markBotToMarket(vault,bot,market);
          const cand=radarPools.find(p=>p.pool===pool)||{pool,mintX:bot.mintX||market.mintX,symbolX:bot.symbolX,symbolY:'SOL',assetTier:bot.assetTier,tvl:bot.poolTvlUsd??0,vol24h:bot.poolVol24hUsd??0,feeTvl24hPct:bot.poolFeeTvl24hPct??0,turnover24h:0,score:bot.poolScore,scoresByStrategy:{[spec.id]:bot.poolScore},_fallback:true};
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
          const heldMs=Date.now()-bot.openedAt,heldMin=heldMs/60000;
          const totalResidualX=bot.currentX+(bot.carryoverX||0)+(bot.accruedFeeX||0);
          const residualSolValue=totalResidualX*(market.activePrice||0);
          const pureSol=market.activePrice>0?residualSolValue<=1e-5:totalResidualX<=1e-6;
          const stMicro=poolMicroState.get(pool);
          const obsFlowSol=Number(stMicro?.latest?.obsFlowSol)||0;
          const liveFlow30m=Number(cand.fees30m)||0;
          if(liveFlow30m>(bot.peakFlow30mUsd||0))bot.peakFlow30mUsd=liveFlow30m;
          if(obsFlowSol>(bot.peakObsFlowSol||0))bot.peakObsFlowSol=obsFlowSol;
          if(bot.volumeDecayExit){
            const ttlExit=bot.maxTtlMs>0&&heldMs>=bot.maxTtlMs;
            const peak30=bot.peakFlow30mUsd||0,peakObs=bot.peakObsFlowSol||0;
            const postRestoreReady=!bot.restoredAt||(Date.now()-bot.restoredAt)>=90000;
            const flowWarmReady=Boolean(stMicro?.flowReady&&postRestoreReady);
            const volDecay=heldMin>=8&&((flowWarmReady&&cand._fallback&&obsFlowSol<=0)||(!cand._fallback&&postRestoreReady&&peak30>0&&liveFlow30m<peak30*0.30)||(flowWarmReady&&peakObs>=0.5&&obsFlowSol<peakObs*0.25));
            const bounceLock=pureSol&&(bot.passiveFillCount||0)>=1&&(bot.pnlPct>=1.5||(heldMin>=15&&bot.pnlPct>=0.40));
            if(ttlExit||volDecay||bounceLock){
              const code=ttlExit?'MEME_TTL_EXIT':volDecay?'VOLUME_DECAY_EXIT':'BOUNCE_PROFIT_LOCK';
              const reasonText=ttlExit?`[${code}] 持仓满 ${Math.round(bot.maxTtlMs/60000)}m 硬TTL到期，零恋战撤池结算`:volDecay?`[${code}] 新狗成交量大幅萎缩 (30m $${liveFlow30m.toFixed(1)}/$${peak30.toFixed(1)}, 120s ${obsFlowSol.toFixed(2)}/${peakObs.toFixed(2)} SOL)，缩量即撤`:`[${code}] 纯SOL接针反弹止盈 (+${bot.pnlPct.toFixed(2)}%)，锁利撤池`;
              autonomousCloseBot(spec,vault,bot,market,reasonText,false);
              exitedThisTick.add(`${spec.id}:${pool}`);
              applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,code);
              await persistCheckpointIfDue(true);continue;
            }
          }
          if(bot.dynamicFeeHarvest){
            const baseFeeBps=Number(market.feeParams?.baseFeeBps)||0,varFeeBps=Number(market.feeParams?.variableFeeBps)||0;
            if(heldMin>=5&&varFeeBps<=Math.max(15,baseFeeBps*0.30)&&(pureSol||bot.pnlPct>=0.20||heldMin>=12)){
              autonomousCloseBot(spec,vault,bot,market,`[DYNAMIC_FEE_WINDOW_CLOSED] 动态波动费回落至 ${varFeeBps.toFixed(1)}bps，收割窗口结束撤池`,false);
              exitedThisTick.add(`${spec.id}:${pool}`);
              applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'DYNAMIC_FEE_WINDOW_CLOSED');
              await persistCheckpointIfDue(true);continue;
            }
          }
          if(spec.isPortfolioCombo&&!bot.askRecoveryMode){
            const hourlyFeePct=heldMin>10?((bot.unclaimedFeeSol/bot.allocatedSol)/(heldMin/60))*100:0.1;
            const minFloor=Math.max(0.15,(bot.peakPnlPct||0)*0.25);
            const ratchet=(bot.peakPnlPct||0)>=0.55&&bot.pnlPct>=minFloor&&((!bot.inRange&&bot.pnlPct<=bot.peakPnlPct*0.58)||(bot.singleSidedSol&&pureSol&&bot.pnlPct>=0.32));
            // Never force-liquidate Token X inventory into taker swap slippage on slow 45m fee accrual; rotate ONLY when 100% pureSol!
            const deadRotate=heldMin>=45&&hourlyFeePct<0.025&&pureSol;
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
          if(bot.zeroSwapSkew){
            const binsAbove=market.activeId-bot.upperBinId;
            const effRebMs=bot.binStep<=10?Math.max(spec.rebalanceOutMs,180000):Math.max(spec.rebalanceOutMs,120000);
            const bearishZeroSkew=adm.regime==='DOWNTREND_DEFENSIVE'||adm.regime==='STRESS_DUMP'||adm.regime==='SLOW_BLEED_DEFENSE'||adm.regime==='TOXIC_BID_DEFENSE'||adm.regime==='ENGINE_NO_LP_VETO'||cand._fallback;
            if(bot.askRecoveryMode){
              const askWallCleared=binsAbove>=1&&bot.currentX<=1e-6;
              if(askWallCleared){
                if(adm.admitted&&!cand._fallback){
                  const isTwoSidedTarget=!spec.singleSidedSol&&bot.sleeveRole!=='PULSE_SNIPER'&&bot.sleeveRole!=='ALPHA_BOOST';
                  if(!pureSol&&isTwoSidedTarget){
                    const carryReason=`Ask 反抽卖墙已成交兑回 SOL，原币留存结转 (${totalResidualX.toFixed(2)} ${bot.symbolX}) 并恢复双边做市`;
                    const ok=autonomousRebalanceBot(spec,vault,bot,cand,market,adm,carryReason);
                    if(!ok&&!vault.activeBots.has(pool))exitedThisTick.add(`${spec.id}:${pool}`);
                    await persistCheckpointIfDue(true);
                  }else{
                    let estResidualSol=0;
                    if(!pureSol&&totalResidualX>0&&market.activePrice>0){
                      const sqEst=quoteSpotSwap(market,{side:'SELL',amountIn:totalResidualX,slippageBps:200});
                      if(sqEst.feasible&&sqEst.amountOut>sqEst.xray.estimatedNetworkFeeSol){
                        estResidualSol=sqEst.amountOut-sqEst.xray.estimatedNetworkFeeSol;
                      }
                    }
                    const estRecSol=Math.max(0,(bot.lockedRentSol||0)-EST_CLOSE_GAS_SOL+bot.currentY+bot.accruedFeeY+(bot.carryoverY||0)+estResidualSol);
                    const estReopenSol=Math.min(estRecSol,Math.max(0,(vault.cashSol+estRecSol)-0.0405));
                    if(estReopenSol>=0.35){
                      const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
                      const prevCumRealized=bot.cumulativeRealizedSol||0,prevAlloc=bot.allocatedSol;
                      const closeReason=pureSol
                        ?`Ask 反抽卖墙成交，零滑点兑回 100% 纯 SOL (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`
                        :`Ask 反抽卖墙已成交兑回 SOL，清仓留存尾币 (${totalResidualX.toFixed(2)} ${bot.symbolX}) 并重开 (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`;
                      const recSol=autonomousCloseBot(spec,vault,bot,market,closeReason,true);
                      const stepRealized=recSol-prevAlloc,reopenSol=Math.min(recSol,Math.max(0,vault.cashSol-0.0405));
                      const ladderBins=Math.max(5,Math.min(16,Math.round(480/Math.max(8,market.binStep))));
                      const bidAdm={...adm,singleSidedSol:true,zeroSwapSkew:true,shape:'spot',lowerBinId:market.activeId-ladderBins,upperBinId:market.activeId-1};
                      const reopenAdm=isTwoSidedTarget?adm:bidAdm;
                      const reopened=reopenSol>=0.35&&autonomousOpenBot(spec,vault,cand,market,reopenAdm,reopenSol,(bot.rebalanceCount||0)+1,{consecutiveUpTrails:0,prevCostBasisSol:origCostBasis,prevCumulativeRealizedSol:prevCumRealized+stepRealized,prevOpenedAt:bot.openedAt,prevPeakFlow30mUsd:bot.peakFlow30mUsd||0,prevPeakObsFlowSol:bot.peakObsFlowSol||0});
                      if(reopened)vault.totalRebalances++;
                      else{exitedThisTick.add(`${spec.id}:${pool}`);applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,pureSol?'零滑点Ask反抽兑回后冷却':'Ask反抽兑回尾币后冷却');}
                      await persistCheckpointIfDue(true);
                    }else{
                      autonomousCloseBot(spec,vault,bot,market,pureSol?'Ask 反抽卖墙兑回纯 SOL 但资金不足重挂，平仓回笼':'Ask 反抽卖墙已成交但资金不足重挂，平仓回笼',false);
                      exitedThisTick.add(`${spec.id}:${pool}`);
                      applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'Ask反抽资金不足撤池冷却');
                      await persistCheckpointIfDue(true);
                    }
                  }
                }else if(bearishZeroSkew||(!(adm.regime==='SHALLOW_EXIT'&&!pureSol)&&adm.regime!=='NO_DYNAMIC_FEE_WINDOW')){
                  autonomousCloseBot(spec,vault,bot,market,pureSol?`Ask 反抽卖墙兑回纯 SOL 且池未获准入 (${adm.regime})，平仓回笼`:`Ask 反抽卖墙已成交且池未获准入 (${adm.regime})，清仓留存尾币回笼`,false);
                  exitedThisTick.add(`${spec.id}:${pool}`);
                  applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,`Ask反抽兑回未准入冷却 (${adm.regime})`);
                  await persistCheckpointIfDue(true);
                }
              }else if(bearishZeroSkew){
                autonomousCloseBot(spec,vault,bot,market,`Ask 反抽期触发风控退出 (${adm.regime})，直接撤池冷却`,false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,`Ask反抽期风控撤池 (${adm.regime})`);
                await persistCheckpointIfDue(true);
              }else if(market.activeId<bot.lowerBinId-6&&outDurationMs>=effRebMs&&Date.now()-bot.lastRebalanceAt>effRebMs){
                const ok=autonomousAskRecoveryRebalance(spec,vault,bot,cand,market,`Ask 反抽墙偏离过大 (#${market.activeId} < #${bot.lowerBinId})，零滑点贴身重挂`);
                if(!ok){
                  autonomousCloseBot(spec,vault,bot,market,'Ask 反抽贴身重挂受阻，直接平仓退回 SOL',false);
                  exitedThisTick.add(`${spec.id}:${pool}`);
                  applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'Ask重挂受阻撤池冷却');
                }
                await persistCheckpointIfDue(true);
              }
              continue;
            }
            if(!bot.inRange&&outDurationMs>=effRebMs&&Date.now()-bot.lastRebalanceAt>effRebMs){
              if(market.activeId>bot.upperBinId){
                const prevUp=bot.consecutiveUpTrails||0,upTrailThreshold=6+Math.min(6,prevUp*2);
                const upTimingMs=prevUp>=3?300000:effRebMs;
                if(binsAbove>=upTrailThreshold&&outDurationMs>=upTimingMs&&Date.now()-bot.lastRebalanceAt>upTimingMs){
                  const emptyChaseBlocked=enableEconomicRebalanceGate&&!spec.controlGroupFrozen&&(bot.passiveFillCount||0)===0&&prevUp>=2&&(cand.pulseDailyYieldPct||cand.feeTvl24hPct||0)<0.8;
                  if(emptyChaseBlocked){
                    autonomousCloseBot(spec,vault,bot,market,`零偏斜连续 ${prevUp} 次零成交空移且流量偏弱，主动换池停止追高`,false);
                    exitedThisTick.add(`${spec.id}:${pool}`);
                    applyExitCooldown(vault,spec,pool,pairLabel,Math.max(1800000,exitCooldownMs),'零偏斜空移换池冷却');
                    await persistCheckpointIfDue(true);continue;
                  }
                  if(adm.admitted&&!cand._fallback){
                    const isTwoSidedTarget=!spec.singleSidedSol&&bot.sleeveRole!=='PULSE_SNIPER'&&bot.sleeveRole!=='ALPHA_BOOST';
                    const targetAdm=isTwoSidedTarget?adm:{...adm,singleSidedSol:true,zeroSwapSkew:true,shape:'spot',lowerBinId:market.activeId-Math.max(5,Math.min(16,Math.round(480/Math.max(8,market.binStep)))),upperBinId:market.activeId-1};
                    if(!pureSol){
                      const ok=autonomousRebalanceBot(spec,vault,bot,cand,market,targetAdm,`现价上行突破区间 (#${market.activeId} > #${bot.upperBinId})，原币留存净额上移重挂`,prevUp+1);
                      if(!ok&&!vault.activeBots.has(pool))exitedThisTick.add(`${spec.id}:${pool}`);
                      await persistCheckpointIfDue(true);
                    }else{
                      const estRecSol=Math.max(0,(bot.lockedRentSol||0)-EST_CLOSE_GAS_SOL+bot.currentY+bot.accruedFeeY+(bot.carryoverY||0));
                      const estReopenSol=Math.min(estRecSol,Math.max(0,(vault.cashSol+estRecSol)-0.0405));
                      if(estReopenSol>=0.35){
                        const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
                        const prevCumRealized=bot.cumulativeRealizedSol||0,prevAlloc=bot.allocatedSol;
                        const recSol=autonomousCloseBot(spec,vault,bot,market,`现价上行突破区间 (#${market.activeId} > #${bot.upperBinId})，零滑点兑回纯SOL并重挂做市区间`,true);
                        const stepRealized=recSol-prevAlloc,reopenSol=Math.min(recSol,Math.max(0,vault.cashSol-0.0405));
                        const reopened=reopenSol>=0.35&&autonomousOpenBot(spec,vault,cand,market,targetAdm,reopenSol,(bot.rebalanceCount||0)+1,{consecutiveUpTrails:prevUp+1,prevCostBasisSol:origCostBasis,prevCumulativeRealizedSol:prevCumRealized+stepRealized,prevOpenedAt:bot.openedAt,prevPeakFlow30mUsd:bot.peakFlow30mUsd||0,prevPeakObsFlowSol:bot.peakObsFlowSol||0});
                        if(reopened)vault.totalRebalances++;
                        else{exitedThisTick.add(`${spec.id}:${pool}`);applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'零滑点上行重挂后冷却');}
                        await persistCheckpointIfDue(true);
                      }else{
                        autonomousCloseBot(spec,vault,bot,market,'现价上行突破区间但资金不足重挂，平仓回笼',false);
                        exitedThisTick.add(`${spec.id}:${pool}`);
                        applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'零滑点上行资金不足撤池冷却');
                        await persistCheckpointIfDue(true);
                      }
                    }
                  }else if(bearishZeroSkew||(adm.regime!=='SHALLOW_EXIT'&&adm.regime!=='NO_DYNAMIC_FEE_WINDOW')){
                    autonomousCloseBot(spec,vault,bot,market,`上行出界且趋势/准入转弱 (${adm.regime})，直接撤池冷却`,false);
                    exitedThisTick.add(`${spec.id}:${pool}`);
                    applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,`零偏斜上行未准入撤池 (${adm.regime})`);
                    await persistCheckpointIfDue(true);
                  }
                }
              }else if(!pureSol&&market.activeId<bot.lowerBinId){
                if(bearishZeroSkew||adm.regime==='NO_LP_NEGATIVE_EV'){
                  autonomousCloseBot(spec,vault,bot,market,`向下出界且趋势/毒流转弱 (${adm.regime})，直接撤池冷却`,false);
                  exitedThisTick.add(`${spec.id}:${pool}`);
                  applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,`零偏斜下跌撤池 (${adm.regime})`);
                }else{
                  const ok=autonomousAskRecoveryRebalance(spec,vault,bot,cand,market,`向下出界满 ${(effRebMs/1000).toFixed(0)}s 持币偏斜，零滑点转挂Ask反抽卖墙`);
                  if(!ok){
                    autonomousCloseBot(spec,vault,bot,market,'零滑点 Ask 反抽挂单受限，直接撤池退回 SOL',false);
                    exitedThisTick.add(`${spec.id}:${pool}`);
                    applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'Ask挂单受限撤池冷却');
                  }
                }
                await persistCheckpointIfDue(true);
              }
            }
            continue;
          }
          if(bot.singleSidedSol){
            const binsAbove=market.activeId-bot.upperBinId;
            if(!spec.isPortfolioCombo&&!spec.controlGroupFrozen&&pureSol&&!bot.askRecoveryMode){
              const hourlyFeePct=heldMin>10?((bot.unclaimedFeeSol/bot.allocatedSol)/(heldMin/60))*100:0.1;
              const liveStratScore=cand._fallback?0:(cand.scoresByStrategy?.[spec.id]??0);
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
            const askWallCleared=Boolean(bot.askRecoveryMode&&bot.currentX<=1e-6&&binsAbove>=1);
            const bounceHarvest=(pureSol&&((bot.askRecoveryMode&&binsAbove>=1)||(bot.passiveFillCount>=2&&binsAbove>=1&&bot.pnlSol>0.005)))||askWallCleared;
            const prevUp=bot.consecutiveUpTrails||0,upTrailThreshold=6+Math.min(6,prevUp*2);
            const upTrail=!bot.askRecoveryMode&&pureSol&&binsAbove>=upTrailThreshold&&outDurationMs>=(prevUp>=3?300000:Math.max(spec.rebalanceOutMs,120000));
            const flipAsk=!bot.askRecoveryMode&&!pureSol&&market.activeId<bot.lowerBinId&&outDurationMs>=180000;
            if(bounceHarvest||upTrail){
              const emptyChaseBlocked=enableEconomicRebalanceGate&&!spec.controlGroupFrozen&&upTrail&&!bounceHarvest&&(bot.passiveFillCount||0)===0&&prevUp>=2&&(cand.pulseDailyYieldPct||cand.feeTvl24hPct||0)<0.8;
              if(emptyChaseBlocked){
                autonomousCloseBot(spec,vault,bot,market,`连续 ${prevUp} 次零成交空移且流量偏弱，主动换池停止追高`,false);
                exitedThisTick.add(`${spec.id}:${pool}`);
                applyExitCooldown(vault,spec,pool,pairLabel,Math.max(1800000,exitCooldownMs),'零成交空移换池冷却');
                await persistCheckpointIfDue(true);continue;
              }
              if(!adm.admitted||cand._fallback){
                if(bounceHarvest){
                  const nonAdmitReason=pureSol
                    ?`插针反抽兑回 100% 纯 SOL 止盈 (+${bot.pnlSol.toFixed(4)} SOL)`
                    :`Ask 反抽卖墙已成交兑回 SOL，清仓留存尾币 (${totalResidualX.toFixed(2)} ${bot.symbolX}) (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`;
                  autonomousCloseBot(spec,vault,bot,market,nonAdmitReason,false);
                  exitedThisTick.add(`${spec.id}:${pool}`);
                  applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'反抽止盈后未准入冷却');
                  await persistCheckpointIfDue(true);
                }
                continue;
              }
              const nextUp=bounceHarvest?0:prevUp+1;
              const origCostBasis=Number.isFinite(bot.costBasisSol)&&bot.costBasisSol>0?bot.costBasisSol:bot.allocatedSol;
              const prevCumRealized=bot.cumulativeRealizedSol||0,prevAlloc=bot.allocatedSol;
              const lbl=bot.askRecoveryMode
                ?(pureSol?`Ask 反抽卖墙成交，零滑点兑回 100% 纯 SOL (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`:`Ask 反抽卖墙已成交兑回 SOL，清仓留存尾币 (${totalResidualX.toFixed(2)} ${bot.symbolX}) 并重开 (${bot.pnlSol>=0?'+':''}${bot.pnlSol.toFixed(4)} SOL)`)
                :bounceHarvest?`插针反抽兑回 100% 纯 SOL 止盈 (+${bot.pnlSol.toFixed(4)} SOL)`:`现价上行偏离买盘墙 ${binsAbove} 格，零滑点上移跟单`;
              const recSol=autonomousCloseBot(spec,vault,bot,market,lbl,true);
              const stepRealized=recSol-prevAlloc,reopenSol=Math.min(recSol,Math.max(0,vault.cashSol-0.0405));
              const reopened=reopenSol>=0.35&&autonomousOpenBot(spec,vault,cand,market,adm,reopenSol,(bot.rebalanceCount||0)+1,{consecutiveUpTrails:nextUp,prevCostBasisSol:origCostBasis,prevCumulativeRealizedSol:prevCumRealized+stepRealized,prevOpenedAt:bot.openedAt,prevPeakFlow30mUsd:bot.peakFlow30mUsd||0,prevPeakObsFlowSol:bot.peakObsFlowSol||0});
              if(reopened)vault.totalRebalances++;
              else{exitedThisTick.add(`${spec.id}:${pool}`);applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'单边撤池后冷却');}
              await persistCheckpointIfDue(true);
            }else if(flipAsk){
              if(enableAskRecovery){
                const ok=autonomousAskRecoveryRebalance(spec,vault,bot,cand,market,`跌穿纯SOL接针底线 (#${bot.lowerBinId}) 满 180s`);
                if(!ok){
                  autonomousCloseBot(spec,vault,bot,market,'跌穿纯SOL接针底线满 180s（Ask反抽挂单受阻，直接平仓退回SOL）',false);
                  exitedThisTick.add(`${spec.id}:${pool}`);
                  applyExitCooldown(vault,spec,pool,pairLabel,exitCooldownMs,'跌穿买墙Ask反抽受阻撤池冷却');
                }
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

      for(const spec of STRATEGY_SPECS){
        const vault=strategyVaults.get(spec.id);
        if(!vault.strandedInventory?.size)continue;
        let liqChanged=false;
        for(const [pool,entry] of [...vault.strandedInventory.entries()]){
          const market=tickMarkets.get(pool);
          if(!market||!(market.activePrice>0))continue;
          if(entry.lastSlot!=null&&(!Number.isFinite(market.slot)||market.slot<=entry.lastSlot))continue;
          entry.lastPrice=market.activePrice;
          if(Number.isFinite(market.slot))entry.lastSlot=market.slot;
          entry.currentValueSol=entry.amountX*market.activePrice;
          if(!isFreshForTrading(market))continue;
          const sq=quoteSpotSwap(market,{side:'SELL',amountIn:entry.amountX,slippageBps:200});
          if(sq.feasible&&sq.amountOut>sq.xray.estimatedNetworkFeeSol&&sq.amountInUsed>0){
            const soldX=Math.min(entry.amountX,sq.amountInUsed);
            const frac=entry.amountX>0?Math.min(1,soldX/entry.amountX):1;
            const costRemoved=(entry.costBasisSol||0)*frac;
            const netSol=sq.amountOut-sq.xray.estimatedNetworkFeeSol;
            const exitSlip=Math.max(0,soldX*market.activePrice-sq.amountOut);
            vault.cashSol+=netSol;
            vault.realizedPnlSol+=netSol-costRemoved;
            vault.totalGasSimulatedSol+=sq.xray.estimatedNetworkFeeSol;
            vault.totalSwapSlippageSol+=exitSlip;
            entry.amountX=Math.max(0,entry.amountX-soldX);
            entry.costBasisSol=Math.max(0,(entry.costBasisSol||0)-costRemoved);
            entry.currentValueSol=entry.amountX*market.activePrice;
            recordReceipt(vault,{id:`rx-${randomUUID().slice(0,8)}`,strategyId:spec.id,strategyLabel:spec.shortLabel,timestamp:Date.now(),slot:market.slot,pool,pair:`${entry.symbolX}/SOL`,type:'AUTO_STRANDED_LIQUIDATION',summary:`[${spec.shortLabel}·滞留代币延时清仓] ${entry.symbolX}/SOL · 回收 ${sq.amountOut.toFixed(4)} SOL (冲击 ${sq.priceImpactBps.toFixed(0)}bps)`,xray:sq.xray});
            pushThought('EXEC',`${spec.shortLabel}·滞留清仓`,`${entry.symbolX}/SOL`,`买盘深度恢复，延时清仓回收 ${netSol.toFixed(4)} SOL`);
            if(entry.amountX<=1e-12||(entry.amountX*market.activePrice)<1e-9){
              if(entry.costBasisSol>0)vault.realizedPnlSol-=entry.costBasisSol;
              vault.strandedInventory.delete(pool);
            }
            liqChanged=true;
          }
        }
        if(liqChanged)await persistCheckpointIfDue(true);
      }

      if(typeof loadPoolMarketsBatch!=='function'){
        await mapWithConcurrency([...probeAllowSet],rpcConcurrency,async pool=>{
          if(tickMarkets.has(pool))return;
          const m=await loadPoolMarket(pool,{maxAgeMs:25000,allowNetworkFetch:true});
          if(m){tickMarkets.set(pool,m);fidelityMetrics.mainnetRpcEvaluations++;}
        });
      }

      const openSpecsForRefresh=STRATEGY_SPECS.filter(s=>{
        const v=strategyVaults.get(s.id);
        return v.activeBots.size<s.maxConcurrentBots;
      });
      if(enableNetworkRpc&&openSpecsForRefresh.length>0){
        const urgentRefresh=[];
        for(const cand of qualifiedRadar){
          if(urgentRefresh.length>=3)break;
          let m=tickMarkets.get(cand.pool)??null;
          if(!m){m=await loadPoolMarket(cand.pool,{maxAgeMs:120000,allowNetworkFetch:false});if(m)tickMarkets.set(cand.pool,m);}
          if(m&&isFreshForTrading(m))continue;
          const neededByAny=openSpecsForRefresh.some(spec=>{
            const vault=strategyVaults.get(spec.id);
            if(vault.activeBots.has(cand.pool)||exitedThisTick.has(`${spec.id}:${cand.pool}`))return false;
            const cd=vault.cooldownPools.get(cand.pool);if(cd&&Date.now()<cd.untilMs)return false;
            if((cand.scoresByStrategy?.[spec.id]??0)<46||cand.tvl<spec.minTvlUsd)return false;
            if([...vault.activeBots.values()].some(b=>isSameAsset(b,cand)))return false;
            const holders=STRATEGY_SPECS.filter(s=>s.id!==spec.id&&!s.controlGroupFrozen&&[...strategyVaults.get(s.id).activeBots.values()].some(b=>isSameAsset(b,cand))).length;
            return spec.controlGroupFrozen||holders<MAX_VAULTS_PER_ASSET;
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

      const probedCandidates=[];
      for(const cand of qualifiedRadar){
        let market=tickMarkets.get(cand.pool)??null;
        if(!market){
          market=await loadPoolMarket(cand.pool,{maxAgeMs:120000,allowNetworkFetch:false});
          if(market)tickMarkets.set(cand.pool,market);
        }
        if(!market){cand.gateNote='⛓️ 正在轮询直采 Solana 主网 LbPair + BinArray…';continue;}
        cand.onChainSlot=market.slot;cand.exitDepthSol=marketExitDepthSol(market);
        const bestStratId=STRATEGY_SPECS.slice().sort((a,b)=>(cand.scoresByStrategy?.[b.id]??0)-(cand.scoresByStrategy?.[a.id]??0))[0]?.id||'balanced';
        const refSpec=(cand.scoresByStrategy?.[bestStratId]??0)>0?STRATEGY_MAP.get(bestStratId):STRATEGY_MAP.get('balanced');
        const refAdm=await evaluate6LayerAdmission(refSpec,cand,market);
        const radarMicro=poolMicroState.get(cand.pool)?.latest;
        const radarFlags=radarMicro?.engineAnalysis?.flags??[];
        const breadthHealthy=refAdm.regime!=='DOWNTREND_DEFENSIVE'&&refAdm.regime!=='STRESS_DUMP'&&!radarMicro?.toxicBid&&!radarFlags.includes('TOXIC_BID')&&!radarFlags.includes('SLOW_BLEED_STRESS');
        Object.assign(cand,{regime:breadthHealthy?refAdm.regime:(radarMicro?.toxicBid||radarFlags.includes('TOXIC_BID')?'TOXIC_BID_DEFENSE':refAdm.regime),breadthHealthy,layers:refAdm.layers,gateNote:refAdm.reason});
        probedCandidates.push({cand,market,refSpec,refAdm});
      }

      const probedWithRegime=radarPools.filter(p=>p.regime!=null);
      const breadthRatio=probedWithRegime.length>=4?probedWithRegime.filter(p=>p.breadthHealthy!==false&&p.regime!=='DOWNTREND_DEFENSIVE'&&p.regime!=='STRESS_DUMP'&&p.regime!=='TOXIC_BID_DEFENSE').length/probedWithRegime.length:0.65;
      const breadthState=breadthRatio>=0.38?'RISK_ON':'DEFENSIVE_SHIELD';
      const comboSpec=STRATEGY_MAP.get('alpha_portfolio'),comboVault=strategyVaults.get('alpha_portfolio');
      if(comboVault){
        comboVault.lastBreadthState=breadthState;
        if(breadthState==='DEFENSIVE_SHIELD'){
          for(const [p,b] of [...comboVault.activeBots.entries()]){
            if(b.sleeveRole==='PULSE_SNIPER'||b.sleeveRole==='ALPHA_BOOST'){
              const m=tickMarkets.get(p);
              if(m){
                autonomousCloseBot(comboSpec,comboVault,b,m,'[DEFENSIVE_SHIELD] 全市场宽度走弱，主动撤出高风险新狗/波动费翼持仓',false);
                exitedThisTick.add(`alpha_portfolio:${p}`);
                applyExitCooldown(comboVault,comboSpec,p,`${b.symbolX}/SOL`,exitCooldownMs,'DEFENSIVE_SHIELD收敛');
              }
            }
          }
          const coreBots=[...comboVault.activeBots.values()].filter(b=>b.sleeveRole==='CORE_ARB').sort((a,b)=>a.currentValueSol-b.currentValueSol);
          while(coreBots.length>2){
            const dropBot=coreBots.shift(),m=tickMarkets.get(dropBot.pool);
            if(!m)break;
            autonomousCloseBot(comboSpec,comboVault,dropBot,m,'[DEFENSIVE_SHIELD] 宽度护盾收缩老狗核至 2 槽上限',false);
            exitedThisTick.add(`alpha_portfolio:${dropBot.pool}`);
            applyExitCooldown(comboVault,comboSpec,dropBot.pool,`${dropBot.symbolX}/SOL`,exitCooldownMs,'DEFENSIVE_SHIELD限槽');
          }
        }
      }

      for(const {cand,market,refSpec,refAdm} of probedCandidates){
        if(!isFreshForTrading(market)){cand.gateNote=`快照已过旧 (${Math.round((Date.now()-(market.receivedAt||0))/1000)}s > 15s)，暂不开仓`;continue;}
        const rot=allocRotation%STRATEGY_SPECS.length,specOrder=[...STRATEGY_SPECS.slice(rot),...STRATEGY_SPECS.slice(0,rot)];
        for(const spec of specOrder){
          const vault=strategyVaults.get(spec.id);
          if(vault.activeBots.has(cand.pool)||vault.activeBots.size>=spec.maxConcurrentBots||exitedThisTick.has(`${spec.id}:${cand.pool}`))continue;
          const cd=vault.cooldownPools.get(cand.pool);
          if(cd){if(Date.now()<cd.untilMs)continue;vault.cooldownPools.delete(cand.pool);}
          if((cand.scoresByStrategy?.[spec.id]??0)<46||cand.tvl<spec.minTvlUsd)continue;
          const openList=[...vault.activeBots.values()];
          if(openList.some(b=>isSameAsset(b,cand)))continue;
          const holdersOfAsset=STRATEGY_SPECS.filter(s=>s.id!==spec.id&&!s.controlGroupFrozen&&[...strategyVaults.get(s.id).activeBots.values()].some(b=>isSameAsset(b,cand))).length;
          if(!spec.controlGroupFrozen&&holdersOfAsset>=MAX_VAULTS_PER_ASSET)continue;
          if(spec.isPortfolioCombo){
            if(openList.length>=(breadthState==='DEFENSIVE_SHIELD'?2:spec.maxConcurrentBots))continue;
            const coreCnt=openList.filter(b=>b.sleeveRole==='CORE_ARB').length,sniperCnt=openList.filter(b=>b.sleeveRole==='PULSE_SNIPER').length,boostCnt=openList.filter(b=>b.sleeveRole==='ALPHA_BOOST').length;
            const candidateRoles=[];
            const isCandCore=cand.assetTier==='MEME_VETERAN'||cand.assetTier==='COINTEGRATED_MAJOR';
            const minCoreBs=cand.assetTier==='COINTEGRATED_MAJOR'?4:15;
            if(breadthState==='DEFENSIVE_SHIELD'){
              if(!isCandCore||cand.binStep<minCoreBs||cand.binStep>80)continue;
              candidateRoles.push('CORE_ARB');
            }else{
              const canAlphaUse=p=>{
                if(vault.activeBots.has(p.pool)||exitedThisTick.has(`${spec.id}:${p.pool}`))return false;
                const pcd=vault.cooldownPools.get(p.pool);if(pcd&&Date.now()<pcd.untilMs)return false;
                if((p.scoresByStrategy?.alpha_portfolio??0)<46||p.tvl<spec.minTvlUsd)return false;
                if(openList.some(b=>isSameAsset(b,p)))return false;
                const holders=STRATEGY_SPECS.filter(s=>s.id!==spec.id&&!s.controlGroupFrozen&&[...strategyVaults.get(s.id).activeBots.values()].some(b=>isSameAsset(b,p))).length;
                return holders<MAX_VAULTS_PER_ASSET;
              };
              const hasPulseInRadar=qualifiedRadar.some(p=>canAlphaUse(p)&&p.assetTier==='MEME_FRESH'&&(p.pulseDailyYieldPct||p.feeTvl24hPct||0)>=15&&(p.pulseAccel??1)>=1.0);
              const hasVetInRadar=qualifiedRadar.some(p=>canAlphaUse(p)&&(p.assetTier==='MEME_VETERAN'||p.assetTier==='COINTEGRATED_MAJOR'));
              const hasBoostInRadar=qualifiedRadar.some(p=>{
                if(!canAlphaUse(p))return false;
                const fp=tickMarkets.get(p.pool)?.feeParams;
                const bBps=fp?(Number(fp.baseFeeBps)||0):((p.baseFeePct||0)*100);
                const vBps=fp?(Number(fp.variableFeeBps)||0):((p.varFeePct||0)*100);
                const tBps=fp?(Number(fp.totalFeeBps)||0):(bBps+vBps);
                return (bBps<=120&&vBps>=Math.max(35,bBps*0.5)&&tBps<=380)||(p.assetTier==='COINTEGRATED_MAJOR'&&bBps<=120);
              });
              if(isCandCore){
                if(coreCnt<2)candidateRoles.push('CORE_ARB');
                else{
                  if(boostCnt<1)candidateRoles.push('ALPHA_BOOST');
                  if(boostCnt===0&&!hasBoostInRadar&&coreCnt+Math.max(hasPulseInRadar?2:0,sniperCnt)<spec.maxConcurrentBots)candidateRoles.push('CORE_ARB');
                }
              }else{
                if(sniperCnt<2)candidateRoles.push('PULSE_SNIPER');
                else{
                  if(boostCnt<1)candidateRoles.push('ALPHA_BOOST');
                  if(boostCnt===0&&!hasBoostInRadar&&Math.max(hasVetInRadar?2:0,coreCnt)+sniperCnt<spec.maxConcurrentBots)candidateRoles.push('PULSE_SNIPER');
                }
              }
            }
            for(const nextRole of candidateRoles){
              const comboAdm=await evaluate6LayerAdmission(spec,cand,market,nextRole);
              if(!comboAdm.admitted)continue;
              const comboNav=computeVaultSummary(vault).totalNavSol;
              const shieldReserve=breadthState==='DEFENSIVE_SHIELD'?Math.max(spec.initialVaultSol*0.50,comboNav*0.50):spec.initialVaultSol*0.07;
              const deployable=Math.max(0,vault.cashSol-shieldReserve-0.001);
              const roleTarget=nextRole==='CORE_ARB'?(isCandCore?4.95:4.4):nextRole==='PULSE_SNIPER'?3.2:2.6;
              const comboBudget=Math.min(deployable,roleTarget);
              if(comboBudget>=0.5&&autonomousOpenBot(spec,vault,cand,market,comboAdm,comboBudget,0)){
                await persistCheckpointIfDue(true);
                break;
              }
            }
            continue;
          }
          if(spec.id==='sol_sniper'&&breadthState==='DEFENSIVE_SHIELD'&&cand.assetTier==='COINTEGRATED_MAJOR'&&(Number(market.feeParams?.variableFeeBps)||0)<Math.max(35,(Number(market.feeParams?.baseFeeBps)||0)*0.5))continue;
          const adm=refSpec.id===spec.id?refAdm:await evaluate6LayerAdmission(spec,cand,market);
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
    }finally{if(doForce&&forceGen>completedForceGeneration)completedForceGeneration=forceGen;stepInFlight=false;activeTickPromise=null;tickCandleMemo.clear();}
    })();
    activeTickPromise=runTick;
    return runTick;
  }

  async function triggerForceRescan(){
    const targetGen=++forceRescanGeneration;
    pendingForceRescan=true;
    lastGlobalScanAt=0;
    while(completedForceGeneration<targetGen){
      if(activeTickPromise){
        try{await activeTickPromise;}catch{}
      }
      if(completedForceGeneration>=targetGen)break;
      if(stepInFlight&&activeTickPromise){
        try{await activeTickPromise;}catch{}
        continue;
      }
      pendingForceRescan=true;
      lastGlobalScanAt=0;
      await autonomousTick();
    }
  }

  async function startLoop(){
    if(loopTimer)return;
    if(!(await restoreCheckpoint()))pushThought('BRAIN','纯SOL本位全自动点火','SYSTEM','五大纯 Meme (*/SOL) 策略金库已并行挂载 Solana 主网实时流，签名广播物理硬拦截已锁定');
    void autonomousTick();
    loopTimer=setInterval(()=>{void autonomousTick();},4000);
  }

  function stopLoop(){if(loopTimer){clearInterval(loopTimer);loopTimer=null;}}
  async function flushShutdown(){
    stopLoop();
    if(activeTickPromise){try{await activeTickPromise;}catch{}}
    await persistCheckpointIfDue(true);
  }

  async function getDashboardPayload(focusOverride=null,{allowNetworkFetch=false}={}){
    const strategies=STRATEGY_SPECS.map(s=>computeVaultSummary(strategyVaults.get(s.id))),summary=getAggregateSummary(strategies);
    const activeBots=getAllActiveBots(),closedBotHistory=getAllClosedBots();
    const focusRef=focusOverride||selectedFocusKey||activeBots[0]?.botKey||radarPools[0]?.pool||null;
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

  return {startLoop,stopLoop,flushShutdown,scanGlobalPools,autonomousTick,triggerForceRescan,configure:({forceRescan=false}={})=>{if(forceRescan){pendingForceRescan=true;lastGlobalScanAt=0;}},getDashboardPayload,setFocusPool:p=>{selectedFocusKey=p;}};
}
