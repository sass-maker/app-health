import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { ArchiveSegmentManifestV1 } from '@app-health/contracts';
import {
  BROWSER_EVENT_FACTS_DIGEST_VERSION,
  digestBrowserEventFacts,
} from '../src/browser-facts-digest.js';
import { DatabaseSync } from 'node:sqlite';
import { Miniflare } from 'miniflare';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      public ctx: DurableObjectState,
      public env: unknown,
    ) {}
  },
}));
import { BrowserArchive, type ArchiveScopePage } from '../src/browser-archive.js';
import { persistArchiveSegment } from '../src/archive-segment.js';
import { evaluateConversions } from '../src/conversion-evaluator.js';
import { readConversionArchive } from '../src/conversion-archive.js';
import type { BrowserEnvironment } from '../src/browser-routes.js';
import type { CollectedBrowserBatch } from '../src/browser-analytics.js';

// Only this wrapper injects failures. Production code runs unchanged in workerd,
// against real SQLite Durable Object storage and an actual local R2 binding.
const wrapper = `
export class TestArchive extends BrowserArchive {
  constructor(ctx, env) {
    super(ctx, { BROWSER_HISTORY: { get: async (...args) => {
      const fault = await ctx.storage.get('fault');
      if (fault === 'get-missing') return null;
      if (fault === 'get-unavailable') throw new Error('R2 read unavailable');
      return env.BUCKET.get(...args);
    }, put: async (...args) => {
      const fault = await ctx.storage.get('fault');
      if (fault === 'before') throw new Error('R2 unavailable');
      const result = await env.BUCKET.put(...args);
      await ctx.storage.put('lastPutCreated', result !== null);
      if (fault === 'after') throw new Error('R2 response lost');
      return result;
    } } });
    this.testCtx = ctx;
  }
  async fault(mode) { await this.testCtx.storage.put('fault', mode); }
  async inspect() {
    return { ...this.status(), alarm: await this.testCtx.storage.getAlarm(),
      segments: this.testCtx.storage.sql.exec('SELECT * FROM archive_segments').toArray(),
      dayIndex: this.testCtx.storage.sql.exec('SELECT * FROM archive_day_segments ORDER BY event_day, object_key').toArray(),
      batchIndex: this.testCtx.storage.sql.exec('SELECT * FROM archive_batch_segments ORDER BY app_id, environment_id, batch_id').toArray(),
      expiry: this.testCtx.storage.sql.exec('SELECT MIN(expires_at) AS value FROM archive_seen').one().value,
      lastPutCreated: await this.testCtx.storage.get('lastPutCreated') };
  }
  listDay(value) { return this.archiveSegmentsForEventDay(value.day, value.cursor ?? null, value.limit); }
  listScope(value) { return this.archiveSegmentsForScope(value.scope, value.cursor ?? null, value.limit); }
  seedScopeIndex(value) {
    for (let index = 0; index < 450; index++) {
      const key = 'synthetic-' + String(index).padStart(4, '0');
      this.testCtx.storage.sql.exec('INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)', value.day, key, key, Date.now());
      this.testCtx.storage.sql.exec('INSERT INTO archive_scope_segments VALUES (?, ?, ?, ?, ?, ?)', key, index % 2 ? 'other' : 'app-one', 'production', value.old, value.old, Date.now());
    }
  }
  lookupBatch(value) { return this.archiveSegmentForBatch(value.app_id, value.environment_id, value.batch_id); }
  expireDayIndex() { this.testCtx.storage.sql.exec('UPDATE archive_day_segments SET indexed_at = 1'); }
  expireBatchIndex() { this.testCtx.storage.sql.exec('UPDATE archive_batch_segments SET indexed_at = 1'); }
  insertConcurrentDaySegment(day) {
    this.testCtx.storage.sql.exec(
      'INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)',
      day, 'concurrent-segment', '!concurrent-after-first-page', Date.now());
  }
  expire() { this.testCtx.storage.sql.exec('UPDATE archive_seen SET expires_at = 1 WHERE expires_at IS NOT NULL'); }
  fillLedger() {
    this.testCtx.storage.sql.exec(
      "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 250000) INSERT INTO archive_seen SELECT 'synthetic-' || value, 'fingerprint', ? FROM n",
      Date.now() + 86400000);
  }
}
export default { async fetch(request, env) {
  const { action, value, shard = 'test' } = await request.json();
  const stub = env.ARCHIVE.getByName(shard + ':browser-archive-v1:0');
  try { return Response.json((await stub[action](value)) ?? null); }
  catch (error) { return Response.json({ error: error.message }, { status: 503 }); }
} };
`;

function batch(id: string, extra = '') {
  return {
    workspace: 'workspace-one',
    app_id: 'app-one',
    environment_id: 'production',
    batch_id: id,
    received_at: 123,
    events: [
      {
        event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        type: 'pageview',
        timestamp: 123,
        path: `/${extra}`,
        referrer: '',
      },
    ],
  };
}

