import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
const bundle=await build({entryPoints:['src/sopsutil/index.ts'],bundle:true,write:false,format:'esm',plugins:[{name:'container-stub',setup(b){b.onResolve({filter:/^@cloudflare\/containers$/},()=>({path:'container',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'export class Container{constructor(){this.env={};}};export class ContainerProxy{};export function getContainer(){};export function switchPort(){};'}));b.onLoad({filter:/\/sopsutil\/runtime\.mjs$/},()=>({contents:'export default "not-executed";'}));}}]});
const mod=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const {liveModelConfig,validModelConfig}=mod;
const NOW=Date.parse('2026-12-12T22:00:00Z');
const hosted=(name,props={})=>({name,task:{name:'Text Generation'},properties:Object.entries({function_calling:'true',context_window:'131072',...props}).map(([property_id,value])=>({property_id,value}))});
const external=(id,formats=['chat-completions'])=>({model_id:id,name:id,task:'Text Generation',request_formats:formats,metadata:{}});
const workers=[...Array.from({length:15},(_,i)=>hosted('@cf/org/m'+i)),hosted('@cf/thinkingmachines/inkling-2-small',{context_window:'1048576'}),hosted('@cf/zai-org/glm-5.3')];
const ext=[...Array.from({length:6},(_,i)=>external('openai/x'+i)),external('anthropic/c1',['anthropic-messages']),external('anthropic/c2',['anthropic-messages'])];
function env({cache=null,token='fixture'}={}){const stored=new Map();if(cache)stored.set('config/model-catalog.json',JSON.stringify(cache));return {stored,env:{SOPSUTIL_CF_AI_TOKEN:token,SOPSUTIL_DATA:{async get(k){const v=stored.get(k);return v?{json:async()=>JSON.parse(v)}:null;},async put(k,v){stored.set(k,v);}}}};}
function fetcher({fail=false,workersRows=workers,externalRows=ext}={}){const calls=[];const f=async(url,init)=>{calls.push(url);assert.equal(init.headers.Authorization,'Bearer fixture');if(fail)return new Response('{}',{status:503});const rows=url.includes('/ai/catalog/models')?externalRows:workersRows;return Response.json({success:true,result:rows,result_info:{total_count:rows.length}});};f.calls=calls;return f;}
const ids=c=>c.models.providers['cloudflare-workers'].models.map(m=>m.id);
test('stale or missing cache rebuilds from the live catalogs, caches it, and adds new models',async()=>{
 const {env:e,stored}=env();const f=fetcher();const c=await liveModelConfig(e,NOW,f);
 assert.ok(validModelConfig(c));assert.ok(ids(c).includes('@cf/thinkingmachines/inkling-2-small'));
 assert.ok(!ids(c).includes('@cf/moonshotai/kimi-k2.6'),'retired static models are not carried over');
 assert.equal(f.calls.length,2);const saved=JSON.parse(stored.get('config/model-catalog.json'));assert.equal(saved.fetchedAt,new Date(NOW).toISOString());
 assert.ok(c.agents.defaults.models['cloudflare-workers/@cf/thinkingmachines/inkling-2-small'].alias.includes('Cloudflare Neurons'));
});
test('a fresh cache (under one hour) is served without calling Cloudflare',async()=>{
 const {env:e}=env();const first=await liveModelConfig(e,NOW,fetcher());
 const {env:e2}=env({cache:{fetchedAt:new Date(NOW-30*60e3).toISOString(),config:first}});const f=fetcher();
 assert.deepEqual(await liveModelConfig(e2,NOW,f),first);assert.equal(f.calls.length,0);
 const {env:e3}=env({cache:{fetchedAt:new Date(NOW-61*60e3).toISOString(),config:first}});const g=fetcher();await liveModelConfig(e3,NOW,g);assert.equal(g.calls.length,2);
});
test('catalog failure serves the last good cache, else the bundled snapshot; never empty',async()=>{
 const {env:e}=env();const good=await liveModelConfig(e,NOW,fetcher());
 const {env:e2}=env({cache:{fetchedAt:new Date(NOW-5*3600e3).toISOString(),config:good}});
 assert.deepEqual(await liveModelConfig(e2,NOW,fetcher({fail:true})),good);
 const {env:e3}=env();const fallback=await liveModelConfig(e3,NOW,fetcher({fail:true}));
 assert.ok(validModelConfig(fallback));assert.ok(ids(fallback).includes('@cf/zai-org/glm-5.3'));
 const {env:e4}=env({token:''});assert.ok(validModelConfig(await liveModelConfig(e4,NOW,fetcher())));
});
test('an implausibly small catalog is rejected and the default model is always kept',async()=>{
 const {env:e,stored}=env();const tiny=await liveModelConfig(e,NOW,fetcher({workersRows:[hosted('@cf/org/only')],externalRows:[external('openai/one')]}));
 assert.ok(validModelConfig(tiny));assert.ok(!stored.has('config/model-catalog.json'),'invalid builds are never cached');
 const {env:e2}=env();const noDefault=await liveModelConfig(e2,NOW,fetcher({workersRows:workers.filter(w=>w.name!=='@cf/zai-org/glm-5.3')}));
 assert.ok(ids(noDefault).includes('@cf/zai-org/glm-5.3'));assert.equal(noDefault.agents.defaults.model.primary,'cloudflare-workers/@cf/zai-org/glm-5.3');
 assert.ok(noDefault.agents.defaults.models['cloudflare-workers/@cf/zai-org/glm-5.3']);
});
