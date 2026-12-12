import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import vm from 'node:vm';
const source=await readFile('src/sopsutil/runtime.mjs','utf8');
const fn=source.match(/async function configureModels\(config\)\{[\s\S]*?\n\}/)?.[0];
assert.ok(fn);
const catalog=JSON.parse(await readFile('deploy/sopsutil/models.json','utf8'));
const make=fragment=>vm.runInNewContext('('+fn+')',{process:{env:{CLOUDFLARE_AI_API_TOKEN:'fixture-only'}},request:async()=>({status:200,json:async()=>structuredClone(fragment)})});
const retire=(ids)=>{const f=structuredClone(catalog);const p=f.models.providers['cloudflare-workers'];p.models=p.models.filter(m=>!ids.includes(m.id));for(const id of ids)delete f.agents.defaults.models['cloudflare-workers/'+id];return f;};
const KIMI='@cf/moonshotai/kimi-k2.6',QWQ='@cf/qwen/qwq-32b',GLM52='@cf/zai-org/glm-5.2';
test('retired catalog models leave the picker unless someone uses them; user aliases survive',async()=>{
 const config={models:{providers:structuredClone(catalog.models.providers)},agents:{defaults:{model:{primary:'cloudflare-workers/@cf/zai-org/glm-5.3',fallbacks:[]},models:{...structuredClone(catalog.agents.defaults.models),['cloudflare-workers/'+GLM52]:{alias:'My pick'}}},entries:{sopsutil:{model:{primary:'cloudflare-workers/'+QWQ,fallbacks:[]}}}}};
 await make(retire([KIMI,QWQ,GLM52]))(config);
 const hosted=config.models.providers['cloudflare-workers'].models.map(m=>m.id);
 assert.ok(!hosted.includes(KIMI),'unused retired model removed from provider');
 assert.ok(!Object.hasOwn(config.agents.defaults.models,'cloudflare-workers/'+KIMI),'its managed alias pruned');
 assert.ok(hosted.includes(QWQ),'a model an agent is using stays selectable');
 assert.ok(Object.hasOwn(config.agents.defaults.models,'cloudflare-workers/'+QWQ));
 assert.deepEqual(config.agents.defaults.models['cloudflare-workers/'+GLM52],{alias:'My pick'},'user-authored alias is never pruned');
 assert.equal(config.agents.defaults.model.primary,'cloudflare-workers/@cf/zai-org/glm-5.3');
 const once=JSON.stringify(config);await make(retire([KIMI,QWQ,GLM52]))(config);assert.equal(JSON.stringify(config),once,'idempotent across refreshes');
});
test('newly published catalog models appear with managed aliases; non-Cloudflare providers untouched',async()=>{
 const f=structuredClone(catalog);f.models.providers['cloudflare-workers'].models.push({id:'@cf/thinkingmachines/inkling-2-small',name:'thinkingmachines/inkling-2-small',api:'openai-completions',reasoning:true,input:['text'],contextWindow:1048576,maxTokens:8192,compat:{supportsTools:true}});
 f.agents.defaults.models['cloudflare-workers/@cf/thinkingmachines/inkling-2-small']={alias:'thinkingmachines/inkling-2-small (Cloudflare Neurons · postpaid)'};
 const config={models:{providers:{anthropic:{baseUrl:'https://native.fixture'},...structuredClone(catalog.models.providers)}},agents:{defaults:{models:{'anthropic/x':{alias:'Mine'}}}}};
 await make(f)(config);
 assert.ok(config.models.providers['cloudflare-workers'].models.some(m=>m.id==='@cf/thinkingmachines/inkling-2-small'));
 assert.ok(config.agents.defaults.models['cloudflare-workers/@cf/thinkingmachines/inkling-2-small']);
 assert.deepEqual(config.models.providers.anthropic,{baseUrl:'https://native.fixture'});assert.deepEqual(config.agents.defaults.models['anthropic/x'],{alias:'Mine'});
});
test('runtime refreshes the picker hourly and backs up every 30 minutes',()=>{
 assert.match(source,/setInterval\(\(\)=>refreshModels\(\)[^;]*,3600000\)/);
 assert.match(source,/setInterval\(\(\)=>checkpoint\(\)[^;]*,1800000\)/);
 assert.match(source,/clearInterval\(modelTimer\)/);
 const refresh=source.match(/async function refreshModels\(\)\{[\s\S]*?\n\}/)?.[0];assert.ok(refresh);
 assert.ok(refresh.indexOf('mtimeMs')<refresh.indexOf('rename('),'never overwrites a concurrent Gateway edit');
});
