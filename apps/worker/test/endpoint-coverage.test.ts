import { afterEach, expect, it, vi } from 'vitest';
import { buildSeedBuckets } from '@app-health/contracts';
import { AppHealthService, InMemoryAdapter } from '../src/index.js';
import * as crypto from '../src/crypto.js';
import { hasEdgeCountedSuccesses } from '../src/endpoint-coverage.js';
import { buildWorkspaceHealthSummary, memoryEnvironmentMetadata } from '../src/workspace-health.js';

const app = 'app-import-04c6test';
const env = 'env-import-04c6test';
const cutover = Date.parse('2026-12-04T17:15:51.773Z');
const now = cutover + 120_000;
const digest = 'aa4273ca2882855d2f00fdbd209f4be67a0ac63fd3999234b36ed777b6d3b8fb';

afterEach(() => vi.restoreAllMocks());

it('matches only the verified production pair and windows extending past the release', async () => {
  expect(await hasEdgeCountedSuccesses(app, env, now)).toBe(false);
  const hash = vi.spyOn(crypto, 'hashKey').mockResolvedValue(digest);
  expect(await hasEdgeCountedSuccesses(app, env, cutover)).toBe(false);
  expect(await hasEdgeCountedSuccesses(app, 'staging', now)).toBe(false);
  expect(await hasEdgeCountedSuccesses('another-app', env, now)).toBe(false);
  expect(hash).not.toHaveBeenCalled();
  expect(await hasEdgeCountedSuccesses(app, env, now)).toBe(true);
  expect(hash).toHaveBeenCalledWith(app + '|' + env);
});

it('marks the four public read templates, preserves other routes and retains an absolute failure count', async () => {
  const adapter = await InMemoryAdapter.create();
  const repositories = adapter.asRepositories();
  vi.spyOn(crypto, 'hashKey').mockResolvedValue(digest);
  const template = buildSeedBuckets(now)[0]!;
  const records = [
    ['GET', '/products/:id'],
    ['HEAD', '/products/:id.md'],
    ['GET', '/api/products/:id'],
    ['GET', '/api/products'],
    ['POST', '/api/products'],
    ['GET', '/private'],
  ].map(([method, route]) => ({
    ...template,
    method: method!,
    route: route!,
    app_id: app,
    environment_id: env,
    bucket_start: now - 60_000,
    request_count: 20,
    error_count: 20,
    histogram: template.histogram.map((_, i) => (i === 0 ? 20 : 0)),
  }));
  vi.spyOn(repositories.buckets, 'queryBuckets').mockResolvedValue(records);
  const { endpoints } = await new AppHealthService(repositories).queryEndpoints(
    app,
    env,
    '15m',
    now,
  );
  expect(endpoints.filter((e) => e.successes_at_edge)).toHaveLength(4);
  for (const row of endpoints) {
    expect(row.error_count).toBe(20);
    expect(row.health_state).toBe(
      row.method === 'POST' || row.route === '/private' ? 'unhealthy' : 'insufficient-data',
    );
  }
  const meta = memoryEnvironmentMetadata({
    appId: app,
    environmentId: env,
    appName: 'fixture',
    environmentName: 'production',
    runtime: 'worker',
    hasActiveKey: true,
    capabilities: [],
  });
  const summary = async (buckets: typeof records, end: number) =>
    (await buildWorkspaceHealthSummary([meta], buckets, end, end)).environments[0]?.endpoints
      .metrics;
  expect(await summary(records, now)).toMatchObject({
    successes_at_edge: true,
    error_count: 120,
    health_state: 'insufficient-data',
  });
  expect(await summary(records, cutover)).toMatchObject({
    error_count: 120,
    health_state: 'unhealthy',
  });
  expect(
    await summary(
      records.map((b) => ({
        ...b,
        histogram: b.histogram.map((_, i) => (i === b.histogram.length - 1 ? 20 : 0)),
      })),
      now,
    ),
  ).toMatchObject({ successes_at_edge: true, health_state: 'unhealthy' });
});
