import {
  readDailyEngagementNativeSessions,
  type AnalyticsEngineQuery,
} from './daily-engagement-report.js';
import type { D1DatabaseLike } from './d1-adapter.js';

const WINDOW_MS = 30 * 86_400_000;
const SOURCE = 'daddyrad.native-sessions';
export interface NativeUsageEnvironment {
  DB?: D1DatabaseLike;
  FLEET_PRODUCTION_ACCOUNT_USER_ID?: string;
  FLEET_PRODUCTION_WORKSPACE_ID?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  ANALYTICS_ENGINE_QUERY_TOKEN?: string;
}
interface NativeUsageScope {
  app_id: string;
  environment_id: string;
}
async function nativeUsageScope(db: D1DatabaseLike, workspaceId: string, ownerId: string) {
  const result = await db
    .prepare(
      `SELECT c.app_id, e.id AS environment_id
       FROM current_workspace_catalog c
       JOIN workspaces w ON w.id=c.workspace_id AND w.owner_id=?
       JOIN workspace_apps m ON m.workspace_id=c.workspace_id AND m.app_id=c.app_id
       JOIN apps a ON a.id=c.app_id AND a.archived_at IS NULL
       JOIN environments e ON e.app_id=c.app_id AND lower(e.name)='production'
       WHERE c.workspace_id=? AND c.catalog_id='daddyrad'
         AND c.lifecycle IN ('primary', 'active') AND c.native_sessions='applicable'
       LIMIT 2`,
    )
    .bind(ownerId, workspaceId)
    .all<NativeUsageScope>();
  const row = result.results.length === 1 ? result.results[0] : null;
  return row?.app_id && row.environment_id ? row : null;
}

export async function readFleetNativeUsage(
  env: NativeUsageEnvironment,
  query: AnalyticsEngineQuery | undefined,
  now: number,
) {
  const observedAt = new Date(now).toISOString();
  const windowStart = new Date(now - WINDOW_MS).toISOString();
  const base = {
    format: 'app-health.daddyrad.native-aggregate.v1',
    source: SOURCE,
    unit: 'sessions',
    observedAt,
    windowStart,
    windowEnd: observedAt,
    window: `${windowStart} to ${observedAt}`,
    sampled: false,
    actionEvents: null,
  };
  const unavailable = (
    reason: 'source-unavailable' | 'not-enabled' | 'no-retained-evidence' | 'sampled',
  ) => ({
    ...base,
    sampled: reason === 'sampled',
    status: 'unavailable',
    reason,
    count: null,
  });
  const {
    DB: db,
    FLEET_PRODUCTION_WORKSPACE_ID: workspace,
    FLEET_PRODUCTION_ACCOUNT_USER_ID: owner,
  } = env;
  if (!db || !workspace || !owner || !query) return unavailable('source-unavailable');
  try {
    const scope = await nativeUsageScope(db, workspace, owner);
    if (!scope) return unavailable('not-enabled');
    const data = await readDailyEngagementNativeSessions(
      workspace,
      [scope],
      now - WINDOW_MS,
      now,
      query,
    );
    const current = await nativeUsageScope(db, workspace, owner);
    if (
      !current ||
      current.app_id !== scope.app_id ||
      current.environment_id !== scope.environment_id ||
      !data.measured
    )
      return unavailable('source-unavailable');
    const row = data.rows[0];
    if (!row) return unavailable('no-retained-evidence');
    if (row.sample_interval !== 1) return unavailable('sampled');
    if (!Number.isSafeInteger(row.sessions) || row.sessions < 1)
      return unavailable('source-unavailable');
    return { ...base, status: 'available', reason: 'measured', count: row.sessions };
  } catch {
    return unavailable('source-unavailable');
  }
}
