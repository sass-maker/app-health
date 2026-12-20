import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { buildReadinessProjection } from '../lib/dashboard-backend/readiness.mjs';
import { campaignTargets,refreshCampaigns,campaignOperationsEvidence } from '../cloudflare/hosted-derived.mjs';
import { buildWeeklyReview } from '../lib/dashboard-backend/weekly-review-core.mjs';
import { parseMediumAuthorFeed,publicMediumArticle } from '../cloudflare/campaign-provider-evidence.mjs';
const root=fileURLToPath(new URL('../../../',import.meta.url));
const project={id:'one',name:'One',lifecycle:{status:'active'},domains:['brand.example.com']},catalog={projects:[project],collections:[],catalogRevision:'c'.repeat(64)},stageId='production-derived-fixture',seedDigest='a'.repeat(64);
const candidate={campaignId:'campaign-one',itemKey:'item-one',projectId:'one',targetRoot:'brand.example.com',provider:'medium',originalOutcome:'published',resultUrl:'https://medium.com/p/fixture',recordedAt:'2026-12-10T00:00:00.000Z',dueAt:null,manifestHash:'d'.repeat(64),itemIdentity:'item-one',approvalDecidedAt:'2026-12-09T00:00:00.000Z',receiptDigest:'e'.repeat(64)};
const campaign={format:'app-health.production-campaign-targets.v1',stageId,seedDigest,catalogRevision:catalog.catalogRevision,targets:[candidate]},campaignDigest=snapshotDigest(campaign);
const imported=buildWeeklyReview({projection:buildReadinessProjection({projects:[project],generatedAt:'2026-12-14T00:00:00Z'}),previous:{week:'2026-12-07',projects:[{id:'one',scores:{fixture:true}}]},now:'2026-12-14T00:00:00Z'});
const bytes=Buffer.from(JSON.stringify(imported)),digest=createHash('sha256').update(bytes).digest('hex'),prefix=`weekly-reviews/${stageId}/${seedDigest}`,key=`${prefix}/imported/${imported.week}-${digest}.json`;
const weekly={format:'app-health.production-weekly-import.v1',stageId,seedDigest,latestWeek:imported.week,latestSha256:digest,reports:[{week:imported.week,generatedAt:imported.generatedAt,sha256:digest,bytes:bytes.length,key}]},weeklyDigest=snapshotDigest(weekly);
test('campaign source exposes recent completed partial readings, unavailable coverage, staleness and abandoned attempts separately',()=>{
 const now='2026-12-20T10:00:00.000Z',lastAttemptAt='2026-12-20T09:00:00.000Z';
 const campaign={state:'partial',lastAttemptAt,lastSuccessAt:'2026-12-18T09:00:00.000Z',counts:{candidates:6,verified:4,unavailable:1,notVerified:1}};
 const completed={state:'completed',lastAttemptAt};
 const current=campaignOperationsEvidence(campaign,completed,now);
 assert.deepEqual([current.state,current.refreshState,current.observedAt,current.resultCount],['fresh','partial',lastAttemptAt,4]);
 assert.deepEqual(current.campaignCounts,campaign.counts);
 const knownMissing=campaignOperationsEvidence({...campaign,state:'succeeded',counts:{candidates:1,verified:0,unavailable:0,notVerified:1}},completed,now);
 assert.deepEqual([knownMissing.state,knownMissing.refreshState],['fresh','partial']);
 const unavailable=campaignOperationsEvidence({...campaign,counts:{candidates:1,verified:0,unavailable:1,notVerified:0}},completed,now);
 assert.deepEqual([unavailable.state,unavailable.refreshState],['unavailable','unavailable']);
 assert.equal(campaignOperationsEvidence(campaign,completed,'2026-12-21T10:00:00Z').state,'stale');
 const legacy={state:'succeeded',lastSuccessAt:'2026-10-01T00:00:00.000Z',counts:{verified:1},items:[]};
 const retained=campaignOperationsEvidence(legacy,null,now);
 assert.equal(retained.state,'stale');assert.equal(retained.refreshState,'idle');assert.equal(retained.observedAt,legacy.lastSuccessAt);
 const incompleteCurrent=campaignOperationsEvidence({...legacy,lastSuccessAt:now},null,now);
 assert.equal(incompleteCurrent.state,'unavailable');assert.equal(incompleteCurrent.refreshState,'unavailable');
 const running={state:'running',lastAttemptAt:'2026-12-20T09:55:00.000Z'};
 assert.equal(campaignOperationsEvidence(campaign,running,now).refreshState,'running');
 assert.equal(campaignOperationsEvidence(campaign,running,'2026-12-20T10:15:00Z').refreshState,'failed');
 const first=campaignOperationsEvidence(null,running,now);
 assert.deepEqual([first.state,first.refreshState,first.observedAt],['unavailable','running',null]);
 assert.equal(campaignOperationsEvidence(null,running,'2026-12-20T10:15:00Z').refreshState,'failed');
 const allUnavailable={...campaign,counts:{candidates:1,verified:0,unavailable:1,notVerified:0}};
 const retry=campaignOperationsEvidence(allUnavailable,running,now);
 assert.equal(retry.state,'unavailable');assert.deepEqual(retry.campaignCounts,allUnavailable.counts);
 const oldRetry=campaignOperationsEvidence(campaign,running,'2026-12-20T10:15:00Z');
 assert.deepEqual(oldRetry.campaignCounts,campaign.counts);
});
test('actual Workerd weekly baselines and campaign receipts keep qualified history and bound refresh',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'app-health-derived-')),bundle=join(directory,'worker.mjs');
 await build({absWorkingDir:root,entryPoints:['apps/backend/test/fixtures/cloudflare/derived-worker.mjs'],bundle:true,format:'esm',platform:'neutral',outfile:bundle,external:['cloudflare:workers','node:*'],conditions:['workerd','worker','browser']});
 let fetches=0,fail=false;
 const mf=new Miniflare({modules:true,modulesRoot:directory,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],durableObjects:{DERIVED:{className:'DerivedFixture',useSQLite:true}},r2Buckets:['EVIDENCE','COLLECTOR_TARGETS'],bindings:{OWNER_STORE_ID:stageId,TEST_SEED:seedDigest,TEST_CATALOG:catalog,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:campaignDigest,SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST:weeklyDigest},outboundService:async request=>{
   fetches++;assert.equal(request.url,candidate.resultUrl);assert.equal(request.method,'GET');return fail?new Response('',{status:429}):new Response('<html><head><link rel="canonical" href="/p/fixture"><meta name="robots" content="noindex"></head><body><a href="https://evil.example.com/?q=brand.example.com">Not the target</a><a href="https://brand.example.com/path" rel="nofollow">Owned target</a></body></html>',{headers:{'content-type':'text/html'}});
 }});
 try{
  const bucket=await mf.getR2Bucket('EVIDENCE'),targets=await mf.getR2Bucket('COLLECTOR_TARGETS'),targetKey=`collectors/${stageId}/${seedDigest}/campaign-targets-${campaignDigest}.json`;
  await bucket.put(key,bytes);await bucket.put(`${prefix}/import-manifest-${weeklyDigest}.json`,JSON.stringify(weekly));await targets.put(targetKey,JSON.stringify(campaign));
  const request=(action,now,week,authorized=true)=>mf.dispatchFetch('http://fixture/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,now,week,authorized})}),call=async(...args)=>{const response=await request(...args);assert.equal(response.status,200);return response.json();};
  assert.deepEqual(await call('read','2026-12-18T00:00:00Z','2026-12-14'),imported);
  const currentKey=`${prefix}/current/2026-12-14.json`;
  let result=await call('weekly','2026-12-18T16:17:16.438Z');assert.equal(result.changed,true);assert.deepEqual(result.result.baseline,imported.baseline);
  const firstWrite=(await bucket.head(currentKey)).etag;
  assert.equal((await call('weekly','2026-12-18T16:59:59Z')).changed,false);
  assert.equal((await bucket.head(currentKey)).etag,firstWrite);
  assert.equal((await request('weekly','2026-12-18T17:17:06.890Z',undefined,false)).status,503);
  assert.equal((await bucket.head(currentKey)).etag,firstWrite);
  result=await call('weekly','2026-12-18T17:17:06.890Z');
  assert.equal(result.changed,true);assert.equal(result.result.generatedAt,'2026-12-18T17:17:06.890Z');assert.deepEqual(result.result.baseline,imported.baseline);
  const secondWrite=(await bucket.head(currentKey)).etag;assert.notEqual(secondWrite,firstWrite);
  // A previous-hour metadata pointer after publication is repaired from the
  // current R2 report without rewriting the already-published hour.
  await call('legacy-weekly','2026-12-18T16:17:16.438Z','2026-12-14');
  assert.equal((await call('weekly','2026-12-18T17:18:00Z')).changed,false);
  assert.equal((await bucket.head(currentKey)).etag,secondWrite);
  assert.equal((await call('weekly','2026-12-18T17:59:59Z')).changed,false);
  assert.equal((await bucket.head(currentKey)).etag,secondWrite);
  const first=result.result;await call('legacy-weekly','2026-12-18T17:17:06.890Z','2026-12-14');result=await call('weekly','2026-12-21T00:00:00Z');assert.equal(result.changed,true);assert.deepEqual(result.result.baseline,first.projects);
  assert.equal((await bucket.get(key)).size,bytes.length);
  await call('legacy-weekly','2026-12-18T00:00:00Z','2026-12-14');assert.equal((await call('weekly','2026-12-21T00:10:00Z')).changed,false);
  await bucket.delete(`${prefix}/current/2026-12-14.json`);assert.equal((await request('read','2026-12-21T00:00:00Z','2026-12-14')).status,503);
  await bucket.put(`${prefix}/current/2026-12-14.json`,JSON.stringify(first),{customMetadata:{sha256:createHash('sha256').update(JSON.stringify(first)).digest('hex')}});
  await bucket.delete(`${prefix}/current/2026-12-21.json`);assert.equal((await request('read','2026-12-21T00:00:00Z')).status,503);
  await bucket.put(`${prefix}/current/2026-12-21.json`,JSON.stringify(result.result),{customMetadata:{sha256:createHash('sha256').update(JSON.stringify(result.result)).digest('hex')}});
  assert.equal((await request('campaign','2026-12-18T00:00:00Z',undefined,false)).status,200);assert.equal(fetches,0);
  result=await call('campaign','2026-12-18T00:00:00Z');assert.equal(result.result.items[0].state,'externally-verified');assert.equal(result.result.items[0].followState,'nofollow');assert.equal(result.result.items[0].indexable,false);assert.equal(fetches,1);
  assert.equal((await call('campaign','2026-12-18T00:30:00Z')).changed,false);assert.equal(fetches,1);
  fail=true;result=await call('campaign','2026-12-19T00:00:00Z');assert.equal(result.result.items[0].state,'unavailable');assert.equal(result.result.items[0].lastVerified.firstVerifiedAt,'2026-12-18T00:00:00Z');assert.equal(result.result.lastSuccessAt,'2026-12-18T00:00:00Z');
  await call('attempt','2026-12-20T00:00:00Z');assert.equal((await call('campaign','2026-12-20T00:05:00Z')).changed,false);assert.equal((await call('campaign','2026-12-20T00:16:00Z')).changed,true);assert.equal(fetches,3);
  await targets.put(targetKey,JSON.stringify({...campaign,targets:[{...candidate,resultUrl:'https://evil.example.com/proof'}]}));assert.equal((await request('campaign','2026-12-21T00:00:00Z')).status,503);assert.equal(fetches,3);
  await bucket.put(key,'tampered');await bucket.delete(`${prefix}/current/2026-12-14.json`);assert.equal((await request('read','2026-12-21T00:00:00Z','2026-12-14')).status,503);
 }finally{await mf.dispose();}
});


