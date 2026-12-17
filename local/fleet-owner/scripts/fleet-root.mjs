import { basename, dirname, resolve } from 'node:path';

export function resolveFleetWorkspace(ownerRepository, env = process.env) {
  if (env.APP_HEALTH_FLEET_ROOT) return resolve(env.APP_HEALTH_FLEET_ROOT);
  if (basename(ownerRepository) === 'fleet-owner' && basename(dirname(ownerRepository)) === 'local') {
    return resolve(ownerRepository, '../../..');
  }
  return dirname(ownerRepository);
}
