import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { runCatalogPublisher } from '../src/catalog-publisher-cli.js';
import {
  fleetCatalogRevision,
  fleetRegistryIdentity,
} from '../../../local/fleet-owner/scripts/registry-identity.mjs';

afterEach(() => vi.unstubAllGlobals());
const id = '11111111-1111-4111-8111-111111111111';
const token = `ahcp_${'a'.repeat(64)}`;
const code = 'ABCDEF123456';
const source = {
  catalogSchemaVersion: 2,
  privateNotes: 'PRIVATE_CANARY',
  projects: [
    {
      id: 'local',
      name: 'Local',
      lifecycle: { portfolioStatus: 'active' },
      classification: { kind: 'product', futureForm: 'personal-tool' },
      deployment: { authModel: 'local-only' },
      systems: { probe: { scope: 'local', absent: 'private' } },
    },
  ],
};
async function fixture(metricsEnabled = false, matchRegistry = true, matchRevision = true) {
  const home = await mkdtemp(join(tmpdir(), 'catalog-publisher-cli-'));
  const bundle = join(home, 'build');
  await mkdir(bundle);
  const entry = join(bundle, 'catalog-publisher.mjs');
  await writeFile(entry, 'published bundle');
  await writeFile(join(bundle, 'catalog-keychain'), 'published helper');
  const catalog = join(home, 'source.json');
  await writeFile(catalog, JSON.stringify(source));
  const output: unknown[] = [];
  const operations: { program: string; args: string[]; input?: string }[] = [];
  const execute = (program: string, args: string[], input?: string) => {
    operations.push({ program, args, input });
    if (args[0] === 'get') return token;
    if (args[0] === 'lock') return JSON.stringify({ state: 'busy' });
    if (args[0] === 'bootout') throw new Error('absent service');
    return '';
  };
  const host = {
    home,
    entry,
    platform: 'darwin',
    node: '/usr/local/node & runtime',
    uid: 501,
    locked: true,
    execute,
    output: (value: unknown) => {
      output.push(value);
    },
  };
  const directory = join(home, 'Library/Application Support/App Health/Catalog Publisher');
  const agent = join(home, 'Library/LaunchAgents/com.sassmaker.app-health.catalog-publisher.plist');
  let hash: string | null = null;
  let deviceGrant: { consent_epoch: string; last_received_at: number | null } | null = null;
  const deviceReports: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/enroll'))
        return Response.json({
          publisher_id: id,
          secret: token,
          code,
          expires_at: Date.now() + 60000,
        });
      if (url.endsWith('/device-mcp-health')) {
        const report = JSON.parse(String(init?.body));
        deviceReports.push(report);
        if (deviceGrant) deviceGrant.last_received_at = report.checked_at;
        return Response.json({ checked_at: report.checked_at });
      }
      if (url.endsWith('/error')) return Response.json({ ok: true });
      if (url.endsWith('/fleet-metrics')) {
        if (init?.method === 'POST') {
          const summary = JSON.parse(String(init.body));
          return Response.json({ generated_at: summary.generated_at });
        }
        return Response.json({ publisher_id: id, enabled: metricsEnabled });
      }
      if (url === 'http://127.0.0.1:4187/v1/readiness') {
        const now = Date.now();
        return Response.json(
          {
            schemaVersion: 'readiness.two-category.v1',
            fleetCatalogRevision: matchRevision ? fleetCatalogRevision(source) : 'stale',
            generatedAt: new Date(now).toISOString(),
            privateNotes: 'PRIVATE_CANARY',
            projects: [
              {
                id: 'local',
                evidence: [
                  {
                    id: 'domains:signal:1',
                    projectId: 'local',
                    source: 'domains',
                    unit: 'DR /100',
                    value: 30,
                    qualification: 'proxy',
                    observedAt: new Date(now - 10).toISOString(),
                    measurement: {
                      freshUntil: new Date(now + 60000).toISOString(),
                      state: 'current',
                    },
                  },
                ],
              },
            ],
          },
          {
            headers: {
              'x-app-health-fleet-registry': matchRegistry
                ? fleetRegistryIdentity(catalog)
                : 'unrelated',
            },
          },
        );
      }
      if (init?.method === 'POST') {
        const input = JSON.parse(String(init.body));
        hash = createHash('sha256')
          .update(JSON.stringify({ projects: input.projects, monitoring: input.monitoring }))
          .digest('hex');
        return Response.json({ projection_hash: hash, project_count: 1 });
      }
      return Response.json({
        state: 'approved',
        publisher_id: id,
        label: 'Mac',
        expires_at: 1,
        projection_hash: hash,
        project_count: hash ? 1 : null,
        ...(deviceGrant ? { device_mcp_health: deviceGrant } : {}),
      });
    }),
  );
  return {
    home,
    catalog,
    host,
    output,
    operations,
    directory,
    agent,
    deviceReports,
    setDeviceGrant: (grant: { consent_epoch: string; last_received_at: number | null } | null) => {
      deviceGrant = grant;
    },
  };
}

