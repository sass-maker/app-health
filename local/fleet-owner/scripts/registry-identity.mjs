import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

export function resolveFleetIdentity(sourcePath) {
  const path = realpathSync(sourcePath)
  return { path, identity: createHash('sha256').update(path).digest('hex') }
}

export function fleetRegistryIdentity(registryPath) {
  return resolveFleetIdentity(registryPath).identity
}

// The same project IDs can refer to different deployed surfaces after a catalog change.
// Bind local aggregate attribution to the active IDs, domains and access model.
export function fleetMeasurementScope(projects, generated = false) {
  const bindings = projects.flatMap((project) => {
    const active = (generated ? project.portfolio?.status : project.lifecycle?.portfolioStatus) === 'active'
    if (!active) return []
    const deployment = generated ? project : project.deployment
    return [[project.id, deployment?.authModel ?? null, deployment?.domains ?? []]]
  })
  bindings.sort(([left], [right]) => left.localeCompare(right, 'en'))
  return createHash('sha256').update(JSON.stringify(bindings)).digest('hex')
}