test('digest-qualified campaign targets reject encoded restricted paths and non-string providers',async()=>{
 for(const target of [{...candidate,resultUrl:'https://medium.com/%65dit/post'},{...candidate,provider:['substack'],resultUrl:'https://substack.com/discover'}]){
  const doc={...campaign,targets:[target]},encoded=new TextEncoder().encode(JSON.stringify(doc));
  const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
  await assert.rejects(campaignTargets(env,{productionSeedDigest:seedDigest},catalog,'2026-12-18T00:00:00Z'));
 }
});


test('blocked public Hugging Face collection can be verified by exact public API metadata without inventing HTML evidence',async()=>{
 const collection={...candidate,provider:'huggingface',resultUrl:'https://huggingface.co/collections/owner/fixture-123'};
 const doc={...campaign,targets:[collection]},encoded=new TextEncoder().encode(JSON.stringify(doc));
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 const requests=[],metadata={slug:'owner/fixture-123',private:false,items:[{id:'fixture'}]};
 let result=metadata;
 const fetchImpl=async(url,init)=>{
   requests.push(url);assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,undefined);
   if(url===collection.resultUrl)return new Response('',{status:429});
   assert.equal(url,'https://huggingface.co/api/collections/owner/fixture-123');return Response.json(result);
 };
 const refresh=now=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl});
 await refresh('2026-12-18T00:00:00Z');
 const proof=map.get('campaign-reconciliation:portfolio').items[0];
 assert.deepEqual(requests,[collection.resultUrl,'https://huggingface.co/api/collections/owner/fixture-123']);
 assert.equal(proof.state,'externally-verified');assert.equal(proof.provenance,'provider-metadata');assert.equal(proof.metadataSource,'huggingface-collection-api');
 assert.equal(proof.httpStatus,429);assert.equal(proof.metadataHttpStatus,200);assert.equal(proof.metadataUrl,'https://huggingface.co/api/collections/owner/fixture-123');assert.equal(Object.hasOwn(proof,'finalUrl'),false);
 for(const key of ['canonical','indexable','followState'])assert.equal(Object.hasOwn(proof,key),false);
 for(const [index,bad] of [{...metadata,slug:'owner/other'},{...metadata,private:true},{...metadata,items:null}].entries()){
   result=bad;await refresh(`2026-12-${19+index}T00:00:00Z`);
   const failed=map.get('campaign-reconciliation:portfolio').items[0];
   assert.equal(failed.state,'unavailable');assert.equal(failed.httpStatus,429);
   assert.equal(failed.lastVerified.provenance,'provider-metadata');
   assert.equal(failed.lastVerified.metadataSource,'huggingface-collection-api');assert.equal(failed.lastVerified.httpStatus,429);assert.equal(failed.lastVerified.metadataHttpStatus,200);assert.equal(failed.lastVerified.metadataUrl,proof.metadataUrl);
 }
});
function mediumItem(permalink,postId,{link=permalink+'?source=rss-fixture',guid='https://medium.com/p/'+postId,published='Thu, 10 Dec 2026 00:00:00 GMT',description='Example'}={}){
 return `<item><title><![CDATA[Published article]]></title><link>${link}</link><guid isPermaLink="false">${guid}</guid><dc:creator><![CDATA[Fixture Author]]></dc:creator><pubDate>${published}</pubDate><description><![CDATA[${description}]]></description></item>`;
}
const mediumFeed=(items,author='fixture')=>`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Fixture author feed</title><link>https://medium.com/@${author}?source=rss-fixture</link>${items}</channel></rss>`;
test('strict RSS parser denies DTD, unknown entities, duplicate or nested metadata and ignores fake items in CDATA',()=>{
 const link='https://medium.com/@fixture/article-aaaaaaaaaaaa',item=mediumItem(link,'aaaaaaaaaaaa',{description:'<item><link>https://evil.example</link></item>'});
 const doc=mediumFeed(item),parsed=parseMediumAuthorFeed(doc);
 assert.equal(parsed.items.length,1);assert.equal(parsed.items[0].link,link+'?source=rss-fixture');
 assert.equal(parsed.items[0].creator,'Fixture Author');
 for(const invalid of [doc.replace('<rss','<!DOCTYPE rss [<!ENTITY external SYSTEM "https://evil.example/secret">]><rss'),doc.replace('Fixture author feed','&undefined;'),doc.replace('<guid','<link>https://evil.example</link><guid'),doc.replace('<link>'+link+'?source=rss-fixture</link>','<link><b>'+link+'?source=rss-fixture</b></link>'),doc.replace('</channel>','</channel><channel></channel>')]) assert.throws(()=>parseMediumAuthorFeed(invalid));
 assert.throws(()=>parseMediumAuthorFeed(doc,{deadline:Date.now()-1}));
});
test('blocked Medium articles share one official RSS request per author and qualify only exact published links and GUIDs',async()=>{
 const first={...candidate,itemKey:'media-one',itemIdentity:'media-one',resultUrl:'https://medium.com/@fixture/article-aaaaaaaaaaaa'},second={...candidate,itemKey:'media-two',itemIdentity:'media-two',resultUrl:'https://medium.com/@fixture/second-bbbbbbbbbbbb'};
 const doc={...campaign,targets:[first,second]},encoded=new TextEncoder().encode(JSON.stringify(doc));
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 const requests=[],feedUrl='https://medium.com/feed/@fixture';
 const firstItem=mediumItem(first.resultUrl,'aaaaaaaaaaaa'),secondItem=mediumItem(second.resultUrl,'bbbbbbbbbbbb',{published:'Thu, 10 Dec 2026 05:30:00 +0530'});
 let body=mediumFeed(firstItem+secondItem),mime='application/rss+xml; charset=utf-8',feedStatus=200;
 const fetchImpl=async(url,init)=>{
   requests.push(url);assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,undefined);assert.ok(init.signal);
   if(url!==feedUrl){assert.ok([first.resultUrl,second.resultUrl].includes(url));return new Response('',{status:403});}
   return new Response(body,{status:feedStatus,headers:{'content-type':mime}});
 };
 const refresh=clock=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now:clock,fetchImpl});
 await refresh('2026-12-18T00:00:00Z');
 assert.equal(requests.length,3);assert.equal(requests.filter(url=>url===feedUrl).length,1);
 const result=map.get('campaign-reconciliation:portfolio');assert.equal(result.counts.verified,2);
 for(const row of result.items){assert.equal(row.provenance,'provider-rss');assert.equal(row.metadataSource,'medium-author-rss');assert.equal(row.metadataUrl,feedUrl);assert.equal(row.metadataHttpStatus,200);assert.equal(row.httpStatus,403);assert.ok(row.metadataId);assert.equal(row.publishedAt,'2026-12-10T00:00:00.000Z');for(const key of ['finalUrl','canonical','indexable','followState'])assert.equal(Object.hasOwn(row,key),false);}
 const variants=[
   {body:mediumFeed(firstItem+secondItem,'other')},
   {body:mediumFeed(mediumItem(first.resultUrl,'aaaaaaaaaaaa',{guid:'https://medium.com/p/cccccccccccc'})+mediumItem(second.resultUrl,'bbbbbbbbbbbb',{link:second.resultUrl+'?other=bad'}))},
   {body:mediumFeed(mediumItem(first.resultUrl,'aaaaaaaaaaaa',{published:'Wed, 30 Dec 2026 00:00:00 GMT'})+mediumItem(second.resultUrl,'bbbbbbbbbbbb',{published:'Wed, 30 Dec 2026 00:00:00 GMT'}))},
   {body:mediumFeed(firstItem+secondItem),mime:'text/html'},
   {body:mediumFeed(firstItem+secondItem),feedStatus:429},
   {body:mediumFeed(firstItem+firstItem+secondItem+secondItem)},
   {body:mediumFeed(firstItem+secondItem),feedStatus:302},
   {body:'x'.repeat(256001)},
   {body:mediumFeed(firstItem+secondItem+mediumItem(first.resultUrl,'cccccccccccc')+mediumItem(second.resultUrl,'dddddddddddd'))},
   {body:mediumFeed(firstItem+secondItem).replace('https://medium.com/@fixture?source=', 'https:medium.com/@fixture?source=')},
   {body:mediumFeed(firstItem+secondItem).replaceAll('https://medium.com/@fixture/article-', 'https://medium.com/@other/%2e%2e/@fixture/article-').replaceAll('https://medium.com/@fixture/second-', 'https:medium.com/@fixture/second-')},
   {body:mediumFeed(firstItem+secondItem).replaceAll('https://medium.com/@fixture/article-', 'https://medium.com/%40fixture/article-').replaceAll('https://medium.com/@fixture/second-', 'https://medium.com/@fixture/%73econd-')},
   {body:mediumFeed(mediumItem(first.resultUrl,'aaaaaaaaaaaa',{link:first.resultUrl+'\u00a0'})+mediumItem(second.resultUrl,'bbbbbbbbbbbb',{guid:'https://medium.com/p/bbbbbbbbbbbb\u2003'}))},
   {body:mediumFeed(firstItem+secondItem).replace('https://medium.com/@fixture?source=rss-fixture', 'https://medium.com/@fixture\u00a0')},
   ...['2026','Tue, 31 Feb 2026 00:00:00 GMT','10 Dec 2026 00:00:00','Fri, 10 Dec 2026 00:00:00 GMT','Thu, 10 Dec 2026 00:00:00 +2460'].map(published=>({body:mediumFeed(mediumItem(first.resultUrl,'aaaaaaaaaaaa',{published})+mediumItem(second.resultUrl,'bbbbbbbbbbbb',{published}))})),
 ];
 for(const [index,variant] of variants.entries()){
   body=variant.body;mime=variant.mime??'application/rss+xml';feedStatus=variant.feedStatus??200;requests.length=0;
   await refresh(new Date(Date.UTC(2026,11,19+index)).toISOString());
   const failed=map.get('campaign-reconciliation:portfolio');assert.equal(requests.length,3);assert.equal(requests.filter(url=>url===feedUrl).length,1);assert.equal(failed.counts.unavailable,2);
   for(const row of failed.items){assert.equal(row.httpStatus,403);assert.equal(row.lastVerified.provenance,'provider-rss');assert.equal(row.lastVerified.metadataHttpStatus,200);assert.ok(row.lastVerified.metadataId);assert.equal(row.lastVerified.publishedAt,'2026-12-10T00:00:00.000Z');}
 }
});
test('Medium fallback rejects alternate approved URL spellings before querying an author feed',async()=>{
 const now='2026-12-18T00:00:00Z';let requests=0;
 for(const resultUrl of ['https://medium.com/%40fixture/article-aaaaaaaaaaaa','https://medium.com/@fixture/%61rticle-aaaaaaaaaaaa','https://medium.com/@other/%2e%2e/@fixture/article-aaaaaaaaaaaa','https:medium.com/@fixture/article-aaaaaaaaaaaa']){
   const result=await publicMediumArticle({...candidate,resultUrl},now,()=>{requests++;throw Error('unexpected provider request');},403,new Map());assert.equal(result,null);
 }
 assert.equal(requests,0);
});
test('official Substack embed qualifies exact Note identity in actual Workerd without HTML canonical or backlink claims',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},doc={...campaign,targets:[note]},manifestDigest=snapshotDigest(doc),embedUrl='https://substack.com/embed/c/123';
 const directory=await mkdtemp(join(tmpdir(),'app-health-campaign-embed-')),bundle=join(directory,'worker.mjs');
 await build({absWorkingDir:root,entryPoints:['apps/backend/test/fixtures/cloudflare/derived-worker.mjs'],bundle:true,format:'esm',platform:'neutral',outfile:bundle,external:['cloudflare:workers','node:*'],conditions:['workerd','worker','browser']});
 const goodEmbed=`<html><head><meta property="og:url" content="${embedUrl}"><meta name="author" content="Fixture Author"><script>/* ignored */</script><template><base href="https://other.example/"></template></head><body><p hidden>Ignored sibling</p><div class="pencraft feedItem-fixture"><div class="feedItem-header"><a href="/@fixture/note/c-123" title="published">Dec 10</a></div><a href="${note.resultUrl}">Read note</a></div></body></html>`;
 let body=goodEmbed,mime='text/html; charset=utf-8',embedStatus=200,requests=[];
 const mf=new Miniflare({modules:true,modulesRoot:directory,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],durableObjects:{DERIVED:{className:'DerivedFixture',useSQLite:true}},r2Buckets:['EVIDENCE','COLLECTOR_TARGETS'],bindings:{OWNER_STORE_ID:stageId,TEST_SEED:seedDigest,TEST_CATALOG:catalog,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:manifestDigest},outboundService:async request=>{
   requests.push(request.url);assert.equal(request.method,'GET');assert.equal(request.headers.get('authorization'),null);
   assert.equal(request.url,embedUrl);return new Response(body,{status:embedStatus,headers:{'content-type':mime,...(embedStatus===302?{location:'https://substack.com/embed/c/other'}:{})}});
 }});
 try{
   const targets=await mf.getR2Bucket('COLLECTOR_TARGETS');await targets.put(`collectors/${stageId}/${seedDigest}/campaign-targets-${manifestDigest}.json`,JSON.stringify(doc));
   const refresh=async clock=>{const response=await mf.dispatchFetch('http://fixture/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'campaign',now:clock})});assert.equal(response.status,200);return (await response.json()).result.items[0];};
   let row=await refresh('2026-12-18T00:00:00Z');assert.deepEqual(requests,[embedUrl]);assert.equal(row.state,'externally-verified');assert.equal(row.provenance,'provider-embed');assert.equal(row.metadataSource,'substack-note-embed');assert.equal(row.metadataUrl,embedUrl);assert.equal(row.metadataId,'123');assert.equal(row.metadataHttpStatus,200);assert.equal(Object.hasOwn(row,'httpStatus'),false);
   for(const key of ['finalUrl','canonical','indexable','followState','publishedAt'])assert.equal(Object.hasOwn(row,key),false);
   body=goodEmbed.replace('</p>','');requests=[];row=await refresh('2026-12-19T00:00:00Z');assert.equal(row.state,'externally-verified');assert.deepEqual(requests,[embedUrl]);
   const variants=[{body:goodEmbed.replace(embedUrl,embedUrl+'4')},{body:goodEmbed.replace('/@fixture/note/c-123','/@other/note/c-123')},{body:goodEmbed.replace(' title="published"','')},{body:goodEmbed.replace('name="author"','name="other"')},{body:goodEmbed,mime:'application/json',failure:'PROVIDER_CONTENT_TYPE'},{body:goodEmbed,status:302,failure:'PROVIDER_REDIRECTED'},{body:'',status:429,failure:'PROVIDER_RATE_LIMITED'},{body:'<html><title>Just a moment</title>123</html>'},{body:goodEmbed.replace('</head>','<meta property="og:url" content="https://substack.com/embed/c/other"></head>')},{body:goodEmbed.replace('</head>','<meta name="author" content="Other"></head>')},{body:'x'.repeat(256001),failure:'PROVIDER_BODY_UNAVAILABLE'},
     {body:goodEmbed.replaceAll('<a href=', '<a hidden href=')},
     {body:goodEmbed.replace('<div class=', '<div hidden class=')},
     {body:goodEmbed.replace('<div class=', '<div inert class=')},
     {body:goodEmbed.replace('<div class=', '<div aria-hidden="true" class=')},
     {body:goodEmbed.replace('<div class=', '<div style="display: none !important" class=')},
     {body:goodEmbed.replace('<body>','<body><template>').replace('</body>','</template></body>')},
     {body:goodEmbed.replace('feedItem-fixture','other-container')},
     {body:goodEmbed.replace('feedItem-fixture','not-feedItem-fixture')},
     {body:goodEmbed.replace('<a href="'+note.resultUrl,'</div><div class="feedItem-other"><a href="'+note.resultUrl)},
     {body:goodEmbed.replace('<div class=', '<div style="display:none ! important" class=')},
     {body:goodEmbed.replaceAll('<a href=', '<a style="visibility:hidden ! important" href=')},
     {body:goodEmbed.replace('<div class=', '<div style="display&#58;none" class=')},
     {body:goodEmbed.replace('<div class=', '<div style="color:red" class=')},
     {body:goodEmbed.replace('<body>','<body><dialog>').replace('</body>','</dialog></body>')},
     {body:goodEmbed.replace('<head>','<head><template>').replace('</head>','</template></head>')},
     {body:goodEmbed.replace('<html>','<html hidden>')},
     {body:goodEmbed.replace('</head>','<base href="https://other.example/">'+'</head>')},
     {body:goodEmbed.replace('</head>','<base hidden href="https://other.example/"></head>')},
     {body:goodEmbed.replace('<body>','<body><base href="https://other.example/">')},
     {body:goodEmbed.replace('<body>','<body><div hidden><base href="https://other.example/"></div>')},
     {body:goodEmbed.replace('</body>','<div class="feedItem-other"><a href="/@fixture/note/c-456" title="other">Other</a><a href="https://substack.com/@fixture/note/c-456">Other</a></div></body>')},
   ];
   for(const [index,variant] of variants.entries()){
     body=variant.body;mime=variant.mime??'text/html';embedStatus=variant.status??200;requests=[];
     row=await refresh(new Date(Date.UTC(2026,11,20+index)).toISOString());assert.deepEqual(requests,[embedUrl]);assert.equal(row.state,'unavailable');assert.equal(row.metadataHttpStatus,embedStatus);assert.equal(row.failure,variant.failure??'PROVIDER_IDENTITY_UNQUALIFIED');assert.equal(Object.hasOwn(row,'httpStatus'),false);assert.equal(row.lastVerified.provenance,'provider-embed');assert.equal(row.lastVerified.metadataId,'123');assert.equal(row.lastVerified.metadataHttpStatus,200);
   }
   embedStatus=404;requests=[];row=await refresh(new Date(Date.UTC(2026,11,20+variants.length)).toISOString());assert.deepEqual(requests,[embedUrl]);assert.equal(row.state,'unavailable');assert.equal(row.metadataHttpStatus,404);assert.equal(row.failure,'PROVIDER_HTTP_UNAVAILABLE');
 }finally{await mf.dispose();}
});

