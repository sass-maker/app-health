import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { readinessObservations } from '../lib/dashboard-backend/readiness.mjs';
import { geoProvider, geoProviderBatchFormat, geoProviderSettings, geoProviderPlausible, geoProviderClass, geoResultUrl, qualifyGeoProviderBatch } from '../cloudflare/geo-provider-contract.mjs';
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
const result = (rank, url, plausible = true) => ({ rank, url, plausible, captureAt: capture, captureDigest: digest });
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
  assert.equal(admit(store, '123:2').admitted, false);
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
  const unavailable = await collectGeoProvider({ format: manifest.format, source: manifest.source, admitted: false }, { fetcher: () => assert.fail('No second run should issue requests') });
  assert.equal(unavailable, null);
});

test('provider fallback and failed requests remain unavailable with exactly two attempts per query', async () => {
  const manifest=admit(storeFixture());
  let calls=0;
  const batch=await collectGeoProvider(manifest,{now:()=>at,pause:async()=>{},fetcher:async()=>{calls++;return Response.json({ok:true,index:'sites',engine_fallback:true});}});
  assert.equal(calls,88);
  assert.ok(batch.observations.every(row=>row.class===null&&row.reason==='invalid-response'&&row.attempts===2&&row.results.length===0));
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
