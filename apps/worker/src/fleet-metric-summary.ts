import { FLEET_METRIC_CLOCK_TOLERANCE_MS, FleetMetricSummaryV1 } from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { OwnerIdentity } from './identity.js';
import { readPublicJson } from './public-body.js';

const route = '/v1/workspace/fleet-metrics';
const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const activeCatalog = `
  SELECT catalog.catalog_id
  FROM current_workspace_catalog catalog
  JOIN workspace_apps membership ON membership.workspace_id = catalog.workspace_id AND membership.app_id = catalog.app_id
  JOIN apps ON apps.id = catalog.app_id AND apps.archived_at IS NULL
  WHERE catalog.workspace_id = ?
`;

export async function handleFleetMetricSummary(
  request: Request,
  db: D1DatabaseLike | undefined,
  owner: OwnerIdentity,
  now = Date.now(),
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== route) return null;
  const workspaceId = owner.workspaceId;
  if (
    owner.authKind !== 'account' ||
    owner.workspaceRole !== 'owner' ||
    !workspaceId ||
    owner.appId
  )
    return json(403, { error: 'Only the workspace account owner can access Fleet metrics' });
  if (!db) return json(503, { error: 'Fleet metrics storage is unavailable' });
  try {
    return await fleetMetricResponse(request, url, db, workspaceId, now);
  } catch {
    return json(503, { error: 'Fleet metrics storage is unavailable' });
  }
}

async function fleetMetricResponse(
  request: Request,
  url: URL,
  db: D1DatabaseLike,
  workspaceId: string,
  now: number,
) {
  const stored = () =>
    db
      .prepare(
        'SELECT generated_at, projects_json FROM workspace_fleet_metric_summaries WHERE workspace_id = ?',
      )
      .bind(workspaceId)
      .first<{ generated_at: number; projects_json: string }>();
  if (request.method === 'GET') {
    const snapshot = await stored();
    if (!snapshot) return json(200, { snapshot: null });
    const active = await db.prepare(activeCatalog).bind(workspaceId).all<{ catalog_id: string }>();
    const allowed = new Set(active.results.map((project) => project.catalog_id));
    const parsed = FleetMetricSummaryV1.parse({
      schema_version: 1,
      source: 'fleet-local',
      generated_at: snapshot.generated_at,
      projects: JSON.parse(snapshot.projects_json),
    });
    return json(200, {
      snapshot: {
        ...parsed,
        projects: parsed.projects.filter((project) => allowed.has(project.catalog_id)),
      },
    });
  }
  if (request.method !== 'PUT') return json(405, { error: 'Method not allowed' });
  if (request.headers.get('origin') !== url.origin)
    return json(403, { error: 'Fleet metric imports must come from this dashboard origin' });
  let body: unknown;
  try {
    body = await readPublicJson(request, 131_072);
  } catch (error) {
    return error instanceof Error && error.message === 'payload too large'
      ? json(413, { error: 'Fleet metric summary exceeds its size limit' })
      : json(400, { error: 'Invalid Fleet metric JSON' });
  }
  const parsed = FleetMetricSummaryV1.safeParse(body);
  if (
    !parsed.success ||
    parsed.data.projects.length === 0 ||
    parsed.data.generated_at > now + FLEET_METRIC_CLOCK_TOLERANCE_MS
  )
    return json(400, { error: 'Invalid Fleet metric summary' });

  const { generated_at: generatedAt, projects } = parsed.data;
  const canonicalProjects = projects
    .map((project) => ({
      ...project,
      observations: [...project.observations].sort((a, b) => a.metric.localeCompare(b.metric)),
    }))
    .sort((a, b) => a.catalog_id.localeCompare(b.catalog_id));
  const projectsJson = JSON.stringify(canonicalProjects);
  const saved = await db
    .prepare(
      `
    INSERT INTO workspace_fleet_metric_summaries (workspace_id, generated_at, projects_json)
    SELECT ?, ?, ?
    WHERE NOT EXISTS (
      SELECT json_extract(value, '$.catalog_id') FROM json_each(?)
      EXCEPT ${activeCatalog}
    )
    ON CONFLICT(workspace_id) DO UPDATE SET
      generated_at = excluded.generated_at, projects_json = excluded.projects_json
    WHERE excluded.generated_at > workspace_fleet_metric_summaries.generated_at
    RETURNING generated_at
  `,
    )
    .bind(workspaceId, generatedAt, projectsJson, projectsJson, workspaceId)
    .first<{ generated_at: number }>();
  if (!saved) {
    const retry = await db
      .prepare(
        `SELECT generated_at FROM workspace_fleet_metric_summaries
         WHERE workspace_id = ? AND generated_at = ? AND projects_json = ?
         AND NOT EXISTS (
           SELECT json_extract(value, '$.catalog_id') FROM json_each(?)
           EXCEPT ${activeCatalog}
         )`,
      )
      .bind(workspaceId, generatedAt, projectsJson, projectsJson, workspaceId)
      .first<{ generated_at: number }>();
    if (retry) return json(200, { generated_at: generatedAt });
    return json(409, {
      error:
        'The summary is older than the saved report or contains projects outside the current catalog',
    });
  }
  return json(200, { generated_at: saved.generated_at });
}
