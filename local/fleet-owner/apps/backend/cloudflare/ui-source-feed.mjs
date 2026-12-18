import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { hostedCollectorSeed, ownerEnvironment } from '../lib/hosted-owner-identity.mjs';
import { validateUiPages, qualifyUiPages } from '../lib/dashboard-backend/ui-library-pages-core.mjs';
import { uiLibraryCoverage } from '../lib/dashboard-backend/ui-library-coverage-core.mjs';
import { readEvidence } from './evidence.mjs';
import { readJson, jsonResponse } from './http.mjs';

export const uiSourceLimit=512*1024;
export const uiSourceStoredLimit=1_100_000;
export const uiSourceManifestFormat='app-health.production-ui-source-targets.v1';
export const uiSourceBatchFormat='app-health.production-ui-source-observations.v1';
const feedFormat='app-health.production-ui-source-feed.v1';
export const uiSourceMetadataKey='cloud:production-ui-source';
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const revision=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const id=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
const repository=value=>typeof value==='string'&&/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/.test(value)&&!value.endsWith('/.')&&!value.endsWith('/..');
const githubRepository=url=>{try{const value=new URL(url);if(value.protocol!=='https:'||value.hostname!=='github.com'||value.port||value.username||value.password||value.search||value.hash)return null;const name=value.pathname.slice(1).replace(/\/$/,'').replace(/\.git$/,'');return repository(name)?name.toLowerCase():null;}catch{return null;}};
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=1_000_000;
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const text=(value,limit)=>typeof value==='string'&&value.length<=limit&&!/[\u0000-\u001f\u007f]/u.test(value);
const scope=value=>typeof value==='string'&&value.length<=240&&(value===''||value.split('/').every(part=>/^[A-Za-z0-9_. -]+$/.test(part)&&part!=='.'&&part!=='..'));
const pagePath=value=>typeof value==='string'&&value.length<=280&&value.split('/').every(part=>/^[A-Za-z0-9_.,@+\-\[\] ()]+$/.test(part)&&part!=='.'&&part!=='..');
const active=project=>['active','primary'].includes(project?.lifecycle?.status);
const percent=(shared,eligible)=>eligible?Math.round(1000*shared/eligible)/10:null;
const encode=value=>{const body=JSON.stringify(value);if(new TextEncoder().encode(body).length>uiSourceStoredLimit)throw Error('UI source evidence exceeds limit');return body;};
const unavailable=message=>{throw Object.assign(Error(message),{statusCode:503});};
const reasons=new Set(['public-source-unavailable','source-size-limit','scan-limit','scan-failed']);
const surfaceKinds=new Set(['web','native','landing']);
const pages=[['shell','Sidebar & shell','/*'],['projects','Projects','/projects'],['project','Product detail','/projects/[slug]'],['domains','Domains','/domains'],['performance','Performance','/performance'],['search','Web SEO','/search'],['app-store','App Store SEO','/search/app-store'],['awareness','AI awareness','/ai-awareness'],['readiness','Readiness & history','/readiness']];

