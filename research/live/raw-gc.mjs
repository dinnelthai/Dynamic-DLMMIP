import {readdir,rm,stat} from 'node:fs/promises';
import {basename,join} from 'node:path';

const CAPTURE_DIR_RE=/^(?:accounts|swaps|references)-[A-Za-z0-9_-]+$/;

function addCapture(set,value){
  if(typeof value!=='string'||!value)return;
  const name=basename(value.replaceAll('\\','/'));
  if(name)set.add(name);
}

export function collectReferencedCaptures(state){
  const protectedNames=new Set();
  if(!state||typeof state!=='object')return protectedNames;
  for(const stream of Object.values(state.streams??{})){
    if(!stream||typeof stream!=='object')continue;
    addCapture(protectedNames,stream.evidence?.capture);
    addCapture(protectedNames,stream.evidence?.recentHead?.evidence?.capture);
    addCapture(protectedNames,stream.previousEvidence?.capture);
    addCapture(protectedNames,stream.previousEvidence?.recentHead?.evidence?.capture);
  }
  for(const entry of Object.values(state.history??{})){
    if(!entry||typeof entry!=='object'||!Array.isArray(entry.records))continue;
    for(const rec of entry.records)addCapture(protectedNames,rec?.capture);
  }
  return protectedNames;
}

export async function pruneRawCaptures({
  rawDir,
  protectedNames=new Set(),
  retentionMs=86400_000,
  maxDirs=null,
  nowMs=Date.now(),
  minGraceMs=60_000
}){
  const result={scanned:0,protectedCount:0,deleted:[],errors:[]};
  let entries;
  try{
    entries=await readdir(rawDir,{withFileTypes:true});
  }catch(e){
    if(e?.code==='ENOENT')return result;
    throw e;
  }
  const unreferenced=[];
  for(const entry of entries){
    if(!entry.isDirectory())continue;
    if(!CAPTURE_DIR_RE.test(entry.name))continue;
    result.scanned++;
    if(protectedNames.has(entry.name)){
      result.protectedCount++;
      continue;
    }
    const dirPath=join(rawDir,entry.name);
    try{
      const st=await stat(dirPath);
      const age=nowMs-st.mtimeMs;
      unreferenced.push({name:entry.name,path:dirPath,mtimeMs:st.mtimeMs,age});
    }catch(e){
      if(e?.code!=='ENOENT')result.errors.push({name:entry.name,error:e?.message??String(e)});
    }
  }
  const toDelete=new Map();
  const remaining=[];
  for(const item of unreferenced){
    if(item.age>=retentionMs)toDelete.set(item.name,item);
    else remaining.push(item);
  }
  if(Number.isInteger(maxDirs)&&maxDirs>0&&remaining.length>maxDirs){
    remaining.sort((a,b)=>a.mtimeMs-b.mtimeMs);
    let excess=remaining.length-maxDirs;
    for(const item of remaining){
      if(excess<=0)break;
      if(item.age>=minGraceMs){
        toDelete.set(item.name,item);
        excess--;
      }
    }
  }
  for(const item of toDelete.values()){
    try{
      await rm(item.path,{recursive:true,force:true});
      result.deleted.push(item.name);
    }catch(e){
      result.errors.push({name:item.name,error:e?.message??String(e)});
    }
  }
  return result;
}
