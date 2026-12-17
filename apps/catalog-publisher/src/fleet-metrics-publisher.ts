import { CatalogPublisherFleetMetricsV1, FleetMetricSummaryV1 } from '@app-health/contracts';
import { projectFleetMetricSummary } from '../../../local/fleet-owner/scripts/readiness-summary.mjs';
import {
  publisherRequest,
  type CatalogProjection,
  readResponseJson,
  type PublisherConfig,
} from './catalog-publisher.js';

const path = '/v1/catalog/publisher/fleet-metrics';
const readinessUrl = 'http://127.0.0.1:4187/v1/readiness';

export async function publishFleetMetrics(
  connection: PublisherConfig,
  secret: string,
  catalog: CatalogProjection,
) {
  const consent = CatalogPublisherFleetMetricsV1.parse(
    await publisherRequest(connection.origin, path, secret),
  );
  if (consent.publisher_id !== connection.publisherId) throw new Error('Publisher changed');
  if (!consent.enabled) return { state: 'disabled' as const };

  const response = await fetch(readinessUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('The local Fleet workspace is unavailable');
  if (response.headers.get('x-app-health-fleet-registry') !== catalog.identity) {
    await response.body?.cancel();
    throw new Error('The running Fleet workspace uses a different catalog');
  }
  const readiness = (await readResponseJson(response, 8 * 1024 * 1024)) as {
    fleetMeasurementScope?: string;
  } | null;
  if (readiness?.fleetMeasurementScope !== catalog.measurementScope)
    throw new Error('The local dashboard registry needs to be synchronized');
  const summary = FleetMetricSummaryV1.parse(projectFleetMetricSummary(readiness, catalog.ids));
  if (!summary.projects.length) return { state: 'waiting_for_data' as const };
  const receipt = (await publisherRequest(
    connection.origin,
    path,
    secret,
    summary,
    catalog.hash,
  )) as {
    generated_at?: number;
  } | null;
  if (receipt?.generated_at !== summary.generated_at)
    throw new Error('Fleet metrics were not saved');
  return {
    state: 'synchronized' as const,
    generated_at: receipt.generated_at,
    project_count: summary.projects.length,
  };
}