it('checks local changes each poll, limits idle remote requests, and always verifies a manual run', async () => {
  const f = await fixture();
  const time = vi.spyOn(Date, 'now');
  let now = 1_800_000_000_000;
  time.mockImplementation(() => now);
  try {
    await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
    const requests = vi.mocked(fetch);
    requests.mockClear();
    const poll = () => runCatalogPublisher(['run', '--scheduled'], f.host);
    await poll();
    expect(requests).toHaveBeenCalledTimes(4);
    now += 60_000;
    await poll();
    expect(requests).toHaveBeenCalledTimes(4);
    now += 60_000;
    await poll();
    expect(requests).toHaveBeenCalledTimes(6);
    await writeFile(
      f.catalog,
      JSON.stringify({ ...source, projects: [{ ...source.projects[0], name: 'Changed' }] }),
    );
    await poll();
    expect(requests).toHaveBeenCalledTimes(9);
    await runCatalogPublisher(['run'], f.host);
    expect(requests).toHaveBeenCalledTimes(12);
    now -= 1;
    await poll();
    expect(requests).toHaveBeenCalledTimes(15);
  } finally {
    time.mockRestore();
  }
});

it('installs an independent background runtime, pairs without persisting its token, runs and reports status safely', async () => {
  const f = await fixture();
  await runCatalogPublisher(['install'], f.host);
  expect(await readFile(join(f.directory, 'catalog-publisher.mjs'), 'utf8')).toBe(
    'published bundle',
  );
  const agent = await readFile(f.agent, 'utf8');
  expect(agent).toContain('/usr/local/node &amp; runtime');
  expect(agent).toContain('<integer>60</integer>');
  expect(agent).not.toContain(f.host.entry);
  await runCatalogPublisher(
    [
      'pair',
      '--catalog',
      f.catalog,
      '--origin',
      'https://health.example.test',
      '--label',
      'My Mac',
    ],
    f.host,
  );
  const connection = await readFile(join(f.directory, 'connection.json'), 'utf8');
  expect(connection).not.toContain(token);
  expect(f.operations.find((row) => row.args[0] === 'put')).toMatchObject({
    args: ['put', id],
    input: token,
  });
  await runCatalogPublisher(['check-source', '--catalog', f.catalog], f.host);
  await runCatalogPublisher(['run'], f.host);
  await runCatalogPublisher(['status'], f.host);
  expect(f.output.at(-1)).toMatchObject({ state: 'synchronized', count: 1 });
  expect(JSON.stringify(f.output)).not.toMatch(/ahcp_|PRIVATE_CANARY/);
  await runCatalogPublisher(['install'], {
    ...f.host,
    entry: join(f.directory, 'catalog-publisher.mjs'),
  });
  await runCatalogPublisher(['stop'], f.host);
  await expect(readFile(f.agent)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(join(f.directory, 'connection.json'), 'utf8')).publisherId).toBe(
    id,
  );
});

