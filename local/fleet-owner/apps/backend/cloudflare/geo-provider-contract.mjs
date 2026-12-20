import { publicHostname } from './brand-http.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';

export const geoProvider = 'freeserp-global';
export const geoProviderTargetFormat = 'app-health.geo-freeserp-targets.v1';
export const geoProviderBatchFormat = 'app-health.geo-freeserp-batch.v1';
export const tavilyProvider = 'tavily-search';
export const tavilyRichProvider = 'tavily-search-v2';
export const tavilyTransferProvider = 'tavily-search-v3';
export const isEnrichedTavilyProvider = source => source === tavilyRichProvider || source === tavilyTransferProvider;
export const isTavilyProvider = source => source === tavilyProvider || isEnrichedTavilyProvider(source);
export const invalidGeoProvider = 'provider-config-unavailable';
export const geoProviderQueryCount = 44;
export const geoRepositoryIdentityRequestLimit = 22;
const providerDefinitions = Object.freeze({
  [geoProvider]: Object.freeze({ source: geoProvider, targetFormat: geoProviderTargetFormat, batchFormat: geoProviderBatchFormat, label: 'FreeSerp Global', metadataKey: 'cloud:geo-freeserp', receiptFamily: 'geo-freeserp' }),
  [tavilyProvider]: Object.freeze({ source: tavilyProvider, targetFormat: 'app-health.geo-tavily-targets.v1', batchFormat: 'app-health.geo-tavily-batch.v1', label: 'Tavily Search', metadataKey: 'cloud:geo-tavily', receiptFamily: 'geo-tavily' }),
  [tavilyRichProvider]: Object.freeze({ source: tavilyRichProvider, targetFormat: 'app-health.geo-tavily-targets.v2', batchFormat: 'app-health.geo-tavily-batch.v2', label: 'Tavily Search (v2)', metadataKey: 'cloud:geo-tavily-v2', receiptFamily: 'geo-tavily-v2' }),
  [tavilyTransferProvider]: Object.freeze({ source: tavilyTransferProvider, targetFormat: 'app-health.geo-tavily-targets.v3', batchFormat: 'app-health.geo-tavily-batch.v3', label: 'Tavily Search (v3)', metadataKey: 'cloud:geo-tavily-v3', receiptFamily: 'geo-tavily-v3' }),
});
export function geoProviderDefinition(source = geoProvider) {
  if (!Object.hasOwn(providerDefinitions, source)) fail('Unknown GEO search provider');
  return providerDefinitions[source];
}
export const knownGeoProvider = source => Object.hasOwn(providerDefinitions, source);
export const geoProviderReceiptFamily = source => knownGeoProvider(source) ? providerDefinitions[source].receiptFamily : source===invalidGeoProvider?'geo-provider-config-unavailable':'geo';

export const geoProviderResponseLimit = 256 * 1024;
export const tavilyRichResponseLimit = 2 * 1024 * 1024;
export const geoProviderBatchLimit = 512 * 1024;
export const geoProviderObservationLimit = 11 * 1024;
export const geoProviderEndpoint = 'https://freeserp.ai/api.php';
export const geoProviderSettings = Object.freeze({ index: 'web', lang: 'en', size: 10, ranking: 'bm25_trust', sort: 'relevance', from: 0 });
export const tavilyProviderEndpoint = 'https://api.tavily.com/search';
export const tavilyProviderSettings = Object.freeze({ search_depth: 'fast', topic: 'general', max_results: 10, chunks_per_source: 3, language: 'en', filter_by_language: false, auto_parameters: false, include_answer: false, include_raw_content: false, include_images: false, include_usage: true });
export const geoProviderReasons = Object.freeze(['provider-unavailable', 'invalid-response', 'insufficient-results', 'insufficient-plausible-results', 'duplicate-result-evidence', 'provider-rate-limited', 'provider-outage', 'provider-auth-unavailable', 'provider-quota-exhausted', 'provider-credit-unverified', 'not-attempted-provider-paused']);
const kinds = ['brand', 'exact-domain', 'category', 'problem'];
const stopWords = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'by', 'that', 'can', 'be', 'is', 'your', 'you', 'from', 'how', 'what', 'are', 'as', 'at']);
const fail = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }); };
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys;
const id = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,119}$/u.test(value);
const iso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const date = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/u.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const runId = (value) => typeof value === 'string' && /^[1-9]\d{0,19}:[1-9]\d{0,5}$/u.test(value);
const compact = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/gu, '');
const stem = (word) => word.length > 5 ? word.replace(/(?:ing|ed|s)$/u, '') : word.length > 3 ? word.replace(/s$/u, '') : word;
const intentForms = Object.freeze({ discovery: 'discover', discovering: 'discover', discovered: 'discover', find: 'discover', finder: 'discover', finding: 'discover', planner: 'plan', planners: 'plan', planning: 'plan', planned: 'plan' });
const genericIntentModifiers = new Set(['meaningful']);
const intentActions = new Set(['discover', 'plan']);
function intentStem(word) {
  if (Object.hasOwn(intentForms, word)) return intentForms[word];
  return word.length > 4 && word.endsWith('ies') ? word.slice(0, -3) + 'y' : stem(word);
}
function words(value, enriched = false) {
  return new Set(String(value ?? '').toLowerCase().match(/[a-z0-9]+/gu)?.filter(word => word.length > 1 && !stopWords.has(word)).map(word => enriched ? intentStem(word) : stem(word)) ?? []);
}

