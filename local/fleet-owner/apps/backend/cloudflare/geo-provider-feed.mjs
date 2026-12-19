import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { EVIDENCE_POLICIES, recordRefreshReceipt } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { observationFreshness } from '../lib/dashboard-backend/measurement-contract.mjs';
import { ownerEnvironment, validDigest } from '../lib/hosted-owner-identity.mjs';
import {
  geoProvider, geoProviderTargetFormat, geoProviderQueryCount, geoProviderBatchLimit,
  geoProviderTargets, qualifyGeoProviderBatch,
} from './geo-provider-contract.mjs';

const metadataKey = 'cloud:geo-freeserp';
const dayMs = 86_400_000;
const maximumRuns = 520;
const maximumAdmissionMs = 90 * 60_000;
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const state = store => store.getMetadata(metadataKey)?.value ?? { runs: [], projection: [], admission: null };
const utc = at => new Date(at).toISOString();
function weekStart(now) {
  const date = new Date(now);
  const midnight = Date.parse(utc(now).slice(0, 10));
  return utc(midnight - date.getUTCDay() * dayMs).slice(0, 10);
}
function sameIdentity(row, identity, seedDigest) {
  return row?.ownerStoreId === identity && row.seedDigest === seedDigest;
}
function keyForBatch(batch, digest) {
  return `geo-provider-batches/${geoProvider}/${batch.ownerStoreId}/${batch.seedDigest}/${batch.policyDigest}/${batch.date}-${digest}.json`;
}
function noAdmission(reason) {
  return { format: geoProviderTargetFormat, source: geoProvider, admitted: false, reason };
}
export function admitGeoProvider(store, policy, policyDigest, projects, catalogDigest, runId, now) {
  if (ownerEnvironment(policy.ownerStoreId) !== 'production' || !validDigest(policy.seedDigest) || !validDigest(policyDigest) || !validDigest(catalogDigest) || !/^[1-9]\d{0,19}:[1-9]\d{0,5}$/u.test(runId)) fail('GEO provider admission unavailable', 503);
  const current = state(store);
  if (current.runs.some(row => row.ownerStoreId !== policy.ownerStoreId)) fail('GEO provider history belongs to another owner', 409);
  const week = weekStart(now);
  const published = current.runs.find(row => row.week === week);
  if (published) {
    if (!sameIdentity(published, policy.ownerStoreId, policy.seedDigest) || published.policyDigest !== policyDigest) return noAdmission('admitted-without-publication');
    return noAdmission(published.observations > 0 ? 'already-published' : 'published-without-measurement');
  }
  const previous = current.admission;
  if (previous?.week === week) {
    if (previous.manifest.runId === runId && !previous.pendingDigest && now - Date.parse(previous.manifest.admittedAt) <= maximumAdmissionMs && sameIdentity(previous.manifest, policy.ownerStoreId, policy.seedDigest) && previous.manifest.policyDigest === policyDigest && previous.catalogDigest === catalogDigest) return previous.manifest;
    return noAdmission('admitted-without-publication');
  }
  if (previous?.pendingDigest && now - Date.parse(previous.manifest.admittedAt) <= maximumAdmissionMs) fail('Earlier GEO provider publication requires recovery', 409);
  if (current.runs.length >= maximumRuns) fail('GEO provider history is full', 409);
  const manifest = { format: geoProviderTargetFormat, admitted: true, source: geoProvider, ownerStoreId: policy.ownerStoreId,
    seedDigest: policy.seedDigest, policyDigest, runId, admittedAt: utc(now), date: utc(now).slice(0, 10),
    targets: geoProviderTargets(policy, projects) };
  store.setMetadata(metadataKey, { ...current, admission: { week, catalogDigest, manifest, pendingDigest: null } }, { now: utc(now) });
  return manifest;
}
export function reserveGeoProvider(store, input, runId, identity, seedDigest, policyDigest, catalogDigest, now) {
  const current = state(store);
  const existing = current.runs.find(row => row.runId === runId);
  if (existing) {
    if (!sameIdentity(existing,identity,seedDigest) || existing.policyDigest!==policyDigest) fail('GEO provider run belongs to another policy',409);
    return { existing };
  }
  const admission = current.admission;
  if (!admission || admission.manifest.runId !== runId || !sameIdentity(admission.manifest, identity, seedDigest) || admission.manifest.policyDigest !== policyDigest || admission.catalogDigest !== catalogDigest || now - Date.parse(admission.manifest.admittedAt) > maximumAdmissionMs) fail('GEO provider run was not admitted for this policy', 409);
  const batch = qualifyGeoProviderBatch(input, admission.manifest, now);
  const digest = snapshotDigest(batch);
  if (admission.pendingDigest && admission.pendingDigest !== digest) fail('Another GEO provider batch is reserved', 409);
  store.setMetadata(metadataKey, { ...current, admission: { ...admission, pendingDigest: digest } }, { now: utc(now) });
  return { batch, digest, admission };
}
export async function persistGeoProvider(bucket, batch, digest) {
  const key = keyForBatch(batch, digest);
  await bucket.put(key, JSON.stringify(batch), { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: { digest } });
  const stored = await bucket.get(key);
  if (!stored || stored.size < 1 || stored.size > geoProviderBatchLimit || snapshotDigest(await stored.json()) !== digest) fail('GEO provider evidence could not be verified', 503);
}
function comparable(previous, batch) {
  return previous?.hostedImport?.source === geoProvider && previous.hostedImport.policyDigest === batch.policyDigest && previous.hostedImport.seedDigest === batch.seedDigest;
}
function signal(previous, label, value, observedAt) {
  const series = (previous?.series ?? []).slice(value === null ? -60 : -59);
  if (value !== null) series.push({ value, observedAt });
  return { label, value, observedAt: value === null ? null : observedAt, series, history: series.length > 1 ? 'comparable' : 'baseline-only' };
}
function medianCaptureAge(observations) {
  const days=observations.flatMap(row=>row.results.map(result=>Math.max(0,(Date.parse(row.observedAt)-Date.parse(result.captureAt))/dayMs))).sort((a,b)=>a-b);
  if(!days.length)return null;
  const mid=Math.floor(days.length/2);
  return Math.round(days.length%2?days[mid]:(days[mid-1]+days[mid])/2);
}
function rootProjection(targets, observations, project, previous, batch, acceptedAt) {
  const byQuery = new Map(observations.map(row => [row.qid, row]));
  const prior = comparable(previous, batch) ? previous : null;
  const counts = { A: 0, B: 0, C: 0 };
  const readings = targets.map(target => {
    const row = byQuery.get(target.qid);
    if (row.class !== null) counts[row.class]++;
    const captures = row.results.map(result => result.captureAt).sort();
    const previousReading=prior?.observations.find(item=>item.qid===row.qid);
    const lastGood=row.class===null?(previousReading?.class?{class:previousReading.class,observedAt:previousReading.observedAt}:previousReading?.lastGood??null):null;
    return { qid: target.qid, query: target.query, kind: target.kind, class: row.class, source: geoProvider,
      reason: row.reason, attempts:row.attempts, lastGood, resultCount: row.results.length, plausibleCount: row.results.filter(result => result.plausible).length,
      oldestCaptureAt: captures[0] ?? null, newestCaptureAt: captures.at(-1) ?? null,
      observedAt: row.observedAt, previousClass: row.class === null ? null : previousReading?.class ?? previousReading?.lastGood?.class ?? null };
  });
  const observed = counts.A + counts.B + counts.C;
  const complete = observed === targets.length;
  const oldestCaptureAt = readings.map(row => row.oldestCaptureAt).filter(Boolean).sort()[0] ?? null;
  const observedAt = readings.filter(row => row.class !== null).map(row => row.observedAt).sort().at(-1) ?? null;
  const attemptedAt = readings.filter(row => row.attempts > 0).map(row => row.observedAt).sort().at(-1) ?? null;
  return { projectId: targets[0].product, name: project?.name ?? targets[0].product, domain: targets[0].rootDomain,
    observedAt, attemptedAt, status: complete ? counts.A ? 'top-three' : counts.B ? 'page-one' : 'absent' : observed > 0 ? 'partial' : 'unavailable',
    queries: targets.length, classes: counts, observations: readings,
    coverage: { scope: 'root-search', expected: targets.length, observed, complete, observedAt, missing: readings.filter(row => row.class === null).map(row => row.qid) },
    oldestCaptureAt, medianCaptureAgeDays: medianCaptureAge(targets.map(target=>byQuery.get(target.qid))), runCount: (prior?.runCount ?? 0) + Number(complete),
    topThree: signal(prior?.topThree, 'FreeSerp Global top-three rate', complete ? 100 * counts.A / targets.length : null, observedAt),
    pageOne: signal(prior?.pageOne, 'FreeSerp Global page-one rate', complete ? 100 * (counts.A + counts.B) / targets.length : null, observedAt),
    hostedImport: { date: batch.date, policyDigest: batch.policyDigest, seedDigest:batch.seedDigest, source: geoProvider, scope: 'current-root-policy', acceptedAt } };
}
export function completeGeoProvider(store, batch, digest, projects, now) {
  const current = state(store);
  const existing = current.runs.find(row => row.runId === batch.runId);
  if (existing) {
    if (existing.digest !== digest) fail('Another GEO provider batch is published', 409);
    return { ...publicReceipt(existing), created: false };
  }
  const admission = current.admission;
  if (admission?.pendingDigest !== digest || admission.manifest.runId !== batch.runId) fail('GEO provider reservation changed', 409);
  const acceptedAt = utc(now);
  const groups = new Map();
  for (const target of admission.manifest.targets) {
    if (!groups.has(target.product)) groups.set(target.product, []);
    groups.get(target.product).push(target);
  }
  const projection = [...groups].map(([product, targets]) => rootProjection(targets, batch.observations, projects.find(row => row.id === product),
    current.projection.find(row => row.projectId === product && row.domain === targets[0].rootDomain), batch, acceptedAt));
  const measured = batch.observations.filter(row => row.class !== null).length;
  const receipt = { source: geoProvider, provenance: 'github-hosted-independent-index', ownerStoreId: batch.ownerStoreId, seedDigest: batch.seedDigest,
    policyDigest: batch.policyDigest, date: batch.date, digest, runId: batch.runId, week: admission.week,
    observations: measured, expected: geoProviderQueryCount, requests: batch.observations.reduce((sum, row) => sum + row.attempts, 0),
    roots: projection.length, medianCaptureAgeDays: medianCaptureAge(batch.observations),
    observedAt: batch.observations.filter(row => row.class !== null).map(row => row.observedAt).sort().at(-1) ?? null,
    attemptedAt: batch.observations.filter(row => row.attempts > 0).map(row => row.observedAt).sort().at(-1) ?? null, acceptedAt };
  store.setMetadata(metadataKey, { runs: [...current.runs, receipt], projection, admission: null }, { now: acceptedAt });
  recordRefreshReceipt(store, { family: 'geo-freeserp', scope: 'portfolio', runId: 'geo-provider:' + digest,
    label: 'FreeSerp Global independent-index queries', state: measured === geoProviderQueryCount ? 'succeeded' : 'failed',
    startedAt: admission.manifest.admittedAt, finishedAt: acceptedAt, resultCount: measured, lastSuccessAt: current.runs.filter(row=>row.seedDigest===batch.seedDigest&&row.policyDigest===batch.policyDigest&&row.observations===geoProviderQueryCount).at(-1)?.acceptedAt??null,
    summary: `${measured}/${geoProviderQueryCount} qualified FreeSerp Global queries; unavailable cells are unmeasured` },{inheritSuccess:false});
  return { ...receipt, created: true };
}
export async function readGeoProviderBatch(bucket, store, identity, seedDigest, date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(date)) fail('Invalid GEO provider date');
  const run = state(store).runs.find(row => row.date === date&&sameIdentity(row,identity,seedDigest));
  if (!run) return null;
  if ( !validDigest(run.digest) || !validDigest(run.policyDigest)) fail('GEO provider evidence integrity failure', 503);
  const object = await bucket.get(keyForBatch(run, run.digest));
  if (!object || object.size < 1 || object.size > geoProviderBatchLimit) fail('GEO provider evidence unavailable', 503);
  const document = await object.json();
  if (snapshotDigest(document) !== run.digest || !sameIdentity(document, identity, seedDigest) || document.policyDigest !== run.policyDigest || document.date !== date || document.source !== geoProvider) fail('GEO provider evidence integrity failure', 503);
  return document;
}
export async function replayGeoProvider(bucket, store, identity, seedDigest, input, existing) {
  const accepted = await readGeoProviderBatch(bucket, store, identity, seedDigest, existing.date);
  if (!accepted || snapshotDigest(input) !== existing.digest) fail('Another GEO provider batch is published', 409);
  return { ...publicReceipt(existing), created: false };
}
function publicReceipt(row) {
  return row.observations > 0 ? row : { ...row, observedAt: null, attemptedAt: row.attemptedAt ?? null };
}
export function geoProviderStatus(store,identity,seedDigest) {
  const all=state(store).runs.filter(row=>row.ownerStoreId===identity&&validDigest(row.seedDigest)).map(publicReceipt);
  const runs=all.filter(row=>row.seedDigest===seedDigest);
  return { source:geoProvider,latest:runs.at(-1)??null,runs,historicalRuns:all.filter(row=>row.seedDigest!==seedDigest) };
}
export async function recoverGeoProvider(bucket, store, identity, seedDigest, policyDigest, catalogDigest, now, transaction, projects, authorized) {
  const admission = state(store).admission;
  if (!admission?.pendingDigest || !sameIdentity(admission.manifest, identity, seedDigest) || admission.manifest.policyDigest !== policyDigest || admission.catalogDigest !== catalogDigest) return;
  const object = await bucket.get(keyForBatch(admission.manifest, admission.pendingDigest));
  if (!object) {
    // A reserved but never uploaded batch cannot count as a measurement. Allow
    // the next weekly admission once its execution window has expired.
    if (now - Date.parse(admission.manifest.admittedAt) > maximumAdmissionMs) transaction(() => {
      const current = state(store);
      if (authorized() && current.admission?.pendingDigest === admission.pendingDigest) store.setMetadata(metadataKey, { ...current, admission: { ...admission, pendingDigest: null } }, { now: utc(now) });
    });
    return;
  }
  if (object.size < 1 || object.size > geoProviderBatchLimit) fail('Pending GEO provider batch unavailable', 503);
  const batch = await object.json();
  if (snapshotDigest(batch) !== admission.pendingDigest) fail('Pending GEO provider batch integrity failure', 503);
  transaction(() => {
    if (!authorized()) fail('GEO provider authorization changed', 409);
    completeGeoProvider(store, batch, admission.pendingDigest, projects, now);
  });
}
export function overlayGeoProvider(store, payload, now, policyDigest, projects) {
  const current = state(store);
  const runtime = store.getMetadata('cloud:runtime')?.value;
  const latest = current.runs.at(-1);
  if (!latest || !sameIdentity(latest, runtime?.ownerStoreId, runtime?.productionSeedDigest) || ownerEnvironment(runtime.ownerStoreId) !== 'production' || !validDigest(policyDigest) || latest.policyDigest !== policyDigest) return payload;
  const projections = current.projection;
  if (!Array.isArray(projections) || projections.length !== latest.roots || projections.reduce((sum, row) => sum + row.coverage.expected, 0) !== geoProviderQueryCount || projections.reduce((sum, row) => sum + row.coverage.observed, 0) !== latest.observations) return payload;
  if (!projections.every(row => projects.some(project => project.id === row.projectId && isCurrentPortfolioProject(project) && project.domains?.some(domain => {
    try { return new URL(domain.includes('://') ? domain : 'https://' + domain).hostname.replace(/^www\./u, '') === row.domain; } catch { return false; }
  })))) return payload;
  const previous = payload.outcomes?.geoAwareness ?? [];
  const currentIds = new Set(projections.map(row => row.projectId));
  const rows = projections.map(row => {
    const retained = previous.find(item => item.projectId === row.projectId);
    const legacy = retained?.coverage?.scope === 'legacy-panel' ? retained.coverage : retained?.coverage?.legacy ?? null;
    const projected = { ...row, coverage: { ...row.coverage, legacy } };
    if (!retained?.observedAt) return projected;
    const { retainedGeo: _older, ...earlier } = retained;
    return { ...projected, retainedGeo: { ...earlier, status: 'retained', coverage: earlier.coverage ? { ...earlier.coverage, scope: 'historical-panel' } : null,
      ...(earlier.hostedImport ? { hostedImport: earlier.hostedImport } : {}) } };
  });
  const fresh = observationFreshness(latest.observedAt, now, EVIDENCE_POLICIES.geo.maximumAgeMs) === 'current';
  return { ...payload, generatedAt: Date.parse(latest.acceptedAt) > Date.parse(payload.generatedAt) ? latest.acceptedAt : payload.generatedAt,
    hostedGeo: { ...publicReceipt(latest), scope: 'current-root-policy', coverage: { expected: geoProviderQueryCount, observed: latest.observations, complete: latest.observations === geoProviderQueryCount },
      state: !latest.observations ? 'unavailable' : fresh ? latest.observations === geoProviderQueryCount ? 'fresh' : 'partial' : 'stale',
      ownerRootBatch: payload.hostedGeo ?? null },
    outcomes: { ...payload.outcomes, geoAwareness: [...rows, ...previous.filter(row => !currentIds.has(row.projectId))] } };
}
