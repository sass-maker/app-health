import { qualifiedSeededReadiness } from '../lib/dashboard-backend/seeded-readiness.mjs';
import { createClarityRegistry } from '../lib/dashboard-backend/clarity-core.mjs';
import { readinessObservations } from '../lib/dashboard-backend/readiness.mjs';
import { outcomeProjection, OUTCOME_SOURCES } from '../lib/dashboard-backend/outcome-projection.mjs';
import { buildCollectorManifest, overlayStagingObservations } from './staging-collector-feed.mjs';
import { validateSeedInventorySummaries } from './sitemap-inventory.mjs';
import { evidenceReference, writeEvidence } from './evidence.mjs';
import { ownerEnvironment, validDigest } from '../lib/hosted-owner-identity.mjs';
import { canonicalJson, snapshotDigest, importHostedMigrationBundle, verifyMigrationBundle } from '../lib/store-snapshot.mjs';

export const STAGING_SEED_MAX_BYTES = 16 * 1024 * 1024;

const evidenceFamilies = {
  catalog: 'catalog',
  dashboard: 'dashboard',
  uiLibrary: 'ui-library',
  capabilities: 'capabilities',
  spend: 'spend',
  clarityPolicy: 'policy',
};

export function prepareStagingSeed(stageId, migration, evidence) {
  if (ownerEnvironment(stageId) !== 'staging') throw new Error('An isolated staging identity is required');
  return prepareHostedSeed(stageId, migration, evidence);
}

export function prepareProductionSeed(stageId, migration, evidence) {
  if (ownerEnvironment(stageId) !== 'production') throw new Error('An isolated production identity is required');
  return prepareHostedSeed(stageId, migration, evidence);
}

function prepareHostedSeed(stageId, migration, evidence) {
  verifyMigrationBundle(migration);
  const environment = ownerEnvironment(stageId);
  if (environment === 'production') {
    const time = Date.parse(migration.watermark.startsWith('final-') ? migration.watermark.slice(6) : '');
    if (!Number.isFinite(time) || new Date(time).toISOString() !== migration.watermark.slice(6)
      || time > Date.parse(migration.createdAt)) throw new Error('A final production source watermark is required');
    if (Object.values(migration.stores).some(store => !Number.isFinite(Date.parse(store.createdAt))
      || Date.parse(store.createdAt) < time || Date.parse(store.createdAt) > Date.parse(migration.createdAt))) {
      throw new Error('Every production store must be exported after the final watermark and within the bundle');
    }
  }
  const metadata = migration.stores.dashboard.tables.find(table => table.name === 'local_metadata');
  if (!metadata || metadata.rows.some(row => String(row.key).startsWith('cloud:'))) {
    throw new Error('Staging requires a native dashboard export without cloud control metadata');
  }
  if (!evidence || canonicalJson(Object.keys(evidence).sort()) !== canonicalJson(Object.keys(evidenceFamilies).sort())) {
    throw new Error('The staging seed requires all six runtime evidence documents');
  }
  for (const [key, family] of Object.entries(evidenceFamilies)) {
    if (evidenceReference(evidence[key]).family !== family) throw new Error('Staging evidence family mismatch');
  }
  const catalog = evidence.catalog.payload;
  if (!Array.isArray(catalog?.projects) || catalog.projects.length === 0 || !Array.isArray(catalog.collections)) {
    throw new Error('The staging seed requires a populated catalog and project collections');
  }
  const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
  const supplemental=project=>project.id.startsWith('repo:')&&project.audience==null&&project.portfolioStatus==null
    &&(project.lifecycle?.status??project.lifecycle)==='inactive'&&(project.domains?.length??0)===0;
  const ids=new Map();
  for(const project of catalog.projects){
    if(!object(project)||typeof project.id!=='string'||!project.id)throw new Error('Invalid catalog project identity');
    if(ids.has(project.id)&&(!supplemental(project)||!supplemental(ids.get(project.id))))throw new Error('Invalid catalog project identity');
    ids.set(project.id,project);
  }
  if(catalog.collections.some(collection=>!object(collection)||typeof collection.id!=='string'||!collection.id
    ||typeof collection.name!=='string'||!collection.name||typeof collection.description!=='string'||typeof collection.rootDomain!=='string'
    ||typeof collection.websiteUrl!=='string'||(collection.priority!=null&&typeof collection.priority!=='string')
    ||(collection.growthFocus!=null&&(!object(collection.growthFocus)||typeof collection.growthFocus.level!=='string'||!Array.isArray(collection.growthFocus.domains)||collection.growthFocus.domains.some(domain=>typeof domain!=='string')))
    ||!Array.isArray(collection.projectIds)||collection.projectIds.some(id=>typeof id!=='string'||!id)))throw new Error('Invalid catalog collection evidence');
  const dashboard=evidence.dashboard.payload,ui=evidence.uiLibrary.payload,capabilities=evidence.capabilities.payload,spend=evidence.spend.payload,clarity=evidence.clarityPolicy.payload;
  if(!object(dashboard)||!Number.isFinite(Date.parse(dashboard.generatedAt))||!object(dashboard.outcomes)
    ||!['domains','search','performance'].every(family=>Array.isArray(dashboard.outcomes[family]))

    ||!object(ui)||!Array.isArray(ui.projects)||ui.projects.some(project=>!object(project)||typeof project.id!=='string'||!project.id)
    ||(ui.siteHealth!==null&&!object(ui.siteHealth))
    ||!object(capabilities)||!object(capabilities.sources)||!object(spend)||typeof spend.state!=='string'
    ||!object(clarity)||!Array.isArray(clarity.journeys?.projects))throw new Error('Invalid hosted runtime evidence payload');
  qualifiedSeededReadiness(dashboard.readinessObservations===undefined?[]:dashboard.readinessObservations,{strict:true});
  createClarityRegistry(clarity.registry,clarity.capabilities,new Map(clarity.journeys.projects.map(row=>[row.id,row])));
  validateSeedInventorySummaries(catalog,dashboard);
  const preview=overlayStagingObservations({getMetadata:()=>null},dashboard,dashboard.generatedAt);
  readinessObservations(catalog.projects,preview,preview.clarityByProject??{});
  for(const family of Object.keys(OUTCOME_SOURCES))outcomeProjection(preview,family,{now:dashboard.generatedAt});
  buildCollectorManifest(stageId,{stagingSeedDigest:'0'.repeat(64),productionSeedDigest:'0'.repeat(64)},dashboard,catalog);
  const body = { format: `app-health.fleet-${environment}-seed.v1`, stageId, migration, evidence };
  return { ...body, digest: snapshotDigest(body) };
}

