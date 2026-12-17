import assert from "node:assert/strict"
import test from "node:test"
import { projectFleetMetricSummary } from "./readiness-summary.mjs"

const generatedAt = "2026-12-16T00:00:00.000Z"
const observedAt = "2026-12-15T12:02:00.000Z"
const freshUntil = "2026-12-22T12:02:00.000Z"
const period = { start: "2026-11-15T00:00:00.000Z", end: "2026-12-13T23:59:59.999Z" }

function row(patch = {}) {
  return {
    projectId: "fixture",
    id: "search:clicks:0",
    source: "search",
    unit: "clicks",
    value: 0,
    observedAt,
    qualification: "proxy",
    measurement: { state: "current", freshUntil },
    window: JSON.stringify({ ...period, scope: "private resource" }),
    label: "A private name",
    gap: "A private note",
    context: { detail: "A private model prompt", scope: "https://hidden.invalid/" },
    ...patch,
  }
}

function project(evidence, id = "fixture") {
  return { id, evidence, name: "Private product name", state: { notes: "Owner notes" } }
}

function readiness(...projects) {
  return { schemaVersion: "readiness.two-category.v1", generatedAt, projects, backup: "Private history" }
}

test("allows exact selected measures, including a real zero, and projects only explicitly publishable fields", () => {
  const evidence = [
    row({ id: "domains:signal:0", source: "domains", unit: "DR /100", value: 30 }),
    row({ id: "performance:psi:0", source: "performance", unit: "/100", value: 98,
      context: { preset: "desktop", samples: 5, scope: "https://hidden.invalid/" } }),
    row({ id: "mobile:lcp", source: "psi-swarm.mobile", unit: "ms", value: 1800,
      context: { preset: "mobile-mid", samples: 5 } }),
    row(),
    row({ id: "search:impressions:0", unit: "impressions", value: 124 }),
    row({ id: "search:averagePosition:0", unit: "position", value: 1.25 }),
    row({ id: "aiAwareness:mention:0", source: "aiAwareness", unit: "%", value: 38 }),
    row({ id: "clarity:sessions", source: "clarity", unit: "sessions", value: 25 }),
  ]
  const summary = projectFleetMetricSummary(readiness(project(evidence)), ["fixture"])
  const shared = { observed_at: Date.parse(observedAt), fresh_until: Date.parse(freshUntil), state: "current" }
  const window = { from: Date.parse(period.start), to: Date.parse(period.end) }
  assert.deepEqual(summary, {
    schema_version: 1,
    source: "fleet-local",
    generated_at: Date.parse(generatedAt),
    projects: [{ catalog_id: "fixture", observations: [
      { metric: "domain_rating", value: 30, ...shared },
      { metric: "desktop_psi_score", value: 98, ...shared, samples: 5 },
      { metric: "mobile_lcp_ms", value: 1800, ...shared, samples: 5 },
      { metric: "search_clicks", value: 0, ...shared, window },
      { metric: "search_impressions", value: 124, ...shared, window },
      { metric: "search_average_position", value: 1.25, ...shared, window },
    ] }],
  })
})

test("omits missing, invalid, partial, mismatched, or multi-surface observations", () => {
  const evidence = [
    row(),
    row({ id: "search:clicks:1", value: null, measurement: { state: "missing", freshUntil: null } }),
    row({ id: "search:impressions:0", unit: "impressions", value: 3.5 }),
    row({ id: "search:averagePosition:0", unit: "position", value: 0 }),
    row({ id: "performance:psi:0", source: "performance", unit: "/100", value: 201,
      context: { preset: "desktop", samples: 5 } }),
    row({ id: "performance:lcp:0", source: "performance", unit: "ms", value: 1700,
      context: { preset: "desktop", samples: 4 } }),
    row({ id: "mobile:psi", source: "psi-swarm.mobile", unit: "/100", value: 60,
      context: { preset: "desktop", samples: 5 } }),
    row({ id: "domains:signal:0", source: "domains", unit: "DR /100", value: 30, projectId: "wrong" }),
  ]
  assert.deepEqual(projectFleetMetricSummary(readiness(project(evidence)), ["fixture"]).projects, [])
  const missingWindow = row({ window: "Gathered from a private URL" })
  const invalidDate = row({ observedAt: "2026-02-31T12:02:00Z" })
  const futureObservation = row({ observedAt: "2026-12-19T12:02:00Z" })
  for (const input of [missingWindow, invalidDate, futureObservation]) {
    assert.deepEqual(projectFleetMetricSummary(readiness(project([input])), ["fixture"]).projects, [])
  }
})

test("retains surfaced age and previous readings without treating them as live", () => {
  const expired = { state: "current", freshUntil: "2026-12-15T16:00:00Z" }
  const retained = { state: "retained", freshUntil }
  const payload = readiness(project([
    row({ measurement: expired }),
    row({ id: "search:impressions:0", unit: "impressions", value: 300, qualification: "unknown",
      measurement: retained }),
  ]))
  const { observations } = projectFleetMetricSummary(payload, ["fixture"]).projects[0]
  assert.deepEqual(observations.map(({ metric, observed_at, state }) => ({ metric, observed_at, state })), [
    { metric: "search_clicks", observed_at: Date.parse(observedAt), state: "stale" },
    { metric: "search_impressions", observed_at: Date.parse(observedAt), state: "retained" },
  ])
})

test("limits publication to the active workspace roster and requires unambiguous project identities", () => {
  const wrong = project([row({ projectId: "outside" })], "outside")
  const inside = project([row()])
  assert.deepEqual(projectFleetMetricSummary(readiness(wrong, inside), ["fixture"]).projects.map(p => p.catalog_id), ["fixture"])
  assert.throws(() => projectFleetMetricSummary(readiness(inside, inside), ["fixture"]), /Duplicate readiness project/)
  assert.throws(() => projectFleetMetricSummary(readiness(inside), ["fixture", "fixture"]), /Duplicate active/)
  assert.throws(() => projectFleetMetricSummary(readiness(inside), ["fixture\n"]), /Expected active/)
  assert.throws(() => projectFleetMetricSummary({ schemaVersion: 1 }, ["fixture"]), /Expected the current/)
})
