import {realpath,open,readFile,writeFile,rename,unlink,stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {resolve,join,relative,isAbsolute} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {assert} from './research-contract.mjs';
export {assert} from './research-contract.mjs';
export {sha} from './evidence-digest.mjs';
export async function atomicJson(path,value){
  const tmp=path+'.'+randomUUID()+'.tmp'; try{await writeFile(tmp,JSON.stringify(value),{flag:'wx',mode:0o600});await rename(tmp,path)}
  finally{try{await unlink(tmp)}catch(e){if(e.code!=='ENOENT')throw e}}
}
function isPidAlive(pid){
  if(!Number.isInteger(pid)||pid<=0)return false; try{process.kill(pid,0);return true}catch(e){return e.code==='EPERM'}
}
export async function acquireWriterLock(path,{staleEmptyMs=1500,maxAttempts=5,retryDelayMs=50}={}){
  for(let attempt=0;attempt<maxAttempts;attempt++){
    try{return await open(path,'wx',0o600)}
    catch(e){
      if(e.code!=='EEXIST')throw e;
      let text='';try{text=(await readFile(path,'utf8')).trim()}catch(r){if(r.code==='ENOENT')continue;throw r}
      if(/^\d{1,10}$/.test(text)){
        const pid=Number(text);if(isPidAlive(pid))throw e;
        try{await unlink(path)}catch(u){if(u.code!=='ENOENT')throw u}
        continue;
      }
      let st;try{st=await stat(path)}catch(s){if(s.code==='ENOENT')continue;throw s}
      if(Date.now()-st.mtimeMs>=staleEmptyMs){
        try{await unlink(path)}catch(u){if(u.code!=='ENOENT')throw u}
        continue;
      }
      if(attempt+1<maxAttempts){await sleep(retryDelayMs);continue}
      throw e;
    }
  }
  return await open(path,'wx',0o600);
}
export async function withWriterLock(dir,fn){
  const path=join(dir,'writer.lock'),h=await acquireWriterLock(path); try{await h.writeFile(String(process.pid));return await fn()}
  finally{try{await h.close()}finally{try{await unlink(path)}catch(e){if(e.code!=='ENOENT')throw e}}}
}
export async function watchLocked(dir,{watch=false,interval=30,step,onError}){
  const stop=new AbortController(),cancel=()=>stop.abort(); process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  try{await withWriterLock(dir,async()=>{
      do{
        try{await step()}catch(e){await onError(e);if(!watch){process.exitCode=1;break}}
        if(watch&&!stop.signal.aborted)await sleep(interval*1000,undefined,{signal:stop.signal}).catch(e=>{if(e.name!=='AbortError')throw e});
      }while(watch&&!stop.signal.aborted); })}finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel)}
}
export function createTerminalRuntime({ROOT,DATA}){
  async function safeDataPath(path){const root=await realpath(DATA),p=await realpath(resolve(ROOT,path)),rel=relative(root,p);assert(rel&&!rel.startsWith('..')&&!isAbsolute(rel),'INVALID_DATA_PATH');return p}
  async function boundedRead(path,limit){const h=await open(path,'r');try{const st=await h.stat();assert(st.isFile()&&st.size<=limit,'EVIDENCE_SIZE_EXCEEDED');const bytes=Buffer.alloc(st.size+1);let n=0;while(n<bytes.length){const r=await h.read(bytes,n,bytes.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}assert(n===st.size,'EVIDENCE_SIZE_CHANGED');return bytes.subarray(0,n)}finally{await h.close()}}
  async function jsonBody(req){assert(req.headers['content-type']?.split(';')[0]==='application/json','JSON_REQUIRED');let size=0,parts=[];for await(const b of req){size+=b.length;assert(size<=32768,'BODY_TOO_LARGE');parts.push(b)}return JSON.parse(Buffer.concat(parts).toString('utf8'))}
  function run(args,script='analyze-state.mjs',timeout=30000){return new Promise((ok,fail)=>{const p=spawn(process.execPath,[join(ROOT,'research/live',script),...args],{cwd:ROOT,stdio:['ignore','pipe','pipe']});let parts=[],errParts=[],size=0,errSize=0,failed=false;const timer=setTimeout(()=>{failed=true;p.kill('SIGKILL')},timeout);p.stdout.on('data',b=>{size+=b.length;if(size>8*1024*1024){failed=true;p.kill('SIGKILL')}else parts.push(b)});p.stderr.on('data',b=>{if(errSize<4096){errParts.push(b.subarray(0,4096-errSize));errSize+=b.length}});p.once('error',e=>{clearTimeout(timer);fail(e)});p.once('close',code=>{clearTimeout(timer);try{assert(!failed,'ANALYSIS_TIMEOUT_OR_SIZE');const out=Buffer.concat(parts).toString('utf8');if(code!==0&&!out.trim()){const errText=Buffer.concat(errParts).toString('utf8').replace(/https?:\/\/\S+/gi,'[REDACTED_URL]').trim();throw Error('ANALYSIS_CHILD_FAILED_'+code+(errText?': '+errText.slice(0,160):''))}ok(JSON.parse(out))}catch(e){fail(e)}})})}
  function send(res,status,value){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value))}
  return {safeDataPath,boundedRead,jsonBody,run,send}; }
