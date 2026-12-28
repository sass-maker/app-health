import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { expect, it, vi } from 'vitest';
import { handleDailyProductActions } from '../src/daily-product-actions.js';
import type { D1DatabaseLike } from '../src/d1-adapter.js';

it('accepts an immutable count including zero from the pinned job only, with one scoped write', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY,owner_id TEXT);
 CREATE TABLE apps(id TEXT PRIMARY KEY,archived_at INTEGER);
 CREATE TABLE current_workspace_catalog(workspace_id TEXT,app_id TEXT,catalog_id TEXT,lifecycle TEXT);
 INSERT INTO workspaces VALUES ('w','o');
 INSERT INTO apps VALUES ('a',null);
 INSERT INTO current_workspace_catalog VALUES ('w','a','live','active');`);
  sql.exec(
    readFileSync(new URL('../migrations/0054_daily_product_actions.sql', import.meta.url), 'utf8'),
  );
  const prepare = vi.fn((q: string) => ({
    bind: (...args: SQLInputValue[]) => ({
      run: () => ({ success: true, meta: sql.prepare(q).run(...args) }),
    }),
  }));
  sql.exec(
    readFileSync(new URL('../migrations/0055_private_daily_reads.sql', import.meta.url), 'utf8'),
  );
  const dailyProductTotal = vi.fn(async (id: string) =>
    id === 'domain-inbox' ? { date: '2026-12-26', count: 5 } : null,
  );
  const env = {
    FLEET_PRODUCTION_READ: {
      dailyProductTotal,
      fleetMetricSummary: async () => new Response(null),
    },
    DB: { prepare } as unknown as D1DatabaseLike,
    FLEET_PRODUCTION_ACCOUNT_USER_ID: 'o',
    FLEET_PRODUCTION_WORKSPACE_ID: 'w',
  };
  const now = Date.parse('2026-12-27T19:00:00Z');
  const sec = now / 1000;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const url = 'https://health.sassmaker.com/v1/fleet/daily-actions';
  const claims = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: url,
    iat: sec,
    nbf: sec - 1,
    exp: sec + 300,
    sub: 'repo:Significant-Hobbies/live:ref:refs/heads/main',
    repository: 'Significant-Hobbies/live',
    repository_id: '1343107551',
    repository_owner_id: '125749502',
    ref: 'refs/heads/main',
    ref_type: 'branch',
    runner_environment: 'github-hosted',
    event_name: 'schedule',
    workflow_ref: 'Significant-Hobbies/live/.github/workflows/daily-actions.yml@refs/heads/main',
  };
  const value = { date: '2026-12-27', count: 0 };
  const post = async (extra = {}, body: unknown = value) => {
    const jwt = await new SignJWT({ ...claims, ...extra })
      .setProtectedHeader({ alg: 'RS256' })
      .sign(privateKey);
    return (
      await handleDailyProductActions(
        new Request(url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + jwt },
          body: JSON.stringify(body),
        }),
        env,
        now,
      )
    ).status;
  };
  vi.stubGlobal('fetch', async (input: string) => {
    expect(String(input)).toBe(claims.iss + '/.well-known/jwks');
    return Response.json({ keys: [jwk] });
  });
  try {
    expect((await handleDailyProductActions(new Request(url), env)).status).toBe(404);
    expect(
      (await handleDailyProductActions(new Request(url, { method: 'POST' }), env)).status,
    ).toBe(401);
    expect((await handleDailyProductActions(new Request(url, { method: 'POST' }), {})).status).toBe(
      503,
    );
    for (const bad of [
      null,
      [],
      {},
      'wrong',
      { ...value, raw: 'never' },
      { ...value, date: '2026-12-26' },
      ...[-1, 0.1, '0', 1000001].map((count) => ({ ...value, count })),
    ])
      expect(await post({}, bad)).toBe(400);
    for (const bad of [{ aud: 'different' }, { exp: sec - 1 }, { iss: 'other' }])
      expect(await post(bad)).toBe(401);
    for (const bad of [
      { repository_id: '1' },
      { repository: 'other' },
      { repository_owner_id: 'other' },
      { ref: 'other' },
      { ref_type: 'tag' },
      { sub: 'other' },
      { sub: 'repo:Significant-Hobbies@125749502/live@1163586959:ref:refs/heads/main' },
      { workflow_ref: 'other' },
      { job_workflow_ref: 'other' },
      { runner_environment: 'other' },
      { event_name: 'pull_request' },
    ])
      expect(await post(bad)).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
    const utc = {
      repository: 'sass-maker/free-ai',
      repository_id: '1158400711',
      repository_owner_id: '305889503',
      sub: 'repo:sass-maker/free-ai:ref:refs/heads/main',
      workflow_ref: 'sass-maker/free-ai/.github/workflows/daily-actions.yml@refs/heads/main',
    };
    expect(await post(utc)).toBe(400);
    expect(
      await post({ sub: 'repo:Significant-Hobbies@125749502/live@1343107551:ref:refs/heads/main' }),
    ).toBe(204);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await post({ event_name: 'workflow_dispatch' }, { ...value, count: 2 })).toBe(409);
    expect(sql.prepare('SELECT day,total,app_id FROM daily_product_actions').all()).toEqual([
      { day: value.date, total: 0, app_id: 'a' },
    ]);
    sql.exec("INSERT INTO current_workspace_catalog VALUES ('w','a','free-ai','active')");
    expect(await post(utc, { date: '2026-12-26', count: 22 })).toBe(204);
    expect(
      sql.prepare("SELECT day,total FROM daily_product_actions WHERE catalog_id='free-ai'").get(),
    ).toEqual({ day: '2026-12-26', total: 22 });
    const trigger = {
      repository: 'sass-maker/app-health',
      repository_id: '1306418865',
      repository_owner_id: '305889503',
      sub: 'repo:sass-maker/app-health:ref:refs/heads/main',
      workflow_ref: 'sass-maker/app-health/.github/workflows/daily-actions.yml@refs/heads/main',
    };
    sql.exec(
      "INSERT INTO current_workspace_catalog VALUES ('w','a','domain-inbox','active'),('w','a','fleet-social','active')",
    );
    const mail = { product: 'domain-inbox' };
    expect(await post({}, mail)).toBe(400);
    expect(await post(trigger, { ...mail, count: 3 })).toBe(400);
    expect(await post(trigger, { product: 'other' })).toBe(400);
    expect(dailyProductTotal).not.toHaveBeenCalled();
    expect(await post(trigger, mail)).toBe(204);
    expect(await post(trigger, mail)).toBe(400);
    expect(dailyProductTotal).toHaveBeenCalledTimes(1);
    expect(
      sql
        .prepare("SELECT day,total FROM daily_product_actions WHERE catalog_id='domain-inbox'")
        .get(),
    ).toEqual({ day: '2026-12-26', total: 5 });
    expect(await post(trigger, { product: 'fleet-social' })).toBe(400);
    expect(await post(trigger, { product: 'fleet-social' })).toBe(400);
    expect(dailyProductTotal).toHaveBeenCalledTimes(2);
    expect(
      sql.prepare("SELECT total FROM daily_product_actions WHERE catalog_id='fleet-social'").get(),
    ).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    sql.close();
  }
});
