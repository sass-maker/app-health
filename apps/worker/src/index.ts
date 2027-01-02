import { auditAccess, securitySignal, expireAudit } from './access-audit.js';
import { handleDailyProductActions } from './daily-product-actions.js';
import { handleFleetOperations } from './operations.js';
import {
  handleFleetMetricSummary,
  type FleetProductionMetricBindings,
} from './fleet-metric-summary.js';
import { withOwnerBuildAttestation } from './build-attestation.js';
import {
  catalogManualWriteResponse,
  catalogSnapshotStatus,
  handleCatalogSyncRoute,
} from './catalog-sync.js';
import { handleCatalogPublisher, handleCatalogPublisherOwner } from './catalog-publishers.js';
import { providerRuntime } from './payment-provider-model.js';
import { pumpProviderJobs } from './payment-provider-wake.js';
import { onlineEndpointWindow } from './endpoint-read-ranges.js';
import { readEndpointBuckets } from './endpoint-read.js';
import { ownerRouteAllowed } from './access-policy.js';
import { apiTokenIdentity } from './workspace-access.js';
import { handleWorkspaceAccess } from './workspace-routes.js';
import { handleMonitoringRoute, monitoringReadScope } from './monitoring.js';
import { resolveMonitoringSource } from './monitoring-source.js';
import { startScheduledMonitoring } from './monitoring-scheduled.js';
import { handleAnalyticsMcp, integrationSkill } from './analytics-mcp.js';
import { handleAnalysisOwner } from './analysis-routes.js';
import { handleProductEventIngest } from './product-event-routes.js';
import { maintainProductArchive } from './product-event-maintenance.js';
import { handlePaymentIngest, handlePaymentOwner } from './payments-routes.js';
import { handleProviderOwner } from './payment-provider-routes.js';
import { handleProviderWebhook } from './payment-provider-webhooks.js';
import { cleanupProviderJobs } from './payment-provider-jobs.js';
import { D1EndpointWriter } from './endpoint-durable.js';
import { monitorSelfRequest, type SelfBackendBindings } from './self-backend.js';
import { cleanupExpiredAccountRecords } from './account-retention.js';
import { cleanupBrowserVisitorDays } from './browser-visitor-daily.js';
import {
  cleanupExpiredBrowserArchiveAuditJobs,
  processPendingBrowserArchiveAuditJobs,
  type BrowserArchiveAuditJobBindings,
} from './browser-archive-audit-jobs.js';
import {
  selfAnalyticsConfig,
  scheduleProductMilestone,
  type SelfAnalyticsBindings,
} from './self-analytics.js';
import { handleAnalyticsShareOwner, handlePublicAnalytics } from './analytics-share-routes.js';
import { hasEndpointMinuteHolds } from './endpoint-retirement-holds.js';
import { compactEndpointRollupPartition } from './endpoint-compaction.js';
import { handleNativeIngest, handleNativeKeyOwner } from './native-routes.js';
import { handleProjectRoutes } from './project-routes.js';
import { importCatalogProjects, CatalogImportConflict } from './catalog-import.js';
import {
  composeDailyEngagementReport,
  dailyEngagementClientPayload,
  dailyEngagementWindow,
  type DailyCaptureCountsService,
} from './daily-engagement-report.js';
import {
  observedOnlyCtaIds,
  DAILY_CTA_FULL_DAY_START,
  DAILY_CTA_NOT_APPLICABLE_IDS,
  dailyCtaEventNamesForDate,
} from './daily-cta-policy.js';
import { readOwnerAlertFeed } from './alert-feed.js';
import { readPortfolioBriefing } from './portfolio-briefing.js';
import { readSpeedReport, readSpeedReportParts, summarizeSpeedForDay } from './speed-report.js';
import { writeBotCounterHeartbeat } from './browser-bot-counters.js';
import { snapshotCachedAnalytics } from './analytics-cache.js';
import { EndpointCapacityError } from './endpoint-capacity.js';
import { legacyLogAlertsAllowed } from './log-alert-scope.js';
import {
  browserReportAuthorization,
  handleBrowserIngest,
  handleBrowserOwner,
  type BrowserEnvironment,
} from './browser-routes.js';
import {
  BriefingTraffic,
  SpeedReportQuery,
  CreateAppRequestV1,
  CatalogImportRequestV1,
  DEFAULT_FAILURE_QUERY_LIMIT,
  EndpointQueryRequestV1,
  FailureQueryRequestV1,
  InstallationStatusV1,
  ListAppsResponseV1,
  type AppEnvironmentV1,
  CreatePublicLogKeyRequestV1,
  LOG_RETENTION_DAYS,
  ListPublicLogKeysResponseV1,
  LogQueryRequestV1,
  WINDOWS,
  type Window,
} from '@app-health/contracts';
import {
  AnalyticsEngineBuckets,
  createAnalyticsQuery,
  type AnalyticsEngineDatasetLike,
} from './analytics-engine.js';
import { D1ControlPlane, type D1DatabaseLike } from './d1-adapter.js';
import { MAX_CACHE_SUMMARY_WINDOW_MS } from './cache-summary-aggregate.js';
import { InMemoryAdapter, DEDUPE_WINDOW_MS } from './in-memory-adapter.js';
import type { AppHealthRepositories } from './repository.js';
import {
  BearerOwnerIdentityAdapter,
  LocalOwnerIdentityAdapter,
  type OwnerIdentityAdapter,
  type OwnerIdentity,
} from './identity.js';
import { AppHealthService, type LogIngestResult } from './service.js';
import { deliverSinks, resolveLogRoutes } from './log-routing.js';
import { InvalidOtlpError, otlpSuccessBody, projectOtlpTraces } from './otlp.js';
import { handleAgentEdge } from './agent-edge.mjs';
import { publicHtmlResponse } from './public-site.mjs';

import {
  accountsConfigured,
  accountIdentity,
  accountMutationAllowed,
  createAccountAuth,
  measureOwnerRouteRead,
  type AccountBindings,
  type OwnerRequestTimings,
  withOwnerServerTiming,
} from './accounts.js';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_OTLP_BODY_BYTES = 1024 * 1024;

export interface Env
  extends
    AccountBindings,
    BrowserEnvironment,
    SelfAnalyticsBindings,
    SelfBackendBindings,
    FleetProductionMetricBindings {
  APP_HEALTH_MODE?: string;
  APP_HEALTH_DASHBOARD_HOST?: string;
  APP_HEALTH_INGEST_HOST?: string;
  APP_HEALTH_INGEST_ORIGIN?: string;
  OWNER_AUTH_TOKEN?: string;
  PAYMENT_ENCRYPTION_KEYRING?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  ANALYTICS_ENGINE_QUERY_TOKEN?: string;
  /** Optional Slack incoming-webhook URL for application log alerts. */
  LOG_ALERT_WEBHOOK_URL?: string;
  /** Server-log alert threshold used by the default routes: debug | info | warn | error. Default info. */
  LOG_ALERT_MIN_LEVEL?: string;
  /** Optional JSON LogRoutesV1 overriding the default routing of logs to sinks. */
  LOG_ROUTES?: string;
  DB?: D1DatabaseLike;
  /** Private SaaS Maker aggregate RPC; invoked only from owner-authenticated routes. */
  SAASMAKER_METRICS?: DailyCaptureCountsService;
  /** Dedicated non-expiring cold store; never use the browser bucket's age-expiring namespace. */
  ENDPOINT_HISTORY?: Pick<R2Bucket, 'put' | 'get'>;
  /** Explicitly activated only after schema, retention and recovery qualification. */
  ENDPOINT_COMPACTION_ENABLED?: string;
  /** Select the seven-day minute window only after the grouped archive canary. */
  ENDPOINT_GROUPED_MINUTES_ENABLED?: string;
  TELEMETRY?: AnalyticsEngineDatasetLike;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

function json(status: number, body: unknown, noStore = false): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  if (noStore) headers['cache-control'] = 'no-store';
  return new Response(JSON.stringify(body), { status, headers });
}

