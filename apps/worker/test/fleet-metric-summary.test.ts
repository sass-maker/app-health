import { URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { handleFleetMetricSummary } from '../src/fleet-metric-summary.js';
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

beforeAll(async () => {
  db = await mf.getD1Database('DB');
  const setup = [
    'CREATE TABLE workspaces (id TEXT PRIMARY KEY)',
    'CREATE TABLE apps (id TEXT PRIMARY KEY, archived_at INTEGER)',
    'CREATE TABLE workspace_apps (workspace_id TEXT, app_id TEXT)',
    'CREATE TABLE current_workspace_catalog (workspace_id TEXT, catalog_id TEXT, app_id TEXT)',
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
