import {
  FLEET_METRIC_CLOCK_TOLERANCE_MS,
  FleetMetricSummaryV1,
  FleetMetricReadSummaryV1,
} from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { OwnerIdentity } from './identity.js';
import { hashKey } from './crypto.js';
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
const projectsAreActive = `NOT EXISTS (
  SELECT json_extract(value, '$.catalog_id') FROM json_each(?)
  EXCEPT ${activeCatalog}
)`;

export interface FleetProductionMetricBindings {
  FLEET_PRODUCTION_ACCOUNT_USER_ID?: string;
  FLEET_PRODUCTION_WORKSPACE_ID?: string;
  FLEET_PRODUCTION_READ?: {
    dailyProductTotal?(product: string): Promise<unknown>;
    fleetMetricSummary(catalogIds: string[]): Promise<Response>;
    fleetOperations?(projects: { id: string; kind: string }[]): Promise<Response>;
  };
}

export function isConfiguredFleetOwner(
  env: FleetProductionMetricBindings,
  owner: Pick<OwnerIdentity, 'id' | 'workspaceId'>,
) {
  return (
    !!env.FLEET_PRODUCTION_ACCOUNT_USER_ID &&
    !!env.FLEET_PRODUCTION_WORKSPACE_ID &&
    owner.id === env.FLEET_PRODUCTION_ACCOUNT_USER_ID &&
    owner.workspaceId === env.FLEET_PRODUCTION_WORKSPACE_ID
  );
}
export async function isConfiguredFleetWorkspace(
  env: FleetProductionMetricBindings,
  db: D1DatabaseLike,
  workspaceId: string,
) {
  if (!env.FLEET_PRODUCTION_ACCOUNT_USER_ID || env.FLEET_PRODUCTION_WORKSPACE_ID !== workspaceId)
    return false;
  const row = await db
    .prepare('SELECT owner_id FROM workspaces WHERE id = ?')
    .bind(workspaceId)
    .first<{ owner_id: string }>();
  return row?.owner_id === env.FLEET_PRODUCTION_ACCOUNT_USER_ID;
}

export async function handleFleetMetricSummary(
  request: Request,
  db: D1DatabaseLike | undefined,
  owner: OwnerIdentity,
  now = Date.now(),
  env: FleetProductionMetricBindings = {},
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
  const cloud = isConfiguredFleetOwner(env, owner);
  if (cloud) {
    if (request.method !== 'GET')
      return json(405, {
        error: 'Fleet metrics are read from the production owner workspace',
        source: 'fleet-cloud',
      });
    try {
      return await readCloudFleetMetrics(request, db, owner, env, now);
    } catch (error) {
      if (error instanceof FleetWorkspaceOwnerChanged)
        return json(403, { error: 'Fleet workspace ownership changed' });
      return json(503, { error: 'Production Fleet metrics unavailable', source: 'fleet-cloud' });
    }
  }
  try {
    if (request.method === 'GET') return await readFleetMetrics(db, workspaceId);
    if (request.method !== 'PUT') return json(405, { error: 'Method not allowed' });
    if (request.headers.get('origin') !== url.origin)
      return json(403, { error: 'Fleet metric imports must come from this dashboard origin' });
    return await writeFleetMetrics(request, db, workspaceId, now);
  } catch {
    return json(503, { error: 'Fleet metrics storage is unavailable' });
  }
}

export class FleetWorkspaceOwnerChanged extends Error {}
export interface FleetCatalogMember {
  catalog_id: string;
  app_id: string;
  kind: string | null;
  browser_receipts_absent?: boolean;
  browser_visitors?: 'applicable' | 'not_applicable' | 'unknown' | null;
  server_requests?: 'applicable' | 'not_applicable' | 'unknown' | null;
}

function fleetMembershipKey(rows: FleetCatalogMember[]) {
  return JSON.stringify(
    rows.map((row) => [
      row.catalog_id,
      row.app_id,
      row.kind,
      row.browser_visitors ?? null,
      row.server_requests ?? null,
    ]),
  );
}