interface AdapterBundle {
  repos: AppHealthRepositories;
  service: AppHealthService;
  identity: OwnerIdentityAdapter;
  local: boolean;
}

let cachedLocalAdapter: Promise<AdapterBundle> | null = null;

async function resolveAdapter(env: Env): Promise<AdapterBundle | null> {
  if (env.APP_HEALTH_MODE === 'local') {
    if (!cachedLocalAdapter) {
      cachedLocalAdapter = InMemoryAdapter.create()
        .then((adapter) => {
          const repos = adapter.asRepositories();
          return {
            repos,
            service: new AppHealthService(repos),
            identity: new LocalOwnerIdentityAdapter(),
            local: true,
          };
        })
        .catch((error) => {
          cachedLocalAdapter = null;
          throw error;
        });
    }
    return cachedLocalAdapter;
  }
  if (
    !env.DB ||
    !env.TELEMETRY ||
    !env.OWNER_AUTH_TOKEN ||
    !env.CLOUDFLARE_ACCOUNT_ID ||
    !env.ANALYTICS_ENGINE_QUERY_TOKEN ||
    !env.APP_HEALTH_DASHBOARD_HOST ||
    !env.APP_HEALTH_INGEST_HOST ||
    !env.APP_HEALTH_INGEST_ORIGIN
  )
    return null;
  const db = env.DB;
  const buckets = new AnalyticsEngineBuckets(
    env.TELEMETRY,
    createAnalyticsQuery({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.ANALYTICS_ENGINE_QUERY_TOKEN,
    }),
    (appId, envId, from, to) =>
      readEndpointBuckets(db, appId, envId, from, to, env.ENDPOINT_HISTORY),
  );
  const control = new D1ControlPlane(env.DB);
  const repos = control.asRepositories(buckets);
  repos.durableEndpoints = new D1EndpointWriter(env.DB);
  return {
    repos,
    service: new AppHealthService(repos),
    identity: new BearerOwnerIdentityAdapter(env.OWNER_AUTH_TOKEN, repos.keys),
    local: false,
  };
}

const BEARER_PATTERN = /^Bearer\s+(.+)$/i;

function extractBearerKey(request: Request): string {
  return request.headers.get('authorization')?.match(BEARER_PATTERN)?.[1]?.trim() ?? '';
}

function ownerCanAccessApp(owner: OwnerIdentity, appId: string): boolean {
  return owner.appIds
    ? owner.appIds.includes(appId)
    : owner.appId === undefined || owner.appId === appId;
}

function productScopeForbidden(): Response {
  return json(403, { error: 'product scope forbids this operation' }, true);
}

async function readJsonBounded(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLargeError();
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) throw new BodyTooLargeError();
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readOtlpBodyBounded(request: Request): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > MAX_OTLP_BODY_BYTES) throw new BodyTooLargeError();
  const encoded = await readStreamBounded(request.body, MAX_OTLP_BODY_BYTES);
  const encoding = request.headers.get('content-encoding')?.trim().toLowerCase();
  if (!encoding || encoding === 'identity') return encoded;
  if (encoding !== 'gzip') throw new UnsupportedEncodingError();
  try {
    const decompressed = new Blob([encoded])
      .stream()
      .pipeThrough(new DecompressionStream('gzip')) as ReadableStream<Uint8Array>;
    return await readStreamBounded(decompressed, MAX_OTLP_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    throw new InvalidOtlpError('invalid gzip-compressed OTLP body');
  }
}

function otlpContentType(request: Request): 'protobuf' | 'json' | null {
  const value = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (value === 'application/x-protobuf' || value === 'application/protobuf') return 'protobuf';
  if (value === 'application/json') return 'json';
  return null;
}

class BodyTooLargeError extends Error {}

/** The subset of ExecutionContext the worker uses. Optional so tests and the Vite dev bridge can omit it. */
interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}
class UnsupportedEncodingError extends Error {}

function hostAllowed(url: URL, bundle: AdapterBundle, env: Env, kind: 'owner' | 'ingest'): boolean {
  if (bundle.local) return true;
  if (url.hostname.endsWith('.workers.dev')) return false;
  return (
    url.hostname === (kind === 'owner' ? env.APP_HEALTH_DASHBOARD_HOST : env.APP_HEALTH_INGEST_HOST)
  );
}

async function handleIngestRoute(
  request: Request,
  bundle: AdapterBundle,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/ingest') return null;
  if (!hostAllowed(url, bundle, env, 'ingest')) return json(404, { error: 'not found' });
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  try {
    const result = await bundle.service.ingest(
      extractBearerKey(request),
      await readJsonBounded(request),
      Date.now(),
    );
    if (!result.ok) return json(result.status, { error: result.error });
    return json(202, { accepted: result.accepted, duplicates: result.duplicates });
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json(413, { error: 'request body too large' });
    if (error instanceof EndpointCapacityError) return json(413, { error: error.message });
    throw error;
  }
}

async function handleTracesRoute(
  request: Request,
  bundle: AdapterBundle,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/traces') return null;
  if (!hostAllowed(url, bundle, env, 'ingest')) return json(404, { error: 'not found' });
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  const contentType = otlpContentType(request);
  if (!contentType) return json(415, { error: 'unsupported OTLP content type' });
  const keyRecord = await bundle.service.verifyIngestKey(extractBearerKey(request));
  if (!keyRecord) return json(401, { error: 'invalid or revoked ingest key' });
  try {
    const projection = await projectOtlpTraces(await readOtlpBodyBounded(request), contentType);
    const result = await bundle.service.ingestEvents(
      keyRecord,
      'otel',
      undefined,
      projection.events,
      Date.now(),
    );
    if (!result.ok) return json(result.status, { error: result.error });
    const responseType = contentType === 'protobuf' ? 'application/x-protobuf' : 'application/json';
    return new Response(otlpSuccessBody(contentType, projection.rejectedSpans), {
      status: 200,
      headers: { 'content-type': responseType },
    });
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json(413, { error: 'request body too large' });
    if (error instanceof UnsupportedEncodingError)
      return json(415, { error: 'unsupported content encoding' });
    if (error instanceof EndpointCapacityError) return json(413, { error: error.message });
    if (error instanceof InvalidOtlpError) return json(400, { error: error.message });
    throw error;
  }
}

async function deliverRoutedSinks(
  result: LogIngestResult & { ok: true },
  bundle: AdapterBundle,
  env: Env,
): Promise<void> {
  if (!result.sinks.slack?.length || !env.LOG_ALERT_WEBHOOK_URL) return;
  if (!(await legacyLogAlertsAllowed(env.DB, result.app_id))) return;
  const [app, environment] = await Promise.all([
    bundle.repos.apps.getApp(result.app_id),
    bundle.repos.environments.getEnvironment(result.environment_id),
  ]);
  await deliverSinks(
    result.sinks,
    {
      appName: app?.name ?? result.app_id,
      environmentName: environment?.name ?? result.environment_id,
    },
    env,
  );
}

/** Browser responses echo the caller's origin so the page can read the status. */
function corsFor(request: Request, response: Response): Response {
  const origin = request.headers.get('origin');
  if (origin) {
    response.headers.set('access-control-allow-origin', origin);
    response.headers.set('vary', 'origin');
  }
  return response;
}

function isBrowserBatch(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { public_key?: unknown }).public_key === 'string'
  );
}

