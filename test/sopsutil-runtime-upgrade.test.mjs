import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import vm from 'node:vm';

const source=await readFile('src/sopsutil/runtime.mjs','utf8');
const teamsVersion=source.match(/const teamsVersion='([^']+)'/)?.[1];
assert.equal(teamsVersion,'2026.11.5');
const teamsIntegrity=source.match(/const teamsIntegrity='([^']+)'/)?.[1];
assert.equal(teamsIntegrity,'sha512-jDPxKnSKMFm5rtYyOVB6zfzYmTI5ZH35iaq/Sos1adEDM3IGWvXp5VIsfPEV93pUkEviIg6asOv93bDsvl/gpw==');
const teamsMigrationPath='/state/.bootstrap/teams-pre-migration-'+teamsVersion+'.json';
const migrationReceiptPath='/state/.bootstrap/native-migration-complete.json';
const completedReceipt={format:1,openclawVersion:'2026.11.5',teamsVersion};
const names=['migrateCore','installTeamsPlugin','main'];
const functions=names.map(name=>{
 const fn=source.match(new RegExp('async function '+name+'\\(\\)\\{[\\s\\S]*?\\n\\}'))?.[0];
 assert.ok(fn,name);return fn;
}).join('\n');
const initial={
 gateway:{auth:{mode:'password'},controlUi:{allowedOrigins:['https://sopsbot.tweai.dev']}},
 channels:{msteams:{enabled:true,customPreserved:'channel'},other:{enabled:false}},
 plugins:{entries:{msteams:{enabled:true,customPreserved:'plugin'},other:{enabled:false}}},
 agents:{defaults:{workspace:'/state/workspace-sopsutil'},entries:{sopsutil:{name:'Existing agent'}}},
};
function fixture({config=initial,client=null,doctorFailure=0,trusted=true,version='2026.11.5',integrity=teamsIntegrity,source:installSource='npm',runtimeVersion='2026.11.5',marker=false,dependenciesInstalled=true,routeChanged=false,receipt,validateFailure=false,fresh=false}={}){
 const events=[];let doctors=0;
 const files=new Map([['/state/openclaw.json',JSON.stringify(config)],['/app/package.json',JSON.stringify({version:runtimeVersion})]]);
 if(fresh)files.delete('/state/openclaw.json');
 if(marker)files.set('/state/.bootstrap/msteams-native-install-2026.11.5','official npm install\n');
 if(receipt!==undefined)files.set(migrationReceiptPath,typeof receipt==='string'?receipt:JSON.stringify(receipt));
 const env={PUBLIC_ORIGIN:'https://sopsbot.tweai.dev',npm_config_offline:'true'};
 const context={
  root:'/state',cli:'/app/openclaw.mjs',teamsVersion,teamsIntegrity,teamsMigrationPath,migrationReceiptPath,TWE_MEMBER_OBJECT_IDS:['fixture-member'],join,resolve,
  process:{env,on:()=>{}},console:{log:()=>{}},
  readFile:async path=>{if(!files.has(path))throw Object.assign(new Error('missing'),{code:'ENOENT'});return files.get(path);},
  writeFile:async(path,value,options)=>{assert.equal(options.mode,0o600);events.push(['write',path]);files.set(path,value);},
  stat:async path=>{if(files.has(path)||path.endsWith('/sopsutil/.git'))return {};throw Object.assign(new Error('missing'),{code:'ENOENT'});},
  mkdir:async()=>{},rm:async path=>{events.push(['remove',path]);files.delete(path);},
  watchGateway:()=>{},diagnostic:async stage=>events.push(['diagnostic',stage]),installGitHubCli:async()=>{},installCodex:async()=>client,codexVersion:null,restore:async()=>events.push(['restore']),
  configureModels:async c=>{c.models={providers:{cloudflare:{models:[],apiKey:{source:'env'}}}};c.agents.defaults.model={primary:'cloudflare/openai/gpt-6.1-sol'};},
  request:async path=>{assert.equal(path,'/seed');return {status:200,json:async()=>({})};},
  createServer:()=>({listen:()=>events.push(['listen']),close:()=>{}}),
  setInterval:()=>({unref:()=>{}}),clearInterval:()=>{},
  spawn:(_exe,args)=>{events.push(['spawn',...args]);return {on:()=>{}};},
  run:async args=>{
   events.push(['cli',...args]);
   if(args[0]==='doctor'){
    doctors++;const c=JSON.parse(files.get('/state/openclaw.json'));
    if(doctors===1&&!fresh){assert.equal(c.channels.msteams,undefined);assert.equal(c.plugins.entries.msteams.enabled,false);}
    else{assert.equal(c.channels.msteams.enabled,true);assert.equal(c.plugins.entries.msteams.enabled,true);}
    if(doctors===doctorFailure)throw new Error('migration_refused');
   }
   if(args[0]==='config'&&args[1]==='validate'){
    if(validateFailure)throw new Error('config_invalid');
    if(routeChanged){const c=JSON.parse(files.get('/state/openclaw.json'));c.channels.msteams.legacyWebhook.port=9999;files.set('/state/openclaw.json',JSON.stringify(c));}
   }
   if(args[0]==='plugins'&&args[1]==='install')dependenciesInstalled=true;
   if(args[0]==='plugins'&&args[1]==='inspect')return JSON.stringify({install:{source:installSource,version,integrity},plugin:{trustedOfficialInstall:trusted,dependencyStatus:{requiredInstalled:dependenciesInstalled}}});
   return '';
  },
 };
 const api=vm.runInNewContext(functions+'\n({'+names.join(',')+'})',context);
 return {api,files,events,env};
}
test('restored older state migrates without loading old Teams, then enabled-plugin state migrates before Gateway',async()=>{
 const f=fixture();await f.api.main();
 const steps=f.events.filter(e=>e[0]==='cli'||e[0]==='spawn').map(e=>e.slice(1).join(' '));
 assert.deepEqual(steps,[
  'doctor --fix --non-interactive',
  'plugins install npm:@openclaw/msteams@2026.11.5 --force --accept-capabilities',
  'plugins inspect msteams --json',
  'doctor --fix --non-interactive','config validate',
  '/app/openclaw.mjs gateway --bind lan --port 18789',
 ]);
 const saved=JSON.parse(f.files.get('/state/openclaw.json'));
 assert.equal(saved.channels.msteams.customPreserved,'channel');assert.equal(saved.plugins.entries.msteams.customPreserved,'plugin');
 assert.deepEqual(saved.channels.other,initial.channels.other);assert.deepEqual(saved.plugins.entries.other,initial.plugins.entries.other);
 assert.equal(saved.agents.entries.sopsutil.name,'SopsUtil Cloudflare');
 assert.equal(saved.agents.defaults.model.primary,'cloudflare/openai/gpt-6.1-sol');
 assert.equal(saved.gateway.auth.password.source,'env');assert.equal(saved.gateway.auth.password.id,'OPENCLAW_GATEWAY_PASSWORD');
 assert.equal(saved.channels.msteams.authType,'federated');assert.equal(saved.channels.msteams.groupPolicy,'disabled');
 assert.ok(f.files.has('/state/.bootstrap/msteams-native-install-2026.11.5'));
 assert.equal(f.files.has(teamsMigrationPath),false);
 assert.deepEqual(JSON.parse(f.files.get(migrationReceiptPath)),completedReceipt);
 assert.ok(f.events.findIndex(e=>e[0]==='write'&&e[1]===migrationReceiptPath)>f.events.findIndex(e=>e[0]==='cli'&&e[1]==='config'&&e[2]==='validate'));
 assert.ok(f.events.findIndex(e=>e[0]==='write'&&e[1]===migrationReceiptPath)>f.events.findIndex(e=>e[0]==='remove'&&e[1]===teamsMigrationPath));
 assert.equal(f.env.npm_config_offline,undefined);
});
test('a core migration refusal prevents plugin replacement and Gateway startup',async()=>{
 const f=fixture({doctorFailure:1});await assert.rejects(f.api.main(),/migration_refused/);
 assert.equal(f.events.some(e=>e[0]==='remove'||e[0]==='spawn'||e[0]==='listen'),false);
 assert.equal(f.files.has(migrationReceiptPath),false);
});
test('an enabled-plugin migration refusal prevents serving or Gateway startup',async()=>{
 const f=fixture({doctorFailure:2});await assert.rejects(f.api.main(),/migration_refused/);
 assert.equal(f.events.some(e=>e[0]==='spawn'||e[0]==='listen'),false);
 assert.equal(f.files.has(migrationReceiptPath),false);
});
test('untrusted or mismatched plugin install cannot receive a successful bootstrap marker',async()=>{
 for(const options of [{trusted:false},{version:'2026.11.1'},{integrity:'sha512-other'},{source:'clawhub'}]){
  const f=fixture(options);await assert.rejects(f.api.main(),/msteams_native_provenance_missing/);
  assert.equal(f.files.has('/state/.bootstrap/msteams-native-install-2026.11.5'),false);
  assert.equal(f.events.some(e=>e[0]==='spawn'),false);
 }
});
test('verified current plugin is reused after restore while Doctor still checks both state generations',async()=>{
 const f=fixture({marker:true});await f.api.main();
 assert.equal(f.events.some(e=>e[0]==='remove'&&e[1]==='/state/extensions/msteams'||e[0]==='cli'&&e[1]==='plugins'&&e[2]==='install'),false);
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='doctor').length,2);
});
test('a marker cannot suppress repair when restored native inspection reports missing plugin dependencies',async()=>{
 const f=fixture({marker:true,dependenciesInstalled:false});await f.api.main();
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='plugins'&&e[2]==='install').length,1);
});
test('failed-boot retry retains original Teams configuration rather than suppressed temporary config',async()=>{
 const first=fixture({doctorFailure:1});await assert.rejects(first.api.main(),/migration_refused/);
 const recovery=first.files.get(teamsMigrationPath);assert.ok(recovery);
 const retry=fixture({config:JSON.parse(first.files.get('/state/openclaw.json'))});
 retry.files.set(teamsMigrationPath,recovery);await retry.api.main();
 const saved=JSON.parse(retry.files.get('/state/openclaw.json'));
 assert.equal(saved.channels.msteams.customPreserved,'channel');assert.equal(saved.plugins.entries.msteams.customPreserved,'plugin');
 assert.equal(retry.files.has(teamsMigrationPath),false);
});

