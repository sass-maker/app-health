import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_ROWS = 4_000;
const MAX_BYTES = 1_900_000;
const SCOPE = [
  'app_id',
  'environment_id',
  'method',
  'route',
  'runtime',
  'release',
  'histogram_bounds_ms',
];
const KEY = [...SCOPE, 'resolution_ms', 'bucket_start'];
const SUMS = [
  'request_count',
  'error_count',
  'duration_sum_ms',
  'response_bytes_sum',
  'response_bytes_measured',
  ...Array.from({ length: 16 }, (_, i) => 'h' + i),
  'h8_classified_count',
  'h8_exact_1000ms_count',
];
const MAXIMA = ['last_seen', 'upstream_sampled'];
const COLUMNS = [...KEY, ...SUMS, ...MAXIMA];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const indexes = new Map(COLUMNS.map((c, i) => [c, i]));
const cell = (row, name) => row[indexes.get(name)];
const sortedRows = (rows) => rows.map((row) => JSON.stringify(row)).sort();
const label = (day) => new Date(day).toISOString().slice(0, 10);

export function validateDay(day, now) {
  assert.ok(Number.isSafeInteger(day) && day >= 0 && day % DAY === 0, 'Select a UTC date');
  const today = Math.floor(now / DAY) * DAY;
  assert.ok(day + DAY <= today - 7 * DAY, 'The entire day must be older than seven days');
  assert.ok(day >= today - 35 * DAY, 'This operator only accepts days ahead of legacy retirement');
}

function checkHourlyTotals(minutes, hourly) {
  const groups = new Map();
  const series = (row) => JSON.stringify(SCOPE.map((c) => cell(row, c)));
  for (const row of minutes) {
    const key = series(row);
    const a = groups.get(key) ?? Object.fromEntries([...SUMS, ...MAXIMA].map((c) => [c, 0]));
    for (const c of SUMS) a[c] += cell(row, c);
    for (const c of MAXIMA) a[c] = Math.max(a[c], cell(row, c));
    groups.set(key, a);
  }
  assert.equal(hourly.length, groups.size, 'Hourly series coverage differs');
  for (const r of hourly) {
    const a = groups.get(series(r));
    assert.ok(a, 'Missing minute series');
    for (const c of SUMS) {
      const v = cell(r, c);
      if (c === 'duration_sum_ms' || c === 'response_bytes_sum')
        assert.ok(
          Math.abs(a[c] - v) <= Math.max(1e-6, Math.abs(v) * 1e-10),
          'Hourly sum differs: ' + c,
        );
      else assert.equal(a[c], v, 'Hourly count differs: ' + c);
    }
    for (const c of MAXIMA) assert.equal(a[c], cell(r, c), 'Hourly maximum differs: ' + c);
  }
}

async function tableRows(db, from, resolution) {
  const s = db.prepare(
    'SELECT ' +
      COLUMNS.join(',') +
      ' FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=? AND bucket_start>=? AND bucket_start<? ORDER BY bucket_start,rowid LIMIT ' +
      (MAX_ROWS + 1),
  );
  const rows = await s.bind(resolution, from, from + HOUR).raw();
  assert.ok(rows.length <= MAX_ROWS, 'Hour exceeds the bounded row allowance');
  return rows;
}

const objectKey = (from) => 'endpoint-private-minute/v2/' + label(from) + '/' + from + '.json.gz';
async function decodeObject(obj, from) {
  assert.ok(obj && obj.size <= MAX_BYTES, 'Private hourly object missing or too large');
  const stored = Buffer.from(await new globalThis.Response(obj.body).arrayBuffer());
  const raw = gunzipSync(stored, { maxOutputLength: MAX_BYTES });
  assert.equal(sha(stored), obj.customMetadata?.compressed_sha256, 'Cloud copy checksum differs');
  assert.equal(sha(raw), obj.customMetadata?.content_sha256, 'Cloud content checksum differs');
  const value = JSON.parse(raw.toString());
  assert.equal(value.format, 'app-health-private-minute-v2');
  assert.equal(value.from, from);
  assert.deepEqual(value.columns, COLUMNS);
  assert.ok(value.rows.length <= MAX_ROWS);
  for (const r of value.rows)
    assert.ok(
      r.length === COLUMNS.length &&
        cell(r, 'resolution_ms') === 60_000 &&
        cell(r, 'bucket_start') >= from &&
        cell(r, 'bucket_start') < from + HOUR,
    );
  return { stored, rows: value.rows, sha256: sha(raw) };
}

