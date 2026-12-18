import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';

import { buildDashboardProjection } from '../dashboard-projection.mjs';
import { createMetricRunController } from './metric-runs.mjs';
import { outcomeProjection, OUTCOME_SOURCES } from './outcome-projection.mjs';
import {
  buildEvidenceEnvelope,
  readRefreshReceipt,
  recordRefreshReceipt,
} from './evidence-freshness.mjs';
import { buildCapabilityProjection } from './capabilities.mjs';
import { readCampaignReconciliation } from './campaign-reconciliation.mjs';
import {
  evaluateAiVisibilityScheduleActivation,
  loadAiVisibilityPortfolio,
} from './ai-visibility-registry.mjs';
import { loadClarityRegistry, readClarityProjection } from './clarity.mjs';
import { readSpendSnapshot } from './spend.mjs';
import { createAppStoreRoutes } from '../app-store/routes.mjs';
import { createBrandEvidenceRoutes } from '../brand-evidence/routes.mjs';

import { buildReadinessProjection, readinessObservations, saveReadiness } from './readiness.mjs';
import { LOCAL_MCP_ROUTE_ID,localMcpArgs,mcpReadinessResult,mcpCollectionsResult,mcpDomainResult } from './mcp-read-projection.mjs';
import { readUiLibraryCoverage, uiLibraryCoverage } from './ui-library-coverage.mjs';
import { readUiPages } from './ui-library-pages.mjs';

const MAX_REQUEST_BYTES = 32 * 1024;

function json(response, status, body) {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(encoded),
    'cache-control': 'no-store',
  });
  response.end(encoded);
  return true;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function mutationAuthorized(
  request,
  { ownerToken, trustLoopback = false } = {},
) {
  if (
    trustLoopback &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket?.remoteAddress)
  ) return true;
  if (ownerToken) {
    const authorization = request.headers.authorization ?? '';
    return authorization.startsWith('Bearer ') && safeEqual(authorization.slice(7), ownerToken);
  }
  return false;
}

