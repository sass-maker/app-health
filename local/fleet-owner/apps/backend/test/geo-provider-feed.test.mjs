import test from 'node:test';
import assert from 'node:assert/strict';
import { outcomeProjection } from '../lib/dashboard-backend/outcome-projection.mjs';
import { readRefreshReceipt, recordRefreshReceipt } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { readinessObservations } from '../lib/dashboard-backend/readiness.mjs';
import { geoProvider, geoProviderBatchFormat, geoProviderSettings, tavilyProvider, tavilyRichProvider, tavilyTransferProvider, tavilyProviderSettings, geoProviderDefinition, geoProviderPlausible, geoProviderClass, geoResultUrl, qualifyGeoProviderBatch, validateGeoPublicationReceipt } from '../cloudflare/geo-provider-contract.mjs';
import { admitGeoProvider, reserveGeoProvider, persistGeoProvider, completeGeoProvider, readGeoProviderBatch, replayGeoProvider, geoProviderStatus, recoverGeoProvider, overlayGeoProvider } from '../cloudflare/geo-provider-feed.mjs';
import { collectGeoProvider } from '../../../scripts/run-production-geo.mjs';

const identity = 'production-fixture', seed = 'a'.repeat(64), catalogDigest = 'b'.repeat(64), now = Date.parse('2026-12-20T08:00:00.000Z');
const at = new Date(now).toISOString(), capture = new Date(now - 105 * 86_400_000).toISOString(), digest = 'sha256:' + 'c'.repeat(64);
const projects = Array.from({ length: 11 }, (_, index) => ({ id: 'project-' + index, name: 'Project ' + index, lifecycle: { status: 'active' }, domains: [`project${index}.example.net`], repositoryVisibility: 'public', repositoryUrl: `https://github.com/fixture/project-${index}` }));
const roots = projects.map(project => ({ projectId: project.id, rootDomain: project.domains[0], queries: ['brand', 'exact-domain', 'category', 'problem'].map(kind => ({ kind, id: project.id + '-' + kind, text: `${project.name} ${kind} exact query` })) }));
const policy = { format: 'app-health.geo-root-policy.v1', ownerStoreId: identity, seedDigest: seed, roots };
const policyDigest = snapshotDigest(policy);
function storeFixture() {
  const map = new Map();
  const store = { getMetadata: key => map.has(key) ? { value: structuredClone(map.get(key)) } : null, setMetadata: (key, value) => map.set(key, structuredClone(value)) };
  store.setMetadata('cloud:runtime', { ownerStoreId: identity, productionSeedDigest: seed });
  return store;
}
function bucketFixture() {
  const map = new Map();
  return { map, fail: false, async put(key, body) { if (this.fail) throw Error('fixture upload failure'); if (!map.has(key)) map.set(key, body); }, async get(key) { const value = map.get(key); return value ? { size: Buffer.byteLength(value), json: async () => JSON.parse(value) } : null; } };
}
const admit = (store, run = '123:1', time = now) => admitGeoProvider(store, policy, policyDigest, projects, catalogDigest, run, time);
const result = (rank, url, plausible = true) => ({ rank, url, plausible, queryRedacted:false, captureAt: capture, captureDigest: digest });
function batchFor(manifest, partial = false) {
  return { format: geoProviderBatchFormat, source: geoProvider, ownerStoreId: identity, seedDigest: seed, policyDigest,
    date: manifest.date, runId: manifest.runId, observations: manifest.targets.map((target, index) => {
      const unavailable = partial && index === 2;
      return { product: target.product, qid: target.qid, query: target.query, observedAt: manifest.admittedAt,
        class: unavailable ? null : 'A', reason: unavailable ? 'insufficient-results' : null, attempts: unavailable ? 2 : 1,
        results: unavailable ? [result(1, `https://${target.rootDomain}/`)] : [result(1, `https://${target.rootDomain}/`), result(2, `https://${target.rootDomain}/docs`)] };
    }) };
}
const reserve = (store, batch, time = now) => reserveGeoProvider(store, batch, batch.runId, identity, seed, policyDigest, catalogDigest, time);

test('weekly production admission is pinned and results cannot turn unqualified cells into measured absences', () => {
  const store = storeFixture(), manifest = admit(store);
  assert.equal(manifest.targets.length, 44);
  assert.deepEqual(admit(store), manifest);
  assert.equal(admit(store, '123:2').reason, 'admitted-without-publication');
  assert.equal(admit(store, '124:1').admitted, false);
  const batch = batchFor(manifest, true);
  assert.equal(qualifyGeoProviderBatch(batch, manifest, now).observations.length, 44);
  assert.equal(batch.observations[2].class, null);
  for (const change of [
    value => value.observations.pop(),
    value => value.observations[0].query += '?',
    value => value.observations[0].class = 'B',
    value => value.observations[2].class = 'C',
    value => value.observations[2].attempts = 1,
    value => value.observations[0].results[0].url = 'https://private.internal/',
    value => value.observations[0].results[0].url += '?token=private',
    value => value.observations[0].results[0].url += '?sv=1&sig=fixture',
    value => value.observations[0].results[0].captureAt = new Date(now + 600_000).toISOString(),
    value => value.observations[0].results[1].rank = 1,
    value => value.observations[0].results[0].plausible = false,
    value => value.policyDigest = 'd'.repeat(64),
  ]) {
    const changed = structuredClone(batch); change(changed);
    assert.throws(() => qualifyGeoProviderBatch(changed, manifest, now));
  }
  assert.equal(geoResultUrl('https://public.net/doc?token=private#frag'), 'https://public.net/doc');
  assert.throws(() => geoResultUrl('https://user:password@public.net/'));
  assert.equal(geoResultUrl('https://public.net/doc?sv=1&sig=fixture'),'https://public.net/doc');
  assert.throws(()=>geoResultUrl('https://public.net/'+'é'.repeat(200)),/evidence limit/);
  assert.equal(geoProviderClass(manifest.targets[0], [result(1, 'https://elsewhere.net/'), result(2, 'https://github.com/fixture/project-0')]), 'B');
  assert.equal(geoProviderClass(manifest.targets[0], [result(1, 'https://elsewhere.net/'), result(2, 'https://unrelated.net/', false)]), null);
  assert.equal(geoProviderClass(manifest.targets[0], [result(1, 'https://sub.project0.example.net/'), result(2, 'https://elsewhere.net/')]), 'A');
});

test('collector uses only exact queries and bounded requests, verifies ordered provider captures and derives partial observations', async () => {
  const manifest = admit(storeFixture()), calls = [], pauses = [];
  const partial = manifest.targets[0];
  const fakeFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin + url.pathname, 'https://freeserp.ai/api.php');
    assert.equal(options.redirect, 'error');
    for (const [key, value] of Object.entries(geoProviderSettings)) assert.equal(url.searchParams.get(key), String(value));
    const target = manifest.targets.find(row => row.query === url.searchParams.get('q'));
    assert.ok(target);
    calls.push(target.qid);
    const docs = [`https://${target.rootDomain}/`, `https://${target.rootDomain}/docs`];
    const results = docs.slice(0, target.qid === partial.qid ? 1 : 2).map(url => ({
      url, title: 'synthetic title', snippet: 'private-marker-never-stored', score: -0.03,
      source: { index: 'FreeSerp Global', captured_at: capture, digest },
    }));
    return Response.json({ ok: true, ...geoProviderSettings, filters: { lang: 'en' }, query: target.query, count: results.length, results });
  };
  const batch = await collectGeoProvider(manifest, { fetcher: fakeFetch, now: () => at, pause: async ms => pauses.push(ms) });
  assert.equal(calls.length, 45);
  assert.equal(pauses.length, 44); assert.ok(pauses.every(ms => ms >= 1000)); assert.ok(pauses.includes(31_000));
  assert.equal(batch.observations[0].class, null); assert.equal(batch.observations[0].reason, 'insufficient-results');
  assert.equal(batch.observations[0].attempts, 2);
  assert.equal(batch.observations.slice(1).filter(row => row.class === 'A').length, 43);
  assert.ok(!JSON.stringify(batch).includes('private-marker'));
  const problem = manifest.targets[3];
  assert.equal(geoProviderPlausible(problem, { url: 'https://unrelated.net/', title: 'random lookup' }), false);
  const unavailable = await collectGeoProvider({ format: manifest.format, source: manifest.source, admitted: false, reason:'already-published' }, { fetcher: () => assert.fail('No second run should issue requests') });
  assert.equal(unavailable, null);
});

