import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { ownerEnvironment, validDigest } from '../lib/hosted-owner-identity.mjs';
import { publicHostname } from './brand-http.mjs';
import { EVIDENCE_POLICIES, recordRefreshReceipt } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { observationFreshness } from '../lib/dashboard-backend/measurement-contract.mjs';

const metadataKey = 'cloud:geo-root-import';
export const geoBatchLimit = 512 * 1024;
const policyLimit = 128 * 1024;
const maximumRuns = 520;
const kinds = ['brand', 'exact-domain', 'category', 'problem'];
const days = 86_400_000;
const fail = (message, statusCode = 400) => { throw Object.assign(Error(message), { statusCode }); };
const exactKeys = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === names;
const idOk = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,119}$/u.test(value);
const hostOf = value => {
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    return url.hostname.toLowerCase().replace(/^www\./u, '');
  } catch { return null; }
};
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const state = store => store.getMetadata(metadataKey)?.value ?? { runs: [], pending: null, projection: [] };
const keyForPolicy = (identity, seed, digest) => `geo-policy/${identity}/${seed}/${digest}.json`;
export const geoBatchKey = (identity, seed, policyDigest, date, digest) =>
  `geo-batches/${identity}/${seed}/${policyDigest}/${date}-${digest}.json`;

function ownsCurrentRoot(projects, projectId, rootDomain) {
  const project=projects.find(row=>row.id===projectId&&isCurrentPortfolioProject(row));
  return !!project&&Array.isArray(project.domains)&&project.domains.some(value=>typeof value==='string'&&hostOf(value)===rootDomain);
}

function qualifyRoot(root, projects, rootDomains, projectIds, queryIds) {
  if (!exactKeys(root, 'projectId,queries,rootDomain') || !idOk(root.projectId)
    || typeof root.rootDomain !== 'string' || !/^[a-z0-9.-]{1,253}$/u.test(root.rootDomain)
    || hostOf(root.rootDomain) !== root.rootDomain || !root.rootDomain.includes('.')
    || rootDomains.has(root.rootDomain) || projectIds.has(root.projectId)
    || !Array.isArray(root.queries) || root.queries.length !== kinds.length)
    fail('Invalid root search policy', 503);
  if (!ownsCurrentRoot(projects,root.projectId,root.rootDomain))
    fail('Root search policy does not match the current product catalog', 503);
  const queryKinds = new Set(), queryTexts = new Set();
  for (const query of root.queries) {
    if (!exactKeys(query, 'id,kind,text') || !idOk(query.id) || queryIds.has(query.id)
      || !kinds.includes(query.kind) || queryKinds.has(query.kind)
      || typeof query.text !== 'string' || query.text.trim() !== query.text
      || query.text.length < 1 || query.text.length > 500 || queryTexts.has(query.text.toLocaleLowerCase('en-US')))
      fail('Invalid root search query policy', 503);
    queryIds.add(query.id); queryKinds.add(query.kind); queryTexts.add(query.text.toLocaleLowerCase('en-US'));
  }
  rootDomains.add(root.rootDomain); projectIds.add(root.projectId);
}

export function qualifyGeoPolicy(document, { identity, seedDigest, policyDigest, catalog }) {
  if (!validDigest(seedDigest) || !validDigest(policyDigest) || !exactKeys(document, 'format,ownerStoreId,roots,seedDigest')
    || document.format !== 'app-health.geo-root-policy.v1' || document.ownerStoreId !== identity
    || document.seedDigest !== seedDigest || snapshotDigest(document) !== policyDigest
    || !Array.isArray(document.roots) || !document.roots.length || document.roots.length > 60
    || !Array.isArray(catalog.projects)) fail('Root search policy unavailable', 503);
  const rootDomains = new Set(), projectIds = new Set(), queryIds = new Set();
  for (const root of document.roots) qualifyRoot(root, catalog.projects, rootDomains, projectIds, queryIds);
  return document;
}

export async function readGeoPolicy(bucket, qualification) {
  const { identity, seedDigest, policyDigest } = qualification;
  if (!validDigest(policyDigest) || !validDigest(seedDigest)) fail('Root search policy is not configured', 503);
  const object = await bucket.get(keyForPolicy(identity, seedDigest, policyDigest));
  if (!object || object.size < 1 || object.size > policyLimit) fail('Root search policy unavailable', 503);
  return qualifyGeoPolicy(await object.json(), qualification);
}

