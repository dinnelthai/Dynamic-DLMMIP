import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';

const require=createRequire(import.meta.url);
const PATCH_SCRIPT=fileURLToPath(new URL('../../scripts/patch-bigint-buffer.mjs',import.meta.url));

test('patch-bigint-buffer enforces unsigned width bounds and round-trips LE/BE values',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'patch-bigint-'));
  try{
    const target=join(dir,'node.js');
    await writeFile(target,'exports.toBigIntLE = function(){};');
    const res=spawnSync(process.execPath,[PATCH_SCRIPT,target],{encoding:'utf8'});
    assert.equal(res.status,0,res.stderr);
    const mod=require(target);

    // Width 0 accepts 0n and rejects >= 1n
    assert.equal(mod.toBufferLE(0n,0).length,0);
    assert.equal(mod.toBufferBE(0n,0).length,0);
    assert.equal(mod.toBigIntLE(Buffer.alloc(0)),0n);
    assert.equal(mod.toBigIntBE(Buffer.alloc(0)),0n);
    assert.throws(()=>mod.toBufferLE(1n,0),RangeError);
    assert.throws(()=>mod.toBufferBE(1n,0),RangeError);

    // Negative and invalid width reject with RangeError
    assert.throws(()=>mod.toBufferLE(-1n,8),RangeError);
    assert.throws(()=>mod.toBufferBE(-1n,8),RangeError);
    assert.throws(()=>mod.toBufferLE(0n,-1),RangeError);
    assert.throws(()=>mod.toBufferBE(0n,1.5),RangeError);

    // Boundary values for widths 1, 3, 8, 16 round-trip and overflow throws RangeError
    for(const width of [1,3,8,16]){
      const max=(1n<<BigInt(width*8))-1n;
      const zeroLe=mod.toBufferLE(0n,width);
      const zeroBe=mod.toBufferBE(0n,width);
      assert.equal(zeroLe.length,width);
      assert.equal(zeroBe.length,width);
      assert.equal(mod.toBigIntLE(zeroLe),0n);
      assert.equal(mod.toBigIntBE(zeroBe),0n);

      const maxLe=mod.toBufferLE(max,width);
      const maxBe=mod.toBufferBE(max,width);
      assert.equal(maxLe.length,width);
      assert.equal(maxBe.length,width);
      assert.equal(mod.toBigIntLE(maxLe),max);
      assert.equal(mod.toBigIntBE(maxBe),max);

      const overflow=max+1n;
      assert.throws(()=>mod.toBufferLE(overflow,width),RangeError);
      assert.throws(()=>mod.toBufferBE(overflow,width),RangeError);
    }

    // Specific endianness check
    assert.deepEqual([...mod.toBufferLE(0x010203n,3)],[0x03,0x02,0x01]);
    assert.deepEqual([...mod.toBufferBE(0x010203n,3)],[0x01,0x02,0x03]);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('installed bigint-buffer carries the overflow check if present',async()=>{
  const installed=fileURLToPath(new URL('./node_modules/bigint-buffer/dist/node.js',import.meta.url));
  let src='';
  try{src=await readFile(installed,'utf8');}catch(e){if(e?.code==='ENOENT')return;throw e;}
  assert.ok(src.includes('BigInt exceeds byte width'),'installed bigint-buffer should be patched');
  const mod=require(installed);
  assert.throws(()=>mod.toBufferLE(1n<<64n,8),RangeError);
  assert.throws(()=>mod.toBufferBE(1n<<128n,16),RangeError);
});
