import { portfolioFixture } from './portfolio-fixture.js';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { ListAppsResponseV1 } from '@app-health/contracts';
import { D1Capabilities } from '../src/capability-store.js';
import { AppHealthService } from '../src/service.js';
import type { BucketRepository } from '../src/repository.js';
import {
  D1ControlPlane,
  type D1DatabaseLike,
  type D1PreparedStatement,
  type D1RunResult,
} from '../src/d1-adapter.js';

class Statement implements D1PreparedStatement {
  values: unknown[] = [];
  constructor(
    readonly sql: string,
    private readonly db: Database,
  ) {}
  bind(...values: unknown[]): D1PreparedStatement {
    this.values = values;
    return this;
  }
  async first<T>(): Promise<T | null> {
    if (this.db.firstError) throw this.db.firstError;
    return (this.db.firstResults.shift() as T | null | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: (this.db.allResults.shift() as T[] | undefined) ?? [] };
  }
  async run(): Promise<D1RunResult> {
    if (this.db.runError) throw this.db.runError;
    return this.db.runResults.shift() ?? { success: true, meta: { changes: 1 } };
  }
}

class Database implements D1DatabaseLike {
  statements: Statement[] = [];
  firstResults: unknown[] = [];
  allResults: unknown[][] = [];
  runResults: D1RunResult[] = [];
  batchResults: D1RunResult[] | null = null;
  firstError: Error | null = null;
  runError: Error | null = null;
  prepare(sql: string): D1PreparedStatement {
    const statement = new Statement(sql, this);
    this.statements.push(statement);
    return statement;
  }
  async batch(statements: D1PreparedStatement[]) {
    return this.batchResults ?? statements.map(() => ({ success: true, meta: { changes: 1 } }));
  }
}

class SQLiteD1 implements D1DatabaseLike {
  queries: string[] = [];

  constructor(readonly sqlite: DatabaseSync) {}