test('rate limiting pauses the entire panel immediately; repeated outage stops after two calls', async () => {
  const manifest=admit(storeFixture());
  let calls=0;
  const rateLimited=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async()=>{calls++;return new Response(null,{status:429,headers:{'retry-after':'60'}});}});
  assert.equal(calls,1);
  assert.equal(rateLimited.observations[0].reason,'provider-rate-limited');
  assert.equal(rateLimited.observations[0].attempts,1);
  assert.ok(rateLimited.observations.slice(1).every(row=>row.class===null&&row.reason==='not-attempted-provider-paused'&&row.attempts===0));
  const invalid=structuredClone(rateLimited);invalid.observations[1].attempts=2;invalid.observations[1].reason='provider-unavailable';
  assert.throws(()=>qualifyGeoProviderBatch(invalid,manifest,now),/pause sequence/);
  calls=0;
  const outage=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async()=>{calls++;return Response.json({ok:true,index:'sites',engine_fallback:true});}});
  assert.equal(calls,2);
  assert.equal(outage.observations[0].reason,'provider-outage');
  assert.ok(outage.observations.slice(1).every(row=>row.attempts===0));
  calls=0;
  const insufficient=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async address=>{calls++;const url=new URL(address);return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query:url.searchParams.get('q'),count:0,results:[]});}});
  assert.equal(calls,88);
  assert.ok(insufficient.observations.every(row=>row.class===null&&row.reason==='insufficient-results'&&row.attempts===2));
});

test('private durable publication preserves earlier web-search history and withholds partial rates', async () => {
  const store = storeFixture(), bucket = bucketFixture(), manifest = admit(store), partial = batchFor(manifest, true);
  const reserved = reserve(store, partial);
  const conflict = structuredClone(partial); conflict.observations[0].results[1].url += '/changed';
  assert.throws(() => reserve(store, conflict), /reserved/);
  bucket.fail = true; await assert.rejects(persistGeoProvider(bucket, reserved.batch, reserved.digest));
  assert.equal(geoProviderStatus(store, identity, seed).latest, null);
  bucket.fail = false; await persistGeoProvider(bucket, reserved.batch, reserved.digest);
  await recoverGeoProvider(bucket, store, identity, seed, policyDigest, catalogDigest, now + 1000, callback => callback(), projects, () => true);
  const receipt = geoProviderStatus(store, identity, seed).latest;
  assert.equal(receipt.observations, 43); assert.equal(receipt.requests, 45); assert.equal(receipt.medianCaptureAgeDays, 105);
  assert.equal(bucket.map.size, 1);
  assert.deepEqual(await readGeoProviderBatch(bucket, store, identity, seed, manifest.date), partial);
  assert.equal((await replayGeoProvider(bucket, store, identity, seed, partial, receipt)).created, false);
  await assert.rejects(replayGeoProvider(bucket, store, identity, seed, conflict, receipt));
  assert.equal(admit(store, '124:1').admitted, false);
  const prior = { projectId: projects[0].id, domain: projects[0].domains[0], observedAt: capture, hostedImport:{ source:'owner-qualified-web-search', date:'2026-09-06', scope:'current-root-policy' }, topThree:{ value:100, series:[{ observedAt:capture, value:100 }] }, coverage:{scope:'root-search',expected:4,observed:4,complete:true} };
  const baseline = { generatedAt:capture, outcomes:{ geoAwareness:[prior] } };
  const projection = overlayGeoProvider(store, baseline, at, policyDigest, projects);
  assert.equal(projection.hostedGeo.state, 'partial');
  const partialReceipt=readRefreshReceipt(store,'geo-freeserp');
  const evidence=outcomeProjection(projection,'geo-awareness',{receipt:partialReceipt,now:at}).source;
  assert.equal(evidence.state,'fresh');assert.equal(evidence.refreshState,'partial');
  assert.equal(evidence.resultCount,43);assert.equal(evidence.observedAt,at);
  assert.deepEqual(evidence.geoCoverage,{expected:44,observed:43,complete:false});
  assert.equal(evidence.lastSuccessAt,null);
  const expired=outcomeProjection(projection,'geo-awareness',{receipt:partialReceipt,now:new Date(now+7*86400000+1).toISOString()}).source;
  assert.equal(expired.state,'stale');assert.equal(expired.refreshState,'partial');
  assert.equal(outcomeProjection(projection,'geo-awareness',{receipt:{...partialReceipt,runId:'other'},now:at}).source.state,'unavailable');
  assert.deepEqual(projection.hostedGeo.coverage, { expected:44, observed:43, complete:false });
  const row = projection.outcomes.geoAwareness[0];
  assert.equal(row.topThree.value,null); assert.equal(row.pageOne.value,null);
  assert.equal(row.retainedGeo.hostedImport.source,'owner-qualified-web-search');
  assert.equal(row.observations[0].previousClass,null);assert.equal(row.medianCaptureAgeDays,105);
  assert.equal(projection.outcomes.geoAwareness[1].topThree.history,'baseline-only');
  const readiness=readinessObservations(projects,projection).filter(item=>item.projectId===projects[0].id&&item.source==='geoAwareness');
  assert.ok(readiness.every(item=>item.value===null && item.context.method.includes('FreeSerp Global')));
  assert.deepEqual(overlayGeoProvider(store,baseline,at,'d'.repeat(64),projects),baseline);
  const later=now+7*86_400_000, nextManifest=admit(store,'125:1',later), next=batchFor(nextManifest), paid=reserve(store,next,later);
  await persistGeoProvider(bucket,paid.batch,paid.digest);
  completeGeoProvider(store,paid.batch,paid.digest,projects,later);
  const nextRows=overlayGeoProvider(store,baseline,new Date(later).toISOString(),policyDigest,projects).outcomes.geoAwareness;
  assert.equal(nextRows[0].topThree.history,'baseline-only');
  assert.equal(nextRows[1].topThree.history,'comparable');
  assert.equal(nextRows[1].topThree.series.length,2);
});

test('metadata-layer seed isolation retains same-store batches and starts a fresh series; production reseed requires a fresh identity',async()=>{
  const store=storeFixture(),bucket=bucketFixture(),manifest=admit(store),first=batchFor(manifest),reserved=reserve(store,first);
  await persistGeoProvider(bucket,first,reserved.digest);completeGeoProvider(store,first,reserved.digest,projects,now);
  const newSeed='e'.repeat(64),newPolicy={...policy,seedDigest:newSeed},newPolicyDigest=snapshotDigest(newPolicy);
  assert.equal(admitGeoProvider(store,newPolicy,newPolicyDigest,projects,catalogDigest,'999:1',now+1000).admitted,false);
  const later=now+7*86400000,secondManifest=admitGeoProvider(store,newPolicy,newPolicyDigest,projects,catalogDigest,'999:1',later);
  const second={...batchFor(secondManifest),seedDigest:newSeed,policyDigest:newPolicyDigest};
  const claim=reserveGeoProvider(store,second,'999:1',identity,newSeed,newPolicyDigest,catalogDigest,later);
  await persistGeoProvider(bucket,second,claim.digest);completeGeoProvider(store,second,claim.digest,projects,later);
  store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:newSeed});
  assert.equal(geoProviderStatus(store,identity,newSeed).historicalRuns.length,1);
  assert.equal(geoProviderStatus(store,identity,newSeed).runs.length,1);
  assert.deepEqual(await readGeoProviderBatch(bucket,store,identity,seed,first.date),first);
  assert.equal(await readGeoProviderBatch(bucket,store,identity,newSeed,first.date),null);
  const projection=overlayGeoProvider(store,{generatedAt:at,outcomes:{}},new Date(later).toISOString(),newPolicyDigest,projects);
  assert.ok(projection.outcomes.geoAwareness.every(row=>row.topThree.history==='baseline-only'));
});

