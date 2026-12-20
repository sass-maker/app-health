import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, symlink, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';
import { publishOnce, publisherRequest, type CatalogProjection } from '../src/catalog-publisher.js';
import { publishFleetMetrics } from '../src/fleet-metrics-publisher.js';
import { fleetRegistryIdentity } from '../../../local/fleet-owner/scripts/registry-identity.mjs';

afterEach(() => vi.unstubAllGlobals());
const id = '11111111-1111-4111-8111-111111111111';
const secret = `ahcp_${'a'.repeat(64)}`;
function canonical() {
  return {
    catalogSchemaVersion: 2,
    privateNotes: 'PRIVATE_CANARY',
    projects: ['one', 'two'].map((id) => ({
      id,
      name: id,
      lifecycle: { portfolioStatus: 'active' },
      classification: { kind: 'product', futureForm: 'support-tool' },
      deployment: { authModel: 'local-only' },
      systems: { probe: { scope: 'local', absent: 'PRIVATE_CANARY' } },
      localPath: '/private/canary',
    })),
  };
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'catalog-publisher-test-'));
  const catalog = join(directory, 'projects.json');
  await writeFile(catalog, JSON.stringify(canonical()));
  const config = {
    origin: 'https://health.example.test',
    catalog,
    publisherId: id,
    code: 'A'.repeat(12),
  };
  let hash: string | null = null;
  let count: number | null = null;
  let fail = 0;
  let deviceConsent: unknown;
  const writes: unknown[] = [];
  const calls: { path: string; body: unknown }[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    expect(options?.redirect).toBe('error');
    if (options?.method === 'GET')
      expect(new Headers(options.headers).get('x-app-health-device-mcp-health')).toBe('v1');
    const path = new URL(String(url)).pathname;
    const body = options?.body ? JSON.parse(String(options.body)) : null;
    calls.push({ path, body });
    if (path.endsWith('/error')) return Response.json({ ok: true });
    if (options?.method === 'POST') {
      if (fail) {
        const status = fail;
        fail = 0;
        return Response.json(
          {
            code: status === 409 ? 'conflict' : 'service_unavailable',
            error: 'PRIVATE_SERVER_CANARY',
          },
          { status },
        );
      }
      writes.push(body);
      hash = createHash('sha256')
        .update(JSON.stringify({ projects: body.projects, monitoring: body.monitoring }))
        .digest('hex');
      count = body.projects.length;
      return Response.json({ projection_hash: hash, project_count: count });
    }
    return Response.json({
      state: 'approved',
      publisher_id: id,
      label: 'Mac',
      expires_at: 1,
      projection_hash: hash,
      project_count: count,
      ...(deviceConsent ? { device_mcp_health: deviceConsent } : {}),
    });
  });
  vi.stubGlobal('fetch', fetcher);
  return {
    directory,
    catalog,
    config,
    calls,
    writes,
    fetcher,
    setDeviceConsent: (consent: unknown) => {
      deviceConsent = consent;
    },
    failNext: (status: number) => {
      fail = status;
    },
  };
}