function loopbackHostAllowed(request) {
  const host = request.headers.host;
  if (typeof host !== 'string') return false;
  try {
    const url = new URL(`http://${host}`);
    return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function localMcpBindingAllowed(host) {
  const address = typeof host === 'string' ? host.toLowerCase() : '';
  return address === 'localhost' || address === '::1' || address === '[::1]'
    || (isIP(address) === 4 && address.startsWith('127.'));
}

function loopbackPeerAllowed(request) {
  const peer = request.socket?.remoteAddress?.toLowerCase();
  if (!peer) return false;
  if (peer === '::1' || (isIP(peer) === 4 && peer.startsWith('127.'))) return true;
  return peer.startsWith('::ffff:127.') && isIP(peer.slice('::ffff:'.length)) === 4;
}

function browserMutationError(request, allowedOrigin) {
  const origin = request.headers.origin;
  const site = request.headers['sec-fetch-site'];
  if (site && !['same-origin', 'same-site', 'none'].includes(site)) return [403, 'Cross-site mutations are not allowed'];
  if (allowedOrigin && origin !== allowedOrigin) return [403, 'Unknown dashboard origin'];
  if (origin && !allowedOrigin) {
    let url;
    try { url = new URL(origin); } catch { return [403, 'Unknown dashboard origin']; }
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return [403, 'Unknown dashboard origin'];
  }
  if ((origin || site) && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return [415, 'Browser mutations require application/json'];
  }
  return null;
}

async function readBody(request, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body must be valid JSON'), { statusCode: 400 });
  }
}

function projectionFor(store, options) {
  return store.rebuildProjections(options);
}

export function buildAiVisibilityProjection(projections, portfolio, scheduleActivation = {}) {
  const projectedProjects = new Map(
    projections.aiVisibility.projects.map((project) => [project.projectId, project]),
  );
  return {
    generatedAt: projections.generatedAt,
    outcomes: [],
    providerEvidence: 'linked-only',
    aiVisibility: {
      projects: portfolio.eligible.map((project) => ({
        projectId: project.slug,
        name: project.name,
        attention: project.attention,
        questions: project.promptSets.flatMap((set) =>
          set.prompts.map((prompt) => ({
            id: `${set.id}:${prompt.id}`,
            setId: set.id,
            text: prompt.text,
          }))),
        latest: projectedProjects.get(project.slug)?.latest ?? null,
        previous: projectedProjects.get(project.slug)?.previous ?? null,
        comparison: projectedProjects.get(project.slug)?.comparison ?? null,
        history: projectedProjects.get(project.slug)?.history ?? [],
      })),
      scheduleIntent: {
        ...portfolio.scheduleIntent,
        activation: evaluateAiVisibilityScheduleActivation({
          scheduleIntent: portfolio.scheduleIntent,
          ...scheduleActivation,
        }),
      },
    },
  };
}

export function createDashboardHandler({
  store,
  ownerToken,
  trustLoopback = false,
  requestAuthorizer,
  allowedOrigin,
  now = () => new Date().toISOString(),
  visibilityPortfolio = loadAiVisibilityPortfolio(),
  visibilityScheduleActivation = {},
  projectionProvider = buildDashboardProjection,
  prewarmProjection = false,
  metricRunController,
  prefillEvidence,
  projectsProvider = () => store.projects,
  projectCollectionsProvider = () => [],
  clarityRegistryProvider = loadClarityRegistry,
  readinessObservationProvider = () => [],
  registryIdentity,
  localMcpEnabled = true,
  readOnly = false,
  appStoreStore = null,
  brandEvidenceStore = null,
  brandEvidenceEnv = process.env,
  brandEvidenceFetch = fetch,
}) {
  const appStoreRoutes = createAppStoreRoutes({ store: appStoreStore, env: brandEvidenceEnv, fetchImpl: brandEvidenceFetch });
  let projectionCache = null;
  let projectionState = 'not-checked';
  const brandEvidenceRoutes = createBrandEvidenceRoutes({
    store: brandEvidenceStore,
    env: brandEvidenceEnv,
    fetchImpl: brandEvidenceFetch,
    now,
  });
  const completedMetricRuns = new Set();
  const resolvedMetricRunController = metricRunController ?? createMetricRunController({
    projectsProvider,
    onRunChange: (run) => {
      recordRefreshReceipt(store, run);
      if (run.state !== 'running') projectionCache = null;
    },
  });
  const readCurrentProjections = ({ persistCheckpoint = !readOnly, now: projectionNow = now() } = {}) => {
    try {
      store.projects = projectsProvider();
      if (!persistCheckpoint && store.supportsNonPersistingProjections !== true) {
        throw Object.assign(new Error('Non-persisting dashboard projection reads are unavailable.'), { statusCode: 503 });
      }
      return projectionFor(store, { persistCheckpoint, now: projectionNow });
    } catch (error) {
      projectionState = 'unavailable';
      throw error;
    }
  };
  const rebuildDashboardProjection = (projections = readCurrentProjections(), observedAt = projections.generatedAt ?? now()) => {
    try {
      const aiVisibility = buildAiVisibilityProjection(
        projections,
        visibilityPortfolio,
        visibilityScheduleActivation,
      );
      const payload = projectionProvider({
        aiVisibilityProjects: aiVisibility.aiVisibility.projects,
        now: observedAt,
      });
      projectionCache = { payload };
      projectionState = 'available';
      return payload;
    } catch (error) {
      projectionState = 'unavailable';
      throw error;
    }
  };
  const cachedDashboardProjection = (projections, observedAt = projections.generatedAt ?? now()) => {
    // Evidence is file/provider-backed and may be updated by sibling collectors.
    // Rebuild on every owner read so a completed run is visible even when no client
    // happened to poll its run receipt to completion.
    return rebuildDashboardProjection(projections, observedAt);
  };
  const readinessPayload = (projections, observedAt = projections.generatedAt ?? now()) => {
    let clarity = {};
    try {
      const registry = clarityRegistryProvider();
      clarity = Object.fromEntries(projections.projects.map((project) => [project.id, readClarityProjection(store, project.id, registry)]));
    } catch { /* Missing Clarity configuration must not hide independent evidence. */ }
    const dashboard = cachedDashboardProjection(projections, observedAt);
    const currentEvidence = readinessObservations(projections.projects, dashboard, clarity);
    const readiness = buildReadinessProjection({ ...projections, uiCoverage: readUiLibraryCoverage(), coverageProvider: uiLibraryCoverage, generatedAt: observedAt, observations: [...currentEvidence, ...readinessObservationProvider(projections.projects)] });
    return dashboard.fleetCatalogRevision
      ? { ...readiness, fleetCatalogRevision: dashboard.fleetCatalogRevision }
      : readiness;
  };
  const handleLocalMcpReadInternal = (url, method, request, response) => {
    if (!localMcpEnabled) return json(response, 404, { error: 'route not found' });
    // This route is kept inside the pre-projection metric-run dispatch. Older
    // backends return 404 here before their ordinary reads can write checkpoints.
    if (!loopbackHostAllowed(request) || !loopbackPeerAllowed(request)) return json(response, 403, { error: 'Unknown dashboard host' });
    if (method !== 'GET') return json(response, 405, { error: 'method not allowed' });
    if (store.supportsNonPersistingProjections !== true) return json(response, 503, { error: 'non-persisting projection reads are unavailable' });
    const args = localMcpArgs(url);
    const at = now();
    let data;
    if (args.tool === 'list_project_readiness' || args.tool === 'get_project_readiness') {
      const projections = readCurrentProjections({ persistCheckpoint: false, now: at });
      data=mcpReadinessResult(readinessPayload(projections,at),args);
    } else if (args.tool === 'list_project_collections') {
      data=mcpCollectionsResult(projectCollectionsProvider(),args);
    } else {
      const projections = readCurrentProjections({ persistCheckpoint: false, now: at });
      const projection = cachedDashboardProjection(projections, at);
      const receipt = readRefreshReceipt(store, 'drank');
      data=mcpDomainResult(outcomeProjection(projection,'domains',{receipt,now:at}),receipt,args,at);

    }
    response.setHeader('x-site-health-local-mcp-contract', 'site-health.local-mcp.v1');
    response.setHeader('x-site-health-projection-persistence', 'disabled');
    return json(response, 200, data);
  };
  const handleLocalMcpRead = (url, method, request, response) => {
    try { return handleLocalMcpReadInternal(url, method, request, response); }
    catch (error) {
      const status = error?.statusCode === 400 ? 400 : error?.statusCode === 503 ? 503 : 500;
      const message = status === 400 ? error.message
        : status === 503 ? 'non-persisting projection reads are unavailable'
          : 'Local Site Health MCP read failed.';
      return json(response, status, { error: message });
    }
  };
  if (prewarmProjection) {
    try { rebuildDashboardProjection(); }
    catch (error) { projectionState = 'unavailable'; console.error(`Dashboard projection prewarm unavailable: ${error.message}`); }
  }
  const handleEarlyRoutes = (url, method, response, request, verifiedPrincipal) => {
    if (method === 'GET' && url.pathname === '/health') {
      return json(response, 200, {
        ok: true, service: 'site-health-backend', ownerRuntime: 'app-health-fleet-owner',
        database: 'available', projection: projectionState, brandEvidence: 'native-v2',
      });
    }
    const metricRunMatch = url.pathname.match(/^\/v1\/metric-runs\/([^/]+)$/);
    if (metricRunMatch && decodeURIComponent(metricRunMatch[1]) === LOCAL_MCP_ROUTE_ID) {
      return handleLocalMcpRead(url, method, request, response);
    }
    if (method === 'GET' && metricRunMatch) {
      const run = resolvedMetricRunController.get(decodeURIComponent(metricRunMatch[1]));
      if (run && run.state !== 'running' && !completedMetricRuns.has(run.runId)) {
        completedMetricRuns.add(run.runId);
        projectionCache = null;
      }
      return run
        ? json(response, 200, run)
        : json(response, 404, { error: 'metric run not found' });
    }
    return false;
  };
  const handleProjectionReadRoutes = async (url, projections, response) => {
    if (url.pathname === '/v1/ui-library') {
      const siteHealth = await readUiPages();
      if(url.searchParams.get('summary')==='1')return json(response,200,{siteHealth:siteHealth?{total:siteHealth.total,current:siteHealth.current,stale:siteHealth.stale}:null});
      const snapshot = readUiLibraryCoverage();
      return json(response, 200, { siteHealth, projects: projections.projects.flatMap(project => {
        const coverage = uiLibraryCoverage(snapshot, project.id);
        return coverage ? [{ id: project.id, name: project.name, coverage }] : [];
      }) });
    }
    if (url.pathname === '/v1/readiness') {
      if (registryIdentity) response.setHeader('x-app-health-fleet-registry', registryIdentity);
      return json(response, 200, readinessPayload(projections));
    }
    if (url.pathname === '/v1/projects') return json(response, 200, projections.projects);
    if (url.pathname === '/v1/project-collections') return json(response, 200, projectCollectionsProvider());
    const clarityMatch = url.pathname.match(/^\/v1\/projects\/([^/]+)\/clarity$/);
    if (clarityMatch) {
      const projectId = decodeURIComponent(clarityMatch[1]);
      if (!projections.projects.some((project) => project.id === projectId)) {
        return json(response, 404, { error: 'project not found' });
      }
      return json(response, 200, readClarityProjection(
        store,
        projectId,
        clarityRegistryProvider(),
      ));
    }
    if (url.pathname === '/v1/capabilities') {
      return json(response, 200, buildCapabilityProjection({ now: now(), store }));
    }
    if (url.pathname === '/v1/evidence-status') {
      const payload = cachedDashboardProjection(projections);
      const sources = Object.fromEntries(Object.entries(OUTCOME_SOURCES).map(([family, source]) => [
        source,
        buildEvidenceEnvelope({
          family: source,
          rows: outcomeProjection(payload, family, { now: now() }).rows,
          receipt: readRefreshReceipt(store, source),
          now: now(),
        }),
      ]));
      return json(response, 200, {
        schemaVersion: 'site-health.evidence-status.v1',
        generatedAt: now(),
        sources,
        campaigns: readCampaignReconciliation(store),
        capabilities: buildCapabilityProjection({ now: now(), store }).sources,
      });
    }
    if (url.pathname === '/v1/spend') return json(response, 200, readSpendSnapshot(store));
    const outcomeMatch = url.pathname.match(
      /^\/v1\/outcomes\/(domains|search|seo-audit|geo-awareness|ai-awareness|performance)$/,
    );
    if (outcomeMatch) {
      const family = outcomeMatch[1];
      const source = OUTCOME_SOURCES[family];
      const observedAt = projections.generatedAt ?? now();
      return json(
        response,
        200,
        outcomeProjection(cachedDashboardProjection(projections, observedAt), family, {
          receipt: readRefreshReceipt(store, source),
          now: observedAt,
        }),
      );
    }
    return false;
  };
  const handleMetricRunMutations = async (url, method, request, response) => {
    if (method === 'POST' && url.pathname === '/v1/prefill') {
      if (!prefillEvidence) return json(response, 503, { error: 'dashboard prefill is unavailable' });
      return json(response, 202, prefillEvidence({ force: true }));
    }
    if (method === 'POST' && url.pathname === '/v1/metric-runs') {
      const body = await readBody(request);
      return json(response, 202, resolvedMetricRunController.start({
        family: String(body.family ?? ''),
        projectId: String(body.projectId ?? ''),
        scope: String(body.scope ?? 'project'),
      }));
    }
    return false;
  };
  const handleProjectionMutations = async (url, method, response) => {
    if (method === 'POST' && url.pathname === '/v1/projections/rebuild') {
      const rebuilt = readCurrentProjections();
      rebuildDashboardProjection(rebuilt);
      return json(response, 200, rebuilt);
    }
    return false;
  };
  return async function dashboardHandler(request, response) {
    try {
      const url = new URL(request.url, 'http://dashboard.local');
      const method = request.method ?? 'GET';
      const verifiedPrincipal = requestAuthorizer ? await requestAuthorizer(request) : null;
      if (requestAuthorizer && !verifiedPrincipal) return json(response, 401, { error: 'owner authentication required' });
      if (!verifiedPrincipal && (!loopbackHostAllowed(request) || !loopbackPeerAllowed(request))) {
        return json(response, 403, { error: 'Unknown dashboard host' });
      }
      if (readOnly && method !== 'GET') return json(response, 403, { error: 'The Fleet workspace preview is read-only.' });
      if (handleEarlyRoutes(url, method, response, request, verifiedPrincipal)) return;
      const browserError = method !== 'GET' ? browserMutationError(request, allowedOrigin) : null;
      if (browserError) return json(response, browserError[0], { error: browserError[1] });

      if (url.pathname.startsWith('/v1/seo/app-store/')) {
        if (method !== 'GET' && !verifiedPrincipal && !mutationAuthorized(request, { ownerToken, trustLoopback })) {
          return json(response, 401, { error: 'owner authentication required' });
        }
        if (await appStoreRoutes.handle(url, method, request, response, { json, readBody })) return;
        return json(response, 404, { error: 'route not found' });
      }
      const projections = readCurrentProjections();
      if (method === 'GET' && await handleProjectionReadRoutes(url, projections, response)) return;
      if (method === 'GET' && brandEvidenceRoutes.read(url, store.projects ?? [], response, json)) return;

      if (
        method !== 'GET' && !verifiedPrincipal &&
        !mutationAuthorized(request, {
          ownerToken,
          trustLoopback,
        })
      ) {
        return json(response, 401, { error: 'owner authentication required' });
      }
      const readinessMatch = url.pathname.match(/^\/v1\/readiness\/([^/]+)$/);
      if (method === 'PUT' && readinessMatch) {
        return json(response, 200, saveReadiness(store, decodeURIComponent(readinessMatch[1]), await readBody(request, 28 * 1024), now()));
      }
      if (await handleMetricRunMutations(url, method, request, response)) return;
      if (await handleProjectionMutations(url, method, response)) return;
      if (await brandEvidenceRoutes.mutate(url, method, request, store.projects ?? [], response, { json, readBody })) return;
      return json(response, 404, { error: 'route not found' });
    } catch (error) {
      return json(response, error.statusCode ?? (error.code ? 422 : 500), {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    }
  };
}

export function startDashboardService({
  store,
  host = '127.0.0.1',
  port = 4187,
  ownerToken,
  trustLoopback = false,
  readOnly = false,
  visibilityPortfolio,
  visibilityScheduleActivation,
  projectionProvider,
  prewarmProjection = false,
  metricRunController,
  prefillEvidence,
  projectsProvider,
  projectCollectionsProvider,
  clarityRegistryProvider,
  readinessObservationProvider,
  registryIdentity,
  appStoreStore,
  brandEvidenceStore,
  brandEvidenceEnv,
  brandEvidenceFetch,
} = {}) {
  const server = createServer(
    createDashboardHandler({
      store,
      localMcpEnabled: localMcpBindingAllowed(host),
      ownerToken,
      trustLoopback,
      readOnly,
      registryIdentity,
      ...(visibilityPortfolio ? { visibilityPortfolio } : {}),
      ...(visibilityScheduleActivation ? { visibilityScheduleActivation } : {}),
      ...(projectionProvider ? { projectionProvider } : {}),
      prewarmProjection,
      ...(metricRunController ? { metricRunController } : {}),
      ...(prefillEvidence ? { prefillEvidence } : {}),
      ...(projectsProvider ? { projectsProvider } : {}),
      ...(projectCollectionsProvider ? { projectCollectionsProvider } : {}),
      ...(clarityRegistryProvider ? { clarityRegistryProvider } : {}),
      ...(readinessObservationProvider ? { readinessObservationProvider } : {}),
      ...(appStoreStore ? { appStoreStore } : {}),
      ...(brandEvidenceStore ? { brandEvidenceStore } : {}),
      ...(brandEvidenceEnv ? { brandEvidenceEnv } : {}),
      ...(brandEvidenceFetch ? { brandEvidenceFetch } : {}),
    }),
  );
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
