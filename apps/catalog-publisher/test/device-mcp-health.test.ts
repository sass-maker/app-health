import { expect, it, vi } from 'vitest';
import {
  mkdtemp,
  writeFile,
  chmod,
  realpath,
  mkdir,
  access,
  symlink,
  unlink,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  publishDeviceHealth,
  parseDeviceHealthAttempt,
  type DeviceHealthAttempt,
} from '../src/device-mcp-health-publisher.js';
import {
  collectDeviceMcpHealth,
  parseDeviceProbeApproval,
  deviceProbeApprovalFingerprint,
  verifyDeviceProbeApproval,
} from '../src/device-mcp-probe.js';
import type { DeviceMcpHealthReport } from '@app-health/contracts';

const epoch = '11111111-1111-4111-8111-111111111111';
const now = Date.UTC(2026, 11, 20);
const config = {
  origin: 'https://health.example.test',
  catalog: '/fleet/catalog/projects.json',
  publisherId: epoch,
  code: 'AAAA',
};
const catalog = {
  hash: 'a'.repeat(64),
  identity: 'catalog',
  sourcePath: '/fleet/app-health/local/fleet-owner/catalog/projects.json',
  revision: 'one',
  ids: ['daddyrad'],
};
const consent = { consent_epoch: epoch, last_received_at: null };
const report: DeviceMcpHealthReport = {
  checked_at: now,
  rows: [{ project_id: 'daddyrad', status: 'passed' }],
};