async function handleLogsIngestRoute(
  request: Request,
  bundle: AdapterBundle,
  env: Env,
  url: URL,
  ctx: WorkerContext | undefined,
): Promise<Response | null> {
  if (url.pathname !== '/v1/logs' || !['POST', 'OPTIONS'].includes(request.method)) return null;
  if (!hostAllowed(url, bundle, env, 'ingest')) return json(404, { error: 'not found' });
  if (request.method === 'OPTIONS') return corsFor(request, preflightResponse());
  try {
    const body = await readJsonBounded(request);
    const result = isBrowserBatch(body)
      ? await bundle.service.ingestBrowserLogs(
          body,
          request.headers.get('origin'),
          Date.now(),
          resolveLogRoutes(env),
        )
      : await bundle.service.ingestLogs(extractBearerKey(request), body, Date.now(), (appId) =>
          resolveLogRoutes(env, appId),
        );
    if (!result.ok) {
      return corsFor(
        request,
        json(result.status, { error: result.error, details: result.details }),
      );
    }
    const delivery = deliverRoutedSinks(result, bundle, env);
    if (ctx) ctx.waitUntil(delivery);
    else await delivery;
    return corsFor(
      request,
      json(202, {
        accepted: result.accepted,
        duplicates: result.duplicates,
        source: result.source,
      }),
    );
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json(413, { error: 'request body too large' });
    throw error;
  }
}

function preflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '86400',
    },
  });
}

const PUBLIC_KEY_REVOKE_PATTERN = /^\/v1\/public-keys\/([^/]+)\/revoke$/;

async function handlePublicKeyRevoke(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  keyId: string,
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (owner.appId || owner.appIds) {
    const key = await bundle.repos.publicKeys?.getPublicKey(keyId);
    if (!key || !ownerCanAccessApp(owner, key.app_id)) return productScopeForbidden();
  }
  const revoked = await bundle.service.revokePublicKey(keyId, Date.now());
  return revoked
    ? json(200, { revoked: true, key_id: keyId }, true)
    : json(404, { error: 'no active public key' }, true);
}

async function handlePublicKeysRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  const revokeMatch = url.pathname.match(PUBLIC_KEY_REVOKE_PATTERN);
  if (revokeMatch) return handlePublicKeyRevoke(request, bundle, owner, revokeMatch[1]);
  if (url.pathname !== '/v1/public-keys') return null;
  if (request.method === 'GET') {
    const appId = url.searchParams.get('app_id');
    if (!appId) return json(400, { error: 'app_id is required' }, true);
    if (!ownerCanAccessApp(owner, appId)) return productScopeForbidden();
    const keys = await bundle.service.listPublicKeys(appId);
    return json(200, ListPublicLogKeysResponseV1.parse({ keys }), true);
  }
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  try {
    const parsed = CreatePublicLogKeyRequestV1.safeParse(await readJsonBounded(request));
    if (!parsed.success) return json(400, { error: 'invalid public key request' }, true);
    if (!ownerCanAccessApp(owner, parsed.data.app_id)) return productScopeForbidden();
    const created = await bundle.service.createPublicKey(parsed.data, Date.now());
    if (!created) return json(404, { error: 'environment not found for app' }, true);
    return json(201, created, true);
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      return json(413, { error: 'request body too large' }, true);
    throw error;
  }
}

async function handleLogsQueryRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/logs') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
  const limitParam = url.searchParams.get('limit');
  const parsed = LogQueryRequestV1.safeParse({
    app_id: url.searchParams.get('app_id'),
    environment_id: url.searchParams.get('environment_id'),
    level: url.searchParams.get('level') ?? undefined,
    source: url.searchParams.get('source') ?? undefined,
    event: url.searchParams.get('event') ?? undefined,
    limit: limitParam === null ? undefined : Number(limitParam),
  });
  if (!parsed.success) return json(400, { error: 'invalid log query' }, true);
  if (!ownerCanAccessApp(owner, parsed.data.app_id)) return productScopeForbidden();
  return json(
    200,
    await bundle.service.queryLogs(
      parsed.data.app_id,
      parsed.data.environment_id,
      {
        level: parsed.data.level,
        source: parsed.data.source,
        event: parsed.data.event,
        limit: parsed.data.limit,
      },
      Date.now(),
    ),
    true,
  );
}

async function handleCacheSummaryAggregateRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/logs/cache-summary') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
  const appId = url.searchParams.get('app_id');
  const environmentId = url.searchParams.get('environment_id');
  const rawStart = url.searchParams.get('start');
  const rawEnd = url.searchParams.get('end');
  const start = Number(rawStart);
  const end = Number(rawEnd);
  const now = Date.now();
  if (
    !appId ||
    !environmentId ||
    rawStart === null ||
    rawEnd === null ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end - start > MAX_CACHE_SUMMARY_WINDOW_MS ||
    end > now
  ) {
    return json(400, { error: 'invalid cache summary window' }, true);
  }
  if (!ownerCanAccessApp(owner, appId)) return productScopeForbidden();
  return json(
    200,
    await bundle.service.aggregateCacheSummary(appId, environmentId, start, end, now),
    true,
  );
}

async function handleAppsRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  env: Env,
  options?: {
    ctx?: WorkerContext;
    timings?: OwnerRequestTimings;
    preloadedApps?: AppEnvironmentV1[];
  },
): Promise<Response | null> {
  if (url.pathname !== '/v1/apps') return null;
  const { service } = bundle;
  if (request.method === 'GET') {
    const routeReadStarted = performance.now();
    const listed = options?.preloadedApps
      ? { apps: options.preloadedApps }
      : await service.listApps(owner.appId);
    if (options?.timings) options.timings.routeReadMs = performance.now() - routeReadStarted;
    const projected = owner.apiScopes
      ? {
          apps: listed.apps
            .filter((row) => owner.apiScopes!.some((scope) => scope.app_id === row.app.id))
            .map((row) => ({
              ...row,
              environments: row.environments.filter((environment) =>
                owner.apiScopes!.some(
                  (scope) => scope.app_id === row.app.id && scope.environment_id === environment.id,
                ),
              ),
            })),
        }
      : listed;
    const response = json(200, ListAppsResponseV1.parse(projected), true);
    response.headers.set(
      'x-app-health-workspace-role',
      owner.authKind === 'api-token' || owner.appId ? 'viewer' : (owner.workspaceRole ?? 'owner'),
    );
    return response;
  }
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (owner.appId) return productScopeForbidden();
  try {
    const parsed = CreateAppRequestV1.safeParse(await readJsonBounded(request));
    if (!parsed.success) return json(400, { error: 'invalid app creation request' }, true);
    const created = await service.createApp(parsed.data, Date.now());
    await scheduleProductMilestone(env, 'project.created', created.app.id, options?.ctx);
    return json(201, created, true);
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      return json(413, { error: 'request body too large' }, true);
    throw error;
  }
}

const REVOKE_PATTERN = /^\/v1\/apps\/([^/]+)\/environments\/([^/]+)\/revoke$/;

async function handleRevokeRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  const revokeMatch = url.pathname.match(REVOKE_PATTERN);
  if (!revokeMatch) return null;
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (owner.appId || !ownerCanAccessApp(owner, revokeMatch[1])) return productScopeForbidden();
  const keyRecord = await bundle.repos.keys.getActiveKeyForEnvironment(
    revokeMatch[1],
    revokeMatch[2],
  );
  if (!keyRecord) return json(404, { error: 'no active key for environment' }, true);
  await bundle.service.revokeKey(keyRecord.id, Date.now());
  return json(200, { revoked: true, key_id: keyRecord.id }, true);
}

async function handleInstallationStatusRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  timings?: OwnerRequestTimings,
): Promise<Response | null> {
  if (url.pathname !== '/v1/installation/status') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
  const appId = url.searchParams.get('app_id');
  const envId = url.searchParams.get('environment_id');
  if (!appId || !envId) return json(400, { error: 'app_id and environment_id are required' });
  if (!ownerCanAccessApp(owner, appId)) return productScopeForbidden();
  const status = await measureOwnerRouteRead(timings, () =>
    bundle.service.installationStatus(appId, envId, Date.now()),
  );
  return json(200, InstallationStatusV1.parse(status), true);
}

