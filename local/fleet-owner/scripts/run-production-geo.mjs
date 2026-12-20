#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  geoProvider, geoProviderDefinition, geoProviderEndpoint, geoProviderSettings, geoProviderResponseLimit, geoProviderObservationLimit, geoRepositoryIdentityRequestLimit, tavilyTransferProvider, isEnrichedTavilyProvider, isTavilyProvider, tavilyRichResponseLimit, tavilyProviderEndpoint, tavilyProviderSettings,
  geoResultUrl, tavilyWebResult, geoProviderPlausible, geoProviderClass, repositoryTransferCandidate, validateGeoProviderManifest, qualifyGeoProviderBatch,
} from '../apps/backend/cloudflare/geo-provider-contract.mjs';

const requestIntervalMs = 1050;
const retryIntervalMs = 31_000; // The provider documents a 30-second edge cache.
const wait = (delay) => new Promise(resolve => setTimeout(resolve, delay));

async function readProviderResponse(response, maximumBytes = geoProviderResponseLimit) {
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    if (response.status === 429) throw Error('provider-rate-limited');
    if ([401, 403].includes(response.status)) throw Error('provider-auth-unavailable');
    if ([432, 433].includes(response.status)) throw Error('provider-quota-exhausted');
    throw Error('provider-unavailable');
  }
  if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') { await response.body?.cancel(); throw Error('invalid-response'); }
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/u.test(length) || Number(length) > maximumBytes)) { await response.body.cancel(); throw Error('invalid-response'); }
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw Error('invalid-response');
      }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  try { const body=Buffer.concat(parts); return {document:JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)),responseDigest:createHash('sha256').update(body).digest('hex')}; }
  catch { throw Error('invalid-response'); }
}
function rankedResults(hits, transform) {
  const canonicalIdentities = new Set();
  return hits.map((hit, index) => {
    const url = geoResultUrl(hit.url);
    // Normalize full URLs before stripping query strings for evidence storage.
    const identity = new URL(hit.url);
    identity.hash = '';
    // Sort names stably because repeated-name values can be order-sensitive.
    identity.searchParams.sort();
    if (canonicalIdentities.has(identity.href)) throw Error('duplicate-result-evidence');
    canonicalIdentities.add(identity.href);
    return transform(hit, url, index + 1);
  });
}
function tavilyResults(document, target, provider, rich) {
  const normalizeQuery=value=>value.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase();
  if(document?.usage?.credits!==1)throw Error('provider-credit-unverified');
  if (typeof document.query !== 'string' || normalizeQuery(document.query)!==normalizeQuery(target.query) || !Array.isArray(document.results) || document.results.length > tavilyProviderSettings.max_results) throw Error('invalid-response');
  return rankedResults(document.results,(hit,url,rank)=>{
    if (!Number.isFinite(hit.score) || hit.score<0 || hit.score>1 || typeof hit.title!=='string' || typeof hit.content!=='string') throw Error('invalid-response');
    // Fast general search excludes Tavily's synthesized company records. If the provider contract changes, decline the cell rather than re-rank a mixed list.
    if(!tavilyWebResult(url))throw Error('invalid-response');
    return { rank,url,queryRedacted:new URL(hit.url).search!==new URL(url).search,score:hit.score,plausible:geoProviderPlausible(target,{...hit,snippet:hit.content,raw_content:rich?hit.raw_content:null},provider) };
  });
}
function providerResults(document, target, now) {
  const settings = geoProviderSettings;
  if(document?.engine_fallback===true)throw Error('provider-unavailable');
  if (!document || document.ok !== true || document.index !== settings.index || document.engine_fallback || document.query !== target.query || document.ranking !== settings.ranking || document.sort !== settings.sort || document.from !== settings.from || document.size !== settings.size || document.filters?.lang !== settings.lang || !Array.isArray(document.results) || document.results.length !== document.count || document.count > settings.size) throw Error('invalid-response');
  return rankedResults(document.results, (hit, url, rank) => {
    const captured = hit.source?.captured_at;
    if (typeof captured !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(captured)) throw Error('invalid-response');
    const captureAt = Date.parse(captured);
    const expected = captured.length === 20 ? captured.replace('Z', '.000Z') : captured;
    if (!Number.isFinite(captureAt) || new Date(captureAt).toISOString() !== expected) throw Error('invalid-response');
    const captureDigest = hit.source?.digest;
    if (hit.source?.index !== 'FreeSerp Global' || !Number.isFinite(captureAt) || captureAt > now + 300_000 || typeof captureDigest !== 'string' || !/^(?:sha1:[A-Z2-7]{32}|sha256:[a-f0-9]{64})$/u.test(captureDigest)) throw Error('invalid-response');
    return { rank, url, queryRedacted:new URL(hit.url).search!==new URL(url).search, captureAt: new Date(captureAt).toISOString(), captureDigest, plausible: geoProviderPlausible(target, hit) };
  });
}
// The public GitHub REST API uses permanent repository-ID redirects for moved
// repositories. Compare that ID against the current canonical public repository.
// Never follow arbitrary redirects or send the search-provider token to GitHub.
async function verifyRepositoryTransfer(target, observation, fetcher, budget) {
  if (observation.class !== null || !['insufficient-results', 'insufficient-plausible-results'].includes(observation.reason)) return observation;
  const candidate = repositoryTransferCandidate(target, observation.results);
  if (!candidate || budget.remaining < 2) return observation;
  const api = value => 'https://api.github.com/repos' + new URL(value).pathname.replace(/\/$/u, '');
  const options = redirect => ({ redirect, signal: AbortSignal.timeout(10_000), headers: { accept: 'application/vnd.github+json', 'user-agent': 'AppHealth-GEO/1.0 (+https://health.sassmaker.com)' } });
  let checked = { ...observation, repositoryIdentityRequests: 1 };
  try {
    budget.remaining--;
    const moved = await fetcher(api(candidate.url), options('manual'));
    await moved.body?.cancel().catch(()=>{});
    const location = moved.headers.get('location')?.match(/^https:\/\/api\.github\.com\/repositories\/([1-9][0-9]{0,15})$/u);
    if (moved.status !== 301 || !location) return checked;
    budget.remaining--;
    checked = { ...checked, repositoryIdentityRequests: 2 };
    const response = await fetcher(api(target.repositoryUrl), options('error'));
    const { document, responseDigest } = await readProviderResponse(response);
    const repositoryId = Number(location[1]);
    if (!Number.isSafeInteger(repositoryId) || document.id !== repositoryId || document.private !== false ||
      document.html_url?.toLowerCase() !== target.repositoryUrl.toLowerCase() ||
      document.full_name?.toLowerCase() !== new URL(target.repositoryUrl).pathname.slice(1).toLowerCase()) return checked;
    const qualified = { ...candidate, repositoryTransfer: { historicalUrl: candidate.url, canonicalUrl: target.repositoryUrl, repositoryId, redirectStatus: 301, redirectLocation: location[0], canonicalResponseDigest: responseDigest } };
    const results = observation.results.map(result => result === candidate ? qualified : result);
    const updated = { ...checked, class: 'B', reason: null, results };
    return Buffer.byteLength(JSON.stringify({ ...updated, attempts: 2 })) <= geoProviderObservationLimit ? updated : checked;
  } catch {
    // A failed identity lookup never turns absence or insufficient evidence into visibility.
    return checked;
  }
}
async function observe(target, fetcher, now, provider, apiKey, rich = false) {
  let results = [];
  let reason = null;
  let responseDigest = null;
  try {
    const options = { redirect: 'error', signal: AbortSignal.timeout(25_000), headers: { accept: 'application/json', 'user-agent': 'AppHealth-GEO/1.0 (+https://health.sassmaker.com)' } };
    let url;
    if(isTavilyProvider(provider)){
      url=tavilyProviderEndpoint;
      options.method='POST';
      options.headers['content-type']='application/json';
      options.headers.authorization='Bearer '+apiKey;
      options.body=JSON.stringify({...tavilyProviderSettings,query:target.query,include_raw_content:rich?'text':false});
    }else{
      const source=new URL(geoProviderEndpoint);
      source.search=new URLSearchParams({...geoProviderSettings,q:target.query,agent:'AppHealth-GEO/1.0',project:'App Health',website:'https://health.sassmaker.com'});
      url=source.href;
    }
    const response=await fetcher(url,options);
    const body=await readProviderResponse(response, rich?tavilyRichResponseLimit:geoProviderResponseLimit).catch(error=>{
      if(isTavilyProvider(provider)&&(response.ok||![401,403,429,432,433].includes(response.status)))throw Error('provider-credit-unverified');
      throw error;
    });
    results=isTavilyProvider(provider)?tavilyResults(body.document,target,provider,rich):providerResults(body.document,target,Date.parse(now()));
    if(results.length<2)reason='insufficient-results';
    responseDigest=body.responseDigest;
    const retrieval=isEnrichedTavilyProvider(provider)?{retrieval:rich?'raw-content-requested':'snippet'}:{};
    const bound={product:target.product,qid:target.qid,query:target.query,observedAt:now(),class:null,reason:'insufficient-plausible-results',results,attempts:2,...(isTavilyProvider(provider)?{responseDigest}:{}),...retrieval};
    if(Buffer.byteLength(JSON.stringify(bound))>geoProviderObservationLimit)throw Error('invalid-response');
  }catch(error){
    results=[]; responseDigest=null;
    reason=['provider-rate-limited','provider-auth-unavailable','provider-quota-exhausted','provider-credit-unverified','duplicate-result-evidence'].includes(error.message)?error.message:error.message==='provider-unavailable'||error instanceof TypeError&&error.message==='fetch failed'||['AbortError','TimeoutError'].includes(error.name)?'provider-unavailable':'invalid-response';
  }
  const classification=geoProviderClass(target,results,provider);
  if(classification!==null)reason=null;
  if(classification===null&&reason===null)reason='insufficient-plausible-results';
  return {product:target.product,qid:target.qid,query:target.query,observedAt:now(),class:classification,reason,results,...(isTavilyProvider(provider)?{responseDigest}:{}),...(isEnrichedTavilyProvider(provider)?{retrieval:rich?'raw-content-requested':'snippet'}:{}),...(provider===tavilyTransferProvider?{repositoryIdentityRequests:0}:{})};
}
export async function collectGeoProvider(manifest, { fetcher = fetch, now = () => new Date().toISOString(), pause = wait, apiKey = process.env.TAVILY_API_KEY } = {}) {
  validateGeoProviderManifest(manifest);
  if (!manifest.admitted) {
    if(manifest.reason==='already-published')return null;
    throw Error('Weekly GEO admission has no qualified publication');
  }
  const provider = manifest.source;
  if(isTavilyProvider(provider)&&(typeof apiKey!=='string'||!apiKey.trim()))throw Error('Tavily authorization missing');
  const observations = [];
  const identityBudget = { remaining: geoRepositoryIdentityRequestLimit };
  const outage = reason => reason==='provider-unavailable'||provider===geoProvider&&reason==='invalid-response';
  let providerPaused = false;
  let consecutiveOutages = 0;
  function track(result) {
    consecutiveOutages=outage(result.reason)?consecutiveOutages+1:0;
    if(consecutiveOutages>=2)return {...result,reason:'provider-outage'};
    return result;
  }
  const stops = result => ['provider-rate-limited','provider-outage','provider-auth-unavailable','provider-quota-exhausted','provider-credit-unverified'].includes(result.reason);
  for (const target of manifest.targets) {
    if (providerPaused) {
      observations.push({ product:target.product,qid:target.qid,query:target.query,observedAt:now(),class:null,reason:'not-attempted-provider-paused',results:[],attempts:0,...(isTavilyProvider(provider)?{responseDigest:null}:{}),...(isEnrichedTavilyProvider(provider)?{retrieval:null}:{}),...(provider===tavilyTransferProvider?{repositoryIdentityRequests:0}:{}) });
      continue;
    }
    if (observations.length) await pause(requestIntervalMs);
    const first = track(await observe(target, fetcher, now, provider, apiKey));
    if (first.class !== null || stops(first)) {
      observations.push({ ...first, attempts: 1 });
      providerPaused = stops(first);
    } else {
      await pause(retryIntervalMs);
      const rich = isEnrichedTavilyProvider(provider) && ['category','problem'].includes(target.kind) && first.reason === 'insufficient-plausible-results';
      let second = track(await observe(target, fetcher, now, provider, apiKey, rich));
      if (provider === tavilyTransferProvider) second = await verifyRepositoryTransfer(target, second, fetcher, identityBudget);
      providerPaused = stops(second);
      observations.push({ ...second, attempts: 2 });
    }
  }
  return qualifyGeoProviderBatch({
    format: geoProviderDefinition(provider).batchFormat, source: provider, ownerStoreId: manifest.ownerStoreId,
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
  console.log(`${geoProviderDefinition(manifest.source).label}: ${measured}/${batch.observations.length} qualified queries, ${batch.observations.reduce((sum, row) => sum + row.attempts, 0)} bounded search requests${manifest.source===tavilyTransferProvider?` and ${batch.observations.reduce((sum,row)=>sum+row.repositoryIdentityRequests,0)} public repository identity lookups`:''}.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(() => {
  console.error('GEO provider collection failed; no unqualified panel published.');
  process.exitCode = 1;
});
