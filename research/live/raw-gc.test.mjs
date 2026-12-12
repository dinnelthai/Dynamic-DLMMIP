import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectReferencedCaptures,pruneRawCaptures} from './raw-gc.mjs';

test('collectReferencedCaptures collects captures across streams, previousEvidence, recentHead, and history',()=>{
  const state={
    streams:{
      market:{evidence:{capture:'data/raw/accounts-1'}},
      'position:pos1':{
        evidence:{capture:'data/raw/accounts-2'},
        previousEvidence:{capture:'data/raw/accounts-3'}
      },
      'history:pool':{
        evidence:{
          capture:'data/raw/swaps-1',
          recentHead:{evidence:{capture:'data/raw/swaps-2'}}
        },
        previousEvidence:{
          capture:'data/raw/swaps-3',
          recentHead:{evidence:{capture:'data/raw/swaps-4'}}
        }
      },
      references:{evidence:{capture:'data/raw/references-1'}}
    },
    history:{
      pool:{records:[{signature:'s1',slot:1,capture:'data/raw/swaps-5'},{signature:'s2',slot:2,capture:null}]},
      pos1:{records:[{signature:'s3',slot:3,capture:'data/raw/swaps-6'}]}
    }
  };
  const refs=collectReferencedCaptures(state);
  assert.deepEqual([...refs].sort(),[
    'accounts-1','accounts-2','accounts-3',
    'references-1',
    'swaps-1','swaps-2','swaps-3','swaps-4','swaps-5','swaps-6'
  ]);
});

test('pruneRawCaptures deletes expired unreferenced capture dirs while preserving protected, recent, non-capture dirs, and dlmm-idl.json',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'raw-gc-'));
  try{
    const nowMs=1_700_000_000_000;
    const retentionMs=86_400_000;
    const oldSec=(nowMs-retentionMs-10_000)/1000;
    const freshSec=(nowMs-10_000)/1000;

    await writeFile(join(dir,'dlmm-idl.json'),'{"ok":true}');
    await utimes(join(dir,'dlmm-idl.json'),oldSec,oldSec);

    for(const name of ['accounts-old-unref','swaps-old-unref','references-old-unref','accounts-old-prot','accounts-fresh-unref','other-dir']){
      await mkdir(join(dir,name));
      await writeFile(join(dir,name,'manifest.json'),'{}');
      const t=name.includes('-old-')||name==='other-dir'?oldSec:freshSec;
      await utimes(join(dir,name),t,t);
    }

    const res=await pruneRawCaptures({
      rawDir:dir,
      protectedNames:new Set(['accounts-old-prot']),
      retentionMs,
      nowMs
    });

    assert.equal(res.scanned,5);
    assert.equal(res.protectedCount,1);
    assert.deepEqual([...res.deleted].sort(),['accounts-old-unref','references-old-unref','swaps-old-unref']);
    assert.deepEqual(res.errors,[]);

    assert.equal(await readFile(join(dir,'dlmm-idl.json'),'utf8'),'{"ok":true}');
    await stat(join(dir,'accounts-old-prot'));
    await stat(join(dir,'accounts-fresh-unref'));
    await stat(join(dir,'other-dir'));
    await assert.rejects(()=>stat(join(dir,'accounts-old-unref')),{code:'ENOENT'});
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('pruneRawCaptures enforces maxDirs on unreferenced dirs past minGraceMs without touching brand-new dirs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'raw-gc-max-'));
  try{
    const nowMs=1_700_000_000_000;
    const makeDir=async(name,ageMs)=>{
      await mkdir(join(dir,name));
      const t=(nowMs-ageMs)/1000;
      await utimes(join(dir,name),t,t);
    };
    await makeDir('accounts-1-oldest',500_000);
    await makeDir('accounts-2-mid',400_000);
    await makeDir('accounts-3-newer',300_000);
    await makeDir('accounts-4-brandnew',5_000);

    const res=await pruneRawCaptures({
      rawDir:dir,
      protectedNames:new Set(),
      retentionMs:86_400_000,
      maxDirs:2,
      minGraceMs:60_000,
      nowMs
    });

    assert.deepEqual([...res.deleted].sort(),['accounts-1-oldest','accounts-2-mid']);
    await assert.rejects(()=>stat(join(dir,'accounts-1-oldest')),{code:'ENOENT'});
    await assert.rejects(()=>stat(join(dir,'accounts-2-mid')),{code:'ENOENT'});
    await stat(join(dir,'accounts-3-newer'));
    await stat(join(dir,'accounts-4-brandnew'));
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});