test('Substack Note daily budget reuses recent receipts, shares one provider request and preserves historical HTML proof',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},duplicate={...note,itemKey:'duplicate',itemIdentity:'duplicate'},alias={...note,itemKey:'alias',itemIdentity:'alias',resultUrl:'https://substack.com/@other/note/c-123'},article={...note,itemKey:'article',itemIdentity:'article',resultUrl:'https://substack.com/@fixture/p/note/'},unsupported={...note,itemKey:'unsupported',itemIdentity:'unsupported',resultUrl:'https://substack.com/@fixture/note/c-0'};
 const doc={...campaign,targets:[note,duplicate,article,unsupported,alias]},encoded=new TextEncoder().encode(JSON.stringify(doc)),embedUrl='https://substack.com/embed/c/123';
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const htmlProof={checkedAt:'2026-12-16T00:00:00Z',firstVerifiedAt:'2026-12-15T00:00:00Z',httpStatus:200,finalUrl:note.resultUrl,canonical:note.resultUrl,indexable:true,followState:'nofollow'};
 const map=new Map([['campaign-reconciliation:portfolio',{lastSuccessAt:'2026-12-16T00:00:00Z',items:[{...note,state:'externally-verified',...htmlProof}]}]]),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 const requests=[];let status=429;
 const goodEmbed=`<html><head><meta property="og:url" content="${embedUrl}"><meta name="author" content="Fixture Author"></head><body><div class="feedItem-fixture"><a href="/@fixture/note/c-123" title="published">Dec 10</a><a href="${note.resultUrl}">Read note</a></div></body></html>`;
 const fetchImpl=async(url,init)=>{requests.push(url);assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,undefined);if(url===article.resultUrl)return new Response('',{status:404});assert.equal(url,embedUrl);return new Response(status===200?goodEmbed:'',{status,headers:{'content-type':'text/html'}});};
 const refresh=now=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl}),read=()=>map.get('campaign-reconciliation:portfolio').items;
 await refresh('2026-12-18T00:00:00Z');assert.deepEqual(requests.sort(),[article.resultUrl,embedUrl].sort());
 const initial=read();for(const index of [0,1,4]){assert.equal(initial[index].state,'unavailable');assert.equal(initial[index].metadataHttpStatus,429);assert.equal(initial[index].failure,'PROVIDER_RATE_LIMITED');assert.equal(initial[index].checkedAt,'2026-12-18T00:00:00Z');assert.equal(Object.hasOwn(initial[index],'httpStatus'),false);}
 assert.deepEqual(initial[0].lastHtmlVerified,htmlProof);assert.deepEqual(initial[0].lastVerified,htmlProof);assert.equal(initial[2].state,'not-verified');assert.equal(initial[2].httpStatus,404);assert.equal(initial[3].failure,'SUBSTACK_NOTE_TARGET_UNSUPPORTED');assert.equal(initial[3].checkedAt,null);
 requests.length=0;map.set('cloud:campaign-request','2026-12-18T00:30:00Z');await refresh('2026-12-18T00:30:00Z');assert.deepEqual(requests,[article.resultUrl]);
 for(const index of [0,1,4])assert.deepEqual(read()[index],initial[index]);
 status=200;requests.length=0;await refresh('2026-12-19T01:00:00Z');assert.deepEqual(requests.sort(),[article.resultUrl,embedUrl].sort());
 const second=read();for(const index of [0,1]){assert.equal(second[index].state,'externally-verified');assert.equal(second[index].provenance,'provider-embed');assert.equal(second[index].metadataHttpStatus,200);for(const key of ['httpStatus','finalUrl','canonical','indexable','followState'])assert.equal(Object.hasOwn(second[index],key),false);}
 assert.equal(second[4].failure,'PROVIDER_IDENTITY_UNQUALIFIED');assert.equal(second[4].metadataHttpStatus,200);assert.deepEqual(second[0].lastHtmlVerified,htmlProof);assert.equal(second[0].firstVerifiedAt,htmlProof.firstVerifiedAt);
 status=429;requests.length=0;await refresh('2026-12-20T01:00:00Z');assert.deepEqual(requests.sort(),[article.resultUrl,embedUrl].sort());const third=read()[0];assert.equal(third.state,'unavailable');assert.equal(third.lastVerified.provenance,'provider-embed');assert.equal(third.lastVerified.metadataHttpStatus,200);assert.deepEqual(third.lastHtmlVerified,htmlProof);
});
test('hour-23 prefill preserves the hour-24 Note due time and reports freshness from actual receipts',async()=>{
 for(const status of [200,429]){
   const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},article={...note,itemKey:'article',itemIdentity:'article',resultUrl:'https://substack.com/@fixture/p/note/'},doc={...campaign,targets:[note,article]},encoded=new TextEncoder().encode(JSON.stringify(doc)),embedUrl='https://substack.com/embed/c/123';
   const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
   const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)},requests=[];
   const body=`<html><head><meta property="og:url" content="${embedUrl}"><meta name="author" content="Author"></head><body><div class="feedItem-fixture"><a href="/@fixture/note/c-123" title="published">Date</a><a href="${note.resultUrl}">Note</a></div></body></html>`;
   const fetchImpl=async url=>{requests.push(url);if(url===article.resultUrl)return new Response('',{status:404});assert.equal(url,embedUrl);return new Response(status===200?body:'',{status,headers:{'content-type':'text/html'}});};
   const refresh=now=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl}),read=()=>map.get('campaign-reconciliation:portfolio'),attempt=()=>map.get('cloud:campaign-attempt');
   await refresh('2026-12-18T00:00:00Z');assert.deepEqual(requests.sort(),[embedUrl,article.resultUrl].sort());const noteReceipt=read().items[0];
   requests.length=0;map.set('cloud:campaign-request','2026-12-18T23:00:00Z');await refresh('2026-12-18T23:00:00Z');assert.deepEqual(requests,[article.resultUrl]);assert.deepEqual(read().items[0],noteReceipt);const articleReceipt=read().items[1];
   const stale=campaignOperationsEvidence(read(),attempt(),'2026-12-19T00:01:00Z');assert.equal(stale.state,'stale');assert.equal(stale.observedAt,'2026-12-18T00:00:00Z');
   requests.length=0;assert.equal(await refresh('2026-12-19T00:00:00Z'),true);assert.deepEqual(requests,[embedUrl]);assert.equal(attempt().noteOnly,true);assert.equal(attempt().cycleStartedAt,'2026-12-18T23:00:00Z');assert.equal(read().items[0].checkedAt,'2026-12-19T00:00:00Z');assert.deepEqual(read().items[1],articleReceipt);
   const fresh=campaignOperationsEvidence(read(),attempt(),'2026-12-19T00:01:00Z');assert.equal(fresh.state,'fresh');assert.equal(fresh.observedAt,'2026-12-18T23:00:00Z');
 }
});
test('queued full prefill takes precedence over interrupted Note-only retry',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},article={...note,itemKey:'article',itemIdentity:'article',resultUrl:'https://substack.com/@fixture/p/note/'},doc={...campaign,targets:[note,article]},encoded=new TextEncoder().encode(JSON.stringify(doc)),embedUrl='https://substack.com/embed/c/123';
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)},requests=[];
 const fetchImpl=async url=>{requests.push(url);assert.ok([article.resultUrl,embedUrl].includes(url));return new Response('',{status:url===embedUrl?429:404});};
 const refresh=(now,authorized)=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl,authorized}),read=()=>map.get('campaign-reconciliation:portfolio'),attempt=()=>map.get('cloud:campaign-attempt');
 await refresh('2026-12-18T00:00:00Z');requests.length=0;map.set('cloud:campaign-request','2026-12-18T23:00:00Z');await refresh('2026-12-18T23:00:00Z');assert.deepEqual(requests,[article.resultUrl]);
 requests.length=0;assert.equal(await refresh('2026-12-19T00:00:00Z',()=>requests.length===0),false);assert.deepEqual(requests,[embedUrl]);assert.equal(attempt().state,'running');assert.equal(attempt().noteOnly,true);
 requests.length=0;map.set('cloud:campaign-request','2026-12-19T00:16:00Z');assert.equal(await refresh('2026-12-19T00:17:00Z'),true);assert.deepEqual(requests,[article.resultUrl]);assert.equal(attempt().state,'completed');assert.equal(attempt().cycleStartedAt,'2026-12-19T00:17:00Z');assert.equal(attempt().noteOnly,undefined);assert.equal(attempt().attempts,1);assert.equal(read().items[1].checkedAt,'2026-12-19T00:17:00Z');assert.equal(read().items[0].failure,'PROVIDER_RECHECK_DEFERRED');assert.equal(read().items[0].checkedAt,null);assert.equal(read().items[0].providerDeferredUntil,'2026-12-20T00:00:00.000Z');
});

