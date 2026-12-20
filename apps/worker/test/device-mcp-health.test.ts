import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { handleCatalogPublisher, handleCatalogPublisherOwner } from '../src/catalog-publishers.js';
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
    'CREATE TABLE current_workspace_catalog(workspace_id TEXT,catalog_id TEXT,app_id TEXT)',
    'CREATE TABLE catalog_publishers(id TEXT PRIMARY KEY,verifier_hash TEXT,workspace_id TEXT,approved_at INTEGER,revoked_at INTEGER,label TEXT,expires_at INTEGER,last_attempt_at INTEGER,last_success_at INTEGER,last_error TEXT,fleet_metrics_enabled INTEGER)',
    'CREATE TABLE workspace_portfolio_snapshots(workspace_id TEXT,projection_hash TEXT,updated_at INTEGER,projects_json TEXT)',
    await readFile(new URL('../migrations/0051_device_mcp_health.sql', import.meta.url), 'utf8'),
    "INSERT INTO workspaces VALUES ('fleet','account'),('other','elsewhere')",
    "INSERT INTO apps VALUES ('a',NULL),('b',NULL)",
    "INSERT INTO workspace_apps VALUES ('fleet','a'),('fleet','b')",
    "INSERT INTO current_workspace_catalog VALUES ('fleet','daddyrad','a'),('fleet','codevetter','b')",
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
