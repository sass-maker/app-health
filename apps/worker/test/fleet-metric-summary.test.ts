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
    'CREATE TABLE workspaces (id TEXT PRIMARY KEY)',
    'CREATE TABLE apps (id TEXT PRIMARY KEY, archived_at INTEGER)',
    'CREATE TABLE workspace_apps (workspace_id TEXT, app_id TEXT)',
    'CREATE TABLE current_workspace_catalog (workspace_id TEXT, catalog_id TEXT, app_id TEXT)',
    'CREATE TABLE catalog_publishers (id TEXT, verifier_hash TEXT, workspace_id TEXT, approved_at INTEGER, revoked_at INTEGER)',
    await readFile(
      new URL('../migrations/0050_catalog_publisher_fleet_metrics.sql', import.meta.url),
      'utf8',
    ),
    'CREATE TABLE workspace_portfolio_snapshots (workspace_id TEXT, projection_hash TEXT)',
    `INSERT INTO workspace_portfolio_snapshots VALUES ('fleet', '${projectionHash}')`,
    "INSERT INTO workspaces VALUES ('fleet'), ('other')",
    "INSERT INTO apps VALUES ('a', NULL), ('b', NULL)",
    "INSERT INTO workspace_apps VALUES ('fleet', 'a'), ('other', 'b')",
    "INSERT INTO current_workspace_catalog VALUES ('fleet', 'one', 'a'), ('other', 'two', 'b')",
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