async function handleEndpointsRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  timings?: OwnerRequestTimings,
): Promise<Response | null> {
  if (url.pathname !== '/v1/endpoints') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
  const windowParam = (url.searchParams.get('window') ?? '15m') as Window;
  const parsed = EndpointQueryRequestV1.safeParse({
    app_id: url.searchParams.get('app_id'),
    environment_id: url.searchParams.get('environment_id'),
    window: WINDOWS.includes(windowParam) ? windowParam : 'invalid',
    sort: url.searchParams.get('sort') ?? 'health',
    sort_dir: url.searchParams.get('sort_dir') ?? 'desc',
  });
  if (!parsed.success) return json(400, { error: 'invalid query' });
  if (!ownerCanAccessApp(owner, parsed.data.app_id)) return productScopeForbidden();
  const endpoints = await measureOwnerRouteRead(timings, () =>
    bundle.service.queryEndpoints(
      parsed.data.app_id,
      parsed.data.environment_id,
      parsed.data.window,
      Date.now(),
    ),
  );
  return json(200, endpoints, true);
}

async function handleWorkspaceHealthRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/workspace/health') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
  if (owner.appId) return productScopeForbidden();
  if (!bundle.repos.workspaceHealth)
    return json(503, { error: 'workspace health is unavailable' }, true);
  return json(200, await bundle.service.queryWorkspaceHealth(Date.now()), true);
}

function dailyAnalyticsQuery(env: Env): ((sql: string) => Promise<unknown[]>) | undefined {
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.ANALYTICS_ENGINE_QUERY_TOKEN) return undefined;
  try {
    return createAnalyticsQuery({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.ANALYTICS_ENGINE_QUERY_TOKEN,
    });
  } catch {
    return undefined;
  }
}

function dailyReportError(error: unknown): Response {
  const status = error instanceof Error && 'status' in error && error.status === 400 ? 400 : 503;
  return json(
    status,
    {
      error: status === 400 ? (error as Error).message : 'portfolio report is unavailable',
    },
    true,
  );
}

function briefingTraffic(url: URL): BriefingTraffic {
  const traffic = BriefingTraffic.safeParse(url.searchParams.get('traffic') ?? 'non_bot');
  if (!traffic.success)
    throw Object.assign(new Error('invalid traffic selection'), { status: 400 });
  return traffic.data;
}

async function handleSpeedReportRoute(
  request: Request,
  _bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  env: Env,
  timings?: OwnerRequestTimings,
): Promise<Response | null> {
  if (url.pathname !== '/v1/reports/speed') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
  if (owner.appId || !owner.workspaceId) return productScopeForbidden();
  if (!env.DB) return json(503, { error: 'speed report storage is unavailable' }, true);
  const query = SpeedReportQuery.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return json(400, { error: 'invalid speed report query' }, true);
  const db = env.DB;
  const workspaceId = owner.workspaceId;
  try {
    const report = await measureOwnerRouteRead(timings, () =>
      snapshotCachedAnalytics(
        env.DB,
        env.CLOUDFLARE_ACCOUNT_ID ?? 'local',
        workspaceId,
        `speed-report-v1:${JSON.stringify(query.data)}`,
        () =>
          readSpeedReport({
            db,
            workspaceId,
            range: query.data.range,
            now: Date.now(),
            appId: query.data.app_id,
            performanceClass: query.data.class,
          }),
      ),
    );
    return json(200, report, true);
  } catch {
    return json(503, { error: 'speed report is unavailable' }, true);
  }
}

function dailySpeedClass(url: URL): SpeedReportQuery['class'] | null {
  if (url.searchParams.get('speed') !== '1') return null;
  const parsed = SpeedReportQuery.shape.class.safeParse(
    url.searchParams.get('speed_class') ?? undefined,
  );
  if (!parsed.success)
    throw Object.assign(new Error('speed_class must be landing, app, or api'), { status: 400 });
  return parsed.data;
}

async function dailySpeedPayload(
  env: Env,
  workspaceId: string,
  day: Parameters<typeof summarizeSpeedForDay>[1],
  performanceClass: SpeedReportQuery['class'],
  now: number,
  scope?: { appId: string; environmentId: string },
) {
  try {
    const scopeKey = scope ? `:${JSON.stringify([scope.appId, scope.environmentId])}` : '';
    const speed = await snapshotCachedAnalytics(
      env.DB,
      env.CLOUDFLARE_ACCOUNT_ID ?? 'local',
      workspaceId,
      `daily-speed-v1:${day.date}:${performanceClass}${scopeKey}`,
      async () =>
        summarizeSpeedForDay(
          await readSpeedReportParts({
            db: env.DB!,
            workspaceId,
            window: day,
            now,
            performanceClass,
            ...(scope ? { appId: scope.appId, environmentId: scope.environmentId } : {}),
          }),
          day,
        ),
    );
    return { speed };
  } catch {
    return { speed_error: 'unavailable' as const };
  }
}

function requestedDailyApiScope(
  owner: OwnerIdentity,
  url: URL,
): { scope?: { appId: string; environmentId: string }; forbidden: boolean } {
  if (owner.authKind !== 'api-token') return { forbidden: false };
  const appIds = url.searchParams.getAll('app_id');
  const environmentIds = url.searchParams.getAll('environment_id');
  if (
    appIds.length !== 1 ||
    environmentIds.length !== 1 ||
    !owner.apiScopes?.some(
      (allowed) => allowed.app_id === appIds[0] && allowed.environment_id === environmentIds[0],
    )
  )
    return { forbidden: true };
  return {
    forbidden: false,
    scope: { appId: appIds[0]!, environmentId: environmentIds[0]! },
  };
}

function clientEndpointWindow(url: URL, endpointWindow: ReturnType<typeof onlineEndpointWindow>) {
  return url.searchParams.get('endpoint_window') === '1'
    ? {
        endpoint_window: {
          from: endpointWindow.from,
          to: endpointWindow.to,
          minute_detail_from: endpointWindow.minuteFrom,
        },
      }
    : {};
}

function dailyReportPayload(url: URL, report: Parameters<typeof dailyEngagementClientPayload>[0]) {
  return dailyEngagementClientPayload(
    report,
    url.searchParams.get('capture_applicability') === '1',
    url.searchParams.get('browser_visitor_unknown_reason') === '1',
    url.searchParams.get('feedback_applicability') === '1',
    url.searchParams.get('primary_action') === '1',
    {
      primaryCoverage: url.searchParams.get('primary_coverage') === '1',
      actionBrowsers: url.searchParams.get('action_browsers') === '1',
    },
  );
}