export function validateUiSourceManifest(input,{identity,seedDigest,catalog}={}){
  if(input?.format!==uiSourceManifestFormat||ownerEnvironment(input.stageId)!=='production'||!digest(input.seedDigest)||!digest(input.catalogRevision)||!revision(input.collectorRevision)||!Array.isArray(input.targets)||!input.targets.length||input.targets.length>64)throw Error('Invalid UI source manifest');
  if(identity!==undefined&&(input.stageId!==identity||input.seedDigest!==seedDigest||input.catalogRevision!==catalog?.catalogRevision))throw Error('UI source manifest identity mismatch');
  const current=catalog?new Map(catalog.projects.filter(active).map(project=>[project.id,project])):null,seen=new Set();
  const targets=input.targets.map(row=>{
    if(!id(row?.projectId)||seen.has(row.projectId)||!repository(row.repository)||!Number.isSafeInteger(row.repositoryId)||row.repositoryId<1||row.visibility!=='public'||!scope(row.sourcePrefix)||!Array.isArray(row.excludePrefixes)||row.excludePrefixes.length>32||new Set(row.excludePrefixes).size!==row.excludePrefixes.length||row.excludePrefixes.some(value=>!value||!scope(value)||value===row.sourcePrefix)||typeof row.externalSourceOmitted!=='boolean')throw Error('Invalid UI source target');
    const project=current?.get(row.projectId);
    if(current&&(!project||githubRepository(project.repositoryUrl)!==row.repository.toLowerCase()))throw Error('UI source target outside owner catalog');
    seen.add(row.projectId);
    return {projectId:row.projectId,repository:row.repository,repositoryId:row.repositoryId,visibility:'public',sourcePrefix:row.sourcePrefix,excludePrefixes:[...row.excludePrefixes],externalSourceOmitted:row.externalSourceOmitted};
  });
  return {format:uiSourceManifestFormat,stageId:input.stageId,seedDigest:input.seedDigest,catalogRevision:input.catalogRevision,collectorRevision:input.collectorRevision,targets};
}
export function uiSourceManifestKey(identity,seedDigest,manifestDigest){return `collectors/${identity}/${seedDigest}/ui-source-targets-${manifestDigest}.json`;}
const feedKey=manifest=>`collectors/${manifest.stageId}/${manifest.seedDigest}/ui-source-${snapshotDigest(manifest)}.json`;
export async function loadUiSourceManifest(env,runtime,catalog){
  const identity=env.OWNER_STORE_ID,seedDigest=hostedCollectorSeed(env,runtime),configured=env.SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST;
  if(!configured)return null;
  if(ownerEnvironment(identity)!=='production'||!seedDigest||!digest(configured)||!env.COLLECTOR_TARGETS||!env.COLLECTOR_EXCHANGE)unavailable('UI source targets unavailable');
  const object=await env.COLLECTOR_TARGETS.get(uiSourceManifestKey(identity,seedDigest,configured));
  if(!object||object.size>256*1024)unavailable('UI source targets unavailable');
  const raw=await object.json();
  catalog??=(await readEvidence(env.EVIDENCE,runtime.catalog,'catalog')).payload;
  const manifest=validateUiSourceManifest(raw,{identity,seedDigest,catalog});
  if(snapshotDigest(raw)!==configured||snapshotDigest(manifest)!==configured)unavailable('UI source target integrity failed');
  return manifest;
}
export function qualifyUiSourceReading(row,target,{finishedAt,now}){
  if(!row||row.projectId!==target.projectId||!time(row.observedAt)||Date.parse(row.observedAt)>Math.min(Date.parse(finishedAt)+60_000,Date.parse(now)+60_000))throw Error('Invalid UI source observation');
  const base={projectId:row.projectId,observedAt:row.observedAt};
  if(row.status==='unavailable'||row.status==='scan-failed'){
    if(!reasons.has(row.reason))throw Error('Invalid UI source failure');
    return {...base,status:row.status,reason:row.reason};
  }
  if(!revision(row.revision)||!count(row.shared)||!count(row.eligible)||row.shared>row.eligible||!count(row.scannedFiles)||!count(row.omittedFiles)||row.omittedFiles>row.scannedFiles||!count(row.documents)||!Array.isArray(row.surfaces)||row.surfaces.length>3||new Set(row.surfaces.map(s=>s.kind)).size!==row.surfaces.length)throw Error('Invalid UI source counts');
  const surfaces=row.surfaces.map(s=>{
    if(!surfaceKinds.has(s.kind)||!count(s.shared)||!count(s.eligible)||s.shared>s.eligible||!count(s.files)||!s.files&&(s.eligible||s.sharedBlocks)||!count(s.tokenFiles)||s.tokenFiles>s.files||!count(s.sharedBlocks))throw Error('Invalid UI source surface');
    return {kind:s.kind,shared:s.shared,eligible:s.eligible,files:s.files,tokenFiles:s.tokenFiles,sharedBlocks:s.sharedBlocks};
  });
  const inspectedFiles=surfaces.reduce((n,s)=>n+s.files,0);
  if(row.documents&&!inspectedFiles)throw Error('UI source document evidence has no inspected files');
  if(surfaces.reduce((n,s)=>n+s.shared,0)!==row.shared||surfaces.reduce((n,s)=>n+s.eligible,0)!==row.eligible||inspectedFiles>row.scannedFiles-row.omittedFiles)throw Error('Invalid UI source aggregate');
  const status=row.eligible?'source-estimate':row.documents&&!row.omittedFiles?'no-eligible-controls':'not-measured';
  if(row.status!==status)throw Error('Invalid UI source state');
  return {...base,status,externalSourceOmitted:target.externalSourceOmitted,revision:row.revision,shared:row.shared,eligible:row.eligible,scannedFiles:row.scannedFiles,omittedFiles:row.omittedFiles,documents:row.documents,surfaces};
}
export function qualifyUiSourcePages(input,manifest,finishedAt,now,sourceRevision){
  if(input===null)return null;
  if(input?.schemaVersion!=='site-health-ui-pages.v1'||input.collectorRevision!==manifest.collectorRevision||input.method!=='reachable-control-call-sites.v2'||!revision(input.sourceRevision)||sourceRevision&&input.sourceRevision!==sourceRevision||!time(input.observedAt)||Date.parse(input.observedAt)>Math.min(Date.parse(now)+60_000,Date.parse(finishedAt)+60_000)||!Array.isArray(input.files)||input.files.length>512||!input.files.length||!Array.isArray(input.pages)||input.pages.length!==pages.length||!Array.isArray(input.runtimeSamples)||input.runtimeSamples.length)throw Error('Invalid hosted App Health page audit');
  const files=input.files.map(file=>{
    if(!pagePath(file.path)||!file.path.startsWith('apps/web/src/')||!/\.(?:[cm]?[jt]sx?|astro)$/.test(file.path)||!digest(file.sha256)||!['shared','bespoke','unresolved'].every(kind=>count(file[kind])&&file[kind]<=1000&&Array.isArray(file.controls?.[kind])&&file.controls[kind].length===file[kind]))throw Error('Invalid hosted page source file');
    const controls=Object.fromEntries(['shared','bespoke','unresolved'].map(kind=>[kind,file.controls[kind].map(site=>{
      const key=kind==='unresolved'?'reason':'name';if(!count(site.line)||!site.line||!text(site[key],240))throw Error('Invalid hosted page source site');return {line:site.line,[key]:site[key]};
    })]));
    if(!Array.isArray(file.sharedBlocks)||file.sharedBlocks.length>1000||file.sharedBlocks.some(site=>!count(site.line)||!site.line||!text(site.name,240)))throw Error('Invalid hosted page shared blocks');
    return {path:file.path,sha256:file.sha256,shared:file.shared,bespoke:file.bespoke,unresolved:file.unresolved,controls,sharedBlocks:file.sharedBlocks.map(site=>({name:site.name,line:site.line}))};
  });
  const pageRows=pages.map(([id,label,route])=>{const page=input.pages.find(row=>row.id===id);if(!page||page.label!==label||page.route!==route||!Array.isArray(page.files)||!page.files.length||page.files.length>512)throw Error('Invalid hosted UI page registration');return {id,label,route,files:page.files};});
  return {...qualifyUiPages(validateUiPages({schemaVersion:input.schemaVersion,sourceRevision:input.sourceRevision,collectorRevision:input.collectorRevision,method:input.method,observedAt:input.observedAt,files,pages:pageRows,runtimeSamples:[],limits:['Committed App Health source call sites; rendered coverage and deployed appearance are not measured.','Source import closure includes reachable branches. Ordinary content and product-specific canvases are excluded.']}),{revision:input.sourceRevision,dirty:false}),stale:false};
}
export const isQualifiedUiReading=row=>['source-estimate','no-eligible-controls'].includes(row.status);
export function qualifyUiSourceBatch(input,manifest,now,sourceRevision){
  const manifestDigest=snapshotDigest(manifest);
  if(input?.format!==uiSourceBatchFormat||input.stageId!==manifest.stageId||input.seedDigest!==manifest.seedDigest||input.manifestDigest!==manifestDigest||!revision(input.sourceRevision)||sourceRevision&&input.sourceRevision!==sourceRevision||!time(input.finishedAt)||Date.parse(input.finishedAt)>Date.parse(now)+60_000||!Array.isArray(input.rows)||input.rows.length!==manifest.targets.length)throw Error('Invalid UI source batch');
  const byId=new Map(input.rows.map(row=>[row?.projectId,row]));
  if(byId.size!==manifest.targets.length)throw Error('Duplicate UI source target');
  const rows=manifest.targets.map(target=>qualifyUiSourceReading(byId.get(target.projectId),target,{finishedAt:input.finishedAt,now}));
  if(rows.some(row=>Date.parse(row.observedAt)<Date.parse(input.finishedAt)-90*60_000))throw Error('UI source observation outside attempt');
  const pageAudit=qualifyUiSourcePages(input.pageAudit,manifest,input.finishedAt,now,input.sourceRevision);
  if(pageAudit&&Date.parse(pageAudit.observedAt)<Date.parse(input.finishedAt)-90*60_000)throw Error('UI page audit outside attempt');
  return {format:uiSourceBatchFormat,stageId:manifest.stageId,seedDigest:manifest.seedDigest,manifestDigest,sourceRevision:input.sourceRevision,finishedAt:input.finishedAt,rows,pageAudit};
}
export function qualifyUiSourceFeed(input,manifest,now){
  if(input?.format!==feedFormat||!Array.isArray(input.retained)||input.retained.length>manifest.targets.length)throw Error('Invalid UI source feed');
  const attempt=qualifyUiSourceBatch(input.attempt,manifest,now),targets=new Map(manifest.targets.map(row=>[row.projectId,row]));
  const seen=new Set();
  const retained=input.retained.flatMap(row=>{const target=targets.get(row?.projectId);if(!target||seen.has(row.projectId))throw Error('Invalid retained UI source target');seen.add(row.projectId);const value=qualifyUiSourceReading(row,target,{finishedAt:attempt.finishedAt,now});if(value.status==='not-measured')return [];if(!isQualifiedUiReading(value))throw Error('Invalid retained UI source outcome');return [value];});
  const pageAudit=qualifyUiSourcePages(input.pageAudit,manifest,attempt.finishedAt,now);
  for(const row of attempt.rows){const good=retained.find(item=>item.projectId===row.projectId);if(isQualifiedUiReading(row)&&(!good||snapshotDigest(good)!==snapshotDigest(row)))throw Error('UI source feed lost qualified attempt');if(good&&Date.parse(good.observedAt)>Date.parse(row.observedAt))throw Error('UI source attempt regressed');}
  if(attempt.pageAudit&&snapshotDigest(attempt.pageAudit)!==snapshotDigest(pageAudit))throw Error('UI source feed lost page audit');
  return {format:feedFormat,attempt,retained,pageAudit};
}
export function mergeUiSourceFeed(previous,attempt){
  const retained=new Map((previous?.retained??[]).filter(isQualifiedUiReading).map(row=>[row.projectId,row]));
  for(const row of attempt.rows){const before=retained.get(row.projectId);if(before&&Date.parse(before.observedAt)>=Date.parse(row.observedAt))throw Error('UI source observation is older or conflicting');if(isQualifiedUiReading(row))retained.set(row.projectId,row);}
  if(attempt.pageAudit&&previous?.pageAudit&&Date.parse(previous.pageAudit.observedAt)>=Date.parse(attempt.pageAudit.observedAt))throw Error('UI page audit is older or conflicting');
  return {format:feedFormat,attempt,retained:[...retained.values()],pageAudit:attempt.pageAudit??previous?.pageAudit??null};
}
export function reconcileUiSourceFeed(previous,incoming){
  if(!previous||previous.attempt.manifestDigest!==incoming.attempt.manifestDigest)return incoming;
  const retained=new Map(previous.retained.filter(isQualifiedUiReading).map(row=>[row.projectId,row]));
  for(const row of incoming.attempt.rows){const before=retained.get(row.projectId);if(before&&Date.parse(before.observedAt)>Date.parse(row.observedAt))throw Error('UI source attempt regressed');}
  for(const row of incoming.retained){const before=retained.get(row.projectId);if(!before||Date.parse(row.observedAt)>Date.parse(before.observedAt))retained.set(row.projectId,row);else if(Date.parse(row.observedAt)===Date.parse(before.observedAt)&&snapshotDigest(row)!==snapshotDigest(before))throw Error('Conflicting UI source reading');}
  if(previous.pageAudit&&incoming.pageAudit&&Date.parse(previous.pageAudit.observedAt)===Date.parse(incoming.pageAudit.observedAt)&&snapshotDigest(previous.pageAudit)!==snapshotDigest(incoming.pageAudit))throw Error('Conflicting UI source page audit');
  const pageAudit=!previous.pageAudit||incoming.pageAudit&&Date.parse(incoming.pageAudit.observedAt)>=Date.parse(previous.pageAudit.observedAt)?incoming.pageAudit:previous.pageAudit;
  if(incoming.attempt.pageAudit&&snapshotDigest(pageAudit)!==snapshotDigest(incoming.attempt.pageAudit))throw Error('UI source page audit regressed');
  const result={format:feedFormat,attempt:incoming.attempt,retained:[...retained.values()],pageAudit:pageAudit??null};encode(result);return result;
}
export async function uiSourceExchange(request,env,runtime,sourceRevision){
  const manifest=await loadUiSourceManifest(env,runtime);
  if(!manifest)return jsonResponse(503,{error:'UI source collection unavailable'});
  if(request.method==='GET')return jsonResponse(200,manifest);
  if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return jsonResponse(415,{error:'UI source observations require application/json'});
  const raw=await readJson(request,uiSourceLimit),now=new Date().toISOString();
  let attempt;try{attempt=qualifyUiSourceBatch(raw,manifest,now,sourceRevision);}catch{return jsonResponse(400,{error:'Invalid UI source observations'});}
  if(Date.parse(now)-Date.parse(attempt.finishedAt)>15*60_000)return jsonResponse(400,{error:'UI source attempt is too old'});
  const key=feedKey(manifest),bucket=env.COLLECTOR_EXCHANGE,current=await bucket.get(key);
  let previous=null;
  if(current&&current.size<=uiSourceStoredLimit){
    let raw;try{raw=await current.json();}catch(error){if(!(error instanceof SyntaxError))throw error;}
    if(raw&&snapshotDigest(raw)===current.customMetadata?.qualifiedDigest){try{previous=qualifyUiSourceFeed(raw,manifest,now);}catch{/* Damaged prior feed can be replaced under its current ETag. */}}
  }
  if(previous&&snapshotDigest(previous.attempt)===snapshotDigest(attempt))return jsonResponse(200,{accepted:true});
  if(previous&&Date.parse(previous.attempt.finishedAt)>=Date.parse(attempt.finishedAt))return jsonResponse(409,{error:'UI source batch is older or conflicting'});
  let merged;try{merged=mergeUiSourceFeed(previous,attempt);}catch{return jsonResponse(409,{error:'UI source batch is older or conflicting'});}
  let encoded;try{encoded=encode(merged);}catch{return jsonResponse(413,{error:'UI source evidence exceeds limit'});}
  const written=await bucket.put(key,encoded,{onlyIf:current?{etagMatches:current.etag}:{etagDoesNotMatch:'*'},customMetadata:{qualifiedDigest:snapshotDigest(merged)}});
  return written?jsonResponse(200,{accepted:true}):jsonResponse(409,{error:'UI source batch changed; retry'});
}
export async function syncUiSourceFeed(env,dashboard,runtime,catalog){
  if(!env.SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST)return;
  try{
    const manifest=await loadUiSourceManifest(env,runtime,catalog);if(!manifest)return;
    const object=await env.COLLECTOR_EXCHANGE.get(feedKey(manifest));if(!object)return;
    if(object.size>uiSourceStoredLimit)throw Error('UI source exchange exceeds limit');
    const raw=await object.json();if(snapshotDigest(raw)!==object.customMetadata?.qualifiedDigest)throw Error('UI source feed integrity failed');
    const feed=qualifyUiSourceFeed(raw,manifest,new Date().toISOString());
    await dashboard.applyUiSourceFeed(snapshotDigest(manifest),feed);
  }catch{console.warn('Production UI source feed unavailable; previous evidence retained');}
}
function compactCoverage(row,now){
  const gap=row.status==='source-estimate'?'Committed source call sites only. Dynamic controls and runtime appearance are outside the denominator.':row.status==='no-eligible-controls'?'Complete inline HTML documents inspected; no identified reusable controls.':'No eligible reusable controls could be assessed.';
  return {status:row.status,percent:row.status==='source-estimate'?percent(row.shared,row.eligible):null,shared:row.shared,eligible:row.eligible,observedAt:row.observedAt,stale:Date.parse(now)-Date.parse(row.observedAt)>7*86400000,revision:row.revision,dirty:false,surfaces:row.surfaces.map(s=>({...s,percent:percent(s.shared,s.eligible)})),gap:`${gap}${row.omittedFiles?` ${row.omittedFiles} source files omitted by the bounded scanner.`:''}${row.externalSourceOmitted?' Separate source checkout omitted.':''}`,evidencePath:null};
}
function qualifyCompactCoverage(value,now){
  if(!value||!['source-estimate','no-eligible-controls','not-measured','unavailable','scan-failed'].includes(value.status)||!time(value.observedAt)||Date.parse(value.observedAt)>now+60_000||!count(value.shared)||!count(value.eligible)||value.shared>value.eligible||!Array.isArray(value.surfaces)||value.surfaces.length>3||new Set(value.surfaces.map(row=>row?.kind)).size!==value.surfaces.length)return null;
  if(value.status==='source-estimate'&&(!value.eligible||!revision(value.revision))||value.status==='no-eligible-controls'&&(value.eligible||!revision(value.revision))||value.revision!=null&&!revision(value.revision))return null;
  const surfaces=[];
  for(const row of value.surfaces){
    if(!surfaceKinds.has(row?.kind)||!count(row.shared)||!count(row.eligible)||row.shared>row.eligible||!count(row.files)||!row.files&&(row.eligible||row.sharedBlocks)||!count(row.tokenFiles)||row.tokenFiles>row.files||!count(row.sharedBlocks))return null;
    surfaces.push({kind:row.kind,shared:row.shared,eligible:row.eligible,percent:percent(row.shared,row.eligible),files:row.files,tokenFiles:row.tokenFiles,sharedBlocks:row.sharedBlocks});
  }
  if(surfaces.reduce((n,row)=>n+row.shared,0)!==value.shared||surfaces.reduce((n,row)=>n+row.eligible,0)!==value.eligible||value.status==='no-eligible-controls'&&!surfaces.some(row=>row.files>0))return null;
  return {status:value.status,shared:value.shared,eligible:value.eligible,percent:value.status==='source-estimate'?percent(value.shared,value.eligible):null,observedAt:value.observedAt,stale:value.stale===true||now-Date.parse(value.observedAt)>7*86400000,revision:value.revision??null,dirty:value.dirty===true,surfaces,gap:typeof value.gap==='string'?value.gap.slice(0,1200):'',evidencePath:typeof value.evidencePath==='string'?value.evidencePath.slice(0,1024):null};
}
function preferredCoverage(...readings){
  const ordered=readings.filter(Boolean).sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
  const reading=ordered.find(isQualifiedUiReading)??ordered[0]??null;
  if(reading&&reading!==ordered[0]&&!isQualifiedUiReading(ordered[0]))return {...reading,stale:true,gap:'Latest source scan did not establish qualified coverage; retained previous measurement.'};
  return reading;
}
function baselineCandidates(baseline,projectId,now){return [qualifyCompactCoverage(baseline?.projects?.find(row=>row.id===projectId)?.coverage,now),uiLibraryCoverage(baseline?.coverage,projectId,now)];}
function priorCoverage(baseline,projectId,now){return preferredCoverage(...baselineCandidates(baseline,projectId,now));}
function fullPageAudit(value){
  if(!value||!Array.isArray(value.pages)||!Array.isArray(value.files)||!time(value.observedAt))return null;
  try{return validateUiPages(value);}catch{return null;}
}
export function overlayUiSource(baseline,state,manifestDigest,now,projects=[]){
  const at=Date.parse(now);
  const baselineRows=(baseline.projects??[]).map(row=>({...row,coverage:priorCoverage(baseline,row.id,at)}));
  const projectNames=new Map(projects.filter(active).map(project=>[project.id,project.name]));
  const existing=new Set(baselineRows.map(row=>row.id));
  for(const [id,name] of projectNames){if(!existing.has(id)){const coverage=priorCoverage(baseline,id,at);if(coverage)baselineRows.push({id,name,coverage});}}
  if(!state||state.attempt?.manifestDigest!==manifestDigest)return {...baseline,projects:baselineRows,siteHealth:baseline.siteHealth?{...baseline.siteHealth,stale:baseline.siteHealth.stale||time(baseline.siteHealth.observedAt)&&at-Date.parse(baseline.siteHealth.observedAt)>7*86400000}:null};
  const attempts=new Map(state.attempt.rows.map(row=>[row.projectId,row])),retained=new Map(state.retained.map(row=>[row.projectId,row]));
  const rows=new Map(baselineRows.map(row=>[row.id,row]));
  for(const [projectId,attempt] of attempts){
    const prior=rows.get(projectId),good=retained.get(projectId);
    const latest=preferredCoverage(good?compactCoverage(good,now):null,...baselineCandidates(baseline,projectId,at));
    const failure=!isQualifiedUiReading(attempt),reason=attempt.status==='not-measured'?'no qualified source controls observed':attempt.reason;
    const coverage=failure?(latest?{...latest,stale:true,gap:`Latest hosted source scan unavailable (${reason}); retained previous evidence.`}:{status:attempt.status,percent:null,shared:0,eligible:0,observedAt:attempt.observedAt,stale:true,revision:attempt.revision??null,dirty:false,surfaces:[],gap:`Latest hosted source scan unavailable (${reason}).`,evidencePath:null}):latest;
    rows.set(projectId,{...(prior??{id:projectId,name:projectNames.get(projectId)??projectId}),coverage});
  }
  const priorPage=fullPageAudit(baseline.siteHealth),pageAudit=state.pageAudit&&(!priorPage||Date.parse(state.pageAudit.observedAt)>=Date.parse(priorPage.observedAt))?state.pageAudit:priorPage;
  const siteHealth=pageAudit?{...qualifyUiPages(pageAudit,{revision:state.attempt.sourceRevision,dirty:false}),recordedPercent:pageAudit.recordedPercent??pageAudit.total.percent,stale:!state.attempt.pageAudit||at-Date.parse(pageAudit.observedAt)>7*86400000}:baseline.siteHealth?{...baseline.siteHealth,stale:true}:null;
  return {...baseline,projects:[...rows.values()],siteHealth,hostedSource:{finishedAt:state.attempt.finishedAt,resultCount:state.attempt.rows.filter(isQualifiedUiReading).length,targetCount:state.attempt.rows.length,pageAudit:!!state.attempt.pageAudit}};
}
export function hostedUiCoverage(payload,projectId,now){return priorCoverage(payload,projectId,now);}
