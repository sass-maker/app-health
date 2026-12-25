import { appendBrowserErrors, browserErrors } from './operations-browser-errors.js';
import {
  MonitoringReportV1,
  WorkspaceHealthSummaryV1,
  readOperationsSnapshot,
  type MonitoringReport,
  type WorkspaceHealthSummaryV1 as WorkspaceHealth,
  type OperationsSnapshot,
  type OperationsFeed,
  localMcpSummary,
  localMcpLimitations,
  expireQualifiedEmptyUsage,
  qualifiedEmptyUsageExpired,
  DEVICE_MCP_HEALTH_MAX_AGE_MS,
  runtimeObservationCurrent,
  type DeviceMcpHealthReport,
} from '@app-health/contracts';
import type { D1DatabaseLike } from './d1-adapter.js';
import type { OwnerIdentity } from './identity.js';
import {
  assertFleetMembershipUnchanged,
  readFleetWorkspaceMembership,
  qualifyFleetMembershipRevision,
  withFleetMembership,
  type FleetCatalogMember as CatalogMember,
  FleetWorkspaceOwnerChanged,
  type FleetProductionMetricBindings,
} from './fleet-metric-summary.js';
import { readPublicJson } from './public-body.js';
import { readDeviceMcpHealth } from './device-mcp-health.js';

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const iso = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
const age = (
  observed: number | null | undefined,
  now: number,
  interval: number,
): OperationsFeed['freshness'] =>
  observed == null
    ? 'missing'
    : observed > now + 300_000 || now - observed > interval
      ? 'stale'
      : 'current';
const clean = (value: string) =>
  value.replace(/\/(?:Users|home|private|tmp)\/[^\s]+/g, '[private path]').slice(0, 160);
