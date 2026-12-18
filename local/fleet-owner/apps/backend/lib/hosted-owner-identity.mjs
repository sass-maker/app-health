const STAGING_ID = /^staging-[a-z0-9-]{1,100}$/;
const PRODUCTION_ID = /^production-[a-z0-9-]{1,100}$/;
const DIGEST = /^[a-f0-9]{64}$/;

export const validDigest = value => typeof value === 'string' && DIGEST.test(value);

export function ownerEnvironment(identity) {
  if (typeof identity !== 'string') return null;
  if (STAGING_ID.test(identity)) return 'staging';
  if (PRODUCTION_ID.test(identity)) return 'production';
  return null;
}

export function productionSeedMatches(env, runtime) {
  return ownerEnvironment(env.OWNER_STORE_ID) === 'production'
    && validDigest(env.SITE_HEALTH_PRODUCTION_SEED_DIGEST)
    && runtime?.ownerStoreId === env.OWNER_STORE_ID
    && runtime.productionSeedDigest === env.SITE_HEALTH_PRODUCTION_SEED_DIGEST;
}

export function productionWriterActive(env, runtime) {
  return env.SITE_HEALTH_WRITER_ROLE === 'active' && productionSeedMatches(env, runtime)
    && validDigest(env.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST)
    && runtime.productionActivationDigest === env.SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST
    && runtime.revision === 2 && runtime.revision === runtime.productionActivationRevision;
}

export function hostedCollectorSeed(env, runtime) {
  if (env.SITE_HEALTH_WRITER_ROLE === 'staging' && env.SITE_HEALTH_STAGING_COLLECTIONS === '1'
    && ownerEnvironment(env.OWNER_STORE_ID) === 'staging' && validDigest(runtime?.stagingSeedDigest)
    && runtime.stagingSeedDigest === env.SITE_HEALTH_STAGING_SEED_DIGEST) return runtime.stagingSeedDigest;
  if (productionWriterActive(env, runtime) && env.SITE_HEALTH_PRODUCTION_COLLECTIONS === '1'
    && runtime.externalCollectors === true) return runtime.productionSeedDigest;
  return null;
}