export function geoResultUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value) fail('Invalid provider result URL');
  let url;
  try { url = new URL(value); } catch { fail('Invalid provider result URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !publicHostname(url.hostname) || url.username || url.password || url.port) fail('Invalid provider result URL');
  url.hash = '';
  // Result query strings can contain bearer credentials. Preserve host, path and rank only.
  url.search = '';
  if (url.href.length > 768) fail('Provider result URL exceeds the evidence limit');
  return url.href;
}
export function tavilyWebResult(value) {
  const url = new URL(geoResultUrl(value));
  if(url.hostname!=='tavily.com'&&!url.hostname.endsWith('.tavily.com'))return true;
  if(/%(?:2f|5c|00)/iu.test(url.pathname))return false;
  let path;
  try{path=decodeURIComponent(url.pathname).toLowerCase();}catch{return false;}
  // The provider's synthesized records use the knowledge namespace. Ambiguous
  // encoded Tavily paths cannot safely establish independent web evidence.
  return path.split('/').filter(Boolean)[0]!=='knowledge'&&!/%[a-f0-9]{2}/iu.test(path);
}
function ownsRoot(url, target) {
  return url.hostname === target.rootDomain || url.hostname.endsWith('.' + target.rootDomain);
}
function isProductListing(url, target, canonicalOnly = false) {
  if (url.hostname === 'sassmaker.com' && url.pathname.replace(/\/$/u, '') === '/p/' + target.product) return true;
  if (target.repositoryUrl && url.hostname === 'github.com') {
    const canonical = new URL(target.repositoryUrl).pathname.replace(/\/$/u, '').toLowerCase();
    const path = url.pathname.replace(/\/$/u, '').toLowerCase();
    return path === canonical || (!canonicalOnly && path.startsWith(canonical + '/'));
  }
  const directories = {
    'launchpadly.co': '/startup/',
    'myslop.shop': '/a/',
    'intelligenttools.co': '/tools/',
    'aisotools.com': '/tool/',
  };
  const prefix = directories[url.hostname];
  if (!prefix) return false;
  const slug = url.pathname.replace(/\/$/u, '').slice(prefix.length);
  return url.pathname.startsWith(prefix) && [target.product, target.rootDomain.split('.')[0]].includes(slug);
}
// Slice already-lowercased text using the same token alphabet as its matcher.
const wordCharacter = /[a-z0-9]/u;
const domainCharacter = /[a-z0-9.-]/u;
function completeTokenWindow(text, offset, limit, character = wordCharacter) {
  let start = offset;
  let end = Math.min(limit, text.length);
  while (start > 0 && start < end && character.test(text[start - 1]) && character.test(text[start])) start++;
  while (end > start && end < text.length && character.test(text[end - 1]) && character.test(text[end])) end--;
  return text.slice(start, end);
}
function boundedMetadata(value, limit, enriched, character) {
  const text = String(value ?? '');
  if (!enriched) return text.slice(0, limit);
  const normalized = text.slice(0, limit + 1).toLowerCase();
  return completeTokenWindow(normalized, 0, limit, character);
}
export function geoProviderPlausible(target, hit, provider = geoProvider) {
  const url = new URL(geoResultUrl(hit.url));
  if (ownsRoot(url, target) || isProductListing(url, target)) return true;
  const enriched = isEnrichedTavilyProvider(provider);
  const character = target.kind === 'exact-domain' ? domainCharacter : wordCharacter;
  const fields = [url.hostname, url.pathname, boundedMetadata(hit.title, 300, enriched, character), boundedMetadata(hit.snippet, 1800, enriched, character)];
  const text = fields.join(' ');
  if (target.kind === 'exact-domain') {
    return text.toLowerCase().split(/[^a-z0-9.-]+/u).some(part => part === target.rootDomain || part.endsWith('.' + target.rootDomain));
  }
  if (target.kind === 'brand') {
    const evidence = enriched ? fields : [text];
    return target.brandNames.some(name => evidence.some(field => compact(field).includes(name)));
  }
  const queryWords = words(target.query, enriched);
  if (enriched && queryWords.size > 2) {
    for (const modifier of genericIntentModifiers) queryWords.delete(modifier);
  }
  const anchors = enriched ? [...queryWords].filter(word => !intentActions.has(word)) : [];
  const matches = (value) => {
    const resultWords = words(value, enriched);
    const overlap = [...queryWords].filter(word => resultWords.has(word)).length;
    // Several distinct intent terms must co-occur before a result supports an absence.
    return overlap >= Math.max(2, Math.ceil(queryWords.size * 0.6)) && (!anchors.length || anchors.some(word => resultWords.has(word)));
  };
  if (matches(text)) return true;
  if (!enriched || typeof hit.raw_content !== 'string') return false;
  // Rich retry can corroborate relevance in nearby page text. Do not pool unrelated
  // words from distant sections or retain raw page content in evidence.
  // Keep one lookahead character to detect a token crossing the evidence cutoff.
  const raw = hit.raw_content.slice(0, 12_001).toLowerCase();
  const limit = Math.min(raw.length, 12_000);
  for (let offset = 0; offset < limit; offset += 200) {
    const end = Math.min(offset + 400, limit);
    if (matches(completeTokenWindow(raw, offset, end))) return true;
  }
  return false;
}
function exactPublicRepository(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://github.com' && /^\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/u.test(url.pathname) && !url.search && !url.hash && !url.username && !url.password) return url.origin + url.pathname.replace(/\/$/u, '');
  } catch { /* No qualified public repository. */ }
  return null;
}
export function repositoryTransferCandidate(target, results) {
  if (target.kind !== 'exact-domain' || !target.repositoryUrl) return null;
  const plausible = results.filter(result => result.plausible);
  if (plausible.length !== 1 || plausible[0].queryRedacted) return null;
  const url = exactPublicRepository(plausible[0].url);
  return url && url.toLowerCase() !== target.repositoryUrl.toLowerCase() ? plausible[0] : null;
}
function validRepositoryTransfer(target, result) {
  const proof = result.repositoryTransfer;
  return exactKeys(proof, 'canonicalResponseDigest,canonicalUrl,historicalUrl,redirectLocation,redirectStatus,repositoryId') &&
    proof.historicalUrl === result.url && proof.canonicalUrl === target.repositoryUrl && proof.redirectStatus === 301 &&
    Number.isSafeInteger(proof.repositoryId) && proof.repositoryId > 0 &&
    proof.redirectLocation === 'https://api.github.com/repositories/' + proof.repositoryId &&
    validDigest(proof.canonicalResponseDigest);
}
export function geoProviderClass(target, results, provider = geoProvider) {
  const sufficient = results.filter(result => result.plausible).length >= 2;
  if (!sufficient && !isEnrichedTavilyProvider(provider)) return null;
  if (results.slice(0, 3).some(result => ownsRoot(new URL(result.url), target))) return 'A';
  if (results.some(result => ownsRoot(new URL(result.url), target) || (result.plausible && isProductListing(new URL(result.url), target, !sufficient)))) return 'B';
  if (provider === tavilyTransferProvider) {
    const candidate = repositoryTransferCandidate(target, results);
    if (candidate && validRepositoryTransfer(target, candidate)) return 'B';
  }
  return sufficient ? 'C' : null;
}

