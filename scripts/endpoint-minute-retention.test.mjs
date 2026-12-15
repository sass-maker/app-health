import assert from 'node:assert/strict';
import { Blob, Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  maintainEndpointDay,
  validateDay,
} from '../apps/worker/scripts/endpoint-minute-retention.mjs';

const H = 3_600_000,
  D = 24 * H,
  day = Date.UTC(2026, 9, 6),
  now = day + 12 * D;
class LocalD1 {
  constructor(sqlite) {
    this.sqlite = sqlite;
  }
  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const st of statements) results.push({ ...(await st.run()), success: true });
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
  prepare(sql) {
    const args = (parameters = []) => ({
      bind: (...v) => args(v),
      raw: async () => {
        const s = this.sqlite.prepare(sql);
        s.setReturnArrays(true);
        return s.all(...parameters);
      },
      all: async () => ({ results: this.sqlite.prepare(sql).all(...parameters) }),
      first: async () => this.sqlite.prepare(sql).get(...parameters),
      run: async () => ({ meta: this.sqlite.prepare(sql).run(...parameters) }),
    });
    return args();
  }
}
class Bucket {
  blobs = new Map();
  async get(key) {
    const item = this.blobs.get(key);
    return item
      ? { body: new Blob([item.b]).stream(), size: item.b.length, customMetadata: item.c }
      : null;
  }
  async put(key, bytes, opts) {
    if (!this.blobs.has(key))
      this.blobs.set(key, { b: Buffer.from(bytes), c: opts.customMetadata });
  }
}
async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of [
    '0014_endpoint_rollups',
    '0015_response_payload_bytes',
    '0027_endpoint_cold_archives',
    '0045_endpoint_exact_degraded_threshold',
    '0048_endpoint_retirement_holds',
  ]) {
    sql.exec(
      await readFile(
        new URL('../apps/worker/migrations/' + file + '.sql', import.meta.url),
        'utf8',
      ),
    );
  }
  const columns = sql
    .prepare('PRAGMA table_info(endpoint_rollups)')
    .all()
    .map((r) => r.name);
  const ins = sql.prepare(
    'INSERT INTO endpoint_rollups(' +
      columns.join(',') +
      ') VALUES(' +
      columns.map(() => '?').join(',') +
      ')',
  );
  for (const hour of [0, 18, 23])
    for (const app of ['a', 'b']) {
      const source = {
        app_id: app,
        environment_id: app + '-prod',
        method: 'GET',
        route: '/sample',
        release: 'v1',
        runtime: 'worker',
        histogram_bounds_ms: '[1]',
        request_count: 2,
        error_count: 1,
        duration_sum_ms: 22.5,
        response_bytes_sum: 90,
        response_bytes_measured: 2,
        last_seen: day + hour * H + 1,
        upstream_sampled: 1,
        h8: 2,
        h8_classified_count: 2,
        h8_exact_1000ms_count: 1,
      };
      for (const resolution_ms of [60_000, H]) {
        const row = { ...source, bucket_start: day + hour * H, resolution_ms };
        ins.run(...columns.map((c) => row[c] ?? 0));
      }
    }
  const directory = await mkdtemp(join(tmpdir(), 'app-health-minute-retention-'));
  return { sql, db: new LocalD1(sql), bucket: new Bucket(), directory, day, now };
}
test('validates age on the whole day before any operation', () => {
  assert.throws(() => validateDay(day, day + 7 * D, 'apply'));
  assert.throws(() => validateDay(day, day + 36 * D, 'archive'));
  assert.throws(() => validateDay(day, day + 36 * D, 'restore'));
  assert.throws(() => validateDay(day, day + 7 * D, 'restore'));
  validateDay(day, day + 8 * D, 'apply');
});
test('archives every field and preserves historical hour totals and India edges across apply/retry/restore', async () => {
  const env = await fixture();
  const all = () =>
    env.sql
      .prepare('SELECT * FROM endpoint_rollups ORDER BY app_id,resolution_ms,bucket_start')
      .all();
  const original = all();
  try {
    const receipt = await maintainEndpointDay({ ...env, mode: 'archive' });
    assert.equal(receipt.rows, 6);
    assert.deepEqual(all(), original);
    const applied = await maintainEndpointDay({ ...env, mode: 'apply' });
    assert.equal(applied.changed, 4);
    assert.equal(applied.boundary_rows, 2);
    assert.deepEqual(
      all(),
      original.filter((x) => x.resolution_ms === H || x.bucket_start === day + 18 * H),
    );
    assert.equal(env.sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 2);
    assert.equal((await maintainEndpointDay({ ...env, mode: 'apply' })).changed, 0);
    assert.equal((await maintainEndpointDay({ ...env, mode: 'restore' })).changed, 4);
    assert.deepEqual(all(), original);
    const obj = [...env.bucket.blobs.values()][0];
    obj.b[10] ^= 1;
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'apply' }));
    assert.deepEqual(all(), original);
  } finally {
    env.sql.close();
  }
});
test('rejects a later hour mismatch before removing earlier verified minutes', async () => {
  const env = await fixture();
  try {
    await maintainEndpointDay({ ...env, mode: 'archive' });
    env.sql
      .prepare(
        'UPDATE endpoint_rollups SET h8_exact_1000ms_count=0 WHERE bucket_start=? AND resolution_ms=?',
      )
      .run(day + 23 * H, H);
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'apply' }), /Hourly count differs/);
    assert.equal(
      env.sql.prepare('SELECT count(*) n FROM endpoint_rollups WHERE resolution_ms=60000').get().n,
      6,
    );
  } finally {
    env.sql.close();
  }
});