function recordFeed(snapshot: OperationsSnapshot, feed: OperationsFeed, scope: string) {
  snapshot.feeds.push(feed);
  if (feed.health !== 'unavailable' && !feed.telemetryNotApplicable)
    snapshot.families = snapshot.families.map((family) =>
      family.id === feed.familyId ? { ...family, connected: true } : family,
    );
  if (feed.health !== 'healthy')
    snapshot.observations.push({
      id: `${feed.id}:finding`,
      feedId: feed.id,
      projectId: feed.projectIds.length === 1 ? feed.projectIds[0] : null,
      scope,
      severity:
        feed.health === 'failing' ? 'error' : feed.health === 'degraded' ? 'warning' : 'info',
      status: ['failing', 'degraded', 'attention'].includes(feed.health) ? 'open' : 'unknown',
      title: feed.name,
      detail: feed.summary,
      observedAt: feed.observedAt,
    });
}
function unavailableFeed(
  snapshot: OperationsSnapshot,
  familyId: string,
  name: string,
  now: number,
) {
  recordFeed(
    snapshot,
    {
      id: `${familyId}:core-unavailable`,
      familyId,
      name,
      producer: 'App Health',
      collector: 'Production read APIs',
      projectIds: [],
      collectedAt: iso(now),
      observedAt: null,
      freshness: 'missing',
      health: 'unavailable',
      summary: 'Qualified production source unavailable.',
      limitations: 'No current source observation could be verified.',
    },
    'collector',
  );
}
function qualifyBrowserUsageApplicability(snapshot: OperationsSnapshot, members: CatalogMember[]) {
  const exempt = new Set(
    members.filter((row) => row.browser_visitors === 'not_applicable').map((row) => row.catalog_id),
  );
  const summary =
    'Browser usage telemetry is explicitly out of scope for this project. Usage remains unknown.';
  const excluded = new Set<string>();
  snapshot.feeds = snapshot.feeds.map((feed) => {
    delete feed.usageNotApplicable;
    delete feed.telemetryNotApplicable;
    if (
      feed.familyId !== 'usage' ||
      feed.producer !== 'app-health.browser-report' ||
      feed.projectIds.length !== 1 ||
      !exempt.has(feed.projectIds[0]) ||
      feed.id !== `usage:${feed.projectIds[0]}` ||
      feed.observedAt !== null ||
      feed.freshness !== 'missing' ||
      feed.health !== 'unknown'
    )
      return feed;
    excluded.add(feed.id);
    return { ...feed, summary, usageNotApplicable: true };
  });
  snapshot.observations = snapshot.observations.map((row) =>
    excluded.has(row.feedId) && row.id === `${row.feedId}:finding` && row.scope === 'collector'
      ? {
          ...row,
          severity: 'info',
          status: 'unknown',
          title: `${snapshot.projects.find((project) => project.id === row.projectId)?.name ?? 'Project'}: browser usage not applicable`,
          detail: summary,
        }
      : row,
  );
}
function appendOperationsSources(
  snapshot: OperationsSnapshot,
  members: CatalogMember[],
  runtime: WorkspaceHealth | null,
  monitoring: MonitoringReport | null,
  now: number,
): OperationsSnapshot {
  const allowed = new Set(members.map((row) => row.catalog_id)),
    membersByApp = new Map<string, CatalogMember[]>();
  for (const row of members)
    membersByApp.set(row.app_id, [...(membersByApp.get(row.app_id) ?? []), row]);
  snapshot.families = snapshot.families.map((family) =>
    family.id === 'runtime-telemetry'
      ? {
          ...family,
          collector: 'Production workspace health API',
          limitations:
            '24-hour request metrics and telemetry receipt freshness; no raw logs or credentials.',
        }
      : family.id === 'probes'
        ? {
            ...family,
            producer: 'App Health scheduled journey pollers',
            collector: 'Production monitoring report',
            limitations: 'Recorded journey checks and locations. A missing receipt is unmeasured.',
          }
        : family,
  );
  appendRuntimeSources(snapshot, membersByApp, runtime, now);
  appendMonitoringSources(snapshot, allowed, monitoring, now);
  return readOperationsSnapshot(snapshot);
}
function endpointHealth(
  endpoints: WorkspaceHealth['environments'][number]['endpoints'],
  freshness: OperationsFeed['freshness'],
): OperationsFeed['health'] {
  const metrics = endpoints.metrics;
  if (
    freshness !== 'current' ||
    endpoints.state !== 'connected' ||
    !metrics ||
    metrics.request_count === 0
  )
    return 'unknown';
  return (
    {
      healthy: 'healthy',
      degraded: 'degraded',
      unhealthy: 'failing',
      'insufficient-data': 'unknown',
    } as const
  )[metrics.health_state];
}
function isBrowserExempt(
  members: CatalogMember[],
  analytics: WorkspaceHealth['environments'][number]['analytics'],
) {
  return (
    members.length > 0 &&
    members.every(
      (row) => row.browser_visitors === 'not_applicable' && row.browser_receipts_absent === true,
    ) &&
    analytics.enabled === false &&
    analytics.first_received_at === null &&
    analytics.last_received_at === null
  );
}
function appendRuntimeSources(
  snapshot: OperationsSnapshot,
  membersByApp: Map<string, CatalogMember[]>,
  runtime: WorkspaceHealth | null,
  now: number,
) {
  if (!runtime) unavailableFeed(snapshot, 'runtime-telemetry', 'Production runtime telemetry', now);
  else
    for (const environment of runtime.environments) {
      const members = membersByApp.get(environment.app_id);
      if (!members?.length || environment.environment_name.toLowerCase() !== 'production') continue;
      const projectIds = members.map((row) => row.catalog_id);
      const endpoints = environment.endpoints,
        metrics = endpoints.metrics,
        observed = endpoints.last_received_at,
        freshness = age(observed, now, 15 * 60_000);
      const health = endpointHealth(endpoints, freshness);
      const endpointExempt =
        members.every((row) => row.server_requests === 'not_applicable') &&
        (endpoints.state === 'unconfigured' || endpoints.state === 'waiting') &&
        endpoints.runtime === null &&
        endpoints.first_received_at === null &&
        observed === null &&
        metrics === null;
      recordFeed(
        snapshot,
        {
          id: `runtime:${environment.app_id}:${environment.environment_id}`,
          familyId: 'runtime-telemetry',
          name: `${clean(environment.app_name)} · endpoints`,
          projectIds,
          producer: 'App Health SDKs',
          collector: 'Production workspace health API',
          collectedAt: iso(runtime.refreshed_at),
          observedAt: iso(observed),
          maximumAgeMs: 15 * 60_000,
          freshness,
          health,
          ...(endpointExempt ? { telemetryNotApplicable: true as const } : {}),
          summary: endpointExempt
            ? `Server request telemetry not applicable by catalog policy · ${endpoints.state}`
            : `${endpoints.state}${metrics ? ` · ${metrics.request_count} requests · ${metrics.error_count} errors · p95 ${Math.round(metrics.p95_ms)} ms in 24h` : ''}`,
          limitations: `24-hour measured request window.${metrics?.upstream_sampled ? ' Upstream sampled.' : ''}${metrics?.successes_at_edge ? ' Successes at edge.' : ''}`,
        },
        'production',
      );
      const analytics = environment.analytics;
      const browserExempt = isBrowserExempt(members, analytics);
      recordFeed(
        snapshot,
        {
          id: `analytics:${environment.app_id}:${environment.environment_id}`,
          familyId: 'runtime-telemetry',
          name: `${clean(environment.app_name)} · analytics ingest`,
          projectIds,
          producer: 'App Health analytics',
          collector: 'Production workspace health API',
          collectedAt: iso(runtime.refreshed_at),
          observedAt: iso(analytics.last_received_at),
          maximumAgeMs: 24 * 3_600_000,
          freshness: age(analytics.last_received_at, now, 24 * 3_600_000),
          health: 'unknown',
          ...(browserExempt ? { telemetryNotApplicable: true as const } : {}),
          summary: browserExempt
            ? 'Browser analytics not applicable by catalog policy'
            : analytics.enabled
              ? 'Analytics enabled · last accepted receipt shown'
              : 'Analytics not enabled',
          limitations:
            'Receipt freshness does not establish interactive product use or availability.',
        },
        'collector',
      );
    }
}
function appendMonitoringSources(
  snapshot: OperationsSnapshot,
  allowed: Set<string>,
  monitoring: MonitoringReport | null,
  now: number,
) {
  if (!monitoring) unavailableFeed(snapshot, 'probes', 'Production journey poller receipts', now);
  else
    for (const project of monitoring.projects) {
      if (!allowed.has(project.catalog_id)) continue;
      for (const check of project.checks) {
        const fresh = check.observations.filter((row) => row.freshness === 'fresh');
        const supporting = check.health
          ? fresh.filter((row) => row.health === check.health)
          : fresh;
        // Use the actual receipt that supports the displayed current verdict,
        // never an expired location's timestamp or an unrelated interval.
        const relevant = (
          supporting.length ? supporting : fresh.length ? fresh : check.observations
        ).reduce<(typeof check.observations)[number] | null>(
          (best, row) =>
            !best ||
            row.last_seen_at + row.interval_seconds * 3000 >
              best.last_seen_at + best.interval_seconds * 3000
              ? row
              : best,
          null,
        );
        const maximum = relevant ? relevant.interval_seconds * 3000 : 3_600_000;
        const freshness: OperationsFeed['freshness'] =
          check.freshness === 'fresh' && fresh.length && relevant
            ? 'current'
            : check.freshness === 'stale' || check.freshness === 'offline'
              ? 'stale'
              : 'missing';
        const health: OperationsFeed['health'] =
          freshness === 'current' ? (check.health ?? 'unknown') : 'unknown';
        recordFeed(
          snapshot,
          {
            id: `poller:${project.catalog_id}:${check.journey}`,
            familyId: 'probes',
            name: `${clean(project.name)} · ${clean(check.journey)}`,
            projectIds: [project.catalog_id],
            producer: 'App Health scheduled journey pollers',
            collector: 'Production monitoring report',
            collectedAt: iso(monitoring.generated_at),
            observedAt: iso(relevant?.last_seen_at),
            maximumAgeMs: maximum,
            freshness,
            health,
            summary: `${check.freshness} · ${check.observations.filter((row) => row.freshness === 'fresh').length}/${check.observations.length} current locations${check.health ? ` · ${check.health}` : ''}`,
            limitations:
              'Observed scheduled journey results; failed or absent locations stay visible.',
          },
          'production',
        );
      }
      if (!project.checks.length)
        recordFeed(
          snapshot,
          {
            id: `poller:${project.catalog_id}:coverage`,
            familyId: 'probes',
            name: `${clean(project.name)} · monitoring coverage`,
            projectIds: [project.catalog_id],
            producer: 'App Health scheduled journey pollers',
            collector: 'Production monitoring report',
            collectedAt: iso(monitoring.generated_at),
            observedAt: null,
            freshness: 'missing',
            health: 'unknown',
            summary: `${project.state} · no journey receipts`,
            limitations: 'No measured journey availability for this project.',
          },
          'collector',
        );
    }
}
function stripUpstreamDeviceRuntime(snapshot: OperationsSnapshot, now: number): void {
  snapshot.observations = snapshot.observations.filter(
    (row) => row.scope !== 'device-mcp' && !row.id.endsWith(':device-runtime'),
  );
  for (const feed of snapshot.feeds) {
    if (feed.familyId !== 'mcp-health' || !feed.id.startsWith('mcp:local:')) continue;
    delete feed.localRuntime;
    feed.maximumAgeMs = DEVICE_MCP_HEALTH_MAX_AGE_MS;
    feed.summary = localMcpSummary(feed.localQualification, now, DEVICE_MCP_HEALTH_MAX_AGE_MS);
    feed.limitations = localMcpLimitations(feed.id);
  }
}
function appendLocalRuntime(
  snapshot: OperationsSnapshot,
  report: DeviceMcpHealthReport | null,
  now: number,
) {
  if (!report) return;
  for (const row of report.rows) {
    const feed = snapshot.feeds.find(
      (feed) =>
        feed.familyId === 'mcp-health' &&
        feed.id === `mcp:local:${row.project_id}` &&
        feed.projectIds.length === 1 &&
        feed.projectIds[0] === row.project_id,
    );
    if (!feed) continue;
    const checkedAt = new Date(report.checked_at).toISOString();
    const runtime = runtimeObservationCurrent(
      { status: row.status, checkedAt },
      now,
      DEVICE_MCP_HEALTH_MAX_AGE_MS,
    );
    feed.localRuntime = runtime;
    feed.limitations = localMcpLimitations(feed.id, runtime);
    feed.summary = localMcpSummary(
      feed.localQualification,
      now,
      DEVICE_MCP_HEALTH_MAX_AGE_MS,
      runtime,
    );
    if (runtime.status === 'failed') {
      snapshot.observations.push({
        id: `${feed.id}:device-runtime`,
        feedId: feed.id,
        projectId: row.project_id,
        scope: 'device-mcp',
        severity: 'warning',
        status: 'open',
        title: `${feed.name}: owner device check failed`,
        detail: 'A bounded read-only MCP check failed on the paired device.',
        observedAt: checkedAt,
      });
    }
  }
}
export async function handleFleetOperations(
  request: Request,
  db: D1DatabaseLike | undefined,
  owner: OwnerIdentity,
  env: FleetProductionMetricBindings,
  reads: { runtime: () => Promise<unknown>; monitoring: () => Promise<unknown> },
  clock: number | (() => number) = Date.now,
): Promise<Response | null> {
  const now = typeof clock === 'number' ? clock : clock();
  const url = new URL(request.url);
  if (url.pathname !== '/v1/workspace/operations') return null;
  if (
    owner.authKind !== 'account' ||
    owner.workspaceRole !== 'owner' ||
    owner.appId ||
    !owner.workspaceId ||
    owner.id !== env.FLEET_PRODUCTION_ACCOUNT_USER_ID ||
    owner.workspaceId !== env.FLEET_PRODUCTION_WORKSPACE_ID
  )
    return json(403, { error: 'Fleet owner workspace required' });
  if (request.method !== 'GET' || url.search) return json(405, { error: 'Use GET' });
  const service = env.FLEET_PRODUCTION_READ;
  if (!db) return json(503, { error: 'Production operations unavailable' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let members: CatalogMember[] | undefined;
  let revision: string | undefined;
  try {
    members = await readFleetWorkspaceMembership(db, owner);
    revision = await qualifyFleetMembershipRevision(request, owner, members);
    if (typeof service?.fleetOperations !== 'function')
      throw Error('Production Fleet operations unavailable');
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('Operations read deadline')), 9_000);
    });
    const result = await Promise.race([
      Promise.all([
        service
          .fleetOperations(
            members.map((row) => ({ id: row.catalog_id, kind: row.kind ?? 'unknown' })),
          )
          .then(async (response) => {
            if (
              response.status !== 200 ||
              response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
                'application/json'
            ) {
              void response.body?.cancel().catch(() => {});
              throw Error('Production Fleet operations unavailable');
            }
            return readOperationsSnapshot(await readPublicJson(response, 512 * 1024));
          }),
        reads
          .runtime()
          .then((value) => WorkspaceHealthSummaryV1.parse(value))
          .catch(() => null),
        browserErrors(db, members, now).catch(() => null),
        reads
          .monitoring()
          .then((value) => MonitoringReportV1.parse(value))
          .catch(() => null),
      ]),
      timeout,
    ]);
    const [snapshot, runtime, browser, monitoring] = result;
    const active = new Set(members.map((row) => row.catalog_id));
    if (
      snapshot.projects.length !== active.size ||
      snapshot.projects.some((project) => !active.has(project.id)) ||
      Date.parse(snapshot.generatedAt) > now + 300_000 ||
      Date.parse(snapshot.generatedAt) < now - 60_000
    )
      throw Error('Operations catalog mismatch');
    appendBrowserErrors(snapshot, members, browser, now);
    stripUpstreamDeviceRuntime(snapshot, now);
    qualifyBrowserUsageApplicability(snapshot, members);
    const supportsAging = request.headers.get('x-app-health-operations-aging') === 'v1';
    if (supportsAging || request.headers.get('x-app-health-device-mcp-health') === 'v1') {
      const deviceReport = await readDeviceMcpHealth(db, owner.workspaceId, owner.id).catch(
        () => null,
      );
      appendLocalRuntime(snapshot, deviceReport, now);
    }
    members = await assertFleetMembershipUnchanged(
      db,
      owner,
      members,
      request.headers.get('x-app-health-operations-browser-policy') === 'v1',
    );
    const deliveryAt = typeof clock === 'number' ? clock : clock();
    const supportsUsagePolicy =
      request.headers.get('x-app-health-operations-usage-policy') === 'v1';
    snapshot.feeds = snapshot.feeds.map((feed) => {
      if (qualifiedEmptyUsageExpired(feed, deliveryAt))
        return expireQualifiedEmptyUsage(feed, snapshot.observations);
      if (
        feed.qualifiedEmptyUsage &&
        (!supportsAging || (!supportsUsagePolicy && feed.id !== 'usage:fleet-social'))
      )
        return expireQualifiedEmptyUsage(feed, snapshot.observations, 'unsupported');
      if (!supportsUsagePolicy) delete feed.usageNotApplicable;
      return feed;
    });
    return withFleetMembership(
      json(200, appendOperationsSources(snapshot, members, runtime, monitoring, deliveryAt)),
      revision,
    );
  } catch (error) {
    let failure = error;
    if (members && !(error instanceof FleetWorkspaceOwnerChanged)) {
      try {
        await assertFleetMembershipUnchanged(db, owner, members);
      } catch (authorizationError) {
        failure = authorizationError;
        revision = undefined;
      }
    }
    if (failure instanceof FleetWorkspaceOwnerChanged)
      return json(403, { error: 'Fleet workspace membership or ownership changed' });
    return withFleetMembership(json(503, { error: 'Production operations unavailable' }), revision);
  } finally {
    clearTimeout(timer);
  }
}