async function copyHour({ db, bucket, directory }, from, mode) {
  const key = objectKey(from);
  let obj = await bucket.get(key);
  if (!obj) {
    assert.notEqual(
      mode,
      'restore',
      'Private object is missing; restore cannot manufacture a backup',
    );
    const rows = await tableRows(db, from, 60_000);
    checkHourlyTotals(rows, await tableRows(db, from, HOUR));
    const raw = Buffer.from(
      JSON.stringify({ format: 'app-health-private-minute-v2', from, columns: COLUMNS, rows }),
    );
    assert.ok(raw.length <= MAX_BYTES, 'Hour exceeds the bounded storage allowance');
    const packed = gzipSync(raw);
    await bucket.put(key, packed, {
      onlyIf: { etagDoesNotMatch: '*' },
      customMetadata: { content_sha256: sha(raw), compressed_sha256: sha(packed) },
    });
    obj = await bucket.get(key);
  }
  const recovered = await decodeObject(obj, from);
  const name = join(directory, from + '-' + sha(recovered.stored) + '.json.gz');
  try {
    await writeFile(name, recovered.stored, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  assert.equal(
    sha(await readFile(name)),
    sha(recovered.stored),
    'Independent recovery copy differs',
  );
  return { from, key, sha256: recovered.sha256, count: recovered.rows.length };
}

async function requireDayHolds(db) {
  const presence = await db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE (type='table' AND name='endpoint_retirement_holds') OR (type='trigger' AND name='endpoint_retirement_hold_guard')",
    )
    .first();
  assert.equal(presence.n, 2, 'Released scope/day hold protection is unavailable');
}

function holdRange(db, day, from, to) {
  return db
    .prepare(
      'INSERT INTO endpoint_retirement_holds(app_id,environment_id,resolution_ms,bucket_from,bucket_to) SELECT DISTINCT app_id,environment_id,60000,?1,?2 FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=60000 AND bucket_start>=?3 AND bucket_start<?4 ON CONFLICT DO NOTHING',
    )
    .bind(day, day + DAY, from, to);
}

async function installDayHolds(db, day, mutate) {
  // A sparse scope may have no India-boundary rows. Protect it against
  // grouped compaction before retiring any of its archived minutes.
  const statement = holdRange(db, day, day, day + DAY);
  const verify = db
    .prepare(
      'SELECT CASE WHEN EXISTS (SELECT 1 FROM (SELECT DISTINCT app_id, environment_id FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=60000 AND bucket_start>=?1 AND bucket_start<?2) e WHERE NOT EXISTS (SELECT 1 FROM endpoint_retirement_holds h WHERE h.app_id=e.app_id AND h.environment_id=e.environment_id AND h.resolution_ms=60000 AND h.bucket_from=?1 AND h.bucket_to=?2)) THEN abs(-9223372036854775808) ELSE 1 END AS held',
    )
    .bind(day, day + DAY);
  await mutate(statement, [verify]);
}

function restoreInSQLite(rows, ddl) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(ddl);
    const ins = db.prepare(
      'INSERT INTO endpoint_rollups(' +
        COLUMNS.join(',') +
        ') VALUES (' +
        COLUMNS.map(() => '?').join(',') +
        ')',
    );
    for (const row of rows) ins.run(...row);
    const read = db.prepare('SELECT ' + COLUMNS.join(',') + ' FROM endpoint_rollups');
    read.setReturnArrays(true);
    assert.deepEqual(sortedRows(read.all()), sortedRows(rows), 'Native SQLite restore differs');
  } finally {
    db.close();
  }
}

