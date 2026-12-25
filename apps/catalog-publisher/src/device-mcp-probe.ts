import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile, realpath, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { constants } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { DeviceMcpHealthReport, DeviceMcpHealthStatus } from '@app-health/contracts';

const scripts = {
  'knowledge-base': 'knowledge-base/cloudflare/worker/scripts/kb-mcp.mjs',
  pace: 'pace/mcp/server.py',
  'nutrition-formula-engine': 'nutrition-formula-engine/mcp/server.py',
  'meme-lab': 'meme-lab/mcp/index.mjs',
  'app-health': 'app-health/local/fleet-owner/apps/backend/scripts/mcp-local.mjs',
  rolepatch: 'rolepatch/scripts/resume-mcp.mjs',
  techdata: 'techdata/scripts/techdata-local-mcp.ts',
  'domain-inbox': 'domain-inbox/cli/fleet-mcp.ts',
} as const;
const adapters = {
  'knowledge-base': { project: 'knowledge-base', tool: 'knowledge_base_probe', args: {} },
  pace: { project: 'pace', tool: 'pace_list_builtin_automations', args: {} },
  'nutrition-formula-engine': {
    project: 'nutrition-formula-engine',
    tool: 'formula_search_ingredients',
    args: { query: 'rice', limit: 1 },
  },
  'free-ai': { project: 'free-ai', tool: 'list_free_ai_models', args: { limit: 1 } },
  'meme-lab': { project: 'meme-lab', tool: 'meme_lab_list_filters', args: {} },
  'app-health': { project: 'app-health', tool: 'list_project_readiness', args: { limit: 1 } },
  rolepatch: {
    project: 'rolepatch',
    tool: 'rolepatch_check_keywords',
    args: { resume_markdown: 'Software testing', jd_text: 'Software testing' },
  },
  techdata: { project: 'techdata', tool: 'export_product_hunt_research_trace', args: {} },
  'domain-inbox': { project: 'domain-inbox', tool: 'list_accounts', args: {} },
  anchor: { project: 'anchor', tool: 'focus_overview', args: {} },

  codevetter: { project: 'codevetter', tool: 'list_invocations', args: { limit: 1 } },
  posttrainllm: { project: 'posttrainllm', tool: 'list_learning_paths', args: {} },
  'mashup-media': { project: 'fleet-social', tool: 'media_capabilities', args: {} },
  daddyrad: { project: 'daddyrad', tool: 'daddy_capabilities', args: {} },
} as const;
type Adapter = keyof typeof adapters;
type Entry = {
  adapter: Adapter;
  executable: string;
  executableTarget: string;
  pluginRoot?: string;
  pluginData?: string;
  stateRoot?: string;
  inputRoot?: string;
  skillsRoot?: string;
  script?: string;
  sha256?: string;
};
export type DeviceProbeApproval = { version: 2; entries: Entry[] };
const record = (x: unknown): x is Record<string, unknown> =>
  Boolean(x && typeof x === 'object' && !Array.isArray(x));
const pathValue = (x: unknown): x is string =>
  typeof x === 'string' && x.length <= 4096 && isAbsolute(x) && !x.includes('\0');