it('one daily status-only report and one exact retry without additional probes or normal polling', async () => {
  let persisted: DeviceHealthAttempt | null = null;
  const collect = vi.fn(async () => report);
  const request = vi.fn(async () => ({ checked_at: now }));
  const save = async (attempt: DeviceHealthAttempt) => {
    persisted = attempt;
  };
  await publishDeviceHealth({
    connection: config,
    secret: 'fixture',
    consent: { ...consent, last_received_at: now - 1000 },
    catalog,
    scope: 'c'.repeat(64),
    approvalFingerprint: 'd'.repeat(64),
    previous: null,
    collect,
    persist: save,
    now,
    request,
  });
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(new Error('timeout'));
  const call = (clock: number, projection = catalog) =>
    publishDeviceHealth({
      connection: config,
      secret: 'fixture',
      consent,
      catalog: projection,
      scope: 'c'.repeat(64),
      approvalFingerprint: 'd'.repeat(64),
      previous: persisted,
      collect,
      persist: save,
      now: clock,
      request,
    });
  await expect(call(now)).rejects.toThrow('timeout');
  await call(now + 50_000);
  await call(now + 61_000, { ...catalog, hash: 'b'.repeat(64) });
  expect(request).toHaveBeenCalledTimes(1);
  await call(now + 61_000);
  expect(collect).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
  expect(request).toHaveBeenLastCalledWith(
    config.origin,
    '/v1/catalog/publisher/device-mcp-health',
    'fixture',
    { ...report, consent_epoch: epoch },
    catalog.hash,
  );
  await call(now + 120_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it('checks exactly the approved DaddyRad adapter and rejects unsafe native bridges and arbitrary command arguments', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-approval-')));
  const daddy = join(home, 'daddyrad-mcp'),
    storage = join(home, 'storagedaddy-mcp');
  for (const file of [daddy, storage]) {
    await writeFile(file, 'fixture');
    await chmod(file, 0o700);
  }
  const entries = [{ adapter: 'daddyrad', executable: daddy, executableTarget: daddy }];
  expect(() =>
    parseDeviceProbeApproval(
      {
        version: 2,
        entries: [{ adapter: 'storagedaddy', executable: storage, executableTarget: storage }],
      },
      home,
    ),
  ).toThrow();
  const approval = parseDeviceProbeApproval({ version: 2, entries }, home);
  const probe = vi.fn(async (_command: unknown, adapter: string) =>
    adapter === 'daddyrad' ? ('passed' as const) : ('failed' as const),
  );
  const received = await collectDeviceMcpHealth(approval, home, home, new Set(['daddyrad']), probe);
  expect(received.rows).toEqual([{ project_id: 'daddyrad', status: 'passed' }]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect((await collectDeviceMcpHealth(approval, home, home, new Set(), probe)).rows).toEqual([]);
  expect(() =>
    parseDeviceProbeApproval(
      { version: 2, entries: [{ ...entries[0], args: ['-c', 'unsafe'] }] },
      home,
    ),
  ).toThrow();
  expect(() =>
    parseDeviceProbeApproval(
      { version: 2, entries: [{ ...entries[0], env: { token: 'unsafe' } }] },
      home,
    ),
  ).toThrow();
  expect(() =>
    parseDeviceProbeApproval({ version: 2, entries: [entries[0], entries[0]] }, home),
  ).toThrow();
});

it('requires a valid initialize, listed read capability and MCP tool result before reporting passed', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-protocol-')));
  const executable = join(home, 'daddyrad-mcp');
  const fixture = (result: unknown, version: string) => `#!${process.execPath}
const rl=require('node:readline').createInterface({input:process.stdin}); rl.on('line',line=>{const req=JSON.parse(line);if(!req.id)return;const result=req.id===1?{protocolVersion:'2025-11-25',serverInfo:{name:'fixture',version:'1'}}:req.id===2?{tools:[{name:'daddy_capabilities'}]}:${JSON.stringify(result)};console.log(JSON.stringify({jsonrpc:${JSON.stringify(version)},id:req.id,result}));});`;
  const approval = parseDeviceProbeApproval(
    { version: 2, entries: [{ adapter: 'daddyrad', executable, executableTarget: executable }] },
    home,
  );
  const valid = {
    content: [
      { type: 'text', text: 'PRIVATE_CANARY' },
      { type: 'image', data: 'AA==', mimeType: 'image/png' },
      { type: 'audio', data: 'AA==', mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'test://one', text: 'text' } },
      { type: 'resource', resource: { uri: 'test://two', blob: 'AA==' } },
      { type: 'resource_link', uri: 'test://three', name: 'fixture' },
    ],
  };
  const malformed = [
    {},
    { content: [{ type: 'text' }] },
    { content: [{ type: 'unknown' }] },
    { content: [{ type: 'image', data: 'AA==' }] },
    { content: [{ type: 'audio', mimeType: 'audio/wav' }] },
    { content: [{ type: 'resource', resource: { uri: 'test://one' } }] },
    { content: [{ type: 'resource_link', uri: 'test://one' }] },
  ];
  for (const [content, version, passed] of [
    ...malformed.map((result) => [result, '2.0', false] as const),
    [valid, '1.0', false] as const,
    [valid, '2.0', true] as const,
  ]) {
    await writeFile(executable, fixture(content, version));
    await chmod(executable, 0o700);
    const result = await collectDeviceMcpHealth(approval, home, home, new Set(['daddyrad']));
    expect(result.rows).toEqual([{ project_id: 'daddyrad', status: passed ? 'passed' : 'failed' }]);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
  }
});

it('uses validated installed command templates, isolated scratch state and minimal subprocess environment', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-template-')));
  const python = join(home, 'bin/python3');
  await mkdir(join(home, 'bin'), { recursive: true });
  await writeFile(python, 'fixture');
  await chmod(python, 0o700);
  const pluginRoot = join(home, '.codex/plugins/cache/codevetter'),
    pluginData = join(home, '.codex/plugins/data/codevetter');
  const repo = join(home, 'posttrainllm');
  const mashup = join(home, '.local/share/fleet/mcp/mashup-media');
  const stateRoot = join(mashup, 'state'),
    skillsRoot = join(mashup, 'skills'),
    inputRoot = join(mashup, 'input');
  for (const dir of [
    join(pluginRoot, 'scripts/agent-plugin'),
    pluginData,
    join(repo, 'scripts/mcp'),
    stateRoot,
    skillsRoot,
    inputRoot,
  ])
    await mkdir(dir, { recursive: true });
  await writeFile(join(pluginRoot, 'scripts/agent-plugin/mcp.py'), 'fixture');
  await writeFile(join(repo, 'scripts/mcp/server.py'), 'fixture');
  const entries = [
    { adapter: 'codevetter', executable: python, executableTarget: python, pluginRoot, pluginData },
    {
      adapter: 'posttrainllm',
      executable: python,
      executableTarget: python,
      script: join(repo, 'scripts/mcp/server.py'),
    },
    {
      adapter: 'mashup-media',
      executable: python,
      executableTarget: python,
      stateRoot,
      skillsRoot,
      inputRoot,
    },
  ];
  const approval = parseDeviceProbeApproval({ version: 2, entries }, home);
  const calls: { args: string[]; scratch?: string; env: Record<string, string> }[] = [];
  const probe = vi.fn(async (command: (typeof calls)[number]) => {
    calls.push(command);
    return 'passed' as const;
  });
  expect(
    (
      await collectDeviceMcpHealth(
        approval,
        home,
        home,
        new Set(['codevetter', 'posttrainllm', 'fleet-social']),
        probe,
      )
    ).rows,
  ).toHaveLength(3);
  expect(calls.find((row) => row.args.includes('--ledger-dir'))?.args).toContain(
    join(pluginRoot, 'scripts/agent-plugin/mcp.py'),
  );
  const media = calls.find((row) => row.args.includes('mashup.extension.mcp'))!;
  expect(media.args.slice(0, 3)).toEqual(['-I', '-m', 'mashup.extension.mcp']);
  expect(media.scratch).not.toBe(stateRoot);
  expect(media.env).not.toHaveProperty('PLUGIN_DATA');
  for (const call of calls.filter((row) => row.scratch))
    await expect(access(call.scratch!)).rejects.toMatchObject({ code: 'ENOENT' });
  const missing = parseDeviceProbeApproval(
    {
      version: 2,
      entries: [
        {
          adapter: 'posttrainllm',
          executable: join(home, 'missing/python3'),
          executableTarget: join(home, 'missing/python3'),
          script: join(repo, 'scripts/mcp/server.py'),
        },
      ],
    },
    home,
  );
  expect(
    (await collectDeviceMcpHealth(missing, home, home, new Set(['posttrainllm']), probe)).rows,
  ).toEqual([{ project_id: 'posttrainllm', status: 'unverified' }]);
});