describe('local canonical catalog publisher', () => {
  it('publishes only the shared allowlist, follows removals and avoids unchanged snapshot writes', async () => {
    const f = await fixture();
    expect(await publishOnce(f.config, secret, 0)).toEqual({ state: 'synchronized', count: 2 });
    expect(JSON.stringify(f.writes)).not.toMatch(/PRIVATE_CANARY|localPath|\/private/);
    expect(await publishOnce(f.config, secret, 0)).toEqual({ state: 'current', count: 2 });
    expect(f.writes).toHaveLength(1);
    const next = canonical();
    next.projects.pop();
    await writeFile(f.catalog, JSON.stringify(next));
    expect(await publishOnce(f.config, secret, 0)).toEqual({ state: 'synchronized', count: 1 });
    expect(f.writes).toHaveLength(2);
    expect(f.writes.at(-1)).toMatchObject({
      expected_previous_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
  it('retains the last good portfolio for a missing, invalid, oversized or empty source and reports only a safe code', async () => {
    const f = await fixture();
    await publishOnce(f.config, secret, 0);
    for (const raw of [
      '{ "private": "PRIVATE_CANARY"',
      JSON.stringify({ catalogSchemaVersion: 2, projects: [] }),
      'x'.repeat(8 * 1024 * 1024 + 1),
    ]) {
      await writeFile(f.catalog, raw);
      await expect(publishOnce(f.config, secret, 0)).rejects.toMatchObject({
        code: 'invalid_catalog',
      });
    }
    await expect(
      publishOnce({ ...f.config, catalog: join(f.directory, 'missing.json') }, secret, 0),
    ).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(f.writes).toHaveLength(1);
    expect(JSON.stringify(f.calls)).not.toContain('PRIVATE_CANARY');
    expect(f.calls.at(-1)?.body).toEqual({ error: 'source_unavailable' });
  });
  it('retries a revision conflict against the latest stable source and recovers after a service outage', async () => {
    const f = await fixture();
    f.failNext(409);
    expect(await publishOnce(f.config, secret, 0)).toEqual({ state: 'synchronized', count: 2 });
    const changed = canonical();
    changed.projects[0]!.name = 'Renamed';
    await writeFile(f.catalog, JSON.stringify(changed));
    f.failNext(503);
    await expect(publishOnce(f.config, secret, 0)).rejects.toMatchObject({
      code: 'service_unavailable',
      status: 503,
    });
    expect(await publishOnce(f.config, secret, 0)).toEqual({ state: 'synchronized', count: 2 });
    expect(JSON.stringify(f.writes.at(-1))).toContain('Renamed');
  });
  it('does not claim success from a malformed acknowledgement or an HTML gateway response', async () => {
    const f = await fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('PRIVATE_SERVER_CANARY', { headers: { 'content-type': 'text/html' } }),
      ),
    );
    await expect(publishOnce(f.config, secret, 0)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    let requested = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        ++requested === 1
          ? Response.json({
              state: 'approved',
              publisher_id: id,
              label: 'Mac',
              expires_at: 1,
              projection_hash: null,
              project_count: null,
            })
          : Response.json({ project_count: 2 }),
      ),
    );
    await expect(publishOnce(f.config, secret, 0)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
  });
  it('rejects redirects, credentials, HTTP and unintended paths at the authenticated transport boundary', async () => {
    const f = await fixture();
    for (const origin of [
      'http://localhost',
      'https://user:pass@health.example.test',
      'https://health.example.test/path',
    ])
      await expect(publisherRequest(origin, '/v1/catalog/publisher', secret)).rejects.toMatchObject(
        { code: 'service_unavailable' },
      );
    await expect(
      publisherRequest(f.config.origin, '/v1/analytics/report', secret),
    ).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform !== 'darwin')(
  'kernel lock excludes another process and releases after a crash',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'catalog-publisher-lock-'));
    const helper = join(directory, 'keychain-helper');
    const source = resolve(import.meta.dirname, '../src/catalog-keychain.swift');
    const build = spawnSync('/usr/bin/swiftc', [source, '-o', helper], { encoding: 'utf8' });
    expect(build.status, build.stderr).toBe(0);
    const marker = join(directory, 'entered');
    const lock = join(directory, 'run.lock');
    const code = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'entered'); setInterval(() => {}, 1000);`;
    const child = spawn(helper, ['lock', lock, process.execPath, '-e', code], { stdio: 'ignore' });
    try {
      for (let index = 0; index < 100; index += 1) {
        if ((await readFile(marker, 'utf8').catch(() => '')) === 'entered') break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await readFile(marker, 'utf8')).toBe('entered');
      const blocked = spawnSync(helper, ['lock', lock, process.execPath, '-e', 'process.exit(0)']);
      expect(blocked.status).toBe(75);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      const resumed = spawnSync(helper, ['lock', lock, process.execPath, '-e', 'process.exit(0)']);
      expect(resumed.status).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  },
  30_000,
);

it('distinguishes inactive credentials and owner review from transient conflicts without echoing response text', async () => {
  const f = await fixture();
  for (const [status, code] of [
    [401, 'connection_inactive'],
    [409, 'review_required'],
    [409, 'conflict'],
  ] as const) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ code, error: 'PRIVATE_SERVER_CANARY' }, { status })),
    );
    await expect(
      publisherRequest(f.config.origin, '/v1/catalog/publisher', secret),
    ).rejects.toMatchObject({ code, status });
  }
  const get = vi.fn(async () => Response.json({ code: 'review_required' }, { status: 409 }));
  vi.stubGlobal('fetch', get);
  await expect(publishOnce(f.config, secret, 0)).rejects.toMatchObject({ code: 'review_required' });
  expect(get).toHaveBeenCalledOnce();
});

it('keeps the confirmed source if the catalog alias changes before a metrics upload', async () => {
  const f = await fixture();
  const alias = join(f.directory, 'pairing.json');
  const replacement = join(f.directory, 'other-projects.json');
  const nextAlias = join(f.directory, 'next-pairing.json');
  await writeFile(replacement, JSON.stringify(canonical()));
  await symlink(f.catalog, alias);
  await symlink(replacement, nextAlias);
  const config = { ...f.config, catalog: alias };
  let switched = false;
  const fetcher = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    const address = String(url);
    if (address.endsWith('/fleet-metrics')) {
      if (options?.method === 'POST') throw new Error('Unexpected upload');
      return Response.json({ publisher_id: id, enabled: true });
    }
    if (address === 'http://127.0.0.1:4187/v1/readiness') {
      return Response.json(
        {},
        { headers: { 'x-app-health-fleet-registry': fleetRegistryIdentity(replacement) } },
      );
    }
    if (!switched && address.endsWith('/v1/catalog/publisher') && options?.method === 'GET') {
      switched = true;
      await rename(nextAlias, alias);
    }
    return f.fetcher(url, options);
  });
  vi.stubGlobal('fetch', fetcher);
  let confirmed!: CatalogProjection;
  await publishOnce(config, secret, 0, {
    verified: () => undefined,
    projected: (catalog) => {
      confirmed = catalog;
    },
  });
  expect(confirmed.identity).toBe(fleetRegistryIdentity(f.catalog));
  expect(confirmed.sourcePath).toBe(await realpath(f.catalog));
  expect(confirmed.identity).not.toBe(fleetRegistryIdentity(alias));
  await expect(publishFleetMetrics(config, secret, confirmed)).rejects.toThrow('different catalog');
  expect(
    fetcher.mock.calls.filter(
      ([url, options]) => String(url).endsWith('/fleet-metrics') && options?.method === 'POST',
    ),
  ).toHaveLength(0);
});

it('piggybacks device consent on the established status GET without another request', async () => {
  const f = await fixture();
  await publishOnce(f.config, secret, 0);
  f.calls.length = 0;
  const grant = { consent_epoch: id, last_received_at: null };
  f.setDeviceConsent(grant);
  const deviceConsent = vi.fn();
  let key = '';
  await publishOnce(f.config, secret, 0, {
    deviceConsent,
    verified: (value) => {
      key = value;
    },
  });
  expect(deviceConsent).toHaveBeenCalledExactlyOnceWith(grant);
  expect(f.calls.map((call) => call.path)).toEqual([
    '/v1/catalog/publisher',
    '/v1/catalog/publisher/error',
  ]);
  f.calls.length = 0;
  await publishOnce(f.config, secret, 0, { deviceConsent, verified: vi.fn(), recent: key });
  expect(f.calls).toEqual([]);
  expect(deviceConsent).toHaveBeenCalledTimes(1);
});

it.each([
  [{ consent_epoch: id, last_received_at: null }, null],
  [
    { consent_epoch: id, last_received_at: null },
    { consent_epoch: '22222222-2222-4222-8222-222222222222', last_received_at: null },
  ],
  [null, { consent_epoch: id, last_received_at: null }],
])(
  'uses the newest validated device consent after catalog synchronization',
  async (initial, replacement) => {
    const f = await fixture();
    f.setDeviceConsent(initial);
    let gets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
        if (
          String(url).endsWith('/v1/catalog/publisher') &&
          options?.method === 'GET' &&
          ++gets === 2
        )
          f.setDeviceConsent(replacement);
        return f.fetcher(url, options);
      }),
    );
    const deviceConsent = vi.fn();
    expect(
      (await publishOnce(f.config, secret, 0, { deviceConsent, verified: vi.fn() })).state,
    ).toBe('synchronized');
    expect(gets).toBe(2);
    expect(deviceConsent).toHaveBeenLastCalledWith(replacement);
  },
);
