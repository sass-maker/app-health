// Bounded owner-only daily engagement report (app-health.daily-engagement.v1).
//
// One completed Asia/Kolkata day across the workspace's declared catalog products. The
// report is a read-only aggregate designed so a later scheduler/delivery
// adapter can reuse the same result. Every metric is honestly bounded: a
// measurable count is a non-negative integer; an unmeasured surface is `null`
// (unknown), never `0`, so "no signal" never reads as "zero engagement".
//
// Privacy: the report carries only counts, canonical IDs, and freshness
// timestamps. It never includes submitted content, email, headers, cookies,
// identities, raw URLs, tokens, or log prop values. Project mapping for
// centralized SaaS Maker logs is resolved to a catalog_id and discarded.

import { z } from 'zod';

export const DAILY_ENGAGEMENT_SCHEMA = 'app-health.daily-engagement.v1' as const;

/** Report calendar date in Asia/Kolkata, YYYY-MM-DD. */
export const ReportDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date YYYY-MM-DD')
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
      Number.isSafeInteger(year) &&
      year >= 2000 &&
      year <= 9999 &&
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    );
  }, 'valid calendar date');

/** One configured primary call-to-action event count for a product. */
export const DailyCtaEvent = z
  .object({
    name: z.string().min(1).max(64),
    count: z.number().int().min(0),
    /** Distinct recognized browsers that performed this action; unknown when sampled. */
    unique_browsers: z.number().int().min(0).nullable(),
    /** True when Analytics Engine scaled sampled event rows into an estimate. */
    estimated: z.boolean(),
  })
  .strict();
export type DailyCtaEvent = z.infer<typeof DailyCtaEvent>;

/** Measurement freshness for one product across the surfaces that were read. */
export const DailyFreshness = z
  .object({
    browser_last_seen: z.number().int().min(0).nullable(),
    log_last_seen: z.number().int().min(0).nullable(),
  })
  .strict();
export type DailyFreshness = z.infer<typeof DailyFreshness>;

// Only completed actions with a known producer. Never infer a completion
// from a start, reach, or generic CTA. Event names are scoped by catalog ID.
export const dailyPrimaryActions: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['what-it-takes-to-win', ['archive_research_opened', 'Research notes opened from Explore']],
  ['high-signal', ['signal.proof_exposed', 'Signal pages showing both headline and citation']],
  ['knowledge-base', ['search.results_rendered', 'Nonempty search results displayed']],
  ['saas-maker', ['project_detail_viewed', 'Current project details rendered']],
  ['app-health', ['report.rendered', 'Analytics reports rendered (first per document)']],
  ['posttrainllm', ['cook_completed', 'Kitchen runs completed after an optimizer step']],
  ['techdata', ['food.recipe_lookup_succeeded', 'Successful recipe lookups']],
  ['nutrition-formula-engine', ['formula_checked', 'Completed formula checks']],
  ['meme-lab', ['recommendation.result_shown', 'Recommendations displayed']],
  [
    'sarthakagrawal-personal',
    ['project_link_clicked', 'Outbound product link activations (first per document)'],
  ],
  ['ai-game', ['game.first_walk', 'First player-controlled movement']],
  [
    'anime-list',
    ['anime.completed', 'Anime titles marked completed (first qualifying save per document)'],
  ],
  ['looptv', ['looptv.playback.sustained_30s', 'Sustained playback for 30 seconds']],
  ['web-playables', ['game_progressed', 'Gameplay milestones reported on return to the hub']],
]);

// Sources outside this grouped daily read. A known definition alone never
// qualifies a product for event counts.
const externalPrimarySources: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['anchor', ['Focus sessions completed', 'On device']],
  ['calorie', ['Meals logged', 'On device']],
  ['codevetter', ['Review stages completed', 'On device']],
  ['daddyrad', ['Diagnostics completed', 'On device']],
  ['pace', ['Dictations inserted', 'On device']],
  ['domain-inbox', ['Owner MCP commands accepted', 'UTC totals only']],
  ['free-ai', ['Recorded successful gateway requests (includes automation)', 'UTC totals only']],
  ['fleet-social', ['Approved targets published', 'Product database']],
  ['linkedin-insights', ['Archive analyses completed', 'Private on device']],
  ['chatgpt-memory-insights', ['Memory analyses completed', 'Private in browser']],
  ['live', ['Bucket list items saved', 'Product database']],
  ['karte', ['Pages created and still published', 'Product database']],
  ['rolepatch', ['Distinct jobs moved to applied', 'Product database']],
  ['starboard', ['New projects saved', 'Product database']],
  ['swe-interview-prep', ['Learning sessions completed', 'Product database']],
  ['motion', ['Motion sessions completed', 'Deferred']],
]);

const PrimaryCoverage = z
  .object({
    metric: z.string().min(1).max(160),
    source: z.string().min(1).max(80),
    total: z.number().int().nonnegative().safe().optional(),
    status: z.enum(['observed', 'unconfirmed', 'disconnected', 'deferred']),
  })
  .strict();

export function dailyPrimaryCoverage(
  id: string,
  action?: { name: string; count: number },
  total?: number | null,
): z.infer<typeof PrimaryCoverage> | undefined {
  const mapping = dailyPrimaryActions.get(id);
  if (mapping)
    return {
      metric: mapping[1],
      source: 'Daily events',
      status:
        action?.name === mapping[0] && Number.isSafeInteger(action.count) && action.count > 0
          ? 'observed'
          : 'unconfirmed',
    };
  const external = externalPrimarySources.get(id);
  if (
    external &&
    (external[1] === 'Product database' || external[1] === 'UTC totals only') &&
    typeof total === 'number' &&
    Number.isSafeInteger(total) &&
    total >= 0
  )
    return { metric: external[0], source: external[1], status: 'observed', total };
  if (external)
    return {
      metric: external[0],
      source: external[1],
      status: id === 'motion' ? 'deferred' : 'disconnected',
    };
}