// Ownership and membership are observed by the same SQL statement, including an empty catalog.
export async function readFleetWorkspaceMembership(
  db: D1DatabaseLike,
  owner: OwnerIdentity,
  checkBrowserReceipts = false,
) {
  // Reuse the final ownership check. One indexed existence lookup per exempt
  // app, conservatively retaining coverage gaps if any environment has data.
  const receiptCheck = checkBrowserReceipts
    ? `CASE WHEN active.browser_visitors='not_applicable' THEN NOT EXISTS (
        SELECT 1 FROM browser_visitor_batch_receipts r
        WHERE r.workspace_id=w.id AND r.app_id=active.app_id
      ) END`
    : 'NULL';
  const { results } = await db
    .prepare(
      `
    SELECT w.owner_id, active.catalog_id, active.app_id, active.kind, active.browser_visitors, active.server_requests, ${receiptCheck} AS receipts_absent
    FROM workspaces w
    LEFT JOIN (
      SELECT catalog.catalog_id, catalog.app_id, catalog.kind, catalog.browser_visitors, catalog.server_requests
      FROM current_workspace_catalog catalog
      JOIN workspace_apps membership ON membership.workspace_id=catalog.workspace_id AND membership.app_id=catalog.app_id
      JOIN apps ON apps.id=catalog.app_id AND apps.archived_at IS NULL
      WHERE catalog.workspace_id=?
    ) active ON 1=1
    WHERE w.id=? ORDER BY active.catalog_id
  `,
    )
    .bind(owner.workspaceId, owner.workspaceId)
    .all<FleetCatalogMember & { owner_id: string; receipts_absent: number | null }>();
  if (!results.length || results[0].owner_id !== owner.id)
    throw new FleetWorkspaceOwnerChanged('Fleet workspace owner changed');
  const members = results.filter((row) => row.catalog_id !== null);
  if (
    members.length > 60 ||
    new Set(members.map((row) => row.catalog_id)).size !== members.length ||
    members.some(
      (row) =>
        !/^[a-z0-9][a-z0-9-]{0,99}$/u.test(row.catalog_id) ||
        (row.kind !== null && !/^[a-z][a-z0-9-]{0,59}$/u.test(row.kind)) ||
        !row.app_id,
    )
  )
    throw Error('Invalid active Fleet catalog');
  return members.map(
    ({ catalog_id, app_id, kind, browser_visitors, server_requests, receipts_absent }) => ({
      ...(receipts_absent === 1 ? { browser_receipts_absent: true } : {}),
      catalog_id,
      app_id,
      kind,
      ...(browser_visitors ? { browser_visitors } : {}),
      ...(server_requests ? { server_requests } : {}),
    }),
  );
}

const membershipHeader = 'x-app-health-fleet-membership';
export async function qualifyFleetMembershipRevision(
  request: Request,
  owner: OwnerIdentity,
  members: FleetCatalogMember[],
) {
  const revision = await hashKey(
    JSON.stringify([owner.id, owner.workspaceId, fleetMembershipKey(members)]),
  );
  const expected = request.headers.get(membershipHeader);
  if (expected !== null && expected !== revision)
    throw new FleetWorkspaceOwnerChanged('Fleet workspace membership changed since previous read');
  return revision;
}

export function withFleetMembership(response: Response, revision?: string) {
  if (revision) response.headers.set(membershipHeader, revision);
  return response;
}

export async function assertFleetMembershipUnchanged(
  db: D1DatabaseLike,
  owner: OwnerIdentity,
  before: FleetCatalogMember[],
  checkBrowserReceipts = false,
) {
  const current = await readFleetWorkspaceMembership(db, owner, checkBrowserReceipts);
  if (fleetMembershipKey(current) !== fleetMembershipKey(before))
    throw new FleetWorkspaceOwnerChanged('Fleet workspace membership or applicability changed');
  return current;
}