async function restoreRows(db, from, rows, mutate) {
  if (!rows.length) {
    assert.deepEqual(await tableRows(db, from, 60_000), []);
    return 0;
  }
  const vals = COLUMNS.map((_, i) => "json_extract(j.value,'$[" + i + "]')");
  const eq = KEY.map((k) => 'r.' + k + ' IS ' + vals[indexes.get(k)]).join(' AND ');
  const q =
    'INSERT INTO endpoint_rollups(' +
    COLUMNS.join(',') +
    ') SELECT ' +
    vals.join(',') +
    ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM endpoint_rollups r WHERE ' +
    eq +
    ')';
  // Commit the inserts and per-scope holds only after verifying the entire
  // hour in the same D1 transaction. A failed assertion rolls back the batch.
  const day = Math.floor(from / DAY) * DAY;
  const hold = holdRange(db, day, from, from + HOUR);
  const exact = COLUMNS.map((c, i) => 'r.' + c + ' IS ' + vals[i]).join(' AND ');
  const verify = db
    .prepare(
      'SELECT CASE WHEN (SELECT count(*) FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=60000 AND bucket_start>=?1 AND bucket_start<?2)=?3 ' +
        'AND (SELECT count(*) FROM json_each(?4) j JOIN endpoint_rollups r ON ' +
        exact +
        ')=?3 ' +
        "AND NOT EXISTS (SELECT 1 FROM (SELECT DISTINCT json_extract(value,'$[0]') app, json_extract(value,'$[1]') env FROM json_each(?4)) scopes CROSS JOIN endpoint_cold_archives a ON a.app_id=scopes.app AND a.environment_id=scopes.env AND a.resolution_ms=60000 WHERE a.bucket_from<?2 AND a.bucket_to>?1 AND a.source_removed_at IS NOT NULL) " +
        'THEN 1 ELSE abs(-9223372036854775808) END AS restored',
    )
    .bind(from, from + HOUR, rows.length, JSON.stringify(rows));
  const res = await mutate(db.prepare(q).bind(JSON.stringify(rows)), [hold, verify]);
  assert.deepEqual(
    sortedRows(await tableRows(db, from, 60_000)),
    sortedRows(rows),
    'Restored D1 contents differ',
  );
  return res.meta.changes;
}

async function removeVerifiedRows(db, from, rows, mutate) {
  assert.notEqual(new Date(from).getUTCHours(), 18, 'India reporting boundary must stay hot');
  if (!rows.length) return 0;
  const match = COLUMNS.map((c, i) => 'r.' + c + " IS json_extract(j.value,'$[" + i + "]')").join(
    ' AND ',
  );
  const sql =
    'WITH matched(rid) AS MATERIALIZED (SELECT r.rowid FROM json_each(?1) j JOIN endpoint_rollups r ON ' +
    match +
    ') DELETE FROM endpoint_rollups WHERE rowid IN (SELECT rid FROM matched) AND (SELECT count(*) FROM matched)=?2 AND (SELECT count(*) FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=60000 AND bucket_start>=?3 AND bucket_start<?4)=?2';
  const r = await mutate(
    db.prepare(sql).bind(JSON.stringify(rows), rows.length, from, from + HOUR),
  );
  const left = await db
    .prepare(
      'SELECT count(*) AS n FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms=60000 AND bucket_start>=? AND bucket_start<?',
    )
    .bind(from, from + HOUR)
    .first();
  assert.equal(left.n, 0, 'Live hour changed; retirement paused');
  return r.meta.changes;
}

async function verifySource(db, from, rows, mode) {
  const hourly = await tableRows(db, from, HOUR);
  checkHourlyTotals(rows, hourly);
  const current = await tableRows(db, from, 60_000);
  if (mode === 'archive' || current.length || new Date(from).getUTCHours() === 18)
    assert.deepEqual(
      sortedRows(current),
      sortedRows(rows),
      'Hot source differs from the private copy',
    );
  return sha(JSON.stringify(sortedRows(hourly)));
}

