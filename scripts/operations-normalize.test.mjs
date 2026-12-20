import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { buildOperationsSnapshot } from './lib/operations-normalize.mjs';
import { usageObservations } from '../local/fleet-owner/apps/backend/lib/dashboard-backend/usage-evidence-core.mjs';
import { qualifyObservation } from '../local/fleet-owner/apps/backend/lib/dashboard-backend/measurement-contract.mjs';

const now = '2026-11-07T13:00:00Z';
const catalog = {
  projects: [
    {
      id: 'alpha',
      name: 'Alpha',
      lifecycle: { status: 'active' },
      purpose: { audience: 'public' },
      classification: { kind: 'product' },
      repositories: { url: 'https://github.com/example/alpha', localPath: 'alpha' },
    },
    {
      id: 'internal',
      name: 'Internal',
      lifecycle: { status: 'active' },
      purpose: { audience: 'internal' },
      classification: { kind: 'platform' },
      repositories: { url: 'https://github.com/example/internal', localPath: 'internal' },
    },
    { id: 'retired', name: 'Retired', lifecycle: { status: 'inactive' } },
  ],
};
const run = (values = {}) => ({
  id: 1,
  sha: 'head',
  branch: 'main',
  status: 'completed',
  conclusion: 'failure',
  updatedAt: now,
  url: 'https://github.com/example/alpha/actions/runs/1',
  ...values,
});
const workflow = (values = {}) => ({
  id: 1,
  name: 'CI',
  state: 'active',
  triggers: ['push'],
  schedules: [],
  defaultBranch: run(),
  ...values,
});
const github = (workflows, extra = {}) => ({
  completedAt: now,
  repositories: [{ repository: 'example/alpha', branch: 'main', sha: 'head', workflows, ...extra }],
});

