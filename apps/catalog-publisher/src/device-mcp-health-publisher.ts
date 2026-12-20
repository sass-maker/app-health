import {
  DEVICE_MCP_HEALTH_INTERVAL_MS,
  DeviceMcpHealthReportV1,
  type DeviceMcpHealthReport,
  type DeviceMcpHealthConsent,
} from '@app-health/contracts';
import {
  publisherRequest,
  type PublisherConfig,
  type CatalogProjection,
} from './catalog-publisher.js';

type DeviceHealthReservation = {
  scope: string;
  epoch: string;
  catalogHash: string;
  approvalFingerprint: string | null;
  startedAt: number;
  lastAttemptAt: number;
};
type CompletedAttempt = DeviceHealthReservation & {
  attempts: 1 | 2;
  report: DeviceMcpHealthReport;
  accepted: boolean;
};
export type DeviceHealthAttempt =
  CompletedAttempt | (DeviceHealthReservation & { attempts: 0; report: null; accepted: false });

type DeviceHealthOptions = {
  connection: PublisherConfig;
  secret: string;
  consent: DeviceMcpHealthConsent;
  catalog: CatalogProjection;
  scope: string;
  approvalFingerprint: string;
  previous: DeviceHealthAttempt | null;
  collect: () => Promise<DeviceMcpHealthReport>;
  persist: (attempt: DeviceHealthAttempt) => Promise<void>;
  now?: number;
  request?: typeof publisherRequest;
};
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const hash = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function validReservation(
  value: Record<string, unknown>,
): value is Record<string, unknown> & Omit<DeviceHealthReservation, 'approvalFingerprint'> {
  return (
    hash(value.scope) &&
    hash(value.catalogHash) &&
    typeof value.epoch === 'string' &&
    timestamp(value.startedAt) &&
    timestamp(value.lastAttemptAt)
  );
}
function legacyCompleted(value: Record<string, unknown>) {
  return (
    Object.keys(value).sort().join(',') ===
      'accepted,attempts,catalogHash,epoch,lastAttemptAt,report,scope,startedAt' &&
    (value.attempts === 1 || value.attempts === 2) &&
    typeof value.accepted === 'boolean' &&
    DeviceMcpHealthReportV1.safeParse(value.report).success
  );
}
export function parseDeviceHealthAttempt(value: unknown): DeviceHealthAttempt {
  if (!record(value) || !validReservation(value)) throw new Error('Invalid device health attempt');
  const core = {
    scope: value.scope,
    epoch: value.epoch,
    catalogHash: value.catalogHash,
    startedAt: value.startedAt,
    lastAttemptAt: value.lastAttemptAt,
  };
  // Pre-fingerprint attempts still reserve the original daily budget. Their
  // reports cannot be retried because the approved command is unbound.
  if (legacyCompleted(value))
    return { ...core, approvalFingerprint: null, attempts: 0, report: null, accepted: false };
  if (!hash(value.approvalFingerprint)) throw new Error('Invalid device health attempt');
  const reservation = { ...core, approvalFingerprint: value.approvalFingerprint };
  if (value.attempts === 0 && value.report === null && value.accepted === false)
    return { ...reservation, attempts: 0, report: null, accepted: false };
  const report = DeviceMcpHealthReportV1.safeParse(value.report);
  if (
    !report.success ||
    !(value.attempts === 1 || value.attempts === 2) ||
    typeof value.accepted !== 'boolean'
  )
    throw new Error('Invalid device health attempt');
  return {
    ...reservation,
    attempts: value.attempts,
    report: report.data,
    accepted: value.accepted,
  };
}
function retryableAttempt(
  previous: DeviceHealthAttempt,
  now: number,
): previous is CompletedAttempt {
  return (
    previous.report !== null &&
    !previous.accepted &&
    previous.attempts === 1 &&
    now - previous.lastAttemptAt >= 60_000 &&
    now - previous.report.checked_at <= 5 * 60_000
  );
}
function sameApproval(previous: DeviceHealthAttempt, options: DeviceHealthOptions) {
  return (
    previous.epoch === options.consent.consent_epoch &&
    previous.catalogHash === options.catalog.hash &&
    previous.approvalFingerprint === options.approvalFingerprint
  );
}
async function reserveAndCollect(
  options: DeviceHealthOptions,
  now: number,
): Promise<CompletedAttempt> {
  const reservation = {
    scope: options.scope,
    epoch: options.consent.consent_epoch,
    catalogHash: options.catalog.hash,
    approvalFingerprint: options.approvalFingerprint,
    startedAt: now,
    lastAttemptAt: now,
  };
  await options.persist({ ...reservation, attempts: 0, report: null, accepted: false });
  const report = DeviceMcpHealthReportV1.parse(await options.collect());
  return { ...reservation, attempts: 1, report, accepted: false };
}
export async function publishDeviceHealth(options: DeviceHealthOptions) {
  const {
    connection,
    secret,
    consent,
    catalog,
    scope,
    previous,
    persist,
    now = Date.now(),
    request = publisherRequest,
  } = options;
  if (
    consent.last_received_at !== null &&
    now - consent.last_received_at < DEVICE_MCP_HEALTH_INTERVAL_MS
  )
    return;
  let attempt: CompletedAttempt;
  // Daily reservation is independent of catalog changes, local approval changes
  // and cloud consent rotation for this paired connection. Retry only the
  // same completed, still-authorized report.
  const recent =
    previous?.scope === scope && now - previous.startedAt < DEVICE_MCP_HEALTH_INTERVAL_MS;
  if (recent) {
    if (!sameApproval(previous, options) || !retryableAttempt(previous, now)) return;
    attempt = { ...previous, lastAttemptAt: now, attempts: 2 };
  } else attempt = await reserveAndCollect(options, now);
  await persist(attempt);
  const response = (await request(
    connection.origin,
    '/v1/catalog/publisher/device-mcp-health',
    secret,
    { ...attempt.report, consent_epoch: attempt.epoch },
    catalog.hash,
  )) as { checked_at?: number };
  if (response.checked_at !== attempt.report.checked_at)
    throw new Error('Device health report unavailable');
  await persist({ ...attempt, accepted: true });
}
