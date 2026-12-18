import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { evidenceReference,writeEvidence } from '../cloudflare/evidence.mjs';
import { approvedBrandWebsite } from '../cloudflare/brand-http.mjs';
const packageRoot=fileURLToPath(new URL('../../../',import.meta.url));
const project={id:'fixture',name:'Example Product',websiteUrl:'https://brand.example/product',domains:['brand.example'],lifecycle:{status:'active'}};
const archived={id:'archived',name:'Archived',websiteUrl:'https://archived.example/',domains:['archived.example'],lifecycle:{status:'archived'}};
const projects=[project,archived],profile={brandName:'Example Product',brandUrl:project.websiteUrl,schedule:'weekly',provider:{mode:'free-ai'},keywords:[],aliases:[],communities:[]};
const path='/v1/projects/fixture/brand-evidence';
const origin='https://dashboard.fixture.example';
const evidence={schema:'site-health.cloud-evidence.v1',family:'catalog',source:'synthetic fixture',observedAt:'2026-10-01T00:00:00.000Z',provenance:'source-observation',payload:{projects,collections:[]}};
const binding={OWNER_STORE_ID:'production-brand-fixture',SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PRODUCTION_SEED_DIGEST:'a'.repeat(64),SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'b'.repeat(64),SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS:'1',TEST_CATALOG_REF:evidenceReference(evidence),TEST_PROJECTS:projects};

test('approved website hosts and owned path scopes exclude redirects, aliases outside the catalog and foreign paths',()=>{
 assert.equal(approvedBrandWebsite('https://brand.example/product/details',project).pathname,'/product/details');
 for(const url of ['https://brand.example/other','https://brand.example/productx','https://brand.example/product%2f..%2fother','https://brand.example/product?private=value','https://other.example/product','https://user@brand.example/product','https://brand.example:444/product','http://brand.example/product'])assert.throws(()=>approvedBrandWebsite(url,project));
});
test('actual Workerd brand routes and durable schedule retain evidence on public source failure, opt-out and interrupted runs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'app-health-brand-hosted-')),bundle=join(root,'worker.mjs');
 await build({absWorkingDir:packageRoot,entryPoints:['apps/backend/test/fixtures/cloudflare/brand-worker.mjs'],bundle:true,format:'esm',platform:'neutral',target:'es2024',outfile:bundle,external:['cloudflare:workers','node:*'],loader:{'.sql':'text'},conditions:['workerd','worker','browser']});
 let hits=0,reddit=0,website=0,redirectWebsite=false,blockedRelease,blockedAdmit,blockNext=false;
 const options={modules:true,modulesRoot:root,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],durableObjects:{DASHBOARD:{className:'DashboardState',useSQLite:true},BRAND:{className:'BrandState',useSQLite:true}},durableObjectsPersist:join(root,'objects'),r2Buckets:['EVIDENCE'],r2Persist:join(root,'evidence'),bindings:binding,outboundService:async request=>{
   const url=new URL(request.url);assert.equal(request.method,'GET');
   if(url.hostname==='hn.algolia.com'){
     hits++;if(blockNext){blockNext=false;blockedAdmit();await new Promise(resolve=>{blockedRelease=resolve;});}
     return Response.json({hits:[{objectID:'fixture-thread',title:'Discussion of Example Product',story_text:'Public Example Product evidence',created_at:'2026-12-11T00:00:00.000Z',points:2}]});
   }
   if(url.hostname==='www.reddit.com'){reddit++;return new Response('blocked',{status:429});}
   if(url.href===project.websiteUrl){website++;if(redirectWebsite)return new Response(null,{status:302,headers:{location:'https://private.example/'}});return new Response('<html><head><title>Example Product</title><meta name="description" content="A useful product"></head><body><h1>Example Product</h1><script>Hidden secret text</script><p>Public product description.</p></body></html>',{headers:{'content-type':'text/html; charset=utf-8'}});}
   throw Error('Unexpected public source request');
 }};
 let mf=new Miniflare(options);
 const call=(suffix='',method='GET',body)=>mf.dispatchFetch(origin+path+suffix,{method,headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const control=async(method,...args)=>{const response=await mf.dispatchFetch(origin+'/__test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,args})});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value.result;};
 const restart=async overrides=>{await mf.dispose();mf=new Miniflare({...options,bindings:{...binding,...overrides}});};
 try{
   const bucket=await mf.getR2Bucket('EVIDENCE');await writeEvidence(bucket,evidence);
   await control('clock',Date.parse('2026-12-07T00:00:00.000Z'));
   assert.equal((await call('/profile','PUT',profile)).status,200);
   const result=await (await call('/collect','POST',{})).json();
   assert.equal(result.status,'partial');assert.equal(result.website.status,'completed');assert.equal(result.website.payload.title,'Example Product');assert.ok(result.website.payload.matchedTerms.includes('Example Product'));assert.doesNotMatch(result.website.payload.textExcerpt,/Hidden secret/);
   assert.equal(hits,1);assert.equal(reddit,1);assert.equal(website,1);
   const saved=await (await call()).json();assert.equal(saved.findings.length,1);assert.equal(saved.readiness.community.ready,true);
   assert.equal((await call('/checks','POST',{})).status,503);
   await control('clock',Date.now()+60_000);assert.equal(await control('scheduleHostedBrand'),true);assert.ok(await control('parkedAlarm'));await control('clock',Date.parse('2026-12-14T00:00:00.000Z'));
   redirectWebsite=true;
   await control('step');assert.equal(hits,2);assert.equal(website,2);assert.equal(reddit,2);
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
   await restart({SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS:'0'});assert.equal(await control('scheduleHostedBrand'),false);assert.equal((await call('/collect','POST',{})).status,503);assert.equal(hits,beforeCron);
   await restart({SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:'0'.repeat(64)});assert.equal((await call('/collect','POST',{})).status,503);
 }finally{await mf.dispose();}
});
