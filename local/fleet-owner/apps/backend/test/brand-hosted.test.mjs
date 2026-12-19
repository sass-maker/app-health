import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { HostedBrandEvidenceStore } from '../cloudflare/brand-cadence.mjs';
import { exportStoreSnapshot,importStoreSnapshot } from '../lib/store-snapshot.mjs';
import { runApiModelCheck } from '../lib/brand-evidence/runner.mjs';
import { HostedBrandAiBudget,hostedBrandAsk } from '../cloudflare/brand-ai.mjs';
import { Miniflare } from 'miniflare';
import { evidenceReference,writeEvidence } from '../cloudflare/evidence.mjs';
import { approvedBrandWebsite,hostedBrandCollector } from '../cloudflare/brand-http.mjs';
const packageRoot=fileURLToPath(new URL('../../../',import.meta.url));
const project={id:'fixture',name:'Example Product',websiteUrl:'https://brand.example.com/product',domains:['brand.example.com','secondary.example.com'],lifecycle:{status:'active'}};
const archived={id:'archived',name:'Archived',websiteUrl:'https://archived.example.com/',domains:['archived.example.com'],lifecycle:{status:'archived'}};
const inactive={id:'inactive',name:'Inactive',websiteUrl:'https://inactive.example.com/',domains:['inactive.example.com'],lifecycle:'inactive',status:'active'};
const projects=[project,archived,inactive],profile={brandName:'Example Product',brandUrl:project.websiteUrl,schedule:'weekly',provider:{mode:'free-ai'},keywords:[],aliases:[],communities:[]};
const path='/v1/projects/fixture/brand-evidence';
const origin='https://dashboard.fixture.example';
const evidence={schema:'site-health.cloud-evidence.v1',family:'catalog',source:'synthetic fixture',observedAt:'2026-10-01T00:00:00.000Z',provenance:'source-observation',payload:{projects,collections:[]}};
const binding={OWNER_STORE_ID:'production-brand-fixture',SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PRODUCTION_SEED_DIGEST:'a'.repeat(64),SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'b'.repeat(64),SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS:'1',TEST_CATALOG_REF:evidenceReference(evidence),TEST_PROJECTS:projects};

