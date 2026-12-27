import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { clarityPolicy } from './fixtures/cloudflare/policy.mjs';
import { writeEvidence } from '../cloudflare/evidence.mjs';
import { emptyReadinessState } from '../lib/dashboard-backend/readiness-model.mjs';
import { outcomeProjection } from '../lib/dashboard-backend/outcome-projection.mjs';
import { DashboardStore } from '../lib/dashboard-backend/store.mjs';
import { BrandEvidenceStore } from '../lib/brand-evidence/store.mjs';
import { GrowthCycleStore } from '../lib/brand-evidence/growth-cycle.mjs';
import { AppStoreStore } from '../lib/app-store/store.mjs';
import { collectorFeedLimit, overlayStagingObservations, qualifiedCollectorFeed } from '../cloudflare/staging-collector-feed.mjs';
import { collectorAudience, performanceObservationsPath, performanceTargetsPath } from '../cloudflare/github-performance-exchange.mjs';
import { mcpConnections } from '../cloudflare/mcp-health.mjs';
import { createWorkspace, SCORE_CATEGORIES } from '../../web/src/features/readiness/scoreboard.ts';
import { emptyWorkspace } from '../../web/src/features/app-store/domain.ts';
import { prepareProductionSeed, prepareStagingSeed } from '../cloudflare/staging-seed.mjs';
import { prepareProductionActivation } from '../cloudflare/production-activation.mjs';
import { uiSourceManifestFormat,uiSourceBatchFormat,uiSourceManifestKey } from '../cloudflare/ui-source-feed.mjs';
import { inventoryArtifactKey } from '../cloudflare/sitemap-inventory.mjs';
import { migrationBundle,snapshotDigest } from '../lib/store-snapshot.mjs';
import { boundedStagingBatch } from '../../../scripts/run-staging-collector.mjs';
const origin='https://dashboard.fixture.example',issuer='https://fixture.cloudflareaccess.com',owner='owner@fixture.example';
const project={id:'fixture',name:'Fixture',repositoryUrl:'https://github.com/synthetic-org/fixture',lifecycle:{status:'active'},status:'active',audience:'public',purposeCategories:['personal-use'],publicListing:'maintained',domains:['fixture.example'],family:'fixture'};
const packageRoot=fileURLToPath(new URL('../../../',import.meta.url));
const reportingPeriod=(observedAt,previous=false)=>{const day=Date.parse(`${observedAt.slice(0,10)}T00:00:00.000Z`);const end=day-(3+(previous?28:0))*86400000+86400000-1;return {start:new Date(end-28*86400000+1).toISOString(),end:new Date(end).toISOString()};};

test('staging overlay preserves newer seeded history and compares performance presets independently',()=>{
 const now='2026-12-17T12:00:00.000Z', measured='2026-12-16T12:00:00.000Z', seeded='2026-12-15T18:00:00.000Z';
 const hosted={url:'https://fixture.example/',observedAt:measured,runnerImage:'fixture',chromeVersion:'148.0.0.0',
   desktop:{score:81,lcp:1200,samples:5,lighthouseVersion:'13.0.0'},mobile:{score:82,lcp:1200,samples:5,lighthouseVersion:'13.0.0'}};
 const readings={
   domains:{'fixture.example':{observedAt:measured,rating:64,series:[{observedAt:'2026-12-15T01:00:00.000Z',value:25},{observedAt:measured,value:64}]}},
   performance:{desktopOlder:hosted,mobileOlder:hosted},
 };
 const expired='2026-11-20T18:00:00.000Z';
 const payload={generatedAt:seeded,outcomes:{
   domains:[{domain:'fixture.example',provider:'Ahrefs',status:'fresh',observedAt:seeded,signal:{series:[{observedAt:seeded,value:55}]}},
     {domain:'retained.example',status:'fresh',observedAt:expired,signal:{value:38,observedAt:expired}}],
   performance:[{projectId:'desktopOlder',url:hosted.url,observedAt:seeded,psi:{value:33},pendingBatch:{observedAt:now},mobile:{observedAt:now,psi:{value:95}}},
     {projectId:'mobileOlder',url:hosted.url,observedAt:now,psi:{value:96},mobile:{observedAt:seeded,psi:{value:37},pendingBatch:{observedAt:now}}}],
 }};
 const result=overlayStagingObservations({getMetadata:key=>({value:readings[key.split(':').at(-1)]})},payload,now);
 assert.equal(result.generatedAt,measured);
 assert.deepEqual(result.outcomes.domains[0].signal.series.map(point=>point.value),[55,64]);
 assert.equal(result.outcomes.domains[1].status,'stale');
 assert.deepEqual(result.outcomes.performance.map(row=>[row.psi.value,row.mobile.psi.value]),[[81,95],[96,82]]);
 assert.equal(result.outcomes.performance[0].status,'retained');
 assert.equal(result.outcomes.performance[1].mobile.status,'retained');
 const unrelated=overlayStagingObservations({getMetadata:key=>({value:readings[key.split(':').at(-1)]})},{...payload,outcomes:{...payload.outcomes,performance:[{...payload.outcomes.performance[0],url:'https://other.example/'}]}},now);
 assert.equal(unrelated.outcomes.performance[0].psi.value,33);
});

test('staging publication keeps complete Search Console rows under its byte limit',()=>{
 const rows=Array.from({length:100},(_,idx)=>({projectId:`fixture-${idx}`,indexInspection:{state:'indexed'},searchTerms:[{query:'a'.repeat(6500)}]}));
 const batch=boundedStagingBatch({family:'search'},rows);
 assert.equal(batch.count,rows.length);
 assert.ok(Buffer.byteLength(batch.encoded)<=collectorFeedLimit);
 assert.deepEqual(JSON.parse(batch.encoded).rows.map(row=>row.projectId),rows.map(row=>row.projectId));
});

test('staging Search Console terms retain only landing links in the qualified target scope',()=>{
 const observedAt='2026-12-17T00:00:00.000Z';
 const target={projectId:'fixture',surfaceUrl:'https://fixture.example/docs/',explicit:true};
 const stageId='staging-fixture',seedDigest='1'.repeat(64);
 const term=landingPage=>({query:'documentation',landingPage,impressions:10,clicks:0,ctr:0,position:5});
 const result=qualifiedCollectorFeed({format:'app-health.staging-observations.v1',stageId,seedDigest,finishedAt:observedAt,family:'search',
   rows:[{...target,property:'sc-domain:fixture.example',observedAt,impressions:10,clicks:0,ctr:0,position:5,
     period:reportingPeriod(observedAt),
     searchTerms:[term('https://fixture.example/docs/guide'),term('https://fixture.example/sibling/'),term('https://other.example/docs/guide')]}]},
 {stageId,seedDigest,targets:{search:[target]}},observedAt);
 assert.deepEqual(Object.values(result.records)[0].searchTerms.map(row=>row.landingPage),['https://fixture.example/docs/guide',null,null]);
 const rooted={projectId:'fixture',surfaceUrl:'https://fixture.example/',explicit:false};
 const legacyFeed=qualifiedCollectorFeed({format:'app-health.staging-observations.v1',stageId,seedDigest,finishedAt:observedAt,family:'search',
   rows:[{...rooted,property:'sc-domain:fixture.example',observedAt,impressions:123,clicks:0,ctr:0,position:null,period:reportingPeriod(observedAt)}]},
 {stageId,seedDigest,targets:{search:[rooted]}},observedAt);
 const overlay=overlayStagingObservations({getMetadata:key=>key.endsWith(':search')?{value:legacyFeed.records}:null},{generatedAt:'2026-11-01',outcomes:{search:[{projectId:'fixture',surfaceUrl:'https://fixture.example',observedAt:'2026-11-01',impressions:{value:7}}]}},observedAt);
 assert.equal(overlay.outcomes.search[0].impressions.value,123);
});

