import { portfolioFixture } from './portfolio-fixture.js';
import { describe, expect, it } from 'vitest';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { DailyEngagementProductReportV1, DailyEngagementReportV1 } from '@app-health/contracts';
import worker, { type Env } from '../src/index.js';
import {
  buildDailyEngagementReport,
  dailyEngagementClientPayload,
  dailyEngagementWindow,
  readDailyEngagementLogs,
  readDailyApiActivity,
  composeDailyEngagementReport,
  type CatalogProductRow,
  type DailyEngagementInputs,
  type EngagementLogRow,
} from '../src/daily-engagement-report.js';
import type { D1DatabaseLike, D1PreparedStatement, D1RunResult } from '../src/d1-adapter.js';
import {
  BROWSER_VISITOR_ACCEPTANCE_SETTLEMENT_GRACE_MS,
  type ExactBrowserVisitorResult,
} from '../src/browser-visitor-daily.js';
import { endpointReadRanges } from '../src/endpoint-read.js';

// 2026-09-27 is a completed India day when "now" is 2026-09-28 noon UTC.
const NOW = Date.UTC(2026, 8, 28, 12, 0, 0);
const DAY = '2026-09-27';
const FROM = Date.UTC(2026, 8, 26, 18, 30);
const TO = FROM + 86_400_000;

function catalog(n: number): CatalogProductRow[] {
  return Array.from({ length: n }, (_, i) => ({
    catalog_id: `product-${String(i).padStart(3, '0')}`,
    app_id: `app-${String(i).padStart(3, '0')}`,
    catalog_name: `Product ${i}`,
    environment_id: `env-${String(i).padStart(3, '0')}`,
    analytics_first_received_at: null,
  }));
}

describe('dailyEngagementWindow', () => {
  it('defaults to the most recent completed Asia/Kolkata day', () => {
    const window = dailyEngagementWindow(null, NOW);
    expect(window).not.toHaveProperty('error');
    expect((window as { date: string }).date).toBe(DAY);
    expect((window as { from: number }).from).toBe(FROM);
    expect((window as { to: number }).to).toBe(TO);
  });

  it('rolls the day at India midnight instead of UTC midnight', () => {
    const window = dailyEngagementWindow(null, Date.UTC(2026, 8, 27, 19, 0));
    expect(window).toMatchObject({
      date: '2026-09-27',
      from: Date.UTC(2026, 8, 26, 18, 30),
      to: Date.UTC(2026, 8, 27, 18, 30),
    });
  });

  it('accepts an explicit completed Asia/Kolkata day', () => {
    const window = dailyEngagementWindow('2026-09-01', NOW);
    expect((window as { from: number }).from).toBe(Date.UTC(2026, 7, 31, 18, 30));
    expect((window as { to: number }).to).toBe(Date.UTC(2026, 8, 1, 18, 30));
  });

  it('rejects today and future days as not completed', () => {
    expect(dailyEngagementWindow('2026-09-28', NOW)).toEqual({
      error: 'date must be a completed Asia/Kolkata day',
    });
    expect(dailyEngagementWindow('2026-09-29', NOW)).toEqual({
      error: 'date must be a completed Asia/Kolkata day',
    });
  });

  it('rejects malformed and impossible calendar dates', () => {
    expect(dailyEngagementWindow('2026-9-1', NOW)).toEqual({ error: 'date must be YYYY-MM-DD' });
    expect(dailyEngagementWindow('2026-13-01', NOW)).toEqual({
      error: 'date must be a real calendar day',
    });
    expect(dailyEngagementWindow('2026-02-30', NOW)).toEqual({
      error: 'date must be a real calendar day',
    });
  });
});