test('later duplicate Notes share completed identity evidence beyond the original network deadline',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},duplicate={...note,itemKey:'duplicate',itemIdentity:'duplicate'},alias={...note,itemKey:'alias',itemIdentity:'alias',resultUrl:'https://substack.com/@other/note/c-123'},articles=Array.from({length:7},(_,index)=>({...note,itemKey:'article-'+index,itemIdentity:'article-'+index,resultUrl:'https://substack.com/@fixture/p/article-'+index})),doc={...campaign,targets:[note,...articles,duplicate,alias]},encoded=new TextEncoder().encode(JSON.stringify(doc)),embedUrl='https://substack.com/embed/c/123';
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)},requests=[];
 const body=`<html><head><meta property="og:url" content="${embedUrl}"><meta name="author" content="Author"></head><body><div class="feedItem-fixture"><a href="/@fixture/note/c-123" title="published">Date</a><a href="${note.resultUrl}">Note</a></div></body></html>`;
 const originalNow=Date.now;let clock=originalNow();
 const fetchImpl=async url=>{requests.push(url);if(url===embedUrl)return new Response(body,{headers:{'content-type':'text/html'}});if(url===articles[3].resultUrl)clock+=7000;return new Response('',{status:404});};
 try{Date.now=()=>clock;await refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now:'2026-12-18T00:00:00Z',fetchImpl});}finally{Date.now=originalNow;}
 const rows=map.get('campaign-reconciliation:portfolio').items;assert.equal(requests.filter(url=>url===embedUrl).length,1);assert.equal(rows[0].state,'externally-verified');assert.equal(rows[8].state,'externally-verified');assert.equal(rows[9].failure,'PROVIDER_IDENTITY_UNQUALIFIED');assert.equal(rows[9].metadataHttpStatus,200);
});