async function readCloudFleetMetrics(
  request: Request,
  db: D1DatabaseLike,
  owner: OwnerIdentity,
  env: FleetProductionMetricBindings,
  now: number,
) {
  const service = env.FLEET_PRODUCTION_READ;
  const members = await readFleetWorkspaceMembership(db, owner);
  const revision = await qualifyFleetMembershipRevision(request, owner, members);
  const ids = members.map((row) => row.catalog_id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Production Fleet metric read timed out')), 10_000);
  });
  try {
    if (typeof service?.fleetMetricSummary !== 'function')
      throw new Error('Production Fleet metric binding unavailable');
    const read = service.fleetMetricSummary(ids).then(async (response) => {
      if (
        response.status !== 200 ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
          'application/json'
      ) {
        void response.body?.cancel().catch(() => {});
        throw new Error('Production Fleet metric read failed');
      }
      return FleetMetricReadSummaryV1.parse(await readPublicJson(response, 131_072));
    });
    const snapshot = await Promise.race([read, timeout]);
    if (
      snapshot.source !== 'fleet-cloud' ||
      snapshot.generated_at > now + FLEET_METRIC_CLOCK_TOLERANCE_MS ||
      snapshot.generated_at < now - 60_000 ||
      snapshot.projects.some((project) => !ids.includes(project.catalog_id))
    )
      throw new Error('Invalid production Fleet metric response');
    const current = await readFleetWorkspaceMembership(db, owner);
    const currentRevision = await qualifyFleetMembershipRevision(request, owner, current);
    const allowed = new Set(current.map((row) => row.catalog_id));
    return withFleetMembership(
      json(200, {
        snapshot: {
          ...snapshot,
          projects: snapshot.projects.filter((project) => allowed.has(project.catalog_id)),
        },
      }),
      currentRevision,
    );
  } catch (error) {
    if (error instanceof FleetWorkspaceOwnerChanged) throw error;
    await assertFleetMembershipUnchanged(db, owner, members);
    return withFleetMembership(
      json(503, { error: 'Production Fleet metrics unavailable', source: 'fleet-cloud' }),
      revision,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readFleetMetrics(db: D1DatabaseLike, workspaceId: string) {
  const snapshot = await db
    .prepare(
      'SELECT generated_at, projects_json FROM workspace_fleet_metric_summaries WHERE workspace_id = ?',
    )
    .bind(workspaceId)
    .first<{ generated_at: number; projects_json: string }>();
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

export async function writeFleetMetrics(
  request: Request,
  db: D1DatabaseLike,
  workspaceId: string,
  now: number,
  publisher?: { id: string; verifier_hash: string; projectionHash: string },
) {
  // Check consent in the write itself, including renewals or revocations during the read.
  const publisherFence = publisher
    ? `AND EXISTS (SELECT 1 FROM catalog_publishers
        WHERE id = ? AND verifier_hash = ? AND workspace_id = ?
          AND approved_at IS NOT NULL AND revoked_at IS NULL AND fleet_metrics_enabled = 1)
       AND EXISTS (SELECT 1 FROM workspace_portfolio_snapshots
         WHERE workspace_id = ? AND projection_hash = ?)`
    : '';
  const publisherBindings = publisher
    ? [publisher.id, publisher.verifier_hash, workspaceId, workspaceId, publisher.projectionHash]
    : [];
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
    WHERE ${projectsAreActive} ${publisherFence}
    ON CONFLICT(workspace_id) DO UPDATE SET
      generated_at = excluded.generated_at, projects_json = excluded.projects_json
    WHERE excluded.generated_at > workspace_fleet_metric_summaries.generated_at
    RETURNING generated_at
  `,
    )
    .bind(workspaceId, generatedAt, projectsJson, projectsJson, workspaceId, ...publisherBindings)
    .first<{ generated_at: number }>();
  if (!saved) {
    const retry = await db
      .prepare(
        `SELECT generated_at FROM workspace_fleet_metric_summaries
         WHERE workspace_id = ? AND generated_at = ? AND projects_json = ?
         AND ${projectsAreActive} ${publisherFence}`,
      )
      .bind(workspaceId, generatedAt, projectsJson, projectsJson, workspaceId, ...publisherBindings)
      .first<{ generated_at: number }>();
    if (retry) return json(200, { generated_at: generatedAt });
    return json(409, {
      error:
        'The summary is older than the saved report or contains projects outside the current catalog',
    });
  }
  return json(200, { generated_at: saved.generated_at });
}
