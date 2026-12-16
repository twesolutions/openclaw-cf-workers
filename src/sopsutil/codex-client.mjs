// Same pinned installer on cold start and account-only live maintenance.
// No sign-in or config writes. OpenClaw checks compatibility before choosing PATH.
export default String.raw`
async function installCodex(){
 const {mkdtemp,writeFile,rename,symlink,rm,mkdir}=await import('node:fs/promises');
 const {createHash}=await import('node:crypto');
 const {execFile}=await import('node:child_process');
 const run=(await import('node:util')).promisify(execFile);
 const bin='/home/node/.local/bin',version='0.178.0';
 await mkdir(bin,{recursive:true});
 const dir=await mkdtemp('/home/node/.local/codex-');
 try{
  const archive=dir+'/client.tgz';
  const response=await fetch('https://registry.npmjs.org/@openai/codex/-/codex-'+version+'-linux-x64.tgz',{redirect:'error',signal:AbortSignal.timeout(120000)});
  if(!response.ok)throw Error('codex_download');
  const bytes=Buffer.from(await response.arrayBuffer());
  if(createHash('sha512').update(bytes).digest('base64')!=='B/+rnXGqC65TJO29PE38R2W/q+fdUe3l/+EMtStML5l2+0RHWO++8U2nOYMz26CYIeXO4b/m6eQluGbi9Upb+g==')throw Error('codex_integrity');
  await writeFile(archive,bytes,{mode:0o600});
  await run('tar',['-xzf',archive,'-C',dir,'--strip-components=3','package/vendor/x86_64-unknown-linux-musl'],{timeout:60000});
  await rm(archive);
  const exe=dir+'/bin/codex';
  if((await run(exe,['--version'],{timeout:5000})).stdout.trim()!=='codex-cli '+version)throw Error('codex_version');
  await symlink(exe,dir+'/current');
  await rename(dir+'/current',bin+'/codex');
  return version;
 }catch(error){await rm(dir,{recursive:true,force:true});throw error;}
}
`;