test('interrupted Substack Note attempt defers uncertain probes until next due day while retaining prior HTML history',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},article={...note,itemKey:'article',itemIdentity:'article',resultUrl:'https://substack.com/@fixture/p/published-article'},doc={...campaign,targets:[note,article]},encoded=new TextEncoder().encode(JSON.stringify(doc)),digest=snapshotDigest(doc);
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:digest,COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const htmlProof={checkedAt:'2026-12-16T00:00:00Z',firstVerifiedAt:'2026-12-15T00:00:00Z',httpStatus:200,finalUrl:note.resultUrl,canonical:note.resultUrl,indexable:true,followState:'follow'};
 const map=new Map([['campaign-reconciliation:portfolio',{lastSuccessAt:'2026-12-16T00:00:00Z',items:[{...note,state:'externally-verified',...htmlProof}]}],['cloud:campaign-attempt',{digest,cycleStartedAt:'2026-12-18T00:00:00Z',lastAttemptAt:'2026-12-18T00:00:00Z',attempts:1,state:'running'}]]),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 const requests=[],embedUrl='https://substack.com/embed/c/123';
 const fetchImpl=async(url)=>{requests.push(url);if(url===article.resultUrl)return new Response('',{status:404});assert.equal(url,embedUrl);throw Error('provider transport unavailable');};
 const refresh=now=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl}),read=()=>map.get('campaign-reconciliation:portfolio').items[0];
 assert.equal(await refresh('2026-12-18T00:16:00Z'),true);assert.deepEqual(requests,[article.resultUrl]);const deferred=read();assert.equal(deferred.state,'unavailable');assert.equal(deferred.failure,'PROVIDER_RECHECK_DEFERRED');assert.equal(deferred.providerDeferredUntil,'2026-12-19T00:00:00.000Z');assert.equal(deferred.checkedAt,null);assert.equal(deferred.metadataHttpStatus,null);assert.deepEqual(deferred.lastHtmlVerified,htmlProof);assert.deepEqual(deferred.lastVerified,htmlProof);
 requests.length=0;map.set('cloud:campaign-request','2026-12-18T00:40:00Z');assert.equal(await refresh('2026-12-18T00:40:00Z'),true);assert.deepEqual(requests,[article.resultUrl]);assert.deepEqual(read(),deferred);
 requests.length=0;assert.equal(await refresh('2026-12-19T01:00:00Z'),true);assert.deepEqual(requests.sort(),[article.resultUrl,embedUrl].sort());assert.equal(read().failure,'PROVIDER_FETCH_FAILED');assert.equal(read().metadataHttpStatus,null);assert.equal(read().checkedAt,'2026-12-19T01:00:00Z');assert.deepEqual(read().lastHtmlVerified,htmlProof);
});

