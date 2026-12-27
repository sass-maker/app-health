import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { directLoopbackGet, handleRpcMessage, runStdio } from '../scripts/mcp-local.mjs';
import { createDashboardHandler, localMcpBindingAllowed } from '../lib/dashboard-backend/service.mjs';
import { emptyReadinessState } from '../lib/dashboard-backend/readiness-model.mjs';
import { saveReadiness } from '../lib/dashboard-backend/readiness.mjs';
import { DashboardStore } from '../lib/dashboard-backend/store.mjs';

const MCP_ROUTE = '/v1/metric-runs/site-health-local-mcp-v1';

function fixtureFetch(payloadByPath, calls = []) {
  return async (url) => {
    calls.push({ url: String(url), options: { hostname: '127.0.0.1', port: 4187, method: 'GET', agent: false, headers: { accept: 'application/json' } } });
    const payload = payloadByPath[new URL(url).pathname];
    return { status: 200, headers: {
      'x-site-health-local-mcp-contract': 'site-health.local-mcp.v1',
      'x-site-health-projection-persistence': 'disabled',
    }, text: JSON.stringify(payload ?? {}) };
  };
}

async function invokeDashboard(handler, url, host = '127.0.0.1:4187', peer = '127.0.0.1', method = 'GET') {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])));
    },
    end(body) { this.body = body; },
  };
  await handler({ url, method, headers: { host }, socket: { remoteAddress: peer } }, response);
  return response;
}

test('stdio transport performs the MCP handshake and lists read-only tools via the documented launch command', async (t) => {
  const child = spawn('pnpm', ['--silent', 'mcp:local'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let buffered = '';
  const messages = new Map();
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      const response = JSON.parse(line);
      if (waiters.has(response.id)) waiters.get(response.id)(response);
      else messages.set(response.id, response);
      newline = buffered.indexOf('\n');
    }
  });
  const request = (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve) => {
      if (messages.has(id)) resolve(messages.get(id));
      else waiters.set(id, resolve);
    });
  };

  const initialized = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities.tools, { listChanged: false });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await request(2, 'tools/list');
  assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [
    'get_project_readiness', 'list_domain_outcomes', 'list_project_collections', 'list_project_readiness',
  ]);
  assert.ok(listed.result.tools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.equal(buffered, '');
  const exited = once(child, 'exit');
  child.stdin.end();
  await exited;
});

test('project readiness lookup returns allowlisted aggregates over credential-free fixed loopback GET', async () => {
  const calls = [];
  const projectPayload = {
      id: 'anchor', name: 'Anchor', form: 'Native app', platforms: ['macOS'], priority: 'P0',
      priorityApplicable: true, revision: 3, updatedAt: '2026-11-29T12:00:00.000Z',
      scores: {
        product: { effort: { level: 2, status: 'assessed', score: 4, total: 5, verified: 3, notes: 'private note' }, results: { score: 1, total: 4, qualified: 1 } },
        growth: { effort: { level: 1, status: 'unknown', score: 2, total: 5 }, results: { score: 0, total: 4 } },
      },
      measurementCoverage: { current: 3, missing: 1, owner_private: 55 },
      state: { ownerNotes: 'private owner note' }, evidence: [{ path: '/private/owner/path' }], coverageGaps: ['private details'],
  };
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'get_project_readiness', arguments: { project_id: 'anchor' } },
  }, fixtureFetch({ [MCP_ROUTE]: { generatedAt: '2026-11-30T00:00:00.000Z', found: true, project: projectPayload } }, calls));
  const project = response.result.structuredContent.project;
  assert.equal(response.id, 9);
  assert.equal(project.id, 'anchor');
  assert.equal(project.priorityApplicable, true);
  assert.equal(project.scores.product.effort.score, 4);
  assert.deepEqual(project.measurementCoverage, { current: 3, missing: 1 });
  assert.equal('state' in project, false);
  assert.equal('evidence' in project, false);
  assert.equal('coverageGaps' in project, false);
  assert.equal(JSON.stringify(project).includes('private'), false);
  assert.equal(calls.length, 1);
  const callUrl = new URL(calls[0].url);
  assert.equal(callUrl.pathname, MCP_ROUTE);
  assert.equal(callUrl.searchParams.get('tool'), 'get_project_readiness');
  assert.equal(callUrl.searchParams.get('project_id'), 'anchor');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.hostname, '127.0.0.1');
  assert.equal(calls[0].options.port, 4187);
  assert.equal(calls[0].options.agent, false);
  assert.deepEqual(calls[0].options.headers, { accept: 'application/json' });
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
});

