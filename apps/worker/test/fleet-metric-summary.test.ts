import { readOperationsSnapshot } from '@app-health/contracts';
import { handleFleetOperations } from '../src/operations.js';
import { URL } from 'node:url';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { handleFleetMetricSummary, writeFleetMetrics } from '../src/fleet-metric-summary.js';
import { handleCatalogPublisher, handleCatalogPublisherOwner } from '../src/catalog-publishers.js';
import type { D1DatabaseLike } from '../src/d1-adapter.js';
import type { OwnerIdentity } from '../src/identity.js';

const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("ok") } }',
  d1Databases: ['DB'],
});
const now = Date.UTC(2026, 11, 17);
const owner: OwnerIdentity = {
  id: 'account',
  label: 'Owner',
  authKind: 'account',
  workspaceRole: 'owner',
  workspaceId: 'fleet',
};
let db: D1DatabaseLike;
const projectionHash = 'c'.repeat(64);

beforeAll(async () => {
  db = await mf.getD1Database('DB');
  const setup = [
    'CREATE TABLE workspaces (id TEXT PRIMARY KEY, owner_id TEXT)',
    'CREATE TABLE apps (id TEXT PRIMARY KEY, archived_at INTEGER)',
    'CREATE TABLE browser_visitor_batch_receipts (workspace_id TEXT, app_id TEXT, environment_id TEXT, batch_id TEXT, PRIMARY KEY(workspace_id,app_id,environment_id,batch_id))',
    'CREATE TABLE workspace_apps (workspace_id TEXT, app_id TEXT)',
    'CREATE TABLE current_workspace_catalog (workspace_id TEXT, catalog_id TEXT, app_id TEXT,kind TEXT,browser_visitors TEXT,server_requests TEXT)',
    'CREATE TABLE catalog_publishers (id TEXT PRIMARY KEY, verifier_hash TEXT, workspace_id TEXT, approved_at INTEGER, revoked_at INTEGER,label TEXT,last_attempt_at INTEGER,last_success_at INTEGER,last_error TEXT)',
    await readFile(
      new URL('../migrations/0050_catalog_publisher_fleet_metrics.sql', import.meta.url),
      'utf8',
    ),
    await readFile(new URL('../migrations/0051_device_mcp_health.sql', import.meta.url), 'utf8'),
    'CREATE TABLE workspace_portfolio_snapshots (workspace_id TEXT, projection_hash TEXT)',
    `INSERT INTO workspace_portfolio_snapshots VALUES ('fleet', '${projectionHash}')`,
    "INSERT INTO workspaces VALUES ('fleet','account'), ('other','other-account')",
    "INSERT INTO apps VALUES ('a', NULL), ('b', NULL)",
    "INSERT INTO workspace_apps VALUES ('fleet', 'a'), ('other', 'b')",
    "INSERT INTO current_workspace_catalog (workspace_id,catalog_id,app_id,kind) VALUES ('fleet', 'one', 'a','product'), ('other', 'two', 'b','product')",
    await readFile(
      new URL('../migrations/0049_fleet_metric_summaries.sql', import.meta.url),
      'utf8',
    ),
  ];
  for (const sql of setup) await db.prepare(sql).run();
});

afterAll(() => mf.dispose());

function snapshot(time: number, catalogId = 'one') {
  return {
    schema_version: 1,
    source: 'fleet-local',
    generated_at: time,
    projects: [
      {
        catalog_id: catalogId,
        observations: [
          {
            metric: 'domain_rating',
            value: 0,
            observed_at: time - 10,
            fresh_until: time + 10,
            state: 'current',
          },
        ],
      },
    ],
  };
}