/**
 * One product row. `null` means the surface was not measurable for this
 * product on this day (no binding, no telemetry, or the grouped query did not
 * cover it). Products without a catalog import row are omitted entirely and
 * called out in report notes. A `0` is reported only when the surface was
 * measurable and produced zero events.
 */
export const DailyEngagementProductReportV1 = z
  .object({
    catalog_id: z.string().min(1).max(100),
    app_id: z.string().min(1).max(100),
    name: z.string().min(1).max(100),
    /** Browser unique visitors. `null` when browser analytics is unconfigured or unsampled. */
    browser_visitors: z.number().int().min(0).nullable(),
    /** Browser surface applicability, separate from Analytics Engine coverage. */
    browser_visitors_applicability: z
      .enum(['applicable', 'not_applicable', 'unknown'])
      .default('unknown'),
    /** Optional diagnostic for unknown visitor counts, returned only on opt-in. */
    browser_visitors_unknown_reason: z
      .enum([
        'source_query_unavailable',
        'no_production_environment',
        'sampled_visitor_group',
        'telemetry_started_partway_through_day',
        'telemetry_started_after_day',
        'no_qualifying_analytics_receipt',
      ])
      .optional(),
    /** Positive unsampled receipt only. Absent means unknown, including for local-only products. */
    primary_coverage: PrimaryCoverage.optional(),
    /** Product-scoped browsers performing this action, including those on a return visit. */
    action_browsers: z
      .object({
        total: z.number().int().positive().safe(),
        returning: z.number().int().nonnegative().safe(),
      })
      .strict()
      .refine((row) => row.returning <= row.total)
      .optional(),
    primary_action: z
      .object({ name: z.string().min(1).max(128), count: z.number().int().positive().safe() })
      .strict()
      .optional(),
    /** Configured CTA counts, which may overlap the primary event. */
    cta_events: z.array(DailyCtaEvent).max(3),
    /** Distinguishes a measured action, unsupported product form, and missing evidence. */
    cta_status: z.enum(['measured', 'not_applicable', 'unknown']),
    /** Feedback submissions, or an observed App Health log lower bound when source data is unavailable. */
    feedback_submitted: z.number().int().min(0).nullable(),
    /** Hosted feedback policy, independent of newsletter and waitlist eligibility. */
    feedback_applicability: z.enum(['applicable', 'not_applicable', 'unknown']).optional(),
    /** Newsletter joins, or an observed App Health log lower bound when source data is unavailable. */
    newsletter_joins: z.number().int().min(0).nullable(),
    /** Capture policy applicability, separate from whether a count was measured. */
    newsletter_applicability: z
      .enum(['applicable', 'not_applicable', 'unknown'])
      .default('unknown'),
    /** Waitlist joins, or an observed App Health log lower bound when source data is unavailable. */
    waitlist_joins: z.number().int().min(0).nullable(),
    /** Capture policy applicability, separate from whether a count was measured. */
    waitlist_applicability: z.enum(['applicable', 'not_applicable', 'unknown']).default('unknown'),
    /** Observed native sessions; null when absent, unavailable, or sampled. */
    native_sessions: z.number().int().min(0).nullable(),
    /** Catalog form applicability; independent of whether native telemetry is installed. */
    native_sessions_applicability: z
      .enum(['applicable', 'not_applicable', 'unknown'])
      .default('unknown'),
    /** Server request count, not people. `null` when durable unsampled endpoint coverage is unknown. */
    api_activity: z.number().int().min(0).nullable(),
    /** Catalogued app-server surface applicability; independent of whether requests were observed. */
    server_requests_applicability: z
      .enum(['applicable', 'not_applicable', 'unknown'])
      .default('unknown'),
    freshness: DailyFreshness,
    /** How much of this product's row was actually measured. */
    coverage: z.enum(['full', 'partial', 'unknown']),
  })
  .strict();
export type DailyEngagementProductReportV1 = z.infer<typeof DailyEngagementProductReportV1>;

export const DailyEngagementReportV1 = z
  .object({
    schema: z.literal(DAILY_ENGAGEMENT_SCHEMA),
    schema_version: z.literal(1),
    generated_at: z.number().int().min(0),
    /** The completed Asia/Kolkata calendar day this report covers. */
    date: ReportDate,
    timezone: z.literal('Asia/Kolkata'),
    /** Inclusive UTC epoch (ms) of local midnight. */
    from: z.number().int().min(0),
    /** Exclusive UTC epoch (ms) of the next local midnight. */
    to: z.number().int().min(0),
    /** Number of declared catalog products in scope. */
    product_count: z.number().int().min(0),
    products: z.array(DailyEngagementProductReportV1),
    /** Whether any browser or native session aggregate was sampled by Analytics Engine. */
    sampled: z.boolean(),
    /** Honest, human-readable caveats for missing coverage. */
    notes: z.array(z.string()),
  })
  .strict();
export type DailyEngagementReportV1 = z.infer<typeof DailyEngagementReportV1>;

/** Opt-in daily report for endpoint_window=1. The default report stays strict. */
export const DailyEngagementWithEndpointWindowV1 = DailyEngagementReportV1.extend({
  endpoint_window: z
    .object({
      from: z.number().int().min(0),
      to: z.number().int().min(0),
      minute_detail_from: z.number().int().min(0),
    })
    .strict(),
});
export type DailyEngagementWithEndpointWindowV1 = z.infer<
  typeof DailyEngagementWithEndpointWindowV1
>;