test('the collector validates legitimate home URLs and preserves prior output on invalid schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-collector-'));
  const catalogFile = join(dir, 'catalog.json');
  const probeFile = join(dir, 'probes.json');
  const githubFile = join(dir, 'github.json');
  const output = join(dir, 'snapshot.json');
  const input = globalThis.structuredClone(catalog);
  input.projects[0].repositories.url = 'https://github.com/acme/home';
  const source = github([
    workflow({ defaultBranch: run({ url: 'https://github.com/acme/home/actions/runs/1' }) }),
  ]);
  source.repositories[0].repository = 'acme/home';
  const args = [
    fileURLToPath(new URL('./collect-operations.mjs', import.meta.url)),
    '--catalog',
    catalogFile,
    '--probe-results',
    probeFile,
    '--github',
    githubFile,
    '--output',
    output,
  ];
  try {
    writeFileSync(catalogFile, JSON.stringify(input));
    writeFileSync(githubFile, JSON.stringify(source));
    writeFileSync(
      probeFile,
      JSON.stringify({
        generatedAt: now,
        results: [
          {
            id: 'home',
            projectId: 'alpha',
            name: 'Home feed',
            url: 'https://a.example/home/feed',
            observedAt: now,
            status: 'healthy',
          },
        ],
      }),
    );
    const accepted = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(accepted.status, 0, accepted.stderr);
    const previous = readFileSync(output, 'utf8');
    assert.match(previous, /https:\/\/a.example\/home\/feed/);
    assert.match(previous, /https:\/\/github.com\/acme\/home\/actions\/runs\/1/);
    input.projects[0].name = '/Users/private/invalid';
    writeFileSync(catalogFile, JSON.stringify(input));
    const rejected = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.equal(readFileSync(output, 'utf8'), previous);
    assert.doesNotMatch(rejected.stderr, /\/Users\/private/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('counts canonical active scope and keeps absent integrations unconnected', () => {
  const result = buildOperationsSnapshot({ catalog, now });
  assert.equal(result.projects.length, 2);
  assert.equal(result.projects.filter((project) => project.audience === 'public').length, 1);
  assert.equal(result.families.filter((family) => family.connected).length, 0);
  assert.equal(result.feeds.length, 0);
  assert.equal(result.observations.length, 0);
});
test('rejects incomplete active classification instead of assigning public/product', () => {
  assert.throws(
    () =>
      buildOperationsSnapshot({
        catalog: {
          projects: [{ id: 'unknown', name: 'Unknown', lifecycle: { status: 'active' } }],
        },
        now,
      }),
    /classification/,
  );
});
test('keeps cancelled and old main checks unknown while current generated failures are actionable', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    github: github([
      workflow({ id: 1, defaultBranch: run({ conclusion: 'cancelled' }) }),
      workflow({ id: 2, defaultBranch: run({ sha: 'old' }) }),
      workflow({ id: 3, generated: true, defaultBranch: null, latest: run() }),
    ]),
  });
  assert.deepEqual(
    result.feeds.map((feed) => feed.health),
    ['unknown', 'unknown', 'failing'],
  );
  assert.deepEqual(
    result.observations.map((entry) => entry.severity),
    ['info', 'info', 'error'],
  );
});
test('does not replace a failed schedule with a successful manual run', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    github: github([
      workflow({
        triggers: ['schedule'],
        schedules: ['0 9 * * 1'],
        schedule: run(),
        latest: run({ conclusion: 'success' }),
        defaultBranch: null,
      }),
    ]),
  });
  assert.equal(result.feeds[0].familyId, 'github-schedules');
  assert.equal(result.feeds[0].health, 'failing');
  assert.equal(result.observations[0].scope, 'schedule');
});
test('deduplicates identities, preserves collection age, and excludes unrelated repositories', () => {
  const input = github([workflow(), workflow()]);
  input.completedAt = '2026-11-01T13:00:00Z';
  input.repositories.push({ repository: 'unrelated/repository', workflows: [workflow()] });
  const result = buildOperationsSnapshot({ catalog, now, github: input });
  assert.equal(result.feeds.length, 1);
  assert.equal(result.observations.length, 1);
  assert.equal(result.feeds[0].freshness, 'stale');
  assert.equal(result.feeds[0].collectedAt, '2026-11-01T13:00:00.000Z');
});
test('a deployment SHA difference remains information and an unknown deployment time stays unknown', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    deployments: {
      generatedAt: now,
      targets: [
        {
          project: 'alpha',
          target: 'api',
          kind: 'Worker',
          deployed: 'old',
          currentMain: 'head',
          currentParity: 'different',
          observedAt: null,
        },
      ],
    },
  });
  assert.equal(result.feeds[0].health, 'unknown');
  assert.equal(result.feeds[0].observedAt, null);
  assert.equal(result.observations[0].severity, 'info');
});
test('unavailable security queries remain gaps and available alerts retain untriaged scope', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    security: {
      generatedAt: now,
      repositories: [
        {
          repository: 'example/alpha',
          observedAt: now,
          dependabot: { status: 'unavailable', httpStatus: 403 },
          codeScanning: {
            status: 'available',
            alerts: [
              {
                id: 5,
                title: 'Review tainted input',
                severity: 'high',
                url: 'javascript:alert(1)',
              },
            ],
          },
        },
      ],
    },
  });
  assert.equal(result.feeds[0].health, 'unavailable');
  assert.match(result.feeds[0].summary, /unknown/);
  assert.equal(result.families.find((family) => family.id === 'github-security').connected, true);
  assert.match(result.observations[1].detail, /Untriaged/);
  assert.equal(result.observations[1].evidenceUrl, undefined);
});
test('an entirely unavailable input is represented without claiming a connected source', () => {
  const result = buildOperationsSnapshot({ catalog, now, github: { unavailable: true } });
  assert.equal(result.families.filter((family) => family.connected).length, 0);
  assert.equal(result.feeds.length, 2);
  assert.ok(result.feeds.every((feed) => feed.health === 'unavailable'));
});
test('idle workspace age does not become a product failure or automatic repair', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    workspace: {
      generatedAt: now,
      workspaces: [
        {
          id: 'old-writer',
          state: 'active',
          repo: '/Users/operator/fleet/alpha',
          heartbeatAt: '2026-10-01T13:00:00Z',
          task: 'Read provider state',
          lastExitCode: 0,
        },
      ],
    },
  });
  assert.equal(result.feeds[0].health, 'unknown');
  assert.equal(result.feeds[0].freshness, 'current');
  assert.equal(result.observations.length, 0);
  assert.equal(result.families.find((family) => family.id === 'repairs').connected, false);
  assert.doesNotMatch(JSON.stringify(result), /\/Users\//);
});

test('a disabled schedule with manual dispatch has one schedule record, not a duplicate main incident', () => {
  const result = buildOperationsSnapshot({
    catalog,
    now,
    github: github([
      workflow({
        state: 'disabled_manually',
        triggers: ['schedule', 'workflow_dispatch'],
        schedules: ['*/5 * * * *'],
        schedule: run({ conclusion: 'success' }),
        defaultBranch: null,
      }),
    ]),
  });
  assert.equal(result.feeds.length, 1);
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].scope, 'schedule');
});
test('usage null is missing coverage, while a current numeric zero is an observed proxy', () => {
  const make = (id, value, state) => ({
    id,
    name: id,
    evidence: [
      {
        id: 'monthly-browser-proxy',
        source: 'app-health.browser-report',
        value,
        unit: 'browsers',
        observedAt: now,
        measurement: { state },
        gap: 'Not meaningful-use qualification',
      },
    ],
  });
  const result = buildOperationsSnapshot({
    catalog,
    now,
    siteHealth: {
      readiness: {
        generatedAt: now,
        projects: [make('alpha', 0, 'current'), make('internal', null, 'missing')],
      },
    },
  });
  assert.equal(result.feeds[0].health, 'healthy');
  assert.match(result.feeds[0].summary, /^0 browsers/);
  assert.equal(result.feeds[1].health, 'unknown');
  assert.match(result.feeds[1].summary, /not zero use/);
});