async function request(
  identity: OwnerIdentity,
  body?: unknown,
  origin = 'https://app.example.com',
) {
  const response = await handleFleetMetricSummary(
    new Request(
      'https://app.example.com/v1/workspace/fleet-metrics',
      body === undefined
        ? {}
        : {
            method: 'PUT',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
    ),
    db,
    identity,
    now,
  );
  if (!response) throw new Error('Fleet metrics route not found');
  return response;
}

test('only the authenticated account owner can access or upload a strict, workspace-scoped snapshot', async () => {
  const other = { ...owner, workspaceId: 'other' };
  expect(await (await request(owner)).json()).toEqual({ snapshot: null });
  expect((await request({ ...owner, workspaceRole: 'viewer' }, snapshot(now))).status).toBe(403);
  expect((await request({ ...owner, authKind: 'api-token' })).status).toBe(403);
  expect((await request({ ...owner, authKind: undefined })).status).toBe(403);
  expect((await request(owner, snapshot(now), 'https://other.example.com')).status).toBe(403);
  expect((await request(owner, { ...snapshot(now), evidence: 'private note' })).status).toBe(400);
  expect((await request(owner, snapshot(now, 'two'))).status).toBe(409);

  expect((await request(owner, snapshot(now))).status).toBe(200);
  expect((await request(owner, snapshot(now))).status).toBe(200);
  expect((await request(owner, snapshot(now - 2))).status).toBe(409);
  const read = await request(owner);
  expect(read.headers.get('cache-control')).toBe('no-store');
  expect(await read.json()).toEqual({ snapshot: snapshot(now) });
  expect(await (await request(other)).json()).toEqual({ snapshot: null });
  expect((await request(other, snapshot(now))).status).toBe(409);

  await db.prepare("UPDATE apps SET archived_at = 1 WHERE id = 'a'").run();
  expect((await request(owner, snapshot(now))).status).toBe(409);
  expect(await (await request(owner)).json()).toEqual({
    snapshot: { ...snapshot(now), projects: [] },
  });
});

test('only a publisher explicitly enabled by this workspace owner can publish aggregates', async () => {
  await db.prepare("UPDATE apps SET archived_at = NULL WHERE id = 'a'").run();
  const token = `ahcp_${'a'.repeat(64)}`;
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const verifier_hash = createHash('sha256').update(token).digest('hex');
  await db
    .prepare(
      'INSERT INTO catalog_publishers (id, verifier_hash, workspace_id, approved_at) VALUES (?, ?, ?, ?)',
    )
    .bind(id, verifier_hash, 'fleet', now - 1)
    .run();
  const root = 'https://app.example.com/v1/catalog';
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const publish = (body: unknown, origin?: string, hash = projectionHash) =>
    handleCatalogPublisher(
      new Request(`${root}/publisher/fleet-metrics`, {
        method: 'POST',
        headers: { ...headers, 'if-match': `"${hash}"`, ...(origin ? { origin } : {}) },
        body: JSON.stringify(body),
      }),
      db,
      now,
    );
  const change = (identity: OwnerIdentity, enabled: boolean) =>
    handleCatalogPublisherOwner(
      new Request(`${root}/publishers/fleet-metrics`, {
        method: 'POST',
        headers: { origin: 'https://app.example.com', 'content-type': 'application/json' },
        body: JSON.stringify({ publisher_id: id, enabled }),
      }),
      db,
      identity,
      now,
    );
  const status = () =>
    handleCatalogPublisher(new Request(`${root}/publisher/fleet-metrics`, { headers }), db, now);
  expect(await (await status())?.json()).toEqual({ publisher_id: id, enabled: false });
  expect((await publish(snapshot(now + 1)))?.status).toBe(403);
  expect((await change({ ...owner, workspaceRole: 'viewer' }, true))?.status).toBe(403);
  expect((await change({ ...owner, workspaceId: 'other' }, true))?.status).toBe(404);
  expect((await change(owner, true))?.status).toBe(200);
  expect(await (await status())?.json()).toEqual({ publisher_id: id, enabled: true });
  expect((await publish(snapshot(now + 1), 'https://app.example.com'))?.status).toBe(403);
  expect((await publish(snapshot(now + 1, 'two')))?.status).toBe(409);
  expect((await publish(snapshot(now + 1), undefined, 'old'))?.status).toBe(400);
  expect((await publish(snapshot(now + 1), undefined, 'd'.repeat(64)))?.status).toBe(409);
  expect((await publish(snapshot(now + 1)))?.status).toBe(200);
  expect((await publish(snapshot(now + 1)))?.status).toBe(200);
  const cloudEnv = {
    FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account',
    FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
  };
  const cloudStatus = await handleCatalogPublisher(
    new Request(`${root}/publisher/fleet-metrics`, { headers }),
    db,
    now,
    undefined,
    cloudEnv,
  );
  expect(await cloudStatus?.json()).toEqual({ publisher_id: id, enabled: false });
  const cloudWrite = await handleCatalogPublisher(
    new Request(`${root}/publisher/fleet-metrics`, {
      method: 'POST',
      headers: { ...headers, 'if-match': `"${projectionHash}"` },
      body: JSON.stringify(snapshot(now + 2)),
    }),
    db,
    now,
    undefined,
    cloudEnv,
  );
  expect(cloudWrite?.status).toBe(409);
  const cloudList = await handleCatalogPublisherOwner(
    new Request(`${root}/publishers`),
    db,
    owner,
    now,
    cloudEnv,
  );
  expect(await cloudList?.json()).toMatchObject({
    publishers: [{ fleet_metrics_enabled: false, fleet_metrics_source: 'fleet-cloud' }],
  });

  expect((await change(owner, false))?.status).toBe(200);
  const revokedDuringUpload = await writeFleetMetrics(
    new Request(`${root}/publisher/fleet-metrics`, {
      method: 'POST',
      body: JSON.stringify(snapshot(now + 2)),
    }),
    db,
    'fleet',
    now,
    { id, verifier_hash, projectionHash },
  );
  expect(revokedDuringUpload.status).toBe(409);
  expect(await (await request(owner)).json()).toEqual({ snapshot: snapshot(now + 1) });
});

test('production Fleet read is exact-account and workspace scoped, readonly and membership fenced', async () => {
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  const cloud = { ...snapshot(now), source: 'fleet-cloud' };
  let calls = 0,
    returned = cloud,
    archiveDuringRead = false,
    ownerDuringRead = false,
    failedRead = false;
  const env = {
    FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account',
    FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
    FLEET_PRODUCTION_READ: {
      fleetMetricSummary: async (ids: string[]) => {
        calls++;
        expect(ids).toEqual(['one']);
        if (archiveDuringRead) await db.prepare("UPDATE apps SET archived_at=1 WHERE id='a'").run();
        if (ownerDuringRead)
          await db.prepare("UPDATE workspaces SET owner_id='different' WHERE id='fleet'").run();
        return failedRead ? new Response(null, { status: 503 }) : Response.json(returned);
      },
    },
  };
  const get = (who: OwnerIdentity = owner, method = 'GET', revision?: string) =>
    handleFleetMetricSummary(
      new Request('https://app.example.com/v1/workspace/fleet-metrics', {
        method,
        headers: revision ? { 'x-app-health-fleet-membership': revision } : {},
      }),
      db,
      who,
      now,
      env,
    );
  const initial = await get();
  expect(await initial?.json()).toEqual({ snapshot: cloud });
  const revision = initial?.headers.get('x-app-health-fleet-membership') ?? '';
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  expect(calls).toBe(1);
  const other = await get({ ...owner, id: 'other-account', workspaceId: 'other' });
  expect(await other?.json()).toEqual({ snapshot: null });
  expect(calls).toBe(1);
  expect((await get({ ...owner, workspaceRole: 'viewer' }))?.status).toBe(403);
  expect((await get(owner, 'PUT'))?.status).toBe(405);
  expect(calls).toBe(1);
  returned = { ...cloud, source: 'fleet-local' };
  expect((await get())?.status).toBe(503);
  returned = { ...cloud, projects: snapshot(now, 'two').projects };
  expect((await get())?.status).toBe(503);
  returned = cloud;
  archiveDuringRead = true;
  expect(await (await get())?.json()).toEqual({ snapshot: { ...cloud, projects: [] } });
  archiveDuringRead = false;
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  ownerDuringRead = true;
  expect((await get())?.status).toBe(403);
  failedRead = true;
  await db.prepare("UPDATE workspaces SET owner_id='account' WHERE id='fleet'").run();
  expect((await get())?.status).toBe(403);
  ownerDuringRead = false;
  await db.prepare("UPDATE workspaces SET owner_id='account' WHERE id='fleet'").run();
  const retained = await get(owner, 'GET', revision);
  expect(retained?.status).toBe(503);
  expect(retained?.headers.get('x-app-health-fleet-membership')).toBe(revision);
  await db.prepare("UPDATE apps SET archived_at=1 WHERE id='a'").run();
  const before = calls;
  expect((await get(owner, 'GET', revision))?.status).toBe(403);
  expect(calls).toBe(before);
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  archiveDuringRead = true;
  expect((await get())?.status).toBe(403);
  archiveDuringRead = false;
  failedRead = false;
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  const forged = await handleFleetMetricSummary(
    new Request('https://app.example.com/v1/workspace/fleet-metrics', {
      method: 'PUT',
      headers: { origin: 'https://app.example.com' },
      body: JSON.stringify(cloud),
    }),
    db,
    owner,
    now,
  );
  expect(forged?.status).toBe(400);
});

test('production Operations includes scoped runtime and latest actual journey receipts, and rejects cross-workspace binding access', async () => {
  const generatedAt = new Date(now).toISOString();
  let calls = 0,
    ownerDuringOperations = false,
    archiveDuringOperations = false,
    failedRead = false;
  const base = {
    schemaVersion: 'operations.v1',
    generatedAt,
    projects: [{ id: 'one', name: 'One', audience: 'public', kind: 'product' }],
    families: ['probes', 'runtime-telemetry', 'collectors', 'browser-errors'].map((id) => ({
      id,
      name: id,
      producer: 'fixture',
      collector: 'fixture',
      connected: false,
      limitations: 'Fixture',
    })),
    feeds: [],
    observations: [],
  };
  const env = {
    FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account',
    FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
    FLEET_PRODUCTION_READ: {
      fleetMetricSummary: async () => Response.json({}),
      fleetOperations: async (projects: unknown) => {
        calls++;
        expect(projects).toEqual([{ id: 'one', kind: 'product' }]);
        if (ownerDuringOperations)
          await db.prepare("UPDATE workspaces SET owner_id='different' WHERE id='fleet'").run();
        if (archiveDuringOperations)
          await db.prepare("UPDATE apps SET archived_at=1 WHERE id='a'").run();
        return failedRead ? new Response(null, { status: 503 }) : Response.json(base);
      },
    },
  };
  const runtime = {
    refreshed_at: now,
    window_end: now,
    window: '24h',
    environments: [
      {
        app_id: 'a',
        app_name: 'One',
        environment_id: 'prod',
        environment_name: 'production',
        analytics: { enabled: true, first_received_at: now - 100, last_received_at: now - 100 },
        endpoints: {
          state: 'connected',
          runtime: 'node',
          first_received_at: now - 100,
          last_received_at: now - 100,
          metrics: {
            request_count: 5,
            error_count: 2,
            error_rate: 0.4,
            p95_ms: 120,
            last_seen: now - 100,
            health_state: 'unhealthy',
          },
        },
      },
      {
        app_id: 'b',
        app_name: 'Hidden',
        environment_id: 'prod',
        environment_name: 'production',
        analytics: { enabled: true, first_received_at: now - 100, last_received_at: now - 100 },
        endpoints: {
          state: 'waiting',
          runtime: null,
          first_received_at: null,
          last_received_at: null,
          metrics: null,
        },
      },
    ],
  };
  const monitoring = {
    schema_version: 1,
    generated_at: now,
    policy_updated_at: now - 1000,
    projects: [
      {
        catalog_id: 'one',
        name: 'One',
        scope: 'public',
        reason: null,
        journeys: ['home'],
        app_id: 'a',
        environment_id: 'prod',
        state: 'failing',
        checks: [
          {
            journey: 'home',
            freshness: 'fresh',
            health: 'failing',
            observations: [
              {
                location: 'fixture',
                last_seen_at: now - 1000,
                interval_seconds: 60,
                freshness: 'fresh',
                health: 'failing',
                failure: 'http',
                total_ms: 100,
              },
              {
                location: 'old',
                last_seen_at: now - 600000,
                interval_seconds: 60,
                freshness: 'stale',
                health: null,
                failure: null,
                total_ms: null,
              },
            ],
          },
        ],
      },
    ],
  };
  const reads = { runtime: async () => runtime, monitoring: async () => monitoring };
  const get = (who = owner, revision?: string) =>
    handleFleetOperations(
      new Request('https://app.example.com/v1/workspace/operations', {
        headers: revision ? { 'x-app-health-fleet-membership': revision } : {},
      }),
      db,
      who,
      env,
      reads,
      now,
    );
  const response = await get();
  expect(response?.status).toBe(200);
  const revision = response?.headers.get('x-app-health-fleet-membership') ?? '';
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  const report = (await response?.json()) as {
    feeds: { id: string; health: string; observedAt: string }[];
  };
  expect(report.feeds.find((feed) => feed.id === 'browser-errors:one')?.health).toBe('unavailable');
  expect(report.feeds.find((feed) => feed.id === 'runtime:a:prod')).toMatchObject({
    health: 'failing',
    observedAt: new Date(now - 100).toISOString(),
  });
  expect(report.feeds.find((feed) => feed.id === 'poller:one:home')).toMatchObject({
    health: 'failing',
    freshness: 'current',
    observedAt: new Date(now - 1000).toISOString(),
  });
  expect(report.feeds.some((feed) => feed.id.includes(':b:'))).toBe(false);
  expect((await get({ ...owner, id: 'other-account', workspaceId: 'other' }))?.status).toBe(403);
  expect(calls).toBe(1);
  for (const sql of [
    'CREATE TABLE environments(id TEXT PRIMARY KEY,app_id TEXT,name TEXT)',
    'CREATE TABLE log_events(app_id TEXT,environment_id TEXT,level TEXT,source TEXT,event TEXT,timestamp INTEGER)',
    await readFile(
      new URL('../migrations/0053_browser_error_scope_time.sql', import.meta.url),
      'utf8',
    ),
    "INSERT INTO environments VALUES ('prod','a','production')",
    `INSERT INTO log_events VALUES ('a','prod','error','browser','client.error',${now - 100})`,
  ])
    await db.prepare(sql).run();
  const populated = readOperationsSnapshot(await (await get())?.json());
  expect(populated.feeds.find((f) => f.id === 'browser-errors:one')).toMatchObject({
    health: 'attention',
    observedAt: new Date(now - 100).toISOString(),
  });
  ownerDuringOperations = true;
  expect((await get())?.status).toBe(403);
  await db.prepare("UPDATE workspaces SET owner_id='account' WHERE id='fleet'").run();
  failedRead = true;
  expect((await get())?.status).toBe(403);
  await db.prepare("UPDATE workspaces SET owner_id='account' WHERE id='fleet'").run();
  ownerDuringOperations = false;
  const retained = await get(owner, revision);
  expect(retained?.status).toBe(503);
  expect(retained?.headers.get('x-app-health-fleet-membership')).toBe(revision);
  await db.prepare("UPDATE apps SET archived_at=1 WHERE id='a'").run();
  const before = calls;
  expect((await get(owner, revision))?.status).toBe(403);
  expect(calls).toBe(before);
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  archiveDuringOperations = true;
  expect((await get())?.status).toBe(403);
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  failedRead = false;
  expect((await get())?.status).toBe(403);
});

test('explicit catalog telemetry exemptions are informational and never hide received evidence or other producers', async () => {
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  await db
    .prepare(
      "UPDATE current_workspace_catalog SET browser_visitors='not_applicable',server_requests='not_applicable' WHERE catalog_id='one'",
    )
    .run();
  const generatedAt = new Date(now).toISOString();
  const base = {
    schemaVersion: 'operations.v1',
    generatedAt,
    projects: [{ id: 'one', name: 'One', audience: 'public', kind: 'product' }],
    families: ['probes', 'runtime-telemetry', 'collectors', 'usage'].map((id) => ({
      id,
      name: id,
      producer: 'fixture',
      collector: 'fixture',
      connected: false,
      limitations: 'Fixture',
    })),
    feeds: [
      {
        id: 'usage:one',
        familyId: 'usage',
        name: 'One · automatic usage',
        projectIds: ['one'],
        producer: 'app-health.browser-report',
        collector: 'fixture',
        collectedAt: generatedAt,
        observedAt: null,
        freshness: 'missing',
        health: 'unknown',
        summary: 'Missing usage',
        limitations: 'Fixture',
      },
    ],
    observations: [
      {
        id: 'usage:one:finding',
        feedId: 'usage:one',
        projectId: 'one',
        scope: 'collector',
        severity: 'warning',
        status: 'open',
        title: 'One: missing usage evidence',
        detail: 'Missing usage',
        observedAt: null,
      },
    ],
  };
  let race: 'browser' | 'server' | null = null;
  let hasEvidence = false;
  let hasInstallation = false;
  let unavailable = false;
  let browserPolicy = true;
  const statements: string[] = [];
  const countedDb = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      return Reflect.get(target, property);
    },
  });
  const get = async (revision?: string) =>
    handleFleetOperations(
      new Request('https://app.example.com/v1/workspace/operations', {
        headers: {
          'x-app-health-operations-usage-policy': 'v1',
          ...(browserPolicy ? { 'x-app-health-operations-browser-policy': 'v1' } : {}),
          ...(revision ? { 'x-app-health-fleet-membership': revision } : {}),
        },
      }),
      countedDb,
      owner,
      {
        FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account',
        FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
        FLEET_PRODUCTION_READ: {
          fleetMetricSummary: async () => Response.json({}),
          fleetOperations: async () => {
            if (race === 'browser')
              await db
                .prepare(
                  "UPDATE current_workspace_catalog SET browser_visitors='applicable' WHERE catalog_id='one'",
                )
                .run();
            if (race === 'server')
              await db
                .prepare(
                  "UPDATE current_workspace_catalog SET server_requests='applicable' WHERE catalog_id='one'",
                )
                .run();
            return unavailable ? new Response(null, { status: 503 }) : Response.json(base);
          },
        },
      },
      {
        runtime: async () => ({
          refreshed_at: now,
          window_end: now,
          window: '24h',
          environments: [
            {
              app_id: 'a',
              app_name: 'One',
              environment_id: 'prod',
              environment_name: 'production',
              analytics: {
                enabled: hasEvidence,
                first_received_at: hasEvidence ? now - 100 : null,
                last_received_at: hasEvidence ? now - 100 : null,
              },
              endpoints: {
                state: hasEvidence ? 'connected' : 'waiting',
                runtime: hasEvidence || hasInstallation ? 'node' : null,
                first_received_at: hasEvidence ? now - 100 : null,
                last_received_at: hasEvidence ? now - 100 : null,
                metrics: hasEvidence
                  ? {
                      request_count: 30,
                      error_count: 10,
                      error_rate: 1 / 3,
                      p95_ms: 2000,
                      last_seen: now - 100,
                      health_state: 'unhealthy',
                    }
                  : null,
              },
            },
          ],
        }),
        monitoring: async () => null,
      },
      now,
    );
  try {
    const result = await get();
    expect(result?.status).toBe(200);
    const originalRevision = result!.headers.get('x-app-health-fleet-membership')!;
    const first = readOperationsSnapshot(await result!.json());
    expect(first.feeds.find((row: { id: string }) => row.id === 'usage:one')).toMatchObject({
      usageNotApplicable: true,
      health: 'unknown',
      observedAt: null,
    });
    expect(
      first.observations.find((row: { feedId: string }) => row.feedId === 'usage:one'),
    ).toMatchObject({
      severity: 'info',
      status: 'unknown',
      title: 'One: browser usage not applicable',
    });
    expect(first.feeds.find((row) => row.id === 'runtime:a:prod')).toMatchObject({
      telemetryNotApplicable: true,
      observedAt: null,
      freshness: 'missing',
      health: 'unknown',
    });
    expect(first.observations.find((row) => row.feedId === 'runtime:a:prod')).toMatchObject({
      severity: 'info',
      status: 'unknown',
    });
    expect(first.feeds.find((row) => row.id === 'analytics:a:prod')?.telemetryNotApplicable).toBe(
      true,
    );
    const checksWithPolicy = statements.splice(0);
    expect(
      checksWithPolicy.filter((sql) => sql.includes('browser_visitor_batch_receipts')),
    ).toHaveLength(1);
    browserPolicy = false;
    const analyticsExempt = async () =>
      readOperationsSnapshot(await (await get())!.json()).feeds.find(
        (row) => row.id === 'analytics:a:prod',
      )?.telemetryNotApplicable;
    expect(await analyticsExempt()).toBeUndefined();
    expect(statements).toHaveLength(checksWithPolicy.length);
    expect(statements.some((sql) => sql.includes('browser_visitor_batch_receipts'))).toBe(false);
    browserPolicy = true;
    await db
      .prepare(
        "INSERT INTO browser_visitor_batch_receipts VALUES ('other','a','prod','1'),('fleet','b','prod','2')",
      )
      .run();
    expect(await analyticsExempt()).toBe(true);
    await db
      .prepare("INSERT INTO browser_visitor_batch_receipts VALUES ('fleet','a','prod','3')")
      .run();
    expect(await analyticsExempt()).toBeUndefined();
    await db.prepare('DELETE FROM browser_visitor_batch_receipts').run();
    hasInstallation = true;
    const installed = readOperationsSnapshot(await (await get())!.json());
    expect(
      installed.feeds.find((row) => row.id === 'runtime:a:prod')?.telemetryNotApplicable,
    ).toBeUndefined();
    hasInstallation = false;
    hasEvidence = true;
    const measured = readOperationsSnapshot(await (await get())!.json());
    expect(measured.feeds.find((row) => row.id === 'runtime:a:prod')).toMatchObject({
      freshness: 'current',
      health: 'failing',
    });
    expect(
      measured.feeds.find((row) => row.id === 'runtime:a:prod')?.telemetryNotApplicable,
    ).toBeUndefined();
    expect(
      measured.feeds.find((row) => row.id === 'analytics:a:prod')?.telemetryNotApplicable,
    ).toBeUndefined();
    hasEvidence = false;
    base.feeds[0].producer = 'owner.workflows';
    const other = readOperationsSnapshot(await (await get())!.json());
    expect(
      other.observations.find((row: { feedId: string }) => row.feedId === 'usage:one')?.severity,
    ).toBe('warning');
    race = 'server';
    expect((await get())?.status).toBe(403);
    race = null;
    unavailable = true;
    expect((await get(originalRevision))?.status).toBe(403);
    unavailable = false;
    const applicable = readOperationsSnapshot(await (await get())!.json());
    expect(
      applicable.feeds.find((row) => row.id === 'runtime:a:prod')?.telemetryNotApplicable,
    ).toBeUndefined();
    race = 'browser';
    expect((await get())?.status).toBe(403);
  } finally {
    await db
      .prepare(
        "UPDATE current_workspace_catalog SET browser_visitors=NULL,server_requests=NULL WHERE catalog_id='one'",
      )
      .run();
  }
});

