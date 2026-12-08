const code=v=>typeof v==='string'&&/^[A-Z][A-Z0-9_]{0,95}$/.test(v)?v:'UNCLASSIFIED';
export function sanitizeDiagnosticDetail(raw){
  if(typeof raw!=='string')return null; const cleaned=raw
  .replace(/(?:https?|wss?):\/\/\S+/gi,'[REDACTED_URL]')
  .replace(/(?:api[-_]?key|token|secret|password|authorization|bearer)(\s*[=:]\s*)[^\s,;'"&]+/gi,'$1[REDACTED_SECRET]')
  .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g,'[REDACTED_PATH]')
  .replace(/[A-Za-z]:\\[^\s'"]+/g,'[REDACTED_PATH]')
  .replace(/[\r\n\t]+/g,' ')
  .replace(/\s{2,}/g,' ')
  .trim(); return cleaned?cleaned.slice(0,180):null; }
export function classifyErrorReason(err,fallback='CAPTURE_OR_VALIDATION_FAILED'){
  const msg=typeof err==='string'?err:typeof err?.message==='string'?err.message:''; if(/^[A-Z][A-Z0-9_]{0,95}$/.test(msg))return msg;
  const low=msg.toLowerCase(); if(low.includes('timeout')||low.includes('output cap'))return 'CHILD_TIMEOUT_OR_OUTPUT_CAP';
  if(low.includes('did not return a json report'))return 'CHILD_NON_JSON_EXIT';
  if(low.includes('exceeds one rpc request'))return 'SINGLE_RPC_ACCOUNT_LIMIT_EXCEEDED';
  if(low.includes('unsupported market identity'))return 'UNSUPPORTED_MARKET_IDENTITY';
  if(low.includes('evidence mismatch'))return 'SNAPSHOT_EVIDENCE_MISMATCH'; if(low.includes('did not converge'))return 'ACCOUNT_DISCOVERY_DID_NOT_CONVERGE';
  if(low.includes('raw snapshot unavailable'))return 'RAW_SNAPSHOT_UNAVAILABLE';
  if(low.includes('429')||low.includes('rate limit'))return 'RPC_RATE_LIMITED';
  if(low.includes('403')||low.includes('401')||low.includes('forbidden')||low.includes('unauthorized'))return 'RPC_FORBIDDEN_OR_UNAUTHORIZED';
  if(low.includes('two-sided probe unavailable'))return 'REFERENCE_TWO_SIDED_QUOTE_UNAVAILABLE';
  if(low.includes('missing or unsupported'))return 'POSITION_MISSING_OR_UNSUPPORTED'; return code(fallback); }
export function diagnosticEvent({component,event,status,reason,durationMs,requestId,stream,script,pool,slot,detail}){
  const safe=(v,re)=>typeof v==='string'&&re.test(v)?v:null; return {
    schemaVersion:1, at:new Date().toISOString(), component:code(component), event:code(event), status:code(status), reason:reason==null?null:code(reason),
    durationMs:Number.isSafeInteger(durationMs)&&durationMs>=0?durationMs:null, requestId:safe(requestId,/^[a-f0-9-]{36}$/),
    stream:safe(stream,/^(market|references|position:[1-9A-HJ-NP-Za-km-z]{32,44}|history:[1-9A-HJ-NP-Za-km-z]{32,44})$/),
    script:safe(script,/^[a-z0-9-]{1,60}\.mjs$/), pool:safe(pool,/^[1-9A-HJ-NP-Za-km-z]{32,44}$/), slot:Number.isSafeInteger(slot)&&slot>=0?slot:null,
    detail:sanitizeDiagnosticDetail(detail) }; }
const recent=[];
export function diagnosticRecent(){return recent.slice();}
export function diagnosticLog(x){
  const e=diagnosticEvent(x); recent.push(e); if(recent.length>500)recent.shift(); console.log(JSON.stringify(e)); }