async function handleDailyEngagementRoute(
  request: Request,
  _bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  env: Env,
  timings?: OwnerRequestTimings,
): Promise<Response | null> {
  if (!['/v1/reports/daily-engagement', '/v1/reports/portfolio-briefing'].includes(url.pathname))
    return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
  if (owner.appId) return productScopeForbidden();
  if (!owner.workspaceId) return productScopeForbidden();
  if (!env.DB) return json(503, { error: 'daily engagement storage is unavailable' }, true);
  const requestedScope = requestedDailyApiScope(owner, url);
  if (requestedScope.forbidden) return json(403, { error: 'app scope forbidden' }, true);
  const scope = requestedScope.scope;
  const db = env.DB;
  const workspaceId = owner.workspaceId;
  const query = dailyAnalyticsQuery(env);
  try {
    const now = Date.now();
    const day = dailyEngagementWindow(url.searchParams.get('date'), now);
    if ('error' in day) throw Object.assign(new Error(day.error), { status: 400 });
    const endpointWindow = onlineEndpointWindow(day.from, day.to, now);
    const coverageKey = `${endpointWindow.from}-${endpointWindow.to}`;
    const scopeKey = scope ? `:${JSON.stringify([scope.appId, scope.environmentId])}` : '';
    const loadReport = () =>
      snapshotCachedAnalytics(
        env.DB,
        env.CLOUDFLARE_ACCOUNT_ID ?? 'local',
        workspaceId,
        `daily-briefing-v3:${day.date}:${coverageKey}${scopeKey}`,
        () =>
          composeDailyEngagementReport({
            db,
            workspaceId,
            query,
            scope,
            includeDailyTotals: workspaceId === env.FLEET_PRODUCTION_WORKSPACE_ID,
            date: url.searchParams.get('date'),
            now,
            ctaEventNamesByCatalogId: dailyCtaEventNamesForDate(day.date),
            partialCtaCatalogIds: observedOnlyCtaIds(day.date),
            ctaFullDayStart: DAILY_CTA_FULL_DAY_START,
            ctaNotApplicableCatalogIds: DAILY_CTA_NOT_APPLICABLE_IDS,
            captureCountsService: env.SAASMAKER_METRICS,
            endpointColdBucket: env.ENDPOINT_HISTORY,
          }),
      );
    if (url.pathname === '/v1/reports/portfolio-briefing') {
      const traffic = briefingTraffic(url);
      const briefing = await measureOwnerRouteRead(timings, () =>
        snapshotCachedAnalytics(
          env.DB,
          env.CLOUDFLARE_ACCOUNT_ID ?? 'local',
          workspaceId,
          `portfolio-briefing-v3:${day.date}:${coverageKey}:${traffic}${scopeKey}`,
          () =>
            readPortfolioBriefing({
              db,
              workspaceId,
              date: day.date,
              now,
              currentReport: loadReport(),
              query,
              traffic,
            }),
        ),
      );
      return json(200, briefing, true);
    }
    const speedClass = dailySpeedClass(url);
    const payload = dailyReportPayload(url, await measureOwnerRouteRead(timings, loadReport));
    const coverage = clientEndpointWindow(url, endpointWindow);
    if (speedClass === null) return json(200, { ...payload, ...coverage }, true);
    return json(
      200,
      {
        ...payload,
        ...coverage,
        ...(await dailySpeedPayload(env, workspaceId, day, speedClass, now, scope)),
      },
      true,
    );
  } catch (error) {
    return dailyReportError(error);
  }
}

async function handleOwnerAlertsRoute(
  request: Request,
  _bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  env: Env,
  timings?: OwnerRequestTimings,
): Promise<Response | null> {
  if (url.pathname !== '/v1/workspace/alerts') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
  if (owner.appId || !owner.workspaceId) return productScopeForbidden();
  const db = env.DB;
  const workspaceId = owner.workspaceId;
  if (!db) return json(503, { error: 'alert storage is unavailable' }, true);
  const selected = monitoringReadScope(url);
  if (selected === null)
    return json(400, { error: 'Select one project and environment together' }, true);
  try {
    const source = await resolveMonitoringSource(env);
    const feed = await measureOwnerRouteRead(timings, () =>
      readOwnerAlertFeed(
        db,
        workspaceId,
        Date.now(),
        undefined,
        selected,
        source?.workspaceId === workspaceId ? source : undefined,
      ),
    );
    return json(200, feed, true);
  } catch {
    return json(503, { error: 'alerts are unavailable' }, true);
  }
}

async function handleFailuresRoute(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/v1/failures') return null;
  if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
  const parsed = FailureQueryRequestV1.safeParse({
    app_id: url.searchParams.get('app_id'),
    environment_id: url.searchParams.get('environment_id'),
    window: url.searchParams.get('window') ?? undefined,
    limit: Number(url.searchParams.get('limit') ?? DEFAULT_FAILURE_QUERY_LIMIT),
  });
  if (!parsed.success) return json(400, { error: 'invalid failure query' }, true);
  if (!ownerCanAccessApp(owner, parsed.data.app_id)) return productScopeForbidden();
  return json(
    200,
    await bundle.service.queryFailures(
      parsed.data.app_id,
      parsed.data.environment_id,
      parsed.data.window,
      parsed.data.limit,
      Date.now(),
    ),
    true,
  );
}

async function handleEarlyRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (
    url.hostname === env.APP_HEALTH_INGEST_HOST &&
    url.pathname === '/robots.txt' &&
    ['GET', 'HEAD'].includes(request.method)
  ) {
    return new Response(request.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n', {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Robots-Tag': 'noindex',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }
  if (url.hostname !== env.APP_HEALTH_INGEST_HOST) {
    const agentResponse = await handleAgentEdge(request);
    if (agentResponse) return agentResponse;
    const publicHtml = await publicHtmlResponse(request, env.ASSETS);
    if (publicHtml) return publicHtml;
  }
  if (url.pathname === '/v1/health') return json(200, { ok: true });
  return null;
}

async function handleIngestHostRoutes(
  request: Request,
  bundle: AdapterBundle,
  env: Env,
  url: URL,
  ctx: WorkerContext | undefined,
): Promise<Response | null> {
  const webhookResponse = await handleProviderWebhook(request, env, bundle.local);
  if (webhookResponse) {
    return webhookResponse;
  }
  const productResponse = await handleProductEventIngest(
    request,
    env,
    bundle.repos,
    bundle.local,
    ctx?.waitUntil.bind(ctx),
  );
  if (productResponse) return productResponse;
  const paymentResponse = await handlePaymentIngest(request, env, bundle.repos, bundle.local);
  if (paymentResponse) return paymentResponse;
  const browserResponse = await handleBrowserIngest(request, env, bundle.repos, bundle.local);
  if (browserResponse) return browserResponse;
  const nativeResponse = await handleNativeIngest(request, env, bundle.repos, bundle.local);
  if (nativeResponse) return nativeResponse;
  const ingestResponse = await handleIngestRoute(request, bundle, env, url);
  if (ingestResponse) return ingestResponse;
  const tracesResponse = await handleTracesRoute(request, bundle, env, url);
  if (tracesResponse) return tracesResponse;
  return handleLogsIngestRoute(request, bundle, env, url, ctx);
}

