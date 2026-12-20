import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build,transform} from 'esbuild';
import {Miniflare} from 'miniflare';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {numericEvidence} from '../../web/src/lib/evidence-table.mjs';
import {writeEvidence} from '../cloudflare/evidence.mjs';
import {clarityPolicy} from './fixtures/cloudflare/policy.mjs';
const origin='https://dashboard.fixture.example',issuer='https://fixture.cloudflareaccess.com';
const project=id=>({id,name:id,status:'active',lifecycle:{status:'active'},audience:'internal',purposeCategories:['personal-use'],domains:[],family:id});
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
async function harness({projects=[project('fixture')],role='active',token=true,seeded=[],collectors={usage:{enabled:true},clarity:{enabled:true},'provider-revenue':{enabled:true}},production=false,spendAnalytics=false}={}){
 const root=await mkdtemp(join(tmpdir(),'site-health-publication-')),bundle=join(root,'worker.mjs');
 await build({entryPoints:['apps/backend/test/fixtures/cloudflare/worker.mjs'],bundle:true,format:'esm',platform:'neutral',target:'es2024',outfile:bundle,external:['cloudflare:workers','node:*'],loader:{'.sql':'text'},conditions:['workerd','worker','browser']});
 const keys=await generateKeyPair('RS256'),jwk=await exportJWK(keys.publicKey);jwk.kid='fixture';
 const state={clock:new Date().toISOString(),fail:new Set(),visitors:0,hold:null,requests:[],claritySessions:9,redirect:false,emptyRevenue:false};
 const bindings={SITE_HEALTH_WRITER_ROLE:role,SITE_HEALTH_PUBLIC_ORIGIN:origin,ACCESS_TEAM_DOMAIN:issuer,ACCESS_AUD:'audience',ACCESS_OWNER_EMAIL:'owner@fixture.example',OWNER_STORE_ID:'fixture'};
 if(production)Object.assign(bindings,{OWNER_STORE_ID:'production-publication-fixture',SITE_HEALTH_PRODUCTION_SEED_DIGEST:'a'.repeat(64),SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'b'.repeat(64),TEST_FLEET_SOCIAL_USAGE:'1'});
 if(spendAnalytics)bindings.TEST_SPEND_ANALYTICS='1';
 if(token){bindings.APP_HEALTH_READ_TOKEN='synthetic-read-token';for(const row of projects)bindings[`CLARITY_API_TOKEN_${row.id.toUpperCase().replace(/[^A-Z0-9]/g,'_')}`]='synthetic-clarity-token';}
 const options={...(production?{name:'publication-fixture'}:{}),modules:true,modulesRoot:root,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DASHBOARD:{className:'DashboardState',useSQLite:true},BRAND:{className:'BrandState',useSQLite:true},APP_STORE:{className:'AppStoreState',useSQLite:true}},r2Buckets:['EVIDENCE'],durableObjectsPersist:join(root,'durable'),r2Persist:join(root,'r2'),
 serviceBindings:{ASSETS:async()=>new Response('Not found',{status:404}),...(production?{FLEET_SOCIAL_USAGE:{name:'publication-fixture',entrypoint:'TestFleetSocialUsageAggregate'}}:{})},outboundService:async request=>{
   const url=new URL(request.url);
   if(url.href===issuer+'/cdn-cgi/access/certs')return Response.json({keys:[jwk]});
   state.requests.push(url.pathname+'?'+url.searchParams);
   assert.equal(request.method,'GET');assert.ok(request.headers.get('authorization')?.startsWith('Bearer synthetic-'));
   if(url.hostname==='www.clarity.ms'){
     if(state.hold){const hold=state.hold;hold.started.resolve();await hold.release.promise;}
     if(state.fail.has('clarity'))return Response.json({error:'synthetic'}, {status:429});
     return Response.json([{metricName:'Traffic',information:[{totalSessionCount:state.claritySessions,totalBotSessionCount:1,distinctUserCount:4,PagesPerSessionPercentage:2}]}]);
   }
   assert.equal(url.origin,'https://health.sassmaker.com');
   if(state.redirect)return new Response('{}',{status:302,headers:{location:'https://unapproved.example'}});
   if(url.pathname==='/v1/apps')return Response.json({apps:projects.map(row=>({app:{id:row.id,name:row.name},environments:[{id:'prod-'+row.id,name:'production'}]}))});
   const id=url.searchParams.get('app_id');
   if(state.hold){const hold=state.hold;hold.started.resolve();await hold.release.promise;}
   if(state.fail.has(id))return Response.json({error:'synthetic'}, {status:503});
   const end=Date.parse(state.clock),start=end-30*86400000;
   if(url.pathname==='/v1/analytics/report')return Response.json({from:start,to:end,sampled:false,source:'local',sessions:2,audience:{visitors:state.visitors},events:[{count:3}]});
   assert.equal(url.pathname,'/v1/analytics/provider-revenue');
   const total={provider:'stripe',account_id:'synthetic',mode:'live',currency:'USD',gross_minor:10,refunds_minor:0,net_minor:10,payments:1,refunds:0,attributed_payments:1,pending_refunds:0,pending_refunds_minor:0};
   return Response.json({schema_version:1,basis:'provider_object_created',source:'local',from:Number(url.searchParams.get('from')),to:Number(url.searchParams.get('to')),breakdown:'source',totals:state.emptyRevenue?[]:[total],dimensions:[],coverage_note:'Synthetic aggregate',unresolved:[],diagnostics_truncated:false});
 }};
 let mf=new Miniflare(options);
 const auth=await new SignJWT({email:'owner@fixture.example'}).setProtectedHeader({alg:'RS256',kid:'fixture'}).setSubject('owner').setIssuer(issuer).setAudience('audience').setIssuedAt().setExpirationTime('10m').sign(keys.privateKey);
 const rpc=async(method,...args)=>{const response=await mf.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({method,args,name:bindings.OWNER_STORE_ID})});const result=await response.json();if(!response.ok)throw new Error(result.error);return result.result;};
 const api=async(path,body,raw=false)=>{const response=await mf.dispatchFetch(origin+'/api/dashboard'+path,{method:body===undefined?'GET':'POST',headers:{'cf-access-jwt-assertion':auth,...(body===undefined?{}:{origin,'content-type':'application/json'})},...(body===undefined?{}:{body:raw?body:JSON.stringify(body)})});return {status:response.status,body:await response.json()};};
 let bucket=await mf.getR2Bucket('EVIDENCE');
 const evidence=(family,payload)=>writeEvidence(bucket,{schema:'site-health.cloud-evidence.v1',family,source:'synthetic-fixture',provenance:'source-observation',observedAt:state.clock,payload});
 const manifest={catalog:await evidence('catalog',{projects,collections:[]}),dashboard:await evidence('dashboard',{generatedAt:state.clock,outcomes:{domains:[],search:[],performance:[],seoAudit:[],geoAwareness:[],aiAwareness:[]},readinessObservations:seeded}),clarityPolicy:await evidence('policy',clarityPolicy(projects)),uiLibrary:await evidence('ui-library',{siteHealth:{total:3,current:2,stale:1},projects:[],coverage:null}),capabilities:await evidence('capabilities',{skills:[],sources:{}}),spend:await evidence('spend',{state:'not-measured'}),collectors};
 await rpc('test','metadata',{key:'test:clock',value:state.clock});
 if(production){
   await rpc('test','metadata',{key:'test:pause',value:true});
   await rpc('test','metadata',{key:'cloud:runtime',value:{...manifest,ownerStoreId:bindings.OWNER_STORE_ID,productionSeedDigest:bindings.SITE_HEALTH_PRODUCTION_SEED_DIGEST,productionActivationDigest:bindings.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST,revision:2,productionActivationRevision:2}});
 }else await rpc('configureRuntime',manifest);
 const clock=async value=>{state.clock=value;await rpc('test','metadata',{key:'test:clock',value});};
 const wait=async id=>{for(let i=0;i<500;i++){const run=(await api('/v1/metric-runs/'+id)).body;if(run.state!=='running')return run;if(run.phase==='queued')await rpc('runAlarm');await new Promise(done=>setTimeout(done,10));}throw new Error('Synthetic collector did not finish');};
 const snapshot=async family=>{const control=await rpc('control');const ref=control.metadata.find(row=>row.key==='cloud:source:'+family)?.value;return ref?{ref,payload:(await (await bucket.get(`evidence/${family}/${ref.digest}.json`)).json()).payload}:null;};
 return {get mf(){return mf;},state,projects,get bucket(){return bucket;},manifest,rpc,api,evidence,clock,wait,snapshot,restart:async()=>{await mf.dispose();mf=new Miniflare(options);bucket=await mf.getR2Bucket('EVIDENCE');},close:()=>{state.hold?.release.resolve();return mf.dispose();}};
}
test('hosted production spend updates through the durable writer and owner reads never query provider',async()=>{
 const f=await harness({production:true,spendAnalytics:true});try{
  assert.equal((await f.api('/v1/spend')).body.state,'not-collected');
  assert.equal((await f.mf.dispatchFetch(origin+'/api/dashboard/v1/spend/refresh',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'})).status,401);
  assert.equal((await f.api('/v1/spend/refresh','{',true)).status,400);
  assert.equal((await f.api('/v1/spend/refresh','',true)).status,400);
  assert.equal((await f.api('/v1/spend/refresh',null,true)).status,400);
  assert.equal((await f.api('/v1/spend/refresh',{extra:'x'.repeat(2048)})).status,413);
  assert.equal((await f.api('/v1/spend/refresh',{family:'other'})).status,400);
  assert.equal(await f.bucket.get('test-spend-query-count'),null);
  const refresh=await f.api('/v1/spend/refresh',{});assert.equal(refresh.status,200);
  const current=(await f.api('/v1/spend')).body;
  assert.deepEqual(refresh.body,current);
  assert.equal(current.state,'partial');
  assert.equal(current.providers[0].spendState,'unknown');
  assert.equal(current.providers[0].estimatedCosts.reduce((sum,cost)=>sum+cost.amountUsd,0).toFixed(2),'7.00');
  assert.equal(await f.rpc('scheduleHostedSpend'),false);
  assert.deepEqual((await f.api('/v1/spend/refresh',{})).body,current);
  await f.restart();
  assert.deepEqual((await f.api('/v1/spend')).body,current);
  assert.equal(await f.rpc('scheduleHostedSpend'),false);
  assert.equal(await (await f.bucket.get('test-spend-query-count')).text(),'2');
  assert.equal((await (await f.bucket.get(`evidence/spend/${f.manifest.spend.digest}.json`)).json()).payload.state,'not-measured');
 }finally{await f.close();}
});
test('production spend with no native analytics binding explicitly reports configuration unavailable',async()=>{
 const f=await harness({production:true});try{
  const snapshot=(await f.api('/v1/spend')).body;
  assert.equal(snapshot.state,'unavailable');assert.match(snapshot.alert.reasons[0].detail,/binding is unavailable/u);
  assert.equal((await f.api('/v1/spend/refresh',{})).status,503);
  assert.equal(await f.bucket.get('test-spend-query-count'),null);
 }finally{await f.close();}
});
test('production named Fleet Social refresh completes through the real queue without browser credentials',async()=>{
 const projects=[...Array.from({length:5},(_,i)=>project('browser-'+i)),project('fleet-social')];
 const observedAt=new Date().toISOString(),window=`${new Date(Date.parse(observedAt)-30*86400000).toISOString()} to ${observedAt}`;
 const seeded=['app-health.browser-report','fleet-social.aggregate-ledger'].flatMap(source=>[
  {projectId:'fleet-social',id:source==='app-health.browser-report'?'monthly-browser-proxy':'monthly-local-proxy',label:'Seeded proxy',value:7,unit:'users',observedAt,window,qualification:'proxy',source,status:'available'},
  {projectId:'fleet-social',id:'high-intent-events',label:'Seeded events',value:11,unit:'events',observedAt,window,qualification:'proxy',source,status:'available'},
 ]);
 const retainedSeed=seeded.find(row=>row.source==='fleet-social.aggregate-ledger'&&row.id==='high-intent-events');
 Object.assign(retainedSeed,{value:null,qualification:'unknown',status:'retained',gap:'Last-known 11 events; retained historical value after a previous refresh failure.'});
 const f=await harness({production:true,token:false,projects,seeded});try{
  const request=(scope,projectId)=>f.api('/v1/metric-runs',{family:'usage',scope,projectId});
  assert.equal((await request('project','browser-0')).status,503);
  const started=await request('project','fleet-social');assert.equal(started.status,202);
  assert.equal((await f.wait(started.body.runId)).state,'succeeded');
  const evidence=async()=> (await f.api('/v1/readiness')).body.projects.find(row=>row.id==='fleet-social').evidence.filter(row=>['monthly-browser-proxy','monthly-local-proxy','high-intent-events'].includes(row.id));
  const operations=()=>f.rpc('fleetOperations',projects.map(({id})=>({id,kind:'web'})));
  assert.deepEqual((await evidence()).map(row=>[row.id,row.value,row.source]),[['monthly-local-proxy',3,'fleet-social.aggregate-ledger'],['high-intent-events',8,'fleet-social.aggregate-ledger']]);
  let ops=await operations();
  assert.match(ops.feeds.find(row=>row.id==='usage:fleet-social').summary,/3 users/);
  assert.equal(ops.feeds.find(row=>row.id==='collector:usage').health,'healthy');
  const portfolio=await request('portfolio');assert.equal(portfolio.status,202);
  const completed=await f.wait(portfolio.body.runId);assert.equal(completed.state,'failed');
  assert.deepEqual(completed.progress,{completed:6,failed:5,total:6});
  assert.equal(await (await f.bucket.get('test-fleet-social-read-count')).text(),'2');assert.equal(f.state.requests.length,0);
  await f.bucket.put('test-fleet-social-disabled','1');
  const disabled=await request('project','fleet-social');assert.equal((await f.wait(disabled.body.runId)).state,'failed');
  assert.ok((await evidence()).every(row=>row.value===null&&row.measurement.state==='retained'));
  const published=await f.snapshot('usage');await f.bucket.delete(`evidence/usage/${published.ref.digest}.json`);
  assert.ok((await evidence()).every(row=>row.source==='fleet-social.aggregate-ledger'&&row.value===null&&row.measurement.state==='retained'));
  const recoveredEvents=(await evidence()).find(row=>row.id==='high-intent-events');
  assert.equal(recoveredEvents.observedAt,observedAt);assert.equal(recoveredEvents.window,window);assert.match(recoveredEvents.gap,/Last-known 11 events/);
  ops=await operations();assert.notEqual(ops.feeds.find(row=>row.id==='usage:fleet-social').health,'healthy');
 }finally{await f.close();}
});
test('scheduled production Fleet Social collection admits the named ledger with no browser credential',async()=>{
 const f=await harness({production:true,token:false,projects:[project('fleet-social')],collectors:{usage:{enabled:true,schedule:true}}});try{
  await f.rpc('test','metadata',{key:'test:pause',value:false});
  await f.rpc('scheduleJobs');await f.rpc('runAlarm');
  const receipt=(await f.rpc('control')).metadata.find(row=>row.key==='evidence-refresh:usage:portfolio')?.value;
  assert.ok(receipt?.runId);assert.equal((await f.wait(receipt.runId)).state,'succeeded');
  assert.equal(await (await f.bucket.get('test-fleet-social-read-count')).text(),'1');assert.equal(f.state.requests.length,0);
 }finally{await f.close();}
});
test('actual dashboard polling completes queued durable HTTP batches and publishes fresh zero/revenue/Clarity evidence',async()=>{
 const f=await harness({projects:Array.from({length:17},(_,i)=>project('project-'+i))});try{
   const source=await readFile('apps/web/src/scripts/dashboard-client.ts','utf8');const fragment=source.slice(source.indexOf('async function completeMetricRun('),source.indexOf('async function runRefreshPlans('));
   const compiled=(await transform(fragment,{loader:'ts',format:'esm'})).code;
   let polls=0;const complete=new Function('api','wait',compiled+';return completeMetricRun;')(async path=>{polls++;return (await f.api(path)).body;},()=>new Promise(done=>setTimeout(done,20)));
   const started=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});assert.equal(started.status,202);assert.equal(started.body.state,'running');
   const completed=await complete(started.body);assert.equal(completed.state,'succeeded',JSON.stringify({summary:completed.summary,requests:f.state.requests}));assert.ok(polls>0);assert.equal(completed.progress.total,17);assert.equal(completed.attempts,5);
   assert.equal(Object.keys((await f.snapshot('usage')).payload.records).length,17);
   const revenue=await f.api('/v1/metric-runs',{family:'provider-revenue',scope:'portfolio'});assert.equal((await f.wait(revenue.body.runId)).state,'succeeded');
   const clarity=await f.api('/v1/metric-runs',{family:'clarity',scope:'project',projectId:'project-0'});assert.equal((await f.wait(clarity.body.runId)).state,'succeeded');
   const live=(await f.api('/v1/projects/project-0/clarity')).body;assert.equal(live.state,'fresh');assert.equal(live.snapshot.metrics.sessions,9);assert.equal(live.snapshot.metrics.uniqueBrowsers,4);assert.equal(live.snapshot.metrics.pagesPerSession,2);assert.equal(live.lastSuccessAt,f.state.clock);
   const readiness=(await f.api('/v1/readiness')).body.projects.find(row=>row.id==='project-0');assert.equal(readiness.evidence.find(row=>row.id==='monthly-browser-proxy').value,0);assert.equal(readiness.evidence.find(row=>row.id==='provider-revenue:0').value,10);
   await f.clock(new Date(Date.parse(f.state.clock)+4*86400000).toISOString());assert.equal((await f.api('/v1/projects/project-0/clarity')).body.state,'stale');
   await f.bucket.put(`evidence/dashboard/${f.manifest.dashboard.digest}.json`,'{}');
   for(const path of ['/v1/ui-library','/v1/capabilities','/v1/spend','/v1/projects/project-0/clarity'])assert.equal((await f.api(path)).status,200,path);
   assert.equal((await f.api('/v1/outcomes/search')).status,503);
 }finally{await f.close();}
});
test('a successful empty portfolio revenue refresh is informational in production operations; later failure stays actionable',async()=>{
 const projects=[project('alpha'),project('beta')],f=await harness({projects,production:true});
 try{
   f.state.emptyRevenue=true;
   const run=await f.api('/v1/metric-runs',{family:'provider-revenue',scope:'portfolio'});
   assert.equal((await f.wait(run.body.runId)).state,'succeeded');
   const observe=async()=>{const ops=await f.rpc('fleetOperations',projects.map(({id})=>({id,kind:'web'})));return {feed:ops.feeds.find(row=>row.id==='collector:provider-revenue'),finding:ops.observations.find(row=>row.feedId==='collector:provider-revenue')};};
   const empty=await observe();
   assert.equal(empty.feed.health,'unavailable');assert.match(empty.feed.summary,/successful refresh.*unknown/);assert.equal(empty.finding.severity,'info');
   const view=(await f.api('/v1/readiness')).body.projects;
   assert.ok(view.every(project=>project.evidence.some(row=>row.source==='app-health.provider-revenue'&&row.status==='empty'&&row.value===null)));
   await f.clock(new Date(Date.parse(f.state.clock)+3600000).toISOString());f.state.fail.add('alpha');
   const failed=await f.api('/v1/metric-runs',{family:'provider-revenue',scope:'portfolio'});
   assert.equal((await f.wait(failed.body.runId)).state,'failed');
   const failure=await observe();assert.equal(failure.feed.health,'failing');assert.equal(failure.finding.severity,'error');
 }finally{await f.close();}
});
test('first project HTTP refresh preserves untouched seeded projects and distinguishes failed attempts',async()=>{
 const observedAt=new Date().toISOString(),window=`${new Date(Date.parse(observedAt)-30*86400000).toISOString()} to ${observedAt}`;
 const seeded=['alpha','beta'].flatMap(projectId=>[
   {projectId,id:'monthly-browser-proxy',label:'Browser proxy',value:9,unit:'browsers',observedAt,window,qualification:'proxy',source:'app-health.browser-report',status:'available'},
   {projectId,id:'high-intent-events',label:'Named events',value:null,unit:'events',observedAt,window,qualification:'unknown',source:'app-health.browser-report',status:'unknown'},
   {projectId,id:'provider-revenue:0',label:'Seeded provider',value:9,unit:'USD minor units',observedAt,window,qualification:'proxy',source:'app-health.provider-revenue',status:'available'},
 ]);
 const f=await harness({projects:[project('alpha'),project('beta')],seeded});try{
   f.state.visitors=20;
   for(const family of ['usage','provider-revenue']){const run=await f.api('/v1/metric-runs',{family,scope:'project',projectId:'alpha'});await f.wait(run.body.runId);}
   const evidence=async id=>(await f.api('/v1/readiness')).body.projects.find(row=>row.id===id).evidence;
   assert.equal((await evidence('alpha')).find(row=>row.id==='monthly-browser-proxy').value,20);
   assert.equal((await evidence('beta')).find(row=>row.id==='monthly-browser-proxy').value,9);
   assert.equal((await evidence('beta')).find(row=>row.id==='provider-revenue:0').value,9);
   f.state.fail.add('beta');
   for(const family of ['usage','provider-revenue']){const run=await f.api('/v1/metric-runs',{family,scope:'project',projectId:'beta'});await f.wait(run.body.runId);}
   const beta=await evidence('beta');
   assert.equal(beta.find(row=>row.id==='monthly-browser-proxy').value,null);
   assert.match(beta.find(row=>row.id==='monthly-browser-proxy').gap,/last-known seeded 9/);
   assert.equal(beta.find(row=>row.id==='high-intent-events').value,null);
   assert.match(beta.find(row=>row.id==='provider-revenue:0').gap,/last-known seeded 9/);
 }finally{await f.close();}
});
test('partial failed HTTP refresh retains prior values and dates while reporting failure; typed corruption stays isolated',async()=>{
 const f=await harness({projects:[project('alpha'),project('beta')]});try{
   for(const family of ['usage','provider-revenue']){const run=await f.api('/v1/metric-runs',{family,scope:'portfolio'});await f.wait(run.body.runId);}
   const beforeUsage=(await f.snapshot('usage')).payload.records.alpha,beforeRevenue=(await f.snapshot('provider-revenue')).payload.records.alpha;
   await f.clock(new Date(Date.parse(f.state.clock)+3600000).toISOString());f.state.fail.add('alpha');f.state.visitors=7;
   for(const family of ['usage','provider-revenue']){const run=await f.api('/v1/metric-runs',{family,scope:'portfolio'});const ended=await f.wait(run.body.runId);assert.equal(ended.state,'failed');assert.equal(ended.progress.failed,1);}
   const usage=await f.snapshot('usage'),revenue=await f.snapshot('provider-revenue');assert.equal(usage.payload.records.alpha.status,'retained');assert.equal(usage.payload.records.alpha.observedAt,beforeUsage.observedAt);assert.equal(usage.payload.records.alpha.count,0);assert.equal(usage.payload.records.beta.count,7);
   assert.equal(revenue.payload.records.alpha.status,'retained');assert.equal(revenue.payload.records.alpha.observedAt,beforeRevenue.observedAt);assert.deepEqual(revenue.payload.records.alpha.totals,beforeRevenue.totals);
   await f.bucket.put(`evidence/usage/${usage.ref.digest}.json`,'{}');const view=(await f.api('/v1/readiness')).body.projects.find(row=>row.id==='alpha');assert.equal(view.evidence.find(row=>row.id==='monthly-browser-proxy').value,null);assert.ok(view.evidence.some(row=>row.source==='app-health.provider-revenue'));
 }finally{await f.close();}
});
test('cancelled and expired publication leases cannot replace good evidence or duplicate committed batches',async()=>{
 const f=await harness();try{
   const initial=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await f.wait(initial.body.runId);const baseline=await f.snapshot('usage');
   f.state.visitors=99;f.state.hold={started:deferred(),release:deferred()};
   const cancelled=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await Promise.race([f.state.hold.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Synthetic provider did not start')),3000))]);
   assert.equal((await f.api('/v1/metric-runs/'+cancelled.body.runId+'/cancel',{})).body.state,'cancelled');f.state.hold.release.resolve();await f.rpc('idle');f.state.hold=null;
   assert.equal((await f.snapshot('usage')).ref.digest,baseline.ref.digest);
   f.state.hold={started:deferred(),release:deferred()};const retry=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await Promise.race([f.state.hold.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Synthetic provider did not start')),3000))]);
   await f.clock(new Date(Date.parse(f.state.clock)+61000).toISOString());f.state.hold.release.resolve();await f.rpc('idle');f.state.hold=null;
   assert.equal((await f.snapshot('usage')).ref.digest,baseline.ref.digest);
   await f.rpc('runAlarm');const ended=await f.wait(retry.body.runId);assert.equal(ended.state,'succeeded');assert.equal(ended.attempts,2);assert.equal((await f.snapshot('usage')).payload.records.fixture.count,99);
   const rows=(await f.rpc('control')).publications.filter(row=>row.job_id===retry.body.runId);assert.equal(rows.length,1);
 }finally{await f.close();}
});
test('late and repeated cancellation preserves completed jobs and the latest refresh receipt',async()=>{
 const f=await harness();try{
   const receipt=async()=> (await f.rpc('control')).metadata.find(row=>row.key==='evidence-refresh:usage:portfolio').value;
   const first=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});
   assert.equal((await f.wait(first.body.runId)).state,'succeeded');
   const completedReceipt=await receipt();
   assert.equal((await f.api('/v1/metric-runs/'+first.body.runId+'/cancel',{})).body.state,'succeeded');
   assert.deepEqual(await receipt(),completedReceipt,'a completed refresh must not become a cancellation failure');
   f.state.hold={started:deferred(),release:deferred()};
   const active=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});
   await Promise.race([f.state.hold.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Synthetic provider did not start')),3000))]);
   assert.equal((await f.api('/v1/metric-runs/'+active.body.runId+'/cancel',{})).body.state,'cancelled');
   assert.equal((await receipt()).failure.code,'REFRESH_CANCELLED');
   f.state.hold.release.resolve();await f.rpc('idle');f.state.hold=null;
   f.state.visitors=7;
   const latest=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});
   assert.equal((await f.wait(latest.body.runId)).state,'succeeded');
   const latestReceipt=await receipt(),latestEvidence=(await f.snapshot('usage')).ref;
   assert.equal(latestReceipt.runId,latest.body.runId);
   for(const old of [first,active])await f.api('/v1/metric-runs/'+old.body.runId+'/cancel',{});
   assert.deepEqual(await receipt(),latestReceipt,'old cancellation requests must not overwrite a newer refresh');
   assert.deepEqual((await f.snapshot('usage')).ref,latestEvidence);
 }finally{await f.close();}
});
for(const mode of ['cancel','publication','exhaustion','newer'])test('terminal Clarity receipts preserve completed and newer targets: '+mode,async()=>{
 const f=await harness({projects:[project('alpha'),project('beta')]});try{
   const seed=await f.api('/v1/metric-runs',{family:'clarity',scope:'portfolio'});await f.wait(seed.body.runId);
   const priorBeta=(await f.api('/v1/projects/beta/clarity')).body.snapshot;
   await f.rpc('test','metadata',{key:'test:pause',value:true});f.state.claritySessions=11;
   const job=await f.rpc('startPinned',{family:'clarity',scope:'portfolio'});await f.rpc('runAlarm');
   assert.equal((await f.api('/v1/projects/alpha/clarity')).body.snapshot.metrics.sessions,11);
   let newer;
   if(mode==='newer')newer=await f.rpc('startPinned',{family:'clarity',scope:'project',projectId:'beta'});
   if(mode==='cancel'||mode==='newer')await f.api('/v1/metric-runs/'+job.runId+'/cancel',{});
   if(mode==='publication'){
     const snapshot={...priorBeta,observedAt:f.state.clock,metrics:{...priorBeta.metrics,sessions:11}};
     const ref=await writeEvidence(f.bucket,{schema:'site-health.cloud-evidence.v1',family:'clarity',source:'clarity-data-export',provenance:'provider',observedAt:f.state.clock,payload:snapshot});
     await f.bucket.put(`evidence/clarity/${ref.digest}.json`,'{}');await f.rpc('runAlarm');
   }
   if(mode==='exhaustion'){
     for(let i=0;i<3;i++){
       f.state.hold={started:deferred(),release:deferred()};const attempt=f.rpc('runAlarm');
       await Promise.race([f.state.hold.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Synthetic provider did not start')),3000))]);
       await f.clock(new Date(Date.parse(f.state.clock)+61000).toISOString());f.state.hold.release.resolve();await attempt;f.state.hold=null;
     }
     await f.rpc('runAlarm');
   }
   const receipt=(await f.rpc('control')).metadata.find(row=>row.key==='evidence-refresh:clarity:beta').value;
   if(newer){assert.equal(receipt.runId,newer.runId);assert.equal(receipt.state,'running');}
   else{
     assert.ok(['failed','unavailable'].includes(receipt.state),'unfinished target must reach a terminal state');
     assert.equal(receipt.runId,job.runId);assert.equal(receipt.lastSuccessAt,priorBeta.observedAt);
     const view=(await f.api('/v1/projects/beta/clarity')).body;assert.equal(view.state,receipt.state);assert.deepEqual(view.snapshot,priorBeta);
   }
   const completed=(await f.api('/v1/projects/alpha/clarity')).body;
   assert.equal(completed.state,'fresh');assert.equal(completed.snapshot.metrics.sessions,11);
 }finally{await f.close();}
});
test('later Clarity jobs retain their status while older batches finish',async()=>{
 const f=await harness({projects:[project('alpha'),project('beta')]});try{
   await f.rpc('test','metadata',{key:'test:pause',value:true});
   const older=await f.rpc('startPinned',{family:'clarity',scope:'portfolio'});await f.rpc('runAlarm');
   await f.clock(new Date(Date.parse(f.state.clock)+1).toISOString());
   const newer=await f.rpc('startPinned',{family:'clarity',scope:'project',projectId:'beta'});await f.rpc('runAlarm');
   assert.equal((await f.api('/v1/metric-runs/'+older.runId)).body.state,'succeeded');
   const receipt=(await f.rpc('control')).metadata.find(row=>row.key==='evidence-refresh:clarity:beta').value;
   assert.equal(receipt.runId,newer.runId);assert.equal(receipt.state,'running');
   await f.rpc('runAlarm');assert.equal((await f.api('/v1/metric-runs/'+newer.runId)).body.state,'succeeded');
 }finally{await f.close();}
});
test('corrupt Clarity evidence is unavailable without hiding healthy readiness readings',async()=>{
 const f=await harness({projects:[project('alpha'),project('beta')]});try{
   const seed=await f.api('/v1/metric-runs',{family:'clarity',scope:'portfolio'});await f.wait(seed.body.runId);
   const alpha=(await f.api('/v1/projects/alpha/clarity')).body,beta=(await f.api('/v1/projects/beta/clarity')).body;
   const dashboard=(await (await f.bucket.get(`evidence/dashboard/${f.manifest.dashboard.digest}.json`)).json()).payload;
   const stale=structuredClone(alpha);stale.snapshot.metrics.sessions=88;
   const oldBeta=structuredClone(beta);oldBeta.snapshot.metrics.sessions=2;
   const reference=await f.evidence('dashboard',{...dashboard,clarityByProject:{alpha:stale,beta:oldBeta}});
   await f.rpc('configureRuntime',{...f.manifest,dashboard:reference},1);
   const broken=(await f.rpc('control')).metadata.find(row=>row.key==='cloud:clarity:alpha').value;
   await f.bucket.put(`evidence/clarity/${broken.digest}.json`,'{}');
   const ready=(await f.api('/v1/readiness')).body.projects;
   assert.equal(ready.find(row=>row.id==='beta').evidence.find(row=>row.id==='clarity:sessions').value,9);
   assert.equal(ready.find(row=>row.id==='alpha').evidence.find(row=>row.id==='clarity:sessions').value,null);
   const unavailable=(await f.api('/v1/projects/alpha/clarity')).body;
   assert.equal(unavailable.state,'unavailable');assert.equal(unavailable.snapshot,null);assert.equal(unavailable.failure.code,'CLARITY_EVIDENCE_UNAVAILABLE');
   assert.equal((await f.api('/v1/projects/beta/clarity')).body.snapshot.metrics.sessions,9);
 }finally{await f.close();}
});
test('staging suppresses alarms/writes; scheduled missing bindings leave an honest unavailable receipt',async()=>{
 const staged=await harness({role:'staging',collectors:{usage:{enabled:true,schedule:true}}});try{assert.equal(await staged.rpc('alarmAt'),null);assert.equal((await staged.api('/v1/prefill',{})).status,503);assert.equal(staged.state.requests.length,0);}finally{await staged.close();}
 const missing=await harness({token:false,collectors:{usage:{enabled:true,schedule:true}}});try{await missing.rpc('runAlarm');const control=await missing.rpc('control');const receipt=control.metadata.find(row=>row.key==='evidence-refresh:usage:portfolio').value;assert.equal(receipt.state,'unavailable');assert.equal(receipt.failure.code,'SCHEDULE_PREREQUISITES_UNAVAILABLE');assert.ok(control.schedules[0].next_due>Date.parse(missing.state.clock));assert.equal(missing.state.requests.length,0);}finally{await missing.close();}
});

test('pinned portfolio targets survive catalog replacement and prefill drives the qualified HTTP lanes',async()=>{
 const f=await harness({projects:Array.from({length:9},(_,i)=>project('pinned-'+i))});try{
   const job=await f.rpc('startPinned',{family:'usage',scope:'portfolio'});
   const replacement=await f.evidence('catalog',{projects:[project('replacement')],collections:[]});await f.rpc('configureRuntime',{...f.manifest,catalog:replacement},1);
   await f.rpc('runAlarm');const completed=await f.wait(job.runId);assert.equal(completed.state,'succeeded');assert.equal(completed.progress.total,9);assert.deepEqual(Object.keys((await f.snapshot('usage')).payload.records).sort(),f.projects.map(p=>p.id).sort());
   await f.rpc('configureRuntime',f.manifest,2);
   const prefilling=await f.api('/v1/prefill',{});assert.equal(prefilling.body.schemaVersion,'site-health.prefill.v1');assert.equal(prefilling.body.sources.length,3);
   for(const source of prefilling.body.sources)assert.equal((await f.wait(source.runId)).state,'succeeded');
 }finally{await f.close();}
});
test('repeated expired publication leases exhaust the unchanged batch budget without erasing last good evidence',async()=>{
 const f=await harness();try{
   const seed=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await f.wait(seed.body.runId);const baseline=await f.snapshot('usage');f.state.visitors=42;
   const job=await f.rpc('startPinned',{family:'usage',scope:'portfolio'});
   for(let attempt=0;attempt<3;attempt++){
     f.state.hold={started:deferred(),release:deferred()};const work=f.rpc('runAlarm');await Promise.race([f.state.hold.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Provider did not start')),3000))]);
     await f.clock(new Date(Date.parse(f.state.clock)+61000).toISOString());f.state.hold.release.resolve();await work;f.state.hold=null;assert.equal((await f.snapshot('usage')).ref.digest,baseline.ref.digest);
   }
   await f.rpc('runAlarm');const ended=(await f.api('/v1/metric-runs/'+job.runId)).body;assert.equal(ended.state,'failed');assert.equal(ended.attempts,3);
   const control=await f.rpc('control'),receipt=control.metadata.find(row=>row.key==='evidence-refresh:usage:portfolio').value;assert.equal(receipt.failure.code,'REFRESH_RETRY_EXHAUSTED');assert.equal((await f.snapshot('usage')).ref.digest,baseline.ref.digest);
 }finally{await f.close();}
});
test('provider redirects are refused without forwarding credentials; immutable evidence read-back rejects a damaged existing key',async()=>{
 const f=await harness();try{
   const seed=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await f.wait(seed.body.runId);const baseline=await f.snapshot('usage');
   const document=await (await f.bucket.get(`evidence/usage/${baseline.ref.digest}.json`)).json();f.state.redirect=true;
   const redirected=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});assert.equal((await f.wait(redirected.body.runId)).state,'failed');assert.equal((await f.snapshot('usage')).payload.records.fixture.observedAt,baseline.payload.records.fixture.observedAt);
   await f.bucket.put(`evidence/usage/${baseline.ref.digest}.json`,'{}');await assert.rejects(writeEvidence(f.bucket,document),/evidence|Evidence/);
 }finally{await f.close();}
});

test('daily scheduling preserves success cadence across configuration/restart semantics and records retained prerequisite failures',async()=>{
 const f=await harness({collectors:{usage:{enabled:true}}});try{
   const run=await f.api('/v1/metric-runs',{family:'usage',scope:'portfolio'});await f.wait(run.body.runId);const count=f.state.requests.length;
   await f.rpc('configureRuntime',{...f.manifest,collectors:{usage:{enabled:true,schedule:true}}},1);
   let control=await f.rpc('control');assert.equal(control.schedules[0].next_due,Date.parse(f.state.clock)+86400000);
   await f.rpc('runAlarm');assert.equal(f.state.requests.length,count);
   await f.clock(new Date(Date.parse(f.state.clock)+86400001).toISOString());await f.rpc('runAlarm');control=await f.rpc('control');assert.equal(control.publications.length,2);assert.ok(control.schedules[0].next_due>Date.parse(f.state.clock));
 }finally{await f.close();}
 const missing=await harness({token:false,collectors:{usage:{enabled:true}}});try{
   const oldDate=new Date(Date.parse(missing.state.clock)-2*86400000).toISOString();
   const oldSnapshot={schemaVersion:1,observedAt:oldDate,records:{fixture:{status:'available',count:5,unit:'browsers',actionEvents:1,observedAt:oldDate,window:`${new Date(Date.parse(oldDate)-30*86400000).toISOString()} to ${oldDate}`}}};
   const reference=await missing.evidence('usage',oldSnapshot);await missing.rpc('test','metadata',{key:'cloud:source:usage',value:reference});await missing.rpc('test','metadata',{key:'evidence-refresh:usage:portfolio',value:{schemaVersion:'site-health.refresh-receipt.v1',source:'usage',state:'succeeded',lastAttemptAt:oldDate,lastSuccessAt:oldDate}});
   await missing.rpc('configureRuntime',{...missing.manifest,collectors:{usage:{enabled:true,schedule:true}}},1);await missing.rpc('runAlarm');
   const receipt=(await missing.rpc('control')).metadata.find(row=>row.key==='evidence-refresh:usage:portfolio').value;assert.equal(receipt.state,'unavailable');assert.equal(receipt.lastSuccessAt,oldDate);assert.equal((await missing.snapshot('usage')).ref.digest,reference.digest);assert.equal((await missing.snapshot('usage')).payload.records.fixture.count,5);
 }finally{await missing.close();}
});

test('checkpointed publication survives full workerd restart and resumes the same job without duplicated batches',async()=>{
 const f=await harness({projects:Array.from({length:9},(_,i)=>project('resume-'+i))});try{
   await f.rpc('test','metadata',{key:'test:pause',value:true});const job=await f.rpc('startPinned',{family:'usage',scope:'portfolio'});await f.rpc('runAlarm');
   let progress=(await f.api('/v1/metric-runs/'+job.runId)).body;assert.equal(progress.progress.completed,4);assert.equal((await f.rpc('control')).publications.length,1);
   const before=await f.snapshot('usage');await f.restart();assert.equal((await f.snapshot('usage')).ref.digest,before.ref.digest);
   await f.rpc('test','metadata',{key:'test:pause',value:false});await f.rpc('runAlarm');progress=await f.wait(job.runId);assert.equal(progress.state,'succeeded');assert.equal(progress.progress.completed,9);assert.equal(progress.attempts,3);
   const publications=(await f.rpc('control')).publications.filter(row=>row.job_id===job.runId);assert.equal(publications.length,3);assert.deepEqual(publications.map(row=>row.batch_id).sort(),['0','4','8']);
   assert.equal(Object.keys((await f.snapshot('usage')).payload.records).length,9);
 }finally{await f.close();}
});

test('a scheduled missing catalog reference records a safe unavailable attempt and advances cadence',async()=>{
 const f=await harness({collectors:{usage:{enabled:true}}});try{
   await f.rpc('configureRuntime',{...f.manifest,catalog:{...f.manifest.catalog,digest:'0'.repeat(64)},collectors:{usage:{enabled:true,schedule:true}}},1);await f.rpc('runAlarm');
   const control=await f.rpc('control'),receipt=control.metadata.find(row=>row.key==='evidence-refresh:usage:portfolio').value;assert.equal(receipt.failure.code,'SCHEDULE_REFERENCE_UNAVAILABLE');assert.ok(control.schedules[0].next_due>Date.parse(f.state.clock));assert.equal(f.state.requests.length,0);
 }finally{await f.close();}
});

test('dashboard GEO measurement counts exclude unavailable roots and keep partial roots explicit',async()=>{
 const source=await readFile('apps/web/src/scripts/dashboard-client.ts','utf8');
 const geoHelpers=source.slice(source.indexOf('function independentGeoSource('),source.indexOf('function geoBatchHref('));
 const coverageHelper=source.slice(source.indexOf('function updateCoverage('),source.indexOf('function indexCoverageCount('));
 const compiled=(await transform(geoHelpers+coverageHelper,{loader:'ts',format:'esm'})).code;
 const count={textContent:null},note={textContent:null};
 const {geoClassCount,geoMeasuredTotal,updateCoverage}=new Function('numericEvidence','document',compiled+';return {geoClassCount,geoMeasuredTotal,updateCoverage};')(numericEvidence,{querySelector:selector=>selector.includes('count')?count:note});
 const unavailable={hostedImport:{source:'freeserp-global'},status:'unavailable',coverage:{observed:0,expected:4},queries:4,classes:{A:0,B:0,C:0}};
 const partial={...unavailable,status:'partial',coverage:{observed:2,expected:4},classes:{A:1,B:0,C:1}};
 const complete={...partial,status:'top-three',coverage:{observed:4,expected:4},classes:{A:2,B:1,C:1}};
 assert.equal(geoClassCount(unavailable,'A'),null);assert.equal(geoMeasuredTotal(unavailable),null);
 assert.equal(geoMeasuredTotal(partial),2);assert.equal(geoClassCount(partial,'A'),1);
 const tavily={...partial,hostedImport:{source:'tavily-search'}};
 assert.equal(geoMeasuredTotal(tavily),2);assert.equal(geoClassCount(tavily,'A'),1);
 updateCoverage('geo-awareness',{rows:Array(11).fill(unavailable)},['not-measured','not-configured','unavailable'],'unmeasured',['partial']);
 assert.equal(count.textContent,'0');assert.match(note.textContent,/0 of 11 measured/);
 updateCoverage('geo-awareness',{rows:[unavailable,partial,complete]},['not-measured','not-configured','unavailable'],'unmeasured',['partial']);
 assert.equal(count.textContent,'2');assert.match(note.textContent,/1 partial/);
});