test('typed capture time and evidence limits reject invalid provider rows before publication', async () => {
  const manifest = admit(storeFixture());
  for (const captured_at of [0,'2026-02-30T10:20:30Z','2026-09-01T10:20:30']) {
    const batch = await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async address=>{
      const query=new URL(address).searchParams.get('q');
      const results=[{url:'https://public.net/',source:{index:'FreeSerp Global',captured_at,digest}}];
      return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query,count:1,results});
    }});
    assert.equal(batch.observations[0].reason,'provider-outage');
    assert.equal(batch.observations[0].results.length,0);
  }
  const batch = await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async address=>{
    const query=new URL(address).searchParams.get('q'),target=manifest.targets.find(item=>item.query===query);
    const results = [0,1].map(rank=>({url:'https://'+target.rootDomain+'/'+rank+'?sv=1&sig=fixture',source:{index:'FreeSerp Global',captured_at:capture,digest}}));
    return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query,count:2,results});
  }});
  assert.equal(batch.observations.filter(row=>row.class==='A').length,44);
  assert.ok(batch.observations.flatMap(row=>row.results).every(result=>result.queryRedacted&&!result.url.includes('?')));
  assert.ok(!JSON.stringify(batch).includes('sig=fixture'));
});

test('separate provider receipts, applicable stale legacy coverage, and zero qualified readings remain truthful', async()=>{
  const store=storeFixture(), bucket=bucketFixture(), manifest=admit(store);
  const prior={projectId:projects[0].id,domain:projects[0].domains[0],observedAt:null,coverage:{scope:'legacy-panel',expected:2,observed:0,complete:false,observedAt:null}};
  const historical={projectId:'legacy-subdomain',domain:'archive.example.net',status:'retained',observedAt:capture,coverage:{scope:'legacy-panel',expected:2,observed:2,complete:true,observedAt:capture}};
  const baseline={generatedAt:at,outcomes:{geoAwareness:[prior,historical]}};
  recordRefreshReceipt(store,{family:'geo',runId:'owner',state:'succeeded',startedAt:at,finishedAt:at,resultCount:44});
  const first=batchFor(manifest),claim=reserve(store,first);
  await persistGeoProvider(bucket,first,claim.digest);completeGeoProvider(store,first,claim.digest,projects,now);
  const success=outcomeProjection(overlayGeoProvider(store,baseline,at,policyDigest,projects),'geo-awareness',{receipt:readRefreshReceipt(store,'geo-freeserp'),now:at});
  assert.equal(success.source.state,'fresh');
  assert.equal(success.source.refreshState,'idle');
  assert.equal(success.source.resultCount,44);
  assert.equal(success.source.observedAt,at);
  assert.equal(success.source.coverageObservedAt,at);
  assert.deepEqual(success.source.geoCoverage,{expected:44,observed:44,complete:true});
  assert.deepEqual(success.rows.find(row=>row.projectId==='legacy-subdomain').coverage,historical.coverage);
  const selected=overlayGeoProvider(store,baseline,at,policyDigest,projects);
  const selectedReceipt=readRefreshReceipt(store,'geo-freeserp');
  const stale=outcomeProjection(selected,'geo-awareness',{receipt:selectedReceipt,now:new Date(now+7*86400000+1).toISOString()}).source;
  assert.equal(stale.state,'stale');assert.equal(stale.resultCount,44);
  const tampered=structuredClone(selected);tampered.outcomes.geoAwareness[0].hostedImport.seedDigest='f'.repeat(64);
  assert.equal(outcomeProjection(tampered,'geo-awareness',{receipt:selectedReceipt,now:at}).source.state,'unavailable');
  assert.equal(outcomeProjection(selected,'geo-awareness',{receipt:{...selectedReceipt,resultCount:43},now:at}).source.state,'unavailable');
  assert.equal(success.rows[0].coverage.legacy.expected,2);
  assert.equal(readRefreshReceipt(store,'geo').runId,'owner');
  const later=now+7*86400000,secondManifest=admit(store,'999:1',later),laterAt=new Date(later).toISOString();
  const empty=await collectGeoProvider(secondManifest,{now:()=>laterAt,pause:async()=>{},fetcher:async()=>new Response(null,{status:429})});
  const emptyClaim=reserve(store,empty,later);
  await persistGeoProvider(bucket,emptyClaim.batch,emptyClaim.digest);completeGeoProvider(store,emptyClaim.batch,emptyClaim.digest,projects,later);
  const failed=outcomeProjection(overlayGeoProvider(store,baseline,laterAt,policyDigest,projects),'geo-awareness',{receipt:readRefreshReceipt(store,'geo-freeserp'),now:laterAt});
  assert.equal(failed.source.state,'failed');
  assert.equal(failed.source.resultCount,0);assert.equal(failed.source.rootBatch.state,'unavailable');assert.equal(failed.source.rootBatch.observedAt,null);assert.equal(failed.source.rootBatch.attemptedAt,laterAt);
  assert.ok(failed.rows.filter(row=>row.hostedImport?.source===geoProvider).every(row=>row.observedAt===null&&row.classes.A===0&&row.status==='unavailable'));
  assert.equal(failed.rows[0].observations[0].lastGood.class,'A');
  const stored=store.getMetadata('cloud:geo-freeserp').value;
  stored.runs.at(-1).observedAt=laterAt;delete stored.runs.at(-1).attemptedAt;
  store.setMetadata('cloud:geo-freeserp',stored);
  assert.equal(geoProviderStatus(store,identity,seed).latest.observedAt,null);
  const replay=await replayGeoProvider(bucket,store,identity,seed,empty,stored.runs.at(-1));
  assert.equal(replay.observedAt,null);assert.equal(replay.created,false);
  assert.equal(overlayGeoProvider(store,baseline,laterAt,policyDigest,projects).hostedGeo.observedAt,null);
  assert.equal(readRefreshReceipt(store,'geo').runId,'owner');
  recordRefreshReceipt(store,{family:'geo',runId:'owner-next',state:'succeeded',startedAt:laterAt,finishedAt:laterAt,resultCount:44});
  assert.equal(readRefreshReceipt(store,'geo-freeserp').state,'failed');
  const denied=admit(store,'999:2',later+1000);
  assert.equal(denied.reason,'published-without-measurement');
  await assert.rejects(collectGeoProvider(denied,{fetcher:()=>assert.fail('No repeated collection')}),/no qualified publication/);
  const thirdTime=later+7*86400000,thirdManifest=admit(store,'1000:1',thirdTime),third=batchFor(thirdManifest),thirdClaim=reserve(store,third,thirdTime);
  await persistGeoProvider(bucket,thirdClaim.batch,thirdClaim.digest);completeGeoProvider(store,thirdClaim.batch,thirdClaim.digest,projects,thirdTime);
  const thirdAt=new Date(thirdTime).toISOString(),ownerAt=new Date(thirdTime+1000).toISOString();
  const newer={...baseline,hostedGeo:{date:ownerAt.slice(0,10),policyDigest,provenance:'owner-qualified-web-search'},outcomes:{geoAwareness:[{...prior,observedAt:ownerAt,hostedImport:{date:ownerAt.slice(0,10),policyDigest,scope:'current-root-policy',source:'owner-qualified-web-search'}}]}};
  const recovered=overlayGeoProvider(store,newer,ownerAt,policyDigest,projects);
  assert.equal(recovered.outcomes.geoAwareness[0].observations[0].previousClass,'A');
  assert.equal(recovered.outcomes.geoAwareness[0].retainedGeo.hostedImport.scope,'current-root-policy');
  assert.equal(recovered.hostedGeo.ownerRootBatch.provenance,'owner-qualified-web-search');
});