it('locks both manual and background publication and stores a safe local failure without claiming success', async () => {
  const f = await fixture();
  await runCatalogPublisher(['install'], f.host);
  await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
  await runCatalogPublisher(['run'], { ...f.host, locked: false });
  expect(f.output.at(-1)).toEqual({ state: 'busy' });
  expect(f.operations.at(-1)?.args[0]).toBe('lock');
  await writeFile(f.catalog, 'INVALID_PRIVATE_CANARY');
  await expect(runCatalogPublisher(['run'], f.host)).rejects.toMatchObject({
    code: 'invalid_catalog',
  });
  expect(JSON.parse(await readFile(join(f.directory, 'status.json'), 'utf8'))).toMatchObject({
    state: 'error',
    error: 'invalid_catalog',
  });
  expect(JSON.stringify(f.output)).not.toContain('PRIVATE_CANARY');
  await expect(
    runCatalogPublisher(['run'], { ...f.host, execute: () => 'invalid' }),
  ).rejects.toMatchObject({ code: 'credential_unavailable' });
});

it('validates paths, arguments, HTTPS and platform before enrollment or installation', async () => {
  const f = await fixture();
  for (const args of [
    [],
    ['bogus'],
    ['run', 'extra'],
    ['pair', '--catalog', 'relative'],
    ['check-source', '--catalog', 'relative'],
    ['pair', '--catalog', f.catalog, '--origin', 'http://localhost'],
    ['pair', '--unknown', 'value'],
    ['pair', '--catalog', f.catalog, '--catalog', f.catalog],
    ['pair', '--catalog'],
  ])
    await expect(runCatalogPublisher(args, f.host)).rejects.toThrow();
  await expect(runCatalogPublisher(['install'], { ...f.host, platform: 'linux' })).rejects.toThrow(
    'currently supports macOS',
  );
  expect(fetch).not.toHaveBeenCalled();
  await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
  await writeFile(
    join(f.directory, 'connection.json'),
    JSON.stringify({
      catalog: 'relative',
      origin: 'https://health.example.test',
      publisherId: id,
      code,
    }),
  );
  await expect(runCatalogPublisher(['run'], f.host)).rejects.toMatchObject({
    code: 'configuration_unavailable',
  });
});

it.skipIf(process.platform === 'win32')(
  'executes a local lock wrapper without logging its process arguments or failures',
  async () => {
    const f = await fixture();
    await mkdir(f.directory, { recursive: true });
    const helper = join(f.directory, 'catalog-keychain');
    await writeFile(helper, '#!/bin/sh\nprintf \'{"state":"busy"}\\n\'\n');
    await chmod(helper, 0o700);
    await runCatalogPublisher(['run'], { ...f.host, locked: false, execute: undefined });
    expect(f.output.at(-1)).toEqual({ state: 'busy' });
    await writeFile(helper, '#!/bin/sh\nexit 75\n');
    await runCatalogPublisher(['run'], { ...f.host, locked: false, execute: undefined });
    expect(f.output.at(-1)).toEqual({ state: 'busy' });
    await writeFile(
      helper,
      '#!/bin/sh\nprintf \'{"state":"error","error":"invalid_catalog","private":"PRIVATE_CANARY"}\\n\'\nexit 1\n',
    );
    await expect(
      runCatalogPublisher(['run'], { ...f.host, locked: false, execute: undefined }),
    ).rejects.toMatchObject({ code: 'invalid_catalog' });
    for (const code of [
      'credential_unavailable',
      'configuration_unavailable',
      'connection_inactive',
    ]) {
      await writeFile(
        helper,
        `#!/bin/sh\nprintf '{"state":"error","error":"${code}"}\\n'\nexit 1\n`,
      );
      await expect(
        runCatalogPublisher(['run'], { ...f.host, locked: false, execute: undefined }),
      ).rejects.toMatchObject({ code });
    }
    await writeFile(helper, '#!/bin/sh\nexit 1\n');
    await expect(
      runCatalogPublisher(['run'], { ...f.host, locked: false, execute: undefined }),
    ).rejects.toThrow('Local service operation failed');
  },
);