async function harness() {
  const path = await mkdtemp(join(tmpdir(), 'app-health-archive-'));
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('wrangler/package.json'))('esbuild');
  const bundled = await build({
    stdin: {
      contents: `import { BrowserArchive } from ${JSON.stringify(fileURLToPath(new URL('../src/browser-archive.ts', import.meta.url)))};\n${wrapper}`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:workers'],
  });
  const script = bundled.outputFiles[0].text;
  const start = () =>
    new Miniflare({
      modules: true,
      script,
      compatibilityDate: '2026-07-22',
      durableObjects: { ARCHIVE: { className: 'TestArchive', useSQLite: true } },
      durableObjectsPersist: join(path, 'do'),
      r2Buckets: ['BUCKET'],
      r2Persist: join(path, 'r2'),
    });
  let mf = start();
  return {
    async call(action: string, value?: unknown, shard = 'test') {
      const response = await mf.dispatchFetch('https://archive.test/', {
        method: 'POST',
        body: JSON.stringify({ action, value, shard }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
    bucket: () => mf.getR2Bucket('BUCKET'),
    async restart() {
      await mf.dispose();
      mf = start();
    },
    async dispose() {
      await mf.dispose();
      await rm(path, { recursive: true, force: true });
    },
  };
}

async function conversionEnvironment(app: Awaited<ReturnType<typeof harness>>) {
  const bucket = await app.bucket();
  const get = vi.fn((key: string) => bucket.get(key));
  const env: BrowserEnvironment = {
    BROWSER_HISTORY: { get } as unknown as R2Bucket,
    BROWSER_ARCHIVE: {
      getByName: () => ({
        stage: async () => {
          throw new Error('Unexpected stage during read');
        },
        lookupStaged: async () => {
          throw new Error('Unexpected staging lookup during read');
        },
        archiveSegmentsForScope: async (scope, cursor, limit) => {
          const result = await app.call('listScope', { scope, cursor, limit });
          if (result.status !== 200) throw new Error(String(result.body.error));
          return result.body as unknown as ArchiveScopePage;
        },
      }),
    },
  };
  return { env, bucket, get };
}

describe('BrowserArchive real SQLite and R2 durability', () => {
  let app: Awaited<ReturnType<typeof harness>>;
  afterEach(async () => {
    if (app) await app.dispose();
  });

  it('reads conversion facts through real scope SQL and verified R2 bytes with half-open scope/time bounds', async () => {
    app = await harness();
    const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
    const midnight = Date.parse(`${day}T00:00:00+05:30`);
    const from = midnight - 1000,
      to = midnight + 1000;
    const original = batch(crypto.randomUUID());
    original.events = [from - 1, from, midnight, to].map((timestamp) => ({
      ...original.events[0],
      timestamp,
      event_id: crypto.randomUUID(),
    }));
    await app.call('stage', [
      original,
      { ...original, batch_id: crypto.randomUUID(), app_id: 'foreign' },
    ]);
    await app.call('flush');
    const { env, get } = await conversionEnvironment(app);
    const query = { app_id: 'app-one', environment_id: 'production', range: '1h' as const };
    const result = await readConversionArchive(env, 'workspace-one', query, from, to);
    expect(result).toHaveLength(1);
    expect(result[0].events.map((event) => event.timestamp)).toEqual([from, midnight]);
    expect(get).toHaveBeenCalledTimes(1);
    await expect(readConversionArchive(env, 'foreign-workspace', query, from, to)).rejects.toThrow(
      'manifest mismatch',
    );
    await expect(readConversionArchive({}, 'workspace-one', query, from, to)).rejects.toThrow(
      'unavailable',
    );
    await expect(readConversionArchive(env, 'workspace-one', query, from, from)).rejects.toThrow(
      'Invalid',
    );
  });

  it('rejects an entire conversion read on corrupt or absent R2 objects instead of returning partial zeros', async () => {
    app = await harness();
    const now = Date.now();
    const original = batch(crypto.randomUUID());
    original.events[0].timestamp = now - 1000;
    await app.call('stage', [original]);
    await app.call('flush');
    const { env, bucket } = await conversionEnvironment(app);
    const object = (await bucket.list()).objects[0];
    const stored = (await bucket.get(object.key))!;
    const bytes = new Uint8Array(await stored.arrayBuffer());
    bytes[0] ^= 1;
    await bucket.put(object.key, bytes, { customMetadata: stored.customMetadata });
    const query = { app_id: 'app-one', environment_id: 'production', range: '1h' as const };
    await expect(
      readConversionArchive(env, 'workspace-one', query, now - 3600000, now),
    ).rejects.toThrow('checksum mismatch');
    await bucket.delete(object.key);
    await expect(
      readConversionArchive(env, 'workspace-one', query, now - 3600000, now),
    ).rejects.toThrow('missing segment');
  });

  it('rejects excessive matching archive references before reading R2', async () => {
    app = await harness();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    await app.call('seedScopeIndex', { day, old: now - 1000 });
    const { env, get } = await conversionEnvironment(app);
    await expect(
      readConversionArchive(
        env,
        'workspace-one',
        { app_id: 'app-one', environment_id: 'production', range: '1h' },
        now - 3600000,
        now,
      ),
    ).rejects.toThrow('limit exceeded');
    expect(get).not.toHaveBeenCalled();
  });

  it('prunes hundreds of unrelated or old segments before the scope page limit and preserves unindexed legacy history', async () => {
    app = await harness();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    await app.call('seedScopeIndex', { day, old: now - 7200000 });
    const recent = batch(crypto.randomUUID());
    recent.events[0].timestamp = now - 1000;
    await app.call('stage', [recent]);
    await app.call('flush');
    const scope = { app_id: 'app-one', environment_id: 'production', from: now - 3600000, to: now };
    const result = await app.call('listScope', { scope, limit: 1 });
    expect(result.status).toBe(200);
    expect(result.body.segments).toHaveLength(1);
    expect(result.body.next_cursor).toBeNull();
    await app.call('insertConcurrentDaySegment', day);
    const legacy = await app.call('listScope', { scope, limit: 1 });
    expect(legacy.body.segments).toEqual([
      { segment_id: 'concurrent-segment', object_key: '!concurrent-after-first-page' },
    ]);
    expect(legacy.body.next_cursor).toBeTruthy();
    const page = await app.call('listScope', { scope, cursor: legacy.body.next_cursor, limit: 1 });
    expect(page.body.segments).toHaveLength(1);
    expect(page.body.next_cursor).toBeNull();
    expect(
      (
        await app.call('listScope', {
          scope: { ...scope, app_id: 'other' },
          cursor: legacy.body.next_cursor,
        })
      ).status,
    ).toBe(503);
    expect((await app.call('listScope', { scope: { ...scope, to: scope.from } })).status).toBe(503);
    expect((await app.call('listScope', { scope, limit: 101 })).status).toBe(503);
  });

  it('bounds pending bytes and segment bytes and schedules threshold flush promptly', async () => {
    app = await harness();
    await app.call('fault', 'before');
    const payloads = Array.from({ length: 100 }, (_, n) => batch(String(n), 'x'.repeat(60_000)));
    expect((await app.call('stage', payloads)).status).toBe(200);
    const full = (await app.call('inspect')).body;
    expect(full.pending_bytes).toBeGreaterThan(6_000_000);
    expect(full.alarm).toBeLessThan(Date.now() + 2000);
    expect((await app.call('flush')).body.error).toBe('R2 unavailable');
    const retry = (await app.call('inspect')).body;
    expect(retry.alarm).toBeGreaterThan(Date.now());
    expect(
      (
        await app.call(
          'stage',
          payloads.slice(0, 40).map((b) => ({ ...b, batch_id: `next-${b.batch_id}` })),
        )
      ).status,
    ).toBe(503);
    expect((await app.call('inspect')).body.pending_batches).toBe(100);
    await app.call('fault', 'none');
    expect(await app.call('flush')).toEqual({ status: 200, body: null });
    const bucket = await app.bucket();
    const objects = (await bucket.list()).objects;
    expect(objects).toHaveLength(1);
    const object = await bucket.get(objects[0].key);
    const raw = gunzipSync(Buffer.from(await object!.arrayBuffer()));
    expect(raw.byteLength).toBeLessThanOrEqual(1024 * 1024);
    const archived = raw.toString().trim().split('\n').length;
    expect(archived).toBeGreaterThan(1);
    expect((await app.call('inspect')).body.pending_batches).toBe(100 - archived);
  }, 30_000);

  it('fails closed at the ledger cap and prunes only a bounded expired slice', async () => {
    app = await harness();
    await app.call('fillLedger');
    expect((await app.call('stage', [batch('one')])).status).toBe(503);
    expect((await app.call('inspect')).body).toMatchObject({
      ledger_batches: 250_000,
      pending_batches: 0,
    });
    await app.call('expire');
    expect((await app.call('stage', [batch('one')])).body.accepted).toHaveLength(1);
    expect((await app.call('inspect')).body).toMatchObject({
      ledger_batches: 249_001,
      pending_batches: 1,
    });
  }, 30_000);

  it('looks up durable per-batch stage receipts through restart and expiry', async () => {
    app = await harness();
    const source = batch('receipt-one');
    const identity = {
      app_id: source.app_id,
      environment_id: source.environment_id,
      batch_id: source.batch_id,
    };
    const requestWithPrivateExtra = { ...identity, visitor_hash: 'raw-visitor-id' };
    expect((await app.call('lookupStaged', [requestWithPrivateExtra])).body).toEqual({
      staged: [],
      missing: 1,
    });
    await app.call('stage', [source]);
    await app.restart();
    const found = (await app.call('lookupStaged', [requestWithPrivateExtra])).body;
    expect(found).toEqual({
      staged: [identity],
      missing: 0,
    });
    expect(JSON.stringify(found)).not.toContain('raw-visitor-id');
    expect(
      (await app.call('lookupStaged', [identity, { ...identity, batch_id: 'not-staged' }])).body,
    ).toEqual({ staged: [identity], missing: 1 });
    expect((await app.call('lookupStaged', [identity, identity])).status).toBe(503);
    await app.call('flush');
    expect((await app.call('lookupStaged', [identity])).body).toEqual({
      staged: [identity],
      missing: 0,
    });
    await app.call('expire');
    expect((await app.call('lookupStaged', [identity])).body).toEqual({ staged: [], missing: 1 });
  });

  it('stages once, separates environments, rejects conflicting calls atomically, and arms the alarm', async () => {
    app = await harness();
    const before = Date.now();
    const first = await app.call('stage', [batch('one'), batch('one')]);
    expect(first.body).toEqual({
      accepted: [{ app_id: 'app-one', environment_id: 'production', batch_id: 'one' }],
      duplicates: 1,
    });
    const state = (await app.call('inspect')).body;
    expect(state.pending_batches).toBe(1);
    expect(state.alarm).toBeGreaterThan(before);
    expect(state.alarm).toBeLessThan(Date.now() + 2_000);
    expect((await app.call('stage', [{ ...batch('one'), received_at: 999 }])).body.duplicates).toBe(
      1,
    );
    expect((await app.call('stage', [batch('two'), batch('one', 'changed')])).status).toBe(503);
    expect((await app.call('inspect')).body.pending_batches).toBe(1);
    expect((await app.call('stage', [{ ...batch('other'), workspace: 'another' }])).status).toBe(
      503,
    );
    expect((await app.call('stage', [{ ...batch('one'), environment_id: 'preview' }])).status).toBe(
      200,
    );
    expect((await app.call('inspect')).body.pending_batches).toBe(2);
  });

  it('reproduces the accepted facts digest into the R2 archive and rejects a mismatched queue digest', async () => {
    app = await harness();
    const source = batch('digest-parity');
    const expected = await digestBrowserEventFacts(
      source as unknown as Parameters<typeof digestBrowserEventFacts>[0],
    );
    const result = await app.call('stage', [source]);
    expect(result.status).toBe(200);
    await app.call('flush');
    const objects = (await (await app.bucket()).list()).objects;
    const archived = gunzipSync(
      Buffer.from(await (await (await app.bucket()).get(objects[0]!.key))!.arrayBuffer()),
    )
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(archived[0]).toMatchObject({
      facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
      facts_digest: expected,
    });
    expect(
      (
        await app.call('stage', [
          {
            ...source,
            batch_id: 'mismatched-digest',
            facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
            facts_digest: '0'.repeat(64),
          },
        ])
      ).status,
    ).toBe(503);
  });

  it.each([1, 2] as const)(
    'deduplicates equivalent mixed-version queue deliveries when v%s arrives first',
    async (version) => {
      app = await harness();
      const original = { ...batch('mixed-version'), session_hash: 'original-session' };
      const v2 = { ...original, facts_digest_version: 2 as const };
      const first = version === 1 ? original : v2;
      const second = version === 1 ? v2 : original;
      expect((await app.call('stage', [first, second])).body).toMatchObject({ duplicates: 1 });
      expect((await app.call('stage', [second])).body).toMatchObject({ duplicates: 1 });
      expect((await app.call('inspect')).body.pending_batches).toBe(1);
      expect(
        (await app.call('stage', [{ ...second, session_hash: 'changed-session' }])).status,
      ).toBe(503);
      expect(
        (
          await app.call('stage', [
            {
              ...v2,
              events: [{ ...original.events[0], properties: { plan: 'augmented' } }],
            },
          ])
        ).status,
      ).toBe(503);
      expect((await app.call('flush')).status).toBe(200);
      const bucket = await app.bucket();
      const object = await bucket.get((await bucket.list()).objects[0].key);
      const archived = JSON.parse(gunzipSync(Buffer.from(await object!.arrayBuffer())).toString());
      expect(archived.session_hash).toBe('original-session');
      expect(archived.facts_digest_version).toBe(version);
    },
  );

  it('archives v2 properties and treats reordered property keys as an identical retry', async () => {
    app = await harness();
    const first = batch('rich-v2');
    const events = [
      {
        ...first.events[0],
        type: 'event' as const,
        name: 'purchase',
        properties: { plan: 'pro', seats: 2 },
        value: 29,
      },
    ];
    const accepted = {
      ...first,
      events,
      session_hash: 's',
      facts_digest_version: 2 as const,
      facts_digest: await digestBrowserEventFacts({ ...first, events, session_hash: 's' }, 2),
    };
    expect((await app.call('stage', [accepted])).body.accepted).toHaveLength(1);
    const retry = {
      ...accepted,
      events: [{ ...events[0], properties: { seats: 2, plan: 'pro' } }],
    };
    expect((await app.call('stage', [retry])).body.duplicates).toBe(1);
    expect(
      (await app.call('stage', [{ ...accepted, events: [{ ...events[0], value: 30 }] }])).status,
    ).toBe(503);
    expect((await app.call('flush')).status).toBe(200);
    const bucket = await app.bucket();
    const object = await bucket.get((await bucket.list()).objects[0].key);
    const archived = JSON.parse(gunzipSync(Buffer.from(await object!.arrayBuffer())).toString());
    expect(archived).toMatchObject({
      facts_digest_version: 2,
      facts_digest: accepted.facts_digest,
      events: [{ properties: { plan: 'pro', seats: 2 }, value: 29 }],
    });
  });

  it('indexes event India days only after verified upload, including late and multi-day facts', async () => {
    app = await harness();
    const first = Date.UTC(2026, 0, 1, 18, 29);
    const second = Date.UTC(2026, 0, 1, 18, 30);
    const multiDay = {
      ...batch('multi-day'),
      events: [
        { ...batch('multi-day').events[0], timestamp: first },
        {
          ...batch('multi-day').events[0],
          event_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          timestamp: second,
        },
      ],
    };
    expect((await app.call('stage', [multiDay])).status).toBe(200);
    expect((await app.call('listDay', { day: '2026-01-01', limit: 10 })).body.segments).toEqual([]);
    expect(
      (
        await app.call('lookupBatch', {
          app_id: 'app-one',
          environment_id: 'production',
          batch_id: 'multi-day',
        })
      ).body,
    ).toBeNull();
    await app.call('fault', 'before');
    expect((await app.call('flush')).status).toBe(503);
    expect((await app.call('listDay', { day: '2026-01-01', limit: 10 })).body.segments).toEqual([]);
    await app.call('fault', 'none');
    expect((await app.call('flush')).status).toBe(200);
    const dayOne = (await app.call('listDay', { day: '2026-01-01', limit: 10 })).body;
    const dayTwo = (await app.call('listDay', { day: '2026-01-02', limit: 10 })).body;
    expect(dayOne.segments).toHaveLength(1);
    expect(dayTwo.segments).toEqual(dayOne.segments);
    expect(
      (
        await app.call('lookupBatch', {
          app_id: 'app-one',
          environment_id: 'production',
          batch_id: 'multi-day',
        })
      ).body,
    ).toMatchObject((dayOne.segments as Array<{ segment_id: string; object_key: string }>)[0]);
    expect((dayOne.segments as Array<{ object_key: string }>)[0]!.object_key).toMatch(
      /^browser-v2\/\d{4}\/\d{2}\/\d{2}\//,
    );
  });

  it('paginates index reads at a hard limit and expires old lookup rows', async () => {
    app = await harness();
    const lateTimestamp = Date.UTC(2026, 0, 1, 18, 30);
    for (const id of ['one', 'two']) {
      const source = batch(id);
      source.events[0]!.timestamp = lateTimestamp;
      await app.call('stage', [source]);
      await app.call('flush');
    }
    const first = (await app.call('listDay', { day: '2026-01-02', limit: 1 })).body;
    expect(first.segments).toHaveLength(1);
    expect(first.next_cursor).toEqual({
      event_day: '2026-01-02',
      object_key: (first.segments as Array<{ object_key: string }>)[0]!.object_key,
      snapshot_sequence: first.snapshot_sequence,
    });
    await app.call('insertConcurrentDaySegment', '2026-01-02');
    const second = (
      await app.call('listDay', { day: '2026-01-02', cursor: first.next_cursor, limit: 1 })
    ).body;
    expect(second.segments).toHaveLength(1);
    expect(second.segments).not.toContainEqual({
      segment_id: 'concurrent-segment',
      object_key: '!concurrent-after-first-page',
    });
    expect(second.snapshot_sequence).toBe(first.snapshot_sequence);
    expect(second.next_cursor).toBeNull();
    const refreshed = (await app.call('listDay', { day: '2026-01-02', limit: 1 })).body;
    expect(Number(refreshed.snapshot_sequence)).toBeGreaterThan(Number(first.snapshot_sequence));
    expect(refreshed.segments).toEqual([
      { segment_id: 'concurrent-segment', object_key: '!concurrent-after-first-page' },
    ]);
    expect((await app.call('listDay', { day: '2026-01-02', limit: 101 })).status).toBe(503);
    expect((await app.call('listDay', { day: '2026-02-30', limit: 1 })).status).toBe(503);
    await app.call('expireDayIndex');
    expect((await app.call('listDay', { day: '2026-01-02', limit: 1 })).body.segments).toEqual([]);
    expect((await app.call('inspect')).body.dayIndex).toEqual([]);
    await app.call('expireBatchIndex');
    expect(
      (
        await app.call('lookupBatch', {
          app_id: 'app-one',
          environment_id: 'production',
          batch_id: 'one',
        })
      ).body,
    ).toBeNull();
  });

  it('preserves sealed membership across upload failure and process restart', async () => {
    app = await harness();
    await app.call('stage', [batch('one')]);
    await app.call('fault', 'before');
    expect((await app.call('flush')).status).toBe(503);
    const failed = (await app.call('inspect')).body;
    expect(failed.pending_batches).toBe(1);
    expect((await (await app.bucket()).list()).objects).toHaveLength(0);
    await app.restart();
    expect((await app.call('stage', [batch('one')])).body.duplicates).toBe(1);
    await app.call('stage', [batch('two')]);
    expect((await app.call('inspect')).body.segments).toEqual(failed.segments);
    await app.call('fault', 'none');
    expect(await app.call('flush')).toEqual({ status: 200, body: null });
    expect((await app.call('inspect')).body.pending_batches).toBe(1);
    const bucket = await app.bucket();
    const object = await bucket.get(
      (failed.segments as Array<{ object_key: string }>)[0].object_key,
    );
    const firstBatch = batch('one');
    expect(JSON.parse(gunzipSync(Buffer.from(await object!.arrayBuffer())).toString())).toEqual({
      ...firstBatch,
      facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
      facts_digest: await digestBrowserEventFacts(
        firstBatch as unknown as Parameters<typeof digestBrowserEventFacts>[0],
      ),
    });
    expect(object!.httpMetadata).toMatchObject({
      contentType: 'application/x-ndjson',
      contentEncoding: 'gzip',
    });
    await app.call('flush');
    expect((await bucket.list()).objects).toHaveLength(2);
    expect((await app.call('inspect')).body.pending_batches).toBe(0);
  }, 30_000);

  it('reuses one immutable object after successful PUT with a lost response, retaining dedupe for 31 days', async () => {
    app = await harness();
    await app.call('stage', [batch('one')]);
    await app.call('fault', 'after');
    expect((await app.call('flush')).status).toBe(503);
    const original = (await (await app.bucket()).list()).objects.map(({ key, etag }) => ({
      key,
      etag,
    }));
    expect(original).toHaveLength(1);
    expect(original[0].key).toMatch(/^browser-v2\/\d{4}\/\d{2}\/\d{2}\/[^/]+\/[^/]+\.jsonl\.gz$/);
    await app.restart();
    await app.call('fault', 'none');
    expect(await app.call('flush')).toEqual({ status: 200, body: null });
    const objects = (await (await app.bucket()).list()).objects;
    expect(objects.map(({ key, etag }) => ({ key, etag }))).toEqual(
      original.map(({ key, etag }) => ({ key, etag })),
    );
    const state = (await app.call('inspect')).body;
    expect(state).toMatchObject({ pending_batches: 0, ledger_batches: 1, segments: [] });
    expect(state.lastPutCreated).toBe(false);
    expect(state.dayIndex).toHaveLength(1);
    expect(state.batchIndex).toHaveLength(1);
    expect(state.expiry).toBeGreaterThan(Date.now() + 30 * 86_400_000);
    expect((await app.call('stage', [batch('one')])).body.duplicates).toBe(1);
    await app.call('expire');
    expect((await app.call('stage', [batch('one')])).body.duplicates).toBe(1);
  }, 30_000);

  it('rejects oversize and whole calls at the pending batch cap without partial acceptance', async () => {
    app = await harness();
    expect((await app.call('stage', [batch('large', 'x'.repeat(65_536))])).status).toBe(503);
    expect(
      (
        await app.call(
          'stage',
          Array.from({ length: 101 }, (_, n) => batch(String(n))),
        )
      ).status,
    ).toBe(503);
    for (let page = 0; page < 10; page++) {
      expect(
        (
          await app.call(
            'stage',
            Array.from({ length: 100 }, (_, n) => batch(String(page * 100 + n))),
          )
        ).status,
      ).toBe(200);
    }
    const before = (await app.call('inspect')).body;
    expect(before.pending_batches).toBe(1000);
    expect(
      (
        await app.call(
          'stage',
          Array.from({ length: 25 }, (_, n) => batch(String(1000 + n))),
        )
      ).status,
    ).toBe(503);
    expect((await app.call('inspect')).body).toEqual(before);
    expect((await app.call('stage', [batch('0')])).body.duplicates).toBe(1);
  }, 30_000);

  it('retains staged facts after a conflicting immutable object and recovers only with matching bytes', async () => {
    app = await harness();
    await app.call('stage', [batch('one')]);
    await app.call('fault', 'after');
    expect((await app.call('flush')).status).toBe(503);
    let bucket = await app.bucket();
    const key = (await bucket.list()).objects[0].key;
    const original = await (await bucket.get(key))!.arrayBuffer();
    const corrupted = new Uint8Array(original.slice(0));
    corrupted[corrupted.length - 1] ^= 1;
    await bucket.put(key, corrupted);
    await app.restart();
    bucket = await app.bucket();
    await app.call('fault', 'none');
    expect((await app.call('flush')).body.error).toContain('checksum mismatch');
    expect((await app.call('inspect')).body).toMatchObject({ pending_batches: 1, expiry: null });
    expect((await app.call('stage', [batch('one')])).body.duplicates).toBe(1);
    await bucket.put(key, 'wrong-size');
    expect((await app.call('flush')).body.error).toContain('size mismatch');
    expect((await app.call('inspect')).body.pending_batches).toBe(1);
    await bucket.put(key, original);
    expect(await app.call('flush')).toEqual({ status: 200, body: null });
    expect((await app.call('inspect')).body.pending_batches).toBe(0);
  }, 30_000);

  it('atomically archives a contract-valid manifest with event-time bounds, counts and a verifiable checksum', async () => {
    app = await harness();
    const first = batch('one', 'unicode-雪');
    const second = batch('two');
    second.events[0].timestamp = 50;
    second.events.push({ ...second.events[0], timestamp: 200 });
    await app.call('stage', [first, second]);
    expect(await app.call('flush')).toEqual({ status: 200, body: null });
    const bucket = await app.bucket();
    const key = (await bucket.list()).objects[0].key;
    const object = (await bucket.get(key))!;
    const bytes = Buffer.from(await object.arrayBuffer());
    const manifest = ArchiveSegmentManifestV1.parse(JSON.parse(object.customMetadata!.manifest));
    expect(manifest).toMatchObject({
      object_key: key,
      workspace_id: 'workspace-one',
      row_count: 2,
      event_count: 3,
      min_event_at: 50,
      max_event_at: 200,
      state: 'active',
      content_sha256: createHash('sha256').update(bytes).digest('hex'),
      compressed_bytes: bytes.byteLength,
      uncompressed_bytes: gunzipSync(bytes).byteLength,
    });
    expect(manifest.created_at).toBeLessThanOrEqual(Date.now());
    expect((await app.call('inspect')).body.pending_batches).toBe(0);
  });

  it.each(['get-missing', 'get-unavailable'])(
    'keeps staging when an existing object cannot be verified: %s',
    async (fault) => {
      app = await harness();
      await app.call('stage', [batch('one')]);
      await app.call('fault', 'after');
      expect((await app.call('flush')).status).toBe(503);
      await app.call('fault', fault);
      expect((await app.call('flush')).status).toBe(503);
      expect((await app.call('inspect')).body).toMatchObject({ pending_batches: 1, expiry: null });
      await app.call('fault', 'none');
      expect(await app.call('flush')).toEqual({ status: 200, body: null });
      expect((await app.call('inspect')).body.pending_batches).toBe(0);
    },
  );
});

function unitArchive(withAnalytics = false) {
  const db = new DatabaseSync(':memory:');
  const statements: string[] = [];
  let alarm: number | null = null;
  let ready = Promise.resolve();
  const objects = new Map<string, ArrayBuffer>();
  const metadata = new Map<string, Record<string, string>>();
  const put = vi.fn(async (key: string, data: ArrayBuffer, options?: R2PutOptions) => {
    if (objects.has(key)) return null;
    objects.set(key, data);
    metadata.set(key, options?.customMetadata ?? {});
    return { key };
  });
  const get = vi.fn(async (key: string) => {
    const data = objects.get(key);
    if (!data) return null;
    return {
      size: data.byteLength,
      customMetadata: metadata.get(key),
      body: new Blob([data]).stream(),
      arrayBuffer: async () => data,
    };
  });
  const writeDataPoint = vi.fn();
  const storage = {
    sql: {
      exec(query: string, ...bindings: (string | number | null)[]) {
        statements.push(query);
        if (query.includes('CREATE TABLE')) {
          db.exec(query);
          return { toArray: () => [], one: () => undefined };
        }
        const rows = db.prepare(query).all(...bindings);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    getAlarm: async () => alarm,
    setAlarm: async (value: number) => {
      alarm = value;
    },
    sync: vi.fn(async () => {}),
    transactionSync<T>(run: () => T): T {
      db.exec('BEGIN');
      try {
        const value = run();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const ctx = {
    storage,
    id: { name: 'workspace-one:browser-archive-v1:0', toString: () => 'unit-shard' },
    blockConcurrencyWhile(run: () => Promise<void>) {
      ready = run();
    },
  };
  const create = () =>
    new BrowserArchive(ctx as unknown as DurableObjectState, {
      BROWSER_HISTORY: { put, get } as unknown as Pick<R2Bucket, 'put' | 'get' | 'list' | 'delete'>,
      ...(withAnalytics ? { BROWSER_ANALYTICS: { writeDataPoint } } : {}),
    });
  const archive = create();
  return {
    archive,
    create,
    db,
    statements,
    objects,
    metadata,
    get,
    put,
    writeDataPoint,
    storage,
    ready: () => ready,
    clearAlarm: () => {
      alarm = null;
    },
  };
}

const collected = (id: string) => batch(id) as unknown as CollectedBrowserBatch;

describe('BrowserArchive role boundaries', () => {
  it('constructs diagnostics without producer SQL or scheduling and guards every producer entry', async () => {
    const id = crypto.randomUUID();
    const ctx = {
      id: { name: 'browser-native-audit-v1:' + id },
      storage: {
        get sql() {
          throw new Error('producer SQL touched');
        },
      },
      blockConcurrencyWhile() {
        throw new Error('producer scheduling touched');
      },
    };
    const archive = new BrowserArchive(ctx as unknown as DurableObjectState, {
      BROWSER_HISTORY: {} as R2Bucket,
    });
    await expect(archive.stage([])).rejects.toThrow('producer role');
    await expect(archive.lookupStaged([])).rejects.toThrow('producer role');
    expect(() => archive.status()).toThrow('producer role');
    expect(() => archive.archiveSegmentsForEventDay('2026-11-12')).toThrow('producer role');
    expect(() =>
      archive.archiveSegmentsForScope({ app_id: 'a', environment_id: 'e', from: 1, to: 2 }),
    ).toThrow('producer role');
    await expect(archive.reindexScopeSegments('2026-11-12', null, 'w')).rejects.toThrow(
      'producer role',
    );
    expect(() => archive.archiveSegmentForBatch('a', 'e', 'b')).toThrow('producer role');
    await expect(archive.flush()).rejects.toThrow('producer role');
    await archive.alarm();
    const scope = {
      workspace: 'w',
      app_id: 'a',
      environment_id: 'e',
      day: new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10),
    };
    expect(archive.startNativeAudit(id, scope)).toMatchObject({ outcome: 'running' });
    expect(archive.nativeAuditStatus(id, scope)).toMatchObject({ outcome: 'running' });
    expect(await archive.advanceNativeAudit(id, scope, 0)).toMatchObject({
      outcome: 'unknown',
      reasons: ['source_unavailable'],
    });
    expect(() => archive.startNativeAudit(crypto.randomUUID(), scope)).toThrow('diagnostic role');
    const invalid = new BrowserArchive({ ...ctx, id: {} } as unknown as DurableObjectState, {
      BROWSER_HISTORY: {} as R2Bucket,
    });
    await invalid.alarm();
    expect(() => invalid.nativeAuditStatus(id, scope)).toThrow('diagnostic role');
  });
});

describe('BrowserArchive instrumented SQLite coverage and counter invariants', () => {
  let unit: ReturnType<typeof unitArchive>;
  afterEach(() => {
    unit?.db.close();
    vi.restoreAllMocks();
  });

  it('keeps full-day reads bounded below 201 objects without relaxing other windows or index deadlines', async () => {
    unit = unitArchive();
    await unit.ready();
    const day = 86400000;
    const query = { app_id: 'app-one', environment_id: 'production', range: '24h' as const };
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const body = JSON.stringify(batch('sample')) + '\n';
    const compressed = Uint8Array.from(gzipSync(body)).buffer;
    const refs = Array.from({ length: 200 }, (_, n) => ({
      segment_id: String(n),
      object_key: 'test-' + n,
    }));
    for (const ref of refs)
      await persistArchiveSegment(
        { put: unit.put } as unknown as Pick<R2Bucket, 'put' | 'get'>,
        ref.object_key,
        body,
        compressed,
      );
    let count = 0,
      active = 0,
      peak = 0;
    let slowIndex = false;
    const env = {
      BROWSER_ARCHIVE: {
        getByName(name: string) {
          const shard = Number(name.split(':').at(-1));
          return {
            archiveSegmentsForScope: async () => {
              if (shard === 15 && slowIndex) clock.mockReturnValue(15001);
              return {
                segments: refs.slice(0, count).filter((_, i) => i % 16 === shard),
                next_cursor: null,
              };
            },
          };
        },
      },
      BROWSER_HISTORY: {
        get: async (key: string) => {
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          clock.mockReturnValue(17000);
          active--;
          return unit.get(key);
        },
      },
    } as unknown as BrowserEnvironment;
    for (count of [1, 64, 200]) {
      clock.mockReturnValue(0);
      peak = 0;
      unit.get.mockClear();
      expect(await readConversionArchive(env, 'workspace-one', query, 0, day)).toHaveLength(count);
      expect(unit.get).toHaveBeenCalledTimes(count);
      expect(peak).toBe(Math.min(count, 6));
    }
    count = 64;
    for (const range of ['1h', '7d', '30d'] as const) {
      clock.mockReturnValue(0);
      unit.get.mockClear();
      await expect(
        readConversionArchive(env, 'workspace-one', { ...query, range }, 0, day),
      ).rejects.toThrow('time limit');
      expect(unit.get).toHaveBeenCalledTimes(1);
    }
    unit.get.mockClear();
    clock.mockReturnValue(0);
    slowIndex = true;
    await expect(readConversionArchive(env, 'workspace-one', query, 0, day)).rejects.toThrow(
      'time limit',
    );
    expect(unit.get).not.toHaveBeenCalled();
  });

  it('verifies one dense day with bounded concurrency, exact cross-shard identity and no partial fallback', async () => {
    unit = unitArchive();
    await unit.ready();
    const query = { app_id: 'app-one', environment_id: 'production', range: '24h' as const };
    const refs = Array.from({ length: 801 }, (_, n) => ({
      segment_id: String(n),
      object_key: 'object-' + n,
    }));
    let count = 801;
    // Block the first GET until another reader has started the seventh.
    // A fixed wave, even of six, cannot make progress here.
    let resume!: () => void;
    const stalled = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let expired = false;
    let active = 0,
      peak = 0;
    const env = {
      BROWSER_ARCHIVE: {
        getByName(name: string) {
          const shard = Number(name.split(':').at(-1));
          return {
            archiveSegmentsForScope: async () => ({
              segments: refs
                .slice(0, count)
                .filter((_, i) => i % 16 === shard || (i === 0 && shard === 1)),
              next_cursor: null,
            }),
          };
        },
      },
      BROWSER_HISTORY: {
        get: async (key: string) => {
          peak = Math.max(peak, ++active);
          try {
            if (expired) clock.mockReturnValue(40001);
            if (key === 'object-0') await stalled;
            if (key === 'object-96') {
              clock.mockReturnValue(27000);
              resume();
            }
            return await unit.get(key);
          } finally {
            active--;
          }
        },
      },
    } as unknown as BrowserEnvironment;
    const budget = { objects: 0, bytes: 0 };
    const read = () => readConversionArchive(env, 'workspace-one', query, 0, 86400000, budget);
    await expect(read()).rejects.toThrow('segment limit');
    await expect(
      readConversionArchive(env, 'workspace-one', { ...query, range: '7d' }, 0, 7 * 86400000),
    ).rejects.toThrow('segment limit');
    expect(unit.get).not.toHaveBeenCalled();
    count = 800;
    let bytes = 0;
    for (const { segment_id: id, object_key: key } of refs.slice(0, count)) {
      const row = { ...batch(id), session_hash: 'shared', visitor_hash: 'one' };
      row.events[0]!.event_id = id;
      const body = JSON.stringify(row) + '\n';
      bytes += Buffer.byteLength(body);
      await persistArchiveSegment(
        { put: unit.put } as unknown as Pick<R2Bucket, 'put' | 'get'>,
        key,
        body,
        Uint8Array.from(gzipSync(body)).buffer,
      );
    }
    const batches = await read();
    expect(batches).toHaveLength(800);
    expect(batches.slice(0, 7).map((row) => row.batch_id)).toEqual([
      '0',
      '16',
      '32',
      '48',
      '64',
      '80',
      '96',
    ]);
    expect(unit.get).toHaveBeenCalledTimes(800);
    expect(peak).toBe(6);
    expect(budget).toEqual({ objects: 800, bytes });
    expect(
      evaluateConversions({
        batches,
        query,
        from: 0,
        to: 86400000,
        source: 'archive',
        complete: false,
        coverage_note: 'Observed only',
        definitions: [],
      }),
    ).toMatchObject({ visitors: 1, sessions: 1, complete: false, conflicting_events: 0 });
    const original = unit.objects.get('object-0')!;
    unit.objects.delete('object-0');
    unit.get.mockClear();
    await expect(read()).rejects.toThrow('Combined conversion segment limit');
    expect(unit.get).not.toHaveBeenCalled();
    budget.objects = 0;
    budget.bytes = 0;
    await expect(read()).rejects.toThrow('missing segment');
    expect(unit.get).toHaveBeenCalledTimes(6);
    unit.get.mockClear();
    budget.objects = 0;
    expired = true;
    clock.mockReturnValue(0);
    unit.objects.set('object-0', original);
    await expect(read()).rejects.toThrow('time limit');
    expect(unit.get).toHaveBeenCalledTimes(1);
  });

  it('repairs retained legacy candidates in fixed slices without changing archive bytes or counters', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    const row = {
      ...collected('legacy'),
      app_id: 'other',
      events: [{ ...collected('x').events[0]!, timestamp: now }],
    };
    await unit.archive.stage([row]);
    await unit.archive.flush();
    const originalKey = [...unit.objects.keys()][0]!;
    const originalBytes = unit.objects.get(originalKey)!;
    const originalMetadata = unit.metadata.get(originalKey)!;
    unit.db.exec('DELETE FROM archive_scope_segments; DELETE FROM archive_day_segments');
    for (let n = 0; n < 225; n++) {
      const key = `legacy-${String(n).padStart(3, '0')}`;
      const manifest = JSON.parse(originalMetadata.manifest!);
      unit.objects.set(key, originalBytes);
      unit.metadata.set(key, { manifest: JSON.stringify({ ...manifest, object_key: key }) });
      unit.db
        .prepare(
          'INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)',
        )
        .run(day, key, key, now - 1000);
    }
    const scope = {
      app_id: 'app-one',
      environment_id: 'production',
      from: now - 1000,
      to: now + 1000,
    };
    const first = unit.archive.archiveSegmentsForScope(scope);
    expect(first.segments).toHaveLength(100);
    expect(first.next_cursor).not.toBeNull();
    await unit.archive.stage([{ ...row, app_id: 'app-one', batch_id: 'matching' }]);
    await unit.archive.flush();
    const matchingKey = [...unit.objects.keys()].at(-1)!;
    unit.db.prepare('DELETE FROM archive_scope_segments WHERE object_key = ?').run(matchingKey);
    const { env, get } = {
      env: {
        BROWSER_ARCHIVE: {
          getByName: () => ({
            archiveSegmentsForScope: async (
              ...args: Parameters<BrowserArchive['archiveSegmentsForScope']>
            ) => unit.archive.archiveSegmentsForScope(...args),
          }),
        },
        BROWSER_HISTORY: { get: unit.get },
      } as unknown as BrowserEnvironment,
      get: unit.get,
    };
    await expect(
      readConversionArchive(env, 'workspace-one', { ...scope, range: '1h' }, scope.from, scope.to),
    ).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    const before = unit.archive.status();
    const repair = unit.archive;
    let cursor: import('../src/browser-archive.js').ArchiveDayIndexCursor | null = null;
    let slices = 0;
    do {
      const result = await repair.reindexScopeSegments(day, cursor, 'workspace-one');
      expect(result.checked).toBeLessThanOrEqual(3);
      expect(result.complete).toBe(false);
      cursor = result.next_cursor;
      slices++;
    } while (cursor);
    expect(slices).toBe(76);
    expect(unit.archive.archiveSegmentsForScope(scope).segments).toEqual([
      { segment_id: expect.any(String), object_key: matchingKey },
    ]);
    expect(
      await readConversionArchive(
        env,
        'workspace-one',
        { ...scope, range: '1h' },
        scope.from,
        scope.to,
      ),
    ).toMatchObject([{ app_id: 'app-one', batch_id: 'matching', events: [{ timestamp: now }] }]);
    expect(unit.archive.status()).toEqual(before);
    expect(unit.objects.get(originalKey)).toEqual(originalBytes);
    expect(unit.metadata.get(originalKey)).toEqual(originalMetadata);
    expect(
      unit.db
        .prepare('SELECT DISTINCT indexed_at FROM archive_scope_segments WHERE object_key LIKE ?')
        .all('legacy-%'),
    ).toEqual([{ indexed_at: now - 1000 }]);
  });

  it('treats expired scope metadata as unknown even when only some physical rows survive pruning', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    unit.db
      .prepare(
        'INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)',
      )
      .run(day, 'one', 'one', now);
    unit.db
      .prepare('INSERT INTO archive_scope_segments VALUES (?, ?, ?, ?, ?, ?)')
      .run('one', 'other', 'production', now, now, 1);
    expect(
      unit.archive.archiveSegmentsForScope({
        app_id: 'app-one',
        environment_id: 'production',
        from: now - 1000,
        to: now + 1000,
      }).segments,
    ).toEqual([{ segment_id: 'one', object_key: 'one' }]);
  });

  it('replaces mixed-scope maps atomically and invalidates unverified derived metadata', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    const one = { ...collected('one'), events: [{ ...collected('x').events[0]!, timestamp: now }] };
    await unit.archive.stage([one, { ...one, batch_id: 'two', app_id: 'other' }]);
    await unit.archive.flush();
    const key = [...unit.objects.keys()][0]!;
    const metadata = unit.metadata.get(key)!;
    const bytes = unit.objects.get(key)!;
    const before = unit.archive.status();
    unit.db.prepare('DELETE FROM archive_scope_segments WHERE app_id = ?').run('other');
    const partial = () =>
      unit.db.prepare('SELECT * FROM archive_scope_segments ORDER BY app_id').all();
    unit.metadata.set(key, {});
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 0,
      failed: [{ offset: 0, reason: 'archive_integrity' }],
    });
    expect(partial()).toEqual([]);
    unit.metadata.set(key, metadata);
    unit.objects.set(key, new Uint8Array(bytes.byteLength).buffer);
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 0,
      failed: [{ offset: 0, reason: 'archive_integrity' }],
    });
    expect(partial()).toEqual([]);
    unit.objects.delete(key);
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      failed: [{ offset: 0, reason: 'archive_integrity' }],
    });
    expect(partial()).toEqual([]);
    unit.objects.set(key, bytes);
    unit.db.exec(
      `CREATE TRIGGER fail_scope BEFORE INSERT ON archive_scope_segments WHEN NEW.app_id = 'other' BEGIN SELECT RAISE(ABORT, 'injected scope failure'); END;`,
    );
    await expect(unit.archive.reindexScopeSegments(day, null, 'workspace-one')).rejects.toThrow(
      'injected scope failure',
    );
    expect(partial()).toEqual([]);
    unit.db.exec('DROP TRIGGER fail_scope');
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      checked: 1,
      indexed: 1,
      next_cursor: null,
      complete: false,
    });
    expect(partial()).toHaveLength(2);
    const lookup = unit.statements.find((sql) => sql.includes('MAX(CASE WHEN event_day'))!;
    const plan = unit.db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all(day, 'one', 1000, key, 0);
    expect(plan.some((row) => String(row.detail).includes('archive_day_segments_object'))).toBe(
      true,
    );
    const repaired = partial();
    const restarted = unit.create();
    await unit.ready();
    await restarted.reindexScopeSegments(day, null, 'workspace-one');
    expect(partial()).toEqual(repaired);
    expect(unit.archive.status()).toEqual(before);
    expect(unit.objects.get(key)).toEqual(bytes);
    expect(unit.metadata.get(key)).toEqual(metadata);
  });

  it('validates before I/O, handles empty shards, and fences concurrent changes and reads', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    unit.statements.length = 0;
    await expect(
      unit.archive.reindexScopeSegments('2026-02-30', null, 'workspace-one'),
    ).rejects.toThrow('request');
    await expect(
      unit.archive.reindexScopeSegments(
        day,
        { event_day: '2026-01-01', object_key: 'x', snapshot_sequence: 1 },
        'workspace-one',
      ),
    ).rejects.toThrow('request');
    expect(unit.statements).toEqual([]);
    expect(unit.get).not.toHaveBeenCalled();
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      checked: 0,
      indexed: 0,
      next_cursor: null,
    });
    expect(unit.db.prepare('SELECT workspace FROM archive_meta').get()!.workspace).toBeNull();
    await unit.archive.stage([
      { ...collected('one'), events: [{ ...collected('x').events[0]!, timestamp: now }] },
    ]);
    await unit.archive.flush();
    await expect(unit.archive.reindexScopeSegments(day, null, 'foreign')).rejects.toThrow(
      'workspace',
    );
    const read = unit.get.getMockImplementation()!;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    unit.get.mockImplementationOnce(async (key) => {
      await waiting;
      return read(key);
    });
    const pending = unit.archive.reindexScopeSegments(day, null, 'workspace-one');
    await expect(unit.archive.reindexScopeSegments(day, null, 'workspace-one')).rejects.toThrow(
      'already running',
    );
    unit.db.exec('DELETE FROM archive_day_segments');
    release();
    await expect(pending).rejects.toThrow('no longer retained');
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      checked: 0,
    });
  });

  it('keeps a cursor high-water across new flushes and never renews retained scope age', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    for (let n = 0; n < 4; n++) {
      await unit.archive.stage([
        { ...collected(String(n)), events: [{ ...collected('x').events[0]!, timestamp: now }] },
      ]);
      await unit.archive.flush();
    }
    unit.db.prepare('UPDATE archive_day_segments SET indexed_at = ?').run(now - 1000);
    unit.db.exec('DELETE FROM archive_scope_segments');
    const first = await unit.archive.reindexScopeSegments(day, null, 'workspace-one');
    expect(first).toMatchObject({ checked: 3, indexed: 3 });
    expect(first.next_cursor).not.toBeNull();
    await unit.archive.stage([
      { ...collected('concurrent'), events: [{ ...collected('x').events[0]!, timestamp: now }] },
    ]);
    await unit.archive.flush();
    const restarted = unit.create();
    await unit.ready();
    const second = await restarted.reindexScopeSegments(day, first.next_cursor, 'workspace-one');
    expect(second).toMatchObject({
      checked: 1,
      indexed: 1,
      next_cursor: null,
      snapshot_sequence: first.snapshot_sequence,
    });
    const ages = unit.db
      .prepare('SELECT indexed_at FROM archive_scope_segments WHERE indexed_at = ?')
      .all(now - 1000);
    expect(ages).toHaveLength(4);
    unit.db.exec(
      'UPDATE archive_day_segments SET indexed_at = 1; UPDATE archive_scope_segments SET indexed_at = 1',
    );
    expect(await restarted.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      checked: 0,
    });
    expect(unit.db.prepare('SELECT COUNT(*) AS count FROM archive_day_segments').get()!.count).toBe(
      5,
    );
  });

  it('rejects oversized verified row maps and workspace changes without replacing metadata', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    const row = { ...collected('one'), events: [{ ...collected('x').events[0]!, timestamp: now }] };
    await unit.archive.stage([row]);
    await unit.archive.flush();
    const before = unit.db.prepare('SELECT * FROM archive_scope_segments').all();
    const key = [...unit.objects.keys()][0]!;
    const read = unit.get.getMockImplementation()!;
    unit.get.mockImplementationOnce(async (objectKey) => {
      const result = await read(objectKey);
      unit.db.prepare('UPDATE archive_meta SET workspace = ?').run('foreign');
      return result;
    });
    await expect(unit.archive.reindexScopeSegments(day, null, 'workspace-one')).rejects.toThrow(
      'no longer retained',
    );
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual(before);
    unit.db.prepare('UPDATE archive_meta SET workspace = ?').run('workspace-one');
    const body =
      Array.from({ length: 1025 }, (_, n) => JSON.stringify({ ...row, batch_id: String(n) })).join(
        '\n',
      ) + '\n';
    const compressed = await new Response(
      new Blob([body]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    unit.objects.delete(key);
    await persistArchiveSegment(
      { put: unit.put } as unknown as Pick<R2Bucket, 'put' | 'get'>,
      key,
      body,
      compressed,
    );
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 0,
      failed: [{ offset: 0, reason: 'object_limit' }],
    });
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual([]);
  });

  it('returns partial progress after a later failure and rejects elapsed reads before publication', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    await unit.archive.stage([
      { ...collected('one'), events: [{ ...collected('x').events[0]!, timestamp: now }] },
    ]);
    await unit.archive.flush();
    const key = [...unit.objects.keys()][0]!;
    unit.db.exec('DELETE FROM archive_scope_segments');
    const read = unit.get.getMockImplementation()!;
    const clock = performance.now();
    const time = vi.spyOn(performance, 'now').mockReturnValue(clock);
    unit.get.mockImplementationOnce(async (objectKey) => {
      const object = await read(objectKey);
      time.mockReturnValue(clock + 15_001);
      return object;
    });
    await expect(unit.archive.reindexScopeSegments(day, null, 'workspace-one')).rejects.toThrow(
      'time limit',
    );
    time.mockRestore();
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual([]);
    unit.db
      .prepare(
        'INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)',
      )
      .run(day, 'missing', `${key}~missing`, now);
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 1,
      failed: [{ offset: 1, reason: 'archive_integrity' }],
      next_cursor: null,
    });
    const committed = unit.db.prepare('SELECT * FROM archive_scope_segments').all();
    expect(committed).toHaveLength(1);
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 1,
      failed: [{ offset: 1, reason: 'archive_integrity' }],
      next_cursor: null,
    });
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual(committed);
  });

  it('continues past an unreadable middle object and page while retaining unknown report candidates', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    await unit.archive.stage([
      {
        ...collected('one'),
        app_id: 'other',
        events: [{ ...collected('x').events[0]!, timestamp: now }],
      },
    ]);
    await unit.archive.flush();
    const originalKey = [...unit.objects.keys()][0]!;
    const bytes = unit.objects.get(originalKey)!;
    const metadata = unit.metadata.get(originalKey)!;
    unit.db.exec('DELETE FROM archive_day_segments; DELETE FROM archive_scope_segments');
    for (const letter of ['a', 'b', 'c', 'd']) {
      const key = `repair-${letter}`;
      unit.objects.set(key, bytes);
      unit.metadata.set(key, {
        manifest: JSON.stringify({ ...JSON.parse(metadata.manifest!), object_key: key }),
      });
      unit.db
        .prepare(
          'INSERT INTO archive_day_segments (event_day, segment_id, object_key, indexed_at) VALUES (?, ?, ?, ?)',
        )
        .run(day, key, key, now - 1000);
    }
    const badMetadata = unit.metadata.get('repair-b')!;
    unit.metadata.set('repair-b', {});
    unit.db
      .prepare('INSERT INTO archive_scope_segments VALUES (?, ?, ?, ?, ?, ?)')
      .run('repair-b', 'other', 'production', now, now, now - 1000);
    const first = await unit.archive.reindexScopeSegments(day, null, 'workspace-one');
    expect(first).toMatchObject({
      checked: 3,
      indexed: 2,
      failed: [{ offset: 1, reason: 'archive_integrity' }],
      complete: false,
    });
    expect(first.next_cursor?.object_key).toBe('repair-c');
    expect(
      unit.db.prepare('SELECT object_key FROM archive_scope_segments ORDER BY object_key').all(),
    ).toEqual([{ object_key: 'repair-a' }, { object_key: 'repair-c' }]);
    const second = await unit.archive.reindexScopeSegments(day, first.next_cursor, 'workspace-one');
    expect(second).toMatchObject({
      checked: 1,
      indexed: 1,
      failed: [],
      next_cursor: null,
      snapshot_sequence: first.snapshot_sequence,
    });
    const query = { app_id: 'app-one', environment_id: 'production', range: '1h' as const };
    const scope = { ...query, from: now - 1000, to: now + 1000 };
    expect(unit.archive.archiveSegmentsForScope(scope).segments).toEqual([
      { segment_id: 'repair-b', object_key: 'repair-b' },
    ]);
    const env = {
      BROWSER_ARCHIVE: {
        getByName: () => ({
          archiveSegmentsForScope: async (
            ...args: Parameters<BrowserArchive['archiveSegmentsForScope']>
          ) => unit.archive.archiveSegmentsForScope(...args),
        }),
      },
      BROWSER_HISTORY: { get: unit.get },
    } as unknown as BrowserEnvironment;
    await expect(
      readConversionArchive(env, 'workspace-one', query, scope.from, scope.to),
    ).rejects.toThrow('manifest');
    unit.metadata.set('repair-b', badMetadata);
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      checked: 3,
      indexed: 3,
      failed: [],
    });
    expect(await readConversionArchive(env, 'workspace-one', query, scope.from, scope.to)).toEqual(
      [],
    );
    expect(unit.objects.get('repair-b')).toEqual(bytes);
    expect(unit.db.prepare('SELECT DISTINCT indexed_at FROM archive_scope_segments').all()).toEqual(
      [{ indexed_at: now - 1000 }],
    );
  });

  it('uses static failure categories for JSON, manifest schema, and unavailable sources', async () => {
    unit = unitArchive();
    await unit.ready();
    const now = Date.now();
    const day = new Date(now + 19800000).toISOString().slice(0, 10);
    await unit.archive.stage([
      { ...collected('one'), events: [{ ...collected('x').events[0]!, timestamp: now }] },
    ]);
    await unit.archive.flush();
    const key = [...unit.objects.keys()][0]!;
    const metadata = unit.metadata.get(key)!;
    unit.db.exec('DELETE FROM archive_scope_segments');
    for (const manifest of ['{', '{}']) {
      unit.metadata.set(key, { manifest });
      expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
        indexed: 0,
        failed: [{ offset: 0, reason: 'archive_integrity' }],
      });
    }
    unit.metadata.set(key, metadata);
    expect((await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).indexed).toBe(1);
    const verified = unit.db.prepare('SELECT * FROM archive_scope_segments').all();
    unit.get.mockRejectedValueOnce(new Error('private object SQL diagnostics'));
    const result = await unit.archive.reindexScopeSegments(day, null, 'workspace-one');
    expect(result).toMatchObject({
      indexed: 0,
      failed: [{ offset: 0, reason: 'source_unavailable' }],
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual(verified);
    unit.db.exec('DELETE FROM archive_scope_segments');
    unit.get.mockRejectedValueOnce(new Error('source unavailable'));
    expect(await unit.archive.reindexScopeSegments(day, null, 'workspace-one')).toMatchObject({
      indexed: 0,
      failed: [{ offset: 0, reason: 'source_unavailable' }],
    });
    expect(unit.db.prepare('SELECT * FROM archive_scope_segments').all()).toEqual([]);
  });

  it('keeps constant-time counters through rollback, duplicate stages, restart, archival and expiry', async () => {
    unit = unitArchive();
    await unit.ready();
    await unit.archive.stage([collected('a'), collected('a')]);
    const staged = unit.archive.status();
    expect(staged).toMatchObject({ pending_batches: 1, ledger_batches: 1 });
    const archivedBatch = collected('a');
    expect(staged.pending_bytes).toBe(
      Buffer.byteLength(
        JSON.stringify({
          ...archivedBatch,
          facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
          facts_digest: await digestBrowserEventFacts(archivedBatch),
        }) + '\n',
      ),
    );
    await expect(
      unit.archive.stage([
        collected('b'),
        { ...collected('a'), events: collected('a').events.concat(collected('a').events) },
      ]),
    ).rejects.toThrow('different events');
    expect(unit.archive.status()).toEqual(staged);
    unit.db.exec(`CREATE TRIGGER fail_second_insert BEFORE INSERT ON archive_seen
      WHEN NEW.identity = '${JSON.stringify(['app-one', 'production', 'c'])}'
      BEGIN SELECT RAISE(ABORT, 'injected SQL failure'); END;`);
    await expect(unit.archive.stage([collected('b'), collected('c')])).rejects.toThrow(
      'injected SQL failure',
    );
    expect(unit.archive.status()).toEqual(staged);
    expect(unit.db.prepare('SELECT COUNT(*) AS count FROM archive_pending').get()!.count).toBe(1);
    unit.db.exec('DROP TABLE archive_counts');
    unit.create();
    await unit.ready();
    expect(unit.archive.status()).toEqual(staged);
    unit.statements.length = 0;
    const restarted = unit.create();
    await unit.ready();
    await restarted.stage([collected('a')]);
    expect(unit.statements.some((sql) => /COUNT\(|SUM\(/.test(sql))).toBe(false);
    await Promise.all([restarted.flush(), restarted.flush()]);
    expect(unit.put).toHaveBeenCalledTimes(1);
    expect(restarted.status()).toEqual({ pending_batches: 0, pending_bytes: 0, ledger_batches: 1 });
    await restarted.flush();
    unit.db.exec('DELETE FROM projection_pending');
    unit.db.exec('UPDATE archive_seen SET expires_at = 1');
    unit.clearAlarm();
    await restarted.alarm();
    expect(restarted.status()).toEqual({ pending_batches: 0, pending_bytes: 0, ledger_batches: 0 });
    expect(unit.storage.sync).toHaveBeenCalledTimes(2);
  });

  it('retains raw data and counters on failed PUT and retries the same sealed membership', async () => {
    unit = unitArchive();
    await unit.ready();
    await unit.archive.stage([collected('a')]);
    unit.put.mockRejectedValueOnce(new Error('unavailable'));
    await expect(unit.archive.flush()).rejects.toThrow('unavailable');
    const failed = unit.archive.status();
    await unit.archive.stage([collected('b')]);
    unit.clearAlarm();
    await unit.archive.alarm();
    expect(unit.put).toHaveBeenCalledTimes(1);
    await unit.archive.flush();
    expect(unit.archive.status()).toMatchObject({ pending_batches: 1, ledger_batches: 2 });
    expect(failed).toMatchObject({ pending_batches: 1, ledger_batches: 1 });
    expect(unit.put.mock.calls[0][0]).toBe(unit.put.mock.calls[1][0]);
    await unit.archive.alarm();
    await unit.archive.flush();
    expect(unit.archive.status().pending_bytes).toBe(0);
    expect(
      [...unit.objects.values()].map(
        (data) => JSON.parse(gunzipSync(Buffer.from(data)).toString()).batch_id,
      ),
    ).toEqual(['a', 'b']);
  });

  it('rejects invalid calls and atomically applies each capacity limit', async () => {
    unit = unitArchive();
    await unit.ready();
    await expect(
      unit.archive.stage(Array.from({ length: 101 }, () => collected('a'))),
    ).rejects.toThrow('100');
    await expect(unit.archive.stage([{ ...collected('a'), batch_id: '' }])).rejects.toThrow(
      'identity',
    );
    await expect(unit.archive.stage([{ ...collected('a'), events: [] }])).rejects.toThrow('events');
    await expect(
      unit.archive.stage([batch('a', 'x'.repeat(65_536)) as unknown as CollectedBrowserBatch]),
    ).rejects.toThrow('64 KiB');
    expect(await unit.archive.stage([])).toEqual({ accepted: [], duplicates: 0 });
    await unit.archive.stage([collected('a')]);
    await expect(unit.archive.stage([{ ...collected('b'), workspace: 'other' }])).rejects.toThrow(
      'workspace',
    );
    for (const column of ['pending_batches', 'pending_bytes', 'ledger_batches']) {
      unit.db.exec(`UPDATE archive_counts SET ${column} = 999999999`);
      const before = unit.archive.status();
      await expect(unit.archive.stage([collected('b')])).rejects.toThrow('capacity');
      expect(unit.archive.status()).toEqual(before);
      expect(unit.db.prepare('SELECT COUNT(*) AS count FROM archive_seen').get()!.count).toBe(1);
      unit.db.exec(`UPDATE archive_counts SET ${column} = 0`);
    }
  });

  it('seals bounded segments and expedites alarms at the byte threshold', async () => {
    unit = unitArchive();
    await unit.ready();
    await unit.archive.stage(
      Array.from(
        { length: 20 },
        (_, n) => batch(String(n), 'x'.repeat(60_000)) as unknown as CollectedBrowserBatch,
      ),
    );
    expect(await unit.storage.getAlarm()).toBeLessThan(Date.now() + 2000);
    await unit.archive.alarm();
    expect(unit.archive.status().pending_batches).toBeGreaterThan(0);
    const raw = gunzipSync(Buffer.from([...unit.objects.values()][0]));
    expect(raw.byteLength).toBeLessThanOrEqual(1024 * 1024);
    await unit.archive.flush();
    expect(unit.archive.status()).toMatchObject({
      pending_batches: 0,
      pending_bytes: 0,
      ledger_batches: 20,
    });
  });
});