test('denied unpublished admission fails without re-running queries and consecutive outage spans queries',async()=>{
 const store=storeFixture(),manifest=admit(store);
 const denied=admit(store,'123:2',now+2*3600000);
 assert.equal(denied.reason,'admitted-without-publication');
 await assert.rejects(collectGeoProvider(denied,{fetcher:()=>assert.fail('No extra provider query')}),/no qualified publication/);
 let calls=0;
 const batch=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async address=>{
   calls++;
   if(calls>1)return new Response(null,{status:503});
   return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query:new URL(address).searchParams.get('q'),count:0,results:[]});
 }});
 assert.equal(calls,3);
 assert.equal(batch.observations[0].reason,'provider-unavailable');
 assert.equal(batch.observations[1].reason,'provider-outage');assert.equal(batch.observations[1].attempts,1);
 assert.ok(batch.observations.slice(2).every(row=>row.attempts===0));
});

test('query stripping preserves distinct original URL ranks sharing one redacted path',async()=>{
 const manifest=admit(storeFixture());
 let calls=0;
 const batch=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async address=>{
   calls++;
   const query=new URL(address).searchParams.get('q'),target=manifest.targets.find(row=>row.query===query);
   const results=[1,2].map(index=>({url:'https://'+target.rootDomain+'/watch?v='+index,source:{index:'FreeSerp Global',captured_at:capture,digest}}));
   return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query,count:2,results});
 }});
 assert.equal(calls,44);assert.ok(batch.observations.every(row=>row.class==='A'));
 assert.equal(batch.observations[0].results[0].url,batch.observations[0].results[1].url);
 assert.deepEqual(batch.observations[0].results.map(row=>row.rank),[1,2]);
 assert.ok(batch.observations[0].results.every(row=>row.queryRedacted));
});

test('both providers reject equivalent URLs but preserve repeated-name parameter order',async()=>{
 for(const provider of [geoProvider,tavilyProvider]){
 const manifest=admitGeoProvider(storeFixture(),policy,policyDigest,projects,catalogDigest,'123:1',now,provider);
 let calls=0;
 const batch=await collectGeoProvider(manifest,{apiKey:'fixture',now:()=>at,pause:async()=>{},fetcher:async (address,options)=>{
   calls++;
   const query=provider===tavilyProvider?JSON.parse(options.body).query:new URL(address).searchParams.get('q'),target=manifest.targets.find(row=>row.query===query),index=manifest.targets.indexOf(target);
   const root='https://'+target.rootDomain;
   const urls=[
     [root+'/watch#one',root+'/watch#two'],
     ['https://'+target.rootDomain.toUpperCase()+'/watch',root+'/watch'],
     [root+'/watch?q=%31&v=2',root+'/watch?v=2&q=1'],
     [root+'/watch?q=%31&q=2&v=1',root+'/watch?v=1&q=1&q=2'],
     [root+'/watch?q=1&q=2',root+'/watch?q=2&q=1'],
   ][index]??[root+'/watch?v=1',root+'/watch?v=2'];
   if(provider===tavilyProvider)return Response.json({query,usage:{credits:1},results:urls.map(url=>({url,score:.9,title:query,content:query}))});
   const results=urls.map(url=>({url,source:{index:'FreeSerp Global',captured_at:capture,digest}}));
   return Response.json({ok:true,...geoProviderSettings,filters:{lang:'en'},query,count:2,results});
 }});
 assert.equal(calls,48);
 assert.ok(batch.observations.slice(0,4).every(row=>row.class===null&&row.reason==='duplicate-result-evidence'&&row.attempts===2));
 assert.ok(batch.observations.slice(4).every(row=>row.class==='A'));
 }
});


test('Tavily admission and immutable data remain separate from earlier FreeSerp and owner evidence', async()=>{
  const store=storeFixture(),bucket=bucketFixture(),previous=admit(store),old=batchFor(previous,true),oldReservation=reserve(store,old);
  await persistGeoProvider(bucket,oldReservation.batch,oldReservation.digest);
  completeGeoProvider(store,oldReservation.batch,oldReservation.digest,projects,now);
  const active=admitGeoProvider(store,policy,policyDigest,projects,catalogDigest,'124:1',now,tavilyProvider);
  assert.equal(active.source,tavilyProvider);assert.equal(active.format,geoProviderDefinition(tavilyProvider).targetFormat);assert.equal(active.targets.length,44);
  const base={generatedAt:at,hostedGeo:{date:active.date,source:'owner-qualified-web-search'},outcomes:{geoAwareness:[]}};
  const pending=overlayGeoProvider(store,base,at,policyDigest,projects,tavilyProvider);
  assert.equal(pending.hostedGeo.state,'pending');assert.equal(pending.hostedGeo.source,tavilyProvider);assert.equal(pending.hostedGeo.observations,0);assert.equal(pending.hostedGeo.priorIndependentBatch.source,geoProvider);assert.equal(pending.outcomes.geoAwareness.length,11);
  assert.ok(pending.outcomes.geoAwareness.every(row=>row.status==='unavailable'&&row.coverage.observed===0&&row.topThree.value===null));
  assert.equal(overlayGeoProvider(store,base,new Date(now+91*60_000).toISOString(),policyDigest,projects,tavilyProvider).hostedGeo.state,'unavailable');
  assert.throws(()=>reserveGeoProvider(store,old,old.runId,identity,seed,policyDigest,catalogDigest,now,tavilyProvider),/Wrong GEO provider/);
  const calls=[];
  const collected=await collectGeoProvider(active,{apiKey:'fixture-key',now:()=>at,pause:async()=>{},fetcher:async(address,options)=>{
    assert.equal(address,'https://api.tavily.com/search');assert.equal(options.method,'POST');assert.equal(options.redirect,'error');assert.equal(options.headers.authorization,'Bearer fixture-key');
    const body=JSON.parse(options.body),target=active.targets.find(row=>row.query===body.query);assert.ok(target);
    for(const [key,value] of Object.entries(tavilyProviderSettings))assert.equal(body[key],value);
    calls.push(target.qid);
    return Response.json({query:body.query.toUpperCase(),usage:{credits:1},results:[0,1].map(rank=>({url:`https://${target.rootDomain}/${rank}?private=secret-marker`,title:target.query,content:'private text never stored',score:0.95-rank*0.1}))});
  }});
  assert.equal(calls.length,44);assert.equal(collected.source,tavilyProvider);assert.equal(collected.format,geoProviderDefinition(tavilyProvider).batchFormat);
  assert.ok(collected.observations.every(row=>row.class==='A'&&row.attempts===1&&/^[a-f0-9]{64}$/.test(row.responseDigest)&&row.results.every(result=>typeof result.score==='number'&&!('captureAt' in result)&&!('captureDigest' in result))));
  assert.doesNotMatch(JSON.stringify(collected),/fixture-key|secret-marker|private text/);
  const reserved=reserveGeoProvider(store,collected,collected.runId,identity,seed,policyDigest,catalogDigest,now,tavilyProvider);
  await persistGeoProvider(bucket,reserved.batch,reserved.digest);const receipt=completeGeoProvider(store,reserved.batch,reserved.digest,projects,now);
  assert.equal(receipt.medianCaptureAgeDays,null);assert.equal(receipt.observations,44);
  assert.deepEqual(await readGeoProviderBatch(bucket,store,identity,seed,old.date),old);
  assert.deepEqual(await readGeoProviderBatch(bucket,store,identity,seed,collected.date,tavilyProvider),collected);
  const current=overlayGeoProvider(store,base,at,policyDigest,projects,tavilyProvider);
  assert.equal(current.hostedGeo.source,tavilyProvider);assert.equal(current.hostedGeo.priorIndependentBatch.source,geoProvider);assert.equal(current.hostedGeo.ownerRootBatch.source,'owner-qualified-web-search');assert.equal(current.outcomes.geoAwareness[0].topThree.series.length,1);assert.equal(current.outcomes.geoAwareness[0].medianCaptureAgeDays,null);
  assert.equal(readRefreshReceipt(store,'geo-tavily').state,'succeeded');assert.equal(readRefreshReceipt(store,'geo-freeserp').state,'failed');
});