it('binds a PostTrainLLM approval to its canonical script and rejects a different or symlinked checkout', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-approved-posttrain-')));
  const repo = join(home, 'posttrainllm'),
    script = join(repo, 'scripts/mcp/server.py'),
    python = join(home, 'python3');
  await mkdir(join(repo, 'scripts/mcp'), { recursive: true });
  await writeFile(script, 'fixture');
  await writeFile(python, 'fixture');
  await chmod(python, 0o700);
  const entry = { adapter: 'posttrainllm', executable: python, executableTarget: python, script };
  const approval = parseDeviceProbeApproval({ version: 2, entries: [entry] }, home);
  const probe = vi.fn(async () => 'passed' as const);
  expect(
    (await collectDeviceMcpHealth(approval, home, home, new Set(['posttrainllm']), probe)).rows[0]
      .status,
  ).toBe('passed');
  const alternate = join(home, 'other');
  await mkdir(alternate);
  await symlink(repo, join(alternate, 'posttrainllm'));
  expect(
    (await collectDeviceMcpHealth(approval, home, alternate, new Set(['posttrainllm']), probe))
      .rows[0].status,
  ).toBe('unverified');
  const forged = parseDeviceProbeApproval(
    {
      version: 2,
      entries: [{ ...entry, script: join(alternate, 'posttrainllm/scripts/mcp/server.py') }],
    },
    home,
  );
  expect(
    (await collectDeviceMcpHealth(forged, home, alternate, new Set(['posttrainllm']), probe))
      .rows[0].status,
  ).toBe('unverified');
  expect(probe).toHaveBeenCalledTimes(1);
  const reordered = parseDeviceProbeApproval(
    {
      version: 2,
      entries: [{ script, executable: python, executableTarget: python, adapter: 'posttrainllm' }],
    },
    home,
  );
  expect(deviceProbeApprovalFingerprint(approval)).toBe(deviceProbeApprovalFingerprint(reordered));
  expect(deviceProbeApprovalFingerprint(approval)).not.toBe(deviceProbeApprovalFingerprint(forged));
});