test('measurement checklist completion is isolated from private details and other scores', async (t) => {
  const refs = [{ ref: 'private-proof', observedAt: '2026-11-29T00:00:00Z' }];
  const base = { status: 'in-progress', note: 'private-note', evidenceRefs: refs, confidence: 'medium' };
  const cases = [
    ['partial', { ...base, completion: 69 }, 69],
    ['zero', { ...base, status: 'not-started', completion: 0 }, 0],
    ['legacy', { ...base, status: 'verified' }, 100],
    ['exempt', { ...base, status: 'exempt' }, null],
    ['out-of-scope', { ...base, completion: 88 }, null],
    ['missing', null, null],
    ['unfinished', base, null],
  ];
  const projects = cases.map(([id]) => ({ id, name: id, lifecycle: { status: 'active' } }));
  const store = new DashboardStore({ databasePath: ':memory:', projects });
  t.after(() => store.close());
  for (const [id, entry] of cases) {
    const state = emptyReadinessState();
    state.applicability.product = { state: id === 'out-of-scope' ? 'exempt' : 'applicable', reason: 'private-scope' };
    if (entry) state.checklist = { 'product-measurement': entry };
    saveReadiness(store, id, { state, idempotencyKey: 'fixture-' + id, expectedRevision: 0 }, '2026-11-30T00:00:00Z', projects);
  }
  const handler = createDashboardHandler({
    store, visibilityPortfolio: { eligible: [], scheduleIntent: {} }, clarityRegistryProvider: () => ({}),
    projectionProvider: ({ now }) => ({ generatedAt: now, outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] } }),
  });
  const get = async (url) => {
    const response = await invokeDashboard(handler, new URL(url).pathname + new URL(url).search);
    assert.doesNotMatch(response.body, /private-|evidenceRefs|checklist/);
    return { status: response.status, headers: response.headers, text: response.body };
  };
  const call = async (name, args = {}) => (await handleRpcMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }, get)).result.structuredContent;
  const list = await call('list_project_readiness');
  for (const [id, , expected] of cases) {
    const detail = await call('get_project_readiness', { project_id: id });
    assert.equal(detail.project.scores.product.measurementCompletion, expected);
    assert.deepEqual(list.items.find(row => row.id === id), detail.project);
  }
});

test('a compromised upstream cannot pass strings, objects or invalid checklist percentages', async () => {
  for (const measurementCompletion of ['private-text', { note: 'private-text' }, 5.1, -1, 101, false, undefined]) {
    const project = { id: 'anchor', name: 'Anchor', scores: { product: { measurementCompletion } } };
    const result = await handleRpcMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_project_readiness', arguments: { project_id: 'anchor' } },
    }, fixtureFetch({ [MCP_ROUTE]: { found: true, project } }));
    assert.equal(result.result.structuredContent.project.scores.product.measurementCompletion, null);
    assert.doesNotMatch(JSON.stringify(result), /private-text/);
  }
});

test('readiness producer, list, and lookup preserve ranked, exempt, and pending priority applicability', async (t) => {
  const projects = [
    { id: 'rank-three', name: 'Rank Three', lifecycle: { status: 'active' }, priority: 'P3', priorityApplicable: true },
    { id: 'rank-four', name: 'Rank Four', lifecycle: { status: 'active' }, priority: 'P4', priorityApplicable: true },
    { id: 'exempt', name: 'Exempt', lifecycle: { status: 'active' }, priority: null, priorityApplicable: false },
    { id: 'pending', name: 'Pending', lifecycle: { status: 'active' }, priority: null, priorityApplicable: true },
  ];
  const store = new DashboardStore({ databasePath: ':memory:', projects });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store, visibilityPortfolio: { eligible: [], scheduleIntent: {} }, clarityRegistryProvider: () => ({}),
    projectionProvider: ({ now }) => ({ generatedAt: now, outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] } }),
  });
  const get = async (url) => {
    const response = await invokeDashboard(handler, new URL(url).pathname + new URL(url).search);
    return { status: response.status, headers: response.headers, text: response.body };
  };
  const list = await handleRpcMessage({
    jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'list_project_readiness' },
  }, get);
  const observed = list.result.structuredContent.items.map(({ id, priority, priorityApplicable }) => ({ id, priority, priorityApplicable }));
  assert.deepEqual(observed, projects.map(({ id, priority, priorityApplicable }) => ({ id, priority, priorityApplicable })).sort((left, right) => left.id.localeCompare(right.id)));
  for (const expected of projects) {
    const lookup = await handleRpcMessage({
      jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'get_project_readiness', arguments: { project_id: expected.id } },
    }, get);
    assert.equal(lookup.result.structuredContent.project.priority, expected.priority);
    assert.equal(lookup.result.structuredContent.project.priorityApplicable, expected.priorityApplicable);
  }
});

test('domain outcomes omit provenance and bound result rows and history', async () => {
  const payload = {
    family: 'domains', generatedAt: '2026-11-30T00:00:00.000Z',
    sourceStatus: { state: 'fresh', refreshState: 'succeeded', cadence: 'weekly', resultCount: 1, observedAt: '2026-11-30T00:00:00.000Z' },
    total: 1, offset: 0, limit: 1, nextOffset: null,
    items: [{
      domain: 'example.com', provider: 'ahrefs', status: 'fresh', observedAt: '2026-11-30T00:00:00.000Z',
      projects: [{ id: 'anchor', name: 'Anchor' }],
      signal: {
        label: 'Domain Rating', value: 42, observedAt: '2026-11-30T00:00:00.000Z',
        series: Array.from({ length: 20 }, (_, index) => ({
          observedAt: index === 19 ? '2026-11-30T00:00:00Z' : `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00Z`, value: index === 19 ? 42 : index,
        })),
      },
    }],
  };
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_domain_outcomes', arguments: { project_id: 'anchor', limit: 1 } },
  }, fixtureFetch({ [MCP_ROUTE]: payload }));
  const result = response.result.structuredContent;
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].signal.series.length, 12);
  assert.equal(result.items[0].status, 'fresh');
  assert.equal(result.sourceStatus.state, 'fresh');
  assert.equal('provenance' in result.items[0], false);
  assert.equal('provenance' in result, false);
  assert.equal(JSON.stringify(result).includes('/private/path'), false);
  assert.equal(JSON.stringify(result).includes('ownerNote'), false);
});