test('older aging clients receive compatible warning feeds for newly qualified empty producers', async () => {
  await db.prepare("UPDATE apps SET archived_at=NULL WHERE id='a'").run();
  const generatedAt = new Date(now).toISOString();
  try {
    for (const [id, producer] of [
      ['daddyrad', 'daddyrad.native-sessions'],
      ['domain-inbox', 'domain-inbox.owner-workflows'],
    ]) {
      await db
        .prepare("UPDATE current_workspace_catalog SET catalog_id=? WHERE workspace_id='fleet'")
        .bind(id)
        .run();
      const base = {
        schemaVersion: 'operations.v1',
        generatedAt,
        projects: [{ id, name: id, audience: 'internal', kind: 'product' }],
        families: ['usage', 'probes', 'runtime-telemetry', 'collectors'].map((key) => ({
          id: key,
          name: key,
          producer: 'fixture',
          collector: 'fixture',
          connected: false,
          limitations: 'fixture',
        })),
        feeds: [
          {
            id: `usage:${id}`,
            familyId: 'usage',
            name: `${id} · automatic usage`,
            projectIds: [id],
            producer,
            collector: 'fixture',
            collectedAt: generatedAt,
            observedAt: generatedAt,
            freshness: 'missing',
            health: 'unknown',
            summary: 'No retained usage evidence',
            limitations: 'Current window',
            qualifiedEmptyUsage: true,
          },
        ],
        observations: [
          {
            id: `usage:${id}:finding`,
            feedId: `usage:${id}`,
            projectId: id,
            scope: 'collector',
            severity: 'info',
            status: 'unknown',
            title: 'Empty usage evidence',
            detail: 'Unknown',
            observedAt: generatedAt,
          },
        ],
      };
      const get = (capable: boolean, clock: number | (() => number) = now, onRead?: () => void) =>
        handleFleetOperations(
          new Request('https://app.example.com/v1/workspace/operations', {
            headers: {
              'x-app-health-operations-aging': 'v1',
              ...(capable ? { 'x-app-health-operations-usage-policy': 'v1' } : {}),
            },
          }),
          db,
          owner,
          {
            FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account',
            FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
            FLEET_PRODUCTION_READ: {
              fleetMetricSummary: async () => Response.json({}),
              fleetOperations: async () => {
                onRead?.();
                return Response.json(base);
              },
            },
          },
          { runtime: async () => null, monitoring: async () => null },
          clock,
        );
      const legacy = readOperationsSnapshot(await (await get(false))!.json());
      expect(
        legacy.feeds.find((feed) => feed.id === `usage:${id}`)?.qualifiedEmptyUsage,
      ).toBeUndefined();
      expect(legacy.feeds.find((feed) => feed.id === `usage:${id}`)?.limitations).toContain(
        'no numeric usage reading',
      );
      expect(legacy.feeds.find((feed) => feed.id === `usage:${id}`)?.limitations).not.toContain(
        'expired',
      );
      expect(legacy.observations.find((row) => row.feedId === `usage:${id}`)?.severity).toBe(
        'warning',
      );
      const capable = readOperationsSnapshot(await (await get(true))!.json());
      expect(capable.feeds.find((feed) => feed.id === `usage:${id}`)?.qualifiedEmptyUsage).toBe(
        true,
      );
      expect(capable.observations.find((row) => row.feedId === `usage:${id}`)?.severity).toBe(
        'info',
      );
      base.generatedAt = new Date(now - 20_000).toISOString();
      base.feeds[0].observedAt = new Date(now - 86_400_000 - 10_000).toISOString();
      base.observations[0].observedAt = base.feeds[0].observedAt;
      const crossed = readOperationsSnapshot(await (await get(false))!.json());
      expect(crossed.feeds.find((feed) => feed.id === `usage:${id}`)?.limitations).toContain(
        'has expired',
      );
      expect(
        crossed.feeds.find((feed) => feed.id === `usage:${id}`)?.qualifiedEmptyUsage,
      ).toBeUndefined();
      base.feeds[0].observedAt = new Date(now - 86_400_000 + 1000).toISOString();
      base.observations[0].observedAt = base.feeds[0].observedAt;
      let delivered = now;
      const delayed = readOperationsSnapshot(
        await (await get(
          false,
          () => delivered,
          () => {
            delivered += 2000;
          },
        ))!.json(),
      );
      expect(delayed.feeds.find((feed) => feed.id === `usage:${id}`)?.limitations).toContain(
        'has expired',
      );
    }
  } finally {
    await db
      .prepare("UPDATE current_workspace_catalog SET catalog_id='one' WHERE workspace_id='fleet'")
      .run();
  }
});