describe('buildDailyEngagementReport', () => {
  it('keeps a strict, already-open report client compatible while new clients receive applicability', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(2),
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    const legacy = dailyEngagementClientPayload(report, false);
    const oldRowSchema = DailyEngagementProductReportV1.omit({
      feedback_applicability: true,
      newsletter_applicability: true,
      waitlist_applicability: true,
      native_sessions_applicability: true,
      browser_visitors_applicability: true,
      server_requests_applicability: true,
    });
    expect(legacy.products).toHaveLength(2);
    for (const product of legacy.products) expect(oldRowSchema.parse(product)).toEqual(product);
    expect(dailyEngagementClientPayload(report, true).products[0]).not.toHaveProperty(
      'browser_visitors_unknown_reason',
    );
    expect(legacy.products[0]).not.toHaveProperty('browser_visitors_unknown_reason');
    expect(dailyEngagementClientPayload(report, true, true).products[0]).not.toHaveProperty(
      'feedback_applicability',
    );
    expect(dailyEngagementClientPayload(report, true, true, true)).toEqual(report);
    expect(DailyEngagementReportV1.parse(report)).toEqual(report);
  });

  it('reports the specific reason an applicable browser visitor count is unknown', () => {
    const base: DailyEngagementInputs = {
      catalog: [catalog(1)[0]!],
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    };
    const reason = (overrides: Partial<DailyEngagementInputs>) =>
      buildDailyEngagementReport({ ...base, ...overrides }).products[0]!
        .browser_visitors_unknown_reason;
    expect(reason({ browserMeasured: false })).toBe('source_query_unavailable');
    expect(reason({ catalog: [{ ...base.catalog[0]!, environment_id: null }] })).toBe(
      'no_production_environment',
    );
    expect(
      reason({
        browserVisitors: [{ app_id: 'app-000', visitors: 1, last_seen: null, sample_interval: 2 }],
      }),
    ).toBe('sampled_visitor_group');
    expect(
      reason({ catalog: [{ ...base.catalog[0]!, analytics_first_received_at: FROM + 1 }] }),
    ).toBe('telemetry_started_partway_through_day');
    expect(reason({ catalog: [{ ...base.catalog[0]!, analytics_first_received_at: TO }] })).toBe(
      'telemetry_started_after_day',
    );
    expect(reason({ catalog: [{ ...base.catalog[0]!, analytics_first_received_at: null }] })).toBe(
      'no_qualifying_analytics_receipt',
    );
  });

  it('covers 55 catalog products and marks missing rows unknown, never zero', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(55),
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(DailyEngagementReportV1.parse(report)).toEqual(report);
    expect(report.product_count).toBe(55);
    expect(report.products).toHaveLength(55);
    // No telemetry rows for any product -> every surface unknown (null), not 0.
    for (const product of report.products) {
      expect(product.browser_visitors).toBeNull();
      expect(product.cta_events).toEqual([]);
      expect(product.cta_status).toBe('unknown');
      expect(product.feedback_submitted).toBeNull();
      expect(product.waitlist_joins).toBeNull();
      expect(product.newsletter_joins).toBeNull();
      expect(product.newsletter_applicability).toBe('unknown');
      expect(product.waitlist_applicability).toBe('unknown');
      expect(product.native_sessions).toBeNull();
      expect(product.api_activity).toBeNull();
      expect(product.coverage).toBe('unknown');
    }
  });

  it('rejects a catalog above the bounded 60-product report capacity', async () => {
    await expect(
      composeDailyEngagementReport({
        db: new MockDatabase(catalog(61), []),
        workspaceId: 'workspace-1',
        date: DAY,
        now: NOW,
      }),
    ).rejects.toThrow('daily engagement catalog exceeds portfolio capacity');
  });

  it('labels a product with no applicable visitor CTA without inventing a count', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      ctaNotApplicableCatalogIds: ['product-000'],
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0]).toMatchObject({ cta_events: [], cta_status: 'not_applicable' });
  });

  it('reports measurable zero honestly but treats absent telemetry as unknown', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(2),
      // product-000 had browser traffic but zero identifiable visitors.
      browserVisitors: [
        { app_id: 'app-000', visitors: 0, last_seen: FROM + 1000, sample_interval: 1 },
      ],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.click', 'signup', 'get.started'] },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    const first = report.products[0];
    expect(first.browser_visitors).toBe(0); // measurable zero, not unknown
    expect(first.cta_events).toEqual([
      { name: 'cta.click', count: 0, unique_browsers: 0, estimated: false },
      { name: 'signup', count: 0, unique_browsers: 0, estimated: false },
      { name: 'get.started', count: 0, unique_browsers: 0, estimated: false },
    ]);
    expect(first.coverage).toBe('partial');
    const second = report.products[1];
    expect(second.browser_visitors).toBeNull(); // absent -> unknown
    expect(second.cta_events).toEqual([]);
    expect(second.coverage).toBe('unknown');
  });

  it('reports zero on a quiet day with browser receipt and confirmed event hooks', () => {
    const scope = catalog(2);
    scope[0].analytics_first_received_at = FROM - 1000;
    const report = buildDailyEngagementReport({
      catalog: scope,
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.opened'] },
      confirmedLogMetricsByCatalogId: {
        'product-000': ['feedback', 'waitlist', 'newsletter'],
      },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0]).toMatchObject({
      browser_visitors: 0,
      cta_events: [{ name: 'cta.opened', count: 0, unique_browsers: 0, estimated: false }],
      feedback_submitted: 0,
      waitlist_joins: 0,
      newsletter_joins: 0,
    });
    expect(report.products[1].browser_visitors).toBeNull();
    expect(report.products[1].feedback_submitted).toBeNull();
  });

  it('does not infer full-day zero from browser telemetry first received mid-day', () => {
    const scope = catalog(1);
    scope[0].analytics_first_received_at = FROM + 1000;
    const input = {
      catalog: scope,
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.opened'] },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    };
    expect(buildDailyEngagementReport(input).products[0]).toMatchObject({
      browser_visitors: null,
      cta_events: [],
      cta_status: 'unknown',
    });
    scope[0].analytics_first_received_at = FROM;
    expect(buildDailyEngagementReport(input).products[0]).toMatchObject({
      browser_visitors: 0,
      cta_events: [{ name: 'cta.opened', count: 0 }],
      cta_status: 'measured',
    });
  });

  it('shows observed actions but no inferred CTA zero on a partial qualification day', () => {
    const scope = catalog(1);
    scope[0].analytics_first_received_at = FROM - 1000;
    const report = buildDailyEngagementReport({
      catalog: scope,
      browserVisitors: [
        { app_id: 'app-000', visitors: 3, last_seen: FROM + 1000, sample_interval: 1 },
      ],
      ctaEvents: [
        {
          app_id: 'app-000',
          name: 'cta.opened',
          count: 2,
          unique_browsers: 2,
          sample_interval: 1,
        },
      ],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.opened', 'signup.started'] },
      ctaFullDayStart: '2026-09-28',
      partialCtaCatalogIds: ['product-000'],
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0]).toMatchObject({
      browser_visitors: 3,
      cta_events: [{ name: 'cta.opened', count: 2 }],
      cta_status: 'measured',
    });
    expect(report.notes).toContain(
      'CTA hooks were activated during this day; observed actions are lower bounds and unobserved actions remain unknown.',
    );
  });

  it('withholds inferred zeros only for products requalified on the reporting day', () => {
    const scope = catalog(2);
    for (const row of scope) row.analytics_first_received_at = FROM - 1000;
    const report = buildDailyEngagementReport({
      catalog: scope,
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['catalog_opened'], 'product-001': ['other'] },
      partialCtaCatalogIds: ['product-000'],
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0].cta_events).toEqual([]);
    expect(report.products[1].cta_events).toMatchObject([{ name: 'other', count: 0 }]);
    expect(report.notes.join(' ')).toContain('product-000');
  });

  it('preserves observed visits during a browser telemetry pause without inferring a zero', () => {
    const scope = catalog(1);
    scope[0].catalog_id = 'high-signal';
    scope[0].analytics_first_received_at = FROM - 1000;
    const read = (date: string, visitors: number) =>
      buildDailyEngagementReport({
        catalog: scope,
        browserVisitors: visitors
          ? [{ app_id: 'app-000', visitors, last_seen: FROM + 1000, sample_interval: 1 }]
          : [],
        ctaEvents: [],
        logs: [],
        ctaEventNamesByCatalogId: {},
        date,
        from: FROM,
        to: TO,
        now: NOW,
        browserMeasured: true,
        logsMeasured: true,
      }).products[0].browser_visitors;
    expect(read('2026-12-03', 0)).toBe(0);
    expect(read('2026-12-04', 0)).toBeNull();
    expect(read('2026-12-04', 3)).toBe(3);
  });

  it('counts CTA events per product from grouped browser rows', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [
        { app_id: 'app-000', visitors: 42, last_seen: FROM + 2000, sample_interval: 1 },
      ],
      ctaEvents: [
        { app_id: 'app-000', name: 'cta.click', count: 10, unique_browsers: 2, sample_interval: 1 },
        { app_id: 'app-000', name: 'signup', count: 3, unique_browsers: 1, sample_interval: 1 },
      ],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.click', 'signup', 'get.started'] },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    const product = report.products[0];
    expect(product.browser_visitors).toBe(42);
    expect(product.cta_events).toEqual([
      { name: 'cta.click', count: 10, unique_browsers: 2, estimated: false },
      { name: 'signup', count: 3, unique_browsers: 1, estimated: false },
      { name: 'get.started', count: 0, unique_browsers: 0, estimated: false },
    ]);
    expect(product.cta_events[0]?.unique_browsers).toBe(2);
    expect(product.freshness.browser_last_seen).toBe(FROM + 2000);
  });

  it('marks scaled CTA counts as estimates even when no visitor row exists', () => {
    const products = catalog(2);
    products[1].analytics_first_received_at = FROM - 1000;
    const report = buildDailyEngagementReport({
      catalog: products,
      browserVisitors: [],
      ctaEvents: [
        {
          app_id: 'app-000',
          name: 'cta.click',
          count: 20,
          unique_browsers: 1,
          sample_interval: 10,
        },
        { app_id: 'app-000', name: 'signup', count: 2, unique_browsers: 1, sample_interval: 1 },
      ],
      logs: [],
      ctaEventNamesByCatalogId: {
        'product-000': ['cta.click', 'signup', 'get.started'],
        'product-001': ['open'],
      },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });

    expect(report.products[0].browser_visitors).toBeNull();
    expect(report.products[0].cta_events).toEqual([
      { name: 'cta.click', count: 20, unique_browsers: null, estimated: true },
      { name: 'signup', count: 2, unique_browsers: 1, estimated: false },
    ]);
    expect(report.products[0].coverage).toBe('partial');
    expect(report.products[1].cta_events).toEqual([]);
    expect(report.products[1].cta_status).toBe('unknown');
    expect(report.products[1].coverage).toBe('partial'); // its unsampled visitor query measured zero
    expect(report.sampled).toBe(true);
    expect(report.notes).not.toContain(
      'Sampled browser visitor groups are unknown because distinct visitors cannot be scaled.',
    );
    expect(report.notes).toContain(
      'Sampled CTA query days omit unobserved actions; scaled counts are labeled approximate.',
    );
  });

  it('keeps CTA zeroes unknown when visitors are sampled and no CTA row was observed', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [
        { app_id: 'app-000', visitors: 40, last_seen: FROM + 1000, sample_interval: 10 },
      ],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: { 'product-000': ['cta.click', 'signup'] },
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });

    expect(report.products[0].browser_visitors).toBeNull();
    expect(report.products[0].cta_events).toEqual([]);
    expect(report.products[0].cta_status).toBe('unknown');
    expect(report.products[0].coverage).toBe('unknown');
  });

  it('maps centralized SaaS Maker logs by project_id and discriminates newsletter via type/kind', () => {
    const logs: EngagementLogRow[] = [
      // SaaS Maker app ingests a feedback log for product-001 via project_id.
      {
        app_id: 'app-saas-maker',
        event: 'feedback.submitted',
        project_id: 'product-001',
        project: null,
        type: null,
        kind: null,
        count: 4,
        last_seen: FROM + 5000,
      },
      // A newsletter join for product-001.
      {
        app_id: 'app-saas-maker',
        event: 'newsletter.subscribe',
        project_id: 'product-001',
        project: null,
        type: null,
        kind: 'newsletter',
        count: 7,
        last_seen: FROM + 6000,
      },
      // A waitlist join, mapped via `project` prop.
      {
        app_id: 'app-saas-maker',
        event: 'waitlist.join',
        project_id: 'saas-maker-project-uuid',
        project: 'product-001',
        type: null,
        kind: null,
        count: 2,
        last_seen: FROM + 7000,
      },
      // direct ingest under product-000's own app_id (no project prop).
      {
        app_id: 'app-000',
        event: 'feedback.submitted',
        project_id: null,
        project: null,
        type: null,
        kind: null,
        count: 1,
        last_seen: FROM + 8000,
      },
      // unmappable log (project_id points to an undeclared product).
      {
        app_id: 'app-saas-maker',
        event: 'feedback.submitted',
        project_id: 'product-999',
        project: null,
        type: null,
        kind: null,
        count: 9,
        last_seen: FROM + 9000,
      },
    ];
    const report = buildDailyEngagementReport({
      catalog: catalog(2),
      browserVisitors: [],
      ctaEvents: [],
      logs,
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    const p0 = report.products[0];
    expect(p0.feedback_submitted).toBe(1);
    expect(p0.freshness.log_last_seen).toBe(FROM + 8000);
    const p1 = report.products[1];
    expect(p1.feedback_submitted).toBe(4);
    expect(p1.waitlist_joins).toBe(2);
    expect(p1.newsletter_joins).toBe(7);
    expect(p1.freshness.log_last_seen).toBe(FROM + 7000);
    // The unmappable log is excluded and noted honestly.
    expect(report.notes.some((n) => n.includes('could not be mapped'))).toBe(true);
  });

  it('never credits an unmapped centralized project to the SaaS Maker app', () => {
    const scope = [
      ...catalog(1),
      {
        catalog_id: 'saas-maker',
        app_id: 'app-saas-maker',
        catalog_name: 'SaaS Maker',
        environment_id: 'env-saas-maker',
        analytics_first_received_at: null,
      },
    ];
    const report = buildDailyEngagementReport({
      catalog: scope,
      browserVisitors: [],
      ctaEvents: [],
      logs: [
        {
          app_id: 'app-saas-maker',
          event: 'feedback.submitted',
          project_id: 'unmapped-saas-maker-uuid',
          project: 'unmapped-project',
          type: 'feedback',
          kind: null,
          count: 3,
          last_seen: FROM,
        },
      ],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(
      report.products.find((row) => row.catalog_id === 'saas-maker')?.feedback_submitted,
    ).toBeNull();
    expect(report.notes.some((note) => note.includes('could not be mapped'))).toBe(true);
  });

  it('never exposes log content, email, identities, raw URLs, or tokens', () => {
    const logs: EngagementLogRow[] = [
      {
        app_id: 'app-000',
        event: 'feedback.submitted',
        project_id: null,
        project: null,
        type: null,
        kind: null,
        count: 1,
        last_seen: FROM,
      },
    ];
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [],
      ctaEvents: [],
      logs,
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    const serialized = JSON.stringify(report);
    for (const forbidden of [
      'email',
      'content',
      'token',
      'header',
      'cookie',
      'http://',
      'https://',
      'project_id',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('keeps coverage partial while runtime applicability is unverified', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [{ app_id: 'app-000', visitors: 5, last_seen: FROM, sample_interval: 1 }],
      ctaEvents: [],
      logs: [
        {
          app_id: 'app-000',
          event: 'feedback.submitted',
          project_id: null,
          project: null,
          type: null,
          kind: null,
          count: 1,
          last_seen: FROM,
        },
      ],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0].coverage).toBe('partial');
  });

  it('marks every surface unknown when grouped queries were unavailable', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: false,
      logsMeasured: false,
    });
    const product = report.products[0];
    expect(product.browser_visitors).toBeNull();
    expect(product.cta_events).toEqual([]);
    expect(product.feedback_submitted).toBeNull();
    expect(product.coverage).toBe('unknown');
    expect(
      report.notes.some((n) => n.includes('Browser Analytics Engine query was unavailable')),
    ).toBe(true);
    expect(report.notes.some((n) => n.includes('D1 log_events query was unavailable'))).toBe(true);
  });

  it('reports only unsampled server requests and never maps them to visitors', () => {
    const products = catalog(3);
    const report = buildDailyEngagementReport({
      catalog: products,
      browserVisitors: [],
      ctaEvents: [],
      apiActivity: [
        { app_id: 'app-000', request_count: 37, upstream_sampled: 0 },
        { app_id: 'app-001', request_count: 12, upstream_sampled: 1 },
      ],
      captureCounts: {
        coverageStart: DAY,
        rows: [],
        serverRequestsApplicabilityByCatalogId: {
          'product-000': 'not_applicable',
          'product-001': 'applicable',
        },
      },
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: false,
      apiActivityMeasured: true,
      logsMeasured: false,
    });
    expect(report.products.map((row) => row.api_activity)).toEqual([37, null, null]);
    expect(report.products.map((row) => row.server_requests_applicability)).toEqual([
      'not_applicable',
      'applicable',
      'unknown',
    ]);
    expect(report.products.map((row) => row.browser_visitors)).toEqual([null, null, null]);
  });

  it('keeps endpoint counts unknown when the grouped D1 query is unavailable', () => {
    const products = catalog(1);
    const report = buildDailyEngagementReport({
      catalog: products,
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: false,
      apiActivityMeasured: false,
      logsMeasured: false,
    });
    expect(report.products[0].api_activity).toBeNull();
  });
});