  prepare(sql: string): D1PreparedStatement {
    this.queries.push(sql);
    const statement = this.sqlite.prepare(sql);
    let values: unknown[] = [];
    return {
      bind(...next: unknown[]) {
        values = next;
        return this;
      },
      async first<T>() {
        return (statement.get(...(values as never[])) as T | undefined) ?? null;
      },
      async all<T>() {
        return { results: statement.all(...(values as never[])) as T[] };
      },
      async run() {
        const result = statement.run(...(values as never[]));
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
  }

  async batch(statements: D1PreparedStatement[]) {
    return Promise.all(statements.map((statement) => statement.run()));
  }
}

describe('D1 control plane', () => {
  it('excludes archived projects from every owner inventory while preserving records', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`CREATE TABLE apps (id TEXT PRIMARY KEY, name TEXT, created_at INTEGER, archived_at INTEGER);
      CREATE TABLE workspace_apps (app_id TEXT, workspace_id TEXT);
      INSERT INTO apps VALUES ('real', 'Real', 1, NULL), ('demo', 'Demo', 2, 100), ('legacy', 'Legacy', 3, NULL), ('canary', 'Canary', 4, 100);
      INSERT INTO workspace_apps VALUES ('real', 'ws'), ('demo', 'ws');`);
    portfolioFixture(sqlite);
    sqlite.exec(
      'INSERT OR IGNORE INTO workspaces SELECT DISTINCT workspace_id FROM workspace_apps',
    );
    const db = new SQLiteD1(sqlite);
    expect((await new D1ControlPlane(db).listApps()).map((app) => app.id)).toEqual([
      'legacy',
      'real',
    ]);
    expect((await new D1ControlPlane(db, 'ws').listApps()).map((app) => app.id)).toEqual(['real']);
    expect((await new D1ControlPlane(db, null).listApps()).map((app) => app.id)).toEqual([
      'legacy',
    ]);
    expect(await new D1ControlPlane(db).getApp('demo')).toBeNull();
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM apps').get()).toMatchObject({ count: 4 });
    sqlite.close();
  });

  it('lists environments for an authorized portfolio in one bounded query', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`CREATE TABLE apps (id TEXT PRIMARY KEY, name TEXT, created_at INTEGER, archived_at INTEGER);
      CREATE TABLE workspace_apps (app_id TEXT, workspace_id TEXT);
      CREATE TABLE environments (id TEXT PRIMARY KEY, app_id TEXT, name TEXT, created_at INTEGER);`);
    for (let index = 0; index < 56; index += 1) {
      const appId = `owned-${String(index).padStart(2, '0')}`;
      sqlite.prepare('INSERT INTO apps VALUES (?, ?, ?, NULL)').run(appId, `App ${index}`, index);
      sqlite.prepare('INSERT INTO workspace_apps VALUES (?, ?)').run(appId, 'workspace');
      sqlite
        .prepare('INSERT INTO environments VALUES (?, ?, ?, ?)')
        .run(`env-${index}`, appId, 'production', index);
    }
    sqlite.prepare('INSERT INTO apps VALUES (?, ?, ?, NULL)').run('unowned', 'Other', 100);
    sqlite
      .prepare('INSERT INTO environments VALUES (?, ?, ?, ?)')
      .run('env-unowned', 'unowned', 'production', 100);

    portfolioFixture(sqlite);
    sqlite.exec(
      'INSERT OR IGNORE INTO workspaces SELECT DISTINCT workspace_id FROM workspace_apps',
    );
    const db = new SQLiteD1(sqlite);
    const controlPlane = new D1ControlPlane(db, 'workspace');
    const buckets: BucketRepository = {
      upsertBucket: async () => {},
      queryBuckets: async () => [],
    };
    const service = new AppHealthService(controlPlane.asRepositories(buckets));

    const listed = ListAppsResponseV1.parse(await service.listApps());

    expect(listed.apps).toHaveLength(56);
    expect(listed.apps.every((entry) => entry.environments.length === 1)).toBe(true);
    expect(listed.apps.some((entry) => entry.app.id === 'unowned')).toBe(false);
    expect(
      listed.apps.flatMap((entry) => entry.environments).some((env) => env.id === 'env-unowned'),
    ).toBe(false);
    // The inventory read folds apps and their environments into a single
    // bounded query (no N+1 per-app environment fetch).
    const envQueries = db.queries.filter((query) => query.includes('environments'));
    expect(envQueries).toHaveLength(1);
    expect(envQueries[0]).toContain('FROM apps');
    expect(envQueries[0]).toContain('LEFT JOIN environments');

    sqlite.close();
  });

  it('creates app, environment, hashed key, and installation state in one batch', async () => {
    const db = new Database();
    const created = await new D1ControlPlane(db).createAppEnvironmentKey('api', 'production', 100);
    expect(db.statements).toHaveLength(4);
    expect(db.statements.map((statement) => statement.sql)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('INSERT INTO apps'),
        expect.stringContaining('INSERT INTO environments'),
        expect.stringContaining('INSERT INTO product_keys'),
        expect.stringContaining('INSERT INTO installation_status'),
      ]),
    );
    expect(created.rawKey).toMatch(/^ahk_/);
    expect(created.record.environment_id).toBeNull();
    expect(created.record.verifier_hash).not.toBe(created.rawKey);
    expect(JSON.stringify(db.statements.map((statement) => statement.values))).not.toContain(
      created.rawKey,
    );
  });

  it('fails the setup operation when any D1 batch statement fails', async () => {
    const db = new Database();
    db.batchResults = [
      { success: true, meta: { changes: 1 } },
      { success: false, meta: { changes: 0 } },
      { success: true, meta: { changes: 1 } },
      { success: true, meta: { changes: 1 } },
    ];
    await expect(
      new D1ControlPlane(db).createAppEnvironmentKey('api', 'production', 100),
    ).rejects.toThrow('D1 setup transaction failed');
  });

  it('verifies only a non-revoked hashed key and never binds the raw key', async () => {
    const db = new Database();
    db.firstResults.push({
      id: 'key-1',
      app_id: 'app-1',
      environment_id: 'env-1',
      verifier_hash: 'stored',
      created_at: 1,
      revoked_at: null,
    });
    const record = await new D1ControlPlane(db).verifyKey('ahk_raw-secret');
    expect(record?.id).toBe('key-1');
    expect(db.statements[0].sql).toContain('revoked_at IS NULL');
    expect(db.statements[0].values[0]).not.toBe('ahk_raw-secret');
  });

  it('creates product keys and resolves one environment name per app', async () => {
    const db = new Database();
    const control = new D1ControlPlane(db);
    const created = await control.createProductKey('app-1', 100);
    expect(created.record.environment_id).toBeNull();
    expect(db.statements[0].sql).toContain('INSERT INTO product_keys');

    db.firstResults.push({
      id: 'env-local',
      app_id: 'app-1',
      name: 'local',
      created_at: 100,
    });
    await expect(control.resolveEnvironment('app-1', 'local', 100)).resolves.toMatchObject({
      id: 'env-local',
      app_id: 'app-1',
      name: 'local',
    });
    expect(db.statements[1].sql).toContain('WHERE NOT EXISTS');
    expect(db.statements[1].sql).toContain('COUNT(*)');
  });

  it('resolves concurrent same-name creates to one SQLite row', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(
      'CREATE TABLE environments (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL)',
    );
    const control = new D1ControlPlane(new SQLiteD1(sqlite));
    const resolved = await Promise.all(
      Array.from({ length: 12 }, () => control.resolveEnvironment('app-1', 'local', 100)),
    );
    expect(new Set(resolved.map((environment) => environment?.id)).size).toBe(1);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM environments').get()).toMatchObject({
      count: 1,
    });
    sqlite.close();
  });

  it('returns null when the SQLite environment cap is already reached', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(
      'CREATE TABLE environments (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL)',
    );
    const max = 20;
    const insert = sqlite.prepare('INSERT INTO environments VALUES (?, ?, ?, ?)');
    for (let index = 0; index < max; index += 1)
      insert.run(`env-${index}`, 'app-1', `env-${index}`, index);
    const resolved = await new D1ControlPlane(new SQLiteD1(sqlite)).resolveEnvironment(
      'app-1',
      'overflow',
      100,
    );
    expect(resolved).toBeNull();
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM environments').get()).toMatchObject({
      count: max,
    });
    sqlite.close();
  });

  it('revokes active keys and propagates D1 write failures', async () => {
    const db = new Database();
    await new D1ControlPlane(db).revokeKey('key-1', 200);
    expect(db.statements[0].sql).toContain('revoked_at IS NULL');
    expect(db.statements[0].values).toEqual([200, 'key-1']);
    expect(db.statements[1].sql).toContain('UPDATE product_keys');

    const failing = new Database();
    failing.runError = new Error('injected D1 failure');
    await expect(new D1ControlPlane(failing).revokeKey('key-1', 200)).rejects.toThrow(
      'injected D1 failure',
    );
  });

  it('reports waiting, revoked, stale, and connected installation states', async () => {
    const now = 2_000_000;
    const cases = [
      [null, 'waiting'],
      [{ runtime: 'node', first_seen: 1, last_seen: 2, has_active_key: 0 }, 'revoked'],
      [{ runtime: 'go', first_seen: 1, last_seen: 1, has_active_key: 1 }, 'stale'],
      [
        { runtime: 'node', first_seen: now - 100, last_seen: now - 10, has_active_key: 1 },
        'connected',
      ],
    ] as const;
    for (const [row, expected] of cases) {
      const db = new Database();
      db.firstResults.push(row);
      await expect(new D1ControlPlane(db).getStatus('app-1', 'env-1', now)).resolves.toMatchObject({
        state: expected,
      });
    }
  });

  it('scopes dedupe claims, forgets failed claims, and bounds cleanup', async () => {
    const db = new Database();
    db.runResults.push(
      { success: true, meta: { changes: 1 } },
      { success: true, meta: { changes: 0 } },
      { success: true, meta: { changes: 1 } },
      { success: true, meta: { changes: 7 } },
    );
    const control = new D1ControlPlane(db);
    await expect(control.markSeen('app-1', 'env-1', 'batch-1', 100)).resolves.toBe(true);
    await expect(control.markSeen('app-1', 'env-1', 'batch-1', 101)).resolves.toBe(false);
    await control.forget('app-1', 'env-1', 'batch-1');
    await expect(control.cleanupExpired(50, 1000)).resolves.toBe(7);
    expect(db.statements[0].values).toEqual(['batch-1', 'app-1', 'env-1', 100]);
    expect(db.statements[2].values).toEqual(['app-1', 'env-1', 'batch-1']);
    expect(db.statements[3].values).toEqual([50, 1000]);
  });

  it('stores only a deduplicated normalized endpoint inventory', async () => {
    const db = new Database();
    const control = new D1ControlPlane(db);
    await control.recordObserved('app-1', 'env-1', [
      { method: 'GET', route: '/users/:id', timestamp: 100 },
      { method: 'GET', route: '/users/:id', timestamp: 200 },
      { method: 'POST', route: '/orders', timestamp: 150 },
    ]);

    expect(db.statements).toHaveLength(2);
    expect(db.statements[0].sql).toContain('INSERT INTO observed_endpoints');
    expect(db.statements[0].values).toEqual([
      'app-1',
      'env-1',
      'GET',
      '/users/:id',
      100,
      200,
      60_000,
    ]);
    expect(JSON.stringify(db.statements.map(({ sql, values }) => ({ sql, values })))).not.toMatch(
      /status_code|duration_ms|payload|headers/,
    );

    db.allResults.push([{ method: 'GET', route: '/users/:id', first_seen: 100, last_seen: 200 }]);
    await expect(control.listObserved('app-1', 'env-1')).resolves.toEqual([
      { method: 'GET', route: '/users/:id', first_seen: 100, last_seen: 200 },
    ]);
    expect(db.statements.at(-1)?.values).toEqual(['app-1', 'env-1']);
  });

  it('coalesces frequent D1 metadata writes while retaining receipt and inventory boundaries', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE installation_status (app_id TEXT, environment_id TEXT, runtime TEXT,
        first_seen INTEGER, last_seen INTEGER, PRIMARY KEY (app_id, environment_id));
      CREATE TABLE environment_capabilities (app_id TEXT, environment_id TEXT, capability TEXT,
        enabled INTEGER, first_received_at INTEGER, last_received_at INTEGER,
        PRIMARY KEY (app_id, environment_id, capability));
      CREATE TABLE observed_endpoints (app_id TEXT, environment_id TEXT, method TEXT, route TEXT,
        first_seen INTEGER, last_seen INTEGER, PRIMARY KEY (app_id, environment_id, method, route));
    `);
    const db = new SQLiteD1(sqlite);
    const control = new D1ControlPlane(db);
    const capabilities = new D1Capabilities(db);
    const start = 200_000;

    for (let second = 0; second <= 60; second++) {
      const timestamp = start + second * 1000;
      await control.recordIngest('app', 'env', 'worker', timestamp);
      await capabilities.recordCapability('app', 'env', 'endpoints', timestamp);
      await control.recordObserved('app', 'env', [{ method: 'GET', route: '/health', timestamp }]);
    }
    expect(sqlite.prepare('SELECT total_changes() AS writes').get()?.writes).toBe(6);
    expect(
      (await capabilities.getCapabilities('app', 'env')).find((row) => row.id === 'endpoints'),
    ).toMatchObject({
      enabled: true,
      first_received_at: start,
      last_received_at: start + 60_000,
    });

    await capabilities.setCapabilities('app', 'env', []);
    await capabilities.recordCapability('app', 'env', 'endpoints', start + 120_000);
    expect(
      (await capabilities.getCapabilities('app', 'env')).find((row) => row.id === 'endpoints'),
    ).toMatchObject({
      enabled: false,
      last_received_at: start + 120_000,
    });
    await control.recordObserved('app', 'env', [
      { method: 'GET', route: '/health', timestamp: start - 1 },
    ]);
    await control.recordObserved('app', 'env', [
      { method: 'POST', route: '/orders', timestamp: start + 61_000 },
    ]);
    expect(await control.listObserved('app', 'env')).toEqual([
      { method: 'GET', route: '/health', first_seen: start - 1, last_seen: start + 60_000 },
      { method: 'POST', route: '/orders', first_seen: start + 61_000, last_seen: start + 61_000 },
    ]);

    await control.recordIngest('app', 'env', 'node', start + 61_000);
    await control.recordIngest('app', 'env', 'go', start - 1);
    expect(
      sqlite.prepare('SELECT runtime, first_seen, last_seen FROM installation_status').get(),
    ).toMatchObject({
      runtime: 'node',
      first_seen: start,
      last_seen: start + 61_000,
    });
    sqlite.close();
  });

  it('lists only scoped recent failures with a server-provided bound', async () => {
    const db = new Database();
    db.allResults.push([
      {
        failure_id: 'failure-1',
        method: 'POST',
        route: '/orders/:id',
        status_code: 503,
        duration_ms: 912,
        occurred_at: 200,
        release: '2026.07.22',
      },
    ]);
    const failures = await new D1ControlPlane(db).listFailures('app-1', 'env-1', 100, 50);
    expect(failures).toHaveLength(1);
    expect(db.statements[0].sql).toContain('FROM failure_events');
    expect(db.statements[0].sql).toContain('app_id = ? AND environment_id = ?');
    expect(db.statements[0].sql).toContain('occurred_at >= ?');
    expect(db.statements[0].sql).not.toMatch(/headers|query|body|identity/);
    expect(db.statements[0].values).toEqual(['app-1', 'env-1', 100, 50]);
  });
});