test('project collections expose only bounded canonical identifiers', async () => {
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'list_project_collections', arguments: { project_id: 'site-health', limit: 3 } },
  }, fixtureFetch({ [MCP_ROUTE]: {
    total: 3, offset: 0, limit: 3, nextOffset: null,
    items: [
      { id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1', projectIds: ['site-health', 'saas-maker'] },
      { id: 'p3', name: 'P3 collection', priority: 'P3', projectIds: ['site-health'] },
      { id: 'p4', name: 'P4 collection', priority: 'P4', projectIds: ['site-health'] },
    ],
  } }));
  assert.deepEqual(response.result.structuredContent.items[0], {
    id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1',
    projectIds: ['site-health', 'saas-maker'],
  });
  assert.deepEqual(response.result.structuredContent.items.slice(1).map(({ priority }) => priority), ['P3', 'P4']);
  assert.equal(JSON.stringify(response.result.structuredContent).includes('/private/path'), false);
});

test('projection dates are normalized and missing measurements stay explicit', async () => {
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'list_domain_outcomes' },
  }, fixtureFetch({ [MCP_ROUTE]: {
    family: 'domains',
    generatedAt: '2026-02-31T00:00:00.000Z',
    sourceStatus: { state: 'stale', refreshState: 'succeeded', resultCount: 0, observedAt: null },
    total: 1, offset: 0, limit: 20, nextOffset: null,
    items: [{ domain: 'archive.example', status: 'not-measured', observedAt: null, signal: { observedAt: null, value: null, series: [] } }],
  } }));
  const result = response.result.structuredContent;
  assert.equal(result.generatedAt, null);
  assert.equal(result.sourceStatus.observedAt, null);
  assert.equal(result.sourceStatus.resultCount, 0);
  assert.equal(result.sourceStatus.state, 'stale');
  assert.equal(result.sourceStatus.refreshState, 'succeeded');
  assert.equal(result.items[0].status, 'not-measured');
  assert.equal(result.items[0].observedAt, null);
  assert.equal(result.items[0].signal.observedAt, null);
  assert.deepEqual(JSON.parse(response.result.content[0].text), result);
});

test('domain contract rejects headline dates that disagree with the final series row', async () => {
  const observedAt = '2026-11-30T12:00:00.000Z';
  const row = { domain: 'alpha.example', status: 'fresh', observedAt, projects: [], signal: {
    value: 42, observedAt, series: [{ value: 42, observedAt: '2026-11-30T12:01:00.000Z' }],
  } };
  const response = await handleRpcMessage({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'list_domain_outcomes', arguments: { limit: 1 } } }, fixtureFetch({ [MCP_ROUTE]: {
    family: 'domains', generatedAt: observedAt, sourceStatus: { state: 'fresh', refreshState: 'succeeded', resultCount: 1, observedAt },
    total: 1, offset: 0, limit: 1, nextOffset: null, items: [row],
  } }));
  assert.equal(response.result.isError, true);
});

test('local MCP pages stop at the advertised accessible offset ceiling', async () => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  try {
    const handler = createDashboardHandler({
      store, localMcpEnabled: true, prewarmProjection: false, visibilityPortfolio:{eligible:[],scheduleIntent:{}},
      projectsProvider: () => [], projectCollectionsProvider: () => Array.from({ length: 10_002 }, (_, i) => ({ id: `collection-${i}`, name: 'Collection', projectIds: [] })),
      projectionProvider: () => ({ generatedAt: '2026-11-30T00:00:00.000Z', outcomes: { domains: [] } }),
    });
    const response = await invokeDashboard(handler, `${MCP_ROUTE}?tool=list_project_collections&limit=50&offset=10000`);
    const payload = JSON.parse(response.body);
    assert.equal(response.status, 200);
    assert.equal(payload.total, 10_002);
    assert.equal(payload.items.length, 1);
    assert.equal(payload.nextOffset, null);
    assert.equal(payload.truncated, true);
  } finally { store.close(); }
});

test('versioned local read failures return generic text without leaking paths', async () => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  try {
    const handler = createDashboardHandler({
      store, localMcpEnabled: true, prewarmProjection: false, visibilityPortfolio:{eligible:[],scheduleIntent:{}},
      projectsProvider: () => [], projectionProvider: () => { throw new Error('failed at /private/owner/path'); },
    });
    const response = await invokeDashboard(handler, `${MCP_ROUTE}?tool=list_domain_outcomes&limit=1&offset=0`);
    assert.equal(response.status, 500);
    assert.equal(response.body, JSON.stringify({ error: 'Local Site Health MCP read failed.' }));
    assert.equal(response.body.includes('/private/owner/path'), false);
  } finally { store.close(); }
});

test('invalid tool arguments are bounded and unknown tool names use JSON-RPC invalid params', async () => {
  const invalid = await handleRpcMessage({
    jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'list_project_readiness', arguments: { '': 1, ['x'.repeat(1200)]: 2 } },
  }, fixtureFetch({}));
  assert.equal(invalid.result.isError, true);
  assert.ok(invalid.result.content[0].text.length < 100);
  const unknown = await handleRpcMessage({
    jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'not_a_tool' },
  });
  assert.equal(unknown.error.code, -32602);
  assert.equal('result' in unknown, false);
});