test('a changed native Teams callback route refuses Gateway startup and retains migration originals',async()=>{
 const f=fixture({routeChanged:true});await assert.rejects(f.api.main(),/teams_callback_route_changed/);
 assert.equal(f.events.some(e=>e[0]==='spawn'||e[0]==='listen'),false);assert.ok(f.files.has(teamsMigrationPath));
 assert.equal(f.files.has(migrationReceiptPath),false);
});

test('restoring a completed same-version bootstrap skips Doctor but preserves Teams, provenance and validation',async()=>{
 const first=fixture();await first.api.main();
 const f=fixture({config:JSON.parse(first.files.get('/state/openclaw.json')),marker:true,receipt:JSON.parse(first.files.get(migrationReceiptPath))});await f.api.main();
 const commands=f.events.filter(e=>e[0]==='cli').map(e=>e.slice(1).join(' '));
 assert.deepEqual(commands,['plugins inspect msteams --json','config validate']);
 const saved=JSON.parse(f.files.get('/state/openclaw.json'));
 assert.equal(saved.channels.msteams.customPreserved,'channel');assert.equal(saved.plugins.entries.msteams.customPreserved,'plugin');
 assert.equal(saved.channels.msteams.enabled,true);assert.equal(saved.plugins.entries.msteams.enabled,true);
 assert.equal(f.files.has(teamsMigrationPath),false);assert.ok(f.events.some(e=>e[0]==='spawn'));
});