test('Tavily stops on quota or auth denial and a malformed cell cannot poison later unaffected queries',async()=>{
  const active=admitGeoProvider(storeFixture(),policy,policyDigest,projects,catalogDigest,'125:1',now,tavilyProvider);
  await assert.rejects(collectGeoProvider(active,{apiKey:'',fetcher:()=>assert.fail('missing key must not make a request')}),/authorization missing/);
  for(const [status,reason] of [[401,'provider-auth-unavailable'],[429,'provider-rate-limited'],[432,'provider-quota-exhausted']]){
    let calls=0;const result=await collectGeoProvider(active,{apiKey:'fixture',now:()=>at,pause:async()=>{},fetcher:async()=>{calls++;return new Response(null,{status});}});
    assert.equal(calls,1);assert.equal(result.observations[0].reason,reason);assert.ok(result.observations.slice(1).every(row=>row.attempts===0));
  }
  for(const response of [()=>Response.json({usage:{credits:2}}),()=>Response.json({}),()=>new Response('invalid JSON',{headers:{'content-type':'application/json'}}),()=>Response.json({usage:{credits:2}},{status:500}),()=>Response.json({},{status:503})]){
    let calls=0;const result=await collectGeoProvider(active,{apiKey:'fixture',now:()=>at,pause:async()=>{},fetcher:async()=>{calls++;return response();}});
    assert.equal(calls,1);assert.equal(result.observations[0].reason,'provider-credit-unverified');assert.ok(result.observations.slice(1).every(row=>row.attempts===0));
  }
  let calls=0;const result=await collectGeoProvider(active,{apiKey:'fixture',now:()=>at,pause:async()=>{},fetcher:async(_url,options)=>{
    calls++;const query=JSON.parse(options.body).query,target=active.targets.find(row=>row.query===query);
    if(target===active.targets[0])return Response.json({query,usage:{credits:1},results:[{url:calls===1?'https://tavily.com/knowledge/company/test':'https://tavily.com/%6Bnowledge/company/test',score:.9,title:'synthesized record',content:'test'}]});
    return Response.json({query,usage:{credits:1},results:[0,1].map(rank=>({url:`https://${target.rootDomain}/${rank}`,title:query,content:query,score:.9}))});
  }});
  assert.equal(calls,45);assert.equal(result.observations[0].reason,'invalid-response');assert.equal(result.observations[0].attempts,2);assert.ok(result.observations.slice(1).every(row=>row.class==='A'));
});

test('explicit providers pending before publication keep seeded root and legacy coverage historical',()=>{
  const store=storeFixture();
  const legacy={scope:'legacy-panel',expected:4,observed:4,complete:true,observedAt:at};
  const seeded={generatedAt:at,outcomes:{geoAwareness:[
    {projectId:projects[0].id,name:projects[0].name,domain:projects[0].domains[0],status:'top-three',observedAt:at,coverage:{...legacy,scope:'root-search'},topThree:{value:100,series:[]}},
    {projectId:projects[1].id,observedAt:at,coverage:legacy},
    {projectId:projects[2].id,observedAt:null,coverage:{...legacy,observedAt:null,observed:0,complete:false}},
  ]}};
  for(const source of [geoProvider,tavilyProvider,'invalid-setting']){
    const projected=overlayGeoProvider(store,seeded,at,policyDigest,projects,source);
    assert.equal(projected.hostedGeo.observations,0);assert.equal(projected.outcomes.geoAwareness[0].status,'retained');assert.equal(projected.outcomes.geoAwareness[0].coverage.scope,'historical-panel');
  }
  assert.equal(overlayGeoProvider(store,seeded,at,policyDigest,projects),seeded);
  admitGeoProvider(store,policy,policyDigest,projects,catalogDigest,'125:1',now,tavilyProvider);
  const projected=overlayGeoProvider(store,seeded,at,policyDigest,projects,tavilyProvider);
  assert.equal(projected.outcomes.geoAwareness[1].coverage.observed,0);assert.deepEqual(projected.outcomes.geoAwareness[1].coverage.legacy,legacy);
  assert.deepEqual(projected.outcomes.geoAwareness[2].coverage.legacy,seeded.outcomes.geoAwareness[2].coverage);
});

test('Tavily v2 recovers proven positive listing and category relevance without rewriting the prior 42/44 panel', async () => {
  const store = storeFixture(), bucket = bucketFixture();
  const fixtureProjects = structuredClone(projects);
  fixtureProjects[0].domains = ['karte.cc'];
  fixtureProjects[0].repositoryUrl = 'https://github.com/sarthakagrawal927/linkchat';
  const fixturePolicy = structuredClone(policy);
  fixturePolicy.roots[0].rootDomain = 'karte.cc';
  fixturePolicy.roots[0].queries[0].text = 'karte.cc';
  fixturePolicy.roots[1].queries[2].text = 'meaningful hobby discovery planner';
  const fixtureDigest = snapshotDigest(fixturePolicy);
  const oldSource = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '123:1', now, tavilyProvider);
  const hit = (url, title = '', content = '') => ({ url, title, content, score: 0.9 });
  const lookup = (source, calls) => async (address, options) => {
    assert.equal(address, 'https://api.tavily.com/search');
    const body = JSON.parse(options.body);
    const target = source.targets.find(row => row.query === body.query);
    assert.ok(target);
    for (const [key, value] of Object.entries(tavilyProviderSettings)) assert.equal(body[key], value);
    calls.push(target.qid);
    let results = [hit('https://' + target.rootDomain + '/'), hit('https://' + target.rootDomain + '/docs')];
    if (body.query === 'karte.cc') results = [hit(fixtureProjects[0].repositoryUrl), hit('https://www.dict.cc/')];
    if (body.query === 'meaningful hobby discovery planner') results = [
      hit('https://lifedesk.me/hobby-project-planner', 'Hobby project planner'),
      hit('https://insiderbits.com/apps/hobby-finder-app', 'Hobby finder app'),
      hit('https://unrelated.net/discover-planning', 'Discover journey planning'),
    ];
    return Response.json({ query: body.query, usage: { credits: 1 }, results });
  };
  async function publish(source, batch) {
    const reserved = reserveGeoProvider(store, batch, batch.runId, identity, seed, fixtureDigest, catalogDigest, now, source);
    await persistGeoProvider(bucket, reserved.batch, reserved.digest);
    return completeGeoProvider(store, reserved.batch, reserved.digest, fixtureProjects, now);
  }
  const oldCalls = [];
  const oldBatch = await collectGeoProvider(oldSource, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: lookup(oldSource, oldCalls) });
  assert.equal(oldCalls.length, 46);
  const oldReceipt = await publish(tavilyProvider, oldBatch);
  assert.equal(oldReceipt.observations, 42);
  const newSource = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '124:1', now, tavilyRichProvider);
  const newCalls = [];
  const newBatch = await collectGeoProvider(newSource, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: lookup(newSource, newCalls) });
  assert.equal(newCalls.length, 44);
  assert.equal(newBatch.observations.find(row => row.query === 'karte.cc').class, 'B');
  const category = newBatch.observations.find(row => row.query === 'meaningful hobby discovery planner');
  assert.equal(category.class, 'C');
  assert.deepEqual(category.results.map(row => row.plausible), [true, true, false]);
  const invalidMode = structuredClone(newBatch);
  for (const kind of ['brand', 'exact-domain']) {
    const target = newSource.targets.find(row => row.kind === kind);
    const row = invalidMode.observations.find(item => item.qid === target.qid);
    row.attempts = 2;
    row.retrieval = 'raw-content-requested';
    assert.throws(() => qualifyGeoProviderBatch(invalidMode, newSource, now), /retrieval mode/);
    row.attempts = 1;
    row.retrieval = 'snippet';
  }
  const newReceipt = await publish(tavilyRichProvider, newBatch);
  assert.equal(newReceipt.observations, 44);
  assert.equal(readRefreshReceipt(store, 'geo-tavily').state, 'failed');
  assert.equal(readRefreshReceipt(store, 'geo-tavily-v2').state, 'succeeded');
  assert.equal(snapshotDigest(await readGeoProviderBatch(bucket, store, identity, seed, oldBatch.date, tavilyProvider)), oldReceipt.digest);
  assert.equal(snapshotDigest(await readGeoProviderBatch(bucket, store, identity, seed, newBatch.date, tavilyRichProvider)), newReceipt.digest);
  const dashboard = overlayGeoProvider(store, { generatedAt: at, outcomes: { geoAwareness: [] } }, at, fixtureDigest, fixtureProjects, tavilyRichProvider);
  assert.equal(dashboard.hostedGeo.source, tavilyRichProvider);
  assert.equal(dashboard.hostedGeo.priorIndependentBatch.source, tavilyProvider);
  assert.equal(dashboard.hostedGeo.priorIndependentBatch.observations, 42);
  assert.equal(dashboard.outcomes.geoAwareness[0].retainedProviderGeo.hostedImport.source, tavilyProvider);
  assert.equal(admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '125:1', now, tavilyRichProvider).admitted, false);
});