test('MCP rejects mismatched lookup identity, operation family, ratings, and page metadata', async () => {
  const call = (name, args, payload) => handleRpcMessage({
    jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name, arguments: args },
  }, fixtureFetch({ [MCP_ROUTE]: payload }));
  const mismatchedLookup = await call('get_project_readiness', { project_id: 'alpha' }, {
    found: false, project: { id: 'beta', name: 'Beta' }, generatedAt: '2026-11-30T00:00:00.000Z',
  });
  assert.equal(mismatchedLookup.result.isError, true);
  const row = { domain: 'alpha.example', status: 'fresh', observedAt: '2026-11-30T00:00:00.000Z', projects: [], signal: { value: 42, observedAt: '2026-11-30T00:00:00.000Z', series: [{ value: 42, observedAt: '2026-11-30T00:00:00.000Z' }] } };
  const base = { family: 'domains', total: 1, offset: 0, limit: 1, nextOffset: null, items: [row], sourceStatus: { state: 'fresh', refreshState: 'succeeded', resultCount: 1, observedAt: row.observedAt, refreshLastSuccessAt: null } };
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, family: 'performance' })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, limit: 2 })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, items: [{ ...row, signal: { ...row.signal, value: 101 } }] })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, items: [], nextOffset: 0 })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, sourceStatus: { ...base.sourceStatus, resultCount: -1 } })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, items: [{ ...row, status: 'not-measured' }] })).result.isError, true);
  assert.equal((await call('list_domain_outcomes', { limit: 1 }, { ...base, items: [{ ...row, signal: { ...row.signal, series: [{ value: 101, observedAt: row.observedAt }] } }] })).result.isError, true);
  const listWithCoercedId = await call('list_project_readiness', {}, {
    total: 1, offset: 0, limit: 20, nextOffset: null, items: [{ id: ['alpha'], name: 'Alpha' }],
  });
  assert.equal(listWithCoercedId.result.isError, true);
});

test('bounded filter results retain long-name matches and requested members beyond caps', async (t) => {
  const at = new Date().toISOString();
  const projectIds = [...Array.from({ length: 40 }, (_, index) => `member-${String(index).padStart(2, '0')}`), 'target'];
  const longName = `${'N'.repeat(135)} UniqueSuffix`;
  const store = new DashboardStore({ databasePath: ':memory:', projects: [
    { id: 'target', name: longName, lifecycle: { status: 'active' }, priority: 'P2', priorityApplicable: true },
  ] });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    projectCollectionsProvider: () => [{ id: 'all-projects', name: 'All', projectIds }],
    projectionProvider: () => ({ generatedAt: at, outcomes: { domains: [{
      domain: 'example.com', provider: 'test', status: 'fresh', observedAt: at,
      projects: projectIds.map((id) => ({ projectId: id, name: id === 'target' ? longName : id })),
      signal: { label: 'Domain rating', value: 42, observedAt: at, series: [{ value: 42, observedAt: at }] },
    }] } }),
  });
  const call = (name, args) => handleRpcMessage({
    jsonrpc: '2.0', id: 82, method: 'tools/call', params: { name, arguments: args },
  }, async (url) => {
    const response = await invokeDashboard(handler, new URL(url).pathname + new URL(url).search);
    return { status: response.status, headers: response.headers, text: response.body };
  });
  const readiness = await call('list_project_readiness', { query: 'UniqueSuffix' });
  assert.equal(readiness.result.structuredContent.items[0].id, 'target');
  const collections = await call('list_project_collections', { project_id: 'target' });
  assert.equal(collections.result.structuredContent.items[0].projectIds[0], 'target');
  const domains = await call('list_domain_outcomes', { project_id: 'target' });
  assert.equal(domains.result.structuredContent.items[0].projects[0].id, 'target');
});

