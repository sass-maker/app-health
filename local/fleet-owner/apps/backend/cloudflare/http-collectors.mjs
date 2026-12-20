import { fetchClaritySnapshot,clarityEligibility,clarityTokenEnvironmentKey,readClarityProjection,createClarityRegistry } from '../lib/dashboard-backend/clarity-core.mjs';
import { collectUsageEvidence,usageFailureSnapshot,mergeUsageSnapshots,usageObservations } from '../lib/dashboard-backend/usage-evidence-core.mjs';
import { collectProviderRevenueEvidence,providerRevenueFailureSnapshot,mergeProviderRevenueSnapshots,providerRevenueObservations,validProviderRevenueTotal } from '../lib/dashboard-backend/provider-revenue-core.mjs';
import { qualifiedSeededReadiness } from '../lib/dashboard-backend/seeded-readiness.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { readEvidence,writeEvidence } from './evidence.mjs';
import { recordRefreshReceipt,readRefreshReceipt } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { readJson } from './http.mjs';
import { collectFleetSocialUsage,failedFleetSocialUsage } from './fleet-social-usage.mjs';
import { ownerEnvironment } from '../lib/hosted-owner-identity.mjs';
import { CLOUD_USAGE_SOURCES, INTERNAL_USAGE_SOURCES } from '../lib/dashboard-backend/measurement-contract.mjs';
import { collectApprovedUsage,failedApprovedUsage } from './approved-usage.mjs';
export const HTTP_FAMILIES=Object.freeze(['clarity','usage','provider-revenue']);
const unavailable=message=>Object.assign(new Error(message),{statusCode:503});
const usageAuthorityKey=id=>`cloud:usage-authority:${id}`;
const cloudUsageRow=(id,row)=>Boolean(CLOUD_USAGE_SOURCES[id])&&row?.source===CLOUD_USAGE_SOURCES[id];
const approvedBindings=env=>({'domain-inbox':env.FLEET_MAIL_USAGE,daddyrad:env.APP_HEALTH_NATIVE_USAGE});
export function fleetSocialUsageEligible(env,family,projects){
  return family==='usage'&&ownerEnvironment(env.OWNER_STORE_ID)==='production'&&env.SITE_HEALTH_WRITER_ROLE==='active'
    &&projects.some(project=>project.id==='fleet-social'&&isCurrentPortfolioProject(project));
}
export function readCloudUsageAuthority(store){
  return Object.entries(CLOUD_USAGE_SOURCES).filter(([id,source])=>store.getMetadata(usageAuthorityKey(id))?.value===source).map(([id])=>id);
}
function approvedCloudUsageIds(env,family,projects,authority=[]){
  if(family!=='usage'||ownerEnvironment(env.OWNER_STORE_ID)!=='production'||env.SITE_HEALTH_WRITER_ROLE!=='active')return [];
  const bindings=approvedBindings(env);
  return projects.filter(isCurrentPortfolioProject).map(project=>project.id).filter(id=>Object.hasOwn(bindings,id)&&(bindings[id]||authority.includes(id)));
}
export function cloudUsageEligible(env,family,projects,authority=[]){
  return fleetSocialUsageEligible(env,family,projects)||approvedCloudUsageIds(env,family,projects,authority).length>0;
}
export async function cloudProviderFetch(input,init={}) {
  const url=new URL(input);
  if(url.protocol!=='https:'||!['www.clarity.ms','health.sassmaker.com'].includes(url.hostname)||url.port||url.username||url.password)throw unavailable('Collector provider origin is not approved');
  const headers=new Headers(init.headers);headers.delete('connection');
  const response=await fetch(url,{...init,headers,redirect:'manual'});
  if(response.status>=300&&response.status<400)throw unavailable('Collector provider redirect refused');
  // Both providers return bounded JSON aggregates. Never retain raw responses.
  const value=await readJson(response,4*1024*1024);
  return Response.json(value,{status:response.status,headers:{'content-type':'application/json'}});
}
export async function clarityRegistry(bucket,runtime){
  const policy=(await readEvidence(bucket,runtime?.clarityPolicy,'policy')).payload;
  if(!Array.isArray(policy.journeys?.projects))throw unavailable('Clarity journey policy unavailable');
  return createClarityRegistry(policy.registry,policy.capabilities,new Map(policy.journeys.projects.map(row=>[row.id,row])));
}
export function validateHttpSnapshot(family,snapshot,expectedProjectId=null) {
  const timestamp=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
  const count=value=>value===null||(Number.isSafeInteger(value)&&value>=0);
  if(family==='clarity'){
    if(expectedProjectId!==null&&snapshot?.projectId!==expectedProjectId)throw unavailable('Clarity snapshot project mismatch');
    if(snapshot?.schemaVersion!=='site-health.clarity-snapshot.v1'||typeof snapshot.projectId!=='string'||!timestamp(snapshot.observedAt)||![1,2,3].includes(snapshot.period?.days)||snapshot.state!=='verified'||snapshot.provenance!=='provider'
      ||!snapshot.metrics||Object.values(snapshot.metrics).some(value=>value!==null&&(typeof value!=='number'||!Number.isFinite(value)||value<0)))throw unavailable('Clarity snapshot schema invalid');
  }else{
    if(snapshot?.schemaVersion!==1||!timestamp(snapshot.observedAt)||!snapshot.records||typeof snapshot.records!=='object'||Array.isArray(snapshot.records))throw unavailable('Aggregate snapshot schema invalid');
    for(const [id,row] of Object.entries(snapshot.records)){
      if(!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(id)||!row||!['available','failed','unmapped','retained','empty',undefined].includes(row.status)||row.observedAt!==null&&row.observedAt!==undefined&&!timestamp(row.observedAt))throw unavailable('Aggregate record schema invalid');
      if(family==='usage'&&(!Object.hasOwn(row,'count')||!count(row.count??null)||!count(row.actionEvents??null)||row.unit!==undefined&&row.unit!==null&&!['sessions','browsers','devices','users'].includes(row.unit)))throw unavailable('Usage record schema invalid');
      if(family==='provider-revenue'&&row.totals!==null&&(!Array.isArray(row.totals)||row.totals.length>200||!row.totals.every(validProviderRevenueTotal)))throw unavailable('Provider revenue schema invalid');
    }
  }
  return snapshot;
}
export async function sourceSnapshot(store,bucket,family){
  const reference=store.getMetadata(`cloud:source:${family}`)?.value??null;
  return reference?validateHttpSnapshot(family,(await readEvidence(bucket,reference,family)).payload):null;
}
export async function collectHttpBatch({family,projects,env,registry,now,fetcher=cloudProviderFetch,tokenlessUsagePortfolio=false,usageAuthority=[]}) {
  if(family==='clarity'){
    const rows=[];
    for(const project of projects){
      const eligible=clarityEligibility(project.id,registry),token=env[clarityTokenEnvironmentKey(project.id)];
      if(!eligible.eligible||!token){rows.push({projectId:project.id,error:{code:'CLARITY_TOKEN_REQUIRED',message:'Clarity project or token binding unavailable'}});continue;}
      try{rows.push({projectId:project.id,snapshot:await fetchClaritySnapshot({projectId:project.id,token,days:3,now,fetchImpl:fetcher})});}
      catch(error){rows.push({projectId:project.id,error:{code:error.code??'CLARITY_REFRESH_FAILED',message:'Clarity provider evidence unavailable'}});}
    }
    return {family,rows};
  }
  const collectSocial=fleetSocialUsageEligible(env,family,projects);
  const approved=approvedCloudUsageIds(env,family,projects,usageAuthority);
  const cloudIds=new Set([...approved,...(collectSocial?['fleet-social']:[])]);
  const missingBrowserAllowed=tokenlessUsagePortfolio&&family==='usage'&&ownerEnvironment(env.OWNER_STORE_ID)==='production'&&env.SITE_HEALTH_WRITER_ROLE==='active';
  if(!env.APP_HEALTH_READ_TOKEN&&!cloudIds.size&&!missingBrowserAllowed)throw unavailable('App Health read token binding unavailable');
  const providerProjects=cloudIds.size?projects.filter(project=>!cloudIds.has(project.id)):projects;
  const collect=family==='usage'?collectUsageEvidence:collectProviderRevenueEvidence;
  const failureSnapshot=family==='usage'?usageFailureSnapshot:providerRevenueFailureSnapshot;
  let snapshot;
  try{
    if(cloudIds.size&&!providerProjects.some(isCurrentPortfolioProject))snapshot={schemaVersion:1,observedAt:now(),records:{}};
    else if(!env.APP_HEALTH_READ_TOKEN)snapshot=failureSnapshot(providerProjects,now);
    else snapshot=await collect({projects:providerProjects,credential:env.APP_HEALTH_READ_TOKEN,fetcher,now:family==='usage'?now:()=>Date.parse(now())});
  }catch{snapshot=failureSnapshot(providerProjects,now);}
  if(collectSocial){
    const record=await collectFleetSocialUsage(env.FLEET_SOCIAL_USAGE,now);
    snapshot={...snapshot,observedAt:now(),records:{...snapshot.records,'fleet-social':record}};
  }
  if(approved.length){
    const bindings=approvedBindings(env);
    const results=await Promise.all(approved.map(async id=>[id,await collectApprovedUsage(id,bindings[id],now)]));
    snapshot={...snapshot,observedAt:now(),records:{...snapshot.records,...Object.fromEntries(results)}};
  }
  return {family,snapshot};
}
export function currentCollectorProjects(projects){return projects.filter(isCurrentPortfolioProject);}
export async function prepareBatchPublication({store,bucket,job,batch,now}) {
  if(batch.family!==job.family)throw unavailable('Collector family mismatch');
  if(job.family==='clarity'){
    const documents=[];
    for(const row of batch.rows){
      if(!job.targets.includes(row.projectId))throw unavailable('Collector project mismatch');
      if(!row.snapshot){documents.push(row);continue;}
      validateHttpSnapshot('clarity',row.snapshot,row.projectId);
      const document={schema:'site-health.cloud-evidence.v1',family:'clarity',source:'clarity-data-export',provenance:'provider',observedAt:row.snapshot.observedAt,payload:row.snapshot};
      documents.push({...row,reference:await writeEvidence(bucket,document)});
    }
    return {family:job.family,rows:documents};
  }
  const previousReference=store.getMetadata(`cloud:source:${job.family}`)?.value??null;
  const previous=previousReference?(await readEvidence(bucket,previousReference,job.family)).payload:null;
  // A bounded batch must preserve observations for products not in this batch.
  // Shared merge rules still decide failures, explicit unknowns and local feeds.
  const attempted={...batch.snapshot.records};
  if(job.family==='usage')for(const id of Object.keys(attempted)){
    if(cloudUsageRow(id,previous?.records?.[id])&&!cloudUsageRow(id,attempted[id]))
      attempted[id]=id==='fleet-social'?failedFleetSocialUsage('source-unavailable',batch.snapshot.observedAt):failedApprovedUsage(id,batch.snapshot.observedAt);
  }
  const incoming={...batch.snapshot,records:{...(previous?.records??{}),...attempted}};
  const snapshot=(job.family==='usage'?mergeUsageSnapshots:mergeProviderRevenueSnapshots)(incoming,previous);
  validateHttpSnapshot(job.family,snapshot);
  const reference=await writeEvidence(bucket,{schema:'site-health.cloud-evidence.v1',family:job.family,source:job.family==='usage'&&Object.keys(CLOUD_USAGE_SOURCES).some(id=>cloudUsageRow(id,snapshot.records[id]))?'fleet-usage-aggregates':'app-health-aggregate-api',provenance:'provider',observedAt:batch.snapshot.observedAt,payload:snapshot});
  return {family:job.family,reference,snapshot,previousDigest:previousReference?.digest??null,
    failures:Object.values(attempted).filter(row=>row.status==='failed').length,
    count:Object.keys(batch.snapshot.records).length};
}
export function commitBatchPublication({store,database,job,publication,now}) {
  const batchId=String(job.progress?.completed??0);
  const previous=database.prepare('SELECT digest FROM _cloud_publications WHERE job_id=? AND batch_id=?').get(job.runId,batchId);
  if(previous)return {duplicate:true};
  if(job.family==='clarity'){
    for(const row of publication.rows){
      if(row.reference){store.setMetadata(`cloud:clarity:${row.projectId}`,row.reference,{now});store.setMetadata(`clarity-snapshot:${row.projectId}`,row.snapshot,{now});}
      const receipt=readRefreshReceipt(store,'clarity',{scope:'project',projectId:row.projectId});
      if(!receipt||receipt.runId===job.runId)recordRefreshReceipt(store,{family:'clarity',scope:'project',projectId:row.projectId,runId:job.runId,state:row.error?'failed':'succeeded',startedAt:job.startedAt,finishedAt:now,resultCount:row.snapshot?1:0,code:row.error?.code,summary:row.error?.message??'Clarity evidence published'});
    }
  }else{
    const current=store.getMetadata(`cloud:source:${job.family}`)?.value?.digest??null;
    if(current!==publication.previousDigest)throw Object.assign(new Error('Collector evidence changed during publication'),{code:'PUBLICATION_REVISION_CONFLICT'});
    store.setMetadata(`cloud:source:${job.family}`,publication.reference,{now});
    store.setMetadata(`cloud:source-projects:${job.family}`,Object.keys(publication.snapshot.records),{now});
    if(job.family==='usage')for(const [id,source] of Object.entries(CLOUD_USAGE_SOURCES)){
      if(cloudUsageRow(id,publication.snapshot.records[id]))store.setMetadata(usageAuthorityKey(id),source,{now});
    }
  }
  const digest=publication.reference?.digest??snapshotDigest(publication.rows.map(r=>({projectId:r.projectId,digest:r.reference?.digest??null,error:r.error?.code??null})));
  database.prepare('INSERT INTO _cloud_publications(job_id,batch_id,digest,published_at) VALUES (?,?,?,?)').run(job.runId,batchId,digest,now);
  return {duplicate:false};
}
export async function httpReadinessObservations(store,bucket,projects,seeded=[],allowBackfill=false){
  seeded=qualifiedSeededReadiness(seeded);
  const observations=[],authoritativeKeys=new Set(),providerGroups=new Set(),failedGroups=new Set();
  const cloudAuthority=new Set();
  const group=row=>`${row.projectId}\0${row.source}`;
  const key=row=>`${group(row)}\0${row.id}`;
  for(const family of ['usage','provider-revenue']){
    const reference=store.getMetadata(`cloud:source:${family}`)?.value;
    if(!reference)continue;
    const coverageKey=`cloud:source-projects:${family}`;
    let snapshot;
    try{
      snapshot=await sourceSnapshot(store,bucket,family);
      if(allowBackfill&&store.getMetadata(`cloud:source:${family}`)?.value?.digest===reference.digest){
        if(!store.getMetadata(coverageKey))store.setMetadata(coverageKey,Object.keys(snapshot.records));
        if(family==='usage')for(const [id,source] of Object.entries(CLOUD_USAGE_SOURCES)){
          if(cloudUsageRow(id,snapshot.records[id])&&!store.getMetadata(usageAuthorityKey(id)))store.setMetadata(usageAuthorityKey(id),source);
        }
      }
    }catch{
      const coverage=store.getMetadata(coverageKey)?.value;
      // Pre-coverage runtimes cannot establish which projects were attempted.
      // A missing/corrupt cloud snapshot must not requalify any old seed reading.
      const possiblyAttempted=Array.isArray(coverage)?projects.filter(project=>coverage.includes(project.id)):projects;
      snapshot=(family==='usage'?usageFailureSnapshot:providerRevenueFailureSnapshot)(possiblyAttempted);
      // Older coverage listed project IDs only. A known seeded ledger also
      // establishes its source when the referenced aggregate is unavailable.
      if(family==='usage')for(const [id,source] of Object.entries(CLOUD_USAGE_SOURCES)){
        if(Object.hasOwn(snapshot.records,id)&&
          (store.getMetadata(usageAuthorityKey(id))?.value===source||seeded.some(row=>row.projectId===id&&cloudUsageRow(id,row)))){
          snapshot.records[id]=id==='fleet-social'?failedFleetSocialUsage('source-unavailable',snapshot.observedAt):failedApprovedUsage(id,snapshot.observedAt);
        }
      }
    }
    if(family==='usage')for(const id of Object.keys(CLOUD_USAGE_SOURCES)){if(cloudUsageRow(id,snapshot?.records?.[id]))cloudAuthority.add(id);}
    const attempted=projects.filter(project=>Object.hasOwn(snapshot?.records??{},project.id));
    const rows=(family==='usage'?usageObservations:providerRevenueObservations)(attempted,snapshot);
    for(const row of rows){
      authoritativeKeys.add(key(row));
      if(family==='provider-revenue')providerGroups.add(group(row));
      if(snapshot.records[row.projectId]?.status==='failed')failedGroups.add(group(row));
      observations.push(row);
    }
  }
  const supersededUsage=row=>cloudAuthority.has(row.projectId)&&row.source!==CLOUD_USAGE_SOURCES[row.projectId]
    &&(row.source==='app-health.browser-report'||row.source===INTERNAL_USAGE_SOURCES[row.projectId])
    &&['monthly-browser-proxy','monthly-local-proxy','high-intent-events'].includes(row.id);
  const replaced=row=>authoritativeKeys.has(key(row))||providerGroups.has(group(row))||supersededUsage(row);
  const retained=seeded.filter(row=>replaced(row)&&failedGroups.has(group(row))&&
    (row.value!=null||(row.value===null&&cloudUsageRow(row.projectId,row)&&row.status==='retained')));
  const retainedKeys=new Set(retained.map(key));
  return [...seeded.filter(row=>!replaced(row)),
    ...retained.map(row=>row.value===null?row:({...row,value:null,qualification:'unknown',status:'retained',
      gap:`Refresh unavailable; last-known seeded ${row.value} ${row.unit??''} observed ${row.observedAt??'at an unknown date'}. ${row.gap??''}`.slice(0,1600)})),
    ...observations.filter(row=>!retainedKeys.has(key(row)))];
}
export async function liveClarityProjection(store,bucket,projectId,runtime,now,registry=null){
  registry??=await clarityRegistry(bucket,runtime);
  const reference=store.getMetadata(`cloud:clarity:${projectId}`)?.value;
  let snapshot=null,invalid=false;
  try{if(reference)snapshot=validateHttpSnapshot('clarity',(await readEvidence(bucket,reference,'clarity')).payload,projectId);}
  catch{invalid=true;}
  const view={getMetadata:key=>key===`clarity-snapshot:${projectId}`&&(snapshot||invalid)
    ?snapshot?{value:snapshot,updatedAt:snapshot.observedAt}:null:store.getMetadata(key)};
  const projection=readClarityProjection(view,projectId,registry,{now});
  return invalid?{...projection,state:'unavailable',snapshot:null,failure:{code:'CLARITY_EVIDENCE_UNAVAILABLE',message:'Clarity evidence could not be verified.'}}:projection;
}
export async function httpClarityProjections(store,bucket,projects,runtime,now){
  const registry=await clarityRegistry(bucket,runtime),rows={};
  for(const project of projects)rows[project.id]=await liveClarityProjection(store,bucket,project.id,runtime,now,registry);
  return rows;
}