test('Tavily v2 only enriches insufficient relevance on the same exact query and never pools distant page terms', async () => {
  const manifest = admitGeoProvider(storeFixture(), policy, policyDigest, projects, catalogDigest, '124:1', now, tavilyRichProvider);
  const target = manifest.targets.find(row => row.kind === 'category');
  target.query = 'meaningful hobby discovery planner';
  const calls = [];
  const batch = await collectGeoProvider(manifest, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: async (address, options) => {
    const body = JSON.parse(options.body);
    const current = manifest.targets.find(row => row.query === body.query);
    assert.equal(address, 'https://api.tavily.com/search');
    assert.ok(current);
    for (const [key, value] of Object.entries(tavilyProviderSettings)) {
      if (key !== 'include_raw_content') assert.equal(body[key], value);
    }
    calls.push({ query: body.query, mode: body.include_raw_content });
    const results = current === target ? [
      { url: 'https://competitor.net/one', title: 'First', content: 'A guide', raw_content: body.include_raw_content ? 'Find new hobbies with this guide. private-marker' : null, score: 0.9 },
      { url: 'https://competitor.net/two', title: 'Second', content: 'A guide', raw_content: body.include_raw_content ? 'A planner for hobbies. private-marker' : null, score: 0.8 },
      { url: 'https://unrelated.net/', title: 'Unrelated', content: '', raw_content: body.include_raw_content ? 'hobbies ' + 'x'.repeat(600) + 'planning' : null, score: 0.7 },
    ] : [0, 1].map(index => ({ url: 'https://' + current.rootDomain + '/' + index, title: current.query, content: current.query, score: 0.9 }));
    return Response.json({ query: body.query, usage: { credits: 1 }, results });
  } });
  const row = batch.observations.find(item => item.qid === target.qid);
  assert.equal(calls.length, 45);
  assert.deepEqual(calls.filter(call => call.query === target.query).map(call => call.mode), [false, 'text']);
  assert.equal(row.attempts, 2);
  assert.equal(row.retrieval, 'raw-content-requested');
  assert.equal(row.class, 'C');
  assert.deepEqual(row.results.map(result => result.plausible), [true, true, false]);
  assert.doesNotMatch(JSON.stringify(batch), /private-marker|raw_content/);
  const invalid = structuredClone(batch);
  invalid.observations.find(item => item.qid === target.qid).attempts = 1;
  assert.throws(() => qualifyGeoProviderBatch(invalid, manifest, now), /retrieval mode/);
});

test('a lone canonical root listing qualifies v2, but a lone issue or pull request does not', () => {
  const target = admit(storeFixture()).targets[0];
  for (const url of [target.repositoryUrl, target.repositoryUrl + '/', 'https://' + target.rootDomain + '/']) {
    const rows = [{ rank: 1, url, plausible: true }];
    assert.equal(geoProviderClass(target, rows, tavilyProvider), null);
    assert.equal(geoProviderClass(target, rows, tavilyRichProvider), url.startsWith('https://' + target.rootDomain) ? 'A' : 'B');
  }
  for (const path of ['/issues/1', '/pull/2', '/tree/main']) {
    const listing = { rank: 1, url: target.repositoryUrl + path, plausible: true };
    assert.equal(geoProviderClass(target, [listing], tavilyRichProvider), null);
    assert.equal(geoProviderClass(target, [listing, { rank: 2, url: 'https://elsewhere.net/', plausible: true }], tavilyProvider), 'B');
  }
});

test('raw proximity windows cannot turn partial word boundaries into matching intent tokens', () => {
  const target = { ...admit(storeFixture()).targets[2], query: 'meaningful hobby discovery planner' };
  const hit = { url: 'https://unrelated.net/', title: 'astronomy', snippet: '' };
  const boundary = 'hobby astronomy'.padEnd(396, ' ') + 'planet';
  const endBoundary = ' '.repeat(11_700) + 'hobby astronomy'.padEnd(296, ' ') + 'planet';
  assert.equal(geoProviderPlausible(target, { ...hit, raw_content: boundary }, tavilyRichProvider), false);
  assert.equal(geoProviderPlausible(target, { ...hit, raw_content: endBoundary }, tavilyRichProvider), false);
  assert.equal(geoProviderPlausible(target, { ...hit, raw_content: 'hobby astronomy'.padEnd(396, ' ') + 'plan' }, tavilyRichProvider), true);
  for (const content of ['hobby astronomy'.padEnd(396, ' ') + 'planİng', ' '.repeat(11_700) + 'hobby astronomy'.padEnd(296, ' ') + 'planİng']) {
    assert.equal(geoProviderPlausible(target, { ...hit, raw_content: content }, tavilyRichProvider), false);
  }
});


test('title and snippet metadata never manufacture a complete token or skip a necessary retry', async () => {
  for (const [field, limit] of [['title', 300], ['content', 1800]]) {
    const manifest = admitGeoProvider(storeFixture(), policy, policyDigest, projects, catalogDigest, '124:1', now, tavilyRichProvider);
    const target = manifest.targets.find(row => row.kind === 'category');
    target.query = 'meaningful hobby discovery planner';
    const calls = [];
    const partial = 'hobby astronomy'.padEnd(limit - 4, ' ') + 'planet';
    const complete = 'hobby astronomy'.padEnd(limit - 4, ' ') + 'plan';
    const hit = { url: 'https://unrelated.net/', title: '', snippet: '' };
    const metadataKey = field === 'content' ? 'snippet' : field;
    assert.equal(geoProviderPlausible(target, { ...hit, [metadataKey]: partial }, tavilyRichProvider), false);
    assert.equal(geoProviderPlausible(target, { ...hit, [metadataKey]: complete }, tavilyRichProvider), true);
    const batch = await collectGeoProvider(manifest, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: async (_address, options) => {
      const body = JSON.parse(options.body);
      const current = manifest.targets.find(row => row.query === body.query);
      calls.push({ query: body.query, raw: body.include_raw_content });
      const results = current === target ? [
        { url: 'https://competitor.net/hobby-planner', title: 'Hobby planning', content: '', score: 0.9 },
        { url: 'https://unrelated.net/', title: '', content: '', [field]: partial, score: 0.8 },
      ] : [0, 1].map(index => ({ url: 'https://' + current.rootDomain + '/' + index, title: current.query, content: current.query, score: 0.9 }));
      return Response.json({ query: body.query, usage: { credits: 1 }, results });
    } });
    const reading = batch.observations.find(row => row.qid === target.qid);
    assert.equal(reading.class, null);
    assert.equal(reading.reason, 'insufficient-plausible-results');
    assert.equal(reading.retrieval, 'raw-content-requested');
    assert.equal(batch.observations.filter(row => row.class !== null).length, 43);
    assert.deepEqual(calls.filter(call => call.query === target.query).map(call => call.raw), [false, 'text']);
  }
});