async function handleOwnerRoutes(
  request: Request,
  bundle: AdapterBundle,
  owner: OwnerIdentity,
  url: URL,
  env: Env,
  options?: {
    ctx?: WorkerContext;
    timings?: OwnerRequestTimings;
    preloadedApps?: AppEnvironmentV1[];
    preloadedCapabilitySetup?: import('./repository.js').CapabilitySetup | null;
  },
): Promise<Response> {
  if (!ownerRouteAllowed(request, owner))
    return json(403, { error: 'Credential or workspace role does not permit this route' }, true);
  if (url.pathname === '/v1/integration/skill' && owner.authKind === 'api-token')
    return new Response(integrationSkill(owner, url.origin), {
      headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' },
    });
  const fleetOperations = await handleFleetOperations(request, env.DB, owner, env, {
    runtime: () => bundle.service.queryWorkspaceHealth(Date.now()),
    monitoring: async () => {
      const response = await handleMonitoringRoute(
        new Request(`${url.origin}/v1/workspace/monitoring`),
        env.DB,
        owner,
        env,
      );
      if (!response?.ok) throw Error('Monitoring unavailable');
      return response.json();
    },
  });
  if (fleetOperations) return fleetOperations;
  const fleetMetrics = await handleFleetMetricSummary(request, env.DB, owner, Date.now(), env);
  if (fleetMetrics) return fleetMetrics;
  const manualCatalogResponse = await catalogManualWriteResponse(request, env.DB, owner);
  if (manualCatalogResponse) return manualCatalogResponse;
  const catalogSyncResponse = await handleCatalogSyncRoute(request, env.DB, owner);
  if (catalogSyncResponse) return catalogSyncResponse;
  const catalogPublisherResponse = await handleCatalogPublisherOwner(
    request,
    env.DB,
    owner,
    Date.now(),
    env,
  );
  if (catalogPublisherResponse) return catalogPublisherResponse;
  if (url.pathname === '/v1/catalog/import') return handleCatalogImportRoute(request, owner, env);
  const monitoringResponse = await handleMonitoringRoute(request, env.DB, owner, env);
  if (monitoringResponse) return monitoringResponse;
  const providerResponse = await handleProviderOwner(request, env, owner, bundle.repos, {
    local: bundle.local,
    waitUntil: options?.ctx ? (promise) => options.ctx!.waitUntil(promise) : undefined,
  });
  if (providerResponse) return providerResponse;
  const paymentResponse = await handlePaymentOwner(request, env, owner, bundle.repos, bundle.local);
  if (paymentResponse) return paymentResponse;
  const analysisResponse = await handleAnalysisOwner(
    request,
    env,
    owner,
    bundle.repos,
    bundle.local,
  );
  if (analysisResponse) return analysisResponse;
  const shareResponse = await handleAnalyticsShareOwner(
    request,
    env,
    owner,
    bundle.repos,
    bundle.local,
  );
  if (shareResponse) return shareResponse;
  const nativeResponse = await handleNativeKeyOwner(
    request,
    env,
    owner,
    bundle.repos,
    bundle.local,
  );
  if (nativeResponse) return nativeResponse;
  const projectResponse = await handleProjectRoutes(
    request,
    bundle.repos,
    owner,
    options?.timings,
    options?.preloadedCapabilitySetup,
  );
  if (projectResponse) {
    if (
      owner.workspaceRole === 'viewer' &&
      url.pathname === '/v1/capabilities' &&
      projectResponse.ok
    ) {
      const body = (await projectResponse.json()) as Record<string, unknown>;
      return json(200, { ...body, private_key: null }, true);
    }
    return projectResponse;
  }
  const browserResponse = await handleBrowserOwner(
    request,
    env,
    owner,
    bundle.local,
    options?.timings,
  );
  if (browserResponse) return browserResponse;
  const appsResponse = await handleAppsRoute(request, bundle, owner, url, env, options);
  if (appsResponse) return appsResponse;
  const handlers = [
    handleRevokeRoute,
    (req: Request, current: AdapterBundle, identity: OwnerIdentity, target: URL, _env: Env) =>
      handleInstallationStatusRoute(req, current, identity, target, options?.timings),
    handleWorkspaceHealthRoute,
    (req: Request, current: AdapterBundle, identity: OwnerIdentity, target: URL, bindings: Env) =>
      handleSpeedReportRoute(req, current, identity, target, bindings, options?.timings),
    (req: Request, current: AdapterBundle, identity: OwnerIdentity, target: URL, bindings: Env) =>
      handleDailyEngagementRoute(req, current, identity, target, bindings, options?.timings),
    (req: Request, current: AdapterBundle, identity: OwnerIdentity, target: URL, bindings: Env) =>
      handleOwnerAlertsRoute(req, current, identity, target, bindings, options?.timings),
    (req: Request, current: AdapterBundle, identity: OwnerIdentity, target: URL, _env: Env) =>
      handleEndpointsRoute(req, current, identity, target, options?.timings),
    handleFailuresRoute,
    handleCacheSummaryAggregateRoute,
    handleLogsQueryRoute,
    handlePublicKeysRoute,
  ];
  for (const handler of handlers) {
    const response = await handler(request, bundle, owner, url, env);
    if (response) return response;
  }
  return json(404, { error: 'not found' });
}

async function handleCatalogImportRoute(request: Request, owner: OwnerIdentity, env: Env) {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' }, true);
  if (!owner.workspaceId || owner.appId) return productScopeForbidden();
  if (!env.DB) return json(503, { error: 'Catalog import storage is unavailable' }, true);
  try {
    const bytes = await readStreamBounded(request.body, 32 * 1024);
    const parsed = CatalogImportRequestV1.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    if (!parsed.success)
      return json(
        400,
        {
          error: parsed.error.issues.some((issue) =>
            issue.message.includes('existing_app_id values must be unique'),
          )
            ? 'Duplicate existing_app_id links are not allowed within one import.'
            : 'Invalid catalog import',
        },
        true,
      );
    return json(
      200,
      await importCatalogProjects(
        env.DB,
        owner.workspaceId,
        parsed.data,
        Date.now(),
        Boolean((await catalogSnapshotStatus(env.DB, owner.workspaceId)).source),
      ),
      true,
    );
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      return json(413, { error: 'Import exceeds 32 KiB' }, true);
    if (error instanceof SyntaxError) return json(400, { error: 'Invalid JSON' }, true);
    if (error instanceof CatalogImportConflict) return json(409, { error: error.message }, true);
    return json(
      503,
      { error: 'Catalog import is unavailable; no successful import is claimed' },
      true,
    );
  }
}

async function handleAccountEntry(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname.startsWith('/v1/auth/')) {
    if (url.hostname !== env.APP_HEALTH_DASHBOARD_HOST) return json(404, { error: 'not found' });
    const auth = createAccountAuth(env);
    if (!auth) return json(503, { error: 'Google sign-in is not configured' }, true);
    const response = await auth.handler(request);
    response.headers.set('cache-control', 'no-store');
    return response;
  }
  if (
    url.pathname === '/v1/account/config' &&
    (env.APP_HEALTH_MODE === 'local' || url.hostname === env.APP_HEALTH_DASHBOARD_HOST)
  ) {
    if (request.method !== 'GET') return json(405, { error: 'method not allowed' }, true);
    return json(200, { google: accountsConfigured(env) }, true);
  }
  return null;
}

async function handleAccountOwner(
  request: Request,
  env: Env,
  url: URL,
  bundle: AdapterBundle,
  ctx?: WorkerContext,
): Promise<Response> {
  if (!accountMutationAllowed(request))
    return json(403, { error: 'same-origin request required' }, true);
  const path = new URL(request.url).pathname;
  const timings = accountReadTimings(request, path);
  const ownerHandlerStarted = timings ? performance.now() : undefined;
  const includeApps = request.method === 'GET' && path === '/v1/apps';
  const capabilityScope = requestedCapabilityScope(request, path, url);
  const account = await accountIdentity(
    request,
    env,
    (id) => {
      const delivery = scheduleProductMilestone(env, 'signup.completed', id, ctx);
      if (ctx) ctx.waitUntil(delivery);
      else void delivery;
    },
    timings,
    includeApps,
    capabilityScope,
    endpointAppScope(request, path, url),
  );
  if (!account || !env.DB) return json(401, { error: 'sign in required' }, true);
  if (url.pathname === '/v1/account' && request.method === 'GET')
    return json(
      200,
      {
        user: { name: account.owner.label },
        workspace: { ...account.workspace, role: account.owner.workspaceRole },
      },
      true,
    );
  const access = await handleWorkspaceAccess(request, env.DB, account.owner);
  if (access && request.method !== 'GET')
    await auditAccess(env.DB, account.owner, 'account', request, access.status);
  if (access) return completeWorkspaceAccess(access, request, env, account.workspace.id, path);
  const response = await handleOwnerRoutes(
    request,
    workspaceBundle(bundle, env.DB, account.workspace.id),
    account.owner,
    url,
    env,
    {
      ctx,
      timings,
      ...(includeApps ? { preloadedApps: account.apps ?? [] } : {}),
      ...preloadedAccountCapability(account, capabilityScope),
    },
  );
  if (request.method !== 'GET' || response.status === 403)
    await auditAccess(env.DB, account.owner, 'account', request, response.status);
  if (timings && ownerHandlerStarted !== undefined)
    timings.ownerHandlerTotalMs = performance.now() - ownerHandlerStarted;
  if (path === '/v1/apps')
    response.headers.set('x-app-health-workspace-role', account.owner.workspaceRole ?? 'owner');
  return withOwnerBuildAttestation(
    withOwnerServerTiming(response, timings),
    request,
    account.owner,
  );
}