it('persists a daily reservation before any probe and refuses interrupted or changed-approval retries', async () => {
  let previous: DeviceHealthAttempt | null = null;
  const collect = vi.fn(async () => report),
    request = vi.fn(async () => ({ checked_at: now }));
  const persist = vi.fn(async (attempt: DeviceHealthAttempt) => {
    previous = attempt;
  });
  const run = (clock: number, fingerprint = 'd'.repeat(64)) =>
    publishDeviceHealth({
      connection: config,
      secret: 'fixture',
      scope: 'c'.repeat(64),
      consent,
      catalog,
      approvalFingerprint: fingerprint,
      previous,
      collect,
      persist,
      request,
      now: clock,
    });
  persist.mockRejectedValueOnce(new Error('cannot reserve'));
  await expect(run(now)).rejects.toThrow('cannot reserve');
  expect(collect).not.toHaveBeenCalled();
  collect.mockRejectedValueOnce(new Error('interrupted'));
  await expect(run(now)).rejects.toThrow('interrupted');
  expect(previous).toMatchObject({ attempts: 0, report: null, accepted: false });
  expect(parseDeviceHealthAttempt(previous)).toEqual(previous);
  await run(now + 61_000);
  await run(now + 120_000, 'e'.repeat(64));
  expect(collect).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
  previous = null;
  request.mockRejectedValueOnce(new Error('network'));
  await expect(run(now)).rejects.toThrow('network');
  expect(previous).toMatchObject({ attempts: 1, report });
  expect(parseDeviceHealthAttempt(previous)).toEqual(previous);
  await run(now + 61_000, 'e'.repeat(64));
  expect(request).toHaveBeenCalledTimes(1);
  expect(collect).toHaveBeenCalledTimes(2);
  expect(() =>
    parseDeviceHealthAttempt(Object.assign({}, previous, { report: { invalid: true } })),
  ).toThrow();
  expect(() => parseDeviceHealthAttempt({})).toThrow();
});

it('retains the old daily cooldown but never retries a pre-fingerprint accepted or pending report', async () => {
  const day = 24 * 3_600_000;
  for (const accepted of [false, true]) {
    const old = {
      scope: 'c'.repeat(64),
      epoch,
      catalogHash: catalog.hash,
      startedAt: now - day + 1000,
      lastAttemptAt: now - day + 1000,
      attempts: 1,
      report: { ...report, checked_at: now - day + 1000 },
      accepted,
    };
    let previous: DeviceHealthAttempt | null = parseDeviceHealthAttempt(old);
    expect(previous).toMatchObject({
      approvalFingerprint: null,
      attempts: 0,
      report: null,
      accepted: false,
      startedAt: old.startedAt,
    });
    const collect = vi.fn(async () => report),
      request = vi.fn(async () => ({ checked_at: now }));
    const persist = async (value: DeviceHealthAttempt) => {
      previous = value;
    };
    const call = (clock: number) =>
      publishDeviceHealth({
        connection: config,
        secret: 'fixture',
        consent,
        catalog,
        scope: 'c'.repeat(64),
        approvalFingerprint: 'd'.repeat(64),
        previous,
        collect,
        persist,
        request,
        now: clock,
      });
    await call(now);
    expect(request).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    await call(now + 1001);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  }
});

it('requires renewed approval when an already approved executable alias is retargeted', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-executable-target-')));
  const first = join(home, 'first/daddyrad-mcp'),
    second = join(home, 'second/daddyrad-mcp'),
    alias = join(home, 'daddyrad-mcp');
  for (const file of [first, second]) {
    await mkdir(join(file, '..'));
    await writeFile(file, 'fixture');
    await chmod(file, 0o700);
  }
  await symlink(first, alias);
  const entry = { adapter: 'daddyrad', executable: alias, executableTarget: first };
  const original = parseDeviceProbeApproval({ version: 2, entries: [entry] }, home);
  await verifyDeviceProbeApproval(original, home);
  const probe = vi.fn(async () => 'passed' as const);
  expect(
    (await collectDeviceMcpHealth(original, home, home, new Set(['daddyrad']), probe)).rows[0]
      .status,
  ).toBe('passed');
  await unlink(alias);
  await symlink(second, alias);
  await expect(verifyDeviceProbeApproval(original, home)).rejects.toThrow('reapproval required');
  expect(
    (await collectDeviceMcpHealth(original, home, home, new Set(['daddyrad']), probe)).rows[0]
      .status,
  ).toBe('unverified');
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({ executable: first, argv0: alias }),
    'daddyrad',
  );
  const revised = parseDeviceProbeApproval(
    { version: 2, entries: [{ ...entry, executableTarget: second }] },
    home,
  );
  await verifyDeviceProbeApproval(revised, home);
  expect(deviceProbeApprovalFingerprint(revised)).not.toBe(
    deviceProbeApprovalFingerprint(original),
  );
  expect(
    (await collectDeviceMcpHealth(revised, home, home, new Set(['daddyrad']), probe)).rows[0]
      .status,
  ).toBe('passed');
});