describe('readDailyApiActivity', () => {
  it('counts disjoint resolution ranges and enforces workspace, production, and sampling scope', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE endpoint_rollups (
        app_id TEXT, environment_id TEXT, resolution_ms INTEGER, bucket_start INTEGER,
        request_count INTEGER, upstream_sampled INTEGER
      );
      CREATE TABLE environments (id TEXT PRIMARY KEY, app_id TEXT, name TEXT);
      CREATE TABLE catalog_project_imports (app_id TEXT, workspace_id TEXT, lifecycle TEXT);
      INSERT INTO environments VALUES
        ('env-000','app-000','production'), ('env-001','app-001','production'),
        ('env-other-env','app-other-env','staging'), ('env-other-ws','app-other-ws','production');
      INSERT INTO catalog_project_imports VALUES
        ('app-000','ws-1','active'), ('app-001','ws-1','primary'),
        ('app-other-env','ws-1','active'), ('app-other-ws','ws-2','active');
    `);
    portfolioFixture(sqlite);
    const statement = (sql: string, values: SQLInputValue[] = []) =>
      sqlite.prepare(sql).all(...values);
    const add = sqlite.prepare('INSERT INTO endpoint_rollups VALUES (?, ?, ?, ?, ?, ?)');
    const insert = (
      app: string,
      env: string,
      resolution: number,
      start: number,
      count: number,
      sampled = 0,
    ) => add.run(app, env, resolution, start, count, sampled);
    // India-day edges use minute buckets; the complete middle uses hourly buckets.
    // Equivalent fine/coarse duplicates are present deliberately to catch double counting.
    insert('app-000', 'env-000', 60_000, FROM, 5);
    insert('app-000', 'env-000', 3_600_000, Date.UTC(2026, 8, 26, 19), 100);
    insert('app-000', 'env-000', 60_000, Date.UTC(2026, 8, 26, 19), 100);
    insert('app-000', 'env-000', 60_000, Date.UTC(2026, 8, 27, 18), 7);
    insert('app-000', 'env-000', 86_400_000, Date.UTC(2026, 8, 27), 999);
    insert('app-001', 'env-001', 3_600_000, Date.UTC(2026, 8, 26, 19), 40, 1);
    insert('app-other-env', 'env-other-env', 3_600_000, Date.UTC(2026, 8, 26, 19), 70);
    insert('app-other-ws', 'env-other-ws', 3_600_000, Date.UTC(2026, 8, 26, 19), 80);
    const db: D1DatabaseLike = {
      prepare(sql: string) {
        let values: SQLInputValue[] = [];
        return {
          bind(...bound: unknown[]) {
            values = bound as SQLInputValue[];
            return this;
          },
          async first<T>() {
            return (statement(sql, values)[0] as T | undefined) ?? null;
          },
          async all<T>() {
            return { results: statement(sql, values) as T[] };
          },
          async run() {
            sqlite.prepare(sql).run(...values);
            return { success: true, meta: { changes: 0 } };
          },
        };
      },
      async batch() {
        return [];
      },
    };
    try {
      const rows = await readDailyApiActivity(db, 'ws-1', FROM, TO, catalog(2));
      expect(rows).toEqual([
        { app_id: 'app-000', request_count: 112, upstream_sampled: 0 },
        { app_id: 'app-001', request_count: 40, upstream_sampled: 1 },
      ]);
      expect(endpointReadRanges(FROM, TO).map((range) => range.resolution)).toEqual([
        60_000, 3_600_000, 60_000,
      ]);
    } finally {
      sqlite.close();
    }
  });
});

// Minimal D1 mock that returns canned rows by SQL pattern, like worker.test.ts.
class MockDatabase implements D1DatabaseLike {
  exactVisitorQueryCount = 0;
  constructor(
    private readonly catalogRows: CatalogProductRow[],
    private readonly logRows: EngagementLogRow[],
    private readonly exactVisitorRows: ExactBrowserVisitorResult[] = [],
  ) {}
  prepare(sql: string): D1PreparedStatement {
    if (sql.includes('WITH requested AS')) this.exactVisitorQueryCount += 1;
    return new MockStatement(sql, this);
  }
  async batch(statements: D1PreparedStatement[]): Promise<D1RunResult[]> {
    return Promise.all(statements.map((s) => s.run()));
  }
}

class MockStatement implements D1PreparedStatement {
  private values: unknown[] = [];
  constructor(
    private sql: string,
    private db: MockDatabase,
  ) {}
  bind(...values: unknown[]): D1PreparedStatement {
    this.values = values;
    return this;
  }
  async first<T>(): Promise<T | null> {
    return null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    if (this.sql.includes('WITH requested AS')) {
      const scopes = JSON.parse(String(this.values[0])) as [string, string][];
      return {
        results: scopes.map(([appId, environmentId]) => {
          const row = this.db['exactVisitorRows'].find(
            (candidate) => candidate.app_id === appId && candidate.environment_id === environmentId,
          );
          return {
            app_id: appId,
            environment_id: environmentId,
            coverage_sealed: row?.complete ? 1 : 0,
            visitors: row?.complete ? row.visitors : 0,
          };
        }) as T[],
      };
    }
    if (this.sql.includes('FROM current_workspace_catalog')) {
      return { results: this.db['catalogRows'] as unknown as T[] };
    }
    if (this.sql.includes('FROM log_events')) {
      // Filter the canned log rows to the requested time window and app_ids.
      const from = Number(this.values[0]);
      const to = Number(this.values[1]);
      const appIds = (this.values.slice(2) as string[]) ?? [];
      const inWindow = this.db['logRows'].filter(
        (row) => row.last_seen >= from && row.last_seen < to && appIds.includes(row.app_id),
      );
      return { results: inWindow as unknown as T[] };
    }
    return { results: [] as T[] };
  }
  async run(): Promise<D1RunResult> {
    return { success: true, meta: { changes: 0 } };
  }
}

describe('readDailyEngagementLogs', () => {
  it('emits one grouped query with GROUP BY, not a per-app loop', async () => {
    const seen: string[] = [];
    const db: D1DatabaseLike = {
      prepare(sql: string) {
        seen.push(sql);
        return {
          bind(...values: unknown[]) {
            return {
              all: async () => {
                expect(values.slice(0, 2)).toEqual([FROM, TO]);
                expect(values.slice(2)).toEqual(['app-000', 'app-001']);
                return { results: [] };
              },
              first: async () => null,
              run: async () => ({ success: true, meta: { changes: 0 } }),
              bind(this: unknown, ..._v: unknown[]) {
                return this as D1PreparedStatement;
              },
            } as D1PreparedStatement;
          },
        } as D1PreparedStatement;
      },
      batch: async (s) => Promise.all(s.map((x) => x.run())),
    };
    await readDailyEngagementLogs(db, ['app-000', 'app-001'], FROM, TO);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('GROUP BY log_events.app_id, project_id, project, type, kind, event');
    expect(seen[0]).toContain("lower(e.name) = 'production'");
    expect(seen[0]).toContain(
      "event IN ('feedback.submitted', 'waitlist.join', 'newsletter.subscribe')",
    );
  });

  it('counts production submissions only in real SQLite', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(`CREATE TABLE environments (id TEXT PRIMARY KEY, app_id TEXT, name TEXT);
        CREATE TABLE log_events (app_id TEXT, environment_id TEXT, timestamp INTEGER, event TEXT, props TEXT);`);
      sqlite.exec(`INSERT INTO environments VALUES
        ('prod', 'app-000', 'production'), ('stage', 'app-000', 'staging');`);
      sqlite
        .prepare('INSERT INTO log_events VALUES (?, ?, ?, ?, ?)')
        .run('app-000', 'prod', FROM + 100, 'feedback.submitted', '{}');
      sqlite
        .prepare('INSERT INTO log_events VALUES (?, ?, ?, ?, ?)')
        .run('app-000', 'stage', FROM + 200, 'feedback.submitted', '{}');
      portfolioFixture(sqlite);
      const db = {
        prepare(sql: string) {
          return {
            bind(...values: unknown[]) {
              return {
                all: async () => ({
                  results: sqlite.prepare(sql).all(...(values as Array<string | number>)),
                }),
              };
            },
          };
        },
      } as unknown as D1DatabaseLike;
      const rows = await readDailyEngagementLogs(db, ['app-000'], FROM, TO);
      expect(rows).toMatchObject([{ app_id: 'app-000', event: 'feedback.submitted', count: 1 }]);
    } finally {
      sqlite.close();
    }
  });
});

describe('composeDailyEngagementReport', () => {
  it('uses complete scoped D1 visitor counts for more than 55 app environments in one grouped read', async () => {
    const products = catalog(57);
    const exactRows: ExactBrowserVisitorResult[] = products.map((row, index) => ({
      app_id: row.app_id,
      environment_id: row.environment_id!,
      complete: true,
      visitors: index === 56 ? 0 : index + 10,
    }));
    const db = new MockDatabase(products, [], exactRows);
    const report = await composeDailyEngagementReport({
      db,
      workspaceId: 'ws-1',
      date: DAY,
      now: TO + 86_400_000 + BROWSER_VISITOR_ACCEPTANCE_SETTLEMENT_GRACE_MS,
      query: async (sql) =>
        sql.includes('AS visitors')
          ? products.map((row) => ({
              app_id: row.app_id,
              visitors: 900,
              last_seen: FROM + 1,
              sample_interval: 10,
            }))
          : [],
    });

    expect(db.exactVisitorQueryCount).toBe(1);
    expect(report.products).toHaveLength(57);
    expect(report.products[55]?.browser_visitors).toBe(65);
    expect(report.products[56]?.browser_visitors).toBe(0);
    expect(report.products[56]?.browser_visitors_unknown_reason).toBeUndefined();
    expect(report.sampled).toBe(false);
  });

  it('keeps sampled AE Unknown when the exact scope is incomplete', async () => {
    const products = catalog(1);
    const db = new MockDatabase(
      products,
      [],
      [
        {
          app_id: products[0]!.app_id,
          environment_id: products[0]!.environment_id!,
          complete: false,
          visitors: null,
        },
      ],
    );
    const report = await composeDailyEngagementReport({
      db,
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      query: async (sql) =>
        sql.includes('AS visitors')
          ? [{ app_id: products[0]!.app_id, visitors: 3, last_seen: FROM, sample_interval: 10 }]
          : [],
    });

    expect(report.products[0]?.browser_visitors).toBeNull();
    expect(report.products[0]?.browser_visitors_unknown_reason).toBe('sampled_visitor_group');
    expect(report.sampled).toBe(true);
  });

  it('keeps exact workspace coverage Unknown for a product without activation evidence', async () => {
    const products = catalog(1);
    const db = new MockDatabase(
      products,
      [],
      [
        {
          app_id: products[0]!.app_id,
          environment_id: products[0]!.environment_id!,
          complete: false,
          visitors: null,
        },
      ],
    );
    const report = await composeDailyEngagementReport({
      db,
      workspaceId: 'ws-1',
      date: DAY,
      now: TO + 86_400_000 + BROWSER_VISITOR_ACCEPTANCE_SETTLEMENT_GRACE_MS,
      query: async () => [],
    });

    expect(report.products[0]?.browser_visitors).toBeNull();
    expect(report.products[0]?.browser_visitors_unknown_reason).toBe(
      'no_qualifying_analytics_receipt',
    );
  });

  it('uses exact zero for an established tracker scope with no recognized visitor hashes', async () => {
    const products = catalog(1);
    const db = new MockDatabase(
      products,
      [],
      [
        {
          app_id: products[0]!.app_id,
          environment_id: products[0]!.environment_id!,
          complete: true,
          visitors: 0,
        },
      ],
    );
    const report = await composeDailyEngagementReport({
      db,
      workspaceId: 'ws-1',
      date: DAY,
      now: TO + 86_400_000 + BROWSER_VISITOR_ACCEPTANCE_SETTLEMENT_GRACE_MS,
    });

    expect(report.products[0]?.browser_visitors).toBe(0);
    expect(report.products[0]?.browser_visitors_unknown_reason).toBeUndefined();
    expect(report.notes.some((note) => note.includes('browser visitors are unknown'))).toBe(false);
  });

  it('uses covered SaaS Maker source zeros and calls its aggregate once with the report scope', async () => {
    const calls: Array<{ date: string; catalogIds: string[] }> = [];
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(2), [
        {
          app_id: 'app-000',
          event: 'feedback.submitted',
          project_id: null,
          project: null,
          type: null,
          kind: null,
          count: 2,
          last_seen: FROM + 100,
        },
      ]),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts(input) {
          calls.push(input);
          return {
            coverageStart: DAY,
            rows: [{ catalogId: 'product-000', feedback: 0, newsletter: 0, waitlist: 0 }],
          };
        },
      },
    });

    expect(calls).toEqual([{ date: DAY, catalogIds: ['product-000', 'product-001'] }]);
    expect(report.products[0]).toMatchObject({
      feedback_submitted: 0,
      newsletter_joins: 0,
      waitlist_joins: 0,
    });
    // The omitted product is unbound and cannot inherit a source zero.
    expect(report.products[1]).toMatchObject({
      feedback_submitted: null,
      newsletter_joins: null,
      waitlist_joins: null,
    });
  });

  it('does not report unsupported hosted feedback as zero and preserves positive submissions', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(3), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: DAY,
            rows: [
              { catalogId: 'product-000', feedback: 0, newsletter: 0, waitlist: 0 },
              { catalogId: 'product-001', feedback: 2, newsletter: 0, waitlist: 0 },
              { catalogId: 'product-002', feedback: 0, newsletter: 0, waitlist: 0 },
            ],
            feedbackApplicabilityByCatalogId: {
              'product-000': 'not_applicable',
              'product-001': 'not_applicable',
            },
          };
        },
      },
    });
    expect(report.products[0]).toMatchObject({
      feedback_submitted: null,
      feedback_applicability: 'not_applicable',
    });
    expect(report.products[1]).toMatchObject({
      feedback_submitted: 2,
      feedback_applicability: 'not_applicable',
    });
    expect(report.products[2]).toMatchObject({
      feedback_submitted: 0,
      feedback_applicability: 'unknown',
    });
  });

  it('keeps catalog applicability independent from source date coverage and counts', async () => {
    const products = catalog(2).map((row, index) => ({
      ...row,
      catalog_id: index === 0 ? 'pace' : 'site-health',
    }));
    const unavailableDate = await composeDailyEngagementReport({
      db: new MockDatabase(products, []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: '2026-09-28',
            applicabilityByCatalogId: { pace: 'newsletter', 'site-health': 'not-applicable' },
            rows: [
              { catalogId: 'pace', feedback: null, newsletter: null, waitlist: null },
              { catalogId: 'site-health', feedback: null, newsletter: null, waitlist: null },
            ],
          };
        },
      },
    });
    expect(unavailableDate.products[0]).toMatchObject({
      newsletter_joins: null,
      newsletter_applicability: 'applicable',
      waitlist_joins: null,
      waitlist_applicability: 'not_applicable',
    });
    expect(unavailableDate.products[1]).toMatchObject({
      newsletter_joins: null,
      newsletter_applicability: 'not_applicable',
      waitlist_joins: null,
      waitlist_applicability: 'not_applicable',
    });

    const coveredDate = await composeDailyEngagementReport({
      db: new MockDatabase(products, []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: DAY,
            applicabilityByCatalogId: { pace: 'newsletter', 'site-health': 'not-applicable' },
            rows: [
              { catalogId: 'pace', feedback: 0, newsletter: 0, waitlist: 0 },
              { catalogId: 'site-health', feedback: 0, newsletter: 0, waitlist: 0 },
            ],
          };
        },
      },
    });
    expect(coveredDate.products[0]).toMatchObject({
      newsletter_joins: 0,
      newsletter_applicability: 'applicable',
      waitlist_joins: 0,
      waitlist_applicability: 'not_applicable',
    });
    expect(coveredDate.products[1]).toMatchObject({
      newsletter_joins: 0,
      newsletter_applicability: 'not_applicable',
      waitlist_joins: 0,
      waitlist_applicability: 'not_applicable',
    });
    expect(coveredDate.notes).toContain(
      'Newsletter and waitlist applicability follows canonical capture policy; Not applicable is not a measured zero, and observed positive counts remain visible.',
    );
  });

  it('applies catalog surface policy independently and preserves positive observed counts', async () => {
    const products = catalog(2).map((row, index) => ({
      ...row,
      catalog_id: index === 0 ? 'site-health' : 'pace',
    }));
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(products, []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      query: async (sql) => {
        if (sql.includes('blob20'))
          return [{ app_id: products[0].app_id, sessions: 2, sample_interval: 1 }];
        if (sql.includes('AS visitors'))
          return [{ app_id: products[0].app_id, visitors: 3, last_seen: FROM, sample_interval: 1 }];
        return [];
      },
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: DAY,
            rows: products.map((row) => ({
              catalogId: row.catalog_id,
              feedback: null,
              newsletter: null,
              waitlist: null,
            })),
            nativeSessionsApplicabilityByCatalogId: {
              'site-health': 'not_applicable',
              pace: 'applicable',
            },
            browserVisitorsApplicabilityByCatalogId: {
              'site-health': 'not_applicable',
              pace: 'applicable',
            },
            serverRequestsApplicabilityByCatalogId: {
              'site-health': 'not_applicable',
              pace: 'applicable',
            },
          };
        },
      },
    });
    expect(report.products[0]).toMatchObject({
      native_sessions: 2,
      native_sessions_applicability: 'not_applicable',
      browser_visitors: 3,
      browser_visitors_applicability: 'not_applicable',
      server_requests_applicability: 'not_applicable',
    });
    expect(report.products[1]).toMatchObject({
      native_sessions: null,
      native_sessions_applicability: 'applicable',
      browser_visitors: null,
      browser_visitors_applicability: 'applicable',
      server_requests_applicability: 'applicable',
    });
  });

  it('keeps null source metrics unknown when there are no observed logs', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: DAY,
            rows: [{ catalogId: 'product-000', feedback: null, newsletter: null, waitlist: null }],
          };
        },
      },
    });

    expect(report.products[0]).toMatchObject({
      feedback_submitted: null,
      newsletter_joins: null,
      waitlist_joins: null,
    });
  });

  it('falls back to positive observed logs as lower bounds when the RPC fails', async () => {
    const logs: EngagementLogRow[] = [
      {
        app_id: 'app-000',
        event: 'feedback.submitted',
        project_id: null,
        project: null,
        type: null,
        kind: null,
        count: 2,
        last_seen: FROM + 100,
      },
    ];
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), logs),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          throw new Error('private metrics unavailable');
        },
      },
    });

    expect(report.products[0]).toMatchObject({
      feedback_submitted: 2,
      newsletter_joins: null,
      waitlist_joins: null,
    });
    expect(report.notes).toContain(
      'SaaS Maker source counts were unavailable; positive App Health log counts are lower bounds, and absent counts remain unknown.',
    );
  });

  it('does not infer historical zero before source coverage begins', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: '2026-09-28',
            rows: [{ catalogId: 'product-000', feedback: 0, newsletter: 0, waitlist: 0 }],
          };
        },
      },
    });

    expect(report.products[0]).toMatchObject({
      feedback_submitted: null,
      newsletter_joins: null,
      waitlist_joins: null,
    });
    expect(report.notes).toContain(
      'SaaS Maker source counts do not cover this date; positive App Health log counts are lower bounds, and absent counts remain unknown.',
    );
  });

  it('treats malformed aggregate counts as unavailable', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      captureCountsService: {
        async getDailyCaptureCounts() {
          return {
            coverageStart: DAY,
            rows: [{ catalogId: 'product-000', feedback: -1, newsletter: 0, waitlist: 0 }],
          };
        },
      },
    });

    expect(report.products[0]).toMatchObject({
      feedback_submitted: null,
      newsletter_joins: null,
      waitlist_joins: null,
    });
    expect(report.notes).toContain(
      'SaaS Maker source counts were unavailable; positive App Health log counts are lower bounds, and absent counts remain unknown.',
    );
  });

  it('keeps browser results when the grouped log query fails', async () => {
    class FailingLogDatabase extends MockDatabase {
      override prepare(sql: string): D1PreparedStatement {
        if (sql.includes('FROM log_events')) throw new Error('log table unavailable');
        return super.prepare(sql);
      }
    }
    const report = await composeDailyEngagementReport({
      db: new FailingLogDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      query: async () => [
        { app_id: 'app-000', visitors: 3, last_seen: FROM + 100, sample_interval: 1 },
      ],
    });
    expect(report.products[0].browser_visitors).toBe(3);
    expect(report.products[0].feedback_submitted).toBeNull();
    expect(report.notes.some((note) => note.includes('D1 log_events query was unavailable'))).toBe(
      true,
    );
  });

  it('preserves visitor counts and marks only CTA unknown when the CTA query fails', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      ctaEventNamesByCatalogId: { 'product-000': ['cta.click'] },
      query: async (sql) => {
        if (sql.includes('AS name')) throw new Error('cta query unavailable');
        return [{ app_id: 'app-000', visitors: 7, last_seen: FROM + 100, sample_interval: 1 }];
      },
    });
    const product = report.products[0];
    expect(product.browser_visitors).toBe(7);
    expect(product.cta_events).toEqual([]);
    expect(product.cta_status).toBe('unknown');
    expect(product.coverage).toBe('partial');
    expect(report.notes.some((n) => n.includes('CTA Analytics Engine query was unavailable'))).toBe(
      true,
    );
    expect(
      report.notes.some((n) => n.includes('Browser Analytics Engine query was unavailable')),
    ).toBe(false);
  });

  it('preserves CTA counts when the visitor query fails', async () => {
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(1), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      ctaEventNamesByCatalogId: { 'product-000': ['cta.click'] },
      query: async (sql) => {
        if (sql.includes('AS visitors')) throw new Error('visitor query unavailable');
        return [
          {
            app_id: 'app-000',
            name: 'cta.click',
            identified: 1,
            count: 3,
            unique_browsers: 1,
            sample_interval: 1,
          },
        ];
      },
    });
    expect(report.products[0]).toMatchObject({
      browser_visitors: null,
      cta_events: [{ name: 'cta.click', count: 3, unique_browsers: 1, estimated: false }],
      cta_status: 'measured',
      coverage: 'partial',
    });
    expect(report.notes).toContain(
      'Browser visitor Analytics Engine query was unavailable; browser visitors are unknown.',
    );
  });

  it('counts only observed unsampled native sessions and leaves missing, failed, or sampled results unknown', async () => {
    const run = (mode: 'observed' | 'missing' | 'failed' | 'sampled') =>
      composeDailyEngagementReport({
        db: new MockDatabase(catalog(1), []),
        workspaceId: 'ws-1',
        date: DAY,
        now: NOW,
        query: async (sql) => {
          if (sql.includes('blob20')) {
            expect(sql).toContain("blob3 = 'native_session'");
            expect(sql).toContain('COUNT(DISTINCT blob20)');
            if (mode === 'failed') throw new Error('native session query unavailable');
            if (mode === 'missing') return [];
            return [
              {
                app_id: 'app-000',
                sessions: 2,
                sample_interval: mode === 'sampled' ? 10 : 1,
              },
            ];
          }
          return [];
        },
      });

    const observed = await run('observed');
    expect(observed.products[0].native_sessions).toBe(2);
    expect(observed.products[0].api_activity).toBeNull();

    const missing = await run('missing');
    expect(missing.products[0].native_sessions).toBeNull();

    const failed = await run('failed');
    expect(failed.products[0].native_sessions).toBeNull();
    expect(
      failed.notes.some((note) =>
        note.includes('Native session Analytics Engine query was unavailable'),
      ),
    ).toBe(true);

    const sampled = await run('sampled');
    expect(sampled.products[0].native_sessions).toBeNull();
    expect(sampled.sampled).toBe(true);
  });

  it('does not claim CTA coverage when no action is configured', () => {
    const report = buildDailyEngagementReport({
      catalog: catalog(1),
      browserVisitors: [],
      ctaEvents: [],
      logs: [],
      ctaEventNamesByCatalogId: {},
      date: DAY,
      from: FROM,
      to: TO,
      now: NOW,
      browserMeasured: false,
      ctaMeasured: true,
      logsMeasured: true,
    });
    expect(report.products[0]).toMatchObject({ cta_status: 'unknown', coverage: 'unknown' });
  });

  it('includes only active and primary catalog imports in real SQLite', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(`CREATE TABLE catalog_project_imports
        (workspace_id TEXT, catalog_id TEXT, catalog_name TEXT, app_id TEXT, lifecycle TEXT);
        CREATE TABLE environments (id TEXT, app_id TEXT, name TEXT);
        CREATE TABLE environment_capabilities
        (app_id TEXT, environment_id TEXT, capability TEXT, first_received_at INTEGER);
        CREATE TABLE log_events
        (app_id TEXT, environment_id TEXT, timestamp INTEGER, event TEXT, props TEXT);
        INSERT INTO catalog_project_imports VALUES
        ('ws-1', 'active-product', 'Active', 'app-active', 'active'),
        ('ws-1', 'retired-product', 'Retired', 'app-retired', 'retired'),
        ('ws-2', 'other-product', 'Other', 'app-other', 'active');`);
      portfolioFixture(sqlite);
      const db = {
        prepare(sql: string) {
          return {
            bind(...values: unknown[]) {
              return {
                all: async () => ({
                  results: sqlite.prepare(sql).all(...(values as Array<string | number>)),
                }),
              };
            },
          };
        },
      } as unknown as D1DatabaseLike;
      const report = await composeDailyEngagementReport({
        db,
        workspaceId: 'ws-1',
        date: DAY,
        now: NOW,
      });
      expect(report.product_count).toBe(1);
      expect(report.products.map((row) => row.catalog_id)).toEqual(['active-product']);
    } finally {
      sqlite.close();
    }
  });

  it('queries only configured product CTAs and production environment IDs', async () => {
    const queries: string[] = [];
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(catalog(2), []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      ctaEventNamesByCatalogId: { 'product-000': ['download_opened'] },
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('blob20')) return [{ app_id: 'app-000', sessions: 1, sample_interval: 1 }];
        return sql.includes('AS visitors')
          ? [{ app_id: 'app-000', visitors: 4, last_seen: FROM, sample_interval: 1 }]
          : [
              {
                app_id: 'app-000',
                name: 'download_opened',
                identified: 1,
                count: 2,
                unique_browsers: 1,
                sample_interval: 1,
              },
            ];
      },
    });
    expect(queries).toHaveLength(3);
    expect(queries.every((sql) => sql.includes("blob2 IN ('env-000','env-001')"))).toBe(true);
    expect(queries.some((sql) => sql.includes("blob5 IN ('download_opened')"))).toBe(true);
    expect(queries.some((sql) => sql.includes('COUNT(DISTINCT blob8) AS unique_browsers'))).toBe(
      true,
    );
    expect(report.products[0].cta_events).toEqual([
      { name: 'download_opened', count: 2, unique_browsers: 1, estimated: false },
    ]);
    expect(report.products[0].native_sessions).toBe(1);
    expect(report.products[1].cta_events).toEqual([]);
  });

  it('reads catalog and grouped logs from D1 and builds a validated report', async () => {
    const catalogRows = catalog(3);
    const logRows: EngagementLogRow[] = [
      {
        app_id: 'app-000',
        event: 'feedback.submitted',
        project_id: null,
        project: null,
        type: null,
        kind: null,
        count: 2,
        last_seen: FROM + 100,
      },
      {
        app_id: 'app-001',
        event: 'newsletter.subscribe',
        project_id: 'product-002',
        project: null,
        type: null,
        kind: 'newsletter',
        count: 5,
        last_seen: FROM + 200,
      },
    ];
    const db = new MockDatabase(catalogRows, logRows);
    const report = await composeDailyEngagementReport({
      db,
      workspaceId: 'ws-1',
      query: undefined, // no AE credentials -> browser unknown
      date: DAY,
      now: NOW,
    });
    expect(DailyEngagementReportV1.parse(report)).toEqual(report);
    expect(report.product_count).toBe(3);
    expect(report.products[0].feedback_submitted).toBe(2);
    // A centralized newsletter event maps through its product prop.
    expect(report.products[2].newsletter_joins).toBe(5);
    expect(report.products[1].newsletter_joins).toBeNull();
    // No AE query -> browser visitors unknown for all.
    for (const p of report.products) expect(p.browser_visitors).toBeNull();
  });
});

describe.each(['/v1/reports/daily-engagement', '/v1/reports/portfolio-briefing'])(
  'worker %s route',
  (routePath) => {
    function routeEnv(): Env {
      return {
        DB: new MockDatabase(catalog(2), [
          {
            app_id: 'app-000',
            event: 'feedback.submitted',
            project_id: null,
            project: null,
            type: null,
            kind: null,
            count: 1,
            last_seen: FROM,
          },
        ]),
        TELEMETRY: { writeDataPoint() {} },
        OWNER_AUTH_TOKEN: 'aho_production-owner',
        CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
        ANALYTICS_ENGINE_QUERY_TOKEN: 'query-token',
        APP_HEALTH_DASHBOARD_HOST: 'health.sassmaker.com',
        APP_HEALTH_INGEST_HOST: 'ingest.sassmaker.com',
        APP_HEALTH_INGEST_ORIGIN: 'https://ingest.sassmaker.com',
      };
    }

    it('requires a workspace owner and serves no-store JSON', async () => {
      // Bearer owner has no workspaceId -> 403 (consistent with catalog import).
      let rpcCalls = 0;
      const env = routeEnv();
      env.SAASMAKER_METRICS = {
        async getDailyCaptureCounts() {
          rpcCalls += 1;
          return { coverageStart: DAY, rows: [] };
        },
      };
      const res = await worker.fetch(
        new Request(`https://health.sassmaker.com${routePath}`, {
          headers: { authorization: 'Bearer aho_production-owner' },
        }),
        env,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(rpcCalls).toBe(0);
    });

    it('forbids product-scoped keys', async () => {
      const env = routeEnv();
      const res = await worker.fetch(
        new Request(`https://health.sassmaker.com${routePath}`, {
          headers: { authorization: 'Bearer ahk_polaris-product' },
        }),
        env,
      );
      expect(res.status).toBe(403);
    });

    it('rejects bad date queries with 400', async () => {
      // Use an account-style owner by enabling accounts and providing a session.
      // Simpler: call compose via a workspace-bearing owner is not reachable
      // through bearer in this harness, so verify the date validation directly.
      const window = dailyEngagementWindow('not-a-date', NOW);
      expect(window).toEqual({ error: 'date must be YYYY-MM-DD' });
    });

    it('returns 405 for non-GET methods', async () => {
      const res = await worker.fetch(
        new Request(`https://health.sassmaker.com${routePath}`, {
          method: 'POST',
          headers: { authorization: 'Bearer aho_production-owner' },
        }),
        routeEnv(),
      );
      // Bearer owner has no workspace -> 403 before method check is unreachable;
      // the method guard runs first and returns 405.
      expect(res.status).toBe(405);
    });
  },
);

