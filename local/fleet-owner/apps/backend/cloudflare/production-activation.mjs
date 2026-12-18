import { canonicalJson, snapshotDigest } from '../lib/store-snapshot.mjs';
import { ownerEnvironment, productionSeedMatches, validDigest } from '../lib/hosted-owner-identity.mjs';
import { HTTP_FAMILIES } from './http-collectors.mjs';

const ACTIVATION_LIMIT = 16 * 1024;
const activationFormat = 'app-health.fleet-production-activation.v1';

export function prepareProductionActivation({ ownerStoreId, seedDigest, sourceRevision, watermark,
  expectedRevision, collectors, externalCollectors }) {
  if (ownerEnvironment(ownerStoreId) !== 'production' || !validDigest(seedDigest)
    || !/^[a-f0-9]{40}$/.test(sourceRevision ?? '') || typeof watermark !== 'string'
    || !watermark.startsWith('final-') || !Number.isFinite(Date.parse(watermark.slice(6)))
    || new Date(watermark.slice(6)).toISOString() !== watermark.slice(6)
    || expectedRevision !== 1 || typeof externalCollectors !== 'boolean'
    || !collectors || typeof collectors !== 'object' || Array.isArray(collectors)) {
    throw new Error('Invalid production activation');
  }
  const policies = {};
  for (const [family, config] of Object.entries(collectors)) {
    if (!HTTP_FAMILIES.includes(family) || !config || canonicalJson(Object.keys(config).sort()) !== '["enabled","schedule"]'
      || typeof config.enabled !== 'boolean' || typeof config.schedule !== 'boolean' || (!config.enabled && config.schedule)) {
      throw new Error('Invalid production HTTP collector policy');
    }
    policies[family] = { enabled: config.enabled, schedule: config.schedule };
  }
  const body = { format: activationFormat, ownerStoreId, seedDigest, sourceRevision, watermark,
    expectedRevision, collectors: policies, externalCollectors };
  return { ...body, digest: snapshotDigest(body) };
}

export function verifyProductionActivation(document, env, runtime) {
  const prepared = prepareProductionActivation(document ?? {});
  if (canonicalJson(prepared) !== canonicalJson(document) || prepared.digest !== env.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST
    || env.SITE_HEALTH_WRITER_ROLE !== 'active' || !productionSeedMatches(env, runtime)
    || prepared.ownerStoreId !== env.OWNER_STORE_ID || prepared.seedDigest !== runtime.productionSeedDigest
    || prepared.sourceRevision !== runtime.sourceRevision || prepared.watermark !== runtime.watermark) {
    throw new Error('Production activation identity or digest mismatch');
  }
  return prepared;
}

export async function activateProduction(env) {
  if (env.SITE_HEALTH_WRITER_ROLE !== 'active' || !env.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST) return;
  const digest = env.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST;
  if (ownerEnvironment(env.OWNER_STORE_ID) !== 'production' || !validDigest(digest)) throw new Error('Invalid production activation configuration');
  const dashboard = env.DASHBOARD.getByName(env.OWNER_STORE_ID);
  if (await dashboard.writerAvailable()) { await dashboard.scheduleJobs(); return; }
  const object = await env.EVIDENCE.get(`production-activations/${digest}.json`);
  if (!object || object.size > ACTIVATION_LIMIT) throw new Error('Production activation missing or too large');
  await dashboard.publishProductionActivation(await object.json());
}