test('a fresh qualified empty Fleet Social ledger is informational coverage, while failed or stale evidence remains warning', () => {
  const project = { ...catalog.projects[0], id: 'fleet-social', name: 'Fleet Social' };
  const usageCatalog = { projects: [project] };
  const checked = new Date(now).toISOString();
  const window = (end) =>
    `${new Date(Date.parse(end) - 30 * 24 * 3_600_000).toISOString()} to ${end}`;
  const record = {
    source: 'fleet-social.aggregate-ledger',
    providerSource: 'Fleet Social production aggregate ledger',
    status: 'empty',
    count: null,
    unit: 'users',
    actionEvents: null,
    observedAt: checked,
    window: window(checked),
    sampled: false,
  };
  const make = (patch = {}) => {
    const evidence = usageObservations([project], {
      records: { 'fleet-social': { ...record, ...patch } },
    }).map((row) => qualifyObservation(row, now));
    return buildOperationsSnapshot({
      catalog: usageCatalog,
      now,
      siteHealth: { readiness: { generatedAt: now, projects: [{ ...project, evidence }] } },
    });
  };
  const current = make();
  assert.equal(current.feeds[0].health, 'unknown');
  assert.equal(current.feeds[0].freshness, 'missing');
  assert.equal(current.feeds[0].qualifiedEmptyUsage, true);
  assert.match(current.feeds[0].summary, /no retained evidence; usage remains unknown/);
  assert.equal(current.observations[0].severity, 'info');
  assert.equal(current.observations[0].status, 'unknown');
  const stale = new Date(Date.parse(now) - 25 * 3_600_000).toISOString();
  for (const patch of [
    { status: 'failed' },
    { status: 'unmapped' },
    { observedAt: stale, window: window(stale) },
    { window: 'invalid' },
    { providerSource: 'other provider' },
  ]) {
    const result = make(patch);
    assert.equal(result.feeds[0].qualifiedEmptyUsage, undefined);
    assert.equal(result.observations[0].severity, 'warning');
    assert.equal(result.observations[0].status, 'open');
  }
});

test('approved native and mail sources qualify only fresh empty windows as informational coverage', () => {
  const end = new Date(now).toISOString();
  const day = 86400000;
  for (const [id, source, providerSource, unit, start] of [
    [
      'daddyrad',
      'daddyrad.native-sessions',
      'App Health production native foreground sessions',
      'sessions',
      Date.parse(end) - 30 * day,
    ],
    [
      'domain-inbox',
      'domain-inbox.owner-workflows',
      'Fleet Mail production owner workflow aggregate',
      'users',
      Math.floor(Date.parse(end) / day) * day - 29 * day,
    ],
  ]) {
    const project = { ...catalog.projects[0], id, name: id };
    const row = {
      source,
      providerSource,
      unit,
      observedAt: end,
      window: `${new Date(start).toISOString()} to ${end}`,
      status: 'empty',
      count: null,
      actionEvents: null,
      sampled: false,
    };
    const build = (patch = {}) => {
      const evidence = usageObservations([project], {
        records: { [id]: { ...row, ...patch } },
      }).map((item) => qualifyObservation(item, now));
      return buildOperationsSnapshot({
        catalog: { projects: [project] },
        now,
        siteHealth: { readiness: { generatedAt: now, projects: [{ ...project, evidence }] } },
      });
    };
    assert.equal(build().feeds[0].qualifiedEmptyUsage, true);
    assert.equal(build().observations[0].severity, 'info');
    assert.equal(build({ status: 'failed' }).observations[0].severity, 'warning');
    assert.equal(build({ window: 'invalid' }).observations[0].severity, 'warning');
  }
});