test('wrong runtime, plugin, receipt format or malformed receipt requires both migration passes',async()=>{
 for(const receipt of [{...completedReceipt,openclawVersion:'2026.9.3'},{...completedReceipt,teamsVersion:'2026.9.3'},{...completedReceipt,format:0},'{invalid',null]){
  const f=fixture({marker:true,receipt});await f.api.main();
  assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='doctor').length,2);
  assert.deepEqual(JSON.parse(f.files.get(migrationReceiptPath)),completedReceipt);
 }
 const f=fixture({marker:true,receipt:completedReceipt,runtimeVersion:'2026.11.2'});await f.api.main();
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='doctor').length,2);
 assert.equal(JSON.parse(f.files.get(migrationReceiptPath)).openclawVersion,'2026.11.2');
 const unknown=fixture({runtimeVersion:null,receipt:completedReceipt});await assert.rejects(unknown.api.main(),/runtime_version_missing/);
 assert.equal(unknown.events.some(e=>e[0]==='cli'||e[0]==='spawn'),false);
});

test('fresh configuration cannot receive a completion receipt without a core migration pass',async()=>{
 const f=fixture({fresh:true});await f.api.main();
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='doctor').length,1);
 assert.equal(f.files.has(migrationReceiptPath),false);
});

test('pending recovery overrides a completed receipt and restores the original Teams settings',async()=>{
 const first=fixture({doctorFailure:1});await assert.rejects(first.api.main(),/migration_refused/);
 const f=fixture({config:JSON.parse(first.files.get('/state/openclaw.json')),marker:true,receipt:completedReceipt});
 f.files.set(teamsMigrationPath,first.files.get(teamsMigrationPath));await f.api.main();
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='doctor').length,2);
 assert.equal(JSON.parse(f.files.get('/state/openclaw.json')).channels.msteams.customPreserved,'channel');
 assert.equal(f.files.has(teamsMigrationPath),false);
});