it('explains missing installation before launching or enrolling a fresh Mac', async () => {
  const f = await fixture();
  await expect(
    runCatalogPublisher(['pair', '--catalog', f.catalog], { ...f.host, locked: false }),
  ).rejects.toMatchObject({ code: 'install_required' });
  expect(fetch).not.toHaveBeenCalled();
});

it('replaces successful local status when current configuration or Keychain retrieval fails', async () => {
  const f = await fixture();
  await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
  await runCatalogPublisher(['run'], f.host);
  await expect(
    runCatalogPublisher(['run'], {
      ...f.host,
      execute: (program, args, input) => {
        if (args[0] === 'get') throw new Error('PRIVATE_KEYCHAIN_CANARY');
        return f.host.execute(program, args, input);
      },
    }),
  ).rejects.toMatchObject({ code: 'credential_unavailable' });
  let status = JSON.parse(await readFile(join(f.directory, 'status.json'), 'utf8'));
  expect(status).toMatchObject({
    state: 'error',
    error: 'credential_unavailable',
    hint: expect.stringContaining('Run pair, then approve'),
  });
  expect(JSON.stringify(status)).not.toContain('PRIVATE_KEYCHAIN_CANARY');
  await writeFile(join(f.directory, 'connection.json'), 'INVALID_PRIVATE_CANARY');
  await expect(runCatalogPublisher(['run'], f.host)).rejects.toMatchObject({
    code: 'configuration_unavailable',
  });
  status = JSON.parse(await readFile(join(f.directory, 'status.json'), 'utf8'));
  expect(status).toMatchObject({ state: 'error', error: 'configuration_unavailable' });
});

it('sends a strict aggregate snapshot and spaces successful scheduled uploads', async () => {
  const f = await fixture(true);
  const requests = vi.mocked(fetch);
  const time = vi.spyOn(Date, 'now');
  let now = 1_800_000_000_000;
  time.mockImplementation(() => now);
  try {
    await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
    const poll = () => runCatalogPublisher(['run', '--scheduled'], f.host);
    const uploads = () =>
      requests.mock.calls.filter(
        ([url, init]) => String(url).endsWith('/fleet-metrics') && init?.method === 'POST',
      );
    await poll();
    expect(uploads()).toHaveLength(1);
    expect(uploads()[0]?.[1]?.headers).toMatchObject({
      'if-match': expect.stringMatching(/^"[a-f0-9]{64}"$/),
    });
    const body = String(uploads()[0]?.[1]?.body);
    expect(body).not.toContain('PRIVATE_CANARY');
    expect(JSON.parse(body)).toMatchObject({
      generated_at: now,
      projects: [{ catalog_id: 'local', observations: [{ metric: 'domain_rating', value: 30 }] }],
    });
    now += 14 * 60_000;
    await poll();
    expect(uploads()).toHaveLength(1);
    now += 60_000;
    await poll();
    expect(uploads()).toHaveLength(2);

    // A newly paired connection must check consent and publish without inheriting
    // the previous connection's last success or the rest of its interval.
    await runCatalogPublisher(
      ['pair', '--catalog', f.catalog, '--origin', 'https://new.example.test'],
      f.host,
    );
    await runCatalogPublisher(['status'], f.host);
    expect(f.output.at(-1)).not.toHaveProperty('fleet_metrics');
    await poll();
    expect(uploads()).toHaveLength(3);
    expect(String(uploads().at(-1)?.[0])).toContain('https://new.example.test/');
  } finally {
    time.mockRestore();
  }
});

it('keeps verified catalog status when the optional metrics status cannot be saved', async () => {
  const f = await fixture();
  await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
  await mkdir(join(f.directory, 'fleet-metrics-status.json'));
  await runCatalogPublisher(['run'], f.host);
  expect(f.output.at(-1)).toMatchObject({
    state: 'synchronized',
    count: 1,
    fleet_metrics: { state: 'status_unavailable' },
  });
  expect(JSON.parse(await readFile(join(f.directory, 'status.json'), 'utf8'))).toMatchObject({
    state: 'synchronized',
    count: 1,
  });
});

