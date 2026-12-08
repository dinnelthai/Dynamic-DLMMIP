export const assert=(v,m)=>{if(!v)throw Error(m)};
export const poolAddress=v=>typeof v==='string'&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
export const hash=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
export const finite=(v,lo,hi=Infinity)=>typeof v==='number'&&Number.isFinite(v)&&v>=lo&&v<=hi;
export function errorCode(error,fallback='INPUT_OR_EVIDENCE_VALIDATION_FAILED'){
  const message=typeof error==='string'?error:error?.message; return typeof message==='string'&&/^[A-Z][A-Z0-9_]{0,95}$/.test(message)?message:fallback; }
export function sameSnapshot(a,b){ return !!a&&!!b&&Number.isSafeInteger(a.slot)&&a.slot>=0&&hash(a.rawHash)&&a.slot===b.slot&&a.rawHash===b.rawHash; }
export function blockedResponse(pool,reason){return {schemaVersion:1,pool,status:'BLOCKED',decisionReady:false,executionReady:false,gaps:[reason]}}
export function blockAnalysis(report,reason){
  report.status='BLOCKED'; report.decisionReady=false;report.executionReady=false;report.calibrated=false;report.protocolExact=false;
  delete report.planPreview;delete report.managementPreview; report.gaps.push(reason); return report; }
export const QUOTE_MINTS=Object.freeze({
  So11111111111111111111111111111111111111112:Object.freeze({symbol:'SOL',decimals:9,orientation:'MEME_X_SOL_Y'}),
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v:Object.freeze({symbol:'USDC',decimals:6,orientation:'BASE_X_USDC_Y'}),
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB:Object.freeze({symbol:'USDT',decimals:6,orientation:'BASE_X_USDT_Y'}) });
export const validQuoteDecimals=d=>d===9||d===6;
export const validQuoteOrientation=(o,d)=>(o==='MEME_X_SOL_Y'&&d===9)||((o==='BASE_X_USDC_Y'||o==='BASE_X_USDT_Y')&&d===6);
export const quoteInfo=mintY=>QUOTE_MINTS[mintY]??null;