function inside(path: string, root: string) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}
function python(path: string) {
  return /^python(?:3(?:\.\d+)?)?$/.test(basename(path));
}
function validPlugin(entry: Record<string, unknown>, home: string, keys: string) {
  const root = join(home, '.codex/plugins');
  return (
    keys === 'adapter,executable,executableTarget,pluginData,pluginRoot' &&
    pathValue(entry.pluginRoot) &&
    pathValue(entry.pluginData) &&
    inside(entry.pluginRoot, root) &&
    inside(entry.pluginData, root)
  );
}
function validMashup(entry: Record<string, unknown>, keys: string) {
  return (
    keys === 'adapter,executable,executableTarget,inputRoot,skillsRoot,stateRoot' &&
    [entry.stateRoot, entry.inputRoot, entry.skillsRoot].every(pathValue)
  );
}
function isScript(adapter: string): adapter is keyof typeof scripts {
  return Object.hasOwn(scripts, adapter);
}
function isNodeAdapter(adapter: string) {
  return adapter === 'free-ai' || (isScript(adapter) && !scripts[adapter].endsWith('.py'));
}
function pinnedEntry(entry: Record<string, unknown>, keys: string, adapter: string) {
  if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
  if (adapter === 'anchor')
    return (
      keys === 'adapter,executable,executableTarget,sha256' &&
      basename(String(entry.executable)) === 'anchor-mcp'
    );
  return (
    keys === 'adapter,executable,executableTarget,script,sha256' &&
    pathValue(entry.script) &&
    (isNodeAdapter(adapter)
      ? basename(String(entry.executable)) === 'node'
      : python(String(entry.executable)))
  );
}
function needsPin(adapter: string) {
  return isScript(adapter) || adapter === 'free-ai' || adapter === 'anchor';
}
function entryValid(entry: unknown, home: string): entry is Entry {
  if (
    !record(entry) ||
    typeof entry.adapter !== 'string' ||
    !Object.hasOwn(adapters, entry.adapter) ||
    !pathValue(entry.executable) ||
    !pathValue(entry.executableTarget)
  )
    return false;
  const keys = Object.keys(entry).sort().join(',');
  if (needsPin(entry.adapter)) return pinnedEntry(entry, keys, entry.adapter);
  if (entry.adapter === 'daddyrad')
    return (
      keys === 'adapter,executable,executableTarget' &&
      basename(entry.executable) === 'daddyrad-mcp'
    );
  if (!python(entry.executable)) return false;
  if (entry.adapter === 'codevetter') return validPlugin(entry, home, keys);
  if (entry.adapter === 'mashup-media') return validMashup(entry, keys);
  return (
    keys === 'adapter,executable,executableTarget,script' &&
    pathValue(entry.script) &&
    basename(entry.script) === 'server.py'
  );
}
export function parseDeviceProbeApproval(value: unknown, home: string): DeviceProbeApproval {
  if (
    !record(value) ||
    Object.keys(value).sort().join(',') !== 'entries,version' ||
    value.version !== 2 ||
    !Array.isArray(value.entries) ||
    value.entries.length > Object.keys(adapters).length ||
    !value.entries.length ||
    !value.entries.every((entry) => entryValid(entry, home)) ||
    new Set(value.entries.map((entry) => entry.adapter)).size !== value.entries.length
  )
    throw new Error('Invalid device probe approval');
  return { version: 2, entries: value.entries };
}
export function deviceProbeApprovalFingerprint(approval: DeviceProbeApproval) {
  const canonical = [...approval.entries]
    .sort((a, b) => a.adapter.localeCompare(b.adapter))
    .map((entry) => Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
type Command = {
  executable: string;
  argv0: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  scratch?: string;
};
async function trustedExecutable(entry: Entry, home: string) {
  const executable = await realpath(entry.executable);
  if (executable !== entry.executableTarget) return false;
  await access(executable, constants.X_OK);
  if (
    ![home, '/opt/homebrew', '/usr/local', '/usr/bin', '/Applications', '/Library/Frameworks'].some(
      (root) => inside(executable, root),
    )
  )
    return false;
  if (isNodeAdapter(entry.adapter)) return basename(executable) === 'node';
  if (entry.adapter === 'anchor') return basename(executable) === 'anchor-mcp';
  return entry.adapter === 'daddyrad'
    ? basename(executable) === 'daddyrad-mcp'
    : python(executable);
}
export async function verifyDeviceProbeApproval(approval: DeviceProbeApproval, home: string) {
  const valid = await Promise.all(
    approval.entries.map((entry) => trustedExecutable(entry, home).catch(() => false)),
  );
  if (valid.some((value) => !value)) throw new Error('Device MCP health reapproval required');
}
async function configureCodevetter(entry: Entry, home: string, config: Command) {
  const pluginBase = join(home, '.codex/plugins');
  const root = await realpath(entry.pluginRoot!),
    data = await realpath(entry.pluginData!);
  if (!inside(root, pluginBase) || !inside(data, pluginBase)) return null;
  const script = await realpath(join(root, 'scripts/agent-plugin/mcp.py'));
  if (!inside(script, root)) return null;
  config.scratch = await mkdtemp(join(tmpdir(), 'app-health-codevetter-probe-'));
  config.args = [script, '--ledger-dir', config.scratch];
  config.env.PLUGIN_ROOT = root;
  config.env.PLUGIN_DATA = config.scratch;
  return config;
}
async function configurePosttrain(entry: Entry, fleetRoot: string, config: Command) {
  const repo = join(fleetRoot, 'posttrainllm');
  const script = join(repo, 'scripts/mcp/server.py');
  // The approved canonical script must match the repository adjacent to the
  // resolved catalog source. Never follow an alias into another checkout.
  if (
    entry.script !== script ||
    (await realpath(repo)) !== repo ||
    (await realpath(script)) !== script
  )
    return null;
  config.args = [script];
  config.cwd = repo;
  return config;
}
async function configureMashup(entry: Entry, home: string, config: Command) {
  const root = await realpath(join(home, '.local/share/fleet/mcp/mashup-media'));
  const [state, input, skills] = await Promise.all(
    [entry.stateRoot!, entry.inputRoot!, entry.skillsRoot!].map((path) => realpath(path)),
  );
  if (![state, input, skills].every((path) => inside(path, root))) return null;
  await access(state, constants.R_OK);
  // Mashup starts queued jobs on initialization. Exercise the installed
  // protocol in an empty state rather than invoking its live render queue.
  config.scratch = await mkdtemp(join(tmpdir(), 'app-health-mashup-probe-'));
  config.args = [
    '-I',
    '-m',
    'mashup.extension.mcp',
    '--state-dir',
    config.scratch,
    '--input-root',
    input,
    '--skills-root',
    skills,
  ];
  return config;
}
// Only fixed entry points, with explicit local approval of the file content.
// Neither the report nor the manifest accepts an arbitrary argument or environment.
function pinnedPath(entry: Entry, home: string, root: string) {
  if (entry.adapter === 'anchor') {
    const path = entry.executableTarget;
    return ['debug', 'release'].some(
      (mode) => path === join(root, 'anchor/.build/arm64-apple-macosx', mode, 'anchor-mcp'),
    )
      ? path
      : null;
  }
  if (entry.adapter === 'free-ai') {
    const path = entry.script!;
    const rel = relative(join(home, '.local/share/fleet/mcp/free-ai'), path);
    return /^[0-9a-f]{40}\/free-ai-mcp\.mjs$/.test(rel) ? path : null;
  }
  return isScript(entry.adapter) ? join(root, scripts[entry.adapter]) : null;
}
async function configurePinned(entry: Entry, home: string, root: string, config: Command) {
  const path = pinnedPath(entry, home, root);
  if (!path || path !== (entry.script ?? entry.executableTarget) || (await realpath(path)) !== path)
    return null;
  if (
    createHash('sha256')
      .update(await readFile(path))
      .digest('hex') !== entry.sha256
  )
    return null;
  if (entry.adapter !== 'anchor') config.args = [path];
  if (entry.adapter === 'domain-inbox') config.args.unshift('--experimental-transform-types');
  if (entry.adapter === 'knowledge-base') config.args.push('--probe');
  if (entry.adapter === 'rolepatch') config.env.ROLEPATCH_BASE_URL = 'https://rolepatch.com';
  if (entry.adapter === 'anchor' || entry.adapter === 'techdata') {
    config.scratch = await mkdtemp(join(tmpdir(), 'app-health-device-'));
    if (entry.adapter === 'anchor')
      config.env.ANCHOR_STORE_PATH = join(config.scratch, 'probe.json');
    // Trace export reads only process memory. Never load a personal catalogue.
    else config.args.push('--parquet', join(config.scratch, 'unused.parquet'));
  }
  return config;
}
async function command(entry: Entry, home: string, fleetRoot: string) {
  try {
    if (!(await trustedExecutable(entry, home))) return null;
    const env: Record<string, string> = {
      HOME: home,
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      PYTHONNOUSERSITE: '1',
      LANG: 'en_US.UTF-8',
    };
    // macOS framework Python uses PYTHONEXECUTABLE for venv discovery, even
    // under isolated mode. Supply only the locally approved invocation path.
    if (python(entry.executable) && process.platform === 'darwin')
      env.PYTHONEXECUTABLE = entry.executable;
    // Execute the approved target itself. Preserve the original argv[0] for
    // Python venv discovery without relying on the alias during spawn.
    const config: Command = {
      executable: entry.executableTarget,
      argv0: entry.executable,
      args: [],
      cwd: home,
      env,
    };
    if (entry.sha256) return await configurePinned(entry, home, fleetRoot, config);
    if (entry.adapter === 'codevetter') return await configureCodevetter(entry, home, config);
    if (entry.adapter === 'posttrainllm') return await configurePosttrain(entry, fleetRoot, config);
    if (entry.adapter === 'mashup-media') return await configureMashup(entry, home, config);
    return config;
  } catch {
    return null;
  }
}
type Request = { id: number; method: string; params: Record<string, unknown> };
function validHandshake(value: Record<string, unknown>) {
  return (
    record(value.serverInfo) &&
    typeof value.serverInfo.name === 'string' &&
    typeof value.serverInfo.version === 'string' &&
    typeof value.protocolVersion === 'string' &&
    ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(value.protocolVersion)
  );
}
function validToolList(value: Record<string, unknown>, adapter: Adapter) {
  return (
    Array.isArray(value.tools) &&
    value.tools.some((tool) => record(tool) && tool.name === adapters[adapter].tool)
  );
}
function validEmbeddedResource(value: unknown) {
  if (!record(value) || typeof value.uri !== 'string') return false;
  return (
    (typeof value.text === 'string' && value.blob === undefined) ||
    (typeof value.blob === 'string' && value.text === undefined)
  );
}
function validContent(item: unknown) {
  if (!record(item)) return false;
  switch (item.type) {
    case 'text':
      return typeof item.text === 'string';
    case 'image':
    case 'audio':
      return typeof item.data === 'string' && typeof item.mimeType === 'string';
    case 'resource':
      return validEmbeddedResource(item.resource);
    case 'resource_link':
      return typeof item.uri === 'string' && typeof item.name === 'string';
    default:
      return false;
  }
}
function validToolResult(value: Record<string, unknown>) {
  return (
    Array.isArray(value.content) &&
    value.content.every(validContent) &&
    (value.isError === undefined || value.isError === false)
  );
}
function probeRequests(adapter: Adapter): Request[] {
  return [
    {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'App Health device probe', version: '1' },
      },
    },
    { id: 2, method: 'tools/list', params: {} },
    {
      id: 3,
      method: 'tools/call',
      params: { name: adapters[adapter].tool, arguments: adapters[adapter].args },
    },
  ];
}
function stageOutcome(
  stage: number,
  result: Record<string, unknown>,
  adapter: Adapter,
): DeviceMcpHealthStatus | null {
  if (stage === 1) return validHandshake(result) ? null : 'failed';
  if (stage === 3) return validToolResult(result) ? 'passed' : 'failed';
  if (!validToolList(result, adapter)) return 'failed';
  // Discovery only. Calling a mail tool would acquire credentials and read personal data.
  return adapter === 'domain-inbox' ? 'passed' : null;
}
function boundedProbe(
  cmd: Command,
  adapter: Adapter,
  timeout = 10_000,
): Promise<DeviceMcpHealthStatus> {
  return new Promise((resolve) => {
    const child = spawn(cmd.executable, cmd.args, {
      cwd: cmd.cwd,
      argv0: cmd.argv0,
      env: cmd.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
    });
    let ended = false,
      buffer = '',
      bytes = 0,
      stage = 1;
    const requests = probeRequests(adapter);
    const finish = (status: DeviceMcpHealthStatus) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill('SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 250);
      force.unref();
      child.once('close', () => {
        clearTimeout(force);
        resolve(status);
      });
    };
    const timer = setTimeout(() => finish('failed'), timeout);
    const write = (value: unknown) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(value as object) }) + '\n');
    const receive = (raw: string) => {
      let message: unknown;
      try {
        message = JSON.parse(raw);
      } catch {
        finish('failed');
        return;
      }
      if (!record(message) || message.jsonrpc !== '2.0') {
        finish('failed');
        return;
      }
      if (message.id !== stage) return;
      if (!record(message.result) || Object.hasOwn(message, 'error')) {
        finish('failed');
        return;
      }
      const outcome = stageOutcome(stage, message.result, adapter);
      if (outcome) return finish(outcome);
      if (stage === 1) write({ method: 'notifications/initialized', params: {} });
      write(requests[stage++]);
    };
    child.on('error', () => finish('failed'));
    child.stdin.on('error', () => finish('failed'));
    child.on('exit', () => finish('failed'));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (ended) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 512 * 1024) {
        finish('failed');
        return;
      }
      buffer += chunk;
      for (let line = buffer.indexOf('\n'); line !== -1 && !ended; line = buffer.indexOf('\n')) {
        const raw = buffer.slice(0, line);
        buffer = buffer.slice(line + 1);
        receive(raw);
      }
    });
    write(requests[0]);
  });
}
export async function collectDeviceMcpHealth(
  approval: DeviceProbeApproval,
  home: string,
  fleetRoot: string,
  allowedIds: ReadonlySet<string>,
  probe = boundedProbe,
): Promise<DeviceMcpHealthReport> {
  const rows: DeviceMcpHealthReport['rows'] = [];
  const entries = approval.entries.filter((row) => allowedIds.has(adapters[row.adapter].project));
  for (let offset = 0; offset < entries.length; offset += 2) {
    const statuses = await Promise.all(
      entries.slice(offset, offset + 2).map(async (entry) => {
        const cmd = await command(entry, home, fleetRoot);
        try {
          return {
            project_id: adapters[entry.adapter].project,
            status: cmd ? await probe(cmd, entry.adapter) : ('unverified' as const),
          };
        } finally {
          if (cmd?.scratch) await rm(cmd.scratch, { recursive: true, force: true });
        }
      }),
    );
    rows.push(...statuses);
  }
  return {
    checked_at: Date.now(),
    rows: rows.sort((a, b) => a.project_id.localeCompare(b.project_id)),
  };
}
