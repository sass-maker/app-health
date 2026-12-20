import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { handleCatalogPublisher, handleCatalogPublisherOwner } from '../src/catalog-publishers.js';
import type { OperationsSnapshot } from '@app-health/contracts';
import { handleFleetOperations } from '../src/operations.js';
import { readDeviceMcpHealth } from '../src/device-mcp-health.js';
import type { D1DatabaseLike } from '../src/d1-adapter.js';
import type { OwnerIdentity } from '../src/identity.js';

const now = Date.UTC(2026, 11, 20);
const day = 24 * 3_600_000;
const hash = 'c'.repeat(64);
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const token = `ahcp_${'b'.repeat(64)}`;
const verifier = createHash('sha256').update(token).digest('hex');
const env = { FLEET_PRODUCTION_ACCOUNT_USER_ID: 'account', FLEET_PRODUCTION_WORKSPACE_ID: 'fleet' };
const owner: OwnerIdentity = {
  id: 'account',
  label: 'Owner',
  authKind: 'account',
  workspaceRole: 'owner',
  workspaceId: 'fleet',
};
const mf = new Miniflare({
  modules: true,
  script: 'export default {fetch(){return new Response("ok")}}',
  d1Databases: ['DB'],
});
let db: D1DatabaseLike;
const root = 'https://app.example.com/v1/catalog';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const change = (
  enabled: boolean,
  identity = owner,
  origin = 'https://app.example.com',
  clock = now,
) =>
  handleCatalogPublisherOwner(
    new Request(`${root}/publishers/device-mcp-health`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ publisher_id: id, enabled }),
    }),
    db,
    identity,
    clock,
    env,
  );
const status = (clock = now, capable = true) =>
  handleCatalogPublisher(
    new Request(`${root}/publisher`, {
      headers: { ...headers, ...(capable ? { 'x-app-health-device-mcp-health': 'v1' } : {}) },
    }),
    db,
    clock,
    undefined,
    env,
  );
const send = (body: unknown, clock = now, projection = hash, origin?: string) =>
  handleCatalogPublisher(
    new Request(`${root}/publisher/device-mcp-health`, {
      method: 'POST',
      headers: { ...headers, 'if-match': `"${projection}"`, ...(origin ? { origin } : {}) },
      body: JSON.stringify(body),
    }),
    db,
    clock,
    undefined,
    env,
  );
beforeAll(async () => {
  db = await mf.getD1Database('DB');
  for (const sql of [
    'CREATE TABLE workspaces(id TEXT PRIMARY KEY,owner_id TEXT)',
    'CREATE TABLE apps(id TEXT PRIMARY KEY,archived_at INTEGER)',
    'CREATE TABLE workspace_apps(workspace_id TEXT,app_id TEXT)',
    'CREATE TABLE current_workspace_catalog(workspace_id TEXT,catalog_id TEXT,app_id TEXT,kind TEXT,browser_visitors TEXT,server_requests TEXT)',
    'CREATE TABLE catalog_publishers(id TEXT PRIMARY KEY,verifier_hash TEXT,workspace_id TEXT,approved_at INTEGER,revoked_at INTEGER,label TEXT,expires_at INTEGER,last_attempt_at INTEGER,last_success_at INTEGER,last_error TEXT,fleet_metrics_enabled INTEGER)',
    'CREATE TABLE workspace_portfolio_snapshots(workspace_id TEXT,projection_hash TEXT,updated_at INTEGER,projects_json TEXT)',
    await readFile(new URL('../migrations/0051_device_mcp_health.sql', import.meta.url), 'utf8'),
    "INSERT INTO workspaces VALUES ('fleet','account'),('other','elsewhere')",
    "INSERT INTO apps VALUES ('a',NULL),('b',NULL)",
    "INSERT INTO workspace_apps VALUES ('fleet','a'),('fleet','b')",
    "INSERT INTO current_workspace_catalog (workspace_id,catalog_id,app_id,kind) VALUES ('fleet','daddyrad','a','product'),('fleet','codevetter','b','product')",
    `INSERT INTO workspace_portfolio_snapshots VALUES ('fleet','${hash}',${now},'[]')`,
    `INSERT INTO catalog_publishers VALUES ('${id}','${verifier}','fleet',${now - 1},NULL,'Fixture',${now + day},NULL,NULL,NULL,0)`,
  ])
    await db.prepare(sql).run();
});
afterAll(() => mf.dispose());

