import { z } from 'zod';

export const FLEET_METRIC_CLOCK_TOLERANCE_MS = 5 * 60_000;
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const metrics = [
  'domain_rating',
  'desktop_psi_score',
  'desktop_lcp_ms',
  'mobile_psi_score',
  'mobile_lcp_ms',
  'search_clicks',
  'search_impressions',
  'search_average_position',
] as const;

const observationSchema = z
  .object({
    metric: z.enum(metrics),
    value: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
    observed_at: timestamp,
    fresh_until: timestamp,
    state: z.enum(['current', 'stale', 'retained']),
    samples: z.number().int().min(5).max(Number.MAX_SAFE_INTEGER).optional(),
    window: z.object({ from: timestamp, to: timestamp }).strict().optional(),
  })
  .strict()
  .refine((row) => {
    if (row.fresh_until <= row.observed_at) return false;
    if (row.metric.startsWith('search_')) {
      return (
        row.samples === undefined &&
        !!row.window &&
        row.window.from < row.window.to &&
        row.window.to <= row.observed_at &&
        (row.metric === 'search_average_position' ? row.value >= 1 : Number.isInteger(row.value))
      );
    }
    if (row.window) return false;
    if (row.metric === 'domain_rating') return row.samples === undefined && row.value <= 100;
    return (
      row.samples !== undefined && (row.metric.endsWith('_ms') ? row.value >= 1 : row.value <= 100)
    );
  });

const projectSchema = z
  .object({
    catalog_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/),
    observations: z.array(observationSchema).min(1).max(metrics.length),
  })
  .strict()
  .refine(
    (row) =>
      new Set(row.observations.map((observation) => observation.metric)).size ===
      row.observations.length,
  );

const summaryFields = {
  schema_version: z.literal(1),
  generated_at: timestamp,
  projects: z.array(projectSchema).max(60),
};
function qualifySnapshot(snapshot: {
  generated_at: number;
  projects: z.infer<typeof projectSchema>[];
}) {
  const allowedDate = snapshot.generated_at + FLEET_METRIC_CLOCK_TOLERANCE_MS;
  return (
    new Set(snapshot.projects.map((project) => project.catalog_id)).size ===
      snapshot.projects.length &&
    snapshot.projects.every((project) =>
      project.observations.every((observation) => observation.observed_at <= allowedDate),
    )
  );
}

export const FleetMetricSummaryV1 = z
  .object({ ...summaryFields, source: z.literal('fleet-local') })
  .strict()
  .refine(qualifySnapshot);
export const FleetMetricReadSummaryV1 = z
  .object({ ...summaryFields, source: z.enum(['fleet-local', 'fleet-cloud']) })
  .strict()
  .refine(qualifySnapshot);
export type FleetMetricSummary = z.infer<typeof FleetMetricReadSummaryV1>;