function publicRepository(project) {
  return project.repositoryVisibility === 'public' ? exactPublicRepository(project.repositoryUrl) : null;
}
export function geoProviderTargets(policy, projects) {
  const targets = policy.roots.flatMap(root => {
    const project = projects.find(row => row.id === root.projectId);
    if (!project) fail('Current GEO project unavailable');
    const brandNames = [...new Set([compact(root.rootDomain.split('.')[0]), compact(project.name)].filter(name => name.length >= 5))];
    return root.queries.map(query => ({ product: root.projectId, rootDomain: root.rootDomain, qid: query.id, kind: query.kind, query: query.text, brandNames, repositoryUrl: publicRepository(project) }));
  });
  if (targets.length !== geoProviderQueryCount) fail('GEO collection requires the approved 44-query panel');
  return targets;
}
function validTarget(target) {
  if (!exactKeys(target, 'brandNames,kind,product,qid,query,repositoryUrl,rootDomain') || !id(target.product) || !id(target.qid) || !publicHostname(target.rootDomain) || !kinds.includes(target.kind) || typeof target.query !== 'string' || !target.query.length || target.query.length > 500 || target.query.trim() !== target.query) return false;
  if (!Array.isArray(target.brandNames) || target.brandNames.length > 2 || !target.brandNames.every(value => typeof value === 'string' && /^[a-z0-9]{5,100}$/u.test(value))) return false;
  return target.repositoryUrl === null || (typeof target.repositoryUrl === 'string' && publicRepository({ repositoryVisibility: 'public', repositoryUrl: target.repositoryUrl }) === target.repositoryUrl);
}
function validTransferPanel(targets) {
  const groups = new Map();
  for (const target of targets) {
    if (!groups.has(target.product)) groups.set(target.product, []);
    groups.get(target.product).push(target);
  }
  return groups.size === 11 &&
    new Set(targets.map(target => target.rootDomain)).size === 11 &&
    [...groups.values()].every(group => group.length === kinds.length &&
      new Set(group.map(target => target.kind)).size === kinds.length &&
      group.every(target => target.rootDomain === group[0].rootDomain && target.repositoryUrl === group[0].repositoryUrl));
}
export function validateGeoProviderManifest(manifest) {
  if (!manifest || !Object.hasOwn(providerDefinitions, manifest.source) || manifest.format !== geoProviderDefinition(manifest.source).targetFormat || typeof manifest.admitted !== 'boolean') fail('GEO collector targets unavailable');
  if (!manifest.admitted) {
    if (!exactKeys(manifest,'admitted,format,reason,source') || !['already-published','published-without-measurement','admitted-without-publication'].includes(manifest.reason)) fail('Invalid GEO admission decision');
    return manifest;
  }
  if (!exactKeys(manifest, 'admitted,admittedAt,date,format,ownerStoreId,policyDigest,runId,seedDigest,source,targets') || !/^production-[a-z0-9-]{1,100}$/u.test(manifest.ownerStoreId) || !validDigest(manifest.seedDigest) || !validDigest(manifest.policyDigest) || !date(manifest.date) || !runId(manifest.runId) || !iso(manifest.admittedAt) || !Array.isArray(manifest.targets) || manifest.targets.length !== geoProviderQueryCount || !manifest.targets.every(validTarget) || new Set(manifest.targets.map(target => target.qid)).size !== geoProviderQueryCount) fail('Invalid GEO collector target panel');
  if (manifest.source === tavilyTransferProvider && !validTransferPanel(manifest.targets)) fail('Invalid repository identity GEO target panel');
  return manifest;
}