async function executeDay({ db, bucket, directory, day, mode, mutate }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const schema = await db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='endpoint_rollups'")
    .first();
  const columns = (await db.prepare('PRAGMA table_info(endpoint_rollups)').all()).results.map(
    (r) => r.name,
  );
  assert.deepEqual(
    [...columns].sort(),
    [...COLUMNS].sort(),
    'Unrecognized D1 schema; no retirement',
  );
  const receipts = [],
    hourlyHashes = [];
  for (let from = day; from < day + DAY; from += HOUR) {
    const item = await copyHour({ db, bucket, directory }, from, mode);
    const a = await decodeObject(await bucket.get(item.key), from);
    if (a.rows.length && !receipts.some((r) => r.count > 0)) restoreInSQLite(a.rows, schema.sql);
    if (mode === 'restore') {
      const expected = new Set(sortedRows(a.rows));
      const current = await tableRows(db, from, 60_000);
      assert.ok(
        sortedRows(current).every((row) => expected.has(row)),
        'Live minutes differ from the archive',
      );
    } else hourlyHashes.push(await verifySource(db, from, a.rows, mode));
    receipts.push(item);
  }
  if (mode !== 'archive') await requireDayHolds(db);
  if (mode === 'apply') await installDayHolds(db, day, mutate);
  let changed = 0;
  for (const [i, m] of receipts.entries()) {
    if (mode === 'archive') break;
    const a = await decodeObject(await bucket.get(m.key), m.from);
    assert.equal(a.sha256, m.sha256, 'Archive changed during maintenance');
    if (mode === 'restore') changed += await restoreRows(db, m.from, a.rows, mutate);
    else if (i !== 18) changed += await removeVerifiedRows(db, m.from, a.rows, mutate);
    if (mode === 'apply') {
      const after = await tableRows(db, m.from, HOUR);
      assert.equal(sha(JSON.stringify(sortedRows(after))), hourlyHashes[i], 'Hour totals changed');
      if (i === 18)
        assert.deepEqual(sortedRows(await tableRows(db, m.from, 60_000)), sortedRows(a.rows));
    }
  }
  const result = {
    day: label(day),
    mode,
    rows: receipts.reduce((n, x) => n + x.count, 0),
    changed,
    boundary_rows: receipts[18].count,
    hours: receipts,
  };
  await writeFile(join(directory, label(day) + '-' + mode + '.json'), JSON.stringify(result), {
    mode: 0o600,
  });
  return result;
}

// D1's transaction fences a stale operator after a crash or competing restore.
export async function maintainEndpointDay(args) {
  const { db, day, now = Date.now(), mode = 'archive' } = args;
  assert.ok(['archive', 'apply', 'restore'].includes(mode));
  validateDay(day, now);
  if (mode !== 'restore') {
    const present = await db
      .prepare(
        'SELECT 1 AS ok FROM endpoint_rollups INDEXED BY idx_endpoint_rollups_retirement_window WHERE resolution_ms IN (60000,3600000) AND bucket_start>=? AND bucket_start<? LIMIT 1',
      )
      .bind(day, day + DAY)
      .first();
    if (!present)
      return { day: label(day), mode, rows: 0, changed: 0, boundary_rows: 0, hours: [] };
  }
  if (mode === 'archive') return executeDay({ ...args, mode });
  const token = randomUUID();
  const lease = await db
    .prepare(
      'INSERT INTO endpoint_minute_maintenance_leases(day,owner,expires_at) VALUES(?,?,unixepoch()+900) ON CONFLICT(day) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE expires_at<=unixepoch()',
    )
    .bind(day, token)
    .run();
  assert.equal(lease.meta.changes, 1, 'Another operator holds this UTC day');
  async function mutate(stmt, checks = []) {
    const fence = db
      .prepare(
        'SELECT CASE WHEN EXISTS (SELECT 1 FROM endpoint_minute_maintenance_leases WHERE day=? AND owner=? AND expires_at>unixepoch()) THEN 1 ELSE abs(-9223372036854775808) END AS valid',
      )
      .bind(day, token);
    const result = await db.batch([fence, stmt, ...checks]);
    assert.equal(result.length, 2 + checks.length);
    assert.ok(result.every((r) => r.success));
    return result[1];
  }
  try {
    return await executeDay({ ...args, mode, mutate });
  } finally {
    await db
      .prepare('DELETE FROM endpoint_minute_maintenance_leases WHERE day=? AND owner=?')
      .bind(day, token)
      .run();
  }
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      directory: { type: 'string' },
      day: { type: 'string' },
      mode: { type: 'string', default: 'archive' },
    },
  });
  assert.ok(
    values.config && values.directory && /^\d{4}-\d{2}-\d{2}$/.test(values.day),
    'Pass --config, --directory and --day YYYY-MM-DD',
  );
  const day = Date.parse(values.day + 'T00:00:00Z');
  assert.equal(label(day), values.day);
  const require = createRequire(import.meta.url);
  const { getPlatformProxy } = require('wrangler');
  const proxy = await getPlatformProxy({ configPath: resolve(values.config), persist: false });
  try {
    const result = await maintainEndpointDay({
      db: proxy.env.DB,
      bucket: proxy.env.HISTORY,
      directory: resolve(values.directory),
      day,
      mode: values.mode,
    });
    console.log(
      JSON.stringify({
        day: result.day,
        mode: result.mode,
        rows: result.rows,
        changed: result.changed,
        boundary_rows: result.boundary_rows,
      }),
    );
  } finally {
    await proxy.dispose();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
