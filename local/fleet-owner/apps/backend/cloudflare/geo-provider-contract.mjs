import { publicHostname } from './brand-http.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';

export const geoProvider = 'freeserp-global';
export const geoProviderTargetFormat = 'app-health.geo-freeserp-targets.v1';
export const geoProviderBatchFormat = 'app-health.geo-freeserp-batch.v1';
export const geoProviderQueryCount = 44;
export const geoProviderResponseLimit = 256 * 1024;
export const geoProviderBatchLimit = 512 * 1024;
export const geoProviderObservationLimit = 11 * 1024;
export const geoProviderEndpoint = 'https://freeserp.ai/api.php';
export const geoProviderSettings = Object.freeze({ index: 'web', lang: 'en', size: 10, ranking: 'bm25_trust', sort: 'relevance', from: 0 });
export const geoProviderReasons = Object.freeze(['provider-unavailable', 'invalid-response', 'insufficient-results', 'insufficient-plausible-results', 'duplicate-result-evidence', 'provider-rate-limited', 'provider-outage', 'not-attempted-provider-paused']);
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
function words(value) {
  return new Set(String(value ?? '').toLowerCase().match(/[a-z0-9]+/gu)?.filter(word => word.length > 1 && !stopWords.has(word)).map(stem) ?? []);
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
function ownsRoot(url, target) {
  return url.hostname === target.rootDomain || url.hostname.endsWith('.' + target.rootDomain);
}
function isProductListing(url, target) {
  if (url.hostname === 'sassmaker.com' && url.pathname.replace(/\/$/u, '') === '/p/' + target.product) return true;
  if (target.repositoryUrl && url.hostname === 'github.com') {
    const canonical = new URL(target.repositoryUrl).pathname.replace(/\/$/u, '').toLowerCase();
    return url.pathname.toLowerCase() === canonical || url.pathname.toLowerCase().startsWith(canonical + '/');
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
export function geoProviderPlausible(target, hit) {
  const url = new URL(geoResultUrl(hit.url));
  if (ownsRoot(url, target) || isProductListing(url, target)) return true;
  const text = [url.hostname, url.pathname, String(hit.title ?? '').slice(0, 300), String(hit.snippet ?? '').slice(0, 1800)].join(' ');
  if (target.kind === 'exact-domain') {
    return text.toLowerCase().split(/[^a-z0-9.-]+/u).some(part => part === target.rootDomain || part.endsWith('.' + target.rootDomain));
  }
  if (target.kind === 'brand') {
    return target.brandNames.some(name => compact(text).includes(name));
  }
  const queryWords = words(target.query);
  const resultWords = words(text);
  const overlap = [...queryWords].filter(word => resultWords.has(word)).length;
  // Requiring several intent words deliberately prefers unmeasured over a false C.
  return overlap >= Math.max(2, Math.ceil(queryWords.size * 0.6));
}
export function geoProviderClass(target, results) {
  if (results.filter(result => result.plausible).length < 2) return null;
  if (results.slice(0, 3).some(result => ownsRoot(new URL(result.url), target))) return 'A';
  if (results.some(result => ownsRoot(new URL(result.url), target) || (result.plausible && isProductListing(new URL(result.url), target)))) return 'B';
  return 'C';
}

function publicRepository(project) {
  if (project.repositoryVisibility !== 'public') return null;
  try {
    const url = new URL(project.repositoryUrl);
    if (url.origin === 'https://github.com' && /^\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/u.test(url.pathname) && !url.search && !url.hash && !url.username && !url.password) return url.origin + url.pathname.replace(/\/$/u, '');
  } catch { /* No qualified public repository. */ }
  return null;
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
export function validateGeoProviderManifest(manifest) {
  if (manifest?.format !== geoProviderTargetFormat || manifest.source !== geoProvider || typeof manifest.admitted !== 'boolean') fail('GEO collector targets unavailable');
  if (!manifest.admitted) {
    if (!exactKeys(manifest,'admitted,format,reason,source') || !['already-published','published-without-measurement','admitted-without-publication'].includes(manifest.reason)) fail('Invalid GEO admission decision');
    return manifest;
  }
  if (!exactKeys(manifest, 'admitted,admittedAt,date,format,ownerStoreId,policyDigest,runId,seedDigest,source,targets') || !/^production-[a-z0-9-]{1,100}$/u.test(manifest.ownerStoreId) || !validDigest(manifest.seedDigest) || !validDigest(manifest.policyDigest) || !date(manifest.date) || !runId(manifest.runId) || !iso(manifest.admittedAt) || !Array.isArray(manifest.targets) || manifest.targets.length !== geoProviderQueryCount || !manifest.targets.every(validTarget) || new Set(manifest.targets.map(target => target.qid)).size !== geoProviderQueryCount) fail('Invalid GEO collector target panel');
  return manifest;
}

function validateResult(result, target, index, now) {
  if (!exactKeys(result, 'captureAt,captureDigest,plausible,queryRedacted,rank,url') || result.rank !== index + 1 || typeof result.plausible !== 'boolean' || typeof result.queryRedacted !== 'boolean' || geoResultUrl(result.url) !== result.url || (result.queryRedacted && new URL(result.url).search !== '') || !iso(result.captureAt) || Date.parse(result.captureAt) > now + 300_000 || typeof result.captureDigest !== 'string' || !/^(?:sha1:[A-Z2-7]{32}|sha256:[a-f0-9]{64})$/u.test(result.captureDigest)) fail('Invalid GEO result evidence');
  const url = new URL(result.url);
  if ((ownsRoot(url, target) || isProductListing(url, target)) && !result.plausible) fail('Qualified GEO result must be plausible');
}
function validateObservation(row, target, admittedAt, now) {
  if (!exactKeys(row, 'attempts,class,observedAt,product,qid,query,reason,results') || row.product !== target.product || row.qid !== target.qid || row.query !== target.query || ![0, 1, 2].includes(row.attempts) || !iso(row.observedAt) || Date.parse(row.observedAt) < Date.parse(admittedAt) - 60_000 || Date.parse(row.observedAt) > now + 300_000 || !Array.isArray(row.results) || row.results.length > geoProviderSettings.size) fail('Invalid GEO observation');
  if (new TextEncoder().encode(JSON.stringify(row)).length > geoProviderObservationLimit) fail('GEO observation exceeds the evidence limit');
  row.results.forEach((result, index) => validateResult(result, target, index, now));
  // Distinct ranked URLs can share a path after credential-safe query removal.
  const unredacted = row.results.filter(result => !result.queryRedacted);
  if (new Set(unredacted.map(result => result.url)).size !== unredacted.length) fail('Duplicate unredacted GEO result URL');
  const qualified = geoProviderClass(target, row.results);
  if (row.class !== qualified || (qualified !== null && (row.reason !== null || row.attempts < 1))) fail('GEO class conflicts with evidence');
  if (qualified === null) {
    if (!geoProviderReasons.includes(row.reason)) fail('Unqualified GEO observation requires a failure reason');
    if (row.reason === 'not-attempted-provider-paused') {
      if (row.attempts !== 0 || row.results.length) fail('Paused GEO query cannot have search evidence');
    } else if (row.reason === 'provider-rate-limited' || row.reason === 'provider-outage') {
      if (row.attempts < 1 || row.results.length) fail('Paused provider query cannot have search evidence');
    } else if (row.attempts !== 2) fail('Unqualified GEO observation requires a bounded retry');
  }
  if (row.results.length && row.reason !== null && row.reason !== (row.results.length < 2 ? 'insufficient-results' : 'insufficient-plausible-results')) fail('GEO failure reason conflicts with evidence');
}
export function qualifyGeoProviderBatch(input, manifest, now) {
  if (!exactKeys(input, 'date,format,observations,ownerStoreId,policyDigest,runId,seedDigest,source') || input.format !== geoProviderBatchFormat || input.source !== geoProvider || input.date !== manifest.date || input.ownerStoreId !== manifest.ownerStoreId || input.seedDigest !== manifest.seedDigest || input.policyDigest !== manifest.policyDigest || input.runId !== manifest.runId || !Array.isArray(input.observations) || input.observations.length !== geoProviderQueryCount) fail('Invalid GEO provider batch');
  const observations = new Map(input.observations.map(row => [row?.qid, row]));
  if (observations.size !== geoProviderQueryCount) fail('Duplicate GEO provider observations');
  let providerPaused = false;
  let previousReason = null;
  for (const target of manifest.targets) {
    const row = observations.get(target.qid);
    validateObservation(row, target, manifest.admittedAt, now);
    if (providerPaused !== (row.reason === 'not-attempted-provider-paused')) fail('GEO provider pause sequence is invalid');
    if (row.reason === 'provider-outage' && row.attempts === 1 && !['provider-unavailable','invalid-response'].includes(previousReason)) fail('GEO provider outage sequence is invalid');
    if (row.reason === 'provider-rate-limited' || row.reason === 'provider-outage') providerPaused = true;
    previousReason = row.reason;
  }
  const result = { ...input, observations: manifest.targets.map(target => observations.get(target.qid)) };
  if (new TextEncoder().encode(JSON.stringify(result)).length > geoProviderBatchLimit) fail('GEO provider batch exceeds the byte limit');
  return result;
}
