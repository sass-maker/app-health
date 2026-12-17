import { expect, it } from 'vitest';
import { FleetMetricSummaryV1, type FleetMetricSummary } from '../src/index.js';

type Observation = FleetMetricSummary['projects'][number]['observations'][number];

const domain: Observation = {
  metric: 'domain_rating',
  value: 0,
  observed_at: 1000,
  fresh_until: 2000,
  state: 'retained',
};
const search: Observation = {
  ...domain,
  metric: 'search_clicks',
  window: { from: 100, to: 900 },
};
const performance: Observation = {
  ...domain,
  metric: 'desktop_lcp_ms',
  value: 2500,
  samples: 5,
};

function snapshot(observations: Observation[]) {
  return {
    schema_version: 1,
    source: 'fleet-local',
    generated_at: 1500,
    projects: [{ catalog_id: 'sample', observations }],
  };
}

it('accepts qualified observations and an empty retired-project readback', () => {
  expect(
    FleetMetricSummaryV1.safeParse(
      snapshot([
        domain,
        search,
        performance,
        { ...performance, metric: 'mobile_psi_score', value: 100, samples: 101 },
        { ...search, metric: 'search_average_position', value: 10.2 },
      ]),
    ).success,
  ).toBe(true);
  expect(FleetMetricSummaryV1.parse({ ...snapshot([domain]), projects: [] }).projects).toEqual([]);
});

it.each([
  { ...domain, fresh_until: 1000 },
  { ...domain, observed_at: 400_000, fresh_until: 500_000 },
  { ...domain, window: { from: 100, to: 500 } },
  { ...domain, samples: 5 },
  { ...domain, value: 101 },
  { ...search, window: undefined },
  { ...search, window: { from: 300, to: 100 } },
  { ...search, window: { from: 100, to: 1100 } },
  { ...search, samples: 5 },
  { ...search, value: 8.2 },
  { ...search, metric: 'search_average_position', value: 0 },
  { ...performance, samples: undefined },
  { ...performance, value: 0 },
  { ...performance, metric: 'desktop_psi_score', value: 110 },
])('rejects an unqualified observation', (observation) => {
  expect(FleetMetricSummaryV1.safeParse(snapshot([observation as Observation])).success).toBe(
    false,
  );
});

it('rejects duplicated identities and unexpected private fields', () => {
  const report = snapshot([domain]);
  expect(FleetMetricSummaryV1.safeParse(snapshot([domain, domain])).success).toBe(false);
  expect(
    FleetMetricSummaryV1.safeParse({
      ...report,
      projects: [...report.projects, ...report.projects],
    }).success,
  ).toBe(false);
  expect(
    FleetMetricSummaryV1.safeParse(snapshot([{ ...domain, evidence: 'private' } as Observation]))
      .success,
  ).toBe(false);
});
