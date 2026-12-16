import {Container,getContainer,ContainerProxy,switchPort} from '@cloudflare/containers';
import codexClient from './codex-client.mjs';
import runtime from './runtime.mjs';
import neuronCutover from './neuron-cutover.mjs';
import nativePicker from './native-picker.mjs';
import modelConfig from '../../deploy/sopsutil/models.json';
import {buildSopsutilModels,fetchCatalogRows,PRIMARY,type ModelConfig} from './model-catalog.mjs';
import {hasApplicationAccess} from './access';
import {isBusinessHours} from './business-hours';
import {isBrowserNavigation,startingPage} from './starting-page';
export {ContainerProxy};
interface Env {SOPSUTIL_CONTAINER:DurableObjectNamespace<SopsutilContainer>;SOPSUTIL_DATA:R2Bucket;PUBLIC_ORIGIN:string;SOPSUTIL_ACCESS_AUD?:string;SOPSUTIL_CF_GATEWAY_PASSWORD?:string;SOPSUTIL_CF_AI_TOKEN?:string;SOPSUTIL_TEAMS_CERTIFICATE_B64?:string;}
// Live Cloudflare model catalog for the picker (2026-12-12). The static snapshot
// went stale (models retired, new ones missing). The container asks for /models at
// boot and hourly; the Worker rebuilds from Cloudflare's catalogs at most hourly,
// caches the last good build in R2, and never returns an empty or invalid list.
const MODEL_CACHE_KEY='config/model-catalog.json';
const MODEL_CACHE_TTL_MS=60*60*1000;
const MANAGED_PROVIDERS=['cloudflare','cloudflare-messages','cloudflare-workers'];
const staticModels=modelConfig as unknown as ModelConfig;
export function validModelConfig(config:unknown):config is ModelConfig{
 const c=config as ModelConfig|undefined;const providers=c?.models?.providers;
 if(!providers||Object.keys(providers).sort().join()!==MANAGED_PROVIDERS.join())return false;
 if(MANAGED_PROVIDERS.some(id=>!Array.isArray(providers[id]?.models)||!providers[id].models.length))return false;
 const total=MANAGED_PROVIDERS.reduce((n,id)=>n+providers[id].models.length,0);
 return total>=20&&typeof c?.agents?.defaults?.model?.primary==='string'&&!!c.agents.defaults.models;
}
// The default model stays selectable even if Cloudflare's catalog briefly omits it.
export function keepDefaultModel(config:ModelConfig):ModelConfig{
 const id=PRIMARY.slice('cloudflare-workers/'.length);const hosted=config.models.providers['cloudflare-workers'];
 if(hosted&&!hosted.models.some(m=>m.id===id)){
  const known=staticModels.models.providers['cloudflare-workers'].models.find(m=>m.id===id);
  if(known){hosted.models=[...hosted.models,known].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);config.agents.defaults.models[PRIMARY]??=staticModels.agents.defaults.models[PRIMARY];}
 }
 return config;
}
export async function liveModelConfig(env:Env,now=Date.now(),fetchImpl:typeof fetch=fetch):Promise<ModelConfig>{
 let cached:{fetchedAt?:string;config?:unknown}|null=null;
 try{const o=await env.SOPSUTIL_DATA.get(MODEL_CACHE_KEY);if(o)cached=await o.json();}catch{cached=null;}
 const age=now-Date.parse(cached?.fetchedAt??'');
 if(cached&&validModelConfig(cached.config)&&age>=0&&age<MODEL_CACHE_TTL_MS)return cached.config;
 try{
  const rows=await fetchCatalogRows(env.SOPSUTIL_CF_AI_TOKEN,fetchImpl);
  const config=keepDefaultModel(buildSopsutilModels(rows.external,rows.workers,{asOf:new Date(now).toISOString(),requireDefaults:false}));
  if(!validModelConfig(config))throw new Error('catalog_build_invalid');
  await env.SOPSUTIL_DATA.put(MODEL_CACHE_KEY,JSON.stringify({fetchedAt:new Date(now).toISOString(),config}),{httpMetadata:{contentType:'application/json'}});
  return config;
 }catch(e){
  console.error('model_catalog_refresh_failed',String((e as Error)?.message??e).slice(0,200));
  return cached&&validModelConfig(cached.config)?cached.config:staticModels;
 }
}
const LEGACY_ORIGIN='https://sopsutil-openclaw-dev.twe-technology-solutions.workers.dev';
// Native full backup create+verify+digest grows with retained state (493MB by
// 2026-11-18, ~3 minutes end to end). Keep a generous bound so routine and
// maintenance checkpoints do not fail merely because the archive grew.
const CHECKPOINT_PHASE_TIMEOUT_MS=900000;
// Real full-state archives are hundreds of MB; never publish a near-empty one.
const MIN_CHECKPOINT_BYTES=1024*1024;
// Failed routine checkpoints leave full archives behind (2026-12-10..12: ten
// ~650 MB files on a 12 GB disk). Archives older than this cannot belong to an
// in-flight checkpoint (create <= 15 min plus upload), so they are safe to prune.
const STALE_CHECKPOINT_MS=30*60*1000;
// Native: list /home/node/checkpoints/full-*.tar.gz newest first, delete all but the
// newest `keep` that are older than minAgeMs (only when apply), report disk space.
const CHECKPOINT_PRUNE_SCRIPT=`import{readdir,stat,unlink,statfs}from'node:fs/promises';const [keep,minAge,apply]=[Number(process.argv[1]),Number(process.argv[2]),process.argv[3]==='apply'];const dir='/home/node/checkpoints';const files=[];for(const name of await readdir(dir).catch(()=>[])){if(!/^full-[0-9a-f-]+\\.tar\\.gz$/.test(name))continue;const s=await stat(dir+'/'+name).catch(()=>null);if(s?.isFile())files.push({name,size:s.size,mtime:s.mtime.toISOString(),age:Date.now()-s.mtimeMs});}files.sort((a,b)=>b.mtime.localeCompare(a.mtime));const deleted=[],kept=[];for(const [i,f]of files.entries()){if(apply&&i>=keep&&f.age>=minAge){await unlink(dir+'/'+f.name);deleted.push({name:f.name,size:f.size,mtime:f.mtime});}else kept.push({name:f.name,size:f.size,mtime:f.mtime});}const d=await statfs('/home/node');console.log(JSON.stringify({deleted,kept,disk:{totalBytes:d.blocks*d.bsize,freeBytes:d.bavail*d.bsize}}));`;
const redact=(text:string,secret?:string)=>(secret?text.split(secret).join('[redacted]'):text).slice(0,1000);
export class SopsutilContainer extends Container<Env>{
 defaultPort=18789;
 requiredPorts=[18789,18790,3978];
 pingEndpoint='localhost/healthz';
 sleepAfter='15m';
 entrypoint=['node','--input-type=module','-e',codexClient+runtime];
 envVars={PUBLIC_ORIGIN:this.env.PUBLIC_ORIGIN,OPENCLAW_GATEWAY_PASSWORD:this.env.SOPSUTIL_CF_GATEWAY_PASSWORD??'',CLOUDFLARE_AI_API_TOKEN:this.env.SOPSUTIL_CF_AI_TOKEN??'',SOPSUTIL_TEAMS_CERTIFICATE_B64:this.env.SOPSUTIL_TEAMS_CERTIFICATE_B64??''};
 async onActivityExpired(){
  // Keep running if the checkpoint is unavailable; never deliberately sleep
  // with unsaved SQLite, configuration, or workspace state.
  const checkpoint=await this.containerFetch('http://localhost/checkpoint',{method:'POST'},18790);
  if(!checkpoint.ok)throw new Error('checkpoint_required_before_sleep');
  await this.stop('SIGTERM');
 }
 #wakeInFlight?:Promise<void>;
 // Single-flight normal start shared by the business-hours cron and the browser
 // starting page. Never starts while public starts are paused, never overrides the
 // entrypoint/environment, and returns once the start is issued; Gateway readiness
 // (restore/migration) follows inside the container.
 #wake():Promise<void>{
  this.#wakeInFlight??=(async()=>{
   if(await this.maintenancePaused())throw new Error('maintenance_paused');
   if(this.ctx.container?.running)return;
   try{await this.start(undefined,{portToCheck:this.defaultPort,retries:Math.ceil(60000/300),waitInterval:300});}
   catch(error){
    await this.env.SOPSUTIL_DATA.put('diagnostics/startup.json',JSON.stringify({at:new Date().toISOString(),source:'wake',message:redact(error instanceof Error?error.message:'',this.env.SOPSUTIL_CF_GATEWAY_PASSWORD)})).catch(()=>{});
    throw error;
   }
  })().finally(()=>{this.#wakeInFlight=undefined;});
  return this.#wakeInFlight;
 }
 async #requiredPortsAnswer():Promise<boolean>{
  const container=this.ctx.container;if(!container?.running)return false;
  for(const port of this.requiredPorts){
   try{const r=await container.getTcpPort(port).fetch('http://'+this.pingEndpoint,{signal:AbortSignal.timeout(2000)});await r.body?.cancel();}catch{return false;}
  }
  return true;
 }
 // Business-hours cron (account-internal; never routed publicly). Renews the idle
 // timer of a running container, or warm-starts a stopped one. Respects the
 // maintenance gate. Outside business hours the Worker never calls this.
 async keepAwake():Promise<{action:'paused'|'renewed'|'starting'|'started'}>{
  if(await this.maintenancePaused())return {action:'paused'};
  if(this.#wakeInFlight){await this.#wakeInFlight;return {action:'starting'};}
  if(this.ctx.container?.running){this.renewActivityTimeout();return {action:'renewed'};}
  await this.#wake();return {action:'started'};
 }
 // Browser navigation readiness: 'ready' only when every required port answers.
 // A stopped container is started (single-flight) and the caller shows the page.
 async browserStartup():Promise<'paused'|'ready'|'starting'>{
  if(await this.maintenancePaused())return 'paused';
  if(this.ctx.container?.running&&!this.#wakeInFlight)return await this.#requiredPortsAnswer()?'ready':'starting';
  const wake=this.#wake().catch(()=>{});
  let timer:ReturnType<typeof setTimeout>|null=null;
  await Promise.race([wake,new Promise(resolve=>{timer=setTimeout(resolve,8000);})]);clearTimeout(timer);
  return 'starting';
 }
 async diagnostics(){const r=await this.containerFetch('http://localhost/status',{},18790);return r.json();}
 async modelEnvironment(){return {containerRunning:this.ctx.container?.running??false,workerSecretPresent:!!this.env.SOPSUTIL_CF_AI_TOKEN,runtimeSecretPresent:!!this.envVars.CLOUDFLARE_AI_API_TOKEN,environmentNames:Object.keys(this.envVars)};}
 async maintenancePaused():Promise<boolean>{return await this.ctx.storage.get('sopsutil-maintenance-paused')===true;}
 async setMaintenancePaused(paused:boolean):Promise<void>{if(typeof paused!=='boolean')throw new Error('maintenance_pause_requires_boolean');await this.ctx.storage.put('sopsutil-maintenance-paused',paused);}
 async #nativeExec(args:string[],timeoutMS=240000){
  if(!this.ctx.container?.running)throw new Error('maintenance_requires_running');
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMS);
  try{const process=await this.ctx.container.exec(args,{env:{HOME:'/home/node',OPENCLAW_STATE_DIR:'/home/node/.openclaw',...this.envVars},signal:controller.signal});process.exitCode.then(()=>clearTimeout(timer),()=>clearTimeout(timer));return process;}catch(e){clearTimeout(timer);throw e;}
 }
 // Account-only RPC maintenance; never routed from the public Worker.
 async maintenanceInfo():Promise<unknown>{
  if(!this.ctx.container?.running)throw new Error('maintenance_requires_running');
  const process=await this.#nativeExec(['node','--input-type=module','-e',`import{readFile,readdir,stat}from'node:fs/promises';import{spawnSync}from'node:child_process';const root='/home/node/.openclaw';const c=JSON.parse(await readFile(root+'/openclaw.json','utf8'));const backups=[];for(const name of await readdir('/home/node/checkpoints').catch(()=>[])){const s=await stat('/home/node/checkpoints/'+name);if(s.isFile())backups.push({name,size:s.size});}console.log(JSON.stringify({version:spawnSync('node',['/app/openclaw.mjs','--version'],{encoding:'utf8'}).stdout.trim(),node:process.version,primary:c.agents?.defaults?.model,reloadMode:c.gateway?.reload?.mode??'hybrid',backups}));`],60000);
  const out=await process.output();if(out.exitCode!==0)throw new Error('maintenance_inspect_failed');return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 async #checkpointPrune(keep:number,minAgeMS:number,apply:boolean):Promise<{deleted:{name:string;size:number;mtime:string}[];kept:{name:string;size:number;mtime:string}[];disk:{totalBytes:number;freeBytes:number}}>{
  const process=await this.#nativeExec(['node','--input-type=module','-e',CHECKPOINT_PRUNE_SCRIPT,String(keep),String(minAgeMS),apply?'apply':'plan'],120000);
  const out=await process.output();if(out.exitCode!==0)throw new Error('checkpoint_prune_failed');return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 // Account-only: list leftover local checkpoint archives and disk space (read-only).
 async checkpointFiles(){return this.#checkpointPrune(0,STALE_CHECKPOINT_MS,false);}
 // Account-only: delete leftover local archives except the newest `keep`; never touches
 // archives younger than STALE_CHECKPOINT_MS (an in-flight checkpoint may own them).
 async pruneCheckpoints(keep:number){
  if(!Number.isInteger(keep)||keep<0||keep>10)throw new Error('keep_must_be_0_to_10');
  return this.#checkpointPrune(keep,STALE_CHECKPOINT_MS,true);
 }
 async configurePostpaidNeurons(apply=false):Promise<unknown>{
  if(typeof apply!=='boolean')throw new Error('boolean_required');
  const process=await this.#nativeExec(['node','--input-type=module','-e',neuronCutover,apply?'apply':'plan'],240000);
  const out=await process.output();if(out.exitCode!==0){let report;try{report=JSON.parse(new TextDecoder().decode(out.stdout));}catch{}throw new Error(report?.error??'native_neuron_configuration_failed');}
  return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 async configureNativePicker(apply=false):Promise<unknown>{
  if(typeof apply!=='boolean')throw new Error('boolean_required');
  const process=await this.#nativeExec(['node','--input-type=module','-e',nativePicker,apply?'apply':'plan'],240000);
  const out=await process.output();let result;try{result=JSON.parse(new TextDecoder().decode(out.stdout));}catch{}
  if(out.exitCode!==0||!result)throw new Error(result?.error??'native_picker_failed');return result;
 }
 // Private RPC only. Never accept a command, URL, model, or account from the caller.
 async codexCatalog(install=false){
  const script=codexClient+`
   const {readFile}=await import('node:fs/promises');
   const config=JSON.parse(await readFile('/home/node/.openclaw/openclaw.json','utf8'));
   const explicit=!!config.plugins?.entries?.codex?.config?.appServer?.command;
   process.env.PATH='/home/node/.local/bin:'+process.env.PATH;
   const {resolveCodexClientVersion}=await import('/app/dist/plugin-sdk/codex-client-version-runtime.js');
   let installed=null;
   if(process.argv[1]==='install'&&!explicit)installed=await installCodex();
   const selected=await resolveCodexClientVersion({config,env:process.env,agentDir:'/home/node/.openclaw/agents/sopsutil/agent'});
   const {execFile}=await import('node:child_process');
   const run=(await import('node:util')).promisify(execFile);
   const version=async()=> (await run('codex',['--version'],{timeout:5000})).stdout.trim();
   const binary=await version().catch(()=>null);
   const bundled=await import('node:fs/promises').then(fs=>fs.access('/app/dist/extensions/codex/client-version-api.js').then(()=>true,()=>false));
   const enabled=config.plugins?.entries?.codex?.enabled??null;
   let models=null;
   try{
    const params=JSON.stringify({agentId:'sopsutil',view:'all',refresh:true});
    const result=await run('node',['/app/openclaw.mjs','gateway','call','models.list','--params',params,'--timeout','60000','--json'],{timeout:90000,maxBuffer:8e6});
    const rows=JSON.parse(result.stdout).models;
    models=rows.filter(m=>m.provider==='openai'&&m.id.startsWith('gpt-6')).map(m=>m.id);
   }catch{}
   console.log(JSON.stringify({explicit,installed,binary,bundled,enabled,selected:selected??null,models}));
  `;
  const p=await this.#nativeExec(['node','--input-type=module','-e',script,install?'install':'catalog'],240000);
  const out=await p.output();if(out.exitCode!==0)throw Error('codex_catalog_check_failed');
  return JSON.parse(new TextDecoder().decode(out.stdout).trim().split('\n').pop()!);
 }
 async inspectNativeModels():Promise<unknown>{
  const process=await this.#nativeExec(['node','--input-type=module','-e',`import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';const c=JSON.parse(await readFile('/home/node/.openclaw/openclaw.json','utf8'));async function cli(args){const p=spawn('node',['/app/openclaw.mjs',...args],{stdio:['ignore','pipe','ignore']});let s='';const closed=new Promise(r=>p.on('close',r));for await(const b of p.stdout){s+=b;if(s.length>4e6)p.kill();}const code=await closed;if(code!==0)return {cliError:true,code};try{return JSON.parse(s);}catch{return {jsonError:true};}}const status=await cli(['models','status','--agent','sopsutil','--json']);const listed=await cli(['models','list','--all','--json']);const native=(listed.models??[]).filter(m=>String(m.key??m.id??'').startsWith('anthropic/')||(String(m.key??m.id??'').startsWith('openai/')||String(m.key??m.id??'').startsWith('openai-codex/')));console.log(JSON.stringify({config:{mode:c.models?.mode,defaultModel:c.agents?.defaults?.model,policy:c.agents?.defaults?.modelPolicy,rootPolicy:c.modelPolicy,aliases:Object.keys(c.agents?.defaults?.models??{}),agents:Object.fromEntries(Object.entries(c.agents?.entries??{}).map(([id,a])=>[id,{model:a.model,modelPolicy:a.modelPolicy}])),providers:Object.keys(c.models?.providers??{}),authProfiles:Object.entries(c.auth?.profiles??{}).map(([id,p])=>({id,provider:p.provider,mode:p.mode}))},status:{keys:Object.keys(status),defaultModel:status.defaultModel,resolvedDefault:status.resolvedDefault,authKeys:Object.keys(status.auth??{}),providers:status.auth?.providers?.map(p=>({provider:p.provider,effectiveKind:p.effective?.kind,profileCounts:p.profiles&&{count:p.profiles.count,oauth:p.profiles.oauth,token:p.profiles.token,apiKey:p.profiles.apiKey}})),oauthProfiles:status.auth?.oauth?.profiles?.map(p=>({provider:p.provider,profileId:p.profileId,type:p.type,status:p.status,expiresAt:p.expiresAt})),cliError:status.cliError},nativeModelCount:native.length,nativeModels:native.map(m=>({key:m.key??m.id,name:m.name,available:m.available,contextWindow:m.contextWindow,missing:m.missing})),listError:listed.cliError}));`],180000);
  const out=await process.output();if(out.exitCode!==0)throw new Error('native_model_inspection_failed');return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 async inspectNeuronRoute():Promise<unknown>{
  const process=await this.#nativeExec(['node','--input-type=module','-e',`import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';const c=JSON.parse(await readFile('/home/node/.openclaw/openclaw.json','utf8'));const r=await fetch('https://api.cloudflare.com/client/v4/accounts/6eef883dec740547667d5a2522924a3b/ai/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+process.env.CLOUDFLARE_AI_API_TOKEN,'Content-Type':'application/json','cf-aig-gateway-id':'default'},body:JSON.stringify({model:'@cf/zai-org/glm-5.3',messages:[{role:'user',content:'Reply exactly OK.'}],max_tokens:256,stream:false}),signal:AbortSignal.timeout(60000)});let b;try{b=await r.json();}catch{b={};}const safe=value=>{let s=String(value??'');for(const[k,v]of Object.entries(process.env))if(v&&/PASSWORD|TOKEN|SECRET|KEY|CERTIFICATE/i.test(k))s=s.split(v).join('[redacted]');return s.slice(0,1000);};const child=spawn('node',['/app/openclaw.mjs','sessions','--all-agents','--limit','all','--json'],{stdio:['ignore','pipe','ignore']});let data='';for await(const t of child.stdout)data+=t;const inventory=JSON.parse(data);console.log(JSON.stringify({primary:c.agents?.defaults?.model,agents:Object.fromEntries(Object.entries(c.agents?.entries??{}).map(([id,a])=>[id,{model:a.model}])),providers:Object.fromEntries(Object.entries(c.models?.providers??{}).map(([id,p])=>[id,{baseUrl:p.baseUrl,api:p.api,modelCount:p.models?.length}])),sessions:(inventory.sessions??[]).map(s=>({key:s.key,agentId:s.agentId,sessionId:s.sessionId,model:s.model,modelProvider:s.modelProvider,modelOverride:s.modelOverride,providerOverride:s.providerOverride})),probe:{status:r.status,model:b.model,choices:b.choices?.length,textPresent:!!b.choices?.[0]?.message?.content,usage:b.usage,error:b.error?{code:b.error.code,type:b.error.type,message:safe(b.error.message)}:undefined,errors:b.errors?.map(e=>({code:e.code,message:safe(e.message),extra:e.extra}))}}));`],150000);
  const out=await process.output();if(out.exitCode!==0)throw new Error('neuron_route_inspection_failed');return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 async verifyDefaultModel():Promise<unknown>{
  const process=await this.#nativeExec(['node','--input-type=module','-e',`import{spawn}from'node:child_process';async function cli(args){const c=spawn('node',['/app/openclaw.mjs',...args],{stdio:['ignore','pipe','pipe']});let errors='';c.stderr.on('data',b=>errors=(errors+b).slice(-3000));const closed=new Promise(r=>c.on('close',r));let s='';for await(const b of c.stdout){s+=b;if(s.length>4e6)throw Error('diagnostic_output_limit');}const code=await closed;let value;try{value=JSON.parse(s);}catch{value=null;}if(code!==0||!value){for(const [key,secret]of Object.entries(process.env))if(secret&&/PASSWORD|TOKEN|SECRET|API_KEY|PRIVATE_KEY|CERTIFICATE|CREDENTIAL/i.test(key))errors=errors.split(secret).join('[redacted]');errors=errors.replace(/https?:[^ ]+/g,'[url]').replace(/[A-Za-z0-9_+=/-]{30,}/g,'[opaque]');console.log(JSON.stringify({error:code!==0?'diagnostic_cli_failed':'diagnostic_json_failed',stage:args[0],code,stderr:errors,stdoutLength:s.length,stdoutJsonStart:s.trimStart().startsWith('{')}));process.exit(0);}return value;}const checked=await cli(['models','status','--agent','sopsutil','--json']);const results=checked.auth?.probes?.results??checked.probes?.results??[];const probe={defaultModel:checked.defaultModel,resolvedDefault:checked.resolvedDefault,targetCount:results.length,results:results.map(r=>({provider:r.provider,model:r.model,status:r.status,latencyMs:r.latencyMs}))};if(results.some(r=>r.status!=='ok')){console.log(JSON.stringify({probe,botTurn:null}));process.exit(0);}const b=await cli(['agent','--agent','sopsutil','--session-id','6cf46b4a-d94b-433a-b604-02c164b46aef','--message','Diagnostic only: reply exactly SOPS_MODEL_OK. Do not call tools or send any message elsewhere.','--timeout','60','--json']);const r=b.result??b;const m=r.meta??b.meta??{};console.log(JSON.stringify({probe,botTurn:{ok:(r.payloads??b.payloads??[]).some(p=>p.text?.trim()==='SOPS_MODEL_OK'),provider:m.agentMeta?.provider??m.provider,model:m.agentMeta?.model??m.model,durationMs:m.durationMs,status:b.status}}));`],150000);
  const out=await process.output();if(out.exitCode!==0)throw new Error('native_model_verification_failed');return JSON.parse(new TextDecoder().decode(out.stdout));
 }
 async checkpointArchive(preserve=true):Promise<{ok:boolean;key:string;size:number;sha256:string;createdAt:string}>{
  if(!this.ctx.container?.running)throw new Error('checkpoint_requires_running');
  // A running container may still be restoring state during bootstrap; archiving then
  // captures an empty state directory (observed 2026-11-19: 581 bytes). The runtime
  // status server listens only after restore, migrations and validation complete.
  const ready=await this.ctx.container.getTcpPort(18790).fetch('http://localhost/status').catch(()=>null);
  if(!ready?.ok)throw new Error('checkpoint_requires_ready_runtime');
  await ready.body?.cancel();
  // Reclaim space from earlier failed checkpoints first; never block a checkpoint on it.
  await this.#checkpointPrune(0,STALE_CHECKPOINT_MS,true).catch(()=>null);
  const process=await this.#nativeExec(['node','--input-type=module','-e',`import{spawn}from'node:child_process';import{stat,mkdir,rename}from'node:fs/promises';import{createReadStream}from'node:fs';import{createHash,randomUUID}from'node:crypto';const directory='/home/node/checkpoints';const existing=await stat(directory).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});if(existing&&!existing.isDirectory()){if(!existing.isFile())throw Error('checkpoint_path_not_regular');await rename(directory,'/home/node/checkpoints-preserved-'+randomUUID()+'.tar.gz');}await mkdir(directory,{recursive:true,mode:0o700});const archive=directory+'/full-'+randomUUID()+'.tar.gz';const child=spawn('node',['/app/openclaw.mjs','backup','create','--output',archive,'--verify','--json'],{stdio:['ignore','pipe','pipe']});let errors='';child.stderr.on('data',b=>errors=(errors+b).slice(-2000));const closed=new Promise(r=>child.on('close',r));let data='';for await(const b of child.stdout)data+=b;const code=await closed;if(code!==0){for(const [key,secret]of Object.entries(process.env))if(secret&&/PASSWORD|TOKEN|SECRET|API_KEY|PRIVATE_KEY|CERTIFICATE|CREDENTIAL/i.test(key))errors=errors.split(secret).join('[redacted]');errors=errors.replace(/https?:[^ ]+/g,'[url]').replace(/[A-Za-z0-9_+=/-]{30,}/g,'[opaque]');console.log(JSON.stringify({error:'native_backup_cli_failed',code,stderr:errors}));process.exit(0);}const b=JSON.parse(data);if(!b.verified||b.dryRun||b.onlyConfig||b.includeWorkspace!==true||!b.assets?.some(a=>a.kind==='state'&&a.sourcePath==='/home/node/.openclaw')||!b.archivePath?.startsWith('/home/node/checkpoints/'))throw Error('full_verified_backup_required');const size=(await stat(b.archivePath)).size;const h=createHash('sha256');for await(const data of createReadStream(b.archivePath))h.update(data);console.log(JSON.stringify({archivePath:b.archivePath,size,sha256:h.digest('hex'),createdAt:b.createdAt,verified:true}));`],CHECKPOINT_PHASE_TIMEOUT_MS);
  const out=await process.output();if(out.exitCode!==0)throw new Error('native_checkpoint_failed');
  const report=JSON.parse(new TextDecoder().decode(out.stdout));if(report.error)throw new Error(JSON.stringify(report));if(!report.size||report.size<MIN_CHECKPOINT_BYTES||report.size>2*1024*1024*1024)throw new Error('checkpoint_size_invalid');
  const key=preserve?'backups/verified-'+new Date().toISOString().replace(/[:.]/g,'-')+'.tar.gz':'backups/latest.tar.gz';
  for(const destination of preserve?[key,'backups/latest.tar.gz']:[key]){
   const copy=await this.#nativeExec(['cat',report.archivePath],CHECKPOINT_PHASE_TIMEOUT_MS);
   if(!copy.stdout)throw new Error('checkpoint_stream_missing');const stream=new FixedLengthStream(report.size);
   const [,stored,exitCode]=await Promise.all([copy.stdout.pipeTo(stream.writable),this.env.SOPSUTIL_DATA.put(destination,stream.readable,{sha256:report.sha256,customMetadata:{sha256:report.sha256,createdAt:report.createdAt}}),copy.exitCode]);
   if(exitCode!==0||!stored)throw new Error('checkpoint_stream_failed');
   const head=await this.env.SOPSUTIL_DATA.head(destination);if(head?.size!==report.size||head?.customMetadata?.sha256!==report.sha256)throw new Error('checkpoint_readback_failed');
  }
  // Remove only the archive generated by this invocation, and only after every
  // required R2 destination has passed size/digest metadata readback.
  const cleanup=await this.#nativeExec(['node','--input-type=module','-e',`import{unlink}from'node:fs/promises';import{dirname}from'node:path';const path=process.argv[1];if(dirname(path)!=='/home/node/checkpoints')throw Error('checkpoint_cleanup_path_invalid');await unlink(path);`,report.archivePath]);
  if(await cleanup.exitCode!==0)throw new Error('checkpoint_cleanup_failed');
  return {ok:true,key,size:report.size,sha256:report.sha256,createdAt:report.createdAt};
 }
 async checkpointAndStop():Promise<unknown>{const checkpoint=await this.checkpointArchive();await this.stop('SIGTERM');return checkpoint;}
 async msteamsStatus(){const r=await this.containerFetch('http://localhost/msteams-status',{},18790);return r.json();}
 async checkpointAndRestart(){const r=await this.containerFetch('http://localhost/checkpoint',{method:'POST'},18790);if(!r.ok)throw new Error('checkpoint_required_before_restart');const result=await r.json();await this.stop('SIGTERM');return result;}
}
SopsutilContainer.outboundByHost={
 'sopsutil-storage.internal':async(request,env:Env)=>{
  const path=new URL(request.url).pathname;
  if(path==='/models'&&request.method==='GET')return Response.json(await liveModelConfig(env),{headers:{'Cache-Control':'no-store'}});
  if(path==='/checkpoint-native'&&request.method==='POST'){
   const container=getContainer(env.SOPSUTIL_CONTAINER,'sopsutil-development');
   return Response.json(await container.checkpointArchive(false));
  }
  if(request.method==='GET'&&(path==='/seed'||path==='/source'||path==='/backup'||path==='/gh'||path==='/msteams')){
   const key=path==='/msteams'?'bootstrap/openclaw-msteams-2026.9.3-bundle.tgz':path==='/gh'?'bootstrap/gh-2.100.0-linux-amd64':path==='/seed'?'bootstrap/seed.json':path==='/source'?'bootstrap/source.bundle':'backups/latest.tar.gz';
   const object=await env.SOPSUTIL_DATA.get(key);return object?new Response(object.body,{headers:{'Cache-Control':'no-store'}}):new Response('Missing',{status:404});
  }
  if(path==='/backup'&&request.method==='PUT'){
   const bytes=await request.arrayBuffer();if(bytes.byteLength>90*1024*1024)return new Response('Too large',{status:413});
   const checksum=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
   await env.SOPSUTIL_DATA.put('backups/latest.tar.gz',bytes,{customMetadata:{sha256:checksum,createdAt:new Date().toISOString()}});
   return Response.json({ok:true});
  }
  if(path==='/diagnostic'&&request.method==='PUT'){
   const bytes=await request.arrayBuffer();if(bytes.byteLength>4096)return new Response('Too large',{status:413});
   await env.SOPSUTIL_DATA.put('diagnostics/runtime.json',bytes,{customMetadata:{createdAt:new Date().toISOString()}});return Response.json({ok:true});
  }
  return new Response('Forbidden',{status:403});
 }
};
export default {async scheduled(controller:ScheduledController,env:Env):Promise<void>{
 // Approved 2026-11-20: stay awake Mon-Fri 07:00-18:00 Pacific. Outside that
 // window do nothing at all, so the normal 15-minute idle sleep resumes.
 if(!isBusinessHours(controller.scheduledTime)||!env.SOPSUTIL_CF_GATEWAY_PASSWORD)return;
 const container=getContainer(env.SOPSUTIL_CONTAINER,'sopsutil-development');
 let result:{action:string;error?:string};
 try{result=await container.keepAwake();}catch(error){result={action:'failed',error:redact(error instanceof Error?error.message:'',env.SOPSUTIL_CF_GATEWAY_PASSWORD)};}
 await env.SOPSUTIL_DATA.put('diagnostics/keep-awake.json',JSON.stringify({at:new Date().toISOString(),scheduledTime:new Date(controller.scheduledTime).toISOString(),cron:controller.cron,...result}));
},
async fetch(request:Request,env:Env,ctx:ExecutionContext & {access?:{aud:string}}):Promise<Response>{
 const url=new URL(request.url);
 // Only the canonical hostname and the original signed Teams callback exist.
 // Preview URLs and alternate hostnames must never bypass hostname Access.
 const isLegacy=url.origin===LEGACY_ORIGIN;
 if(url.origin!==env.PUBLIC_ORIGIN&&!isLegacy)return new Response('Forbidden',{status:403});
 if(url.pathname.startsWith('/__restart-')||url.pathname.startsWith('/_deployment/'))return new Response('Not found',{status:404});
 const isTeamsWebhook=isLegacy&&url.pathname==='/api/messages';
 // The exact Bot Framework webhook retains its separate Microsoft signature
 // validation at port 3978. It grants no browser or Gateway API access.
 if(isTeamsWebhook){
  if(request.method!=='POST'||url.search)return new Response('Method not allowed',{status:405,headers:{Allow:'POST','Cache-Control':'no-store'}});
  const contentType=request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
  if(contentType!=='application/json')return new Response('Unsupported media type',{status:415,headers:{'Cache-Control':'no-store'}});
  const length=Number(request.headers.get('content-length')??'0');
  if(Number.isFinite(length)&&length>1024*1024)return new Response('Too large',{status:413,headers:{'Cache-Control':'no-store'}});
  if(!/^Bearer \S+$/i.test(request.headers.get('authorization')??''))return new Response('Unauthorized',{status:401,headers:{'Cache-Control':'no-store'}});
 }else{
  if(!hasApplicationAccess(ctx,env.SOPSUTIL_ACCESS_AUD))return new Response('Cloudflare One access required',{status:403,headers:{'Cache-Control':'no-store'}});
  if(isLegacy){
   if(request.method!=='GET'&&request.method!=='HEAD')return new Response('Method not allowed',{status:405,headers:{Allow:'GET, HEAD','Cache-Control':'no-store'}});
   const destination=new URL(env.PUBLIC_ORIGIN);destination.pathname=url.pathname;destination.search=url.search;
   return new Response(null,{status:308,headers:{Location:destination.href,'Cache-Control':'no-store'}});
  }
 }
 if(!env.SOPSUTIL_CF_GATEWAY_PASSWORD)return new Response('Secure bootstrap pending',{status:503,headers:{'Cache-Control':'no-store'}});
 const container=getContainer(env.SOPSUTIL_CONTAINER,'sopsutil-development');
 if(await container.maintenancePaused())return Response.json({ok:false,error:'upgrade_in_progress'},{status:503,headers:{'Cache-Control':'no-store'}});
 if(!isTeamsWebhook&&isBrowserNavigation(request)){
  // A Durable Object still on older code (gradual code update) lacks this RPC;
  // fall back to the original wait-for-ready path rather than failing the page.
  const startup=await container.browserStartup().catch(()=>'unknown' as const);
  if(startup==='paused')return Response.json({ok:false,error:'upgrade_in_progress'},{status:503,headers:{'Cache-Control':'no-store'}});
  if(startup==='starting')return startingPage();
 }
 try{
  try{await container.startAndWaitForPorts({cancellationOptions:{portReadyTimeoutMS:900000,instanceGetTimeoutMS:60000}});}catch(first){
   if(!/not running/i.test(first instanceof Error?first.message:''))throw first;
   if(await container.maintenancePaused())return Response.json({ok:false,error:'upgrade_in_progress'},{status:503,headers:{'Cache-Control':'no-store'}});
   await container.start();
   await container.startAndWaitForPorts({cancellationOptions:{portReadyTimeoutMS:900000,instanceGetTimeoutMS:60000}});
  }
 }catch(error){
  const text=error instanceof Error?error.message:'';
  await env.SOPSUTIL_DATA.put('diagnostics/startup.json',JSON.stringify({at:new Date().toISOString(),message:text.split(env.SOPSUTIL_CF_GATEWAY_PASSWORD).join('[redacted]').slice(0,1000)}));
  const category=/image/i.test(text)?'image_start_failed':/port/i.test(text)?'port_not_ready':/timeout|timed out/i.test(text)?'startup_timeout':/exited|exit code/i.test(text)?'process_exited':'container_start_failed';
  return Response.json({ok:false,error:category},{status:503,headers:{'Cache-Control':'no-store'}});
 }
 const clean=new Request(request);for(const name of ['forwarded','x-forwarded-for','x-real-ip','x-forwarded-user','cf-access-authenticated-user-email','x-openclaw-scopes','cf-container-target-port'])clean.headers.delete(name);
 clean.headers.set('X-Forwarded-For',request.headers.get('CF-Connecting-IP')!);
 clean.headers.set('X-Forwarded-Proto','https');clean.headers.set('X-Forwarded-Host',url.host);
 return container.fetch(isTeamsWebhook?switchPort(clean,3978):clean);
}};