it.skipIf(process.platform !== 'darwin' || !existsSync('/opt/homebrew/bin/python3.15'))(
  'retains a real framework Python 3.15 virtualenv while executing its approved canonical target',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'device-framework-python-')));
    try {
      const venv = join(home, 'venv');
      expect(
        spawnSync('/opt/homebrew/bin/python3.15', ['-m', 'venv', '--without-pip', venv], {
          stdio: 'ignore',
        }).status,
      ).toBe(0);
      const executable = join(venv, 'bin/python3.15'),
        executableTarget = await realpath(executable),
        script = join(home, 'posttrainllm/scripts/mcp/server.py');
      await mkdir(join(home, 'posttrainllm/scripts/mcp'), { recursive: true });
      await writeFile(script, 'fixture');
      const site = spawnSync(
        executable,
        ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
        { encoding: 'utf8' },
      );
      expect(site.status).toBe(0);
      await writeFile(join(site.stdout.trim(), 'fleet_venv_fixture.py'), 'VALUE = 42\n');
      const approval = parseDeviceProbeApproval(
        {
          version: 2,
          entries: [{ adapter: 'posttrainllm', executable, executableTarget, script }],
        },
        home,
      );
      const probe = vi.fn(
        async (command: { executable: string; argv0: string; env: Record<string, string> }) => {
          expect(command.executable).toBe(executableTarget);
          expect(command.argv0).toBe(executable);
          expect(command.env.PYTHONEXECUTABLE).toBe(executable);
          for (const args of [[], ['-I']]) {
            const result = spawnSync(
              command.executable,
              [
                ...args,
                '-c',
                'import sys, fleet_venv_fixture; print(sys.prefix != sys.base_prefix, fleet_venv_fixture.VALUE)',
              ],
              { argv0: command.argv0, env: command.env, encoding: 'utf8' },
            );
            expect(result.status).toBe(0);
            expect(result.stdout.trim()).toBe('True 42');
          }
          return 'passed' as const;
        },
      );
      expect(
        (await collectDeviceMcpHealth(approval, home, home, new Set(['posttrainllm']), probe)).rows,
      ).toEqual([{ project_id: 'posttrainllm', status: 'passed' }]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

it('pins scripts to a canonical path and digest, with fixed arguments and no inherited credentials', async () => {
  const { createHash } = await import('node:crypto');
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-script-')));
  try {
    const executable = join(home, 'node');
    await writeFile(executable, 'fixture', { mode: 0o700 });
    const dir = join(home, 'knowledge-base/cloudflare/worker/scripts');
    await mkdir(dir, { recursive: true });
    const script = join(dir, 'kb-mcp.mjs');
    await writeFile(script, 'pinned');
    const entry = {
      adapter: 'knowledge-base',
      executable,
      executableTarget: executable,
      script,
      sha256: createHash('sha256').update('pinned').digest('hex'),
    };
    const parse = (candidate: unknown) =>
      parseDeviceProbeApproval({ version: 2, entries: [candidate] }, home);
    const probe = vi.fn(async (cmd: { args: string[]; env: Record<string, string> }) => {
      expect(cmd.args).toEqual([script, '--probe']);
      expect(cmd.env).not.toHaveProperty('RAG_SERVICE_KEY');
      return 'passed' as const;
    });
    const run = async (candidate: unknown) =>
      (
        await collectDeviceMcpHealth(
          parse(candidate),
          home,
          home,
          new Set(['knowledge-base']),
          probe,
        )
      ).rows[0].status;
    expect(await run(entry)).toBe('passed');
    expect(() => parse({ ...entry, args: ['--unsafe'] })).toThrow();
    expect(() => parse({ ...entry, sha256: undefined })).toThrow();
    expect(await run({ ...entry, script: executable })).toBe('unverified');
    await writeFile(script, 'changed');
    expect(await run(entry)).toBe('unverified');
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it('rejects the retired Anchor executable even with a pinned digest', () => {
  const executable = '/tmp/anchor-mcp';
  const entry = {
    adapter: 'anchor',
    executable,
    executableTarget: executable,
    sha256: 'a'.repeat(64),
  };
  expect(() => parseDeviceProbeApproval({ version: 2, entries: [entry] }, '/tmp')).toThrow();
});
