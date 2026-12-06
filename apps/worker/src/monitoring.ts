import { catalogSnapshotStatus } from './catalog-sync.js';
import {
  reviewedMonitoringJourney,
  reviewedMonitoringRevisions,
} from './monitoring-configuration.js';
import {
  MonitoringPolicyV1,
  MonitoringReportV1,
  type MonitoringPolicy,
  type MonitoringReport,
} from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { OwnerIdentity } from './identity.js';
import { readPublicJson } from './public-body.js';
import {
  resolveMonitoringSource,
  type MonitoringBindings,
  type MonitoringSource,
} from './monitoring-source.js';

type Project = MonitoringReport['projects'][number];
type Check = Project['checks'][number];
type Observation = Check['observations'][number];
type MonitoringScope = { appId: string; environmentId: string };
const RETENTION_MS = 30 * 86400000;
const MAX_OBSERVATIONS = 6000;
const MAX_LOCATIONS = 10;
const failures = new Set([
  'dns',
  'connect',
  'tls',
  'network',
  'timeout',
  'run_deadline',
  'incomplete',
  'body_too_large',
  'http',
  'content_type',
  'parse',
  'semantic',
  'asset',
]);
const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function saveMonitoringPolicy(
  db: D1DatabaseLike,
  workspaceId: string,
  policy: MonitoringPolicy,
  now: number,
): Promise<void> {
  const revision = crypto.randomUUID();
  const results = await db.batch([
    db
      .prepare('DELETE FROM workspace_monitoring_projects WHERE workspace_id = ?')
      .bind(workspaceId),
    ...policy.projects.map((row) =>
      db
        .prepare(
          `INSERT INTO workspace_monitoring_projects
        (workspace_id, catalog_id, name, scope, reason, journeys_json, journey_revisions_json, updated_at, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          workspaceId,
          row.catalog_id,
          row.name,
          row.scope,
          row.reason,
          JSON.stringify(row.journeys),
          row.journey_revisions ? JSON.stringify(row.journey_revisions) : null,
          now,
          revision,
        ),
    ),
  ]);
  if (results.length !== policy.projects.length + 1 || results.some((result) => !result.success))
    throw new Error('Monitoring policy transaction failed');
}

function validProbeTime(timestamp: number, now: number) {
  return Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= now;
}

function validProbeInterval(seconds: number) {
  return Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 86400;
}

function validProbeHealth(row: Record<string, unknown>) {
  return (
    ['healthy', 'degraded', 'failing'].includes(String(row.health)) ||
    (row.health === null && Number(row.vantage_offline) === 1 && row.failure === 'run_deadline')
  );
}

function observation(row: Record<string, unknown>, now: number): Observation | null {
  const interval = Number(row.interval_seconds);
  const lastSeen = Number(row.timestamp);
  const location = String(row.location ?? '');
  const health = row.health;
  if (
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(location) ||
    !validProbeInterval(interval) ||
    !validProbeTime(lastSeen, now) ||
    !validProbeHealth(row)
  )
    return null;
  const freshness =
    now - lastSeen > interval * 3000
      ? 'stale'
      : Number(row.vantage_offline) === 1
        ? 'offline'
        : 'fresh';
  return {
    location,
    last_seen_at: lastSeen,
    interval_seconds: interval,
    freshness,
    health: freshness === 'fresh' ? (health as Observation['health']) : null,
    failure: failures.has(String(row.failure)) ? String(row.failure) : null,
    total_ms:
      typeof row.total_ms === 'number' && Number.isFinite(row.total_ms) && row.total_ms >= 0
        ? row.total_ms
        : null,
  };
}

function worstHealth(observations: Observation[]): Check['health'] {
  const fresh = observations.filter((row) => row.freshness === 'fresh');
  return fresh.some((row) => row.health === 'failing')
    ? 'failing'
    : fresh.some((row) => row.health === 'degraded')
      ? 'degraded'
      : fresh.length
        ? 'healthy'
        : null;
}

function checkState(journey: string, observations: Observation[]): Check {
  return {
    journey,
    freshness: observations.some((row) => row.freshness === 'fresh')
      ? 'fresh'
      : observations.some((row) => row.freshness === 'offline')
        ? 'offline'
        : observations.length
          ? 'stale'
          : 'missing',
    health: worstHealth(observations),
    observations,
  };
}

function projectState(project: Omit<Project, 'state'>): Project['state'] {
  if (project.scope !== 'public') return project.scope;
  if (!project.app_id || !project.environment_id) return 'unconfigured';
  if (!project.checks.length) return 'missing';
  if (project.checks.some((check) => check.health === 'failing')) return 'failing';
  if (project.checks.some((check) => check.health === 'degraded')) return 'degraded';
  if (project.checks.some((check) => check.freshness === 'missing')) return 'missing';
  if (project.checks.some((check) => check.freshness === 'offline')) return 'offline';
  if (project.checks.some((check) => check.freshness === 'stale')) return 'stale';
  return 'healthy';
}

// Each policy accepts either every revision of a journey or a specific revision.
// Older observations with identical project, journey, location and revision can
// never win the existing newest-observation ordering in either case. A location
// outside a revision's top ten also has ten distinct locations ahead of it in
// any union containing that revision.
const latestProbeRevisions = `probe_history AS (
  SELECT l.log_id, l.app_id, l.environment_id, l.timestamp, l.event, l.source, l.props,
    json_extract(l.props, '$.project') AS project, json_extract(l.props, '$.journey') AS journey,
    json_extract(l.props, '$.revision') AS revision, json_extract(l.props, '$.location') AS location,
    ROW_NUMBER() OVER (
      PARTITION BY json_extract(l.props, '$.project'), json_extract(l.props, '$.journey'),
        json_extract(l.props, '$.location'), json_extract(l.props, '$.revision')
      ORDER BY l.timestamp DESC, l.log_id DESC
    ) AS revision_rank
  FROM log_events l
  WHERE l.app_id = ? AND l.environment_id = ? AND l.timestamp >= ? AND l.timestamp <= ?
    AND l.event = 'probe.result' AND l.source = 'server'
    AND EXISTS (SELECT 1 FROM workspace_apps w WHERE w.workspace_id = ? AND w.app_id = l.app_id)
), revision_locations AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY project, journey, revision
    ORDER BY timestamp DESC, location) AS location_rank
  FROM probe_history WHERE revision_rank = 1
), probe_rows AS MATERIALIZED (
  SELECT * FROM revision_locations WHERE location_rank <= ${MAX_LOCATIONS}
),`;

function monitoringStatements(
  db: D1DatabaseLike,
  workspaceId: string,
  now: number,
  scope?: MonitoringScope,
  source?: MonitoringSource,
) {
  const selected = scope ? 'AND c.app_id = ? AND e.id = ?' : '';
  const selectedBinds = scope ? [scope.appId, scope.environmentId] : [];
  const from = Math.max(0, now - RETENTION_MS);
  const sourceIds = [source?.appId ?? null, source?.environmentId ?? null];
  // A single selected environment already uses one indexed log-window scan.
  const historyBinds = scope ? [] : [...sourceIds, from, now, workspaceId];
  return [
    db
      .prepare(
        `SELECT p.catalog_id, p.name, p.scope, p.reason, p.journeys_json, p.journey_revisions_json, p.updated_at,
        c.app_id, c.kind AS catalog_kind, e.id AS environment_id
      FROM workspace_monitoring_projects p
      LEFT JOIN current_workspace_catalog c ON c.workspace_id = p.workspace_id
        AND c.catalog_id = p.catalog_id AND c.lifecycle IN ('primary', 'active')
        AND EXISTS (SELECT 1 FROM workspace_apps wa JOIN apps a ON a.id = wa.app_id
          WHERE wa.workspace_id = p.workspace_id AND wa.app_id = c.app_id AND a.archived_at IS NULL)
      LEFT JOIN environments e ON e.app_id = c.app_id AND lower(e.name) = 'production'
      WHERE p.workspace_id = ? ${selected}
      ORDER BY p.name, p.catalog_id LIMIT 61`,
      )
      .bind(workspaceId, ...selectedBinds),
    db
      .prepare(
        `WITH ${scope ? '' : latestProbeRevisions} latest AS (
      SELECT p.catalog_id, json_extract(l.props, '$.journey') AS journey,
        json_extract(l.props, '$.location') AS location, l.timestamp,
        json_extract(l.props, '$.status') AS health,
        json_extract(l.props, '$.revision') AS check_revision,
        json_extract(l.props, '$.interval_seconds') AS interval_seconds,
        json_extract(l.props, '$.vantage_offline') AS vantage_offline,
        json_extract(l.props, '$.failure') AS failure,
        json_extract(l.props, '$.total_ms') AS total_ms,
        ROW_NUMBER() OVER (PARTITION BY p.catalog_id, json_extract(l.props, '$.journey'),
          json_extract(l.props, '$.location') ORDER BY l.timestamp DESC, l.log_id DESC) AS rank
      FROM workspace_monitoring_projects p
      JOIN current_workspace_catalog c ON c.workspace_id = p.workspace_id
        AND c.catalog_id = p.catalog_id AND c.lifecycle IN ('primary', 'active')
      JOIN workspace_apps target ON target.app_id = c.app_id AND target.workspace_id = p.workspace_id
      JOIN apps a ON a.id = target.app_id AND a.archived_at IS NULL
      JOIN environments e ON e.app_id = c.app_id AND lower(e.name) = 'production'
      JOIN ${scope ? 'log_events' : 'probe_rows'} l ON json_extract(l.props, '$.project') = p.catalog_id
      JOIN environments source_env ON source_env.id = l.environment_id
        AND source_env.app_id = l.app_id AND lower(source_env.name) = 'production'
      WHERE p.workspace_id = ? ${selected}
        AND l.app_id = ? AND l.environment_id = ?
        AND l.event = 'probe.result' AND l.source = 'server'
        AND (p.journey_revisions_json IS NULL OR EXISTS (
          SELECT 1 FROM json_each(p.journey_revisions_json) definition
          WHERE definition.key = json_extract(l.props, '$.journey')
            AND definition.value = json_extract(l.props, '$.revision')))
        AND l.timestamp >= ? AND l.timestamp <= ?
        AND EXISTS (SELECT 1 FROM workspace_apps sender
          WHERE sender.workspace_id = p.workspace_id AND sender.app_id = l.app_id)
        AND EXISTS (SELECT 1 FROM json_each(p.journeys_json) expected
          WHERE expected.value = json_extract(l.props, '$.journey'))
    ) , locations AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY catalog_id, journey
        ORDER BY timestamp DESC, location) AS location_rank FROM latest WHERE rank = 1
    ) SELECT * FROM locations WHERE location_rank <= ${MAX_LOCATIONS} LIMIT ${MAX_OBSERVATIONS + 1}`,
      )
      .bind(...historyBinds, workspaceId, ...selectedBinds, ...sourceIds, from, now),
  ];
}

export async function readMonitoringReport(
  db: D1DatabaseLike,
  workspaceId: string,
  now: number,
  scope?: MonitoringScope,
  source?: MonitoringSource,
): Promise<MonitoringReport> {
  const results = await db.batch(monitoringStatements(db, workspaceId, now, scope, source));
  if (results.length !== 2 || results.some((r) => !r.success || !Array.isArray(r.results)))
    throw new Error('Monitoring report read failed');
  const policyRows = results[0].results!;
  const receiptRows = results[1].results!;
  if (policyRows.length > 60 || receiptRows.length > MAX_OBSERVATIONS)
    throw new Error('Monitoring report capacity exceeded');
  const reviewed = await reviewedMonitoringRevisions();
  const byCheck = new Map<string, Observation[]>();
  for (const row of receiptRows) {
    const value = observation(row, now);
    if (!value) continue;
    const key = JSON.stringify([row.catalog_id, row.journey]);
    const rows = byCheck.get(key) ?? [];
    rows.push(value);
    byCheck.set(key, rows);
  }
  const projects = policyRows.map((row): Project => {
    const project = {
      catalog_id: String(row.catalog_id),
      name: String(row.name),
      scope: row.scope as Project['scope'],
      reason: row.reason === null ? null : String(row.reason),
      journeys: JSON.parse(String(row.journeys_json)) as string[],
      app_id: row.app_id === null ? null : String(row.app_id),
      environment_id: row.environment_id === null ? null : String(row.environment_id),
    };
    const pending = new Set(
      row.catalog_kind != null
        ? project.journeys.filter(
            (journey) =>
              !reviewedMonitoringJourney(project.catalog_id, journey) ||
              (row.journey_revisions_json != null &&
                JSON.parse(String(row.journey_revisions_json))[journey] !==
                  reviewed.get(`${project.catalog_id}/${journey}`)),
          )
        : [],
    );
    const withChecks = {
      ...project,
      reason: pending.size
        ? 'Awaiting reviewed check configuration. Setup is required; these checks have not run.'
        : project.reason,
      checks: project.journeys.map((journey) =>
        checkState(
          journey,
          pending.has(journey)
            ? []
            : (byCheck.get(JSON.stringify([project.catalog_id, journey])) ?? []),
        ),
      ),
    };
    return { ...withChecks, state: projectState(withChecks) };
  });
  return MonitoringReportV1.parse({
    schema_version: 1,
    generated_at: now,
    policy_updated_at: policyRows.length
      ? Math.max(...policyRows.map((row) => Number(row.updated_at)))
      : null,
    projects,
  });
}

export async function handleMonitoringRoute(
  request: Request,
  db: D1DatabaseLike | undefined,
  owner: OwnerIdentity,
  env: MonitoringBindings = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!['/v1/workspace/monitoring', '/v1/workspace/monitoring/policy'].includes(url.pathname))
    return null;
  if (!owner.workspaceId || owner.appId) return json(403, { error: 'Workspace access required' });
  if (!db) return json(503, { error: 'Monitoring storage is unavailable' });
  try {
    if (url.pathname.endsWith('/policy')) {
      return await writeMonitoringPolicy(request, db, owner, owner.workspaceId);
    }
    if (request.method !== 'GET') return json(405, { error: 'Use GET' });
    const scope = monitoringReadScope(url);
    if (scope === null) return json(400, { error: 'Select one project and environment together' });
    const source = await resolveMonitoringSource({ ...env, DB: db });
    return json(
      200,
      await readMonitoringReport(
        db,
        owner.workspaceId,
        Date.now(),
        scope,
        source?.workspaceId === owner.workspaceId ? source : undefined,
      ),
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('catalog monitoring transaction required'))
      return json(409, {
        error: 'Synchronize the SaaS Maker catalog to update monitoring coverage.',
      });
    return json(503, { error: 'Monitoring is unavailable' });
  }
}

export function monitoringReadScope(url: URL): MonitoringScope | undefined | null {
  const appId = url.searchParams.get('app_id');
  const environmentId = url.searchParams.get('environment_id');
  if (
    (appId === null) !== (environmentId === null) ||
    (appId !== null && (!appId || !environmentId)) ||
    url.searchParams.getAll('app_id').length > 1 ||
    url.searchParams.getAll('environment_id').length > 1
  )
    return null;
  return appId && environmentId ? { appId, environmentId } : undefined;
}

async function writeMonitoringPolicy(
  request: Request,
  db: D1DatabaseLike,
  owner: OwnerIdentity,
  workspaceId: string,
) {
  if (owner.authKind !== 'account' || owner.workspaceRole !== 'owner')
    return json(403, { error: 'Workspace owner access required' });
  if (request.method !== 'PUT') return json(405, { error: 'Use PUT' });
  if ((await catalogSnapshotStatus(db, workspaceId)).source)
    return json(409, {
      error: 'Synchronize the SaaS Maker catalog to update monitoring coverage.',
    });
  let input: unknown;
  try {
    input = await readPublicJson(request, 65536);
  } catch {
    return json(400, { error: 'Invalid monitoring policy' });
  }
  const policy = MonitoringPolicyV1.safeParse(input);
  if (!policy.success) return json(400, { error: 'Invalid monitoring policy' });
  await saveMonitoringPolicy(db, workspaceId, policy.data, Date.now());
  return json(200, {
    schema_version: 1,
    state: 'declared',
    project_count: policy.data.projects.length,
  });
}