test('initialization negotiates only the implemented protocol version', async () => {
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
  const supported = await handleRpcMessage({ jsonrpc: '2.0', id: 19, method: 'initialize', params });
  const unsupported = await handleRpcMessage({ jsonrpc: '2.0', id: 20, method: 'initialize', params: { ...params, protocolVersion: '2099-01-01' } });
  assert.equal(supported.result.protocolVersion, '2025-06-18');
  assert.equal(unsupported.result.protocolVersion, '2025-06-18');
  assert.equal((await handleRpcMessage({ jsonrpc: '2.0', id: null, method: 'ping' })).error.code, -32600);
  assert.equal((await handleRpcMessage({ jsonrpc: '2.0', id: 1.5, method: 'ping' })).error.code, -32600);
  assert.equal((await handleRpcMessage({ jsonrpc: '2.0', id: 21, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).error.code, -32602);
  assert.equal((await handleRpcMessage({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'list_project_readiness', arguments: null } })).error.code, -32602);
});

test('direct transport pins the socket destination even when proxy variables are inherited', async () => {
  const original = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY'].map((key) => [key, process.env[key]]));
  process.env.HTTP_PROXY = 'http://127.0.0.1:49999';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:49999';
  process.env.NODE_USE_ENV_PROXY = '1';
  let options;
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  const request = new EventEmitter();
  request.setTimeout = () => {};
  request.end = () => { queueMicrotask(() => { response.emit('end'); }); };
  request.destroy = (error) => request.emit('error', error);
  try {
    const result = await directLoopbackGet(new URL(`http://127.0.0.1:4187${MCP_ROUTE}?tool=list_project_readiness`), (value, callback) => {
      options = value;
      queueMicrotask(() => callback(response));
      return request;
    });
    assert.equal(result.status, 200);
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 4187);
    assert.equal(options.agent, false);
    assert.equal(options.method, 'GET');
    assert.equal(options.path, `${MCP_ROUTE}?tool=list_project_readiness`);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('direct transport aborts promptly and enforces an overall HTTP deadline', async () => {
  const makeRequest = () => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {};
    request.destroy = (error) => { queueMicrotask(() => request.emit('error', error)); return request; };
    return request;
  };
  const url = new URL(`http://127.0.0.1:4187${MCP_ROUTE}?tool=list_project_readiness`);
  await assert.rejects(directLoopbackGet(url, () => makeRequest(), { timeoutMs: 5 }), /overall deadline/u);
  const controller = new AbortController();
  const cancelled = directLoopbackGet(url, () => makeRequest(), { signal: controller.signal, timeoutMs: 1000 });
  controller.abort();
  await assert.rejects(cancelled, /cancelled/u);
});

test('stdio discards an entire oversized frame and recovers on the next frame', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  const served = runStdio({ input, output, error: errors });
  const embedded = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
  const next = JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' });
  input.end(`${'x'.repeat(1024 * 1024 + 1)}${embedded}\n${next}\n`);
  await served;
  assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line).id), [23]);
});

test('stdio processes bounded concurrent requests while preserving output backpressure and listener cleanup', async () => {
  const input = new PassThrough();
  let writes = 0;
  const output = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      writes += 1;
      setTimeout(callback, writes === 1 ? 40 : 0);
    },
  });
  const baseline = Object.fromEntries(['drain', 'close', 'error'].map((event) => [event, output.listenerCount(event)]));
  let calls = 0;
  const served = runStdio({ input, output, rpc: async (message) => { calls += 1; return { jsonrpc: '2.0', id: message.id, result: {} }; } });
  input.write(Array.from({ length: 24 }, (_, index) => JSON.stringify({ jsonrpc: '2.0', id: index, method: 'ping' })).join('\n') + '\n');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 24);
  input.end();
  await served;
  assert.equal(calls, 24);
  assert.deepEqual(Object.fromEntries(['drain', 'close', 'error'].map((event) => [event, output.listenerCount(event)])), baseline);
});

test('stdio cancellation aborts only the active request and continues the session', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  let started;
  const didStart = new Promise((resolve) => { started = resolve; });
  let aborted = false;
  const served = runStdio({ input, output, rpc: (message, _get, { signal }) => {
    if (message.method === 'slow') return new Promise((resolve) => {
      started();
      signal.addEventListener('abort', () => { aborted = true; resolve(undefined); }, { once: true });
    });
    return handleRpcMessage(message);
  } });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slow' })}\n`);
  await didStart;
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'cancelled' } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await served;
  assert.equal(aborted, true);
  assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line).id), [2]);
});

test('stdio writes parse errors through backpressure before closing at EOF', async () => {
  const input = new PassThrough();
  const messages = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      messages.push(JSON.parse(chunk.toString()));
      setImmediate(callback);
    },
  });
  const served = runStdio({ input, output });
  input.end('bad json\nmore bad json\n');
  await served;
  assert.deepEqual(messages.map((message) => [message.id, message.error.code]), [[null, -32700], [null, -32700]]);
});

test('stdio drops a cancelled response while it is waiting behind stdout backpressure', async () => {
  const input = new PassThrough();
  let releaseFirst;
  const writtenIds = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      writtenIds.push(JSON.parse(String(chunk).trim()).id);
      if (writtenIds.length === 1) releaseFirst = callback;
      else callback();
    },
  });
  let calls = 0;
  const signals = new Map();
  const served = runStdio({ input, output, rpc: async (message, _get, { signal }) => {
    calls += 1;
    signals.set(message.id, signal);
    return { jsonrpc: '2.0', id: message.id, result: {} };
  } });
  input.write([1, 2, 3].map((id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })).join('\n') + '\n');
  const deadline = Date.now() + 1000;
  while (calls < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(calls, 3);
  await new Promise((resolve) => setTimeout(resolve, 5));
  input.write(`${'bad json\n'.repeat(80)}${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
  const cancellationDeadline = Date.now() + 1000;
  while (Date.now() < cancellationDeadline && !signals.get(2)?.aborted) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(signals.get(2)?.aborted, true);
  assert.deepEqual(writtenIds, [1]);
  releaseFirst?.();
  const expectedIds = [1, 3, ...Array(64).fill(null)];
  const deadlineToDrain = Date.now() + 1000;
  while (writtenIds.length < expectedIds.length && Date.now() < deadlineToDrain) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.deepEqual(writtenIds, expectedIds);
  input.end();
  await served;
  assert.deepEqual(writtenIds, expectedIds);
});

test('stdio drains a burst larger than the in-flight limit without ending the session', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  const served = runStdio({ input, output });
  input.write(Array.from({ length: 97 }, (_, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })).join('\n') + '\n');
  const deadline = Date.now() + 1000;
  while (stdout.split('\n').length < 98 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  input.end();
  await served;
  const replies = stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 97);
  assert.ok(replies.every((reply) => reply.result && !reply.error));
  assert.deepEqual(replies.map((reply) => reply.id), Array.from({ length: 97 }, (_, id) => id));
});

test('stdio aborts in-flight RPCs on stdin EOF and handles long ping sessions', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = '';
  let responseCount = 0;
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; responseCount += (chunk.match(/\n/gu) ?? []).length; });
  let started;
  const didStart = new Promise((resolve) => { started = resolve; });
  let aborted = false;
  const served = runStdio({ input, output, rpc: (message, _get, { signal }) => {
    if (message.method === 'slow') return new Promise((resolve) => {
      started();
      signal.addEventListener('abort', () => { aborted = true; resolve(undefined); }, { once: true });
    });
    return { jsonrpc: '2.0', id: message.id, result: {} };
  } });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'slow', method: 'slow' })}\n`);
  await didStart;
  for (let start = 0; start < 600; start += 20) {
    input.write(Array.from({ length: 20 }, (_, index) => JSON.stringify({ jsonrpc: '2.0', id: start + index, method: 'ping' })).join('\n') + '\n');
    const expected = start + 20;
    const deadline = Date.now() + 1000;
    while (responseCount < expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(responseCount, expected);
  }
  input.end();
  await served;
  assert.equal(aborted, true);
  assert.equal(stdout.trim().split('\n').length, 600);
});