test('changed manifests cannot reset a removed and restored Note budget',async()=>{
 const note={...candidate,provider:'substack',resultUrl:'https://substack.com/@fixture/note/c-123'},article={...note,itemKey:'article',itemIdentity:'article',resultUrl:'https://substack.com/@fixture/p/published-article'};
 let encoded;const env={OWNER_STORE_ID:stageId,COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const setTargets=targets=>{const doc={...campaign,targets};encoded=new TextEncoder().encode(JSON.stringify(doc));env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST=snapshotDigest(doc);};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)},requests=[];
 const embedUrl='https://substack.com/embed/c/123',fetchImpl=async url=>{requests.push(url);assert.ok([embedUrl,article.resultUrl].includes(url));return new Response('',{status:url===embedUrl?429:404});};
 const refresh=now=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl}),read=()=>map.get('campaign-reconciliation:portfolio').items[0];
 setTargets([note]);await refresh('2026-12-18T00:00:00Z');assert.deepEqual(requests,[embedUrl]);assert.equal(read().metadataHttpStatus,429);
 requests.length=0;setTargets([article]);await refresh('2026-12-18T01:00:00Z');assert.deepEqual(requests,[article.resultUrl]);
 const changed={...note,receiptDigest:'f'.repeat(64),manifestHash:'a'.repeat(64)};requests.length=0;setTargets([changed]);await refresh('2026-12-18T02:00:00Z');assert.deepEqual(requests,[]);assert.equal(read().receiptDigest,changed.receiptDigest);assert.equal(read().checkedAt,null);assert.equal(read().failure,'PROVIDER_RECHECK_DEFERRED');assert.equal(read().providerDeferredUntil,'2026-12-19T01:00:00.000Z');
 requests.length=0;await refresh('2026-12-19T02:00:00Z');assert.deepEqual(requests,[embedUrl]);assert.equal(read().metadataHttpStatus,429);assert.equal(read().checkedAt,'2026-12-19T02:00:00Z');
});

