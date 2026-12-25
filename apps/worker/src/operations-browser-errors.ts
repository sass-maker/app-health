import type { OperationsSnapshot } from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { FleetCatalogMember } from './fleet-metric-summary.js';

const day = 86_400_000;
const maximum = 500;
const familyId = 'browser-errors';
const collector = 'App Health production browser logs';

type Counts = {
  app_id: string;
  reports: number;
  recent: number;
  exceptions: number;
  latest: number;
  partial?: boolean;
};

// One request. Each production environment gets its own bounded index seek,
// so unrelated traffic and spikes in one app cannot displace another app.
export async function browserErrors(
  db: D1DatabaseLike,
  members: FleetCatalogMember[],
  now: number,
) {
  const ids = [...new Set(members.map((row) => row.app_id))];
  if (!ids.length) return [];
  const { results } = await db
    .prepare(
      `SELECT e.app_id, (
 SELECT json_object('reports',COUNT(*),'recent',SUM(timestamp>=?),
 'exceptions',SUM(exception),'latest',MAX(timestamp))
 FROM (
  SELECT l.timestamp, CASE WHEN l.event='client.error' THEN 1 ELSE 0 END AS exception
  FROM log_events l INDEXED BY idx_browser_error_scope_time
  WHERE l.app_id=e.app_id AND l.environment_id=e.id AND l.level='error'
   AND l.source='browser' AND l.timestamp BETWEEN ? AND ?
  ORDER BY l.timestamp DESC LIMIT ?
 )
 ) AS counts
 FROM environments e
 WHERE e.app_id IN (SELECT value FROM json_each(?)) AND lower(e.name)='production'`,
    )
    .bind(now - day, now - 30 * day, now, maximum + 1, JSON.stringify(ids))
    .all<{ app_id: string; counts: string }>();
  const totals = new Map<string, Counts>();
  for (const { app_id, counts } of results) {
    const row = JSON.parse(counts) as Counts;
    if (!row.reports) continue;
    const prev = totals.get(app_id);
    totals.set(app_id, {
      app_id,
      reports: (prev?.reports ?? 0) + row.reports,
      recent: (prev?.recent ?? 0) + row.recent,
      exceptions: (prev?.exceptions ?? 0) + row.exceptions,
      latest: Math.max(prev?.latest ?? 0, row.latest),
      partial: prev?.partial === true || row.reports > maximum,
    });
  }
  return [...totals.values()];
}

// Missing migrations and slow reads must not take the other feeds offline.
export async function readBrowserErrors(
  db: D1DatabaseLike,
  members: FleetCatalogMember[],
  now: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      browserErrors(db, members, now),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2000);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function appendBrowserErrors(
  snapshot: OperationsSnapshot,
  members: FleetCatalogMember[],
  rows: Counts[] | null,
  now: number,
) {
  let family = snapshot.families.find((item) => item.id === familyId);
  if (!family) {
    family = {
      id: familyId,
      name: 'Browser exceptions',
      producer: 'Browser log SDK',
      collector,
      connected: false,
      limitations: '',
    };
    snapshot.families.push(family);
  }
  const capped = rows?.some((row) => row.partial);
  family.collector = collector;
  family.connected = rows !== null;
  family.limitations =
    'Browser reports can repeat. They do not establish distinct incidents or prove error-free sessions. Last observation is the latest matching log.' +
    (capped
      ? ' Partial counts are lower bounds using the newest 501 reports per production environment.'
      : '');
  const projects = new Map(snapshot.projects.map((x) => [x.id, x.name]));
  const byApp = new Map(rows?.map((row) => [row.app_id, row]));
  for (const appId of new Set(members.map((item) => item.app_id))) {
    const row = byApp.get(appId);
    const linked = members.filter((item) => item.app_id === appId);
    if (!row && linked.every((x) => x.browser_visitors === 'not_applicable')) continue;
    const projectIds = linked.map((item) => item.catalog_id);
    const id = 'browser-errors:' + projectIds[0];
    const name =
      (projectIds.length === 1 ? projects.get(projectIds[0]) : 'Shared application') +
      ' · browser errors';
    const summary = browserSummary(row, rows === null);
    const observedAt = row ? new Date(row.latest).toISOString() : null;
    snapshot.feeds.push({
      id,
      name,
      familyId,
      projectIds,
      producer: 'Browser log SDK',
      collector,
      collectedAt: new Date(now).toISOString(),
      observedAt,
      maximumAgeMs: 3600000,
      freshness: rows === null ? 'missing' : 'current',
      health: rows === null ? 'unavailable' : row?.recent ? 'attention' : 'unknown',
      summary,
      limitations: family.limitations,
    });
    if (row?.recent)
      snapshot.observations.push({
        id: id + ':finding',
        feedId: id,
        projectId: projectIds.length === 1 ? projectIds[0] : null,
        scope: 'production',
        severity: 'warning',
        status: 'open',
        title: name,
        detail: summary,
        observedAt,
      });
  }
}
function browserSummary(row: Counts | undefined, failed: boolean) {
  if (failed) return 'Could not read browser error logs.';
  if (!row) return 'No matching reports in 30 days. Browser error delivery unverified.';
  return (
    (row.partial ? 'Partial counts · ' : '') +
    row.recent +
    (row.recent === 1 ? ' report in 24h · ' : ' reports in 24h · ') +
    row.reports +
    ' in 30 days · ' +
    row.exceptions +
    ' client.error in 30 days'
  );
}