export async function seedStaging(env) {
  if (env.SITE_HEALTH_WRITER_ROLE !== 'staging' || !env.SITE_HEALTH_STAGING_SEED_DIGEST) return;
  return seedHosted(env, 'staging', env.SITE_HEALTH_STAGING_SEED_DIGEST);
}

export async function seedProduction(env) {
  if (env.SITE_HEALTH_WRITER_ROLE !== 'production-standby') return;
  return seedHosted(env, 'production', env.SITE_HEALTH_PRODUCTION_SEED_DIGEST);
}

async function seedHosted(env, environment, seedDigest) {
  const stageId = env.OWNER_STORE_ID;
  if (ownerEnvironment(stageId) !== environment || !validDigest(seedDigest)) throw new Error('Invalid hosted seed configuration');
  const dashboard = env.DASHBOARD.getByName(stageId);
  const runtime = await dashboard.runtime();
  if (environment === 'staging' && runtime?.stagingSeedDigest === seedDigest) return;
  if (environment === 'production' && runtime?.ownerStoreId === stageId && runtime.productionSeedDigest === seedDigest) return;
  if (runtime) throw new Error('Use a fresh staging identity for a different seed');

  const object = await env.EVIDENCE.get(`${environment}-seeds/${seedDigest}.json`);
  if (!object || object.size > STAGING_SEED_MAX_BYTES) throw new Error('Staging seed missing or too large');
  const seed = await object.json();
  const prepared = environment === 'staging'
    ? prepareStagingSeed(seed.stageId, seed.migration, seed.evidence)
    : prepareProductionSeed(seed.stageId, seed.migration, seed.evidence);
  if (seed.format !== prepared.format || prepared.digest !== seedDigest || seed.digest !== seedDigest || seed.stageId !== stageId
    || (environment === 'production' && canonicalJson(seed) !== canonicalJson(prepared))) {
    throw new Error('Staging seed is for a different identity or failed integrity verification');
  }

  await importHostedMigrationBundle(prepared.migration, {
    dashboard: env.DASHBOARD,
    brand: env.BRAND,
    'app-store': env.APP_STORE,
  }, stageId);
  const references = {};
  for (const key of Object.keys(evidenceFamilies)) {
    references[key] = await writeEvidence(env.EVIDENCE, prepared.evidence[key]);
  }
  // The dashboard only serves the imported state once all stores and evidence have verified.
  if (environment === 'staging') {
    await dashboard.publishStagingRuntime({ ...references, stagingSeedDigest: seedDigest });
  } else {
    await dashboard.publishProductionRuntime({ ...references, ownerStoreId: stageId, productionSeedDigest: seedDigest,
      sourceRevision: seed.migration.sourceRevision, watermark: seed.migration.watermark });
  }
}
