import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { prepareCohort,enrollCohort,dueFollowups,reserveFollowup,commitFollowup,admitSurfaceRun,hostedCohortSummaries,cohortDetails } from '../cloudflare/index-followups.mjs';
import { writeInventoryArtifact } from '../cloudflare/sitemap-inventory.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { runProductionIndexFollowups } from '../../../scripts/run-production-index-followups.mjs';
const day=86_400_000,at=Date.parse('2026-12-18T12:00:00Z'),seed='a'.repeat(64),identity='production-fixture',surfaceUrl='https://fixture.example/',projectId='fixture',urls=[surfaceUrl,`${surfaceUrl}article/`];
const catalog={projects:[{id:projectId,lifecycle:{status:'active'}}],collectorTargets:{search:[{projectId,surfaceUrl}], 'sitemap-inventory':[{projectId,surfaceUrl}]}};
const input={id:'fixed-fixture',projectId,sourceRevision:'b'.repeat(40),urls};
function storeFixture(){const map=new Map();return {getMetadata:key=>map.has(key)?{value:structuredClone(map.get(key))}:null,setMetadata:(key,value)=>map.set(key,structuredClone(value))};}
function bucketFixture(){const objects=new Map();return {put:async(key,body,options)=>{if(!objects.has(key))objects.set(key,{body,customMetadata:options.customMetadata,size:new TextEncoder().encode(body).length});return true;},get:async key=>{const value=objects.get(key);return value?{...value,json:async()=>JSON.parse(value.body)}:null;},head:async key=>objects.get(key)??null};}
async function fixture(){const store=storeFixture(),EVIDENCE=bucketFixture(),env={OWNER_STORE_ID:identity,EVIDENCE},runtime={productionSeedDigest:seed};
 const artifact={format:'app-health.sitemap-inventory.v1',ownerStoreId:identity,seedDigest:seed,projectId,surfaceUrl,observedAt:new Date(at).toISOString(),complete:true,urls,sitemaps:[`${surfaceUrl}sitemap.xml`],fingerprint:snapshotDigest(urls)};
 const artifactDigest=await writeInventoryArtifact(EVIDENCE,artifact,identity,seed);
 store.setMetadata('cloud:staging-observations:sitemap-inventory',{[`${projectId}:${surfaceUrl}`]:{projectId,surfaceUrl,observedAt:artifact.observedAt,complete:true,artifactDigest,fingerprint:artifact.fingerprint,total:2,sitemapCount:1}});
 const property=now=>store.setMetadata('cloud:staging-observations:search',{fixture:{projectId,surfaceUrl,property:'sc-domain:fixture.example',observedAt:new Date(now).toISOString()}});property(at);
 return {store,env,runtime,property};}
