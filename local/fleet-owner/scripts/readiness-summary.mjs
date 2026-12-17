const SITE_HEALTH_SCHEMA = "readiness.two-category.v1"
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000
const MAX_CATALOG_PROJECTS = 60
const REQUIRED_PSI_SAMPLES = 5

const METRICS = [
  { metric: "domain_rating", source: "domains", id: /^domains:signal:[0-9]+$/, unit: "DR /100", min: 0, max: 100 },
  { metric: "desktop_psi_score", source: "performance", id: /^performance:psi:[0-9]+$/, unit: "/100", min: 0, max: 100, preset: "desktop" },
  { metric: "desktop_lcp_ms", source: "performance", id: /^performance:lcp:[0-9]+$/, unit: "ms", min: 1, preset: "desktop" },
  { metric: "mobile_psi_score", source: "psi-swarm.mobile", id: /^mobile:psi$/, unit: "/100", min: 0, max: 100, preset: "mobile-mid" },
  { metric: "mobile_lcp_ms", source: "psi-swarm.mobile", id: /^mobile:lcp$/, unit: "ms", min: 1, preset: "mobile-mid" },
  { metric: "search_clicks", source: "search", id: /^search:clicks:[0-9]+$/, unit: "clicks", min: 0, integer: true },
  { metric: "search_impressions", source: "search", id: /^search:impressions:[0-9]+$/, unit: "impressions", min: 0, integer: true },
  { metric: "search_average_position", source: "search", id: /^search:averagePosition:[0-9]+$/, unit: "position", min: 1 },
]

function catalogId(value) {
  return typeof value === "string" && value === value.trim() && /^[a-z0-9][a-z0-9-]{0,99}$/.test(value)
}

function utcTimestamp(value) {
  if (typeof value !== "string" || value !== value.trim()) return null
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z$/.exec(value)
  const timestamp = Date.parse(value)
  return match && Number.isFinite(timestamp) && timestamp >= 0
    && new Date(timestamp).toISOString().startsWith(match[1])
    ? timestamp
    : null
}

function searchWindow(raw, observedAt) {
  if (typeof raw !== "string" || raw.length > 512) return null
  let period
  try {
    period = JSON.parse(raw)
  } catch {
    return null
  }
  const from = utcTimestamp(period?.start)
  const to = utcTimestamp(period?.end)
  return from !== null && to !== null && from < to && to <= observedAt ? { from, to } : null
}

function projectObservation(row, definition, generatedAt) {
  const { measurement, value } = row
  if (row.unit !== definition.unit || !Number.isFinite(value) || value < definition.min
    || value > (definition.max ?? Number.MAX_SAFE_INTEGER)
    || (definition.integer && !Number.isSafeInteger(value))) return null

  const observedAt = utcTimestamp(row.observedAt)
  const freshUntil = utcTimestamp(measurement?.freshUntil)
  if (observedAt === null || freshUntil === null || observedAt > generatedAt + CLOCK_TOLERANCE_MS
    || freshUntil <= observedAt) return null

  if (!["current", "stale", "retained"].includes(measurement.state)
    || (measurement.state === "current" && row.qualification !== "proxy")) return null
  const state = measurement.state === "current" && freshUntil < generatedAt ? "stale" : measurement.state
  const observation = {
    metric: definition.metric,
    value,
    observed_at: observedAt,
    fresh_until: freshUntil,
    state,
  }

  if (definition.preset) {
    const { preset, samples } = row.context ?? {}
    if (preset !== definition.preset || !Number.isSafeInteger(samples) || samples < REQUIRED_PSI_SAMPLES)
      return null
    observation.samples = samples
  }
  if (definition.source === "search") {
    const window = searchWindow(row.window, observedAt)
    if (!window) return null
    observation.window = window
  }
  return observation
}

/** Build the upload from the local read model and the hosted active catalog ID allowlist. */
export function projectFleetMetricSummary(readiness, allowedCatalogIds) {
  const generatedAt = utcTimestamp(readiness?.generatedAt)
  if (readiness?.schemaVersion !== SITE_HEALTH_SCHEMA || generatedAt === null || !Array.isArray(readiness.projects))
    throw new Error("Expected the current Site Health readiness projection")

  if (!Array.isArray(allowedCatalogIds) || allowedCatalogIds.length > MAX_CATALOG_PROJECTS
    || !allowedCatalogIds.every(catalogId))
    throw new Error("Expected active App Health catalog IDs")
  const allowed = new Set(allowedCatalogIds)
  if (allowed.size !== allowedCatalogIds.length) throw new Error("Duplicate active App Health catalog ID")

  const projects = []
  const seen = new Set()
  for (const project of readiness.projects) {
    if (!allowed.has(project?.id)) continue
    if (seen.has(project.id)) throw new Error("Duplicate readiness project")
    if (!Array.isArray(project.evidence)) throw new Error("Invalid readiness evidence")
    seen.add(project.id)

    const observations = []
    for (const definition of METRICS) {
      // Aggregate rows can be per surface. Without a publishable surface identity,
      // never select one property and present it as the whole project.
      const rows = project.evidence.filter(row => row?.projectId === project.id && row.source === definition.source
        && typeof row.id === "string" && row.id === row.id.trim() && definition.id.test(row.id))
      if (rows.length !== 1) continue
      const observation = projectObservation(rows[0], definition, generatedAt)
      if (observation) observations.push(observation)
    }
    if (observations.length > 0) projects.push({ catalog_id: project.id, observations })
  }
  projects.sort((left, right) => left.catalog_id.localeCompare(right.catalog_id, "en"))
  return { schema_version: 1, source: "fleet-local", generated_at: generatedAt, projects }
}
