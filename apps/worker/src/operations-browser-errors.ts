import type { OperationsSnapshot } from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { FleetCatalogMember } from './fleet-metric-summary.js';

const day = 86_400_000;
const maximum = 2000;
const familyId = 'browser-errors';
const collector = 'App Health production browser logs';

type Counts = {
  app_id: string;
  reports: number;
  recent: number;
  exceptions: number;
  latest: number;
};

// One indexed read per owner snapshot. Filter to the authorized portfolio and
// production before applying the shared cap. No event text or payload leaves D1.
export async function browserErrors(
  db: D1DatabaseLike,
  members: FleetCatalogMember[],
  now: number,
) {
  const ids = [...new Set(members.map((row) => row.app_id))];
  if (!ids.length) return [];
  const { results } = await db
    .prepare(
      `WITH bounded AS (
  SELECT l.app_id, l.timestamp, l.event = 'client.error' AS exception
  FROM log_events l INDEXED BY idx_log_events_level_time
  WHERE l.level='error' AND l.timestamp >= ? AND l.timestamp <= ?
    AND l.source='browser' AND l.app_id IN (SELECT value FROM json_each(?))
    AND EXISTS(SELECT 1 FROM environments e WHERE e.id=l.environment_id AND e.app_id=l.app_id AND lower(e.name)='production')
  ORDER BY l.timestamp DESC LIMIT ?
 )
 SELECT app_id,COUNT(*) AS reports,SUM(timestamp>=?) AS recent,
 SUM(exception) AS exceptions,MAX(timestamp) AS latest FROM bounded GROUP BY app_id`,
    )
    .bind(now - 30 * day, now, JSON.stringify(ids), maximum + 1, now - day)
    .all<Counts>();
  return results;
}

export function appendBrowserErrors(
  snapshot: OperationsSnapshot,
  members: FleetCatalogMember[],
  rows: Counts[] | null,
  now: number,
) {
  const family = snapshot.families.find((item) => item.id === familyId);
  if (!family) return;
  const capped = rows !== null && rows.reduce((n, row) => n + row.reports, 0) > maximum;
  family.collector = collector;
  family.connected = rows !== null;
  family.limitations =
    'Browser reports can repeat. They do not establish distinct incidents or prove error-free sessions. Last observation is the latest matching log.' +
    (capped
      ? ' Only the newest 2,001 matching reports are included. Counts are lower bounds.'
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
    const summary = browserSummary(row, rows === null, capped);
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
function browserSummary(row: Counts | undefined, failed: boolean, capped: boolean) {
  if (failed) return 'Could not read browser error logs.';
  if (!row)
    return capped
      ? 'No matches in the bounded sample. Full count unknown.'
      : 'No matching reports in 30 days. Browser error delivery unverified.';
  return (
    (capped ? 'Partial counts · ' : '') +
    row.recent +
    ' reports in 24h · ' +
    row.reports +
    ' in 30 days · ' +
    row.exceptions +
    ' client.error in 30 days'
  );
}