test('brand evidence stays within each field and exact domains cannot be manufactured at punctuation or Unicode cutoffs', async () => {
  const manifest = admitGeoProvider(storeFixture(), policy, policyDigest, projects, catalogDigest, '124:1', now, tavilyRichProvider);
  const brand = manifest.targets.find(row => row.kind === 'brand');
  brand.query = 'codevetter';
  brand.brandNames = ['codevetter'];
  const domain = manifest.targets.find(row => row.kind === 'exact-domain');
  domain.query = 'example.com';
  domain.rootDomain = 'example.com';
  const unrelated = 'https://unrelated.net/';
  const incompleteBrand = { title: 'code proj'.padStart(300) + 'ect', content: 'vetter' };
  assert.equal(geoProviderPlausible(brand, { url: unrelated, title: incompleteBrand.title, snippet: incompleteBrand.content }, tavilyRichProvider), false);
  assert.equal(geoProviderPlausible(brand, { url: unrelated, title: 'Code Vetter', snippet: '' }, tavilyRichProvider), true);
  const incompleteDomain = (limit, continuation) => 'İ' + 'example.com'.padStart(limit - 2) + continuation;
  for (const [field, limit] of [['title', 300], ['snippet', 1800]]) {
    for (const continuation of ['.evil', '-evil']) {
      assert.equal(geoProviderPlausible(domain, { url: unrelated, [field]: incompleteDomain(limit, continuation) }, tavilyRichProvider), false);
    }
    assert.equal(geoProviderPlausible(domain, { url: unrelated, [field]: 'example.com'.padStart(limit) }, tavilyRichProvider), true);
  }
  const calls = [];
  const batch = await collectGeoProvider(manifest, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: async (_address, options) => {
    const body = JSON.parse(options.body);
    const current = manifest.targets.find(row => row.query === body.query);
    calls.push({ query: body.query, raw: body.include_raw_content });
    const fixtures = current === brand ? [incompleteBrand, incompleteBrand] : current === domain ? [
      { title: incompleteDomain(300, '.evil'), content: '' },
      { title: '', content: incompleteDomain(1800, '-evil') },
    ] : null;
    const results = fixtures ? fixtures.map((fixture, index) => ({ url: unrelated + index, score: 0.9, ...fixture })) :
      [0, 1].map(index => ({ url: 'https://' + current.rootDomain + '/' + index, title: current.query, content: current.query, score: 0.9 }));
    return Response.json({ query: body.query, usage: { credits: 1 }, results });
  } });
  for (const target of [brand, domain]) {
    const reading = batch.observations.find(row => row.qid === target.qid);
    assert.equal(reading.class, null);
    assert.equal(reading.reason, 'insufficient-plausible-results');
    assert.deepEqual(calls.filter(call => call.query === target.query).map(call => call.raw), [false, false]);
  }
  assert.equal(batch.observations.filter(row => row.class !== null).length, 42);
});


