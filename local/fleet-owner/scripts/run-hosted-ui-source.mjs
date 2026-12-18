#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,writeFile } from 'node:fs/promises';
import { existsSync,realpathSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { pathToFileURL,fileURLToPath } from 'node:url';
import { validateUiSourceManifest,qualifyUiSourceBatch,qualifyUiSourceReading,qualifyUiSourcePages,isQualifiedUiReading,uiSourceBatchFormat,uiSourceLimit } from '../apps/backend/cloudflare/ui-source-feed.mjs';
import { snapshotDigest } from '../apps/backend/lib/store-snapshot.mjs';

const script=fileURLToPath(import.meta.url);
const scannerPath='tooling/scripts/ui-library-coverage.mjs';
const pin='8b72e59c188e06f79c9e58f7057f6c149af1d1fe';
const repositoryLimitKiB=512*1024,portfolioLimitKiB=3*1024*1024,objectLimitKiB=512*1024,decodedLimit=96*1024*1024;
// Match the pinned scanner's production source selection. Packed object size
// counts unique blobs; the decoded budget counts every selected path.
const sourceExtension=/\.(?:tsx|jsx|astro|html|vue|svelte|[cm]?[jt]s|swift)$/;
const skippedSource=/(?:^|\/)(?:\.fleet|node_modules|vendor|dist|build|\.build|\.next|\.astro|archives?|docs?|tests?|__tests__|fixtures?|examples?|tooling|storybook|preserved|generated|design-review|design-mockups|mockups)(?:\/|$)|(?:^|\/)artifacts\/design\/|\.(?:test|spec|stories)\./i;
const gitEnvironment={PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_PROTOCOL_FROM_USER:'0',LC_ALL:'C.UTF-8'};
const gitFlags=['-c','core.hooksPath=/dev/null','-c','credential.helper=','-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false'];
const failed=(reason,status='unavailable')=>Object.assign(Error('Hosted source scan unavailable'),{reason,status});

// Each subprocess is isolated from OIDC/Actions tokens, has a bounded pipe and
// a process-group deadline (including any git subprocesses it starts).
function command(program,args,{cwd,timeout=120_000,limit=4*1024*1024,input}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(program,args,{cwd,env:gitEnvironment,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],detached:true});
    const chunks=[];let output=0,stderr=0,ended=false;
    const stop=error=>{if(ended)return;ended=true;clearTimeout(timer);try{process.kill(-child.pid,'SIGKILL');}catch{}reject(error);};
    const timer=setTimeout(()=>stop(failed('scan-limit','scan-failed')),timeout);
    child.stdout.on('data',chunk=>{output+=chunk.length;if(output>limit)stop(failed('scan-limit','scan-failed'));else chunks.push(chunk);});
    child.stderr.on('data',chunk=>{stderr+=chunk.length;if(stderr>limit)stop(failed('scan-limit','scan-failed'));});
    if(input!==undefined){child.stdin.on('error',()=>stop(failed('scan-failed','scan-failed')));child.stdin.end(input);}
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
const metadataRequest=(url,fetcher,token)=>fetcher(url,{redirect:'error',signal:AbortSignal.timeout(20_000),headers:{accept:'application/vnd.github+json','user-agent':'app-health-fleet-source-audit',...(token?{authorization:`Bearer ${token}`}:{})}}).then(boundedJson);
export async function repositoryIdentity(target,fetcher=fetch,token=process.env.FLEET_UI_GITHUB_METADATA_TOKEN){
  const row=await metadataRequest(`https://api.github.com/repos/${target.repository}`,fetcher,token);
  if(row.private!==false||row.visibility!=='public'||row.id!==target.repositoryId||row.full_name?.toLowerCase()!==target.repository.toLowerCase()||row.default_branch!=='main'||!Number.isSafeInteger(row.size)||row.size<0)throw failed('public-source-unavailable');
  if(row.size>repositoryLimitKiB)throw failed('source-size-limit');
  return {sizeKiB:row.size};
}
export async function repositoryMetadata(target,fetcher=fetch,token=process.env.FLEET_UI_GITHUB_METADATA_TOKEN){
  const before=await repositoryIdentity(target,fetcher,token);
  const ref=await metadataRequest(`https://api.github.com/repos/${target.repository}/git/ref/heads/main`,fetcher,token);
  if(ref.ref!=='refs/heads/main'||ref.object?.type!=='commit'||! /^[0-9a-f]{40}$/.test(ref.object?.sha??''))throw failed('public-source-unavailable');
  const after=await repositoryIdentity(target,fetcher,token);
  return {sizeKiB:Math.max(before.sizeKiB,after.sizeKiB),revision:ref.object.sha};
}
export function enforceDecodedSourceBudget(listing,blobSizes,target){
  const selected=selectedBlobIds(listing,target);
  const sizes=blobSizes.trimEnd().split('\n');
  if(selected.length&&sizes.length!==selected.length)throw failed('scan-failed','scan-failed');
  let bytes=0;for(const size of selected.length?sizes:[]){const match=size.match(/^blob (\d+)$/);if(match&&Number(match[1])<=1024*1024){bytes+=Number(match[1]);if(bytes>decodedLimit)throw failed('scan-limit','scan-failed');}}
  return bytes;
}
function selectedBlobIds(listing,target){
  return listing.split('\0').filter(Boolean).flatMap(entry=>{
    const match=entry.match(/^\d+ blob ([a-f0-9]{40})\t([\s\S]+)$/);if(!match)return [];
    const [,oid,path]=match;
    return /[\n\r]/.test(path)||target.sourcePrefix&&!path.startsWith(`${target.sourcePrefix}/`)||target.excludePrefixes.some(prefix=>path===prefix||path.startsWith(`${prefix}/`))||skippedSource.test(path)||/(?:^|\/)scripts(?:\/|$)/i.test(path.replace(/(?:^|\/)src\/scripts\//i,'/'))||!sourceExtension.test(path)?[]:[oid];
  });
}
export async function compactScan(root,target,collectorRoot){
  const source=await git(collectorRoot,['show',`${pin}:${scannerPath}`]);
  const {scanRepository}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const raw=scanRepository(root,{prefix:target.sourcePrefix,excludePrefixes:target.excludePrefixes});
  const documents=raw.surfaces.reduce((n,surface)=>n+surface.files.reduce((sum,file)=>sum+file.documents,0),0);
  return {projectId:target.projectId,observedAt:new Date().toISOString(),revision:raw.revision,status:raw.eligible?'source-estimate':documents&&!raw.omittedFiles?'no-eligible-controls':'not-measured',scannedFiles:raw.scannedFiles,omittedFiles:raw.omittedFiles,documents,shared:raw.shared,eligible:raw.eligible,surfaces:raw.surfaces.map(s=>({kind:s.kind,shared:s.shared,eligible:s.eligible,files:s.files.length,tokenFiles:s.tokenFiles,sharedBlocks:s.sharedBlocks}))};
}
async function inspectRemote(target,collectorRoot,scratch,expectedRevision){
  if(!/^[a-f0-9]{40}$/.test(expectedRevision??''))throw failed('public-source-unavailable');
  // A timed-out Git transfer gets one fresh bounded attempt at the same SHA.
  let root;
  for(let attempt=0;attempt<2;attempt++){
    root=await mkdtemp(join(scratch,'source-'));
    // No checkout, hooks, submodules, credential helper, external repository
    // install or application code execution. Only committed Git object reads.
    await git(root,['init','--template=','--initial-branch=main']);
    await git(root,['remote','add','origin',`https://github.com/${target.repository}.git`]);
    await git(root,['config','remote.origin.promisor','true']);
    await git(root,['config','remote.origin.partialclonefilter','blob:limit=1048576']);
    try{await git(root,['fetch','--no-tags','--depth=1','--filter=blob:limit=1048576','--no-recurse-submodules','origin',expectedRevision],{timeout:180_000});break;}catch(error){if(attempt===1)throw error;}
  }
  const fetched=(await git(root,['rev-parse','FETCH_HEAD'])).trim();if(fetched!==expectedRevision)throw failed('public-source-unavailable');
  await git(root,['update-ref','refs/heads/main',expectedRevision]);
  await git(root,['update-ref','refs/remotes/origin/main',expectedRevision]);
  const sizes=await git(root,['count-objects','-v']);
  const kib=['size','size-pack'].reduce((sum,key)=>sum+Number(sizes.match(new RegExp(`^${key}: (\\d+)$`,'m'))?.[1]??Infinity),0);
  if(kib>objectLimitKiB)throw failed('source-size-limit');
  const tree=await git(root,['ls-tree','-r','-z','HEAD']);
  if(tree.split('\0').length>30_001)throw failed('scan-limit','scan-failed');
  const ids=selectedBlobIds(tree,target);
  const blobSizes=ids.length?await git(root,['cat-file','--batch-check=%(objecttype) %(objectsize)'],{input:ids.join('\n')+'\n',timeout:30_000}):'';
  enforceDecodedSourceBudget(tree,blobSizes,target);
  const encoded=await command(process.execPath,[script,'scan',root,JSON.stringify(target),collectorRoot],{timeout:120_000,limit:256*1024});
  const result=JSON.parse(encoded);
  const current=(await git(root,['rev-parse','HEAD'])).trim();
  if(result.revision!==expectedRevision||current!==expectedRevision)throw failed('scan-failed','scan-failed');
  return result;
}
export async function collectUiSource(manifest,{collectorRoot,appRoot,scratch,sourceRevision,metadata=repositoryMetadata,verifyIdentity=repositoryIdentity,scan=inspectRemote}={}){
  if(manifest.collectorRevision!==pin)throw Error('Unexpected collector source revision');
  const rows=new Array(manifest.targets.length);let cursor=0,declaredKiB=0;
  const worker=async()=>{
    for(;;){const index=cursor++;if(index>=manifest.targets.length)return;const target=manifest.targets[index];
      try{const repo=await metadata(target);if(declaredKiB+repo.sizeKiB>portfolioLimitKiB)throw failed('source-size-limit');declaredKiB+=repo.sizeKiB;const raw=await scan(target,collectorRoot,scratch,repo.revision);await verifyIdentity(target);if(raw.revision!==repo.revision)throw failed('public-source-unavailable');const now=new Date().toISOString();rows[index]=qualifyUiSourceReading(raw,target,{finishedAt:now,now});}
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
  const count=result.rows.filter(isQualifiedUiReading).length;
  console.log(JSON.stringify({qualified:count,targets:result.rows.length,pageAudit:!!result.pageAudit}));
  if(count!==result.rows.length||!result.pageAudit)process.exitCode=1;
}
if(process.argv[1]&&existsSync(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href)await main();