test('owner grant and private status-only receipts fence consent, membership, time, exact replay and revocation', async () => {
  expect((await change(true, { ...owner, workspaceRole: 'viewer' }))?.status).toBe(403);
  expect((await change(true, { ...owner, id: 'elsewhere' }))?.status).toBe(403);
  expect((await change(true, owner, 'https://evil.example.com'))?.status).toBe(403);
  expect((await change(true, { ...owner, appId: 'a' }))?.status).toBe(403);
  expect((await change(true, { ...owner, workspaceId: 'other' }))?.status).toBe(403);
  expect((await change(true))?.status).toBe(200);
  const grant = (
    (await (await status())?.json()) as {
      device_mcp_health: { consent_epoch: string; last_received_at: null };
    }
  ).device_mcp_health;
  expect(grant.last_received_at).toBeNull();
  expect(await (await status(now, false))?.json()).not.toHaveProperty('device_mcp_health');
  const body = {
    consent_epoch: grant.consent_epoch,
    checked_at: now,
    rows: [
      { project_id: 'daddyrad', status: 'passed' },
      { project_id: 'codevetter', status: 'failed' },
    ],
  };
  expect((await send({ ...body, checked_at: now + 60_001 }))?.status).toBe(400);
  expect((await send({ ...body, checked_at: now - 300_001 }))?.status).toBe(400);
  expect((await send({ ...body, extra: 'private' }))?.status).toBe(400);
  expect((await send({ ...body, rows: [...body.rows, body.rows[0]] }))?.status).toBe(400);
  expect(
    (await send({ ...body, rows: [{ project_id: 'outside', status: 'passed' }] }))?.status,
  ).toBe(400);
  expect((await send(body, now, 'd'.repeat(64)))?.status).toBe(409);
  expect((await send(body, now, hash, 'https://app.example.com'))?.status).toBe(403);
  expect((await send(body))?.status).toBe(200);
  expect((await send({ ...body, rows: body.rows.slice().reverse() }))?.status).toBe(200);
  expect((await send({ ...body, rows: body.rows.slice(1) }))?.status).toBe(409);
  expect((await send({ ...body, checked_at: now + 1 }))?.status).toBe(409);
  expect((await readDeviceMcpHealth(db, 'fleet', 'account'))?.rows).toEqual(
    body.rows.slice().reverse(),
  );
  expect(await readDeviceMcpHealth(db, 'fleet', 'elsewhere')).toBeNull();
  await db.prepare("DELETE FROM workspace_apps WHERE app_id='b'").run();
  expect((await send(body))?.status).toBe(409);
  const next = { ...body, checked_at: now + day, rows: body.rows.slice(0, 1) };
  expect((await send(next, now + day))?.status).toBe(200);
  expect((await readDeviceMcpHealth(db, 'fleet', 'account'))?.rows).toEqual(next.rows);
  expect((await change(false, owner, undefined, now + day))?.status).toBe(200);
  expect(await readDeviceMcpHealth(db, 'fleet', 'account')).toBeNull();
  expect((await send(next, now + day))?.status).toBe(409);
  expect((await change(true, owner, undefined, now + day))?.status).toBe(200);
  const newGrant = (
    (await (await status(now + day))?.json()) as { device_mcp_health: { consent_epoch: string } }
  ).device_mcp_health;
  expect(newGrant.consent_epoch).not.toEqual(grant.consent_epoch);
  expect((await send(next, now + day))?.status).toBe(409);
  expect(await readDeviceMcpHealth(db, 'fleet', 'account')).toBeNull();
  expect((await send({ ...next, consent_epoch: newGrant.consent_epoch }, now + day))?.status).toBe(
    200,
  );
  await db
    .prepare('UPDATE catalog_publishers SET revoked_at=? WHERE id=?')
    .bind(now + day, id)
    .run();
  expect(await readDeviceMcpHealth(db, 'fleet', 'account')).toBeNull();
  expect((await send({ ...next, consent_epoch: newGrant.consent_epoch }, now + day))?.status).toBe(
    401,
  );
});

