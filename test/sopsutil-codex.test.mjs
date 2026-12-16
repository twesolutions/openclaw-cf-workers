import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import source from '../src/sopsutil/codex-client.mjs';
test('reject unverified Codex before extracting or changing PATH',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'codex-test-'));
 try{
  const install=new Function('fetch',source.replaceAll('/home/node/.local',dir)+';return installCodex()');
  await assert.rejects(install(async()=>new Response('corrupt')),/codex_integrity/);
  assert.deepEqual(await readdir(dir),['bin']);
  assert.deepEqual(await readdir(join(dir,'bin')),[]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
