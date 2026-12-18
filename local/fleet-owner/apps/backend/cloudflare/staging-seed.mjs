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