test('stdio silently discards oversized frames and continues', async () => {
  const input = new PassThrough();
  let stdout = '';
  const output = new PassThrough();
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  const served = runStdio({ input, output });
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 29, method: 'ping' });
  input.end(`${'x'.repeat(1024 * 1024 + 1)}\n${ping}\n${'y'.repeat(1024 * 1024 + 1)}\n${ping}\n`);
  await served;
  assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line).id), [29, 29]);
});

test('stdio contains delayed stdout EPIPE and removes transport listeners', async () => {
  const input = new PassThrough();
  const output = new Writable({
    highWaterMark: 64 * 1024,
    write(_chunk, _encoding, callback) { setImmediate(() => callback(Object.assign(new Error('pipe closed'), { code: 'EPIPE' }))); },
  });
  output.on('error', () => {});
  const baseline = Object.fromEntries(['close', 'error'].map((event) => [event, output.listenerCount(event)]));
  const served = runStdio({ input, output });
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'ping' })}\n`);
  await served;
  assert.deepEqual(Object.fromEntries(['close', 'error'].map((event) => [event, output.listenerCount(event)])), baseline);
});

test('stdio settles on idle stdout close and finish without treating adapter shutdown as stdin failure', async () => {
  for (const terminal of ['close', 'finish']) {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = runStdio({ input, output });
    if (terminal === 'close') output.destroy(); else output.end();
    await served;
    assert.equal(input.destroyed, true, terminal);
  }
});

test('stdio still propagates a genuine stdin error', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const served = runStdio({ input, output });
  const failure = new Error('stdin failed');
  input.destroy(failure);
  await assert.rejects(served, /stdin failed/u);
});

test('stdio aborts an active RPC and settles when stdout closes', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let aborted = false;
  const served = runStdio({ input, output, rpc: (_message, _get, { signal }) => new Promise((_resolve, reject) => {
    markStarted();
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')); }, { once: true });
  }) });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 34, method: 'tools/call' })}\n`);
  await started;
  output.destroy();
  await served;
  assert.equal(aborted, true);
});

test('all versioned MCP reads advertise the compact contract and leave checkpoints untouched', async (t) => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    clarityRegistryProvider: () => ({}),
    projectCollectionsProvider: () => [],
    projectionProvider: ({ now }) => ({
      generatedAt: now,
      outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] },
    }),
  });
  const read = async (query) => {
    const response = {
      headers: {},
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
      end(body) { this.body = body; },
    };
    await handler({
      url: `${MCP_ROUTE}?${new URLSearchParams(query)}`, method: 'GET', headers: { host: '127.0.0.1:4187' },
      socket: { remoteAddress: '127.0.0.1' },
    }, response);
    return response;
  };
  for (const query of [
    { tool: 'list_project_readiness' },
    { tool: 'get_project_readiness', project_id: 'site-health' },
    { tool: 'list_project_collections' },
    { tool: 'list_domain_outcomes' },
  ]) {
    const response = await read(query);
    assert.equal(response.status, 200, query.tool);
    assert.equal(response.headers['x-site-health-local-mcp-contract'], 'site-health.local-mcp.v1', query.tool);
    assert.equal(response.headers['x-site-health-projection-persistence'], 'disabled', query.tool);
  }
  assert.equal(store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count, 0);
  assert.equal(store.listEvents().length, 0);
});