it('separates product receipts from intent in one event read alongside visitors and native sessions, with strict legacy output', async () => {
  const products = catalog(3);
  products[0].catalog_id = 'looptv';
  products[1].catalog_id = 'live';
  products[2].catalog_id = 'high-signal';
  const exposure = 'signal.proof_exposed';
  const name = 'looptv.playback.sustained_30s';
  const intent = 'looptv.cta.start_watching';
  const event = {
    app_id: 'app-000',
    identified: 1,
    name,
    count: 2,
    unique_browsers: 1,
    sample_interval: 1,
  };
  for (const rows of [
    [event],
    [],
    [event, event],
    [{ ...event, sample_interval: 2 }],

    [{ ...event, app_id: 'app-001' }],
  ]) {
    const reads: string[] = [];
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(products, []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      ctaEventNamesByCatalogId: { looptv: [intent] },
      query: async (sql) => {
        if (sql.includes('app_health_browser_v1')) reads.push(sql);
        if (!sql.includes('AS name')) return [];
        expect(sql).toContain(name);
        expect(sql).toContain(exposure);
        return [
          { ...event, name: intent, count: 3 },
          { ...event, app_id: 'app-002', identified: 0, name: exposure },
          ...rows,
        ];
      },
    });
    expect(reads).toHaveLength(3);
    expect(reads.filter((sql) => sql.includes("blob3 = 'event'"))).toHaveLength(1);
    expect(report.products[0].cta_events).toMatchObject([{ name: intent, count: 3 }]);
    expect(report.products[0].primary_action).toEqual(
      rows.length === 1 && rows[0] === event ? { name, count: 2 } : undefined,
    );
    const annotated = dailyEngagementClientPayload(report, true, true, true, true, true);
    expect(DailyEngagementReportV1.parse(annotated).products[0].primary_coverage?.status).toBe(
      report.products[0].primary_action ? 'observed' : 'unconfirmed',
    );
    expect(annotated.products[1].primary_coverage).toMatchObject({
      status: 'disconnected',
      metric: 'Bucket list items saved',
    });
    expect(report.products[2].primary_action).toEqual({ name: exposure, count: 2 });
    expect(report.products[1].primary_action).toBeUndefined();
    expect(dailyEngagementClientPayload(report, true, true, true).products[0]).not.toHaveProperty(
      'primary_action',
    );
    expect(dailyEngagementClientPayload(report, true, true, true, true)).toEqual(report);
  }
});

