// V1 endpoint aggregate and query contracts. Aggregates are derived from
// one-minute buckets; raw request events are never stored or returned.

import { z } from 'zod';
import {
  HEALTH_STATES,
  MAX_METHOD_LENGTH,
  MAX_ROUTE_LENGTH,
  WINDOWS,
  type Window,
} from './constants.js';

/** Number of histogram buckets (one per bound plus overflow). */
export const LATENCY_HISTOGRAM_BUCKETS = 16;

/** One-minute aggregate bucket stored by ingest. */
export const BucketV1 = z.object({
  app_id: z.string().min(1),
  environment_id: z.string().min(1),
  bucket_start: z.number().int().min(0),
  method: z.string().min(1).max(MAX_METHOD_LENGTH),
  route: z.string().min(1).max(MAX_ROUTE_LENGTH),
  request_count: z.number().int().min(0),
  error_count: z.number().int().min(0),
  duration_sum_ms: z.number().int().min(0),
  /** Total response payload bytes across events that reported a size. */
  response_bytes_sum: z.number().min(0).optional(),
  /** How many contributing events reported a payload size. */
  response_bytes_measured: z.number().int().min(0).optional(),
  last_seen: z.number().int().min(0).nullable(),
  /** True when any contribution came from a potentially sampled upstream trace stream. */
  upstream_sampled: z.boolean().optional(),
  /** True when the analytics storage sampled contributing measurements. */
  sampled: z.boolean().optional(),
  /** Count in a legacy V1 bin that straddles the 2000ms unhealthy threshold. */
  legacy_ambiguous_latency_count: z.number().int().min(0).optional(),
  /** V2 samples in the 500–1000ms bin whose threshold relation is known. */
  latency_h8_classified_count: z.number().int().min(0).optional(),
  /** Classified V2 samples measured at exactly 1000ms. */
  latency_exact_1000ms_count: z.number().int().min(0).optional(),
  /** Fixed latency histogram counts aligned with LATENCY_BUCKET_BOUNDS_MS. */
  histogram: z.array(z.number().int().min(0)).length(LATENCY_HISTOGRAM_BUCKETS),
});

export type BucketV1 = z.infer<typeof BucketV1>;

/** Endpoint aggregate returned by the query API for a selected window. */
export const EndpointAggregateV1 = z.object({
  method: z.string().min(1).max(MAX_METHOD_LENGTH),
  route: z.string().min(1).max(MAX_ROUTE_LENGTH),
  request_count: z.number().int().min(0),
  error_count: z.number().int().min(0),
  error_rate: z.number().min(0).max(1),
  p50_ms: z.number().min(0),
  p95_ms: z.number().min(0),
  /** Mean response payload bytes over events that reported a size; null when none did. */
  avg_response_bytes: z.number().min(0).nullable().optional(),
  /** Total response payload bytes observed in the window. */
  total_response_bytes: z.number().min(0).optional(),
  /** Percentage growth of average payload size, second half of window vs first half. */
  response_bytes_delta_pct: z.number().nullable().optional(),
  last_seen: z.number().int().min(0).nullable(),
  health_state: z.enum(HEALTH_STATES),
  /** If true, error_rate describes captured events only. Count all public successes in Cloudflare HTTP analytics. */
  successes_at_edge: z.literal(true).optional(),
  /** False when the endpoint inventory survived but WAE sampled out its metrics. */
  metrics_available: z.boolean().optional(),
  /** True when counts and percentiles include trace-derived sampled estimates. */
  upstream_sampled: z.boolean().optional(),
  /** True when the analytics storage sampled contributing measurements. */
  sampled: z.boolean().optional(),
});

export type EndpointAggregateV1 = z.infer<typeof EndpointAggregateV1>;

export const WindowField = z.enum(WINDOWS);
export type WindowField = z.infer<typeof WindowField>;

/** Query request accepted by the endpoint query API. */
export const EndpointQueryRequestV1 = z
  .object({
    app_id: z.string().min(1),
    environment_id: z.string().min(1),
    window: WindowField,
    sort: z.enum(['health', 'requests', 'error_rate', 'p95', 'last_seen']).default('health'),
    sort_dir: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict();

export type EndpointQueryRequestV1 = z.infer<typeof EndpointQueryRequestV1>;

/** Query response returned by the endpoint query API. */
export const EndpointQueryResponseV1 = z.object({
  /** Exclusive end of the measurement window; production uses completed UTC minutes. */
  window_end: z.number().int().min(0).optional(),
  refreshed_at: z.number().int().min(0),
  window: z.enum(WINDOWS),
  endpoints: z.array(EndpointAggregateV1),
});

export type EndpointQueryResponseV1 = z.infer<typeof EndpointQueryResponseV1>;

export const WorkspaceEndpointStateV1 = z.enum([
  'unconfigured',
  'waiting',
  'connected',
  'stale',
  'revoked',
]);
export type WorkspaceEndpointStateV1 = z.infer<typeof WorkspaceEndpointStateV1>;

const WorkspaceCapabilityFreshnessV1 = z.object({
  enabled: z.boolean(),
  first_received_at: z.number().int().min(0).nullable(),
  last_received_at: z.number().int().min(0).nullable(),
});

export const WorkspaceRequestMetricsV1 = z.object({
  successes_at_edge: z.literal(true).optional(),
  request_count: z.number().int().min(0),
  error_count: z.number().int().min(0),
  error_rate: z.number().min(0).max(1),
  p95_ms: z.number().min(0),
  last_seen: z.number().int().min(0).nullable(),
  health_state: z.enum(HEALTH_STATES),
  upstream_sampled: z.boolean().optional(),
});
export type WorkspaceRequestMetricsV1 = z.infer<typeof WorkspaceRequestMetricsV1>;

export const WorkspaceHealthEnvironmentV1 = z.object({
  app_id: z.string().min(1),
  app_name: z.string().min(1),
  environment_id: z.string().min(1),
  environment_name: z.string().min(1),
  analytics: WorkspaceCapabilityFreshnessV1,
  endpoints: z.object({
    state: WorkspaceEndpointStateV1,
    runtime: z.string().nullable(),
    first_received_at: z.number().int().min(0).nullable(),
    last_received_at: z.number().int().min(0).nullable(),
    metrics: WorkspaceRequestMetricsV1.nullable(),
  }),
});
export type WorkspaceHealthEnvironmentV1 = z.infer<typeof WorkspaceHealthEnvironmentV1>;

/** Bounded 24-hour workspace rollup used by the cross-project Watchtower. */
export const WorkspaceHealthSummaryV1 = z.object({
  refreshed_at: z.number().int().min(0),
  window_end: z.number().int().min(0),
  window: z.literal('24h'),
  environments: z.array(WorkspaceHealthEnvironmentV1).max(1000),
});
export type WorkspaceHealthSummaryV1 = z.infer<typeof WorkspaceHealthSummaryV1>;

export type WindowKey = Window;
