import { expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, chmod, realpath, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  publishDeviceHealth,
  type DeviceHealthAttempt,
} from '../src/device-mcp-health-publisher.js';
import { collectDeviceMcpHealth, parseDeviceProbeApproval } from '../src/device-mcp-probe.js';
import type { DeviceMcpHealthReport } from '@app-health/contracts';

const epoch = '11111111-1111-4111-8111-111111111111';
const now = Date.UTC(2026, 11, 20);
const config = {
  origin: 'https://health.example.test',
  catalog: '/fleet/catalog/projects.json',
  publisherId: epoch,
  code: 'AAAA',
};
const catalog = { hash: 'a'.repeat(64), identity: 'catalog', revision: 'one', ids: ['daddyrad'] };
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
    scope: 'scope',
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
      scope: 'scope',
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
  const entries = [{ adapter: 'daddyrad', executable: daddy }];
  expect(() =>
    parseDeviceProbeApproval(
      { version: 1, entries: [{ adapter: 'storagedaddy', executable: storage }] },
      home,
    ),
  ).toThrow();
  const approval = parseDeviceProbeApproval({ version: 1, entries }, home);
  const probe = vi.fn(async (_command: unknown, adapter: string) =>
    adapter === 'daddyrad' ? ('passed' as const) : ('failed' as const),
  );
  const received = await collectDeviceMcpHealth(approval, home, home, new Set(['daddyrad']), probe);
  expect(received.rows).toEqual([{ project_id: 'daddyrad', status: 'passed' }]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect((await collectDeviceMcpHealth(approval, home, home, new Set(), probe)).rows).toEqual([]);
  expect(() =>
    parseDeviceProbeApproval(
      { version: 1, entries: [{ ...entries[0], args: ['-c', 'unsafe'] }] },
      home,
    ),
  ).toThrow();
  expect(() =>
    parseDeviceProbeApproval(
      { version: 1, entries: [{ ...entries[0], env: { token: 'unsafe' } }] },
      home,
    ),
  ).toThrow();
  expect(() =>
    parseDeviceProbeApproval({ version: 1, entries: [entries[0], entries[0]] }, home),
  ).toThrow();
});

it('requires a valid initialize, listed read capability and MCP tool result before reporting passed', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'device-protocol-')));
  const executable = join(home, 'daddyrad-mcp');
  const fixture = (ok: boolean) => `#!${process.execPath}
const rl=require('node:readline').createInterface({input:process.stdin}); rl.on('line',line=>{const req=JSON.parse(line);if(!req.id)return;const result=req.id===1?{protocolVersion:'2025-11-25',serverInfo:{name:'fixture',version:'1'}}:req.id===2?{tools:[{name:'daddy_capabilities'}]}:${ok ? '({content:[{type:"text",text:"PRIVATE_CANARY"}]})' : '({})'};console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));});`;
  const approval = parseDeviceProbeApproval(
    { version: 1, entries: [{ adapter: 'daddyrad', executable }] },
    home,
  );
  for (const passed of [false, true]) {
    await writeFile(executable, fixture(passed));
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
    { adapter: 'codevetter', executable: python, pluginRoot, pluginData },
    { adapter: 'posttrainllm', executable: python },
    { adapter: 'mashup-media', executable: python, stateRoot, skillsRoot, inputRoot },
  ];
  const approval = parseDeviceProbeApproval({ version: 1, entries }, home);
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
      version: 1,
      entries: [{ adapter: 'posttrainllm', executable: join(home, 'missing/python3') }],
    },
    home,
  );
  expect(
    (await collectDeviceMcpHealth(missing, home, home, new Set(['posttrainllm']), probe)).rows,
  ).toEqual([{ project_id: 'posttrainllm', status: 'unverified' }]);
});
