import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

export function fleetRegistryIdentity(registryPath) {
  return createHash('sha256').update(realpathSync(registryPath)).digest('hex')
}