function accountReadTimings(request: Request, path: string): OwnerRequestTimings | undefined {
  return request.method === 'GET' &&
    [
      '/v1/apps',
      '/v1/capabilities',
      '/v1/endpoints',
      '/v1/installation/status',
      '/v1/analytics',
      '/v1/analytics/report',
      '/v1/reports/daily-engagement',
      '/v1/reports/portfolio-briefing',
      '/v1/reports/speed',
      '/v1/workspace/alerts',
    ].includes(path)
    ? {}
    : undefined;
}
function endpointAppScope(request: Request, path: string, url: URL) {
  return request.method === 'GET' && path === '/v1/endpoints'
    ? url.searchParams.get('app_id') || undefined
    : undefined;
}
function preloadedAccountCapability(
  account: NonNullable<Awaited<ReturnType<typeof accountIdentity>>>,
  scope: ReturnType<typeof requestedCapabilityScope>,
) {
  return scope && 'capabilitySetup' in account
    ? { preloadedCapabilitySetup: account.capabilitySetup ?? null }
    : {};
}

async function completeWorkspaceAccess(
  access: Response,
  request: Request,
  env: Env,
  workspaceId: string,
  path: string,
) {
  if (access.ok && request.method === 'DELETE' && path.startsWith('/v1/workspace/members/')) {
    try {
      await env.WORKSPACE_PRESENCE?.getByName(workspaceId).revokeViewer?.(path.split('/').at(-1)!);
    } catch {
      /* The existing authentication lease closes remaining sockets within sixty seconds. */
    }
  }
  return access;
}

function requestedCapabilityScope(request: Request, path: string, url: URL) {
  const appId = url.searchParams.get('app_id') ?? '';
  const environmentId = url.searchParams.get('environment_id') ?? '';
  if (request.method !== 'GET' || path !== '/v1/capabilities' || !appId || !environmentId)
    return undefined;
  return { appId, environmentId };
}

function workspaceBundle(
  bundle: AdapterBundle,
  db: D1DatabaseLike,
  workspaceId: string | null,
): AdapterBundle {
  const repos = new D1ControlPlane(db, workspaceId).asRepositories(bundle.repos.buckets);
  repos.durableEndpoints = bundle.repos.durableEndpoints;
  return { ...bundle, repos, service: new AppHealthService(repos) };
}

function bearerReportTimings(
  request: Request,
  path: string,
  owner: OwnerIdentity,
  local: boolean,
): OwnerRequestTimings | undefined {
  if (
    request.method !== 'GET' ||
    path !== '/v1/analytics/report' ||
    request.headers.get('x-apphealth-diagnostics')?.trim().toLowerCase() !== 'server-timing' ||
    !ownerRouteAllowed(request, owner)
  )
    return undefined;
  const authorization = browserReportAuthorization(request, owner, local);
  return authorization.ok ? accountReadTimings(request, path) : undefined;
}

function finishBearerReportTiming(
  response: Response,
  timings: OwnerRequestTimings | undefined,
  started: number | undefined,
): Response {
  if (!timings) return response;
  if (started !== undefined) timings.ownerHandlerTotalMs = performance.now() - started;
  return response.ok || response.status >= 500
    ? withOwnerServerTiming(response, timings)
    : response;
}

async function handleApiTokenOwner(
  request: Request,
  token: string,
  env: Env,
  url: URL,
  bundle: AdapterBundle,
  ctx?: WorkerContext,
): Promise<Response> {
  const tokenOwner = env.DB ? await apiTokenIdentity(env.DB, token) : null;
  if (!tokenOwner) securitySignal('api', 'denied');
  if (!tokenOwner)
    return json(401, { error: 'Invalid, expired or revoked workspace API token' }, true);
  const path = url.pathname;
  const timings = bearerReportTimings(request, path, tokenOwner, bundle.local);
  const started = timings ? performance.now() : undefined;
  const response = await handleOwnerRoutes(
    request,
    workspaceBundle(bundle, env.DB!, tokenOwner.workspaceId!),
    tokenOwner,
    url,
    env,
    { ctx, ...(timings ? { timings } : {}) },
  );
  await auditAccess(env.DB!, tokenOwner, 'api', request, response.status);
  // Do not expose diagnostics for route, authentication or permission errors.
  return finishBearerReportTiming(response, timings, started);
}

/** The pre-account owner key keeps access to unclaimed projects only. */
async function handleBearerOwner(
  request: Request,
  env: Env,
  url: URL,
  bundle: AdapterBundle,
  ctx?: WorkerContext,
): Promise<Response> {
  const raw = extractBearerKey(request);
  if (raw.startsWith('aha_')) return handleApiTokenOwner(request, raw, env, url, bundle, ctx);
  const owner = await bundle.identity.resolve(request);
  if (!owner) return json(403, { error: 'owner secret required' }, true);
  if (owner.appId || !env.DB) return handleOwnerRoutes(request, bundle, owner, url, env, { ctx });
  const accountSchema =
    env.APP_HEALTH_ACCOUNTS ||
    (await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_apps'",
    ).first());
  if (!accountSchema) return handleOwnerRoutes(request, bundle, owner, url, env, { ctx });
  const legacy = workspaceBundle(bundle, env.DB, null);
  // The legacy inventory query is already scoped to unclaimed apps. Avoid
  // listing those same apps first just to construct an unused appIds guard.
  if (url.pathname === '/v1/apps' && request.method === 'GET') {
    const inventory = await handleAppsRoute(request, legacy, owner, url, env, { ctx });
    if (inventory) return inventory;
  }
  const apps = await legacy.repos.apps.listApps();
  return handleOwnerRoutes(
    request,
    legacy,
    { ...owner, appIds: apps.map((app) => app.id) },
    url,
    env,
    { ctx },
  );
}

async function publicAnalyticsPage(
  request: Request,
  assets: NonNullable<Env['ASSETS']>,
): Promise<Response> {
  const url = new URL(request.url);
  url.pathname = '/live';
  const asset = await assets.fetch(new Request(url, request));
  const response = new Response(asset.body, asset);
  response.headers.delete('x-frame-options');
  const policy = (response.headers.get('content-security-policy') ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\s/i.test(part));
  response.headers.set('content-security-policy', [...policy, 'frame-ancestors *'].join('; '));
  response.headers.set('referrer-policy', 'no-referrer');
  response.headers.set('x-robots-tag', 'noindex, nofollow');
  return response;
}

async function compactEndpointHistoryIfEnabled(env: Env): Promise<void> {
  if (!env.DB || env.ENDPOINT_COMPACTION_ENABLED !== 'enabled' || !env.ENDPOINT_HISTORY) return;
  const deadline = performance.now() + 10_000;
  let partitions = 0;
  let rows = 0;
  let state = 'bounded';
  try {
    const hasMinuteHolds = await hasEndpointMinuteHolds(env.DB);
    for (let index = 0; index < 32; index += 1) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) break;
      const result = await compactEndpointRollupPartition({
        db: env.DB,
        bucket: env.ENDPOINT_HISTORY,
        now: Date.now(),
        retire: true,
        groupMinutes: env.ENDPOINT_GROUPED_MINUTES_ENABLED === 'enabled',
        maxRuntimeMs: remaining,
        hasMinuteHolds,
      });
      if (result.state !== 'retired') {
        state = result.state;
        break;
      }
      partitions += 1;
      rows += result.rows;
    }
    console.info(JSON.stringify({ event: 'endpoint_compaction', state, partitions, rows }));
  } catch (error) {
    if (error instanceof Error && error.message === 'Endpoint compaction time budget exceeded') {
      console.info(
        JSON.stringify({ event: 'endpoint_compaction', state: 'bounded', partitions, rows }),
      );
    } else {
      console.warn(JSON.stringify({ event: 'endpoint_compaction_failed', partitions, rows }));
    }
  }
}

