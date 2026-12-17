import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultDomainRatingHistoryPath, DOMAIN_RATING_SCHEMA } from '../lib/domain-rating-collector.mjs';
import { buildDashboardProjection } from '../lib/dashboard-projection.mjs';
import { outcomeProjection } from '../lib/dashboard-backend/outcome-projection.mjs';
import { DashboardStore } from '../lib/dashboard-backend/store.mjs';
import { createDashboardHandler } from '../lib/dashboard-backend/service.mjs';
import { refreshMetadataKey } from '../lib/dashboard-backend/evidence-freshness.mjs';

function writeLegacy(root, domains, lastUpdated = undefined) {
  const path = join(root, 'archive/drank/data/fleet-dr.json');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ domains, ...(lastUpdated === undefined ? {} : { lastUpdated }) }));
}

function writeNative(home, domains, extra = {}) {
  const path = defaultDomainRatingHistoryPath({ home });
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schemaVersion: DOMAIN_RATING_SCHEMA,
    provider: 'ahrefs',
    metric: 'domain-rating',
    version: 'dr3',
    updatedAt: '2026-10-27T12:00:00.000Z',
    domains,
    ...extra,
  }));
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'site-health-domain-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, 'fleet/site-health');
  const configRoot = join(repositoryRoot, 'apps/backend/config');
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(join(configRoot, 'projects.json'), JSON.stringify({ projects: [
    { id: 'alpha', domains: ['www.blog.alpha.example'], lifecycle: { status: 'active' }, public: { listing: 'maintained' } },
    { id: 'beta', domains: ['shop.beta.example'], lifecycle: { status: 'active' }, public: { listing: 'maintained' } },
    { id: 'drank', repositories: { localPath: '../archive/drank' }, lifecycle: { status: 'inactive' }, domains: [] },
  ] }));
  return {
    root,
    repositoryRoot,
    input: { repositoryRoot, workspaceRoot: join(root, 'fleet'), home: root, now: '2026-10-27T12:00:00Z' },
  };
}

function localMcpHandler(input, store, now = () => input.now) {
  return createDashboardHandler({
    store,
    now,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    clarityRegistryProvider: () => ({}),
    projectionProvider: ({ now: observedAt }) => buildDashboardProjection({ ...input, now: observedAt }),
  });
}

async function invokeLocalMcp(handler, query) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])));
    },
    end(body) { this.body = body; },
  };
  const tool = query.tool ?? 'list_domain_outcomes';
  const defaults = tool === 'get_project_readiness' ? {} : { limit: '20', offset: '0' };
  const url = `/v1/metric-runs/site-health-local-mcp-v1?${new URLSearchParams({ tool, ...defaults, ...query })}`;
  await handler({ url, method: 'GET', headers: { host: '127.0.0.1:4187' }, socket: { remoteAddress: '127.0.0.1' } }, response);
  return response;
}

async function invokeRoute(handler, url) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
    end(body) { this.body = body; },
  };
  await handler({ url, method: 'GET', headers: { host: '127.0.0.1:4187' }, socket: { remoteAddress: '127.0.0.1' } }, response);
  return response;
}

test('uses native Ahrefs history by root and falls back to legacy only for roots without native history', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, {
    'alpha.example': { history: [{ ts: Date.parse('2026-10-20T00:00:00Z'), dr: 17 }] },
    'beta.example': { history: [{ ts: Date.parse('2026-10-21T00:00:00Z'), dr: 31 }] },
  });
  writeNative(root, {
    'alpha.example': { history: [
      { ts: Date.parse('2026-10-22T00:00:00Z'), dr: 11 },
      { ts: Date.parse('2026-10-27T00:00:00Z'), dr: 0 },
    ] },
  });

  const rows = buildDashboardProjection(input).outcomes.domains;
  const alpha = rows.find((row) => row.domain === 'alpha.example');
  const beta = rows.find((row) => row.domain === 'beta.example');
  assert.equal(alpha.signal.value, 0);
  assert.equal(alpha.provider, 'Ahrefs');
  assert.equal(alpha.provenance, 'provider');
  assert.deepEqual(alpha.signal.series.map((point) => point.value), [11, 0]);
  assert.equal(beta.signal.value, 31);
  assert.equal(beta.provider, 'Drank archive');
  assert.equal(beta.provenance, 'legacy');
  assert.equal(beta.signal.series.length, 1);
});

