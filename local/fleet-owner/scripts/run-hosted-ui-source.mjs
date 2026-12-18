#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,writeFile } from 'node:fs/promises';
import { existsSync,realpathSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { pathToFileURL,fileURLToPath } from 'node:url';
import { validateUiSourceManifest,qualifyUiSourceBatch,qualifyUiSourceReading,qualifyUiSourcePages,uiSourceBatchFormat,uiSourceLimit } from '../apps/backend/cloudflare/ui-source-feed.mjs';
import { snapshotDigest } from '../apps/backend/lib/store-snapshot.mjs';

const script=fileURLToPath(import.meta.url);
const scannerPath='tooling/scripts/ui-library-coverage.mjs';
const pin='8b72e59c188e06f79c9e58f7057f6c149af1d1fe';
const repositoryLimitKiB=512*1024,portfolioLimitKiB=3*1024*1024,objectLimitKiB=512*1024;
const gitEnvironment={PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_PROTOCOL_FROM_USER:'0',LC_ALL:'C.UTF-8'};
const gitFlags=['-c','core.hooksPath=/dev/null','-c','credential.helper=','-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false'];
const failed=(reason,status='unavailable')=>Object.assign(Error('Hosted source scan unavailable'),{reason,status});

// Each subprocess is isolated from OIDC/Actions tokens, has a bounded pipe and
// a process-group deadline (including any git subprocesses it starts).
function command(program,args,{cwd,timeout=120_000,limit=4*1024*1024}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(program,args,{cwd,env:gitEnvironment,stdio:['ignore','pipe','pipe'],detached:true});
    const chunks=[];let output=0,stderr=0,ended=false;
    const stop=error=>{if(ended)return;ended=true;clearTimeout(timer);try{process.kill(-child.pid,'SIGKILL');}catch{}reject(error);};
    const timer=setTimeout(()=>stop(failed('scan-limit','scan-failed')),timeout);
    child.stdout.on('data',chunk=>{output+=chunk.length;if(output>limit)stop(failed('scan-limit','scan-failed'));else chunks.push(chunk);});
    child.stderr.on('data',chunk=>{stderr+=chunk.length;if(stderr>limit)stop(failed('scan-limit','scan-failed'));});
    child.on('error',()=>stop(failed('scan-failed','scan-failed')));
    child.on('close',code=>{if(ended)return;ended=true;clearTimeout(timer);if(code!==0)reject(failed('scan-failed','scan-failed'));else resolve(Buffer.concat(chunks).toString('utf8'));});
  });
}
const git=(root,args,options)=>command('git',[...gitFlags,'-C',root,...args],options);
async function boundedJson(response){
  if(!response.ok)throw failed('public-source-unavailable');
  const reader=response.body.getReader(),chunks=[];let length=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>1024*1024)throw failed('public-source-unavailable');chunks.push(value);}}
  catch(error){void reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length)));
}
export async function repositoryMetadata(target,fetcher=fetch,token=process.env.FLEET_UI_GITHUB_METADATA_TOKEN){
  const url=`https://api.github.com/repos/${target.repository}`;
  const row=await boundedJson(await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(20_000),headers:{accept:'application/vnd.github+json','user-agent':'app-health-fleet-source-audit',...(token?{authorization:`Bearer ${token}`}:{})}}));
  if(row.private!==false||row.visibility!=='public'||row.id!==target.repositoryId||row.full_name?.toLowerCase()!==target.repository.toLowerCase()||row.default_branch!=='main'||!Number.isSafeInteger(row.size)||row.size<0)throw failed('public-source-unavailable');
  if(row.size>repositoryLimitKiB)throw failed('source-size-limit');
  return {sizeKiB:row.size};
}
export async function compactScan(root,target,collectorRoot){
  const source=await git(collectorRoot,['show',`${pin}:${scannerPath}`]);
  const {scanRepository}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const raw=scanRepository(root,{prefix:target.sourcePrefix,excludePrefixes:target.excludePrefixes});
  const documents=raw.surfaces.reduce((n,surface)=>n+surface.files.reduce((sum,file)=>sum+file.documents,0),0);
  return {projectId:target.projectId,observedAt:new Date().toISOString(),revision:raw.revision,status:raw.eligible?'source-estimate':documents&&!raw.omittedFiles?'no-eligible-controls':'not-measured',scannedFiles:raw.scannedFiles,omittedFiles:raw.omittedFiles,documents,shared:raw.shared,eligible:raw.eligible,surfaces:raw.surfaces.map(s=>({kind:s.kind,shared:s.shared,eligible:s.eligible,files:s.files.length,tokenFiles:s.tokenFiles,sharedBlocks:s.sharedBlocks}))};
}
async function inspectRemote(target,collectorRoot,scratch){
  const root=await mkdtemp(join(scratch,'source-'));
  // No checkout, hooks, submodules, credential helper, external repository
  // install, filters or application code. Only committed Git object reads.
  await command('git',[...gitFlags,'clone','--template=','--no-checkout','--no-tags','--single-branch','--branch','main','--depth=1','--filter=blob:limit=1048576','--no-recurse-submodules',`https://github.com/${target.repository}.git`,root],{timeout:180_000});
  const sizes=await git(root,['count-objects','-v']);
  const kib=['size','size-pack'].reduce((sum,key)=>sum+Number(sizes.match(new RegExp(`^${key}: (\\d+)$`,'m'))?.[1]??Infinity),0);
  if(kib>objectLimitKiB)throw failed('source-size-limit');
  const tree=await git(root,['ls-tree','-r','--name-only','-z','HEAD']);
  if(tree.split('\0').length>30_001)throw failed('scan-limit','scan-failed');
  const encoded=await command(process.execPath,[script,'scan',root,JSON.stringify(target),collectorRoot],{timeout:120_000,limit:256*1024});
  const result=JSON.parse(encoded);
  const current=(await git(root,['rev-parse','HEAD'])).trim();
  if(result.revision!==current)throw failed('scan-failed','scan-failed');
  return result;
}
export async function collectUiSource(manifest,{collectorRoot,appRoot,scratch,sourceRevision,metadata=repositoryMetadata,scan=inspectRemote}={}){
  if(manifest.collectorRevision!==pin)throw Error('Unexpected collector source revision');
  const rows=new Array(manifest.targets.length);let cursor=0,declaredKiB=0;
  const worker=async()=>{
    for(;;){const index=cursor++;if(index>=manifest.targets.length)return;const target=manifest.targets[index];
      try{const repo=await metadata(target);if(declaredKiB+repo.sizeKiB>portfolioLimitKiB)throw failed('source-size-limit');declaredKiB+=repo.sizeKiB;const raw=await scan(target,collectorRoot,scratch),now=new Date().toISOString();rows[index]=qualifyUiSourceReading(raw,target,{finishedAt:now,now});}
      catch(error){rows[index]={projectId:target.projectId,observedAt:new Date().toISOString(),status:error.status==='scan-failed'?'scan-failed':'unavailable',reason:error.reason??'scan-failed'};}
    }
  };
  let pageAudit=null;
  const audit=async()=>{
    try{
      const ownerRoot=join(appRoot,'local/fleet-owner');
      const actual=(await git(appRoot,['rev-parse','HEAD'])).trim();if(actual!==sourceRevision)throw Error('Wrong App Health revision');
      const output=join(scratch,'app-health-page-audit.json');
      await command(process.execPath,[join(ownerRoot,'apps/backend/scripts/ui-library-pages.mjs'),'--repo',ownerRoot,'--collector-repo',collectorRoot,'--collector-revision',pin,'--revision',sourceRevision,'--output',output],{timeout:120_000});
      const bytes=await readFile(output);if(bytes.length>uiSourceLimit)throw Error('App Health page audit exceeds limit');const now=new Date().toISOString();pageAudit=qualifyUiSourcePages(JSON.parse(bytes),manifest,now,now,sourceRevision);
    }catch{/* Missing page audit retains previous page evidence. */}
  };
  await Promise.all([...Array.from({length:4},worker),audit()]);
  const finishedAt=new Date().toISOString();
  return qualifyUiSourceBatch({format:uiSourceBatchFormat,stageId:manifest.stageId,seedDigest:manifest.seedDigest,manifestDigest:snapshotDigest(manifest),sourceRevision,finishedAt,rows,pageAudit},manifest,finishedAt,sourceRevision);
}
async function main(){
  const [mode,first,second,third]=process.argv.slice(2);
  if(mode==='scan'){
    const result=await compactScan(first,JSON.parse(second),third);process.stdout.write(JSON.stringify(result));return;
  }
  if(mode!=='collect'||!first||!second||!process.env.FLEET_UI_COLLECTOR_ROOT||!process.env.GITHUB_SHA)throw Error('Hosted source collector requires private target/output paths and exact source revision');
  const manifest=validateUiSourceManifest(JSON.parse(await readFile(first,'utf8')));
  if(manifest.stageId!==process.env.FLEET_STAGE_ID)throw Error('Unexpected hosted UI source owner');
  const scratch=await mkdtemp(join(dirname(resolve(second)),'ui-source-'));
  const result=await collectUiSource(manifest,{collectorRoot:resolve(process.env.FLEET_UI_COLLECTOR_ROOT),appRoot:resolve(import.meta.dirname,'../../..'),scratch,sourceRevision:process.env.GITHUB_SHA});
  const body=JSON.stringify(result);if(Buffer.byteLength(body)>uiSourceLimit)throw Error('Hosted UI source observations exceed limit');
  await writeFile(second,body,{mode:0o600,flag:'wx'});
  const count=result.rows.filter(row=>!['unavailable','scan-failed'].includes(row.status)).length;
  console.log(JSON.stringify({qualified:count,targets:result.rows.length,pageAudit:!!result.pageAudit}));
  if(count!==result.rows.length||!result.pageAudit)process.exitCode=1;
}
if(process.argv[1]&&existsSync(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href)await main();