test('a completed receipt still repairs missing dependencies and rejects untrusted Teams',async()=>{
 const f=fixture({marker:true,receipt:completedReceipt,dependenciesInstalled:false});await f.api.main();
 assert.equal(f.events.filter(e=>e[0]==='cli'&&e[1]==='plugins'&&e[2]==='install').length,1);
 assert.equal(f.events.some(e=>e[0]==='cli'&&e[1]==='doctor'),false);
 const untrusted=fixture({marker:true,receipt:completedReceipt,trusted:false});
 await assert.rejects(untrusted.api.main(),/msteams_native_provenance_missing/);
 assert.equal(untrusted.events.some(e=>e[0]==='spawn'||e[0]==='listen'),false);
});

test('failed final validation or callback invariant never records a completed migration',async()=>{
 const invalid=fixture({validateFailure:true});await assert.rejects(invalid.api.main(),/config_invalid/);
 assert.equal(invalid.files.has(migrationReceiptPath),false);assert.ok(invalid.files.has(teamsMigrationPath));
 const reused=fixture({marker:true,receipt:completedReceipt,validateFailure:true});await assert.rejects(reused.api.main(),/config_invalid/);
 const changed=fixture({marker:true,receipt:completedReceipt,routeChanged:true});await assert.rejects(changed.api.main(),/teams_callback_route_changed/);
 for(const f of [invalid,reused,changed])assert.equal(f.events.some(e=>e[0]==='spawn'||e[0]==='listen'),false);
});

test('verified Codex client activates discovery without overriding plugin policy or login settings',async()=>{
 for(const [client,policy,entry,expected] of [
  ['0.178.0',{},undefined,{enabled:true}],
  [null,{},undefined,undefined],
  ['0.178.0',{allow:['msteams']},undefined,undefined],
  ['0.178.0',{deny:['codex']},undefined,undefined],
  ['0.178.0',{}, {enabled:false},{enabled:false}],
  ['0.178.0',{}, {config:{appServer:{command:'custom'}}},{config:{appServer:{command:'custom'}}}],
 ]){
  const config=structuredClone(initial);
  Object.assign(config.plugins,policy);
  if(entry)config.plugins.entries.codex=entry;
  const f=fixture({config,client,receipt:completedReceipt});await f.api.main();
  const saved=JSON.parse(f.files.get('/state/openclaw.json'));
  assert.deepEqual(saved.plugins.entries.codex,expected);
  assert.deepEqual(saved.auth,initial.auth);
  assert.equal(saved.agents.defaults.model.primary,'cloudflare/openai/gpt-6.1-sol');
 }
});