async function handleMcpRequest(
  request: Request,
  env: Env,
  bundle: AdapterBundle,
  ctx?: WorkerContext,
) {
  const url = new URL(request.url);
  if (request.headers.has('origin') && request.headers.get('origin') !== url.origin) {
    securitySignal('mcp', 'denied');
    return json(403, { error: 'Origin forbidden' }, true);
  }
  const db = env.DB;
  const owner = db ? await apiTokenIdentity(db, extractBearerKey(request)) : null;
  if (!owner || !db) {
    securitySignal('mcp', 'denied');
    return json(401, { error: 'Workspace API token required' }, true);
  }
  let operation: string | undefined;
  let status: number | undefined;
  let target = request;
  try {
    const response = await handleAnalyticsMcp(
      request,
      owner,
      async (toolRequest, identity) => {
        target = toolRequest;
        status = 500;
        const result = await handleOwnerRoutes(
          toolRequest,
          workspaceBundle(bundle, db, identity.workspaceId!),
          identity,
          new URL(toolRequest.url),
          env,
          { ctx },
        );
        status = result.status;
        return result;
      },
      (name, code) => {
        operation = name;
        status = code;
      },
    );
    status ??= response.status;
    return response;
  } finally {
    if (operation || (status ?? 500) >= 400)
      await auditAccess(db, owner, 'mcp', target, status ?? 500, operation ?? 'protocol');
  }
}

async function maintainProductArchiveSafely(env: Env) {
  if (!env.BROWSER_HISTORY?.get) return;
  try {
    await maintainProductArchive(env);
  } catch {
    console.warn(JSON.stringify({ event: 'product_archive_cleanup_failed' }));
  }
}

async function handleCredentialRoutes(
  request: Request,
  env: Env,
  bundle: AdapterBundle,
  ctx?: WorkerContext,
) {
  if (new URL(request.url).pathname === '/v1/fleet/daily-actions')
    return handleDailyProductActions(request, env);
  const publisher = await handleCatalogPublisher(
    request,
    env.DB,
    Date.now(),
    env.OWNER_AUTH_TOKEN,
    env,
  );
  if (publisher) return publisher;
  if (['/mcp', '/v1/mcp'].includes(new URL(request.url).pathname))
    return handleMcpRequest(request, env, bundle, ctx);
  return handlePublicAnalytics(request, env, bundle.repos, bundle.local);
}

const unmonitoredWorker = {
  async fetch(request: Request, env: Env, ctx?: WorkerContext): Promise<Response> {
    const url = new URL(request.url);
    const earlyResponse = await handleEarlyRoutes(request, env, url);
    if (earlyResponse) return earlyResponse;

    const selfConfig = selfAnalyticsConfig(request, env);
    if (selfConfig) return selfConfig;
    const authResponse = await handleAccountEntry(request, env, url);
    if (authResponse) return authResponse;
    const bundle = await resolveAdapter(env);
    if (!bundle) return json(503, { error: 'production bindings are incomplete' }, true);

    const ingestHostResponse = await handleIngestHostRoutes(request, bundle, env, url, ctx);
    if (ingestHostResponse) return ingestHostResponse;

    if (!hostAllowed(url, bundle, env, 'owner')) return json(404, { error: 'not found' });
    const credentialResponse = await handleCredentialRoutes(request, env, bundle, ctx);
    if (credentialResponse) return credentialResponse;
    if (!url.pathname.startsWith('/v1/')) {
      if (request.method === 'GET' && env.ASSETS) {
        if (url.pathname === '/live') return publicAnalyticsPage(request, env.ASSETS);
        return env.ASSETS.fetch(request);
      }
      return json(404, { error: 'not found' });
    }

    if (env.APP_HEALTH_ACCOUNTS === 'enabled' && !request.headers.has('authorization')) {
      return handleAccountOwner(request, env, url, bundle, ctx);
    }
    return handleBearerOwner(request, env, url, bundle, ctx);
  },

  async scheduled(_controller: unknown, env: Env, ctx?: WorkerContext): Promise<void> {
    writeBotCounterHeartbeat(env.BROWSER_ANALYTICS, Date.now());
    if (!env.DB) return;
    const monitoring = startScheduledMonitoring(env, ctx);
    try {
      if (env.BROWSER_EVENTS) {
        try {
          const runtime = providerRuntime(env);
          await pumpProviderJobs(runtime);
          await cleanupProviderJobs(runtime);
        } catch {
          console.warn(JSON.stringify({ event: 'payment_provider_job_unavailable' }));
        }
      }
      await compactEndpointHistoryIfEnabled(env);
      const control = new D1ControlPlane(env.DB);
      await control.cleanupExpired(Date.now() - DEDUPE_WINDOW_MS, 10_000);
      await new D1EndpointWriter(env.DB).cleanupReceipts(Date.now());
      try {
        const visitorRetention = await cleanupBrowserVisitorDays(env.DB, Date.now(), 10_000);
        if (
          visitorRetention.backlog.visitors ||
          visitorRetention.backlog.receipts ||
          visitorRetention.backlog.fences ||
          visitorRetention.backlog.audits
        )
          console.warn(
            JSON.stringify({
              event: 'browser_visitor_retention_backlog',
              ...visitorRetention.backlog,
            }),
          );
      } catch {
        console.warn(JSON.stringify({ event: 'browser_visitor_retention_failed' }));
      }
      try {
        await cleanupExpiredBrowserArchiveAuditJobs(env.DB, Date.now());
      } catch {
        console.warn(JSON.stringify({ event: 'browser_archive_audit_cleanup_failed' }));
      }
      const archiveBinding = env.BROWSER_ARCHIVE;
      const historyBinding = env.BROWSER_HISTORY;
      if (archiveBinding && historyBinding?.get) {
        try {
          const archive: BrowserArchiveAuditJobBindings['archive'] = {
            getByName(name) {
              const shard = archiveBinding.getByName(name);
              return {
                archiveSegmentsForEventDay: (...args) => {
                  if (!shard.archiveSegmentsForEventDay)
                    throw new Error('archive day index unavailable');
                  return shard.archiveSegmentsForEventDay(...args);
                },
                archiveSegmentForBatch: (...args) => {
                  if (!shard.archiveSegmentForBatch)
                    throw new Error('archive batch index unavailable');
                  return shard.archiveSegmentForBatch(...args);
                },
              };
            },
          };
          await processPendingBrowserArchiveAuditJobs(
            {
              db: env.DB,
              archive,
              history: { get: (...args) => historyBinding.get!(...args) },
            },
            Date.now(),
          );
        } catch {
          console.warn(JSON.stringify({ event: 'browser_archive_audit_slice_failed' }));
        }
      }
      await maintainProductArchiveSafely(env);
      await control.cleanupFailuresExpired(Date.now() - 24 * 60 * 60 * 1000, 10_000);
      await control.cleanupLogsExpired(
        Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        10_000,
      );
      await control.cleanupBrowserQuotaExpired(Date.now() - 60 * 60 * 1000);
      if (env.APP_HEALTH_ACCOUNTS === 'enabled') {
        await expireAudit(env.DB).catch(() => securitySignal('account', 'unavailable'));
        const accounts = await cleanupExpiredAccountRecords(env.DB);
        if (!accounts.ok) console.warn(JSON.stringify({ event: 'account_cleanup_failed' }));
      }
    } finally {
      await monitoring;
    }
  },
};

const worker = {
  ...unmonitoredWorker,
  fetch(request: Request, env: Env, ctx?: WorkerContext): Promise<Response> {
    return monitorSelfRequest(request, env, ctx, () => unmonitoredWorker.fetch(request, env, ctx));
  },
};

export default worker;
export { InMemoryAdapter, AppHealthService };
export type { AppHealthRepositories, OwnerIdentityAdapter };