test('signed owner Access gates HTML, assets, APIs and R2; invalid claims and exact Origin fail closed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'site-health-http-test-')),bundle=join(root,'worker.mjs');
 await build({absWorkingDir:packageRoot,entryPoints:['apps/backend/test/fixtures/cloudflare/worker.mjs'],bundle:true,format:'esm',platform:'neutral',target:'es2024',outfile:bundle,external:['cloudflare:workers','node:*'],loader:{'.sql':'text'},conditions:['workerd','worker','browser']});
 const keys=await generateKeyPair('RS256'),jwk=await exportJWK(keys.publicKey);jwk.kid='fixture';jwk.alg='RS256';
 const auth0Issuer='https://fleet-fixture.us.auth0.com/',mcpAudience='https://mcp.sassmaker.com/fleet-owner/mcp',auth0Owner='auth0|synthetic-owner';
 let keysUnavailable=false,auth0Unavailable=false,auth0MalformedKey=false,auth0SecondKey=null,assetReads=0,appleCalls=0,aiCalls=0,auth0Reads=0,clarityCalls=0;
 const options={modules:true,modulesRoot:root,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],
 durableObjects:{DASHBOARD:{className:'DashboardState',useSQLite:true},BRAND:{className:'BrandState',useSQLite:true},APP_STORE:{className:'AppStoreState',useSQLite:true}},r2Buckets:['EVIDENCE'],
 bindings:{SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PUBLIC_ORIGIN:origin,ACCESS_TEAM_DOMAIN:issuer,ACCESS_AUD:'fixture-audience',ACCESS_OWNER_EMAIL:owner,OWNER_STORE_ID:'fixture',AI_GATEWAY_API_KEY:'synthetic-test-key'},
 serviceBindings:{ASSETS:async request=>{assetReads++;if(!['/','/_astro/private.js'].includes(new URL(request.url).pathname))return new Response('Not found',{status:404});return new Response('<html><head></head><body>Private fixture</body></html>',{headers:{'content-type':'text/html'}});}},
 outboundService:async request=>{
   if(request.url===auth0Issuer+'.well-known/jwks.json'){auth0Reads++;if(auth0Unavailable==='network')throw new Error('Synthetic connection reset');return auth0Unavailable?new Response('Unavailable',{status:503}):Response.json({keys:[auth0MalformedKey?{...jwk,e:undefined}:jwk,...(auth0SecondKey?[auth0SecondKey]:[])]});}
   if(request.url==='https://token.actions.githubusercontent.com/.well-known/jwks')return Response.json({keys:[jwk]});
   if(request.url===issuer+'/cdn-cgi/access/certs')return keysUnavailable ? new Response('Unavailable',{status:503}) : Response.json({keys:[jwk]});
   if(new URL(request.url).hostname==='www.clarity.ms'){clarityCalls++;return Response.json([{metricName:'Traffic',information:[{totalSessionCount:9,distinctUserCount:4}]}]);}
   if(new URL(request.url).hostname==='itunes.apple.com') {appleCalls++;return Response.json({resultCount:1,results:[{wrapperType:'software',kind:'software',trackId:123,trackName:'Synthetic Notes',artistName:'Fixture',trackViewUrl:'https://apps.apple.com/us/app/id123',description:'A synthetic note app.',userRatingCount:0,averageUserRating:0}]});}
   if(request.url==='https://ai-gateway.sassmaker.com/v1/chat/completions') {
     aiCalls++;const sent=await request.json();assert.equal(sent.model,'auto');assert.equal(sent.project_id,'site-health');assert.equal(request.headers.get('x-gateway-project-id'),'site-health');
     return Response.json({id:'synthetic',object:'chat.completion',created:1,model:'auto',choices:[{index:0,message:{role:'assistant',content:JSON.stringify({keywords:[{term:'notes',rationale:'Synthetic hypothesis'}]})},finish_reason:'stop'}]});
   }
   throw new Error('Unexpected external request in synthetic test');
 }};
 const mf=new Miniflare(options);
 const token=async(claims={})=>new SignJWT({email:owner,...claims}).setProtectedHeader({alg:'RS256',kid:'fixture'}).setSubject('owner-fixture').setIssuer(issuer).setAudience('fixture-audience').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
 const auth=await token();
 const githubToken=async(tier,method,path,claims={})=>{
   const now=Math.floor(Date.now()/1000);
   return new SignJWT({iss:'https://token.actions.githubusercontent.com',aud:collectorAudience(origin,method,path),
     sub:`repo:sass-maker@305889503/app-health@1306418865:environment:fleet-${tier}`,
     repository:'sass-maker/app-health',repository_id:'1306418865',repository_owner:'sass-maker',repository_owner_id:'305889503',
     ref:'refs/heads/main',ref_type:'branch',environment:`fleet-${tier}`,event_name:'schedule',runner_environment:'github-hosted',
     workflow_ref:`sass-maker/app-health/.github/workflows/${tier==='staging'?'fleet-staging-collectors.yml':'fleet-production-performance.yml'}@refs/heads/main`,
     iat:now,nbf:now-600,exp:now+300,jti:'synthetic-fixture-jti',...claims}).setProtectedHeader({alg:'RS256',kid:'fixture'}).sign(keys.privateKey);
 };
 const machineRequest=(mf,path,assertion,init={})=>mf.dispatchFetch(origin+path,{...init,
   headers:{authorization:`Bearer ${assertion}`,...init.headers}});
 const request=(path,options={})=>mf.dispatchFetch(origin+path,{...options,headers:{'cf-access-jwt-assertion':auth,...options.headers}});
 try{
   for(const path of ['/','/_astro/private.js','/v1/projects','/health','/r2/evidence/catalog/private'])assert.equal((await mf.dispatchFetch(origin+path)).status,401);
   assert.equal(assetReads,0);
   assert.equal((await request('/')).status,200);assert.equal(assetReads,1);
   assert.equal((await request('/_astro/private.js')).headers.get('cache-control'),'private, no-store');
   assert.equal((await mf.dispatchFetch('https://bypass.workers.dev/',{headers:{'cf-access-jwt-assertion':auth}})).status,403);
   for(const claims of [{email:'other@fixture.example'},{iss:'https://other.cloudflareaccess.com'},{aud:'other'}]){
     const bad=await new SignJWT({email:owner,sub:'owner-fixture',iss:issuer,aud:'fixture-audience',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+300,...claims}).setProtectedHeader({alg:'RS256',kid:'fixture'}).sign(keys.privateKey);
     assert.equal((await request('/',{headers:{'cf-access-jwt-assertion':bad}})).status,401);
   }
   for(const claims of [{exp:Math.floor(Date.now()/1000)-120},{iat:Math.floor(Date.now()/1000)+120}]){
     const bad=await new SignJWT({email:owner,sub:'owner-fixture',iss:issuer,aud:'fixture-audience',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+300,...claims}).setProtectedHeader({alg:'RS256',kid:'fixture'}).sign(keys.privateKey);
     assert.equal((await request('/',{headers:{'cf-access-jwt-assertion':bad}})).status,401);
   }
   assert.equal((await request('/r2/private')).status,404);
   assert.equal((await request('/v1/readiness/fixture',{method:'PUT',headers:{'content-type':'application/json',origin:'https://evil.example'},body:'{}'})).status,403);
   assert.equal((await request('/v1/readiness/fixture',{method:'PUT',headers:{origin},body:'{}'})).status,415);
   assert.equal((await request('/v1/projects')).status,503);
   const post=body=>({method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body??{})});
   const applePath='/v1/seo/app-store/search?term=notes&country=us&platform=ios&limit=50';
   const first=await request(applePath,post());assert.equal(first.status,200);assert.equal((await first.json()).cache,'miss');
   assert.equal((await (await request(applePath,post())).json()).cache,'hit');assert.equal(appleCalls,1);
   assert.equal((await request('/v1/seo/app-store/lookup?id=123&country=us&platform=ios',post())).status,429);
   const proposal=await request('/v1/seo/app-store/ai',post({mode:'brainstorm',appName:'Synthetic Notes',description:'Synthetic note app.',seed:'notes',locale:'en-US'}));assert.equal(proposal.status,200);assert.equal((await proposal.json()).keywords[0].term,'notes');assert.equal(aiCalls,1);
   const bucket=await mf.getR2Bucket('EVIDENCE');
   const evidence=(family,payload)=>writeEvidence(bucket,{schema:'site-health.cloud-evidence.v1',family,source:'synthetic-fixture',provenance:'authenticated-native-feed',observedAt:'2026-10-31T00:00:00.000Z',payload});
   const payload={generatedAt:'2026-10-31T00:00:00.000Z',outcomes:{domains:[],search:[],seoAudit:[],geoAwareness:[],aiAwareness:[],performance:[]}};
   const manifest={catalog:await evidence('catalog',{projects:[project],collections:[]}),dashboard:await evidence('dashboard',payload),
     clarityPolicy:await evidence('policy',clarityPolicy([project])),uiLibrary:await evidence('ui-library',{siteHealth:null,projects:[],coverage:null}),capabilities:await evidence('capabilities',{schemaVersion:'site-health.capability-projection.v1',sources:{},skills:[]}),spend:await evidence('spend',{state:'not-measured'}),collectors:{psi:{enabled:false,reason:'Synthetic unqualified runner'}}};
   const setup=await mf.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({method:'configureRuntime',args:[manifest]})});assert.equal(setup.status,200);
   assert.equal((await request('/v1/projects')).status,200);
   for(const path of ['/health','/v1/projects','/v1/readiness','/v1/seo/app-store/status','/v1/projects/fixture/brand-evidence/growth']) {
     const direct=await request(path),mounted=await request('/api/dashboard'+path);assert.equal(mounted.status,direct.status,path);
     const left=await direct.json(),right=await mounted.json();delete left.generatedAt;delete right.generatedAt;assert.deepEqual(right,left,path);
     assert.equal((await mf.dispatchFetch(origin+'/api/dashboard'+path)).status,401);
   }
   for(const path of ['/api/dashboard-lookalike/v1/projects','/api/dashboardevil/v1/projects','/api%2Fdashboard/v1/projects']) assert.equal((await request(path)).status,404,path);
   assert.equal((await request('/api/dashboard/v1/readiness/fixture',{method:'PUT',headers:{origin:'https://evil.example','content-type':'application/json'},body:'{}'})).status,403);
   assert.equal((await request('/api/dashboard/v1/projects/fixture/brand-evidence/profile',{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({brandName:'Mounted fixture'})})).status,200);
   assert.equal((await request('/v1/project-collections')).status,200);
   for(const family of ['domains','search','seo-audit','geo-awareness','ai-awareness','performance']){
     const response=await request('/v1/outcomes/'+family);assert.equal(response.status,200);
     const value=await response.json(),expected=outcomeProjection(payload,family);assert.deepEqual(value.rows,expected.rows);assert.equal(value.schemaVersion,expected.schemaVersion);
   }
   for(const path of ['/v1/readiness','/v1/ui-library','/v1/ui-library?summary=1','/v1/capabilities','/v1/evidence-status','/v1/spend','/v1/projects/fixture/clarity','/v1/brand-evidence/projects','/v1/projects/fixture/brand-evidence','/v1/projects/fixture/brand-evidence/growth','/v1/seo/app-store/status'])assert.equal((await request(path)).status,200,path);
   assert.equal((await request('/v1/metric-runs',{method:'POST',headers:{origin,'content-type':'application/json','idempotency-key':'fixture'},body:JSON.stringify({family:'psi',projectId:'fixture'})})).status,503);
   assert.equal((await request('/v1/readiness/fixture',{method:'PUT',headers:{origin,'content-type':'application/json'},body:'a'.repeat(28*1024+1)})).status,413);
   assert.equal((await request('/v1/readiness/fixture',{method:'PUT',headers:{origin,'content-type':'application/json'},body:'{'})).status,400);
   const save=(key)=>request('/v1/readiness/fixture',{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({expectedRevision:0,idempotencyKey:key,state:emptyReadinessState()})});
   const writes=await Promise.all([save('concurrent-one'),save('concurrent-two')]);assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);
   const winner=await writes.find(r=>r.status===200).json();assert.equal(winner.revision,1);
   const profile=await request('/v1/projects/fixture/brand-evidence/profile',{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({brandName:'Synthetic fixture'})});assert.equal(profile.status,200);
   assert.equal((await (await request('/v1/projects/fixture/brand-evidence')).json()).profile.brandName,'Synthetic fixture');
   // A malformed content-addressed object cannot be served as valid evidence.
   await bucket.put(`evidence/dashboard/${manifest.dashboard.digest}.json`,JSON.stringify({broken:true}));
   assert.equal((await request('/v1/outcomes/search')).status,503);
 }finally{await mf.dispose();}
 keysUnavailable=true;
 const outage=new Miniflare(options);
 try {const response=await outage.dispatchFetch(origin+'/',{headers:{'cf-access-jwt-assertion':auth}});assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:'Owner authentication temporarily unavailable'});}finally{await outage.dispose();}
 const unconfigured=new Miniflare({...options,bindings:{...options.bindings,ACCESS_AUD:''}});
 try {assert.equal((await unconfigured.dispatchFetch(origin+'/')).status,503);}finally{await unconfigured.dispose();}

 // Exercise the same file-to-private-R2 import used by staging, with synthetic SQLite inputs.
 keysUnavailable=false;
 const dashboardPath=join(root,'dashboard.sqlite'),brandPath=join(root,'brand.sqlite'),appStorePath=join(root,'app-store.sqlite');
 const dashboard=new DashboardStore({databasePath:dashboardPath});
 const brand=new BrandEvidenceStore({databasePath:brandPath});
 const appStore=new AppStoreStore({databasePath:appStorePath});
 try {
   dashboard.setMetadata('fixture:imported',{preserved:true});
   dashboard.setMetadata('evidence-refresh:indexing:portfolio',{state:'succeeded',source:'indexing',lastAttemptAt:'2026-12-18T00:00:00.000Z',lastSuccessAt:'2026-12-18T00:00:00.000Z'});
   dashboard.database.exec('ALTER TABLE events ADD COLUMN mission_id TEXT');
   dashboard.append({type:'visibility.run-recorded',actor:{type:'owner',id:'fixture'},idempotencyKey:'staging-fixture',
     projectId:'fixture',payload:{runId:'fixture-run',promptSetId:'synthetic',coverage:{},cost:{},metrics:{},citations:[],attempts:[]},evidence:[]});
   new GrowthCycleStore(brand);
   brand.saveProfile('fixture',{brandName:'Staged name'});
 } finally {
   dashboard.close();brand.close();appStore.close();
 }
 const observedAt='2026-10-31T00:00:00.000Z';
 const document=(family,payload)=>({schema:'site-health.cloud-evidence.v1',family,source:'synthetic',provenance:'source-observation',observedAt,payload});
 const evidencePath=join(root,'evidence.json'), seedPath=join(root,'seed.json');
 const evidence={
   catalog:document('catalog',{projects:[project],collections:[],catalogRevision:'a'.repeat(64),collectorTargets:{domains:['fixture.example'],search:[{projectId:'fixture',surfaceUrl:'https://fixture.example/',explicit:false}],performance:[{projectId:'fixture',url:'https://fixture.example/'}],'seo-audit':[{projectId:'fixture',url:'https://fixture.example/'}],'sitemap-inventory':[{projectId:'fixture',surfaceUrl:'https://fixture.example/'}]}}),
   dashboard:document('dashboard',{generatedAt:observedAt,catalogRevision:'a'.repeat(64),outcomes:{
     domains:[{domain:'fixture.example',observedAt,projects:[{projectId:'fixture'}],signal:{value:30,observedAt}}],
     search:[{projectId:'fixture',surfaceUrl:'https://fixture.example/',observedAt}],
     indexCoverage:[{projectId:'fixture',domain:'https://fixture.example/',indexCoverage:{total:5,indexedPercentage:60,indexed:3,checked:5,inventoryComplete:true,inventoryObservedAt:observedAt,googleReport:{totalKnownCount:5,indexedCount:3,observedAt},observedAt,hostedInventory:{projectId:'fixture',surfaceUrl:'https://fixture.example/',observedAt,complete:true,fingerprint:'b'.repeat(64),total:4,sitemapCount:1,archiveDigest:'c'.repeat(64),provenance:'migration-public-probe'}}}],
     seoAudit:[{projectId:'fixture',url:'https://fixture.example/',observedAt,pass:{value:2},fail:{value:0},warn:{value:0},failedChecks:[],warningChecks:[]}],
     geoAwareness:[{projectId:'fixture',name:'Fixture',domain:'fixture.example',observedAt,status:'absent',queries:4,runCount:1,classes:{A:0,B:0,C:4},coverage:{scope:'root-search',observedAt,expected:4,observed:4,complete:true,missing:[],legacy:null},observations:['brand','exact-domain','category','problem'].map(kind=>({qid:`fixture-${kind}`,query:`fixture ${kind}`,kind,class:'C',source:'web-search'})),topThree:{label:'GEO top-three rate',value:0,observedAt,series:[{observedAt,value:0}]},pageOne:{label:'GEO page-one rate',value:0,observedAt,series:[{observedAt,value:0}]}}],

     performance:[{projectId:'fixture',name:'Fixture',audience:'public',url:'https://fixture.example/',observedAt},
       {projectId:'internal-fixture',name:'Internal fixture',audience:'internal',url:'https://internal.fixture.example/',observedAt}],
   }}),
   uiLibrary:document('ui-library',{siteHealth:null,projects:[],coverage:null}),
   capabilities:document('capabilities',{sources:{}}),
   spend:document('spend',{state:'not-measured'}),
   clarityPolicy:document('policy',clarityPolicy([project])),
 };
 await writeFile(evidencePath,JSON.stringify(evidence));
 const command=['scripts/prepare-staging-seed.mjs','--stage','staging-fixture','--dashboard',dashboardPath,
   '--brand',brandPath,'--app-store',appStorePath,'--evidence',evidencePath,'--revision','1'.repeat(40),
   '--watermark','synthetic','--output',seedPath];
 const {digest}=JSON.parse(execFileSync(process.execPath,command,{cwd:packageRoot,encoding:'utf8'}));
 assert.equal((await stat(seedPath)).mode & 0o777,0o600);
 assert.throws(()=>execFileSync(process.execPath,command,{cwd:packageRoot,encoding:'utf8',stdio:'pipe'}),/EEXIST/);
 const legacy=new DatabaseSync(dashboardPath);
 try {legacy.exec("UPDATE events SET mission_id = 'synthetic-history'");}finally{legacy.close();}
 assert.throws(()=>execFileSync(process.execPath,[...command.slice(0,-1),join(root,'unsafe-seed.json')],
   {cwd:packageRoot,encoding:'utf8',stdio:'pipe'}),/Legacy mission data requires an explicit migration/);
 const stageOptions={...options,bindings:{...options.bindings,SITE_HEALTH_WRITER_ROLE:'staging',OWNER_STORE_ID:'staging-fixture',
   SITE_HEALTH_STAGING_SEED_DIGEST:digest,SITE_HEALTH_STAGING_COLLECTIONS:'1',CLARITY_API_TOKEN_FIXTURE:'synthetic-clarity-token'},
   r2Buckets:['EVIDENCE','COLLECTOR_TARGETS','COLLECTOR_EXCHANGE'],durableObjectsPersist:join(root,'staged-objects'),r2Persist:join(root,'staged-evidence')};
 let stage=new Miniflare(stageOptions);
 const stageRequest=(path,headers={})=>stage.dispatchFetch(origin+path,{headers:{'cf-access-jwt-assertion':auth,...headers}});
 const schedule=()=>stage.dispatchFetch('http://localhost/__test-scheduled');
 const seed=JSON.parse(await readFile(seedPath,'utf8'));
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,{...seed.evidence,dashboard:{...seed.evidence.dashboard,payload:null}}),/runtime evidence/);
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,{...seed.evidence,dashboard:{...seed.evidence.dashboard,payload:{...seed.evidence.dashboard.payload,catalogRevision:'b'.repeat(64)}}}),/catalog revision/);
 const unauthorizedEvidence=structuredClone(seed.evidence);
 unauthorizedEvidence.dashboard.payload.outcomes.performance[0].audience='public';
 unauthorizedEvidence.catalog.payload.projects[0].audience='internal';
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,unauthorizedEvidence),/contradict catalog/);
 const duplicate=structuredClone(seed.evidence);duplicate.dashboard.payload.outcomes.performance.unshift({...duplicate.dashboard.payload.outcomes.performance[0],url:'https://other.example/'});
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,duplicate),/performance projection identity/);
 duplicate.dashboard.payload.outcomes.performance[0].audience='internal';
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,duplicate),/performance projection identity/);
 const missingMetric=structuredClone(seed.evidence);missingMetric.dashboard.payload.readinessObservations=[{projectId:'fixture',source:'app-health.browser-report',value:9}];
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,missingMetric),/runtime evidence/);
 const brokenUi=structuredClone(seed.evidence);brokenUi.uiLibrary.payload.projects=[null];
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,brokenUi),/runtime evidence/);
 const brokenCollections=structuredClone(seed.evidence);brokenCollections.catalog.payload.collections=[{id:'fixture'}];
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,brokenCollections),/collection evidence/);
 brokenCollections.catalog.payload.collections=[{id:'fixture',name:{broken:true},description:'fixture',websiteUrl:'https://fixture.example/',rootDomain:'fixture.example',projectIds:['fixture'],priority:null}];
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,brokenCollections),/collection evidence/);
 const invalidInventory=structuredClone(seed.evidence);invalidInventory.dashboard.payload.outcomes.indexCoverage[0].indexCoverage.hostedInventory.surfaceUrl='https://other.example/';
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,invalidInventory),/seeded sitemap inventory/);
 const invalidSurface=structuredClone(seed.evidence);invalidSurface.catalog.payload.collectorTargets.search[0].surfaceUrl='https://fixture.example/docs/';
 invalidSurface.dashboard.payload.outcomes.search[0].surfaceUrl='https://fixture.example/docs/';
 assert.throws(()=>prepareStagingSeed('staging-invalid',seed.migration,invalidSurface),/Invalid staging collector targets/);
 const migratedSeo=structuredClone(seed.evidence);migratedSeo.dashboard.payload.outcomes.seoAudit[0].url='https://old.fixture.example/';
 assert.doesNotThrow(()=>prepareStagingSeed('staging-migrated-seo',seed.migration,migratedSeo));
 const migratedSeoFeed={url:'https://fixture.example/',observedAt:new Date().toISOString(),reachable:true,pass:5,fail:1,warn:0,failedChecks:['robots.txt'],warningChecks:[]};
 const updatedSeo=overlayStagingObservations({getMetadata:key=>key.endsWith(':seo-audit')?{value:{fixture:migratedSeoFeed}}:null},migratedSeo.dashboard.payload,new Date().toISOString());
 assert.equal(updatedSeo.outcomes.seoAudit[0].url,'https://fixture.example/');assert.equal(updatedSeo.outcomes.seoAudit[0].pass.value,5);


 const [stagedEvent]=seed.migration.stores.dashboard.tables.find(table=>table.name==='events').rows;
 assert.equal(stagedEvent.idempotency_key,'staging-fixture');
 assert.equal(Object.hasOwn(stagedEvent,'mission_id'),false);
 const seedKey=`staging-seeds/${digest}.json`;
 try {
   assert.equal((await stageRequest('/')).status,503);
   assert.equal((await schedule()).status,503);
   const stagingBucket=await stage.getR2Bucket('EVIDENCE');
   await stagingBucket.put(seedKey,JSON.stringify({...seed,stageId:'staging-other'}));
   assert.equal((await schedule()).status,503);
   assert.equal((await stageRequest('/v1/projects')).status,503);
   await stagingBucket.put(seedKey,JSON.stringify(seed));
   assert.equal((await schedule()).status,204);
   assert.equal((await stage.dispatchFetch(origin+'/')).status,401);
   assert.equal((await stageRequest('/')).status,200);
   assert.equal((await stageRequest('/internal/staging')).status,404);
   assert.equal((await stageRequest('/v1/owner-workspaces/scoreboard')).status,404);
   assert.doesNotMatch(await (await stageRequest('/')).text(),/app-health-owner-workspaces/);
   const response=await stageRequest('/v1/projects/fixture/brand-evidence');
   assert.equal(response.status,200);
   assert.equal((await response.json()).profile.brandName,'Staged name');
   const exchange=await stage.getR2Bucket('COLLECTOR_EXCHANGE');
   const targetBucket=await stage.getR2Bucket('COLLECTOR_TARGETS');
   const targets=await (await targetBucket.get('collectors/staging-fixture/targets.json')).json();
   assert.equal(targets.seedDigest,digest);
   assert.deepEqual(targets.targets.domains,[{domain:'fixture.example'}]);
   assert.deepEqual(targets.targets.performance,[{projectId:'fixture',url:'https://fixture.example/'}]);
   assert.equal(await exchange.head('collectors/staging-fixture/targets.json'),null);
   const current=new Date(Date.now()-60_000).toISOString();
   const yesterday=new Date(Date.now()-24*60*60_000).toISOString();
   let nextFinish=Date.now();
   const putFeed=(family,rows,seedDigest=digest)=>exchange.put(`collectors/staging-fixture/${digest}/${family}.json`,
     JSON.stringify({format:'app-health.staging-observations.v1',stageId:'staging-fixture',seedDigest,family,
       finishedAt:new Date(nextFinish++).toISOString(),rows}));
   const performanceRow={...targets.targets.performance[0],observedAt:current,chromeVersion:'148.0.0.0',runnerImage:'ubuntu24-fixture',
     desktop:{score:95,lcp:1200,samples:5,lighthouseVersion:'13.0.0'},mobile:{score:90,lcp:2400,samples:5,lighthouseVersion:'13.0.0'}};
   await putFeed('domains',[{domain:'fixture.example',rating:50,observedAt:current}],'0'.repeat(64));
   await putFeed('performance',[{...performanceRow,mobile:{...performanceRow.mobile,samples:4}}]);
   const searchReading={...targets.targets.search[0],observedAt:current,impressions:15,clicks:0,ctr:0,position:3,
     period:reportingPeriod(current),
     previousPeriod:{...reportingPeriod(current,true),metrics:[{label:'Search clicks',value:4}]},
     searchTermSample:{requestedRowLimit:5000,returnedRows:3,retainedRows:0,rowLimitReached:false}};
   await putFeed('search',[{...searchReading,property:'sc-domain:other.example'}]);
   assert.equal((await schedule()).status,204);
   const stagedRows=async family=>(await (await stageRequest('/v1/outcomes/'+family)).json()).rows;
   assert.equal((await stagedRows('domains'))[0].signal.value,30);
   assert.equal((await stagedRows('performance'))[0].psi,null);
   assert.equal((await stagedRows('search'))[0].clicks,null);
   await putFeed('domains',[{domain:'fixture.example',rating:45,observedAt:yesterday}]);
   await putFeed('performance',[performanceRow]);
   await putFeed('search',[{...searchReading,property:'sc-domain:fixture.example'}]);
   assert.equal((await schedule()).status,204);
   await putFeed('domains',[{domain:'fixture.example',rating:0,observedAt:current}]);
   assert.equal((await schedule()).status,204);
   assert.equal((await stagedRows('domains'))[0].signal.value,0);
   assert.deepEqual((await stagedRows('domains'))[0].signal.series.map(row=>row.value),[45,0]);
   assert.equal((await stagedRows('domains'))[0].signal.history,'comparable');
   const searchRow=(await stagedRows('search'))[0];
   assert.equal(searchRow.clicks.value,0);
   assert.equal(searchRow.previousPeriod.metrics[0].value,4);
   assert.equal(searchRow.searchTermSample.returnedRows,3);
   assert.equal((await stagedRows('performance'))[0].mobile.samples,5);
   await putFeed('domains',[{domain:'fixture.example',rating:99,observedAt}]);
   assert.equal((await schedule()).status,204);
   assert.equal((await stagedRows('domains'))[0].signal.value,0);
   await putFeed('domains',[]);
   assert.equal((await schedule()).status,204);
   const failedDomainFeed=await (await stageRequest('/v1/outcomes/domains')).json();
   assert.equal(failedDomainFeed.source.state,'failed');
   assert.equal(failedDomainFeed.rows[0].signal.value,0);
   const alarm=await stage.dispatchFetch('http://localhost/__test',{method:'POST',
     body:JSON.stringify({name:'staging-fixture',method:'runAlarm'})});
   assert.equal(alarm.status,200);
   const lighthouseGet=await githubToken('staging','GET',performanceTargetsPath);
   const lighthousePost=await githubToken('staging','POST',performanceObservationsPath);
   const machineTargets=await machineRequest(stage,performanceTargetsPath,lighthouseGet);
   assert.equal(machineTargets.status,200);
   assert.deepEqual((await machineTargets.json()).targets,{domains:[],search:[],performance:targets.targets.performance,'seo-audit':[],'sitemap-inventory':[]});
   assert.equal((await stageRequest(performanceTargetsPath)).status,401);
   assert.equal((await machineRequest(stage,performanceTargetsPath+'/extra',lighthouseGet)).status,404);
   assert.equal((await machineRequest(stage,performanceTargetsPath+'?other=1',lighthouseGet)).status,404);
   assert.equal((await machineRequest(stage,performanceTargetsPath,lighthousePost)).status,401);
   assert.equal((await machineRequest(stage,'/_internal/fleet-collectors/domains/targets',lighthouseGet)).status,401);
   for(const family of ['domains','search']){
     const path=`/_internal/fleet-collectors/${family}/targets`;
     assert.equal((await machineRequest(stage,path,await githubToken('staging','GET',path))).status,401);
     const dailyWorkflow={workflow_ref:`sass-maker/app-health/.github/workflows/fleet-staging-${family==='domains'?'domain-rating':'search-console'}.yml@refs/heads/main`};
     const response=await machineRequest(stage,path,await githubToken('staging','GET',path,dailyWorkflow));
     assert.equal(response.status,200);
     const received=(await response.json()).targets;
     assert.deepEqual(received[family],targets.targets[family]);
     assert.deepEqual(received.performance,[]);
   }
   assert.equal((await machineRequest(stage,performanceTargetsPath,await githubToken('production','GET',performanceTargetsPath))).status,401);
   for(const claims of [
     {repository_id:'123'},{repository_owner_id:'123'},{repository:'other/app-health'},
     {ref:'refs/pull/1/merge'},{ref_type:'tag'},{event_name:'pull_request'},
     {runner_environment:'self-hosted'},{environment:'fleet-production'},
     {workflow_ref:'sass-maker/app-health/.github/workflows/unrelated.yml@refs/heads/main'},
     {sub:'repo:other/app-health:environment:fleet-staging'},{jti:''},{aud:['wrong',collectorAudience(origin,'GET',performanceTargetsPath)]},
     {iat:Math.floor(Date.now()/1000)-900},{exp:Math.floor(Date.now()/1000)-120},
   ]) {
     const wrong=await githubToken('staging','GET',performanceTargetsPath,claims);
     assert.equal((await machineRequest(stage,performanceTargetsPath,wrong)).status,401,JSON.stringify(claims));
   }
   const machineFeed={format:'app-health.staging-observations.v1',stageId:'staging-fixture',seedDigest:digest,family:'performance',
     finishedAt:new Date().toISOString(),rows:[{...performanceRow,observedAt:new Date(Date.now()-10_000).toISOString(),desktop:{...performanceRow.desktop,score:97}}]};
   const machinePost=(document,assertion=lighthousePost)=>machineRequest(stage,performanceObservationsPath,assertion,
     {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
   assert.equal((await machinePost(machineFeed,lighthouseGet)).status,401);
   assert.equal((await machinePost({...machineFeed,seedDigest:'0'.repeat(64)})).status,400);
   assert.equal((await machinePost({...machineFeed,family:'domains'})).status,400);
   assert.equal((await machinePost({...machineFeed,rows:[{...machineFeed.rows[0],url:'https://other.example/'}]})).status,400);
   assert.equal((await machinePost({...machineFeed,rows:[{...machineFeed.rows[0],mobile:{...machineFeed.rows[0].mobile,samples:4}}]})).status,400);
   assert.equal((await machinePost({...machineFeed,untrusted:'x'.repeat(512*1024)})).status,413);
   const invalidProvenance={...machineFeed,rows:[{...machineFeed.rows[0],chromeVersion:['148.0.0.0']}]};
   assert.equal((await machinePost(invalidProvenance)).status,400);
   assert.equal((await machinePost(machineFeed)).status,200);
   assert.equal((await machinePost(machineFeed)).status,200);
   const emptyFeed={...machineFeed,finishedAt:new Date(Date.parse(machineFeed.finishedAt)+1).toISOString(),rows:[]};
   assert.equal((await machinePost(emptyFeed)).status,200);
   const pending=(await (await exchange.get(`collectors/staging-fixture/${digest}/performance.json`)).json());
   assert.equal(pending.rows.length,1);assert.equal(pending.attemptCount,0);
   assert.equal((await machinePost({...machineFeed,finishedAt:new Date(Date.parse(emptyFeed.finishedAt)+1).toISOString()})).status,409);
   assert.equal((await machinePost({...machineFeed,finishedAt:new Date(Date.now()-500).toISOString()})).status,409);
   assert.equal((await schedule()).status,204);
   assert.equal((await stagedRows('performance'))[0].psi.value,97);
   const concurrentFinishedAt=new Date(Date.now()+1000).toISOString();
   const concurrentObservedAt=new Date(Date.now()-1000).toISOString();
   const concurrentFeed=score=>({...machineFeed,finishedAt:concurrentFinishedAt,rows:[{...machineFeed.rows[0],
     observedAt:concurrentObservedAt,desktop:{...machineFeed.rows[0].desktop,score}}]});
   const competing=await Promise.all([machinePost(concurrentFeed(98)),machinePost(concurrentFeed(99))]);
   assert.deepEqual(competing.map(result=>result.status).sort(),[200,409]);
   assert.equal((await schedule()).status,204);
   assert.ok([98,99].includes((await stagedRows('performance'))[0].psi.value));
   await exchange.put(`collectors/staging-fixture/${digest}/performance.json`,'malformed');
   const repaired=concurrentFeed(96);repaired.finishedAt=new Date(Date.parse(concurrentFinishedAt)+1000).toISOString();
   assert.equal((await machinePost(repaired)).status,200);
   const clarity=await (await stageRequest('/v1/projects/fixture/clarity')).json();
   assert.equal(clarity.snapshot.metrics.sessions,9);
   const write=await stage.dispatchFetch(origin+'/v1/readiness/fixture',{method:'PUT',
     headers:{'cf-access-jwt-assertion':auth,origin,'content-type':'application/json'},body:'{}'});
   assert.equal(write.status,503);
   await stagingBucket.delete(seedKey);
   await stage.dispose();
   stage=new Miniflare(stageOptions);
   assert.equal((await schedule()).status,204);
   assert.equal((await stageRequest('/v1/readiness')).status,200);
   assert.equal((await stagedRows('domains'))[0].signal.value,0);
 } finally {
   await stage.dispose();
 }

 // Production uses a fresh isolated seed and an explicitly digest-pinned activation.
 const productionId='production-fixture';
 const productionSeedPath=join(root,'production-seed.json'),policyPath=join(root,'activation-policy.json'),activationPath=join(root,'activation.json');
 const finalWatermark='final-'+new Date(Date.now()-60_000).toISOString();
 const afterExports=Math.max(...Object.values(seed.migration.stores).map(store=>Date.parse(store.createdAt)))+1;
 const staleBundle=migrationBundle(seed.migration.stores,{sourceRevision:'2'.repeat(40),watermark:'final-'+new Date(afterExports).toISOString(),now:new Date(afterExports+1000).toISOString()});
 assert.throws(()=>prepareProductionSeed(productionId,staleBundle,seed.evidence),/after the final watermark/);
 const productionSeed=prepareProductionSeed(productionId,migrationBundle(seed.migration.stores,
   {sourceRevision:'2'.repeat(40),watermark:finalWatermark}),seed.evidence);
 const activation=prepareProductionActivation({ownerStoreId:productionId,seedDigest:productionSeed.digest,
   sourceRevision:'2'.repeat(40),watermark:finalWatermark,expectedRevision:1,
   collectors:{clarity:{enabled:true,schedule:false}},externalCollectors:true});
 await writeFile(productionSeedPath,JSON.stringify(productionSeed));
 await writeFile(policyPath,JSON.stringify({collectors:activation.collectors,externalCollectors:true}));
 const activationCommand=['scripts/prepare-production-activation.mjs','--seed',productionSeedPath,'--policy',policyPath,'--output',activationPath];
 const preparedActivation=JSON.parse(execFileSync(process.execPath,activationCommand,{cwd:packageRoot,encoding:'utf8'}));
 assert.equal(preparedActivation.digest,activation.digest);
 assert.equal((await stat(activationPath)).mode & 0o777,0o600);
 assert.throws(()=>execFileSync(process.execPath,activationCommand,{cwd:packageRoot,encoding:'utf8',stdio:'pipe'}),/EEXIST/);
 assert.throws(()=>prepareProductionActivation({...activation,expectedRevision:2}),/Invalid production activation/);
 assert.throws(()=>prepareProductionActivation({...activation,collectors:{clarity:{enabled:false,schedule:true}}}),/collector policy/);
 const historicalArchive=Buffer.from('synthetic historical archive bytes'),inventoryArchive=Buffer.from('synthetic inventory archive bytes');
 const legacyArchive=Buffer.from('synthetic legacy awareness archive bytes'),legacyDigest=createHash('sha256').update(legacyArchive).digest('hex');
 const geoPolicy={format:'app-health.geo-root-policy.v1',ownerStoreId:productionId,seedDigest:productionSeed.digest,roots:[{projectId:'fixture',rootDomain:'fixture.example',queries:['brand','exact-domain','category','problem'].map(kind=>({id:`fixture-${kind}`,kind,text:`fixture ${kind}`}))}]},geoPolicyDigest=snapshotDigest(geoPolicy);
 const historicalDigest=createHash('sha256').update(historicalArchive).digest('hex'),inventoryDigest=createHash('sha256').update(inventoryArchive).digest('hex');
 const uiManifest={format:uiSourceManifestFormat,stageId:productionId,seedDigest:productionSeed.digest,catalogRevision:'a'.repeat(64),collectorRevision:'8b72e59c188e06f79c9e58f7057f6c149af1d1fe',targets:[{projectId:'fixture',repository:'synthetic-org/fixture',repositoryId:123,visibility:'public',sourcePrefix:'',excludePrefixes:[],externalSourceOmitted:false}]};
 const uiManifestDigest=snapshotDigest(uiManifest);
 const productionOptions={...options,name:'owner-fixture',serviceBindings:{...options.serviceBindings,FLEET_OWNER_MCP:{name:'owner-fixture',entrypoint:'FleetOwnerMcp'},FLEET_PRODUCTION_READ:{name:'owner-fixture',entrypoint:'FleetProductionRead'}},bindings:{...options.bindings,SITE_HEALTH_WRITER_ROLE:'production-standby',AUTH0_ISSUER:auth0Issuer,AUTH0_OWNER_USER_ID:auth0Owner,
   OWNER_STORE_ID:productionId,SITE_HEALTH_PRODUCTION_SEED_DIGEST:productionSeed.digest,SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST:uiManifestDigest,
   SITE_HEALTH_HISTORICAL_ARCHIVE_SHA256:historicalDigest,SITE_HEALTH_SITEMAP_ARCHIVE_SHA256:inventoryDigest,SITE_HEALTH_LEGACY_AWARENESS_ARCHIVE_SHA256:legacyDigest,SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST:geoPolicyDigest,
   SITE_HEALTH_PRODUCTION_COLLECTIONS:'1',SITE_HEALTH_PRODUCTION_INDEX_FOLLOWUPS:'1',CLARITY_API_TOKEN_FIXTURE:'synthetic-clarity-token'},r2Buckets:['EVIDENCE','COLLECTOR_TARGETS','COLLECTOR_EXCHANGE'],
   durableObjectsPersist:join(root,'production-objects'),r2Persist:join(root,'production-evidence')};
 let production=new Miniflare(productionOptions);
 const productionRequest=(path,init={})=>production.dispatchFetch(origin+path,{...init,
   headers:{'cf-access-jwt-assertion':auth,...init.headers}});
 const productionSchedule=()=>production.dispatchFetch('http://localhost/__test-scheduled');
 const auth0Token=async(claims={},signingKey=keys.privateKey,kid='fixture')=>{
   const now=Math.floor(Date.now()/1000);
   return new SignJWT({iss:auth0Issuer,aud:mcpAudience,sub:auth0Owner,scope:'openid profile fleet-owner.read',iat:now,exp:now+300,...claims}).setProtectedHeader({alg:'RS256',...(kid===null?{}:{kid})}).sign(signingKey);
 };
 const originalBearer=await auth0Token();
 const namedMcp=(message,token=originalBearer,target=mcpAudience,init={})=>production.dispatchFetch('http://localhost/__test-owner-mcp',{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{}),'x-fixture-mcp-target':target,...init.headers},body:JSON.stringify(message),...init});
 const rpcMessage=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});

 const privateOwnerState=emptyReadinessState();privateOwnerState.requirements['product-design']={status:'in-progress',note:'synthetic-private-note-marker',evidenceRefs:[{ref:'synthetic-private-evidence-marker',observedAt:new Date().toISOString()}]};
 privateOwnerState.applicability.product.state='applicable';
 privateOwnerState.checklist={'product-measurement':{...privateOwnerState.requirements['product-design'],completion:73,confidence:'high'}};
 const productionWrite=()=>productionRequest('/v1/readiness/fixture',{method:'PUT',headers:{origin,'content-type':'application/json'},
   body:JSON.stringify({expectedRevision:0,idempotencyKey:'production-write',state:privateOwnerState})});
 const prodSeedKey=`production-seeds/${productionSeed.digest}.json`;
 const productionActivationKey=`production-activations/${activation.digest}.json`;
 const restart=async bindings=>{await production.dispose();production=new Miniflare({...productionOptions,bindings:{...productionOptions.bindings,...bindings}});};
 const coldOwnerId='production-cold-mcp-fixture';
 const cold=new Miniflare({...productionOptions,bindings:{...productionOptions.bindings,OWNER_STORE_ID:coldOwnerId,SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:activation.digest},durableObjectsPersist:join(root,'cold-mcp-objects'),r2Persist:join(root,'cold-mcp-evidence')});
 try{
   const inspectCold=async()=>{const response=await cold.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:coldOwnerId,method:'mcpReadOnlyState'})});assert.equal(response.status,200);return (await response.json()).result;};
   const coldBefore=await inspectCold();assert.ok(!coldBefore.names.includes('local_metadata'));assert.ok(!coldBefore.names.includes('_cloud_schedules'));
   assert.equal((await cold.dispatchFetch('http://localhost/__test-owner-mcp',{method:'POST',headers:{authorization:`Bearer ${originalBearer}`,'content-type':'application/json'},body:JSON.stringify(rpcMessage('tools/list'))})).status,503);
   assert.deepEqual(await inspectCold(),coldBefore);
   const callCold=async method=>(await (await cold.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:coldOwnerId,method})})).json()).result;
   assert.equal(await callCold('failDashboardInitialization'),true);
   assert.equal(await callCold('recoverDashboardInitialization'),true);
 }finally{await cold.dispose();}
 const dashboardState=async(method,args=[])=>{const response=await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:productionId,method,args})});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body.result;};
 try {
   assert.equal((await productionRequest('/')).status,503);
   assert.equal((await productionSchedule()).status,503);
   const bucket=await production.getR2Bucket('EVIDENCE');
   await bucket.put(prodSeedKey,JSON.stringify(seed));
   assert.equal((await productionSchedule()).status,503);
   await bucket.put(prodSeedKey,JSON.stringify(productionSeed));
   assert.equal((await productionSchedule()).status,204);
   assert.equal((await productionRequest('/')).status,200);
   assert.equal((await (await productionRequest('/v1/projects/fixture/brand-evidence')).json()).profile.brandName,'Staged name');
   assert.equal((await productionWrite()).status,503);
   const syntheticSnapshot={schemaVersion:1,assessedAt:'2026-10-22',label:'Synthetic review',target:8.75,
     projects:[{id:'fixture',name:'Fixture',segment:'Synthetic segment',domains:['fixture.example'],internal:false,
       bestNextLeverId:'fixture:product',sourceRevision:'fixture',limitations:['Synthetic only'],
       scores:Object.fromEntries(SCORE_CATEGORIES.map(category=>[category,{value:5,status:'estimated',confidence:'medium',
         reason:'Synthetic reason',evidence:[{source:'synthetic',date:'2026-10-22',note:'Synthetic evidence'}]}]))}],
     levers:SCORE_CATEGORIES.map(category=>({id:`fixture:${category}`,projectId:'fixture',category,title:'Synthetic title',
       action:'Synthetic action',why:'Synthetic reason',proof:'Synthetic proof',priority:'high',kind:'action',dependencies:[]}))};
   const board=createWorkspace(syntheticSnapshot,'2026-10-22T00:00:00.000Z');
   const appStoreWorkspace=emptyWorkspace();
   for(const [kind,raw] of [['scoreboard',JSON.stringify(board)],['app-store',JSON.stringify(appStoreWorkspace)]]){
     const record={format:'app-health.owner-workspace.v1',ownerStoreId:productionId,kind,revision:1,raw,digest:createHash('sha256').update(raw).digest('hex')};
     await bucket.put(`owner-workspaces/${productionId}/${kind}.json`,JSON.stringify(record));
     const path=`/v1/owner-workspaces/${kind}`;
     assert.deepEqual(await (await productionRequest(path)).json(),{revision:1,raw});
     assert.equal((await production.dispatchFetch(origin+path)).status,401);
     assert.equal((await productionRequest(path,{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({expectedRevision:1,raw})})).status,503);
     assert.deepEqual(await (await productionRequest(path)).json(),{revision:1,raw});
   }
   assert.match(await (await productionRequest('/')).text(),/app-health-owner-workspaces" content="production-read-only/);
   const beforeStandbyAuth=auth0Reads;assert.equal((await namedMcp(rpcMessage('tools/list'))).status,503);assert.equal(auth0Reads,beforeStandbyAuth);
   assert.match(await (await productionRequest('/')).text(),/app-health-owner-archives/);
   const historicalKey=`migration/2026-12-18/historical-evidence-${historicalDigest}.tar.gz`,inventoryKey=`migration/2026-12-18/current-sitemap-inventory-${inventoryDigest}.tar.gz`;
   await bucket.put(historicalKey,historicalArchive);await bucket.put(inventoryKey,inventoryArchive);
   await bucket.put(`migration/2026-12-18/legacy-awareness-${legacyDigest}.tar.gz`,legacyArchive);
   await bucket.put(`geo-policy/${productionId}/${productionSeed.digest}/${geoPolicyDigest}.json`,JSON.stringify(geoPolicy));
   const archivePath='/api/dashboard/v1/owner-archives/historical-evidence';
   assert.equal((await production.dispatchFetch(origin+archivePath)).status,401);
   const archive=await productionRequest(archivePath);
   assert.equal(archive.status,200);assert.equal(archive.headers.get('cache-control'),'private, no-store');assert.match(archive.headers.get('content-disposition'),/attachment/);
   assert.deepEqual(Buffer.from(await archive.arrayBuffer()),historicalArchive);
   assert.deepEqual(Buffer.from(await (await productionRequest('/api/dashboard/v1/owner-archives/current-sitemap-inventory')).arrayBuffer()),inventoryArchive);
   assert.deepEqual(Buffer.from(await (await productionRequest('/api/dashboard/v1/owner-archives/legacy-awareness')).arrayBuffer()),legacyArchive);
   assert.equal((await productionRequest(archivePath+'?key=other')).status,404);
   assert.equal((await productionRequest('/'+historicalKey)).status,404);
   await bucket.put(historicalKey,'damaged');assert.equal((await productionRequest(archivePath)).status,503);
   await bucket.put(historicalKey,historicalArchive);

   const geoDate=new Date().toISOString().slice(0,10),geoBatch={format:'app-health.geo-root-batch.v1',policyDigest:geoPolicyDigest,date:geoDate,observations:geoPolicy.roots[0].queries.map(query=>({date:geoDate,product:'fixture',qid:query.id,query:query.text,source:'web-search',class:'C',top:['https://external-public.net/?via=search#result','https://second-public.net/'],notes:'Exact organic search fixture had no owned top-three result.'}))};
   const geoPost=(document=geoBatch)=>productionRequest('/v1/geo-observatory',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(document)});
   assert.equal((await production.dispatchFetch(origin+'/v1/geo-observatory')).status,401);
   assert.equal((await geoPost()).status,503);
   assert.equal((await productionRequest('/v1/geo-observatory')).status,200);
   const productionGet=await githubToken('production','GET',performanceTargetsPath);
   const productionPost=await githubToken('production','POST',performanceObservationsPath);
   assert.equal((await machineRequest(production,performanceTargetsPath,productionGet)).status,503);
   await restart({SITE_HEALTH_WRITER_ROLE:'active'});
   assert.equal((await namedMcp(rpcMessage('tools/list'))).status,503);
   assert.equal((await namedMcp(rpcMessage('tools/call',{name:'list_project_readiness'}))).status,503);
   assert.equal((await productionWrite()).status,503);
   assert.equal(await (await production.getR2Bucket('COLLECTOR_TARGETS')).head(`collectors/${productionId}/targets.json`),null);
   const activeBindings={SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:activation.digest};
   await restart(activeBindings);
   assert.equal((await namedMcp(rpcMessage('tools/list'))).status,503);
   assert.equal((await namedMcp(rpcMessage('tools/call',{name:'list_domain_outcomes'}))).status,503);
   assert.equal((await productionSchedule()).status,503);
   const activateBucket=await production.getR2Bucket('EVIDENCE');
   await activateBucket.put(productionActivationKey,JSON.stringify({...activation,seedDigest:digest}));
   assert.equal((await productionSchedule()).status,503);
   assert.equal((await productionWrite()).status,503);
   await activateBucket.put(productionActivationKey,JSON.stringify(activation));
   assert.equal((await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:productionId,method:'test',args:['metadata',{key:'test:fail-schedule',value:true}]})})).status,200);
   assert.equal((await productionSchedule()).status,503);
   assert.equal((await productionSchedule()).status,204);
   const activationRuntime=await (await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:productionId,method:'runtime'})})).json();
   assert.equal(activationRuntime.result.revision,2);
   assert.equal((await productionWrite()).status,200);
   const geoState=await (await productionRequest('/v1/geo-observatory')).json();assert.equal(geoState.policyDigest,geoPolicyDigest);assert.equal(geoState.runs.length,0);
   assert.equal((await geoPost({...geoBatch,observations:geoBatch.observations.slice(1)})).status,400);
   const geoAccepted=await geoPost();assert.equal(geoAccepted.status,201);const geoReceipt=await geoAccepted.json();assert.equal(geoReceipt.observations,4);assert.equal(geoReceipt.created,true);
   const geoReplay=await geoPost();assert.equal(geoReplay.status,200);assert.equal((await geoReplay.json()).created,false);
   const geoConflict=structuredClone(geoBatch);geoConflict.observations[0].notes+=' Divergent measurement.';assert.equal((await geoPost(geoConflict)).status,409);
   const geoRead=(await(await productionRequest('/v1/geo-observatory?date='+geoDate)).json());assert.equal(snapshotDigest(geoRead),geoReceipt.digest);
   const geoResponse=await(await productionRequest('/v1/outcomes/geo-awareness')).json();assert.equal(geoResponse.source.rootBatch.observations,4);assert.equal(geoResponse.source.rootBatch.roots,1);assert.equal(geoResponse.source.rootBatch.state,'fresh');const geoOutcome=geoResponse.rows[0];assert.equal(geoOutcome.runCount,2);assert.equal(geoOutcome.hostedImport.policyDigest,geoPolicyDigest);assert.equal(geoOutcome.observations.length,4);assert.equal(geoOutcome.topThree.value,0);

   const dashboardReadiness=await (await productionRequest('/v1/readiness')).text();
   assert.match(dashboardReadiness,/synthetic-private-note-marker/);assert.match(dashboardReadiness,/synthetic-private-evidence-marker/);

   // Actual named Worker RPC binding: independent Auth0 owner identity plus
   // canonical production runtime. Public fetch must never expose the route.
   const toolList=rpcMessage('tools/list');
   assert.equal((await production.dispatchFetch(mcpAudience,{method:'POST',headers:{authorization:`Bearer ${originalBearer}`,'content-type':'application/json'},body:JSON.stringify(toolList)})).status,403);
   assert.equal((await namedMcp(toolList,null)).status,401);
   assert.equal((await production.dispatchFetch('http://localhost/__test-owner-mcp',{method:'POST',headers:{'content-type':'application/json','cf-access-jwt-assertion':auth},body:JSON.stringify(toolList)})).status,401);
   assert.equal((await productionRequest('/api/dashboard/v1/fleet-owner/mcp',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(toolList)})).status,404);
   assert.equal((await namedMcp(toolList,auth)).status,401);
   assert.equal((await namedMcp(toolList,originalBearer,mcpAudience+'?different=1')).status,404);
   // Key-service rotation uses the ordinary production fixture. The cold
   // named-reader test below has its own storage and no competing alarms.
   await restart(activeBindings);
   auth0Unavailable=true;assert.equal((await namedMcp(toolList)).status,503);auth0Unavailable='network';assert.equal((await namedMcp(toolList)).status,503);auth0Unavailable=false;
   auth0MalformedKey=true;assert.equal((await namedMcp(toolList)).status,503);auth0MalformedKey=false;
   const wrongSigningKey=await generateKeyPair('RS256');
   auth0SecondKey={...await exportJWK(wrongSigningKey.publicKey),kid:'rotation-fixture',alg:'RS256'};
   await restart(activeBindings);
   const activatedSnapshot=await dashboardState('exportSnapshot');
   const liveProduction=production;
   const probe=new Miniflare({...productionOptions,bindings:{...productionOptions.bindings,...activeBindings,TEST_PARK_BACKGROUND_ALARMS:'1'},durableObjectsPersist:join(root,'active-mcp-probe-objects'),r2Persist:join(root,'active-mcp-probe-evidence')});
   try{
   const sourceEvidence=await liveProduction.getR2Bucket('EVIDENCE'),probeEvidence=await probe.getR2Bucket('EVIDENCE');
   const seedObjects=await sourceEvidence.list();assert.equal(seedObjects.truncated,false);
   for(const {key} of seedObjects.objects){const object=await sourceEvidence.get(key);await probeEvidence.put(key,await object.arrayBuffer(),{customMetadata:object.customMetadata,httpMetadata:object.httpMetadata});}
   production=probe;
   assert.equal(await dashboardState('prepareMcpColdProbe',[activatedSnapshot]),true);assert.equal(await dashboardState('seedOperationsHistory'),true);
   const coldActiveBefore=await dashboardState('mcpReadOnlyState');
   assert.equal(coldActiveBefore.scheduleCalls,0);assert.equal(coldActiveBefore.alarm,null);assert.equal(coldActiveBefore.schedules[0].next_due,123456);
   const beforeMcp=await dashboardState('mcpReadOnlyTables');
   const fleetRead=(path,data)=>production.dispatchFetch(`http://localhost/__test-fleet-${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
   const metricsResponse=await fleetRead('metrics',['fixture']);assert.equal(metricsResponse.status,200);const metrics=await metricsResponse.json();assert.equal(metrics.source,'fleet-cloud');assert.ok(metrics.projects.every(row=>row.catalog_id==='fixture'));
   const operationsResponse=await fleetRead('operations',[{id:'fixture',kind:'product'}]);assert.equal(operationsResponse.status,200);const operations=await operationsResponse.json();assert.equal(operations.schemaVersion,'operations.v1');assert.deepEqual(operations.projects.map(row=>row.id),['fixture']);assert.ok(operations.feeds.some(row=>row.familyId==='collectors'));const campaignFeed=operations.feeds.find(row=>row.id==='collector:campaigns');assert.equal(campaignFeed.freshness,'stale');assert.equal(campaignFeed.health,'unknown');
   assert.equal((await fleetRead('operations',[{id:'foreign',kind:'product'}])).status,503);assert.equal((await fleetRead('metrics',['fixture','fixture'])).status,503);
   assert.equal((await namedMcp(toolList,await auth0Token({},keys.privateKey,null))).status,401);
   assert.equal((await namedMcp(toolList,await auth0Token({},wrongSigningKey.privateKey))).status,401);
   assert.equal((await namedMcp(toolList,await auth0Token({},keys.privateKey,'unknown-fixture-key'))).status,401);
   const claimsNow=Math.floor(Date.now()/1000);

   for(const claims of [
     {sub:'auth0|different-user'},{iss:'https://different.us.auth0.com/'},{aud:'https://example.com/'},
     {aud:[mcpAudience,'https://example.com/']},{aud:[mcpAudience,mcpAudience]},
     {scope:undefined,permissions:['fleet-owner.read']},{scope:'fleet-owner.read fleet-owner.write'},
     {scope:'fleet-owner.read unrelated.read'},{scope:'openid profile'},{exp:Math.floor(Date.now()/1000)+7200},
     {iat:claimsNow+300,exp:claimsNow+600},{iat:claimsNow-600,exp:claimsNow-120},
   ])assert.equal((await namedMcp(toolList,await auth0Token(claims))).status,401);
   assert.equal((await namedMcp(toolList,await auth0Token({aud:[mcpAudience,auth0Issuer+'userinfo']}))).status,200);
   const validList=await namedMcp(toolList);assert.equal(validList.status,200);assert.equal(validList.headers.get('cache-control'),'private, no-store');
   assert.deepEqual((await validList.json()).result.tools.map(tool=>tool.name),['list_project_readiness','get_project_readiness','list_project_collections','list_domain_outcomes']);
   assert.equal((await namedMcp({jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
   const rawMcp=body=>production.dispatchFetch('http://localhost/__test-owner-mcp',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${originalBearer}`},body});
   assert.equal((await rawMcp('x'.repeat(256_001))).status,413);
   assert.equal((await (await rawMcp('{malformed')).json()).error.code,-32700);
   assert.equal((await (await namedMcp({...toolList,id:{}})).json()).error.code,-32600);
   assert.equal((await (await namedMcp(rpcMessage('notifications/initialized'))).json()).error.code,-32600);

   assert.equal((await (await namedMcp({jsonrpc:'2.0',method:'tools/call',params:{name:'list_project_readiness'}})).json()).error.code,-32600);
   assert.equal((await (await namedMcp(rpcMessage('tools/call',{name:'list_project_readiness',arguments:{limit:51}}))).json()).result.isError,true);
   for(const [name,args] of [['list_project_readiness',{query:' '.repeat(101)}],['list_domain_outcomes',{domain:' '.repeat(254)}]])assert.equal((await (await namedMcp(rpcMessage('tools/call',{name,arguments:args}))).json()).result.isError,true);
   const initialized=await (await namedMcp(rpcMessage('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}}))).json();
   assert.equal(initialized.result.serverInfo.name,'app-health-fleet-owner');assert.equal(initialized.result.protocolVersion,'2025-06-18');
   const mcpResponses=[];
   const providerBefore={appleCalls,aiCalls,clarityCalls};
   const callMcp=async(name,args={})=>{const response=await namedMcp(rpcMessage('tools/call',{name,arguments:args}));assert.equal(response.status,200);const body=await response.json();mcpResponses.push(JSON.stringify(body));assert.equal(body.result.isError,undefined,JSON.stringify(body.result));return body.result.structuredContent;};
   const readinessMcp=await callMcp('list_project_readiness',{limit:1});assert.equal(readinessMcp.items[0].id,'fixture');assert.equal(readinessMcp.items.length,1);
   assert.equal(readinessMcp.items[0].scores.product.measurementCompletion,73);
   const detailMcp=await callMcp('get_project_readiness',{project_id:'fixture'});
   assert.equal(detailMcp.found,true);
   assert.equal(detailMcp.project.scores.product.measurementCompletion,73);
   assert.equal((await callMcp('get_project_readiness',{project_id:'missing'})).found,false);
   const collectionsMcp=await callMcp('list_project_collections',{limit:10});assert.ok(Array.isArray(collectionsMcp.items));
   const domainsMcp=await callMcp('list_domain_outcomes',{domain:'fixture.example'});assert.equal(domainsMcp.family,'domains');
   assert.equal(domainsMcp.items[0].domain,'fixture.example');
   for(const response of mcpResponses){assert.ok(!response.includes('synthetic-private-note-marker'));assert.ok(!response.includes('synthetic-private-evidence-marker'));}
   assert.deepEqual({appleCalls,aiCalls,clarityCalls},providerBefore);
   assert.deepEqual(await dashboardState('mcpReadOnlyState'),coldActiveBefore);
   assert.deepEqual(await dashboardState('mcpReadOnlyTables'),beforeMcp);
   }finally{production=liveProduction;await probe.dispose();}

   const workspacePath=kind=>`/api/dashboard/v1/owner-workspaces/${kind}`;
   const readWorkspace=async kind=>(await (await productionRequest(workspacePath(kind))).json());
   const saveWorkspace=(kind,raw,expectedRevision=0,headers={})=>productionRequest(workspacePath(kind),{method:'PUT',
     headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify({raw,expectedRevision})});
   assert.deepEqual(await readWorkspace('scoreboard'),{revision:1,raw:JSON.stringify(board)});
   assert.match(await (await productionRequest('/')).text(),/app-health-owner-workspaces" content="production"/);
   assert.equal((await production.dispatchFetch(origin+workspacePath('scoreboard'))).status,401);
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify({...board,snapshot:{...syntheticSnapshot,projects:[]}}))).status,400);
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify({...board,undeclared:true}))).status,400);
   const malformedReading=structuredClone(board);malformedReading.snapshot.projects[0].scores.product.originalValue={unexpected:true};
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify(malformedReading))).status,400);
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify(board),0,{origin:'https://other.example'})).status,403);
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify(board))).status,200);
   assert.equal((await saveWorkspace('scoreboard',JSON.stringify(board))).status,200);
   assert.equal((await readWorkspace('scoreboard')).revision,1);
   const changedBoard=label=>JSON.stringify({...board,snapshot:{...board.snapshot,label},updatedAt:'2026-10-23T00:00:00.000Z'});
   const competingBoards=await Promise.all([saveWorkspace('scoreboard',changedBoard('Device one'),1),saveWorkspace('scoreboard',changedBoard('Device two'),1)]);
   assert.deepEqual(competingBoards.map(result=>result.status).sort(),[200,409]);
   assert.ok(['Device one','Device two'].includes(JSON.parse((await readWorkspace('scoreboard')).raw).snapshot.label));
   assert.equal((await readWorkspace('scoreboard')).revision,2);
   const largeProjects=structuredClone(board.snapshot.projects);
   for(const reading of Object.values(largeProjects[0].scores)) reading.evidence[0].note='x'.repeat(15_000);
   const largeBoard={...board,assessments:Array.from({length:97},(_,index)=>({id:`synthetic-assessment-${index}`,
     assessedAt:'2026-10-22',recordedAt:'2026-10-22T00:00:00.000Z',label:`Synthetic ${index}`,target:8.75,
     note:'Synthetic load fixture',projects:largeProjects}))};
   const largeRaw=JSON.stringify(largeBoard);
   assert.ok(Buffer.byteLength(largeRaw)>8_650_000);
   assert.equal((await saveWorkspace('scoreboard',largeRaw,2)).status,200);
   const largeRead=await readWorkspace('scoreboard');
   assert.equal(largeRead.revision,3);
   assert.equal(largeRead.raw.length,largeRaw.length);
   assert.equal((await saveWorkspace('app-store',JSON.stringify({...appStoreWorkspace,projects:[{id:'broken'}]}))).status,400);
   assert.equal((await saveWorkspace('app-store',JSON.stringify(appStoreWorkspace))).status,200);
   assert.deepEqual(JSON.parse((await readWorkspace('app-store')).raw),appStoreWorkspace);
   assert.equal((await readWorkspace('app-store')).revision,1);

   const refresh=family=>productionRequest('/v1/metric-runs',{method:'POST',headers:{origin,'content-type':'application/json'},
     body:JSON.stringify({family,scope:'project',projectId:'fixture'})});
   assert.equal((await refresh('usage')).status,503);
   assert.equal((await refresh('clarity')).status,202);
   const alarm=await production.dispatchFetch('http://localhost/__test',{method:'POST',
     body:JSON.stringify({name:productionId,method:'runAlarm'})});
   assert.equal(alarm.status,200);
   assert.equal((await (await productionRequest('/v1/projects/fixture/clarity')).json()).snapshot.metrics.sessions,9);
   assert.equal((await productionRequest('/v1/projects/fixture/brand-evidence/profile',{method:'PUT',
     headers:{origin,'content-type':'application/json'},body:JSON.stringify({brandName:'Production name'})})).status,200);
   const targets=await (await (await production.getR2Bucket('COLLECTOR_TARGETS')).get(`collectors/${productionId}/targets.json`)).json();
   assert.equal(targets.format,'app-health.production-targets.v1');
   assert.equal(targets.seedDigest,productionSeed.digest);
   assert.equal((await machineRequest(production,performanceTargetsPath,await githubToken('staging','GET',performanceTargetsPath))).status,401);
   const productionMachineTargets=await machineRequest(production,performanceTargetsPath,productionGet);
   assert.equal(productionMachineTargets.status,200);
   assert.deepEqual((await productionMachineTargets.json()).targets.performance,targets.targets.performance);
   const perfFeed={format:'app-health.production-observations.v1',stageId:productionId,seedDigest:productionSeed.digest,
     family:'performance',finishedAt:new Date().toISOString(),rows:[{...targets.targets.performance[0],observedAt:new Date(Date.now()-10_000).toISOString(),
       chromeVersion:'148.0.0.0',runnerImage:'ubuntu24-fixture',desktop:{score:97,lcp:1200,samples:5,lighthouseVersion:'13.0.0'},
       mobile:{score:90,lcp:2400,samples:5,lighthouseVersion:'13.0.0'}}]};
   const earlyPost=document=>machineRequest(production,performanceObservationsPath,productionPost,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
   const metadataWrite=async(action,value)=>production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({binding:'DASHBOARD',name:productionId,method:'test',args:[action,value]})});
   const mcpPath='/_internal/fleet-collectors/mcp-health/observations',mcpSha='c'.repeat(40);
   const mcpClaims={sub:'repo:sass-maker/saas-maker:environment:fleet-production-mcp-health',repository:'sass-maker/saas-maker',repository_id:'1167719851',environment:'fleet-production-mcp-health',workflow_ref:'sass-maker/saas-maker/.github/workflows/mcp-production-monitor.yml@refs/heads/main',run_id:'12345',run_attempt:'1',sha:mcpSha};
   const mcpToken=await githubToken('production','POST',mcpPath,mcpClaims);
   const mcpChecks=mcpConnections.flatMap(({plugin,required})=>required.map(id=>plugin==='starboard'&&id==='initialize'?{plugin,id,status:'failed',errorCode:'initialize_status_invalid'}:{plugin,id,status:'passed'})).sort((a,b)=>a.plugin.localeCompare(b.plugin)||a.id.localeCompare(b.id));
   const mcpReceipt={schemaVersion:1,checkedAt:new Date().toISOString(),runId:'12345',runAttempt:1,sourceRevision:mcpSha,
     checks:mcpChecks,summary:{passed:mcpChecks.length-1,failed:1,skipped:0,total:mcpChecks.length}};
   const postMcp=(body=mcpReceipt,assertion=mcpToken)=>machineRequest(production,mcpPath,assertion,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
   assert.equal((await postMcp(mcpReceipt,await githubToken('production','POST',mcpPath))).status,401);
   assert.equal((await postMcp({...mcpReceipt,sourceRevision:'d'.repeat(40)})).status,400);
   assert.deepEqual(await (await postMcp()).json(),{accepted:true,state:'accepted'});
   assert.deepEqual(await (await postMcp()).json(),{accepted:true,state:'unchanged'});
   assert.equal((await postMcp({...mcpReceipt,checks:mcpChecks.map(check=>check.status==='failed'?{...check,errorCode:'request_unavailable'}:check)})).status,409);
   assert.deepEqual((await (await metadataWrite('readMetadata','cloud:mcp-health')).json()).result.value,{seedDigest:productionSeed.digest,receipt:mcpReceipt});
   assert.equal((await production.dispatchFetch(origin+mcpPath,{method:'POST'})).status,401);
   const nativeAt=new Date(Date.now()-11*86400000).toISOString();
   assert.equal((await metadataWrite('metadata',{key:'evidence-refresh:psi:portfolio',value:{runId:'native-psi-success',scope:'portfolio',state:'succeeded',lastAttemptAt:nativeAt,lastSuccessAt:nativeAt,finishedAt:nativeAt,resultCount:1}})).status,200);
   const firstRetry={...perfFeed,attemptProjectId:perfFeed.rows[0].projectId,finishedAt:new Date(Date.now()-12*86400000).toISOString(),rows:[]};
   assert.equal((await earlyPost(firstRetry)).status,200);assert.equal((await productionSchedule()).status,204);
   const firstRetryRead=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(firstRetryRead.source.failure.code,'PRODUCTION_COLLECTION_INCOMPLETE');assert.equal(firstRetryRead.source.lastSuccessAt,null);
   const outOfWindowAt=new Date(Date.now()-11*86400000).toISOString(),outOfWindowObserved=new Date(Date.parse(outOfWindowAt)-6*3600000).toISOString();
   const unqualifiedFull={...perfFeed,finishedAt:outOfWindowAt,rows:[{...perfFeed.rows[0],observedAt:outOfWindowObserved}]};
   assert.equal((await earlyPost(unqualifiedFull)).status,200);assert.equal((await productionSchedule()).status,204);
   const unqualifiedRead=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(unqualifiedRead.source.state,'failed');assert.equal(unqualifiedRead.source.coverageObservedAt,null);
   // Rehearse a migrated count-only success before the first upgraded cron.
   // A selective failure must requalify that same legacy original and clear
   // the inherited, unmeasured success timestamp.
   assert.equal((await metadataWrite('metadata',{key:'evidence-refresh:psi:portfolio',value:{runId:`production-performance-${Date.parse(outOfWindowAt)}`,scope:'portfolio',state:'succeeded',lastAttemptAt:outOfWindowAt,lastSuccessAt:outOfWindowAt,finishedAt:outOfWindowAt,resultCount:1}})).status,200);
   for(const key of ['cloud:full-portfolio-attempt:performance','cloud:production-performance-coverage'])assert.equal((await metadataWrite('deleteMetadata',key)).status,200);
   const preUpgradeExchange=await production.getR2Bucket('COLLECTOR_EXCHANGE'),preUpgradeKey=`collectors/${productionId}/${productionSeed.digest}/performance.json`;
   const {fullAttempt:legacyFull,selectiveAttempts:legacySelective,completedCoverage:legacyCoverage,...countOnly}=await (await preUpgradeExchange.get(preUpgradeKey)).json();
   await preUpgradeExchange.put(preUpgradeKey,JSON.stringify(countOnly));
   const failedBeforeUpgrade={...perfFeed,attemptProjectId:perfFeed.rows[0].projectId,finishedAt:new Date(Date.parse(outOfWindowAt)+1800000).toISOString(),rows:[]};
   assert.equal((await earlyPost(failedBeforeUpgrade)).status,200);assert.equal((await productionSchedule()).status,204);
   const requalified=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(requalified.source.state,'failed');assert.equal(requalified.source.lastSuccessAt,null);
   const requalifiedOriginal=await (await metadataWrite('readMetadata','cloud:full-portfolio-attempt:performance')).json();
   assert.equal(requalifiedOriginal.result.value.state,'failed');assert.equal(requalifiedOriginal.result.value.lastSuccessAt,null);
   const repairAt=new Date(Date.parse(outOfWindowAt)+3600000).toISOString(),repair={...perfFeed,attemptProjectId:perfFeed.rows[0].projectId,finishedAt:repairAt,rows:[{...perfFeed.rows[0],observedAt:repairAt}]};
   assert.equal((await earlyPost(repair)).status,200);assert.equal((await productionSchedule()).status,204);
   const repairedRead=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(repairedRead.source.state,'stale');assert.equal(repairedRead.source.coverageObservedAt,repairAt);
   const expiredAt=new Date(Date.now()-10*86400000).toISOString(),expiredFull={...perfFeed,finishedAt:expiredAt,rows:[{...perfFeed.rows[0],observedAt:expiredAt}]};
   assert.equal((await earlyPost(expiredFull)).status,200);assert.equal((await productionSchedule()).status,204);
   const oldExchange=await production.getR2Bucket('COLLECTOR_EXCHANGE'),oldFeedKey=`collectors/${productionId}/${productionSeed.digest}/performance.json`;
   const oldPublished=await (await oldExchange.get(oldFeedKey)).json();
   const {fullAttempt:oldFull,selectiveAttempts:oldSelective,completedCoverage:oldCoverage,...legacyPublished}=oldPublished;
   await oldExchange.put(oldFeedKey,JSON.stringify(legacyPublished));
   assert.equal((await metadataWrite('deleteMetadata','cloud:production-performance-coverage')).status,200);
   assert.equal((await productionSchedule()).status,204);
   const restoredCoverage=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(restoredCoverage.source.coverageObservedAt,expiredAt);
   const lateAt=new Date(Date.now()-60_000).toISOString(),lateRetry={...perfFeed,attemptProjectId:perfFeed.rows[0].projectId,finishedAt:lateAt,rows:[{...perfFeed.rows[0],observedAt:lateAt}]};
   assert.equal((await earlyPost(lateRetry)).status,200);assert.equal((await productionSchedule()).status,204);
   const lateRead=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(lateRead.source.state,'stale');assert.equal(lateRead.source.coverageObservedAt,expiredAt);
   const lateStatus=await (await productionRequest('/v1/evidence-status')).json();
   assert.equal(lateStatus.sources.psi.state,'stale');
   assert.equal((await machineRequest(production,performanceObservationsPath,productionPost,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(perfFeed)})).status,200);
   assert.equal((await productionSchedule()).status,204);
   assert.equal((await (await productionRequest('/v1/outcomes/performance')).json()).rows[0].psi.value,97);
   const failedPerf={...perfFeed,finishedAt:new Date(Date.parse(perfFeed.finishedAt)+10).toISOString(),rows:[]};
   assert.equal((await machineRequest(production,performanceObservationsPath,productionPost,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(failedPerf)})).status,200);
   assert.equal((await productionSchedule()).status,204);
   const failedPerfRead=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(failedPerfRead.source.failure.code,'PRODUCTION_COLLECTION_INCOMPLETE');
   assert.equal(failedPerfRead.rows[0].psi.value,97);
   const exchange=await production.getR2Bucket('COLLECTOR_EXCHANGE');
   const selectiveAt=new Date(Date.parse(failedPerf.finishedAt)+1000).toISOString();
   const selective={...perfFeed,attemptProjectId:targets.targets.performance[0].projectId,finishedAt:selectiveAt,rows:[{...perfFeed.rows[0],observedAt:selectiveAt,desktop:{...perfFeed.rows[0].desktop,score:98}}]};
   const postPerformance=document=>machineRequest(production,performanceObservationsPath,productionPost,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
   assert.equal((await postPerformance({...selective,attemptProjectId:'unknown'})).status,400);
   assert.equal((await postPerformance({...selective,fullAttempt:{finishedAt:selectiveAt,resultCount:1,attemptDigest:'a'.repeat(64)}})).status,400);
   const failedRetry={...selective,rows:[],finishedAt:new Date(Date.parse(failedPerf.finishedAt)+500).toISOString()};
   assert.equal((await postPerformance(failedRetry)).status,200);
   assert.equal((await productionSchedule()).status,204);
   const stillFailed=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(stillFailed.source.failure.code,'PRODUCTION_COLLECTION_INCOMPLETE');
   assert.match(stillFailed.source.failure.message,/Selective retry returned 0 of 1/);
   assert.equal(stillFailed.rows[0].psi.value,97);
   assert.equal((await postPerformance(selective)).status,200);
   const published=await (await exchange.get(`collectors/${productionId}/${productionSeed.digest}/performance.json`)).json();
   assert.equal(published.attemptCount,1);assert.equal(published.attemptProjectId,selective.attemptProjectId);
   assert.equal(published.fullAttempt.resultCount,0);assert.equal(published.fullAttempt.finishedAt,failedPerf.finishedAt);
   assert.equal((await productionSchedule()).status,204);
   const recovered=await (await productionRequest('/v1/outcomes/performance')).json();
   assert.equal(recovered.source.state,'fresh');assert.equal(recovered.rows[0].psi.value,98);
   const metadata=async key=>{const response=await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({binding:'DASHBOARD',name:productionId,method:'test',args:['readMetadata',key]})});assert.equal(response.status,200);return (await response.json()).result.value;};
   const original=await metadata('cloud:full-portfolio-attempt:performance');
   assert.equal(original.state,'failed');assert.equal(original.resultCount,0);assert.equal(original.finishedAt,failedPerf.finishedAt);
   const projectReceipt=await metadata(`evidence-refresh:psi:${selective.attemptProjectId}`);
   assert.equal(projectReceipt.state,'succeeded');assert.equal(projectReceipt.resultCount,1);
   const portfolioReceipt=await metadata('evidence-refresh:psi:portfolio');
   assert.equal(portfolioReceipt.state,'succeeded');assert.equal(portfolioReceipt.resultCount,1);assert.match(portfolioReceipt.label,/Recovered 1\/1/);
   // Publishing a new full attempt and immediate selective retry before cron
   // import must retain the new original full-attempt failure as well.
   const unseenFull={...failedPerf,finishedAt:new Date(Date.parse(selectiveAt)+1000).toISOString()};
   const unseenAt=new Date(Date.parse(selectiveAt)+2000).toISOString();
   const unseenRetry={...selective,finishedAt:unseenAt,rows:[{...selective.rows[0],observedAt:unseenAt}]};
   assert.equal((await postPerformance(unseenFull)).status,200);
   assert.equal((await postPerformance(unseenRetry)).status,200);
   assert.equal((await productionSchedule()).status,204);
   assert.equal((await metadata('cloud:full-portfolio-attempt:performance')).finishedAt,unseenFull.finishedAt);
   assert.equal((await metadata('evidence-refresh:psi:portfolio')).state,'succeeded');
   const nextAt=offset=>new Date(Date.parse(unseenAt)+offset).toISOString();
   const missedFull={...failedPerf,finishedAt:nextAt(1000)};
   const missedSuccess={...selective,finishedAt:nextAt(2000),rows:[{...selective.rows[0],observedAt:nextAt(2000)}]};
   const missedFailure={...failedRetry,finishedAt:nextAt(3000)};
   const followingFull={...failedPerf,finishedAt:nextAt(4000)};
   for(const document of [missedFull,missedSuccess,missedFailure,followingFull])assert.equal((await postPerformance(document)).status,200);
   assert.equal((await productionSchedule()).status,204);
   const latestPortfolio=await metadata('evidence-refresh:psi:portfolio');
   assert.equal(latestPortfolio.state,'failed');assert.equal(latestPortfolio.lastSuccessAt,missedSuccess.finishedAt);
   const latestProject=await metadata(`evidence-refresh:psi:${selective.attemptProjectId}`);
   assert.equal(latestProject.state,'failed');assert.equal(latestProject.lastSuccessAt,missedSuccess.finishedAt);
   assert.equal((await metadata('cloud:production-performance-coverage')).completedAt,missedSuccess.finishedAt);


   const feedKey=`collectors/${productionId}/${productionSeed.digest}/domains.json`;
   const observation={format:'app-health.production-observations.v1',stageId:productionId,seedDigest:productionSeed.digest,
     family:'domains',finishedAt:new Date().toISOString(),rows:[{domain:'fixture.example',rating:0,observedAt:new Date(Date.now()-60_000).toISOString()}]};
   const rating=async()=>(await (await productionRequest('/v1/outcomes/domains')).json()).rows[0].signal.value;
   await exchange.put(feedKey,JSON.stringify({...observation,format:'app-health.staging-observations.v1'}));
   assert.equal((await productionSchedule()).status,204);
   assert.equal(await rating(),30);
   await exchange.put(feedKey,JSON.stringify({...observation,stageId:'staging-fixture'}));
   assert.equal((await productionSchedule()).status,204);
   assert.equal(await rating(),30);
   await exchange.put(feedKey,JSON.stringify(observation));
   assert.equal((await productionSchedule()).status,204);
   assert.equal(await rating(),0);
   const dailyPath=(family,op)=>`/_internal/fleet-collectors/${family}/${op}`;
   for(const family of ['domains','search']){
     const dailyWorkflow={workflow_ref:`sass-maker/app-health/.github/workflows/${family==='domains'?'fleet-production-domain-rating.yml':'fleet-production-search-console.yml'}@refs/heads/main`};
     const getPath=dailyPath(family,'targets'),postPath=dailyPath(family,'observations');
     assert.equal((await machineRequest(production,getPath,await githubToken('production','GET',getPath))).status,401);
     const getToken=await githubToken('production','GET',getPath,dailyWorkflow),postToken=await githubToken('production','POST',postPath,dailyWorkflow);
     const response=await machineRequest(production,getPath,getToken);assert.equal(response.status,200);
     const dailyTargets=(await response.json()).targets;
     for(const other of ['domains','search','performance'])assert.deepEqual(dailyTargets[other],other===family?targets.targets[family]:[]);
     const observedAt=new Date().toISOString();
     const row=family==='domains'?{...dailyTargets.domains[0],rating:52,observedAt}:{...dailyTargets.search[0],property:'sc-domain:fixture.example',observedAt,
       impressions:12,clicks:0,ctr:0,position:null,period:reportingPeriod(observedAt)};
     const dailyFeed={format:'app-health.production-observations.v1',stageId:productionId,seedDigest:productionSeed.digest,family,finishedAt:observedAt,rows:[row]};
     const post=(assertion,document)=>machineRequest(production,postPath,assertion,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
     assert.equal((await post(getToken,dailyFeed)).status,401);
     assert.equal((await post(postToken,{...dailyFeed,family:'performance'})).status,400);
     assert.equal((await post(postToken,dailyFeed)).status,200);
   }
   assert.equal((await productionSchedule()).status,204);
   assert.equal(await rating(),52);
   assert.equal((await (await productionRequest('/v1/outcomes/search')).json()).rows[0].impressions.value,12);
   const seoPath='/_internal/fleet-collectors/seo-audit/targets',seoPostPath='/_internal/fleet-collectors/seo-audit/observations';
   const seoWorkflow={workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-seo-audit.yml@refs/heads/main'};
   assert.equal((await machineRequest(production,seoPath,await githubToken('production','GET',seoPath))).status,401);
   const seoTargets=await (await machineRequest(production,seoPath,await githubToken('production','GET',seoPath,seoWorkflow))).json();
   assert.deepEqual(seoTargets.targets,{'domains':[],'search':[],'performance':[],'seo-audit':targets.targets['seo-audit'],'sitemap-inventory':[]});
   const observedSeoAt=new Date().toISOString();
   const seoFeed={format:'app-health.production-observations.v1',stageId:productionId,seedDigest:productionSeed.digest,family:'seo-audit',finishedAt:observedSeoAt,
     rows:[{...seoTargets.targets['seo-audit'][0],observedAt:observedSeoAt,pass:12,fail:1,warn:2,reachable:true,failedChecks:['canonical'],warningChecks:['title','word-count']}]};
   const seoToken=await githubToken('production','POST',seoPostPath,seoWorkflow);
   const seoPost=document=>machineRequest(production,seoPostPath,seoToken,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
   assert.equal((await seoPost({...seoFeed,rows:[{...seoFeed.rows[0],url:'https://other.example/'}]})).status,400);
   assert.equal((await seoPost({...seoFeed,rows:[{...seoFeed.rows[0],failedChecks:['x','y']}]})).status,400);
   assert.equal((await seoPost({...seoFeed,rows:[{...seoFeed.rows[0],failedChecks:[]}]})).status,400);
   assert.equal((await seoPost({...seoFeed,rows:[{...seoFeed.rows[0],failedChecks:['fetch']}]})).status,400);
   assert.equal((await seoPost(seoFeed)).status,200);
   assert.equal((await productionSchedule()).status,204);
   const seoRow=(await (await productionRequest('/v1/outcomes/seo-audit')).json()).rows[0];
   assert.equal(seoRow.pass.value,12);assert.equal(seoRow.fail.value,1);assert.deepEqual(seoRow.failedChecks,['canonical']);

   const seededInventoryResult=await (await productionRequest('/v1/outcomes/search')).json();
   assert.equal(seededInventoryResult.inventorySource.lastSuccessAt,observedAt);assert.equal(seededInventoryResult.inventorySource.state,'stale');
   const inventoryBase='/_internal/fleet-collectors/sitemap-inventory';
   const inventoryWorkflow={workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-sitemap-inventory.yml@refs/heads/main'};
   const inventoryTargets=await (await machineRequest(production,inventoryBase+'/targets',await githubToken('production','GET',inventoryBase+'/targets',inventoryWorkflow))).json();
   assert.deepEqual(inventoryTargets.targets['sitemap-inventory'],[{projectId:'fixture',surfaceUrl:'https://fixture.example/'}]);
   const inventoryPost=async(operation,document,workflow=inventoryWorkflow)=>machineRequest(production,inventoryBase+'/'+operation,await githubToken('production','POST',inventoryBase+'/'+operation,workflow),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(document)});
   const inventoryDocument={format:'app-health.sitemap-inventory.v1',ownerStoreId:productionId,seedDigest:productionSeed.digest,projectId:'fixture',surfaceUrl:'https://fixture.example/',observedAt:new Date().toISOString(),complete:true,urls:['https://fixture.example/','https://fixture.example/article/'],sitemaps:['https://fixture.example/sitemap.xml']};
   inventoryDocument.fingerprint=snapshotDigest(inventoryDocument.urls);
   assert.equal((await inventoryPost('artifacts',inventoryDocument,seoWorkflow)).status,401);
   assert.equal((await inventoryPost('artifacts',{...inventoryDocument,urls:['https://other.example/']})).status,400);
   const acceptedArtifact=await inventoryPost('artifacts',inventoryDocument);
   assert.equal(acceptedArtifact.status,200);
   const {digest:artifactDigest}=await acceptedArtifact.json();
   const repeatArtifact=await inventoryPost('artifacts',{...inventoryDocument,observedAt:new Date(Date.now()+1000).toISOString()});
   assert.equal(repeatArtifact.status,200);assert.equal((await repeatArtifact.json()).digest,artifactDigest);
   const inventoryRow={projectId:'fixture',surfaceUrl:inventoryDocument.surfaceUrl,observedAt:inventoryDocument.observedAt,complete:true,fingerprint:inventoryDocument.fingerprint,artifactDigest,total:2,sitemapCount:1};
   const inventoryFeed={format:'app-health.production-observations.v1',stageId:productionId,seedDigest:productionSeed.digest,family:'sitemap-inventory',finishedAt:new Date(Date.now()+2000).toISOString(),rows:[inventoryRow]};
   assert.ok((await inventoryPost('observations',{...inventoryFeed,rows:[{...inventoryRow,artifactDigest:'0'.repeat(64)}]})).status>=400);
   assert.equal((await inventoryPost('observations',inventoryFeed)).status,200);
   assert.equal((await productionSchedule()).status,204);
   const inventoryResult=await (await productionRequest('/v1/outcomes/search')).json();
   const inventoryCoverage=inventoryResult.indexCoverage[0].indexCoverage;
   assert.equal(inventoryCoverage.total,5);assert.equal(inventoryCoverage.googleReport.totalKnownCount,5);
   assert.equal(inventoryCoverage.hostedInventory.total,2);assert.equal(inventoryResult.inventorySource.state,'fresh');
   const readiness=(await (await productionRequest('/v1/readiness')).json()).projects.find(row=>row.id==='fixture');
   const inspection=readiness.evidence.find(row=>row.id.startsWith('indexCoverage:inventory:'));
   assert.equal(inspection.measurement.state,'retained');assert.equal(inspection.context.denominator,5);assert.match(inspection.label,/Historical/);
   assert.ok(await (await production.getR2Bucket('EVIDENCE')).head(inventoryArtifactKey(productionId,productionSeed.digest,artifactDigest)));
   const followupBase='/_internal/fleet-collectors/index-followups',followupWorkflow={workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-search-console.yml@refs/heads/main',run_id:'123456',run_attempt:'1'};
   const followupPost=async(action,input={},claims=followupWorkflow)=>machineRequest(production,followupBase+'/'+action,await githubToken('production','POST',followupBase+'/'+action,claims),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
   const cohort={id:'fixture-followup',projectId:'fixture',sourceRevision:'b'.repeat(40),urls:inventoryDocument.urls};
   assert.equal((await productionRequest('/v1/index-followups',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({...cohort,urls:['https://foreign.example/']})})).status,400);
   const enrolled=await productionRequest('/v1/index-followups',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(cohort)});assert.equal(enrolled.status,202);const createdCohort=await enrolled.json();assert.equal(createdCohort.baselineStatus,'pending');assert.equal(createdCohort.created,true);
   assert.equal((await followupPost('due',{},seoWorkflow)).status,401);assert.equal((await followupPost('due',{}, {...followupWorkflow,run_id:false})).status,401);
   assert.deepEqual(await (await followupPost('due')).json(),{due:true});assert.equal((await followupPost('admit-surface')).status,200);
   for(const url of inventoryDocument.urls){const reservation=(await(await followupPost('reserve')).json()).reservation;assert.equal(reservation.url,url);assert.equal((await followupPost('observations',{reservationId:reservation.id,result:{inspectedUrl:url,state:'indexed',verdict:'PASS'}})).status,200);}
   assert.deepEqual(await (await followupPost('due')).json(),{due:false});
   const enrolledSummary=(await(await productionRequest('/v1/index-followups')).json()).cohorts[0];assert.equal(enrolledSummary.baselineIndexed,2);assert.equal(enrolledSummary.rounds.length,2);
   const existingCohort=await productionRequest('/v1/index-followups',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(cohort)});assert.equal(existingCohort.status,200);const existingCohortResult=await existingCohort.json();assert.equal(existingCohortResult.created,false);assert.equal(existingCohortResult.baselineStatus,'complete');
   const updatedIndex=(await(await productionRequest('/v1/outcomes/search')).json()).indexCoverage[0].indexCoverage;assert.equal(updatedIndex.googleReport.totalKnownCount,5);assert.ok(updatedIndex.followups.some(row=>row.id===cohort.id));


   const uiGetPath='/_internal/fleet-collectors/ui-source/targets',uiPostPath='/_internal/fleet-collectors/ui-source/observations';
   const uiClaims={workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-ui-source.yml@refs/heads/main',sha:'7'.repeat(40)};
   const uiGet=await githubToken('production','GET',uiGetPath,uiClaims),uiPost=await githubToken('production','POST',uiPostPath,uiClaims);
   assert.equal((await machineRequest(production,uiGetPath,await githubToken('production','GET',uiGetPath))).status,401);
   assert.equal((await machineRequest(production,uiGetPath,uiGet)).status,503);
   const uiTargets=await production.getR2Bucket('COLLECTOR_TARGETS');
   await uiTargets.put(uiSourceManifestKey(productionId,productionSeed.digest,uiManifestDigest),JSON.stringify(uiManifest));
   assert.deepEqual(await (await machineRequest(production,uiGetPath,uiGet)).json(),uiManifest);
   assert.equal((await production.dispatchFetch(origin+uiGetPath)).status,401);
   const uiAt=new Date(Date.now()-2000).toISOString();
   const uiRow={projectId:'fixture',observedAt:uiAt,status:'source-estimate',revision:'8'.repeat(40),scannedFiles:2,omittedFiles:0,documents:0,shared:1,eligible:2,surfaces:[{kind:'web',shared:1,eligible:2,files:2,tokenFiles:1,sharedBlocks:0}]};
   const uiBatch={format:uiSourceBatchFormat,stageId:productionId,seedDigest:productionSeed.digest,manifestDigest:uiManifestDigest,finishedAt:uiAt,sourceRevision:uiClaims.sha,rows:[uiRow],pageAudit:null};
   const sendUi=(batch,token=uiPost)=>machineRequest(production,uiPostPath,token,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(batch)});
   assert.equal((await sendUi({...uiBatch,sourceRevision:'6'.repeat(40)})).status,400);
   assert.equal((await sendUi({...uiBatch,rows:[{...uiRow,projectId:'foreign'}]})).status,400);
   assert.equal((await sendUi(uiBatch)).status,200);
   assert.equal((await sendUi(uiBatch)).status,200);
   assert.equal((await productionSchedule()).status,204);
   const liveUi=await (await productionRequest('/v1/ui-library')).json();
   assert.equal(liveUi.hostedSource.resultCount,1);assert.equal(liveUi.projects[0].coverage.percent,50);
   const liveUiReadiness=await (await productionRequest('/v1/readiness')).json();
   assert.equal(liveUiReadiness.projects.find(row=>row.id==='fixture').uiLibrary.percent,50);
   // The private exchange may be removed or damaged independently of the DO.
   const uiExchange=await production.getR2Bucket('COLLECTOR_EXCHANGE');
   await uiExchange.delete(`collectors/${productionId}/${productionSeed.digest}/ui-source-${uiManifestDigest}.json`);
   const failedAt=new Date().toISOString();
   assert.equal((await sendUi({...uiBatch,finishedAt:failedAt,rows:[{projectId:'fixture',observedAt:failedAt,status:'unavailable',reason:'public-source-unavailable'}]})).status,200);
   assert.equal((await productionSchedule()).status,204);
   const failedUi=await (await productionRequest('/v1/ui-library')).json();
   assert.equal(failedUi.hostedSource.resultCount,0);assert.equal(failedUi.projects[0].coverage.percent,50);assert.equal(failedUi.projects[0].coverage.stale,true);assert.equal(failedUi.projects[0].coverage.observedAt,uiAt);
   assert.equal((await sendUi(uiBatch)).status,409);

   await restart(activeBindings);
   assert.equal((await productionSchedule()).status,204);
   assert.equal((await readWorkspace('scoreboard')).revision,3);
   assert.equal((await readWorkspace('app-store')).revision,1);
   assert.equal(await rating(),52);
   assert.equal((await (await productionRequest('/v1/projects/fixture/brand-evidence')).json()).profile.brandName,'Production name');
   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_SEED_DIGEST:'0'.repeat(64)});
   assert.equal((await namedMcp(rpcMessage('tools/list'))).status,503);
   assert.equal((await namedMcp(rpcMessage('tools/call',{name:'list_project_readiness'}))).status,503);
   await restart(activeBindings);assert.equal((await namedMcp(rpcMessage('tools/list'))).status,200);
   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST:''});
   assert.equal((await productionRequest('/v1/geo-observatory?date='+geoDate)).status,200);
   const disabledGeo=(await(await productionRequest('/v1/outcomes/geo-awareness')).json());assert.equal(disabledGeo.source.rootBatch.state,'historical');assert.equal(disabledGeo.rows[0].status,'retained');
   assert.equal((await geoPost()).status,200);
   await restart(activeBindings);

   {
   // An independent-index collection qualifies the entire fixed policy in the
   // real Worker, including partial cells and a separate immutable evidence path.
   const geoProviderProjects=Array.from({length:11},(_,index)=>({...project,id:`geo-fixture-${index}`,name:`Geo Fixture ${index}`,domains:[`geo-fixture-${index}.example.net`],repositoryUrl:null}));
   const providerPolicy={...geoPolicy,roots:geoProviderProjects.map(item=>({projectId:item.id,rootDomain:item.domains[0],queries:['brand','exact-domain','category','problem'].map(kind=>({id:`${item.id}-${kind}`,kind,text:`${item.name} ${kind}`}))}))};
   const providerDigest=snapshotDigest(providerPolicy);
   const providerBucket=await production.getR2Bucket('EVIDENCE');
   const runtimeBeforeProvider=(await(await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:productionId,method:'runtime'})})).json()).result;
   const currentCatalog=await(await providerBucket.get(`evidence/catalog/${runtimeBeforeProvider.catalog.digest}.json`)).json();
   const providerCatalog=await writeEvidence(providerBucket,{...currentCatalog,payload:{...currentCatalog.payload,projects:[...currentCatalog.payload.projects,...geoProviderProjects]}});
   await providerBucket.put(`geo-policy/${productionId}/${productionSeed.digest}/${providerDigest}.json`,JSON.stringify(providerPolicy));
   assert.equal((await production.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({name:productionId,method:'test',args:['metadata',{key:'cloud:runtime',value:{...runtimeBeforeProvider,catalog:providerCatalog}}]})})).status,200);
   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST:providerDigest,SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS:'1'});
   const geoTargetsPath='/_internal/fleet-collectors/geo/targets',geoPostPath='/_internal/fleet-collectors/geo/observations';
   const geoClaims={workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-geo.yml@refs/heads/main',run_id:'987',run_attempt:'1'};
   assert.equal((await machineRequest(production,geoTargetsPath,await githubToken('production','GET',geoTargetsPath))).status,401);
   assert.equal((await machineRequest(production,geoTargetsPath,await githubToken('staging','GET',geoTargetsPath,geoClaims))).status,401);
   assert.equal((await production.dispatchFetch(origin+'/api/dashboard/v1/geo-observatory/provider')).status,401);
   const providerToken=await githubToken('production','GET',geoTargetsPath,geoClaims),admitted=await machineRequest(production,geoTargetsPath,providerToken);
   assert.equal(admitted.status,200);const targets=await admitted.json();assert.equal(targets.targets.length,44);assert.equal(targets.admitted,true);assert.equal(targets.policyDigest,providerDigest);
   const repeated=await machineRequest(production,geoTargetsPath,await githubToken('production','GET',geoTargetsPath,{...geoClaims,run_attempt:'2'}));
   assert.equal(repeated.status,200);assert.equal((await repeated.json()).admitted,false);
   const providerBatch={format:'app-health.geo-freeserp-batch.v1',source:'freeserp-global',ownerStoreId:productionId,seedDigest:productionSeed.digest,policyDigest:providerDigest,date:targets.date,runId:targets.runId,
     observations:targets.targets.map((target,index)=>({product:target.product,qid:target.qid,query:target.query,observedAt:targets.admittedAt,attempts:index===0?2:1,class:index===0?null:'A',reason:index===0?'insufficient-results':null,results:Array.from({length:index===0?1:2},(_,rank)=>({rank:rank+1,url:`https://${target.rootDomain}/${rank}`,plausible:true,queryRedacted:false,captureAt:new Date(Date.parse(targets.admittedAt)-105*86400000).toISOString(),captureDigest:'sha256:'+'a'.repeat(64)}))}))};
   const providerPostToken=await githubToken('production','POST',geoPostPath,geoClaims);
   const postProvider=(body,assertion=providerPostToken)=>machineRequest(production,geoPostPath,assertion,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
   assert.equal((await postProvider(providerBatch,providerToken)).status,401);
   assert.equal((await postProvider({...providerBatch,observations:providerBatch.observations.slice(1)})).status,400);
   const providerAccepted=await postProvider(providerBatch);assert.equal(providerAccepted.status,200);
   const providerReceipt=await providerAccepted.json();assert.equal(providerReceipt.observations,43);assert.equal(providerReceipt.medianCaptureAgeDays,105);
   assert.equal((await(await postProvider(providerBatch)).json()).created,false);
   const providerConflict=structuredClone(providerBatch);providerConflict.observations[0].results[0].url+='change';
   assert.equal((await postProvider(providerConflict)).status,409);
   const providerRead=await(await productionRequest('/v1/geo-observatory/provider?date='+targets.date)).json();
   assert.equal(snapshotDigest(providerRead),providerReceipt.digest);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory?date='+geoDate)).json()),geoReceipt.digest);
   const providerOutcome=await(await productionRequest('/v1/outcomes/geo-awareness')).json();
   assert.equal(providerOutcome.source.rootBatch.source,'freeserp-global');assert.equal(providerOutcome.source.rootBatch.state,'partial');
   assert.equal(providerOutcome.rows.find(row=>row.projectId===geoProviderProjects[0].id).topThree.value,null);
   const partialGeoStatus=(await(await productionRequest('/v1/evidence-status')).json()).sources.geo;
   assert.equal(partialGeoStatus.state,'fresh');assert.equal(partialGeoStatus.refreshState,'partial');assert.equal(partialGeoStatus.resultCount,43);
   assert.deepEqual(partialGeoStatus.geoCoverage,{expected:44,observed:43,complete:false});

   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST:providerDigest,SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS:'1',SITE_HEALTH_PRODUCTION_GEO_PROVIDER:'tavily-search'});
   const pending=await(await productionRequest('/v1/outcomes/geo-awareness')).json();
   assert.equal(pending.source.rootBatch.source,'tavily-search');assert.equal(pending.source.rootBatch.state,'pending');assert.equal(pending.source.rootBatch.date,null);assert.equal(pending.source.rootBatch.observations,0);assert.equal(pending.source.rootBatch.priorIndependentBatch.source,'freeserp-global');
   assert.equal(pending.source.state,'unavailable');assert.equal(pending.source.resultCount,0);
   assert.ok(pending.rows.filter(row=>row.hostedImport?.source==='tavily-search').every(row=>row.status==='unavailable'&&row.coverage.observed===0&&row.topThree.value===null&&row.retainedProviderGeo.hostedImport.source==='freeserp-global'));
   const tavilyClaims={...geoClaims,run_id:'988'},tavilyToken=await githubToken('production','GET',geoTargetsPath,tavilyClaims);
   const tavilyAdmission=await machineRequest(production,geoTargetsPath,tavilyToken);assert.equal(tavilyAdmission.status,200);
   const tavilyTargets=await tavilyAdmission.json();assert.equal(tavilyTargets.source,'tavily-search');assert.equal(tavilyTargets.targets.length,44);assert.equal(tavilyTargets.admitted,true);
   assert.equal((await(await productionRequest('/v1/outcomes/geo-awareness')).json()).source.rootBatch.state,'pending');
   const tavilyBatch={...providerBatch,format:'app-health.geo-tavily-batch.v1',source:'tavily-search',date:tavilyTargets.date,runId:tavilyTargets.runId,
     observations:tavilyTargets.targets.map(target=>({product:target.product,qid:target.qid,query:target.query,observedAt:tavilyTargets.admittedAt,attempts:1,class:'A',reason:null,responseDigest:'c'.repeat(64),results:[0,1].map(rank=>({rank:rank+1,url:`https://${target.rootDomain}/${rank}`,plausible:true,queryRedacted:false,score:.9}))}))};
   const tavilyPost=await githubToken('production','POST',geoPostPath,tavilyClaims);
   assert.equal((await postProvider(providerBatch,tavilyPost)).status,409);
   for(const path of ['/knowledge/company/fixture','/%6Bnowledge/company/fixture']){
     const syntheticTavily=structuredClone(tavilyBatch);syntheticTavily.observations[0].results[0].url='https://tavily.com'+path;
     assert.equal((await postProvider(syntheticTavily,tavilyPost)).status,400);
   }
   const tavilyAccepted=await postProvider(tavilyBatch,tavilyPost);assert.equal(tavilyAccepted.status,200);const tavilyReceipt=await tavilyAccepted.json();assert.equal(tavilyReceipt.observations,44);assert.equal(tavilyReceipt.medianCaptureAgeDays,null);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory/provider?date='+targets.date)).json()),providerReceipt.digest);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory/provider?source=tavily-search&date='+tavilyTargets.date)).json()),tavilyReceipt.digest);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory?date='+geoDate)).json()),geoReceipt.digest);
   const tavilyOutcome=await(await productionRequest('/v1/outcomes/geo-awareness')).json();assert.equal(tavilyOutcome.source.rootBatch.source,'tavily-search');assert.equal(tavilyOutcome.source.rootBatch.priorIndependentBatch.source,'freeserp-global');assert.equal(tavilyOutcome.source.rootBatch.state,'fresh');
   const completeGeoStatus=(await(await productionRequest('/v1/evidence-status')).json()).sources.geo;
   assert.equal(completeGeoStatus.state,'fresh');assert.equal(completeGeoStatus.refreshState,'idle');assert.equal(completeGeoStatus.resultCount,44);
   assert.deepEqual(completeGeoStatus.geoCoverage,{expected:44,observed:44,complete:true});
   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST:providerDigest,SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS:'1',SITE_HEALTH_PRODUCTION_GEO_PROVIDER:'unknown-provider'});
   assert.equal((await productionRequest('/v1/outcomes/ai-awareness')).status,200);
   const invalid=await(await productionRequest('/v1/outcomes/geo-awareness')).json();assert.equal(invalid.source.rootBatch.source,'provider-config-unavailable');assert.equal(invalid.source.rootBatch.state,'unavailable');assert.equal(invalid.source.rootBatch.observations,0);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory/provider?date='+targets.date)).json()),providerReceipt.digest);
   assert.equal(snapshotDigest(await(await productionRequest('/v1/geo-observatory/provider?source=tavily-search&date='+tavilyTargets.date)).json()),tavilyReceipt.digest);


   }
   await restart({...activeBindings,SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'0'.repeat(64)});
   assert.equal((await namedMcp(rpcMessage('tools/list'))).status,503);
   assert.equal((await namedMcp(rpcMessage('tools/call',{name:'list_project_readiness'}))).status,503);
   assert.equal((await productionWrite()).status,503);
   assert.equal((await productionRequest(workspacePath('scoreboard'))).status,503);
 } finally {await production.dispose();}
});