it.each([
  { matchRegistry: false, matchRevision: true },
  { matchRegistry: true, matchRevision: false },
])(
  'declines unrelated or stale local registry data (%o)',
  async ({ matchRegistry, matchRevision }) => {
    const f = await fixture(true, matchRegistry, matchRevision);
    await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
    await runCatalogPublisher(['run'], f.host);
    const requests = vi.mocked(fetch).mock.calls;
    expect(
      requests.some(
        ([url, init]) => String(url).endsWith('/fleet-metrics') && init?.method === 'POST',
      ),
    ).toBe(false);
    expect(
      JSON.parse(await readFile(join(f.directory, 'fleet-metrics-status.json'), 'utf8')),
    ).toMatchObject({
      state: 'unavailable',
    });
  },
);

it('uses explicit local approval and remotely granted daily scope through the existing paired loop', async () => {
  const f = await fixture(),
    home = await realpath(f.home);
  const host = { ...f.host, home };
  await runCatalogPublisher(['install'], host);
  await writeFile(
    f.catalog,
    JSON.stringify({ ...source, projects: [{ ...source.projects[0], id: 'daddyrad' }] }),
  );
  await runCatalogPublisher(['pair', '--catalog', f.catalog], host);
  const executable = join(home, 'daddyrad-mcp');
  await writeFile(
    executable,
    `#!${process.execPath}
const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',l=>{const r=JSON.parse(l);if(!r.id)return;const result=r.id===1?{protocolVersion:'2025-11-25',serverInfo:{name:'fixture',version:'1'}}:r.id===2?{tools:[{name:'daddy_capabilities'}]}:{content:[{type:'text',text:'PRIVATE_CANARY'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`,
  );
  await chmod(executable, 0o700);
  const manifest = join(home, 'approved.json');
  await writeFile(
    manifest,
    JSON.stringify({
      version: 2,
      entries: [{ adapter: 'daddyrad', executable, executableTarget: executable }],
    }),
  );
  await expect(
    runCatalogPublisher(['approve-device-health', '--manifest', 'relative.json'], host),
  ).rejects.toThrow('reviewed local adapter manifest');
  await runCatalogPublisher(['approve-device-health', '--manifest', manifest], host);
  expect(f.output.at(-1)).toEqual({ state: 'approved', adapters: ['daddyrad'] });
  await runCatalogPublisher(['run'], host);
  expect(f.deviceReports).toEqual([]);
  f.setDeviceGrant({ consent_epoch: id, last_received_at: null });
  await runCatalogPublisher(['run'], host);
  expect(f.deviceReports).toEqual([
    {
      consent_epoch: id,
      checked_at: expect.any(Number),
      rows: [{ project_id: 'daddyrad', status: 'passed' }],
    },
  ]);
  await runCatalogPublisher(['run'], host);
  expect(f.deviceReports).toHaveLength(1);
  expect(JSON.stringify(f.deviceReports)).not.toMatch(/PRIVATE_CANARY|ahcp_/);
});

it('reports explicit local reapproval for a legacy mixed manifest and does not probe it', async () => {
  const f = await fixture();
  await runCatalogPublisher(['pair', '--catalog', f.catalog], f.host);
  await runCatalogPublisher(['run'], f.host);
  const scope = createHash('sha256')
    .update(JSON.stringify(['https://health.sassmaker.com', id, f.catalog]))
    .digest('hex');
  await writeFile(
    join(f.directory, 'device-mcp-approval.json'),
    JSON.stringify({
      scope,
      approval: {
        version: 1,
        entries: [
          { adapter: 'daddyrad', executable: join(f.home, 'daddyrad-mcp') },
          { adapter: 'posttrainllm', executable: join(f.home, 'python3') },
        ],
      },
    }),
  );
  await runCatalogPublisher(['status'], f.host);
  expect(f.output.at(-1)).toMatchObject({ device_mcp_health: { state: 'reapproval_required' } });
  f.setDeviceGrant({ consent_epoch: id, last_received_at: null });
  await runCatalogPublisher(['run'], f.host);
  expect(f.deviceReports).toEqual([]);
});