test('successful empty provider revenue remains a coverage gap without an actionable failure', () => {
  const source = {
    state: 'unavailable',
    refreshState: 'succeeded',
    noQualifiedSources: true,
    cadence: 'daily',
    observedAt: null,
    resultCount: 0,
  };
  const make = (patch = {}) =>
    buildOperationsSnapshot({
      catalog,
      now,
      siteHealth: {
        evidence: { generatedAt: now, sources: { 'provider-revenue': { ...source, ...patch } } },
      },
    });
  const snapshot = make();
  assert.equal(snapshot.feeds[0].health, 'unavailable');
  assert.equal(snapshot.feeds[0].freshness, 'missing');
  assert.match(snapshot.feeds[0].summary, /successful refresh.*unknown/);
  assert.equal(snapshot.observations[0].severity, 'info');
  assert.equal(snapshot.observations[0].status, 'unknown');
  const failed = make({ refreshState: 'failed' });
  assert.equal(failed.feeds[0].health, 'failing');
  assert.equal(failed.observations[0].severity, 'error');
  const stale = make({ state: 'stale', refreshState: 'idle' });
  assert.equal(stale.observations[0].severity, 'warning');
});

test('partial campaign verification is current degraded evidence, while legacy AI access remains informational only for its exact missing-provider code', () => {
  const sources = {
    campaigns: {
      state: 'fresh',
      refreshState: 'partial',
      cadence: 'daily',
      observedAt: now,
      resultCount: 29,
      campaignCounts: { candidates: 35, verified: 29, unavailable: 6, notVerified: 0 },
    },
    ai: {
      state: 'unavailable',
      refreshState: 'unavailable',
      failure: { message: 'AI_PROVIDER_CONNECTION_REQUIRED' },
      cadence: 'weekly',
      observedAt: '2026-09-05T00:00:00Z',
      resultCount: 6,
    },
  };
  const make = () =>
    buildOperationsSnapshot({
      catalog,
      now,
      siteHealth: { evidence: { generatedAt: now, sources } },
    });
  const snapshot = make();
  assert.deepEqual(
    snapshot.feeds.map((row) => [row.health, row.freshness]),
    [
      ['degraded', 'current'],
      ['unavailable', 'stale'],
    ],
  );
  assert.match(snapshot.feeds[0].summary, /29 verified.*6 unavailable.*0 not verified/);
  assert.deepEqual(
    snapshot.observations.map((row) => row.severity),
    ['warning', 'info'],
  );
  sources.campaigns.state = 'stale';
  sources.ai.failure.message = 'REFRESH_FAILED';
  const stale = make();
  assert.equal(stale.feeds[0].freshness, 'stale');
  assert.equal(stale.observations[1].severity, 'warning');
  sources.campaigns.refreshState = 'failed';
  assert.equal(make().observations[0].severity, 'error');
});

test('fresh retained evidence does not hide a partially failed collector run', () => {
  const snapshot = buildOperationsSnapshot({
    catalog,
    now,
    siteHealth: {
      evidence: {
        generatedAt: now,
        sources: {
          usage: {
            state: 'fresh',
            refreshState: 'failed',
            cadence: 'daily',
            observedAt: now,
            resultCount: 1,
          },
        },
      },
      readiness: { projects: [] },
    },
  });
  const feed = snapshot.feeds.find((row) => row.id === 'collector:usage');
  assert.equal(feed.freshness, 'current');
  assert.equal(feed.health, 'failing');
  assert.match(feed.summary, /latest refresh failed/);
  assert.ok(
    snapshot.observations.some((row) => row.feedId === feed.id && row.severity === 'error'),
  );
});

test('GEO selected root-query coverage distinguishes healthy complete, current partial and unavailable evidence', () => {
  const make = (state, refreshState, observed) =>
    buildOperationsSnapshot({
      catalog,
      now,
      siteHealth: {
        evidence: {
          generatedAt: now,
          sources: {
            geo: {
              state,
              refreshState,
              cadence: 'weekly',
              resultCount: observed,
              geoCoverage: { expected: 44, observed, complete: observed === 44 },
              coverageObservedAt: observed ? now : null,
            },
          },
        },
      },
    });
  const complete = make('fresh', 'idle', 44);
  assert.equal(complete.feeds[0].health, 'healthy');
  assert.match(complete.feeds[0].summary, /44\/44 qualified queries/);
  assert.equal(complete.observations.length, 0);
  const partial = make('fresh', 'partial', 43);
  assert.equal(partial.feeds[0].health, 'degraded');
  assert.equal(partial.feeds[0].freshness, 'current');
  assert.match(partial.feeds[0].summary, /43\/44 qualified queries/);
  assert.equal(partial.observations[0].title, 'GEO evidence: partial query coverage');
  assert.equal(partial.observations[0].severity, 'warning');
  const unavailable = make('unavailable', 'unavailable', 0);
  assert.equal(unavailable.feeds[0].health, 'unavailable');
  assert.equal(unavailable.observations[0].severity, 'warning');
});
