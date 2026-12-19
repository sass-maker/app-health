#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  geoProvider, geoProviderBatchFormat, geoProviderEndpoint, geoProviderSettings, geoProviderResponseLimit, geoProviderObservationLimit,
  geoResultUrl, geoProviderPlausible, geoProviderClass, validateGeoProviderManifest, qualifyGeoProviderBatch,
} from '../apps/backend/cloudflare/geo-provider-contract.mjs';

const requestIntervalMs = 1050;
const retryIntervalMs = 31_000; // The provider documents a 30-second edge cache.
const wait = (delay) => new Promise(resolve => setTimeout(resolve, delay));

async function readProviderResponse(response) {
  if (!response.ok) { await response.body?.cancel(); throw Error(response.status===429?'provider-rate-limited':'provider-unavailable'); }
  if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') { await response.body?.cancel(); throw Error('invalid-response'); }
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/u.test(length) || Number(length) > geoProviderResponseLimit)) { await response.body.cancel(); throw Error('invalid-response'); }
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > geoProviderResponseLimit) {
        await reader.cancel();
        throw Error('invalid-response');
      }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))); }
  catch { throw Error('invalid-response'); }
}
function providerResults(document, target, now) {
  const settings = geoProviderSettings;
  if(document?.engine_fallback===true)throw Error('provider-unavailable');
  if (!document || document.ok !== true || document.index !== settings.index || document.engine_fallback || document.query !== target.query || document.ranking !== settings.ranking || document.sort !== settings.sort || document.from !== settings.from || document.size !== settings.size || document.filters?.lang !== settings.lang || !Array.isArray(document.results) || document.results.length !== document.count || document.count > settings.size) throw Error('invalid-response');
  const canonicalIdentities = new Set();
  const results = document.results.map((hit, index) => {
    const url = geoResultUrl(hit.url);
    // Canonicalize ephemeral full URLs before stripping query strings for storage.
    // Fragments, host case, parameter ordering and equivalent encoding cannot
    // manufacture separate plausible results.
    const identity = new URL(hit.url);
    identity.hash = '';
    const encodedPairs = [...identity.searchParams].map(pair => new URLSearchParams([pair]).toString());
    identity.search = encodedPairs.sort().join('&');
    if (canonicalIdentities.has(identity.href)) throw Error('duplicate-result-evidence');
    canonicalIdentities.add(identity.href);
    const captured = hit.source?.captured_at;
    if (typeof captured !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(captured)) throw Error('invalid-response');
    const captureAt = Date.parse(captured);
    const expected = captured.length === 20 ? captured.replace('Z', '.000Z') : captured;
    if (!Number.isFinite(captureAt) || new Date(captureAt).toISOString() !== expected) throw Error('invalid-response');
    const captureDigest = hit.source?.digest;
    if (hit.source?.index !== 'FreeSerp Global' || !Number.isFinite(captureAt) || captureAt > now + 300_000 || typeof captureDigest !== 'string' || !/^(?:sha1:[A-Z2-7]{32}|sha256:[a-f0-9]{64})$/u.test(captureDigest)) throw Error('invalid-response');
    return { rank: index + 1, url, queryRedacted:new URL(hit.url).search!==new URL(url).search, captureAt: new Date(captureAt).toISOString(), captureDigest, plausible: geoProviderPlausible(target, hit) };
  });
  return results;
}
async function observe(target, fetcher, now) {
  const url = new URL(geoProviderEndpoint);
  url.search = new URLSearchParams({ ...geoProviderSettings, q: target.query, agent: 'AppHealth-GEO/1.0', project: 'App Health', website: 'https://health.sassmaker.com' });
  let results = [];
  let reason = null;
  try {
    const response = await fetcher(url.href, { redirect: 'error', signal: AbortSignal.timeout(25_000), headers: { accept: 'application/json', 'user-agent': 'AppHealth-GEO/1.0 (+https://health.sassmaker.com)' } });
    results = providerResults(await readProviderResponse(response), target, Date.parse(now()));
    if (results.length < 2) reason = 'insufficient-results';
    const bound = { product: target.product, qid: target.qid, query: target.query, observedAt: now(), class: null, reason: 'insufficient-plausible-results', results, attempts: 2 };
    if (Buffer.byteLength(JSON.stringify(bound)) > geoProviderObservationLimit) { results = []; throw Error('invalid-response'); }
  } catch (error) {
    reason = ['provider-rate-limited','duplicate-result-evidence'].includes(error.message) ? error.message : error.message === 'provider-unavailable' || error instanceof TypeError && error.message === 'fetch failed' || ['AbortError', 'TimeoutError'].includes(error.name) ? 'provider-unavailable' : 'invalid-response';
  }
  const classification = geoProviderClass(target, results);
  if (classification === null && reason === null) reason = 'insufficient-plausible-results';
  return { product: target.product, qid: target.qid, query: target.query, observedAt: now(), class: classification, reason, results };
}
export async function collectGeoProvider(manifest, { fetcher = fetch, now = () => new Date().toISOString(), pause = wait } = {}) {
  validateGeoProviderManifest(manifest);
  if (!manifest.admitted) {
    if(manifest.reason==='already-published')return null;
    throw Error('Weekly GEO admission has no qualified publication');
  }
  const observations = [];
  const outage = reason => ['provider-unavailable', 'invalid-response'].includes(reason);
  let providerPaused = false;
  let consecutiveOutages = 0;
  function track(result) {
    consecutiveOutages=outage(result.reason)?consecutiveOutages+1:0;
    if(consecutiveOutages>=2)return {...result,reason:'provider-outage'};
    return result;
  }
  const stops = result => ['provider-rate-limited','provider-outage'].includes(result.reason);
  for (const target of manifest.targets) {
    if (providerPaused) {
      observations.push({ product:target.product,qid:target.qid,query:target.query,observedAt:now(),class:null,reason:'not-attempted-provider-paused',results:[],attempts:0 });
      continue;
    }
    if (observations.length) await pause(requestIntervalMs);
    const first = track(await observe(target, fetcher, now));
    if (first.class !== null || stops(first)) {
      observations.push({ ...first, attempts: 1 });
      providerPaused = stops(first);
    } else {
      await pause(retryIntervalMs);
      const second = track(await observe(target, fetcher, now));
      providerPaused = stops(second);
      observations.push({ ...second, attempts: 2 });
    }
  }
  return qualifyGeoProviderBatch({
    format: geoProviderBatchFormat, source: geoProvider, ownerStoreId: manifest.ownerStoreId,
    seedDigest: manifest.seedDigest, policyDigest: manifest.policyDigest, date: manifest.date,
    runId: manifest.runId, observations,
  }, manifest, Date.parse(now()));
}
async function main(args) {
  if (args.length !== 2) throw Error('Usage: run-production-geo.mjs TARGETS OUTPUT');
  const manifest = JSON.parse(await readFile(args[0], 'utf8'));
  const batch = await collectGeoProvider(manifest);
  if (!batch) {
    console.log('Weekly GEO collection already published qualified evidence.');
    return;
  }
  await writeFile(args[1], JSON.stringify(batch), { mode: 0o600, flag: 'wx' });
  const measured = batch.observations.filter(row => row.class !== null).length;
  console.log(`FreeSerp Global: ${measured}/${batch.observations.length} qualified queries, ${batch.observations.reduce((sum, row) => sum + row.attempts, 0)} bounded requests.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(() => {
  console.error('GEO provider collection failed; no unqualified panel published.');
  process.exitCode = 1;
});
