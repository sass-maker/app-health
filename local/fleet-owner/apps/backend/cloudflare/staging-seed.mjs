import { evidenceReference, writeEvidence } from './evidence.mjs';
import { canonicalJson, snapshotDigest, stageMigrationBundle, verifyMigrationBundle } from '../lib/store-snapshot.mjs';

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
  if (typeof stageId !== 'string' || !/^staging-[a-z0-9-]{1,100}$/.test(stageId)) {
    throw new Error('An isolated staging identity is required');
  }
  verifyMigrationBundle(migration);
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
  const body = { format: 'app-health.fleet-staging-seed.v1', stageId, migration, evidence };
  return { ...body, digest: snapshotDigest(body) };
}

export async function seedStaging(env) {
  const seedDigest = env.SITE_HEALTH_STAGING_SEED_DIGEST;
  if (env.SITE_HEALTH_WRITER_ROLE !== 'staging' || !seedDigest) return;
  const stageId = env.OWNER_STORE_ID;
  if (!/^staging-[a-z0-9-]{1,100}$/.test(stageId ?? '') || !/^[a-f0-9]{64}$/.test(seedDigest)) {
    throw new Error('Invalid staging seed configuration');
  }
  const dashboard = env.DASHBOARD.getByName(stageId);
  const runtime = await dashboard.runtime();
  if (runtime?.stagingSeedDigest === seedDigest) return;
  if (runtime) throw new Error('Use a fresh staging identity for a different seed');

  const object = await env.EVIDENCE.get(`staging-seeds/${seedDigest}.json`);
  if (!object || object.size > STAGING_SEED_MAX_BYTES) throw new Error('Staging seed missing or too large');
  const seed = await object.json();
  const prepared = prepareStagingSeed(seed.stageId, seed.migration, seed.evidence);
  if (seed.format !== prepared.format || prepared.digest !== seedDigest || seed.digest !== seedDigest || seed.stageId !== stageId) {
    throw new Error('Staging seed is for a different identity or failed integrity verification');
  }

  await stageMigrationBundle(prepared.migration, {
    dashboard: env.DASHBOARD,
    brand: env.BRAND,
    'app-store': env.APP_STORE,
  }, { stageId });
  const references = {};
  for (const key of Object.keys(evidenceFamilies)) {
    references[key] = await writeEvidence(env.EVIDENCE, prepared.evidence[key]);
  }
  // The dashboard only serves the imported state once all stores and evidence have verified.
  await dashboard.publishStagingRuntime({ ...references, stagingSeedDigest: seedDigest });
}