function remoteOperations(clock: number): OperationsSnapshot {
  const generatedAt = new Date(clock).toISOString();
  const checkedAt = new Date(now).toISOString();
  const projects = [
    { id: 'daddyrad', name: 'DaddyRad', audience: 'internal', kind: 'product' },
    { id: 'codevetter', name: 'CodeVetter', audience: 'internal', kind: 'product' },
  ] as const;
  return {
    schemaVersion: 'operations.v1',
    generatedAt,
    projects: [
      ...projects.map((project) => ({ ...project })),
      { id: 'fleet-social', name: 'Fleet Social', audience: 'internal', kind: 'product' },
    ],
    families: ['mcp-health', 'runtime-telemetry', 'probes', 'usage'].map((id) => ({
      id,
      name: id,
      producer: 'Cloud source',
      collector: 'Monitor',
      connected: true,
      limitations: 'Cloud evidence',
    })),
    feeds: [
      ...projects.map<OperationsSnapshot['feeds'][number]>(({ id, name }) => ({
        id: `mcp:local:${id}`,
        name,
        projectIds: [id],
        producer: 'Fleet MCP',
        collector: 'Monitor',
        familyId: 'mcp-health',
        collectedAt: generatedAt,
        observedAt: null,
        freshness: 'missing',
        health: 'unavailable',
        localQualification: { checkedAt, status: 'passed' },
        localRuntime: { checkedAt, status: 'failed' },
        summary: 'Untrusted device summary',
        limitations: 'Untrusted device limitations',
      })),
      {
        id: 'usage:fleet-social',
        name: 'Fleet Social · automatic usage',
        familyId: 'usage',
        producer: 'fleet-social.aggregate-ledger',
        collector: 'Monitor',
        projectIds: ['fleet-social'],
        collectedAt: generatedAt,
        observedAt: generatedAt,
        freshness: 'missing',
        health: 'unknown',
        qualifiedEmptyUsage: true,
        summary: 'Current workflow ledger contains no retained evidence; usage remains unknown.',
        limitations: 'Current ledger window',
      },
    ],
    observations: [
      ...['device-mcp', 'collector'].map(
        (scope) =>
          ({
            id:
              scope === 'device-mcp' ? 'untrusted-runtime' : 'mcp:local:codevetter:device-runtime',
            feedId: 'mcp:local:codevetter',
            projectId: 'codevetter',
            scope,
            severity: 'warning',
            status: 'open',
            title: 'Untrusted device warning',
            detail: 'Untrusted',
            observedAt: checkedAt,
          }) as const,
      ),
      {
        id: 'usage:fleet-social:finding',
        feedId: 'usage:fleet-social',
        projectId: 'fleet-social',
        scope: 'collector',
        severity: 'info',
        status: 'unknown',
        title: 'Fleet Social: no retained usage evidence in the current ledger window',
        detail: 'Current workflow ledger contains no retained evidence; usage remains unknown.',
        observedAt: generatedAt,
      },
    ],
  };
}