export function validateGeoPublicationReceipt(requested, receipt) {
  if (!knownGeoProvider(requested?.source) || !Array.isArray(requested.observations) || requested.observations.length !== geoProviderQueryCount ||
      !receipt || receipt.source !== requested.source || receipt.digest !== snapshotDigest(requested) ||
      ['runId','ownerStoreId','seedDigest','policyDigest','date'].some(key => receipt[key] !== requested[key]) ||
      receipt.expected !== geoProviderQueryCount ||
      receipt.observations !== requested.observations.filter(row=>row.class !== null).length ||
      receipt.requests !== requested.observations.reduce((total,row)=>total+row.attempts,0) ||
      receipt.roots !== new Set(requested.observations.map(row=>row.product)).size) fail('Invalid GEO publication receipt');
  if (receipt.source === tavilyTransferProvider && (!Number.isSafeInteger(receipt.repositoryIdentityRequests) ||
      receipt.repositoryIdentityRequests < 0 || receipt.repositoryIdentityRequests > geoRepositoryIdentityRequestLimit ||
      receipt.repositoryIdentityRequests !== requested.observations.reduce((total,row)=>total+row.repositoryIdentityRequests,0))) fail('Invalid GEO repository identity receipt');
  return receipt;
}

function validateResult(result, target, index, now, provider) {
  const common = result && result.rank === index + 1 && typeof result.plausible === 'boolean' && typeof result.queryRedacted === 'boolean' && geoResultUrl(result.url) === result.url;
  if (!common) fail('Invalid GEO result evidence');
  if (isTavilyProvider(provider)) {
    const keys = provider === tavilyTransferProvider && Object.hasOwn(result, 'repositoryTransfer') ? 'plausible,queryRedacted,rank,repositoryTransfer,score,url' : 'plausible,queryRedacted,rank,score,url';
    if (!exactKeys(result, keys) || !Number.isFinite(result.score) || result.score < 0 || result.score > 1 || !tavilyWebResult(result.url)) fail('Invalid Tavily result evidence');
  } else if (!exactKeys(result, 'captureAt,captureDigest,plausible,queryRedacted,rank,url') || !iso(result.captureAt) || Date.parse(result.captureAt) > now + 300_000 || typeof result.captureDigest !== 'string' || !/^(?:sha1:[A-Z2-7]{32}|sha256:[a-f0-9]{64})$/u.test(result.captureDigest)) fail('Invalid GEO result evidence');
  const url = new URL(result.url);
  if ((ownsRoot(url, target) || isProductListing(url, target)) && !result.plausible) fail('Qualified GEO result must be plausible');
}
const stopReasons = ['provider-rate-limited','provider-outage','provider-auth-unavailable','provider-quota-exhausted','provider-credit-unverified'];
function validateObservation(row, target, admittedAt, now, provider) {
  const keys=provider===tavilyTransferProvider?'attempts,class,observedAt,product,qid,query,reason,repositoryIdentityRequests,responseDigest,results,retrieval':isEnrichedTavilyProvider(provider)?'attempts,class,observedAt,product,qid,query,reason,responseDigest,results,retrieval':isTavilyProvider(provider)?'attempts,class,observedAt,product,qid,query,reason,responseDigest,results':'attempts,class,observedAt,product,qid,query,reason,results';
  if (!exactKeys(row, keys) || row.product !== target.product || row.qid !== target.qid || row.query !== target.query || ![0, 1, 2].includes(row.attempts) || !iso(row.observedAt) || Date.parse(row.observedAt) < Date.parse(admittedAt) - 60_000 || Date.parse(row.observedAt) > now + 300_000 || !Array.isArray(row.results) || row.results.length > geoProviderSettings.size) fail('Invalid GEO observation');
  if (new TextEncoder().encode(JSON.stringify(row)).length > geoProviderObservationLimit) fail('GEO observation exceeds the evidence limit');
  if (isTavilyProvider(provider) && (row.responseDigest !== null && !validDigest(row.responseDigest) || row.results.length && !validDigest(row.responseDigest) || ['insufficient-results','insufficient-plausible-results'].includes(row.reason)&&!validDigest(row.responseDigest))) fail('Invalid Tavily response digest');
  if (isEnrichedTavilyProvider(provider) && (row.attempts === 0 ? row.retrieval !== null : !['snippet', 'raw-content-requested'].includes(row.retrieval) || (row.retrieval === 'raw-content-requested' && (row.attempts !== 2 || !['category','problem'].includes(target.kind))))) fail('Invalid Tavily retrieval mode');
  row.results.forEach((result, index) => validateResult(result, target, index, now, provider));
  const transfers = row.results.filter(result => Object.hasOwn(result, 'repositoryTransfer'));
  if (provider === tavilyTransferProvider && (![0, 1, 2].includes(row.repositoryIdentityRequests) ||
    (row.repositoryIdentityRequests > 0 && (row.attempts !== 2 || !repositoryTransferCandidate(target, row.results))) ||
    (transfers.length && row.repositoryIdentityRequests !== 2))) fail('Invalid verified repository transfer evidence');
  if (transfers.length && (provider !== tavilyTransferProvider || transfers.length !== 1 || row.attempts !== 2 || transfers[0] !== repositoryTransferCandidate(target, row.results) || !validRepositoryTransfer(target, transfers[0]))) fail('Invalid verified repository transfer evidence');
  const unredacted = row.results.filter(result => !result.queryRedacted);
  if (new Set(unredacted.map(result => result.url)).size !== unredacted.length) fail('Duplicate unredacted GEO result URL');
  const qualified = geoProviderClass(target, row.results, provider);
  if (row.class !== qualified || (qualified !== null && (row.reason !== null || row.attempts < 1))) fail('GEO class conflicts with evidence');
  if (qualified === null) {
    if (!geoProviderReasons.includes(row.reason)) fail('Unqualified GEO observation requires a failure reason');
    if (row.reason === 'not-attempted-provider-paused') {
      if (row.attempts !== 0 || row.results.length || row.responseDigest) fail('Paused GEO query cannot have search evidence');
    } else if (stopReasons.includes(row.reason)) {
      if (row.attempts < 1 || row.results.length || row.responseDigest) fail('Paused provider query cannot have search evidence');
    } else if (row.attempts !== 2) fail('Unqualified GEO observation requires a bounded retry');
  }
  if (row.results.length && row.reason !== null && row.reason !== (row.results.length < 2 ? 'insufficient-results' : 'insufficient-plausible-results')) fail('GEO failure reason conflicts with evidence');
}
export function qualifyGeoProviderBatch(input, manifest, now) {
  if (!exactKeys(input, 'date,format,observations,ownerStoreId,policyDigest,runId,seedDigest,source') || input.format !== geoProviderDefinition(manifest.source).batchFormat || input.source !== manifest.source || input.date !== manifest.date || input.ownerStoreId !== manifest.ownerStoreId || input.seedDigest !== manifest.seedDigest || input.policyDigest !== manifest.policyDigest || input.runId !== manifest.runId || !Array.isArray(input.observations) || input.observations.length !== geoProviderQueryCount) fail('Invalid GEO provider batch');
  const observations = new Map(input.observations.map(row => [row?.qid, row]));
  if (observations.size !== geoProviderQueryCount) fail('Duplicate GEO provider observations');
  let providerPaused = false;
  let previousReason = null;
  for (const target of manifest.targets) {
    const row = observations.get(target.qid);
    validateObservation(row, target, manifest.admittedAt, now, manifest.source);
    if (providerPaused !== (row.reason === 'not-attempted-provider-paused')) fail('GEO provider pause sequence is invalid');
    if (row.reason === 'provider-outage' && row.attempts === 1 && !['provider-unavailable','invalid-response'].includes(previousReason)) fail('GEO provider outage sequence is invalid');
    if (stopReasons.includes(row.reason)) providerPaused = true;
    previousReason = row.reason;
  }
  const result = { ...input, observations: manifest.targets.map(target => observations.get(target.qid)) };
  if (manifest.source === tavilyTransferProvider && result.observations.reduce((total, row) => total + row.repositoryIdentityRequests, 0) > geoRepositoryIdentityRequestLimit) fail('GEO repository identity request budget exceeded');
  if (new TextEncoder().encode(JSON.stringify(result)).length > geoProviderBatchLimit) fail('GEO provider batch exceeds the byte limit');
  return result;
}