test('approved website hosts and owned path scopes exclude redirects, aliases outside the catalog and foreign paths',()=>{
 assert.equal(approvedBrandWebsite('https://brand.example.com/product/details',project).pathname,'/product/details');
 for(const url of ['https://brand.example.com/other','https://brand.example.com/productx','https://brand.example.com/product%2f..%2fother','https://brand.example.com/product?private=value','https://other.example/product','https://user@brand.example/product','https://brand.example.com:444/product','http://brand.example.com/product'])assert.throws(()=>approvedBrandWebsite(url,project));
 for(const site of [null,'https://127.0.0.1/','https://[::1]/','https://localhost/','https://host.internal/'])assert.throws(()=>approvedBrandWebsite(site??'https://brand.example.com/',{...project,websiteUrl:site}));
 assert.equal(approvedBrandWebsite('https://secondary.example.com/',{...project,domains:[...project.domains,'secondary.example.com']}).href,'https://secondary.example.com/');
 assert.throws(()=>approvedBrandWebsite('https://unlisted.secondary.example.com/',{...project,domains:[...project.domains,'secondary.example.com']}));
 assert.throws(()=>approvedBrandWebsite('https://brand.example.com/other',{...project,domains:[...project.domains,'brand.example.com']}));
 assert.throws(()=>approvedBrandWebsite('https://brand.example.com/other',{...project,websiteUrl:project.websiteUrl+'#intro'}));
 assert.equal(approvedBrandWebsite(project.websiteUrl+'#intro',{...project,websiteUrl:project.websiteUrl+'#intro'}).href,project.websiteUrl);
});
test('actual Workerd brand routes and durable schedule retain evidence on public source failure, opt-out and interrupted runs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'app-health-brand-hosted-')),bundle=join(root,'worker.mjs');
 await build({absWorkingDir:packageRoot,entryPoints:['apps/backend/test/fixtures/cloudflare/brand-worker.mjs'],bundle:true,format:'esm',platform:'neutral',target:'es2024',outfile:bundle,external:['cloudflare:workers','node:*'],loader:{'.sql':'text'},conditions:['workerd','worker','browser']});
 let hits=0,reddit=0,website=0,snapshotGets=0,snapshotMode=false,redirectWebsite=false,briefMode=false,blockedRelease,blockedAdmit,blockNext=false;
 const options={modules:true,modulesRoot:root,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat','enable_abortsignal_rpc','enable_request_signal'],durableObjects:{DASHBOARD:{className:'DashboardState',useSQLite:true},BRAND:{className:'BrandState',useSQLite:true}},durableObjectsPersist:join(root,'objects'),r2Buckets:['EVIDENCE'],r2Persist:join(root,'evidence'),bindings:binding,outboundService:async request=>{
   const url=new URL(request.url);assert.equal(request.method,'GET');
   if(url.hostname==='hn.algolia.com'){
     hits++;if(blockNext){blockNext=false;blockedAdmit();await new Promise(resolve=>{blockedRelease=resolve;});}
     return Response.json({hits:[{objectID:'fixture-thread',title:'Discussion of Example Product',story_text:'Public Example Product evidence',created_at:'2026-12-11T00:00:00.000Z',points:2}]});
   }
   if(url.hostname==='reddit-insights.highsignal.app'){if(briefMode){const entry={subreddit:'SaaS',date:'2026-12-21',capturedAt:'2026-12-21T00:00:00.000Z',expiresAt:'2026-12-28T00:00:00.000Z',source:{revision:'a'.repeat(64)}};if(url.pathname.endsWith('/catalog'))return Response.json({schema:'reddit-insights.catalog.v1',entries:[entry]});return Response.json({...entry,schema:'reddit-insights.snapshot.v1',coverage:{status:'complete',note:'Sampled public discussion'},posts:[{id:'thread-1',title:'How do teams keep alerts useful?',body:'We need practical advice.',permalink:'/r/SaaS/comments/thread1/useful/',createdUtc:Date.parse('2026-12-21T00:00:00Z')/1000-3600,commentCount:3}],comments:[]});}if(url.pathname.endsWith('/catalog')&&snapshotMode)return Response.json({schema:'reddit-insights.catalog.v1',entries:['saas','webdev'].map(subreddit=>({subreddit,date:'2026-12-21',source:{revision:'a'.repeat(12)},expiresAt:'2026-12-28T00:00:00Z',capturedAt:'2026-12-21T00:00:00Z'}))});snapshotGets++;return new Response('rate limited',{status:429});}
   if(url.hostname==='www.reddit.com'){reddit++;if(briefMode){if(url.pathname.endsWith('about.json'))return Response.json({data:{display_name:'SaaS',public_description:'Software teams'}});if(url.pathname.endsWith('about/rules.json'))return Response.json({rules:[{short_name:'Be useful',description:'Disclose affiliations.'}]});if(url.pathname.endsWith('search.json'))return Response.json({data:{children:[{data:{id:'thread-1',title:'How do teams keep alerts useful?',selftext:'We need practical advice.',permalink:'/r/SaaS/comments/thread1/useful/',created_utc:Date.parse('2026-12-21T00:00:00.000Z')/1000-3600,num_comments:3}}]}});}return new Response('blocked',{status:429});}
   if(url.href===project.websiteUrl||url.href===project.websiteUrl+'/redirected'||url.href==='https://secondary.example.com/'){website++;if(redirectWebsite==='same-origin'&&url.href===project.websiteUrl)return new Response(null,{status:302,headers:{location:'/product/redirected'}});if(redirectWebsite===true)return new Response(null,{status:302,headers:{location:'https://private.example/'}});return new Response('<html><head><title>Example Product</title><meta name="description" content="A useful product"></head><body><h1>Example Product</h1><script>Hidden secret text</script><p>Public product description.</p></body></html>',{headers:{'content-type':'text/html; charset=utf-8'}});}
   throw Error('Unexpected public source request');
 }};
 let mf=new Miniflare(options);
 const call=(suffix='',method='GET',body)=>mf.dispatchFetch(origin+path+suffix,{method,headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const control=async(method,...args)=>{const response=await mf.dispatchFetch(origin+'/__test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,args})});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value.result;};
 const restart=async(overrides,serviceBindings)=>{await mf.dispose();mf=new Miniflare({...options,bindings:{...binding,...overrides},...(serviceBindings?{serviceBindings}:{})});};
 try{
   const bucket=await mf.getR2Bucket('EVIDENCE');await writeEvidence(bucket,evidence);
   await control('clock',Date.parse('2026-12-07T00:00:00.000Z'));
   assert.equal((await call('/profile','PUT',profile)).status,200);
   const result=await (await call('/collect','POST',{})).json();
   assert.equal(result.status,'partial');assert.equal(result.website.status,'completed');assert.equal(result.website.payload.title,'Example Product');assert.ok(result.website.payload.matchedTerms.includes('Example Product'));assert.doesNotMatch(result.website.payload.textExcerpt,/Hidden secret/);
   assert.equal(hits,1);assert.equal(reddit,0);assert.equal(website,1);
   const saved=await (await call()).json();assert.equal(saved.findings.length,1);assert.equal(saved.readiness.community.ready,true);
   const missingModel=await (await call('/checks','POST',{})).json();assert.equal(missingModel.status,'skipped');assert.match(missingModel.reason,/gateway unavailable/);
   await control('clock',Date.now()+60_000);assert.equal(await control('scheduleHostedBrand'),true);assert.ok(await control('parkedAlarm'));await control('clock',Date.parse('2026-12-14T00:00:00.000Z'));
   redirectWebsite=true;
   await control('step');assert.equal(hits,2);assert.equal(website,2);assert.equal(reddit,0);
   const stale=await (await call()).json();assert.equal(stale.findings.length,1);assert.equal(stale.collections[0].status,'error');
   await control('step');assert.equal(hits,2);
   // Simulate an interrupted hosted run and a separate historical unknown.
   const interrupted=await control('interrupted');assert.equal((await control('journal')).length,1);
   await restart({});await control('clock',Date.parse('2026-12-21T00:00:00.000Z'));
   await control('step');const recovered=await (await call()).json();assert.equal(recovered.collections.find(row=>row.id===interrupted).status,'error');assert.equal(recovered.collections.find(row=>row.id==='historical').status,'running');assert.deepEqual(await control('journal'),[]);
   // Changing the owner profile while a source request is in flight prevents
   // that response and all subsequent sources from mutating current evidence.
   const before=await (await call()).json(),admitted=new Promise(resolve=>{blockedAdmit=resolve;});blockNext=true;
   const pending=call('/collect','POST',{});await admitted;
   const disabled={...profile,schedule:null,brandName:'Different Brand'};assert.equal((await call('/profile','PUT',disabled)).status,200);blockedRelease();await pending;
   const after=await (await call()).json();assert.equal(after.profile.schedule,null);assert.equal(after.profile.brandName,'Different Brand');assert.equal(after.findings.length,before.findings.length);
   const beforeCron=hits;await control('step');assert.equal(hits,beforeCron);
   const inactiveProfile=await mf.dispatchFetch(origin+'/v1/projects/inactive/brand-evidence/profile',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(profile)});assert.equal(inactiveProfile.status,200);
   const inactiveCollect=await mf.dispatchFetch(origin+'/v1/projects/inactive/brand-evidence/collect',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(inactiveCollect.status,404);assert.equal(hits,beforeCron);
   const listing=await (await mf.dispatchFetch(origin+'/v1/brand-evidence/projects')).json();assert.equal(listing.projects.find(row=>row.projectId==='inactive').active,false);
   const inactiveView=await (await mf.dispatchFetch(origin+'/v1/projects/inactive/brand-evidence')).json();assert.match(inactiveView.readiness.schedule,/suspended/);
   await control('floodHistory');assert.ok((await (await call()).json()).collections.some(row=>row.source==='website'&&row.status==='completed'));
   assert.equal((await call('/profile','PUT',{...profile,brandUrl:project.websiteUrl+'?private=synthetic-secret',schedule:null})).status,200);
   const rejected=await (await call('/collect','POST',{})).json();assert.equal(rejected.website.status,'error');assert.equal((await call('/profile','PUT',{...profile,schedule:null})).status,200);assert.doesNotMatch(JSON.stringify((await (await call()).json()).collections),/synthetic-secret/);
   snapshotMode=true;assert.equal((await call('/profile','PUT',{...profile,schedule:null,communities:['saas','webdev']})).status,200);await call('/collect','POST',{});assert.equal(snapshotGets,1);snapshotMode=false;
   const websiteBefore=website;assert.equal((await call('/profile','PUT',{...profile,brandName:'X',schedule:'daily'})).status,200);await control('clock',Date.parse('2026-12-23T00:00:00Z'));await control('step');assert.equal(website,websiteBefore+1);await control('clock',Date.parse('2026-12-23T01:00:00Z'));await control('step');assert.equal(website,websiteBefore+1);
   let gatewayCalls=0,rateLimited=false,transientFailures=0,mixedFailure=null;const gatewayPrompts=[];
   const gateway=async request=>{
     assert.equal(request.url,'https://fleet-gateway.internal/v1/chat/completions');assert.equal(request.method,'POST');assert.equal(request.headers.get('x-gateway-project-id'),'app-health');assert.equal(request.headers.get('authorization'),null);assert.equal(request.headers.get('x-gateway-force-model'),null);
     const body=await request.json();assert.equal(body.project_id,'app-health');assert.equal(body.model,'auto');assert.equal(body.stream,false);assert.ok(body.max_tokens<=2400);gatewayCalls++;
     gatewayPrompts.push(body.messages.at(-1).content);
     if(rateLimited)return new Response('quota',{status:429,headers:{'retry-after':'3600'}});
     if(transientFailures>0){transientFailures--;return new Response('upstream unavailable',{status:502});}
     if(mixedFailure){const failure=mixedFailure;mixedFailure=null;return failure();}
     let content='Example Product is a useful option.';
     if(body.response_format){const context=JSON.parse(body.messages.at(-1).content);content=JSON.stringify(context.task.includes('Analyze this website')?{brandName:'Example Product',summary:'Public product description',targetCustomer:'Software teams',keywords:['alerts'],prompts:[],communities:[{name:'SaaS',reason:'Software teams'}]}:{posts:[{subreddit:'SaaS',title:'Useful alerts',body:'I maintain Example Product. Keep alerts useful.'}],comments:[{threadId:'thread-1',fitReason:'The thread asks about alerts.',relevance:5,body:'Start with a clear alert threshold.'}]});}
     return Response.json({model:'fixture-free-model',choices:[{message:{content}}]});
   };
   await restart({}, {FREE_AI:gateway});await control('clock',Date.parse('2026-12-21T00:00:00.000Z'));
   assert.equal((await call('/profile','PUT',{...profile,schedule:null})).status,200);assert.equal((await call('/prompts','POST',{promptText:'Which monitoring product is useful?',category:'panel-v1:category'})).status,201);
   const checked=await (await call('/checks','POST',{})).json();assert.equal(checked.status,'completed');assert.equal(checked.completed,1);assert.equal(gatewayCalls,1);
   const publication=await control('projectedReadings');const aggregate=publication.rows.find(row=>row.projectId==='fixture'&&row.id==='api-model:category');assert.equal(aggregate.value,100);assert.equal(aggregate.context.completed,1);assert.equal(aggregate.source,'free-ai.api-model');
   assert.equal(await control('publishAggregate',publication.revision-1,[{...aggregate,value:0}]),false);assert.equal((await control('projectedReadings')).rows.find(row=>row.id==='api-model:category'&&row.projectId==='fixture').value,100);
   assert.equal((await (await call()).json()).readiness.api.ready,true);
   assert.equal((await call('/profile','PUT',{...profile,brandName:'Renamed Product',schedule:null})).status,200);
   const renamed=(await control('projectedReadings')).rows.find(row=>row.projectId==='fixture'&&row.id==='api-model:category');assert.equal(renamed.status,'retained');assert.equal(renamed.value,null);assert.equal(renamed.context.configured,1);
   assert.equal((await call('/profile','PUT',{...profile,schedule:null})).status,200);
   redirectWebsite='same-origin';const redirected=await (await call('/collect','POST',{})).json();assert.equal(redirected.website.status,'completed');assert.equal(redirected.website.payload.sourceUrl,project.websiteUrl+'/redirected');
   redirectWebsite=false;assert.equal((await call('/profile','PUT',{...profile,schedule:null,brandUrl:'https://secondary.example.com/'})).status,200);const alias=await(await call('/collect','POST',{})).json();assert.equal(alias.website.status,'completed');assert.equal(alias.website.payload.sourceUrl,'https://secondary.example.com/');assert.equal((await call('/profile','PUT',{...profile,schedule:null})).status,200);
   briefMode=true;
   const extra=[];for(let i=0;i<16;i++){const created=await (await call('/prompts','POST',{promptText:`Extra independent prompt ${i}`})).json();extra.push(created.id);}
   const oversized=await (await call()).json();assert.equal(oversized.readiness.api.ready,false);assert.match(oversized.readiness.api.reason,/hosted limit/);
   const brief=await (await call('/community-brief','POST',{url:project.websiteUrl+'#synthetic-private-fragment'})).json();assert.doesNotMatch(JSON.stringify(brief),/synthetic-private-fragment/);assert.equal(brief.status,'partial');assert.equal(brief.communities[0].rulesStatus,'unavailable');assert.equal(reddit,0);assert.equal(brief.drafts.length,2);assert.equal(brief.provider,'free-ai');assert.equal(gatewayCalls,4);
   for(const id of extra)assert.equal((await call(`/prompts/${id}/remove`,'POST',{})).status,200);
   const existing=(await (await call()).json()).prompts.find(row=>row.category==='panel-v1:category');assert.equal((await call(`/prompts/${existing.id}/remove`,'POST',{})).status,200);
   const removed=(await control('projectedReadings')).rows.find(row=>row.projectId==='fixture'&&row.id==='api-model:category');assert.equal(removed.value,null);assert.equal(removed.context.configured,0);assert.equal(removed.window,'Panel not configured');
   assert.equal((await call('/prompts','POST',{promptText:'Which monitoring product is useful?',category:'panel-v1:category'})).status,201);
   assert.equal((await call('/prompts','POST',{promptText:'What is another use?'})).status,201);
   assert.equal((await call('/prompts','POST',{promptText:'Third independent untouched prompt'})).status,201);
   transientFailures=1;const beforeOne=gatewayCalls,one=await(await call('/checks','POST',{})).json();
   assert.equal(one.attempted,3);assert.equal(one.failed,1);assert.equal(one.completed,2);assert.equal(gatewayCalls-beforeOne,3);assert.equal(new Set(gatewayPrompts.slice(-3)).size,3);
   transientFailures=2;const beforeTwo=gatewayCalls,two=await(await call('/checks','POST',{})).json();
   assert.equal(two.attempted,2);assert.equal(two.failed,2);assert.equal(gatewayCalls-beforeTwo,2);assert.equal(new Set(gatewayPrompts.slice(-2)).size,2);
   for(const failure of [()=>new Response('invalid JSON'),()=>Response.json({choices:[{message:{}}]}),()=>Response.json({choices:[{message:{content:' '}}]})]){
     transientFailures=1;mixedFailure=failure;const before=gatewayCalls,mixed=await(await call('/checks','POST',{})).json();
     assert.equal(mixed.attempted,2);assert.equal(mixed.failed,2);assert.equal(gatewayCalls-before,2);
   }
   mixedFailure=()=>Response.json({choices:[{message:{content:' '}}]});const beforeBlank=gatewayCalls,blank=await(await call('/checks','POST',{})).json();
   assert.equal(blank.attempted,3);assert.equal(blank.failed,1);assert.equal(blank.completed,2);assert.equal(gatewayCalls-beforeBlank,3);
   rateLimited=true;const beforeQuota=gatewayCalls,quota=await (await call('/checks','POST',{})).json();assert.equal(quota.attempted,1);assert.equal(quota.failed,1);assert.equal(gatewayCalls,beforeQuota+1);
   assert.equal((await (await call('/checks','POST',{})).json()).status,'skipped');assert.equal(gatewayCalls,beforeQuota+1);

   const anotherInterrupted=await control('interrupted');

   const callsBeforeDisabled=hits;await restart({SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS:'0'});assert.equal(await control('scheduleHostedBrand'),false);const disabledView=await (await call()).json();assert.equal(disabledView.collections.find(row=>row.id===anotherInterrupted).status,'error');assert.equal((await call('/collect','POST',{})).status,503);assert.equal(hits,callsBeforeDisabled);
   await restart({SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'0'.repeat(64)});assert.equal((await call('/collect','POST',{})).status,503);
 }finally{await mf.dispose();}
});

test('hosted AI budget reserves before calls, persists daily cap and honors cross-midnight cooldown',()=>{
 const db=new DatabaseSync(':memory:');let now=Date.parse('2026-12-20T23:59:30.000Z');const transaction=work=>{db.exec('BEGIN');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
 try{const budget=new HostedBrandAiBudget(db,transaction,()=>now);for(let i=0;i<200;i++)budget.reserve();assert.equal(budget.available(),false);assert.throws(()=>budget.reserve(),/allowance/);budget.block('3600');now+=60_000;assert.equal(budget.available(),false);now+=3_600_000;assert.equal(budget.available(),true);budget.reserve();assert.equal(budget.state().calls,1);}finally{db.close();}
});


test('hosted model abort propagates and prevents further admissions on the interrupted request',async()=>{
 const controller=new AbortController();let requested=null,reservations=0;
 const ask=hostedBrandAsk({FREE_AI:{fetch(request){requested=request;return new Promise(()=>{});}}},{reserve(){reservations++;}},{allowed:async()=>true,assertCurrent:()=>{}});
 const pending=ask({},'Fixture prompt',null,{signal:controller.signal});
 await new Promise(resolve=>setImmediate(resolve));assert.ok(requested);assert.equal(requested.signal.aborted,false);controller.abort();
 await assert.rejects(pending,error=>error.code==='HOSTED_AI_UNAVAILABLE');assert.equal(requested.signal.aborted,true);assert.equal(reservations,1);
});


test('hosted brand check identity and profile fence survive exact full-store snapshot replay',async()=>{
 const schemaSql=readFileSync(new URL('../lib/brand-evidence/schema.sql',import.meta.url),'utf8');
 const make=()=>{const database=new DatabaseSync(':memory:');const transaction=fn=>{database.exec('BEGIN');try{const result=fn();database.exec('COMMIT');return result;}catch(error){database.exec('ROLLBACK');throw error;}};return {database,transaction,store:new HostedBrandEvidenceStore({database,transaction,schemaSql})};};
 const original=make(),restored=make(),now=()=> '2026-12-18T00:00:00.000Z';
 try{
  original.store.saveProfile('fixture',profile,{now:now()});original.store.addPrompt('fixture','Which monitoring product?',{category:'panel-v1:category',now:now()});
  const run=store=>runApiModelCheck({store,projectId:'fixture',now,sourceResolver:()=>({ready:true,provider:'fixture',model:'fixture'}),ask:async()=>({answer:'Example Product is useful.',model:'fixture',latencyMs:1})});
  assert.equal((await run(original.store)).status,'completed');assert.equal(original.store.apiModelPanelObservations('fixture').length,1);
  original.store.saveProfile('fixture',{...profile,brandName:'Renamed Product'},{now:now()});assert.equal(original.store.apiModelPanelObservations('fixture').length,0);
  const old=original.database.prepare('SELECT id,source_status FROM evidence_checks').get();
  original.database.exec('CREATE TABLE _cloud_brand_check_identity(check_id TEXT PRIMARY KEY,brand_digest TEXT NOT NULL); CREATE TABLE _cloud_brand_identity_changed(project_id TEXT PRIMARY KEY);');
  original.database.prepare('INSERT INTO _cloud_brand_check_identity VALUES(?,?)').run(old.id,old.source_status.split(':').at(-1));
  original.database.exec("INSERT INTO _cloud_brand_identity_changed VALUES('fixture'); UPDATE evidence_checks SET source='site-health',source_status=NULL; DELETE FROM evidence_history WHERE action='brand-identity-changed'");
  const upgraded=new HostedBrandEvidenceStore({database:original.database,transaction:original.transaction,schemaSql});assert.equal(upgraded.apiModelPanelObservations('fixture').length,0);
  const snapshot=exportStoreSnapshot(original.database,'brand',{now:now()});importStoreSnapshot(restored.database,restored.transaction,snapshot,'brand');
  assert.equal(restored.store.apiModelPanelObservations('fixture').length,0);assert.equal(restored.store.listObservations('fixture').length,1);assert.equal(exportStoreSnapshot(restored.database,'brand',{now:now()}).digest,snapshot.digest);
 }finally{original.database.close();restored.database.close();}
});


test('even a catalog alias and approved website redirect cannot bypass Reddit provider denial',async()=>{
 const requests=[];const collector=hostedBrandCollector({...project,domains:[...project.domains,'www.reddit.com']},{fetchImpl:async url=>{requests.push(url);return new Response(null,{status:302,headers:{location:'https://www.reddit.com/search.json'}});}});
 try{await assert.rejects(collector.collect({url:project.websiteUrl,extractor:'page',transport:'http'}),error=>error.providerPolicy==='approved-oauth-required');assert.deepEqual(requests,[project.websiteUrl]);}
 finally{await collector.close();}
});