test('a live day lease prevents a second operator from mutating it', async () => {
  const env = await fixture();
  try {
    env.sql
      .prepare("INSERT INTO endpoint_minute_maintenance_leases VALUES(?, 'other', unixepoch()+60)")
      .run(day);
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'apply' }), /Another operator/);
    assert.equal(env.bucket.blobs.size, 0);
    assert.equal(env.sql.prepare('SELECT count(*) n FROM endpoint_rollups').get().n, 12);
    env.sql.exec('UPDATE endpoint_minute_maintenance_leases SET expires_at=0');
    assert.equal((await maintainEndpointDay({ ...env, mode: 'apply' })).changed, 4);
  } finally {
    env.sql.close();
  }
});
test('empty applications produce no archive objects or operational writes', async () => {
  const env = await fixture();
  try {
    env.sql.exec('DELETE FROM endpoint_rollups');
    assert.equal((await maintainEndpointDay({ ...env, mode: 'apply' })).rows, 0);
    assert.equal(env.bucket.blobs.size, 0);
    assert.equal(
      env.sql.prepare('SELECT count(*) n FROM endpoint_minute_maintenance_leases').get().n,
      0,
    );
    assert.equal(env.sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 0);
  } finally {
    env.sql.close();
  }
});

test('apply and restore hold sparse scopes and refuse mismatched minutes before any insert', async () => {
  const env = await fixture();
  try {
    const { sql } = env;
    sql.prepare('DELETE FROM endpoint_rollups WHERE bucket_start=?').run(day + 18 * H);
    await maintainEndpointDay({ ...env, mode: 'apply' });
    assert.equal(sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 2);
    sql.exec('DELETE FROM endpoint_retirement_holds');
    const count = () =>
      sql.prepare('SELECT count(*) n FROM endpoint_rollups WHERE resolution_ms=60000').get().n;
    sql
      .prepare(
        'UPDATE endpoint_rollups SET resolution_ms=60000, request_count=99 WHERE bucket_start=?',
      )
      .run(day + 23 * H);
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'restore' }), /Live minutes differ/);
    assert.equal(count(), 2);
    sql
      .prepare('UPDATE endpoint_rollups SET resolution_ms=?, request_count=2 WHERE bucket_start=?')
      .run(H, day + 23 * H);
    await maintainEndpointDay({ ...env, mode: 'restore' });
    assert.equal(count(), 4);
    assert.equal(sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 2);
  } finally {
    env.sql.close();
  }
});

test('a conflicting write during restore rolls back the entire affected hour and its holds', async () => {
  const env = await fixture();
  try {
    const { sql } = env;
    await maintainEndpointDay({ ...env, mode: 'apply' });
    sql.exec('DELETE FROM endpoint_retirement_holds');
    sql.exec(
      'CREATE TRIGGER alter_restore AFTER INSERT ON endpoint_rollups WHEN NEW.resolution_ms=60000 BEGIN UPDATE endpoint_rollups SET request_count=99 WHERE rowid=NEW.rowid; END',
    );
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'restore' }), /integer overflow/);
    assert.equal(
      sql.prepare('SELECT count(*) n FROM endpoint_rollups WHERE resolution_ms=60000').get().n,
      2,
    );
    assert.equal(sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 0);
  } finally {
    env.sql.close();
  }
});

test('apply rolls back incomplete scope protection before removing any minutes', async () => {
  const env = await fixture();
  try {
    const { sql } = env;
    sql.exec(
      "CREATE TRIGGER skip_hold BEFORE INSERT ON endpoint_retirement_holds WHEN NEW.app_id='b' BEGIN SELECT RAISE(IGNORE); END",
    );
    await assert.rejects(maintainEndpointDay({ ...env, mode: 'apply' }), /integer overflow/);
    assert.equal(sql.prepare('SELECT count(*) n FROM endpoint_retirement_holds').get().n, 0);
    assert.equal(
      sql.prepare('SELECT count(*) n FROM endpoint_rollups WHERE resolution_ms=60000').get().n,
      6,
    );
  } finally {
    env.sql.close();
  }
});