test('missing HOME retains legacy domain evidence and the other projections', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, {
    'alpha.example': { history: [{ ts: Date.parse('2026-10-20T00:00:00Z'), dr: 17 }] },
  });
  const projection = buildDashboardProjection({ ...input, home: '' });
  assert.equal(projection.outcomes.domains.find((row) => row.domain === 'alpha.example').signal.value, 17);
  assert.ok(Array.isArray(projection.outcomes.search));
  assert.ok(Array.isArray(projection.outcomes.performance));
});

test('empty or invalid native history falls back per domain without blending', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, {
    'alpha.example': { history: [{ ts: Date.parse('2026-10-20T00:00:00Z'), dr: 17 }] },
    'beta.example': { history: [{ ts: Date.parse('2026-10-21T00:00:00Z'), dr: 31 }] },
  });
  writeNative(root, {
    'alpha.example': { history: [] },
    'beta.example': { history: [
      { ts: Date.parse('2026-10-22T00:00:00Z'), dr: null },
      { ts: null, dr: 99 },
    ] },
  });
  const rows = buildDashboardProjection(input).outcomes.domains;
  for (const [domain, rating] of [['alpha.example', 17], ['beta.example', 31]]) {
    const row = rows.find((item) => item.domain === domain);
    assert.equal(row.signal.value, rating);
    assert.equal(row.provider, 'Drank archive');
    assert.equal(row.provenance, 'legacy');
  }
});

test('future-only native history falls back to a valid archive reading', (t) => {
  const { root, input } = fixture(t);
  const now = Date.parse(input.now);
  writeLegacy(root, { 'alpha.example': { history: [{ ts: now - 60_000, dr: 42 }] } });
  writeNative(root, { 'alpha.example': { history: [{ ts: now + 10 * 60_000, dr: 77 }] } });
  const alpha = buildDashboardProjection(input).outcomes.domains.find((row) => row.domain === 'alpha.example');
  assert.equal(alpha.signal.value, 42);
  assert.equal(alpha.provider, 'Drank archive');
  assert.equal(alpha.provenance, 'legacy');
});

test('qualified native history wins before malformed archive fallback is examined', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, { 'alpha.example': { history: [null] } });
  writeNative(root, { 'alpha.example': { history: [{ ts: Date.parse(input.now) - 60_000, dr: 42 }] } });
  const alpha = buildDashboardProjection(input).outcomes.domains.find((row) => row.domain === 'alpha.example');
  assert.equal(alpha.signal.value, 42);
  assert.equal(alpha.provider, 'Ahrefs');
});

test('malformed native JSON falls back to read-only archive data without changing it', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, {
    'alpha.example': { history: [{ ts: Date.parse('2026-10-20T00:00:00Z'), dr: 17 }] },
  });
  const nativePath = defaultDomainRatingHistoryPath({ home: root });
  mkdirSync(join(nativePath, '..'), { recursive: true });
  writeFileSync(nativePath, '{bad json');
  const alpha = buildDashboardProjection(input).outcomes.domains.find((row) => row.domain === 'alpha.example');
  assert.equal(alpha.signal.value, 17);
  assert.equal(alpha.provider, 'Drank archive');
});

test('invalid legacy observations remain unmeasured and an absent archive does not use a stale checkout', (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, {
    'alpha.example': { history: [
      { ts: Date.parse('2026-10-20T00:00:00Z'), dr: null },
      { ts: null, dr: 99 },
    ] },
  });
  for (const rating of [null, '', '  ', false]) {
    writeLegacy(root, {
      'alpha.example': { history: [
        { ts: Date.parse('2026-10-20T00:00:00Z'), dr: rating },
        { ts: null, dr: 99 },
      ] },
    });
    const alpha = buildDashboardProjection(input).outcomes.domains.find((row) => row.domain === 'alpha.example');
    assert.equal(alpha.status, 'not-measured');
    assert.equal(alpha.signal, null);
  }
  rmSync(join(root, 'archive/drank/data/fleet-dr.json'));
  const alpha = buildDashboardProjection(input).outcomes.domains.find((row) => row.domain === 'alpha.example');
  assert.equal(alpha.status, 'not-measured');
  assert.equal(alpha.signal, null);
});

