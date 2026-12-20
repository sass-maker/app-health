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

export type DeviceHealthAttempt = {
  scope: string;
  epoch: string;
  catalogHash: string;
  startedAt: number;
  lastAttemptAt: number;
  attempts: number;
  report: DeviceMcpHealthReport;
  accepted: boolean;
};
type DeviceHealthOptions = {
  connection: PublisherConfig;
  secret: string;
  consent: DeviceMcpHealthConsent;
  catalog: CatalogProjection;
  scope: string;
  previous: DeviceHealthAttempt | null;
  collect: () => Promise<DeviceMcpHealthReport>;
  persist: (attempt: DeviceHealthAttempt) => Promise<void>;
  now?: number;
  request?: typeof publisherRequest;
};
function retryableAttempt(previous: DeviceHealthAttempt, now: number) {
  const report = DeviceMcpHealthReportV1.safeParse(previous.report);
  return (
    report.success &&
    !previous.accepted &&
    previous.attempts === 1 &&
    Number.isFinite(previous.lastAttemptAt) &&
    now - previous.lastAttemptAt >= 60_000 &&
    now - report.data.checked_at <= 5 * 60_000
  );
}
export async function publishDeviceHealth(options: DeviceHealthOptions) {
  const {
    connection,
    secret,
    consent,
    catalog,
    scope,
    previous,
    collect,
    persist,
    now = Date.now(),
    request = publisherRequest,
  } = options;
  if (
    consent.last_received_at !== null &&
    now - consent.last_received_at < DEVICE_MCP_HEALTH_INTERVAL_MS
  )
    return;
  let attempt: DeviceHealthAttempt;
  const recent =
    previous?.scope === scope &&
    previous.epoch === consent.consent_epoch &&
    typeof previous.startedAt === 'number' &&
    now - previous.startedAt >= 0 &&
    now - previous.startedAt < DEVICE_MCP_HEALTH_INTERVAL_MS;
  if (recent && previous.catalogHash !== catalog.hash) return;
  if (recent) {
    if (!retryableAttempt(previous, now)) return;
    attempt = { ...previous, lastAttemptAt: now, attempts: previous.attempts + 1 };
  } else {
    const report = DeviceMcpHealthReportV1.parse(await collect());
    attempt = {
      scope,
      epoch: consent.consent_epoch,
      catalogHash: catalog.hash,
      startedAt: now,
      lastAttemptAt: now,
      attempts: 1,
      report,
      accepted: false,
    };
  }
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
