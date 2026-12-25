import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import {
  currentOperationsSnapshot,
  readOperationsSnapshot,
  type OperationsSnapshot,
} from '@app-health/contracts';
import {
  browserErrors,
  appendBrowserErrors,
  readBrowserErrors,
} from '../src/operations-browser-errors.js';
import type { D1DatabaseLike } from '../src/d1-adapter.js';

const now = Date.UTC(2026, 11, 25);
const members = [
  { app_id: 'a', catalog_id: 'one', kind: 'product' },
  { app_id: 'b', catalog_id: 'two', kind: 'product' },
];
function fixture(): OperationsSnapshot {
  return {
    schemaVersion: 'operations.v1',
    generatedAt: new Date(now).toISOString(),
    projects: members.map((x) => ({
      id: x.catalog_id,
      name: x.catalog_id,
      audience: 'public',
      kind: 'product',
    })),
    families: [
      {
        id: 'browser-errors',
        name: 'Browser exceptions',
        connected: false,
        producer: 'fixture',
        collector: 'fixture',
        limitations: 'fixture',
      },
    ],
    feeds: [],
    observations: [],
  };
}
it('uses one indexed query and returns only aggregate production errors for active members', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE environments(id TEXT PRIMARY KEY,app_id TEXT,name TEXT);
 INSERT INTO environments VALUES ('p','a','production'),('other','c','production'),('stage','a','staging');
 CREATE TABLE log_events(app_id TEXT,environment_id TEXT,level TEXT,source TEXT,event TEXT,timestamp INTEGER,title TEXT);

 INSERT INTO environments VALUES ('bp','b','production');`);
    db.exec(
      readFileSync(
        new URL('../migrations/0053_browser_error_scope_time.sql', import.meta.url),
        'utf8',
      ),
    );
    const add = db.prepare("INSERT INTO log_events VALUES (?,?,?,?,?,?,'private')");
    add.run('a', 'p', 'error', 'browser', 'client.error', now - 100);
    add.run('a', 'p', 'error', 'browser', 'private-name', now - 86400001);
    add.run('a', 'p', 'warn', 'browser', 'client.error', now);
    add.run('a', 'p', 'error', 'server', 'client.error', now);
    add.run('a', 'p', 'error', 'browser', 'client.error', now + 1);
    add.run('a', 'p', 'error', 'browser', 'client.error', now - 30 * 86400000 - 1);
    add.run('a', 'stage', 'error', 'browser', 'client.error', now);
    add.run('c', 'other', 'error', 'browser', 'client.error', now);
    const prepare = vi.fn((sql: string) => ({
      bind: (...args: (number | string)[]) => ({
        all: async () => {
          expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args))).toContain(
            'SEARCH l USING INDEX idx_browser_error_scope_time',
          );
          return { results: db.prepare(sql).all(...args) };
        },
      }),
    }));
    const adapter = { prepare } as unknown as D1DatabaseLike;
    expect(await browserErrors(adapter, [], now)).toEqual([]);
    const results = await browserErrors(adapter, members, now);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { app_id: 'a', reports: 2, recent: 1, exceptions: 1, latest: now - 100, partial: false },
    ]);
    const snapshot = fixture();
    appendBrowserErrors(snapshot, members, results, now);
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect(readOperationsSnapshot(snapshot).observations).toHaveLength(1);
    expect(snapshot.feeds[1]).toMatchObject({ health: 'unknown', observedAt: null });
    expect(currentOperationsSnapshot(snapshot, now + 1).feeds[1].freshness).toBe('current');
    expect(currentOperationsSnapshot(snapshot, now + 3600001).feeds[1].freshness).toBe('stale');
    db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<2100)
 INSERT INTO log_events SELECT 'a','p','error','browser','client.error',${now},'private' FROM seq`);
    add.run('b', 'bp', 'error', 'browser', 'client.error', now - 500);
    const capped = fixture();
    capped.families = [];
    appendBrowserErrors(capped, members, await browserErrors(adapter, members, now), now);
    expect(capped.feeds[0].summary).toContain('Partial counts');
    expect(capped.feeds[1].summary).toContain('1 report in 24h');
    expect(capped.feeds[1].summary).not.toContain('Partial');
    expect(readOperationsSnapshot(capped).observations).toHaveLength(2);
  } finally {
    db.close();
  }
});
it('surfaces failures, excludes inapplicable empty feeds and never double counts shared apps', () => {
  const missing = fixture();
  appendBrowserErrors(missing, members, null, now);
  expect(missing.feeds[0].health).toBe('unavailable');
  const excluded = fixture();
  appendBrowserErrors(
    excluded,
    members.map((x) => ({ ...x, browser_visitors: 'not_applicable' })),
    [],
    now,
  );
  expect(excluded.feeds).toHaveLength(0);
  const shared = fixture();
  appendBrowserErrors(
    shared,
    members.map((x) => ({ ...x, app_id: 'a' })),
    [{ app_id: 'a', reports: 1, recent: 1, exceptions: 1, latest: now }],
    now,
  );
  expect(shared.feeds).toHaveLength(1);
  expect(shared.observations[0].projectId).toBeNull();
});

it('isolates a slow log store from the rest of the dashboard', async () => {
  vi.useFakeTimers();
  try {
    const db = {
      prepare: () => ({ bind: () => ({ all: () => new Promise(() => {}) }) }),
    } as unknown as D1DatabaseLike;
    const read = readBrowserErrors(db, members, now);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await read).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