test('readiness page and exact lookup compact before serialization for a large owner projection', async (t) => {
  const projects = Array.from({ length: 88 }, (_, index) => ({
    id: `project-${String(index).padStart(2, '0')}`,
    name: `${String(index).padStart(2, '0')} ${'N'.repeat(24_000)}`,
    lifecycle: { status: 'active' }, priority: 'P3', priorityApplicable: true, form: 'Web app', platforms: ['web'],
  }));
  const store = new DashboardStore({ databasePath: ':memory:', projects });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    clarityRegistryProvider: () => ({}),
    projectCollectionsProvider: () => [],
    projectionProvider: ({ now }) => ({
      generatedAt: now,
      outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] },
    }),
  });
  const full = await invokeDashboard(handler, '/v1/readiness');
  assert.equal(full.status, 200);
  assert.ok(Buffer.byteLength(full.body) > 2 * 1024 * 1024);
  const checkpointCount = store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count;

  const getUrl = `${MCP_ROUTE}?tool=get_project_readiness&project_id=project-00`;
  const lookup = await invokeDashboard(handler, getUrl);
  assert.equal(lookup.status, 200);
  const exact = JSON.parse(lookup.body);
  assert.equal(exact.project.id, 'project-00');
  assert.equal(exact.project.name.length, 120);
  assert.equal(exact.project.priority, 'P3');
  assert.equal(exact.project.priorityApplicable, true);
  assert.ok(Buffer.byteLength(lookup.body) < 10_000);
  assert.equal('evidence' in exact.project, false);

  const list = await invokeDashboard(handler, `${MCP_ROUTE}?tool=list_project_readiness&limit=1&offset=0`);
  assert.equal(list.status, 200);
  const page = JSON.parse(list.body);
  assert.equal(page.total, 88);
  assert.equal(page.items.length, 1);
  assert.ok(Buffer.byteLength(list.body) < 10_000);
  assert.equal(store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count, checkpointCount);
});

test('domain freshness, observation time, and counts use the same valid measured rows', async (t) => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const at = new Date().toISOString();
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  store.setMetadata('evidence-refresh:drank:portfolio', {
    state: 'succeeded', lastSuccessAt: '2026-02-31T00:00:00.000Z',
  });
  const handler = createDashboardHandler({
    store,
    now: () => at,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    projectionProvider: () => ({ generatedAt: at, outcomes: { domains: [
      { domain: 'archive.example', status: 'not-measured', observedAt: at, projects: [], signal: null },
      { domain: 'future.example', status: 'fresh', observedAt: future, projects: [], signal: { label: 'Domain rating', value: 99, observedAt: future } },
      { domain: 'malformed.example', status: 'fresh', observedAt: '2026-02-31T00:00:00.000Z', projects: [], signal: { label: 'Domain rating', value: 99 } },
      { domain: 'measured.example', status: 'fresh', observedAt: at, projects: [], signal: { label: 'Domain rating', value: 42, observedAt: at } },
    ] } }),
  });
  const invokeTool = async (domain) => handleRpcMessage({
    jsonrpc: '2.0', id: 35, method: 'tools/call', params: { name: 'list_domain_outcomes', arguments: { domain } },
  }, async (url) => {
    const result = await invokeDashboard(handler, new URL(url).pathname + new URL(url).search);
    return { status: result.status, headers: result.headers, text: result.body };
  });
  const archive = await invokeTool('archive.example');
  assert.equal(archive.result.structuredContent.sourceStatus.state, 'stale');
  assert.equal(archive.result.structuredContent.sourceStatus.observedAt, null);
  assert.equal(archive.result.structuredContent.sourceStatus.resultCount, 0);
  assert.equal(archive.result.structuredContent.items[0].status, 'not-measured');
  const futureResult = await invokeTool('future.example');
  assert.equal(futureResult.result.structuredContent.sourceStatus.state, 'stale');
  assert.equal(futureResult.result.structuredContent.sourceStatus.observedAt, null);
  assert.equal(futureResult.result.structuredContent.sourceStatus.resultCount, 0);
  assert.equal(futureResult.result.structuredContent.total, 0);
  const malformed = await invokeTool('malformed.example');
  assert.equal(malformed.result.structuredContent.sourceStatus.state, 'stale');
  assert.equal(malformed.result.structuredContent.sourceStatus.observedAt, null);
  assert.equal(malformed.result.structuredContent.sourceStatus.resultCount, 0);
  assert.equal(malformed.result.structuredContent.total, 0);
  const measured = await invokeTool('measured.example');
  assert.equal(measured.result.structuredContent.sourceStatus.state, 'fresh');
  assert.equal(measured.result.structuredContent.sourceStatus.observedAt, at);
  assert.equal(measured.result.structuredContent.sourceStatus.refreshLastSuccessAt, null);
  assert.equal(measured.result.structuredContent.sourceStatus.resultCount, 1);
});

test('versioned MCP route fails closed if the backend lacks non-persisting projection support', async () => {
  let rebuilds = 0;
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
    end(body) { this.body = body; },
  };
  const handler = createDashboardHandler({
    store: { projects: [], rebuildProjections() { rebuilds += 1; return {}; } },
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
  });
  await handler({ url: `${MCP_ROUTE}?tool=list_project_collections`, method: 'GET', headers: { host: '127.0.0.1:4187' }, socket: { remoteAddress: '127.0.0.1' } }, response);
  assert.equal(response.status, 503);
  assert.equal(rebuilds, 0);
  const remote = await invokeDashboard(handler, `${MCP_ROUTE}?tool=list_project_collections`, 'external.example');
  assert.equal(remote.status, 403);
  assert.equal(rebuilds, 0);
});

