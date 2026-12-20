import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { readFleetNativeUsage } from '../src/fleet-native-usage.js';
import type { D1DatabaseLike } from '../src/d1-adapter.js';
const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch(){return new Response("ok")} }',
  d1Databases: ['DB'],
});
const now = Date.UTC(2026, 11, 20, 8);
let db: D1DatabaseLike;
beforeAll(async () => {
  db = await mf.getD1Database('DB');
  for (const statement of [
    'CREATE TABLE workspaces(id TEXT,owner_id TEXT)',
    'CREATE TABLE apps(id TEXT,archived_at INTEGER)',
    'CREATE TABLE workspace_apps(workspace_id TEXT,app_id TEXT)',
    'CREATE TABLE current_workspace_catalog(workspace_id TEXT,catalog_id TEXT,app_id TEXT,lifecycle TEXT,native_sessions TEXT)',
    'CREATE TABLE environments(id TEXT,app_id TEXT,name TEXT)',
    "INSERT INTO workspaces VALUES ('fleet','owner')",
    "INSERT INTO apps VALUES ('dad',NULL),('other',NULL)",
    "INSERT INTO workspace_apps VALUES ('fleet','dad'),('fleet','other')",
    "INSERT INTO current_workspace_catalog VALUES ('fleet','daddyrad','dad','active','applicable'),('fleet','other','other','active','applicable')",
    "INSERT INTO environments VALUES ('dad-prod','dad','production'),('dad-dev','dad','development'),('other-prod','other','production')",
  ])
    await db.prepare(statement).run();
});
afterAll(() => mf.dispose());
const env = () => ({
  DB: db,
  FLEET_PRODUCTION_WORKSPACE_ID: 'fleet',
  FLEET_PRODUCTION_ACCOUNT_USER_ID: 'owner',
});
test('one grouped native session query selects exact approved production identity and 30-day window', async () => {
  const query = vi.fn(async (sql: string) => {
    expect(sql).toContain("index1 = 'fleet'");
    expect(sql).toContain("blob1 IN ('dad')");
    expect(sql).toContain("blob2 IN ('dad-prod')");
    expect(sql).toContain("blob3 = 'native_session'");
    expect(sql).toContain(String(now - 30 * 86400000));
    expect(sql).toContain(String(now));
    return [{ app_id: 'dad', sessions: 3, sample_interval: 1 }];
  });
  expect(await readFleetNativeUsage(env(), query, now)).toMatchObject({
    status: 'available',
    reason: 'measured',
    count: 3,
    unit: 'sessions',
    actionEvents: null,
    sampled: false,
  });
  expect(query).toHaveBeenCalledTimes(1);
});
test('no retained input and sampled, foreign, or unauthorized evidence never become counts', async () => {
  expect(await readFleetNativeUsage(env(), async () => [], now)).toMatchObject({
    status: 'unavailable',
    reason: 'no-retained-evidence',
    count: null,
  });
  expect(
    await readFleetNativeUsage(
      env(),
      async () => [{ app_id: 'dad', sessions: 8, sample_interval: 2 }],
      now,
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'sampled', count: null });
  expect(
    await readFleetNativeUsage(
      env(),
      async () => [{ app_id: 'other', sessions: 7, sample_interval: 1 }],
      now,
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'source-unavailable', count: null });
  const query = vi.fn(async () => []);
  expect(
    await readFleetNativeUsage(
      { ...env(), FLEET_PRODUCTION_ACCOUNT_USER_ID: 'unknown' },
      query,
      now,
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'not-enabled', count: null });
  expect(query).not.toHaveBeenCalled();
});
test('membership or opt in changes during aggregate read fail closed', async () => {
  try {
    const result = await readFleetNativeUsage(
      env(),
      async () => {
        await db
          .prepare(
            "UPDATE current_workspace_catalog SET native_sessions='not_applicable' WHERE catalog_id='daddyrad'",
          )
          .run();
        return [{ app_id: 'dad', sessions: 4, sample_interval: 1 }];
      },
      now,
    );
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
      count: null,
    });
  } finally {
    await db
      .prepare(
        "UPDATE current_workspace_catalog SET native_sessions='applicable' WHERE catalog_id='daddyrad'",
      )
      .run();
  }
});
