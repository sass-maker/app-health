import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { safeCoverageUrl,urlInCoverageScope } from '../lib/search-index-scope.mjs';
import { selectSearchConsoleProperty } from '../lib/search-console.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';
import { inventoryArtifactKey,inventoryArtifactLimit,inventoryArtifactDigest,validateInventoryArtifact,verifyInventoryReference,qualifyStoredInventorySummary } from './sitemap-inventory.mjs';

const day=86_400_000,minute=60_000,maxCohorts=50,perRunLimit=100,propertyDailyLimit=1800,minimumEnrollmentWindow=7*60*minute;
const idsKey='cloud:index-followups:ids',flightKey='cloud:index-followups:reservation',budgetKey='cloud:index-followups:budget',runLimitKey='cloud:index-followups:run-limits';
const key=id=>`cloud:index-followups:cohort:${id}`;
const resolved=observation=>['indexed','not-indexed','unknown'].includes(observation?.state);
const timestamp=value=>new Date(value).toISOString();
const sameUrl=value=>typeof value==='string'&&value.length<=2048&&safeCoverageUrl(value)?.href===value;
const idOk=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{0,99}$/u.test(value);
const fail=(message,statusCode=400)=>{throw Object.assign(Error(message),{statusCode});};
const quotaDay=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
const metadata=(store,name)=>store.getMetadata(name)?.value;
function targets(catalog){return catalog.collectorTargets?.['sitemap-inventory']??[];}
function cohortTarget(catalog,projectId){return catalog.projects?.some(row=>row.id===projectId&&isCurrentPortfolioProject(row))?targets(catalog).find(row=>row.projectId===projectId&&sameUrl(row.surfaceUrl)):null;}
function currentProperty(store,target,now,required=null){
  const records=Object.values(metadata(store,'cloud:staging-observations:search')??{});
  const properties=[...new Set(records.filter(row=>typeof row.property==='string'&&Number.isFinite(Date.parse(row.observedAt))&&Date.parse(row.observedAt)<=now+minute&&now-Date.parse(row.observedAt)<=7*day).map(row=>row.property))].filter(property=>!required||property===required);
  return selectSearchConsoleProperty(target.surfaceUrl,properties.map(siteUrl=>({siteUrl})))?.siteUrl??null;
}
function readCohorts(store){return (metadata(store,idsKey)??[]).map(id=>metadata(store,key(id))).filter(Boolean);}
function save(store,cohort,now){store.setMetadata(key(cohort.id),cohort,{now:timestamp(now)});}
const inWindow=(observation,round)=>resolved(observation)&&Date.parse(observation.observedAt)>=Date.parse(round.dueAt)&&Date.parse(observation.observedAt)<Date.parse(round.expiresAt);
function persistedBudget(store,now,catalog){
  const date=quotaDay(now),previous=metadata(store,budgetKey)??{};
  if(previous.day===date)return previous;
  // One full-surface run can straddle the quota-day boundary. Reserve its
  // worst-case two URL Inspection requests per canonical surface on each new day.
  const count=catalog.collectorTargets?.search?.length??0;
  if(!Number.isInteger(count)||count<1||count>256)fail('Current Search Console target policy unavailable',503);
  return {day:date,surfaces:2*count,properties:{},runs:{}};
}
function runBudget(budget,run){return budget.runs[run]??{inspections:0,surface:false};}
function saveBudget(store,budget,now){store.setMetadata(budgetKey,budget,{now:timestamp(now)});}
export function admitSurfaceRun(store,catalog,run,now){
  const budget=persistedBudget(store,now,catalog),prior=runBudget(budget,run);
  if(prior.surface)return {accepted:true};
  const count=2*catalog.collectorTargets.search.length;
  if(budget.surfaces+count+Math.max(0,...Object.values(budget.properties))>propertyDailyLimit)fail('Daily Google inspection allowance unavailable',429);
  budget.surfaces+=count;budget.runs[run]={...prior,surface:true};saveBudget(store,budget,now);return {accepted:true};
}
export async function prepareCohort({env,runtime,catalog,store,input,now}){
  if(!input||Object.keys(input).sort().join(',')!=='id,projectId,sourceRevision,urls'||!idOk(input.id)||!idOk(input.projectId)||(typeof input.sourceRevision!=='string'||!/^([a-f0-9]{40})$/u.test(input.sourceRevision))||!Array.isArray(input.urls)||input.urls.length<1||input.urls.length>50||new Set(input.urls).size!==input.urls.length||!input.urls.every(sameUrl))fail('A fixed cohort requires an ID, 40-character source revision and 1–50 unique qualified HTTPS URLs');
  const target=cohortTarget(catalog,input.projectId);if(!target||input.urls.some(url=>!urlInCoverageScope(url,target.surfaceUrl)))fail('URLs must belong to the current canonical public surface');
  const existing=metadata(store,key(input.id)),urls=input.urls.toSorted();
  if(existing){if(existing.projectId!==input.projectId||existing.sourceRevision!==input.sourceRevision||existing.surfaceUrl!==target.surfaceUrl||JSON.stringify(existing.urls)!==JSON.stringify(urls))fail('Cohort ID already belongs to another fixed sample',409);return {existing};}
  const records=metadata(store,'cloud:staging-observations:sitemap-inventory')??{},row=records[`${target.projectId}:${target.surfaceUrl}`];
  let summary;try{summary=qualifyStoredInventorySummary(target,row,timestamp(now));}catch{fail('A qualified current hosted sitemap inventory is required',409);}
  const deadline=Math.min(now+7*day,Date.parse(summary.observedAt)+7*day);
  if(deadline-now<minimumEnrollmentWindow||Date.parse(summary.observedAt)>now+minute)fail('Refresh the hosted sitemap inventory before enrolling; at least seven hours of qualification must remain',409);
  const identity=env.OWNER_STORE_ID,seed=runtime.productionSeedDigest;
  if(!validDigest(summary.artifactDigest)||!validDigest(seed))fail('Hosted inventory artifact unavailable',409);
  await verifyInventoryReference(env.EVIDENCE,identity,seed,summary);
  const object=await env.EVIDENCE.get(inventoryArtifactKey(identity,seed,summary.artifactDigest));
  if(!object||object.size>inventoryArtifactLimit)fail('Hosted inventory artifact unavailable',409);
  const artifact=validateInventoryArtifact({...await object.json(),observedAt:summary.observedAt},{identity,seedDigest:seed,target,now:timestamp(now)});
  if(inventoryArtifactDigest(artifact)!==summary.artifactDigest||artifact.fingerprint!==summary.fingerprint||artifact.urls.length!==summary.total||artifact.sitemaps.length!==summary.sitemapCount)fail('Hosted inventory integrity failed',409);
  const inventory=new Set(artifact.urls);if(urls.some(url=>!inventory.has(url)))fail('Every fixed URL must be in the qualified hosted sitemap inventory');
  const property=currentProperty(store,target,now);if(!property)fail('A recent covering Google Search Console property is required',409);
  return {cohort:{id:input.id,projectId:input.projectId,sourceRevision:input.sourceRevision,surfaceUrl:target.surfaceUrl,property,urls,enrolledAt:timestamp(now),baselineDeadline:timestamp(deadline),inventoryObservedAt:summary.observedAt,inventoryDigest:summary.artifactDigest,inventoryFingerprint:summary.fingerprint,baseline:{},baselineAttempts:0,baselineFailures:0,baselineStatus:'pending',baselineHistory:[],rounds:[]}};
}
export function enrollCohort(store,prepared,catalog,now,historicalCount=0){
  if(prepared.existing)return {cohort:prepared.existing,created:false};
  const cohort=prepared.cohort,ids=metadata(store,idsKey)??[],existing=metadata(store,key(cohort.id));
  if(existing){if(existing.projectId===cohort.projectId&&existing.sourceRevision===cohort.sourceRevision&&existing.surfaceUrl===cohort.surfaceUrl&&JSON.stringify(existing.urls)===JSON.stringify(cohort.urls))return {cohort:existing,created:false};fail('Cohort ID already belongs to another fixed sample',409);}
  const target=cohortTarget(catalog,cohort.projectId),inventory=metadata(store,'cloud:staging-observations:sitemap-inventory')?.[`${cohort.projectId}:${cohort.surfaceUrl}`];
  if(!target||target.surfaceUrl!==cohort.surfaceUrl||inventory?.artifactDigest!==cohort.inventoryDigest||!currentProperty(store,target,now,cohort.property))fail('Sitemap or Google property changed during enrollment; retry',409);
  if(Date.parse(cohort.baselineDeadline)-now<minimumEnrollmentWindow)fail('Refresh the hosted sitemap inventory before enrolling',409);
  if(ids.length+historicalCount>=maxCohorts)fail('Fixed cohort register is full',409);
  save(store,cohort,now);store.setMetadata(idsKey,[...ids,cohort.id],{now:timestamp(now)});return {cohort,created:true};
}
function phase(cohort,days){return days===0?null:cohort.rounds.find(row=>row.days===days);}
function phaseStatus(cohort,round){return round?round.status:cohort.baselineStatus;}
function attemptHistory(cohort,round){return round?(round.history??=[]):(cohort.baselineHistory??=[]);}
function finishAttempt(cohort,round,flight,outcome,now,failure){
  const attempt=attemptHistory(cohort,round).find(row=>row.id===flight.id);
  if(attempt){attempt.finishedAt=timestamp(now);attempt.outcome=outcome;if(failure)attempt.failure=failure;}
}
function closeFlight(store,now){const flight=metadata(store,flightKey);if(!flight||flight.state!=='reserved'||now<Date.parse(flight.leaseExpiresAt))return flight;
  const cohort=metadata(store,key(flight.cohortId));if(cohort){const round=phase(cohort,flight.days);if(round){round.interrupted=(round.interrupted??0)+1;round.status='pending';}else cohort.baselineStatus='pending';finishAttempt(cohort,round,flight,'interrupted',now,'LEASE_EXPIRED');save(store,cohort,now);}
  const expired={...flight,state:'interrupted'};store.setMetadata(flightKey,expired,{now:timestamp(now)});return expired;
}
function closeExpired(cohort,catalog,now){
  const target=cohortTarget(catalog,cohort.projectId),same=target?.surfaceUrl===cohort.surfaceUrl;
  let changed=false;
  if(!['complete','missed','failed','scope-changed'].includes(cohort.baselineStatus)&&(!same||now>=Date.parse(cohort.baselineDeadline))){cohort.baselineStatus=same?'missed':'scope-changed';changed=true;}
  for(const round of cohort.rounds??[]){if(['complete','missed','failed','scope-changed'].includes(round.status))continue;if(!same||now>=Date.parse(round.expiresAt)){round.status=same?'missed':'scope-changed';round.failure=same?'Observation window passed; historical indexing cannot be reconstructed':'Current public surface no longer matches this fixed cohort';changed=true;}}
  return changed;
}
function pendingWork(store,catalog,now,allowedProperty=()=>true){
  for(const cohort of readCohorts(store)){
    if(closeExpired(cohort,catalog,now))save(store,cohort,now);
    const target=cohortTarget(catalog,cohort.projectId);if(!target||target.surfaceUrl!==cohort.surfaceUrl||!currentProperty(store,target,now,cohort.property)||!allowedProperty(cohort.property))continue;
    if(cohort.baselineStatus!=='complete'){
      if(['pending','retrying'].includes(cohort.baselineStatus)&&(!cohort.baselineRetryAt||now>=Date.parse(cohort.baselineRetryAt))){const url=cohort.urls.find(url=>!resolved(cohort.baseline[url]));if(url)return {cohort,round:null,url};}
      continue;
    }
    for(const round of cohort.rounds){if(!['pending','retrying'].includes(round.status)||now<Date.parse(round.dueAt)||now>=Date.parse(round.expiresAt)||round.retryAt&&now<Date.parse(round.retryAt))continue;const url=cohort.urls.find(url=>!inWindow(round.observations[url],round));if(url)return {cohort,round,url};}
  }
  return null;
}
export function dueFollowups(store,catalog,now){const flight=closeFlight(store,now),budget=persistedBudget(store,now,catalog);return {due:flight?.state!=='reserved'&&!!pendingWork(store,catalog,now,property=>budget.surfaces+(budget.properties[property]??0)<propertyDailyLimit)};}
export function reserveFollowup(store,catalog,run,now){
  const flight=closeFlight(store,now);if(flight?.state==='reserved')fail('An inspection reservation is already active; retry after its lease',409);
  const budget=persistedBudget(store,now,catalog),usage=runBudget(budget,run);
  const runs=Object.fromEntries(Object.entries(metadata(store,runLimitKey)??{}).filter(([,value])=>now-Date.parse(value.lastAt)<day));
  const used=runs[run]?.count??0;
  if(used>=perRunLimit||Object.keys(runs).length>=200&&!Object.hasOwn(runs,run)||Object.keys(budget.runs).length>=200&&!Object.hasOwn(budget.runs,run))return {reservation:null};
  const work=pendingWork(store,catalog,now,property=>!runs[run]?.blockedProperties?.includes(property)&&budget.surfaces+(budget.properties[property]??0)<propertyDailyLimit);if(!work)return {reservation:null};
  const {cohort,round,url}=work,property=cohort.property;
  if(budget.surfaces+(budget.properties[property]??0)>=propertyDailyLimit)return {reservation:null};
  const attempts=round?round.attempts:cohort.baselineAttempts;
  if(attempts>=100){if(round)round.status='failed';else cohort.baselineStatus='failed';save(store,cohort,now);return {reservation:null};}
  const expiresAt=round?round.expiresAt:cohort.baselineDeadline,leaseExpiresAt=timestamp(Math.min(now+5*minute,Date.parse(expiresAt)));
  const reservation={id:crypto.randomUUID(),cohortId:cohort.id,days:round?.days??0,url,property,run,issuedAt:timestamp(now),leaseExpiresAt,state:'reserved'};
  budget.properties[property]=(budget.properties[property]??0)+1;budget.runs[run]={...usage,inspections:usage.inspections+1};saveBudget(store,budget,now);
  runs[run]={...runs[run],count:used+1,lastAt:timestamp(now)};store.setMetadata(runLimitKey,runs,{now:timestamp(now)});
  attemptHistory(cohort,round).push({id:reservation.id,urlIndex:cohort.urls.indexOf(url),issuedAt:reservation.issuedAt,leaseExpiresAt,outcome:'reserved'});
  if(round){round.attempts++;round.status='running';}else{cohort.baselineAttempts++;cohort.baselineStatus='running';}save(store,cohort,now);store.setMetadata(flightKey,reservation,{now:timestamp(now)});
  return {reservation:{id:reservation.id,url,property,leaseExpiresAt}};
}
function observation(result,flight,now){
  if(!result||result.inspectedUrl!==flight.url||!['indexed','not-indexed','unknown','unavailable'].includes(result.state)||!['PASS','FAIL','NEUTRAL','VERDICT_UNSPECIFIED',null].includes(result.verdict??null))fail('Invalid Google inspection observation');
  const state=result.verdict==='PASS'?'indexed':['FAIL','NEUTRAL'].includes(result.verdict)?'not-indexed':'unknown';
  if(result.state!=='unavailable'&&(result.verdict==null||result.state!==state)||result.state==='unavailable'&&result.verdict!=null)fail('Inspection verdict does not match the result');
  const row={inspectedUrl:flight.url,state:result.state,verdict:result.verdict??null,observedAt:timestamp(now)};
  for(const field of ['coverageState','robotsTxtState','indexingState','pageFetchState'])if(typeof result[field]==='string'&&result[field].length<=500)row[field]=result[field];
  if(result.state==='unavailable')row.failureReason=['AUTH','PROPERTY','QUOTA','PROVIDER'].includes(result.failure)?result.failure:'PROVIDER';return row;
}
export function commitFollowup(store,catalog,run,input,now){
  const flight=metadata(store,flightKey);if(!flight||flight.run!==run||flight.id!==input?.reservationId)fail('Unknown inspection reservation',409);
  if(flight.state==='completed'){if(flight.resultDigest===snapshotDigest(input.result))return {accepted:true};fail('Inspection reservation already has another result',409);}
  if(flight.state!=='reserved'||now>=Date.parse(flight.leaseExpiresAt))fail('Inspection reservation expired',409);
  const cohort=metadata(store,key(flight.cohortId)),round=cohort&&phase(cohort,flight.days),target=cohort&&cohortTarget(catalog,cohort.projectId);
  if(!cohort||flight.days&&!round||!target||target.surfaceUrl!==cohort.surfaceUrl||!currentProperty(store,target,now,flight.property)||phaseStatus(cohort,round)!=='running')fail('Fixed cohort authorization changed',409);
  const row=observation(input.result,flight,now),completeRows=round?round.observations:cohort.baseline;
  completeRows[flight.url]=row;
  finishAttempt(cohort,round,flight,row.state,now,row.failureReason);
  if(row.failureReason==='PROPERTY'){
    const runs=metadata(store,runLimitKey)??{},usage=runs[run];
    if(usage){usage.blockedProperties=[...new Set([...(usage.blockedProperties??[]),flight.property])];store.setMetadata(runLimitKey,runs,{now:timestamp(now)});}
  }
  if(round){
    if(cohort.urls.every(url=>inWindow(round.observations[url],round))){round.status='complete';round.finishedAt=timestamp(now);delete round.retryAt;delete round.failure;}
    else if(row.state==='unavailable'){round.failures++;round.status=round.failures>=3?'failed':'retrying';round.retryAt=timestamp(now+60*minute);round.failure='Google inspection unavailable; prior observations retained';}
    else round.status='pending';
  }else if(cohort.urls.every(url=>resolved(cohort.baseline[url]))){
    cohort.baselineStatus='complete';cohort.baselineAt=timestamp(now);cohort.rounds=[3,7].map(days=>({days,dueAt:timestamp(now+days*day),expiresAt:timestamp(now+(days+2)*day),status:'pending',attempts:0,failures:0,observations:{},history:[]}));
  }else if(row.state==='unavailable'){cohort.baselineFailures++;cohort.baselineStatus=cohort.baselineFailures>=3?'failed':'retrying';cohort.baselineRetryAt=timestamp(now+60*minute);}else cohort.baselineStatus='pending';
  save(store,cohort,now);store.setMetadata(flightKey,{...flight,state:'completed',resultDigest:snapshotDigest(input.result)},{now:timestamp(now)});return {accepted:true};
}
export function hostedCohortSummaries(store,catalog){return readCohorts(store).map(cohort=>({id:cohort.id,projectId:cohort.projectId,surfaceUrl:cohort.surfaceUrl,currentSurface:cohortTarget(catalog,cohort.projectId)?.surfaceUrl===cohort.surfaceUrl,sourceRevision:cohort.sourceRevision,enrolledAt:cohort.enrolledAt,baselineStatus:cohort.baselineStatus,baselineAt:cohort.baselineAt??null,baselineChecked:Object.values(cohort.baseline).filter(resolved).length,total:cohort.urls.length,baselineIndexed:Object.values(cohort.baseline).filter(row=>row.state==='indexed').length,rounds:cohort.rounds.map(round=>({days:round.days,dueAt:round.dueAt,status:round.status,observedAt:round.finishedAt??null,checked:Object.values(round.observations).filter(row=>inWindow(row,round)).length,indexed:Object.values(round.observations).filter(row=>inWindow(row,round)&&row.state==='indexed').length,regressions:cohort.urls.filter(url=>cohort.baseline[url]?.state==='indexed'&&round.observations[url]?.state==='not-indexed'&&inWindow(round.observations[url],round)).length,failure:round.failure??null}))}));}

export function cohortDetails(store,id){
  if(!idOk(id))fail('Invalid cohort identifier');
  const cohort=metadata(store,key(id));if(!cohort)return null;
  const details=history=>(history??[]).map(({urlIndex,...attempt})=>({...attempt,url:cohort.urls[urlIndex]}));
  return {...cohort,baselineHistory:details(cohort.baselineHistory),rounds:cohort.rounds.map(round=>({...round,history:details(round.history)}))};
}
export function overlayHostedCohorts(payload,store,catalog,enabled){
  const summaries=hostedCohortSummaries(store,catalog);
  return {...payload,outcomes:{...payload.outcomes,indexCoverage:(payload.outcomes?.indexCoverage??[]).map(row=>({
    ...row,indexCoverage:{...row.indexCoverage,hostedFollowupsAvailable:enabled,followups:[...(row.indexCoverage?.followups??[]),...summaries.filter(summary=>summary.projectId===row.projectId&&summary.surfaceUrl===(row.indexCoverage?.surfaceUrl??row.domain))]}
  }))}};
}