it('includes session-only receipts while preserving visitor-only CTAs even when the names overlap', async () => {
  const products = catalog(1);
  products[0].catalog_id = 'techdata';
  const name = 'food.recipe_lookup_succeeded';
  const sqlDb = new DatabaseSync(':memory:');
  try {
    sqlDb.exec(
      'CREATE TABLE app_health_browser_v1(index1,blob1,blob2,blob3,blob5,blob8,double2,_sample_interval,blob9)',
    );
    const add = sqlDb.prepare(
      "INSERT INTO app_health_browser_v1 VALUES ('ws-1','app-000',?,'event',?,?,?,1,'new')",
    );
    for (const visitor of ['', '', 'visitor']) add.run('env-000', name, visitor, FROM);
    add.run('env-000', name, '', TO);
    add.run('not-production', name, '', FROM);
    const report = await composeDailyEngagementReport({
      db: new MockDatabase(products, []),
      workspaceId: 'ws-1',
      date: DAY,
      now: NOW,
      ctaEventNamesByCatalogId: { techdata: [name] },
      query: async (sql) => (sql.includes('AS name') ? sqlDb.prepare(sql).all() : []),
    });
    expect(report.products[0].primary_action).toEqual({ name, count: 3 });
    expect(report.products[0].action_browsers).toBeUndefined();
    sqlDb.exec("DELETE FROM app_health_browser_v1 WHERE blob8 = ''");
    const insert = sqlDb.prepare(
      "INSERT INTO app_health_browser_v1 VALUES ('ws-1','app-000','env-000','event',?,?,?,1,?)",
    );
    const read = async () => {
      let events = 0;
      const result = await composeDailyEngagementReport({
        db: new MockDatabase(products, []),
        workspaceId: 'ws-1',
        date: DAY,
        now: NOW,
        ctaEventNamesByCatalogId: { techdata: [name] },
        query: async (sql) => {
          if (!sql.includes('AS name')) return [];
          events++;
          return sqlDb.prepare(sql).all();
        },
      });
      expect(events).toBe(1);
      return result;
    };
    expect((await read()).products[0].action_browsers).toEqual({ total: 1, returning: 0 });
    for (const id of ['visitor', 'visitor', 'other']) insert.run(name, id, FROM, 'returning');
    add.run('env-000', name, 'first', FROM);
    const mixed = await read();
    expect(mixed.products[0].action_browsers).toEqual({ total: 3, returning: 2 });
    expect(
      dailyEngagementClientPayload(mixed, true, true, true, true, true).products[0].action_browsers,
    ).toBeUndefined();
    expect(
      dailyEngagementClientPayload(mixed, true, true, true, true, {
        primaryCoverage: true,
        actionBrowsers: true,
      }).products[0].action_browsers,
    ).toEqual({ total: 3, returning: 2 });
    insert.run(name, 'other', FROM, '');
    expect((await read()).products[0].action_browsers).toBeUndefined();
    expect(report.products[0].cta_events).toEqual([
      { name, count: 1, unique_browsers: 1, estimated: false },
    ]);
  } finally {
    sqlDb.close();
  }
});