function validateTop(row, rootDomain) {
  if (!Array.isArray(row.top)) fail('Top organic result URLs are required');
  const noResults = row.class === 'C' && row.top.length === 0 && /no organic results/iu.test(row.notes);
  if (!noResults && (row.top.length < 2 || row.top.length > 3))
    fail('Capture two or three top organic results, or explicitly record no results');
  const urls = new Set();
  let ownsTopResult = false;
  for (const raw of row.top) {
    if (typeof raw !== 'string' || raw.length > 2048 || raw.trim() !== raw) fail('Invalid organic result URL');
    let url;
    try { url = new URL(raw); } catch { fail('Invalid organic result URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !publicHostname(url.hostname))
      fail('Invalid organic result URL');
    url.hash='';
    if(urls.has(url.href))fail('Repeated organic result document');
    urls.add(url.href);
    ownsTopResult ||= hostOf(url.href) === rootDomain;
  }
  if (ownsTopResult !== (row.class === 'A')) fail('Organic visibility class conflicts with captured top results');
}

export function qualifyGeoBatch(input, policy, policyDigest) {
  if (!exactKeys(input, 'date,format,observations,policyDigest') || input.format !== 'app-health.geo-root-batch.v1'
    || input.policyDigest !== policyDigest || !validDate(input.date) || !Array.isArray(input.observations))
    fail('Invalid root search batch');
  const expected = new Map(policy.roots.flatMap(root => root.queries.map(query => [`${root.projectId}|${query.id}`, { root, query }])));
  if (input.observations.length !== expected.size) fail('Root search batch must contain every current query');
  const submitted = new Map();
  for (const row of input.observations) {
    if (!exactKeys(row, 'class,date,notes,product,qid,query,source,top')) fail('Invalid organic search observation');
    const key = `${row.product}|${row.qid}`, entry = expected.get(key);
    if (!idOk(row.product) || !idOk(row.qid) || !entry || submitted.has(key) || row.query !== entry.query.text || row.date !== input.date || row.source !== 'web-search'
      || !['A', 'B', 'C'].includes(row.class) || typeof row.notes !== 'string'
      || row.notes.trim().length < 20 || row.notes.length > 2000)
      fail('Incomplete, duplicate or mismatched root search observation');
    validateTop(row, entry.root.rootDomain);
    submitted.set(key,{...row});
  }
  const batch = { format: input.format, ownerStoreId: policy.ownerStoreId, seedDigest: policy.seedDigest,
    policyDigest, date: input.date, observations: [...expected.keys()].map(key=>submitted.get(key)) };
  if (new TextEncoder().encode(JSON.stringify(batch)).length > geoBatchLimit) fail('Root search batch exceeds its size limit', 413);
  return batch;
}

function matchesPanel(row, root) {
  if (!row || row.domain !== root.rootDomain || row.coverage?.scope !== 'root-search') return false;
  const queryById = new Map(root.queries.map(query => [query.id, query.text]));
  return row.coverage.expected === root.queries.length && row.coverage.complete === true
    && row.observations?.length === root.queries.length
    && new Set(row.observations.map(item => item.qid)).size === root.queries.length
    && row.observations.every(item => queryById.get(item.qid) === item.query);
}
function addSignal(previous, label, value, observedAt) {
  const series = [...(previous?.series ?? []).filter(point => Number.isFinite(Date.parse(point.observedAt))
    && Date.parse(point.observedAt) < Date.parse(observedAt)), { observedAt, value }].slice(-60);
  return { label, value, observedAt, series, history: series.length > 1 ? 'comparable' : 'baseline-only' };
}
function historicalReading(row) {
  if(!row?.observedAt)return null;
  const {retainedGeo,...reading}=row;
  return {...reading,status:'retained',coverage:row.coverage?{...row.coverage,scope:'historical-panel'}:null,
    ...(row.hostedImport?{hostedImport:{...row.hostedImport,scope:'historical-policy'}}:{})};
}
export function geoProjectionForBatch(batch, policy, baseline, previous, now, projects=[]) {
  const observedAt = new Date(Math.min(Date.parse(batch.date + 'T12:00:00.000Z'), now)).toISOString();
  return policy.roots.map(root => {
    const prior = baseline.outcomes?.geoAwareness?.find(row => row.projectId === root.projectId);
    const base = prior?.domain === root.rootDomain && prior.coverage?.scope === 'root-search' ? prior : {
      projectId: root.projectId, domain: root.rootDomain, name: projects.find(project=>project.id===root.projectId)?.name??prior?.name??root.projectId,
      observedAt:null,queries:root.queries.length,runCount:0,coverage:{scope:'root-search',expected:root.queries.length,observed:0,missing:root.queries.map(query=>query.id),legacy:prior?.coverage?.scope==='legacy-panel'?prior.coverage:prior?.coverage?.legacy??null},observations:[],
    };
    const latest = previous.find(row => row.projectId === root.projectId && row.domain === root.rootDomain) ?? base;
    const samePanel = matchesPanel(latest, root);
    if (samePanel&&latest.observedAt&&Date.parse(latest.observedAt)>=Date.parse(observedAt))fail('Root search batch is not newer than retained evidence',409);
    const counts = { A: 0, B: 0, C: 0 };
    const readings = new Map(batch.observations.filter(row => row.product === root.projectId).map(row => [row.qid, row]));
    const observations = root.queries.map(query => {
      const row = readings.get(query.id); counts[row.class]++;
      const previousClass = samePanel ? latest.observations.find(item => item.qid === query.id)?.class ?? null : null;
      return { qid: row.qid, query: row.query, kind: query.kind, class: row.class, source: row.source, previousClass };
    });
    return { ...base, observedAt, status: counts.A ? 'top-three' : counts.B ? 'page-one' : 'absent',
      queries: observations.length, classes: counts, observations, runCount: samePanel && Number.isSafeInteger(latest.runCount) ? latest.runCount + 1 : 1,
      coverage: { ...base.coverage, scope: 'root-search', observedAt, expected: observations.length, observed: observations.length, complete: true, missing: [] },
      topThree: addSignal(samePanel ? latest.topThree : null, 'GEO top-three rate', counts.A / observations.length * 100, observedAt),
      pageOne: addSignal(samePanel ? latest.pageOne : null, 'GEO page-one rate', (counts.A + counts.B) / observations.length * 100, observedAt),
      ...(samePanel ? (latest.retainedGeo?{retainedGeo:latest.retainedGeo}:{}) : {retainedGeo:historicalReading(latest.observedAt?latest:prior)}),
      hostedImport: { date: batch.date, policyDigest: batch.policyDigest, source: 'owner-qualified-web-search',scope:'current-root-policy' } };
  });
}

export function reserveGeoBatch(store, batch, policy, baseline, now, projects=[]) {
  const current = state(store);let digest=snapshotDigest(batch);
  if(current.runs.some(run=>run.ownerStoreId!==batch.ownerStoreId||run.seedDigest!==batch.seedDigest))fail('Root search history belongs to another owner seed',409);
  const existing = current.runs.find(run => run.date === batch.date);
  const recorded=existing??current.pending;
  if(recorded?.date===batch.date&&recorded.policyDigest===batch.policyDigest&&recorded.digest!==digest){
    // Earlier qualified builds sorted by query ID. Recover only the exact already-reserved digest.
    const previousOrdering={...batch,observations:[...batch.observations].sort((a,b)=>a.qid.localeCompare(b.qid))};
    if(snapshotDigest(previousOrdering)===recorded.digest){batch=previousOrdering;digest=recorded.digest;}
  }
  if (existing) {
    if (existing.digest !== digest || existing.policyDigest !== batch.policyDigest) fail('Another root search batch already owns this date', 409);
    return { existing };
  }
  if (current.pending && (current.pending.digest !== digest || current.pending.date !== batch.date))
    fail('A different root search batch is awaiting completion; retry the original batch', 409);
  if (current.runs.length >= maximumRuns || current.runs.some(run => run.date >= batch.date))
    fail('Root search history is full or the date is older than a retained batch', 409);
  const day = Date.parse(batch.date), today = Date.parse(new Date(now).toISOString().slice(0, 10));
  if (!current.pending && (day > today || day < today - days))
    fail('Root search batch date must be current or yesterday UTC');
  const reservedAt = current.pending?.reservedAt ?? new Date(now).toISOString();
  const projection = geoProjectionForBatch(batch, policy, baseline, current.projection, Date.parse(reservedAt),projects);
  store.setMetadata(metadataKey, { ...current, pending: { date: batch.date, digest, policyDigest: batch.policyDigest, reservedAt } }, {now: reservedAt});
  return { digest, projection, batch };
}
export async function persistGeoBatch(bucket, batch, digest) {
  const key = geoBatchKey(batch.ownerStoreId, batch.seedDigest, batch.policyDigest, batch.date, digest);
  await bucket.put(key, JSON.stringify(batch), { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: { digest } });
  const object = await bucket.get(key);
  if (!object || object.size < 1 || object.size > geoBatchLimit || snapshotDigest(await object.json()) !== digest)
    fail('Root search batch could not be verified in private evidence storage', 503);
}
export function completeGeoBatch(store, batch, reservation, now) {
  const current = state(store), existing = current.runs.find(run => run.date === batch.date);
  if (existing) {
    if (existing.digest !== reservation.digest) fail('Another root search batch already owns this date', 409);
    return { ...existing, created: false };
  }
  if (current.pending?.digest !== reservation.digest) fail('Root search batch reservation changed', 409);
  const acceptedAt = new Date(now).toISOString();
  const run = { date: batch.date, digest: reservation.digest, policyDigest: batch.policyDigest, ownerStoreId:batch.ownerStoreId, seedDigest:batch.seedDigest,
    observations: batch.observations.length, roots: reservation.projection.length, observedAt: reservation.projection[0].observedAt,
    provenance: 'owner-qualified-web-search', scope: 'current-root-policy', acceptedAt };
  const projection = new Map(current.projection.map(row => [`${row.projectId}|${row.domain}`, row]));
  for (const row of reservation.projection) projection.set(`${row.projectId}|${row.domain}`, row);
  store.setMetadata(metadataKey, { runs: [...current.runs, run], pending: null, projection: [...projection.values()] }, { now: acceptedAt });
  recordRefreshReceipt(store, { family: 'geo', scope: 'portfolio', runId: `geo-import:${run.digest}`, label: 'Owner-qualified web search import',
    state: 'succeeded', startedAt: acceptedAt, finishedAt: acceptedAt, resultCount: run.observations });
  return { ...run, created: true };
}
export function geoImportStatus(store, policy, policyDigest) {
  const current = state(store);
  return { policyDigest, policy, pending: current.pending, runs: current.runs, latest: current.runs.at(-1) ?? null };
}
export async function readGeoBatch(bucket, store, identity, seedDigest, date) {
  if (!validDate(date) || !validDigest(seedDigest)) fail('Invalid root search date or owner seed');
  const run = state(store).runs.find(item => item.date === date);
  if (!run) return null;
  if (!validDigest(run.policyDigest) || !validDigest(run.digest) || run.seedDigest!==seedDigest || run.ownerStoreId!==identity) fail('Root search batch integrity verification failed', 503);
  const object = await bucket.get(geoBatchKey(identity, run.seedDigest, run.policyDigest, date, run.digest));
  if (!object || object.size < 1 || object.size > geoBatchLimit) fail('Root search batch unavailable', 503);
  const batch = await object.json();
  if (snapshotDigest(batch) !== run.digest || batch.ownerStoreId !== identity || batch.seedDigest !== run.seedDigest || batch.date !== date || batch.policyDigest !== run.policyDigest)
    fail('Root search batch integrity verification failed', 503);
  return batch;
}
export async function replayAcceptedGeoBatch(bucket,store,identity,seedDigest,input){
  if(!validDate(input?.date))return null;
  const run=state(store).runs.find(item=>item.date===input.date);
  if(!run)return null;
  const accepted=await readGeoBatch(bucket,store,identity,seedDigest,input.date);
  if(!exactKeys(input,'date,format,observations,policyDigest')||input.format!==accepted.format
    ||input.policyDigest!==accepted.policyDigest||!Array.isArray(input.observations)
    ||input.observations.length!==accepted.observations.length)fail('Another root search batch already owns this date',409);
  const submitted=new Map(input.observations.map(row=>[`${row?.product}|${row?.qid}`,row]));
  if(submitted.size!==accepted.observations.length)fail('Another root search batch already owns this date',409);
  const rows=accepted.observations.map(row=>submitted.get(`${row.product}|${row.qid}`));
  if(rows.some(row=>!row)||snapshotDigest({...accepted,observations:rows})!==run.digest)
    fail('Another root search batch already owns this date',409);
  return {...run,created:false};
}

function withRetainedHistory(latest,historical,baseline){
  const hosted=[latest.retainedGeo,historical].filter(row=>row?.hostedImport?.date);
  const retained=hosted.sort((a,b)=>b.hostedImport.date.localeCompare(a.hostedImport.date))[0]
    ??latest.retainedGeo??historical??historicalReading(baseline);
  return retained?{...latest,retainedGeo:retained}:latest;
}
export function overlayHostedGeo(store, payload, now = new Date().toISOString(), configuredPolicyDigest, projects=[]) {
  const current = state(store), runtime=store.getMetadata('cloud:runtime')?.value;
  if(ownerEnvironment(runtime?.ownerStoreId)!=='production'||!validDigest(runtime?.productionSeedDigest))return payload;
  if (!Array.isArray(current.projection) || !current.projection.length || !Array.isArray(current.runs) || !current.runs.length || current.runs.some(run=>run.ownerStoreId!==runtime.ownerStoreId||run.seedDigest!==runtime.productionSeedDigest)) return payload;
  const latest = current.runs.at(-1), generatedAt = latest?.acceptedAt;
  const batchRows=current.projection.filter(row=>row.hostedImport?.policyDigest===latest.policyDigest&&row.hostedImport?.date===latest.date);
  const active=validDigest(configuredPolicyDigest)&&latest.policyDigest===configuredPolicyDigest
    &&batchRows.length===latest.roots&&batchRows.reduce((count,row)=>count+(row.queries??0),0)===latest.observations
    &&batchRows.every(row=>ownsCurrentRoot(projects,row.projectId,row.domain));
  const currentRows=new Map(), historicalRows=new Map();
  for(const row of current.projection){
    if(active&&row.hostedImport.policyDigest===configuredPolicyDigest&&row.hostedImport.date===latest.date)currentRows.set(row.projectId,row);
    else if(!historicalRows.has(row.projectId)||Date.parse(row.observedAt)>Date.parse(historicalRows.get(row.projectId).observedAt))historicalRows.set(row.projectId,historicalReading(row));
  }
  const baselineRows=payload.outcomes?.geoAwareness??[],seen=new Set();
  const geoAwareness=baselineRows.map(row=>{
    seen.add(row.projectId);
    const latest=currentRows.get(row.projectId),historical=historicalRows.get(row.projectId);
    if(latest){
      const comparable=matchesPanel(row,{rootDomain:latest.domain,queries:latest.observations.map(query=>({id:query.qid,text:query.query}))});
      if(!comparable||Date.parse(latest.observedAt)>(Date.parse(row.observedAt)||0))
        return withRetainedHistory(latest,historical,comparable?null:row);
    }
    return historical??row;
  });
  for(const [id,row] of currentRows)if(!seen.has(id)){geoAwareness.push(withRetainedHistory(row,historicalRows.get(id),null));seen.add(id);}
  for(const [id,row] of historicalRows)if(!seen.has(id))geoAwareness.push(row);
  const rootBatch = { date:latest.date,digest:latest.digest,policyDigest:latest.policyDigest,observations:latest.observations,roots:latest.roots,observedAt:latest.observedAt,acceptedAt:latest.acceptedAt,provenance:latest.provenance,scope:active?latest.scope:'historical-policy',coverage:{expected:latest.observations,observed:latest.observations,complete:true},
    state: !active?'historical':observationFreshness(latest.observedAt, now, EVIDENCE_POLICIES.geo.maximumAgeMs) === 'current' ? 'fresh' : 'stale' };
  return { ...payload, hostedGeo:rootBatch, generatedAt: Date.parse(generatedAt) > (Date.parse(payload.generatedAt) || 0) ? generatedAt : payload.generatedAt,
    outcomes: { ...payload.outcomes, geoAwareness } };
}