test('invalid bounds and ids fail before any route request', async () => {
  const calls = [];
  const fetch = fixtureFetch({}, calls);
  const tooManyRows = await handleRpcMessage({
    jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_project_readiness', arguments: { limit: 51 } },
  }, fetch);
  const invalidId = await handleRpcMessage({
    jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_project_readiness', arguments: { project_id: '../private' } },
  }, fetch);
  assert.equal(tooManyRows.result.isError, true);
  assert.equal(invalidId.result.isError, true);
  assert.equal(calls.length, 0);
});

test('older dashboard backends fail the single versioned read before any projection retry', async () => {
  const calls = [];
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'list_project_readiness' },
  }, async (url) => {
    calls.push(new URL(url).pathname);
    return { status: 404, headers: {}, text: '{"error":"metric run not found"}' };
  });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /Restart Site Health/u);
  assert.deepEqual(calls, [MCP_ROUTE]);
});

test('prototype-named operation queries are rejected as invalid input', async (t) => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = createDashboardHandler({ store, visibilityPortfolio: { eligible: [], scheduleIntent: {} } });
  for (const tool of ['constructor', 'toString', '__proto__', 'unknown']) {
    const response = await invokeDashboard(handler, `${MCP_ROUTE}?tool=${encodeURIComponent(tool)}`);
    assert.equal(response.status, 400, tool);
  }
});

test('local MCP requires both loopback Host and loopback socket peer', async (t) => {
  let projections = 0;
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store, visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    projectionProvider: ({ now }) => { projections += 1; return { generatedAt: now, outcomes: { domains: [] } }; },
  });
  const before = projections;
  const remote = await invokeDashboard(handler, `${MCP_ROUTE}?tool=list_project_readiness`, '127.0.0.1:4187', '192.168.1.20');
  assert.equal(remote.status, 403);
  const remoteMutation = await invokeDashboard(handler, MCP_ROUTE, '127.0.0.1:4187', '192.168.1.20', 'POST');
  assert.equal(remoteMutation.status, 403);
  const localMutation = await invokeDashboard(handler, MCP_ROUTE, '127.0.0.1:4187', '127.0.0.1', 'POST');
  assert.equal(localMutation.status, 405);
  assert.equal(projections, before);
  assert.equal(localMcpBindingAllowed('127.0.0.1'), true);
  assert.equal(localMcpBindingAllowed('127.0.0.2'), true);
  assert.equal(localMcpBindingAllowed('::1'), true);
  assert.equal(localMcpBindingAllowed('0.0.0.0'), false);
  assert.equal(localMcpBindingAllowed('::'), false);
  const publicBoundHandler = createDashboardHandler({
    store, visibilityPortfolio: { eligible: [], scheduleIntent: [] }, localMcpEnabled: localMcpBindingAllowed('0.0.0.0'),
  });
  const disabled = await invokeDashboard(publicBoundHandler, `${MCP_ROUTE}?tool=list_project_readiness`);
  assert.equal(disabled.status, 404);
  const disabledMutation = await invokeDashboard(publicBoundHandler, MCP_ROUTE, '127.0.0.1:4187', '127.0.0.1', 'POST');
  assert.equal(disabledMutation.status, 404);
});

test('legacy non-persisting header no longer changes ordinary readiness response semantics', async (t) => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    projectionProvider: ({ now }) => ({ generatedAt: now, outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] } }),
  });
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
    end(body) { this.body = body; },
  };
  await handler({ url: '/v1/readiness', method: 'GET', headers: { host: '127.0.0.1:4187', 'x-site-health-read-mode': 'non-persisting-v1' }, socket: { remoteAddress: '127.0.0.1' } }, response);
  assert.equal(response.status, 200);
  assert.equal('x-site-health-projection-persistence' in response.headers, false);
});

test('readiness lists cap page size and HTTP response bytes', async () => {
  const projects = Array.from({ length: 75 }, (_, index) => ({ id: `project-${index}`, name: `Project ${index}` }));
  const paged = await handleRpcMessage({
    jsonrpc: '2.0', id: 14, method: 'tools/call',
    params: { name: 'list_project_readiness', arguments: { limit: 3, offset: 4 } },
  }, fixtureFetch({ [MCP_ROUTE]: {
    generatedAt: '2026-11-30T00:00:00.000Z', total: projects.length, offset: 4, limit: 3,
    nextOffset: 7, items: projects.slice(4, 7),
  } }));
  assert.equal(paged.result.structuredContent.total, 75);
  assert.equal(paged.result.structuredContent.items.length, 3);
  assert.equal(paged.result.structuredContent.nextOffset, 7);

  const oversized = await handleRpcMessage({
    jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'list_project_readiness' },
  }, async (url) => ({
    status: 200,
    headers: { 'x-site-health-local-mcp-contract': 'site-health.local-mcp.v1', 'x-site-health-projection-persistence': 'disabled' },
    text: 'x'.repeat(2 * 1024 * 1024 + 1),
  }));
  assert.equal(oversized.result.isError, true);
  assert.match(oversized.result.content[0].text, /2 MiB limit/u);
});

test('oversized padded MCP filters fail the wire schema before the reader',async()=>{
  let calls=0;
  for(const [name,args] of [['list_project_readiness',{query:' '.repeat(101)}],['list_domain_outcomes',{domain:' '.repeat(254)}]]){
    const result=await handleRpcMessage({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},async()=>{calls++;throw new Error('Unexpected reader');});
    assert.equal(result.result.isError,true);
  }
  assert.equal(calls,0);
});