const result=(reservation,state='indexed')=>({reservationId:reservation.id,result:{inspectedUrl:reservation.url,state,verdict:state==='indexed'?'PASS':state==='not-indexed'?'FAIL':null,...(state==='unavailable'?{failure:'QUOTA'}:{})}});
test('fixed baseline authorization, durable per-call reservations, retry and exact D+3/D+7 windows',async()=>{
 const {store,env,runtime,property}=await fixture(),prepare=values=>prepareCohort({env,runtime,catalog,store,input:values,now:at});
 await assert.rejects(prepare({...input,urls:['https://outside.example/']}));await assert.rejects(prepare({...input,urls:[`${surfaceUrl}missing/`]}));
 const {cohort,created}=enrollCohort(store,await prepare(input),catalog,at);assert.equal(created,true);assert.equal(cohort.baselineStatus,'pending');assert.deepEqual(enrollCohort(store,await prepare(input),catalog,at),{cohort,created:false});
 await assert.rejects(prepare({...input,sourceRevision:[input.sourceRevision]}));
 assert.equal(dueFollowups(store,catalog,at).due,true);assert.deepEqual(admitSurfaceRun(store,catalog,'1:1',at),{accepted:true});assert.deepEqual(admitSurfaceRun(store,catalog,'1:1',at),{accepted:true});
 let first=reserveFollowup(store,catalog,'1:1',at).reservation;assert.equal(first.url,urls[0]);assert.throws(()=>reserveFollowup(store,catalog,'1:1',at+1000));assert.throws(()=>commitFollowup(store,catalog,'2:1',result(first),at+1000));
 commitFollowup(store,catalog,'1:1',result(first),at+1000);assert.deepEqual(commitFollowup(store,catalog,'1:1',result(first),at+1001),{accepted:true});assert.throws(()=>commitFollowup(store,catalog,'1:1',result(first,'not-indexed'),at+1001));
 const second=reserveFollowup(store,catalog,'1:1',at+2000).reservation;commitFollowup(store,catalog,'1:1',result(second,'indexed'),at+3000);
 let row=hostedCohortSummaries(store,catalog)[0];assert.equal(row.baselineIndexed,2);assert.equal(row.baselineStatus,'complete');assert.equal(Date.parse(row.rounds[0].dueAt),at+3000+3*day);assert.equal(dueFollowups(store,catalog,at+3000).due,false);
 const due=at+3000+3*day;property(due);first=reserveFollowup(store,catalog,'3:1',due).reservation;commitFollowup(store,catalog,'3:1',result(first,'not-indexed'),due+1000);
 const missed=reserveFollowup(store,catalog,'3:1',due+2000).reservation;commitFollowup(store,catalog,'3:1',result(missed,'unavailable'),due+3000);assert.equal(dueFollowups(store,catalog,due+30*60_000).due,false);
 const retry=reserveFollowup(store,catalog,'4:1',due+61*60_000).reservation;assert.equal(retry.url,missed.url);commitFollowup(store,catalog,'4:1',result(retry),due+61*60_000+1000);
 row=hostedCohortSummaries(store,catalog)[0];assert.deepEqual([row.rounds[0].status,row.rounds[0].checked,row.rounds[0].regressions],['complete',2,1]);property(at+10*day);assert.equal(dueFollowups(store,catalog,at+10*day).due,false);assert.equal(hostedCohortSummaries(store,catalog)[0].rounds[1].status,'missed');
 const existing=enrollCohort(store,await prepare(input),catalog,at+10*day);assert.equal(existing.created,false);assert.equal(existing.cohort.baselineStatus,'complete');assert.equal(existing.cohort.rounds[1].status,'missed');
 const history=cohortDetails(store,input.id).rounds[0].history;assert.equal(history.length,3);assert.equal(history[1].id,missed.id);assert.equal(history[1].failure,'QUOTA');assert.equal(history[1].url,missed.url);assert.equal(history[2].outcome,'indexed');
});
test('interrupted reservation counts and expires without replay, shared property budget is bounded',async()=>{
 const {store,env,runtime}=await fixture();enrollCohort(store,await prepareCohort({env,runtime,catalog,store,input,now:at}),catalog,at);
 const reservation=reserveFollowup(store,catalog,'1:1',at).reservation;assert.throws(()=>commitFollowup(store,catalog,'1:1',result(reservation),at+6*60_000));const recovery=reserveFollowup(store,catalog,'2:1',at+6*60_000).reservation;assert.equal(recovery.url,reservation.url);assert.notEqual(recovery.id,reservation.id);
 const history=cohortDetails(store,input.id).baselineHistory;assert.equal(history[0].outcome,'interrupted');assert.equal(history[0].id,reservation.id);assert.equal(history[0].failure,'LEASE_EXPIRED');assert.equal(history[1].outcome,'reserved');
 const budget=store.getMetadata('cloud:index-followups:budget').value;assert.equal(budget.properties['sc-domain:fixture.example'],2);budget.surfaces=1799;store.setMetadata('cloud:index-followups:budget',budget);assert.throws(()=>admitSurfaceRun(store,catalog,'3:1',at+6*60_000));
});
test('GitHub runner reserves before each Google call and publishes only typed observation',async()=>{
 const env={FLEET_COLLECTOR_ORIGIN:'https://owner.example',FLEET_STAGE_ID:identity,ACTIONS_ID_TOKEN_REQUEST_URL:'https://example.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',FLEET_GOOGLE_AUTH_MODE:'oauth',SEARCH_CONSOLE_QUOTA_PROJECT:'fixture',GITHUB_OUTPUT:'fixture'};
 let calls=[],reserved=false,tokenRefresh=0,inspectCalls=0;const reservation={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',url:surfaceUrl,property:'sc-domain:fixture.example',leaseExpiresAt:new Date(Date.now()+60_000).toISOString()};
 const fetchImpl=async(url,options)=>{const parsed=new URL(url);if(parsed.hostname.endsWith('actions.githubusercontent.com')){calls.push(parsed.searchParams.get('audience'));return Response.json({value:'fixture.jwt.token'});}assert.equal(parsed.origin,env.FLEET_COLLECTOR_ORIGIN);const action=parsed.pathname.split('/').at(-1);calls.push(action);if(action==='reserve'){if(reserved)return Response.json({reservation:null});reserved=true;return Response.json({reservation});}if(action==='observations'){assert.equal(inspectCalls,1);assert.deepEqual(JSON.parse(options.body),{reservationId:reservation.id,result:{inspectedUrl:surfaceUrl,state:'indexed',verdict:'PASS'}});return Response.json({accepted:true});}throw Error('Unexpected outbound request');};
 const outcome=await runProductionIndexFollowups('collect',env,{fetchImpl,refresh:async()=>{tokenRefresh++;return 'fixture-token';},inspect:async args=>{assert.equal(reserved,true);assert.equal(args.inspectionUrl,surfaceUrl);assert.equal(args.maxAttempts,1);assert.equal(args.requireQualifiedResult,true);inspectCalls++;return {inspectedUrl:surfaceUrl,state:'indexed',verdict:'PASS'};}});
 assert.deepEqual(outcome,{completed:1,unavailable:0});assert.equal(tokenRefresh,1);assert.equal(inspectCalls,1);assert.ok(calls.includes(`${env.FLEET_COLLECTOR_ORIGIN}/_internal/fleet-collectors/index-followups/reserve#POST`));
});

test('new enrollment requires seven hours of inventory qualification and rechecks after preparation',async()=>{
 const {store,env,runtime,property}=await fixture();
 const late=at+7*day-60_000;property(late);
 await assert.rejects(prepareCohort({env,runtime,catalog,store,input,now:late}),/Refresh the hosted sitemap inventory/);
 const valid=at+7*day-8*60*60_000;property(valid);const prepared=await prepareCohort({env,runtime,catalog,store,input,now:valid});
 assert.throws(()=>enrollCohort(store,prepared,catalog,valid+2*60*60_000),/Refresh the hosted sitemap inventory/);
});
test('one property denial records its attempt, then the same run continues independent cohorts',async()=>{
 const {store,env,runtime}=await fixture(),secondUrl='https://other.example/',secondId='other',secondProperty='sc-domain:other.example';
 const all={projects:[...catalog.projects,{id:secondId,lifecycle:{status:'active'}}],collectorTargets:{search:[...catalog.collectorTargets.search,{projectId:secondId,surfaceUrl:secondUrl}],'sitemap-inventory':[...catalog.collectorTargets['sitemap-inventory'],{projectId:secondId,surfaceUrl:secondUrl}]}};
 const artifact={format:'app-health.sitemap-inventory.v1',ownerStoreId:identity,seedDigest:seed,projectId:secondId,surfaceUrl:secondUrl,observedAt:new Date(at).toISOString(),complete:true,urls:[secondUrl],sitemaps:[secondUrl+'sitemap.xml'],fingerprint:snapshotDigest([secondUrl])};
 const digest=await writeInventoryArtifact(env.EVIDENCE,artifact,identity,seed);
 const records=store.getMetadata('cloud:staging-observations:sitemap-inventory').value;records[secondId+':'+secondUrl]={projectId:secondId,surfaceUrl:secondUrl,observedAt:artifact.observedAt,complete:true,artifactDigest:digest,fingerprint:artifact.fingerprint,total:1,sitemapCount:1};store.setMetadata('cloud:staging-observations:sitemap-inventory',records);
 const search=store.getMetadata('cloud:staging-observations:search').value;search.other={projectId:secondId,surfaceUrl:secondUrl,property:secondProperty,observedAt:artifact.observedAt};store.setMetadata('cloud:staging-observations:search',search);
 for(const row of [input,{...input,id:'same-property',urls:[surfaceUrl]},{...input,id:'other-property',projectId:secondId,urls:[secondUrl]}])enrollCohort(store,await prepareCohort({env,runtime,catalog:all,store,input:row,now:at}),all,at);
 const first=reserveFollowup(store,all,'1:1',at).reservation;commitFollowup(store,all,'1:1',{reservationId:first.id,result:{inspectedUrl:first.url,state:'unavailable',verdict:null,failure:'PROPERTY'}},at+1000);
 const next=reserveFollowup(store,all,'1:1',at+2000).reservation;assert.equal(next.property,secondProperty);commitFollowup(store,all,'1:1',result(next),at+3000);
 assert.equal(reserveFollowup(store,all,'1:1',at+4000).reservation,null);
 assert.equal(cohortDetails(store,'other-property').baselineStatus,'complete');
 assert.equal(cohortDetails(store,input.id).baselineHistory[0].failure,'PROPERTY');
});
test('actual runner treats empty Google HTTP 200 as unavailable but explicit unknown verdict as resolved',async()=>{
 const env={FLEET_COLLECTOR_ORIGIN:'https://owner.example',FLEET_STAGE_ID:identity,ACTIONS_ID_TOKEN_REQUEST_URL:'https://example.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',FLEET_GOOGLE_AUTH_MODE:'wif',SEARCH_CONSOLE_QUOTA_PROJECT:'fixture',SEARCH_CONSOLE_ACCESS_TOKEN:'fixture-token'};
 for(const [payload,expected] of [[{},'unavailable'],[{inspectionResult:{indexStatusResult:{verdict:'VERDICT_UNSPECIFIED'}}},'unknown']]){
  const reservation={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',url:surfaceUrl,property:'sc-domain:fixture.example',leaseExpiresAt:new Date(Date.now()+60_000).toISOString()};
  let reserved=false,submitted;
  const fetchImpl=async(url,options)=>{const parsed=new URL(url);if(parsed.hostname.endsWith('actions.githubusercontent.com'))return Response.json({value:'fixture.jwt.token'});
    if(parsed.origin===env.FLEET_COLLECTOR_ORIGIN){if(parsed.pathname.endsWith('/reserve')){if(reserved)return Response.json({reservation:null});reserved=true;return Response.json({reservation});}
      submitted=JSON.parse(options.body).result;return Response.json({accepted:true});}
    assert.equal(parsed.hostname,'searchconsole.googleapis.com');return Response.json(payload);};
  const outcome=await runProductionIndexFollowups('collect',env,{fetchImpl});assert.equal(submitted.state,expected);assert.equal(outcome.unavailable,expected==='unavailable'?1:0);
 }
});
test('workflow isolates due cohorts from partial daily results and schedules four bounded invocations',()=>{
 const workflow=parse(readFileSync(new URL('../../../../../.github/workflows/fleet-production-search-console.yml', import.meta.url),'utf8'));
 assert.deepEqual(workflow.on.schedule.map(row=>row.cron),['41 4 * * *','41 10,16,22 * * *']);
 const job=workflow.jobs.search;assert.match(job.if,/vars.FLEET_PRODUCTION_INDEX_FOLLOWUPS == 'enabled'/);
 for(const step of job.steps.filter(row=>row.name?.startsWith('Collect due fixed URL cohorts'))){
  assert.match(step.if,/!cancelled\(\)/);assert.match(step.if,/steps.followups.outcome == 'success'/);assert.match(step.if,/steps.admit_surface.outcome == 'success'/);assert.doesNotMatch(step.if,/steps.measure_/);
 }
});

test('actual HTTP errors preserve structured Google quota and authorization reasons; only explicit property denial continues',async()=>{
 const env={FLEET_COLLECTOR_ORIGIN:'https://owner.example',FLEET_STAGE_ID:identity,ACTIONS_ID_TOKEN_REQUEST_URL:'https://example.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',FLEET_GOOGLE_AUTH_MODE:'wif',SEARCH_CONSOLE_QUOTA_PROJECT:'fixture',SEARCH_CONSOLE_ACCESS_TOKEN:'fixture-token'};
 const property='sc-domain:fixture.example';
 const cases=[
   [{message:`User does not have sufficient permission for site '${property}'. See also: https://support.google.com/webmasters/answer/2451999.`,errors:[{reason:'forbidden'}]},2,'PROPERTY'],
   [{message:'The caller does not have permission',details:[{reason:'USER_PROJECT_DENIED'}]},1,'AUTH'],
   [{message:'The caller does not have permission',errors:[{reason:'rateLimitExceeded'}]},1,'QUOTA'],
   [{message:'The caller does not have permission'},1,'AUTH'],
   [{message:'Insufficient authentication scopes',details:[{reason:'ACCESS_TOKEN_SCOPE_INSUFFICIENT'}]},1,'AUTH'],
   [{message:`User does not have sufficient permission for site '${property}'. See also: https://support.google.com/webmasters/answer/2451999.`,details:[{reason:'USER_PROJECT_DENIED'}]},1,'AUTH'],
   [{message:`User does not have sufficient permission for site '${property}'. See also: https://support.google.com/webmasters/answer/2451999.`,details:[...Array.from({length:12},()=>({reason:'forbidden'})),{reason:'USER_PROJECT_DENIED'}]},1,'AUTH'],
   [{message:`User does not have sufficient permission for site '${property}'. See also: https://support.google.com/webmasters/answer/2451999.`,errors:[...Array.from({length:12},()=>({reason:'forbidden'})),{reason:'rateLimitExceeded'}]},1,'AUTH'],

 ];
 for(const [error,expectedCalls,category] of cases){
  let reserved=0,inspected=0,published=[];
  const fetchImpl=async(url,options)=>{const parsed=new URL(url);if(parsed.hostname.endsWith('actions.githubusercontent.com'))return Response.json({value:'fixture.jwt.token'});
    if(parsed.hostname==='searchconsole.googleapis.com'){inspected++;return inspected===1?Response.json({error},{status:403}):Response.json({inspectionResult:{indexStatusResult:{verdict:'PASS'}}});}
    if(parsed.pathname.endsWith('/reserve')){reserved++;return Response.json({reservation:reserved>2?null:{id:(reserved===1?'a':'b').repeat(8)+'-aaaa-4aaa-8aaa-aaaaaaaaaaaa',url:surfaceUrl,property,leaseExpiresAt:new Date(Date.now()+60_000).toISOString()}});}
    published.push(JSON.parse(options.body).result);return Response.json({accepted:true});};
  await runProductionIndexFollowups('collect',env,{fetchImpl});
  assert.equal(inspected,expectedCalls);assert.equal(published[0].failure,category);
  if(category!=='PROPERTY')assert.equal(reserved,1);
 }
});
