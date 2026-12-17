import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

export function resolveFleetIdentity(sourcePath) {
  const path = realpathSync(sourcePath)
  return { path, identity: createHash('sha256').update(path).digest('hex') }
}

export function fleetRegistryIdentity(registryPath) {
  return resolveFleetIdentity(registryPath).identity
}

// Operations generation hashes the parsed catalog using the same JSON serialization.
export function fleetCatalogRevision(catalog) {
  return createHash('sha256').update(JSON.stringify(catalog)).digest('hex')
}