test('Operations attaches only consented D1 runtime to capable clients and degrades independently of upstream device claims', async () => {
  await db.prepare('DELETE FROM workspace_device_mcp_health').run();
  await db.prepare('UPDATE catalog_publishers SET revoked_at=NULL').run();
  await db.prepare("INSERT INTO workspace_apps VALUES ('fleet','b')").run();
  await db.prepare("INSERT INTO apps VALUES ('c',NULL)").run();
  await db.prepare("INSERT INTO workspace_apps VALUES ('fleet','c')").run();
  await db
    .prepare(
      "INSERT INTO current_workspace_catalog (workspace_id,catalog_id,app_id,kind) VALUES ('fleet','fleet-social','c','product')",
    )
    .run();
  const read = async (
    clock = now,
    capability: 'both' | 'aging' | 'device' | 'none' = 'both',
    storage = db,
  ) => {
    const response = await handleFleetOperations(
      new Request('https://app.example.com/v1/workspace/operations', {
        headers: {
          ...(capability === 'both' || capability === 'aging'
            ? { 'x-app-health-operations-aging': 'v1' }
            : {}),
          ...(capability === 'both' || capability === 'device'
            ? { 'x-app-health-device-mcp-health': 'v1' }
            : {}),
        },
      }),
      storage,
      owner,
      {
        ...env,
        FLEET_PRODUCTION_READ: {
          fleetMetricSummary: async () => Response.json({}),
          fleetOperations: async () => Response.json(remoteOperations(clock)),
        },
      },
      { runtime: async () => null, monitoring: async () => null },
      clock,
    );
    expect(response?.status).toBe(200);
    return (await response?.json()) as OperationsSnapshot;
  };
  const expectUnmeasured = (snapshot: OperationsSnapshot) => {
    const localFeeds = snapshot.feeds.filter((feed) => feed.familyId === 'mcp-health');
    expect(localFeeds).toHaveLength(2);
    for (const feed of localFeeds) {
      expect(feed).not.toHaveProperty('localRuntime');
      expect(feed.summary).toContain('runtime unmeasured');
      expect(feed.limitations).toContain('Actual device-local runtime is unmeasured');
    }
    expect(snapshot.observations.filter((row) => row.scope === 'device-mcp')).toEqual([]);
    expect(snapshot.observations.some((row) => row.title === 'Untrusted device warning')).toBe(
      false,
    );
  };
  const capable = await read();
  expectUnmeasured(capable);
  expect(capable.feeds.find((row) => row.id === 'usage:fleet-social')?.qualifiedEmptyUsage).toBe(
    true,
  );
  expect(
    capable.observations.find((row) => row.id === 'usage:fleet-social:finding')?.severity,
  ).toBe('info');
  const legacy = await read(now, 'none');
  expectUnmeasured(legacy);
  expect(legacy.feeds.find((row) => row.id === 'usage:fleet-social')).not.toHaveProperty(
    'qualifiedEmptyUsage',
  );
  expect(legacy.observations.find((row) => row.id === 'usage:fleet-social:finding')).toMatchObject({
    severity: 'warning',
    status: 'open',
  });
  expect((await change(true))?.status).toBe(200);
  expectUnmeasured(await read());
  const grant = (
    (await (await status())?.json()) as { device_mcp_health: { consent_epoch: string } }
  ).device_mcp_health;
  const body = {
    consent_epoch: grant.consent_epoch,
    checked_at: now,
    rows: [{ project_id: 'codevetter', status: 'failed' }],
  };
  expect((await send(body))?.status).toBe(200);
  const failed = await read();
  const codevetter = failed.feeds.find((feed) => feed.id === 'mcp:local:codevetter');
  expect(codevetter).toMatchObject({
    localRuntime: { status: 'failed' },
    summary: expect.stringContaining('owner device check failed'),
    limitations: expect.stringContaining('bounded read-only owner device MCP check failed'),
    localQualification: { status: 'passed' },
  });
  expect(failed.feeds.find((feed) => feed.id === 'mcp:local:daddyrad')).not.toHaveProperty(
    'localRuntime',
  );
  expect(failed.observations.filter((row) => row.scope === 'device-mcp')).toEqual([
    expect.objectContaining({
      id: 'mcp:local:codevetter:device-runtime',
      status: 'open',
      severity: 'warning',
    }),
  ]);
  for (const capability of ['aging', 'device'] as const) {
    const mixed = await read(now, capability);
    expect(mixed.observations.filter((row) => row.scope === 'device-mcp')).toEqual(
      failed.observations.filter((row) => row.scope === 'device-mcp'),
    );
    const usage = mixed.observations.find((row) => row.id === 'usage:fleet-social:finding');
    expect(usage?.severity).toBe(capability === 'aging' ? 'info' : 'warning');
  }
  const noCapability = await read(now, 'none');
  expectUnmeasured(noCapability);
  expect(
    noCapability.observations.find((row) => row.id === 'usage:fleet-social:finding')?.severity,
  ).toBe('warning');
  const unavailable = {
    prepare(query: string) {
      if (query.includes('FROM workspace_device_mcp_health grant'))
        throw Error('temporary storage failure');
      return db.prepare(query);
    },
    batch: db.batch.bind(db),
  };
  expectUnmeasured(await read(now, 'none', unavailable));
  expectUnmeasured(await read(now, 'both', unavailable));
  const aged = await read(now + 37 * 3_600_000);
  expect(aged.feeds.find((feed) => feed.id === codevetter?.id)).toMatchObject({
    localRuntime: { status: 'stale' },
    limitations: expect.stringContaining('Current runtime is unmeasured'),
  });
  expect(aged.observations.some((row) => row.scope === 'device-mcp')).toBe(false);
  const next = {
    ...body,
    checked_at: now + day,
    rows: [{ project_id: 'codevetter', status: 'unverified' }],
  };
  expect((await send(next, now + day))?.status).toBe(200);
  expect((await read(now + day)).feeds.find((feed) => feed.id === codevetter?.id)).toMatchObject({
    localRuntime: { status: 'unverified' },
    limitations: expect.stringContaining('could not verify runtime'),
  });
  expect((await change(false, owner, undefined, now + day))?.status).toBe(200);
  expectUnmeasured(await read(now + day));
  expect((await change(true, owner, undefined, now + day))?.status).toBe(200);
  const newGrant = (
    (await (await status(now + day))?.json()) as { device_mcp_health: { consent_epoch: string } }
  ).device_mcp_health;
  expect(
    (
      await send(
        {
          ...next,
          consent_epoch: newGrant.consent_epoch,
          rows: [{ project_id: 'daddyrad', status: 'passed' }],
        },
        now + day,
      )
    )?.status,
  ).toBe(200);
  expect(
    (await read(now + day)).feeds.find((feed) => feed.id === 'mcp:local:daddyrad'),
  ).toMatchObject({
    localRuntime: { status: 'passed' },
    limitations: expect.stringContaining('bounded read-only owner device MCP check passed'),
  });
  await db
    .prepare('UPDATE catalog_publishers SET revoked_at=? WHERE id=?')
    .bind(now + day, id)
    .run();
  expectUnmeasured(await read(now + day));
});