test('Tavily v3 verifies a sole plausible moved GitHub repository against the current public repository ID without changing rank', async () => {
  const store = storeFixture(), bucket = bucketFixture();
  const fixtureProjects = structuredClone(projects);
  fixtureProjects[0].domains = ['karte.cc'];
  fixtureProjects[0].repositoryUrl = 'https://github.com/Significant-Hobbies/karte';
  const fixturePolicy = structuredClone(policy);
  fixturePolicy.roots[0].rootDomain = 'karte.cc';
  fixturePolicy.roots[0].queries[1].text = 'karte.cc';
  const fixtureDigest = snapshotDigest(fixturePolicy);
  const oldUrl = 'https://github.com/sarthakagrawal927/linkchat';
  const canonicalUrl = fixtureProjects[0].repositoryUrl;
  const repositoryId = 1173915970, oldApi = 'https://api.github.com/repos/sarthakagrawal927/linkchat', canonicalApi = 'https://api.github.com/repos/Significant-Hobbies/karte';
  const oldLocation = 'https://api.github.com/repositories/' + repositoryId;
  const canonical = { id: repositoryId, full_name: 'Significant-Hobbies/karte', html_url: canonicalUrl, private: false };
  const oldManifest = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '123:1', now, tavilyRichProvider);
  const newManifest = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '124:1', now, tavilyTransferProvider);
  const evidence = (url, content = '') => ({ url, content, title: '', score: 0.9 });

  async function collect(manifest, overrides = {}) {
    const calls = [];
    const batch = await collectGeoProvider(manifest, { apiKey: 'fixture-private-key', now: () => at, pause: async () => {}, fetcher: async (address, options) => {
      calls.push(address);
      if (address === 'https://api.tavily.com/search') {
        const body = JSON.parse(options.body);
        const target = manifest.targets.find(row => row.query === body.query);
        assert.ok(target);
        const results = target.query === 'karte.cc'
          ? [evidence(overrides.oldUrl ?? oldUrl, 'Karte has a profile at karte.cc'), evidence('https://unrelated.net/other')]
          : [evidence('https://' + target.rootDomain + '/'), evidence('https://' + target.rootDomain + '/docs')];
        return Response.json({ query: body.query, usage: { credits: 1 }, results });
      }
      assert.equal(options.headers.authorization, undefined);
      assert.equal(options.body, undefined);
      if (address === oldApi) {
        assert.equal(options.redirect, 'manual');
        return new Response(null, { status: overrides.status ?? 301, headers: { location: overrides.location ?? oldLocation } });
      }
      assert.equal(address, canonicalApi);
      assert.equal(options.redirect, 'error');
      return Response.json({ ...canonical, ...overrides.canonical });
    }});
    return { batch, calls, row: batch.observations.find(row => row.query === 'karte.cc') };
  }
  const previous = await collect(oldManifest);
  assert.equal(previous.row.class, null);
  assert.equal(previous.calls.length, 45);
  const current = await collect(newManifest);
  assert.equal(current.row.class, 'B');
  assert.equal(current.row.attempts, 2);
  assert.equal(current.row.results[0].url, oldUrl);
  assert.equal(current.row.results[0].rank, 1);
  assert.equal(current.row.results[0].repositoryTransfer.repositoryId, repositoryId);
  assert.equal(current.row.results[0].repositoryTransfer.canonicalUrl, canonicalUrl);
  assert.equal(current.calls.filter(address => address === 'https://api.tavily.com/search').length, 45);
  assert.deepEqual(current.calls.filter(address => address.startsWith('https://api.github.com')), [oldApi, canonicalApi]);
  assert.doesNotMatch(JSON.stringify(current.batch), /fixture-private-key/);
  for (const overrides of [
    { status: 302 },
    { location: 'https://evil.invalid/repositories/' + repositoryId },
    { location: oldLocation + '?token=private' },
    { canonical: { id: repositoryId + 1 } },
    { canonical: { private: true } },
    { canonical: { html_url: 'https://github.com/another/karte' } },
    { canonical: { full_name: 'another/karte' } },
    { oldUrl: oldUrl + '/issues/1' },
    { oldUrl: oldUrl + '?token=private' },
  ]) {
    const invalid = await collect(newManifest, overrides);
    assert.equal(invalid.row.class, null, JSON.stringify(overrides));
    assert.equal(invalid.row.results[0].repositoryTransfer, undefined);
    assert.ok(invalid.calls.length <= 47);
  }
  for (const change of [
    row => row.attempts = 1,
    row => row.repositoryIdentityRequests = 1,
    row => row.results[0].repositoryTransfer.canonicalUrl = 'https://github.com/another/karte',
    row => row.results[0].repositoryTransfer.redirectStatus = 302,
    row => row.results[0].repositoryTransfer.repositoryId = 0,
    row => row.results[0].repositoryTransfer.repositoryId = repositoryId + 1,
    row => row.results[0].repositoryTransfer.redirectLocation = 'https://api.github.com/repositories/' + (repositoryId + 1),
    row => row.results[0].url = 'https://github.com/other/valid-path',
    row => row.results[0].repositoryTransfer.canonicalResponseDigest = 'invalid',
    row => row.results[0].url = oldUrl + '/issues/1',
    row => row.results[1].plausible = true,
  ]) {
    const tampered = structuredClone(current.batch);
    change(tampered.observations.find(row => row.query === 'karte.cc'));
    assert.throws(() => qualifyGeoProviderBatch(tampered, newManifest, now), /repository transfer evidence/);
  }
  async function publish(source, batch) {
    const reserved = reserveGeoProvider(store, batch, batch.runId, identity, seed, fixtureDigest, catalogDigest, now, source);
    await persistGeoProvider(bucket, reserved.batch, reserved.digest);
    return completeGeoProvider(store, reserved.batch, reserved.digest, fixtureProjects, now);
  }
  const earlierManifest = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '121:1', now, tavilyProvider);
  const freeserpManifest = admitGeoProvider(store, fixturePolicy, fixtureDigest, fixtureProjects, catalogDigest, '122:1', now, geoProvider);
  const earlier = await collect(earlierManifest);
  await publish(tavilyProvider, earlier.batch);
  await publish(geoProvider, { ...batchFor(freeserpManifest), policyDigest: fixtureDigest });
  const oldReceipt = await publish(tavilyRichProvider, previous.batch);
  const newReceipt = await publish(tavilyTransferProvider, current.batch);
  assert.equal(oldReceipt.observations, 43);
  assert.equal(newReceipt.observations, 44);
  assert.equal(newReceipt.requests, 45);
  assert.equal(newReceipt.repositoryIdentityRequests, 2);
  assert.deepEqual(validateGeoPublicationReceipt(current.batch, newReceipt), newReceipt);
  for (const changed of [
    { digest: 'c'.repeat(64) }, { runId: '125:1' }, { ownerStoreId: 'production-other' },
    { seedDigest: 'd'.repeat(64) }, { policyDigest: 'e'.repeat(64) }, { date: '2026-12-21' },
    { observations: 43 }, { requests: 44 }, { roots: 10 }, { repositoryIdentityRequests: 1 },
  ]) assert.throws(() => validateGeoPublicationReceipt(current.batch, { ...newReceipt, ...changed }), /Invalid GEO.*receipt/);
  assert.equal(readRefreshReceipt(store, 'geo-tavily-v2').state, 'failed');
  assert.equal(readRefreshReceipt(store, 'geo-tavily-v3').state, 'succeeded');
  assert.equal(snapshotDigest(await readGeoProviderBatch(bucket, store, identity, seed, previous.batch.date, tavilyRichProvider)), oldReceipt.digest);
  assert.equal(snapshotDigest(await readGeoProviderBatch(bucket, store, identity, seed, current.batch.date, tavilyTransferProvider)), newReceipt.digest);
  const dashboard = overlayGeoProvider(store, { generatedAt: at, outcomes: { geoAwareness: [] } }, at, fixtureDigest, fixtureProjects, tavilyTransferProvider);
  assert.equal(dashboard.hostedGeo.source, tavilyTransferProvider);
  assert.equal(dashboard.hostedGeo.priorIndependentBatch.source, tavilyRichProvider);
  assert.equal(dashboard.hostedGeo.earlierIndependentBatch.source, tavilyProvider);
  assert.deepEqual(dashboard.hostedGeo.olderIndependentBatches.map(batch => batch.source), [geoProvider]);
  assert.equal(dashboard.hostedGeo.coverage.complete, true);
});


test('Tavily v3 rejects an unbounded identity manifest before network access and bounds all eleven eligible repository lookups', async () => {
  const manifest = admitGeoProvider(storeFixture(), policy, policyDigest, projects, catalogDigest, '126:1', now, tavilyTransferProvider);
  const malformed = structuredClone(manifest);
  malformed.targets.find(row => row.kind === 'brand').kind = 'exact-domain';
  await assert.rejects(collectGeoProvider(malformed, { apiKey: 'fixture', fetcher: () => assert.fail('Invalid manifest must fail before any requests') }), /Invalid repository identity GEO target panel/);

  const calls = [];
  const batch = await collectGeoProvider(manifest, { apiKey: 'fixture', now: () => at, pause: async () => {}, fetcher: async (address, options) => {
    calls.push(address);
    if (address === 'https://api.tavily.com/search') {
      const body = JSON.parse(options.body), target = manifest.targets.find(row => row.query === body.query);
      const results = target.kind === 'exact-domain'
        ? [{ url: 'https://github.com/legacy/' + target.product, title: target.rootDomain, content: target.rootDomain, score: 0.9 }]
        : [{ url: 'https://' + target.rootDomain + '/', title: '', content: '', score: 0.9 }];
      return Response.json({ query: body.query, usage: { credits: 1 }, results });
    }
    assert.equal(options.headers.authorization, undefined);
    if (address.startsWith('https://api.github.com/repos/legacy/')) return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/123' } });
    const target = manifest.targets.find(row => address === 'https://api.github.com/repos/fixture/' + row.product);
    assert.ok(target);
    return Response.json({ id: 123, full_name: 'fixture/' + target.product, html_url: target.repositoryUrl, private: false });
  }});
  assert.equal(calls.filter(address => address === 'https://api.tavily.com/search').length, 55);
  assert.equal(calls.filter(address => address.startsWith('https://api.github.com')).length, 22);
  assert.equal(batch.observations.reduce((total,row)=>total+row.repositoryIdentityRequests,0),22);
  assert.equal(batch.observations.filter(row => row.class === 'B').length, 11);
  assert.equal(batch.observations.filter(row => row.class === 'A').length, 33);
});

test('selected GEO panel expires with the oldest qualified query while retaining the latest observation', async () => {
  const store=storeFixture(), manifest=admit(store), batch=batchFor(manifest);
  const later=now+120_000, laterAt=new Date(later).toISOString();
  for(const observation of batch.observations.slice(1)) observation.observedAt=laterAt;
  const claim=reserve(store,batch,later);
  completeGeoProvider(store,claim.batch,claim.digest,projects,later);
  const read=clock=>{
    const asOf=new Date(clock).toISOString(), projection=overlayGeoProvider(store,{generatedAt:at,outcomes:{}},asOf,policyDigest,projects);
    return outcomeProjection(projection,'geo-awareness',{receipt:readRefreshReceipt(store,'geo-freeserp'),now:asOf}).source;
  };
  const current=read(now+7*86400000);
  assert.equal(current.state,'fresh');assert.equal(current.rootBatch.state,'fresh');
  assert.equal(current.observedAt,laterAt);assert.equal(current.coverageObservedAt,at);
  const expired=read(now+7*86400000+60_000);
  assert.equal(expired.state,'stale');assert.equal(expired.rootBatch.state,'stale');
  assert.equal(expired.rootBatch.observedAt,laterAt);assert.equal(expired.resultCount,44);
});
