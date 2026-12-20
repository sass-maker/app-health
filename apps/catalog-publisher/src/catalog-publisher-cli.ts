import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import process from 'node:process';
import {
  enrollPublisher,
  checkCatalogSource,
  publishOnce,
  PublisherFailure,
  type PublisherConfig,
  type CatalogProjection,
} from './catalog-publisher.js';
import { publishFleetMetrics } from './fleet-metrics-publisher.js';
import {
  parseDeviceProbeApproval,
  collectDeviceMcpHealth,
  deviceProbeApprovalFingerprint,
  verifyDeviceProbeApproval,
} from './device-mcp-probe.js';
import { publishDeviceHealth, parseDeviceHealthAttempt } from './device-mcp-health-publisher.js';
import type { DeviceMcpHealthConsent } from '@app-health/contracts';

const label = 'com.sassmaker.app-health.catalog-publisher';
type PublisherHost = {
  home: string;
  platform: string;
  node: string;
  entry: string;
  uid: number;
  locked: boolean;
  execute: (program: string, args: string[], input?: string) => string;
  output: (value: unknown) => void;
};
function localFailureHint(code: string) {
  if (code === 'install_required')
    return 'Run the publisher install command first, then pair this Mac.';
  if (['connection_inactive', 'credential_unavailable', 'configuration_unavailable'].includes(code))
    return 'Run pair, then approve the connection in App Health.';
  return undefined;
}
function command(program: string, args: string[], input?: string) {
  const result = spawnSync(program, args, {
    input,
    encoding: 'utf8',
    timeout: 120_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.status === 75 && args[0] === 'lock') return JSON.stringify({ state: 'busy' });
  if (result.status !== 0) {
    if (args[0] === 'lock') {
      try {
        const failure = JSON.parse(result.stdout) as { state?: unknown; error?: unknown };
        if (
          failure.state === 'error' &&
          typeof failure.error === 'string' &&
          [
            'invalid_catalog',
            'source_unavailable',
            'service_unavailable',
            'review_required',
            'conflict',
            'install_required',
            'configuration_unavailable',
            'credential_unavailable',
            'connection_inactive',
          ].includes(failure.error)
        )
          throw new PublisherFailure(
            failure.error as ConstructorParameters<typeof PublisherFailure>[0],
          );
      } catch (error) {
        if (error instanceof PublisherFailure)
          throw error; /* Other child output is never echoed. */
      }
    }
    throw new Error('Local service operation failed');
  }
  return result.stdout;
}
function options(args: string[]) {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!['--catalog', '--origin', '--label'].includes(key ?? '') || !value || result.has(key!))
      throw new Error('Invalid arguments');
    result.set(key!, value);
  }
  return result;
}
function origin(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('Use the HTTPS App Health origin');
  return url.origin;
}
function scheduledRun(args: string[]) {
  if (!args.length) return false;
  if (args.length === 1 && args[0] === '--scheduled') return true;
  throw new Error('Unexpected arguments');
}
function xml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
async function atomicJson(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function metricsScope(connection: PublisherConfig) {
  return createHash('sha256')
    .update(JSON.stringify([connection.origin, connection.publisherId, connection.catalog]))
    .digest('hex');
}

type MetricsStatus = { checked_at: number; scope: string; state: string };

class LocalPublisher {
  private readonly host: PublisherHost;
  private readonly directory: string;
  private readonly configPath: string;
  private readonly launchAgent: string;
  private readonly installedEntry: string;
  private readonly helper: string;
  constructor(host: PublisherHost) {
    this.host = host;
    this.directory = join(host.home, 'Library/Application Support/App Health/Catalog Publisher');
    this.configPath = join(this.directory, 'connection.json');
    this.launchAgent = join(host.home, 'Library/LaunchAgents', `${label}.plist`);
    this.installedEntry = join(this.directory, 'catalog-publisher.mjs');
    this.helper = join(this.directory, 'catalog-keychain');
  }
  async main(argv: string[]) {
    const [action, ...args] = argv;
    if (this.host.platform !== 'darwin')
      throw new Error('The background publisher currently supports macOS');
    if (['pair', 'run', 'approve-device-health'].includes(action) && !this.host.locked) {
      await this.requireInstalled();
      this.host.output(
        JSON.parse(
          this.host.execute(this.helper, [
            'lock',
            join(this.directory, 'run.lock'),
            this.host.node,
            this.host.entry,
            action,
            ...args,
          ]),
        ),
      );
      return;
    }
    if (action === 'pair') return this.pair(args);
    if (action === 'approve-device-health') return this.approveDeviceHealth(args);
    if (action === 'check-source') {
      const source = options(args).get('--catalog') ?? '';
      if (!isAbsolute(source)) throw new Error('Provide an absolute canonical catalog path');
      this.host.output(await checkCatalogSource(source));
      return;
    }
    if (action === 'run') return this.run(scheduledRun(args));
    if (args.length) throw new Error('Unexpected arguments');
    if (action === 'install') {
      await this.install();
      this.host.output({ state: 'installed', interval_seconds: 60 });
      return;
    }
    if (action === 'stop') {
      await this.stop();
      this.host.output({
        state: 'stopped',
        connection: 'retained; revoke it in App Health to remove access',
      });
      return;
    }
    if (action === 'status') return this.status();
    throw new Error(
      'Use install, pair --catalog /absolute/projects.json, approve-device-health --manifest /absolute/approved-adapters.json, run, status, or stop',
    );
  }
  private async approveDeviceHealth(args: string[]) {
    if (args.length !== 2 || args[0] !== '--manifest' || !args[1] || !isAbsolute(args[1]))
      throw new Error('Provide the reviewed local adapter manifest');
    const connection = await this.config();
    const approval = parseDeviceProbeApproval(
      JSON.parse(await readFile(args[1], 'utf8')),
      this.host.home,
    );
    await verifyDeviceProbeApproval(approval, this.host.home);
    await atomicJson(join(this.directory, 'device-mcp-approval.json'), {
      scope: metricsScope(connection),
      approval,
    });
    this.host.output({
      state: 'approved',
      adapters: approval.entries.map((entry) => entry.adapter),
    });
  }
  private async metricsStatus(connection: PublisherConfig): Promise<MetricsStatus | null> {
    const path = join(this.directory, 'fleet-metrics-status.json');
    return readFile(path, 'utf8')
      .then((raw) => {
        const status = JSON.parse(raw) as MetricsStatus;
        return status.scope === metricsScope(connection) ? status : null;
      })
      .catch(() => null);
  }

  private async readDeviceApproval(connection: PublisherConfig) {
    const raw = await readFile(join(this.directory, 'device-mcp-approval.json'), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (raw === null) return null;
    const stored = JSON.parse(raw) as { scope?: unknown; approval?: unknown };
    if (stored.scope !== metricsScope(connection)) return null;
    return parseDeviceProbeApproval(stored.approval, this.host.home);
  }
  private async deviceApprovalStatus(connection: PublisherConfig) {
    try {
      const approval = await this.readDeviceApproval(connection);
      if (!approval) return null;
      await verifyDeviceProbeApproval(approval, this.host.home);
      return { state: 'approved' };
    } catch {
      return { state: 'reapproval_required' };
    }
  }
  private async status() {
    const status = JSON.parse(await readFile(join(this.directory, 'status.json'), 'utf8'));
    const connection = await this.config().catch(() => null);
    const metrics = connection && (await this.metricsStatus(connection));
    const device = connection && (await this.deviceApprovalStatus(connection));
    const { scope: _scope, ...publicMetrics } = metrics ?? {};
    this.host.output({
      ...status,
      ...(metrics ? { fleet_metrics: publicMetrics } : {}),
      ...(device ? { device_mcp_health: device } : {}),
    });
  }

  private async requireInstalled() {
    try {
      await access(this.helper);
    } catch {
      throw new PublisherFailure('install_required');
    }
  }
  private async config() {
    const value = JSON.parse(await readFile(this.configPath, 'utf8')) as PublisherConfig;
    origin(value.origin);
    if (
      !isAbsolute(value.catalog) ||
      !/^[a-f0-9-]{36}$/.test(value.publisherId) ||
      !/^[A-F0-9]{12}$/.test(value.code)
    )
      throw new Error('Invalid local connection');
    return value;
  }
  private gui() {
    return `gui/${this.host.uid}`;
  }
  private async stop() {
    try {
      this.host.execute('/bin/launchctl', ['bootout', `${this.gui()}/${label}`]);
    } catch {
      /* An absent launch agent is already stopped. */
    }
    await unlink(this.launchAgent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  private async install() {
    const source = dirname(this.host.entry);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.stop();
    if (this.host.entry !== this.installedEntry) {
      await copyFile(this.host.entry, this.installedEntry);
      await copyFile(join(source, 'catalog-keychain'), this.helper);
      await chmod(this.helper, 0o700);
    }
    await mkdir(dirname(this.launchAgent), { recursive: true });
    await writeFile(
      this.launchAgent,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(this.host.node)}</string><string>${xml(this.installedEntry)}</string><string>run</string><string>--scheduled</string></array>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(join(this.directory, 'service.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(this.directory, 'service-error.log'))}</string>
</dict></plist>`,
      { mode: 0o600 },
    );
    this.host.execute('/bin/launchctl', ['bootstrap', this.gui(), this.launchAgent]);
  }
  private async pair(args: string[]) {
    const input = options(args);
    const catalog = input.get('--catalog') ?? '';
    const endpoint = origin(input.get('--origin') ?? 'https://health.sassmaker.com');
    if (!isAbsolute(catalog)) throw new Error('Provide an absolute canonical catalog path');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const enrollment = await enrollPublisher(
      endpoint,
      input.get('--label') ?? 'Fleet catalog on this Mac',
    );
    this.host.execute(this.helper, ['put', enrollment.publisher_id], enrollment.secret);
    await atomicJson(this.configPath, {
      origin: endpoint,
      catalog,
      publisherId: enrollment.publisher_id,
      code: enrollment.code,
    });
    this.host.output({
      state: 'pending',
      code: enrollment.code,
      approval_url: `${endpoint}/app`,
      expires_at: enrollment.expires_at,
    });
  }
  private async connectionCredential() {
    let connection: PublisherConfig;
    try {
      connection = await this.config();
    } catch {
      throw new PublisherFailure('configuration_unavailable');
    }
    try {
      const secret = this.host.execute(this.helper, ['get', connection.publisherId]);
      if (!/^ahcp_[a-f0-9]{64}$/.test(secret)) throw new Error('Unavailable');
      return { connection, secret };
    } catch {
      throw new PublisherFailure('credential_unavailable');
    }
  }
  private async run(scheduled: boolean) {
    try {
      const { connection, secret } = await this.connectionCredential();
      const statusPath = join(this.directory, 'status.json');
      const previous = await readFile(statusPath, 'utf8')
        .then(
          (text) =>
            JSON.parse(text)?.remote_confirmation as { key: string; at: number } | undefined,
        )
        .catch(() => undefined);
      const age = Date.now() - (previous?.at ?? 0);
      // launchd checks local changes every minute. An unchanged projection sends
      // a remote heartbeat roughly every two minutes, inside the three-minute UI window.
      let remote = age >= 0 && age < 90_000 ? previous : undefined;
      let projectedCatalog: CatalogProjection | undefined;
      let deviceConsent: DeviceMcpHealthConsent | null = null;
      const result = await publishOnce(connection, secret, 500, {
        projected: (catalog) => {
          projectedCatalog = catalog;
        },
        recent: scheduled ? remote?.key : undefined,
        deviceConsent: (consent) => {
          deviceConsent = consent;
        },
        verified: (key) => {
          remote = { key, at: Date.now() };
        },
      });
      await atomicJson(statusPath, {
        ...result,
        checked_at: Date.now(),
        remote_confirmation: result.state === 'pending' ? undefined : remote,
      });
      if (result.state !== 'pending' && projectedCatalog) {
        await this.syncDeviceHealth(connection, secret, projectedCatalog, deviceConsent).catch(
          () => undefined,
        );
        try {
          await this.syncFleetMetrics(connection, secret, scheduled, projectedCatalog);
        } catch {
          this.host.output({ ...result, fleet_metrics: { state: 'status_unavailable' } });
          return;
        }
      }
      this.host.output(result);
    } catch (error) {
      const code = error instanceof PublisherFailure ? error.code : 'service_unavailable';
      const hint = localFailureHint(code);
      await atomicJson(join(this.directory, 'status.json'), {
        state: 'error',
        error: code,
        hint,
        checked_at: Date.now(),
      });
      throw error;
    }
  }
  private async syncDeviceHealth(
    connection: PublisherConfig,
    secret: string,
    catalog: CatalogProjection,
    consent: DeviceMcpHealthConsent | null,
  ) {
    if (!consent) return;
    const scope = metricsScope(connection);
    const approval = await this.readDeviceApproval(connection);
    if (!approval) return;
    const statusPath = join(this.directory, 'device-mcp-health-status.json');
    const previous = await readFile(statusPath, 'utf8')
      .then((raw) => parseDeviceHealthAttempt(JSON.parse(raw)))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    // Canonical owner source is fleet/app-health/local/fleet-owner/catalog/projects.json.
    const fleetRoot = resolve(dirname(catalog.sourcePath), '../../../..');
    await publishDeviceHealth({
      connection,
      secret,
      consent,
      catalog,
      scope,
      approvalFingerprint: deviceProbeApprovalFingerprint(approval),
      previous,
      collect: () =>
        collectDeviceMcpHealth(approval, this.host.home, fleetRoot, new Set(catalog.ids)),
      persist: (attempt) => atomicJson(statusPath, attempt),
    });
  }
  private async syncFleetMetrics(
    connection: PublisherConfig,
    secret: string,
    scheduled: boolean,
    catalog: CatalogProjection,
  ) {
    const path = join(this.directory, 'fleet-metrics-status.json');
    const previous = await this.metricsStatus(connection);
    const now = Date.now();
    const age = now - (previous?.checked_at ?? 0);
    const interval =
      (previous?.state === 'synchronized' || previous?.state === 'disabled' ? 15 : 2) * 60_000;
    if (scheduled && age >= 0 && age < interval) return;
    const result = await publishFleetMetrics(connection, secret, catalog).catch(() => ({
      state: 'unavailable' as const,
    }));
    await atomicJson(path, { ...result, checked_at: now, scope: metricsScope(connection) });
  }
}

export async function runCatalogPublisher(argv: string[], overrides: Partial<PublisherHost> = {}) {
  const host: PublisherHost = {
    home: homedir(),
    platform: process.platform,
    node: process.execPath,
    entry: fileURLToPath(import.meta.url),
    uid: process.getuid?.() ?? 0,
    locked: process.env.APP_HEALTH_CATALOG_LOCKED === '1',
    output: (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
    ...overrides,
    execute: overrides.execute ?? command,
  };
  await new LocalPublisher(host).main(argv);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCatalogPublisher(process.argv.slice(2)).catch((error: unknown) => {
    process.stdout.write(
      `${JSON.stringify({ state: 'error', error: error instanceof PublisherFailure ? error.code : 'local_service_unavailable', message: error instanceof PublisherFailure ? localFailureHint(error.code) : undefined })}\n`,
    );
    process.exitCode = 1;
  });
}