describe('BrowserArchive projection outbox', () => {
  it('retains projection work when the analytics binding is unavailable', async () => {
    const unit = unitArchive();
    await unit.ready();
    await unit.archive.stage([collected('missing-binding')]);
    expect(unit.db.prepare('SELECT COUNT(*) AS count FROM projection_pending').get()!.count).toBe(
      1,
    );
    unit.db.close();
  });

  it('runs an early projection alarm without flushing a tiny R2 segment', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    await unit.archive.stage([collected('early-projection')]);
    await unit.archive.alarm();
    expect(unit.writeDataPoint!).toHaveBeenCalledTimes(1);
    expect(unit.put).not.toHaveBeenCalled();
    unit.db.close();
  });

  it('rejects new projection work at its independent bounded backlog', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    unit.db.exec(
      "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 1024) INSERT INTO projection_pending(identity, payload, attempts, next_attempt_at, bytes) SELECT 'full-' || value, '{}', 0, 0, 1 FROM n",
    );
    unit.db.exec('UPDATE projection_counts SET pending_batches = 1024, pending_bytes = 8388608');
    await expect(unit.archive.stage([collected('backlog-full')])).rejects.toThrow('capacity');
    unit.db.close();
  });

  it('deduplicates metadata changes but rejects immutable visitor changes', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    const original = { ...collected('fingerprint'), visitor_hash: 'a'.repeat(64) };
    const digest = await digestBrowserEventFacts(original);
    await unit.archive.stage([
      {
        ...original,
        facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
        facts_digest: digest,
        metadata: { channel: '', device: 'mobile', browser: '', country: '' },
      },
    ]);
    expect(
      (
        await unit.archive.stage([
          {
            ...original,
            facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
            facts_digest: digest,
            metadata: { channel: '', device: 'desktop', browser: '', country: '' },
          },
        ])
      ).duplicates,
    ).toBe(1);
    const changedHash = { ...original, visitor_hash: 'c'.repeat(64) };
    const missingHash = { ...original, visitor_hash: undefined };
    await expect(
      unit.archive.stage([
        {
          ...changedHash,
          facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
          facts_digest: digest,
        },
      ]),
    ).rejects.toThrow('digest mismatch');
    await expect(
      unit.archive.stage([
        {
          ...missingHash,
          facts_digest_version: BROWSER_EVENT_FACTS_DIGEST_VERSION,
          facts_digest: digest,
        },
      ]),
    ).rejects.toThrow('digest mismatch');
    await expect(
      unit.archive.stage([{ ...original, visitor_hash: 'changed-visitor' }]),
    ).rejects.toThrow('identity reused');
    unit.db.close();
  });

  it('does not spin expiry alarms for projection-pending identities', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    await unit.archive.stage([collected('expired-projection')]);
    unit.db.exec('UPDATE archive_seen SET expires_at = 1');
    unit.db
      .prepare('UPDATE projection_pending SET next_attempt_at = ?')
      .run(Date.now() + 60 * 60_000);
    unit.clearAlarm();
    await unit.archive.alarm();
    expect(await unit.storage.getAlarm()).toBeGreaterThan(Date.now() + 59_000);
    unit.db.close();
  });

  it('retains staged projection work across restart and clears it after delivery', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    await unit.archive.stage([collected('outbox')]);
    expect(unit.db.prepare('SELECT COUNT(*) AS count FROM projection_pending').get()!.count).toBe(
      1,
    );
    const restarted = unit.create();
    await unit.ready();
    await restarted.alarm();
    expect(unit.writeDataPoint!).toHaveBeenCalledTimes(1);
    expect(unit.db.prepare('SELECT COUNT(*) AS count FROM projection_pending').get()!.count).toBe(
      0,
    );
    unit.db.close();
  });

  it('keeps failed projection work for a bounded backoff retry', async () => {
    const unit = unitArchive(true);
    await unit.ready();
    unit.writeDataPoint!.mockImplementationOnce(() => {
      throw new Error('projection unavailable');
    });
    await unit.archive.stage([collected('retry-projection')]);
    await unit.archive.alarm();
    const row = unit.db
      .prepare('SELECT attempts, next_attempt_at FROM projection_pending')
      .get() as { attempts: number; next_attempt_at: number };
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_at).toBeGreaterThan(Date.now());
    unit.db.close();
  });
});