test('approved Reddit campaign proof stays unavailable without any unauthenticated outbound call',async()=>{
 const reddit={...candidate,provider:'reddit',resultUrl:'https://www.reddit.com/r/SaaS/comments/item/proof'},doc={...campaign,targets:[reddit]},encoded=new TextEncoder().encode(JSON.stringify(doc));
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map([['campaign-reconciliation:portfolio',{lastSuccessAt:'2026-12-15T00:00:00Z',items:[{...reddit,state:'externally-verified',checkedAt:'2026-12-15T00:00:00Z',firstVerifiedAt:'2026-12-15T00:00:00Z'}]}]]),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 let requests=0;await refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now:'2026-12-18T00:00:00Z',fetchImpl:()=>{requests++;throw Error('No direct Reddit acquisition');}});
 const row=map.get('campaign-reconciliation:portfolio').items[0];assert.equal(requests,0);assert.equal(row.state,'unavailable');assert.equal(row.failure,'REDDIT_OAUTH_REQUIRED');assert.equal(row.lastVerified.firstVerifiedAt,'2026-12-15T00:00:00Z');
});


test('60-target campaign bounds both a blocked HTML plus metadata attempt and its single interrupted retry',async()=>{
 const targets=Array.from({length:60},(_,index)=>({...candidate,itemKey:'item-'+index,itemIdentity:'item-'+index,provider:'huggingface',resultUrl:'https://huggingface.co/collections/owner/fixture-'+index}));
 const doc={...campaign,targets},encoded=new TextEncoder().encode(JSON.stringify(doc));
 const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
 const map=new Map(),store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
 let requests=0;
 const fetchImpl=async(url,init)=>{
   requests++;assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,undefined);
   const match=url.match(/^https:\/\/huggingface\.co\/api\/collections\/(owner\/fixture-\d+)$/u);
   if(match)return Response.json({slug:match[1],private:false,items:[]});
   assert.ok(targets.some(target=>target.resultUrl===url));
   return new Response('',{status:429});
 };
 const invoke=(now,authorized)=>refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now,fetchImpl,authorized});
 assert.equal(await invoke('2026-12-20T00:00:00Z',()=>requests<120),false);
 assert.equal(requests,120);assert.equal(map.get('cloud:campaign-attempt').attempts,1);
 assert.equal(await invoke('2026-12-20T00:05:00Z',()=>true),false);
 assert.equal(requests,120);
 assert.equal(await invoke('2026-12-20T00:16:00Z',()=>true),true);
 assert.equal(requests,240);assert.equal(map.get('cloud:campaign-attempt').attempts,2);
 assert.equal(map.get('campaign-reconciliation:portfolio').counts.verified,60);
 assert.equal(await invoke('2026-12-20T00:32:00Z',()=>true),false);
 assert.equal(requests,240);
});