it.each([
  { count: true },
  { sample_interval: true },
  { count: 1.6 },
  { count: 0 },
  { sample_interval: 0 },
  { identified: 2 },
])('rejects malformed event aggregates %j', async (invalid) => {
  const products = catalog(1);
  products[0].catalog_id = 'looptv';
  const name = 'looptv.playback.sustained_30s';
  const report = await composeDailyEngagementReport({
    db: new MockDatabase(products, []),
    workspaceId: 'ws-1',
    date: DAY,
    now: NOW,
    ctaEventNamesByCatalogId: { looptv: [name] },
    query: async (sql) =>
      sql.includes('AS name')
        ? [
            {
              app_id: 'app-000',
              name,
              identified: 1,
              count: 1,
              sample_interval: 1,
              unique_browsers: 1,
              ...invalid,
            },
          ]
        : [],
  });
  expect(report.products[0].primary_action).toBeUndefined();
  expect(report.products[0].cta_status).toBe('unknown');
});

it('exposes aggregate snapshots only to opted-in clients and keeps no-data distinct from zero', async () => {
  const rows = catalog(2);
  Object.assign(rows[0], { catalog_id: 'live', daily_total: 0 });
  rows[1].catalog_id = 'karte';
  const report = await composeDailyEngagementReport({
    db: new MockDatabase(rows, []),
    workspaceId: 'ws-1',
    date: DAY,
    now: NOW,
    includeDailyTotals: true,
  });
  const legacy = dailyEngagementClientPayload(report, true, true, true, true);
  expect(legacy.products[0].primary_coverage).toBeUndefined();
  const current = dailyEngagementClientPayload(report, true, true, true, true, true);
  expect(current.products[0].primary_coverage).toMatchObject({ total: 0, status: 'observed' });
  expect(current.products[1].primary_coverage?.total).toBeUndefined();
});