test('legacy archive annotation is scrubbed by the real versioned handler before serialization', async (t) => {
  const { root, input } = fixture(t);
  writeLegacy(root, { 'alpha.example': { history: [] } }, 'private archive annotation');
  const dashboard = buildDashboardProjection(input);
  const raw = dashboard.outcomes.domains.find((row) => row.domain === 'alpha.example');
  assert.equal(raw.status, 'not-measured');
  assert.equal(raw.observedAt, null);
  const ownerOutcome = outcomeProjection(dashboard, 'domains', { now: input.now });
  assert.equal(ownerOutcome.rows.find((row) => row.domain === 'alpha.example').observedAt, null);
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const response = await invokeLocalMcp(localMcpHandler(input, store), { domain: 'alpha.example' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-site-health-local-mcp-contract'], 'site-health.local-mcp.v1');
  assert.equal(response.headers['x-site-health-projection-persistence'], 'disabled');
  assert.equal(response.body.includes('private archive annotation'), false);
  const result = JSON.parse(response.body);
  const alpha = result.items.find((row) => row.domain === 'alpha.example');
  assert.equal(alpha.status, 'not-measured');
  assert.equal(alpha.observedAt, null);
  assert.equal(result.sourceStatus.resultCount, 0);
  assert.equal(result.sourceStatus.state, 'stale');
  assert.equal(store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count, 0);
});

test('ordinary readiness and domain outcomes survive malformed archive metadata without counting it as evidence', async (t) => {
  const { root, input } = fixture(t);
  const now = Date.parse(input.now);
  writeNative(root, { 'alpha.example': { history: [{ ts: now, dr: 42 }] } });
  writeLegacy(root, { 'beta.example': { history: [{ ts: now, dr: 101 }] } }, { toString: null });
  const archives = [
    { value: null, expected: 'not-measured' },
    { value: { domains: null, lastUpdated: { toString: null } }, expected: 'not-measured' },
    { value: { domains: { 'beta.example': null }, lastUpdated: { toString: null } }, expected: 'not-measured' },
    { value: { domains: { 'beta.example': { history: [{ ts: now, dr: 101 }] } }, lastUpdated: { toString: null } }, expected: 'invalid' },
  ];
  for (const { value: archive, expected } of archives) {
    const path = join(root, 'archive/drank/data/fleet-dr.json');
    if (archive === null) writeFileSync(path, 'null');
    else writeFileSync(path, JSON.stringify(archive));
    const projected = buildDashboardProjection(input).outcomes.domains;
    const alpha = projected.find((row) => row.domain === 'alpha.example');
    assert.equal(alpha.signal.value, 42);
    assert.equal(alpha.observedAt, new Date(input.now).toISOString());
    assert.doesNotThrow(() => projected.find((row) => row.domain === 'beta.example'));

    const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
    t.after(() => store.close());
    const handler = localMcpHandler(input, store);
    const readiness = await invokeRoute(handler, '/v1/readiness');
    const outcomes = await invokeRoute(handler, '/v1/outcomes/domains');
    const localMcp = await invokeLocalMcp(handler, { domain: 'alpha.example' });
    assert.equal(readiness.status, 200);
    assert.equal(outcomes.status, 200);
    assert.equal(localMcp.status, 200);
    const payload = JSON.parse(outcomes.body);
    assert.equal(payload.source.resultCount, 1);
    assert.equal(payload.rows.find((row) => row.domain === 'alpha.example').status, 'fresh');
    const invalid = payload.rows.find((row) => row.domain === 'beta.example');
    assert.equal(invalid.status, expected);
    assert.equal(invalid.observedAt, null);
    const mcpPayload = JSON.parse(localMcp.body);
    assert.equal(mcpPayload.items[0].domain, 'alpha.example');
    assert.equal(mcpPayload.items[0].signal.value, 42);
  }
});

test('ordinary Drank outcome uses one projection clock and the shared seven-day freshness boundary', async (t) => {
  const { root, input } = fixture(t);
  const now = Date.parse(input.now);
  for (const [age, expectedStatus] of [[7, 'fresh'], [8, 'stale']]) {
    writeLegacy(root, { 'alpha.example': { history: [{ ts: now - age * 86_400_000, dr: 42 }] } });
    const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
    t.after(() => store.close());
    let clockCalls = 0;
    const handler = localMcpHandler(input, store, () => {
      clockCalls += 1;
      return new Date(now + (clockCalls - 1) * 1000).toISOString();
    });
    const response = await invokeRoute(handler, '/v1/outcomes/domains');
    assert.equal(response.status, 200);
    assert.equal(clockCalls, 1);
    const payload = JSON.parse(response.body);
    const alpha = payload.rows.find((row) => row.domain === 'alpha.example');
    assert.equal(alpha.status, expectedStatus);
    assert.equal(payload.source.state, expectedStatus);
    assert.equal(payload.generatedAt, new Date(input.now).toISOString());
    assert.equal(payload.source.freshUntil, new Date(now - age * 86_400_000 + 7 * 86_400_000).toISOString());
  }
});

test('real versioned MCP handler validates rating, future clock, weekly age, and abandoned refresh evidence', async (t) => {
  const { root, input } = fixture(t);
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = localMcpHandler(input, store);
  const nowMs = Date.parse(input.now);
  const observed = async (history) => {
    writeLegacy(root, { 'alpha.example': { history } });
    const response = await invokeLocalMcp(handler, { domain: 'alpha.example' });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };

  const zero = await observed([{ ts: nowMs, dr: 0 }]);
  assert.equal(zero.items[0].status, 'fresh');
  assert.equal(zero.items[0].signal.value, 0);
  assert.equal(zero.sourceStatus.resultCount, 1);
  assert.equal(zero.sourceStatus.state, 'fresh');

  const invalid = await observed([{ ts: nowMs, dr: 101 }]);
  assert.equal(invalid.items.length, 0);
  assert.equal(invalid.total, 0);
  assert.equal(invalid.sourceStatus.resultCount, 0);
  assert.equal(invalid.sourceStatus.state, 'stale');

  const future = await observed([
    { ts: nowMs - 60_000, dr: 42 },
    { ts: nowMs + 10 * 60_000, dr: 77 },
  ]);
  assert.equal(future.items[0].status, 'fresh');
  assert.equal(future.items[0].signal.value, 42);
  assert.equal(future.items[0].observedAt, new Date(nowMs - 60_000).toISOString());
  assert.equal(future.sourceStatus.resultCount, 1);

  const upperBoundary = await observed([{ ts: nowMs, dr: 100 }]);
  assert.equal(upperBoundary.items[0].status, 'fresh');
  assert.equal(upperBoundary.items[0].signal.value, 100);

  const weeklyBoundary = await observed([{ ts: nowMs - 7 * 86_400_000, dr: 31 }]);
  assert.equal(weeklyBoundary.items[0].status, 'fresh');
  assert.equal(weeklyBoundary.sourceStatus.state, 'fresh');
  const stale = await observed([{ ts: nowMs - 8 * 86_400_000, dr: 31 }]);
  assert.equal(stale.items[0].status, 'stale');
  assert.equal(stale.sourceStatus.state, 'stale');

  store.setMetadata(refreshMetadataKey('drank'), {
    state: 'running',
    lastAttemptAt: new Date(nowMs - 11 * 60 * 60_000).toISOString(),
    lastSuccessAt: null,
    finishedAt: null,
  }, { now: input.now });
  const abandoned = await observed([{ ts: nowMs, dr: 24 }]);
  assert.equal(abandoned.sourceStatus.refreshState, 'failed');
  assert.equal(abandoned.sourceStatus.refreshFailureCode, 'REFRESH_ABANDONED');
  assert.equal(store.getMetadata(refreshMetadataKey('drank')).value.state, 'running');
  assert.equal(store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count, 0);
  store.setMetadata(refreshMetadataKey('drank'), {
    state: 'failed', lastAttemptAt: new Date(nowMs - 11 * 60 * 60_000).toISOString(),
    lastSuccessAt: null, finishedAt: input.now, failure: { code: 'REFRESH_ABANDONED', message: 'private' },
  }, { now: input.now });
  const reconciled = await observed([{ ts: nowMs, dr: 24 }]);
  assert.equal(reconciled.sourceStatus.refreshState, 'failed');
  assert.equal(reconciled.sourceStatus.refreshFailureCode, 'REFRESH_ABANDONED');
  assert.equal(JSON.stringify(reconciled).includes('private'), false);
});

test('versioned domain read captures one response clock for projection and qualification', async (t) => {
  const { root, input } = fixture(t);
  const clock = Date.parse(input.now);
  writeLegacy(root, { 'alpha.example': { history: [{ ts: clock - 60_000, dr: 42 }] } });
  writeNative(root, { 'alpha.example': { history: [{ ts: clock + 5 * 60_000 + 500, dr: 77 }] } });
  let calls = 0;
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const response = await invokeLocalMcp(localMcpHandler(input, store, () => {
    calls += 1;
    return new Date(clock + (calls - 1) * 1000).toISOString();
  }), { tool: 'list_domain_outcomes', domain: 'alpha.example' });
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
  const payload = JSON.parse(response.body);
  assert.equal(payload.generatedAt, new Date(input.now).toISOString());
  assert.equal(payload.items[0].signal.value, 42);
});

test('domain outcomes and readiness share the latest valid sample before history caps', async (t) => {
  const { root, input } = fixture(t);
  const nowMs = Date.parse(input.now);
  const history = [{ ts: nowMs - 86_400_000, dr: 42 }, ...Array.from({ length: 61 }, (_, index) => ({ ts: nowMs - 60_000 + index * 1000, dr: 101 }))];
  writeLegacy(root, { 'alpha.example': { history } });
  const store = new DashboardStore({ databasePath: ':memory:', projects: [
    { id: 'alpha', name: 'Alpha', lifecycle: { status: 'active' }, priority: 'P1', priorityApplicable: true, domains: ['alpha.example'] },
  ] });
  t.after(() => store.close());
  const handler = localMcpHandler(input, store);
  const domains = JSON.parse((await invokeLocalMcp(handler, { domain: 'alpha.example' })).body);
  const readiness = JSON.parse((await invokeRoute(handler, '/v1/readiness')).body);
  assert.equal(domains.items[0].signal.value, 42);
  const domainEvidence = readiness.projects.find((project) => project.id === 'alpha').evidence.find((row) => row.source === 'domains' && row.label.includes('alpha.example'));
  assert.equal(domainEvidence.value, 42);
  assert.equal(domainEvidence.measurement.state, 'current');
});

test('extreme future timestamps cannot abort domain or readiness reads', async (t) => {
  const { root, input } = fixture(t);
  const nowMs = Date.parse(input.now);
  writeLegacy(root, { 'alpha.example': { history: [
    { ts: nowMs - 60_000, dr: 42 }, { ts: 8_640_000_000_000_000, dr: 77 },
  ] } });
  const store = new DashboardStore({ databasePath: ':memory:', projects: [
    { id: 'alpha', name: 'Alpha', lifecycle: { status: 'active' }, priority: 'P1', priorityApplicable: true, domains: ['alpha.example'] },
  ] });
  t.after(() => store.close());
  const handler = localMcpHandler(input, store);
  const domains = JSON.parse((await invokeLocalMcp(handler, { domain: 'alpha.example' })).body);
  const readiness = JSON.parse((await invokeRoute(handler, '/v1/readiness')).body);
  assert.equal(domains.items[0].signal.value, 42);
  assert.equal(readiness.projects.find((project) => project.id === 'alpha').evidence.find((row) => row.source === 'domains').value, 42);
});
